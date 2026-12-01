/**
 * 登录失败审计（issue #986 片 D，用户 2026-12-01 点名「记录 admin 什么时候登录的，包括登录失败」）。
 *
 * 为什么单独一个文件：登录失败的**写入口 + 防刷**是一组内聚的策略（去重窗口、有界表、best-effort），
 * 散进 `http.js` 会让四个失败分支各抄一份去重逻辑、迟早漂。这里只导出两个函数给 HTTP 层调：
 *   - `recordLoginFailure(...)`：一个失败点调一次（口令错 / TOTP 错 / 邮箱码错 / 限流 429）；
 *   - `resetLoginFailure(login, ip)`：登录成功时清掉该键。
 *
 * ── 为什么必须去重（爆破噪声 vs 取证需要）────────────────────────────────
 * 口令爆破 / TOTP 爆破能在几分钟里从同一个 `login+IP` 打出成百上千次失败。如果每次都入账，
 * 账本会被噪声灌满，真正要查的那一条（首次出现 / 每分钟一条）反而被埋掉——**审计的价值在取证，
 * 不在计数**。所以按 `login+IP` 在 10 分钟窗口内去重：记**第 1 次**（爆破开始的信号）、
 * **每 10 次**记一条（爆破仍在继续的证据）、以及**距上次记录 ≥ 60s**（慢速但持续的尝试，
 * 每条都想知道）。其余的**不单独入账**，但把被合并掉的条数累计进下一次的 `suppressed_count`——
 * 「合并了多少」本身就是爆破强度的一手数据，比逐条流水更有用。
 *
 * ── 为什么 best-effort（类 3 口径，绝不改变响应）─────────────────────────
 * 登录失败响应（401 / 429）的正确性**不能依赖**审计写成功：审计是旁证，主路径是「这个凭据不对」。
 * 写账走 `auth.auditBestEffort`（retry 1 次，仍失败只 `log.error('audit_write_failed', …)` 不抛）——
 * 审计写失败**绝不允许**把一次 401 变成 500 或让登录响应形状漂移。代价（账可能缺）靠 error 日志兜底，
 * 口径同 `docs/design/admin-audit.md` §5 类 3。
 *
 * ── 不阻塞认证响应（fire-and-forget 链）──────────────────────────────────
 * `recordLoginFailure` 做纯内存去重后立即返回（入队即返回）；审计 INSERT 挂在模块级 `lastWrite`
 * 链上（`lastWrite = lastWrite.then(() => doWrite(…)).catch(() => {})`），**不 await、不阻塞
 * 401/429 响应**。进程退出时可能丢最后几条（best-effort 口径，可接受）；**不要**为了「不丢」
 * 又改回 await。测试用 `__drain()` 等所有待写完成再断言。
 *
 * ── 控制字符过滤（`auditLogin`）──────────────────────────────────────────
 * `login` 先过 `auditLogin()`：去 `[\u0000-\u001f\u007f]` 再截 256 字符。
 * 控制字符既污染账本又会撞去重键——`\u0000` 是键分隔符，login 里带它就能与别的键
 * 碰撞（`a\u0000b` + ip `c` 与 `a` + ip `b\u0000c` 同键）。去重键与 `target` 都用
 * 规范化后的值，否则同一账号的成功清零（`resetLoginFailure`）与失败计数会对不上。
 *
 * ── 为什么 `ip` 只作去重键、不入账 ─────────────────────────────────────
 * `ip` 是去重维度的天然一部分（同一 login 从不同 IP 来 = 不同攻击源，各自独立去重）。但 `details`
 * 只登记 `{reason, suppressed_count}`（registry 的 `fields`）：IP 属会话/连接元数据，`login_sessions`
 * 那边已经带 `ip`，审计行不重复记（一 fact 一源）。
 *
 * ── 为什么 `pending_expired` 不在这里记（片 D 明确排除）──────────────────
 * 「待定令牌过期」是用户离开登录页 > 2 分钟没做完第二因素的**常态**，不是凭据失败：把它记成
 * `login_failed` 会把大量「打开了又走开」的真人当成失败噪声，淹掉真正的爆破信号。它既不是口令错、
 * 也不是 TOTP / 邮箱码错、更不是限流，语义上不属于本文件的四类失败 ⇒ HTTP 层**不**在 `pending_expired`
 * 分支调用本模块（见 `http.js` 的 pending_expired 各 throw 点，无 `recordLoginFailure`）。
 *
 * ── 绝不记的东西（红线）─────────────────────────────────────────────────
 * 口令、TOTP 码、邮箱验证码、pending token、cookie——一个都不进 `details`（§8「脱敏重放」红线）。
 * `target` 用 login（与 `auth.login_success` 的 target 同形，读侧可按 target 一起筛成功/失败）。
 * 停用账号与不存在账号在 `reason='invalid_credentials'` 下**同形、不区分**（`auth.authenticate` 的
 * SQL 带 `status='active'`，若这里区分就等于把「这个账号存在」泄漏给未认证的攻击者）。
 *
 * `malformed_hash` 不在本模块：它已有独立的 `auth.login_malformed_hash` 审计（另一个信号），保留不动。
 */
