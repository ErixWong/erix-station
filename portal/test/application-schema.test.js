// application-shelf 切片 2（issue #1244）的数据层**静态闸**：`deploy/migrations/0081-application-shelf-schema.sql`。
//
// 为什么单独开一个文件（而不只靠 migrations.test.js 的位次块）：migrations.test.js 钉的是「迁移纪律」
// （编号连续、位次进位、幂等形状），本文件钉的是**应用货架这份 schema 的语义本身**——
//   ① 八张 ordered-ID 新表在不在、关键列（枚举值域 / 属主 / 乐观并发基线）在不在；
//   ② §3.2/§3.4/§3.6 明文要求的五条部分唯一索引、以及两条跨表复合 FK 的字面形状；
//   ③ ★ 八条 id CHECK 必须**逐字等于** `'^' + 前缀 + '_' + ID_BODY_PATTERN_SOURCE + '$'`——
//      模式源从 `portal/src/id.js` **导入**（绝不手抄）：DDL 比生成器严会当场拒真实写入，
//      比生成器松则失去兜底（`id.js` 登记表尾注同一口径，`portal/test/id.test.js` 钉生成器那一头）。
//      再用 `newId(prefix)` 实际生成样本回验「生成器产出的 ID 确实满足 DDL 那条正则」（双向对上）。
//   ④ 端口唯一性终形（§10.1）：摘全局那把、留 baseline 按 FDE 那把；
//   ⑤ 新表时间列全部应用侧写：不许出现 `DEFAULT now()` / `DEFAULT CURRENT_TIMESTAMP`。
//
// 纯静态（读文件 + 读 id.js 导出值），**不连真库**：真库腿（重放 + 守卫证据）由切片 2 的实库验证覆盖。
// 设计依据：`docs/design/application-shelf.md` §2.2 / §3.1–§3.6 / §10.1（DDL 的唯一依据）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ★ 模式源与生成器同一份（不手抄）：`[23456789abcdefghjkmnpqrstuvwxyz]{16}`
import { ID_BODY_PATTERN_SOURCE, ID_PREFIXES, newId } from '../src/id.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MIG = '0081-application-shelf-schema.sql';

function readMigration() {
  return fs.readFileSync(path.join(HERE, '../../deploy/migrations', MIG), 'utf8');
}
function stripComments(sql) {
  return sql.replace(/^\s*--.*$/gm, '');
}
const SQL = readMigration();
const EXE = stripComments(SQL); // 语句区：注释里出现的词（"索引""DEFAULT now()"）不算数

// 八张 ordered-ID 表 → 前缀（`docs/design/application-shelf.md` §2.2 的前缀分配表）
const ID_TABLES = [
  ['applications', 'app'],
  ['application_docs', 'doc'],
  ['application_doc_revisions', 'dcr'],
  ['application_transitions', 'atr'],
  ['application_releases', 'rel'],
  ['application_issues', 'ais'],
  ['application_port_claims', 'apc'],
  ['platform_events', 'evt'],
];

