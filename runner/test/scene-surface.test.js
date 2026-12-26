// 工单 261214-17：场景化（scenes）接进 runner 的工具装配面。
//
// 钉死的五件事（对应工单判据 a–e）：
//   (a) 正常 run 的**声明集**只有直接声明的那批（文件 / shell / notes / recall / `mcp` 网关），
//       **没有** `mcp__*`、也没有技能工具，但多了装载器 `scene_tools`。
//   (b) 正常 run 的**目录**（`catalog()`，走 `systemCatalog` 每轮下发）列出 MCP server 场景 id 与
//       技能场景 id —— 模型只有先在目录里看到 id，才可能调 `scene_tools({scene:<id>})`。
//   (c) 审查 run：声明集只有文件工具，**没有** `scene_tools`，装载器为 `null`，目录为空
//       （工具面 + 路由 + 目录三面一起断，与 recall 的隔离纪律一致）。
//   (d) delegate 子 run 的工具面同样不含 `scene_tools`。
//   (e) 反向自证：把 deferred 场景改成「直接声明」（等价于把所有场景都摊进 selected 且条目不带
//       `exposure:'deferred'`）⇒ (a) 必须变红。
//
// 为什么 (e) 的杠杆是 `exposure` 而不是 `selected`（**不是放宽判据，是引擎形状**）：
//   `createSceneSurface` 的 `catalog()` / `deferredByScene()` / 装载目录全部走
//   `store.resolve(selected)`（`src/tools/scene-surface.js` 的 `scenes()`/`deferred()` 都取
//   `current().scenes` = parts），所以「把场景留在 store 里但不 selected」的场景**既不进目录也装不上**
//   ——本站实测：`selected=['station-core']` 时 `catalog()` 直接是 `undefined`。于是「不让它进声明集」
//   只能靠 `exposure:'deferred'`，`selected` 必须把 deferred 场景也带上（否则能力整个消失）。
//   本文件因此把「所有场景都被声明」这一状态直接构出来当反向钉：判据 (a) 的断言（不含 `mcp__*` 与
//   技能名）在同一份 fixture 上必须变红。下方 K5b 另钉住「生产 selected 确实是 core + 全部场景」，
//   使「有人把 selected 改回只给 core」也被 K5b/本文件 (b) 抓到。
//
// 不连网、不起容器、不跑 runToolLoop：装配 helper 是 `worker.js` 导出的纯函数（同
// `runner/test/recall-wiring.test.js` 用 `buildRecallAssembly` 的写法）；(d) 是源码级锁（同
// `runner/test/delegation.test.js` 的文本判据口径）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildSceneSurface, buildExtraDirectSchemas, buildSkillScenes, CORE_SCENE_ID } from '../worker.js';
import { createScene, SCENE_TOOLS_DEFINITION } from 'erix-agent/tools';

const workerPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'worker.js');
const workerSource = readFileSync(workerPath, 'utf8');

// ---------------------------------------------------------------------------
// fixture：假 schema（真名字，避免与真工具面漂移）+ 两个 deferred 场景（一个带命名空间前缀的
// 外部工具场景、一个技能）。
//
// 切片 3（docs/design/mcp-platform.md §5/§10）：MCP 侧**不再**有 `mcp__*` 的 direct 展开、
// 也没有 per-server 的 deferred 场景（旧 `buildMcpScenes` 已删）——MCP 只剩 `mcp` 一个网关
// 直接声明工具。本文件原来用 `buildMcpScenes` 造的那两个场景改成**本地夹具**：它们要钉的
// 判据（deferred 不进声明集 / 进目录 / 装载后长出来 / 前缀防撞名）与来源无关。
// ---------------------------------------------------------------------------

/** 直接声明集的 schema（名字取真实工具名：文件 / shell / notes / recall / `mcp` 网关本体）。 */
function directSchemas() {
  return ['readFile', 'glob', 'edit', 'writeFile', 'tree',
    'exec', 'note_take', 'note_list', 'recall_read', 'recall_ask', 'mcp',
  ].map((name) => ({ name, description: `${name} desc`, inputSchema: { type: 'object', properties: {} } }));
}

const FILE_ONLY_SCHEMAS = () => ['readFile', 'glob', 'edit', 'writeFile', 'tree']
  .map((name) => ({ name, description: `${name} desc`, inputSchema: { type: 'object', properties: {} } }));

