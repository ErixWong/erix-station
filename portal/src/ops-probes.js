// 运维视图（#1244 切片 9，§4.4）四个注入点的**生产实现**（PR #1386 评审接线：ops-view.js 的
// 探针/扫描器过去只有注入面没有接线，真机上相应字段恒 null——本模块把线接上）。
//
// 接线形态（`cli.js serve` → `createServer({giteaProbe, dockerInspector, opsDiskScanner, opsRoScanner})`
// → ctx → ops 路由）：`ops-view.js` 自己的请求路径零真副作用（不发 HTTP、不跑 du、不碰 docker），
// 副作用全部收在这四个工厂产出的注入件里；调用失败由 ops-view 的 safeProbe 兜成 null（不编值、不打挂整页）。
//
// 四个注入件（形状逐字照 ops-view.js 的注入口径）：
//   · `createGiteaProbe`：`({hosts}) => ({ reachable, checked_at })`——对每个 enabled 的 gitea host
//     发一次**带超时的只读 GET `<base_url>/api/v1/version`**（Gitea 的免认证版本端点）；
//     判据是「收到任意 HTTP 响应」（任何状态码，含 401/404 都证明 TCP+TLS+HTTP 服务活着）——
//     §8.4 fail-closed 要的是「够不够得着」，不是「这枚凭证有没有权限」。fetch 拒绝
//     （DNS/连接/超时）⇒ 该 host 不可达；全部有响应 ⇒ reachable true。host 列表空 ⇒ reachable null
//     （没配 Gitea 就无所谓可达性，「没查」不粉饰成 true/false）。
//   · `createDockerInspector`：`({}) => ({unhealthy})` 与 `({fdeName}) => ({health,...})` 一支两用
//     （http.js 把同一个 `ctx.dockerInspector` 同时递给 health 的 dockerInspector 与 fdes 的
//     containerInspector，形状靠入参有无 fdeName 分流）。复用 `provisioner.createDockerClient`
//     （socket-proxy 白名单内的 GET：`/containers/json?all=1`、`/containers/<name>/json`）。
//   · `createDiskScanner`：`({fdeName}) => ({projects_bytes, projects_ro_bytes, caches_bytes, repos})`
//     ——**绝不同步 du**：`fs.promises` 异步递归走目录（每目录之间让出事件循环），带 TTL 缓存 +
//     单飞（同 FDE 并发请求只扫一次）+ 条目上限（超限截断并标 `truncated`，宁可少报也不拖死进程）。
//     目录缺失 ⇒ null（不编 0）。`repos` 按 `projects/<目录名>` 逐目录给大小；回填后目录名 = 应用
//     短 ID（迁移 0073/设计 §12 的改名口径），ops-view 按 `application_id` 查表正好对上。
//   · `createRoScanner`：`() => ({stale_copies, orphan_review_workspaces})`——只读 readdir（深度 2，
//     不 du），对比 DB 授权面（`users.supervisor_id` 的直属关系 × `applications` 的非 archived 行）：
//     supervisor 侧 `projects_ro/<reportUserId>/<applicationId>` 的拷贝若「上级关系已撤 / 属主不是
//     该 report / 应用已 archived 或已不存在」⇒ stale（§5.2：撤销即删，还躺着就是陈旧）；
//     非 UUID 顶层条目（评审者的 evaluation workspace）无评估台账可比（checklist_evaluations 未落地，
//     §3.2 注记）⇒ 只按 mtime 超龄报 orphan。路径只回相对段（坐标红线：不回正文）。
//
// ⚠ 显式欠账（PR #1386 评审裁定「接不上的要写清缺哪个、归哪个切片」）：
//   · **per-FDE 容器 CPU/内存**（`containerInspector` 的 `cpu_percent`/`memory_bytes`）：需要 docker
//     `/containers/<id>/stats` 端点，它**不在 socket-proxy 的 12 条契约白名单**（deploy-contract §5，
//     代码层 `DOCKER_ALLOWED_PATHS` 与 proxy 层同步收紧）⇒ 本单不开新安全面，这两个字段真机上仍是
//     null（如实缺数据）。扩 stats 归运维/部署后续切片；`health` 腿（inspect 的 State.Health）已接真值。
//   · **评审者 evaluation workspace 的精确孤儿判定**：需 `checklist_evaluations` 台账（§3.2 未落地），
//     现按 mtime 超龄近似，台账落地后本函数改按终态查账（欠账标在 createRoScanner 注释）。

