// issue #946 阶段 3c 判据 1：`portal/src/capability-metrics.js` 的形状与累加语义。
//
// 这个模块只有一个模块级状态对象，所以本文件的重点是四件事：
//   格A 空快照的**确定形状**（`deepEqual` 一个字面量期望对象——把「0」与 `{}` 钉死，
//        钉住它是因为少一个键在消费方就是一条 TypeError，而 `{}` 与 `undefined` 只有一字之差）；
//   格B 累加正确（ok / error / errorClass / denied 分别落在自己的桶里，互不串）；
//   格C `reset` 之后回到格A（复位必须**彻底**：桶要真的清空，不是留着旧键写 0）；
//   格D 键里不含 `slug` / `fde`（基数爆炸 + 身份泄露这条红线，由「传进去也出不来」实证）。
// 另加三格兜底：键序稳定、快照是深拷贝、非法标签/非法面/非法 outcome 的行为。
// 判绿只看退出码。
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  incCapabilityCall, incPolicyDenied, capabilityMetricsSnapshot, resetCapabilityMetrics,
  CAPABILITY_SURFACES, UNKNOWN_ERROR_CLASS, OTHER_LABEL,
} from '../src/capability-metrics.js';
import { DENY_REASONS, HUB_ERRORS } from '../src/mcp-hub.js';

// 状态是模块级的 ⇒ 每条用例从干净开始（这正是 `resetCapabilityMetrics()` 存在的理由）。
afterEach(() => resetCapabilityMetrics());

/** 格A / 格C 共用的空形状**字面量**（不写成工厂函数：工厂函数会跟着实现一起被改错）。 */
const EMPTY_SNAPSHOT = {
  hub: { calls: { ok: 0, error: 0 }, byErrorClass: {}, denied: {} },
};

test('格A 空快照是确定形状：全 0、byErrorClass/denied 是 {} 而不是 undefined', () => {
  const snap = capabilityMetricsSnapshot();
  assert.deepEqual(snap, EMPTY_SNAPSHOT);
  assert.equal(snap.hub.byErrorClass !== undefined, true, '`{}` 与 `undefined` 的区别：消费方直取路径不许抛');
  assert.equal(snap.hub.denied !== undefined, true);
  assert.equal(JSON.stringify(snap), '{"hub":{"calls":{"ok":0,"error":0},"byErrorClass":{},"denied":{}}}',
    '键序也钉住（ok 在 error 前、hub 是唯一顶层键）：没有随机量、没有时间戳');
});

test('格B incCapabilityCall / incPolicyDenied 各自累加，不互相串桶', () => {
  incCapabilityCall({ surface: 'hub', kind: 'mcp', outcome: 'ok' });
  incCapabilityCall({ surface: 'hub', kind: 'mcp', outcome: 'ok' });
  incCapabilityCall({ surface: 'hub', kind: 'mcp', outcome: 'error', errorClass: HUB_ERRORS.TIMEOUT });
  incCapabilityCall({ surface: 'hub', kind: 'mcp', outcome: 'error', errorClass: HUB_ERRORS.TIMEOUT });
  incCapabilityCall({ surface: 'hub', kind: 'mcp', outcome: 'error', errorClass: HUB_ERRORS.UNREACHABLE });
  incPolicyDenied({ surface: 'hub', kind: 'mcp', reason: DENY_REASONS.NOT_INSTALLED });
  incPolicyDenied({ surface: 'hub', kind: 'mcp', reason: DENY_REASONS.NOT_INSTALLED });
  incPolicyDenied({ surface: 'hub', kind: 'mcp', reason: DENY_REASONS.DISABLED });

  assert.deepEqual(capabilityMetricsSnapshot(), {
    hub: {
      calls: { ok: 2, error: 3 },
      byErrorClass: { [HUB_ERRORS.TIMEOUT]: 2, [HUB_ERRORS.UNREACHABLE]: 1 },
      denied: { [DENY_REASONS.DISABLED]: 1, [DENY_REASONS.NOT_INSTALLED]: 2 },
    },
  });
  // `calls.error` 是总数，`byErrorClass` 是分布：两者必须自洽（否则看数的人会把分布当总数）。
  const snap = capabilityMetricsSnapshot();
  const sum = Object.values(snap.hub.byErrorClass).reduce((a, b) => a + b, 0);
  assert.equal(sum, snap.hub.calls.error);
});

