// Ordered ID 生成（全局 AGENTS §3.4 / 冷层 `~/projects/docs/id-convention.md` §3 参考实现）。
//
// 设计要点（四条红线，缺一即错，见冷层 §2 实测缺陷）：
//   ① 定长 31 进制时间戳：进制转换天然保序（字典序 = 数值序），绝不用字符替换式混淆；
//   ② 同 ms 内低位进位：随机段用满即向时间戳进 1ms，保证严格递增；
//   ③ 单调状态按随机段长度分桶（`Map<randLen, {ms, digits}>`）：同 ms 内交替不同 length 时
//      各长度各自维护计数器，不会被单一全局值反复重置；
//   ④ 时间戳只在 `now > 本桶 ms` 时前移：时钟回拨沿用本桶更高时间戳 + 低位进位，不回退。
//
// 31 字符集剔除混淆字符 `0`/`o`/`1`/`i`/`l`（顺序 = 数值序）；短 ID（len ≤ 15）纯随机、不承诺单调。
// 时间字段由应用侧写入；跨进程/多实例各自独立计数器，同 ms 内跨实例顺序不保证（单进程写库成立）。
import crypto from 'crypto';

// 无混淆字符集（顺序 = 数值序，0..30）
const SAFE_CHARS = '23456789abcdefghjkmnpqrstuvwxyz'; // 31 字符
const BASE = SAFE_CHARS.length; // 31
const TS_WIDTH = 9; // 定长时间戳位数：31^9 ≈ 2.6e13 ms ≈ 公元 2800 年

// 定长 31 进制时间戳：进制转换本身保序（字典序 = 数值序）
function timestampPart(ms) {
  let out = '';
  let v = ms;
  for (let i = 0; i < TS_WIDTH; i += 1) {
    out = SAFE_CHARS[v % BASE] + out;
    v = Math.floor(v / BASE);
  }
  return out;
}

// 单调状态（进程内）：**按随机段长度分桶**
// ⚠ 单一全局状态会在「同 ms 内交替使用不同 length」时反复重置 ⇒ 各长度内部不再单调（冷层 §2 ③）
// ⚠ 时间戳只在 `now > 本桶 ms` 时前移（等价于保留更高的时间戳），回拨 + 换长度也不会倒退（冷层 §2 ④）
const monotonicStates = new Map(); // randLen → { ms, digits }

function randomDigits(n) {
  return [...crypto.randomBytes(n)].map((b) => b % BASE);
}

function increment(digits) {
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    if (digits[i] < BASE - 1) {
      digits[i] += 1;
      return true;
    }
    digits[i] = 0; // 进位
  }
  return false;
}

/**
 * 生成一个有序 ID（默认 16 字符）。
 * @param {number} [length=16] 目标长度；<10 抬到 10；>15 带定长时间戳并承诺单调。
 * @returns {string}
 */
export function newID(length = 16) {
  const len = Math.max(length, 10);
  const useTs = len > 15;
  const tsLen = useTs ? TS_WIDTH : 0;
  const randLen = len - tsLen; // 如 len=16 → 随机 7 位（31^7 ≈ 2.7e10 /ms）

  // 短 ID（len <= 15）：纯随机，无时间戳、不承诺单调
  if (!useTs) {
    return randomDigits(randLen).map((d) => SAFE_CHARS[d]).join('').substring(0, len);
  }

  const now = Date.now();
  let state = monotonicStates.get(randLen);

  if (!state) {
    state = { ms: now, digits: randomDigits(randLen) };
    monotonicStates.set(randLen, state);
  } else if (now > state.ms) {
    state.ms = now; // 新毫秒：时间戳前移，随机部分重新采样
    state.digits = randomDigits(randLen);
  } else if (!increment(state.digits)) {
    state.ms += 1; // 同 ms 递增；进位溢出（31^randLen 用尽，实际不可能）时时间戳 +1 保单调
    state.digits = randomDigits(randLen);
  }
  // now <= state.ms（同 ms 或时钟回拨）：沿用本桶时间戳 + 低位进位 ⇒ 严格递增

  const ts = timestampPart(state.ms);
  const rand = state.digits.map((d) => SAFE_CHARS[d]).join('');
  return (ts + rand).substring(0, len);
}