/** 带命名空间前缀的 deferred 场景（`mcp:<server>` 那个形状）：本地夹具，不依赖生产代码。 */
function fakePrefixedScenes({ calls = [] } = {}) {
  const rows = [
    { name: 'mcp__github__fetch', server: 'github', description: 'fetch a repo' },
    { name: 'mcp__github__issue', server: 'github', description: 'file an issue' },
    { name: 'mcp__postgres__query', server: 'postgres', description: 'sql' },
  ];
  const byServer = new Map();
  for (const row of rows) {
    if (!byServer.has(row.server)) byServer.set(row.server, []);
    byServer.get(row.server).push(row);
  }
  return [...byServer.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([server, list]) => createScene({
      id: `mcp:${server}`,
      summary: `${server} 的 deferred 工具（按需装载）`,
      tools: list.map((row) => ({
        name: row.name,
        description: row.description,
        inputSchema: { type: 'object', properties: {} },
        exposure: 'deferred',
        execute: async (input, context) => {
          calls.push({ name: row.name, signal: context?.signal ?? null });
          return { content: `mcp:${row.name}` };
        },
      })),
    }));
}

/** 假的一技能一场景（形状 = `buildSkillTools({perSkillScenes:true})` 的返回条目）。 */
function fakeSkillScene(id, toolNames, exposure = 'deferred') {
  return createScene({
    id,
    summary: `技能 ${id} 的工具`,
    tools: toolNames.map((name) => ({
      name,
      description: `${name} desc`,
      inputSchema: { type: 'object', properties: {} },
      ...(exposure === 'deferred' ? { exposure: 'deferred' } : {}),
      execute: async () => ({ content: `skill:${name}` }),
    })),
  });
}

/** 场景夹具：前缀场景 + 技能场景，全部按 `exposure` 生产（反向自证时摊成直接声明）。 */
function scenesFixture({ exposure = 'deferred' } = {}) {
  const mcpScenes = fakePrefixedScenes();
  // 反向自证用的形态：MCP 条目也被摊成直接声明（等价于「所有场景都直接声明」）。
  const scenes = exposure === 'deferred'
    ? mcpScenes
    : mcpScenes.map((s) => createScene({
      id: s.id,
      summary: s.summary,
      tools: s.definitions.map((d) => ({ ...d, exposure: undefined, execute: async () => ({ content: 'x' }) })),
    }));
  return [...scenes, fakeSkillScene('skill:skill-code-review', ['reviewDiff', 'reviewSummary'], exposure)];
}

const DIRECT_NAMES = ['readFile', 'glob', 'edit', 'writeFile', 'tree', 'exec',
  'note_take', 'note_list', 'recall_read', 'recall_ask', 'mcp'];

// ---------------------------------------------------------------------------
// K1 (a) 正常 run：声明集 = 直接声明 + scene_tools，不含 mcp__* / 技能名
// ---------------------------------------------------------------------------
test('K1 (a) 正常 run 的声明集只有直接声明 + scene_tools', () => {
  const { surface, baseToolSchemas, sceneTools } = buildSceneSurface({
    reviewOnly: false,
    directTools: directSchemas(),
    scenes: scenesFixture(),
  });
  const declared = surface.tools().map((t) => t.name);
  for (const name of ['readFile', 'exec', 'note_take', 'recall_read', 'mcp']) {
    assert.ok(declared.includes(name), `直接声明的工具 ${name} 必须在场，实得 ${declared.join(',')}`);
  }
  assert.deepEqual(declared.sort(), [...DIRECT_NAMES].sort(),
    `声明集必须逐字等于直接声明集（多了谁就是场景漏了 deferred）：${declared.join(',')}`);
  assert.ok(!declared.some((n) => n.startsWith('mcp__')),
    `MCP direct 展开不得再每轮声明，实得 ${declared.filter((n) => n.startsWith('mcp__')).join(',')}`);
  assert.ok(!declared.includes('reviewDiff'), '技能工具不得再每轮声明');
  // baseToolSchemas 的新语义：直接声明集 + `SCENE_TOOLS_DEFINITION`（工单任务二）。
  assert.deepEqual(baseToolSchemas.map((t) => t.name).sort(),
    [...DIRECT_NAMES, 'scene_tools'].sort(), 'baseToolSchemas = 直接声明集 + scene_tools');
  assert.equal(baseToolSchemas.find((t) => t.name === 'scene_tools'), SCENE_TOOLS_DEFINITION,
    '下发的必须是引擎那一份 SCENE_TOOLS_DEFINITION（自带 replay:"safe"，别自己抄一份）');
  assert.notEqual(sceneTools, null, '正常 run 必须有装载器');
});

