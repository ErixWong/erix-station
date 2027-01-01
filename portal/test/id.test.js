// portal/src/id.js 单测：三条单调性判据（冷层 `~/projects/docs/id-convention.md` §4）+
// 字符集 / 前缀 / 长度断言。判据逐条对应冷层 §2 的实测缺陷：
//   ① 同 ms 内连续 ≥5000 个跨真实毫秒字典序严格递增（钉 ① 随机部分无序 / ② 混淆不保序）；
//   ② 同 ms 内 16/20/32 交替，各长度子序列各自严格递增（钉 ③ 单一全局状态被反复重置）；
//   ③ 时钟回拨后连续生成仍严格递增（钉 ④ 裸赋值 lastMs 让回拨 + 换长度时 ID 变小）。
import test from 'node:test';
import assert from 'node:assert/strict';

import { newID, newId, ID_PREFIXES, ID_BODY_PATTERN_SOURCE } from '../src/id.js';

const SAFE_CHARS = '23456789abcdefghjkmnpqrstuvwxyz'; // 31 字符
const SAFE_SET = new Set(SAFE_CHARS);
// 只含安全字符（长度任意、逐字符校验，比正则更直白）。
function onlySafeChars(id) {
  return [...id].every((c) => SAFE_SET.has(c));
}
// 逐对严格递增（字典序）。返回第一对破坏递增的下标，全好返回 -1。
function firstRegression(list) {
  for (let i = 1; i < list.length; i += 1) {
    if (!(list[i - 1] < list[i])) return i;
  }
  return -1;
}

test('字符集：newID 全落在 31 安全字符集内，剔除 0/o/1/i/l', () => {
  for (const len of [10, 12, 15, 16, 20, 32]) {
    for (let i = 0; i < 200; i += 1) {
      const id = newID(len);
      assert.equal(id.length, len, `newID(${len}) 长度应为 ${len}，实得 ${id.length}`);
      assert.ok(onlySafeChars(id), `newID(${len}) 含非安全字符：${id}`);
    }
  }
  // 混淆字符明确不在集内
  for (const bad of ['0', 'o', '1', 'i', 'l']) {
    assert.ok(!SAFE_CHARS.includes(bad), `字符集不得含混淆字符 ${bad}`);
  }
});

test('长度与短 ID 下限：newID 对 <10 抬到 10，短 ID（≤15）纯随机但长度正确', () => {
  assert.equal(newID(1).length, 10, 'length<10 抬到 10');
  assert.equal(newID(5).length, 10, 'length<10 抬到 10');
  assert.equal(newID(15).length, 15);
  assert.equal(newID(16).length, 16);
  assert.equal(newID().length, 16, '默认长度 16');
});

test('前缀：newId("atc") 产 atc_ + 16 位 = 总长 20；newId 透传 length', () => {
  const id = newId('atc');
  assert.ok(id.startsWith('atc_'), `应以 atc_ 开头，实得 ${id}`);
  assert.equal(id.length, 20, `atc_ + 16 = 总长 20，实得 ${id.length}`);
  assert.ok(onlySafeChars(id.slice(4)), '前缀之后仍须全落在安全字符集');
  assert.equal(newId('atc', 32).length, 'atc_'.length + 32, 'newId 透传 length');
  assert.ok(newId('ais').startsWith('ais_'));
});

// 前缀登记表（application-shelf §2.2「unregistered prefix throws」+ 全局 §3.4 DDL CHECK 同源）：
// 登记表内容、未登记拒抛、DDL 模式源与生成器输出同一把尺。
test('前缀登记表：八个 application-shelf 前缀 + 既有 atc 收编；未登记前缀招 newId 拒抛', () => {
  // ① 登记表必须含迁移 0081 的八张表前缀 + 既有调用方的 atc（agent-tools.js 在跑，漏收编 = 线上抛错）。
  for (const p of ['app', 'doc', 'dcr', 'atr', 'rel', 'ais', 'apc', 'evt', 'atc']) {
    assert.ok(Object.hasOwn(ID_PREFIXES, p), `登记表缺前缀：${p}`);
    assert.ok(typeof ID_PREFIXES[p] === 'string' && ID_PREFIXES[p].length > 0, `前缀 ${p} 必须有表归属注释`);
  }
  // 规划中未落表的前缀不得提前登记（登记 = 有表在用；checklist-gate 随自己迁移再加）。
  for (const p of ['evl', 'ckl', 'cln', 'clr']) {
    assert.ok(!Object.hasOwn(ID_PREFIXES, p), `规划前缀 ${p} 不得提前登记（表尚未落地）`);
  }
  // ② 未登记前缀必须抛（拼错/漏登当场炸，不产脏 ID）；undefined/空串同样拒。
  for (const bad of ['zzz', 'app ', 'APP', 'applications', '', undefined]) {
    assert.throws(() => newId(bad), /unknown ID prefix/, `未登记前缀 ${String(bad)} 必须招 newId 拒抛`);
  }
  // ③ 登记表冻结：不得运行时被改（写侧表归属是文档事实，不是可变量）。
  assert.throws(() => { ID_PREFIXES.hack = 'x'; }, TypeError, 'ID_PREFIXES 必须 Object.freeze');
});

