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

test('语义4b 环境级 marker 集合逐个认（ECONNREFUSED/ENOTFOUND/EADDRNOTAVAIL/EHOSTUNREACH/socket hang up），soft 下都放行', () => {
  // 注：`ETIMEDOUT` 不在这里——#938 办②把它拆成两种形态，归类看下面两测（裸 ETIMEDOUT 保守判红）。
  for (const marker of ['ECONNREFUSED', 'ENOTFOUND', 'EADDRNOTAVAIL', 'EHOSTUNREACH', 'socket hang up']) {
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
test('回归 shouldSoftSkip：phase=run 即便 soft 也 false；phase=probe 且 soft 才 true；!soft 一律 false', () => {
  assert.equal(shouldSoftSkip({ soft: true, phase: 'run', message: 'net:: x' }), false);
  assert.equal(shouldSoftSkip({ soft: true, phase: 'probe', message: 'docker 不可用' }), true);
  assert.equal(shouldSoftSkip({ soft: false, phase: 'probe', message: 'docker 不可用' }), false);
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