import fsp from 'node:fs/promises';
import path from 'node:path';
import { userSpaceDir } from '../shared/user-space-dir.js';
import { createDockerClient } from './provisioner.js';

/** Gitea 探针的缺省单次超时（运维视图是 admin 手动刷新，3s 足够区分「活着/够不着」）。 */
export const GITEA_PROBE_TIMEOUT_MS = 3000;
/** 磁盘扫描的 TTL 缓存（du 级成本绝不在每次 admin 刷新重跑）与单 FDE 扫描条目上限。 */
export const DISK_SCAN_TTL_MS = 120_000;
export const DISK_SCAN_MAX_ENTRIES = 50_000;
/** projects_ro 评审 workspace 的孤儿判定阈值：拷贝「一昼夜」还在 ⇒ 报孤儿（精确台账欠账见文件头）。 */
export const RO_ORPHAN_MAX_AGE_MS = 24 * 3600_000;

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// ── Gitea 可达性探针 ──────────────────────────────────────────────────────────

/**
 * @param {{fetchImpl?: Function, timeoutMs?: number, now?: () => Date, log?: object}} deps
 * @returns {(args: {hosts: Array}) => Promise<{reachable: boolean|null, checked_at: Date}>}
 */
export function createGiteaProbe({ fetchImpl = fetch, timeoutMs = GITEA_PROBE_TIMEOUT_MS, now = () => new Date(), log = console } = {}) {
  return async function giteaProbe({ hosts = [] } = {}) {
    const checked_at = now();
    const enabled = hosts.filter((h) => h && h.enabled !== false && typeof h.base_url === 'string' && h.base_url !== '');
    if (enabled.length === 0) return { reachable: null, checked_at };
    const results = await Promise.all(enabled.map(async (host) => {
      const url = `${String(host.base_url).replace(/\/+$/, '')}/api/v1/version`;
      try {
        // 收到**任意 HTTP 响应**（哪怕 401/404）⇒ 服务活着；fetch 拒绝（DNS/连接/超时）⇒ 不可达。
        await fetchImpl(url, { method: 'GET', signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
        return true;
      } catch (err) {
        log?.warn?.(`[ops-probes] gitea 探针 ${host.name ?? url} 不可达: ${String(err?.message ?? err)}`);
        return false;
      }
    }));
    return { reachable: results.every(Boolean), checked_at };
  };
}

// ── docker 巡检（一支两用：平台 unhealthy 计数 / 每 FDE 容器体检）──────────────

/**
 * 复用 provisioner 的 docker 客户端（懒建：构造客户端要 DOCKER_HOST，缺它只让本注入件报 null，
 * 不拖垮 serve 启动）。⚠ CPU/内存需 stats 端点（socket-proxy 白名单外，欠账见文件头）⇒ 不给。
 * @param {{dockerHost?: string, docker?: object}} deps docker 直注（测试）优先于 dockerHost 懒建
 */
export function createDockerInspector({ dockerHost = null, docker = null } = {}) {
  let client = docker;
  const clientOrThrow = () => {
    if (!client) client = createDockerClient({ dockerHost });
    return client;
  };
  return async function dockerInspector({ fdeName } = {}) {
    const cli = clientOrThrow();
    if (typeof fdeName === 'string' && fdeName !== '') {
      // 每 FDE 体检（fdes 路由的 containerInspector 腿）：容器名 = `fde-<fde_name>`（#1216 后的单一口径）。
      const res = await cli.inspectContainer(`fde-${fdeName}`);
      if (res?.status === 404) return { exists: false, health: null, cpu_percent: null, memory_bytes: null };
      if (res?.status !== 200 || !res.data) throw new Error(`docker inspect fde-${fdeName} → HTTP ${res?.status ?? '?'}`);
      const state = res.data.State ?? {};
      return {
        exists: true,
        running: state.Running === true,
        health: typeof state.Health?.Status === 'string' ? state.Health.Status : null,
        // stats 端点不在 socket-proxy 契约白名单 ⇒ null（不编 0，欠账见文件头）。
        cpu_percent: null,
        memory_bytes: null,
      };
    }
    // 平台腿（health 路由的 dockerInspector 腿）：全量列容器数 unhealthy。
    const listed = await cli.call('GET', '/containers/json?all=1');
    if (listed?.status !== 200 || !Array.isArray(listed.data)) {
      throw new Error(`docker containers/json → HTTP ${listed?.status ?? '?'}`);
    }
    return { unhealthy: listed.data.filter((c) => /unhealthy/i.test(String(c?.Status ?? ''))).length };
  };
}

// ── 磁盘扫描（异步 walk + TTL + 单飞；绝不同步 du）────────────────────────────

/**
 * @param {{userSpaceRoot: string, fsImpl?: typeof import('node:fs/promises'),
 *          ttlMs?: number, maxEntries?: number, now?: () => number, log?: object}} deps
 * @returns {(args: {fdeName: string}) => Promise<object>}
 */
export function createDiskScanner({
  userSpaceRoot, fsImpl = fsp, ttlMs = DISK_SCAN_TTL_MS, maxEntries = DISK_SCAN_MAX_ENTRIES,
  now = () => Date.now(), log = console,
} = {}) {
  if (typeof userSpaceRoot !== 'string' || userSpaceRoot === '') {
    throw new Error('createDiskScanner: userSpaceRoot 必填');
  }
  const cache = new Map(); // fdeName → { at, promise }（单飞：失败也缓存，短 TTL 由 catch 回落 null）
  async function dirBytes(dir, budget) {
    // 异步递归：每层 readdir 之间天然让出事件循环；symlink 不跟随（du -s 同口径防环）。
    let total = 0;
    let entries;
    try {
      entries = await fsImpl.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (err?.code === 'ENOENT') return null; // 目录不存在 ⇒ null（不编 0）
      throw err;
    }
    for (const ent of entries) {
      budget.used += 1;
      if (budget.used > maxEntries) { budget.truncated = true; continue; }
      if (ent.isSymbolicLink()) continue;
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        const sub = await dirBytes(p, budget);
        if (sub != null) total += sub;
      } else if (ent.isFile()) {
        try { total += (await fsImpl.stat(p)).size; } catch { /* 竞态删除/权限：该文件不计，不炸整页 */ }
      }
    }
    return total;
  }
  async function scan(fdeName) {
    const root = userSpaceDir(userSpaceRoot, fdeName); // 段名非法 ⇒ throw ⇒ safeProbe 回落 null
    const budget = { used: 0, truncated: false };
    const [projects_bytes, projects_ro_bytes, caches_bytes] = await Promise.all([
      dirBytes(path.join(root, 'projects'), budget),
      dirBytes(path.join(root, 'projects_ro'), budget),
      dirBytes(path.join(root, 'cache'), budget), // 用户空间缓存目录名 = cache（jail-mounts 单一口径）
    ]);
    // repos：`projects/<目录名>` 逐目录（回填后目录名 = 应用短 ID；非目录条目忽略）。
    const repos = {};
    try {
      for (const ent of await fsImpl.readdir(path.join(root, 'projects'), { withFileTypes: true })) {
        if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
        const sub = { used: 0, truncated: false }; // 仓库级独立小账（不进大预算：总数已在大扫里算过）
        const size = await dirBytes(path.join(root, 'projects', ent.name), sub);
        if (size != null) repos[ent.name] = size;
      }
    } catch { /* projects 缺失/不可读：repos 空对象，段本身仍是 null（上面已判） */ }
    if (budget.truncated) log?.warn?.(`[ops-probes] 磁盘扫描 ${fdeName} 超条目上限 ${maxEntries}，大小偏小（truncated）`);
    return { projects_bytes, projects_ro_bytes, caches_bytes, repos, truncated: budget.truncated === true };
  }
  return function diskScanner({ fdeName } = {}) {
    if (typeof fdeName !== 'string' || fdeName === '') return Promise.resolve(null);
    const hit = cache.get(fdeName);
    if (hit && now() - hit.at < ttlMs) return hit.promise;
    const promise = scan(fdeName).catch((err) => {
      cache.delete(fdeName); // 失败不留缓存：下次请求重试（不把一次抖动钉成两分钟 null）
      throw err;
    });
    cache.set(fdeName, { at: now(), promise });
    return promise;
  };
}

// ── projects_ro 陈旧/孤儿扫描（只 readdir 到深度 2 + DB 授权面对比）─────────────

/**
 * 授权面：`users.supervisor_id`（直属，不递归）× `applications`（非 archived、owner 是该 report）。
 * 磁盘面：`<userSpaceRoot>/<supervisorFde>/projects_ro/<reportUserId>/<applicationId>`（§5.2 的
 * supervisor 拷贝布局）与评审者账号下的 `projects_ro/<evaluationId>/`（非 UUID 顶层）。
 * ⚠ 欠账：evaluation workspace 的精确孤儿要查 `checklist_evaluations` 终态（§3.2 未落地）——
 * 现按 mtime 超龄 `orphanMaxAgeMs` 近似；台账落地后改成按终态查账（见文件头欠账清单）。
 * @param {{pool: object, userSpaceRoot: string, fsImpl?: typeof import('node:fs/promises'),
 *          now?: () => number, orphanMaxAgeMs?: number}} deps
 * @returns {() => Promise<{stale_copies: Array, orphan_review_workspaces: Array}>}
 */
export function createRoScanner({
  pool, userSpaceRoot, fsImpl = fsp, now = () => Date.now(), orphanMaxAgeMs = RO_ORPHAN_MAX_AGE_MS,
} = {}) {
  if (typeof userSpaceRoot !== 'string' || userSpaceRoot === '') {
    throw new Error('createRoScanner: userSpaceRoot 必填');
  }
  return async function roScanner() {
    const [relationsRes, appsRes, fdesRes] = await Promise.all([
      pool.query(`SELECT id, supervisor_id FROM users WHERE supervisor_id IS NOT NULL`),
      pool.query(`SELECT id, owner_user_id, status FROM applications`),
      pool.query(`SELECT id, fde_name FROM users WHERE fde_name IS NOT NULL`),
    ]);
    const reportsBySupervisor = new Map(); // supervisorId → Set<reportUserId>
    for (const row of relationsRes.rows ?? []) {
      if (!reportsBySupervisor.has(row.supervisor_id)) reportsBySupervisor.set(row.supervisor_id, new Set());
      reportsBySupervisor.get(row.supervisor_id).add(row.id);
    }
    const appsById = new Map((appsRes.rows ?? []).map((a) => [a.id, a]));
    const stale_copies = [];
    const orphan_review_workspaces = [];
    for (const fde of fdesRes.rows ?? []) {
      let topEntries;
      try {
        topEntries = await fsImpl.readdir(path.join(userSpaceDir(userSpaceRoot, fde.fde_name), 'projects_ro'), { withFileTypes: true });
      } catch (err) {
        if (err?.code === 'ENOENT') continue; // 没建 projects_ro ⇒ 没有可报的
        throw err;
      }
      for (const top of topEntries) {
        if (!top.isDirectory() || top.isSymbolicLink()) continue;
        const topDir = path.join(userSpaceDir(userSpaceRoot, fde.fde_name), 'projects_ro', top.name);
        const isUuid = UUID_SHAPE.test(top.name.toLowerCase());
        if (!isUuid) {
          // 评审者 evaluation workspace（`evl_…`/评估 id）：无台账可比 ⇒ mtime 超龄近似孤儿（欠账见上）。
          let mtimeMs = null;
          try { mtimeMs = (await fsImpl.stat(topDir)).mtimeMs; } catch { continue; }
          if (now() - mtimeMs > orphanMaxAgeMs) {
            orphan_review_workspaces.push({ fde_name: fde.fde_name, entry: top.name, age_ms: Math.round(now() - mtimeMs) });
          }
          continue;
        }
        // supervisor 拷贝布局：顶层 = report 用户 id，二级 = 应用 id。
        const reports = reportsBySupervisor.get(fde.id);
        if (!reports?.has(top.name)) {
          // 上级关系已撤（或从来不是直属）⇒ 整个 report 目录都是撤销后没删的陈旧拷贝（§5.2 fail-closed 第 3 步漏网）。
          stale_copies.push({ fde_name: fde.fde_name, report_user_id: top.name, application_id: null, reason: 'supervisor_relation_missing' });
          continue;
        }
        let appEntries;
        try { appEntries = await fsImpl.readdir(topDir, { withFileTypes: true }); } catch (err) { if (err?.code === 'ENOENT') continue; throw err; }
        for (const appEnt of appEntries) {
          if (!appEnt.isDirectory()) continue;
          const app = appsById.get(appEnt.name);
          if (!app || app.status === 'archived' || app.owner_user_id !== top.name) {
            stale_copies.push({
              fde_name: fde.fde_name, report_user_id: top.name, application_id: appEnt.name,
              reason: !app ? 'application_missing' : app.status === 'archived' ? 'application_archived' : 'owner_mismatch',
            });
          }
        }
      }
    }
    return { stale_copies, orphan_review_workspaces };
  };
}