// 取某张表的 CREATE TABLE 体（`\n);` 收尾，DDL 里每张表都是这个形状）
function tableBlock(table) {
  const re = new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\(([\\s\\S]*?)\\n\\);`);
  const m = EXE.match(re);
  assert.ok(m, `${table}：CREATE TABLE IF NOT EXISTS 块可定位`);
  return m[1];
}

// ── ① 八张新表存在 + 关键列 ────────────────────────────────────────────────────────
test('0081 八张 ordered-ID 新表齐全，关键列（属主/枚举值域/乐观并发基线）逐张到位', () => {
  for (const [table] of ID_TABLES) {
    assert.match(EXE, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\b`), `${table} 必须幂等新建`);
    assert.ok(tableBlock(table).length > 40, `${table} 表体非空`);
  }

  // applications：货架主表（§3.1）——目录名即短 ID，属主必填，kind/status 都是穷举枚举
  const app = tableBlock('applications');
  assert.match(app, /display_name\s+text NOT NULL/, 'display_name：任意文本，NOT NULL');
  assert.match(app, /owner_user_id\s+uuid NOT NULL REFERENCES users \(id\)/, 'owner_user_id uuid FK users（无 CASCADE）');
  assert.match(app, /kind\s+text NOT NULL CHECK \(kind IN \('playground', 'idea', 'project'\)\)/, 'kind 三态穷举');
  assert.match(app, /status\s+text NOT NULL CHECK \(status IN \('initializing', 'active', 'archived'\)\)/,
    'status 三态（建行即 initializing，archived 是软隐藏）');
  assert.match(app, /repo_verified_at\s+timestamptz/, 'repo_verified_at 可空（验证归应用侧）');
  assert.match(app, /archived_by\s+uuid REFERENCES users \(id\)/, 'archived_by 可空');

  // application_docs：每 (application, doc_type) 恰一行现行文档（§3.2 / §8.2.1）
  const docs = tableBlock('application_docs');
  assert.match(docs, /application_id\s+varchar\(32\) NOT NULL REFERENCES applications \(id\)/,
    'application_id 是 varchar(32)（ordered ID 是字符串，不是 uuid）');
  assert.match(docs, /doc_type\s+text NOT NULL CHECK \(doc_type IN \('overview', 'requirements', 'design', 'operations', 'decisions', 'links'\)\)/,
    'doc_type 六类穷举');
  assert.match(docs, /content_md\s+text NOT NULL/, 'content_md NOT NULL（空文档由门禁判，不由 NULL 承载）');
  assert.match(docs, /content_sha256\s+text NOT NULL CHECK \(content_sha256 ~ '\^\[0-9a-f\]\{64\}\$'\)/,
    'content_sha256 乐观并发基线（64 位小写 hex）');
  assert.match(docs, /source_commit\s+text CHECK \(source_commit IS NULL OR source_commit ~ '\^\[0-9a-f\]\{40\}\$'\)/,
    'source_commit 可空 40 位 hex');
  assert.match(docs, /updated_by_kind\s+text NOT NULL CHECK \(updated_by_kind IN \('user', 'agent'\)\)/,
    'updated_by_kind 两类主体');
  // 修订账是追加式：没有 updated_at（改/删都不许）
  assert.doesNotMatch(tableBlock('application_doc_revisions'), /updated_at/, 'doc_revisions 追加式（无 updated_at）');

  // application_transitions / releases / issues：状态机与审批痕迹（§3.2）
  const tr = tableBlock('application_transitions');
  assert.match(tr, /kind\s+text NOT NULL CHECK \(kind IN \('playground_to_idea', 'idea_to_project'\)\)/,
    'transition kind 只有两个相邻跃迁');
  assert.match(tr, /status\s+text NOT NULL CHECK \(status IN \('pending', 'approved', 'rejected'\)\)/, 'transition status 三态');
  assert.match(tr, /decided_by\s+uuid REFERENCES users \(id\)/, 'decided_by 可空（pending 期无审批人）');

  const rel = tableBlock('application_releases');
  assert.match(rel, /release_no\s+integer/, 'release_no 可空（批准时才发放 ⇒ pending 期为 NULL）');
  assert.match(rel, /source_branch\s+text NOT NULL DEFAULT 'main'/, 'source_branch 明文默认值 main');
  assert.match(rel, /commit_sha\s+text NOT NULL CHECK \(commit_sha ~ '\^\[0-9a-f\]\{40\}\$'\)/, 'commit_sha 收请求即钉死');
  assert.match(rel, /status\s+text NOT NULL CHECK \(status IN \('pending_precheck', 'precheck_failed', 'pending_approval', 'approved', 'rejected'\)\)/,
    'release status 五态');
  assert.match(rel, /precheck_run_id\s+uuid REFERENCES runs \(id\)/, 'precheck_run_id 指向 runs（uuid 照既有 PK）');

  const iss = tableBlock('application_issues');
  assert.match(iss, /source\s+text NOT NULL CHECK \(source IN \('evaluation', 'precheck', 'transition', 'user'\)\)/, 'issue source 四类');
  assert.match(iss, /status\s+text NOT NULL CHECK \(status IN \('open', 'closed'\)\)/, 'issue status 两态');
  assert.match(iss, /severity\s+text NOT NULL CHECK \(severity IN \('blocking', 'advisory'\)\)/, 'severity 两档');
  assert.match(iss, /evaluation_id\s+uuid,/, 'evaluation_id uuid 且**无 FK**（checklist_evaluations 表未落地）');

  // application_port_claims：注册即预留（§3.4 / §10.1）
  const claims = tableBlock('application_port_claims');
  assert.match(claims, /port_allocation_id\s+uuid REFERENCES port_allocations \(id\)/, '指向 allocations 行（uuid）；可空——pending 期尚无 allocation');
  assert.match(claims, /CHECK \(port_allocation_id IS NOT NULL OR status <> 'active'\)/, 'active 必有 allocation（pending 期可空）');
  assert.match(claims, /port\s+integer NOT NULL/, 'port integer NOT NULL');
  assert.doesNotMatch(claims, /port\s+integer NOT NULL CHECK|CHECK \(port IN|port BETWEEN/,
    'port 不再叠范围 CHECK（号段由 0019 的 allocations 分段 CHECK 单点承载）');
  assert.match(claims, /launch_command\s+text NOT NULL/, 'launch_command（扫描器比对 cmdline 的依据）');
  assert.match(claims, /status\s+text NOT NULL CHECK \(status IN \('pending', 'active', 'rejected', 'revoked'\)\)/,
    'claim status 四态');

  // platform_events：管理员收件箱（§3.6）
  const evt = tableBlock('platform_events');
  assert.match(evt, /event_key\s+text NOT NULL/, 'event_key 去重键');
  assert.match(evt, /type\s+text NOT NULL,/, 'type 开放集 ⇒ **无 CHECK**（值域归写侧白名单）');
  assert.match(evt, /severity\s+text NOT NULL CHECK \(severity IN \('critical', 'warning', 'info'\)\)/, 'severity 三档');
  assert.match(evt, /status\s+text NOT NULL CHECK \(status IN \('open', 'acknowledged', 'resolved', 'dismissed'\)\)/, 'status 四态');
  assert.match(evt, /occurrence_count\s+bigint NOT NULL DEFAULT 1/, 'occurrence_count 常量默认（零回填）');
  assert.match(evt, /detail\s+jsonb CHECK \(detail IS NULL OR jsonb_typeof\(detail\) = 'object'\)/, 'detail jsonb 只收 object');
  assert.match(evt, /source\s+text NOT NULL CHECK \(source IN \('watchdog', 'manager_agent', 'service'\)\)/, 'source 三类');
});

