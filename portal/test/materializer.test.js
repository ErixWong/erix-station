import assert from 'node:assert/strict';
// 单测：materializer.js（渲染 / manifest generation / 原子写 / 幂等 / 删除清理）+ fsutil 原子写。
// P5 去项目化（directory-as-project §5）：项目级物化退役——平台文件 = 家目录骨架 +
// FDE 级 ~/.erix/ports.json；旧项目脚手架靠 stale 清理（manifest 机制）自然移除。
// 隔离约定（docs/testing.md §2.1）：注入临时目录，不碰真实 /srv/erix/users。
import test, { afterEach } from 'node:test';
import { mock } from 'node:test';
import { spawnSync } from 'node:child_process';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  renderConfigJson,
  renderPortsJson,
  renderCapabilitiesJson,
  renderManifest,
  renderHomeAgentsMd,
  buildFilePlan,
  createMaterializer,
  runMaterializerOnce,
  rebuildAllFdes,
  hostPathFor,
  isPlatformManagedPath,
  CONTAINER_HOME,
} from '../src/materializer.js';
import { atomicWriteFile, sha256, commitTempFile, writeTempFile } from '../src/fsutil.js';
import { previewAllocationPlan, PREVIEW_PORTS, PREVIEW_PORT_COUNT } from '../src/portalloc.js';

// 宿主侧属主跟随进程身份（同 portal/test/git-cli-config.test.js 顶部口径）：生产是
// `uid/gid = fdeUid/fdeGid`（portal/src/materializer.js:441-442 默认 1000），而测试里的 chown
// 只能落在自己的 euid/所属组上，所以这里取进程自身（硬编码 1000 在 uid≠1000 的 runner 上
// 会刷 chown 告警、属主也不是配置声称的那个）。
const SELF_UID = process.getuid?.() ?? 1000;
const SELF_GID = process.getgid?.() ?? 1000;

// ---- 夹具生命周期：mkdtemp 与注册 rm 必须在同一条用例内闭环（#880）----
// tmpDirs 只收本单点名的 pinproxy-* 夹具（mat-test-* 那批由各自 finally 收尾，本单不动）；
// 漏一个就会在 /tmp 留下 pinproxy-*，而 scripts/check-tmp-hygiene.mjs 正是数这个名字。
const tmpDirs = [];
function trackTmp(dir) {
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    // rmSync 必须是真语句：注释掉它 while 就空转成死循环（#880 批一踩过）。
    fs.rmSync(tmpDirs.pop(), { recursive: true, maxRetries: 3 });
  }
});

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mat-test-'));
}

const ALLOC = { scope: 'project', port: 4016, role: 'frontend', run_id: null, url: 'https://alice-p-4016.fde.erix.vip', exposure: 'private', state: 'allocated' };

function snapshot(overrides = {}) {
  return {
    fdeName: 'alice',
    baseDomain: 'localhost',
    llmBaseUrl: 'http://llm.localhost:8090',
    generation: 1,
    allocations: [],
    materializedAt: new Date('2026-09-12T08:30:00.000Z'),
    ...overrides,
  };
}

test('renderConfigJson：占位 key + endpoint（erix-agent v0.3.5 slots 嵌套格式）+ 三 slot', () => {
  const obj = JSON.parse(renderConfigJson({ llmBaseUrl: 'http://llm.localhost:8090' }));
  assert.equal(obj.slots.default.apiKey, 'erix-placeholder');
  assert.equal(obj.slots.default.endpoint, 'http://llm.localhost:8090/v1');
  assert.equal(obj.slots.audit.apiKey, 'erix-placeholder');
  assert.equal(obj.slots.fold.apiKey, 'erix-placeholder');
  assert.equal(obj.slots.default.model, 'deepseek-flash'); // 占位即兜底：须为 relay 真实支持的模型名（#79）
});

test('renderPortsJson：#361 schema 2 —— 只载分配事实（block 范围 + 逐条 port/url/in_use），使用面幻觉字段全剃', () => {
  const obj = JSON.parse(
    renderPortsJson({
      fdeName: 'alice',
      generation: 42,
      allocations: [ALLOC],
      observedPorts: [],
    }),
  );
  assert.equal(obj.schema, 2);
  assert.equal(obj.fde, 'alice');
  assert.equal(obj.generation, 42);
  assert.equal(obj.project, undefined, 'FDE 级文件不再按项目分组');
  assert.deepEqual(obj.block, { start: ALLOC.port, end: ALLOC.port });
  assert.equal(obj.allocations.length, 1);
  assert.equal(obj.allocations[0].port, 4016);
  // 任何一条 allocation 进 ports.json 都必须带 url（#240 起把这条口径钉死在渲染层）
  assert.deepEqual(obj.allocations.map((a) => a.url), [ALLOC.url]);
  // schema 2 剃除项：这些字段是 P5 后的使用面幻觉，谁回来都算回归
  for (const gone of ['scope', 'role', 'run_id', 'exposure', 'state']) {
    assert.equal(obj.allocations[0][gone], undefined, `${gone} 已剃除，不得回归`);
  }
});

test('renderPortsJson：in_use 咨询位三态 —— true（新鲜观测命中）/ false（未命中）/ null（无观测数据 ≠ 空闲）', () => {
  const allocs = [
    { port: 22000, url: 'u0' },
    { port: 22001, url: 'u1' },
  ];
  const withObs = JSON.parse(renderPortsJson({ fdeName: 'a', generation: 1, allocations: allocs, observedPorts: [22000] }));
  assert.deepEqual(withObs.allocations.map((a) => a.in_use), [true, false]);
  const noObs = JSON.parse(renderPortsJson({ fdeName: 'a', generation: 1, allocations: allocs }));
  assert.deepEqual(noObs.allocations.map((a) => a.in_use), [null, null], '缺 observedPorts ⇒ null：不能把「不知道」写成「空闲」');
  const empty = JSON.parse(renderPortsJson({ fdeName: 'a', generation: 1, allocations: [], observedPorts: [] }));
  assert.equal(empty.block, null, '无分配 ⇒ 无范围');
});

// issue #240：开户预分配 10 条 FDE 级预览域名后，ports.json 就是「告知」的第一落点
// （第二落点是 runner 的 SYSTEM_PROMPT）。口径不放宽：10 条全在、每条都带 url。
const PREVIEW_ALLOCS = previewAllocationPlan({
  fdeName: 'alice',
  baseDomain: 'fde.erix.vip',
  publicBaseUrl: 'http://station.fde.erix.vip:8090',
}).map((p) => ({
  scope: p.scope, port: p.port, role: p.role, run_id: null, url: p.url, exposure: p.exposure, state: p.state,
}));

test('renderPortsJson：#240 预分配的 10 条预览域名全部出现，且**每条都带 url**；block = 整段范围', () => {
  const obj = JSON.parse(renderPortsJson({ fdeName: 'alice', generation: 7, allocations: PREVIEW_ALLOCS, observedPorts: [] }));
  assert.deepEqual(obj.allocations.map((a) => a.port), PREVIEW_PORTS, '端口 4000–4009 一条不缺');
  assert.equal(obj.allocations.length, 10);
  assert.deepEqual(obj.block, { start: Math.min(...PREVIEW_PORTS), end: Math.max(...PREVIEW_PORTS) });
  for (const a of obj.allocations) {
    assert.equal(typeof a.url, 'string');
    assert.ok(a.url && a.url.length > 0, `端口 ${a.port} 的条目必须带 url（agent 永不自行拼 URL）`);
    assert.equal(a.url, `http://alice-p-${a.port}.fde.erix.vip:8090`);
    assert.equal(a.in_use, false, '无命中观测 ⇒ 明确 false（非 null）');
  }
});