/**
 * 生成带业务前缀的有序 ID：`<prefix>_<newID(length)>`。
 * `newId('atc')` ⇒ `atc_` + 16 位 = 总长 20（`agent_tool_calls.id`）。
 * **前缀必须在下方 `ID_PREFIXES` 登记表内，未登记前缀抛错**（application-shelf §2.2：
 * 「unregistered prefix throws」——拼错前缀必须当场炸，不能让脏前缀 ID 落进表里再考古）。
 * @param {string} prefix 已登记前缀
 * @param {number} [length=16]
 * @returns {string}
 */
export function newId(prefix, length = 16) {
  if (!Object.hasOwn(ID_PREFIXES, prefix)) {
    throw new Error(
      `unknown ID prefix "${prefix}" (registered: ${Object.keys(ID_PREFIXES).sort().join(', ')})`,
    );
  }
  return `${prefix}_${newID(length)}`;
}

// ── 前缀登记表与 DDL 模式（application-shelf §2.2 / 全局 AGENTS §3.4）──────────────
//
// 每个走 ordered-ID 的新表都必须在这里登记前缀（`newId()` 拒未登记前缀），DDL 的 id 列
// CHECK 用下面导出的 `ID_BODY_PATTERN_SOURCE` 拼出，**与生成器同一把尺**：
// CHECK 若比生成器严会当场拒真实写入，比生成器松则失去兜底 ⇒ 一致性由 `portal/test/id.test.js`
// 与 `portal/test/application-schema.test.js` 两头钉死（迁移文件里的字面正则必须逐字等于
// `'^' + prefix + '_' + ID_BODY_PATTERN_SOURCE + '$'`）。
//
// 形状说明：body = 定长 9 位时间戳 + 7 位随机段（同 ms 单调进位，见本文件头注四条红线）。
// 设计草案 §2.2 提到的「1 位跨进程槽位」是 fde-workshop `ids.js` 的变体；本站实现是冷层
// `id-convention.md` 参考实现（本文件），跨进程唯一性由随机段承担——DDL 只钉「前缀 + 31 字符集 +
// 定长 16」这一可机械判定的形状，槽位/计数器语义归生成器。
export const ID_PREFIXES = Object.freeze({
  atc: 'agent_tool_calls.id / call_id（迁移 0080，issue #1354；先于登记表存在，收编进表以免既有调用方被拒）',
  app: 'applications.id（迁移 0081，application-shelf §3.1）',
  doc: 'application_docs.id（迁移 0081，§3.2）',
  dcr: 'application_doc_revisions.id（迁移 0081，§3.2）',
  atr: 'application_transitions.id（迁移 0081，§3.2）',
  rel: 'application_releases.id（迁移 0081，§3.2）',
  ais: 'application_issues.id（迁移 0081，§3.2）',
  apc: 'application_port_claims.id（迁移 0081，§3.4/§10.1）',
  evt: 'platform_events.id（迁移 0081，§3.6）',
  // 规划中、未落表的前缀（checklist-gate 草案：evl/ckl/cln/clr）随各自迁移落地时再登记。
});

// DDL CHECK 的 body 段模式源（PostgreSQL POSIX `~` 与 JS RegExp 双兼容）：
// 31 安全字符集（剔除 0/o/1/i/l）恰好 16 位。拼法：`id ~ '^<prefix>_' + ID_BODY_PATTERN_SOURCE + '$'`。
export const ID_BODY_PATTERN_SOURCE = `[${SAFE_CHARS}]{16}`;