// ── ② 八条 id CHECK：逐字等于 '^' + 前缀 + '_' + ID_BODY_PATTERN_SOURCE + '$' ────────
test('0081 八条 ordered-ID CHECK 逐字等于 id.js 的 ID_BODY_PATTERN_SOURCE 拼法（生成器与 DDL 同一把尺）', () => {
  // 先钉「导入的模式源本身」没有被测试文件自己改写：31 安全字符集 + 定长 16
  assert.equal(ID_BODY_PATTERN_SOURCE, '[23456789abcdefghjkmnpqrstuvwxyz]{16}',
    'ID_BODY_PATTERN_SOURCE 的形状（改字符集/长度必须同时改 DDL 与文档）');

  for (const [table, prefix] of ID_TABLES) {
    // 期望值由**导入的模式源**拼出（不是手抄的字面量）
    const expected = `^${prefix}_${ID_BODY_PATTERN_SOURCE}$`;
    const block = tableBlock(table);
    const m = block.match(/id\s+varchar\(32\) PRIMARY KEY CHECK \(id ~ '([^']+)'\)/);
    assert.ok(m, `${table}：id 列必须是 varchar(32) PRIMARY KEY + CHECK (id ~ '...')`);
    assert.equal(m[1], expected,
      `${table}.id 的 CHECK 正则必须逐字等于 '^${prefix}_' + ID_BODY_PATTERN_SOURCE + '$'`);

    // 反向兜底：DDL 不许比生成器严/松 —— 真实生成的 ID 必须过这条正则
    const re = new RegExp(m[1]);
    assert.ok(Object.hasOwn(ID_PREFIXES, prefix), `前缀 ${prefix} 必须在 ID_PREFIXES 登记表内（newId 拒未登记前缀）`);
    for (let i = 0; i < 200; i += 1) {
      const id = newId(prefix);
      assert.match(id, re, `${prefix} 生成的 ID ${id} 被 DDL CHECK 拒（DDL 比生成器严 ⇒ 真实写入会当场炸）`);
      assert.ok(id.length <= 32, `${id} 超出 varchar(32) 列宽`);
    }
    // 明确钉住「形状不对的一律被拒」（前缀拼错 / 长度不对 / 含混淆字符）
    for (const bad of [`${prefix}_${'z'.repeat(15)}`, `${prefix}_0o1il${'z'.repeat(11)}`, `xyp_${'z'.repeat(16)}`,
      `${prefix.toUpperCase()}_${'z'.repeat(16)}`, `${prefix}z_${'z'.repeat(16)}`]) {
      assert.ok(!re.test(bad), `DDL CHECK 应当拒掉 ${bad}（${table}）`);
    }
  }
});

