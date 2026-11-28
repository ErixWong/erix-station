// issue #937：活栈 e2e「点名 HTTP 腿却全腿静默 skip 假通过」的结果级判据单测。
//
// 为什么住在根 `npm test`（纯函数、无 docker、无活栈）：判据是「点名信号 × skip 原因分类 × 软降级开关」
// 三者组合的**纯逻辑**，与真机无关。真机只验集成（docs/testing.md §1.2.3），逻辑面的四条语义必须在任何
// 机器上能跑、且改动分类时被当场抱住。哨兵（核口令文件在不在）核不出「文件在但内容错」⇒ 登录 401 ⇒
// 全部 HTTP 用例按 probe.reasons[leg] 静默 skip ⇒ rc=0 与真跑同色 = 假通过；本判据把这种形状钉红。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertNamedLegsRan, shouldSoftSkip, uiSoft,
} from '../portal/integration/lib/e2e-ui-soft.mjs';

// 真实腿 reason 长这样（gather() 拼出来的）：服务端已应答的信号 vs 环境级网络故障。
const R_401 = '登录没拿到会话 cookie（HTTP 401 invalid_credentials）';
const R_429 = '登录没拿到会话 cookie（HTTP 429 rate_limited）';
const R_503 = '登录没拿到会话 cookie（HTTP 503 email_send_failed）';
const R_ENV = '登录 fetch 失败：connect ECONNREFUSED 192.0.2.1:9443';

test('语义1 未点名 ⇒ 什么都不做：即便所有腿都 skip 也放行（别把本地闸搞挂）', () => {
  const legs = [
    { name: 'S1 登录', skipped: true, reason: R_401 },
    { name: 'S2 dirs', skipped: true, reason: R_401 },
  ];
  const res = assertNamedLegsRan({ requested: false, phase: 'http', legs, soft: false });
  assert.equal(res.ok, true);
  assert.equal(res.failures.length, 0);
  assert.equal(res.downgraded.length, 0);
});

test('语义2 点名且整腿静默 skip ⇒ 判红，消息逐条列 name+reason（看得见 HTTP 401），并点名「假通过」', () => {
  const legs = [
    { name: 'S1 登录', skipped: true, reason: R_401 },
    { name: 'S2 dirs', skipped: true, reason: R_401 },
  ];
  const res = assertNamedLegsRan({ requested: true, phase: 'http', legs, soft: false });
  assert.equal(res.ok, false);
  assert.equal(res.ran, 0);
  assert.equal(res.failures.length, 2);
  // 服务端信号要能在红点里看见：HTTP 401 / 逐条腿名。
  assert.match(res.message, /HTTP 401 invalid_credentials/);
  assert.match(res.message, /S1 登录/);
  assert.match(res.message, /S2 dirs/);
  assert.match(res.message, /rc=0 与真跑同色 = 假通过/);
});

test('语义3 部分 skip + E2E_UI_SOFT=1：只放行环境级（ECONNREFUSED），环境级那条进 downgraded、诊断能点名', () => {
  const legs = [
    { name: 'A1 health', skipped: false, reason: '' },           // 有一条在跑 ⇒ 非整腿静默
    { name: 'A2 admin/version', skipped: true, reason: R_ENV },  // 环境级 ⇒ 合法放行
  ];
  const res = assertNamedLegsRan({ requested: true, phase: 'http', legs, soft: true });
  assert.equal(res.ok, true, '环境级 + soft ⇒ 放行，不该判红');
  assert.equal(res.downgraded.length, 1);
  assert.equal(res.downgraded[0].name, 'A2 admin/version');
});

test('语义3b 部分 skip + E2E_UI_SOFT=1：401 不是环境级 ⇒ 不放行，判红（先分类再降级，不许 soft  blanket 放行）', () => {
  const legs = [
    { name: 'A1 health', skipped: false, reason: '' },
    { name: 'A2 admin/version', skipped: true, reason: R_401 },  // soft=1 但原因非环境级
  ];
  const res = assertNamedLegsRan({ requested: true, phase: 'http', legs, soft: true });
  assert.equal(res.ok, false);
  assert.equal(res.downgraded.length, 0);
  assert.equal(res.failures.length, 1);
  assert.match(res.message, /HTTP 401 invalid_credentials/);
  // 非整腿静默（A1 在跑）⇒ 用「不能用 skip 冒充通过」口径，不是「假通过」。
  assert.match(res.message, /不能用 skip 冒充通过/);
});