test('runMaterializerOnce：#240 开户写入的 10 行落进盘上 ~/.erix/ports.json（读侧 SQL 口径不变）', async () => {
  const root = tmpdir();
  const pool = {
    async query(sql) {
      if (sql.includes('FROM users')) return { rows: [{ id: 'u1', fde_name: 'alice' }] };
      if (sql.includes('FROM port_allocations')) return { rows: PREVIEW_ALLOCS.map((a) => ({ ...a })) };
      if (sql.includes('UPDATE materialize_outbox SET state =')) return { rows: [] };
      throw new Error(`unexpected pool query: ${sql}`);
    },
    async connect() {
      return {
        async query(sql) {
          if (sql === 'BEGIN' || sql === 'COMMIT') return { rows: [] };
          if (sql.includes('RETURNING o.id')) return { rows: [{ id: 'outbox-1', fde_id: 'u1', revision: 1, op: 'upsert' }] };
          if (sql.startsWith('UPDATE materialize_outbox')) return { rows: [] };
          throw new Error(`unexpected client query: ${sql}`);
        },
        release() {},
      };
    },
  };
  try {
    const result = await runMaterializerOnce(pool, {
      userSpaceRoot: root,
      llmPublicBaseUrl: 'http://llm.localhost:8090',
      baseDomain: 'fde.erix.vip',
    });
    assert.deepEqual(result, { processed: 1, claimed: 1 });
    const ports = JSON.parse(fs.readFileSync(path.join(root, 'alice', 'home', '.erix', 'ports.json'), 'utf8'));
    assert.equal(ports.allocations.length, 10, '盘上 ports.json 必须是 10 条');
    assert.deepEqual(ports.allocations.map((a) => a.port), PREVIEW_PORTS);
    assert.deepEqual(ports.allocations.map((a) => a.url), PREVIEW_PORTS.map((p) => `http://alice-p-${p}.fde.erix.vip:8090`));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('renderHomeAgentsMd：端口指引指向 FDE 级 ~/.erix/ports.json（不再提项目级 .erix/ports.json）', () => {
  const md = renderHomeAgentsMd({ fdeName: 'alice' });
  assert.match(md, /~\/\.erix\/ports\.json/);
  assert.doesNotMatch(md, /projects\/<project>\/\.erix\/ports\.json/);
  // #240 引入、#246 交付①改口径：告知的是「段由平台分配 + `~/.erix/ports.json` 是唯一真相」。
  // 为什么不再断言具体端口窗口（旧断言是 /4000–4009/）：号池里每个 FDE 拿哪一段是运行时决定的，
  // 把区间抄进家目录 AGENTS.md 就是「第二份清单」，必然与盘上的 ports.json 漂移（#246 的病灶）。
  assert.match(md, /分配一整段/, 'AGENTS.md 必须写明预览端口段由平台分配（不再是人人同一段）');
  assert.match(md, new RegExp(`默认 ${PREVIEW_PORT_COUNT} 条`), '默认块大小必须与 portal 侧常量一致（不在测试里重打一遍）');
  assert.match(md, /唯一真相/, '必须把 ports.json 钉成唯一真相');
  assert.match(md, /不要凭记忆猜端口|不要自己挑/, '必须挡住 agent 自选端口');
  assert.match(md, /0\.0\.0\.0/, 'dev server 绑 0.0.0.0 的硬约定不能丢（规格 §8.4）');
  assert.doesNotMatch(md, /\b4\d{3}\b/, '不得再出现 #240 时代的固定窗口 4000–4009');
  assert.doesNotMatch(md, /\b22000\b/, '也不得把号池边界抄进 AGENTS.md（同样是第二份清单）');
});

test('renderHomeAgentsMd：clone 指引并入 FDE 级（平台不 clone / 空目录 clone . / git init）', () => {
  const md = renderHomeAgentsMd({ fdeName: 'alice' });
  assert.match(md, /## clone 方式/);
  assert.match(md, /git clone <地址> \./);
  assert.match(md, /git init/);
  assert.doesNotMatch(md, /<repo_url>/);
});

// GitHub 连通性告知（2026-10-24）：工位 agent 因 DNS 把 github 指到不可达旧边缘而 clone 六连败，
// 退化成 tarball 快照（丢历史）且把自建代理写进不持久的 /tmp——这一节钉的就是当时的四个认知缺口：
// 先查解析、自己探可用 IP、代理放 ~/bin 保历史 fetch、tarball 只是无历史兑底。
test('renderHomeAgentsMd：GitHub 拉取节存在且把「先查解析/探可用 IP/平台代理保历史/快照兑底」写清', () => {
  const md = renderHomeAgentsMd({ fdeName: 'alice' });
  assert.match(md, /## GitHub 拉取：clone 超时先查解析/, '必须有一节把「超时≠断网」的定性钉在标题里');
  assert.match(md, /--resolve github\.com:443:<候选IP>/, '必须给可直接执行的探 IP 判据命令');
  assert.match(md, /python3 ~\/bin\/github-pinproxy\.py/, '必须指向平台下发的代理脚本本体（不让每个 session 现发明）');
  assert.match(md, /脚本放 `~\/bin` 不放 `\/tmp`/, '自己另写时也必须放持久层（/tmp 不持久）');
  assert.match(md, /http\.proxy=http:\/\/127\.0\.0\.1:<端口>.*fetch/s, '必须给出保完整历史的 fetch 口径');
  assert.match(md, /tar\.gz\/HEAD/, '必须写 codeload 快照兑底');
  assert.match(md, /没有 ssh 客户端/, '必须堵住 SSH 备选路径的幻想');
});

// 代理脚本本体随 buildFilePlan 下发（同 AGENTS.md 同通道），并归入平台管理路径——
// 否则要么没人有脚本可用，要么 stale 清理会把用户自己放 ~/bin 的其它文件当平台文件误删。
test('buildFilePlan：下发 ~/bin/github-pinproxy.py 且归入平台管理路径；脚本可编译', () => {
  const files = buildFilePlan({
    fdeName: 'alice',
    baseDomain: 'example.test',
    llmBaseUrl: 'http://llm.example.test:4000',
    allocations: [],
    root: '/tmp/unused',
    generation: 1,
  });
  const entry = files.find((f) => f.containerPath === '/home/erix/bin/github-pinproxy.py');
  assert.ok(entry, 'file plan 必须包含钉位代理脚本');
  assert.ok(isPlatformManagedPath('/home/erix/bin/github-pinproxy.py'), '脚本路径必须归平台管理（stale 清理误删保护面）');
  assert.ok(!isPlatformManagedPath('/home/erix/bin/my-tool.py'), '用户自建 ~/bin 下其它文件不得被判成平台文件');
  assert.match(entry.content, /127\.0\.0\.1/, '只监听回环');
  assert.match(entry.content, /CONNECT/, 'CONNECT 隧道定位');
  // 语法面：有 python3 就真编译一遍；没有就只钉形状（CI ubuntu-latest 有 python3）。
  const py = spawnSync('python3', ['-c', 'import py_compile,sys; py_compile.compile(sys.argv[1], doraise=True)'], { input: undefined });
  if (py.error === undefined) {
    const f = path.join(trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), 'pinproxy-'))), 'p.py');
    fs.writeFileSync(f, entry.content);
    const r = spawnSync('python3', ['-m', 'py_compile', f]);
    assert.equal(r.status, 0, `代理脚本必须能被 python3 编译：${r.stderr}`);
  }
});

// issue #359 P0c：`~/AGENTS.md` 的 git 段必须写「收工纪律」——工作台的 git 状态灯（D9）是给用户看的，
// 容器里的 agent 看不见灯；不把要求写进它读的那份，就没人真正把改动落进 git（平台零 git 写操作，
// `worker.js:270` 只 init 不 commit）⇒ 灯会长期红/黄而 AI 完全不主动收工。本测试钉三条要求的**语义**，
// 改字可以、改口径不行。
test('renderHomeAgentsMd：git 段必须有收工纪律（#359 P0c：平台不代提交，靠 agent 提交）', () => {
  const md = renderHomeAgentsMd({ fdeName: 'alice' });
  // ① 平台不代提交 + 只 init（对齐 worker.js ensureGitRepo 的真实行为，不得写成“平台会替你提交”）
  assert.match(md, /不替你提交/, '必须声明平台不代提交');
  // ② 收工即 commit / push，且**未跟踪与已修改同罪**（#359 §1 裁定的根口径）
  assert.match(md, /收工即提交/);
  assert.match(md, /git commit/);
  assert.match(md, /git push/);
  assert.match(md, /未跟踪/);
  // ③ 多仓库逐个提交：不写这句，agent 会在父目录（#359 §4.0 的空壳仓库）提交而自认为已完事
  assert.match(md, /逐个仓库/);
  assert.match(md, /不包含/);
  // ④ 无远端 ⇒ 提醒用户配（不写则黄态永远无法转为绿）
  assert.match(md, /还没有远端/);
});

// ---------------------------------------------------------------------------
// issue #257 + #258（工单 feat-261012-01）+ #262（工单 fix-261012-02）：`~/AGENTS.md` = 平台约束的**单一真相**。
// 为什么钉这一节：2026-10-12 夜班真机演练 §三（记录已移出仓库）里，一个最普通的前后端分离应用要
// 满足 6 条才能被外部浏览器用起来，其中 3 条根本没告知——当时靠人发第 3、4 条消息才修通（drill 记录是
// 当时的事实，作为历史记录不改）。
// 决策者定的落点是「结构化」（不是省 token）：要求链全写在下发的 `~/AGENTS.md` 里（#262 起 7 条、#285 起 **8 条**），runner 的
// `SYSTEM_PROMPT` 只留「先读它」的强制指针（定稿：#258 `#issuecomment-6117800165`）。
// 第 7 条（应用自己的登录态不要用 Cookie）来自 R-2 演练：r2-app 用 cookie 会话死了、r1-app 用 Authorization
// 头活着，差异纯靠运气（#262）；#263 已证伪「只有部分方法被剥」的半通猜想——边缘对 `Cookie` 头全方法剥除。
// 第 8 条（告知义务：报「服务已起」必须给出完整可点预览 URL）来自 issue #285：前 7 条缺一条会挂一种，
// 第 8 条缺了不挂但用户拿不到能点的地址（预览链路最后一公里断在对话里）——所以它**不进错误形态对照表**。
// ⇒ 这一节从此是「应用侧要求链」的唯一可读面：锚点被删就等于告知面回归到 #257/#258（以及 #262 / #285）那个缺口。
// ---------------------------------------------------------------------------

/** 抠出「预览访问」整节（从 `## 预览访问` 到下一个 `## ` 标题）——按节断言，不靠关键词跳行凑齐。 */
function previewAccessSection(md) {
  const lines = md.split('\n');
  const start = lines.findIndex((l) => l.startsWith('## 预览访问'));
  assert.notEqual(start, -1, 'AGENTS.md 必须有「## 预览访问」这一节（#257/#258 的单一真相落点）');
  assert.match(lines[start], /这 8 条/, '节标题必须把「8 条」钉住（#258 那张表的 6 条 + #262 的第 7 条 + #285 的第 8 条）');
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => l.startsWith('## '));
  const section = (end === -1 ? rest : rest.slice(0, end)).join('\n');
  assert.ok(section.length > 600, '预览访问节不该是空壳');
  return section;
}