// ── ③ 部分唯一索引 + 两条复合 FK（§3.2 / §3.4 / §3.6 / §10.1 明文）─────────────────
test('0081 五条部分/复合唯一索引与两条复合 FK 的字面形状（写侧 upsert 冲突目标 + 跨表一致性由 DB 兜底）', () => {
  // 每应用每类型恰一条 pending 迁移（§3.2）
  assert.match(EXE, /CREATE UNIQUE INDEX IF NOT EXISTS application_transitions_pending_uq\s+ON application_transitions \(application_id, kind\) WHERE status = 'pending'/,
    'application_transitions_pending_uq：部分唯一（只约束 pending）');
  // 每应用至多一条在飞发布（pending_precheck / pending_approval 占坑）
  assert.match(EXE, /CREATE UNIQUE INDEX IF NOT EXISTS application_releases_inflight_uq\s+ON application_releases \(application_id\) WHERE status IN \('pending_precheck', 'pending_approval'\)/,
    'application_releases_inflight_uq：在飞占坑（终态不挡新请求）');
  // 端口预留：pending+active 都占坑，revoked/rejected 放行复用（§10.1）
  assert.match(EXE, /CREATE UNIQUE INDEX IF NOT EXISTS application_port_claims_live_uq\s+ON application_port_claims \(fde_id, port\) WHERE status IN \('pending', 'active'\)/,
    'application_port_claims_live_uq：**按 FDE** 唯一（终形）');
  // 未决事件不重复开行（open/acknowledged 去重 ⇒ 也是写侧 upsert 的冲突目标）
  assert.match(EXE, /CREATE UNIQUE INDEX IF NOT EXISTS platform_events_open_uq\s+ON platform_events \(event_key\) WHERE status IN \('open', 'acknowledged'\)/,
    'platform_events_open_uq：未决事件去重');
  // 重试幂等：同一评估同一检查项只开一条（两列都可空 ⇒ 非评估来源不互撞）
  assert.match(EXE, /CREATE UNIQUE INDEX IF NOT EXISTS application_issues_eval_line_uq\s+ON application_issues \(evaluation_id, line_key\) WHERE evaluation_id IS NOT NULL AND line_key IS NOT NULL/,
    'application_issues_eval_line_uq：评估重试幂等（部分唯一）');

  // 两条完整唯一索引：现行文档一行一类型；复合 FK 的靶（id 本身已唯一，这两把只为让 claims 能引用复合列）
  assert.match(EXE, /CREATE UNIQUE INDEX IF NOT EXISTS application_docs_app_type_uq\s+ON application_docs \(application_id, doc_type\)/,
    'application_docs_app_type_uq：完整唯一（两列皆 NOT NULL）');
  assert.match(EXE, /CREATE UNIQUE INDEX IF NOT EXISTS applications_id_owner_uq\s+ON applications \(id, owner_user_id\)/,
    'applications_id_owner_uq：复合 FK 的靶');
  assert.match(EXE, /CREATE UNIQUE INDEX IF NOT EXISTS port_allocations_id_fde_port_uq\s+ON port_allocations \(id, fde_id, port\)/,
    'port_allocations_id_fde_port_uq：复合 FK 的靶（给既有表加唯一索引，不动列）');

  // 两条复合 FK：claim 的端口 == 所引用分配行的端口；claim 的 FDE == 应用属主
  assert.match(EXE, /CONSTRAINT application_port_claims_alloc_fde_port_fkey\s+FOREIGN KEY \(port_allocation_id, fde_id, port\)\s+REFERENCES port_allocations \(id, fde_id, port\)/,
    'claims ↔ allocations 的 (id, fde_id, port) 复合 FK');
  assert.match(EXE, /CONSTRAINT application_port_claims_app_owner_fkey\s+FOREIGN KEY \(application_id, fde_id\)\s+REFERENCES applications \(id, owner_user_id\)/,
    'claims ↔ applications 的 (id, owner_user_id) 复合 FK');
  // 站内约定：普通引用不带 CASCADE（唯一例外是 users.supervisor_id 的 RESTRICT，见 ④）
  const cascadeOn = [...EXE.matchAll(/REFERENCES\s+(\w+)\s*\([^)]*\)\s+ON DELETE CASCADE/gi)].map((m) => m[1]);
  assert.deepEqual(cascadeOn, [], '新表所有普通引用都无 CASCADE（站内约定）');

  // claims 被这两条复合 FK 钉住 ⇒ reaper 将来硬删 released 的 allocations 行之前必须先处置引用它的 claims
  // （现状代码未实现；§10.1 的终形本就是「历史行保留备审」）。文档口径见 docs/data/model.md §4。
  assert.match(SQL, /reaper/, '头注必须记下这条归档副作用（不许悄悄删掉钉住的行）');
});

