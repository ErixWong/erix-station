// 平台 manager agent 最小骨架（#1244 切片 10，application-shelf.md §3.5/§3.6）。
//
// 这一层**只落数据面**，边界写死在这里（§3.5 的分工逐字对账）：
//   · §3.5 的 manager agent 是「service 账号 + 无容器 + platform_manager 角色 + 平台 LLM 绑定」，
//     它 nudge 容器 agent（`appendHostNoticeTurn`）、排队 follow-up run、核对交付物——这些**归后续切片**，
//     本模块**不接 LLM、不接 nudge、不接 transcript 读取**；
//   · 本模块只给两件确定性事实：
//     ① `findPlatformManager` / `isPlatformManagerPrincipal`：manager 身份的数据面判据
//       （`account_type='service'` + `platform_manager` 角色 + `fde_name IS NULL` + 无未移除容器行 + active）；
//       角色/账号由 admin 建（§3.5「admin creates/manages the service account」），**未建 ⇒ 如实 null**，不编身份；
//     ② `escalateUnresolvedEvents`：把「未解决/停滞」的开放事件升级成 `manager_escalation` 事件——
//       §3.5 明文「manager agent 不可用或失败时，deterministic watchdog 仍产出事件并升级给 admin」，
//       LLM worker 未接线的今天，升级必须由这条确定性腿兜住，所以 `source` 缺省 `'watchdog'`
//       （谁写的账就记谁；LLM manager 自己升级时传 `'manager_agent'`，§3.6 的 source 枚举原样）。
//   · **只产事件、不改业务状态**：升级只写 `platform_events`（走 `recordEvent` 的 upsert 去重），
//     绝不碰 run/release/container 的任何状态列（状态迁移归各自权威路径，§3.5 watchdog 条目同口径）。
//
// 升级判据是**占位口径**（§14 open questions：manager policy details——nudge 限速、重试/核对阈值、
// 成本上限——明文未决）：同键事件 `occurrence_count >= MANAGER_ESCALATION_OCCURRENCE_THRESHOLD`
// 仍未决即升级一次；阈值/扫描条数全部注入可改，单测钉字面量。policy 定稿时改的是常量与谓词，不是形状。
import { recordEvent } from './platform-events.js';

/** manager 专用角色名（§3.5：dedicated `platform_manager` role；建角色归 admin，本模块不建）。 */
export const PLATFORM_MANAGER_ROLE_NAME = 'platform_manager';

/** 「未解决/停滞」的占位判据：同一事件重复出现 ≥ 此数仍未决 ⇒ 升级给 admin。 */
export const MANAGER_ESCALATION_OCCURRENCE_THRESHOLD = 3;
/** 单拍升级扫描的条数上限（收件箱不被一拍写爆；剩余下一拍继续，upsert 保证不重复开行）。 */
export const MANAGER_ESCALATION_SCAN_LIMIT = 50;

/**
 * manager 身份的数据面判据（纯函数，行形状 = `findPlatformManager` 的 SELECT 列）。
 * 五条全真才算（§3.5 逐字）：service 账号、platform_manager 角色、无 fde_name、无未移除容器行、active。
 */
export function isPlatformManagerPrincipal(row) {
  if (!row || typeof row !== 'object') return false;
  return row.account_type === 'service'
    && row.role_name === PLATFORM_MANAGER_ROLE_NAME
    && (row.fde_name === null || row.fde_name === undefined)
    && row.has_container !== true
    && row.status === 'active';
}

/**
 * 查 manager 身份行（判据谓词留在 JS 侧的纯函数里，SQL 只做取行；无 ⇒ null，不编身份）。
 * `has_container` 只数未移除的容器行（removed = 历史台账，不算「有容器」）。
 */
export async function findPlatformManager({ pool } = {}) {
  const res = await pool.query(
    `SELECT u.id, u.login, u.account_type, u.status, u.fde_name, r.name AS role_name,
            EXISTS (SELECT 1 FROM containers c WHERE c.user_id = u.id AND c.status <> 'removed') AS has_container
       FROM users u
       JOIN roles r ON r.id = u.role_id
      WHERE r.name = $1 AND u.account_type = 'service'
      LIMIT 1`,
    [PLATFORM_MANAGER_ROLE_NAME],
  );
  const row = res.rows?.[0] ?? null;
  return row && isPlatformManagerPrincipal(row) ? row : null;
}

/**
 * 把未解决/停滞的开放事件升级成 `manager_escalation` 事件（§3.6 的举例类型；升级面见文件头）。
 *   · 来源集：`status='open'`、severity 值得打扰 admin（critical/warning）、**不含 manager_escalation 自身**
 *     （升级事件自己也 open，不拦就会自我升级）；
 *   · 去重：`event_key = manager_escalation:<被升级事件 id>` 走 `recordEvent` upsert——重复升级只
 *     递增被升级面那一条收件箱行的 `occurrence_count`，不堆行；
 *   · `source` 缺省 `'watchdog'`（今天写这条账的确实是确定性腿；LLM manager 接线后由它传 `'manager_agent'`）；
 *   · 单条写失败只 warn 并继续（一条事件的账写不进去不许拖垮整拍，形状同 internal.recordSweepEvents 的逐条 best-effort）。
 * @returns {Promise<{escalated: Array<{event_key: string, created: boolean}>, scanned: number, failed: number}>}
 */
export async function escalateUnresolvedEvents({
  pool, now = () => new Date(), log = console,
  occurrenceThreshold = MANAGER_ESCALATION_OCCURRENCE_THRESHOLD,
  scanLimit = MANAGER_ESCALATION_SCAN_LIMIT,
  source = 'watchdog',
} = {}) {
  const res = await pool.query(
    `SELECT id, event_key, type, severity, title, subject_type, subject_id, occurrence_count, first_seen_at, last_seen_at
       FROM platform_events
      WHERE status = 'open'
        AND severity IN ('critical', 'warning')
        AND type <> 'manager_escalation'
        AND occurrence_count >= $1
      ORDER BY last_seen_at DESC
      LIMIT $2`,
    [occurrenceThreshold, scanLimit],
  );
  const rows = res.rows ?? [];
  const escalated = [];
  let failed = 0;
  for (const row of rows) {
    try {
      const { created, event } = await recordEvent({
        pool,
        now,
        eventKey: `manager_escalation:${row.id}`,
        type: 'manager_escalation',
        severity: 'critical',
        title: `平台事件未解决：${row.type}`,
        body: `事件 ${row.event_key} 已出现 ${Number(row.occurrence_count ?? 0)} 次仍未决（升级判据 ${occurrenceThreshold} 次；占位口径，manager 策略归 §14 未决项）`,
        detail: {
          escalated_event_id: row.id,
          escalated_event_key: row.event_key,
          escalated_type: row.type,
          escalated_severity: row.severity,
          occurrence_count: Number(row.occurrence_count ?? 0),
        },
        source,
        subjectType: 'platform_event',
        subjectId: row.id,
      });
      escalated.push({ event_key: `manager_escalation:${row.id}`, created });
    } catch (err) {
      failed += 1;
      log.warn?.(`[platform-manager] 升级事件写入失败（单条 best-effort，下拍重放）${row.event_key}: ${String(err?.message ?? err)}`);
    }
  }
  return { escalated, scanned: rows.length, failed };
}
