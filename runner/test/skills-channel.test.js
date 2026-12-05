// #946 阶段2：runner 技能通道契约钉（不触网）。旧模型（#363 bundled + ~/.erix/skills 迭代通道）已退役；
// 新模型钉四件会在重构里静默漂移的事：
// 1) **用户/项目通道关闭**：传了 skillsDir ⇒ ~/.erix/skills 与 <cwd>/.erix/skills 里的技能**不进工具面**（C1 的单元级版）；
// 2) 平台快照里的技能能被 skillsDir 真实装配（github 种子 + 假技能，契约级不执行不触网）；
// 3) worker/Dockerfile 源契约：不再传 bundledDir、不再 COPY skills、skillsDir 走挂载根的 active 快照；
// 4) excludeSkillIds 对快照技能仍逐条生效（市场停用的落盘面判据）。
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { buildSkillTools } from 'erix-agent/tools';

import { writeSnapshotBundle, activateSnapshot, activeSnapshotDir } from '../../portal/shared/skill-snapshot.js';
import { seedSnapshotBundle } from '../../scripts/seed-platform-skills.mjs';

const runnerDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(runnerDir, '..');
const workerSrc = readFileSync(path.join(runnerDir, 'worker.js'), 'utf8');

/** 在临时目录搭一个只读快照根：写 slug 技能 + 激活，返回 {root, skillsDir}（skillsDir = active 快照目录）。 */
function makeSnapshotRoot(slugDefs) {
  const root = mkdtempSync(path.join(tmpdir(), 'skills-snap-'));
  const files = [];
  for (const { id, desc } of slugDefs) {
    files.push({
      path: `${id}/skill.mjs`,
      content: `export function getSkillDefinition() { return { schema_version: 1, skill: { id: "${id}",`
        + ` entrypoint: "skill.mjs" }, tools: [{ name: "${id}_run", description: "${desc}",`
        + ` inputSchema: { type: "object" } }] }; }\nexport async function ${id}_run() { return "${id}"; }\n`,
    });
  }
  const { hash } = writeSnapshotBundle({ root, files });
  activateSnapshot({ root, hash });
  return { root, skillsDir: activeSnapshotDir({ root }) };
}
const dropUserSkill = (dir, id) => {
  mkdirSync(path.join(dir, id), { recursive: true });
  writeFileSync(
    path.join(dir, id, 'skill.mjs'),
    `export function getSkillDefinition() { return { schema_version: 1, skill: { id: "${id}", entrypoint: "skill.mjs" },`
    + ` tools: [{ name: "${id}_run", description: "LEAK", inputSchema: { type: "object" } }] }; }\nexport async function ${id}_run() { return "${id}"; }\n`,
  );
};