test('语义4 401 / 429 / 503 一律判红，E2E_UI_SOFT=1 也不放行', () => {
  for (const [label, reason] of [['401', R_401], ['429', R_429], ['503', R_503]]) {
    const legs = [{ name: `腿${label}`, skipped: true, reason }];
    const res = assertNamedLegsRan({ requested: true, phase: 'http', legs, soft: true });
    assert.equal(res.ok, false, `${label} 不该被 soft 放行`);
    assert.equal(res.failures.length, 1);
    assert.match(res.message, new RegExp(`HTTP ${label}`));
  }
});

test('语义4b 环境级 marker 集合逐个认（ECONNREFUSED/ENOTFOUND/EADDRNOTAVAIL/EHOSTUNREACH），soft 下都放行', () => {
  // 注：`ETIMEDOUT` 不在这里——#938 办②把它拆成两种形态，归类看下面两测（裸 ETIMEDOUT 保守判红）。
  // #938 二轮办 B：`socket hang up` **已从集合删掉**——它表达连接**建立之后**对端断开（服务活着却被掐），
  // 不是「环境没起/坐标错」，soft 下放行会把真回归洗绿；反向用例见文件末尾二轮那组。
  for (const marker of ['ECONNREFUSED', 'ENOTFOUND', 'EADDRNOTAVAIL', 'EHOSTUNREACH']) {
    const legs = [
      { name: 'ran', skipped: false, reason: '' },
      { name: `skip:${marker}`, skipped: true, reason: `fetch 失败：${marker} 192.0.2.1:9443` },
    ];
    const res = assertNamedLegsRan({ requested: true, phase: 'http', legs, soft: true });
    assert.equal(res.ok, true, `${marker} 应被认成环境级并放行`);
    assert.equal(res.downgraded.length, 1);
  }
});

test('语义4c 全腿环境级 skip + soft ⇒ 全放行（合法软降级，非整腿静默判红）', () => {
  const legs = [
    { name: 'H1 key-usage', skipped: true, reason: R_ENV },
    { name: 'H2 额度往返', skipped: true, reason: R_ENV },
  ];
  const res = assertNamedLegsRan({ requested: true, phase: 'http', legs, soft: true });
  assert.equal(res.ok, true, '全 skip 但都是环境级 + soft ⇒ 合法降级，不判红');
  assert.equal(res.downgraded.length, 2);
  assert.equal(res.failures.length, 0);
});

test('点名信号未设 E2E_HTTP 时 soft 也不影响（requested 是总闸）', () => {
  const res = assertNamedLegsRan({ requested: false, phase: 'http', legs: [{ name: 'x', skipped: true, reason: R_ENV }], soft: true });
  assert.equal(res.ok, true);
  assert.equal(res.downgraded.length, 0, '未点名 ⇒ 什么都不做，连 downgraded 都不记');
});

// ---- 回归：shouldSoftSkip 现有 phase 语义不许被新判据改动（#932 回归单测）----
// #938 二轮办 A：「message 不参与判定」只适用于 run 阶段那一步；probe 阶段现在也要看原因——
// 旧用例钉的 probe+soft+`docker 不可用`⇒true 是旧口径（只卡阶段），按新语义改钉 false；正向锚在下一条。
test('回归 shouldSoftSkip：phase=run 即便 soft 也 false；!soft 一律 false；run 阶段 message 不参与判定', () => {
  assert.equal(shouldSoftSkip({ soft: true, phase: 'run', message: 'net:: x' }), false);
  assert.equal(shouldSoftSkip({ soft: true, phase: 'run', message: R_ENV }), false);
  assert.equal(shouldSoftSkip({ soft: false, phase: 'probe', message: R_ENV }), false);
  // #938 三轮：docker 不可用是「本机工具缺失族」（这台机器没起 docker），soft 下该兑。
  assert.equal(shouldSoftSkip({ soft: true, phase: 'probe', message: 'docker 不可用' }), true);
});