test('DDL 模式源：ID_BODY_PATTERN_SOURCE 与生成器输出逐字匹配，且可拼进 PostgreSQL CHECK', () => {
  // ① 形状：31 安全字符集字符类 + 恰好 16 位（与 newID(16) 的定长 body 同尺）。
  assert.match(ID_BODY_PATTERN_SOURCE, /^\[23456789abcdefghjkmnpqrstuvwxyz\]\{16\}$/);
  const bodyRe = new RegExp(`^${ID_BODY_PATTERN_SOURCE}$`);
  // ② 每个已登记前缀：真实生成的默认长度 ID 必须命中 `^<prefix>_<source>$`（CHECK 不得比生成器严）。
  for (const prefix of Object.keys(ID_PREFIXES)) {
    for (let i = 0; i < 50; i += 1) {
      const id = newId(prefix);
      assert.match(id, new RegExp(`^${prefix}_${ID_BODY_PATTERN_SOURCE}$`),
        `newId('${prefix}') 产 ${id} 必须命中 DDL 模式（CHECK 与生成器同一把尺）`);
      assert.match(id.slice(prefix.length + 1), bodyRe);
    }
  }
  // ③ 反例：短一位 / 长一位 / 含混淆字符 0o1il 的 body 都不得命中（CHECK 不得比生成器松）。
  for (const bad of ['abcdefghjkmnpqrstuvwxy', 'abcdefghjkmnpqrstuvwxyz0', 'abcdefghjkmnpqrstuvwxy0', 'A23456789abcdefghjkmnpqrstu']) {
    assert.ok(!bodyRe.test(bad), `反例应被拒：${bad}`);
  }
  // ④ 正则本身不含反斜杠简写（`\d`/`\w` 之类）：纯 POSIX 字符类 + 区间，PostgreSQL `~` 与 JS 双能解。
  assert.ok(!ID_BODY_PATTERN_SOURCE.includes('\\'), '模式源只许纯 POSIX 字符类 + 区间，不得含反斜杠简写');
});

test('判据①：同 ms 内连续 ≥5000 个、跨真实毫秒，字典序严格递增', async () => {
  const ids = [];
  const started = Date.now();
  while (ids.length < 5000) {
    ids.push(newID(16));
    // 允许跨若干真实毫秒；同时给事件循环一点喘息（真实 Date.now 会推进）
    if (ids.length % 500 === 0) await Promise.resolve();
  }
  assert.ok(Date.now() - started >= 0);
  const reg = firstRegression(ids);
  assert.equal(reg, -1, `第 ${reg} 个 ID 相对前一个倒退：${ids[reg - 1]} >= ${ids[reg]}`);
});

test('判据①b：跨毫秒时时间戳段前移且整列仍严格递增（mock 时钟每 500 个推进 1ms）', () => {
  // 定长 9 位时间戳前缀 = 前 9 字符；显式推进时钟保证确实跨多个毫秒（不靠真实时钟碰运气）。
  const realNow = Date.now;
  let ms = realNow() + 10_000; // 高于前几条用例留下的本桶时间戳（否则会被当成时钟回拨）
  Date.now = () => ms;
  try {
    const ids = [];
    for (let i = 0; i < 5000; i += 1) {
      if (i > 0 && i % 500 === 0) ms += 1;
      ids.push(newID(16));
    }
    const tsParts = new Set(ids.map((id) => id.slice(0, 9)));
    assert.ok(tsParts.size >= 10, `跨 10 个毫秒 ⇒ 时间戳段应出现 ≥10 种取值，实得 ${tsParts.size}`);
    const reg = firstRegression(ids);
    assert.equal(reg, -1, `跨毫秒推进后第 ${reg} 个 ID 倒退：${ids[reg - 1]} >= ${ids[reg]}`);
  } finally {
    Date.now = realNow;
  }
});

test('判据②：同 ms 内 16/20/32 交替各 ≥2000 个，各长度子序列各自严格递增', () => {
  const fixed = 1_700_000_000_000; // 固定 ms，逼出「同 ms 内交替不同 length」
  const realNow = Date.now;
  Date.now = () => fixed;
  try {
    const byLen = { 16: [], 20: [], 32: [] };
    const lens = [16, 20, 32];
    for (let i = 0; i < 6000; i += 1) {
      const len = lens[i % 3];
      byLen[len].push(newID(len));
    }
    for (const len of lens) {
      assert.ok(byLen[len].length >= 2000, `len=${len} 应 ≥2000 个`);
      const reg = firstRegression(byLen[len]);
      assert.equal(reg, -1,
        `len=${len} 子序列第 ${reg} 个倒退：${byLen[len][reg - 1]} >= ${byLen[len][reg]}（单一全局状态被反复重置的缺陷③）`);
    }
  } finally {
    Date.now = realNow;
  }
});

test('判据③：时钟回拨（mock Date.now 递减）后连续生成仍严格递增', () => {
  let ms = 1_700_000_000_000;
  const realNow = Date.now;
  Date.now = () => ms;
  try {
    const ids = [];
    // 先正向推进几毫秒，建立本桶时间戳
    for (let i = 0; i < 200; i += 1) { ids.push(newID(20)); ms += 1; }
    // 回拨 5000ms：本桶时间戳高于 now ⇒ 不回退，靠低位进位继续递增
    ms -= 5000;
    const beforeCount = ids.length;
    for (let i = 0; i < 2000; i += 1) { ids.push(newID(20)); }
    const reg = firstRegression(ids);
    assert.equal(reg, -1,
      `回拨后第 ${reg} 个 ID 相对前一个倒退（lastMs 裸赋值缺陷④）：${ids[reg - 1]} >= ${ids[reg]}`);
    assert.ok(ids.length > beforeCount);
  } finally {
    Date.now = realNow;
  }
});