// ── ④ users / port_observations / port_allocations 的加列与摘索引 ──────────────────
test('0081 users 两列 + port_observations 两列 + last_accessed_at + 摘全局端口索引（§3.2/§3.4/§10.1/§10.3）', () => {
  // supervisor_id：可空自引用 FK，**ON DELETE RESTRICT**（删上级必须先显式改挂下级），成环检测归应用侧
  assert.match(EXE, /ALTER TABLE users ADD COLUMN IF NOT EXISTS supervisor_id uuid\s+REFERENCES users \(id\) ON DELETE RESTRICT\s+CHECK \(supervisor_id IS NULL OR supervisor_id <> id\)/,
    'supervisor_id 自引用 + RESTRICT + 自环 CHECK');
  assert.doesNotMatch(EXE, /supervisor_id[^;]*DEFAULT/, 'supervisor_id 无默认值（NULL = 无上级，不是 root 标志）');
  // account_type：NOT NULL DEFAULT 'human' ⇒ 存量行由 DEFAULT 承接（零 UPDATE）
  assert.match(EXE, /ALTER TABLE users ADD COLUMN IF NOT EXISTS account_type text NOT NULL DEFAULT 'human'\s+CHECK \(account_type IN \('human', 'service'\)\)/,
    'account_type 两类 + 常量默认（零回填）');
  assert.match(EXE, /CREATE INDEX IF NOT EXISTS users_supervisor_idx\s+ON users \(supervisor_id\) WHERE supervisor_id IS NOT NULL/,
    '直属下级查询的部分索引（NULL 不入索引）');

  // port_observations：两列都**可空**（NULL = 未采样 ⇒ 扫描器只告警不杀，kill 安全闸）
  assert.match(EXE, /ALTER TABLE port_observations ADD COLUMN IF NOT EXISTS listen_addr text/, 'listen_addr text（/proc 原样，非 inet）');
  assert.match(EXE, /ALTER TABLE port_observations ADD COLUMN IF NOT EXISTS is_loopback boolean/, 'is_loopback boolean 可空');
  assert.doesNotMatch(EXE, /port_observations ADD COLUMN[^;]*NOT NULL/, '两列都必须可空（不完整观测不许当事实）');

  // port_allocations：预览访问时刻（forwardAuth 写侧节流 ≥60s）
  assert.match(EXE, /ALTER TABLE port_allocations ADD COLUMN IF NOT EXISTS last_accessed_at timestamptz/, 'last_accessed_at 可空');

  // ★ 端口唯一性终形＝按 FDE：摘 #246 的全局唯一索引，保留 baseline 那把
  assert.match(EXE, /DROP INDEX IF EXISTS port_allocations_live_global_port_key/, '摘除全局端口唯一索引（幂等）');
  assert.doesNotMatch(EXE, /DROP INDEX IF EXISTS port_allocations_live_port_key\b/, '按 FDE 的 baseline 索引不许被摘');
  assert.match(SQL, /to_regclass\('port_allocations_live_global_port_key'\) IS NOT NULL/, '守卫必须反向自证「全局那把已摘」');
  assert.match(SQL, /to_regclass\('port_allocations_live_port_key'\) IS NULL/, '守卫必须反向自证「按 FDE 那把仍在」');
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.match(baseline, /port_allocations_live_port_key/, 'baseline 里按 FDE 的唯一索引仍在（冻结不回写）');

  // 守卫的完整性判据（半状态重放当场失败）：八张表 + 索引 + 加列 + 两条复合 FK 都要在
  for (const probe of ['applications', 'platform_events', 'application_port_claims',
    'users.supervisor_id', 'users.account_type', 'port_observations.listen_addr', 'port_observations.is_loopback',
    'port_allocations.last_accessed_at', 'application_port_claims_alloc_fde_port_fkey',
    'application_port_claims_app_owner_fkey']) {
    assert.ok(EXE.includes(`'${probe}'`), `守卫必须在语句区（非注释）点名 ${probe}`);
  }
  assert.match(SQL, /RAISE EXCEPTION/, '守卫缺件必须 RAISE EXCEPTION 中止');
  assert.match(SQL, /RAISE NOTICE/, '末尾有重放证据块（纯读）');
});