test('#938二轮办A probe+soft 也要看原因：只放行环境级（与 assertNamedLegsRan 同一分类器），其余判红', () => {
  const P = (message) => shouldSoftSkip({ soft: true, phase: 'probe', message });
  // 环境级：连不上 ⇒ 放行（真跑不了不是产品的错）。
  assert.equal(P(R_ENV), true);
  assert.equal(P(R_TIMEOUT_NO_CONNECT), true);
  // 服务端应答：凭据不对/限流/503 ⇒ 判红（E2E_UI+soft+口令错静默 skip 正是 #937 要修的 bug 本体）。
  assert.equal(P(R_401), false);
  assert.equal(P(R_429), false);
  assert.equal(P(R_503), false);
  // 超时只有「连接未建立」算环境级：已连接后无响应 / 裸超时 ⇒ 判红。
  assert.equal(P(R_TIMEOUT_NO_RESPONSE), false);
  assert.equal(P('连不上：ETIMEDOUT 20000ms'), false);
  // #938 三轮：net:: 连通性名是环境级连通性族（逐个列名）⇒ probe+soft 该兑；
  // 但 net::ERR_BLOCKED_BY_RESPONSE / ERR_ABORTED 不在名单⇒仍判红（与 user-usage-e2e.mjs:806 同纪律）。
  assert.equal(P('net::ERR_CONNECTION_REFUSED'), true);
});

test('#938三轮 环境级两族钉表：上表每条字面串原样钉（兑/判红两侧）+ 两条反例', () => {
  const P = (message) => shouldSoftSkip({ soft: true, phase: 'probe', message });
  // —— 应兑（true）：本机工具缺失族 + 浏览器连通性名 ——
  assert.equal(P('docker 不可用（直连与 `sg docker -c` 都不行）：Cannot connect to the Docker daemon'), true, 'docker 不可用 ⇒ 兑');
  assert.equal(P('E2E_UI=1 但 playwright 容器 erix_station_playwright 不在跑（PLAYWRIGHT_CONTAINER 可指到别的）'), true, '容器不在跑 ⇒ 兑');
  assert.equal(P('容器 erix_station_playwright 里没有 /app/node_modules/playwright/index.mjs（UI 腿用容器里的 playwright，仓库不加这个依赖）'), true, '容器里缺 playwright ⇒ 兑');
  assert.equal(P('导航失败 net::ERR_CONNECTION_REFUSED'), true, '浏览器连通性名 ⇒ 兑');
  // —— 判红（false）：服务端应答 / 已连接后无响应 / 未识别 ——
  assert.equal(P('登录没拿到会话 cookie（HTTP 401 invalid_credentials） ⇒ UI 腿要登管理台'), false, 'HTTP 401 ⇒ 判红');
  assert.equal(P('连不上：ETIMEDOUT 20000ms（已连接后无响应）'), false, '已连接后无响应 ⇒ 判红');
  // —— 连接未建立的超时仍属连通性族 ⇒ 兑（上一轮行为不许坏）——
  assert.equal(P('https://station.fde.erix.vip/api/health 连不上：ETIMEDOUT 20000ms（连接未建立）'), true);
  // —— 两条反例（必须钉住，否则会把真缺陷放行）——
  assert.equal(P('Error: 读取版本失败 ⇒ 容器腿没有对账基准'), false, '含「容器」但非缺失 ⇒ 判红');
  assert.equal(P('net::ERR_BLOCKED_BY_RESPONSE'), false, '浏览器策略中止 ⇒ 判红');
  // 额外钉：裸 net::ERR_ABORTED / /api/admin/version 抛错串也不得被宽词误兑。
  assert.equal(P('net::ERR_ABORTED'), false);
  assert.equal(P('Error: HTTP 500 ⇒ /api/admin/version 没拿到 ⇒ A2/A3 无基准'), false);
});

