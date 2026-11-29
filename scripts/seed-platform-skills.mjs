#!/usr/bin/env node
// issue #946 阶段2：把「平台技能源目录」灌成一个只读快照并激活——首次启动 / 手工回灌的入口。
//
// 为什么需要它：镜像不再 COPY 技能（#946 阶段2 删了 `COPY skills ./skills`），每个 FDE 的技能来自
// ro 挂载 `/run/erix/skills` 下 `active.json` 指向的快照。市场（`portal/src/market.js`）负责按 FDE
// 授权物化日常快照；本脚本负责**冷启动种子**：把仓内 `deploy/platform-skills/`（平台自审的初始技能，
// 目前是 github）灌成某个快照根下的第一个不可变快照并激活，让一个 FDE 从零就有平台技能。
//
// 布局对齐 loader 与 `skill-snapshot.js`：源里每个一级目录 = 一个 slug（`deploy/platform-skills/<slug>/…`），
// 灌成 `<snapshotRoot>/snapshots/<hash>/<slug>/…`，再原子切 `active.json`。
//
// 用法：
//   node scripts/seed-platform-skills.mjs --src deploy/platform-skills --root <userSpaceRoot>/<fde>/platform/skills [--no-activate]
// 生产里 root 是宿主侧 `<userSpaceRoot>/<fde>/platform/skills`（portal 独占写，ro bind 进容器）；
// 也可指到任意临时目录做自检。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { writeSnapshotBundle, activateSnapshot, computeBundleHash } from '../portal/shared/skill-snapshot.js';

/** 递归收集 `<srcRoot>` 下的文件，path 取相对 srcRoot 的正斜杠路径（`<slug>/…`，正好是 loader 认的一级技能目录）。 */
export function collectSourceFiles(srcRoot, fsImpl = fs) {
  const out = [];
  const walk = (abs, rel) => {
    for (const ent of fsImpl.readdirSync(abs, { withFileTypes: true })) {
      const absChild = path.join(abs, ent.name);
      const relChild = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(absChild, relChild);
      else if (ent.isFile()) out.push({ path: relChild, content: fsImpl.readFileSync(absChild) });
    }
  };
  walk(srcRoot, '');
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * 把一个源目录灌成快照（+ 可选激活）。返回 { hash, dir, files, activated }。
 * @param {{srcRoot: string, snapshotRoot: string, activate?: boolean, fsImpl?: typeof import('node:fs'), log?: object}} p
 */
export function seedSnapshotBundle({ srcRoot, snapshotRoot, activate = true, fsImpl = fs, log = console }) {
  const files = collectSourceFiles(srcRoot, fsImpl);
  if (files.length === 0) throw new Error(`源目录没有任何技能文件：${srcRoot}`);
  const wrote = writeSnapshotBundle({ root: snapshotRoot, files, fsImpl, log });
  let activated = false;
  if (activate) {
    activateSnapshot({ root: snapshotRoot, hash: wrote.hash, fsImpl });
    activated = true;
  }
  log?.info?.(`[seed-platform-skills] src=${srcRoot} hash=${wrote.hash} files=${wrote.files} dir=${wrote.dir} activated=${activated}`);
  return { hash: wrote.hash, dir: wrote.dir, files: wrote.files, activated };
}

// 直接跑（非 import）时解析 argv。
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const argv = process.argv.slice(2);
  const get = (name) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const srcRoot = get('src') ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'deploy', 'platform-skills');
  const snapshotRoot = get('root');
  if (!snapshotRoot) {
    console.error('用法：node scripts/seed-platform-skills.mjs --src <dir> --root <snapshot-root> [--no-activate]');
    process.exit(2);
  }
  try {
    seedSnapshotBundle({ srcRoot, snapshotRoot, activate: !argv.includes('--no-activate') });
  } catch (e) {
    console.error(`[seed-platform-skills] 失败：${e.message}`);
    process.exit(1);
  }
}