// ---------------------------------------------------------------------------
// K2 (b) 正常 run：目录列出 MCP server 场景 id 与技能场景 id；装载后从目录消失、进声明集
// ---------------------------------------------------------------------------
test('K2 (b) catalog 列出未装载的 MCP / 技能场景 id，装载后声明集真长出来', async () => {
  const assembly = buildSceneSurface({
    reviewOnly: false,
    directTools: directSchemas(),
    scenes: scenesFixture(),
  });
  const { surface, sceneTools } = assembly;
  const catalog = surface.catalog();
  assert.ok(typeof catalog === 'string' && catalog.length > 0, 'catalog 必须是非空字符串（走 systemCatalog 每轮下发）');
  for (const id of ['mcp:github', 'mcp:postgres', 'skill:skill-code-review']) {
    assert.ok(catalog.includes(id), `目录必须列出场景 id ${id}，实得：\n${catalog}`);
  }
  assert.ok(!surface.tools().some((t) => t.name === 'mcp__github__fetch'),
    '未装载前 mcp__github__fetch 不在声明集');
  const loaded = await sceneTools.executeTool('scene_tools', { scene: 'mcp:github' }, {});
  assert.match(loaded.content, /github/, `装载回执要点名场景，实得 ${loaded.content}`);
  assert.ok(surface.tools().map((t) => t.name).includes('mcp__github__fetch'),
    '装载后下一轮（重算 tools()）必须真声明');
  // 引擎口径（`scene-surface.js` 头注 :21）：`scenes()` / `catalog()` 每轮现算并**反映装载状态**，
  // 一个场景的 deferred 全部装载后它从目录里消失；而 `deferredByScene()` 是**装载目录**（不过滤
  // 已装载，装载器靠 `getLoaded` 自己挡）——两者不能混用，这里各自钉住。
  assert.ok(assembly.loadState.isLoaded('mcp__github__fetch')
    && assembly.loadState.isLoaded('mcp__github__issue'), '整场景装载 ⇒ 两条都进 loadState');
  assert.ok(surface.deferredByScene().has('mcp:github'),
    'deferredByScene 是装载目录（引擎语义：不过滤已装载），装载器自己按 getLoaded 挡');
  assert.ok(!surface.catalog().includes('mcp:github'),
    `已整场景装载的场景要从目录消失，实得：\n${surface.catalog()}`);
  assert.ok(surface.catalog().includes('mcp:postgres') && surface.catalog().includes('skill:skill-code-review'),
    '别的场景仍未装载，目录要留着');
  // 装载后的工具确实能执行（执行路由回到 mcpTool.executeTool / 技能场景自己的 registry）。
  assert.deepEqual((await surface.executeTool('mcp__github__fetch', {}, {})).content,
    'mcp:mcp__github__fetch');
});

// ---------------------------------------------------------------------------
// K3 (c) 审查 run：只有文件工具，装载器为 null，三面一起断
// ---------------------------------------------------------------------------
test('K3 (c) 审查 run 只有文件工具，装载器 null、目录空、不发 scene_tools', () => {
  const { surface, baseToolSchemas, sceneTools } = buildSceneSurface({
    reviewOnly: true,
    directTools: FILE_ONLY_SCHEMAS(),
    scenes: [],
  });
  const declared = surface.tools().map((t) => t.name);
  assert.deepEqual(declared.sort(), ['edit', 'glob', 'readFile', 'tree', 'writeFile'].sort(),
    `审查 run 的声明集只能有文件工具，实得 ${declared.join(',')}`);
  assert.equal(sceneTools, null, '审查 run 不给装载器');
  assert.ok(!baseToolSchemas.some((t) => t.name === 'scene_tools'),
    '审查 run 不下发 scene_tools（工具面）');
  assert.equal(surface.catalog(), undefined, '审查 run 没有目录（不注册 deferred 场景）');
  assert.equal(surface.deferredByScene().size, 0, '审查 run 的装载目录必须为空');
});