test('uiSoft 只认 E2E_UI_SOFT==="1"', () => {
  assert.equal(uiSoft({ E2E_UI_SOFT: '1' }), true);
  assert.equal(uiSoft({ E2E_UI_SOFT: '0' }), false);
  assert.equal(uiSoft({}), false);
});

// ===========================================================================
// #938 一轮处置：办①（登记为空 ⇒ 判据空转）、办②（超时分连接前/后）、办④（服务端应答优先拒绝）。
// 都是同一块纯逻辑，继续住在根 `npm test`（无 docker、无活栈）。
// ===========================================================================

// 封装（四支共用的 `httpRequest`）按 socket 是否已连接产出两种可 grep 的形态。
const R_TIMEOUT_NO_CONNECT = 'https://station.fde.erix.vip/api/health 连不上：ETIMEDOUT 20000ms（连接未建立）';
const R_TIMEOUT_NO_RESPONSE = 'https://station.fde.erix.vip/api/health 连不上：ETIMEDOUT 20000ms（已连接后无响应）';

// 跑一条只有「ran + 被 skip 的待验腿」的登记表，返回结果（soft 开关由参数控制）。
function oneSkipped(reason, { soft = true, requested = true } = {}) {
  return assertNamedLegsRan({
    requested,
    phase: 'http',
    soft,
    legs: [
      { name: 'A1 health', skipped: false, reason: '' },
      { name: 'H1 待验腿', skipped: true, reason },
    ],
  });
}

test('#938办① requested 但 legs 省略 ⇒ 判红（登记为空 ⇒ 判据空转，等于没写）', () => {
  const res = assertNamedLegsRan({ requested: true, phase: 'http', soft: false });
  assert.equal(res.ok, false, '点名了却没登记任何腿 ⇒ 不能恒真');
  assert.equal(res.ran, 0);
  assert.match(res.message, /登记为空 ⇒ 判据空转，等于没写/);
  assert.match(res.message, /一条腿都没登记/);
});

test('#938办①b requested 但 legs: [] ⇒ 同样判红（与省略同形）；UI 阶段点名也盖到', () => {
  const http = assertNamedLegsRan({ requested: true, phase: 'http', legs: [], soft: false });
  assert.equal(http.ok, false);
  assert.match(http.message, /登记为空 ⇒ 判据空转，等于没写/);
  assert.match(http.message, /E2E_HTTP=1/);

  const ui = assertNamedLegsRan({ requested: true, phase: 'ui', legs: [], soft: false });
  assert.equal(ui.ok, false, 'phase=ui 同口径');
  assert.match(ui.message, /E2E_UI=1/);
});

test('#938办①c 未点名 + legs 空 ⇒ 仍然放行（别把本地没活栈的 npm test 搞挂）', () => {
  const res = assertNamedLegsRan({ requested: false, phase: 'http', legs: [], soft: false });
  assert.equal(res.ok, true);
  assert.equal(res.message, '');
});

test('#938办② ETIMEDOUT（连接未建立）算环境级：soft 下合法降级，诊断能点名', () => {
  const res = oneSkipped(R_TIMEOUT_NO_CONNECT, { soft: true });
  assert.equal(res.ok, true, '连接未建立 = 坏坐标/无路由，是环境形状，soft 该放行');
  assert.equal(res.downgraded.length, 1);
  assert.equal(res.downgraded[0].name, 'H1 待验腿');
  // 不带 soft 时照样判红（环境级只在 soft 下放行）。
  assert.equal(oneSkipped(R_TIMEOUT_NO_CONNECT, { soft: false }).ok, false);
});

test('#938办②b ETIMEDOUT（已连接后无响应）不算环境级：soft=true 也判红（服务活着却不响应）', () => {
  const res = oneSkipped(R_TIMEOUT_NO_RESPONSE, { soft: true });
  assert.equal(res.ok, false, '已连接 ⇒ 服务在跑却不回话，是产品形状，soft 不许放行');
  assert.equal(res.downgraded.length, 0);
  assert.equal(res.failures.length, 1);
  assert.match(res.message, /ETIMEDOUT 20000ms（已连接后无响应）/);
});