test('renderHomeAgentsMd：预览访问节把 8 条要求链逐条写清（#257/#258 + #262 + #285）', () => {
  const section = previewAccessSection(renderHomeAgentsMd({ fdeName: 'alice' }));
  const items = section.split('\n').filter((l) => /^\d\. /.test(l));
  assert.equal(items.length, 8, `要求链恰好 8 条（#262 之前 6 条、#285 之前 7 条），实际 ${items.length} 条`);

  // 引言必须与节标题同步数，且自带「第 8 条是告知义务、不是一种挂法」那句括号补充（#285）：
  // 没有它，读者会把「缺一条就有一种挂法」误当成第 8 条也是可用性前提。
  assert.match(section, /下面 8 条全在你这一侧/, '引言的条数必须跟着节标题一起改（标题 8 / 引言 7 = 半个真相）');
  assert.match(section, /缺一条就有一种挂法（第 8 条缺了不会挂，但用户拿不到能点的地址）/, '引言必须钉住第 8 条的性质：告知义务，不是故障形态');

  // ① 端口不发明（清单是唯一真相）
  assert.match(items[0], /端口从 `~\/\.erix\/ports\.json` 取/, '① 端口来源必须写死到清单文件');
  assert.match(items[0], /不要发明端口/, '① 必须挡住「自己编一个端口」');
  // ② 监听地址
  assert.match(items[1], /监听 `0\.0\.0\.0`/, '② 绑 0.0.0.0 的硬约定（规格 §8.4）');
  assert.match(items[1], /127\.0\.0\.1/, '② 必须给出错法（绑 127.0.0.1）长什么样');
  // ③ dev server 主机白名单（#257）：窄范围优先 + 不许一把梭 + 配置项名字按框架不同
  assert.match(items[2], /主机白名单/, '③ 必须点名「主机白名单」这件事');
  assert.match(items[2], /该条分配记录里的 `url`/, '③ 白名单条目必须从分配记录的 url 取（不是拍脑袋填 host）');
  assert.match(items[2], /窄范围优先/, '③ 必须要求窄范围优先');
  assert.match(items[2], /整棵子域/, '③ 后缀匹配必须说清它放开整棵子域');
  assert.match(items[2], /`allowedHosts: true`/, '③ 必须点名 `allowedHosts: true` 这种一把梭');
  assert.match(items[2], /"all"|'all'/, '③ 同上（webpack 侧写的是 all）');
  assert.match(items[2], /Vite 是 `server\.allowedHosts`/, '③ 必须给 Vite 的真实配置项名');
  assert.match(items[2], /webpack[^。]*是 `devServer\.allowedHosts`/, '③ 必须给 webpack-dev-server 的真实配置项名');
  assert.match(items[2], /各框架不同/, '③ 必须说明配置项名字因框架而异');
  assert.match(items[2], /其它框架按你实际用的版本核实/, '③ 必须要求对其它框架按实际版本核实');
  assert.match(items[2], /别一律叫 `allowedHosts`/, '③ 必须禁止把非同名配置项统一叫 allowedHosts');
  // ④ 跳预览端口调用要带凭据（#258）：通行凭证是 host-only HttpOnly cookie
  assert.match(items[3], /跨预览端口调用要带凭据/, '④ 必须要求带凭据');
  assert.match(items[3], /credentials:'include'/, '④ 必须给 fetch 的具体写法');
  assert.match(items[3], /host-only/, '④ 必须说明凭证是 host-only（每个预览 host 一份）');
  assert.match(items[3], /HttpOnly/, '④ 必须说明凭证是 HttpOnly（所以不能靠 JS 读 cookie，只能带凭据）');
  assert.match(items[3], /preview_ticket_required/, '④ 必须给出被边缘拒时的错误码');
  // ⑤ 后端 CORS（#258）：不能回 *，预检不带凭据要在鉴权之前
  assert.match(items[4], /CORS 不能回 `\*`/, '⑤ 必须禁止 ACAO 回 `*`');
  assert.match(items[4], /回显请求的 `Origin`/, '⑤ 必须要求回显 Origin');
  assert.match(items[4], /Access-Control-Allow-Credentials: true/, '⑤ 必须给凭据头名与取值');
  assert.match(items[4], /Vary: Origin/, '⑤ 必须要求 Vary: Origin（否则缓存串源）');
  assert.match(items[4], /OPTIONS[\s\S]{0,40}不带凭据[\s\S]{0,40}鉴权[\s\S]{0,10}之前/, '⑤ 必须写明预检不带凭据、要在鉴权前直接答（#241 的实病）');
  // ⑥ 每条 host 各需一次放行（#247 未完，现阶段靠用户逐条点）
  assert.match(items[5], /每条预览 host 各需一次放行/, '⑥ 必须写明逐 host 各自放行');
  assert.match(items[5], /前端那条 host 有票 ≠ 后端那条也有票/, '⑥ 必须拆穿「前端有票 ≠ 后端有票」这个误判');
  assert.match(items[5], /打开预览/, '⑥ 必须给出用户实际要做的那个动作');
  // ⑦ 应用自己的登录态不要用 Cookie（#262，措辞 = 决策者在 #262 评论里的定稿）。这些锚点是「告知面已补」
  // 的唯一证据：删任何一条，R-2 那个「登录成功但永远未登录」的坑就重新张开。
  assert.match(items[6], /应用自己的登录态不要用 Cookie/, '⑦ 必须点名「应用自己的登录态不要用 Cookie」');
  assert.match(items[6], /剥掉整个请求的 `Cookie` 头/, '⑦ 必须说清剥的是整个 `Cookie` 头（不按名字挑）');
  assert.match(items[6], /所有方法一致/, '⑦ 必须是全剥口径（#263 已证伪「半通」猜想，写回半通就是假告知）');
  assert.match(items[6], /by design/, '⑦ 必须写明这是设计行为（否则 agent 会当平台 bug 去报障）');
  assert.match(items[6], /`Set-Cookie` 能种上/, '⑦ 必须解释「能种上但带不回来」这个最易误判的中间态');
  assert.match(items[6], /POST 登录成功、GET 立刻 401\/未登录/, '⑦ 必须给出真实故障形状（r2-app 就是这么死的）');
  assert.match(items[6], /token 放进\*\*响应体\*\*/, '⑦ 正确做法上半段：token 从响应体下发');
  assert.match(items[6], /`localStorage` 保存/, '⑦ 必须给出 token 的存放位置');
  assert.match(items[6], /`Authorization: Bearer <token>`/, '⑦ 必须给出后续请求的凭证写法');
  // 排他说明：缺了它，④（要带 credentials）与 ⑦（cookie 没用）在读者眼里就是自相矛盾。
  assert.match(items[6], /`credentials:'include'`[\s\S]{0,20}只服务于平台票据 cookie 的放行判定/, '⑦ 必须自带「④ 的 credentials 只服务平台票据」的排他说明');
  assert.match(items[6], /不改变本条/, '⑦ 必须明确 ④ 不削弱本条结论');
  // ⑧ 报「服务已起」时必须把用户能点的完整 URL 说出来（issue #285，措辞 = 决策者定稿）。这一条不挡任何一种
  // 故障（链在容器里是通的），它挡的是「告知断在对话里」：用户拿着一个裸端口号仍然到不了应用。
  assert.match(items[7], /报「服务已起」时[\s\S]{0,20}把用户能点的那个地址说出来/, '⑧ 必须把告知义务钉在「报服务已起」这个时机上');
  assert.match(items[7], /从 `~\/\.erix\/ports\.json` 里取/, '⑧ 地址来源必须仍是清单文件（不得自己拼 URL）');
  assert.match(items[7], /\*\*`url` 原值\*\*/, '⑧ 必须要求用清单里的 `url` 原值（拼/改/缩写都是第二份真相）');
  assert.match(items[7], /在回复里给出\*\*完整 URL\*\*/, '⑧ 必须明写「完整 URL」这个交付形状');
  assert.match(items[7], /`markdown 链接`/, '⑧ 必须要求给成 markdown 链接（用户能点才算送达）');
  assert.match(items[7], /\*\*不要只报端口号\*\*/, '⑧ 必须禁掉「只报端口号」这个现网形状');
  assert.match(items[7], /对外入口不是 `:<端口>`/, '⑧ 必须给出“为何裸端口号没意义”的理由（只写形状、不写号）');
  assert.match(items[7], /门户「打开预览」放行/, '⑧ 必须提醒该地址还需从门户放行（否则用户点了还是 403）');
  assert.match(items[7], /且按第 6 条\*\*每条 host 各需一次\*\*/, '⑧ 逐 host 放行必须**回指第 6 条**，不另起一句重述（同一规则只住一处）');
  assert.match(items[7], /前后端分离应用要分别放行两次/, '⑧ 必须给出前后端分离场景的实际后果（两次）');
  // 第 8 条是告知义务，不是一种错误形态 ⇒ 对照表不得多出回指它的行（#285 定稿：表不加行）。
  assert.doesNotMatch(section, /（第 8 条）/, '错误形态对照表不得出现「（第 8 条）」——第 8 条不是错误形态');
});