// ---------------------------------------------------------------------------
// K4 (d) delegate 子 run 的工具面不含 scene_tools + worker 的路由/装配形状（源码级）
// ---------------------------------------------------------------------------
test('K4 (d) delegate 子 run 不含 scene_tools；子 profile 由 isSubagent 门控（#1301 独立 worker）', () => {
  // issue #1301：子 run 不再是同进程嵌套（worker.js 不再有 `childTools:` 依赖），而是**独立 worker**：
  // 子 profile 的唯一开关是 `isSubagent`（来自 RUN_START.session_kind==='subagent'）。
  assert.equal((workerSource.match(/childTools:/g) ?? []).length, 0,
    '子改独立 worker 后 worker.js 不应再有同进程 childTools 装配');
  // 子走「无场景 + 无装载器」：sceneAssembly 的 reviewOnly 位对 isSubagent 也置真。
  assert.match(workerSource, /reviewOnly:\s*reviewOnly\s*\|\|\s*isSubagent/, '子 run 必须与审查 run 同路（无场景）');
  // 子的直接声明集逐字是「文件 + shell」（不带装载器/note/skills/mcp/recall）。
  assert.match(workerSource,
    /isSubagent\s*\n?\s*\?\s*\[\.\.\.fileTools\.schemas,\s*\.\.\.shellTools\.schemas\]/,
    '子的工具面必须逐字是「文件 + shell」（不带 scene_tools）');
  assert.ok(!/scene_tools|SCENE_TOOLS_DEFINITION/.test(
    workerSource.split('\n').find((l) => l.includes('...fileTools.schemas, ...shellTools.schemas]')) ?? ''),
    '子 run 的直接声明集不含 scene_tools');
  // 执行层白名单：子只允许声明集里的工具（服务端声明层闸之外的第二道）。
  assert.match(workerSource, /isSubagent\s*&&\s*!declaredToolNames\.has/, '子 run 必须有执行层工具白名单');
  // 第五条路由分支：与 delegate / notes / skills / mcp / recall 并列，且受装载器在场性保护。
  assert.match(workerSource,
    /if\s*\(\s*sceneToolsLoader\s*!==\s*null\s*&&\s*options\?\.name\s*===\s*SCENE_TOOLS_DEFINITION\.name\s*\)/,
    'scene_tools 必须有独立路由分支，且以 `sceneToolsLoader !== null` 为门（审查 run 不路由）');
  assert.ok(!/schemas:\s*\[[^\]]*SCENE_TOOLS_DEFINITION/.test(workerSource),
    'scene_tools 不许丢进 createToolRegistry（registry 会先按自己的 schema 校验）');
  assert.match(workerSource, /tools:\s*\(\)\s*=>\s*\[\.\.\.sceneSurface\.tools\(\),\s*\.\.\.extraDirectSchemas\]/,
    'runToolLoop 的 tools 必须是每轮现算的函数');
  assert.match(workerSource, /systemCatalog:\s*\(\)\s*=>\s*sceneSurface\.catalog\(\)/,
    'systemCatalog 必须是每轮现算的函数（引擎 orchestrator.js:1016 要求函数形态）');
  assert.match(workerSource, /perSkillScenes:\s*true/, '技能必须一技能一场景');
  assert.match(workerSource, /exposure:\s*'deferred'/, '场景条目必须显式 deferred（否则既不进目录也装不上）');
});

// ---------------------------------------------------------------------------
// K5 (e) 反向自证：把 deferred 摊成直接声明 ⇒ K1 的断言必须变红
// ---------------------------------------------------------------------------
test('K5 (e) 反向自证：所有场景都摊成直接声明 ⇒ (a) 变红', () => {
  const { surface } = buildSceneSurface({
    reviewOnly: false,
    directTools: directSchemas(),
    scenes: scenesFixture({ exposure: 'direct' }),
  });
  const declared = surface.tools().map((t) => t.name);
  assert.ok(declared.some((n) => n.startsWith('mcp__')),
    '反向钉失效：摊成直接声明后声明集里应当出现 mcp__*（说明 (a) 的判据真的在管这件事）');
  assert.ok(declared.includes('reviewDiff'), '反向钉失效：摊成直接声明后技能工具应当回到每轮声明');
  assert.notDeepEqual(declared.sort(), [...DIRECT_NAMES].sort(), '(a) 的等式断言必须在这份 fixture 下变红');
  assert.equal(surface.catalog(), undefined,
    '摊成直接声明后目录为空（deferred 条目没了）——正是「全量重发」的老形状');
});

