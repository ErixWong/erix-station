// @ts-check
// #932：钉死 e2e-ui-soft.mjs 三个导出的**实际行为**（照实现钉，不凭想象）。
// 运行：node --test 会自动发现 portal/test/*.test.js。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  shouldSoftSkip,
  uiSoft,
  hostResolverRules,
  HOST_MAP_RETIRED_MESSAGE,
} from '../integration/lib/e2e-ui-soft.mjs';

// ---- shouldSoftSkip：soft × 阶段 × 原因三道门（#938 二轮办 A：probe 也要原因属环境级）----

// ① phase:'run' 无论 message 是什么都 false——含网络类文案也要钉死。
test('shouldSoftSkip: phase=run + 网络文案 + soft:true 仍判 false（红，不降级）', () => {
  assert.equal(
    shouldSoftSkip({ soft: true, phase: 'run', message: 'net::ERR_NAME_NOT_RESOLVED at https://admin' }),
    false,
  );
  assert.equal(shouldSoftSkip({ soft: true, phase: 'run', message: 'ECONNREFUSED' }), false);
  assert.equal(shouldSoftSkip({ soft: true, phase: 'run', message: '' }), false);
  assert.equal(shouldSoftSkip({ soft: true, phase: 'run' }), false);
});

// ② phase:'probe' + 原因属环境级：soft:true ⇒ true，soft:false ⇒ false。
test('shouldSoftSkip: phase=probe + 环境级原因，soft 决定 true/false', () => {
  assert.equal(shouldSoftSkip({ soft: true, phase: 'probe', message: 'connect ECONNREFUSED 192.0.2.1:9443' }), true);
  // #938 三轮：chromium 连通性错误名（逐个列名）也是环境级连通性族。
  assert.equal(shouldSoftSkip({ soft: true, phase: 'probe', message: 'net::ERR_CONNECTION_REFUSED' }), true);
  assert.equal(shouldSoftSkip({ soft: false, phase: 'probe', message: 'connect ECONNREFUSED 192.0.2.1:9443' }), false);
});

// ②b #938 二轮办 A：probe 阶段原因**非**环境级 ⇒ soft 也判红（旧口径「不看原因」已收紧）。
test('shouldSoftSkip: phase=probe + 非环境级原因 ⇒ soft 也 false（401/429/503/socket hang up）', () => {
  for (const message of [
    '登录没拿到会话 cookie（HTTP 401 invalid_credentials）',
    '登录没拿到会话 cookie（HTTP 429 rate_limited）',
    '登录没拿到会话 cookie（HTTP 503 email_send_failed）',
    'fetch 失败：socket hang up',
  ]) {
    assert.equal(shouldSoftSkip({ soft: true, phase: 'probe', message }), false, message);
  }
});

// ③ 未知 message / 空 message：#938 二轮办 A 后 probe 阶段还要原因属环境级——空/未知文案
// 分不进环境级 ⇒ false（旧语义「分不清就放行」变「分不清就不放行」）。
test('shouldSoftSkip: 未知/空 message ⇒ 环境级不成立，probe+soft 也 false', () => {
  // probe + soft：空、未知、缺失的 message 都不再放行。
  assert.equal(shouldSoftSkip({ soft: true, phase: 'probe', message: '' }), false);
  assert.equal(shouldSoftSkip({ soft: true, phase: 'probe', message: '一些完全未知的中文原因' }), false);
  assert.equal(shouldSoftSkip({ soft: true, phase: 'probe' }), false); // message 走默认值 ''
  // soft 为假一律 false。
  assert.equal(shouldSoftSkip({ soft: false, phase: 'probe', message: 'connect ECONNREFUSED' }), false);
  // 无参调用：soft 默认 false ⇒ false。
  assert.equal(shouldSoftSkip(), false);
  // 既不是 probe 也不是 run 的 phase（例如 undefined）⇒ 非 probe ⇒ false（阶段判断在前，环境级原因也不参与）。
  assert.equal(shouldSoftSkip({ soft: true, phase: undefined, message: 'connect ECONNREFUSED' }), false);
  assert.equal(shouldSoftSkip({ soft: true, message: 'connect ECONNREFUSED' }), false); // 无 phase
});

// ---- uiSoft ----

test('uiSoft: 只有 E2E_UI_SOFT=1 才为真', () => {
  assert.equal(uiSoft({ E2E_UI_SOFT: '1' }), true);
  assert.equal(uiSoft({ E2E_UI_SOFT: '0' }), false);
  assert.equal(uiSoft({ E2E_UI_SOFT: 'true' }), false);
  assert.equal(uiSoft({}), false);
});