test('renderHomeAgentsMd：预览访问节给出错误形态对照（谁给的答案 → 改哪一侧）', () => {
  const section = previewAccessSection(renderHomeAgentsMd({ fdeName: 'alice' }));
  // 三种真实形态（文本形状取自 portal/src/preview.js:313 + http.js:69 errorBody 与 Vite 自带文案）
  assert.match(section, /Blocked request\. This host[\s\S]{0,30}is not allowed/, '必须是 dev server 真实文案（模型 grep 得到）');
  assert.match(section, /\{"error":\{"code":"preview_ticket_required"/, '必须是平台边缘真实 JSON 体形状（errorBody）');
  assert.match(section, /502 Bad Gateway/, '必须覆盖 502（放行 ≠ 有人监听）');
  assert.match(section, /应用给的/, '必须把「Blocked request」归给应用（否则 agent 去改平台）');
  assert.match(section, /平台边缘给的/, '必须把「preview_ticket_required」归给平台边缘');
  assert.match(section, /没人在监听/, '必须把 502 归因到没监听');
  // #258 的附带坑：错误被渲染成 [object Object] 后真实原因全丢
  assert.match(section, /\[object Object\]/, '必须提醒不要把响应对象直接塞进模板');
  assert.match(section, /`code` \/ `message`/, '必须要求把 code/message 显式渲染出来');
  // #262 新增形态：cookie 会话被边缘剥光。归属必须钉在「边缘剥 cookie」，且与平台缺票的 403 分清——
  // R-2 里这条被当成平台鉴权问题查过一轮，全是白工。
  assert.match(section, /`POST` 登录成功、随后 `GET` 变未登录\/401/, '必须把「POST 登录成功、GET 变未登录」写进错误形态对照');
  assert.match(section, /应用自己的 cookie 会话被边缘剥光/, '必须把这一形归因到「边缘剥 cookie」，而不是应用代码或平台鉴权');
  assert.match(section, /（第 7 条）/, '对照表新行必须回指第 7 条（否则读者不知道去哪看正确做法）');
  assert.match(section, /不是平台鉴权问题[\s\S]{0,80}preview_ticket_required/, '必须用平台缺票的真实形态做反例，防「去改平台」的误修');
});

test('renderHomeAgentsMd：预览访问节不出现端口数字与区间，全文不出现伞域字面量（#257 红线）', () => {
  const md = renderHomeAgentsMd({ fdeName: 'alice' });
  const section = previewAccessSection(md);
  // 端口号是生成值（#246 号池）：新节里连一个 4-5 位数字都不许出现（0.0.0.0 / 127.0.0.1 / 403 / 502 不在其中）。
  // `~/AGENTS.md` 不再物化（约定只注入、不落盘，#1260 F1）⇒ 原先唯一合法四位数 `0644`（文件权限）已退役，
  //   全文四位数（端口号 / 号池边界 / 任何 4-5 位数字）一律不得出现。
  assert.deepEqual(md.match(/\b\d{4,5}\b/g) || [], [],
    '全文四位数一律不得出现（端口号 / 号池边界 / 任何 4-5 位数字）；`0644` 文件权限已随「约定不再物化、只注入」退役');
  assert.doesNotMatch(section, /\b\d{4,5}\b/, `预览访问节不得出现任何 4-5 位数字：${section}`);
  assert.doesNotMatch(section, /\b\d{4,5}\s*[–—-]\s*\d{4,5}\b/, '不得出现端口区间字面量');
  // 伞域也是部署变量（docs/env.md §1：BASE_DOMAIN = 伞域）——抄进下发的家目录文件就是第二份会过期的真相。
  assert.doesNotMatch(md, /erix\.vip/i, '不得出现伞域字面量（现网取 fde.erix.vip，但它是部署变量）');
  assert.doesNotMatch(md, /\bfde\.[a-z0-9-]+\.(vip|com|cn|net|org)\b/i, '不得出现「fde.<可注册域>」形状的伞域字面量');
  assert.doesNotMatch(md, /localhost/i, '不得把代码默认兑底域拄进下发文件');
  // 域名与 host 必须以「从清单的 url 取」的口径出现，而不是写某个具体名字。
  assert.match(section, /该条分配记录里的 `url`/, 'host 来源必须是分配记录里的 url');
});

test('renderHomeAgentsMd：环境事实写明 .NET SDK 8 与 10 并存 + 钉 8 的 global.json 口径（#436）', () => {
  const md = renderHomeAgentsMd({ fdeName: 'alice' });
  // 按节取（同 previewAccessSection 口径：从 `## 环境事实` 到下一个 `## ` 标题），不靠全文 grep 凑。
  const lines = md.split('\n');
  const start = lines.findIndex((l) => l.startsWith('## 环境事实'));
  assert.notEqual(start, -1, 'AGENTS.md 必须有「## 环境事实」这一节');
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => l.startsWith('## '));
  const section = (end === -1 ? rest : rest.slice(0, end)).join('\n');
  // 只说「SDK 8」会让 agent 以为 net10.0 跑不了（从而自己装 SDK，撞上容器内无 sudo/无网络时的死路）。
  assert.match(section, /\.NET SDK 8 与 10/, '必须同时提到 SDK 8 与 SDK 10');
  assert.match(section, /side-by-side/, '必须点明是 side-by-side 并存，而不是 10 把 8 替换了');
  assert.match(section, /默认选\*\*最高版\*\*|默认选最高版/, '必须写明 dotnet 默认选最高版（现为 10），否则 agent 会以为默认还是 8');
  assert.match(section, /global\.json/, '必须给出钉 8 的手段：项目里放 global.json');
  assert.match(section, /"sdk"\s*:\s*\{\s*"version"/, 'global.json 必须给出可照抄的字段形状');
  // 红线（#257）继续适用：这段仍不得出现端口数字 / 伞域字面量（全文那条断言不放宽，这里按节再钉一次）。
  assert.doesNotMatch(section, /\b\d{4,5}\b/, '环境事实段不得出现端口数字');
  assert.doesNotMatch(section, /erix\.vip/i, '环境事实段不得出现伞域字面量');
});

test('isPlatformManagedPath：认 home/AGENTS.md 是平台文件（单一真相必须被对账覆盖）', () => {
  // 精确分支（materializer.js 里 `rel === 'AGENTS.md'`）：预览访问 8 条就住在这个文件里，
  // 一旦它不再被认作平台文件，stale 清理不再管它、手改也不再被对账重物化覆盖（user-space §9.3）。
  assert.equal(isPlatformManagedPath(`${CONTAINER_HOME}/AGENTS.md`), true, 'home/AGENTS.md 必须是平台管理路径');
  assert.equal(isPlatformManagedPath(`${CONTAINER_HOME}/.erix/manifest.json`), true, '.erix/* 仍属平台文件');
  assert.equal(isPlatformManagedPath(`${CONTAINER_HOME}/projects/p1/.gitignore`), true);
  assert.equal(isPlatformManagedPath(`${CONTAINER_HOME}/projects/p1/.erix/AGENTS.md`), true);
  // 负面：用户自建的同名文件不能被平台覆盖（M1 行为面用例已覆盖，这里钉住「精确不后缀猜」）。
  assert.equal(isPlatformManagedPath(`${CONTAINER_HOME}/projects/p1/AGENTS.md`), false, '项目根 AGENTS.md 是仓库自带的，平台不写');
  assert.equal(isPlatformManagedPath(`${CONTAINER_HOME}/projects/p1/repo/AGENTS.md`), false, '嵌套 repo 里的 AGENTS.md 不属平台');
  assert.equal(isPlatformManagedPath(`${CONTAINER_HOME}/AGENTS.md.bak`), false, '后缀猜会把用户备份文件误认成平台文件');
  assert.equal(isPlatformManagedPath('/home/other/AGENTS.md'), false, '只能是本容器家目录');
  assert.equal(isPlatformManagedPath(undefined), false);
});

test('renderManifest：files 键字典序 + generation + materialized_at', () => {
  const content = renderManifest({
    fdeName: 'alice',
    generation: 7,
    materializedAt: '2026-09-12T08:30:00.000Z',
    entries: {
      '/home/erix/.erix/config.json': { sha256: 'a'.repeat(64), revision: 3 },
      '/home/erix/AGENTS.md': { sha256: 'b'.repeat(64), revision: 1 },
    },
  });
  const obj = JSON.parse(content);
  assert.equal(obj.generation, 7);
  assert.deepEqual(Object.keys(obj.files), ['/home/erix/.erix/config.json', '/home/erix/AGENTS.md']);
  assert.equal(obj.files['/home/erix/AGENTS.md'].revision, 1);
});

test('hostPathFor：容器绝对路径 → 宿主 <root>/<fde>/...（D8/P5：worktrees 挂载已拆，home 内容落 home/）', () => {
  assert.equal(
    hostPathFor('/srv/erix/users', 'alice', `${CONTAINER_HOME}/projects/proj1/.erix/ports.json`),
    path.join('/srv/erix/users', 'alice', 'projects/proj1/.erix/ports.json'),
  );
  assert.equal(
    hostPathFor('/srv/erix/users', 'alice', `${CONTAINER_HOME}/.erix/ports.json`),
    path.join('/srv/erix/users', 'alice', 'home', '.erix/ports.json'),
  );
});

test('buildFilePlan：P5 家目录骨架 + FDE 级 ports.json（无任何项目级文件）', () => {
  const files = buildFilePlan({
    fdeName: 'alice',
    baseDomain: 'localhost',
    llmBaseUrl: 'http://llm.localhost:8090',
    root: '/srv/erix/users',
    generation: 1,
    allocations: [ALLOC],
  });
  const hostPaths = files.map((f) => f.hostPath);
  // 工单 261214-21：平台约定**不再物化成 `~/AGENTS.md`**（走 claim ticket 注入 system prompt）。
  assert.equal(hostPaths.includes(path.join('/srv/erix/users', 'alice', 'home', 'AGENTS.md')), false,
    '~/AGENTS.md 不再由 materializer 生成');
  assert.ok(hostPaths.includes(path.join('/srv/erix/users', 'alice', 'home', '.erix', 'ports.json')));
  assert.ok(hostPaths.includes(path.join('/srv/erix/users', 'alice', 'home', '.erix', 'config.json')));
  // 切片 5：旧 MCP 通道退役 ⇒ `~/.erix/mcp.json` 不再进 desired plan（旧容器盘上那份会被 stale 清理删掉）。
  assert.equal(hostPaths.includes(path.join('/srv/erix/users', 'alice', 'home', '.erix', 'mcp.json')), false,
    'mcp.json 不再由 materializer 生成');
  // 项目级物化整体退役：.gitignore / 项目 .erix/ 一律不生成。
  assert.equal(files.filter((f) => f.containerPath.includes('/projects/')).length, 0, '无项目级平台文件');
  const portsFile = files.find((f) => f.containerPath.endsWith('.erix/ports.json'));
  assert.equal(JSON.parse(portsFile.content).generation, 1);
  assert.equal(JSON.parse(portsFile.content).allocations.length, 1);
});

test('runMaterializerOnce：P5 不再查询 projects；allocations 平铺落 FDE 级 ports.json', async () => {
  const root = tmpdir();
  const queried = [];
  const pool = {
    async query(sql) {
      queried.push(sql);
      if (sql.includes('FROM users')) {
        return { rows: [{ id: 'u1', fde_name: 'alice' }] };
      }
      if (sql.includes('FROM projects')) throw new Error('P5：materializer 不得再查询 projects 表');
      if (sql.includes('FROM port_allocations')) return { rows: [{ ...ALLOC }] };
      if (sql.includes('UPDATE materialize_outbox SET state =')) return { rows: [] };
      throw new Error(`unexpected pool query: ${sql}`);
    },
    async connect() {
      return {
        async query(sql) {
          if (sql === 'BEGIN' || sql === 'COMMIT') return { rows: [] };
          if (sql.includes('RETURNING o.id')) {
            return { rows: [{ id: 'outbox-1', fde_id: 'u1', revision: 1, op: 'update' }] };
          }
          if (sql.startsWith('UPDATE materialize_outbox')) return { rows: [] };
          throw new Error(`unexpected client query: ${sql}`);
        },
        release() {},
      };
    },
  };

  try {
    const result = await runMaterializerOnce(pool, {
      userSpaceRoot: root,
      llmPublicBaseUrl: 'http://llm.localhost:8090',
      baseDomain: 'localhost',
    });
    assert.deepEqual(result, { processed: 1, claimed: 1 });

    const ports = JSON.parse(fs.readFileSync(path.join(root, 'alice', 'home', '.erix', 'ports.json'), 'utf8'));
    assert.equal(ports.fde, 'alice');
    assert.equal(ports.allocations.length, 1);
    assert.equal(ports.allocations[0].url, ALLOC.url);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/**
 * issue #183：按 users.status 过滤的 fake pool——允许集合从 SQL 里解析（存在 'awaiting_credential'
 * 即允许该状态），只有当前状态被允许时才返回用户行。这样测试同时锁住「行为」与「SQL 契约」：
 * 一旦过滤退回 status = 'active'，awaiting_credential 用例就会落空。
 */
function statusFilterPool({ userStatus, allocations = [ALLOC] } = {}) {
  const allowedStatuses = (sql) => (sql.includes("'awaiting_credential'") ? ['active', 'awaiting_credential'] : ['active']);
  const userMatches = (sql) => allowedStatuses(sql).includes(userStatus);
  return {
    async query(sql) {
      if (sql.includes('FROM users')) {
        return { rows: userMatches(sql) ? [{ id: 'u1', fde_name: 'alice' }] : [] };
      }
      if (sql.includes('FROM port_allocations')) return { rows: allocations.map((a) => ({ ...a })) };
      if (sql.includes('FROM materialize_revisions')) return { rows: [{ revision: 1 }] };
      if (sql.startsWith('UPDATE materialize_outbox')) return { rows: [] };
      throw new Error(`unexpected pool query: ${sql}`);
    },
    async connect() {
      return {
        async query(sql) {
          if (sql === 'BEGIN' || sql === 'COMMIT') return { rows: [] };
          if (sql.includes('RETURNING o.id')) {
            return { rows: [{ id: 'outbox-1', fde_id: 'u1', revision: 1, op: 'upsert' }] };
          }
          if (sql.startsWith('UPDATE materialize_outbox')) return { rows: [] };
          throw new Error(`unexpected client query: ${sql}`);
        },
        release() {},
      };
    },
  };
}

const MATERIALIZER_CONFIG = (root) => ({
  userSpaceRoot: root,
  llmPublicBaseUrl: 'http://llm.localhost:8090',
  baseDomain: 'localhost',
});

function configJsonPath(root) {
  return path.join(root, 'alice', 'home', '.erix', 'config.json');
}

test('runMaterializerOnce：awaiting_credential 的 FDE 照常物化平台文件（issue #183）', async () => {
  const root = tmpdir();
  try {
    const result = await runMaterializerOnce(statusFilterPool({ userStatus: 'awaiting_credential' }), MATERIALIZER_CONFIG(root));
    assert.deepEqual(result, { processed: 1, claimed: 1 }, 'awaiting_credential 不得被物化过滤丢弃');
    assert.ok(fs.existsSync(configJsonPath(root)), '凭据待补不阻塞 ~/.erix/config.json 落盘');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runMaterializerOnce：disabled 的 FDE 仍被跳过（回归，offboarding 后不再物化）', async () => {
  const root = tmpdir();
  try {
    const result = await runMaterializerOnce(statusFilterPool({ userStatus: 'disabled' }), MATERIALIZER_CONFIG(root));
    assert.deepEqual(result, { processed: 0, claimed: 1 });
    assert.equal(fs.existsSync(configJsonPath(root)), false, 'disabled 不得物化');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('rebuildAllFdes：启动全量重物化覆盖 awaiting_credential（存量自愈）', async () => {
  const root = tmpdir();
  try {
    const count = await rebuildAllFdes(statusFilterPool({ userStatus: 'awaiting_credential' }), MATERIALIZER_CONFIG(root));
    assert.equal(count, 1);
    assert.ok(fs.existsSync(configJsonPath(root)), 'rebuildAllFdes 必须把 awaiting_credential 也纳入');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('fsutil.atomicWriteFile：写入完整内容，无半截/空文件', () => {
  const dir = tmpdir();
  const target = path.join(dir, 'file.txt');
  const content = 'hello world\n'.repeat(1000);
  atomicWriteFile(target, content, { root: dir });
  assert.equal(fs.readFileSync(target, 'utf8'), content);
  // 无残留 tmp 文件
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes('.tmp')), []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('fsutil.atomicWriteFile：目标路径含 symlink → 拒写且保留旧文件', () => {
  const dir = tmpdir();
  const target = path.join(dir, 'sub', 'file.txt');
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  fs.writeFileSync(target, 'OLD');
  // 把 sub 换成 symlink 指向别处
  fs.renameSync(path.join(dir, 'sub'), path.join(dir, 'sub-real'));
  fs.symlinkSync(path.join(dir, 'sub-real'), path.join(dir, 'sub'));
  assert.throws(() => atomicWriteFile(target, 'NEW', { root: dir }), /symlink|tampered/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('materialize：幂等（同一快照两次 → generation 不变、字节级相同、无重写）', async () => {
  const root = tmpdir();
  const mat = createMaterializer({ root, uid: SELF_UID, gid: SELF_GID });
  const snap = snapshot({ generation: 5, allocations: [ALLOC] });
  const r1 = await mat.materialize(snap);
  const manifestPath = path.join(root, 'alice', 'home', '.erix', 'manifest.json');
  const prevManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const mtime1 = fs.statSync(manifestPath).mtimeMs;
  const r2 = await mat.materialize({ ...snap, prevManifest });
  assert.equal(r1.generation, 5);
  assert.equal(r2.generation, 5);
  assert.equal(r1.manifest, r2.manifest);
  // 幂等：manifest 未重写（mtime 不变，user-space §8.2）。
  assert.equal(fs.statSync(manifestPath).mtimeMs, mtime1);
  fs.rmSync(root, { recursive: true, force: true });
});

/** 在磁盘 + prevManifest 里预置一份「旧版平台生成」的项目脚手架（模拟 0008 前的存量状态）。 */
function seedLegacyProjectScaffold(root, mat) {
  const scaffold = {
    gitignore: path.join(root, 'alice', 'projects', 'proj1', '.gitignore'),
    ports: path.join(root, 'alice', 'projects', 'proj1', '.erix', 'ports.json'),
    agents: path.join(root, 'alice', 'projects', 'proj1', '.erix', 'AGENTS.md'),
  };
  for (const p of Object.values(scaffold)) fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(scaffold.gitignore, '.erix/\n');
  fs.writeFileSync(scaffold.ports, '{"schema":1,"project":"proj1"}\n');
  fs.writeFileSync(scaffold.agents, '# proj1 · 项目级约定\n');
  return scaffold;
}

function prevManifestWithScaffold(prevManifest, sha = 'c'.repeat(64)) {
  return {
    ...prevManifest,
    files: {
      ...prevManifest.files,
      [`${CONTAINER_HOME}/projects/proj1/.gitignore`]: { sha256: sha, revision: 1 },
      [`${CONTAINER_HOME}/projects/proj1/.erix/ports.json`]: { sha256: sha, revision: 1 },
      [`${CONTAINER_HOME}/projects/proj1/.erix/AGENTS.md`]: { sha256: sha, revision: 1 },
    },
  };
}

test('materialize：P5 新 plan 收敛移除存量项目脚手架（stale 清理，manifest 机制）', async () => {
  const root = tmpdir();
  const mat = createMaterializer({ root, uid: SELF_UID, gid: SELF_GID });
  await mat.materialize(snapshot());
  const manifestPath = path.join(root, 'alice', 'home', '.erix', 'manifest.json');
  const scaffold = seedLegacyProjectScaffold(root, mat);
  for (const p of Object.values(scaffold)) assert.ok(fs.existsSync(p), '预置脚手架存在');

  // 同代新 plan（无项目文件）+ prevManifest 含旧脚手架 → stale 收敛移除。
  await mat.materialize({
    ...snapshot(),
    prevManifest: prevManifestWithScaffold(JSON.parse(fs.readFileSync(manifestPath, 'utf8'))),
  });
  for (const p of Object.values(scaffold)) assert.equal(fs.existsSync(p), false, '旧脚手架被移除');
  // 家目录骨架不受影响（`~/.erix/config.json` 仍在）。
  assert.ok(fs.existsSync(path.join(root, 'alice', 'home', '.erix', 'config.json')));
  fs.rmSync(root, { recursive: true, force: true });
});

test('materialize：ports.json generation == manifest generation（跨文件一致性锚点，FDE 级）', async () => {
  const root = tmpdir();
  const mat = createMaterializer({ root, uid: SELF_UID, gid: SELF_GID });
  const r = await mat.materialize(snapshot({ generation: 42, allocations: [ALLOC] }));
  const manifest = JSON.parse(r.manifest);
  const ports = JSON.parse(fs.readFileSync(path.join(root, 'alice', 'home', '.erix', 'ports.json'), 'utf8'));
  assert.equal(manifest.generation, 42);
  assert.equal(ports.generation, 42);
  assert.equal(sha256(fs.readFileSync(path.join(root, 'alice', 'home', '.erix', 'manifest.json'))), sha256(r.manifest));
  fs.rmSync(root, { recursive: true, force: true });
});

test('F1：prevManifest 被篡改含 ../ 时，不删除其他 FDE 的文件（跳过 + 告警，不报 500）', async () => {
  const root = tmpdir();
  const warnings = [];
  const mat = createMaterializer({ root, uid: SELF_UID, gid: SELF_GID, log: { warn: (m) => warnings.push(m) } });
  // 受害者：另一个 FDE 的 .erix 文件（不可被删除）。
  const victim = path.join(root, 'bob', 'home', '.erix', 'config.json');
  fs.mkdirSync(path.dirname(victim), { recursive: true });
  fs.writeFileSync(victim, 'VICTIM');

  // 篡改 prevManifest：files 键含 ../ 逃逸路径。
  const prevManifest = {
    schema: 1,
    fde: 'alice',
    generation: 1,
    materialized_at: '2026-09-12T08:30:00.000Z',
    files: {
      [`${CONTAINER_HOME}/../../bob/home/.erix/config.json`]: { sha256: 'x'.repeat(64), revision: 1 },
    },
  };

  await mat.materialize(snapshot({ generation: 2, prevManifest }));
  // 不抛错（跳过而非 500）；受害文件仍在；且告警记录可疑路径。
  assert.ok(fs.existsSync(victim));
  assert.equal(fs.readFileSync(victim, 'utf8'), 'VICTIM');
  assert.ok(warnings.some((w) => w.includes('skip stale file')));
  fs.rmSync(root, { recursive: true, force: true });
});

test('F6：同内容 symlink 拒绝（lstat 不跟随，不静默保留 symlink）', async () => {
  const root = tmpdir();
  const mat = createMaterializer({ root, uid: SELF_UID, gid: SELF_GID });
  const snap = snapshot();
  await mat.materialize(snap);
  // 工单 261214-21：`~/AGENTS.md` 已不在 plan 里 ⇒ 靶子换成同属平台文件的 `.erix/config.json`。
  const agentsPath = path.join(root, 'alice', 'home', '.erix', 'config.json');
  const content = fs.readFileSync(agentsPath, 'utf8');
  // 用 symlink 替换目标文件（指向同内容的他处文件）。
  const elsewhere = path.join(root, 'alice', 'home', 'real-config.json');
  fs.writeFileSync(elsewhere, content);
  fs.unlinkSync(agentsPath);
  fs.symlinkSync(elsewhere, agentsPath);
  const prevManifest = JSON.parse(fs.readFileSync(path.join(root, 'alice', 'home', '.erix', 'manifest.json'), 'utf8'));

  await assert.rejects(
    mat.materialize({ ...snap, prevManifest }),
    /symlink|tampered/,
  );
  fs.rmSync(root, { recursive: true, force: true });
});

test('F8：未传 materializedAt 时同快照仍字节级幂等（沿用旧 materialized_at）', async () => {
  const root = tmpdir();
  const mat = createMaterializer({ root, uid: SELF_UID, gid: SELF_GID });
  const snap = snapshot({ generation: 5, allocations: [ALLOC] });
  delete snap.materializedAt; // 走默认 new Date()
  const r1 = await mat.materialize(snap);
  const manifestPath = path.join(root, 'alice', 'home', '.erix', 'manifest.json');
  const prev = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const mtime1 = fs.statSync(manifestPath).mtimeMs;
  // 第二次不传 materializedAt（默认 new Date()）→ 内容未变应沿用旧 materialized_at，字节级相同。
  const r2 = await mat.materialize({ ...snap, prevManifest: prev });
  assert.equal(r1.manifest, r2.manifest);
  assert.equal(fs.statSync(manifestPath).mtimeMs, mtime1);
  fs.rmSync(root, { recursive: true, force: true });
});

test('M1：root 内用户自建 .gitignore/AGENTS.md 在 stale 清理后存活（不在平台管理路径集合）', async () => {
  const root = tmpdir();
  const warnings = [];
  const mat = createMaterializer({ root, uid: SELF_UID, gid: SELF_GID, log: { warn: (m) => warnings.push(m) } });
  await mat.materialize(snapshot());

  // 用户在 root 内自建嵌套 .gitignore / AGENTS.md（不属于平台管理路径集合）。
  const userGitignore = path.join(root, 'alice', 'projects', 'user', 'repo', '.gitignore');
  const userAgents = path.join(root, 'alice', 'projects', 'user', 'repo', 'AGENTS.md');
  fs.mkdirSync(path.dirname(userGitignore), { recursive: true });
  fs.writeFileSync(userGitignore, 'node_modules/\n');
  fs.writeFileSync(userAgents, '# my own agents\n');

  // 篡改 prevManifest：把用户自建路径塞进上一版 files（模拟 manifest 被污染 / 映射错误）。
  const manifestPath = path.join(root, 'alice', 'home', '.erix', 'manifest.json');
  const prev = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  prev.files[`${CONTAINER_HOME}/projects/user/repo/.gitignore`] = { sha256: 'x'.repeat(64), revision: 1 };
  prev.files[`${CONTAINER_HOME}/projects/user/repo/AGENTS.md`] = { sha256: 'y'.repeat(64), revision: 1 };

  // 平台自己的项目脚手架 stale；用户文件虽在 prevManifest 但不在平台管理路径集合 → 必须存活。
  const scaffold = seedLegacyProjectScaffold(root, mat);
  const prev2 = prevManifestWithScaffold(prev);
  await mat.materialize({ ...snapshot({ generation: 2 }), prevManifest: prev2 });

  assert.equal(fs.existsSync(userGitignore), true);
  assert.equal(fs.readFileSync(userGitignore, 'utf8'), 'node_modules/\n');
  assert.equal(fs.existsSync(userAgents), true);
  assert.equal(fs.readFileSync(userAgents, 'utf8'), '# my own agents\n');

  // 平台自己的项目脚手架仍被清理。
  for (const p of Object.values(scaffold)) assert.equal(fs.existsSync(p), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('M2：stale-only 变更（仅删 stale）时 materialized_at 更新', async () => {
  const root = tmpdir();
  const mat = createMaterializer({ root, uid: SELF_UID, gid: SELF_GID });
  const t1 = new Date('2026-09-12T08:30:00.000Z');
  await mat.materialize(snapshot({ materializedAt: t1 }));
  const manifestPath = path.join(root, 'alice', 'home', '.erix', 'manifest.json');
  let prev = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(prev.materialized_at, t1.toISOString());

  // 预置存量项目脚手架（stale 候选）。
  const scaffold = seedLegacyProjectScaffold(root, mat);
  prev = prevManifestWithScaffold(prev);

  const t2 = new Date('2026-09-12T09:00:00.000Z');
  // 无内容变更，只有 stale 删除 → materialized_at 必须更新到 t2。
  await mat.materialize({ ...snapshot({ generation: 2 }), prevManifest: prev, materializedAt: t2 });
  const after = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(after.materialized_at, t2.toISOString());
  for (const p of Object.values(scaffold)) assert.equal(fs.existsSync(p), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('L5：commitTempFile 目录 fsync 失败返回 false（rename 已提交不抛异常）', () => {
  const dir = tmpdir();
  const target = path.join(dir, 'file.txt');
  const tmp = path.join(dir, 'file.txt.abc123.tmp');
  fs.writeFileSync(tmp, 'hello');
  let n = 0;
  const restore = mock.method(fs, 'fsyncSync', () => {
    n += 1;
    throw new Error('EIO');
  });
  try {
    assert.equal(commitTempFile(tmp, target, { root: dir }), false);
    assert.equal(fs.readFileSync(target, 'utf8'), 'hello');
    assert.equal(n, 1);
  } finally {
    try {
      restore();
    } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('L5：atomicWriteFile 目录 fsync 失败抛 materialize_fsync_failed（不误报未写）', () => {
  const dir = tmpdir();
  const target = path.join(dir, 'file.txt');
  let calls = 0;
  const restore = mock.method(fs, 'fsyncSync', () => {
    calls += 1;
    if (calls === 2) throw new Error('EIO');
  });
  try {
    assert.throws(() => atomicWriteFile(target, 'hello', { root: dir }), { code: 'materialize_fsync_failed' });
  } finally {
    try {
      restore();
    } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// issue #595 §5：`~/.erix/capabilities.json`（能力市场索引）
//
// 为什么值得单独立两条：这个文件是市场与 runner 之间**唯一**的通道，而它同时踩在两条红线上——
//   ① system 是 prompt 缓存的稳定前缀 ⇒ 文件里出现时间戳 = 每次物化都把整条前缀打飞；
//   ② `~/.erix` 是 runner 文件面的只读例外（#259）⇒ agent `readFile` 直接读得到它，
//      一旦里面混进 token 就等于把平台密钥贴进模型上下文。
// 隔离约定同上：注入 tmp 目录，不碰真实 /srv/erix/users。
// ---------------------------------------------------------------------------

const CAP_ROWS = [
  { id: 'pdf_tools', name: 'PDF 工具', summary: '从 PDF 抽文本与页码', when_to_use: '用户给的是 pdf 文件时',
    enabled: true, tools: ['pdf_extract', 'pdf_pages'], readme: '~/.erix/skills/pdf_tools/SKILL.md' },
  { id: 'github', name: 'GitHub', summary: '读 issue / PR', when_to_use: '需要看仓库里的讨论时',
    enabled: false, tools: ['github_fetch'], readme: null },
];

test('#595 capabilities.json：§5 形状 + 逐字节确定 + 落盘模式；空市场也是合法文件', async () => {
  const plan = buildFilePlan({
    fdeName: 'alice', baseDomain: 'example.test', llmBaseUrl: 'http://llm.example.test:4000',
    allocations: [], root: '/tmp/unused', generation: 1, capabilities: CAP_ROWS,
  });
  const entry = plan.find((f) => f.containerPath === `${CONTAINER_HOME}/.erix/capabilities.json`);
  assert.ok(entry, 'buildFilePlan 必须下发 capabilities.json（runner 读的就是它）');
  assert.equal(entry.hostPath, '/tmp/unused/alice/home/.erix/capabilities.json', '宿主路径必须落在 home 骨架下');
  assert.equal(entry.mode, 0o644, '模式必须 0644（§4：平台文件同 ports.json）');
  assert.ok(isPlatformManagedPath('/home/erix/.erix/capabilities.json'),
    '必须归平台管理路径（否则 stale 清理会把用户自己放的同名文件当平台文件误删，反之也是）');

  const doc = JSON.parse(entry.content);
  // 切片 5：旧 MCP 通道退役 ⇒ 顶层只有 version / skills（闭集，多一个键就红）。
  assert.deepEqual(Object.keys(doc).sort(), ['skills', 'version'], '顶层只有 version / skills');
  assert.equal(doc.version, 1);
  // 停用项**也在**文件里（runner 要用它的 id 去填 excludeSkillIds，目录仍在磁盘）
  assert.deepEqual(doc.skills.map((s) => s.id), ['github', 'pdf_tools'], '必须按 id 升序（渲染侧兜一次排序）');
  assert.deepEqual(doc.skills[0], {
    id: 'github', name: 'GitHub', summary: '读 issue / PR', when_to_use: '需要看仓库里的讨论时',
    enabled: false, tools: ['github_fetch'], readme: null,
  }, '字段集合必须逐字等于 §5 示例（多一个字段 = runner 侧多一份要同步的真相）');

  // 字节确定性：乱序输入必须得到同一串，且两次调用完全一致（缓存前缀不许漂）
  const shuffled = [CAP_ROWS[1], CAP_ROWS[0]];
  assert.equal(renderCapabilitiesJson(shuffled), entry.content, '乱序输入必须渲染成同一串');
  assert.equal(renderCapabilitiesJson(CAP_ROWS), renderCapabilitiesJson(CAP_ROWS));
  // 时间戳/run id 是缓存杀手（ports.json 用 generation 承载代次，这里连代次都不需要）
  assert.doesNotMatch(entry.content, /\d{4}-\d{2}-\d{2}|generated_at|updated_at/,
    '文件里不许出现日期或时间戳字段（prompt 缓存稳定前缀）');
  // 空市场也是合法文件：runner 读到它就是空段 = 提示词逐字节不变，不存在「文件还没生成」的分支
  // 缩进形态与 config.json / ports.json 同源（同一个 `json()` 助手）：两个文件长得不一样
  // 就会被当成「两套渲染器」，日后有人只改一套。
  const EMPTY = `${JSON.stringify({ version: 1, skills: [] }, null, 2)}\n`;
  assert.equal(renderCapabilitiesJson([]), EMPTY);
  assert.equal(renderCapabilitiesJson(undefined), EMPTY);
  assert.equal(renderCapabilitiesJson([null, { name: '没有 id' }]), EMPTY,
    '缺 id 的条目只能被丢掉（id 是目录名与 excludeSkillIds 的值，没有它整条无意义）');

  // 落盘一次：真 tmp 目录里 JSON 可读、模式对
  const root = tmpdir();
  const mat = createMaterializer({ root, uid: SELF_UID, gid: SELF_GID });
  await mat.materialize({
    fdeName: 'alice', baseDomain: 'example.test', llmBaseUrl: 'http://llm.example.test:4000',
    allocations: [], generation: 1, capabilities: CAP_ROWS,
  });
  const onDisk = path.join(root, 'alice', 'home', '.erix', 'capabilities.json');
  assert.equal(fs.readFileSync(onDisk, 'utf8'), entry.content, '落盘内容必须与 plan 逐字节相同');
  assert.equal(fs.statSync(onDisk).mode & 0o777, 0o644, '落盘模式必须 0644');
  fs.rmSync(root, { recursive: true, force: true });
});

test('#595 capabilities.json 不含密钥形状（家目录是只读例外，写进去就等于贴给模型）', () => {
  // 判据是**形状**而不是字段名黑名单：密钥长什么样比它叫什么更重要（`apikey` 改名成 `cred` 就逃过黑名单）。
  const SECRET_SHAPES = [
    [/sk-[A-Za-z0-9]{12,}/, 'sk- 前缀的 API key'],
    [/ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}/, 'GitHub token'],
    [/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/, 'JWT'],
    [/xox[baprs]-[A-Za-z0-9-]{8,}/, 'Slack token'],
    [/(api[_-]?key|access[_-]?token|client[_-]?secret|password)\s*[:=]/i, '密钥类键名带值'],
    [/\b[A-Za-z0-9+/]{40,}={0,2}\b/, '≥40 字符的 base64 块（包内容/证书/密文都是这个形状）'],
  ];
  // 输入故意带上真实会出现的字段：readme 路径、when_to_use 里的长句、包里的 base64 摘要
  const rows = [
    ...CAP_ROWS,
    // 故意用**中文长句**：`'x'.repeat(60)` 会自己撞上下面那条 base64 形状规则（60 个 [A-Za-z0-9]），
    // 那是测试数据在骗人，不是文件里有密钥。真实摘要是一句话，不是字母块。
    { id: 'long_one', name: '长句技能', summary: '把很长的一段说明压缩成一句能用的话'.repeat(4),
      when_to_use: '当用户要求把一堆散乱笔记整理成条目时使用这个技能'.repeat(4),
      enabled: true, tools: ['long_run'], readme: '~/.erix/skills/long_one/SKILL.md' },
  ];
  const content = renderCapabilitiesJson(rows);
  for (const [re, label] of SECRET_SHAPES) {
    assert.equal(re.test(content), false, `${label} 的形状不得出现在 capabilities.json 里：${re.exec(content)?.[0]}`);
  }
  // 机制面（为什么它不该混进密钥）：字段集合是闭集，包内容/字节/base64 一律不进文件。
  const doc = JSON.parse(content);
  const keys = new Set();
  for (const s of doc.skills) for (const k of Object.keys(s)) keys.add(k);
  assert.deepEqual([...keys].sort(), ['enabled', 'id', 'name', 'readme', 'summary', 'tools', 'when_to_use'],
    '字段闭集：出现 content/bytes/manifest 之类就意味着有人开始往只读例外里塞别的东西');
  assert.ok(!content.includes('content'), '包内容（bytea）不得进这个文件');
});

test('#595 市场读失败 ⇒ capabilities.json 降级成空清单 + 一条 warn，对账不许停', async () => {
  // 判据来自 §5：「查库失败 ⇒ 空数组 + warn，绝不让对账停」。为什么必须显式钉住：
  // 这条 try/catch 一旦被人"顺手重构"掉，症状是 **0039 的读面问题把整条物化链打死**
  // （所有 FDE 的 config.json/ports.json 都不再更新），而市场本身只是「看不见技能」这么轻的事。
  const root = tmpdir();
  const warns = [];
  const log = { warn: (m) => warns.push(m), log: () => {}, error: () => {} };
  const pool = {
    async query(sql) {
      if (sql.includes('FROM users')) return { rows: [{ id: 'u1', fde_name: 'alice' }] };
      if (sql.includes('FROM port_allocations')) return { rows: [] };
      if (sql.includes('FROM fde_capability_installs')) throw new Error('42P01: relation "fde_capability_installs" does not exist');
      if (sql.includes('FROM materialize_revisions')) return { rows: [{ revision: 3 }] };
      if (sql.startsWith('UPDATE materialize_outbox')) return { rows: [] };
      throw new Error(`unexpected pool query: ${sql}`);
    },
    async connect() {
      return {
        async query(sql) {
          if (sql === 'BEGIN' || sql === 'COMMIT') return { rows: [] };
          if (sql.includes('RETURNING o.id')) return { rows: [{ id: 'o1', fde_id: 'u1', revision: 3 }] };
          if (sql.startsWith('UPDATE materialize_outbox')) return { rows: [] };
          throw new Error(`unexpected client query: ${sql}`);
        },
        release() {},
      };
    },
  };
  try {
    const result = await runMaterializerOnce(pool, MATERIALIZER_CONFIG(root), { log });
    assert.deepEqual(result, { processed: 1, claimed: 1 }, '市场读失败不得让这一轮对账失败');
    const p = path.join(root, 'alice', 'home', '.erix', 'capabilities.json');
    assert.ok(fs.existsSync(p), '读失败也必须落下这个文件（runner 需要一条确定的读路径）');
    assert.deepEqual(JSON.parse(fs.readFileSync(p, 'utf8')), { version: 1, skills: [] },
      '降级值必须是**空清单**，不是旧值、不是 null');
    assert.ok(warns.some((w) => /capabilities read failed/.test(w)), `必须留一条 warn：${JSON.stringify(warns)}`);
    // 同轮其余平台文件照常落盘（市场不是物化的前置条件）
    assert.ok(fs.existsSync(configJsonPath(root)), 'config.json 不得被市场读失败连带拖死');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---- issue #1008 方案 A：`~/AGENTS.md` 内置文本双语（英文正文 + 按工位属主 locale 选）----
import * as M1008 from '../src/materializer.js';



const cls1008 = (s) => (s.startsWith('#') ? '#'
  : (s.startsWith('- ') ? '-' : (/^[0-9]\./.test(s) ? 'n' : (s === '' ? 'e' : (s.startsWith(' ') ? 'c' : 't')))));

// 主 agent 评审补：`locale` 必须真的透到**盘上那份文件**——`resolveEffectiveAgentsMd` 算出来的
// `text` 只是预览/排障用，真正写盘的是 `buildFilePlan`，它只能从 `platformPrompts.locale` 拿语言。
// （漏传的话英文属主的工作区里躺的仍是中文模板，而所有单测都是绿的：本条就是那个洞的钉子。）
// 工单 261214-21：`locale` 的落点从「盘上那份文件」搬到**注入正文**（`resolveEffectiveAgentsMd().body`
// 按属主语言选内置正文，判据在 `portal/test/claim-platform-prompt.test.js`）。这里只钉反向那条：
// 文件计划里**不再有** `~/AGENTS.md`（哪怕调用方还塞 platformPrompts 也不生成）。
test('#261214-21 buildFilePlan 不再生成 ~/AGENTS.md（提示词只注入、不落盘）', () => {
  const plan = buildFilePlan({
    fdeName: 'alice', baseDomain: 'example.test', llmBaseUrl: 'http://llm.example.test:4000',
    allocations: [], root: '/tmp/unused', generation: 1,
  });
  assert.equal(plan.find((f) => f.containerPath === '/home/erix/AGENTS.md'), undefined,
    '平台提示词不再物化成文件（它随 claim ticket 注入）');
});

test('#1008-M2 不传 locale / locale=zh-CN ⇒ 逐字节等于今天', () => {
  assert.equal(M1008.renderHomeAgentsMd({ fdeName: 'x' }), M1008.renderHomeAgentsMd({ fdeName: 'x', locale: 'zh-CN' }));
  assert.ok(M1008.renderHomeAgentsMd({ fdeName: 'x' }).includes('（FDE 标识：x）'));
});

test('#1008-M2 locale=en ⇒ 英文标题行 + 英文标识行，且不含中文模板首行', () => {
  const en = M1008.renderHomeAgentsMd({ fdeName: 'x', locale: 'en' });
  assert.ok(en.startsWith('# FDE Seat Conventions'));
  assert.ok(en.includes('(FDE identity: x)'));
  assert.ok(!en.includes('# FDE 工位约定'));
});

test('#1008-M2 英文正文与中文正文条数一一对应（机械形状判据）', () => {
  const zh = M1008.AGENTS_MD_TEMPLATE_BODY.split('\n');
  const en = M1008.AGENTS_MD_TEMPLATE_BODY_EN.split('\n');
  assert.equal(en.length, zh.length);
  assert.equal(en.map(cls1008).join(''), zh.map(cls1008).join(''));
  // 字节数：**硬约束不是「英文≤中文」**（那是写侧闸的事：它按两门语言的逐项最大值算，见
  // `agentsMdRenderBudget`）。这里只留一条防膨胀的 sanity 界：译文不该比原文长出半个正文。
  const zhBytes = Buffer.byteLength(M1008.AGENTS_MD_TEMPLATE_BODY, 'utf8');
  const enBytes = Buffer.byteLength(M1008.AGENTS_MD_TEMPLATE_BODY_EN, 'utf8');
  assert.ok(enBytes <= zhBytes + 128,
    `英文正文 ${enBytes}B 比中文 ${zhBytes}B 多出 ${enBytes - zhBytes}B：超 128B 就不是「逐条对应」了，是重写`);
});

test('#1008-M2 override 非空时不看 locale（正文逐字节照搬，只差标识行）', () => {
  const o = '# 管理员覆盖正文\n内容';
  const zh = M1008.renderHomeAgentsMd({ fdeName: 'x', override: o, locale: 'zh-CN' });
  const en = M1008.renderHomeAgentsMd({ fdeName: 'x', override: o, locale: 'en' });
  assert.ok(zh.startsWith(o));
  assert.ok(en.startsWith(o));
  assert.equal(zh.replace('（FDE 标识：x）', 'I'), en.replace('(FDE identity: x)', 'I'));
});

test('#1008-M2 写侧预算取两种语言的最坏情况', () => {
  for (const name of ['x', 'a'.repeat(63)]) {
    const b = M1008.agentsMdRenderBudget({ fdeName: name });
    assert.equal(b.templateBytes, Math.max(
      Buffer.byteLength(M1008.AGENTS_MD_TEMPLATE_BODY, 'utf8'),
      Buffer.byteLength(M1008.AGENTS_MD_TEMPLATE_BODY_EN, 'utf8')
    ));
    assert.equal(
      b.identityTailBytes,
      2 + Math.max(
        Buffer.byteLength(M1008.agentsMdIdentityLine(name, 'zh-CN'), 'utf8'),
        Buffer.byteLength(M1008.agentsMdIdentityLine(name, 'en'), 'utf8')
      ) + 1
    );
  }
});

// 评审（copilot cp-2612020101-6c9mqj 建议①）：形状判据挡不住「语义漂移」——比如英文把中文那句
// 「同目录/同仓库的旧实例」的范围限定丢了，行数与条目形状照样对得上。这里按**具体字面**钉住那些
// 「丢了就会让 agent 做错事」的禁令与限定（文本语义不设脚本闸，要验就钉字面期望，见 principles §3）。
test('#1008-M2 英文正文的关键禁令与范围限定逐条在场（丢了就有人会做错事）', () => {
  const en = M1008.AGENTS_MD_TEMPLATE_BODY_EN;
  const mustHave = [
    // 8 条预览链路的硬约束里最容易漏掉的三个「禁令 / 限定」
    '**never `allowedHosts: true` / `"all"`**',        // 禁令：别一把梭放开主机白名单
    'in the same directory/repo',                       // 限定：只停同目录/同仓库的旧实例
    'binding `127.0.0.1` means nobody answers',         // 理由：绑回环等于没人接
    // 原样保留的字面量（改一个字 agent 就会照抄错的命令 / 配置键）
    '`~/.erix/ports.json`', '`credentials:\'include\'`', '`preview_ticket_required`',
    '`server.allowedHosts`', '`devServer.allowedHosts`', '`0.0.0.0`',
    '`~/cache`', '`/ms-playwright`', '`git init -b main`', '`codeload.github.com`',
    // 交叉引用：第 8 条讲的仍是第 6 条那件事（每条 host 各需一次放行）
    'per item 6',
  ];
  for (const needle of mustHave) {
    assert.ok(en.includes(needle), `英文正文缺了这条（或字面被改）：${needle}`);
  }
  // 反向：平台**不分配**端口这句假事实不许出现在英文里（中文原意是「从清单取，不要自己挑」）
  assert.ok(!/platform does not assign ports/i.test(en), '英文不许凭空加「平台不分配端口」这条与中文相反的事实');
  // 容器用户名必须是插值来的（手抄就会在常量改掉之后漂移）
  assert.ok(en.includes(`(container user ${M1008.FDE_CONTAINER_USER})`), '容器用户名必须走 FDE_CONTAINER_USER 插值');
});

// 决策者 2026-12-14：范围约束（「除非用户明确要求，否则不读其他 folder」）的**单一真相**住这里，
// 不抄进 runner 的 SYSTEM_PROMPT（同 #258：规则抄第二份 = 第二个会过期的真相；runner 只讲「你在哪」）。
// 按字面钉住，改文案就得改测试。
test('目录约定节含「不读其他 folder」规则（中英各一条），且与 runner 侧位置段分工不重叠', () => {
  const zh = M1008.AGENTS_MD_TEMPLATE_BODY;
  const en = M1008.AGENTS_MD_TEMPLATE_BODY_EN;
  assert.ok(
    zh.includes('- `~/projects/` 下别的目录是别的应用：**除非用户在本次任务里明确要求，否则不要去读其他 folder**；确实需要参考时说清要读哪一处、为什么，也不要留下改动'),
    '中文目录约定必须含这条规则（字面被改就要同步改这条判据）',
  );
  assert.ok(
    en.includes("- Other dirs in `~/projects/` are other apps: **unless the user asks, don't read other folders**; to peek, say which path and why, leave no changes"),
    '英文目录约定必须含同一条规则（与中文一一对应）',
  );
  // 位置段（runner 侧）不得再抄一遍规则：两份 = 两份会漂的真相。
  const runnerSrc = fs.readFileSync(new URL('../../runner/lib/run-context.js', import.meta.url), 'utf8');
  assert.ok(!/folder|别的项目/.test(runnerSrc.replace(/\/\/.*$/gm, '')),
    'runner 的位置段（代码行）不得出现规则措辞——规则住平台约定');
});

// ---------------------------------------------------------------------------
// issue #1254：注入正文要写清「只连平台托管的 git host 与 GitHub」（静态范围规则），
// 并在工位绑了 host 时附一行地址（动态行）。措辞不提凭据文件、不提 token。
// ---------------------------------------------------------------------------

test('#1254-M1 中英模板都含 git 主机访问范围规则（字面与位置一一对应）', () => {
  const zh = M1008.AGENTS_MD_TEMPLATE_BODY.split('\n');
  const en = M1008.AGENTS_MD_TEMPLATE_BODY_EN.split('\n');
  const zhLine = '- **只允许连接平台托管的 git host 与 GitHub**（GitHub 仅用于从外网下载代码）；其他 git 主机一律不允许';
  const enLine = '- **Only the platform-managed git host and GitHub are allowed** (GitHub only for downloading code from the internet); other git hosts are not allowed';
  const zi = zh.indexOf(zhLine);
  const ei = en.indexOf(enLine);
  assert.ok(zi > 0, '中文 `## git` 节必须含这条范围规则（字面被改就要同步改这条判据）');
  assert.ok(ei > 0, '英文 `## git` 节必须含同一条规则（与中文一一对应）');
  assert.equal(ei, zi, '两份模板里这一条的位置必须一一对应');
  assert.ok(zh.slice(0, zi).includes('## git') && !zh.slice(0, zi).includes('## GitHub'), '必须在 `## git` 节内');
});

test('#1254-M2 renderAgentsMdBody：给了 gitHostUrl 才附动态行（中英各一），没给逐字节不变', () => {
  const url = 'https://git.example.test';
  for (const [locale, line] of [
    ['zh-CN', `- 平台托管 git host：\`${url}\`（直接用 \`${url}/<owner>/<repo>.git\` 即可）`],
    ['en', `- Platform-managed git host: \`${url}\` (use \`${url}/<owner>/<repo>.git\` directly)`],
  ]) {
    const withHost = M1008.renderAgentsMdBody({ locale, gitHostUrl: url });
    const lines = withHost.split('\n');
    assert.equal(lines[lines.indexOf('## git') + 2], line, `${locale}：动态行的字面与位置都是契约`);
    // 措辞纪律（用户硬要求「别提凭据这个事儿」）：这一行不提凭据 / 不提凭据文件 / 不提 token。
    assert.ok(!/凭据|credential|token|~\/\.git-credentials|~\/\.config/i.test(line),
      `${locale}：动态行不得出现凭据措辞（也不提凭据文件路径 / token）`);
    // 只多这一行：把动态行抽掉后必须逐字节等于无 host 版（静态正文一字没动）。
    const stripped = withHost.split('\n');
    stripped.splice(stripped.indexOf('## git') + 2, 1);
    assert.equal(stripped.join('\n'), M1008.renderAgentsMdBody({ locale }), `${locale}：只插那一行，静态正文逐字节不变`);
  }
  assert.equal(M1008.renderAgentsMdBody({ gitHostUrl: null }), M1008.AGENTS_MD_TEMPLATE_BODY, '没绑定 ⇒ 逐字节等于今天');
  assert.equal(M1008.renderAgentsMdBody({ locale: 'en', gitHostUrl: null }), M1008.AGENTS_MD_TEMPLATE_BODY_EN);
  assert.ok(!M1008.renderAgentsMdBody({ gitHostUrl: '' }).includes('平台托管 git host：'), "空串按「没绑定」处理");
});

test('#1254-M3 override 非空时即使传 gitHostUrl 也逐字节照搬 override（平台不往里添行）', () => {
  const o = '# 管理员正文\n内容';
  for (const locale of ['zh-CN', 'en']) {
    const rendered = M1008.renderHomeAgentsMd({ fdeName: 'x', override: o, locale, gitHostUrl: 'https://git.example.test' });
    assert.ok(rendered.startsWith(o), `${locale}：正文照搬 override`);
    assert.ok(!rendered.includes('git.example.test'), `${locale}：override 分支不插动态行`);
    assert.equal(
      rendered,
      `${o}${M1008.AGENTS_MD_SECTION_SEPARATOR}${M1008.agentsMdIdentityLine('x', locale)}\n`,
      `${locale}：除了标识行尾部，与今天逐字节同形`,
    );
  }
});

test('#1254-M4 注入正文不得出现平台凭据挂载/配置路径（防把凭据面写给模型）', () => {
  // 用户硬要求「别提凭据这个事儿」：静态正文与动态行都不许出现平台侧的凭据挂载点与 CLI 配置目录。
  // ⚠ 既有那行 `~/.git-credentials`（教 FDE 自己追加 GitHub PAT，#1254 之前就在 main 上）**不在**这张表里：
  //   它讲的是允许的 GitHub 下载路径上的自配写法，不是平台凭据的位置，动它就是替用户改既有文案。
  const forbidden = ['/run/erix/git', '.config/tea', '.config/gh', '.config/glab'];
  for (const locale of ['zh-CN', 'en']) {
    for (const gitHostUrl of [null, 'https://git.example.test']) {
      const body = M1008.renderAgentsMdBody({ locale, gitHostUrl });
      for (const path of forbidden) {
        assert.ok(!body.includes(path), `${locale}/${gitHostUrl ? '带 git host' : '无 git host'}：正文不该出现 ${path}`);
      }
      assert.ok(body.includes('~/.git-credentials'), `${locale}：main 上既有的自配 PAT 写法必须留着（别顺手删）`);
    }
  }
});

// #1260 F1+F2：注入给模型的工位约定正文的两处字面修正（中英双份钉死，防以后有人改回去）。
//   F1：`~/AGENTS.md` 不再物化（只注入、不落盘）⇒ 正文不得再自称「本文件由 materializer 生成…被对账覆盖」。
//   F2：git 节不得再出现「平台不 clone、不下发 git 凭据」这种与相邻 helper 句自相矛盾的措辞。
test('#1260-F1 注入正文（中英）不再自称盘上物化文件，且说明随任务注入、改动不保存', () => {
  const zh = renderHomeAgentsMd({ fdeName: 'alice' });
  const en = renderHomeAgentsMd({ fdeName: 'alice', locale: 'en' });
  for (const [tag, md] of [['zh', zh], ['en', en]]) {
    assert.doesNotMatch(md, /本文件由平台|Generated by the platform's materializer/u,
      `${tag}：不得再自称由 materializer 生成的盘上文件（该文件已不再物化）`);
    assert.doesNotMatch(md, /对账重物化覆盖|edits get overwritten by reconcile/u,
      `${tag}：不得再承诺「对账重物化覆盖」（盘上没有这个文件）`);
  }
  assert.ok(zh.includes('本节约定由平台随任务注入（不落盘、属平台所有）；改动不会被保存，下一任务以平台版本为准。'),
    'zh 正文必须逐字含新的注入口径说明');
  assert.ok(en.includes('The platform injects these conventions with each task (not written to disk, platform-owned); edits are not kept — the next task uses the platform\'s version.'),
    'en 正文必须逐字含新的注入口径说明');
});

test('#1260-F2 git 节（中英）不再说「平台不下发 git 凭据」，与只读托管凭据口径一致', () => {
  const zh = renderHomeAgentsMd({ fdeName: 'alice' });
  const en = renderHomeAgentsMd({ fdeName: 'alice', locale: 'en' });
  assert.ok(zh.includes('平台不替你 clone、也不替你提交（只提供上面那条只读托管凭据）'),
    'zh git 节必须逐字含新句（与相邻 credential helper 句自洽）');
  assert.ok(en.includes("The platform won't clone for you and won't commit for you (it only provides the read-only managed credential above)"),
    'en git 节必须逐字含新句');
  for (const [tag, md] of [['zh', zh], ['en', en]]) {
    assert.doesNotMatch(md, /不下发 git 凭据|doesn't clone or hand out git credentials/u,
      `${tag}：不得再出现与只读托管凭据矛盾的旧措辞`);
  }
});
