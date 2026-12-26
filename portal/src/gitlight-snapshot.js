// portal/src/gitlight-snapshot.js —— 读侧的「取快照 + 判容器存活」（issue #1276，方案 B 第 3 张）。
//
// 为什么单独一个文件：`gitlight.js` 必须是**纯**的（无 fs/spawn/DB，见那里的头注），而 `http.js` 与
// `coach-loop.js` 要用**同一份**新鲜度/存活口径——两处各写一条 SQL 迟早会漂（漂了的症状是
// 「界面上是绿灯，判官那边说没有 git 证据」，没人会去对 SQL）。
//
// 本文件只做两件读操作，**零写**、**零子进程**。

import { GIT_LIGHT_FRESH_MS, projectGitLightFacts } from './gitlight.js';

/** 取某一 (FDE, 目录) 的当下事实。`fde_id` 就是 `users.id`（见 `deploy/migrations/0071`）。 */
export const GIT_LIGHT_SNAPSHOT_SQL
  = 'SELECT facts, received_at FROM git_light_snapshots WHERE fde_id = $1 AND cwd = $2';

/**
 * 容器存活判据的取行：谓词与 `queued-inputs.js#enqueueQueuedInput` / `sessions.js#postMessage`
 * 那条容器查询**同一条**（`status <> 'removed' AND revoked_at IS NULL`），再额外取 `status`
 * 与 `last_heartbeat`——因为灯要的不只是「容器还在册」，而是「那个跑 git 的东西还活着」。
 */
export const GIT_LIGHT_CONTAINER_SQL = `SELECT status, last_heartbeat FROM containers
   WHERE user_id = $1 AND status <> 'removed' AND revoked_at IS NULL
   ORDER BY created_at DESC LIMIT 1`;

/**
 * 「判死」阈值：**3 次心跳丢失**。
 * 心跳周期是 `runner/agentd.js` 的 `ERIX_HEARTBEAT_MS`，缺省 **15000ms**（`runner/agentd.js:64`），
 * 而 `internal.js` 的心跳处理把 `containers.last_heartbeat` 刷成 `now()`。portal 侧此前**没有**
 * 判死常量（只有 `runner` 侧的周期），故在此定义一个：`3 × 15s = 45s`。
 * 为什么取 3 次：1 次会因单次请求抖动误杀（表现为灯在没人动的时候闪灰），2 次仍落在一次重试的
 * 射程内；3 次之后「容器活着但没上报」的概率已经低到可以当作死了。
 * ⚠ 它与 {@link GIT_LIGHT_FRESH_MS} 是**两个独立的闸门**：前者判「容器这个进程还在不在」，
 * 后者判「这份快照多久没更新」；容器活着但上报断链 ⇒ 由后者拦。
 */
export const GIT_LIGHT_CONTAINER_DEAD_MS = 3 * 15_000;

/** 时间格归一成 ms：pg 给 `Date`，fake/测试可能给 number/ISO 串；脏值 ⇒ null。 */
function toMs(v) {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.getTime() : null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') {
    const n = Date.parse(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * 容器是否还活着。`row` = {@link GIT_LIGHT_CONTAINER_SQL} 的首行（无行 ⇒ null）。
 * 三条都过才算活：有行、`status === 'running'`、`last_heartbeat` 距今不超过阈值。
 * `last_heartbeat` 为 null（从未上报）⇒ 不活：没有心跳就是没有证据，不许按「刚建好还没来得及发」猜活。
 */
export function isContainerAlive(row, { now = Date.now, deadMs = GIT_LIGHT_CONTAINER_DEAD_MS } = {}) {
  if (!row || typeof row !== 'object') return false;
  if (row.status !== 'running') return false;
  const hb = toMs(row.last_heartbeat);
  if (hb === null) return false;
  return now() - hb <= deadMs;
}

/**
 * 读一份快照并投影成灯。
 *
 * @param {object} pool `pg` 池（或 fake）
 * @param {object} opts
 * @param {string} opts.fdeId `users.id`（**服务端**从会话推导，不接受调用方自称）
 * @param {string} opts.cwd 已校验的 `~/projects/<name>`
 * @param {() => number} [opts.now=Date.now]
 * @param {number} [opts.freshMs=GIT_LIGHT_FRESH_MS]
 * @param {number} [opts.containerDeadMs=GIT_LIGHT_CONTAINER_DEAD_MS]
 * @returns {Promise<object>} `projectGitLightFacts` 的 DTO（无行 / 过期 / 容器不在 ⇒ 灰，
 *   且 `snapshot_available: false`）
 *
 * ⚠ 任何一步都不回退到宿主 git：本模块**没有** `child_process`（#1272 的止血口径）。
 */
export async function readGitLightSnapshot(pool, {
  fdeId,
  cwd,
  now = Date.now,
  freshMs = GIT_LIGHT_FRESH_MS,
  containerDeadMs = GIT_LIGHT_CONTAINER_DEAD_MS,
} = {}) {
  const snapRes = await pool.query(GIT_LIGHT_SNAPSHOT_SQL, [fdeId, cwd]);
  const snap = snapRes?.rows?.[0] ?? null;
  const contRes = await pool.query(GIT_LIGHT_CONTAINER_SQL, [fdeId]);
  const containerAlive = isContainerAlive(contRes?.rows?.[0] ?? null, { now, deadMs: containerDeadMs });
  return projectGitLightFacts(snap ? snap.facts : null, {
    cwd,
    receivedAt: toMs(snap?.received_at),
    now,
    freshMs,
    containerAlive,
  });
}