// ---------------------------------------------------------------------------
// K5b 生产 selected 的形状：core + 全部场景（且 deferred 场景不带 selected 就彻底消失）
// ---------------------------------------------------------------------------
test('K5b selected 缺省 = core + 全部场景；只给 core 时 deferred 场景既不进目录也装不上', () => {
  const scenes = scenesFixture();
  const prod = buildSceneSurface({ reviewOnly: false, directTools: directSchemas(), scenes });
  assert.deepEqual([...prod.surface.scenes()].map((s) => s.id).sort(),
    [CORE_SCENE_ID, 'mcp:github', 'mcp:postgres', 'skill:skill-code-review'].sort(),
    '生产 selected 必须带上 deferred 场景（否则能力消失）');
  const coreOnly = buildSceneSurface({
    reviewOnly: false, directTools: directSchemas(), scenes, selected: [CORE_SCENE_ID],
  });
  assert.equal(coreOnly.surface.catalog(), undefined,
    '引擎实测：未 selected 的场景不进 catalog（这就是本站不能只 selected core 的理由）');
});

// ---------------------------------------------------------------------------
// K6 `mcp` 网关本体保持 direct；MCP 场景 id = server 名；装载后的执行带 signal 回 mcpTool
// ---------------------------------------------------------------------------
test('K6 `mcp` 网关保持 direct；切片 3 起 MCP 侧不再有 direct 展开与 per-server 场景', async () => {
  const calls = [];
  const scenes = fakePrefixedScenes({ calls });
  assert.deepEqual(scenes.map((s) => s.id), ['mcp:github', 'mcp:postgres'],
    '场景 id = 命名空间前缀 + server 名（按字典序稳定；前缀防与技能 id 撞名）');
  assert.deepEqual(scenes[0].definitions.map((d) => d.name), ['mcp__github__fetch', 'mcp__github__issue']);
  assert.deepEqual(scenes[0].definitions.map((d) => d.exposure), ['deferred', 'deferred'],
    '场景条目必须 deferred（否则又变每轮全量重发）');
  const controller = new AbortController();
  await scenes[0].executeTool('mcp__github__fetch', {}, { signal: controller.signal });
  assert.deepEqual(calls, [{ name: 'mcp__github__fetch', signal: controller.signal }],
    'signal 必须一路带到场景的 execute（#211 口径）');
  const { baseToolSchemas } = buildSceneSurface({
    reviewOnly: false, directTools: directSchemas(), scenes,
  });
  assert.ok(baseToolSchemas.some((t) => t.name === 'mcp'), '网关 `mcp` 本体保持 direct');
  // 源码锁：worker 里不再有 MCP 场景装配（旧 `buildMcpScenes` 已删，标注逐字禁回引）。
  assert.ok(!/buildMcpScenes|createMcpTool|createMcpPool/.test(workerSource),
    'worker.js 不得再引旧 MCP 装配（旧 MCP 通道已退役）');
});

// ---------------------------------------------------------------------------
// K7（评审 PR #1139 的 **blocker**）：装载器 `scene_tools` 必须真的进**每轮回调**的工具面
//
// 缺口形状：`sceneSurface.tools()` 不含 `scene_tools` 自己（装载器不属于任何场景），而回调原本只拼
// `surface.tools() + extraDirectSchemas`，`extraDirectSchemas` 又是「`tools` 里不在 `baseToolSchemas`
// 的那些」⇒ 装载器被过滤掉。后果不是「少一个工具」，是**目录里列着场景却没有任何工具能装载它们**
// （技能与 `mcp__*` 彻底消失）。K1 只看 `baseToolSchemas`、K2 直接调装载器，两条都抓不到。
// ---------------------------------------------------------------------------
test('K7 装载器必须进每轮回调：normal run 有 scene_tools，审查 run 一个都不给', () => {
  const scenes = scenesFixture();
  const normal = buildSceneSurface({ reviewOnly: false, directTools: directSchemas(), scenes });
  const extraNormal = buildExtraDirectSchemas({
    baseToolSchemas: normal.baseToolSchemas, tools: [...normal.baseToolSchemas], sceneToolsLoader: normal.sceneTools,
  });
  // 真链路里 `runToolLoop` 收到的就是这一份（`tools: () => [...surface.tools(), ...extraDirectSchemas]`）。
  const perRound = [...normal.surface.tools(), ...extraNormal].map((t) => t.name);
  assert.ok(perRound.includes('scene_tools'),
    `每轮工具面必须含 scene_tools，否则目录里的场景一个都装不上；实得：${perRound.join(', ')}`);
  assert.equal(perRound.filter((n) => n === 'scene_tools').length, 1, 'scene_tools 不许重复声明');

  const review = buildSceneSurface({ reviewOnly: true, directTools: FILE_ONLY_SCHEMAS(), scenes: [] });
  const extraReview = buildExtraDirectSchemas({
    baseToolSchemas: review.baseToolSchemas, tools: [...review.baseToolSchemas], sceneToolsLoader: review.sceneTools,
  });
  const reviewPerRound = [...review.surface.tools(), ...extraReview].map((t) => t.name);
  assert.ok(!reviewPerRound.includes('scene_tools'), '审查 run 的每轮面不得有 scene_tools');

  // 源码锁：生产链路必须用这个 helper（有人改回 `tools.filter(...)` 就红）。
  assert.match(workerSource, /buildExtraDirectSchemas\(\{ baseToolSchemas, tools, sceneToolsLoader \}\)/,
    'startRun 必须用 buildExtraDirectSchemas 算 extraDirectSchemas（手写 filter 会漏掉装载器）');
});