import { auditBestEffort } from './auth.js';
import { ACTIONS } from '../shared/audit-actions.js';

/** 去重窗口：同一 `login+IP` 在 10 分钟内共享一个计数（窗口起点 = 该键首次失败的时刻）。 */
const WINDOW_MS = 10 * 60 * 1000;
/** 距上次入账 ≥ 60s 也记一条（慢速但持续的尝试：不靠计数、靠时间兜住）。 */
const RECORD_INTERVAL_MS = 60 * 1000;
/** 每第 10 次失败记一条（`count % RECORD_EVERY === 0`）——快速爆破「仍在继续」的证据。 */
const RECORD_EVERY = 10;
/**
 * 表体积硬上限：这张表的键含 `login`，理论上可被「拿一堆用户名扫」无限堆高，而它只服务 10 分钟窗口。
 * 超上限先清所有过期项；清完仍到顶就按 Map 插入顺序 FIFO 淘汰最旧的（删到 `size < MAX * 0.9`），
 * 一次淘汰一批、**不一次性清空**——`clear()` 会让攻击者用一批随机 login+IP 打满一次就能把全体
 * 活跃计数打回零（防刷失效），FIFO 只影响被淘汰的那一个键，不牵连别的键。
 * 口径照 `portal/src/admin-seat-content.js` 的 `evictAuditDedup`；唯一差别：这里用 `>= MAX` 触发，
 * 保证 `__size()` **永不超过** `MAX_ENTRIES`（硬上限，便于测试与内存预期）。
 */
const MAX_ENTRIES = 5000;

/**
 * 规范化 login：去控制字符 `[\u0000-\u001f\u007f]` + 截 256 字符。
 * 去重键与 `target` 都走这个，保证同一账号的失败计数与成功清零对得上。
 */
function auditLogin(login) {
  return String(login).replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 256);
}

/** 进程内去重表：键 = `auditLogin(login) + '\u0000' + ip`，值 = 计数/窗口/上次入账/待合并计数。 */
const dedup = new Map();

/**
 * fire-and-forget 写入链：每次 `recordLoginFailure` 需要入账时把 INSERT 追加到链尾，
 * 链上每段自带 `.catch(() => {})`，永不抛。进程退出时链尾可能丢（best-effort 口径）。
 */
let lastWrite = Promise.resolve();

/**
 * 体积兜底（**不是 LRU**）：见 `MAX_ENTRIES` 注释。在**插入新键之前**调用，
 * 这样 FIFO 淘汰之后仍能保住即将写入的那一条新键。
 *
 * 1) 先扫一遍删过期项；
 * 2) 仍 `>= MAX_ENTRIES` 时按 Map 插入顺序（最旧→最新）FIFO 淘汰，删到 `size < MAX * 0.9`。
 *    FIFO 代价：被淘汰的键下一次会重新记第 1 条，但它**不牵连别的键**。
 *    旧版 `dedup.clear()` 把全体打回零——攻击者拿 5000 个不同 login+IP 打满一次 ⇒
 *    所有活跃计数归零 ⇒ 受害者刚被打到第 9 次，下一次又变成「第 1 次」重新入账。
 */
function evictIfNeeded(now) {
  if (dedup.size < MAX_ENTRIES) return;
  for (const [key, entry] of dedup) {
    if (now - entry.windowStart >= WINDOW_MS) dedup.delete(key);
  }
  if (dedup.size < MAX_ENTRIES) return;
  // FIFO：Map 保持插入顺序，从最旧的开始删，一批淘汰到 90% 水位。
  const watermark = MAX_ENTRIES * 0.9;
  for (const key of dedup.keys()) {
    if (dedup.size < watermark) break;
    dedup.delete(key);
  }
}

/**
 * 记录一次登录失败。best-effort：**永不抛**（内部走 `auditBestEffort`），绝不改变调用方的响应。
 * 去重逻辑是纯内存、同步完成；审计 INSERT 挂在 `lastWrite` 链上，**不 await**（入队即返回）。
 * 调用方用 `void recordLoginFailure(…).catch(() => {})` 即可，无需 await 响应路径。
 *
 * 去重规则（满足其一才入账，与模块头注一致）：
 *   ① 窗口内第 1 次；② `count % 10 === 0`；③ 距上次入账 ≥ 60s。
 * 其余不写账，只把跳过条数累计进下一次的 `suppressed_count`。
 *
 * @param {object} args
 * @param {object} args.pool    pg 池（或测试里的 RecorderPool）；只经 `auditBestEffort` 用于 INSERT
 * @param {object} [args.log]   console-like（`{ error }`），透传给 `auditBestEffort`
 * @param {string} args.login   目标登录名（= 审计 target，也是去重键的一半；经 `auditLogin` 规范化）
 * @param {string|null} args.ip 客户端 IP（只作去重键，**不入账**；可为 null）
 * @param {string} args.reason  'invalid_credentials' | 'totp_invalid' | 'totp_replay' | 'email_code_invalid' | 'rate_limited'
 * @param {number} [args.now]   当前毫秒（测试注入以便确定化窗口/间隔）
 */