test('格C reset 之后回到格A 的形状（桶真清空，不是留旧键写 0）', () => {
  incCapabilityCall({ surface: 'hub', outcome: 'error', errorClass: HUB_ERRORS.BACKOFF });
  incPolicyDenied({ surface: 'hub', reason: DENY_REASONS.IDENTITY_MISSING });
  resetCapabilityMetrics();
  const snap = capabilityMetricsSnapshot();
  assert.deepEqual(snap, EMPTY_SNAPSHOT);
  assert.equal(JSON.stringify(snap), JSON.stringify(EMPTY_SNAPSHOT), '复位后连键序都与格A 逐字节相同');
  // 复位之后还能继续数（不是把状态对象换成了一个冻结的尸体）。
  incCapabilityCall({ surface: 'hub', outcome: 'ok' });
  assert.equal(capabilityMetricsSnapshot().hub.calls.ok, 1);
});

test('格D slug / fde 传进来也不会出现在快照里（签名允许多余字段，但绝不做键）', () => {
  incCapabilityCall({ surface: 'hub', kind: 'mcp', outcome: 'ok', slug: 'x', fde: 'y', fde_id: 'u1' });
  incCapabilityCall({ surface: 'hub', kind: 'mcp', outcome: 'error', errorClass: HUB_ERRORS.UNREACHABLE, slug: 'x', fde: 'y' });
  incPolicyDenied({ surface: 'hub', kind: 'mcp', reason: DENY_REASONS.NOT_MCP, slug: 'x', fde: 'y' });
  const text = JSON.stringify(capabilityMetricsSnapshot());
  for (const leak of ['"x"', '"y"', '"u1"', 'slug', 'fde']) {
    assert.ok(!text.includes(leak), `快照里出现了 ${leak}：${text}`);
  }
  // 数量一条不少：忽略的是**维度**，不是**计数**。
  assert.deepEqual(capabilityMetricsSnapshot(), {
    hub: { calls: { ok: 1, error: 1 }, byErrorClass: { [HUB_ERRORS.UNREACHABLE]: 1 }, denied: { [DENY_REASONS.NOT_MCP]: 1 } },
  });
});

test('快照是深拷贝且键序稳定：改返回值不改计数器，两次读数逐字节相同', () => {
  incCapabilityCall({ surface: 'hub', outcome: 'error', errorClass: HUB_ERRORS.BAD_RESPONSE });
  incPolicyDenied({ surface: 'hub', reason: DENY_REASONS.NOT_PUBLISHED });
  const a = capabilityMetricsSnapshot();
  const b = capabilityMetricsSnapshot();
  assert.equal(JSON.stringify(a), JSON.stringify(b), '键序不许取决于谁先到（否则界面刷新像换了数据）');
  a.hub.calls.ok = 999;
  a.hub.byErrorClass[HUB_ERRORS.BAD_RESPONSE] = 999;
  a.hub.denied.injected = 1;
  assert.deepEqual(capabilityMetricsSnapshot().hub, {
    calls: { ok: 0, error: 1 },
    byErrorClass: { [HUB_ERRORS.BAD_RESPONSE]: 1 },
    denied: { [DENY_REASONS.NOT_PUBLISHED]: 1 },
  }, '读一次读数不是一次写');
});