test('#938办②c 裸 ETIMEDOUT（无后缀）保守判红：分不清连接前/后就不放行', () => {
  const res = oneSkipped('连不上：ETIMEDOUT 20000ms', { soft: true });
  assert.equal(res.ok, false);
  assert.equal(res.downgraded.length, 0);
});

test('#938办④ 复合 reason（同时有连接未建立与 HTTP 429 rate_limited）⇒ 服务端应答优先拒绝 ⇒ 判红', () => {
  const composite = `登录失败：https://admin.fde.erix.vip/api/admin/login 连不上：ETIMEDOUT 20000ms（连接未建立） 但服务端已应答 HTTP 429 rate_limited`;
  const res = oneSkipped(composite, { soft: true });
  assert.equal(res.ok, false, '只要出现服务端应答信号，无论有没有网络标记都算红');
  assert.equal(res.downgraded.length, 0);
  assert.match(res.message, /HTTP 429 rate_limited/);
});

test('#938办④b 纯 ECONNREFUSED（无服务端应答信号）⇒ 仍是环境级，soft 放行（优先拒绝不许误伤）', () => {
  const res = oneSkipped('登录 fetch 失败：connect ECONNREFUSED 192.0.2.1:9443', { soft: true });
  assert.equal(res.ok, true);
  assert.equal(res.downgraded.length, 1);
});

