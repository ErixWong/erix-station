// #946 阶段 3a —— 平台常驻 MCP 条目的**凭据管理面**（管理员读写平台侧凭据文件）。
//
// 背景：形态③（resident='platform'）下，平台 MCP hub 启动子进程时按 **`capability_params` 的槽位声明**
// 注入凭据（见 `mcp-hub.js` `loadServerSpec` ⇒ `spec.slots`），值取自 `<credsDir>/<slug>.<slot>`（600）。
// 这些凭据**不进库**（见 `market.js` 的 `capability_resident_conflict`：值行不许进 `capability_param_values`）。
// 本模块给管理员一个「声明着哪些槽 / 每个槽是否已配 / 改与撤」的管理面——**只回是否已设置，永不回读值**。
//
// 设计红线：
//   1. **永不回读值**：GET 只回 `set: boolean`；PUT/DELETE 回包也不含值；审计 `details` 只有 `{slot, set}`。
//      值只落盘（0600），连长度都不记（长度也是信息）。
//   2. **防路径穿越**：`slug`/`slot` 必须匹配 `^[A-Za-z0-9._-]{1,64}$`——`..`、`/`、空段一律 400，
//      且在**任何写盘之前**判，所以非法名绝不产生磁盘副作用。
//   3. **原子写**：先写同目录临时文件（0600）再 `rename`，避免读到半截；目录不存在则建（0700）。
//   4. **credsDir 复用同一个解析函数**：`mcp-hub.js` 的 `resolveCredsDir`（含 `MCP_CREDS_DIR` env 与
//      平台凭据目录（解析顺序见 `resolveCredsDir`） 回退），不造第二份；可被 `ctx.config.mcpCredsDir` 覆盖，测试注入临时目录。
import fs from 'node:fs';
import * as auth from './auth.js';
import { resolveCredsDir, credFilePath } from './mcp-hub.js';

/** slug / slot 的硬约束（防路径穿越）：字母数字与 `._-`，1..64，**不许** `..`、`/`、空段。 */
export const CREDS_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
/** 凭据值长度窗口（字符）。空 = 无效（空值用 DELETE 表达）；上限防误粘整份文件。 */
export const VALUE_MIN = 1;
export const VALUE_MAX = 4096;

/** 管理面的错误载体（形状照 `PlatformPromptsError`：`httpStatus`+`code`+`details` 自带 ⇒ http.js 零新映射规则）。 */
export class McpCredentialError extends Error {
  constructor(code, message, { httpStatus = 400, details, en } = {}) {
    super(message);
    this.name = 'McpCredentialError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
    this.en = en;
  }
}

function assertName(field, v) {
  // 先过字面量正则（排除 `/`、`\`、空格、空、超长），再额外拒 `.` / `..`——
  // 因为 `.` 本身在 `[A-Za-z0-9._-]` 类里，`..` 能通过正则；而 `credFilePath` 拼出的
  // `${slug}.${slot}` 在 slug='.' 且 slot='.' 时恰好 = `..` ⇒ 指到父目录（唯一能在该字符类下
  // 造成穿越的形状）。工单口径：「`..` 之类一律 400」。
  if (typeof v !== 'string' || !CREDS_NAME_RE.test(v)) {
    throw new McpCredentialError('validation_failed', `${field} 必须匹配 ${CREDS_NAME_RE.source}（防路径穿越）`, {
      details: { field, value: typeof v === 'string' ? v.slice(0, 80) : undefined },
      en: `${field} must match ${CREDS_NAME_RE.source} (path traversal guard)`,
    });
  }
  if (v === '.' || v === '..') {
    throw new McpCredentialError('validation_failed', `${field} 不得是 . 或 ..（防路径穿越）`, {
      details: { field, value: v },
      en: `${field} must not be . or .. (path traversal guard)`,
    });
  }
}

/** credsDir：显式 `ctx.config.mcpCredsDir` > `resolveCredsDir`（env `MCP_CREDS_DIR` > 平台凭据目录（解析顺序见 `resolveCredsDir`））。 */
export function resolveCredsDirFor({ credsDir = null, env = process.env, homedir } = {}) {
  return credsDir ?? resolveCredsDir(env, homedir);
}

async function runAudit(audit, pool, payload) {
  // 评审 `cp-2611300309-88b8cw` 必修②：审计**不许**把已经生效的文件操作变成 API 失败。
  // 语义：写/删文件是主体，审计是记账；记账失败只能降级为「这条没记上」，
  // 否则调用方会以为「没设置成功」而界面显示旧状态（文件其实已经变了）。
  // 与 `admin.js` 的 `recordAdminAudit`（`.catch(() => {})`）同一口径。
  const fn = audit ?? ((a) => auth.audit(pool, a));
  try {
    await fn(payload);
  } catch { /* 记账失败不影响主体结果 */ }
}