export async function recordLoginFailure({ pool, log, login, ip, reason, now = Date.now() }) {
  const sanitized = auditLogin(login);
  const key = `${sanitized}\u0000${ip}`;
  let entry = dedup.get(key);
  const isNew = entry == null || now - entry.windowStart >= WINDOW_MS;
  if (isNew) {
    evictIfNeeded(now); // 先腾地方再插，保证新键不被随即淘汰掉
    entry = { count: 0, sinceRecord: 0, windowStart: now, lastRecordedAt: 0, recorded: false, suppressed: 0 };
  }
  entry.count += 1;
  entry.sinceRecord += 1;

  // 去重三条件（满足其一才入账）：
  //   ① 窗口内第 1 次（`count === 1`）——爆破开始的信号；
  //   ② 自上次入账**再满 10 次**（`sinceRecord % 10 === 0`，入账后归零）——爆破「仍在继续」的证据；
  //   ③ 距上次入账 ≥ 60s——慢速但持续的尝试，靠时间兜住。
  // ⚙ ② 用「自上次入账」的计数（入账即归零）而非全局计数：否则 20 次会在 1/10/20 各记一条（共 3 条）。
  //   归零后窗口内 20 次只会落在第 1 次与第 11 次（首条之后的第 10 次）——**恰好 2 条**，
  //   第 2 条 `suppressed_count=9`（合并了第 2..10 次），与工单「第 1 次 + 第 10 次 / 8~9」的意图一致。
  const shouldRecord =
    entry.count === 1 ||
    (entry.sinceRecord >= RECORD_EVERY && entry.sinceRecord % RECORD_EVERY === 0) ||
    (entry.recorded && now - entry.lastRecordedAt >= RECORD_INTERVAL_MS);

  let suppressedCount = 0;
  if (shouldRecord) {
    suppressedCount = entry.suppressed; // 上一次入账到现在被合并掉的条数
    entry.lastRecordedAt = now;
    entry.recorded = true; // 显式旗标：不用 `lastRecordedAt !== 0` 判「是否已记过」（`now=0` 时会误判）
    entry.suppressed = 0;
    entry.sinceRecord = 0; // ② 的计数自入账起重新累加
  } else {
    entry.suppressed += 1;
  }
  dedup.set(key, entry);

  if (!shouldRecord) return;

  // fire-and-forget：INSERT 挂链尾，不 await ⇒ 不阻塞调用方（401/429 响应路径）。
  // `auditBestEffort` 自带 retry + 失败 error 日志、**不抛**；链上 `.catch(() => {})` 兜最后一道。
  lastWrite = lastWrite.then(() => auditBestEffort(pool, log, {
    action: ACTIONS.AUTH_LOGIN_FAILED,
    target: sanitized,
    details: { reason, suppressed_count: suppressedCount },
  })).catch(() => {});
}

/**
 * 登录成功时清掉该 `login+IP` 的去重键（纯内存，同步）。
 * 为什么必须清：不清的话，这个人**下一次**登录失败会落进上一轮的计数里被去重吃掉——
 * 而成功已经证明了「这是真人」，他随后的失败应当重新开始记录。清键后计数从 1 重新起算。
 */
export function resetLoginFailure(login, ip) {
  dedup.delete(`${auditLogin(login)}\u0000${ip}`);
}

/**
 * 仅供测试：返回 `lastWrite` 链尾，`await __drain()` 等所有待写完成后再断言。
 */
export function __drain() {
  return lastWrite;
}

/**
 * 单测用：只读地暴露当前去重表条数（断言「有界」不无限增长）。
 * 二选一断言面里选了这个函数（另一个是导出常量 `MAX_ENTRIES`；这里选函数，因为断言要看的是**当前**条数，
 * 常量只给出上限值、证明不了实现真的封顶）。
 */
export function __size() {
  return dedup.size;
}

/** 单测用：清空整张去重表与写入链（模块级状态在测试进程里会跨用例残留）。 */
export function resetLoginAuditForTest() {
  dedup.clear();
  lastWrite = Promise.resolve();
}

/** 导出常量供测试引用（窗口 / 间隔 / 计数步长 / 上限），避免测试里再抄一遍字面量。 */
export const LOGIN_FAILURE_LIMITS = Object.freeze({
  WINDOW_MS,
  RECORD_INTERVAL_MS,
  RECORD_EVERY,
  MAX_ENTRIES,
});