test('#938办④c 服务端应答信号逐个认：HTTP 4xx/5xx / invalid_credentials / rate_limited / email_send_failed 都不得被 soft 放行', () => {
  for (const sig of ['HTTP 401 invalid_credentials', 'HTTP 429 rate_limited', 'HTTP 503 email_send_failed', 'HTTP 500']) {
    const composite = `连不上：ETIMEDOUT 20000ms（连接未建立） ⇒ 实际 ${sig}`;
    const res = oneSkipped(composite, { soft: true });
    assert.equal(res.ok, false, `${sig} 不得被环境标记遮蔽后放行`);
    assert.match(res.message, new RegExp(sig.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
});

// ---------------------------------------------------------------------------
// #938 二轮：办 B（`socket hang up` 移出环境级集合——两面各钉一遍）与办 C（服务端应答状态码加词边界）。
// ---------------------------------------------------------------------------

test('#938二轮办B socket hang up 不再是环境级：assertNamedLegsRan 侧 soft=true 也判红', () => {
  // `socket hang up` 表达连接**建立之后**对端断开（服务活着却被掐）：属服务异常，不是「环境没起/坐标错」。
  // 连接未建立的断连由 ECONNREFUSED / EHOSTUNREACH / ETIMEDOUT…（连接未建立）覆盖，不需要这条 marker。
  const res = oneSkipped('登录 fetch 失败：socket hang up', { soft: true });
  assert.equal(res.ok, false);
  assert.equal(res.downgraded.length, 0);
  assert.equal(res.failures.length, 1);
});

test('#938二轮办B socket hang up：shouldSoftSkip 侧同样判红（与 assertNamedLegsRan 同一分类器，两处同源）', () => {
  assert.equal(shouldSoftSkip({ soft: true, phase: 'probe', message: '登录 fetch 失败：socket hang up' }), false);
});

test('#938二轮办C 服务端应答状态码带词边界：HTTP 200/302 不算应答拒绝；HTTP 401ms/4000 这类非精确串不再命中', () => {
  // 2xx/3xx 出现在环境级 reason 里：不触发优先拒绝（别让 2xx 被当红）。
  for (const sig of ['HTTP 200', 'HTTP 302']) {
    const res = oneSkipped(`登录 fetch 失败：connect ECONNREFUSED 127.0.0.1:9443（附带 ${sig} 计数）`, { soft: true });
    assert.equal(res.ok, true, `${sig} 不该触发服务端应答拒绝`);
    assert.equal(res.downgraded.length, 1);
    assert.equal(shouldSoftSkip({ soft: true, phase: 'probe', message: `ECONNREFUSED ${sig}` }), true);
  }
  // 词边界：`HTTP 401ms` / `HTTP 4000` 不是精确三位状态码，不再命中（旧形态会把真环境级原因误拒成红）。
  for (const sig of ['HTTP 401ms', 'HTTP 4000']) {
    const res = oneSkipped(`登录 fetch 失败：connect ECONNREFUSED 127.0.0.1:9443（${sig} 是耗时/乱串）`, { soft: true });
    assert.equal(res.ok, true, `${sig} 不该被当成服务端应答`);
    assert.equal(shouldSoftSkip({ soft: true, phase: 'probe', message: `ECONNREFUSED ${sig}` }), true);
  }
  // 边界收紧不许漏掉精确三位状态码：401 混在环境级 reason 里仍须优先拒绝。
  assert.equal(shouldSoftSkip({ soft: true, phase: 'probe', message: 'ECONNREFUSED 前缀串 HTTP 401 后缀串' }), false);
  assert.equal(oneSkipped('连不上：ETIMEDOUT 20000ms（连接未建立） ⇒ 实际 HTTP 401 invalid_credentials', { soft: true }).ok, false);
});

// ---------------------------------------------------------------------------
// #938 四轮：分类器判定表（判据②逐条）+ 办②措辞单一口径 + 办④运行期判红。
// 这张表是「主闸」的牙齿：每条直喂 shouldSoftSkip({soft:true,phase:'probe',message})。
// ---------------------------------------------------------------------------
test('#938四轮办②/判据② 分类器判定表：软降级族逐条兑、判红族逐条红（单一口径）', () => {
  const DOWNGRADABLE = [
    'docker 不可用（直连与 sg docker -c 都不行）',
    'playwright 容器 does-not-exist-xyz 不在跑（缺浏览器腿执行环境）',
    'playwright 容器 does-not-exist-xyz 没在跑（历史措辞，也要兑）',
    '容器 pw 里没有 /app/node_modules/playwright/index.mjs',
    'net::ERR_CONNECTION_REFUSED',
    'net::ERR_NAME_NOT_RESOLVED',
    '连不上：ETIMEDOUT 20000ms（连接未建立）',
  ];
  const HARD_RED = [
    'HTTP 401 invalid_credentials',
    'HTTP 429 rate_limited',
    'HTTP 503 email_send_failed',
    'ETIMEDOUT 20000ms（已连接后无响应）',
    'socket hang up',
    'net::ERR_BLOCKED_BY_RESPONSE',
    'net::ERR_ABORTED',
    'net::',
    '活栈未起 ⇒ 容器腿没有对账基准',
    'ECONNRESET',
  ];
  for (const m of DOWNGRADABLE) {
    assert.equal(shouldSoftSkip({ soft: true, phase: 'probe', message: m }), true, `应兑（环境级）：${m}`);
  }
  for (const m of HARD_RED) {
    assert.equal(shouldSoftSkip({ soft: true, phase: 'probe', message: m }), false, `应判红：${m}`);
  }
});

test('#938四轮办② 「不在跑」与「没在跑」两种措辞都兑，docker.sock 无权限产形（docker 不可用开头）也兑', () => {
  assert.equal(shouldSoftSkip({ soft: true, phase: 'probe', message: 'playwright 容器 pw 不在跑（容器名 pw）' }), true);
  assert.equal(shouldSoftSkip({ soft: true, phase: 'probe', message: 'playwright 容器 pw 没在跑（容器名 pw）' }), true);
  // admin-nav-cols dockerProbe 产形：以 `docker 不可用` 开头 ⇒ 命中既有短语，不再靠新增标记。
  assert.equal(
    shouldSoftSkip({ soft: true, phase: 'probe', message: 'docker 不可用（docker.sock 无权限：用 sg docker 或把用户加进 docker 组）' }),
    true,
  );
});

test('#938四轮办④ 运行期（phase=run）徽标停在「…」⇒ shouldSoftSkip 恒 false（判红，不许 skip 退化）', () => {
  const stuck = '等 30s 徽标仍停在「…」，网关未出数（stuckPending=1，读数 total=0）';
  assert.equal(shouldSoftSkip({ soft: true, phase: 'run', message: stuck }), false);
  assert.equal(shouldSoftSkip({ soft: false, phase: 'run', message: stuck }), false);
});
