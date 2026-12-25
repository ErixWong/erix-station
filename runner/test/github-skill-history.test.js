// #1260 F4：github 技能 update 路径的**行为**测试——描述承诺「update=已有浅/全仓 fetch+reset 补全历史」，
// 这里用真 git（本地裸仓/源仓 + 浅克隆，全程不触网）钉住实现确实兑现：
//   1) 浅仓：判浅后走 `fetch --unshallow` 把历史补全（提交数从 1 涨到全量），并真的 reset；
//   2) 全仓：`--unshallow` 对全仓会报错 ⇒ 必须先判浅跳过，走普通 fetch，同样 reset，成功不受影响。
// 直接 import deploy 技能本体（`skills-channel.test.js` 已在装配层引用同一文件）；github_fetch 用
// process.cwd() 解析相对 dir，故用例 chdir 进临时目录、结束还原（本文件独立进程，chdir 安全）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { github_fetch } from '../../deploy/platform-skills/github/skill.mjs';

function git(args, cwd) {
  // init.defaultBranch=main 让 origin/HEAD 稳定指向 main（reset 目标可预期）；其余不改用户全局配置。
  return execFileSync('git', ['-c', 'init.defaultBranch=main', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8' });
}

/** 建一个有 N 个提交的源仓，返回其绝对路径。 */
function makeSourceRepo(base, commits) {
  const src = path.join(base, 'src');
  fs.mkdirSync(src);
  git(['init'], src);
  git(['config', 'user.email', 't@example.test'], src);
  git(['config', 'user.name', 'tester'], src);
  for (let i = 1; i <= commits; i++) {
    fs.writeFileSync(path.join(src, `f${i}.txt`), `content ${i}\n`);
    git(['add', '.'], src);
    git(['commit', '-m', `c${i}`], src);
  }
  return src;
}

/** 在临时目录里跑一段（chdir 进去、跑完还原并清目录）。 */
async function inTemp(fn) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gh-skill-test-')));
  const prev = process.cwd();
  try {
    process.chdir(base);
    return await fn(base);
  } finally {
    process.chdir(prev);
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  }
}

test('#1260-F4 update 对浅仓判浅后 --unshallow 补全历史并真 reset（全量历史回来）', () => {
  return inTemp(async (base) => {
    const src = makeSourceRepo(base, 3);
    git(['clone', '--depth', '1', `file://${src}`, 'work'], base);

    // 前置态：浅、只有 1 个提交。
    assert.equal(git(['-C', 'work', 'rev-parse', '--is-shallow-repository'], base).trim(), 'true');
    assert.equal(git(['-C', 'work', 'rev-list', '--count', 'HEAD'], base).trim(), '1');

    const res = await github_fetch({ url: 'https://github.com/acme/src.git', action: 'update', dir: 'work' });
    assert.equal(typeof res, 'string');
    assert.match(res, /github_fetch fetch 成功/u, 'update 应报告成功');
    assert.match(res, /--unshallow 补全浅仓/u, '浅仓必须走 --unshallow 分支');
    assert.match(res, /reset→/u, '必须真的执行了 reset（成功语义）');

    // 后置态：不再是浅仓，历史补全到 3 条。
    assert.equal(git(['-C', 'work', 'rev-parse', '--is-shallow-repository'], base).trim(), 'false',
      'update 后必须是全仓');
    assert.equal(git(['-C', 'work', 'rev-list', '--count', 'HEAD'], base).trim(), '3',
      '浅仓补全后应拿到全部 3 个提交');
  });
});

test('#1260-F4 update 对全仓跳过 --unshallow（避免对全仓报错）但仍 fetch+reset 成功', () => {
  return inTemp(async (base) => {
    const src = makeSourceRepo(base, 3);
    git(['clone', `file://${src}`, 'workfull'], base); // 全量克隆

    assert.equal(git(['-C', 'workfull', 'rev-parse', '--is-shallow-repository'], base).trim(), 'false');

    const res = await github_fetch({ url: 'https://github.com/acme/src.git', action: 'update', dir: 'workfull' });
    assert.match(res, /github_fetch fetch 成功/u, '全仓 update 应直接成功');
    assert.doesNotMatch(res, /unshallow/u, '全仓不得触发 --unshallow（那会让 git 报错、退到代理白跑）');
    assert.match(res, /reset→/u, '全仓同样要真的 reset');
    assert.equal(git(['-C', 'workfull', 'rev-list', '--count', 'HEAD'], base).trim(), '3');
  });
});