// ---- hostResolverRules ----

// ④ E2E_RESOLVE 与 E2E_HOST_MAP 同时存在且不同：取前者取值，旧名一律不进映射、只回 retired 停用提示（切片3 方案c）。
test('hostResolverRules: 两个变量同时存在且不同 ⇒ 只用 E2E_RESOLVE 取值并回 retired 停用提示', () => {
  const r = hostResolverRules({
    E2E_RESOLVE: 'admin.example=1.2.3.4',
    E2E_HOST_MAP: 'admin.example=9.9.9.9',
  });
  assert.equal(r.rules, 'MAP admin.example 1.2.3.4');
  assert.equal(r.retired, HOST_MAP_RETIRED_MESSAGE);
  // entries 也来自 E2E_RESOLVE，不含旧名那条 IP。
  assert.deepEqual(r.entries, [{ host: 'admin.example', ip: '1.2.3.4' }]);
});

// 两个变量同时存在且**相同** ⇒ 切片3 (c) 同值也判红（旧名只要非空就 retired，不区分值是否相同）。
test('hostResolverRules: 两个变量相同 ⇒ 旧名非空仍判红（不区分值是否相同）', () => {
  const r = hostResolverRules({ E2E_RESOLVE: 'admin.example=1.2.3.4', E2E_HOST_MAP: 'admin.example=1.2.3.4' });
  assert.equal(r.rules, 'MAP admin.example 1.2.3.4');
  assert.equal(r.retired, HOST_MAP_RETIRED_MESSAGE);
});

// ⑤ 只有 E2E_HOST_MAP（旧名）：切片3 方案c —— 旧名一律不参与取值、只判红；判红消息不许被 soft 降级。
test('hostResolverRules: 只有旧名 E2E_HOST_MAP ⇒ 旧名的值不再进映射、只回 retired 判红', () => {
  const r = hostResolverRules({ E2E_HOST_MAP: 'admin.example=5.6.7.8' });
  assert.equal(r.retired, HOST_MAP_RETIRED_MESSAGE, '旧名非空即判红');
  assert.ok(!r.rules.includes('5.6.7.8'), '旧名的值不再进映射');
  assert.equal(
    shouldSoftSkip({ soft: true, phase: 'probe', message: HOST_MAP_RETIRED_MESSAGE }),
    false,
    '判红消息不许被 E2E_UI_SOFT 降级',
  );
});

// ⑤b 空串按未提供：E2E_HOST_MAP='' ⇒ 不判红（retired 为 null）。
test('hostResolverRules: E2E_HOST_MAP 为空串 ⇒ 按未提供处理，retired 为 null', () => {
  const r = hostResolverRules({ E2E_HOST_MAP: '' });
  assert.equal(r.retired, null);
});

// ⑥ 无 `=` 的条目被丢弃，输出串形如 MAP a 1.2.3.4,MAP b 5.6.7.8（逗号连接）。
test('hostResolverRules: 丢弃无 = 的条目，多条规则逗号连接', () => {
  const r = hostResolverRules({ E2E_RESOLVE: 'a=1.2.3.4,,garbage-no-equals, b = 5.6.7.8 ,' });
  assert.equal(r.rules, 'MAP a 1.2.3.4,MAP b 5.6.7.8');
  assert.deepEqual(r.entries, [{ host: 'a', ip: '1.2.3.4' }, { host: 'b', ip: '5.6.7.8' }]);
});

// 缺省：两个变量都没有 ⇒ 用与现有脚本一致的缺省串（两条 host，映到本机回环）。
test('hostResolverRules: 两者皆无 ⇒ 缺省两条 host 映到 127.0.0.1', () => {
  const r = hostResolverRules({});
  assert.equal(r.rules, 'MAP admin.fde.erix.vip 127.0.0.1,MAP station.fde.erix.vip 127.0.0.1');
  assert.equal(r.retired, null);
  assert.deepEqual(r.entries, [
    { host: 'admin.fde.erix.vip', ip: '127.0.0.1' },
    { host: 'station.fde.erix.vip', ip: '127.0.0.1' },
  ]);
});

// ---- #932 切片 2：第二参 { fallback } ----