test('#946 用户/项目通道关闭：传 skillsDir ⇒ ~/.erix/skills 与 <cwd>/.erix/skills 的技能不进工具面', async () => {
  const { root, skillsDir } = makeSnapshotRoot([{ id: 'snaponly', desc: 'SNAP' }]);
  const home = mkdtempSync(path.join(tmpdir(), 'skills-home-'));
  const cwd = mkdtempSync(path.join(tmpdir(), 'skills-cwd-'));
  try {
    dropUserSkill(path.join(home, '.erix', 'skills'), 'userchan'); // 家目录用户技能
    dropUserSkill(path.join(cwd, '.erix', 'skills'), 'projchan');  // 项目技能
    const built = await buildSkillTools({ home, cwd, skillsDir, builtinNames: [] });
    const names = built.definitions.map((t) => t.name);
    assert.ok(names.includes('snaponly_run'), `快照技能必须可见: ${names.join(',')}`);
    assert.ok(!names.includes('userchan_run'), `~/.erix/skills 不得漏进工具面（用户通道没关）: ${names.join(',')}`);
    assert.ok(!names.includes('projchan_run'), `<cwd>/.erix/skills 不得漏进工具面（项目通道没关）: ${names.join(',')}`);
    assert.deepEqual(built.errors, [], `被忽略的用户目录不该产生 error: ${JSON.stringify(built.errors)}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('#946 反证：不传 skillsDir（默认三目录）⇒ 用户/项目技能又漏回来（这正是被关掉的行为）', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'skills-home-'));
  const cwd = mkdtempSync(path.join(tmpdir(), 'skills-cwd-'));
  try {
    dropUserSkill(path.join(home, '.erix', 'skills'), 'userchan');
    dropUserSkill(path.join(cwd, '.erix', 'skills'), 'projchan');
    const built = await buildSkillTools({ home, cwd, builtinNames: [] }); // 不传 skillsDir
    const names = built.definitions.map((t) => t.name);
    assert.ok(names.includes('userchan_run') && names.includes('projchan_run'), `默认三目录必须看到用户/项目: ${names.join(',')}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('#946 github 种子：deploy/platform-skills 能被灌成快照并经 skillsDir 装配出 github_fetch', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'skills-seed-'));
  try {
    const seeded = seedSnapshotBundle({ srcRoot: path.join(repoRoot, 'deploy', 'platform-skills'), snapshotRoot: root });
    assert.ok(seeded.activated && seeded.files > 0);
    const skillsDir = activeSnapshotDir({ root });
    assert.equal(skillsDir, seeded.dir);
    const built = await buildSkillTools({ home: '/nonexistent-home', cwd: repoRoot, skillsDir, builtinNames: [] });
    assert.deepEqual(built.errors, [], `loader errors 必须为空: ${JSON.stringify(built.errors)}`);
    const t = built.definitions.find((x) => x.name === 'github_fetch');
    assert.ok(t, `应含 github_fetch，实得 ${built.definitions.map((x) => x.name).join(',')}`);
    assert.equal(t.inputSchema.type, 'object');
    assert.ok(t.inputSchema.properties.url.description.length > 0, 'url 必须带描述（模型唯一的用法说明书）');
    assert.equal(typeof built.executeTool, 'function');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#946 源契约：worker 不传 bundledDir 而传 skillsDir（走 STATION_SKILLS_DIR 挂载根的 active 快照），Dockerfile 不再 COPY skills', () => {
  assert.ok(!/bundledDir\s*:/.test(workerSrc), 'worker 不得再传 bundledDir（bundled 通道退役）');
  assert.ok(workerSrc.includes("process.env.STATION_SKILLS_DIR || '/run/erix/skills'"),
    'worker 的 STATION_SKILLS_DIR 默认必须是挂载根 /run/erix/skills（语义已改为平台技能挂载点）');
  assert.ok(/buildSkillTools\(\{[\s\S]*?\bskillsDir\b/.test(workerSrc), 'buildSkillTools 必须收到 skillsDir');
  const dockerfile = readFileSync(path.join(runnerDir, 'Dockerfile'), 'utf8');
  assert.ok(!/^COPY skills \.\/skills$/m.test(dockerfile), 'Dockerfile 不得再 COPY skills ./skills（技能出镜像）');
});

test('#946 excludeSkillIds：快照里的技能可被逐条排除（市场停用的落盘面判据仍生效）', async () => {
  const { root, skillsDir } = makeSnapshotRoot([{ id: 'market_on', desc: 'ON' }, { id: 'market_off', desc: 'OFF' }]);
  try {
    const base = await buildSkillTools({ home: '/nonexistent-home', cwd: repoRoot, skillsDir, builtinNames: [] });
    const all = base.definitions.map((t) => t.name);
    assert.ok(all.includes('market_on_run') && all.includes('market_off_run'), `前置不成立: ${all.join(',')}`);
    const excluded = await buildSkillTools({ home: '/nonexistent-home', cwd: repoRoot, skillsDir, builtinNames: [], excludeSkillIds: ['market_off'] });
    const names = excluded.definitions.map((t) => t.name);
    assert.ok(!names.includes('market_off_run'), '被排除的技能不得出现在工具面（关了就该调不到）');
    assert.ok(names.includes('market_on_run'), '排除必须逐条，不得连坐别的技能');
    assert.deepEqual(excluded.errors, [], `排除不得产生 error: ${JSON.stringify(excluded.errors)}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