test('兜底桶：error 没给 errorClass ⇒ unknown；不合格标签 ⇒ other（挡 message 与 slug 撑爆基数）', () => {
  incCapabilityCall({ surface: 'hub', outcome: 'error' });
  incCapabilityCall({ surface: 'hub', outcome: 'error', errorClass: '' });
  incCapabilityCall({ surface: 'hub', outcome: 'error', errorClass: 'boom: ENOENT /srv/x' });   // 整条 message
  incCapabilityCall({ surface: 'hub', outcome: 'error', errorClass: 'acme-search' });           // slug 当标签
  incPolicyDenied({ surface: 'hub', reason: null });
  const snap = capabilityMetricsSnapshot();
  assert.equal(snap.hub.calls.error, 4, '总数照记：兜底只是不分桶，不是不计数');
  assert.equal(snap.hub.byErrorClass[UNKNOWN_ERROR_CLASS], 2);
  assert.equal(snap.hub.byErrorClass[OTHER_LABEL], 2);
  assert.equal(Object.keys(snap.hub.byErrorClass).length, 2, '基数被夹住：四条脏标签只占两个桶');
  assert.equal(snap.hub.denied[OTHER_LABEL], 1);
});

test('未知 surface / 未知 outcome ⇒ 丢弃（快照形状是钉死的，兜底不往 calls 里塞东西）', () => {
  incCapabilityCall({ surface: 'gateway', outcome: 'ok' });
  incCapabilityCall({ surface: undefined, outcome: 'ok' });
  incCapabilityCall({ outcome: 'ok' });
  incCapabilityCall({ surface: 'hub', outcome: 'maybe' });
  incCapabilityCall();
  incPolicyDenied({ surface: 'gateway', reason: DENY_REASONS.DISABLED });
  incPolicyDenied();
  assert.deepEqual(capabilityMetricsSnapshot(), EMPTY_SNAPSHOT);
});

test('surface 常量与 hub 端点用的一致（写错面名 ⇒ 一条都不计）', () => {
  assert.deepEqual(CAPABILITY_SURFACES, { HUB: 'hub' });
});

test('#946 3c 闭集白名单：格式合法但不在枚举里的标签一律进 other（防原型键 + 无界基数）', () => {
  // 评审 `cp-2611300321-e7hq23` 必修：只校验字符格式不够——`constructor` 这类**格式合法**
  // 的字符串能过 `LABEL_RE`，落进桶里就是原型键 + 无界基数。
  resetCapabilityMetrics();
  incCapabilityCall({ surface: 'hub', kind: 'mcp', outcome: 'error', errorClass: 'constructor' });
  incCapabilityCall({ surface: 'hub', kind: 'mcp', outcome: 'error', errorClass: '__proto__' });
  incCapabilityCall({ surface: 'hub', kind: 'mcp', outcome: 'error', errorClass: 'some_new_code' });
  incPolicyDenied({ surface: 'hub', kind: 'mcp', reason: 'made_up_reason' });
  const snap = capabilityMetricsSnapshot();
  assert.deepEqual(Object.keys(snap.hub.byErrorClass), ['other'], `表外错误类必须归 other：${JSON.stringify(snap.hub.byErrorClass)}`);
  assert.equal(snap.hub.byErrorClass.other, 3);
  assert.deepEqual(Object.keys(snap.hub.denied), ['other'], `表外拒绝原因必须归 other：${JSON.stringify(snap.hub.denied)}`);
  // 原型没被污染（无原型桶 + 白名单双保险）
  assert.equal({}.constructor, Object, 'Object.prototype 不许被污染');
  assert.equal(Object.keys(snap.hub.byErrorClass).includes('__proto__'), false);
});

test('#946 3c 白名单与上游枚举**逐字一致**（上游加值而这里漏加 ⇒ 新值全进 other ⇒ 这格红）', async () => {
  // 评审 `cp-2611300335-ydkxdy` 必修②：白名单是手抄的，上游 `HUB_ERRORS` / `DENY_REASONS`
  // 新增值时如果没有同步，新错误码会静默落进 `other`（观测面失去分辨力）。用**集合包含**钉住：
  // 上游每个值都必须在白名单里；反过来白名单里也不许有上游没有的（防止拼错）。
  const { HUB_ERRORS, DENY_REASONS } = await import('../src/mcp-hub.js');
  const { ERROR_CLASSES, DENY_REASON_LABELS } = await import('../src/capability-metrics.js');
  const upstreamErrors = new Set(Object.values(HUB_ERRORS));
  const upstreamReasons = new Set(Object.values(DENY_REASONS));
  for (const code of upstreamErrors) {
    assert.ok(ERROR_CLASSES.includes(code), `ERROR_CLASSES 漏了 HUB_ERRORS 的 ${code}`);
  }
  for (const reason of upstreamReasons) {
    assert.ok(DENY_REASON_LABELS.includes(reason), `DENY_REASON_LABELS 漏了 DENY_REASONS 的 ${reason}`);
  }
  // 反向：白名单里除了兜底值之外，不许出现上游没有的名字（防手抄拼错）
  for (const code of ERROR_CLASSES) {
    assert.ok(upstreamErrors.has(code) || code === 'unknown',
      `ERROR_CLASSES 里的 ${code} 不在 HUB_ERRORS 里（拼错了？）`);
  }
  for (const reason of DENY_REASON_LABELS) {
    assert.ok(upstreamReasons.has(reason), `DENY_REASON_LABELS 里的 ${reason} 不在 DENY_REASONS 里（拼错了？）`);
  }
});