// ---------------------------------------------------------------------------
// K8：场景 id 全局唯一 —— MCP server 名与技能 id 撞名时**不许打死 run**
// ---------------------------------------------------------------------------
test('K8 带前缀场景与技能同名 ⇒ 两个前缀不同，装配不抛', () => {
  const mcpScenes = fakePrefixedScenes();
  const skillScene = fakeSkillScene('skill:github', ['ghIssue']);
  assert.doesNotThrow(() => buildSceneSurface({
    reviewOnly: false, directTools: directSchemas(), scenes: [...mcpScenes, skillScene],
  }), 'MCP server `github` 与技能 `github` 同名时，装配必须仍然成功（前缀保证 id 不同）');
});

// ---------------------------------------------------------------------------
// K9（真机回归 0.1.86）：技能场景必须能**从引擎真实产物**改名——`createScene` 的 `definitions`
// **不带 execute**（它把 execute 收进内部按名分发表），拿它再喂一次 `createScene` 会当场 TypeError
// ⇒ worker 起不来 ⇒ `worker_crashed`（真机症状：装了任何技能，每次 run 都崩，重试三次后 failed）。
// 本文件其余 fixture 自己造带 execute 的工具，**正是这个盲区**（评审 nit 指的就是它）。
// ---------------------------------------------------------------------------
test('K9 技能场景改名：引擎真实产物（definitions 无 execute）必须被接受且装载后可执行', async () => {
  // 用真 `createScene` 造一个「已建好的场景」，与 `buildSkillTools({perSkillScenes:true})` 同形。
  const built = createScene({
    id: 'echo-probe',
    summary: 'echo 探针',
    tools: [{
      name: 'echo_probe',
      description: 'echo back',
      inputSchema: { type: 'object', properties: { msg: { type: 'string' } } },
      exposure: 'deferred',
      execute: async (input) => ({ content: `echo:${input?.msg}` }),
    }],
  });
  assert.equal(typeof built.definitions[0].execute, 'undefined',
    '前提：引擎的 definitions 不带 execute（本判据的全部意义就在这里）');

  const scenes = buildSkillScenes([built]);
  assert.deepEqual(scenes.map((s) => s.id), ['skill:echo-probe'], 'id 加 skill: 前缀');
  const { surface, sceneTools } = buildSceneSurface({
    reviewOnly: false, directTools: directSchemas(), scenes,
  });
  assert.ok(String(surface.catalog()).includes('skill:echo-probe'), '目录里要点名 skill:echo-probe');
  const loaded = await sceneTools.executeTool('scene_tools', { scene: 'skill:echo-probe' }, {});
  assert.match(String(loaded.content), /skill:echo-probe/, '装载回执要点名场景');
  assert.ok(surface.tools().some((t) => t.name === 'echo_probe'), '装载后必须真声明 echo_probe');
  const out = await surface.executeTool('echo_probe', { msg: 'scene-ok' }, {});
  assert.equal(out.content, 'echo:scene-ok', '执行必须桥回原场景的 executeTool（不是丢失/占位）');
});