function credFileExists(fsImpl, dir, slug, slot) {
  try { return fsImpl.existsSync(credFilePath(dir, slug, slot)); } catch { return false; }
}

/** 原子写：建目录（0700）→ 写同目录临时文件（0600）→ rename。 */
function writeCredFile(fsImpl, dir, slug, slot, value) {
  fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = credFilePath(dir, slug, slot);
  const tmp = `${target}.tmp.${process.pid}.${Math.random().toString(36).slice(2)}`;
  try {
    fsImpl.writeFileSync(tmp, value, { mode: 0o600 });
    // writeFileSync 的 mode 会被 umask 削位；显式 chmod 钉死 0600（凭据面，宁可多一道）。
    fsImpl.chmodSync(tmp, 0o600);
    fsImpl.renameSync(tmp, target);
  } catch (e) {
    try { fsImpl.unlinkSync(tmp); } catch { /* temp 未建成或已 rename，忽略 */ }
    throw e;
  }
}

/** 删文件：不存在也算成功（幂等）。 */
function removeCredFile(fsImpl, dir, slug, slot) {
  try { fsImpl.unlinkSync(credFilePath(dir, slug, slot)); }
  catch (e) { if (e && e.code !== 'ENOENT') throw e; }
}

/**
 * GET：平台常驻、已发布的 MCP 条目及其槽位的**配置状态**（**只回是否已设置，永不回读值**）。
 * @returns {{items: Array<{slug: string, slots: Array<{name: string, required: boolean, set: boolean}>}>}}
 */
export async function listPlatformCredentials({ pool, credsDir = null, env = process.env, homedir, fsImpl = fs } = {}) {
  const dir = resolveCredsDirFor({ credsDir, env, homedir });
  const items = (await pool.query(
    `SELECT id, slug FROM capability_items
      WHERE kind = 'mcp' AND state = 'published' AND manifest->>'resident' = 'platform'
      ORDER BY slug`)).rows;
  const out = [];
  for (const it of items) {
    const params = (await pool.query(
      `SELECT name, required FROM capability_params WHERE item_id = $1 ORDER BY name`, [it.id])).rows;
    out.push({
      slug: it.slug,
      // 值的真相只有一个：文件在不在。DB 里不该有值行（market.js 已拦），这里也绝不回读文件内容。
      slots: params.map((p) => ({
        name: p.name,
        required: p.required === true,
        set: credFileExists(fsImpl, dir, it.slug, p.name),
      })),
    });
  }
  return { items: out };
}

/**
 * PUT：写 `<credsDir>/<slug>.<slot>`（0600，原子）。回 `{ ok:true, set:true }`，**不含值**。
 * 成功写审计 `admin.mcp_credential_rotated`（`details: {slot, set:true}`，绝不含值）。
 */
export async function putPlatformCredential({
  slug, slot, value, pool = null, actorId = null,
  credsDir = null, env = process.env, homedir, fsImpl = fs, audit,
} = {}) {
  assertName('slug', slug);   // 任何写盘之前判 ⇒ 非法名零磁盘副作用
  assertName('slot', slot);
  if (typeof value !== 'string' || value.length < VALUE_MIN || value.length > VALUE_MAX) {
    throw new McpCredentialError('validation_failed', `value 必须是 ${VALUE_MIN}..${VALUE_MAX} 字符的字符串`, {
      details: { field: 'value', min: VALUE_MIN, max: VALUE_MAX },
      en: `value must be a string of ${VALUE_MIN}..${VALUE_MAX} characters`,
    });
  }
  const dir = resolveCredsDirFor({ credsDir, env, homedir });
  writeCredFile(fsImpl, dir, slug, slot, value);
  await runAudit(audit, pool, {
    actorId, action: 'admin.mcp_credential_rotated', target: `capability:${slug}`, details: { slot, set: true },
  });
  return { ok: true, set: true };
}

/**
 * DELETE：删 `<credsDir>/<slug>.<slot>`（不存在也算成功）。回 `{ ok:true, set:false }`。
 * 成功写审计 `admin.mcp_credential_revoked`（`details: {slot, set:false}`，绝不含值）。
 */
export async function deletePlatformCredential({
  slug, slot, pool = null, actorId = null,
  credsDir = null, env = process.env, homedir, fsImpl = fs, audit,
} = {}) {
  assertName('slug', slug);
  assertName('slot', slot);
  const dir = resolveCredsDirFor({ credsDir, env, homedir });
  removeCredFile(fsImpl, dir, slug, slot);
  await runAudit(audit, pool, {
    actorId, action: 'admin.mcp_credential_revoked', target: `capability:${slug}`, details: { slot, set: false },
  });
  return { ok: true, set: false };
}