// ---------------------------------------------------------------------------
// #1031 收尾卫生：`byErrorClass` / `denied` 是**计数器**不是文案表。普通对象上 `'constructor'`
// 会读成函数，而 `函数 + 1` 是**字符串拼接** ⇒ 指标当场烂掉。防线是两层：闭集白名单把脏标签
// 折进 `other`（脏键根本进不来）+ 桶本身是 `Object.create(null)`（`__proto__` 那个面不存在，
// 而写侧只能靠无原型：普通对象上 `map['__proto__'] = n` 不建自有属性）；读侧走 `ownValue`
// （见 `dict.js#ownValue`）。
// ---------------------------------------------------------------------------
// ⚠ 判据边界（#1097 评审 nit，已核实）：**这条打不红计数点的 `ownValue`**——`constructor` /
//   `__proto__` 在到达计数桶之前就被闭集白名单折进 `other` 了，所以即使把计数点退回
//   `map[key] ?? 0`，本用例照样全绿。它钉的是**结果**（白名单折叠后计数是数字、桶里不多出继承名键），
//   不是**机制**；机制由 `dict.test.js` 的 DV-2…DV-5 覆盖（那几条在 `ownValue` 退回 `??` 时会红）。
//   别把这条读成「计数点已覆盖」。
test('格E 脏标签（`constructor` / `__proto__`）被白名单折进 other：计数是数字、桶里不多出继承名键（不含计数点机制覆盖）', () => {
  incCapabilityCall({ surface: 'hub', outcome: 'error', errorClass: 'constructor' });
  incCapabilityCall({ surface: 'hub', outcome: 'error', errorClass: 'constructor' });
  incCapabilityCall({ surface: 'hub', outcome: 'error', errorClass: '__proto__' });
  const snap = capabilityMetricsSnapshot();
  assert.equal(snap.hub.calls.error, 3, '总数照常累加');
  // 三个脏标签全被闭集白名单折进兜底桶，且必须是**数字** 3
  assert.equal(typeof snap.hub.byErrorClass[OTHER_LABEL], 'number', '计数必须是数字，不能是字符串拼接');
  assert.equal(snap.hub.byErrorClass[OTHER_LABEL], 3);
  // 桶里不许多出以继承名命名的键（写必须落在自有属性上）
  for (const k of ['constructor', '__proto__', 'toString']) {
    assert.equal(Object.hasOwn(snap.hub.byErrorClass, k), false, `桶里不该有键 ${k}`);
  }
  // 拒绝面同理
  incPolicyDenied({ surface: 'hub', reason: 'constructor' });
  const snap2 = capabilityMetricsSnapshot();
  assert.equal(snap2.hub.denied[OTHER_LABEL], 1);
  assert.equal(typeof snap2.hub.denied[OTHER_LABEL], 'number');
  assert.equal(Object.hasOwn(snap2.hub.denied, 'constructor'), false);
  // 反证（钉住这个坑真实存在）：普通对象上旧写法 `(map[key] ?? 0) + 1` 拿到的不是数字
  const naiveSum = (({})['constructor'] ?? 0) + 1;
  assert.equal(typeof naiveSum, 'string', '普通对象上 `函数 + 1` 会退化成字符串拼接');
});
