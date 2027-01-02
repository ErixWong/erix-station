#!/usr/bin/env node
// #1244 slice 11：§12 旧目录迁移的**只读 dry-run 扫描器**（配套指南 docs/guides/legacy-directory-migration.md）。
// 定位：给宿主机 agent 在维护窗口**之前**跑的报告工具——只读文件系统、不写库、不改目录。
// 真迁移（expand → backfill → contract，目录改名、cwd 重指、subject 回填）由 §12 的迁移切片执行，本脚本只出账。
// 入驻 kind 口径（§8.5 / §12）：注册时按容器侧 git-light 快照事实判——**有 `branch` 且 `push_state`
// 是 `synced` / `unpushed_or_diverged`**（仓库确有跟踪的远端）⇒ `project`，其余（无快照 / 无分支 /
// `push_state` 为 `unknown`）⇒ `playground`。本扫描器只报 `.git` 存在性这一事实，kind 由注册步自己按
// 上述判据定（本脚本不判 kind，也不改判据）。
//
// 用法：
//   node scripts/legacy-dir-migration-dryrun.mjs [--root <dir>] [--database-url <url>] [--json]
//   缺省 root = $HOME/projects（宿主上的 user-space 挂载点之一，具体位置以部署为准——报告只陈述扫到的事实）。
//   --database-url 给了才连库（pg）；不传 ⇒ DB 段落整体标 db_skipped，文件系统段落照跑。
// 退出码：0 = 跑完（有发现不算失败）；2 = 用法/根目录错误。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const APP_ID_RE = /^app_[23456789abcdefghjkmnpqrstuvwxyz]{16}$/;

function parseArgs(argv) {
  const out = { root: null, databaseUrl: null, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--root') { out.root = argv[++i] ?? ''; }
    else if (a === '--database-url') { out.databaseUrl = argv[++i] ?? ''; }
    else if (a === '--json') { out.json = true; }
    else { usageError(`未知参数 ${a}`); }
  }
  if (!out.root) out.root = path.join(os.homedir(), 'projects');
  if (!out.databaseUrl) out.databaseUrl = process.env.DATABASE_URL || null;
  return out;
}

function usageError(msg) {
  process.stderr.write(`${msg}\n用法: node scripts/legacy-dir-migration-dryrun.mjs [--root <dir>] [--database-url <url>] [--json]\n`);
  process.exit(2);
}

// 文件系统扫描（纯同步、只读）：一级目录分类。
function scanFilesystem(root) {
  let dirents;
  try {
    dirents = fs.readdirSync(root, { withFileTypes: true });
  } catch (err) {
    if (err?.code === 'ENOENT') usageError(`根目录不存在: ${root}`);
    throw err;
  }
  const entries = [];
  for (const d of dirents) {
    if (!d.isDirectory()) { entries.push({ name: d.name, kind: d.isSymbolicLink() ? 'symlink' : 'file' }); continue; }
    const hidden = d.name.startsWith('.');
    const abs = path.join(root, d.name);
    let hasGit = false;
    try { hasGit = fs.existsSync(path.join(abs, '.git')); } catch { hasGit = false; }
    entries.push({ name: d.name, kind: 'dir', hidden, git: hasGit, looksLikeApplicationId: APP_ID_RE.test(d.name) });
  }
  const dirs = entries.filter((e) => e.kind === 'dir');
  const hiddenDirs = dirs.filter((e) => e.hidden);
  const nonGitDirs = dirs.filter((e) => !e.git);
  // ID/名冲突：旧目录名恰好撞新短 ID 形态（迁移改名后与注册表 id 无法区分）；
  // 大小写折叠后的重名（display_name = 旧目录名，折叠后不可辨）。
  const idShaped = dirs.filter((e) => e.looksLikeApplicationId).map((e) => e.name);
  const seen = new Map();
  const foldedDupes = [];
  for (const e of dirs) {
    const key = e.name.toLowerCase();
    if (seen.has(key)) foldedDupes.push([seen.get(key), e.name]); else seen.set(key, e.name);
  }
  return {
    root,
    counts: { entries: entries.length, dirs: dirs.length, hidden_dirs: hiddenDirs.length, non_git_dirs: nonGitDirs.length },
    entries,
    hidden_dirs: hiddenDirs.map((e) => e.name),
    non_git_dirs: nonGitDirs.map((e) => e.name),
    id_like_names: idShaped,
    case_folded_dupes: foldedDupes,
  };
}