// ── ⑤ 时间口径：新表时间列全部应用侧写 ────────────────────────────────────────────
test('0081 新表时间列一律应用侧写：DDL 不出现 DEFAULT now() / CURRENT_TIMESTAMP（照 0080 口径）', () => {
  assert.doesNotMatch(EXE, /DEFAULT CURRENT_TIMESTAMP/i, '语句区不得出现 DEFAULT CURRENT_TIMESTAMP（注释里提到它是允许的）');
  assert.doesNotMatch(EXE, /DEFAULT\s+now\s*\(\s*\)/i, '语句区不得出现 DEFAULT now()');
  assert.doesNotMatch(EXE, /\bCURRENT_TIMESTAMP\b/i, '语句区不出现 CURRENT_TIMESTAMP');
  // 时间列确实存在且 NOT NULL（应用侧必须显式写）
  for (const [table] of ID_TABLES) {
    const block = tableBlock(table);
    assert.match(block, /created_at\s+timestamptz NOT NULL/, `${table}.created_at 必填且无默认`);
    assert.doesNotMatch(block, /created_at[^,\n]*DEFAULT/i, `${table}.created_at 不得有 DEFAULT`);
  }
  // 允许保留的常量默认（值域是数字/字符串常量，零回填口径）
  assert.match(tableBlock('application_releases'), /precheck_attempts\s+integer NOT NULL DEFAULT 0/, 'release 预检次数默认 0');
});

// ── ⑥ baseline 冻结：新表与新列都不回写 ───────────────────────────────────────────
test('baseline docs/data/schema.sql 冻结：0081 的八张新表与新列都不回写（唯一来源是增量迁移）', () => {
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  for (const [table] of ID_TABLES) {
    assert.doesNotMatch(baseline, new RegExp(`CREATE TABLE public\\.${table}\\b|CREATE TABLE IF NOT EXISTS ${table}\\b`),
      `baseline 不回写 ${table}`);
  }
  for (const col of ['supervisor_id', 'account_type', 'last_accessed_at', 'listen_addr', 'is_loopback']) {
    assert.doesNotMatch(baseline, new RegExp(`\\b${col}\\b`), `baseline 不回写 ${col}`);
  }
  // 迁移文件是唯一来源：文件里必须自证设计出处
  assert.match(SQL, /docs\/design\/application-shelf\.md/, '头注指向设计文档（DDL 的唯一依据）');
  assert.match(SQL, /#1244/, '头注引用 umbrella issue #1244');
  assert.match(SQL, /portal\/src\/id\.js/, '头注指向 ordered ID 实现出处');
});