// ⑦ 传了 fallback 且两个环境变量都不在 ⇒ 用调用方自己的缺省串（而不是 DEFAULT_RESOLVE）。
// 各脚本原缺省串并不全同（有的只映 admin），所以不能为了少加参数而统一缺省串。
test('hostResolverRules: 传 fallback 且两者皆无 ⇒ 用 fallback 取代 DEFAULT_RESOLVE', () => {
  const r = hostResolverRules({}, { fallback: 'admin.only.example=10.20.30.40' });
  assert.equal(r.rules, 'MAP admin.only.example 10.20.30.40');
  assert.deepEqual(r.entries, [{ host: 'admin.only.example', ip: '10.20.30.40' }]);
  assert.equal(r.retired, null, 'fallback 是调用方自带缺省串，与旧名无关 ⇒ 不该报 retired');
  // 多条 fallback 仍逗号连接、仍丢弃非法条目。
  const r2 = hostResolverRules({}, { fallback: 'a.example=1.1.1.1,bogus,b.example=2.2.2.2' });
  assert.equal(r2.rules, 'MAP a.example 1.1.1.1,MAP b.example 2.2.2.2');
});

// ⑧ 不传 fallback（或传空）⇒ 仍用模块内 DEFAULT_RESOLVE（切片 1 行为逐字不变）。
test('hostResolverRules: 不传 fallback ⇒ 仍用 DEFAULT_RESOLVE（与切片 1 一致）', () => {
  const bare = hostResolverRules({});
  const explicitUndefined = hostResolverRules({}, { fallback: undefined });
  const emptyOpts = hostResolverRules({}, {});
  assert.equal(bare.rules, 'MAP admin.fde.erix.vip 127.0.0.1,MAP station.fde.erix.vip 127.0.0.1');
  assert.equal(explicitUndefined.rules, bare.rules);
  assert.equal(emptyOpts.rules, bare.rules);
  // fallback 为空串也算「没传」⇒ 不能把 rules 拼成空串。
  assert.equal(hostResolverRules({}, { fallback: '' }).rules, bare.rules);
});

// ⑨ E2E_RESOLVE 存在时 fallback **不参与**（优先级不变）；旧名存在时同理。
test('hostResolverRules: E2E_RESOLVE 存在 ⇒ fallback 不参与', () => {
  const r = hostResolverRules(
    { E2E_RESOLVE: 'from.env.example=9.9.9.9' },
    { fallback: 'from.fallback.example=8.8.8.8' },
  );
  assert.equal(r.rules, 'MAP from.env.example 9.9.9.9');
  assert.deepEqual(r.entries, [{ host: 'from.env.example', ip: '9.9.9.9' }]);
  assert.equal(r.retired, null);
  // 旧名单独存在（无 E2E_RESOLVE）+ 传了 fallback：切片3 方案c ⇒ 旧名一律不参与取值，
  // rules 取 fallback；同时回 retired 判红（这正是「验 fallback 优先级」的新形状）。
  const legacy = hostResolverRules(
    { E2E_HOST_MAP: 'legacy.example=7.7.7.7' },
    { fallback: 'from.fallback.example=8.8.8.8' },
  );
  assert.equal(legacy.rules, 'MAP from.fallback.example 8.8.8.8', '旧名不再参与取值 ⇒ fallback 胜出');
  assert.ok(!legacy.rules.includes('7.7.7.7'), '旧名的值不再进映射');
  assert.equal(legacy.retired, HOST_MAP_RETIRED_MESSAGE, '旧名非空仍判红');
});

// ---- #932 切片 2 必修 C：重复 host 去重、后者胜出（浏览器与宿主同一份账）----

// ⑩ 同一 host 多条 ⇒ entries 只留一条（末值胜出）、rules 只含一个 MAP；
// 钉住「调用方用 Object.fromEntries(entries) 派生宿主 map 只留末条」与浏览器 rules 同源。
test('hostResolverRules: 重复 host 去重、后者胜出（entries 一条 + rules 只一个 MAP）', () => {
  const r = hostResolverRules({ E2E_RESOLVE: 'a=1.1.1.1,a=2.2.2.2' });
  assert.equal(r.entries.length, 1, `重复 host 应去重为一条，实得 ${JSON.stringify(r.entries)}`);
  assert.deepEqual(r.entries, [{ host: 'a', ip: '2.2.2.2' }], '应保留后者的 ip');
  assert.equal(r.rules, 'MAP a 2.2.2.2', `rules 只应含一个 MAP a 2.2.2.2，实得 ${JSON.stringify(r.rules)}`);
  // 宿主 map 与浏览器 rules 必须同源：Object.fromEntries(entries) 与 rules 指的是同一个 ip。
  const hostMap = Object.fromEntries(r.entries.map((e) => [e.host, e.ip]));
  assert.equal(hostMap.a, '2.2.2.2');
  assert.ok(r.rules.includes(`MAP a ${hostMap.a}`), '浏览器 rules 与宿主 map 必须同 ip');
});