// DB 侧（可选、只读 SELECT）：session 绑定统计 + cwd 引用面 + 不可映射清单。
// 表列名以 docs/data/model.md 为准；每张表单独 try（表/列缺失 ⇒ 记 unavailable，不拖垮整份报告）。
async function scanDatabase(databaseUrl) {
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  const out = {};
  const tryQ = async (key, sql, params = []) => {
    try { out[key] = (await client.query(sql, params)).rows; }
    catch (err) { out[key] = { unavailable: String(err?.message ?? err) }; }
  };
  await tryQ('sessions_by_subject_type',
    `SELECT subject_type, COUNT(*)::int AS count FROM chat_sessions GROUP BY subject_type ORDER BY subject_type`);
  await tryQ('legacy_cwd_sessions',
    `SELECT id, cwd, kind, parent_session_id FROM chat_sessions WHERE subject_type IS NULL AND cwd IS NOT NULL`);
  await tryQ('cwd_reference_surface',
    `SELECT 'chat_sessions' AS table_name, cwd, COUNT(*)::int AS refs FROM chat_sessions WHERE cwd IS NOT NULL GROUP BY cwd
     UNION ALL SELECT 'macro_assignments', cwd, COUNT(*)::int FROM macro_assignments WHERE cwd IS NOT NULL GROUP BY cwd
     UNION ALL SELECT 'port_observations', cwd, COUNT(*)::int FROM port_observations WHERE cwd IS NOT NULL GROUP BY cwd
     UNION ALL SELECT 'git_light_snapshots', cwd, COUNT(*)::int FROM git_light_snapshots WHERE cwd IS NOT NULL GROUP BY cwd`);
  await client.end();
  return out;
}

// cwd → 一级目录名 的映射（§12 判据的 dry-run 预演）：`~/projects/<name>[/...]` ⇒ <name>；其余 unmappable。
function classifyCwd(legacySessions) {
  const bound = new Map(); const unmappable = [];
  for (const s of legacySessions ?? []) {
    const m = typeof s.cwd === 'string' ? s.cwd.match(/(?:^|\/)projects\/([^/]+)(?:\/|$)/) : null;
    if (m && !m[1].startsWith('.')) {
      if (!bound.has(m[1])) bound.set(m[1], { sessions: 0, subagent: 0 });
      const b = bound.get(m[1]); b.sessions += 1; if (s.kind === 'subagent') b.subagent += 1;
    } else unmappable.push({ session_id: s.id, cwd: s.cwd });
  }
  return { sessions_by_directory: Object.fromEntries([...bound.entries()].sort()), unmappable };
}

const args = parseArgs(process.argv.slice(2));
const fsReport = scanFilesystem(args.root);
const report = { root: args.root, filesystem: fsReport, db: null };
if (args.databaseUrl) {
  try {
    const db = await scanDatabase(args.databaseUrl);
    const c = classifyCwd(Array.isArray(db.legacy_cwd_sessions) ? db.legacy_cwd_sessions : []);
    report.db = {
      connected: true,
      sessions_by_subject_type: db.sessions_by_subject_type,
      cwd_reference_surface: db.cwd_reference_surface,
      legacy_cwd_bound_sessions: c.sessions_by_directory,
      unmappable_sessions: c.unmappable,
      bound_to_hidden_dirs: Object.keys(c.sessions_by_directory).filter((n) => n.startsWith('.')),
    };
  } catch (err) {
    report.db = { connected: false, error: String(err?.message ?? err) };
  }
} else report.db = { skipped: true, note: '未给 --database-url / DATABASE_URL：DB 段落跳过（文件系统段落不受影响）' };

if (args.json) { process.stdout.write(`${JSON.stringify(report, null, 2)}\n`); process.exit(0); }
const L = [];
L.push(`dry-run root: ${report.root}`);
L.push(`entries=${fsReport.counts.entries} dirs=${fsReport.counts.dirs} hidden=${fsReport.counts.hidden_dirs} non_git=${fsReport.counts.non_git_dirs}`);
if (fsReport.hidden_dirs.length) L.push(`hidden/tool dirs: ${fsReport.hidden_dirs.join(', ')}`);
if (fsReport.non_git_dirs.length) L.push(`non-git dirs (registered as playground; a repository that declares a remote would be registered as project): ${fsReport.non_git_dirs.join(', ')}`);
if (fsReport.id_like_names.length) L.push(`names already shaped like application ids: ${fsReport.id_like_names.join(', ')}`);
if (fsReport.case_folded_dupes.length) L.push(`case-folded duplicate names: ${fsReport.case_folded_dupes.map((p) => p.join('~')).join(', ')}`);
if (report.db?.skipped) L.push(`db: skipped (${report.db.note})`);
else if (report.db?.connected) {
  L.push(`db sessions by subject_type: ${JSON.stringify(report.db.sessions_by_subject_type)}`);
  L.push(`legacy-cwd bound sessions per directory: ${JSON.stringify(report.db.legacy_cwd_bound_sessions)}`);
  if (report.db.bound_to_hidden_dirs.length) L.push(`sessions bound to hidden dirs: ${report.db.bound_to_hidden_dirs.join(', ')}`);
  L.push(`unmappable sessions: ${report.db.unmappable_sessions.length}`);
} else L.push(`db: unavailable (${report.db?.error})`);
process.stdout.write(`${L.join('\n')}\n`);
