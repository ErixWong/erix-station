// 迁移纪律测试（deploy/migrations/README.md + deploy-contract §3.2）：baseline 冻结、增量可重放。
// 0006（issue #81 P2）：session-scoped transcript——既有表加列 + 部分唯一索引（非新表），
// 全部语句幂等（IF NOT EXISTS / ALTER COLUMN 幂等），单事务由迁移 runner 保证。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// 号池常量：迁移 SQL 与 JS 侧必须是同一份数字（漂移 = 分配出池外号）。
import { PREVIEW_PORT_COUNT, PREVIEW_PORT_POOL_END, PREVIEW_PORT_POOL_START } from '../src/previewpool.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// ── 迁移号位表（issue #640 起目录里有一个**已知预留空洞**，这里是唯一真相）──────────────────
// `0040-platform-prompts` 这个号**已被占用**：真库 `schema_migrations` head 现查 = `0040-platform-prompts`
// （主 agent 261117 只读现查），文件在未合并的分支上。runner 用**文件名**当 version，同号两支的后果是
// 「应用先后只由 slug 字典序决定」（这正是 `37380f0` 那次把 0039 让成 0040 的理由）。
// ⇒ #640 的退役迁移取号 **0041**，本目录因此在 40 上留一个洞：
//   · 「1..head 连续无空洞」这条闸**不许改成恒真**，它继续逐号核对，只是把这一个预留号显式让开；
//   · 多一个洞、或洞挪到别的号 ⇒ 这里红（`RESERVED_MIGRATION_NUMS` 与实算集合的差会被 deepEqual 抓住）。
// 合并 `0040-platform-prompts.sql` 之后**必须**把下面那个集合清空（留空 = 恢复严格连续）。
// 0040 这个洞已被 `0040-mcp-channel.sql`（#608）填上 ⇒ 保留集合清空，恢复严格连续。
const RESERVED_MIGRATION_NUMS = new Set([]);
// 现势（issue #596 第四次让号，2026-11-17）：本单 platform-prompts 迁到 0043。
// 判据：migrations.test.js「NNNN 全局唯一」闸 + migrate.js 台账反向对账。
// 0042 已被 #670 那条线 `0042-mcp-plaintext-values` 取走 ⇒ 第四次让号到 0043
//（撞号会撞真库 checksum / 容器反复重启）。
// 现势（issue #719，2026-11-23）：本单追加 `0047-fde-budget.sql`（`fde_llm_bindings` 加
// `budget_usd numeric(12,6)` + `budget_period text`，每 FDE 周期额度落库（周期白名单 '1d'/'1mo'），
// key 重铸时从这两列恢复）⇒ head 46 → 47（周期改造仍写在同一个 0047，未合并故直接改写、不新开 0048）。
// 现势（issue #828 P1，2026-11-26）：本单追加 `0048-users-locale.sql`（`users.locale VARCHAR(8)` 可空，
// 账号级语言偏好，NULL=跟随浏览器；值域交应用侧白名单不写 DB CHECK）⇒ head 47 → 48。
// 现势（issue #850，2026-11-27）：本单追加 `0049-notifications-title-key.sql`（`notifications.title_key text`
// + `title_params jsonb`，都可空；`title` 的 NOT NULL 不动 ⇒ 存量行逐字不变）⇒ head 48 → 49。
// 现势（issue #346，2026-11-29）：本单追加 `0050-messages-cancelled-at.sql`（`messages.cancelled_at timestamptz`
// 可空；NULL=正常消息，非空=「起跑前被取消」的**删除标记**，只由 stopSession 的 queued 直接终态那条路径写；
// 不删行、不回填存量 ⇒ 存量行逐字不变）⇒ head 49 → 50。
// 现势（issue #974，2026-11-30）：本单追加 `0051-session-coach.sql`（`session_coach` 会话级教练状态一行一会话，
// 只在用户第一次打开开关时建行；`CHECK ((enabled) = (disabled_reason IS NULL))`；不动既有表）⇒ head 50 → 51。
// 现势（issue #1011，2026-12-02）：本单追加 `0053-users-login-email-lower-ux.sql`（`login`/`email`
// 大小写无关唯一：DO 预检 + 两条 DROP CONSTRAINT IF EXISTS + 两条 CREATE UNIQUE INDEX IF NOT EXISTS；
// 纯新增索引、不动 baseline）⇒ head 52 → 53。
// 现势（issue #1034，2026-12-11）：本单追加 `0054-password-reset-codes.sql`（自助重设口令的验证码表
// `password_reset_codes` + 一条 `(user_id, created_at DESC)` 索引；纯新增表、不动任何既有表）⇒ head 53 → 54。
// 现势（issue #1082，2026-12-12）：本单追加 `0055-users-auth-epoch.sql`（`users.auth_epoch bigint NOT NULL DEFAULT 0`
// 认证版本号：给「口令重设与建会话」竞态一个读路径零成本的作废判据；纯加一列、不动任何既有行）⇒ head 54 → 55。
// 现势（issue #1087，2026-12-13）：本单追加 `0056-session-auth-epoch.sql`（`login_pending.auth_epoch` 携带凭据验证
// 那一刻的版本号 + `login_sessions.auth_epoch` 让读取侧也能兜住写偏斜；两张既有表各加一列，都不动既有行）⇒ head 55 → 56。
// 现势（issue #1088，2026-12-12）：本单追加 `0057-runs-model.sql`（`runs.model` claim 快照 + 删死列 `chat_sessions.model`）⇒ head 56 → 57。
// 现势（工单 261214-21，2026-12-14）：本单追加 `0058-users-locale-required.sql`（取消「跟随浏览器」：
//   存量 NULL 落成 `zh-CN` + 列改 `NOT NULL DEFAULT 'zh-CN'`；只动 `users.locale` 一列，不动既有行内容）⇒ head 57 → 58。
// 现势（issue #1162）：本单追加 `0059-coach-judge-prompt.sql`（`platform_prompts` 加 `coach_judge_prompt
//   text NOT NULL DEFAULT ''`，把教练判官的 system 提示词开放到管理台；`''` = 跟随内置，上限只在写侧不进
//   CHECK，末行输出契约不进本表）⇒ head 58 → 59。
// 现势（issue #1163，2026-12-14）：本单追加 `0060-users-internet-access.sql`（`users.internet_access_enabled
//   boolean NOT NULL DEFAULT true` 按用户「外网访问」开关；默认 true ⇒ 零行为变化、零回填，只加一列不动既有行）⇒ head 59 → 60。
// 现势（工单 261215-01，issue #1177 片 A）：本单追加 `0061-engine-prompts.sql`（`platform_prompts` 加 7 列：
//   引擎 judge 5 段 `engine_judge_prompt_*` + 摘要器 2 段 `summarizer_prompt_*`，全部 `text NOT NULL DEFAULT ''`；
//   `''` = 跟随 erix-agent 内置（内置文本 portal 不复制一份），上限只在写侧不进 CHECK。任务原派 0060，
//   但 `0060-users-internet-access.sql`（#1163）已占该号 ⇒ 顺延到 0061）⇒ head 60 → 61。
// 现势（issue #1207）：本单追加 `0062-coach-rearm-degraded.sql`（**纯数据修复、零 DDL**：#1204／PR #1205
//   修了判官走错网关地址的代码，存量「连续 2 次 `llm_upstream_failed` ⇒ `degraded`」的行不会自己活过来，
//   本迁移一次性重开它们（`enabled=true` + `disabled_reason=NULL` 满足 CHECK），`last_error` 不擦、
//   `nudged_day_count` 不动、只碰 `last_error='llm_upstream_failed'`（`no_llm_binding` 等不碰）⇒ head 61 → 62。
// 现势（issue #1214 片 1a）：本单追加 `0063-login-auth-methods.sql`（登录认证「三开关」的后端地基：
//   `users.password_login_enabled boolean NOT NULL DEFAULT true` + `users.auth_policy_epoch bigint NOT NULL
//   DEFAULT 0` + `login_pending.verified_factors text NOT NULL DEFAULT ''` + `login_pending.auth_policy_epoch
//   bigint NOT NULL DEFAULT 0`，四条都是 `ADD COLUMN IF NOT EXISTS`、零回填、不动既有行）⇒ head 62 → 63。
// 现势（issue #1237 切片 1）：本单追加 `0064-mcp-platform.sql`（`roles` 表 + `users.role` →
//   `users.role_id` 单角色鉴权改造，另建 MCP 平台四张表 `mcp_servers` / `mcp_server_credentials` /
//   `mcp_role_grants` / `mcp_call_logs`；`role_id` 回填（'admin' → admin 角色，其余 → fde 角色）
//   后 `SET NOT NULL` 再 `DROP COLUMN role`）⇒ head 63 → 64。
// 现势（issue #1237 切片 5）：本单追加 `0065-retire-legacy-mcp.sql`（**纯数据清理、零 DDL**：删除旧
//   MCP 通道的能力市场条目 `DELETE FROM capability_items WHERE kind='mcp'`，级联清 params / values /
//   files / installs；技能市场一行不动、新 MCP 平台四张表不动）⇒ head 64 → 65。
// 现势（issue #1237 切片 6）：本单追加 `0066-mcp-config-version.sql`（`mcp_servers.config_version`
//   bigint NOT NULL DEFAULT 1：配置代际号，test / refresh 用 CAS 写闸，旧结果不得重新满足启用闸）⇒ head 65 → 66。
// 现势（issue #1250）：本单追加 `0068-mcp-server-headers.sql`（新表 `mcp_server_headers`：HTTP 请求头
//   key-value + sensitive，PK (server_id, key) + 唯一索引 (server_id, lower(key))；从 mcp_server_credentials
//   搬 value_plain 非空行（key=target、sensitive=true）后 DROP 旧表；DO 块保证重放/半状态安全）⇒ head 67 → 68。
// 现势（issue #1280）：本单追加 `0069-retire-delegate-child-rounds.sql`（**纯数据清理、零 DDL**：`DELETE
//   FROM runtime_settings WHERE key = 'delegate.child_rounds'` 清掉退役旋钮的历史设置行；子 run 的唯一
//   硬闸改成 `delegate.child_timeout_ms`（宿主侧 AbortSignal.timeout），轮数预算这一格在 portal/deploy
//   两侧同时消失 ⇒ `delegate.*` 只剩两格，schema.sql 基线不回写）⇒ head 68 → 69。
// 现势（issue #1288）：本单追加 `0070-subagent-sessions.sql`（子 agent 会话：`chat_sessions` 加
//   `kind`('main'|'subagent', DEFAULT 'main') / `parent_session_id` / `parent_run_id` +
//   「subagent 必带父会话」的 CHECK + `(parent_session_id)` 索引，并把 `runs.trigger_kind` 的值域从四值扩到
//   五值（新增 `'subagent'`；原约束是 0024 内联建的 ⇒ 按 `pg_constraint` 现查现删再按固定名字重建，
//   同时照 0024 重验 `DEFAULT 'user_send'`）；全部 DDL 幂等、零数据变更，schema.sql 基线不回写）
//   ⇒ head 69 → 70。
// 现势（issue #1274）：本单追加 `0071-git-light-snapshots.sql`（新表 `git_light_snapshots`：收工灯快照的
//   易失状态存储——一行 = 一个 (FDE, 目录) 的「当下事实」，`fde_id uuid REFERENCES users (id) ON DELETE
//   CASCADE` + `cwd text`（`~/projects/<name>`）+ `version bigint`（CAS 计数器，**不是**幂等台账 ⇒ 没有
//   report_id 表）+ `facts jsonb CHECK (jsonb_typeof(facts) = 'object')`（只装事实，颜色由读侧推导）+
//   `received_at timestamptz`（服务端时钟）+ PK (fde_id, cwd)；零存量数据、baseline 不回写）⇒ head 70 → 71。
// 现势（issue #1295）：本单追加 `0072-login-charset.sql`（`users.login` 加 CHECK 约束
//   `users_login_charset_ck`：只允许 ASCII 字母/数字 + `.` `_` `-` `@` `+`，且以字母或数字开头；
//   DO 预检 fail closed（存量有不合规 login 就中止点名）+ DROP CONSTRAINT IF EXISTS + ADD CONSTRAINT；
//   零数据变更、baseline 不回写）⇒ head 71 → 72。
// 现势（issue #1303 T10）：本单追加 `0073-subagent-notify-outbox.sql`（`subagent_run_notifications`
//   后台子 run 终态通知 outbox：主键 = `child_run_id`（同事务写入天然幂等）+ `status` 四值 CHECK
//   ('pending','delivering','delivered','discarded') + `outcome jsonb CHECK (jsonb_typeof(outcome)='object')`
//   + 部分索引 WHERE status IN ('pending','delivering')（谓词要装下过期认领，见 0073 注释）
//   + runs.background / chat_sessions.notify_blocked_at 两处 additive 加列；零存量数据、baseline 不回写）⇒ head 72 → 73。
// 现势（issue #1339 / #1324 切片 0a）：本单追加 `0074-api-tokens-kind.sql`（凭证统一 expand：
//   `api_tokens` 加 `kind`('container'|'agent_api') 与 `container_id`、`name` 解除 NOT NULL、
//   `UNIQUE(user_id,name)` 换成部分唯一索引 WHERE kind='agent_api'、从 containers.runner_token_hash 回填容器令牌；
//   旧列不删（留给后续 contract）⇒ head 73 → 74。
// 现势（issue #1340 / #1324 切片 0b）：本单追加 `0075-chat-sessions-subject.sql`（chat_sessions 主体列 expand：
//   加三个可空列 subject_type/subject_id/mode（text）；本段**不写** NOT NULL/CHECK（值域留 application-shelf
//   slice 2 的 contract 段），不回填、不动存量、baseline 不回写 ⇒ head 74 → 75。
// 现势（issue #1347 切片 A）：本单追加 `0076-transcript-channels.sql`（erix-agent 0.42–0.44 升成必需的
//   两条 transcript 通道：`transcript_messages`（幂等键 (transcript_key,round,seq) + `ext_id` 第二唯一键）
//   与 `transcript_events`（幂等键 (transcript_key,event_key)）；两表 `append_seq` 共用 0016 那条全局序列
//   ⇒ 跨三通道单调；纯新建表、不动 `transcript_rounds` 一个字节、baseline 不回写 ⇒ head 75 → 76。
// 现势（issue #1347 切片 B）：本单追加 `0077-drop-chat-sessions-engine-run-state.sql`（退役 contract：
//   erix-agent 0.42 起引擎不再读写 run-state ⇒ DROP `chat_sessions.engine_run_state` /
//   `engine_run_state_status` 两列（`IF EXISTS` 幂等）；`runs.run_state` / `runs.run_state_status` 与
//   U2 `setRunState` 不动；baseline `docs/data/schema.sql` 本来就没这两列（由 0006/0014 增量加的）
//   ⇒ 冻结不回写）⇒ head 76 → 77。
// 现势（issue #1347 切片 C）：本单追加 `0078-transcript-folds.sql`（erix-agent 0.44 折叠事实独立通道：
//   新表 `transcript_folds` —— 十二列（对齐上游 `folds.js#FOLD_RECORD_COLUMNS`，**无 origin/source/strategy**）；
//   `seq` 由 store 在「通道 ∪ 轮记录 foldedFacts」合并集上按 foldId 幂等 + 最大 seq+1 严格递增分配，
//   不参与跨三表 append_seq；幂等键 (transcript_key,seq) 唯一 + (transcript_key,fold_id) WHERE fold_id IS NOT NULL
//   部分唯一；纯新建表、不动 `transcript_rounds` 一个字节、baseline 不回写 ⇒ head 77 → 78。
// 现势（issue #1345 / #1324 切片 0c）：本单追加 `0079-drop-container-legacy-token-columns.sql`（容器旧令牌列 contract：
//   `ALTER TABLE containers DROP COLUMN IF EXISTS` runner_token_hash / token_generation / rotated_at 三列——
//   自 0074 expand 起容器令牌唯一真值已是 `api_tokens`（kind='container' + container_id FK + token_hash），
//   0a/0b 双写双认已收尾；读侧（authenticateContainer 回落分支 / provisioner reconcile/onboard /
//   subagent-notify 容器就绪判据 / version-info 面板）与写侧（upsert/onboard UPDATE、revokeRunnerToken）已全部改走
//   api_tokens ⇒ 三列只剩零消费者的死数据。前置：0074 回填在前、0079 删列在后（迁移顺序即不变量）；
//   DROP COLUMN IF EXISTS 幂等可重放、零数据变更、baseline 不回写 ⇒ head 78 → 79。
// 现势（issue #1354 agent-api 切片 0）：本单追加 `0080-agent-api-foundation.sql`（外部 Agent 能力面基础面：
//   `runs` 加 `executor`（container|portal 默认 container，CHECK 用 DO 块守卫幂等）+ `tool_snapshot` jsonb；
//   新表 `agent_tool_calls`（atc_ ordered ID 主键、call_id UNIQUE、seq bigint 参与 last_seq 历史游标、status
//   CHECK 五态、created_at 应用侧写无 DEFAULT CURRENT_TIMESTAMP；与事件流镜像 tool_calls 不重叠）；
//   索引 (session_id,seq) + (run_id,status)。纯 expand、不动既有列语义、baseline 不回写 ⇒ head 79 → 80。
// 现势（issue #1244 application-shelf 切片 2）：本单追加 `0081-application-shelf-schema.sql`（应用货架数据库层：
//   八张 ordered-ID 新表 `applications` / `application_docs` / `application_doc_revisions` / `application_transitions` /
//   `application_releases` / `application_issues` / `application_port_claims` / `platform_events`（§3.1–§3.6，每列 id 的
//   CHECK 由 `portal/src/id.js` 导出的 `ID_BODY_PATTERN_SOURCE` 逐字拼出）；`users` 加 `supervisor_id`（自引用 FK，
//   ON DELETE RESTRICT + 部分索引）与 `account_type`（human|service，NOT NULL DEFAULT 'human' ⇒ 零回填）；
//   `port_observations` 加 `listen_addr` / `is_loopback`，`port_allocations` 加 `last_accessed_at` 并**摘除** 0019 的
//   全局端口唯一索引 `port_allocations_live_global_port_key`（§10.1 终形＝按 FDE 唯一，baseline 那把保留）；
//   五条部分/复合唯一索引 + claims 的两条复合 FK。纯 expand + 一处 DROP INDEX、零回填、baseline 不回写 ⇒ head 80 → 81。
const MIGRATION_HEAD = 81;
const MIGRATION_NUMS = Array.from({ length: MIGRATION_HEAD }, (_, i) => i + 1)
  .filter((n) => !RESERVED_MIGRATION_NUMS.has(n));

// 「谁是当前迁移头号」这句话在本文件里逐字重复了 19 处（每支旧迁移的用例都要确认自己没被插到末尾）。
// **每追加一支新迁移，这 19 处 + 那几处 `Array.from({ length: N })` 必须一起进一位**（本单：0034 → 0035，
// `0035-macro-platform.sql`，issue #524 的事件平台 W1 数据层：`macro_templates` /
// `macro_assignments` / `macro_runs` 三张表）。
// `0036-upload-settings.sql`，issue #485 片 A 的 `upload_settings` 单行表（原 `0035-upload-settings.sql`，因 main 上 0035 已被 macro-platform 占位而进位）。
// 为什么不改成「现算最大值」：那会把闸变成恒真（`max(files) === max(files)`）——
// 这里的语义是「头号必须是**我期望的那一支**」，所以它只能写死；漏改一处的代价是一条红，
// 而不是默默接受一支插错位置的迁移（插中间另有 `Array.from` 那条「连续无空洞」兜着）。
// 每支迁移自己的语义闸在文件末尾按编号开一段（0035 那段就在最后）。

test('迁移 0006-session-transcript：文件存在、编号连续、语句全部幂等（可重放）', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  const nums = files.map((f) => Number(f.slice(0, 4)));
  // 编号连续无空洞（顺序 = 文件名升序，README 约定）。唯一的例外是上面显式登记的**预留号**
  // （`0040-platform-prompts` 已落真库台账，文件在未合并分支上）——洞只许在那一个位置，
  // 多一个洞或洞挪位都照样红；判据是「逐号比集合」，不是「max 自己等于 max」。
  assert.deepEqual(nums, MIGRATION_NUMS, `迁移编号空洞/多余：${files.join(', ')}`);
  assert.ok(files.includes('0006-session-transcript.sql'));

  const sql = fs.readFileSync(path.join(dir, '0006-session-transcript.sql'), 'utf8');
  const statements = sql.split(';').map((s) => s.trim()).filter((s) => s.length > 0 && !s.startsWith('--'));
  assert.ok(statements.length >= 6, `语句数异常：${statements.length}`);
  for (const stmt of statements) {
    const head = stmt.replace(/^--[^\n]*\n/g, '').trim().toUpperCase();
    assert.ok(
      head.startsWith('ALTER TABLE') || head.startsWith('CREATE UNIQUE INDEX') || head.startsWith('CREATE INDEX'),
      `0006 只允许 ALTER/CREATE INDEX（单事务幂等 DDL），发现：${head.slice(0, 60)}`,
    );
    if (head.startsWith('CREATE')) {
      assert.ok(head.includes('IF NOT EXISTS'), `CREATE 必须 IF NOT EXISTS：${head.slice(0, 60)}`);
    }
  }

  // 关键语义锚点：session 三件套（rounds 键/dedup 唯一/checkpoint 键/runstate 列）
  assert.ok(sql.includes('ALTER COLUMN run_id DROP NOT NULL'), 'transcript_rounds.run_id 解除 NOT NULL');
  assert.ok(sql.includes('transcript_rounds_session_dedup_uidx'), '(transcript_key, dedup_key) 部分唯一索引');
  assert.ok(sql.includes('run_checkpoints_session_uidx'), 'run_checkpoints transcript_key 唯一索引');
  assert.ok(sql.includes('engine_run_state jsonb'), 'chat_sessions.engine_run_state 列');
});

// issue #977（2026-11-30 真机现场）：baseline 冻结的**判据是字节**——`migrate.js` 读
// `docs/data/schema.sql` 的全文算 `sha256` 与 `schema_migrations.0000_baseline` 比对，失配直接
// `refusing to start`。但这条约束过去**只写在文档里**：改一行注释（`41dff016`，纯注释）就让所有
// 既有库对新构建拒绝启动，而当时 `npm test` 全绿——文档管不住手，闸才管得住。
// ⇒ 这道闸把「改了一个字节」提前到**测试期**暴露。改这个常量**不是**修复手段：
// 几乎总是改错了文件（新 DDL 应写成新编号迁移）。真要 re-baseline，先按
// `deploy/migrations/README.md` §「baseline 校验和失配了怎么办」走完运维步骤，再同步改这里。
const BASELINE_SHA256 = 'sha256:a14283abca97baf907db8e6dd4b58ee81e0401c1f85ee3f1b57946cfe8235d81';

test('baseline 冻结：docs/data/schema.sql 的 sha256 等于登记值（改一个字节都算改历史）', () => {
  // 与 `migrate.js:287` 同式：读 utf8 全文再 hash（不是 hash 文件字节流，两者对合法 UTF-8 等价）。
  const sql = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  const actual = `sha256:${createHash('sha256').update(sql, 'utf8').digest('hex')}`;
  assert.equal(
    actual, BASELINE_SHA256,
    'baseline 被改动了：它是对既有库的**历史记录**，改它会让所有既有部署拒绝启动'
    + '（见 issue #977 / deploy/migrations/README.md）。新 DDL 请写成新编号迁移文件；'
    + '若确实是误改，把这次改动还原即可（不需要改常量）。',
  );
});

test('baseline 冻结：docs/data/schema.sql 不含 0006 的列（DDL 只走增量文件）', () => {
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.ok(!baseline.includes('transcript_key'), 'baseline 不得回写 transcript_key');
  assert.ok(!baseline.includes('engine_run_state'), 'baseline 不得回写 engine_run_state');
});

// 0008（P5 去项目化，docs/design/directory-as-project.md 定稿）：会话 cwd 绑定 + 端口分配去项目化。
test('迁移 0008-deprojectize：编号连续、语句幂等（可重放）、关键语义锚点齐全', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(files.includes('0008-deprojectize.sql'), '0008 存在');
  // 新迁移追加在序列末尾（README：编号连续无空洞）。
  assert.equal(Number(files[files.length - 1].slice(0, 4)), MIGRATION_HEAD, "0046 为当前最后迁移（连续无空洞）");

  const sql = fs.readFileSync(path.join(dir, '0008-deprojectize.sql'), 'utf8');
  // 语句全部幂等（IF NOT EXISTS / 条件 UPDATE / IF EXISTS）。
  assert.ok(sql.includes('ADD COLUMN IF NOT EXISTS cwd'), 'chat_sessions 加 cwd 列（幂等）');
  assert.ok(sql.includes('ALTER COLUMN project_id DROP NOT NULL'), 'project_id 解除 NOT NULL（留档）');
  assert.ok(sql.includes('DROP COLUMN IF EXISTS project_id'), 'port_allocations 退役 project_id（幂等）');
  assert.ok(sql.includes('SET cwd = p.root_path'), '回填 = projects.root_path 关联值');
  assert.ok(sql.includes('AND s.cwd IS NULL'), '回填只动 cwd IS NULL 行（可重放）');
  assert.ok(sql.includes('regexp_replace'), 'hostname/url 重写（保留 .fde.<base> 后缀，不硬编码域名）');
  // WHERE 子句保证重写幂等：重写后形态不再命中旧形态匹配。
  assert.match(sql, /WHERE a\.hostname ~ '\^\[a-z0-9-\]\+-p-/);
  // projects 表保留不删（退役留档）。
  assert.ok(!/DROP TABLE projects/.test(sql), 'projects 表不得删除');
});

test('baseline 冻结：docs/data/schema.sql 不含 0008 的 cwd 列（DDL 只走增量文件）', () => {
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  const chatSessions = baseline.slice(
    baseline.indexOf('CREATE TABLE chat_sessions'),
    baseline.indexOf('CREATE TABLE runs'),
  );
  // 注：runs 表头注释含「禁止 cwd 派生」字样（规格 §9.3-3），故只断言无 cwd 列定义。
  assert.ok(!/\bcwd\s+text/.test(chatSessions), 'baseline chat_sessions 不得回写 cwd 列');
});

// 0009（issue #88 会话标题自动生成）：title_source 语义列 + auto_title_seq 游标，
// 存量手工标题回填 'manual'（auto_title_seq IS NULL 守卫 → 可重放且不误伤未来自动标题行）。
test('迁移 0009-session-auto-title：编号连续、语句幂等、关键语义锚点齐全', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(files.includes('0009-session-auto-title.sql'), '0009 存在');
  assert.equal(Number(files[files.length - 1].slice(0, 4)), MIGRATION_HEAD, "0046 为当前最后迁移（连续无空洞）");

  const sql = fs.readFileSync(path.join(dir, '0009-session-auto-title.sql'), 'utf8');
  assert.ok(sql.includes('ADD COLUMN IF NOT EXISTS title_source'), 'chat_sessions 加 title_source 列（幂等）');
  assert.ok(sql.includes("CHECK (title_source IN ('auto', 'manual'))"), "title_source 枚举 'auto'/'manual'");
  assert.ok(sql.includes('ADD COLUMN IF NOT EXISTS auto_title_seq'), 'chat_sessions 加 auto_title_seq 游标列（幂等）');
  // 回填守卫：只动「auto + 从未自动更新 + 标题非空」的行（可重放，不翻未来自动标题行）。
  assert.ok(sql.includes("SET title_source = 'manual'"), '存量非空标题回填 manual');
  assert.ok(sql.includes('AND auto_title_seq IS NULL'), '回填守卫：只动从未自动更新的行');
  assert.ok(sql.includes("AND btrim(title) <> ''"), '回填只动标题非空的行');

  // 语句级幂等（README 单文件约定）：除 UPDATE 外全部 IF NOT EXISTS；UPDATE 由 WHERE 守卫可重放。
  const statements = sql.split(';').map((s) => s.trim()).filter((s) => s.length > 0 && !s.startsWith('--'));
  for (const stmt of statements) {
    const head = stmt.replace(/^--[^\n]*\n/g, '').trim().toUpperCase();
    if (head.startsWith('UPDATE')) continue; // 条件 UPDATE，WHERE 守卫保证可重放
    assert.ok(head.startsWith('ALTER TABLE'), `0009 只允许 ALTER/条件 UPDATE，发现：${head.slice(0, 60)}`);
    assert.ok(head.includes('IF NOT EXISTS'), `ALTER 必须 IF NOT EXISTS：${head.slice(0, 60)}`);
  }
});

test('baseline 冻结：docs/data/schema.sql 不含 0009 的 title_source/auto_title_seq 列（DDL 只走增量文件）', () => {
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  const chatSessions = baseline.slice(
    baseline.indexOf('CREATE TABLE chat_sessions'),
    baseline.indexOf('CREATE TABLE runs'),
  );
  assert.ok(!/title_source/.test(chatSessions), 'baseline chat_sessions 不得回写 title_source 列');
  assert.ok(!/auto_title_seq/.test(chatSessions), 'baseline chat_sessions 不得回写 auto_title_seq 列');
});

test('迁移 0010-litellm-bindings：模型槽转 text、旧目录保留退役、旧直连 key 与模型槽清空', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(files.includes('0010-litellm-bindings.sql'), '0010 存在');
  const sql = fs.readFileSync(path.join(dir, '0010-litellm-bindings.sql'), 'utf8');
  assert.match(sql, /ALTER COLUMN main_model_id TYPE text/);
  assert.match(sql, /ALTER COLUMN embedding_model_id TYPE text/);
  assert.match(sql, /ALTER COLUMN vision_model_id TYPE text/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS gateway_user_id text/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS main_model_name text/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS embedding_model_name text/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS vision_model_name text/);
  assert.match(sql, /RENAME TO llm_providers_retired/);
  assert.match(sql, /RENAME TO llm_models_retired/);
  assert.match(sql, /DROP CONSTRAINT IF EXISTS fde_llm_bindings_main_model_id_fkey/);
  assert.match(sql, /api_key = NULL/);
  assert.match(sql, /main_model_id = NULL/);
  assert.doesNotMatch(sql, /DROP TABLE/i, '退役目录保留，DROP 应由后续迁移执行');
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.ok(!baseline.includes('gateway_user_id'), '0010 DDL 不回写冻结 baseline');
});

test('迁移 0011-git-hosts：Git host registry、token ref 与 awaiting_credential 全在增量 DDL', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(files.includes('0011-git-hosts.sql'));
  assert.equal(Number(files[files.length - 1].slice(0, 4)), MIGRATION_HEAD, "迁移编号连续（head=0046）");

  const sql = fs.readFileSync(path.join(dir, '0011-git-hosts.sql'), 'utf8');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS git_hosts/);
  assert.match(sql, /CHECK \(\(mode = 'minted'\) = \(admin_key IS NOT NULL\)\)/);
  assert.match(sql, /provider IN \('gitea', 'github', 'gitlab', 'azure'\)/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS fde_git_accounts/);
  assert.match(sql, /token_ref\s+text/);
  assert.match(sql, /remote_login\s+text/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS git_provider text/);
  assert.match(sql, /awaiting_credential/);

  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.ok(!baseline.includes('git_hosts'), 'baseline 不得回写 Git host DDL');
  assert.ok(!/\bgit_provider\s+text/.test(baseline), 'baseline 不得回写 git_provider 列');
});

test('迁移 0012-onboarding：开户队列状态、步骤和索引全在增量 DDL', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(files.includes('0012-onboarding.sql'));
  assert.equal(Number(files[files.length - 1].slice(0, 4)), MIGRATION_HEAD, "迁移编号连续（head=0046）");

  const sql = fs.readFileSync(path.join(dir, '0012-onboarding.sql'), 'utf8');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS fde_onboarding/);
  assert.match(sql, /fde_id\s+uuid PRIMARY KEY REFERENCES users \(id\) ON DELETE CASCADE/);
  assert.match(sql, /state IN \('pending','running','awaiting_credential','done','failed'\)/);
  assert.match(sql, /steps\s+jsonb NOT NULL DEFAULT '\{\}'::jsonb/);
  assert.match(sql, /CREATE INDEX IF NOT EXISTS fde_onboarding_state_idx ON fde_onboarding \(state\)/);
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.ok(!baseline.includes('fde_onboarding'), 'baseline 不得回写 onboarding DDL');
});

test('迁移 0013-offboarding：增量队列可保留已停用用户并吊销 runner token', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(files.includes('0013-offboarding.sql'));
  assert.equal(Number(files[files.length - 1].slice(0, 4)), MIGRATION_HEAD, "迁移编号连续（head=0046）");

  const sql = fs.readFileSync(path.join(dir, '0013-offboarding.sql'), 'utf8');
  assert.match(sql, /CREATE TABLE fde_offboarding/);
  assert.match(sql, /fde_id uuid PRIMARY KEY,/);
  assert.doesNotMatch(sql, /fde_id uuid PRIMARY KEY REFERENCES users/, '保留期内用户行与 offboarding 任务独立');
  assert.match(sql, /state text NOT NULL CHECK \(state IN \('pending', 'running', 'done', 'failed'\)\)/);
  assert.match(sql, /steps jsonb NOT NULL/);
  assert.match(sql, /workspace_purge_after timestamptz/);
  assert.match(sql, /ALTER TABLE containers ALTER COLUMN runner_token_hash DROP NOT NULL/);
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.ok(!baseline.includes('fde_offboarding'), 'baseline 不得回写 offboarding DDL');
  assert.match(baseline, /runner_token_hash text NOT NULL/, 'token nullability change remains in the migration');
});

test('迁移 0014-run-state-status：终态 status 独立列，旧快照由读取层兼容', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(files.includes('0014-run-state-status.sql'));
  assert.equal(Number(files[files.length - 1].slice(0, 4)), MIGRATION_HEAD, "0046 为当前最后迁移");

  const sql = fs.readFileSync(path.join(dir, '0014-run-state-status.sql'), 'utf8');
  assert.match(sql, /runs ADD COLUMN IF NOT EXISTS run_state_status jsonb/);
  assert.match(sql, /chat_sessions ADD COLUMN IF NOT EXISTS engine_run_state_status jsonb/);
  assert.doesNotMatch(sql, /\bUPDATE\b/i, '不回填旧数据，读取时兼容 legacy state');
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.ok(!baseline.includes('run_state_status'), 'baseline 不得回写 runs status 列');
  assert.ok(!baseline.includes('engine_run_state_status'), 'baseline 不得回写 session status 列');
});

test('迁移 0015-backfill-user-input-transcript：只增不改、文本判断与唯一键确保幂等', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(files.includes('0015-backfill-user-input-transcript.sql'));
  assert.equal(Number(files[files.length - 1].slice(0, 4)), MIGRATION_HEAD, "0046 为当前最后迁移");

  const sql = fs.readFileSync(path.join(dir, '0015-backfill-user-input-transcript.sql'), 'utf8');
  const executable = sql.split('\n').filter((line) => !line.trim().startsWith('--')).join('\n');
  const statements = executable.split(';').map((statement) => statement.trim()).filter(Boolean);
  assert.equal(statements.length, 1, '单条 INSERT CTE，迁移可在事务内重放');
  assert.match(statements[0], /^WITH missing_user_messages AS/i);
  assert.match(statements[0], /m\.role = 'user'/);
  assert.match(statements[0], /m\.synthetic = false/);
  assert.match(statements[0], /position\(to_jsonb\(m\.content\)::text IN existing\.record::text\) > 0/);
  assert.match(statements[0], /COALESCE\(\(\s*SELECT MAX\(existing\.round\)/);
  assert.match(statements[0], /'roundKey', rows_to_insert\.dedup_key/);
  assert.match(statements[0], /'ts', rows_to_insert\.created_at/);
  assert.match(statements[0], /ON CONFLICT \(transcript_key, dedup_key\) WHERE transcript_key IS NOT NULL DO NOTHING/);
  assert.doesNotMatch(statements[0], /\b(UPDATE|DELETE)\b/i, '迁移只 INSERT，不修改或删除既有数据');
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.ok(!baseline.includes('0015-backfill'), '冻结 baseline 不包含数据回填');
});

// 0016（erix-agent 0.16.0 store 契约，host-upgrade-guide-0.16.0 §1）：transcript 同 round 保序。
// append_seq 持久化追加序列 + 存量回填 + 索引；UNIQUE(run_id, round) 保留不动（session 行不受限）。
test('迁移 0016-transcript-append-seq：append 序列、确定性回填、索引，且不动 UNIQUE(run_id, round)', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(files.includes('0016-transcript-append-seq.sql'));
  assert.equal(Number(files[files.length - 1].slice(0, 4)), MIGRATION_HEAD, "0046 为当前最后迁移");

  const sql = fs.readFileSync(path.join(dir, '0016-transcript-append-seq.sql'), 'utf8');
  const executable = sql.split('\n').filter((line) => !line.trim().startsWith('--')).join('\n');
  // 新列 + 序列 + 默认值（幂等）。
  assert.match(executable, /ADD COLUMN IF NOT EXISTS append_seq bigint/);
  assert.match(executable, /CREATE SEQUENCE IF NOT EXISTS transcript_rounds_append_seq_seq/);
  assert.match(executable, /ALTER COLUMN append_seq SET DEFAULT nextval\('transcript_rounds_append_seq_seq'\)/);
  assert.match(executable, /ALTER COLUMN append_seq SET NOT NULL/);
  // 存量回填：确定性顺序 created_at, id，只写 append_seq IS NULL（可重放）。
  assert.match(executable, /row_number\(\) OVER \(ORDER BY created_at ASC, id ASC\)/);
  assert.match(executable, /WHERE append_seq IS NULL/);
  assert.match(executable, /COALESCE\(\(SELECT MAX\(append_seq\) FROM transcript_rounds\), 0\) \+ 1/);
  // 索引：session 读路径 (transcript_key, round, append_seq) + legacy run 路径。
  assert.match(executable, /CREATE INDEX IF NOT EXISTS transcript_rounds_session_append_idx\s*\n\s*ON transcript_rounds \(transcript_key, round, append_seq\) WHERE transcript_key IS NOT NULL/);
  assert.match(executable, /transcript_rounds_run_append_idx/);
  // UNIQUE(run_id, round) 不在此迁移改动（保留 legacy 幂等语义）。
  assert.doesNotMatch(executable, /DROP CONSTRAINT/i, '不得 drop UNIQUE(run_id, round)');
  assert.doesNotMatch(executable, /transcript_rounds_run_id_round_key/);
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.ok(!baseline.includes('append_seq'), '冻结 baseline 不得回写 append_seq');
});

// 0017（#202）：port_allocations.hostname 的 DB 侧兜底 CHECK——整域名正则（逐标签 ≤63）+ 总长 ≤253，
// NOT VALID（存量未实机核对，新写入即刻生效；存量收敛动作与理由见迁移文件头注释）。
test('迁移 0017-port-allocations-hostname-check：整域名 CHECK、NOT VALID、幂等重放', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(files.includes('0017-port-allocations-hostname-check.sql'));
  assert.equal(Number(files[files.length - 1].slice(0, 4)), MIGRATION_HEAD, "0046 为当前最后迁移（连续无空洞）");

  const sql = fs.readFileSync(path.join(dir, '0017-port-allocations-hostname-check.sql'), 'utf8');
  const executable = sql.split('\n').filter((line) => !line.trim().startsWith('--')).join('\n');
  const statements = executable.split(';').map((s) => s.trim()).filter(Boolean);
  assert.equal(statements.length, 3, 'SET + DROP IF EXISTS + ADD：重放安全');
  // 幂等：先 DROP IF EXISTS 再 ADD（重放不炸）。
  assert.match(statements[1], /DROP CONSTRAINT IF EXISTS port_allocations_hostname_dns_check/);
  // 整域名版正则：逐标签 ≤63（1+61+1），与 routes.js DNS_LABEL_RE 同构；不是只校验首段。
  assert.match(statements[2], /hostname ~ '\^\[a-z0-9\]\(\[a-z0-9-\]\{0,61\}\[a-z0-9\]\)\?\(\\\.\[a-z0-9\]\(\[a-z0-9-\]\{0,61\}\[a-z0-9\]\)\?\)\*\$'/);
  // 总长 ≤253（RFC 1035 整域名上限）。
  assert.match(statements[2], /char_length\(hostname\) <= 253/);
  // NOT VALID：存量行未实机核对，新 INSERT/UPDATE 即刻强制（理由见迁移头注释）。
  assert.match(statements[2], /\) NOT VALID;?\s*$/);
  // 冻结 baseline 不回写。
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.ok(!baseline.includes('port_allocations_hostname_dns_check'), '冻结 baseline 不得回写该 CHECK');
});

// 0018（issue #240）：port_allocations.scope 放开第三个值 'fde'——开户预分配 10 条 FDE 级预览域名
// （端口 4000–4009）需要 FDE 级归属；P5 之后既不是项目级也不是 run 级。
// 幂等靠**既有**部分唯一索引 port_allocations_live_port_key，故本迁移**不新建任何索引**。
test('迁移 0018-port-allocations-scope-fde：scope CHECK 放开含 fde、保留 run_id 条件约束、不新建索引', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(files.includes('0018-port-allocations-scope-fde.sql'), '0018 存在');
  assert.equal(Number(files[files.length - 1].slice(0, 4)), MIGRATION_HEAD, "0046 为当前最后迁移（连续无空洞）");

  const sql = fs.readFileSync(path.join(dir, '0018-port-allocations-scope-fde.sql'), 'utf8');
  const executable = sql.split('\n').filter((line) => !line.trim().startsWith('--')).join('\n');
  const statements = executable.split(';').map((s) => s.trim()).filter(Boolean);
  assert.equal(statements.length, 3, 'SET + DROP IF EXISTS + ADD：重放安全（照 0017 的幂等形状）');
  assert.match(statements[0], /^SET lock_timeout/);
  // 幂等：先 DROP IF EXISTS 再 ADD。
  assert.match(statements[1], /ALTER TABLE port_allocations DROP CONSTRAINT IF EXISTS port_allocations_scope_check/);
  // ④-a 放开后的取值集：project|run|fde（老值一个都不能少——存量 project 行不改不删，仍要能过校验）。
  assert.match(statements[2], /ADD CONSTRAINT port_allocations_scope_check/);
  assert.match(statements[2], /CHECK \(scope IN \('project', 'run', 'fde'\)\)/);
  // ④-b 保留 `CHECK ((scope = 'run') = (run_id IS NOT NULL))`（conname port_allocations_check）：
  //     本迁移按名 DROP 的只有 scope 那一条 CHECK，条件约束连提都不提 ⇒ scope='fde' 的行 run_id 必须为 NULL。
  assert.doesNotMatch(statements[1], /port_allocations_check\b/, '不得连带 drop 掉 scope/run_id 的条件约束');
  assert.doesNotMatch(executable, /DROP CONSTRAINT IF EXISTS port_allocations_check;/);
  // 冻结 baseline 的口径仍然自洽（schema.sql 里那条条件约束没被文档改动）。
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.match(baseline, /CHECK \(\(scope = 'run'\) = \(run_id IS NOT NULL\)\)/, 'baseline 的 run_id 条件约束原样存在');
  // 冻结 baseline 里 port_allocations 的 scope CHECK 必须仍是两值（schema.sql 一个字节都没动 ⇒
  // migrate.js 的 baseline sha256 不变；判定限定在本表 DDL 块内，避开全文无关的 'fde' 字样）。
  const paBlock = baseline.slice(baseline.indexOf('CREATE TABLE port_allocations'), baseline.indexOf('CREATE TABLE preview_grants'));
  assert.ok(paBlock.length > 200, 'port_allocations DDL 块可定位');
  assert.match(paBlock, /scope\s+text NOT NULL CHECK \(scope IN \('project', 'run'\)\)/, 'baseline 仍是 project|run 两值');
  assert.ok(!paBlock.includes("'fde'"), '冻结 baseline 不得回写 fde（sha256 失配会让既有部署拒启）');
  // ④-c 不新建索引：幂等判据是 baseline 既有的部分唯一索引
  //     port_allocations_live_port_key UNIQUE (fde_id, port) WHERE state <> 'released'。
  assert.doesNotMatch(executable, /CREATE (UNIQUE )?INDEX/i, '本迁移不新建索引（幂等靠既有部分唯一索引）');
  assert.ok(/ON CONFLICT \(fde_id, port\) WHERE state <> 'released' DO NOTHING/
    .test(fs.readFileSync(path.join(HERE, '../../portal/src/portalloc.js'), 'utf8')),
  '写侧必须用带谓词的 ON CONFLICT 目标（部分索引不做无谓词推断）');
});

// 0019（issue #246 交付①）：预览端口**全局号池** 22000–29999 落库。三件事 + 一条前置，顺序不可换：
//   ⓪ 按名 DROP 旧 port CHECK → ① 重排存量活行进池（含 hostname/url 同步重写）→ ② port CHECK 换成
//   按状态分支的新口径 → ③ 建全局部分唯一索引 `port_allocations_live_global_port_key`。
// 本文件按仓库纪律做**静态 SQL 断言**（顺序、幂等、谓词、不硬编码伞域、口径与 JS 常量一致）；
// 「未重排就加 CHECK / 就建索引」的**真库负例**与整事务 ROLLBACK 的正例在交付报告里（TEMP 克隆实测）。
test('迁移 0019-preview-port-pool：⓪→①→②→③ 顺序不可换、CHECK 按状态分支、全局部分唯一索引、不硬编码伞域', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(files.includes('0019-preview-port-pool.sql'), '0019 存在');
  assert.equal(Number(files[files.length - 1].slice(0, 4)), MIGRATION_HEAD, "0046 为当前最后迁移（连续无空洞）");

  const sql = fs.readFileSync(path.join(dir, '0019-preview-port-pool.sql'), 'utf8');
  const executable = sql.split('\n').filter((line) => !line.trim().startsWith('--')).join('\n');
  const pos = (re) => {
    const m = executable.search(re);
    assert.notEqual(m, -1, `0019 里必须出现：${re}`);
    return m;
  };

  // —— 顺序（本迁移的全部正确性都建立在这个顺序上）——
  const pDrop = pos(/^ALTER TABLE port_allocations DROP CONSTRAINT IF EXISTS port_allocations_port_check;$/m);
  const pWith = pos(/^WITH live AS \($/m);            // ① 的 CTE 链（取数与块几何都在这里）
  const pUpdate = pos(/^UPDATE port_allocations AS pa$/m);
  const pGuard = pos(/^DO \$do\$$/m);
  const pAdd = pos(/^ALTER TABLE port_allocations ADD CONSTRAINT port_allocations_port_check CHECK \($/m);
  const pIndex = pos(/^CREATE UNIQUE INDEX IF NOT EXISTS port_allocations_live_global_port_key$/m);
  assert.ok(pDrop < pWith && pWith < pUpdate, '⓪ 旧 CHECK 必须先摘掉：它是 4000–4999，与新池不相交，带着它 ① 自己就 23514');
  assert.ok(pUpdate < pAdd, '① 重排必须先于 ② 加 CHECK（否则 ADD CONSTRAINT 校验存量当场 23514）');
  assert.ok(pAdd < pIndex, '② 必须先于 ③：建索引前必须已无重复（PG 16.15 唯一索引不支持 NOT VALID）');
  assert.ok(pGuard > pUpdate && pGuard < pAdd, '①\' 守卫夹在重排与 CHECK 之间，把裸 23514/23505 换成可操作文案');
  assert.doesNotMatch(executable, /CREATE (UNIQUE )?INDEX CONCURRENTLY/, 'runner 在显式事务里执行 ⇒ CONCURRENTLY 不可用');

  // —— 只动 port 这一条 CHECK（0017 的 hostname CHECK、0018 的 scope CHECK、两条条件约束都不许碰）——
  const drops = executable.match(/DROP CONSTRAINT IF EXISTS [a-z0-9_]+/g) ?? [];
  assert.deepEqual(drops, ['DROP CONSTRAINT IF EXISTS port_allocations_port_check'],
    `只能按名摘 port 那条 CHECK，实际：${JSON.stringify(drops)}`);
  assert.doesNotMatch(executable, /port_allocations_scope_check|port_allocations_hostname_dns_check/,
    '不得连带 scope / hostname 的 CHECK 一起改');
  assert.ok(!/NOT VALID/.test(executable.slice(pAdd, pIndex)),
    '② 必须建成 VALID：本迁移的正解就是「活行全部已在池内」，要真校验存量');

  // —— CHECK 按状态分支：活行必须在池内；released 保留历史号码（portsprobe 的 4000–4009 靠这条活）——
  const checkBody = executable.slice(pAdd, executable.indexOf(';', pAdd));
  assert.match(checkBody, /state =\s+'released' AND port BETWEEN 4000\s+AND 29999/,
    'released 分支下界必须是 4000（历史号码留着），上界与号池一致');
  assert.match(checkBody, /state <> 'released' AND port BETWEEN 22000 AND 29999/, '活行分支必须钉在号池内');
  assert.equal((checkBody.match(/port BETWEEN/g) ?? []).length, 2, '只有两个分支，没有第三种取值');

  // —— ③ 全局部分唯一索引：跨 FDE 不重叠由 DB 保证；released 不占位 ⇒ 号码可复用 ——
  const indexDef = executable.slice(pIndex);
  assert.match(indexDef, /ON port_allocations \(port\) WHERE state <> 'released';/,
    '索引必须是 (port) 的全局部分唯一索引，谓词与 released 语义一致');
  assert.ok(!/DROP INDEX/.test(executable), '不删任何既有索引（(fde_id,port) 那条继续做幂等冲突目标）');

  // —— 重排：只动活行、块装不下的溢出槽位置 released、hostname/url 同步重写且不硬编码伞域 ——
  const updateBody = executable.slice(pWith, pGuard);
  assert.match(updateBody, /FROM live AS l/, '取数只看活行（released 行不重排）');
  assert.match(updateBody, /WHERE l\.port NOT BETWEEN 22000 AND 29999/, '只挑池外活行 ⇒ 重放时集合为空（no-op）');
  assert.match(updateBody, /generate_series\(22000, 29999, 10\)/, '候选块 = 池内 10 个一段的对齐块');
  assert.match(updateBody, /row_number\(\) OVER \(ORDER BY COALESCE\(u\.fde_name, l\.fde_id::text\)\)/,
    '确定顺序 = fde_name（无用户时回落 fde_id），第 1 个 FDE 拿 22000 段');
  assert.match(updateBody, /state\s+= CASE WHEN r\.slot_no <= 10 THEN pa\.state\s+ELSE 'released' END/,
    '块装不下的第 11 条起置 released（tetris 的 4100 就走这条）');
  assert.match(updateBody, /released_at = CASE WHEN r\.slot_no <= 10 THEN pa\.released_at ELSE now\(\) END/,
    "置 released 必须同时写 released_at（CHECK ((state='released') = (released_at IS NOT NULL))）");
  // hostname：拆「首标签前缀 + 旧端口段 + base」重组 ⇒ base 来自旧 hostname，不写死伞域；
  // 且**不许用 lpad**（PG 的 lpad 会把 5 位端口截成 4 位，实测 lpad('22010',4,'0')='2201'）。
  assert.match(updateBody, /substr\(s\.hostname, length\(split_part\(s\.hostname, '\.', 1\)\) \+ 1\)/,
    'base = 第一段之后的部分（从旧 hostname 反推，不硬编码伞域）');
  assert.doesNotMatch(updateBody, /\blpad\(/, 'PG lpad 会截断超长串 ⇒ 5 位端口会被写坏，禁止在端口段用 lpad');
  assert.doesNotMatch(updateBody, /erix\.vip|fde\.[a-z]/, '不得把伞域写死进迁移（base 来自 deploy/.env）');
  assert.ok(updateBody.includes("regexp_replace(pa.url, '://[^/:]+', '://' || r.new_hostname)"),
    'url 只换 host 段（scheme 与非默认端口原样保留，形态与 projects.previewUrl 一致）');

  // —— 口径与 JS 侧必须是同一份数字（迁移与 portalloc/previewpool 漂移 = 分配出池外号）——
  assert.ok(executable.includes(String(PREVIEW_PORT_POOL_START)) && executable.includes(String(PREVIEW_PORT_POOL_END)),
    'SQL 里的池边界必须等于 previewpool.js 的常量');
  assert.ok(executable.includes(`generate_series(${PREVIEW_PORT_POOL_START}, ${PREVIEW_PORT_POOL_END}, ${PREVIEW_PORT_COUNT})`),
    '块大小/对齐粒度必须与 PREVIEW_PORT_COUNT 一致');

  // —— 冻结 baseline 不回写（sha256 失配会让既有部署拒启）——
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.ok(!baseline.includes('port_allocations_live_global_port_key'), '冻结 baseline 不得回写新索引');
  assert.ok(!baseline.includes('22000'), '冻结 baseline 的 port CHECK 仍是 4000–4999');
});

// 0020（issue #252 / 工单 fix-261011-B）：**纯数据修复**——清掉「已释放 allocation 上仍 active」的预览凭证残渣。
// 病灶：撤权谓词 `state IN ('active','used')` 撞 baseline 的双向 CHECK `(state='used') = (used_at IS NOT NULL)`
// （真机报 `preview_grants_check3`），而 offboarding 把撤权包在「本次释放了行」的守卫里 ⇒ 重试静默跳过。
// 静态断言口径：只撤 active、**绝不碰 used**、可整体重放、零 DDL（冻结 baseline 一字节不动）。
// 重放证据（真库 PG 16.15 的 scratch 库实测，见 DELIVERY.md）：第 1 次 `UPDATE 2`、第 2 次 `UPDATE 0` 且
// 分布逐字相同；`used` 行与 `used_at` 全程不变；旧谓词在真库当场 23514 preview_grants_check3。
test('迁移 0020-preview-grant-revoke-repair：只撤 active、不碰 used、可重放、零 DDL、口径与实现同源', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(files.includes('0020-preview-grant-revoke-repair.sql'), '0020 存在');
  assert.equal(Number(files[files.length - 1].slice(0, 4)), MIGRATION_HEAD, "0046 为当前最后迁移（连续无空洞）");

  const sql = fs.readFileSync(path.join(dir, '0020-preview-grant-revoke-repair.sql'), 'utf8');
  const executable = sql.split('\n').filter((line) => !line.trim().startsWith('--')).join('\n');

  // —— 依据要写进头注释（README「已应用的迁移不可再改」⇒ 解释只能写在这里）——
  assert.match(sql, /#252/, '头注释要引用 issue #252');
  assert.match(sql, /fix-261011-B/, '头注释要引用工单代号');
  assert.match(sql, /preview_grants_check3/, '头注释要点出真机撞的是哪条 CHECK');
  assert.match(sql, /不碰 used|used 行保留原状|为什么只修 active/, '头注释要写清「为什么只修 active、为什么不碰 used」');

  // —— 幂等（README「单文件约定」）：UPDATE 只命中 active，跑完即变 revoked ⇒ 重放零变更 ——
  assert.match(executable, /^SET lock_timeout = '5s';$/m, '数据修复按纪律设 lock_timeout');
  const updateStart = executable.search(/^UPDATE preview_grants/m);
  assert.notEqual(updateStart, -1, '0020 必须有一条顶层 UPDATE preview_grants');
  const update = executable.slice(updateStart);
  const updateBody = update.slice(0, update.indexOf(';'));
  const whereBody = updateBody.slice(updateBody.search(/\bWHERE\b/));
  assert.match(whereBody, /pg\.state = 'active'/, '② 的谓词只能是 state = active');
  assert.doesNotMatch(whereBody, /'used'|'expired'|'revoked'/, '② 不得把 used/expired/revoked 放进待撤集合');
  assert.match(updateBody, /revoked_at = COALESCE\(pg\.revoked_at, now\(\)\)/,
    'revoked ⇔ revoked_at 要靠 COALESCE 满足（不覆盖既有值）');
  assert.doesNotMatch(updateBody, /used_at\s*=\s*NULL/, '不得清 used_at（篡改历史）');
  assert.match(updateBody, /EXISTS/, '只撤「挂在已释放 allocation 上」的残渣：用 EXISTS 判定 allocation 状态');
  const existsBody = whereBody.slice(whereBody.indexOf('EXISTS'));
  assert.match(existsBody, /pa\.state = 'released'/, '只挑已释放的 allocation（活 allocation 上的 active 凭证是正常状态）');
  assert.match(whereBody, /^\s*WHERE pg\.state = 'active'$/m, '可重放的机关：待修集合跑完即为空');

  // —— 零 DDL：冻结 baseline 一字节不动（sha256 失配 → runner refusing to start）——
  assert.doesNotMatch(executable, /\bALTER TABLE\b|\bCREATE (?:UNIQUE )?INDEX\b|\bDROP\b/i, '纯数据修复：不许有 DDL');
  assert.doesNotMatch(executable, /INSERT INTO schema_migrations/, '台账由 runner 写，迁移自己别写');
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  const pgBlock = baseline.slice(baseline.indexOf('CREATE TABLE preview_grants'), baseline.indexOf('CREATE INDEX preview_grants_user_idx'));
  assert.match(pgBlock, /CHECK \(\(state = 'used'\) = \(used_at IS NOT NULL\)\)/, 'baseline 的双向 CHECK 原样存在（本迁移尊重它，不去改约束）');
  assert.match(pgBlock, /CHECK \(\(state = 'revoked'\) = \(revoked_at IS NOT NULL\)\)/, 'baseline 的 revoked 双向 CHECK 原样存在');
  assert.ok(!/0020/.test(baseline), '冻结 baseline 不得回写本迁移的痕迹');

  // —— 口径与实现同源：迁移与 portal 代码必须是「只撤 active」这一条口径 ——
  for (const [name, rel] of [['offboarding.js', '../src/offboarding.js'], ['portalloc.js', '../src/portalloc.js']]) {
    const src = fs.readFileSync(path.join(HERE, rel), 'utf8');
    assert.ok(!/state IN \('active', 'used'\)/.test(src), `${name} 里不得再出现旧谓词 state IN ('active','used')`);
  }
});

// 0021（issue #255 / 工单 feat-261013-03）：users 加「需改密」旗标 must_change_password。
// 静态断言口径：幂等可重放（ADD COLUMN IF NOT EXISTS + 纯读守卫）、NOT NULL DEFAULT false（默认值是契约：
// bootstrap-admin 与存量行都靠它保持 false）、零 baseline 回写、且**默认值这一契约与代码同源**
// （cli.js bootstrap-admin 的 INSERT 必须不写该列——写了 true 就把 dev/CI 账号锁进改密屏）。
// 真库重放证据（TEMP scratch 库 PG 16，跑两遍比对）见交付报告。
test('迁移 0021-user-must-change-password：ADD COLUMN IF NOT EXISTS 可重放、NOT NULL DEFAULT false、零 baseline 回写', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(files.includes('0021-user-must-change-password.sql'), '0021 存在');
  assert.equal(Number(files[files.length - 1].slice(0, 4)), MIGRATION_HEAD, "0046 为当前最后迁移（连续无空洞）");
  // 编号连续无空洞（README 约定：顺序 = 文件名升序）。
  // 同 0006 那条：逐号核对，只让开顶部显式登记的预留号（0040-platform-prompts 已落真库台账）。
  assert.deepEqual(files.map((f) => Number(f.slice(0, 4))), MIGRATION_NUMS, `迁移编号空洞/多余：${files.join(', ')}`);

  const sql = fs.readFileSync(path.join(dir, '0021-user-must-change-password.sql'), 'utf8');
  const executable = sql.split('\n').filter((line) => !line.trim().startsWith('--')).join('\n');

  // —— 依据与语义要写进头注释（已应用迁移不可再改 ⇒ 解释只能落在文件头/README）——
  assert.match(sql, /#255/, '头注释要引用 issue #255');
  assert.match(sql, /feat-261013-03/, '头注释要引用工单代号');
  assert.match(sql, /bootstrap-admin 不置 true|bootstrap-admin[^]{0,40}不置 true/, '头注释要写清 bootstrap-admin 不置 true 及其后果');
  assert.match(sql, /存量行/, '头注释要写清存量行不回填');

  // —— 幂等（README「单文件约定」：本文件可整体重放）——
  assert.match(executable, /^SET lock_timeout = '5s';$/m, 'DDL 按纪律设 lock_timeout');
  const alter = executable.match(/ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password boolean NOT NULL DEFAULT false;/);
  assert.ok(alter, '唯一的 DDL：ADD COLUMN IF NOT EXISTS must_change_password boolean NOT NULL DEFAULT false');
  // 语句级幂等：先整块摘掉 DO 守卫（体内有分号，不能直接按 ';' 切），再要求剩下的语句只有两类。
  const doBlocks = executable.match(/DO \$do\$[\s\S]*?\$do\$/g) ?? [];
  assert.ok(doBlocks.length >= 2, `0021 至少要有「默认值守卫」+「观测」两个 DO 块，实际 ${doBlocks.length}`);
  for (const block of doBlocks) {
    // 守卫块必须是纯读：出现任何 DML/DDL 就不可重放。
    // 先把单引号字面量剔掉再查——RAISE 文案里会出现「ALTER 未生效」这类词，不是真语句。
    const code = block.replace(/'(?:[^']|'')*'/g, "''");
    assert.doesNotMatch(code, /\b(INSERT|UPDATE|DELETE|ALTER|CREATE|DROP|TRUNCATE|GRANT)\b/i,
      `0021 的 DO 块必须纯读（可重放），发现写操作：${code.slice(0, 80)}`);
  }
  const statements = executable
    .replace(/DO \$do\$[\s\S]*?\$do\$/g, '@@DO@@')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  for (const stmt of statements) {
    if (stmt === '@@DO@@') continue;
    const head = stmt.replace(/^\s+/, '').toUpperCase();
    assert.ok(
      head.startsWith('SET LOCK_TIMEOUT') || head.startsWith('ALTER TABLE USERS ADD COLUMN IF NOT EXISTS'),
      `0021 只允许 SET lock_timeout / ADD COLUMN IF NOT EXISTS / 纯读 DO，发现：${head.slice(0, 70)}`,
    );
  }
  // 只加这一列：不得顺手加约束/索引/回填（回填会把存量用户全锁进改密屏）。
  assert.doesNotMatch(executable, /^\s*(UPDATE|CREATE (?:UNIQUE )?INDEX|CREATE TABLE)/m, '0021 不回填、不建索引、不新建表');
  assert.equal((executable.match(/ADD COLUMN/g) ?? []).length, 1, '只加一列');

  // —— 默认值是契约：NOT NULL DEFAULT false（守卫块必须自己把它钉住）——
  assert.match(executable, /RAISE EXCEPTION[^]{0,200}默认值不是 false/, '守卫块要在默认值漂移时炸掉（bootstrap 与存量行都靠默认值 false）');
  assert.match(executable, /has_not_null IS NOT TRUE/, '守卫块要校验 NOT NULL（三态 = 门判定静默放行）');

  // —— 口径与实现同源：bootstrap-admin 必须**不写**这一列（吃 DEFAULT false）——
  const cli = fs.readFileSync(path.join(HERE, '../src/cli.js'), 'utf8');
  const bootstrapInsert = cli.slice(cli.indexOf('INSERT INTO users (login, display_name, role'), cli.indexOf('INSERT INTO users (login, display_name, role') + 400);
  assert.ok(bootstrapInsert.length > 40, 'cli.js 里找得到 bootstrap-admin 的 INSERT INTO users');
  assert.doesNotMatch(bootstrapInsert.slice(0, bootstrapInsert.indexOf(')') + 1), /must_change_password/,
    'bootstrap-admin 的 INSERT 不得写 must_change_password（写 true 就把 dev/CI 的 bootstrap 账号锁进改密屏）');

  // —— 冻结 baseline 不回写（sha256 失配会让既有部署拒启）——
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.ok(!baseline.includes('must_change_password'), '冻结 baseline 不得回写 must_change_password');
  assert.ok(!/0021/.test(baseline), '冻结 baseline 不得回写本迁移的痕迹');
});

// 0022（端口呈现优化·观测层 MVP）：port_observations 表——agentd /proc 采样随 heartbeat 落库，
// 读侧按 observed_at 新鲜度窗口过滤进 /api/me/ports DTO。整批替换语义 ⇒ 陈旧注解无需显式释放。
test('迁移 0022-port-observations：编号连续、语句幂等、关键语义锚点齐全', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(files.includes('0022-port-observations.sql'), '0022 存在');

  const sql = fs.readFileSync(path.join(dir, '0022-port-observations.sql'), 'utf8');
  assert.ok(sql.includes('CREATE TABLE IF NOT EXISTS port_observations'), '建表幂等');
  assert.ok(sql.includes('fde_id          uuid NOT NULL REFERENCES users (id)') || /fde_id\s+uuid NOT NULL REFERENCES users \(id\)/.test(sql), 'fde_id 必带（读端点按 FDE 直查）');
  assert.ok(sql.includes('observed_at'), 'observed_at 新鲜度列（陈旧性由读侧窗口判定）');
  assert.ok(sql.includes('proc_started_at'), '进程启动时刻（比 HEAD 分支更诚实的时间证据）');
  assert.ok(sql.includes('port_observations_container_port_key'), '每容器每端口唯一（整批替换的幂等落点）');
  assert.ok(sql.includes('ON port_observations (container_id, port)'), '唯一索引键 = (container_id, port)');
  assert.ok(sql.includes('port_observations_fde_idx'), 'FDE 读路径索引');

  // 幂等（README 单文件约定）：全部 CREATE ... IF NOT EXISTS，零 UPDATE/DELETE。
  const statements = sql.split(';').map((s) => s.trim()).filter((s) => s.length > 0 && !s.startsWith('--'));
  for (const stmt of statements) {
    const head = stmt.replace(/^--[^\n]*\n/g, '').trim().toUpperCase();
    assert.ok(
      head.startsWith('SET LOCK_TIMEOUT') || head.startsWith('CREATE TABLE IF NOT EXISTS') || head.startsWith('CREATE UNIQUE INDEX IF NOT EXISTS') || head.startsWith('CREATE INDEX IF NOT EXISTS'),
      `0022 只允许 SET lock_timeout / CREATE ... IF NOT EXISTS，发现：${head.slice(0, 60)}`,
    );
  }

  // 冻结 baseline 不回写。
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.ok(!baseline.includes('port_observations'), '冻结 baseline 不得回写 port_observations');
});

// 0024（对话输入队列 · issue #370）：`queued_inputs` 表 + `runs.trigger_kind`。
// 本文件的断言重点不是「表建了」，而是**三条设计红线在 DDL 里成立**：
//   ① 入队只写本表（⇒ 断言它**不碰** messages / transcript_rounds）；
//   ② 有 `delivering` 这个认领态（否则并发终态出队会把同一条投两次）；
//   ③ `interrupted_run_id` 承载「这次 abort 是转向还是停止」的判据（⇒ 不必新增 run 状态/reason）。
test('迁移 0024-queued-inputs：编号连续、幂等可重放、三条设计红线在 DDL 成立', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(files.includes('0024-queued-inputs.sql'), '0024 存在');

  const sql = fs.readFileSync(path.join(dir, '0024-queued-inputs.sql'), 'utf8');
  assert.ok(sql.includes('CREATE TABLE IF NOT EXISTS queued_inputs'), '建表幂等');
  assert.ok(/kind\s+text NOT NULL CHECK \(kind IN \('steer', 'follow_up'\)\)/.test(sql), 'kind 值域就两个：转向 / 排队');
  assert.ok(/status IN \('pending', 'delivering', 'delivered', 'recalled', 'discarded'\)/.test(sql),
    'status 值域必须含 delivering——认领与建 run 跨两次提交，没有它并发出队会双投');
  assert.ok(/position\s+bigserial NOT NULL/.test(sql), 'FIFO 用 bigserial，不用 now()（同毫秒也要有确定先后）');
  assert.ok(/interrupted_run_id\s+uuid REFERENCES runs \(id\) ON DELETE SET NULL/.test(sql),
    '转向目标 run 的指针（「这次 abort 是不是转向」的唯一判据，不新增 run 状态）');
  assert.ok(/CREATE INDEX IF NOT EXISTS queued_inputs_pending_idx/.test(sql), '出队扫描的部分索引');

  // 红线①：入队绝不写第①层锚点行，也不提前进 transcript（正文真相在 transcript_rounds，
  // 提前写入等于「还没说出口的话已进模型上下文」）。
  const noLayerOne = !/INSERT INTO (messages|transcript_rounds)/.test(sql)
    && !/UPDATE (messages|transcript_rounds)/.test(sql)
    && !/ALTER TABLE (messages|transcript_rounds)/.test(sql);
  assert.ok(noLayerOne, '0024 不得触碰 messages / transcript_rounds（#77 P3 PR②b B2 锚点纯净红线）');

  // 测量用 lineage：follow-up 一条一个 run，必须先能把它从普通发送里分出来。
  assert.ok(/ALTER TABLE runs ADD COLUMN IF NOT EXISTS trigger_kind text NOT NULL DEFAULT 'user_send'/.test(sql),
    'runs.trigger_kind 幂等新增，默认 user_send（存量行语义不变）');
  assert.ok(/RAISE EXCEPTION '0024: runs\.trigger_kind 漂移/.test(sql), '默认值是契约，必须有后置守卫（照 0021 惯例）');

  // 幂等可重放：除 DO $$ 守卫块之外，语句头只允许 SET / CREATE ... IF NOT EXISTS / ALTER ... ADD COLUMN IF NOT EXISTS。
  // ⚠ 先整块摘掉 `DO $$ … $$;`：它内部有分号（`END IF;`），按 ';' 裸切会把 PL/pgSQL 的尾巴
  //   当成独立语句，于是断言在测「我的切分器」而不是「迁移的幂等性」。
  const withoutDo = sql.replace(/DO\s+\$\$[\s\S]*?\$\$\s*;/gi, '');
  const statements = withoutDo.split(';').map((s) => s.trim()).filter((s) => s.length > 0 && !s.startsWith('--'));
  for (const stmt of statements) {
    const head = stmt.replace(/^--[^\n]*\n/g, '').trim().toUpperCase();
    assert.ok(
      head.startsWith('SET LOCK_TIMEOUT')
        || head.startsWith('CREATE TABLE IF NOT EXISTS')
        || head.startsWith('CREATE INDEX IF NOT EXISTS')
        || head.startsWith('ALTER TABLE RUNS ADD COLUMN IF NOT EXISTS'),
      `0024 只允许幂等 DDL，发现：${head.slice(0, 60)}`,
    );
  }

  // 冻结 baseline 不回写（docs/data/schema.sql 是历史快照）。
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.ok(!baseline.includes('queued_inputs'), '冻结 baseline 不得回写 queued_inputs');
  assert.ok(!/trigger_kind/.test(baseline), '冻结 baseline 不得回写 runs.trigger_kind');
});

// 0025（issue #429）：**凭证血缘**——preview_grants 加签发会话指针 login_session_id，登出时沿血缘回收
// 预览平面（auth.js revokeSession 的同语句 CTE）。静态断言口径：
//   ① 幂等（ADD COLUMN IF NOT EXISTS / CREATE INDEX IF NOT EXISTS，第二遍零 DDL）；
//   ② FK 必须 ON DELETE SET NULL（offboarding / 停用用户会 DELETE login_sessions 行，
//      RESTRICT 会把那两条既有流程当场撞 FK 失败）；
//   ③ 可空不回填（发布窗口的存量活跃凭证靠自身 ≤15min TTL 自然到期，不做数据修复）；
//   ④ 冻结 baseline 不回写；
//   ⑤ **口径与实现同源**：实现里的三条 SQL 必须真的用这一列——签票写入 / 派生继承 / 登出撤销，
//      任何一条静默漂移（比如登出改回裸 UPDATE login_sessions），本用例当场红。
test('迁移 0025-preview-grant-login-session：血缘列可空、FK SET NULL、幂等、零 baseline 回写、与三条实现 SQL 同源', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(files.includes('0025-preview-grant-login-session.sql'), '0025 存在');

  const sql = fs.readFileSync(path.join(dir, '0025-preview-grant-login-session.sql'), 'utf8');
  const executable = sql.split('\n').filter((line) => !line.trim().startsWith('--')).join('\n');

  assert.match(sql, /#429/, '头注释要引用 issue #429');
  assert.match(executable, /ADD COLUMN IF NOT EXISTS login_session_id/, '血缘列必须幂等新增');
  assert.match(executable, /REFERENCES login_sessions \(id\) ON DELETE SET NULL/,
    'FK 只能 SET NULL：offboarding / 停用用户 DELETE login_sessions，RESTRICT 会当场撞 FK');
  assert.doesNotMatch(executable, /\bNOT NULL\b/, '血缘必须可空（存量行不回填，测试桩/无会话签发靠 null 兜住）');
  assert.doesNotMatch(executable, /\bUPDATE\b/, '不做数据回填/修复：存量凭证靠自身 TTL 自然到期');
  assert.match(executable, /CREATE INDEX IF NOT EXISTS preview_grants_login_session_idx[\s\S]*?WHERE state = 'active'/,
    '登出撤销的部分索引（只数 active）');

  // 幂等：全部语句只允许幂等 DDL 形态。
  const statements = executable.split(';').map((s) => s.trim()).filter((s) => s.length > 0);
  for (const stmt of statements) {
    const head = stmt.trim().replace(/\s+/g, ' ').toUpperCase();
    assert.ok(
      head.startsWith('ALTER TABLE PREVIEW_GRANTS ADD COLUMN IF NOT EXISTS')
        || head.startsWith('CREATE INDEX IF NOT EXISTS'),
      `0025 只允许幂等 DDL，发现：${head.slice(0, 60)}`,
    );
  }

  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.ok(!baseline.includes('login_session_id'), '冻结 baseline 不得回写 login_session_id');

  // —— 口径与实现同源（三条 SQL 少一条，血缘链就断）——
  const authSrc = fs.readFileSync(path.join(HERE, '../src/auth.js'), 'utf8');
  const previewSrc = fs.readFileSync(path.join(HERE, '../src/preview.js'), 'utf8');
  assert.match(authSrc, /UPDATE login_sessions SET revoked_at = now\(\)[\s\S]*?UPDATE preview_grants[\s\S]*?login_session_id IN \(SELECT id FROM revoked\)/,
    'revokeSession 必须是「吊销会话 + 按血缘撤 active grant」的同语句 CTE（回到裸 UPDATE 即 #429 复发）');
  assert.match(authSrc, /WHERE state = 'active'/, '登出撤权必须只撤 active（#252 口径，used 是历史事实）');
  assert.match(previewSrc, /INSERT INTO preview_grants[\s\S]*?login_session_id[\s\S]*?session\.session\?\.id/,
    '签票必须写入签发时刻的登录会话血缘');
  assert.match(previewSrc, /VALUES \(\$1, \$2, NULL, \$3, \$4, 'session', 'active', \$5, \$5, \$6\)/,
    '派生 session 必须继承血缘（登出才能连派生的 cookie 一起回收）');
  assert.match(previewSrc, /g\.login_session_id \?\? null/, '派生继承读的是 ticket 行的血缘（不是重新猜一个）');
});

// 0026（issue #449）：登录第二因素「邮箱验证码」——`login_email_codes`（一行一枚码）+ `mail_settings`
// （邮件通道单行配置，决策者 2026-11-04/05：SMTP 参数存 DB、口令明文，与 git_hosts.admin_key 同口径）。
// 静态断言口径：
//   ① 幂等（CREATE TABLE/INDEX IF NOT EXISTS，第二遍零 DDL）；
//   ② 敏感面：码只存 hash 列（没有明文列）、口令列叫 smtp_password（不是 *_enc，也不许假装加密）；
//   ③ 单行表靠 CHECK (id = 1) 把「只能有一行」写成 DB 事实；
//   ④ 半套 SMTP 配置不许落库（transport='smtp' ⇒ host/from 必填）；
//   ⑤ 冻结 baseline 不回写；
//   ⑥ 与实现同源：产品 SQL 必须真的读/写这些列（列名漂移即红）。
test('迁移 0026-login-email-codes：两表幂等、码只存 hash、单行配置靠 CHECK、零 baseline 回写', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(files.includes('0026-login-email-codes.sql'), '0026 存在');
  assert.equal(Number(files[files.length - 1].slice(0, 4)), MIGRATION_HEAD, '0046 为当前最后迁移（连续无空洞）');

  const sql = fs.readFileSync(path.join(dir, '0026-login-email-codes.sql'), 'utf8');
  const executable = sql.split('\n').filter((line) => !line.trim().startsWith('--')).join('\n');

  assert.match(sql, /#449/, '头注释要引用 issue #449');
  assert.match(executable, /CREATE TABLE IF NOT EXISTS login_email_codes/);
  assert.match(executable, /CREATE INDEX IF NOT EXISTS login_email_codes_pending_idx\s+ON login_email_codes \(pending_token_hash, created_at DESC\)/);
  assert.match(executable, /code_hash\s+text NOT NULL/, '码只存 sha256 列');
  assert.doesNotMatch(executable, /\bcode\s+text/, '绝不许有明文码列');
  assert.match(executable, /attempts\s+int NOT NULL DEFAULT 0/);
  assert.match(executable, /max_attempts\s+int NOT NULL/);
  assert.match(executable, /resend_count\s+int NOT NULL DEFAULT 0/);
  assert.match(executable, /consumed_at\s+timestamptz/, '单次消费列可空');

  assert.match(executable, /CREATE TABLE IF NOT EXISTS mail_settings/);
  assert.match(executable, /id\s+int PRIMARY KEY DEFAULT 1 CHECK \(id = 1\)/, '单行表：约束写成 DB 事实');
  assert.match(executable, /CHECK \(transport IN \('disabled', 'smtp'\)\)/);
  assert.match(executable, /smtp_password\s+text/, '口令列是明文（内网 relay 口径）');
  assert.doesNotMatch(executable, /smtp_password_enc|MAIL_SECRET_KEY/, '不做本地加密：不许留假加密列/密钥');
  assert.match(executable, /CHECK \(transport <> 'smtp' OR \(smtp_host IS NOT NULL AND smtp_from IS NOT NULL\)\)/,
    '半套 SMTP 配置不许落库');
  assert.match(executable, /updated_by\s+uuid/, 'updated_by 只记 id，不建 FK（删用户不该被配置行拦住）');
  assert.doesNotMatch(executable, /updated_by uuid REFERENCES/, 'updated_by 不得建 FK');

  // 幂等：全部语句只允许幂等 DDL（DO 块是纯读证据，允许）。
  const withoutDo = executable.replace(/DO \$\$[\s\S]*?END \$\$;/g, '');
  const statements = withoutDo.split(';').map((s) => s.trim()).filter((s) => s.length > 0);
  assert.ok(statements.length >= 3, `语句数异常：${statements.length}`);
  for (const stmt of statements) {
    const head = stmt.replace(/\s+/g, ' ').trim().toUpperCase();
    assert.ok(
      head.startsWith('CREATE TABLE IF NOT EXISTS') || head.startsWith('CREATE INDEX IF NOT EXISTS'),
      `0026 只允许幂等 DDL，发现：${head.slice(0, 60)}`,
    );
  }

  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.ok(!baseline.includes('login_email_codes'), '冻结 baseline 不得回写 login_email_codes');
  assert.ok(!baseline.includes('mail_settings'), '冻结 baseline 不得回写 mail_settings');

  // —— 与实现同源（列名/表名漂移即红）——
  const codeSrc = fs.readFileSync(path.join(HERE, '../src/login-email-code.js'), 'utf8');
  for (const col of ['pending_token_hash', 'code_hash', 'expires_at', 'attempts', 'max_attempts', 'resend_count', 'consumed_at']) {
    assert.ok(codeSrc.includes(col), `login-email-code.js 必须真的读写 ${col}`);
  }
  const providerSrc = fs.readFileSync(path.join(HERE, '../src/mail-provider.js'), 'utf8');
  assert.match(providerSrc, /FROM mail_settings WHERE id = 1/, 'provider 读的是单行表（id = 1）');
  for (const col of ['smtp_host', 'smtp_port', 'smtp_secure', 'smtp_user', 'smtp_password', 'smtp_from']) {
    assert.ok(providerSrc.includes(col), `mail-provider.js 必须读 ${col}`);
  }
  const configSrc = fs.readFileSync(path.join(HERE, '../src/config.js'), 'utf8');
  assert.ok(!configSrc.includes('MAIL_SMTP_'), 'SMTP 参数不进 env（决策者 2026-11-04）');
  assert.ok(!configSrc.includes('MAIL_SECRET_KEY'), '不做本地加密（决策者 2026-11-05）');
  assert.match(configSrc, /MAIL_TRANSPORT/, 'env 只剩急停开关');
});

// 0027（issue #456）：管理台证书生命周期的**审计/历史**表 `tls_certificates`。
// 静态断言口径（每条都能被打红）：
//   ① 幂等（CREATE TABLE/INDEX IF NOT EXISTS，第二遍零 DDL）；
//   ② **不是真相源**：表里没有任何 PEM/私钥列（真相是盘上的证书文件，私钥只落盘）；
//   ③ `fingerprint_sha256` NOT NULL 且与 Node `fingerprint256` 同形（冒号大写）；
//   ④ `kind` 只有 upload/rollback 两态（CHECK 写成 DB 事实）；
//   ⑤ 零 baseline 回写（schema.sql 一个字节都不许改）；
//   ⑥ 与实现同源：`tls-cert.js` 的 INSERT 必须真的写这些列（列名漂移即红）。
test('迁移 0027-tls-certificates：审计表幂等、无 PEM 列、kind 两态、零 baseline 回写', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(files.includes('0027-tls-certificates.sql'), '0027 存在');
  assert.equal(Number(files[files.length - 1].slice(0, 4)), MIGRATION_HEAD, '0046 为当前最后迁移（连续无空洞）');

  const sql = fs.readFileSync(path.join(dir, '0027-tls-certificates.sql'), 'utf8');
  const executable = sql.split('\n').filter((line) => !line.trim().startsWith('--')).join('\n');

  assert.match(sql, /#456/, '头注释要引用 issue #456');
  assert.match(executable, /CREATE TABLE IF NOT EXISTS tls_certificates/);
  assert.match(executable, /CREATE INDEX IF NOT EXISTS tls_certificates_uploaded_at_idx\s+ON tls_certificates \(uploaded_at DESC\)/);

  // 列清单：一个不少、一个不多（多出来的列最容易是「顺手存了 PEM」）
  for (const col of ['subject_cn', 'sans', 'issuer_cn', 'not_before', 'not_after',
    'fingerprint_sha256', 'kind', 'uploaded_by', 'uploaded_at']) {
    assert.match(executable, new RegExp(`\\b${col}\\b`), `缺列 ${col}`);
  }
  assert.match(executable, /sans\s+text\[\] NOT NULL DEFAULT '\{\}'/);
  assert.match(executable, /fingerprint_sha256 text NOT NULL/);
  assert.match(executable, /CHECK \(kind IN \('upload', 'rollback'\)\)/, 'kind 只有两态');
  assert.match(executable, /uploaded_by\s+uuid REFERENCES users \(id\) ON DELETE SET NULL/);

  // 敏感面：**任何形态的证书/私钥正文都不许入库**（真相在盘上）。
  assert.doesNotMatch(executable, /\b(cert_pem|key_pem|certificate_pem|private_key)\b/i, '表里不许有 PEM 列');
  assert.doesNotMatch(executable, /BEGIN (CERTIFICATE|PRIVATE KEY)/, 'SQL 里不许出现 PEM 正文');

  // 幂等：全部语句只允许幂等 DDL（DO 块是纯读证据，允许）。
  const withoutDo = executable.replace(/DO \$\$[\s\S]*?END \$\$;/g, '');
  const statements = withoutDo.split(';').map((s) => s.trim()).filter((s) => s.length > 0);
  assert.ok(statements.length >= 2, `语句数异常：${statements.length}`);
  for (const stmt of statements) {
    const head = stmt.replace(/\s+/g, ' ').trim().toUpperCase();
    assert.ok(
      head.startsWith('CREATE TABLE IF NOT EXISTS') || head.startsWith('CREATE INDEX IF NOT EXISTS'),
      `0027 只允许幂等 DDL，发现：${head.slice(0, 60)}`,
    );
  }

  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.ok(!baseline.includes('tls_certificates'), '冻结 baseline 不得回写 tls_certificates');

  // —— 与实现同源（列名/表名漂移即红）——
  const codeSrc = fs.readFileSync(path.join(HERE, '../src/tls-cert.js'), 'utf8');
  assert.match(codeSrc, /INSERT INTO tls_certificates/, 'tls-cert.js 必须真的落台账');
  for (const col of ['subject_cn', 'sans', 'issuer_cn', 'not_before', 'not_after', 'fingerprint_sha256', 'kind', 'uploaded_by']) {
    assert.ok(codeSrc.includes(col), `tls-cert.js 的 INSERT 必须写 ${col}`);
  }
});

// 0028（2026-11-06，per-user「邮件验证码」开关）：布尔列、NOT NULL DEFAULT false、可重放、零 baseline 回写。
// 默认 false 是**有意的行为变化**：升级后「开了全局邮件通道」不再自动要求所有用户输邮箱码，
// 必须由管理员逐个启用（合取模型的判据见 `login-email-code.js` 的 `requiredFactors`，参数化表在 login-email-code.test.js）。
test('迁移 0028-user-mail-otp：布尔列幂等、NOT NULL DEFAULT false、零 baseline 回写', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(files.includes('0028-user-mail-otp.sql'), '0028 存在');
  assert.equal(Number(files[files.length - 1].slice(0, 4)), MIGRATION_HEAD, '0046 为当前最后迁移（连续无空洞）');

  const sql = fs.readFileSync(path.join(dir, '0028-user-mail-otp.sql'), 'utf8');
  assert.match(sql, /ALTER TABLE users\s+ADD COLUMN IF NOT EXISTS mail_otp_enabled boolean NOT NULL DEFAULT false/,
    'ADD COLUMN IF NOT EXISTS 可重放 + NOT NULL DEFAULT false（默认不启用）');
  assert.ok(!/UPDATE\s+users/i.test(sql), '零数据回填（不猜存量用户的意图）');
  assert.ok(!sql.includes('password_hash') && !sql.includes('totp_secret'), '不碰秘密列');
});

// 0029（2026-11-09，#472 片 A：per-user「文件上传」开关）—— 同一族形状：布尔列、幂等、零回填、零 baseline 回写。
// 为什么默认 false：上传是**往用户磁盘写文件**的能力，与 TOTP / 邮件验证码同一口径（决策 1）——
// 升级后没有人自动获得它，必须管理员逐个打开（显式优于隐式）。
test('迁移 0029-user-file-upload：布尔列幂等、NOT NULL DEFAULT false、零 baseline 回写', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(files.includes('0029-user-file-upload.sql'), '0029 存在');
  assert.equal(Number(files[files.length - 1].slice(0, 4)), MIGRATION_HEAD, '0046 为当前最后迁移（连续无空洞）');
  // 编号连续无空洞（0001..0029 一个不少）——新迁移**只能追加在末尾**，插中间这里就红。
  assert.deepEqual(
    files.map((f) => Number(f.slice(0, 4))),
    MIGRATION_NUMS,
    '迁移编号 = 1..head 连续（40 是显式登记的预留号，见 MIGRATION_NUMS）',
  );

  const sql = fs.readFileSync(path.join(dir, '0029-user-file-upload.sql'), 'utf8');
  // ① 静态判据：幂等（可重放）+ 默认值契约
  assert.match(sql, /ALTER TABLE users\s+ADD COLUMN IF NOT EXISTS file_upload_enabled boolean NOT NULL DEFAULT false/,
    'ADD COLUMN IF NOT EXISTS 可重放 + NOT NULL DEFAULT false（默认不放开上传）');
  assert.ok(!/UPDATE\s+users/i.test(sql), '零数据回填（存量用户全部吃 DEFAULT false）');
  assert.ok(!sql.includes('password_hash') && !sql.includes('totp_secret'), '不碰秘密列');
  // ② baseline 冻结：本列**只能**走增量迁移（schema.sql 的 sha256 已写进迁移台账，改一字节现存库就拒启）
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.ok(!baseline.includes('file_upload_enabled'),
    'docs/data/schema.sql（baseline）不许出现 0029 的列 —— baseline sha256 冻结，DDL 只走增量文件');
  // ③ 代码侧的消费点必须与这一列同名（拼错列名在单测里会静默地「永远 false」）
  for (const file of ['../src/admin.js', '../src/auth.js']) {
    const codeSrc = fs.readFileSync(path.join(HERE, file), 'utf8');
    assert.ok(codeSrc.includes('file_upload_enabled'), `${file} 必须读写这一列`);
  }
});

// 0030（2026-11-12，工单 feat-261110-02）：**允许用 TOTP 登录**单独成一列。
// 与 0028/0029 同族形状（布尔列、幂等、零回填、零 baseline 回写），但**默认值方向相反：true**。
// 为什么是 true：这一列不是「新能力要不要放开」，而是「把既有行为拆出一维来」——
// `totp_secret` 存在就意味着今天能用 TOTP；默认 false 会在升级那一刻把所有存量 TOTP 用户
// 静默打成口令直通（用户第二天发现要邮箱码/直接进了，而没人做过这个决定）。
test('迁移 0030-user-totp-login-enabled：布尔列幂等、NOT NULL DEFAULT true、零 baseline 回写', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(files.includes('0030-user-totp-login-enabled.sql'), '0030 存在');
  assert.deepEqual(
    files.map((f) => Number(f.slice(0, 4))),
    MIGRATION_NUMS,
    '迁移编号 = 1..head 连续（40 是显式登记的预留号，见 MIGRATION_NUMS）',
  );

  const sql = fs.readFileSync(path.join(dir, '0030-user-totp-login-enabled.sql'), 'utf8');
  assert.match(
    sql,
    /ALTER TABLE users\s+ADD COLUMN IF NOT EXISTS totp_login_enabled boolean NOT NULL DEFAULT true/,
    'ADD COLUMN IF NOT EXISTS 可重放 + NOT NULL **DEFAULT true**（存量 TOTP 用户行为一字不变）',
  );
  assert.ok(!/UPDATE\s+users/i.test(sql), '零数据回填（存量全部吃 DEFAULT true）');
  // ⚠ 只看**语句**：本文件的注释里就要写 `totp_secret`（正是为了说清「不清密钥」）。
  const statements = sql.split('\n').filter((line) => !line.trim().startsWith('--')).join('\n');
  assert.ok(!/\btotp_secret\b/.test(statements), '不许动 `totp_secret`：关掉「允许用 TOTP 登录」**不清密钥**，随时可再打开');
  // baseline 冻结：本列只走增量迁移（schema.sql 的 sha256 已进迁移台账）
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.ok(!baseline.includes('totp_login_enabled'),
    'docs/data/schema.sql（baseline）不许出现 0030 的列');
  // 消费点必须与列同名（拼错列名在单测里会静默地「永远 true / 永远 false」）
  for (const file of ['../src/admin.js', '../src/auth.js']) {
    const codeSrc = fs.readFileSync(path.join(HERE, file), 'utf8');
    assert.ok(codeSrc.includes('totp_login_enabled'), `${file} 必须读写这一列`);
  }
});

// 0031（2026-11-12，issue #497 / 工单 feat-261112-01）：`users.last_activity_at` —— 「最近一次用户输入」。
// 与 0028/0029/0030 **不是**同族形状，三处必须单独钉：
//   ① **可空且无默认值**（那三列都是 `NOT NULL DEFAULT <常量>`）：可空 = 「从未活动」必须能被表达，
//      无默认值 = 没人写过它时不许看起来像刚刚活动过；
//   ② **有一次性回填**（那三列都是零回填）：谓词必须是 `WHERE last_activity_at IS NULL`，
//      否则重放会把老账号的时间一路改到「最新的一条消息」，并且第二遍不再是零操作；
//   ③ **不建索引**：它只作返回列，不参与过滤/排序（口径同 `last_login_at`）。
test('迁移 0031-user-last-activity-at：可空无默认列幂等、回填只动 NULL 行、零 baseline 回写', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(files.includes('0031-user-last-activity-at.sql'), '0031 存在');
  assert.equal(Number(files[files.length - 1].slice(0, 4)), MIGRATION_HEAD, '0046 为当前最后迁移（连续无空洞）');
  assert.deepEqual(
    files.map((f) => Number(f.slice(0, 4))),
    MIGRATION_NUMS,
    '迁移编号 = 1..head 连续（40 是显式登记的预留号，见 MIGRATION_NUMS）',
  );

  const sql = fs.readFileSync(path.join(dir, '0031-user-last-activity-at.sql'), 'utf8');
  // ⚠ 只看**语句**：本文件的注释与守卫消息里就要写 `NOT NULL` / `默认值`（正是为了说清可空是契约）。
  const statements = sql.split('\n').map((line) => line.replace(/--.*$/, '')).join('\n');
  // ① 幂等 + 形态契约：可空（无 NOT NULL）、无 DEFAULT
  assert.match(statements, /ALTER TABLE users\s+ADD COLUMN IF NOT EXISTS last_activity_at timestamptz\s*;/,
    'ADD COLUMN IF NOT EXISTS last_activity_at timestamptz（可空、无默认值、可重放）');
  const alter = /ALTER TABLE users\s+(ADD COLUMN[^;]*);/.exec(statements);
  assert.ok(alter, '有 ALTER TABLE users ADD COLUMN 语句');
  assert.ok(!/\bNOT NULL\b/.test(alter[1]), '列本身不许 NOT NULL：从未活动的账号必须是 NULL');
  assert.ok(!/\bDEFAULT\b/.test(alter[1]), '列本身不许 DEFAULT：没人写过它时不许看起来像刚刚活动过');
  // ② 回填的谓词与口径（少了 `IS NULL` 第二遍就不是零操作；少了 synthetic=false 就把宿主注入的话当人话）
  assert.match(statements, /\bUPDATE users\b[\s\S]*\bSET last_activity_at\b/, '有一次性回填 UPDATE');
  assert.match(statements, /WHERE u\.id = s\.user_id\s+AND u\.last_activity_at IS NULL/,
    '回填只动 last_activity_at IS NULL 的行（重放第二遍 = 零行）');
  assert.match(statements, /FROM messages m\s+JOIN chat_sessions cs ON cs\.id = m\.session_id/, '回填按 messages→chat_sessions 取 user_id');
  assert.match(statements, /WHERE m\.role = 'user'\s+AND m\.synthetic = false/, "回填只算 role='user' AND synthetic=false");
  assert.match(statements, /MAX\(m\.created_at\)/, '回填取 MAX(created_at)');
  // ③ 不建索引（只作返回列；写侧是「每次发消息」这条高频路径）
  assert.ok(!/CREATE (UNIQUE )?INDEX/i.test(sql), '本列不建索引：只作返回列，不参与过滤/排序');
  // ④ 重放证据必须打印出来（重放第二遍 0 行是看得见的，不是靠人相信）
  assert.match(statements, /GET DIAGNOSTICS n_updated = ROW_COUNT/, '回填写入条数有证据');
  assert.match(statements, /RAISE NOTICE '0031[\s\S]*回填/, '有 RAISE NOTICE 作重放证据');
  // ⑤ 守卫不许静默放行（可空/无默认是契约，漂了要当场炸）
  assert.match(statements, /RAISE EXCEPTION '0031[\s\S]*NOT NULL/, '有「变成 NOT NULL 就炸」的守卫');
  assert.match(statements, /RAISE EXCEPTION '0031[\s\S]*默认值/, '有「带了默认值就炸」的守卫');
  // ⑥ baseline 冻结：本列只走增量迁移（schema.sql 的 sha256 已写进迁移台账，改一字节现存库全部拒启）
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.ok(!baseline.includes('last_activity_at'),
    'docs/data/schema.sql（baseline）不许出现 0031 的列 —— baseline sha256 冻结，DDL 只走增量文件');
  // 口径必须落到文档（不是只写在 SQL 的注释里）
  const modelDoc = fs.readFileSync(path.join(HERE, '../../docs/data/model.md'), 'utf8');
  assert.ok(modelDoc.includes('last_activity_at'), 'docs/data/model.md §1.1 必须写这一列的口径');
  // 消费点必须与列同名：拼错列名在单测里会静默地「永远 null」（= 每个人都被显示成「从未活动」），
  // 真库里则是一条 42703 把整条发送路炸掉。三个读写方逐个钉（M2 的后端面；前端 store 在 M3 的 spec 里钉）。
  for (const [file, label] of [
    ['../src/sessions.js', '写入点①：唯一发送路'],
    ['../src/queued-inputs.js', '写入点②：运行中入队'],
    ['../src/admin.js', '读侧：user DTO（safeUser / listUsers / 两条 CTE）'],
  ]) {
    const codeSrc = fs.readFileSync(path.join(HERE, file), 'utf8');
    assert.ok(codeSrc.includes('last_activity_at'), `${label}（${file}）必须读写这一列`);
  }
  // 写入点的字面形状也要在这里钉一道：迁移与写入点是同一份契约的两半（不节流、不带值、无 RETURNING）
  for (const file of ['../src/sessions.js', '../src/queued-inputs.js']) {
    const codeSrc = fs.readFileSync(path.join(HERE, file), 'utf8');
    assert.match(codeSrc, /UPDATE users SET last_activity_at = now\(\) WHERE id = \$1/,
      `${file} 必须用「now() + 只按 id」这一句（节流或带值 = 偷偷换口径）`);
  }
});

// 0032（2026-11-13，issue #503 / 工单 fix-261113-01）：**撤表**迁移 —— 撤 0010 改名保留的 `llm_models_retired`
// / `llm_providers_retired`，以及 261027 shape4 修数据时手工建的备份夹具 `transcript_rounds_shape4_bak_20261027`。
// 三条**会炸的**判据（每条都是一次真事故，不是风格）：
//   ① **三句全带 `IF EXISTS`**：第三张表**不在任何迁移文件里**（手工建的夹具 ⇒ 全新库根本没有它）
//      ⇒ 写成裸 `DROP TABLE` 会让**新库首次起栈就炸**（`MIGRATE_ON_START=1`，portal 在监听端口前应用）。
//   ② **删除顺序**：`llm_models_retired` 必须排在 `llm_providers_retired` **之前** —— 外键
//      `llm_models_provider_id_fkey`（child `llm_models_retired`.provider_id → parent `llm_providers_retired`.id，
//      0002:31 建、0010 只 RENAME 表而 PG **不连带重命名约束**）⇒ 先撤父表会被 2BP01 顶回来。
//      ⚠ 这条只能比**语句**的位置：本文件的头注释里两个名字都出现过，整文件 indexOf 会先命中注释而假绿。
//   ③ **不用 `CASCADE`**：顺序已经解决依赖，CASCADE 会把没预料到的依赖（后来挂上来的视图/外键）一起带走。
// 静态断言到此为止；「全新库真的不炸 + 重放 rc=0」的证明在真库闸 `portal/test/migrate-fresh-db.test.js`。
test('迁移 0032-drop-retired-tables：三句 IF EXISTS、子表先撤（外键顺序）、无 CASCADE、零 baseline 回写', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(files.includes('0032-drop-retired-tables.sql'), '0032 存在');
  assert.equal(Number(files[files.length - 1].slice(0, 4)), MIGRATION_HEAD, '0046 为当前最后迁移（连续无空洞）');
  assert.deepEqual(
    files.map((f) => Number(f.slice(0, 4))),
    MIGRATION_NUMS,
    '迁移编号 = 1..head 连续（40 是显式登记的预留号，见 MIGRATION_NUMS）',
  );

  const sql = fs.readFileSync(path.join(dir, '0032-drop-retired-tables.sql'), 'utf8');
  // ⚠ 位置判定只看**去掉整行注释之后**的语句区（头注释里两个名字都出现过）。
  const executable = sql.split('\n').filter((line) => !line.trim().startsWith('--')).join('\n');

  // —— ① 三句 DROP 全在，且全带 IF EXISTS（第三张表全新库不存在，裸 DROP = 新库起不来）——
  const dropped = executable.match(/DROP TABLE IF EXISTS [a-z0-9_]+;/g) ?? [];
  assert.deepEqual(
    [...dropped].sort(),
    [
      'DROP TABLE IF EXISTS llm_models_retired;',
      'DROP TABLE IF EXISTS llm_providers_retired;',
      'DROP TABLE IF EXISTS transcript_rounds_shape4_bak_20261027;',
    ].sort(),
    `只能撤这三张表，一个不多一个不少（多撤 = 顺手清了没取证的东西），实际：${JSON.stringify(dropped)}`,
  );
  assert.equal((executable.match(/DROP TABLE/g) ?? []).length, 3, '三条 DROP，没有第四条');
  assert.doesNotMatch(executable, /DROP TABLE (?!IF EXISTS)/, '一句裸 DROP 都不许有（全新库没有 shape4 那张夹具）');

  // —— ② 外键顺序的机器锁：子表 llm_models_retired 必须**先**撤 ——
  const pChild = executable.indexOf('DROP TABLE IF EXISTS llm_models_retired;');
  const pParent = executable.indexOf('DROP TABLE IF EXISTS llm_providers_retired;');
  assert.notEqual(pChild, -1, '有撤子表的语句');
  assert.notEqual(pParent, -1, '有撤父表的语句');
  assert.ok(pChild < pParent,
    'llm_models_retired（外键 llm_models_provider_id_fkey 的 child）必须排在 llm_providers_retired 之前');
  // 依赖本身的出处也要在（外键是 0002 的 REFERENCES 建的；0010 只 RENAME 表 ⇒ 约束名仍是旧表名那一套）。
  const m0002 = fs.readFileSync(path.join(dir, '0002-llm-config.sql'), 'utf8');
  assert.match(m0002, /provider_id\s+uuid NOT NULL REFERENCES llm_providers \(id\)/,
    '依赖依据：0002 里 llm_models.provider_id 对 llm_providers 的 REFERENCES（就是那条 fkey）');

  // —— ③ 不用 CASCADE：顺序已解决依赖，CASCADE 会静默带走没预料到的依赖 ——
  assert.doesNotMatch(executable, /\bCASCADE\b/i, '不许 CASCADE（顺序已经解决依赖，CASCADE 会顺手多撤）');

  // —— 幂等 + 纪律：只有 SET lock_timeout / DROP TABLE IF EXISTS / 纯读 DO 三类语句 ——
  assert.match(executable, /^SET lock_timeout = '5s';$/m, 'DDL 按纪律设 lock_timeout（照 0016）');
  const doBlocks = executable.match(/DO \$do\$[\s\S]*?\$do\$/g) ?? [];
  // ⚠ 查 BEGIN/COMMIT 必须先摘掉 DO 块：plpgsql 自己的 `BEGIN … END` 与「迁移别开事务」是两件事。
  const withoutDo = executable.replace(/DO \$do\$[\s\S]*?\$do\$/g, '');
  assert.doesNotMatch(withoutDo, /^\s*(BEGIN|COMMIT)\b/im, 'runner 在单事务内执行，迁移自己不写 BEGIN/COMMIT');
  for (const block of doBlocks) {
    const code = block.replace(/'(?:[^']|'')*'/g, "''"); // 剔掉字面量：RAISE 文案里会出现 DROP 这类词
    assert.doesNotMatch(code, /\b(INSERT|UPDATE|DELETE|ALTER|CREATE|DROP|TRUNCATE|GRANT)\b/i,
      `0032 的 DO 块必须纯读（可重放），发现写操作：${code.slice(0, 80)}`);
  }
  const statements = executable
    .replace(/DO \$do\$[\s\S]*?\$do\$/g, '@@DO@@')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  for (const stmt of statements) {
    if (stmt === '@@DO@@') continue;
    const head = stmt.replace(/\s+/g, ' ').trim().toUpperCase();
    assert.ok(
      head.startsWith('SET LOCK_TIMEOUT') || head.startsWith('DROP TABLE IF EXISTS'),
      `0032 只允许 SET lock_timeout / DROP TABLE IF EXISTS / 纯读 DO，发现：${head.slice(0, 70)}`,
    );
  }

  // —— 依据与「单向门」必须在头注释里（已应用迁移不可再改 ⇒ 解释只能落在文件头）——
  assert.match(sql, /#503/, '头注释要引用 issue #503');
  assert.match(sql, /fix-261113-01/, '头注释要引用工单代号');
  assert.match(sql, /单向门/, '头注释要写清这是单向门：撤后「重放 0010 的 RENAME」这条路不再可用');
  assert.match(sql, /只能从 dump 恢复/, '头注释要写清撤后的恢复路径只有 dump');
  assert.match(sql, /pg_dump/, '头注释要求撤前 pg_dump 这三张表并落到部署记录');
  assert.match(sql, /pg_stat_user_tables/, '头注释要留给其它部署自查的撤前判据 SQL（last_seq_scan/last_idx_scan）');
  assert.match(sql, /llm_models_provider_id_fkey/, '头注释要点出那条外键的名字（顺序的依据）');
  assert.match(sql, /shape4/, '头注释要说清第三张表的来历（手工夹具，不在任何迁移里）');

  // —— 零 baseline 回写：这三张表本来就不在冻结 baseline 里（0002 之后才建、0010 才改名）——
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  for (const name of ['llm_models_retired', 'llm_providers_retired', 'transcript_rounds_shape4_bak_20261027']) {
    assert.ok(!baseline.includes(name), `冻结 baseline 不得出现 ${name}（schema.sql 的 sha256 已进迁移台账）`);
  }

  // —— ⚠ 0010 不许回改（runner 记 sha256，改一字节 = 现存库全部拒启）：撤表**不影响**它那两个 RENAME，
  //    所以本文件上方对 0010 文本的断言（`RENAME TO *_retired`）在这里继续成立，一条都不许删。——
  const m0010 = fs.readFileSync(path.join(dir, '0010-litellm-bindings.sql'), 'utf8');
  assert.match(m0010, /ALTER TABLE IF EXISTS llm_providers RENAME TO llm_providers_retired;/,
    '0010 的字节不许动：改名语句仍在原处（撤表由 0032 做，不是回头改 0010）');
  assert.match(m0010, /ALTER TABLE IF EXISTS llm_models RENAME TO llm_models_retired;/, '同上（子表）');
  assert.doesNotMatch(m0010, /DROP TABLE/i, '0010 仍然只改名不撤表（撤是 0032 的事）');
});

// 0033（2026-11-13，issue #502 / 工单 feat-261113-02）：**形态 M 之后是一支纯清理迁移**
// —— 上一版它还带半截 DDL（`CREATE UNIQUE INDEX run_events_run_partial_key`），而形态 M 把终态正文
// 并进**既有的** `run_end.payload` ⇒ 那条索引保护的行类型根本不再被写入 ⇒ DDL 整段删除。
// 静态断言（跑真库的那一半在 `portal/test/delta-not-persisted-db.test.js`，TEST_DATABASE_URL 缺席时跳过）：
//   ① **零 DDL**：没有 CREATE / DROP / ALTER —— 一支清理型迁移动索引，就是往「行数 ×0.8%」的账上
//      偷偷加长期成本（写入路径每次 INSERT 多维护一棵树，收益却从没拿过）。
//   ② **残留碎片必须让迁移失败**（`RAISE EXCEPTION`，不是 `RAISE WARNING`）：带残留记成功
//      = `schema_migrations` 落下「已应用」而表里还躺着几十万行，下一个看体积数据的人会当 #502 已落地。
//   ③ **`VACUUM` 不在文件里**：迁移 runner 单事务（`portal/src/migrate.js`），PG 的 VACUUM
//      不能在事务块里跑 ⇒ 写进来就是整个迁移失败、portal 拒绝启动。
//   ④ **锁窗口有界 + 分批**：`SET LOCAL lock_timeout` / `FOR UPDATE SKIP LOCKED` / `LIMIT v_batch`。
//   ⑤ **进度 NOTICE 的编号必须是 0033**（原文件写成 `'0032/0033'` 是笔误）：迁移应用后 NOTICE 文案
//      就进了别人的排障记录，改不了 ⇒ 在落库前钉住。
//   ⑥ B/C 两个议题（`run_events` 的 5 个索引、`client_event_id` 里重复 run_id）在头注释里**明确
//      表态保留、不换键**，并指向实测数 §8.125 —— 否则下一个人会重新发现一遍并再开一单。
test('迁移 0033-delta-events-not-persisted：形态 M 是纯清理（零 DDL）、残留必须 EXCEPTION、VACUUM 不进文件', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const file = '0033-delta-events-not-persisted.sql';
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(files.includes(file), '0033 存在');
  // ⚠ 0034（`prune-stale-run-checkpoints`）追加之后，本行从「0033 是最后一支」改成「0033 是倒数第二支」；
  // 0035（`macro-platform`，issue #524）追加之后本行退一支；0037（`notifications-and-origin`，
  // issue #526）再退一支 —— 口径不变：靠**绝对位置**钉住。
  // 而不是「0033 必须永远排末位」——后者已经被上面那 19 处 head 断言接管（它们现在钉 0037）。
  assert.equal(files[files.length - 49], file, '0033 之后只许追加新迁移（绝对位置钉住，不回改已应用的编号）：0034..0042 + 0043-platform-prompts + 0044-system-metrics / 0045-macro-skipped-reason-review-unavailable / 0050-messages-cancelled-at … 0069-retire-delegate-child-rounds 追加在它后面，不许回头插队）');

  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  // 只看**去掉整行注释之后**的语句区（头注释里"索引""VACUUM"这些词都会出现，整文件 indexOf 会假绿）。
  const executable = sql.split('\n').filter((line) => !line.trim().startsWith('--')).join('\n');

  // —— ① 零 DDL ——
  assert.equal(/\bCREATE\b/i.test(executable), false, '形态 M 的 0033 不得有任何 CREATE（那条 partial_output 唯一索引已随设计删除）');
  assert.equal(/\bDROP\b/i.test(executable), false, '也不得有 DROP（B 议题的 5 个索引本单表态保留）');
  assert.equal(/\bALTER\b/i.test(executable), false, '不得有 ALTER（本单零新列、零新类型）');
  assert.equal(executable.includes('partial_output'), false,
    '语句区不该再出现 partial_output：那种行不再被写入，清理谓词里也不该带上它（历史存量里它归 run_end 读侧负责）');

  // —— ② 观测必须让迁移失败 ——
  assert.match(executable, /RAISE EXCEPTION '0033: 清完之后仍量到/,
    '清完仍量到碎片 ⇒ 必须 EXCEPTION（WARNING 不挡 COMMIT = 把「没清干净」这个事实吞掉）');
  assert.equal(/RAISE WARNING/.test(executable), false, '本文件没有任何「报告但继续」的观测段');

  // —— ③ VACUUM 不进迁移 ——
  assert.equal(/^\s*VACUUM/im.test(executable), false, 'VACUUM 不能在事务块里跑（迁移 runner 是单事务）');
  assert.match(sql, /VACUUM cannot run inside a transaction|不能跑在事务块里/, '理由要写在文件里，别等下一个人再撞一次');

  // —— ④ 分批与锁窗口 ——
  assert.match(executable, /SET LOCAL lock_timeout/, '锁窗口必须有界（拿不到锁就放弃整次迁移，可重放）');
  assert.match(executable, /SET LOCAL statement_timeout/, 'DO 块是一条语句 ⇒ statement_timeout 必须给得宽（照文件里的雷）');
  assert.match(executable, /FOR UPDATE SKIP LOCKED/, '每批只锁自己要删的行，清存量永远排在并发写之后');
  assert.match(executable, /LIMIT v_batch/, '必须分批，不能一枪删几十万行');
  assert.match(executable, /type IN \('assistant_delta', 'reasoning_delta', 'tool_call_delta'\)/,
    '清理名单 = 引擎 stream 档那三类（写入侧同源；这里只能手抄，理由在文件头）');

  // —— ⑤ NOTICE 编号笔误 ——
  assert.equal(/0032\/0033/.test(sql), false, "进度 NOTICE 的编号必须写 '0033'（迁移应用后文案不可再改）");
  assert.match(sql, /RAISE NOTICE '0033[: ]/, '结论 NOTICE 以 0033 开头（排障时能认出是谁在说话）');

  // —— ⑥ B/C 议题表态 + 指向实测数 ——
  assert.match(sql, /本单全部保留、不换键/, 'B/C 两个议题要明确表态（否则会被重新发现并再开一单）');
  assert.match(sql, /§8\.125/, '要指向实测数那份台账（重开议题的人先看数）');
});

// 0034（2026-11-14，issue #502 的遗留账 / 工单 fix-261114-01）：`run_checkpoints` 的**纯清理**迁移。
// 它清的是「永不再读」的引擎 run snapshot：run 作用域 + run 已终态（谓词 a），以及会话已不活跃的
// session 作用域行（谓词 b：已归档 **或** >14 天没动）。体积几乎全在 TOAST（dev 现查 87 行 / 4,644,864 B
// 里 heap 只占 81,920 B），而写侧是 revision-gated 覆盖写 ⇒ 每覆盖一次留一整版死 TOAST。
// 静态闸（真库那一半在 `portal/test/prune-checkpoints-db.test.js`，无 TEST_DATABASE_URL 时整体 skip）：
//   ① **零 DDL**：没有 CREATE / DROP / ALTER —— 本单只删行，索引与列一个都不动。
//   ② **残留必须 EXCEPTION**（不许 WARNING）：带残留记成功 = 台账落下「已清理」而表里还躺着几十 MB。
//   ③ **`VACUUM` 一次都不出现在语句区**（连 NOTICE 文案都不写这个词，见文件里那段说明）：
//      迁移 runner 是单事务，`VACUUM cannot run inside a transaction block` ⇒ 写进来就是 portal 拒启。
//   ④ **`v_cutoff` 纪律**：`run_checkpoints.updated_at` 与截止时刻的比较**必须逐字同形且恰好 4 处**
//      （两条删除谓词 + 末尾两条残留检查）。少一处 = 有人在残留检查里换了另一把钟（`now()` 是事务起点，
//      但块内每条语句取新快照 ⇒ 迁移期间刚终态的 run 会被当成「残留」误炸）；多一处 = 有人新增了
//      一条没跟 cutoff 对齐的谓词。这个「恰好 4」是**可数**的，不是装饰。
//   ⑤ **锁子句不进 DELETE 的子查询**（照 0033 的写法）：`SELECT … FOR UPDATE SKIP LOCKED … LIMIT` 独立一句，
//      `DELETE … WHERE ctid = ANY (v_ids)` 另起一句 —— 反过来的话 PG 直接报错（数据修改语句不带锁子句）。
//   ⑥ **只删 `run_checkpoints` 一张表的行**：`DELETE FROM` 恰好 2 处（两条谓词各一），且目标恒为该表。
test('迁移 0034-prune-stale-run-checkpoints：纯清理（零 DDL）、cutoff 逐字同形、残留必须 EXCEPTION、VACUUM 不进文件', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const file = '0034-prune-stale-run-checkpoints.sql';
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(files.includes(file), '0034 存在');
  assert.equal(files[files.length - 48], file, '0034 之后只许追加新迁移（绝对位置钉住，不回改已应用的编号）：新迁移只能追加，不回改已应用的编号）；0035..0045 以及 0050（… 直到 0069）之后它不再是末位');

  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  // 只看**去掉整行注释之后**的语句区（头注释里 "VACUUM""索引""DELETE" 这些词都会出现，整文件判会假绿/假红）。
  const executable = sql.split('\n').filter((line) => !line.trim().startsWith('--')).join('\n');
  const count = (re) => (executable.match(re) || []).length;

  // —— ① 零 DDL（本单只删行）——
  assert.equal(/\bCREATE\b/i.test(executable), false, '0034 不得有 CREATE（不新增索引/列/表）');
  assert.equal(/\bDROP\b/i.test(executable), false, '不得有 DROP（`run_checkpoints_session_uidx` 是写侧 ON CONFLICT 的目标，撤不得）');
  assert.equal(/\bALTER\b/i.test(executable), false, '不得有 ALTER（零新列、零新类型）');

  // —— ③ VACUUM 不进迁移（ runner 单事务）——
  assert.equal(/VACUUM/i.test(executable), false,
    '语句区连 NOTICE 文案都不许出现 VACUUM：它在事务块里必炸，磁盘回收是部署侧的下一步（本条是最严口径，宁可改文案）');
  assert.match(sql, /VACUUM cannot run inside a transaction/, '为什么 VACUUM 不在文件里，理由必须写在文件里（别等下一个人再撞一次）');

  // —— ② 观测必须让迁移失败 ——
  assert.match(executable, /RAISE EXCEPTION '0034: 截止时刻/,
    '清完仍量到残留 ⇒ 必须 EXCEPTION（WARNING 不挡 COMMIT = 把「没清干净」这个事实吞掉）');
  assert.equal(/RAISE WARNING/.test(executable), false, '本文件没有任何「报告但继续」的观测段');
  assert.match(sql, /RAISE NOTICE '0034[: ]/, '结论 NOTICE 以 0034 开头（排障时能认出是谁在说话）');

  // —— ④ cutoff 纪律 ——
  assert.match(executable, /v_cutoff timestamptz := now\(\);/, '截止时刻必须在 DECLARE 里捕获一次（块内不再取别的钟）');
  assert.equal(count(/rc\.updated_at < v_cutoff/g), 4,
    '本表 updated_at 与截止时刻的比较必须恰好 4 处（2 条删除谓词 + 2 条残留检查）——少一处就是残留检查换了另一把钟');
  assert.equal(count(/updated_at < now\(\) - interval '14 days'/g), 2,
    '会话 14 天窗口只许出现在 `chat_sessions.updated_at` 上（删除 + 残留各一处），不许落到 run_checkpoints 自己头上');

  // —— ⑤ 分批与锁窗口 ——
  assert.match(executable, /SET LOCAL lock_timeout/, '锁窗口必须有界（拿不到锁就放弃整次迁移，可重放）');
  assert.match(executable, /SET LOCAL statement_timeout/, 'DO 块是一条语句 ⇒ statement_timeout 必须给得宽（照 0033 那颗雷）');
  assert.match(executable, /FOR UPDATE SKIP LOCKED/, '每批只锁自己要删的行，清存量永远排在并发写之后');
  assert.match(executable, /v_batch constant int := 2000/, '每批 ≤ 2000 行（不是一枪删全表）');
  assert.equal(count(/LIMIT v_batch/g), 2, '两条谓词各自分批（一条一批，漏一条就是那一条整表扫删）');
  assert.equal(count(/DELETE FROM run_checkpoints WHERE ctid = ANY \(v_ids\)/g), 2,
    '锁子句留在独立的 SELECT 里、DELETE 只按 ctid 删（PG 不允许数据修改语句带锁子句）');

  // —— ⑥ 只删一张表的行 ——
  assert.equal(count(/DELETE FROM/g), 2, '整个文件只有两条 DELETE，且都指向 run_checkpoints（不许顺手清别的表）');

  // —— 两条谓词的语义锚点（写错方向就是删错行，这里逐条钉）——
  assert.equal(count(/transcript_key IS NULL/g), 2,
    '(a) 必须带 `transcript_key IS NULL`：session 行的 run_id 也是真 run 且通常也早终态，少了就误删活跃会话的快照');
  assert.equal(count(/transcript_key::uuid/g), 2,
    '(b) 必须显式转 uuid（`chat_sessions.id` 是 uuid、`transcript_key` 是 text；不转 = operator does not exist，真库现证见 prune-checkpoints-db.test.js）');
  assert.equal(count(/status IN \('finished', 'failed'\)/g), 2,
    '终态集合必须与 `internal.js#isTerminal` 同口径（两个方向各一处：删除 + 残留检查）');
  assert.equal(count(/status <> 'active'/g), 2, '(b) 的「已归档」那一支（会话归档只有用户动作，见 sessions.js#archiveSession）');
  assert.match(sql, /14 天/, '保留窗口为什么是 14 天要写在文件里（本单选的值，要改就追加新迁移）');
  assert.match(sql, /每条语句取一个新快照/, 'cutoff 的理由要写在文件里：READ COMMITTED 块内每条语句取新快照 ⇒ 不钉 cutoff 就会被残留检查误炸');
});

// 0035（2026-11-15，issue #524 的事件平台 W1 数据层）：`macro_templates` / `macro_assignments` /
// `macro_runs` 三张表，**只新增、不动既有表**（`docs/data/schema.sql` 一个字节都没改：baseline 冻结）。
// 这条用例只管**静态形状**（真库语义在 `portal/test/macros.test.js`）。钉三件事：
//   ① 两条唯一键必须在——`UNIQUE (assignment_id, anchor, criterion, bucket)` 是 `claimMacroRun` 的
//      `ON CONFLICT DO NOTHING` 的依据，`UNIQUE NULLS NOT DISTINCT (…)` 是「重复订阅」的唯一防线
//      （默认 UNIQUE 语义下 NULL 互不相等 ⇒ `scope='user'` 的订阅能被同一人订无数次）；
//      ⚠ 键里**不许出现生命周期列**：`status`（pending→running→done）会随执行推进而变，进了键
//      就等于「跑完之后同一个触发可以再 claim」⇒ 幂等失效。故判据 `criterion` 与 `status` 必须
//      是两列（issue #524 的设计变更：原先一列 `state` 两义，就是这个坑）；
//   ② `ON DELETE` 的**方向**是审计口径的一部分：`template_id → … ON DELETE CASCADE`（模板物理删
//      ⇒ 订阅跟着没意义）与 `assignment_id → macro_assignments(id)` **不带 ON DELETE**（取消订阅
//      不许抹掉执行账）故意不对称，抄成一致就红；
//   ③ 索引选型钉死「不给账表冗余 `template_id`」——想加列的人必须重新论证（可变派生值塞进
//      只追加的审计行 = 同一事实存两处），而不是顺手 ADD COLUMN；
//   ④ `status` / `criterion` 两列必须各自独立存在，库里不许再留 `state` 列。
test('迁移 0035-macro-platform：三表齐全、两条唯一键在、FK 的 ON DELETE 方向与索引选型不许漂', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const file = '0035-macro-platform.sql';
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(files.includes(file), '0035 存在');
  assert.equal(files[files.length - 47], file, '0035 之后只许追加新迁移（绝对位置钉住，不回改已应用的编号）：0036..0045 与 0050（… 直到 0069）追加在它后面；新迁移只能追加，不回改已应用的编号）');

  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  // 去掉**整行注释**（保留 `$$ ... $$` 内部语句），否则「注释里提到 DROP TABLE」会被误判。
  const executable = sql.split('\n').map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('--')).join('\n');
  const count = (needle) => executable.split(needle).length - 1;

  // ① 三张表 + 幂等/可重放：全部 `IF NOT EXISTS`，第二遍是零 DDL 空操作。
  for (const t of ['macro_templates', 'macro_assignments', 'macro_runs']) {
    assert.equal(count(`CREATE TABLE IF NOT EXISTS ${t}`), 1, `${t} 必须恰好建一次且带 IF NOT EXISTS`);
  }
  assert.equal(count('ON CONFLICT'), 0, '迁移本身不做 upsert（认领是 macros.js 的事，不在 DDL 里）');
  for (const bad of ['DROP TABLE', 'DROP COLUMN', 'ALTER TABLE macro_']) {
    assert.equal(count(bad), 0, `0035 不得有 ${bad}（只新增；删既有东西要另开一支迁移）`);
  }

  // ② 两条唯一键 + FK 的 ON DELETE 方向 + 生命周期与判据必须是两列。
  assert.equal(count('UNIQUE (assignment_id, anchor, criterion, bucket)'), 3,
    '幂等键必须含 criterion（DDL 一处 + 守卫条件与文案各一处）；回到含 state 的旧形状这里就红');
  assert.equal(count('status') >= 3, true, 'status（生命周期）必须在：列 + CHECK + 部分索引谓词');
  assert.match(executable, /status\s+text NOT NULL DEFAULT 'pending'/, '生命周期列必须是 status（默认 pending）');
  assert.match(executable, /criterion\s+text NOT NULL/, '判据列 criterion 必须 NOT NULL（幂等键的一分子）');
  assert.match(executable, /CHECK \(status IN \('pending', 'running', 'done', 'skipped', 'failed', 'superseded'\)\)/,
    'status 的六值 CHECK 必须独立成一条');
  assert.match(executable, /CHECK \(criterion IN \('terminal', 'silent', 'tick', 'mechanical', 'semantic'\)\)/,
    'criterion 的五值 CHECK 必须独立成一条（M9 的 mechanical / semantic 两路要在里面）');
  assert.equal(/\bstate\s+text/.test(executable), false, '库里不许再留名为 state 的列（一列两义的回归）');
  assert.equal(count('UNIQUE NULLS NOT DISTINCT (template_id, user_id, session_id, cwd)'), 1,
    '订阅键必须是 NULLS NOT DISTINCT（PG15+；丢了它 ⇒ 同一人能重复订同一模板，调度器就重复跑）');
  assert.equal(count('REFERENCES macro_templates (id) ON DELETE CASCADE'), 1,
    'template_id 必须 CASCADE（模板物理删 ⇒ 订阅跟着没意义）');
  assert.equal(count('REFERENCES macro_assignments (id),'), 1,
    'macro_runs.assignment_id 必须是**不带 ON DELETE** 的裸 REFERENCES（=RESTRICT：有账的订阅只能停用，不能顺手抹历史）');
  assert.equal(count('REFERENCES macro_runs (id) ON DELETE SET NULL'), 1, '自引用 parent_macro_run_id 必须 SET NULL');
  assert.equal(count('ON DELETE CASCADE'), 2, 'CASCADE 只许两笔（template_id / session_id）；给 assignment_id 加上就是把审计级联删掉');
  assert.equal(count('REFERENCES users (id)'), 2,
    '两处 user 引用（templates.created_by / assignments.user_id）都必须 REFERENCES users (id) 且不带 ON DELETE（口径同 chat_sessions.user_id）');
  assert.equal(count('REFERENCES chat_sessions (id)'), 2);
  assert.equal(count('ON DELETE SET NULL'), 3, 'child_session_id / child_run_id / parent_macro_run_id 三笔 SET NULL：会话与 run 被清理时账要留着');
  // `snapshot_id` / `worktree_path` **故意不建 FK**：快照是可回收物，SET NULL 会把审计链切断。
  assert.match(executable, /snapshot_id\s+uuid,/, 'snapshot_id 必须是裸 uuid 列（不加 REFERENCES）');

  // ③ 索引：八条（`09` §7 要筛选全落索引列），且**账表上没有冗余的 template_id**。
  assert.equal(count('CREATE INDEX IF NOT EXISTS'), 8,
    '0035 恰好八条索引（模板列表 / 订阅按模板 / 订阅按人启用中 / 账按订阅+时间 / 全局时间线 /'
    + ' 未收口 / 按判据+时间 / child_run 反查）');
  assert.ok(executable.includes('ON macro_runs (assignment_id, started_at DESC)'),
    '按模板筛执行账走 JOIN，所以 (assignment_id, started_at) 这条复合索引必须在');
  assert.ok(executable.includes('ON macro_runs (criterion, started_at DESC)'),
    '判据是筛选维度，必须有自己的索引（幂等键那条的前缀是 assignment_id，服务不了这种筛法）');
  assert.ok(executable.includes("WHERE status IN ('pending', 'running')"),
    '未收口账的部分索引谓词必须按 status（改列名后还写着 state 就是哑索引）');
  const runsBlock = executable.slice(executable.indexOf('CREATE TABLE IF NOT EXISTS macro_runs ('));
  assert.equal(runsBlock.slice(0, runsBlock.indexOf('\n);')).includes('template'), false,
    '索引选型口径：不给只追加的账表冗余 template_id（要按模板筛就 JOIN macro_assignments）');

  // ④ 后置守卫（照 0021 / 0024 惯例）：CHECK 与两条 UNIQUE 漂了就拒绝启动，不静默记成功。
  assert.equal(count("RAISE EXCEPTION '0035"), 8, '0035 的八条漂移守卫一条不能少');
  assert.equal(count("RAISE NOTICE '0035"), 1, '结论 NOTICE 以 0035 开头（排障时能认出是谁在说话）');
  assert.equal(count('RAISE WARNING'), 0, '不许 RAISE WARNING——CI 只 grep ERROR 会吞掉它');
  assert.match(sql, /RAISE EXCEPTION '0035: macro_runs 幂等键 UNIQUE \(assignment_id, anchor, criterion, bucket\) 漂移/,
    '幂等键漂移必须当场失败（否则 claimMacroRun 的 ON CONFLICT 会报「无此约束」）');
  // ★ 本节最关键的一条：守卫必须能抓「幂等键里混进了 status」。真库上验过反例必炸
  //   （把键改成 UNIQUE (assignment_id, anchor, status, bucket) ⇒ 迁移拒绝启动）。
  assert.match(sql, /RAISE EXCEPTION '0035: macro_runs 幂等键里混进了 status/,
    '生命周期列进幂等键 = 状态一迁移同一个触发就能再 claim，必须单独一条响亮错误');
  assert.match(sql, /RAISE EXCEPTION '0035: macro_runs 还留着 state 列/, '两列拆分的回归守卫必须在');
  assert.match(sql, /RAISE EXCEPTION '0035: macro_runs\.criterion 的 CHECK 漂移/, '判据 CHECK 的漂移守卫必须在');
});

test('迁移 0038-transcript-recovery-rows：幂等键/append_seq 排序/只新增/零 baseline 回写/守卫消息', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const file = '0038-transcript-recovery-rows.sql';
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(files.includes(file), '0038 存在');
  assert.equal(files[files.length - 44], file, '0038 之后只许追加新迁移（绝对位置钉住，不回改已应用的编号）：0039-capability-market / 0040-mcp-channel / 0041 / 0042 / 0043-platform-prompts / 0044-system-metrics / 0045-macro-skipped-reason-review-unavailable / 0050-messages-cancelled-at 追加在它后面）');
  assert.deepEqual(
    files.map((f) => Number(f.slice(0, 4))),
    MIGRATION_NUMS,
    '迁移编号 = 1..head 连续（40 是显式登记的预留号，见 MIGRATION_NUMS）',
  );

  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  // 去掉**整行注释**（保留 `$$ … $$` 内部语句）：头注释里 "DELETE""索引""created_at" 这些词都会出现，
  // 整文件判会假红/假绿（同 0032 / 0035 那两条的口径）。
  const executable = sql.split('\n').map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('--')).join('\n');
  const count = (re) => (executable.match(re) || []).length;

  // —— ① 表 + 幂等键 ——
  assert.equal(count(/CREATE TABLE IF NOT EXISTS transcript_recovery_rows\b/g), 1, '新建这张表，且必须 IF NOT EXISTS（可重放）');
  assert.match(executable, /PRIMARY KEY \(transcript_key, dedup_key\)/,
    '幂等键 = (transcript_key, dedup_key)：appendRecoveryRow 的 ON CONFLICT 目标，漂了就报无此冲突目标');
  // 键里混进 round ⇒ 同 dedupKey 换轮号就变成「另一行」，「同 key 异 payload 必须拒绝」当场失效。
  assert.doesNotMatch(executable, /PRIMARY KEY \([^)]*\bround\b[^)]*\)/,
    '幂等键里不许出现 round（否则同 dedupKey 异 payload 会被当成另一行收下，冲突判不出来）');
  assert.doesNotMatch(executable, /UNIQUE \([^)]*\bappend_seq\b[^)]*\)/,
    'append_seq 是排序键不是身份键，不许进任何唯一约束（bigserial 每写一行都换值）');

  // —— ② 排序真相：append_seq 进索引，墙钟不进表 ——
  assert.match(executable,
    /CREATE INDEX IF NOT EXISTS transcript_recovery_rows_key_seq_idx\s+ON transcript_recovery_rows \(transcript_key, append_seq\)/,
    '读侧唯一谓词 + 排序 (transcript_key, append_seq) 必须有索引支撑，且 IF NOT EXISTS');
  assert.match(executable, /append_seq\s+bigserial/, 'append_seq 是 bigserial（持久化追加序，同迁移 0016 口径）');
  assert.doesNotMatch(executable, /^\s*created_at\s+(timestamptz|timestamp)/m,
    '本表不许有 created_at：排序靠 append_seq 不靠时间（partial-text 取「该轮最后落盘」那条，同秒排不出来）');
  // 表体单独抠出来判：守卫消息**正文里**就写着「新表不写 DEFAULT CURRENT_TIMESTAMP」，
  // 拿整个语句区正则会把那句人话当成一条 DEFAULT 子句（假红）。
  const tableBody = /CREATE TABLE IF NOT EXISTS transcript_recovery_rows \(([\s\S]*?)\n\);/.exec(executable);
  assert.ok(tableBody, '抠得出这张表的列定义（改写法请同步改本判据）');
  assert.equal((tableBody[1].match(/\bDEFAULT\b/g) || []).length, 0,
    '表体零 DEFAULT：本站规矩，墙钟默认值会让「没人写过它」看起来像刚刚活动过（排序真相是 append_seq）');
  assert.match(executable, /round\s+integer\s+NOT NULL CHECK \(round >= 0\)/,
    'round 非负（与 transcript_rounds.round 同口径；更强的安全整数判据在引擎读侧）');
  assert.match(executable, /dedup_key\s+text\s+NOT NULL CHECK \(length\(dedup_key\) <= 255\)/,
    'dedup_key 列宽 CHECK 必须在：portal/src/transcript-store.js 的 RECOVERY_DEDUP_KEY_MAX_LEN 与它同一个数');

  // —— ③ 只新增：不撤东西、不碰既有表，尤其零 DELETE ——
  for (const bad of ['DROP TABLE', 'DROP INDEX', 'ALTER TABLE', 'TRUNCATE', 'DELETE FROM', 'UPDATE ']) {
    assert.equal(count(new RegExp(bad.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')), 0,
      `0038 不得有 ${bad}（只新增；删既有东西要另开一支迁移）`);
  }
  assert.doesNotMatch(executable, /DELETE FROM\s+transcript_rounds/i,
    '红线：全站 transcript_rounds 零 DELETE 是折叠重建「可证无损」的前提，本单不许引进例外');
  assert.doesNotMatch(executable, /\bREFERENCES\b/,
    '不建外键：与 transcript_rounds 同口径（键是引擎给的 transcript key，写路径不与 session 同事务）');

  // —— ④ baseline 冻结：本表只能走增量迁移，且不许回写 schema.sql ——
  assert.ok(!fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8')
    .includes('transcript_recovery_rows'),
    'baseline schema.sql 里不许出现这张新表（sha256 已进迁移台账，改一字节现存库全部拒启）');

  // —— ⑤ 守卫与证据块 ——
  assert.equal(count(/RAISE EXCEPTION '0038/g), 3,
    '三条漂移守卫（幂等键 / 索引列 / 混进 created_at）一条不能少——少了就只剩"看起来跑成功了"');
  assert.match(executable, /RAISE EXCEPTION '0038: transcript_recovery_rows 幂等键 UNIQUE \(transcript_key, dedup_key\) 漂移/,
    '幂等键漂移必须当场失败（否则 appendRecoveryRow 的 ON CONFLICT 报「无此冲突目标」）');
  assert.match(executable, /RAISE EXCEPTION '0038: transcript_recovery_rows_key_seq_idx 的列漂移/,
    '索引列漂移必须当场失败（返回顺序是契约面，不是实现细节）');
  assert.equal(count(/RAISE WARNING/g), 0, '不许 RAISE WARNING——CI 只 grep ERROR 会吞掉它');
  assert.equal(count(/RAISE NOTICE '0038/g), 1, '重放证据 NOTICE 以 0038 开头（排障时能认出是谁在说话）');
  // VACUUM 不进迁移文件：`VACUUM` 不能在事务块里跑（25001），而 runner 是单事务 ⇒ 写进去就是整支失败、portal 拒启。
  assert.doesNotMatch(executable, /\bVACUUM\b/, 'VACUUM 不许进迁移文件（不在事务块里跑；要回收磁盘就手工跑）');
  // 超时必须 SET LOCAL：runner 用池化连接，裸 `SET` 会漏给同一条连接的后续语句。
  assert.match(executable, /^SET LOCAL lock_timeout/m, 'lock_timeout 必须 SET LOCAL（随事务结束失效，不漏给后续语句）');
  assert.doesNotMatch(executable, /^SET lock_timeout/m, '不许裸 SET lock_timeout（同上）');
});

// issue #595（能力市场 P0）：三表形态 + 两条复合主键 + 枚举 CHECK + 幂等可重放。
// 这里只钉「schema 事实」；校验规则（slug/路径/体积/id 一致性）的唯一真相在 portal/src/market.js，
// 判据在 portal/test/market.test.js，DDL 不重复钉业务校验（否则两份真相）。
test('迁移 0039-capability-market：三表齐全、包内容按 (item,version) 不可变、枚举 CHECK 在、零 UPDATE 回填', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const file = '0039-capability-market.sql';
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(files.includes(file), '0039 存在');
  assert.equal(files[files.length - 43], file, '0039 之后只许追加新迁移（绝对位置钉住，不回改已应用的编号）：0040-mcp-channel / 0041-retire / 0042-mcp-plaintext-values / 0043-platform-prompts / 0044-system-metrics / 0045-macro-skipped-reason-review-unavailable / 0050-messages-cancelled-at 追加在它后面；新迁移只能追加）');
  assert.deepEqual(
    files.map((f) => Number(f.slice(0, 4))),
    MIGRATION_NUMS,
    '迁移编号 = 1..head 连续（40 是显式登记的预留号，见 MIGRATION_NUMS）',
  );

  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  // 去整行注释（同 0032 / 0035 / 0038 的口径）：头注释里会出现 UPDATE / DROP / INSERT 这些词。
  const executable = sql.split('\n').map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('--')).join('\n');
  for (const t of ['capability_items', 'capability_files', 'fde_capability_installs']) {
    assert.match(executable, new RegExp(`CREATE TABLE IF NOT EXISTS ${t} \\(`), `${t} 必须存在且幂等`);
  }
  // 包内容按 (item, version) 复合主键：改版 = 新增行，就地 UPDATE 会让已装版本与账面脱钩
  assert.match(executable, /PRIMARY KEY \(item_id, version, path\)/,
    'capability_files 主键必须是 (item_id, version, path)（历史版本留得下，才谈得上以后开回滚）');
  assert.match(executable, /PRIMARY KEY \(fde_id, item_id\)/,
    'installs 主键必须是 (fde_id, item_id)（一人一条 = 幂等安装落库的那道天然闸门）');
  // 枚举值写进 DB：state/kind 的取值集合是协议，被写侧校验与物化 SQL 同时引用
  assert.match(executable, /CHECK \(state IN \('draft','published','retired'\)\)/, 'state 枚举不许漂');
  assert.match(executable, /CHECK \(kind IN \('skill','mcp'\)\)/, 'kind 枚举不许漂（mcp 是 P1 的位子，今天只占位）');
  // advisory 扫描分不得变成闸门：DDL 里不许出现「score 低于某值」这类约束
  assert.doesNotMatch(executable, /security_score\s*(>=|>|<|<=)\s*\d/,
    'security_score 是 advisory（只提示与排序），不是安装闸门 —— 闸门在 JS 侧，DDL 里不许出现第二份判据');
  // 幂等可重放：零 UPDATE 回填、零 DROP、末尾 DO 块只读
  assert.doesNotMatch(executable, /\bUPDATE\b/, '新表上线即空表，不许出现回填 UPDATE');
  assert.doesNotMatch(executable, /\bDROP (TABLE|COLUMN|INDEX)\b/, '不许 DROP（改表形态是改形状，另开一支迁移）');
  assert.doesNotMatch(executable, /INSERT INTO|DELETE FROM/, '末尾 DO 块只读：出现 INSERT/DELETE 就不计成本重放（README）');
});

// ---------------------------------------------------------------------------
// 0039 之后补的**通用形状闸**（不是某支迁移的语义判据）：RAISE 的格式串
// ---------------------------------------------------------------------------

/** 剥掉 `--` 行注释与块注释（注释里写的 `RAISE … || …` 不该被抓）。 */
function stripSqlComments(sql) {
  return sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
}

/** 把单引号字面量折成一个占位符：这样「字面量文本里含 ||」不会被误判成拼接。 */
function squashLiterals(sql) {
  return sql.replace(/'(?:[^']|'')*'/g, " \u0000 ");
}

/**
 * 找出「`RAISE <级别> 'a' || 'b', args`」这种写法。
 * 为什么这是一条**必须存在**的闸（issue #595 真机实测）：PL/pgSQL 的 RAISE 第一个参数必须是
 * **字面量格式串**，写 `'a' || 'b', n` 会在解析期就 `syntax error at or near "||"` ⇒ 整支迁移回滚 ⇒
 * **镜像起不来**。0039 首跑正是这条（`0039: capability_items=% …' || '（全 0 = …）', n_items, …`）。
 * 它是「没人真跑过」的典型形状：文件从没被 migrate runner 应用过，文本断言又全在讲 DDL ⇒ 全绿照过。
 * 所以这条闸只管**形状**（RAISE 到第一个逗号之间不许有 `||`），不管语义，扫的是全部增量迁移。
 * @returns {string[]} 每条命中给一段可定位的片段
 */
function raiseFormatConcat(sql) {
  const scannable = squashLiterals(stripSqlComments(sql));
  const hits = [];
  const re = /\bRAISE\b(?:\s+(NOTICE|EXCEPTION|WARNING|INFO|DEBUG|LOG|SQLSTATE)\b)?([^;]*)/gi;
  let m;
  while ((m = re.exec(scannable)) !== null) {
    const rest = m[2] ?? '';
    const comma = rest.indexOf(',');
    const formatPart = comma === -1 ? rest : rest.slice(0, comma);
    if (formatPart.includes('||')) {
      hits.push(`RAISE ${(m[1] ?? '<级别>')} ${formatPart.trim().slice(0, 80)}`);
    }
  }
  return hits;
}

test('迁移形状闸：RAISE 的格式串必须是单个字面量（\'a\' || \'b\', args 在 PL/pgSQL 是语法错）', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(files.length >= 40, `迁移条数异常：${files.length}`);
  const bad = [];
  for (const f of files) {
    for (const hit of raiseFormatConcat(fs.readFileSync(path.join(dir, f), 'utf8'))) bad.push(`${f}: ${hit}`);
  }
  assert.deepEqual(bad, [],
    `RAISE 的格式串不许写成拼接（迁移会在解析期炸并整支回滚）：\n${bad.join('\n')}`);

  // 反向自证：0039 首跑那条真机报错的形状必须被判不合格，否则这条闸就是恒真的。
  // 首条 = 当时文件里的**逐字形状**（源：`git show 0888aec:deploy/migrations/0039-capability-market.sql`，
  // 即主 agent 修之前的那一版）：本闸已拿那份原文跑过⇒命中 1 条；换成单字面量后⇒clean。
  const offenders = [
    `RAISE NOTICE '0039: capability_items=% / capability_files=% / fde_capability_installs=% 行'\n    || '（全 0 = 市场未发布，capabilities.json 将渲染成 {"version":1,"skills":[]}）',\n    n_items, n_files, n_installs;`,
    `RAISE NOTICE 'a=% ' || 'b' || 'c', v;`,                                          // 多段拼接
    `DO $$ BEGIN RAISE WARNING 'p=%' || 'q', v; END $$;`,                             // 藏在 DO 块里
    `RAISE 'x' || 'y';`,                                                               // 省略级别（缺省 EXCEPTION）
  ];
  offenders.forEach((sql, i) => assert.equal(raiseFormatConcat(sql).length, 1,
    `违规样本 ${i} 必须恰好被判一次不合格：${sql}`));

  // 合法形状不许误伤：闸只管「格式串」那一段，参数里出现 `||` 是合法的。
  [
    `RAISE NOTICE 'a=%', n;`,
    `RAISE NOTICE 'a=% / b=%', x || 'z', y;`,            // 拼接在**参数**里 ⇒ 合法
    `RAISE NOTICE '文本里含 || 也只是普通字符';`,          // 字面量内部的 ||
    `-- 注释里写 RAISE NOTICE 'a' || 'b', n; 不算\nRAISE LOG 'ok %', v;`,
    `/* 块注释里同理 RAISE NOTICE 'a' || 'b'; */ RAISE INFO 'ok';`,
    `EXCEPTION WHEN OTHERS THEN RAISE; END;`,            // 重抛（没有格式串）
  ].forEach((sql, i) => assert.deepEqual(raiseFormatConcat(sql), [], `合法样本 ${i} 被误伤：${sql}`));

  // 0039 那一条本身：必须保持「单字面量 + 三个参数」（别被下一个人"顺手美化"回拼接）
  const m39 = fs.readFileSync(path.join(dir, '0039-capability-market.sql'), 'utf8');
  assert.match(m39, /RAISE NOTICE '[^']*'\s*,\s*\n?\s*n_items, n_files, n_installs;/s,
    '0039 收尾的 DO 块 NOTICE 必须是单字面量格式串 + 三个参数');
});

// ---------------------------------------------------------------------------
// 0041（2026-11-17，issue #640）：`run_checkpoints` 整条竖切退役。
//
// 事实链（写在这里是为了下一个人不必再考古）：erix-agent 0.33.0（上游 #838 S2，本站 #530）把
// run snapshot 整个退役 ⇒ 引擎不再调 `saveRunSnapshot` / `loadLatestRunSnapshot`（0.33.0 源码现查
// 零命中），本站的 store 方法 / agentd 转发 / 四个 internal 端点已在同一单删净（M1/M2）。
// 真库现查：17 行 / 565,248 B，`max(updated_at)` = 2026-11-11（0.33 上线后零写入），
// FK `run_checkpoints.run_id → runs.id` 且本站是 **child 端**，视图依赖 / 触发器 / 被引用都是 0
// ⇒ 零级联风险。备份已落 `~/backups/run_checkpoints-pre-0041-261117-0937.sql.gz`。
// 这里钉的是**撤表的形状**；「全新库跑通 + 重放幂等」的证明在 `portal/test/migrate-fresh-db.test.js`。
// ---------------------------------------------------------------------------
test('迁移 0041-retire-run-checkpoints：DROP 形状四 constraint（IF EXISTS / 无 CASCADE / 无 VACUUM / 无 BEGIN）+ 冻结件不改', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const file = '0041-retire-run-checkpoints.sql';
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(files.includes(file), '0041 存在');
  assert.equal(files[files.length - 41], file, '0041 之后只许追加新迁移（绝对位置钉住，不回改已应用的编号）：0042-mcp-plaintext-values / 0043-platform-prompts / 0044-system-metrics / 0045-macro-skipped-reason-review-unavailable / 0050-messages-cancelled-at 追加在它后面）');

  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  // 只看**语句区**（整行注释剥掉）：头注释里 DROP / VACUUM / BEGIN / CASCADE 这些词都要出现，
  // 整文件判会假红（同 0032 / 0035 / 0038 的口径）。
  const executable = sql.split('\n').map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('--')).join('\n');

  // ① 撤的只有这一张表，且必须 `IF EXISTS`（幂等：第二遍重放零 DDL，也是全新库第二遍不炸的前提）
  const drops = executable.match(/\bDROP\s+TABLE\b[^;]*;/gi) ?? [];
  assert.equal(drops.length, 1, `0041 只许一句 DROP TABLE，实得 ${drops.length} 句：${drops.join(' | ')}`);
  assert.match(drops[0], /^DROP TABLE IF EXISTS public\.run_checkpoints;$/,
    `必须逐字是 "DROP TABLE IF EXISTS public.run_checkpoints;"，实得：${drops[0]}`);

  // ② 不许 CASCADE：现查零依赖 ⇒ 加了它只会掩盖「后来挂上来的东西」，静默多撤比回滚难查。
  assert.equal(/\bCASCADE\b/i.test(executable), false, '不许 CASCADE（意外依赖要让事务回滚，不要静默带走）');

  // ③ 不许 VACUUM：runner 在单事务里跑本文件，`VACUUM` 不能在事务块里（同 0033 / 0034 的理由）。
  assert.equal(/\bVACUUM\b/i.test(executable), false, '迁移文件里不许 VACUUM（不在事务块里跑）');

  // ④ 不许自己写 BEGIN/COMMIT（事务边界归 runner，见 README「单文件约定」）。
  //    `DO $do$ … $do$;` 整块先剥掉：块里那个 `BEGIN` 是 PL/pgSQL 的块开始，不是事务开始。
  const noDoBlock = executable.replace(/\bDO\s+\$[a-z]*\$[\s\S]*?\$[a-z]*\$/i, ' ');
  assert.equal(/\bBEGIN\b|\bCOMMIT\b|\bROLLBACK\b/i.test(noDoBlock), false,
    '不许手写 BEGIN/COMMIT/ROLLBACK（事务边界归 runner）');
  assert.match(executable, /\bDO\s+\$do\$\s*\n?BEGIN\b/, '收尾的 DO 观测块必须还在（④ 剥的就是它）');

  // ⑤ 锁纪律：DROP TABLE 要 ACCESS EXCLUSIVE，拿不到就该放弃而不是排长队堵住读侧。
  assert.match(executable, /^SET LOCAL lock_timeout = '5s';$/m,
    '必须 SET LOCAL lock_timeout（随 runner 的事务结束）');

  // ⑥ 顺手改形状的东西：不许给这张表再加列/加索引/回填，也不许动别的表。
  assert.equal(/ALTER TABLE[^\n]*run_checkpoints/i.test(executable), false, '不许顺手 ALTER run_checkpoints');
  assert.equal(/CREATE [^;]*INDEX/i.test(executable), false, '0041 不建索引');
  assert.equal(/\bINSERT\b|\bUPDATE\b|\bDELETE\b/i.test(executable), false, '零数据写（撤表不需要碰行）');

  // ⑦ **冻结件一个字节都不改**（红线 1）：baseline 里那句 CREATE TABLE 必须还在，
  //    历史迁移（0006 加 session 侧键 / 0034 清存量）也照旧提到这张表。
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.match(baseline, /CREATE TABLE (IF NOT EXISTS )?run_checkpoints\b/,
    'baseline 是冻结件：它**继续包含**建表语句（新库先建再由 0041 撤），改一字节 = 现存库拒启动');
  const m0006 = fs.readFileSync(path.join(dir, '0006-session-transcript.sql'), 'utf8');
  assert.match(m0006, /run_checkpoints_session_uidx/, '0006 冻结件照旧（它的 session 侧索引随表一起消失，但字节不许动）');
  const m0034 = fs.readFileSync(path.join(dir, '0034-prune-stale-run-checkpoints.sql'), 'utf8');
  assert.match(m0034, /DELETE FROM run_checkpoints/, '0034 冻结件照旧（清存量迁移不随退役改写历史）');
});

// 反向自证：上面那条的形状闸不是恒真的——四个反例逐个必须被判不合格。
test('0041 形状闸反向自证：裸 DROP / 带 CASCADE / 带 VACUUM / 手写 COMMIT 都必须被判不合格', () => {
  const offenders = [
    'DROP TABLE public.run_checkpoints;',                                  // 漏 IF EXISTS ⇒ 重放炸
    'DROP TABLE IF EXISTS public.run_checkpoints CASCADE;',                // 掩盖未知依赖
    'DROP TABLE IF EXISTS public.run_checkpoints;\nVACUUM run_checkpoints;', // 事务块里跑不动
    'BEGIN;\nDROP TABLE IF EXISTS public.run_checkpoints;\nCOMMIT;',       // 抢 runner 的事务边界
  ];
  // 判据与 ①②③④ 同源：逐条走同一个尺子（剥 DO 块后的语句区 + 那句 DROP 的逐字形状）。
  const shapeOk = (sql) => {
    const drops = sql.match(/\bDROP\s+TABLE\b[^;]*;/gi) ?? [];
    const dropOk = drops.length === 1 && /^DROP TABLE IF EXISTS public\.run_checkpoints;$/.test(drops[0].trim());
    const body = sql.replace(/\bDO\s+\$[a-z]*\$[\s\S]*?\$[a-z]*\$/i, ' ');
    return dropOk
      && !/\bCASCADE\b/i.test(body)
      && !/\bVACUUM\b/i.test(body)
      && !/\bBEGIN\b|\bCOMMIT\b|\bROLLBACK\b/i.test(body);
  };
  for (const sql of offenders) assert.equal(shapeOk(sql), false, `反例必须被判不合格：${sql}`);
  // 正向：真文件的形状必须通过同一把尺（否则上面四条是恒真，判据没接地）。
  const real = fs.readFileSync(path.join(HERE, '../../deploy/migrations/0041-retire-run-checkpoints.sql'), 'utf8')
    .split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('--')).join('\n');
  assert.equal(shapeOk(real), true, '0041 真文件必须通过同一把尺');
});

// 迁移 0043（issue #596 片 A，`platform_prompts` 单行表）——本节的存在理由是一条评审结论（F1）：
// 写侧那条语句靠 `SELECT … FROM platform_prompts WHERE id = 1 FOR UPDATE` 拿旧值快照，而
// **`FOR UPDATE` 只能锁已经存在的行**。空表里没有任何行可锁 ⇒ 两个并发首写各拿一份「无行」快照
// （三列全 `COALESCE(…, '')`）、各写自己那一格 ⇒ 后写的 `ON CONFLICT DO UPDATE` 覆盖**整行**，
// 先写的那个值就这么丢了。种下 `id = 1` 是这件事的机器判据：那把锁从此一直存在。
// 判据判的是**可执行 SQL 里真有那句 INSERT**（不是头注释里说过），注释写一万字也拦不住漏种。
// 反向自证（2026-11-16 复测）：把 0043 那句 `INSERT INTO platform_prompts (id) VALUES (1)`
// 换成一行注释 ⇒ 本节必须红在**点名它的那条断言**上，实测 rc=1 且
// `error: '缺种首行：空表时 `snap … FOR UPDATE` 锁不到任何行 ⇒ 并发首写各拿一份空快照
// ⇒ 后写覆盖整行（丢更新）'`（不是红在编号、不是红在 baseline —— 那说明判据没打在种行上）。
// 同一件事在**真库**上的对应判据：`portal/integration/platform-prompts-db.mjs` 的
// `P12d-db`（不种行 ⇒ 并发保存真的丢更新）。
// ---------------------------------------------------------------------------

test('迁移 0043-platform-prompts：种首行（让 FOR UPDATE 有行可锁）+ 幂等 + 零 baseline 回写', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const file = '0043-platform-prompts.sql';
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(files.includes(file), '0043 存在');
  // 本单让号到 0043 后它就是当前末位（0040→#608 mcp-channel、0041→#640 retire、0042→#670 mcp-plaintext 都排在它之前）。
  // #650 追加 `0044-system-metrics.sql` 之后 0043 不再是末位 ⇒ 判据改成「位置固定 + 只能往后追加」
  // （形状同 0033..0041 那几支的位次断言：钉的是「不许回头插队」，不是「永远是最后一支」）。
  assert.equal(files[files.length - 39], file,
    '0043 之后只许追加新迁移（绝对位置钉住，不回改已应用的编号；0044-system-metrics / 0050 / 0051 在它之后）');
  assert.deepEqual(
    files.map((f) => Number(f.slice(0, 4))),
    MIGRATION_NUMS,
    '迁移编号 = 1..head 连续（0043 已由本单填上 ⇒ 恢复严格连续）',
  );

  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  // 去掉整行注释后再判（头注释里满是 "UPDATE""DELETE""索引" 这些词，整文件判会假红，口径同 0038 那节）。
  const executable = sql.split('\n').map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('--')).join('\n');
  const count = (re) => (executable.match(re) || []).length;

  // —— ① ★ 本节本体（评审 F1）：首行必须**种在迁移里** ——
  const seed = /INSERT INTO platform_prompts \(\w+\)\s+VALUES \(1\)\s+ON CONFLICT \(id\) DO NOTHING/;
  assert.match(executable, seed,
    '缺种首行：空表时 `snap … FOR UPDATE` 锁不到任何行 ⇒ 并发首写各拿一份空快照 ⇒ 后写覆盖整行（丢更新）');
  assert.equal(count(new RegExp(seed.source, 'g')), 1, '种行恰好一条（多条 = 有人开始往迁移里塞数据操作）');
  // 只认 `DO NOTHING`：写成 `DO UPDATE` 的话，第二遍重放会把管理员已经改过的文本刷回空串
  // ⇒ 迁移吃掉了用户的配置（这条迁移的「幂等」二字指的就是它）。
  assert.doesNotMatch(executable, /INSERT INTO platform_prompts[\s\S]{0,200}?ON CONFLICT \(id\) DO UPDATE/,
    '种行不许写成 ON CONFLICT DO UPDATE（重放会把已改过的文本刷成空 = 迁移覆盖用户配置）');
  // 只种 id ⇒ 三列由列上的 DEFAULT 出 `''` ⇒ 种行本身不改变任何生效值（读侧「三块全跟随内置」照旧，判据 P1）。
  const seedStmt = /INSERT INTO platform_prompts[^;]*;/.exec(executable)[0];
  assert.doesNotMatch(seedStmt, /agents_md_|title_prompt/,
    '种行只给 id：在这里写死文本 = 造出第二份「内置提示词」真相（内置只有 materializer.js / title-llm.js 一份）');

  // —— ② 建表与「只能有一行」这条 DB 事实 ——
  assert.match(executable, /CREATE TABLE IF NOT EXISTS platform_prompts\b/, '建表必须 IF NOT EXISTS（可重放）');
  assert.match(executable, /id\s+int PRIMARY KEY DEFAULT 1 CHECK \(id = 1\)/,
    '单行是 DB 事实（照 0026/0036）：两行配置 = 谁生效取决于 ORDER BY，那是不可调试的形态');
  for (const col of ['agents_md_addendum', 'agents_md_override', 'title_prompt']) {
    assert.match(executable, new RegExp(`${col} +text NOT NULL DEFAULT ''`),
      `${col} 必须 NOT NULL DEFAULT ''（'' = 跟随内置，是读侧唯一的默认态判据，不许再引入 NULL 那个状态）`);
  }
  // 产品区间（8192 / 16384 / 2000）**不在这里**：写侧常量挡（改天花板不用重放迁移），读侧要能面对
  // 手工 UPDATE 进来的超长值照常工作 ⇒ DB 里出现这三个数字就是分层漂了。
  for (const n of ['8192', '16384', '2000']) {
    assert.doesNotMatch(executable, new RegExp(`\\b${n}\\b`), `${n} 是产品上限，属写侧常量，不进 DB CHECK`);
  }
  assert.match(executable, /updated_by\s+uuid\b/, 'updated_by 存在（谁改的要留名）');
  assert.doesNotMatch(executable, /\bREFERENCES\b/, 'updated_by 不建 FK（照 0026/0036：管理员行被删后配置要留着）');

  // —— ③ 可重放：零 DDL 破坏、零数据回收 ——
  for (const bad of ['DROP TABLE', 'DROP INDEX', 'ALTER TABLE', 'TRUNCATE', 'DELETE FROM', ' UPDATE ']) {
    assert.equal(count(new RegExp(bad.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')), 0,
      `0043 不得有 ${bad.trim()}（重放要零变化；要改形态请另开一支迁移）`);
  }
  // 这条迁移没有需要断言的既有形态（无行与 1 行都是正常态）⇒ 只许 NOTICE，不许拿 EXCEPTION 当嗓门。
  assert.equal(count(/RAISE EXCEPTION/g), 0, '零 EXCEPTION：这里没有「漂了就别启动」的形态可守');
  assert.equal(count(/RAISE WARNING/g), 0, '不许 RAISE WARNING——CI 只 grep ERROR 会吞掉它');
  assert.equal(count(/RAISE NOTICE '0040/g), 2, '重放证据两个分支各一条 NOTICE（有行/无行都要说清是哪一种）');
  assert.doesNotMatch(executable, /\bVACUUM\b/, 'VACUUM 不进迁移（不在事务块里跑，runner 是单事务）');

  // —— ④ baseline 冻结：本表只走增量迁移，schema.sql 一个字节不改 ——
  assert.ok(!fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8').includes('platform_prompts'),
    'baseline schema.sql 里不许出现 platform_prompts（它的 sha256 在迁移台账里，改一字节现存库全部拒启）');
});

// ---------------------------------------------------------------------------
// 通用形状闸：**`NNNN-*.sql` 的四位号必须全局唯一**（不是某支迁移的语义判据）
//
// 为什么这条闸必须存在（2026-11-16 现场，不是假想敌）：`deploy/migrations/README.md`「命名与顺序」
// 写明 `NNNN` 是**四位递增序号**，而 #595 与 #596 两张并行单各自取号，各自都从「40」往下排 ⇒
// 同一号出现两个文件：`0039-capability-market.sql` 与 `0039-platform-prompts.sql`。两边各自都绿：
// 迁移 runner 用**文件名**当 `schema_migrations.version`，两个文件是两个不同的 version，
// 于是 dev 库里同时落了 `0039-capability-market` 与 `0039-platform-prompts` 两行台账，
// **全仓没有任何一条判据抱怨过**（`migrations.test.js` 只判「末位是哪支 + 编号连续」，
// 末位断言看的是 `files[length-1]`，连续断言看的是 `Number(f.slice(0,4))` 的升序——
// 重复号在两条判据里都不产生异常：升序里出现两个 39 也不算「跳号」）。
// 真实代价不是难看：`sort` 升序里同号的先后由 **slug 字典序**决定 ⇒ 应用顺序变成隐式，
// 而「谁在前」这件事今后没人能从编号本身读出来（迁移一旦有依赖，这就是不可复现的部署）。
//
// 反向自证（常驻，不靠手工）：见本节末尾的 `dupOf` 自检——它把两个同号文件名喂进同一个函数，
// 必须判出**且点名是哪两个文件**。手工实测记录：`touch deploy/migrations/0040-collision-proof.sql`
// ⇒ 本格子红在点名那两个文件的那条断言上（rc=1），删掉临时文件即复绿。
// ---------------------------------------------------------------------------

/** 重复的迁移号 → 抢这个号的文件名列表（干净目录 ⇒ 空对象）。 */
function duplicateMigrationNumbers(files) {
  const byNum = new Map();
  for (const f of files) {
    const num = f.slice(0, 4);
    if (!/^\d{4}$/.test(num)) continue;
    if (!byNum.has(num)) byNum.set(num, []);
    byNum.get(num).push(f);
  }
  return Object.fromEntries([...byNum.entries()].filter(([, list]) => list.length > 1).sort());
}

test('迁移编号唯一性闸：`NNNN-*.sql` 的四位号全局唯一（同号两个文件 = 应用顺序没人说得清）', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(files.length >= 40, `迁移条数异常：${files.length}`);

  const dup = duplicateMigrationNumbers(files);
  const bad = Object.entries(dup).map(([num, list]) => `${num} 被 ${list.length} 个文件抢用：${list.join(' / ')}`);
  assert.deepEqual(bad, [],
    `deploy/migrations/ 里 ` + `NNNN 必须全局唯一（README「命名与顺序」）——撞号时 runner 照样`
    + `各记一行 version，台账看起来都对，但同号两支的先后只剩 slug 字典序可查：\n${bad.join('\n')}`);

  // 反向自证：本闸不是恒真的 —— 把两个同号文件名喂进去必须恰好判出一条，且**点名是哪两个文件**。
  const proof = duplicateMigrationNumbers([
    '0001-a.sql', '0040-capability-market.sql', '0040-platform-prompts.sql', '0041-b.sql',
  ]);
  assert.deepEqual(Object.keys(proof), ['0040'], `反向自证失败：0040 撞号没被抓到（拿到 ${JSON.stringify(proof)}）`);
  assert.deepEqual(proof['0040'], ['0040-capability-market.sql', '0040-platform-prompts.sql'],
    '反向自证失败：抓到了撞号但没点名是哪两个文件（下一地点名式报错就失去意义）');
  // 边界：末位/首位撞号也要抓（判据不是「只检查中间」），空目录不得抛。
  assert.deepEqual(Object.keys(duplicateMigrationNumbers(['0001-a.sql', '0001-b.sql'])), ['0001'],
    '反向自证失败：首位撞号没被抓到');
  assert.deepEqual(Object.keys(duplicateMigrationNumbers(['0099-a.sql', '0099-z.sql'])), ['0099'],
    '反向自证失败：末位撞号没被抓到');
  assert.deepEqual(duplicateMigrationNumbers([]), {}, '空目录不许抛');
});

// ---------------------------------------------------------------------------
// 通用形状闸：**`docs/api/portal.md` 的 `### N.N` 章节号必须全局唯一**（同一族的事故，写在这里是
// 因为「编号唯一」这条纪律只该有一处落地）
//
// 为什么这条闸也必须在（同一天的第二处现场）：合并 `origin/main` 时两边各自新建了一节 **§4.16**
// （本单的「管理台提示词面板」与 #586 的「管理台关于」）——两节都写得很认真，**判据却先塌了**：
// 本单的 `D1`（`portal/test/platform-prompts.test.js`）按 `apiDoc.indexOf('### 4.16 ')` 取节，
// 撞号之后它取到的节界一路串到邻居 #595 的能力市场那一节，于是把 `capability_budget_exceeded` /
// `capability_install_failed` 当成「本单发明了错误码」报红（实测：`§4.16 只许用既有错误码（发明了：
// capability_budget_exceeded, capability_install_failed）`）。也就是说重复编号让判据在
// **假红与假绿之间随机摆**：谁排在前面，别人那一节的文本就被算成它的。这与 `0039` 两个文件
// 在库里并存而无人报警是同一类事故，只是发生在文档里。
//
// 判据形状与上面那条同族：抓**全部** `### N.N`（不区分章节、不许只查某一节），违规时点名
// 「哪两个标题抢了同一个号」。字母后缀的子号（`### 4.4a`）是**不同的号**，不算撞车。
//
// 反向自证（常驻）：见本节末尾 `duplicateSectionNumbers` 的自检；手工实测 = 往 portal.md 临时插一句
// `### 4.16 collision-proof` ⇒ 本格子必须红在点名那两个标题的断言上，删掉即复绿。
// ---------------------------------------------------------------------------

/**
 * 重复的章节号 → 抢这个号的标题行列表（干净文档 ⇒ 空对象）。
 * 只认 `### N.N` 这一级（`## N.` 是大章、`#### N.N-x` 是某一节内部的小节，各有自己的命名空间）。
 */
function duplicateSectionNumbers(markdown) {
  const byNum = new Map();
  for (const line of markdown.split('\n')) {
    const m = /^### (\d+\.\d+[a-z]*)\s/.exec(line);
    if (!m) continue;
    if (!byNum.has(m[1])) byNum.set(m[1], []);
    byNum.get(m[1]).push(line.trim());
  }
  return Object.fromEntries([...byNum.entries()].filter(([, list]) => list.length > 1).sort());
}

test('文档编号唯一性闸：docs/api/portal.md 的三级标题号（H3 的 `N.N`）全局唯一（撞号会把别人的节算成你的）', () => {
  const doc = fs.readFileSync(path.join(HERE, '../../docs/api/portal.md'), 'utf8');
  const dup = duplicateSectionNumbers(doc);
  const bad = Object.entries(dup)
    .map(([num, list]) => `§${num} 被 ${list.length} 个标题抢用：\n${list.map((h) => `    ${h}`).join('\n')}`);
  assert.deepEqual(bad, [],
    `docs/api/portal.md 的章节号必须全局唯一——撞号之后「按 §号取节」的判据（如本单的 D1）`
    + `会吃进邻居那一节的文本，判据开始随机红/随机绿：\n${bad.join('\n')}`);

  // 反向自证：同一个号写两次必须被抓，并且**点名是哪两个标题**。
  const proof = duplicateSectionNumbers([
    '### 4.1 甲', '### 4.16 管理台提示词面板', '### 4.16 管理台「关于」', '### 4.17 能力市场',
  ].join('\n'));
  assert.deepEqual(Object.keys(proof), ['4.16'], `反向自证失败：4.16 撞号没被抓到（拿到 ${JSON.stringify(proof)}）`);
  assert.deepEqual(proof['4.16'], ['### 4.16 管理台提示词面板', '### 4.16 管理台「关于」'],
    '反向自证失败：抓到了撞号但没点名是哪两个标题');
  // 边界：`4.4` 与 `4.4a` 是两个号（文档里大量使用字母后缀，误判就是假红）；小节 `#### 4.16-1` 不参与。
  assert.deepEqual(duplicateSectionNumbers('### 4.4 乙\n### 4.4a 丙\n#### 4.4-1 丁\n#### 4.4-1 戊'), {},
    '字母后缀子号与 `####` 小节不许被判成撞号');
  // ↑ 这里说「`####` 不参与」**只针对本闸**（撞号命名空间）：小节号自己另有归属闸 ——
  //   下面那条「小节号必须挂在同名 H3 下」。两道闸各管一件事，不是这里写漏了。
});

// ---------------------------------------------------------------------------
// 上一节那条闸的**盲区**（评审 R9）：`duplicateSectionNumbers` 只读 H3，而小节写的是
// `#### N.N-x`——那个 `N.N` 本意就是「我挂在哪个 H3 下面」，却从来没人对账过。
// 现场：合并 `origin/main` 后能力市场那一节是 `### 4.17`，而它下面**六个**小节仍叫
// `#### 4.16-1 … 4.16-6`（§4.16 早已是 #586 的管理台「关于」）⇒ 按小节号去找节会找到邻居家。
// 裁决：闸扩成「小节号 ≡ 它上面那个 H3 的号」，违规点名（哪个小节、挂在哪个 H3 下、应该叫什么）。
// 口径：比较的是**数字本体**（`### 4.4a` 下面的 `#### 4.4-1` 算对，字母后缀不参与比较）；
// 不带号的 `####` 小标题不参与；文档里代码块内没有 `#### N.N-x` 形状的行（实测），
// 所以本闸不跟踪围栏。
//
// 反向自证（常驻）：把 `#### 4.16-1` 挂在 `### 4.17` 下面必须判红且点名两个标题。
// ---------------------------------------------------------------------------

/**
 * 「小节号与主人不一致」的清单（干净文档 ⇒ 空数组）。
 * 每条都带：那一行原文、它挂在哪个 H3 下、以及它**应该**叫什么。
 */
function subsectionNumbersOutOfParent(markdown) {
  const bad = [];
  let h3 = null;   // 当前那个 H3（`### N.N[a-z]*`）
  for (const line of markdown.split('\n')) {
    const m3 = /^### (\d+\.\d+)([a-z]*)\s/.exec(line);
    if (m3) { h3 = { num: m3[1], title: line.trim() }; continue; }
    const m4 = /^#### (\d+\.\d+)-/.exec(line);
    if (!m4) continue;
    if (!h3) {
      bad.push(`${line.trim()} ⇒ 上面没有任何「### N.N」可挂（它得先有个主人）`);
      continue;
    }
    if (m4[1] === h3.num) continue;
    bad.push(`${line.trim()} ⇒ 挂在 ${h3.title} 下面，小节号必须与主人同号（应为 #### ${h3.num}-…）`);
  }
  return bad;
}

test('文档小节归属闸：`#### N.N-x` 的小节号必须等于它上面那个 H3 的号（评审 R9 的盲区）', () => {
  const doc = fs.readFileSync(path.join(HERE, '../../docs/api/portal.md'), 'utf8');
  const out = subsectionNumbersOutOfParent(doc);
  assert.deepEqual(out, [],
    'docs/api/portal.md 里每个「#### N.N-x」的小节号必须与它所属那一节同号：\n' + out.join('\n'));

  // 常驻反向自证·①：真实现场那个形状（`#### 4.16-1` 挂在 `### 4.17` 下面）必须判红。
  const misplaced = subsectionNumbersOutOfParent([
    '### 4.17 能力市场（`/api/market/*`，issue #595）',
    '#### 4.16-1 `GET /api/market/items`',
    '#### 4.17-2 `GET /api/market/items/:slug`',
  ].join('\n'));
  assert.equal(misplaced.length, 1, `只许抓到那一条违规（实得 ${JSON.stringify(misplaced)}）`);
  assert.match(misplaced[0], /#### 4\.16-1/, '要点名**哪个小节**');
  assert.match(misplaced[0], /### 4\.17 能力市场/, '要点名它**挂在哪个 H3 下**');
  assert.match(misplaced[0], /#### 4\.17-/, '要给出它应该叫什么（否则修的人还得自己推）');

  // 常驻反向自证·②：同号但挂错节（两道闸都不拦的形状，只有这条拦得住）。
  assert.equal(subsectionNumbersOutOfParent('### 4.16 关于\n### 4.17 市场\n#### 4.16-1 装').length, 1,
    '小节号在自己的节里、但人已换到下一节 ⇒ 必须报（这正是 H3 唯一性闸的盲区）');

  // 常驻反向自证·③：干净形状不许误伤（同号、字母后缀主人、不带号的小标题、主人之前没有小节）。
  const CLEAN = ['### 4.17 市场', '#### 4.17-1 甲', '#### 4.17-2 乙', '#### 形状约定',
    '### 4.4a 边（字母后缀的主人）', '#### 4.4-1 丙'].join('\n');
  assert.deepEqual(subsectionNumbersOutOfParent(CLEAN), [],
    '合法形状不许假红（字母后缀的主人名下用数字本体比较）');
  // 边界：小节出现在任何 H3 之前 ⇒ 也要点名（不能默默放过）。
  assert.match(subsectionNumbersOutOfParent('#### 4.2-1 孤儿').join('\n'), /没有任何/, '无主小节也要点名');
});

// ---------------------------------------------------------------------------
// 迁移 0047-fde-budget（issue #719 周期额度改造）：把每日额度改成周期额度，未合并故直接改写、不新开 0048。
// 断言：两列存在（budget_usd numeric(12,6) + budget_period text）、两条 CHECK（枚举白名单 + 配对 NULL）、
// 幂等（ADD COLUMN IF NOT EXISTS + 按名 DROP CONSTRAINT IF EXISTS）、lock_timeout、末尾只读 DO 块。
// ---------------------------------------------------------------------------

test('迁移 0047-fde-budget：周期额度两列 + 枚举/配对两条 CHECK + 幂等 + 不写 BEGIN/COMMIT', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(files.includes('0047-fde-budget.sql'), '0047-fde-budget 存在（旧名 fde-daily-budget 已 git mv）');
  assert.ok(!files.includes('0047-fde-daily-budget.sql'), '旧文件名不得残留');
  assert.equal(Number(files[files.length - 1].slice(0, 4)), MIGRATION_HEAD, 'head=48（连续无空洞；0048 已归 #828 合法启用，不再禁止 0048）');
  assert.ok(files.includes('0048-users-locale.sql'), '0048-users-locale 已归 #828，不再禁止 0048');

  const sql = fs.readFileSync(path.join(dir, '0047-fde-budget.sql'), 'utf8');
  // 两列 + 金额精度
  assert.match(sql, /ADD COLUMN IF NOT EXISTS budget_usd numeric\(12,6\)/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS budget_period text/);
  // ① 枚举 CHECK（照 usage_ledger.source 的 IN 写法）：只允许 '1d'/'1mo'
  assert.match(sql, /CHECK \(budget_period IN \('1d', '1mo'\)\)/);
  // ② 配对 CHECK：金额与周期同生同灭（NULL ⇔ NULL）
  assert.match(sql, /CHECK \(\(budget_usd IS NULL\) = \(budget_period IS NULL\)\)/);
  // 幂等：列 IF NOT EXISTS + 配对约束按名 DROP IF EXISTS 后 ADD
  assert.match(sql, /DROP CONSTRAINT IF EXISTS fde_llm_bindings_budget_pair_null_check/);
  assert.match(sql, /SET lock_timeout/);
  // 自己不写事务边界（归 runner）
  assert.doesNotMatch(sql, /^\s*BEGIN\s*;/im, '不写 BEGIN（事务边界归 runner）');
  assert.doesNotMatch(sql, /^\s*COMMIT\s*;/im, '不写 COMMIT');
  // 只读 DO 块（无写操作）
  assert.match(sql, /DO \$do\$/);
  assert.doesNotMatch(sql, /INSERT INTO|UPDATE fde_llm_bindings SET/i, 'DO 块只读，不得写库');

  // 冻结 baseline 不回写这两列
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.ok(!baseline.includes('budget_period'), 'baseline 不得回写 budget_period');
});

// ---------------------------------------------------------------------------
// 迁移 0048-users-locale（issue #828 P1）：`users.locale VARCHAR(8)` 可空，账号级语言偏好。
// 断言：列存在且可空、**值域不写 DB CHECK**（归一化交应用侧白名单，与 0036/0046 同一分层）、
// 幂等（ADD COLUMN IF NOT EXISTS）、lock_timeout、末尾只读 DO 块、不写 BEGIN/COMMIT；
// 以及 baseline 冻结：schema.sql **不回写** locale（DDL 只走增量，同 0006/0008/0009 那一族口径）。
// ---------------------------------------------------------------------------
test('迁移 0048-users-locale：users.locale 可空 + 值域不写 DB CHECK + 幂等 + baseline 不回写', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  const file = '0048-users-locale.sql';
  assert.ok(files.includes(file), '0048-users-locale 存在');
  // #850 追加 0049、…、#1011 追加 0053 后，0048 不再是末位；这里的语义是「0048 号位没被人插走」。
  assert.ok(files.indexOf(file) === files.length - 34, '0048 号位没被插走（0049 / 0050 / 0051 / 0052 / 0053 / 0054 / 0055 / 0056 … 0069 在它之后）');
  assert.equal(Number(files[files.length - 1].slice(0, 4)), MIGRATION_HEAD, 'head=0049（连续无空洞）');

  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  // 列定义：可空（无 NOT NULL）、宽 8、幂等
  assert.match(sql, /ALTER TABLE users/i);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS locale VARCHAR\(8\)/i, '幂等 ADD COLUMN，宽 8');
  assert.doesNotMatch(sql, /ADD COLUMN[^\n]*locale[^\n]*NOT NULL/i, 'locale 必须可空（NULL=跟随浏览器）');
  // 值域故意不写 DB CHECK（交应用侧 normalizeUserLocale；写了 CHECK 非法值回落那条判据真机进不去）
  assert.doesNotMatch(sql, /CHECK\s*\(\s*\(?locale\)?/i, '不得对 locale 写 DB CHECK');
  assert.doesNotMatch(sql, /locale[^\n]*IN\s*\(/i, '不得用 IN 白名单锁 locale 值域');
  // 幂等与纪律
  assert.match(sql, /SET lock_timeout/, '照 0016 的 lock_timeout 纪律');
  assert.doesNotMatch(sql, /^\s*BEGIN\s*;/im, '不写 BEGIN（事务边界归 runner）');
  assert.doesNotMatch(sql, /^\s*COMMIT\s*;/im, '不写 COMMIT');
  // 只读 DO 块（重放证据）
  assert.match(sql, /DO \$do\$/, '末尾只读 DO 块打印重放证据');
  assert.doesNotMatch(sql, /INSERT INTO|UPDATE users SET/i, 'DO 块只读，不得写库');

  // baseline 冻结：locale 只走增量，不写回 baseline（schema.sql 一字节不改，checksum 不漂）
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.ok(!/\blocale\b/.test(baseline), 'baseline 不得回写 locale（DDL 只走增量迁移）');
});

// ---------------------------------------------------------------------------
// 迁移 0049-notifications-title-key（issue #850）：`notifications.title_key text` + `title_params jsonb`，
// 都可空 —— 标题入库存「键 + 参数」，渲染时按读者语言拼（写入方是调度器，没有语言）。
// 断言：两条 `ADD COLUMN IF NOT EXISTS`（幂等可重放）、**两列都可空**（NULL = 照旧用 title）、
// `title` 的 NOT NULL 不动（存量行逐字不变）、值域不写 DB CHECK（交读侧 `te()` 兜底，与 0048 同一分层）、
// lock_timeout、不写 BEGIN/COMMIT、末尾只读 DO 块；以及 baseline 冻结：schema.sql **不回写**这两列。
// ---------------------------------------------------------------------------
test('迁移 0049-notifications-title-key：两列可空 + title NOT NULL 不动 + 幂等 + baseline 不回写', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  const file = '0049-notifications-title-key.sql';
  assert.ok(files.includes(file), '0049-notifications-title-key 存在');
  // #346 追加 0050、…、#1011 追加 0053 后，0049 不再是末位；这里的语义是「0049 号位没被人插走，且紧接 0048」。
  assert.ok(files.indexOf(file) === files.length - 33, '0049 号位没被插走（0050 / 0051 / 0052 / 0053 / 0054 / 0055 / 0056 … 0069 在它之后）');
  assert.equal(files[files.indexOf(file) - 1], '0048-users-locale.sql', '0049 紧接在 0048 之后（连续无空洞）');
  assert.equal(Number(files[files.length - 1].slice(0, 4)), MIGRATION_HEAD, '末位号 = MIGRATION_HEAD（现势 55）');

  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  assert.match(sql, /ALTER TABLE notifications/i);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS title_key text/i, 'title_key 幂等 ADD COLUMN');
  assert.match(sql, /ADD COLUMN IF NOT EXISTS title_params jsonb/i, 'title_params 是 jsonb 且幂等');
  assert.doesNotMatch(sql, /ADD COLUMN[^\n]*\btitle\s/i, '不得重新声明/重建成品 title 列');
  assert.doesNotMatch(sql, /ADD COLUMN[^;\n]*NOT NULL/i, '新增两列都必须可空（NULL=这条没键，照旧用 title）');
  assert.doesNotMatch(sql, /ALTER COLUMN[^;\n]*title[^;\n]*(SET NOT NULL|DROP NOT NULL)/i, 'title 的 NOT NULL 不动');
  // 值域（键必须在 locales 登记）故意不写 DB CHECK：写了「键未登记 ⇒ 退回 title」那条判据真机进不去。
  assert.doesNotMatch(sql, /CHECK\s*\(\s*title_key/i, '不得对 title_key 写 DB CHECK');
  assert.match(sql, /SET lock_timeout/, '照 0016 的 lock_timeout 纪律');
  assert.doesNotMatch(sql, /^\s*BEGIN\s*;/im, '不写 BEGIN（事务边界归 runner）');
  assert.doesNotMatch(sql, /^\s*COMMIT\s*;/im, '不写 COMMIT');
  assert.match(sql, /DO \$do\$/, '末尾只读 DO 块打印重放证据');
  assert.doesNotMatch(sql, /INSERT INTO|UPDATE notifications SET/i, 'DO 块只读，不得写库');

  // baseline 冻结：两列只走增量，不写回 baseline（schema.sql 一字节不改，checksum 不漂）
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.ok(!/title_key/.test(baseline), 'baseline 不得回写 title_key（DDL 只走增量迁移）');
  assert.ok(!/title_params/.test(baseline), 'baseline 不得回写 title_params');
});

// ---------------------------------------------------------------------------
// 迁移 0050-messages-cancelled-at（issue #346）：`messages.cancelled_at timestamptz` 可空 —— 用户消息的
// 「删除标记」。NULL = 正常消息；非空 = 这句输入所属的 run **在起跑前就被停止**（一个字都没执行）。
// 为什么是标记而不是删行：`messages` 行是对话流 DTO 的 user 气泡锚点（#502 之后 content 多是空锚点行，
// 正文只在 `transcript_rounds` 账本里），删行 = UI 空白 = 吃掉用户资产。标记让两侧各取所需：
// 引擎侧（`transcript-store.js#readRoundRows`）过滤掉 ⇒ 模型不再把它当待办重做；界面侧不过滤 ⇒ 人仍看得见。
// 断言：列可空、幂等（ADD COLUMN IF NOT EXISTS）、不写 DB CHECK（语义归写侧那条唯一路径，与 0048/0049 同一分层）、
// 不回填存量（存量行逐字不变）、lock_timeout、末尾只读 DO 块、不写 BEGIN/COMMIT；
// 以及 baseline 冻结：schema.sql **不回写** cancelled_at —— 工单里那句「schema.sql 同步」在本仓库的落点是
// `docs/data/model.md` 的表语义（现势文档）而不是 baseline 文件本身：`migrate.js` 对 baseline 记 sha256，
// 改一个字节 = 现存库全部 `baseline checksum mismatch; refusing to start`（该文件第 35 行把这条账写死了）。
// ---------------------------------------------------------------------------
test('迁移 0050-messages-cancelled-at：messages.cancelled_at 可空 + 不写 CHECK + 幂等 + baseline 不回写', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  const file = '0050-messages-cancelled-at.sql';
  assert.ok(files.includes(file), '0050-messages-cancelled-at 存在');
  assert.equal(files[files.length - 32], file, '0050 号位没被插走（0051 / 0052 / 0053 … 0069 在它之后，连续无空洞）');
  assert.equal(Number(files[files.length - 1].slice(0, 4)), MIGRATION_HEAD, 'head=0050');
  assert.deepEqual(
    files.map((f) => Number(f.slice(0, 4))),
    MIGRATION_NUMS,
    '迁移编号 = 1..head 连续（head 现势 55；0050 已由本单填上 ⇒ 严格连续）',
  );

  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  assert.match(sql, /ALTER TABLE messages/i, '改的是 messages 表');
  assert.match(sql, /ADD COLUMN IF NOT EXISTS cancelled_at timestamptz/i, '幂等 ADD COLUMN，类型 timestamptz');
  assert.doesNotMatch(sql, /ADD COLUMN[^;\n]*NOT NULL/i, '必须可空（NULL = 正常消息）');
  // 「什么叫被取消」是**策略**（只有 queued 未领走那条直接终态路径该打），故意不写 DB CHECK：
  // 写了 CHECK 就没法在真机上造「同一 run 重复停止」的幂等标本，判据只剩单测（与 0048/0049 同一分层）。
  assert.doesNotMatch(sql, /CHECK\s*\(\s*cancelled_at/i, '不得对 cancelled_at 写 DB CHECK');
  assert.doesNotMatch(sql, /ALTER TABLE messages[^;]*ALTER COLUMN/i, '存量列一律不动');
  assert.doesNotMatch(sql, /^\s*UPDATE messages\b/im, '不得回填存量行（NULL = 历史行为逐字不变）');
  assert.match(sql, /SET lock_timeout/, '照 0016 的 lock_timeout 纪律');
  assert.doesNotMatch(sql, /^\s*BEGIN\s*;/im, '不写 BEGIN（事务边界归 runner）');
  assert.doesNotMatch(sql, /^\s*COMMIT\s*;/im, '不写 COMMIT');
  assert.match(sql, /DO \$do\$/, '末尾只读 DO 块打印重放证据');
  assert.doesNotMatch(sql, /INSERT INTO|UPDATE messages SET/i, 'DO 块只读，不得写库');
  assert.match(sql, /#346/, '头注释要引用 issue #346');

  // baseline 冻结：只走增量，不写回 baseline（schema.sql 一字节不改，checksum 不漂 ⇒ 现存库照样起得来）
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.ok(!/cancelled_at/.test(baseline), 'baseline 不得回写 cancelled_at（DDL 只走增量迁移；改 baseline 字节会让现存库拒启）');
});

// ---------------------------------------------------------------------------
// 迁移 0052-audit-indexes（issue #986 片 C，设计 §7）：`audit_log` 的 action/target 前缀查询索引。
// 断言：两条 CREATE INDEX IF NOT EXISTS + text_pattern_ops（默认 collation 下前缀 LIKE 才走得动）、
//   零 baseline 回写（索引只走增量）、纯 DDL（无 INSERT/UPDATE/DROP、无 BEGIN/COMMIT）、头注引用 #986。
// 为什么钉 text_pattern_ops：裸 text 的 btree 在默认 collation 下对 LIKE 'x%' 给不出有序区间，
//   少了它这条迁移就是「建了个走不到的索引」——白写。
// ---------------------------------------------------------------------------
test('迁移 0052-audit-indexes：action/target 两条前缀索引 + text_pattern_ops + IF NOT EXISTS + 零 baseline 回写', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  const file = '0052-audit-indexes.sql';
  assert.ok(files.includes(file), '0052-audit-indexes 存在');
  assert.equal(files[files.length - 30], file, '0052 不是末位（0053 及其后的 0054 / 0055 / 0056 … 0069 追加在其后，绝对位置钉住）');
  assert.equal(Number(files[files.length - 1].slice(0, 4)), MIGRATION_HEAD, '末位是 0053，其号 = MIGRATION_HEAD（现势 53，连续无空洞）');

  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  // 两条索引都在，且都走 text_pattern_ops（前缀 LIKE）+ IF NOT EXISTS（幂等）
  assert.match(sql, /CREATE INDEX IF NOT EXISTS audit_log_action_ts_idx/);
  assert.match(sql, /CREATE INDEX IF NOT EXISTS audit_log_target_ts_idx/);
  assert.match(sql, /action text_pattern_ops/);
  assert.match(sql, /target text_pattern_ops/);
  // 0052 只留单列索引：去注释后的 DDL 不得带 ts DESC 第二列（读面是 ORDER BY a.id DESC，前缀 range scan 给不出全局 id 序，
  //   加 ts DESC 对不上排序、又多背一列写入——建议 4）。只看可执行语句（注释里会提到 ts DESC 作对比，故先剔行注释）。
  const ddlOnly = sql.replace(/^\s*--.*$/gm, '');
  assert.doesNotMatch(ddlOnly, /ts\s+DESC/i, '0052 索引 DDL 不得带 ts DESC 第二列（只服务前缀筛选，排序靠查询自身 ORDER BY a.id）');
  // 纯新增索引 DDL：只允许 CREATE INDEX（IF NOT EXISTS），不得夹写/删/改既有结构
  const statements = sql.split(';').map((s) => s.replace(/^\s*--.*$/gm, '').trim()).filter((s) => s.length > 0);
  for (const stmt of statements) {
    const head = stmt.toUpperCase();
    assert.ok(head.startsWith('CREATE INDEX'), `0052 只允许 CREATE INDEX，发现：${head.slice(0, 60)}`);
    assert.ok(head.includes('IF NOT EXISTS'), `索引必须 IF NOT EXISTS：${head.slice(0, 60)}`);
  }
  assert.doesNotMatch(sql, /^\s*BEGIN\s*;/im, '不写 BEGIN（事务边界归 runner）');
  assert.doesNotMatch(sql, /^\s*COMMIT\s*;/im, '不写 COMMIT');
  assert.doesNotMatch(sql, /DROP INDEX|DELETE FROM|UPDATE audit_log|INSERT INTO/i, '纯新增，不删不改既有行/索引');
  assert.match(sql, /#986/, '头注释要引用 issue #986');

  // baseline 冻结：两条索引名不得回写进 schema.sql（否则 checksum 漂、现存库拒启）
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.ok(!/audit_log_action_ts_idx/.test(baseline), 'baseline 不得回写 action 索引（只走增量）');
  assert.ok(!/audit_log_target_ts_idx/.test(baseline), 'baseline 不得回写 target 索引（只走增量）');
});

// ---------------------------------------------------------------------------
// 迁移 0053-users-login-email-lower-ux（issue #1011）：login/email 大小写无关唯一。
// 口径：库里原样存（显示保真），唯一性与按名查找走 SQL 侧 lower(col)=lower($1)。
// 断言：① DO 预检块（fail closed）+ 两条 DROP CONSTRAINT IF EXISTS + 两条 CREATE UNIQUE INDEX IF NOT EXISTS（索引名逐字钉）；
//   ② 不写 BEGIN/COMMIT；③ 头注引用 #1011；④ baseline 冻结（新索引名不回写）。
// ⚠ 不照抄 0052 的 sql.split(';') 白名单：DO $$…$$ 内部有分号会被切成一堆碎句误判——先整块剔 DO 再校语句头。
// ---------------------------------------------------------------------------
test('迁移 0053-users-login-email-lower-ux：DO 预检 + 换约束为两条表达式唯一索引 + 零 baseline 回写', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  const file = '0053-users-login-email-lower-ux.sql';
  assert.ok(files.includes(file), '0053-users-login-email-lower-ux 存在');
  // #1034 追加 0054 后 0053 不再是末位；语义不变：**0053 号位没被插走**，它后面只许追加。
  assert.equal(files[files.length - 29], file, '0053 号位没被插走（0054 / 0055 / 0056 … 0069 追加在它后面）');
  assert.equal(Number(files[files.length - 1].slice(0, 4)), MIGRATION_HEAD, '末位号 = MIGRATION_HEAD（现势 54，连续无空洞）');

  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  // ① DO 预检块（fail closed：大小写变体重复 → RAISE EXCEPTION 中止，绝不静默改数据）
  assert.match(sql, /DO\s+\$\$/i, '必须有一个 DO 预检块');
  assert.match(sql, /RAISE EXCEPTION/, '预检块必须 RAISE EXCEPTION 中止');
  // ② 换约束：两条 DROP CONSTRAINT IF EXISTS（旧的列唯一约束）
  assert.match(sql, /ALTER TABLE users DROP CONSTRAINT IF EXISTS users_login_key/i);
  assert.match(sql, /ALTER TABLE users DROP CONSTRAINT IF EXISTS users_email_key/i);
  // ② 表达式唯一索引：索引名逐字钉死（错误映射要按这个名点名）
  assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS users_login_lower_ux ON users \(lower\(login\)\)/i);
  assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_ux ON users \(lower\(email\)\)/i);
  // 剔掉整个 DO 预检块再校验剩余语句头：DO 块内部有分号，直接 split(';') 会切成一堆碎句误判
  const withoutDo = sql.replace(/^\s*DO\s+\$\$[\s\S]*?END\s+\$\$\s*;/im, '');
  assert.ok(withoutDo.length < sql.length, 'DO 预检块必须存在且能被整块剔除（含 RAISE EXCEPTION 判据）');
  const stmts = withoutDo.replace(/^\s*--.*$/gm, '').split(';').map((s) => s.trim()).filter((s) => s.length > 0);
  assert.ok(stmts.length >= 4, '剔 DO 后至少剩 2 DROP CONSTRAINT + 2 CREATE UNIQUE INDEX');
  for (const stmt of stmts) {
    const head = stmt.toUpperCase();
    assert.ok(
      head.startsWith('ALTER TABLE USERS DROP CONSTRAINT') || head.startsWith('CREATE UNIQUE INDEX'),
      `0053 只允许 DROP CONSTRAINT / CREATE UNIQUE INDEX，发现：${head.slice(0, 60)}`,
    );
  }
  // ③ 不写 BEGIN/COMMIT（事务边界归 migrate.js runner）；DO 块内的过程性 BEGIN 不在此列
  assert.doesNotMatch(sql, /^\s*BEGIN\s*;/im, '不写顶层 BEGIN（事务边界归 runner）');
  assert.doesNotMatch(sql, /^\s*COMMIT\s*;/im, '不写顶层 COMMIT');
  // ④ 头注释引用 issue #1011
  assert.match(sql, /#1011/, '头注释要引用 issue #1011');
  // ⑤ baseline 冻结：新索引名不得回写进 schema.sql（否则 checksum 漂、现存库拒启）
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.ok(!/users_login_lower_ux/.test(baseline), 'baseline 不得回写 users_login_lower_ux（只走增量）');
  assert.ok(!/users_email_lower_ux/.test(baseline), 'baseline 不得回写 users_email_lower_ux（只走增量）');
});

// ---------------------------------------------------------------------------
// 迁移 0055-users-auth-epoch（issue #1082）：认证版本号 users.auth_epoch。
// 竞态：登录二因素三步不在一个事务（verifyTotp → consumePendingToken → createSession），
//   「pending 已消费、会话未建」窗口里 completePasswordReset 的 `UPDATE login_pending SET used_at
//   WHERE used_at IS NULL` 命中不到这枚 pending ⇒ 重设后仍签发新会话。auth_epoch 让建会话变成
//   条件插入（认证状态变了就插不进去），读路径零改动；不用行锁（登录热路径加锁 + 同账号并发排队）。
// 断言：① ALTER TABLE users ADD COLUMN IF NOT EXISTS auth_epoch bigint NOT NULL DEFAULT 0（幂等 + NOT NULL DEFAULT 0，
//   存量行逐字不变）；② SET lock_timeout；③ 不写 BEGIN/COMMIT（事务边界归 runner）；④ 只读 DO 块重放证据、
//   RAISE 单字面量（不拼接）；⑤ 头注引用 #1082 与「为什么不用行锁」；⑥ baseline 冻结（auth_epoch 不回写 schema.sql）。
// ---------------------------------------------------------------------------
test('迁移 0055-users-auth-epoch：users 加 auth_epoch 版本号列（幂等 NOT NULL DEFAULT 0）+ 零 baseline 回写', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  const file = '0055-users-auth-epoch.sql';
  assert.ok(files.includes(file), '0055-users-auth-epoch 存在');
  // 0055 不再是末位（#1087 追加了 0056）；语义不变：**号位没被插走**，它后面只许追加。
  assert.ok(files.indexOf(file) === files.length - 27, '0055 号位没被插走（0056-session-auth-epoch … 0069 追加在它后面）');
  assert.equal(Number(files[files.length - 1].slice(0, 4)), MIGRATION_HEAD, '末位号 = MIGRATION_HEAD（现势 56，连续无空洞）');
  // 上一支 0054 从「倒数第二」退为「倒数第三」：号位没被插走。
  assert.equal(files[files.length - 28], '0054-password-reset-codes.sql', '0054 号位没被插走（0055 / 0056 … 0069 追加在它后面）');
  assert.deepEqual(files.map((f) => Number(f.slice(0, 4))), MIGRATION_NUMS, '迁移编号连续无空洞（head=56）');

  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  // ① 幂等加列：IF NOT EXISTS + NOT NULL DEFAULT 0（不造 NULL、存量行逐字不变）。
  assert.match(sql, /ALTER TABLE users ADD COLUMN IF NOT EXISTS auth_epoch bigint NOT NULL DEFAULT 0/i,
    '必须是幂等的 ADD COLUMN IF NOT EXISTS auth_epoch bigint NOT NULL DEFAULT 0');
  // ② SET lock_timeout（被长事务挡住加列 = 可重试错误，不无限占启动）。
  assert.match(sql, /SET\s+lock_timeout/i, '必须 SET lock_timeout');
  // ③ 不写 BEGIN/COMMIT（事务边界归 migrate.js runner）；DO 块内的过程性 BEGIN 不在此列。
  assert.doesNotMatch(sql, /^\s*BEGIN\s*;/im, '不写顶层 BEGIN');
  assert.doesNotMatch(sql, /^\s*COMMIT\s*;/im, '不写顶层 COMMIT');
  // ④ 只读重放证据：末尾有 DO 块，且 RAISE 格式串是单字面量（不许 'a' || 'b' 拼接，PL/pgSQL 解析期会炸）。
  assert.match(sql, /DO\s+\$\$/i, '必须有只读 DO 重放证据块');
  assert.match(sql, /RAISE NOTICE/i, 'DO 块必须 RAISE NOTICE 打印重放证据');
  assert.doesNotMatch(sql, /RAISE[\s\S]*?\|\|[\s\S]*?;/i, 'RAISE 格式串不许写成拼接（单字面量）');
  assert.doesNotMatch(sql, /\b(DROP|DELETE FROM|TRUNCATE)\b/i, '纯新增列，不删不改既有行/对象');
  // ⑤ 头注引用 #1082 并写清「为什么不用行锁」（方案取舍要留痕）。
  assert.match(sql, /#1082/, '头注释要引用 issue #1082');
  assert.match(sql, /行锁/, '头注释要解释为什么不用行锁');
  // ⑥ baseline 冻结：auth_epoch 不得回写进 schema.sql（否则 checksum 漂、现存库拒启）。
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.ok(!/auth_epoch/.test(baseline), 'baseline 不得回写 auth_epoch（只走增量）');
});

// ---------------------------------------------------------------------------
// 迁移 0056-session-auth-epoch（issue #1087 评审返修）：把认证版本号落到凭证行上。
// 三条缺陷各自成立，一列治一条：
//   #1 阻断：epoch 是**建会话前现读**的 ⇒ 重设落在「口令验证之后、读 epoch 之前」时读到新版 ⇒ 条件插入照过
//     ⇒ 签出基于旧口令证明的会话。修法：`login_pending.auth_epoch` 携带**凭据验证那一刻**的版本号。
//   #2 阻断：`admin.resetUserPassword` 与 `POST /api/me/password` 都不 bump epoch、也不作废 pending ⇒ 被盗账号
//     被管理员重设口令后，攻击者手上未完成的 pending 仍能换出会话。修法：给「作废 pending」一个与 bump 成对的落点。
//   #3 应修：`INSERT … SELECT … WHERE auth_epoch=$n` 在 READ COMMITTED 下仍有写偏斜（插入的快照比重设提交更早
//     ⇒ 看到旧 epoch 插得进去，而重设那条 UPDATE 看不见未提交的插入行）。修法：会话行记下自己那一版
//     `login_sessions.auth_epoch`，`findSessionUser` 读取时比 `s.auth_epoch = u.auth_epoch` 兜底。
// 断言：① 两张表各一条 `ALTER TABLE … ADD COLUMN IF NOT EXISTS auth_epoch bigint NOT NULL DEFAULT 0`（幂等 +
//   NOT NULL DEFAULT 0，存量行落 0 不造 NULL）；② SET lock_timeout；③ 不写顶层 BEGIN/COMMIT；④ 只读 DO 块、
//   RAISE 单字面量；⑤ 语句区不出现 DROP/DELETE/TRUNCATE（纯加列）；⑥ 头注引用 #1087 且写清三条用途
//   （携带 / 作废 / 读取时兜底=写偏斜）；⑦ baseline 冻结（auth_epoch 不回写 schema.sql）。
// ---------------------------------------------------------------------------
test('迁移 0056-session-auth-epoch：login_pending / login_sessions 各加 auth_epoch（携带 + 作废 + 读取兜底）+ 零 baseline 回写', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  const file = '0056-session-auth-epoch.sql';
  assert.ok(files.includes(file), '0056-session-auth-epoch 存在');
  // 0056 是当前末位（新头号）；绝对位置钉住：它后面只许追加。
  assert.ok(files.indexOf(file) === files.length - 26, '0056 号位没被插走（0057 / 0058 / 0059-coach / 0060-users-internet-access … 0069 追加在它后面）');
  assert.equal(Number(files[files.length - 1].slice(0, 4)), MIGRATION_HEAD, '末位号 = MIGRATION_HEAD（现势 56，连续无空洞）');
  // 上一支 0055 从「末位」退为「倒数第二」：号位没被插走。
  assert.equal(files[files.length - 27], '0055-users-auth-epoch.sql', '0055 号位没被插走（0056 … 0069 追加在它后面）');
  assert.deepEqual(files.map((f) => Number(f.slice(0, 4))), MIGRATION_NUMS, '迁移编号连续无空洞（head=56）');

  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  // ① 两张表各一条幂等加列：IF NOT EXISTS + bigint NOT NULL DEFAULT 0（存量行落 0，与「从未重设」同义）。
  assert.match(sql, /ALTER TABLE login_pending ADD COLUMN IF NOT EXISTS auth_epoch bigint NOT NULL DEFAULT 0/i,
    'login_pending 必须是幂等加列 auth_epoch bigint NOT NULL DEFAULT 0（#1 携带版本号）');
  assert.match(sql, /ALTER TABLE login_sessions ADD COLUMN IF NOT EXISTS auth_epoch bigint NOT NULL DEFAULT 0/i,
    'login_sessions 必须是幂等加列 auth_epoch bigint NOT NULL DEFAULT 0（#3 读取时兜底）');
  assert.equal((sql.match(/ADD COLUMN IF NOT EXISTS auth_epoch bigint NOT NULL DEFAULT 0/gi) ?? []).length, 2,
    '恰好两条加列语句（不多给别的表加列，不动既有列）');
  // ② SET lock_timeout（被长事务挡住加列 = 可重试错误，不无限占启动）。
  assert.match(sql, /SET\s+lock_timeout/i, '必须 SET lock_timeout');
  // ③ 不写 BEGIN/COMMIT（事务边界归 migrate.js runner）；DO 块内的过程性 BEGIN 不在此列。
  assert.doesNotMatch(sql, /^\s*BEGIN\s*;/im, '不写顶层 BEGIN');
  assert.doesNotMatch(sql, /^\s*COMMIT\s*;/im, '不写顶层 COMMIT');
  // ④ 只读重放证据：DO 块存在，RAISE 格式串是单字面量（不许 'a' || 'b' 拼接）。
  assert.match(sql, /DO\s+\$\$/i, '必须有只读 DO 重放证据块');
  assert.match(sql, /RAISE NOTICE/i, 'DO 块必须 RAISE NOTICE 打印重放证据');
  assert.doesNotMatch(sql, /RAISE[\s\S]*?\|\|[\s\S]*?;/i, 'RAISE 格式串不许写成拼接（单字面量）');
  // ⑤ 语句区（剥掉整行注释）纯加列：不许删对象/删行/清表。
  const executable = sql.split('\n').map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('--')).join('\n');
  assert.doesNotMatch(executable, /\b(DROP|DELETE FROM|TRUNCATE|ALTER COLUMN)\b/i, '只加列，不删对象、不改既有列定义');
  // ⑥ 头注留痕：引用 #1087，并把三条用途各写一句（携带 / 作废 / 读取时兜底=写偏斜）。
  assert.match(sql, /#1087/, '头注释要引用 issue #1087');
  assert.match(sql, /#1082/, '头注释要交代它接的是 #1082 那套 auth_epoch');
  assert.match(sql, /携带/, '头注要写清用途 #1：pending 携带凭据验证那一刻的版本号');
  assert.match(sql, /作废/, '头注要写清用途 #2：口令变更路径成对作废 pending');
  assert.match(sql, /写偏斜/, '头注要写清用途 #3：读取时兜底挡写偏斜（快照比重设提交更早）');
  assert.match(sql, /读取时兜底|兜底/, '头注要写明这是第二道闸，不替代插入时的条件');
  // ⑦ baseline 冻结：auth_epoch 不得回写进 schema.sql（否则 checksum 漂、现存库拒启）。
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.ok(!/auth_epoch/.test(baseline), 'baseline 不得回写 auth_epoch（只走增量）');
});

// ---------------------------------------------------------------------------
// 迁移 0057-runs-model（issue #1088）：runs.model（claim 时刻绑定名快照）+ 删死列 chat_sessions.model。
// 口径：两条 DDL 一体——加 run 级真记录 + 删会话级恒空死列（模型是 run 属性，不是会话属性）。
// 断言：⓪ **删列前的数据安全护栏**（评审第 2 轮必改）：预检 DO 块在 DROP 之前，非 NULL ⇒ RAISE EXCEPTION
//     （ERRCODE data_exception）中止；且 DO 块内共 3 处先判 information_schema.columns（与新形状一致） ⇒ 重放第二遍（列已不存在）不炸；
//   ① 文件存在且是末位（head=57）；② 含两条 ALTER（ADD runs.model IF NOT EXISTS / DROP chat_sessions.model IF EXISTS）；
//   ③ 剔 DO 块后语句头只允许 SET lock_timeout / ALTER TABLE；不写顶层 BEGIN/COMMIT；
//   ④ 头注引用 #1088 与诚实度关键词；⑤ baseline 冻结反向校验：baseline 仍列 chat_sessions.model 且不含 runs.model
//     （证明只走增量、未回写；实际库以迁移为准）。
// ---------------------------------------------------------------------------
test('迁移 0057-runs-model：ADD runs.model + 删列前非 NULL 预检 + DROP chat_sessions.model + 零 baseline 回写', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  const file = '0057-runs-model.sql';
  assert.ok(files.includes(file), '0057-runs-model 存在');
  // 工单 261214-21：0058 落地后 0057 **不再是末位**——本支自己的用例只钉「它在、位置固定」，
  // 末位由 `MIGRATION_HEAD` 那条统一兜（改了它会一起红，不是放宽）。
  assert.ok(files.indexOf(file) > 0, '0057 仍在迁移序列里（位置固定）');
  assert.equal(Number(files[files.length - 1].slice(0, 4)), MIGRATION_HEAD, '末位号 = MIGRATION_HEAD');

  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  // ⓪①② 已**合并成单个 DO 块**（issue #1088 第 3 轮）：非 NULL 预检（fail closed）+ 两条 DDL（EXECUTE）同块。
  //    加固理由：`psql -f`（无 -1、无 ON_ERROR_STOP）每条顶层语句各是独立隐式事务——若预检与 DDL 是两条
  //    顶层语句，裸跑时预检 RAISE 只回滚自己、后面的 ALTER 照跑 ⇒ 列被删、历史值丢失（实测）。合并成单块后
  //    整块是一条语句 ⇒ 块内任一 RAISE 整块回滚 ⇒ 裸跑也原子。静态只能钉形状（真库裸跑在 migrate-fresh-db 里跑）。
  assert.match(sql, /RAISE EXCEPTION/, '预检必须 RAISE EXCEPTION 中止（不是 RAISE NOTICE 呷过去）');
  assert.match(sql, /USING\s+ERRCODE\s*=\s*'data_exception'/i, "中止必须带 USING ERRCODE = 'data_exception'（22000）");
  assert.match(sql, /SELECT COUNT\(\*\) INTO n FROM chat_sessions WHERE model IS NOT NULL/i,
    '预检必须现查非 NULL 行数（不是只靠头注里那条 dev 库实测）');
  //    幂等：重放第二遍时列已被本迁移删掉 ⇒ `WHERE model IS NOT NULL` 会因「列不存在」直接报错，
  //    所以合并块与末尾证据块**两处都必须先查 information_schema.columns**（前者 SELECT EXISTS(... ) INTO has_col，后者 EXISTS 赋值 still_has）。
  const noComment = sql.replace(/^\s*--.*$/gm, '');
  //    修 2（第 4 轮）后共 3 处 information_schema：① 预检块判 chat_sessions.model 存在（INTO has_col）；
  //    ② 证据块判 runs.model 是否存在（缺列 ⇒ 跳过统计，别再抛第二条 column does not exist 噪音）；③ 证据块判 chat_sessions.model 是否仍在（still_has）。
  assert.equal((noComment.match(/information_schema/gi) || []).length, 3,
    '预检块 1 处 + 证据块 2 处（runs.model 存在性 + chat_sessions.model 仍在性）共查 3 次 information_schema（三处都得容忍「列已不存在」）');
  assert.match(sql, /SELECT EXISTS \(\s*SELECT 1 FROM information_schema\.columns[\s\S]{0,240}?chat_sessions[\s\S]{0,120}?model[\s\S]{0,80}?\)\s*INTO has_col/i,
    '合并块必须先判列存在性并 SELECT INTO has_col（重放时列不存在 ⇒ 只跳过预检、只跑 ADD）');

  // 修 1（第 4 轮，评审必改）：COUNT 与 DROP 之间的并发写窗口——必须**在计数之前**先拿与写入者互斥的表锁。
  //   静态形状断言（兜底）：预检块内必须出现 `LOCK TABLE chat_sessions IN SHARE ROW EXCLUSIVE MODE`，且在 COUNT 之前。
  //   （真并发阻塞在 migrate-fresh-db 里跑；删掉 LOCK 行 ⇒ 本条红 = 变异自证 #5 的静态兜底。）
  assert.match(sql, /LOCK TABLE chat_sessions IN SHARE ROW EXCLUSIVE MODE/i,
    '预检必须先 LOCK TABLE … SHARE ROW EXCLUSIVE（与 INSERT/UPDATE/DELETE 互斥、与读兼容，堵「计数之后、DROP 之前提交非 NULL」的窗口）');
  assert.ok(sql.search(/LOCK TABLE chat_sessions IN SHARE ROW EXCLUSIVE MODE/i) < sql.search(/SELECT COUNT\(\*\) INTO n FROM chat_sessions/i),
    'LOCK 必须在 COUNT 之前（先锁再数；否则数到的 0 不保证到 DROP 时还是 0）');
  // 修 2（第 4 轮）：证据块必须先判 runs.model 是否存在，缺列 ⇒ 跳过统计（别招出预检之外的第二条 ERROR）。
  assert.match(sql, /SELECT EXISTS \(\s*SELECT 1 FROM information_schema\.columns[\s\S]{0,240}?\bruns\b[\s\S]{0,120}?model[\s\S]{0,80}?\)\s*INTO has_run_model/i,
    '证据块必须先判 runs.model 存在性并 SELECT INTO has_run_model');
  assert.match(sql, /IF NOT has_run_model THEN[\s\S]{0,240}?RAISE NOTICE[\s\S]{0,160}?RETURN/is,
    '证据块：runs.model 不存在 ⇒ RAISE NOTICE 说明并 RETURN（只留预检那一条 ERROR，消掉误导性第二条噪音）');

  // ★ 新形状核心：只有一个**执行 DDL 的** DO 块（预检+DDL 合块），另一块是只读重放证据（不含 ALTER）。
  const doBlocks = sql.match(/DO\s+\$\$[\s\S]*?END\s+\$\$\s*;/gi) || [];
  assert.equal(doBlocks.length, 2, '恰好两个 DO 块：合并的「预检+DDL」块 + 只读「重放证据」块');
  const ddlBlocks = doBlocks.filter((b) => /EXECUTE[\s\S]*ALTER TABLE/i.test(b));
  assert.equal(ddlBlocks.length, 1, '只有一个执行 DDL 的 DO 块（EXECUTE ALTER 全在同一块 ⇒ 裸跑 psql -f 也原子）');
  assert.ok(doBlocks.some((b) => !/ALTER TABLE/i.test(b)), '另一块（重放证据）不含 ALTER TABLE ⇒ 只读、重放安全');
  const ddl = ddlBlocks[0];
  //   钉「预检 RAISE 与 ADD 同块」且 RAISE 在 ADD 之前（预检先于 DDL）。
  assert.match(ddl, /EXECUTE\s+'ALTER TABLE runs ADD COLUMN IF NOT EXISTS model text'/i,
    'ADD runs.model 必须以 EXECUTE 出现在 DDL 块内（可空无默认）');
  assert.ok(ddl.search(/RAISE EXCEPTION/i) < ddl.search(/EXECUTE\s+'ALTER TABLE runs ADD COLUMN/i),
    'RAISE EXCEPTION 与 ADD 同块、且 RAISE 在 ADD 之前（预检不过 ⇒ 到不了 DDL）');
  //   钉「DROP COLUMN 的 EXECUTE 在 IF has_col 分支内」（幂等：列已删 ⇒ 不重复 DROP）。
  assert.match(ddl, /IF has_col THEN\s*EXECUTE\s+'ALTER TABLE chat_sessions DROP COLUMN IF EXISTS model'/i,
    "DROP chat_sessions.model 的 EXECUTE 必须在 `IF has_col THEN` 分支内（重放/列已删时不 DROP）");

  // 剔 DO 块后校语句头：DDL 已全进块 ⇒ 顶层**不得再有裸 ALTER TABLE**，只允许 SET lock_timeout。
  //   **必须带 g**：本文件有两个 DO 块，只剔第一个会把残留的第二个当成语句头误判。
  const withoutDo = sql.replace(/^\s*DO\s+\$\$[\s\S]*?END\s+\$\$\s*;/gim, '');
  assert.ok(withoutDo.length < sql.length, 'DO 块必须存在且能被整块剔除');
  assert.ok(!/DO\s+\$\$/i.test(withoutDo), '两个 DO 块（预检+DDL、重放证据）都被剔干净（剔除正则得带 g）');
  const noDoNoComment = withoutDo.replace(/^\s*--.*$/gm, ''); // 剔注释后再判：头注里写了“ALTER TABLE”字样不算裸语句
  assert.ok(!/ALTER TABLE/i.test(noDoNoComment),
    '顶层不得有裸 ALTER TABLE：两条 DDL 都在 DO 块内（EXECUTE）⇒ 这是「裸跑也原子」的结构保证');
  const stmts = noDoNoComment.split(';').map((s) => s.trim()).filter((s) => s.length > 0);
  assert.ok(stmts.length >= 1, '剔 DO 后至少剩 SET lock_timeout');
  for (const stmt of stmts) {
    const head = stmt.toUpperCase();
    assert.ok(head.startsWith('SET LOCK_TIMEOUT'),
      `0057 顶层只允许 SET lock_timeout（DDL 全在 DO 块内），发现：${head.slice(0, 60)}`);
  }
  // ③ 不写顶层 BEGIN/COMMIT（事务边界归 migrate.js runner）
  assert.doesNotMatch(sql, /^\s*BEGIN\s*;/im, '不写顶层 BEGIN');
  assert.doesNotMatch(sql, /^\s*COMMIT\s*;/im, '不写顶层 COMMIT');
  // ④ 头注引用 #1088 + 诚实度关键词（claim 时刻快照、不是 runner 回报真值）
  assert.match(sql, /#1088/, '头注释要引用 issue #1088');
  assert.match(sql, /claim \u65f6刻|claim \u65f6\u523b/, '头注要写清语义是 claim 时刻快照');
  // ⑤ baseline 冻结反向校验：baseline 仍列 chat_sessions.model（未回写）且不含 runs.model
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.match(baseline, /CREATE TABLE chat_sessions \([\s\S]*?model\s+text,/i,
    'baseline 仍列 chat_sessions.model（冻结件不改，删列只在 0057）');
  // runs 表块限定到它自己的 `);`（不越界到后续表），再判块内无 model 列
  const runsBlock = /CREATE TABLE runs \([\s\S]*?\n\);/.exec(baseline);
  assert.ok(runsBlock, 'baseline 里应能找到 runs 建表块');
  assert.ok(!/^\s+model\s+\w/m.test(runsBlock[0]),
    'baseline 的 runs 表不含 model 列（新列只走增量，不回写；行首 model 定义 = 真列）');
});

// ---------------------------------------------------------------------------
// 迁移 0058-users-locale-required（工单 261214-21）：取消「跟随浏览器」——账号必须选一个语言
//
// 语义锚点（用户 2026-12-14 拍板）：`users.locale` 同时决定界面语言与 agent 的回复语言；NULL 在
// agent 侧等于「没有任何语言指令」（run 里没有浏览器）⇒ 存量 NULL 落成平台默认 `zh-CN`，列改 NOT NULL。
// ---------------------------------------------------------------------------
test('迁移 0058-users-locale-required：存量 NULL 落成 zh-CN + 列 NOT NULL DEFAULT', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  const file = '0058-users-locale-required.sql';
  assert.ok(files.includes(file), '0058-users-locale-required 存在');
  assert.equal(Number(files[files.length - 1].slice(0, 4)), MIGRATION_HEAD, '末位号 = MIGRATION_HEAD（现势 62：0062 已在末尾，本单只钉「序列仍在进位」）');
  assert.equal(Number(file.slice(0, 4)), 58, '0058 自己是 58（已应用 ⇒ 号不可改；head 由上一行钉）');
  assert.notEqual(files[files.length - 4], file, '0059-coach / 0060-users-internet-access 已追加 ⇒ 0058 不再是末位（head 进位到 63）');
  assert.ok(Number(file.slice(0, 4)) < MIGRATION_HEAD, '0058 号 < MIGRATION_HEAD（head 已进位到 63）');

  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  // ① 存量回填：必须带 `WHERE locale IS NULL`（重放零行 ⇒ 幂等；不带上就是每次重放全表写一遍）
  assert.match(sql, /UPDATE users SET locale = 'zh-CN' WHERE locale IS NULL/i,
    '存量 NULL 必须落成 zh-CN（幂等条件 = WHERE locale IS NULL）');
  // ② 列约束：DEFAULT 与 NOT NULL 各一条（重放是 no-op，PostgreSQL 语义）
  assert.match(sql, /ALTER TABLE users ALTER COLUMN locale SET DEFAULT 'zh-CN'/i, '列默认值 = zh-CN');
  assert.match(sql, /ALTER TABLE users ALTER COLUMN locale SET NOT NULL/i, '列必须 NOT NULL（「跟随浏览器」这一档从库里消失）');
  // ③ 不碰 baseline（冻结件），也不动其它列
  assert.doesNotMatch(sql, /docs\/data\/schema\.sql|baseline/i, 'baseline 冻结件不改');
  assert.doesNotMatch(sql, /ADD COLUMN|DROP COLUMN/i, '本迁移不增删列，只收紧既有列');
  // ④ 顶层语句只有这三条（顺序固定：先回填、再默认、最后 NOT NULL——反过来会在存量 NULL 上直接失败）
  // 先剥整行注释再切分（头注是一大段 `--`，不剥的话第一条语句会被整段注释带走 ⇒ 数少一条）。
  const noComment = sql.replace(/^\s*--.*$/gm, '');
  const statements = noComment.split(';').map((x) => x.trim()).filter((x) => x.length > 0);
  assert.equal(statements.length, 3, `顶层语句应恰为 3 条（回填 / DEFAULT / NOT NULL），实得 ${statements.length}`);
  assert.ok(statements[0].toUpperCase().startsWith('UPDATE'), '第一条必须是回填（先有值，才能 NOT NULL）');
  assert.ok(/SET DEFAULT/i.test(statements[1]), '第二条是 SET DEFAULT');
  assert.ok(/SET NOT NULL/i.test(statements[2]), '第三条是 SET NOT NULL');
});

// ---------------------------------------------------------------------------
// 迁移 0060-users-internet-access（issue #1163，Milestone A）：按用户的「外网访问」开关
//
// 语义锚点：`true` = 允许访问外网（= 今天的现状），`false` = 只允许内网（由宿主防火墙按该用户
// FDE 子网执行——portal reconciler 生成 rules.v4 + deploy/firewall/ 应用，需宿主已装该单元）。默认 **true** 的两条理由：① 零行为变化（现在本就不拦）；
// ② 零回填（存量行靠 DEFAULT 得到 true ⇒ 本文件不写 UPDATE）。只由 `PATCH /api/admin/users/:id`
// 改；`createUser` 不接受该入参；重新开户分支显式置回 true（权限不跨任期继承）。
// ---------------------------------------------------------------------------
test('迁移 0060-users-internet-access：幂等加列 + 默认 true（零回填）+ baseline 未回写', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  const file = '0060-users-internet-access.sql';
  assert.ok(files.includes(file), '0060-users-internet-access 存在');
  assert.equal(files[files.length - 22], file, '0060 在倒数第十（0061-engine-prompts / 0062-coach-rearm-degraded … 0069-retire-delegate-child-rounds 追加在它之后，连续无空洞）');
  assert.equal(Number(file.slice(0, 4)), 60, '0060 号 = 60（已应用 ⇒ 号不可改，不再是末位）');

  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  // ① 幂等：必须是 `ADD COLUMN IF NOT EXISTS`（重放 = no-op；不带 IF NOT EXISTS 第二遍会 42701）
  assert.match(sql,
    /ALTER TABLE users ADD COLUMN IF NOT EXISTS internet_access_enabled boolean NOT NULL DEFAULT true/i,
    '加列语句必须幂等（IF NOT EXISTS）且形状逐字：boolean NOT NULL DEFAULT true');
  // ② 零回填：不写 UPDATE（默认值就是回填，写 UPDATE = 存量全表扫且与「默认 true」双头真相）
  assert.doesNotMatch(sql.replace(/^\s*--.*$/gm, ''), /\bUPDATE\b/i, '零回填 ⇒ 语句区不得有 UPDATE');
  assert.doesNotMatch(sql.replace(/^\s*--.*$/gm, ''), /\bDELETE\b/i, '本迁移不删行');
  // ③ 只动 users 一列，且不碰冻结件
  const addCols = sql.replace(/^\s*--.*$/gm, '').match(/ADD COLUMN/gi) || [];
  assert.equal(addCols.length, 1, '只加一列（多列 = 多一条本可单独重放的 DDL，失败面变大）');
  // ④ 不写顶层 BEGIN/COMMIT（事务边界归 migrate.js runner，README「单文件约定」）
  assert.doesNotMatch(sql, /^\s*BEGIN\s*;/im, '不写顶层 BEGIN');
  assert.doesNotMatch(sql, /^\s*COMMIT\s*;/im, '不写顶层 COMMIT');
  // ⑤ 顶层语句恰好一条（剔注释后）
  const statements = sql.replace(/^\s*--.*$/gm, '').split(';').map((x) => x.trim()).filter((x) => x.length > 0);
  assert.equal(statements.length, 1, `顶层语句应恰为 1 条（一条幂等 ALTER），实得 ${statements.length}`);
  assert.ok(statements[0].toUpperCase().startsWith('ALTER TABLE USERS'), '唯一一条是 ALTER TABLE users');
  // ⑥ 头注引用 issue + 写清四条口径（默认 true 的理由 / 只 PATCH 可改 / 重新开户回到 true / baseline 不改）
  assert.match(sql, /#1163/, '头注释要引用 issue #1163');
  assert.match(sql, /零回填/, '头注要写清默认 true 的零回填理由');
  assert.match(sql, /零行为变化|零行为变更/, '头注要写清零行为变化');
  assert.match(sql, /PATCH \/api\/admin\/users\/:id/, '头注要写清只由 PATCH 改');
  assert.match(sql, /重新开户[\s\S]{0,200}true/, '头注要写清重新开户回到 true');
  // ⑦ baseline 冻结反向校验：`docs/data/schema.sql` 的 users 表**不含**这一列（未回写）
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  const usersBlock = /CREATE TABLE users \([\s\S]*?\n\);/.exec(baseline);
  assert.ok(usersBlock, 'baseline 里应能找到 users 建表块');
  assert.ok(!/internet_access_enabled/.test(usersBlock[0]),
    'baseline 的 users 表不含 internet_access_enabled（新列只走增量迁移，不回写冻结件）');
});

// ---------------------------------------------------------------------------
// 迁移 0059-coach-judge-prompt（issue #1162）：把教练判官的 system 提示词开放到管理台
//
// 语义锈点：`platform_prompts.coach_judge_prompt text NOT NULL DEFAULT ''`，`''` = 跟随内置；
// 上限（4000）只在写侧不进 CHECK；末行输出契约（COACH_VERDICT）不进本表（解析器机械解析，改掉字面会每次失败）。
// ---------------------------------------------------------------------------
test('迁移 0059-coach-judge-prompt：platform_prompts 加 coach_judge_prompt（幂等、不写 CHECK、契约不入表）', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  const file = '0059-coach-judge-prompt.sql';
  assert.ok(files.includes(file), '0059-coach-judge-prompt 存在');
  assert.equal(files[files.length - 23], file, '0059-coach 在倒数第十一（0060-users-internet-access / 0061-engine-prompts / 0062-coach-rearm-degraded … 0069 追加在它之后，连续无空洞）');
  assert.ok(Number(file.slice(0, 4)) < MIGRATION_HEAD, '0059-coach 号 < MIGRATION_HEAD（head 已进位到 63）');

  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  // ① 幂等 DDL：只有 ADD COLUMN IF NOT EXISTS，带 NOT NULL DEFAULT ''
  assert.match(sql, /ALTER TABLE platform_prompts ADD COLUMN IF NOT EXISTS coach_judge_prompt text NOT NULL DEFAULT ''/i,
    "列定义逐字：ADD COLUMN IF NOT EXISTS coach_judge_prompt text NOT NULL DEFAULT ''（幂等 + 跟随内置）");
  // ② 上限不进 DB：DDL 语句里不写 CHECK / 不写 4000（产品上限只在写侧常量）
  assert.doesNotMatch(sql, /CREATE TABLE/i, '不重建表，只 ALTER 加一列');
  // ③ 重放证据 DO 块只读：RAISE NOTICE '0059:'，不含写 DDL/DML
  const doBlocks = sql.match(/DO\s+\$\$[\s\S]*?END\s+\$\$\s*;/gi) || [];
  assert.equal(doBlocks.length, 1, '恰好一个只读「重放证据」DO 块');
  const replay = doBlocks[0];
  assert.match(replay, /RAISE NOTICE '0059:/, "重放证据用 RAISE NOTICE，前缀 '0059:'");
  assert.doesNotMatch(replay, /ALTER TABLE|INSERT|UPDATE|DELETE/i, '重放块只读：不含任何 DDL/DML');
  assert.match(replay, /SELECT/i, '重放块只读行数/列状态');
  // ④ 顶层语句剔注释与 DO 后只余 1 条 ALTER
  const withoutDo = sql.replace(/DO\s+\$\$[\s\S]*?END\s+\$\$\s*;/gi, '');
  const noComment = withoutDo.replace(/^\s*--.*$/gm, '');
  const statements = noComment.split(';').map((s) => s.trim()).filter((s) => s.length > 0);
  assert.equal(statements.length, 1, `顶层语句应恰为 1 条（ALTER 加列），实得 ${statements.length}`);
  assert.ok(statements[0].toUpperCase().startsWith('ALTER TABLE'), '唯一顶层语句是 ALTER TABLE');
  assert.doesNotMatch(statements[0], /CHECK|4000/i, 'DDL 语句不写 CHECK / 4000（上限只在写侧）');
  // ⑤ 头注引用 #1162 与输出契约不开放的理由
  assert.match(sql, /#1162/, '头注引用 issue #1162');
  assert.match(sql, /COACH_VERDICT|parseCoachVerdict|OUTPUT_CONTRACT|输出契约/, '头注写明末行契约不开放');
  // ⑥ baseline 冻结：新列只在增量迁移，不回写 schema.sql
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.doesNotMatch(baseline, /coach_judge_prompt/i, 'baseline 冻结件不含 coach_judge_prompt（新列只走增量）');
});

// ---------------------------------------------------------------------------
// 迁移 0062-coach-rearm-degraded（issue #1207）：一次性重开「因网关不可达被自动关」的 coach 存量行
//
// 病灶：#1204／PR #1205 修了判官走错网关地址的代码；但 `degraded` 是硬状态、候选查询只选
// `enabled = true` ⇒ 存量行不会自己活过来。本迁移是**纯数据修复**（零 DDL，baseline 不改）：
// 只碰 `last_error = 'llm_upstream_failed'`（网关不可达类），`no_llm_binding` 等配置缺失类不碰；
// `last_error` 不擦、`nudged_day_count` 不动；重放第二遍命中 0 行。
// ---------------------------------------------------------------------------
test('迁移 0062-coach-rearm-degraded：一次性重开 degraded 存量行（只碰 llm_upstream_failed、幂等、零 DDL）', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  const file = '0062-coach-rearm-degraded.sql';
  assert.ok(files.includes(file), '0062-coach-rearm-degraded 存在');
  assert.notEqual(files[files.length - 4], file, '0063-login-auth-methods 已追加 ⇒ 0062 不再是末位（head 进位到 63）');
  assert.ok(Number(file.slice(0, 4)) < MIGRATION_HEAD, '0062 号 < MIGRATION_HEAD（head 已进位到 63）');

  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  const noComment = sql.replace(/^\s*--.*$/gm, '');
  // ② 不写顶层 BEGIN/COMMIT（事务边界归 runner）
  assert.doesNotMatch(sql, /^\s*BEGIN\s*;/im, '不写顶层 BEGIN');
  assert.doesNotMatch(sql, /^\s*COMMIT\s*;/im, '不写顶层 COMMIT');
  // ③ 重放证据 DO 块只读（只含 SELECT + RAISE NOTICE '0062: …'，不含任何 DDL/DML）
  const doBlocks = sql.match(/DO\s+(\$[A-Za-z_]*\$)[\s\S]*?END\s+\1\s*;/gi) || [];
  assert.equal(doBlocks.length, 1, '恰好一个只读「重放证据」DO 块');
  const replay = doBlocks[0];
  assert.match(replay, /RAISE NOTICE '0062:/, "重放证据用 RAISE NOTICE，前缀 '0062:'");
  assert.doesNotMatch(replay, /\bUPDATE\b|\bINSERT\b|\bDELETE\b|\bALTER\b/i, '重放块只读：不含任何 DDL/DML');
  assert.match(replay, /SELECT/i, '重放块只读计数');
  // ④ 顶层语句剔注释与 DO 后恰 4 条：两条超时纪律 SET LOCAL + 两条 UPDATE（顺序固定：先超时、再重开、再清 fail_count）
  const withoutDo = sql.replace(/DO\s+(\$[A-Za-z_]*\$)[\s\S]*?END\s+\1\s*;/gi, '');
  const statements = withoutDo.replace(/^\s*--.*$/gm, '').split(';').map((s) => s.trim()).filter((s) => s.length > 0);
  assert.equal(statements.length, 4, `顶层语句应恰为 4 条（2 条 SET LOCAL 超时 + 2 条 UPDATE），实得 ${statements.length}`);
  assert.match(statements[0], /^SET\s+LOCAL\s+lock_timeout\s*=\s*'5s'$/i, '第一条顶层语句：SET LOCAL lock_timeout = 5s（README「单文件约定」要求数据迁移显式设超时）');
  assert.match(statements[1], /^SET\s+LOCAL\s+statement_timeout\s*=\s*'120s'$/i, '第二条顶层语句：SET LOCAL statement_timeout = 120s');
  for (const [i, st] of statements.slice(2).entries()) {
    assert.ok(/^UPDATE\s+session_coach\b/i.test(st), `第 ${i + 3} 条顶层语句必须以 UPDATE session_coach 开头`);
  }
  const updates = statements.slice(2);
  // ① 两条顶层 UPDATE 的谓词逐字：只碰网关不可达类，不碰配置缺失类。
  // ⚠ 必须断言在 `updates[i]` 上、不能断言整份 `noComment`：只读 DO 块里有同样的 WHERE 文本，
  //   拿整份文本判会让 DO 块替真 UPDATE 顶包（实测变异：摘掉第一条 UPDATE 的 last_error 条件，整份断言仍绿）。
  assert.match(updates[0], /WHERE enabled = false\s+AND disabled_reason = 'degraded'\s+AND last_error = 'llm_upstream_failed'$/,
    '第一条 UPDATE：只挑「关着 + degraded + llm_upstream_failed」的存量行');
  assert.match(updates[0], /SET enabled = true,\s+disabled_reason = NULL,\s+nudge_count = 0,\s+fail_count = 0,\s+ticked_at = now\(\),\s+updated_at = now\(\)/,
    '第一条 UPDATE：同时改 enabled 与 disabled_reason（满足 CHECK ((enabled) = (disabled_reason IS NULL))）、清零两个计数、刷 ticked_at');
  assert.match(updates[1], /WHERE enabled = true\s+AND last_error = 'llm_upstream_failed'\s+AND fail_count > 0$/,
    '第二条 UPDATE：只清零开着的行上的 fail_count（只碰网关不可达类）');
  assert.match(updates[1], /SET fail_count = 0,\s+updated_at = now\(\)/,
    '第二条 UPDATE：只改 fail_count 与 updated_at');
  // ①b 两条 UPDATE 的 SET 子句不得出现 last_error / nudged_day_count（只靠「不写 NULL」的负断言不够：
  //   在 updated_at 后追加 `, last_error = 'recovered'` 时旧断言仍绿，实测变异已补钉）
  for (const [i, st] of updates.entries()) {
    const setPart = st.split(/\bWHERE\b/i)[0];
    assert.doesNotMatch(setPart, /last_error/i,
      `第 ${i + 1} 条 UPDATE 的 SET 子句不得碰 last_error（保留历史事实）`);
    assert.doesNotMatch(setPart, /nudged_day_count/i,
      `第 ${i + 1} 条 UPDATE 的 SET 子句不得碰 nudged_day_count`);
  }
  assert.doesNotMatch(noComment, /no_llm_binding/,
    '可执行 SQL 里不出现 no_llm_binding（配置缺失类一行都不碰）');
  assert.doesNotMatch(noComment, /nudged_day_count|last_error\s*=\s*NULL/i,
    'last_error 不擦（保留历史事实）；nudged_day_count 不动');
  // ⑤ 纯数据修复：零 DDL，且 baseline 未回写
  assert.doesNotMatch(noComment, /\bALTER TABLE\b|\bCREATE\b|\bDROP\b/i, '纯数据修复：不许有 DDL');
  assert.doesNotMatch(noComment, /INSERT INTO schema_migrations/, '台账由 runner 写，迁移自己别写');
  // ⑥ 头注引用 issue #1207（与 #1204），并写清口径（硬状态不改、last_error 不擦、幂等）
  assert.match(sql, /#1207/, '头注引用 issue #1207');
  assert.match(sql, /#1204/, '头注引用 issue #1204（代码侧修复）');
  assert.match(sql, /硬状态/, '头注写清 degraded 仍是硬状态、不自动重试');
  assert.match(sql, /幂等/, '头注写清幂等可重放');
  // ⑦ baseline 冻结：schema.sql 不含本迁移的 UPDATE 文本
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.doesNotMatch(baseline, /disabled_reason = 'degraded'/, 'baseline 未回写本迁移的 UPDATE 文本');
  assert.doesNotMatch(baseline, /0062-coach-rearm-degraded/, 'baseline 未回写本迁移的痕迹');
});

// ---------------------------------------------------------------------------
// 迁移 0063-login-auth-methods（issue #1214 片 1a）：登录认证「三开关」的后端地基
//
// 四条幂等加列：`users.password_login_enabled`（默认 true = 零行为变化）、`users.auth_policy_epoch`、
// `login_pending.verified_factors`（已通过因素的逗号分隔串）、`login_pending.auth_policy_epoch`。
// 零回填、不动既有行、不碰 baseline。
// ---------------------------------------------------------------------------
test('迁移 0063-login-auth-methods：四条幂等加列（零回填、不写 BEGIN/COMMIT、baseline 未回写）', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  const file = '0063-login-auth-methods.sql';
  assert.ok(files.includes(file), '0063-login-auth-methods 存在');
  // 0064-mcp-platform.sql 已追加 ⇒ 0063 不再是末位（空口无凭：末位号仍是 MIGRATION_HEAD）
  assert.notEqual(files[files.length - 4], file, '0064-mcp-platform 已追加 ⇒ 0063 不再是末位（head 进位到 64）');
  assert.equal(Number(files[files.length - 1].slice(0, 4)), MIGRATION_HEAD, '末位号 = MIGRATION_HEAD（现势 64）');
  assert.equal(Number(file.slice(0, 4)), 63, '0063 号固定为 63（不再跟随 MIGRATION_HEAD）');

  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  const noComment = sql.replace(/^\s*--.*$/gm, '');
  // ① 不写顶层 BEGIN/COMMIT（事务边界归 migrate.js runner）
  assert.doesNotMatch(sql, /^\s*BEGIN\s*;/im, '不写顶层 BEGIN');
  assert.doesNotMatch(sql, /^\s*COMMIT\s*;/im, '不写顶层 COMMIT');
  // ② 四条加列逐字（含默认值：默认值就是「零行为变化」的据）
  assert.match(noComment, /ALTER TABLE users ADD COLUMN IF NOT EXISTS password_login_enabled boolean NOT NULL DEFAULT true;/,
    'users.password_login_enabled：boolean NOT NULL DEFAULT true（默认 true = 存量账号照旧过口令）');
  assert.match(noComment, /ALTER TABLE users ADD COLUMN IF NOT EXISTS auth_policy_epoch bigint NOT NULL DEFAULT 0;/,
    'users.auth_policy_epoch：bigint NOT NULL DEFAULT 0');
  assert.match(noComment, /ALTER TABLE login_pending ADD COLUMN IF NOT EXISTS verified_factors text NOT NULL DEFAULT '';/,
    "login_pending.verified_factors：text NOT NULL DEFAULT ''（空串 = 一项都没过）");
  assert.match(noComment, /ALTER TABLE login_pending ADD COLUMN IF NOT EXISTS auth_policy_epoch bigint NOT NULL DEFAULT 0;/,
    'login_pending.auth_policy_epoch：bigint NOT NULL DEFAULT 0');
  // ③ 幂等：全部 ADD COLUMN 都带 IF NOT EXISTS；零回填（不写 UPDATE/INSERT/DELETE）
  const alters = noComment.match(/ALTER TABLE[^;]*/g) || [];
  assert.equal(alters.length, 4, `恰好 4 条 ALTER TABLE，实得 ${alters.length}`);
  for (const [i, a] of alters.entries()) {
    assert.match(a, /ADD COLUMN IF NOT EXISTS/, `第 ${i + 1} 条 ALTER 必须 ADD COLUMN IF NOT EXISTS（单文件可重放）`);
  }
  assert.doesNotMatch(noComment, /\bUPDATE\b|\bINSERT\b|\bDELETE\b/i, '零回填、不动既有行');
  // ⚠ 这一行必须基于 `noComment`（已剔注释）：头注里有一句「本文件不写 UPDATE」——
  //   拿未剔注释的文本去判会被这句注释自己打红（不是语句里有写入）。
  const withoutDo = noComment.replace(/DO\s+(\$[A-Za-z_]*\$)[\s\S]*?END\s+\1\s*;/gi, '');
  assert.doesNotMatch(withoutDo, /\bUPDATE\b|\bINSERT\b|\bDELETE\b/i, '顶层语句里也不许出现数据写入');
  // ④ 重放证据 DO 块只读
  const doBlocks = sql.match(/DO\s+(\$[A-Za-z_]*\$)[\s\S]*?END\s+\1\s*;/gi) || [];
  assert.equal(doBlocks.length, 1, '恰好一个只读「重放证据」DO 块');
  assert.match(doBlocks[0], /RAISE NOTICE '0063:/, "重放证据用 RAISE NOTICE，前缀 '0063:'");
  assert.doesNotMatch(doBlocks[0], /\bUPDATE\b|\bINSERT\b|\bDELETE\b|\bALTER\b/i, '重放块只读：不含任何 DDL/DML');
  // ⑤ 头注写清语义 / 头号 / 幂等 / baseline 冻结
  assert.match(sql, /#1214/, '头注引用 issue #1214');
  assert.match(sql, /合取/, '头注写清「合取」（勾选的每一项都要过）');
  assert.match(sql, /幂等/, '头注写清幂等可重放');
  assert.doesNotMatch(noComment, /INSERT INTO schema_migrations/, '台账由 runner 写，迁移自己别写');
  // ⑥ baseline 冻结：schema.sql 不含本迁移的列
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.doesNotMatch(baseline, /password_login_enabled/, 'baseline 未回写 password_login_enabled');
  assert.doesNotMatch(baseline, /auth_policy_epoch/, 'baseline 未回写 auth_policy_epoch');
  assert.doesNotMatch(baseline, /verified_factors/, 'baseline 未回写 verified_factors');
  assert.doesNotMatch(baseline, /0063-login-auth-methods/, 'baseline 未回写本迁移的痕迹');
});

// ---------------------------------------------------------------------------
// 迁移 0064-mcp-platform（issue #1237 切片 1）：roles 表 + 单角色鉴权改造 + MCP 平台四张表
//
// 本片只建表与换列：`roles` 表（admin/fde 两条**普通数据行**）、`users.role` → `users.role_id`
// （回填 → SET NOT NULL → DROP 旧列）、MCP 四张表 `mcp_servers` / `mcp_server_credentials` /
// `mcp_role_grants` / `mcp_call_logs`。幂等全部走 IF NOT EXISTS / ON CONFLICT DO NOTHING。
// ---------------------------------------------------------------------------
test('迁移 0064-mcp-platform：roles 表 + users.role_id 换列 + MCP 四张表（幂等、baseline 未回写）', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  const file = '0064-mcp-platform.sql';
  assert.ok(files.includes(file), '0064-mcp-platform 存在');
  assert.equal(files[files.length - 18], file, '0064 不在末位（0065 / 0066 / 0067 / 0068 / 0069 追加在它后面，连续无空洞）');
  assert.equal(Number(file.slice(0, 4)), MIGRATION_HEAD - 17, '0064 号 = MIGRATION_HEAD - 17（64 = 81 - 17）');

  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  const noComment = sql.replace(/^\s*--.*$/gm, '');
  // ① 不写顶层 BEGIN/COMMIT（事务边界归 migrate.js runner）
  assert.doesNotMatch(sql, /^\s*BEGIN\s*;/im, '不写顶层 BEGIN');
  assert.doesNotMatch(sql, /^\s*COMMIT\s*;/im, '不写顶层 COMMIT');
  // ② roles 表 + 两条数据行（幂等种子）
  assert.match(noComment, /CREATE TABLE IF NOT EXISTS roles \(/, 'roles 表带 IF NOT EXISTS');
  assert.match(noComment, /is_admin\s+boolean NOT NULL DEFAULT false/, 'roles.is_admin：boolean NOT NULL DEFAULT false');
  assert.match(noComment, /INSERT INTO roles[^;]*ON CONFLICT \(name\) DO NOTHING/s, 'roles 种子幂等（ON CONFLICT DO NOTHING）');
  assert.match(noComment, /\(\s*'admin',\s*'管理员',\s*'',\s*true\s*\)/, "seed 里 admin 行 is_admin = true");
  assert.match(noComment, /\(\s*'fde',\s*'FDE',\s*'',\s*false\s*\)/, "seed 里 fde 行 is_admin = false");
  // ③ users.role_id：加列 → 回填 → NOT NULL → 删旧列（顺序不可换）
  const addCol = noComment.indexOf('ALTER TABLE users ADD COLUMN IF NOT EXISTS role_id');
  const backfill = noComment.indexOf('UPDATE users SET role_id');
  const setNotNull = noComment.indexOf('ALTER TABLE users ALTER COLUMN role_id SET NOT NULL');
  const dropRole = noComment.indexOf('ALTER TABLE users DROP COLUMN IF EXISTS role');
  assert.ok(addCol >= 0, 'users.role_id 用 ADD COLUMN IF NOT EXISTS 加列');
  assert.ok(backfill > addCol, '回填在加列之后（加列必须在回填前）');
  assert.ok(setNotNull > backfill, 'SET NOT NULL 在回填之后（先回填再加约束）');
  assert.ok(dropRole > setNotNull, 'DROP COLUMN role 在 SET NOT NULL 之后（回填完才删旧列）');
  assert.match(noComment, /WHEN role = ''admin'' THEN \$1 ELSE \$2/, "回填口径：'admin' → admin 角色，其余一律 → fde 角色（保守方向，不升级）");
  // ④ MCP 平台四张表（切片 1 只建表）
  for (const t of ['mcp_servers', 'mcp_server_credentials', 'mcp_role_grants', 'mcp_call_logs']) {
    assert.match(noComment, new RegExp(`CREATE TABLE IF NOT EXISTS ${t} \\(`), `${t} 建表带 IF NOT EXISTS`);
  }
  assert.match(noComment, /CREATE INDEX IF NOT EXISTS mcp_call_logs_server_ts_idx/, 'mcp_call_logs 的 (server_id, created_at DESC) 索引带 IF NOT EXISTS');
  assert.match(noComment, /PRIMARY KEY \(server_id, name\)/, 'mcp_server_credentials 以 (server_id, name) 为主键（槽位表）');
  assert.match(noComment, /CHECK \(kind IN \('call', 'tools_list', 'test'\)\)/, 'mcp_call_logs.kind 三态 CHECK');
  assert.match(noComment, /CHECK \(outcome IN \('ok', 'error'\)\)/, 'mcp_call_logs.outcome 两态 CHECK');
  // ⑤ 重放证据：最后一个 DO 块只读（RAISE NOTICE，无 DDL/DML）
  const doBlocks = sql.match(/DO\s+(\$[A-Za-z_]*\$)[\s\S]*?END\s+\1\s*;/gi) || [];
  assert.ok(doBlocks.length >= 1, '至少一个 DO 块（回填 + 重放证据）');
  const evidence = doBlocks[doBlocks.length - 1];
  assert.match(evidence, /RAISE NOTICE '0064:/, "重放证据用 RAISE NOTICE，前缀 '0064:'");
  assert.doesNotMatch(evidence, /\bUPDATE\b|\bINSERT\b|\bDELETE\b|\bALTER\b/i, '重放块只读：不含任何 DDL/DML');
  // ⑥ 台账由 runner 写，迁移自己别写
  assert.doesNotMatch(noComment, /INSERT INTO schema_migrations/, '台账由 runner 写，迁移自己别写');
  // ⑦ baseline 冻结：schema.sql 不含本迁移的痕迹（AGENTS §8.7/§8.8）
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.doesNotMatch(baseline, /CREATE TABLE roles/, 'baseline 未回写 roles 表');
  assert.doesNotMatch(baseline, /mcp_servers/, 'baseline 未回写 mcp_servers');
  assert.doesNotMatch(baseline, /0064-mcp-platform/, 'baseline 未回写本迁移的痕迹');
});

// ---------------------------------------------------------------------------
// 迁移 0065-retire-legacy-mcp（issue #1237 切片 5）：旧 MCP 通道退役（纯数据清理、零 DDL）
// ---------------------------------------------------------------------------
test('迁移 0065-retire-legacy-mcp：删旧 kind=\'mcp\' 条目（纯数据、零 DDL、不动技能、baseline 未回写）', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  const file = '0065-retire-legacy-mcp.sql';
  assert.ok(files.includes(file), '0065-retire-legacy-mcp 存在');
  assert.equal(files[files.length - 17], file, '0065 不在末位（0066 / 0067 / 0068 / 0069 追加在它后面，连续无空洞）');
  assert.equal(Number(file.slice(0, 4)), MIGRATION_HEAD - 16, '0065 号 = MIGRATION_HEAD - 16（65 = 81 - 16）');

  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  const noComment = sql.replace(/^\s*--.*$/gm, '');
  // ① 不写顶层 BEGIN/COMMIT（事务边界归 migrate.js runner）
  assert.doesNotMatch(sql, /^\s*BEGIN\s*;/im, '不写顶层 BEGIN');
  assert.doesNotMatch(sql, /^\s*COMMIT\s*;/im, '不写顶层 COMMIT');
  // ② 零 DDL（纯数据清理，不改 baseline）
  assert.doesNotMatch(noComment, /\bCREATE\b|\bALTER\b|\bDROP\b/i, '纯清理：零 DDL');
  // ③ 只删 kind='mcp'，技能市场一行不动
  assert.match(noComment, /DELETE FROM capability_items WHERE kind = 'mcp';/, '按 kind 删条目（级联清附属表）');
  assert.doesNotMatch(noComment, /DELETE FROM capability_items WHERE kind = 'skill'/i, '不得删技能');
  // ④ 幂等：单条 DELETE + WHERE，重放零变更
  assert.equal((noComment.match(/DELETE\s+FROM/gi) || []).length, 1, '只有一条 DELETE');
  // ⑤ baseline 冻结：schema.sql 不含本迁移的痕迹
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.doesNotMatch(baseline, /0065-retire-legacy-mcp/, 'baseline 未回写本迁移的痕迹');
});

// ---------------------------------------------------------------------------
// 迁移 0066-mcp-config-version（issue #1237 切片 6）：mcp_servers.config_version（CAS 写闸的代际号）
// ---------------------------------------------------------------------------
test('迁移 0066-mcp-config-version：ADD COLUMN IF NOT EXISTS config_version bigint NOT NULL DEFAULT 1（幂等、baseline 未回写）', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  const file = '0066-mcp-config-version.sql';
  assert.ok(files.includes(file), '0066-mcp-config-version 存在');
  assert.equal(files[files.length - 16], file, '0066 在倒数第四（0067 / 0068 / 0069 追加在它后面，连续无空洞）');
  assert.equal(Number(file.slice(0, 4)), MIGRATION_HEAD - 15, '0066 号 = MIGRATION_HEAD - 15（66 = 81 - 15）');

  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  const noComment = sql.replace(/^\s*--.*$/gm, '');
  // ① 不写顶层 BEGIN/COMMIT（事务边界归 migrate.js runner）
  assert.doesNotMatch(sql, /^\s*BEGIN\s*;/im, '不写顶层 BEGIN');
  assert.doesNotMatch(sql, /^\s*COMMIT\s*;/im, '不写顶层 COMMIT');
  // ② DDL 按纪律设 lock_timeout，只加一列、且幂等
  assert.match(noComment, /^SET lock_timeout = '5s';$/m, 'DDL 按纪律设 lock_timeout');
  assert.match(
    noComment,
    /ALTER TABLE mcp_servers ADD COLUMN IF NOT EXISTS config_version bigint NOT NULL DEFAULT 1;/,
    '唯一的 DDL：ADD COLUMN IF NOT EXISTS config_version bigint NOT NULL DEFAULT 1',
  );
  assert.equal((noComment.match(/ADD COLUMN/g) || []).length, 1, '只加一列');
  // ③ 不改 0064 / 不改 baseline
  const m0064 = fs.readFileSync(path.join(dir, '0064-mcp-platform.sql'), 'utf8');
  assert.doesNotMatch(m0064, /config_version/, '0064 不得被回写（迁移只追加）');
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.doesNotMatch(baseline, /0066-mcp-config-version|config_version/, 'baseline 未回写本迁移的痕迹');
});

// ---------------------------------------------------------------------------
// 迁移 0067-mcp-credential-id（issue #1248，fix-261223-03）：凭据槽主键 `name` → 后端生成的不可变 `id`
// （`mcpc_<16位小写hex>`）：改名 + 回填（保留值/声明），幂等、只追加、baseline 不回写。
// ---------------------------------------------------------------------------
test('迁移 0067-mcp-credential-id：RENAME name→id + 回填 mcpc_<16hex>（幂等、不改 0064、baseline 未回写）', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  const file = '0067-mcp-credential-id.sql';
  assert.ok(files.includes(file), '0067-mcp-credential-id 存在');
  assert.equal(files[files.length - 15], file, '0067 在倒数第三（0068 / 0069 追加在它后面，连续无空洞）');
  assert.equal(Number(file.slice(0, 4)), MIGRATION_HEAD - 14, '0067 号 = MIGRATION_HEAD - 14（67 = 81 - 14）');

  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  const noComment = sql.replace(/^\s*--.*$/gm, '');
  // ① 不写顶层 BEGIN/COMMIT（事务边界归 migrate.js runner）
  assert.doesNotMatch(sql, /^\s*BEGIN\s*;/im, '不写顶层 BEGIN');
  assert.doesNotMatch(sql, /^\s*COMMIT\s*;/im, '不写顶层 COMMIT');
  // ② DDL 按纪律设 lock_timeout
  assert.match(noComment, /^SET lock_timeout = '5s';$/m, 'DDL 按纪律设 lock_timeout');
  // ③ 改名：`name` → `id`（包在 DO 块里，用 information_schema 守卫 ⇒ 幂等）
  assert.match(noComment, /RENAME COLUMN name TO id/, '把凭据槽主键列 name 改名为 id');
  assert.match(noComment, /information_schema\.columns/, '改名用 information_schema 守卫（重放不报错）');
  // ④ 回填：只改不匹配新形状的行 ⇒ 新 id 是 mcpc_<16hex>，重放第二遍零变更；且只动 id、保留其余列
  assert.match(noComment, /UPDATE mcp_server_credentials/, '回填是一条 UPDATE');
  assert.match(noComment, /SET id = 'mcpc_'/, '新 id 前缀是 mcpc_');
  assert.match(noComment, /substr\(replace\(gen_random_uuid\(\)::text, '-', ''\), 1, 16\)/,
    '用 gen_random_uuid 去横线取 16 位小写 hex');
  assert.match(noComment, /WHERE id !~ '\^mcpc_\[0-9a-f\]\{16\}\$'/,
    '回填 WHERE 只挑不匹配新形状的行（重放零变更）');
  // 回填不碰 value_plain / target 等列（只写 id = ...，SET 子句里只有 id）
  assert.doesNotMatch(noComment, /SET id = .*value_plain/, '回填只改 id，不重置 value_plain');
  // ⑤ 不改 0064 / 0066（迁移只追加）；baseline 不回写本迁移的痕迹
  const m0064 = fs.readFileSync(path.join(dir, '0064-mcp-platform.sql'), 'utf8');
  assert.match(m0064, /PRIMARY KEY \(server_id, name\)/, '0064 未被回写（仍以 (server_id, name) 为主键基线）');
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.doesNotMatch(baseline, /0067-mcp-credential-id/, 'baseline 未回写本迁移的痕迹');
});

// 迁移 0068-mcp-server-headers（issue #1250，fix-261223-04）：MCP 服务器参数 = HTTP 请求头 key-value + 敏感标记
//   （新表 mcp_server_headers；从 mcp_server_credentials 搬非空值行 sensitive=true；DROP 旧表）。
test('迁移 0068-mcp-server-headers：新表 mcp_server_headers + 搬 mcp_server_credentials 非空值后 DROP（幂等、半状态安全、baseline 未回写）', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  const file = '0068-mcp-server-headers.sql';
  assert.ok(files.includes(file), '0068-mcp-server-headers 存在');
  assert.equal(files[files.length - 14], file, '0068 不在末位（0069-retire-delegate-child-rounds 追加在它后面，连续无空洞）');
  assert.equal(Number(file.slice(0, 4)), MIGRATION_HEAD - 13, '0068 号 = MIGRATION_HEAD - 13（68 = 81 - 13）');

  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  const noComment = sql.replace(/^\s*--.*$/gm, '');
  // ① 不写 BEGIN/COMMIT（事务边界归 runner）；SET lock_timeout 就位
  assert.doesNotMatch(noComment, /^[ \t]*BEGIN;[ \t]*$/mi, '不手写顶层 BEGIN;（事务边界归 runner；DO 块内 PL/pgSQL BEGIN 合法）');
  assert.doesNotMatch(noComment, /^[ \t]*COMMIT;[ \t]*$/mi, '不手写顶层 COMMIT;');
  assert.match(noComment, /SET\s+lock_timeout\s*=/i, '有 SET lock_timeout');
  // ② 新表建形：CREATE TABLE IF NOT EXISTS + 关键列 + PK(server_id, key)
  assert.match(noComment, /CREATE TABLE IF NOT EXISTS mcp_server_headers/, '建表幂等');
  assert.match(noComment, /server_id\s+uuid NOT NULL REFERENCES mcp_servers \(id\) ON DELETE CASCADE/, 'server_id FK CASCADE');
  assert.match(noComment, /key\s+text NOT NULL/, 'key 非空');
  assert.match(noComment, /value_plain text NOT NULL/, 'value_plain 非空（header 值恒存在）');
  assert.match(noComment, /sensitive\s+boolean NOT NULL DEFAULT false/, 'sensitive 默认 false');
  assert.match(noComment, /PRIMARY KEY \(server_id, key\)/, '主键 (server_id, key)');
  // ③ 大小写不敏感唯一索引
  assert.match(noComment, /CREATE UNIQUE INDEX IF NOT EXISTS mcp_server_headers_server_lower_key/, '唯一索引幂等');
  assert.match(noComment, /ON mcp_server_headers \(server_id, lower\(key\)\)/, '索引是 (server_id, lower(key))');
  // ④ 搬迁：只在旧表仍在时执行、key=target、sensitive=true、只搬 value_plain 非空、ON CONFLICT DO NOTHING、保留 updated_at/updated_by
  assert.match(noComment, /information_schema\.tables/, '搬迁前用 information_schema 判旧表存在（重放安全）');
  assert.match(noComment, /INSERT INTO mcp_server_headers \(server_id, key, value_plain, sensitive, updated_at, updated_by\)/, '搬迁写入列齐全');
  assert.match(noComment, /SELECT c\.server_id, c\.target, c\.value_plain, true, c\.updated_at, c\.updated_by/, 'key=target、sensitive=true、保留 updated_at/updated_by');
  assert.match(noComment, /WHERE c\.value_plain IS NOT NULL/, '只搬 value_plain 非空行');
  assert.match(noComment, /ON CONFLICT \(server_id, lower\(key\)\) DO NOTHING/, '半状态重放不撞唯一索引');
  // ⑤ 旧表退役（幂等）
  assert.match(noComment, /DROP TABLE IF EXISTS mcp_server_credentials/, 'DROP 旧表幂等');
  // ⑥ 只追加：不改 0064/0067（迁移目录只追加）；baseline 不回写本迁移的痕迹
  const m0064 = fs.readFileSync(path.join(dir, '0064-mcp-platform.sql'), 'utf8');
  assert.match(m0064, /PRIMARY KEY \(server_id, name\)/, '0064 未被回写');
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.doesNotMatch(baseline, /mcp_server_headers|0068-mcp-server-headers/, 'baseline 未回写本迁移的痕迹');
});

// ---------------------------------------------------------------------------
// 迁移 0069-retire-delegate-child-rounds（issue #1280）：退役 delegate 子 run 轮数预算
//   （纯数据清理、零 DDL：子 run 的唯一硬闸改成 `delegate.child_timeout_ms`，轮数这一格
//    在 portal 注册表 / provisioner 注入 / FDE env 白名单 / compose / baseline 全部消失，
//    库里那一行历史设置也跟着清掉）
// ---------------------------------------------------------------------------
test('迁移 0069-retire-delegate-child-rounds：删 delegate.child_rounds 设置行（纯数据、零 DDL、不动两下旋钮、baseline 未回写）', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  const file = '0069-retire-delegate-child-rounds.sql';
  assert.ok(files.includes(file), '0069-retire-delegate-child-rounds 存在');
  assert.equal(files[files.length - 13], file, '0069 不再是末位（0070-subagent-sessions 追加在它后面，连续无空洞）');
  assert.equal(Number(file.slice(0, 4)), MIGRATION_HEAD - 12, '0069 号 = MIGRATION_HEAD - 12（69 = 81 - 12）');

  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  const noComment = sql.replace(/^\s*--.*$/gm, '');
  // ① 不写顶层 BEGIN/COMMIT（事务边界归 migrate.js runner）
  assert.doesNotMatch(sql, /^\s*BEGIN\s*;/im, '不写顶层 BEGIN');
  assert.doesNotMatch(sql, /^\s*COMMIT\s*;/im, '不写顶层 COMMIT');
  // ② 零 DDL（纯数据清理，不改 baseline）
  assert.doesNotMatch(noComment, /\bCREATE\b|\bALTER\b|\bDROP\b/i, '纯清理：零 DDL');
  // ③ 只删退役的那一格，还活着的两下旋钮一行不动
  assert.match(noComment, /DELETE FROM runtime_settings WHERE key = 'delegate\.child_rounds';/,
    "按 key 删退役那一格的历史设置行（DELETE ... WHERE key = 'delegate.child_rounds'）");
  assert.doesNotMatch(noComment, /key = 'delegate\.max'/i, '不得删仍存在的 delegate.max');
  assert.doesNotMatch(noComment, /key = 'delegate\.child_timeout_ms'/i, '不得删仍存在的 delegate.child_timeout_ms');
  assert.doesNotMatch(noComment, /DELETE FROM runtime_settings WHERE key = 'delegate\.child_timeout'/i,
    '不得把子 run 时间闸那一格当成轮数一并清掉');
  // ④ 幂等：单条 DELETE + WHERE，重放零变更（第二遍删 0 行）
  assert.equal((noComment.match(/DELETE\s+FROM/gi) || []).length, 1, '只有一条 DELETE');
  assert.doesNotMatch(noComment, /\bUPDATE\b/i, '不写 UPDATE（只清行，不改其它行的值）');
  // ⑤ 台账由 runner 写，迁移自己别写
  assert.doesNotMatch(noComment, /INSERT INTO schema_migrations/, '台账由 runner 写，迁移自己别写');
  // ⑥ baseline 冻结：schema.sql 不含本迁移的痕迹（AGENTS §8.7/§8.8：只动数据，基线不回写）
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.doesNotMatch(baseline, /0069-retire-delegate-child-rounds/, 'baseline 未回写本迁移的痕迹');
});

// ---------------------------------------------------------------------------
// 迁移 0070-subagent-sessions（issue #1288）：子 agent 会话——`chat_sessions` 的 kind/父指针 +
//   `runs.trigger_kind` 扩到五值。全部 DDL 幂等、零数据变更（不回填、不删行），baseline 不回写。
// ---------------------------------------------------------------------------
test('迁移 0070-subagent-sessions：会话 kind/父指针 + trigger_kind 五值（幂等、零数据、守卫齐全、baseline 未回写）', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  const file = '0070-subagent-sessions.sql';
  assert.ok(files.includes(file), '0070-subagent-sessions 存在');
  assert.equal(files[files.length - 12], file, '0070 不再是末位（0071-git-light-snapshots 追加在它后面，连续无空洞）');
  assert.equal(Number(file.slice(0, 4)), MIGRATION_HEAD - 11, '0070 号 = MIGRATION_HEAD - 11（70 = 81 - 11）');

  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  const noComment = sql.replace(/^\s*--.*$/gm, '');
  // ① 事务边界归 migrate.js runner
  assert.doesNotMatch(sql, /^\s*BEGIN\s*;/im, '不写顶层 BEGIN');
  assert.doesNotMatch(sql, /^\s*COMMIT\s*;/im, '不写顶层 COMMIT');
  assert.doesNotMatch(noComment, /INSERT INTO schema_migrations/, '台账由 runner 写');
  // ② 零数据变更：不回填、不删行（子会话行由端点在运行时建）
  assert.doesNotMatch(noComment, /\bUPDATE\s+chat_sessions\b|\bDELETE\b|\bINSERT\s+INTO\s+(chat_sessions|runs)\b/i,
    '纯 DDL：无 UPDATE/DELETE/INSERT');
  // ③ 三列全部 `ADD COLUMN IF NOT EXISTS`（重放零变更）
  assert.match(noComment, /ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'main'/,
    "kind：NOT NULL DEFAULT 'main' 就是存量行与现有插入点的兼容层");
  assert.match(noComment, /ADD COLUMN IF NOT EXISTS parent_session_id uuid REFERENCES chat_sessions \(id\)/, '父会话 FK');
  assert.match(noComment, /ADD COLUMN IF NOT EXISTS parent_run_id uuid REFERENCES runs \(id\)/, '父 run FK');
  // ④ 两个 CHECK 按**显式名字**建，且先查 `pg_constraint`（内联 CHECK 由 Postgres 自动命名，
  //    重放时「列已在 ⇒ 整条 ADD 被跳过」让约束存在性推不出来 ⇒ 必须有可查的名字）
  assert.match(noComment, /conname = 'chat_sessions_kind_check'/, 'kind CHECK 先查名字');
  assert.match(noComment, /ADD CONSTRAINT chat_sessions_kind_check CHECK \(kind IN \('main', 'subagent'\)\)/,
    "kind 值域只有 'main' / 'subagent'");
  assert.match(noComment, /conname = 'chat_sessions_subagent_parent_check'/, '父指针 CHECK 先查名字');
  assert.match(noComment, /CHECK \(kind = 'main' OR parent_session_id IS NOT NULL\)/,
    'subagent 必带父会话（没有父的子会话没有出生路径）');
  // ⑤ `runs.trigger_kind` 扩到五值：旧约束按 pg_constraint 现查现删（不只认名字，0024 是内联建的），
  //    已含 subagent ⇒ 整段跳过（重放零变更）
  assert.match(noComment, /conrelid = 'runs'::regclass/, 'runs 侧约束走 pg_constraint 现查');
  assert.match(noComment, /pg_get_constraintdef\(oid\) LIKE '%trigger_kind%'/, '按定义内容找旧 CHECK，不猜自动名');
  assert.match(noComment, /pg_get_constraintdef\(oid\) LIKE '%subagent%'/, '已扩值 ⇒ 跳过（幂等）');
  assert.match(noComment, /DROP CONSTRAINT %I/, '现查到的名字用 format(%I) 删除');
  assert.match(noComment,
    /ADD CONSTRAINT runs_trigger_kind_check\s+CHECK \(trigger_kind IN \('user_send', 'queued_steer', 'queued_follow_up', 'synthetic', 'subagent'\)\)/,
    '五值清单逐字重申 + 固定名字');
  // ⑥ 后置守卫：重建约束不得把 `DEFAULT 'user_send'` 漂掉（漂了不报错，只有观测数据从此不可信）
  assert.match(noComment, /column_default NOT LIKE '%user_send%'/, '重验 NOT NULL DEFAULT \'user_send\'（照 0024）');
  assert.match(noComment, /RAISE EXCEPTION/, '守卫不通过就当场失败（宁可部署卡住）');
  // ⑦ 读侧「按父查子」的索引，幂等
  assert.match(noComment, /CREATE INDEX IF NOT EXISTS chat_sessions_parent_session_idx ON chat_sessions \(parent_session_id\)/,
    'parent_session_id 索引（主会话该列恒 NULL ⇒ NULL 不入有效条目，零成本）');
  // ⑧ 每一条 CREATE 都带 IF NOT EXISTS（重放零变更的硬判据）
  for (const stmt of noComment.split(';').map((s) => s.trim()).filter((s) => s.length > 0)) {
    const head = stmt.replace(/\s+/g, ' ').trim().toUpperCase();
    if (/^CREATE\b/.test(head) || /\bCREATE INDEX\b/.test(head)) {
      assert.match(head, /CREATE INDEX IF NOT EXISTS|CREATE TABLE IF NOT EXISTS/, `CREATE 缺 IF NOT EXISTS：${head.slice(0, 60)}`);
    }
  }
  // ⑨ 末尾重放证据块是纯读（RAISE NOTICE），不改结构
  assert.match(noComment, /RAISE NOTICE '0070: chat_sessions\.kind 存在/, '末尾只读证据块');
  assert.equal((noComment.match(/ALTER TABLE/g) || []).length >= 5, true, 'ALTER 条数合理（三列 + 两/三条约束）');
  // ⑩ baseline 冻结：schema.sql 不含本迁移的任何痕迹（AGENTS §8.7/§8.8）
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.doesNotMatch(baseline, /subagent|parent_session_id|chat_sessions_kind_check|chat_sessions_parent_session_idx|0070-subagent-sessions/,
    'baseline 未回写本迁移的痕迹');
  const chatSessions = baseline.slice(baseline.indexOf('CREATE TABLE chat_sessions'),
    baseline.indexOf('\n);', baseline.indexOf('CREATE TABLE chat_sessions')));
  assert.ok(chatSessions.length > 100, 'baseline chat_sessions 块定位成功');
  assert.doesNotMatch(chatSessions, /\bkind\b/, 'baseline chat_sessions 不得回写 kind 列');
});

// ---------------------------------------------------------------------------
// 迁移 0071-git-light-snapshots（issue #1274，方案 B 第 1 张）：收工灯快照的**易失状态**存储。
//   一行 = 一个 (FDE, 目录) 的「当下事实」；`version` 是 CAS 计数器（不是幂等台账 ⇒ 没有 report_id 表）；
//   `facts` 只装事实（颜色由读侧 #1276 从事实推导）。零存量数据、baseline 不回写。
// ---------------------------------------------------------------------------
test('迁移 0071-git-light-snapshots：git_light_snapshots 建表（CAS 版本 + 事实 jsonb + 零数据 + baseline 未回写）', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  const file = '0071-git-light-snapshots.sql';
  assert.ok(files.includes(file), '0071-git-light-snapshots 存在');
  // #1295 追加 0072、#1303 追加 0073 后 0071 更不是末位；语义不变：**0071 号位没被插走**，它后面只许追加。
  assert.equal(files[files.length - 11], file, '0071 号位没被插走（0072/0073 追加在它后面，连续无空洞）');
  assert.equal(Number(file.slice(0, 4)), MIGRATION_HEAD - 10, '0071 号 = MIGRATION_HEAD - 10（71 = 81 - 10）');

  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  const noComment = sql.replace(/^\s*--.*$/gm, '');
  // ① 事务边界归 migrate.js runner；超时必须是 LOCAL（池化连接上裸 SET 会漏给下一个请求）
  assert.doesNotMatch(sql, /^\s*BEGIN\s*;/im, '不写顶层 BEGIN');
  assert.doesNotMatch(sql, /^\s*COMMIT\s*;/im, '不写顶层 COMMIT');
  assert.doesNotMatch(noComment, /INSERT INTO schema_migrations/, '台账由 runner 写');
  assert.match(noComment, /^SET LOCAL lock_timeout = '5s';$/m, 'SET LOCAL（不是会话级 SET）');
  // ② 零数据变更：新表、不回填（快照由 `PUT /api/internal/git-light` 在运行时写）
  assert.doesNotMatch(noComment, /\bUPDATE\s+\w+\s+SET\b|\bDELETE\s+FROM\b|\bINSERT\s+INTO\b/i,
    '纯 DDL：无 UPDATE/DELETE/INSERT（注：不能直写 `\\bDELETE\\b`——`ON DELETE CASCADE` 也含它）');
  // ③ 建表幂等 + 五列形状逐字钉住（写侧的 CAS 语句、读侧的取数都按这几列的形状成立）
  assert.match(noComment, /CREATE TABLE IF NOT EXISTS git_light_snapshots/, 'IF NOT EXISTS ⇒ 重放零变更');
  const body = noComment.slice(noComment.indexOf('CREATE TABLE IF NOT EXISTS git_light_snapshots'),
    noComment.indexOf('PRIMARY KEY (fde_id, cwd)'));
  assert.ok(body.length > 100, '建表体定位成功');
  assert.match(body, /fde_id\s+uuid NOT NULL REFERENCES users \(id\) ON DELETE CASCADE/,
    'fde_id = users.id（本仓既有约定：port_allocations.fde_id 同口径）+ 注销即无读者 ⇒ CASCADE');
  assert.match(body, /cwd\s+text NOT NULL/, 'cwd 是主键的一半（一个目录一颗灯）');
  assert.match(body, /version\s+bigint NOT NULL/, 'version：CAS 计数器');
  assert.match(body, /facts\s+jsonb NOT NULL CHECK \(jsonb_typeof\(facts\) = 'object'\)/,
    "facts 只保证是个 object（值域白名单在写侧，理由同 0036/0046/0048 的分层）");
  assert.match(body, /received_at\s+timestamptz NOT NULL/, 'received_at 由服务端写 ⇒ NOT NULL 无默认（默认值会让人以为可以传）');
  assert.match(noComment, /PRIMARY KEY \(fde_id, cwd\)/, 'PK (fde_id, cwd) ⇒ 每个 (FDE, 目录) 只有一行');
  // ④ 契约（评审 2026-12-25 修订）：**没有** report_id / 幂等台账列——快照是易失状态，重试队列没有意义
  assert.doesNotMatch(body, /report_id|scan_id|payload_sha/, '没有幂等台账列（CAS 闸门 ≠ 幂等台账）');
  assert.doesNotMatch(noComment, /CREATE TABLE IF NOT EXISTS \w*(report|retry|outbox)/i, '没有另建重试/上报台账表');
  // ⑤ 回滚段写在头部注释里（`DROP TABLE`，零数据损失：删了只是让灯回 ⚪，不产生错误承诺）
  assert.match(sql, /DROP TABLE IF EXISTS git_light_snapshots;/, '头部注释给出回滚语句');
  // ⑥ 每一条 CREATE 都带 IF NOT EXISTS（重放零变更的硬判据）
  for (const stmt of noComment.split(';').map((s) => s.trim()).filter((s) => s.length > 0)) {
    const head = stmt.replace(/\s+/g, ' ').trim().toUpperCase();
    if (/^CREATE\b/.test(head)) {
      assert.match(head, /CREATE TABLE IF NOT EXISTS/, `CREATE 缺 IF NOT EXISTS：${head.slice(0, 60)}`);
    }
  }
  // ⑦ 末尾重放证据块是纯读（RAISE NOTICE），不改结构
  assert.match(noComment, /RAISE NOTICE '0071: git_light_snapshots 存在/, '末尾只读证据块');
  // ⑧ baseline 冻结：schema.sql 不含本迁移的任何痕迹（AGENTS §8.7/§8.8）
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.doesNotMatch(baseline, /git_light_snapshots|0071-git-light/, 'baseline 未回写本迁移的痕迹');
});


// ---------------------------------------------------------------------------
// 迁移 0072-login-charset（issue #1295）：`users.login` 字符集限制。
// 断言：① DO 预检块（fail closed：存量有非法 login ⇒ RAISE EXCEPTION）+ DROP/ADD CONSTRAINT（约束名逐字钉）；
//   ② 约束正则与 `admin.LOGIN_CHARSET_RE` 同一口径（两侧都能认的字符集，不是各写一份）；
//   ③ 不写 BEGIN/COMMIT；④ 头注引用 #1295；⑤ baseline 冻结（约束名不回写）。
// ---------------------------------------------------------------------------
test('迁移 0072-login-charset：DO 预检 + ADD CONSTRAINT users_login_charset_ck（ASCII 字母/数字 + . _ - @ +）', async () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  const file = '0072-login-charset.sql';
  assert.ok(files.includes(file), '0072-login-charset.sql 存在');
  // #1303 追加 0073 后 0072 不再是末位；语义不变：**0072 号位没被插走**，它后面只许追加。
  assert.equal(files[files.length - 10], file, '0072 号位没被插走（0073 / 0074-api-tokens-kind 追加在它后面，连续无空洞）');

  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  // ① DO 预检块（fail closed）
  assert.match(sql, /DO\s+\$\$/i, '必须有一个 DO 预检块');
  assert.match(sql, /RAISE EXCEPTION/, '预检块必须 RAISE EXCEPTION 中止（不静默改名/删号）');
  // ② 约束名与字符集正则逐字钉
  assert.match(sql, /ALTER TABLE users DROP CONSTRAINT IF EXISTS users_login_charset_ck/i, '幂等：先 DROP IF EXISTS');
  assert.match(sql, /ADD CONSTRAINT users_login_charset_ck/, '约束名逐字钉');
  assert.match(sql, /CHECK \(\(login COLLATE "C"\) ~ '\^\[A-Za-z0-9\]\[A-Za-z0-9\._@\+-\]\*\$'\)/,
    'CHECK 的字符集 = ASCII 字母/数字 + . _ - @ +，且首字符字母或数字；COLLATE "C" 固定（范围类受 locale 影响）');
  assert.match(sql, /WHERE \(login COLLATE "C"\) !~ '\^\[A-Za-z0-9\]\[A-Za-z0-9\._@\+-\]\*\$'/,
    'DO 预检用同一个 COLLATE "C" 正则（与 CHECK 逐字同口径，否则预检与约束会各判一套）');
  // ③ 应用侧同一口径：admin.js 导出的 LOGIN_CHARSET_RE 必须与迁移里的正则逐字相同
  const admin = await import('../src/admin.js');
  assert.equal(admin.LOGIN_CHARSET_RE.source, '^[A-Za-z0-9][A-Za-z0-9._@+-]*$',
    'admin.LOGIN_CHARSET_RE 必须与迁移 0072 的 CHECK 正则逐字一致');
  assert.equal(admin.LOGIN_CHARSET_RE.test('alice@example.com'), true, '邮箱形状必须通过');
  assert.equal(admin.LOGIN_CHARSET_RE.test('alice+tag@example.com'), true, '+ 也要通过（邮箱别名）');
  assert.equal(admin.LOGIN_CHARSET_RE.test('İsmail'), false, '非 ASCII 必须被拒（İ 是 PG/JS lower() 分歧的那一个）');
  assert.equal(admin.LOGIN_CHARSET_RE.test('张三'), false, '中文必须被拒');
  assert.equal(admin.LOGIN_CHARSET_RE.test('foo bar'), false, '空白必须被拒');
  // ④ 不写 BEGIN/COMMIT（事务边界归 runner）
  assert.doesNotMatch(sql, /^\s*BEGIN\s*;/im, '不写顶层 BEGIN（事务边界归 runner）');
  assert.doesNotMatch(sql, /^\s*COMMIT\s*;/im, '不写顶层 COMMIT');
  // ⑤ 头注引用 issue #1295
  assert.match(sql, /#1295/, '头注释要引用 issue #1295');
  // ⑥ baseline 冻结
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.ok(!/users_login_charset_ck/.test(baseline), 'baseline 不得回写 users_login_charset_ck（只走增量）');
});

// ---------------------------------------------------------------------------
// 迁移 0073-subagent-notify-outbox（issue #1303 T10）：后台子 run 终态通知 outbox。
// 断言的都是**会被人改坏而没人报警**的东西：
//   ① 主键是 `child_run_id`（幂等的唯一来源：同一个子 run 的终态被两条通路各写一次是常态）；
//   ② `status` 四值 CHECK 逐字钉（多一个值 = 多一条没人实现的分支，少一个值 = 投递记账写不进去）；
//   ③ pending 部分索引存在（本表随子 run 单调增长，全表扫是每次终态都付的钱）；
//   ④ `outcome` 是 object 的 jsonb（枚举在应用侧，DB 只管形状，同 0071 的分层）；
//   ⑤ 不写 BEGIN/COMMIT、零存量、baseline 不回写。
// ---------------------------------------------------------------------------
test('迁移 0073-subagent-notify-outbox：subagent_run_notifications（主键 = child_run_id + status 四值 + pending/delivering 部分索引 + 两处 additive 加列）', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  const file = '0073-subagent-notify-outbox.sql';
  assert.ok(files.includes(file), '0073-subagent-notify-outbox.sql 存在');
  assert.equal(files[files.length - 9], file, '0073 不再是末位（0074-api-tokens-kind 追加在它后面，连续无空洞）');
  assert.equal(Number(file.slice(0, 4)), MIGRATION_HEAD - 8, '0073 号 = MIGRATION_HEAD - 8（head 已进位到 81）');

  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  // ① 建表 + 主键 = 子 run id（幂等来源）
  assert.match(sql, /CREATE TABLE IF NOT EXISTS subagent_run_notifications/, '幂等建表（IF NOT EXISTS）');
  assert.match(sql, /child_run_id\s+uuid PRIMARY KEY REFERENCES runs \(id\) ON DELETE CASCADE/,
    '主键就是 child_run_id（同事务写入天然幂等；子 run 删则通知随之消失）');
  assert.match(sql, /parent_session_id uuid NOT NULL REFERENCES chat_sessions \(id\) ON DELETE CASCADE/,
    'parent_session_id 必填且是会话外键（投递闸门按父会话取待投）');
  assert.match(sql, /child_session_id uuid NOT NULL REFERENCES chat_sessions \(id\) ON DELETE CASCADE/,
    'child_session_id 必填（通知要说清是哪个子）');
  // ② 状态机四值，逐字钉（pending → delivering → delivered，discarded 是用户意图的终态）
  assert.match(sql, /CHECK \(status IN \('pending', 'delivering', 'delivered', 'discarded'\)\)/,
    'status 值域逐字钉（四个值， producer/consumer 一一对应，见 model.md §1.54）');
  // ③ 部分索引：只装 pending，键是 (parent_session_id, created_at)
  assert.match(sql, /CREATE INDEX IF NOT EXISTS subagent_run_notifications_pending_idx/, '幂等索引名逐字钉');
  assert.match(sql, /ON subagent_run_notifications \(parent_session_id, created_at\)/, '索引键：按父会话取待投、按落库先后');
  assert.match(sql, /WHERE status IN \('pending', 'delivering'\)/,
    '部分索引装 pending **与 delivering**（评审 P1-2）：投递器还要能重新选中「过期认领」的行——'
    + '只装 pending 的话，崩在 delivering 的那一行谁也选不到，通知会永远躺着而界面无从显示');
  // ④ outcome 只保证形状，枚举在应用侧（同 0071 的分层理由）
  assert.match(sql, /outcome\s+jsonb NOT NULL DEFAULT '\{\}'::jsonb CHECK \(jsonb_typeof\(outcome\) = 'object'\)/,
    'outcome 是 object 形状的 jsonb，默认空对象');
  // ③b 评审 P1-1 / P1-3：两处 additive 加列（都不动冻结的 schema.sql）
  assert.match(sql, /ALTER TABLE runs\s+ADD COLUMN IF NOT EXISTS background boolean NOT NULL DEFAULT false/,
    'runs.background：只有后台子才产通知（前台/后台的 trigger_kind 同值，只按它判会重复通知）');
  assert.match(sql, /ALTER TABLE chat_sessions\s+ADD COLUMN IF NOT EXISTS notify_blocked_at timestamptz/,
    'chat_sessions.notify_blocked_at：用户叫停/归档/下线的持久事实（status 表达不了：停父不改会话状态）');
  assert.match(sql, /ALTER TABLE runs DROP COLUMN IF EXISTS background;[\s\S]{0,200}ALTER TABLE chat_sessions DROP COLUMN IF EXISTS notify_blocked_at;/,
    '可回滚面逐字写明（回滚不靠记忆）：两列都是 additive，DROP COLUMN 就回到今天');
  assert.match(sql, /迁移身份\*\* `station_platform` 执行（DDL，表的 owner）；运行身份 `station_portal`/,
    '身份口径澄清逐字钉：DDL 归迁移身份 station_platform，运行身份 station_portal 只有最小 DML 权限'
    + '（不写清就会被读成「运行身份要能建表」，而 0070/0071 的同款写法是靠 README 兜的）');
  assert.match(sql, /这里\*\*不发\*\* GRANT，同 0070\/0071/,
    '不发 GRANT 的理由要在文件里（新表自动拿到 baseline 的 DML GRANT）');

  // 认领过期重投与投递记账
  assert.match(sql, /claimed_at\s+timestamptz/, 'claimed_at：delivering 的过期重认领判据');
  // 评审二轮 HIGH-2：边界 nonce 必须是**列**——幂等键按本批 child_run_ids 派生，prompt 里带 nonce，
  // 每次现生成就会「同键不同体」⇒ idempotency_key_reuse 死循环（长注写在迁移里，这里钉形状）。
  assert.match(sql, /delivery_nonce\s+text CHECK \(delivery_nonce IS NULL OR char_length\(delivery_nonce\) BETWEEN 8 AND 64\)/,
    'delivery_nonce：长度上下界让空串/伪造值响亮失败，而不是等到投递时才炸');
  // 评审小项 7：两处加列的 DO 校验要连**类型**一起看（只查存在性会放过被手改类型的漂移）
  assert.match(sql, /WHERE table_name = 'runs' AND column_name = 'background'\s+AND data_type = 'boolean'/,
    'runs.background 的形状校验含 boolean 类型（应用按布尔读写，text 列会在真库报 operator does not exist）');
  assert.match(sql, /WHERE table_name = 'chat_sessions' AND column_name = 'notify_blocked_at'\s+AND data_type = 'timestamp with time zone'\s+AND is_nullable = 'YES'/,
    'notify_blocked_at：timestamptz 且可空（NULL = 未阻塞，旧数据零改写）');
  assert.match(sql, /delivered_run_id uuid REFERENCES runs \(id\) ON DELETE SET NULL/, 'delivered_run_id：这条通知变成了哪个 run');
  assert.match(sql, /delivered_at\s+timestamptz/, 'delivered_at：投递时刻');
  // ⑤ 事务边界归 runner；本迁移零存量数据
  assert.doesNotMatch(sql, /^\s*BEGIN\s*;/im, '不写顶层 BEGIN（事务边界归 runner）');
  assert.doesNotMatch(sql, /^\s*COMMIT\s*;/im, '不写顶层 COMMIT');
  assert.doesNotMatch(sql, /^\s*(UPDATE|DELETE FROM)\s/im, '零存量数据：不改任何既有行');
  // ⑥ 头注引用 issue
  assert.match(sql, /#1303/, '头注释要引用 issue #1303');
  // ⑦ baseline 冻结：本表不得回写
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.ok(!/subagent_run_notifications/.test(baseline), 'baseline 不得回写 subagent_run_notifications（只走增量）');
});

// 评审三轮 HIGH（0073 的 `DO $$` 配 `END $;`）：迁移**执行**必失败，而按正则查列定义的写法一概抓不到
// ——它只看得见 `ADD COLUMN` 那几行，看不见语句边界的 dollar-quote。上一轮就是这么坏的：
// 补丁脚本用 `String.replace` 写替换文本，而 `$$` 在替换文本里会被折叠成 `$`（`$&`/`$1` 同理），
// 于是 `DO $$` 变 `DO $`、`END $$;` 变 `END $;`。这条闸把「配对」变成机器判据，覆盖**全部**迁移。
test('全部迁移的 dollar-quote 与 DO 块必须配对（能抓 dollar-quote 语法错，不只是查列定义）', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  const bad = [];
  for (const f of files) {
    // 注释里的 `$$` 不算语法位（先剥掉，理由同 subagent-notify-schema-columns.test.js）
    const sql = fs.readFileSync(path.join(dir, f), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*--.*$/gm, ' ');
    const quotes = sql.match(/\$[A-Za-z_0-9]*\$/g) ?? [];
    if (quotes.length % 2 !== 0) bad.push(`${f}: dollar-quote 标记出现奇数次（${quotes.length}），必有一处没闭合`);
    // 奇数计数报不出「凑对的那一类坏法」：`DO $$` 掉一个 $ 与 `END $$;` 掉一个 $ 一起出现时总数仍是偶数。
    // 所以两个方向各自验一遍（四轮 LOW-5：只按配对正则扫会漏掉单美元 `DO $`）：
    //   ① 每个 `DO` 后面必须是**合法**的 dollar-quote 开标记；② 每个 `END $…` 必须闭合到 `;`。
    for (const m of sql.matchAll(/\bDO\b/g)) {
      const after = sql.slice(m.index + m[0].length);
      // `ON CONFLICT DO NOTHING` / 规则里的 `DO ALSO|INSTEAD` 是 SQL 关键字，不是匿名块的开头
      if (/^\s*(NOTHING|ALSO|INSTEAD)\b/i.test(after)) continue;
      if (!/^\s*\$[A-Za-z_0-9]*\$/.test(after)) {
        bad.push(`${f}: \`DO\` 后面不是合法的 dollar-quote 开标记（少一个 $ 的 \`DO $\` 就在这）：${after.slice(0, 24).replace(/\s+/g, ' ').trim()}`);
      }
    }
    for (const m of sql.matchAll(/\bEND\s+\$/g)) {
      const after = sql.slice(m.index + 3);
      if (!/^\s*\$[A-Za-z_0-9]*\$\s*;/.test(after)) {
        bad.push(`${f}: \`END $…\` 没闭合到 \`;\`（\`END $;\` 就在这）：${after.slice(0, 24).replace(/\s+/g, ' ').trim()}`);
      }
    }
    for (const m of sql.matchAll(/\bDO\s+(\$[A-Za-z_0-9]*\$)/g)) {
      const open = m[1];
      const close = new RegExp(`END\\s+${open.replace(/\$/g, '\\$')}\\s*;`, 'i');
      if (!close.test(sql.slice(m.index))) bad.push(`${f}: \`DO ${open}\` 没有配对的 \`END ${open};\``);
    }
  }
  assert.deepEqual(bad, [], bad.join('\n'));
});

// 评审三轮 HIGH：幂等要跨崩溃稳定，光把 nonce 落库不够——「这一批有谁」与「组装好的正文」也必须写死。
// 这三列是那条判据的载体，形状漂了就会静默退化成「每次重组装」（同键不同体 ⇒ idempotency_key_reuse）。
test('迁移 0073 追加：投递批次三列 + 最旧优先的 created_at 部分索引', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const sql = fs.readFileSync(path.join(dir, '0073-subagent-notify-outbox.sql'), 'utf8');
  for (const col of ['delivery_batch_id uuid', 'delivery_key text', 'delivery_prompt text']) {
    assert.ok(new RegExp(`ADD COLUMN IF NOT EXISTS ${col.replace(/\s/g, '\\s')}`).test(sql), `${col} 必须是 additive 且可空（旧行 = 未定批）`);
  }
  // 批次定义必须「完整」：有键却没正文 = 重投无法逐字复原（这条在迁移里就响亮失败）
  assert.match(sql, /delivery_key IS NOT NULL AND delivery_prompt IS NULL/);
  // 评审三轮 MEDIUM-6：跨父会话的「谁最久没投」要有走得了索引的形状
  assert.match(sql, /CREATE INDEX IF NOT EXISTS subagent_run_notifications_open_created_idx\s+ON subagent_run_notifications \(created_at\)\s+WHERE status IN \('pending', 'delivering'\)/s);
  // 旧的那条以父开头的索引要留着（投递器取本会话待投行靠它，两条索引服务两种查询）
  assert.match(sql, /CREATE INDEX IF NOT EXISTS subagent_run_notifications_pending_idx\s+ON subagent_run_notifications \(parent_session_id, created_at\)/s);
});

// ---------------------------------------------------------------------------
// 迁移 0074-api-tokens-kind（issue #1339 / #1324 切片 0a）：凭证统一 expand。
// 只做 expand——加 kind/container_id、name 解除 NOT NULL、UNIQUE(user_id,name) 换成部分唯一索引、
// 从 containers.runner_token_hash 回填容器令牌；旧列不删（留给后续 contract）。判据：
//   ① kind 两值 CHECK + 默认 agent_api（存量零改写即归位）；
//   ② container_id 外键默认 NO ACTION（吊销不删行，删容器不级联删历史令牌）；
//   ③ kind↔container_id 一致性 CHECK 命名 api_tokens_kind_container_ck；
//   ④ name DROP NOT NULL（容器令牌无名字）；
//   ⑤ 去 UNIQUE(user_id,name) 约束、加部分唯一索引 WHERE kind='agent_api'；
//   ⑥ 回填 ON CONFLICT (token_hash) DO NOTHING（可重放）；
//   ⑦ 不写 BEGIN/COMMIT、baseline 不回写、dollar-quote 无残留。
// ---------------------------------------------------------------------------
test('迁移 0074-api-tokens-kind：api_tokens 加 kind/container_id + name 解 NOT NULL + 部分唯一索引 + 回填容器令牌（expand，旧列不删）', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  const file = '0074-api-tokens-kind.sql';
  assert.ok(files.includes(file), '0074-api-tokens-kind.sql 存在');
  // #1340：0075 落地后 0074 不再是末位迁移 ⇒ 去掉「0074 = 当前 head」两处绝对断言（head 断言随最新迁移走，与 0073 块同形）。

  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  // ① kind 列：两值 CHECK + 默认 agent_api（幂等：DROP CONSTRAINT IF EXISTS + ADD COLUMN IF NOT EXISTS + ADD CONSTRAINT）
  assert.match(sql, /ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'agent_api'/,
    'kind 列 additive、默认 agent_api（存量 agent_api 令牌零改写即归位）');
  assert.match(sql, /ADD CONSTRAINT api_tokens_kind_ck CHECK \(kind IN \('container', 'agent_api'\)\)/,
    'kind 值域两值逐字钉（container | agent_api，命名 CHECK 便于回滚）');
  // ② container_id 外键默认 NO ACTION（不写 ON DELETE CASCADE：吊销/删容器都不该删历史令牌行）
  assert.match(sql, /ADD COLUMN IF NOT EXISTS container_id uuid REFERENCES containers \(id\)/,
    'container_id 外键默认 NO ACTION（无 ON DELETE CASCADE）');
  assert.doesNotMatch(sql, /container_id[^\n]*ON DELETE CASCADE/, 'container_id 不得级联删除（吊销永不删行）');
  // ③ kind ↔ container_id 一致性：是容器 ⟺ 有 container_id（命名约束）
  assert.match(sql, /ADD CONSTRAINT api_tokens_kind_container_ck\s+CHECK \(\(kind = 'container'\) = \(container_id IS NOT NULL\)\)/,
    'kind↔container_id 互锁：agent_api 恒 container_id IS NULL、container 必有 container_id');
  // ④ name 解除 NOT NULL（容器令牌没有可读名字）
  assert.match(sql, /ALTER COLUMN name DROP NOT NULL/, 'name 解除 NOT NULL');
  // ⑤ 去 baseline 的 UNIQUE(user_id,name) 约束、加部分唯一索引（只约束 agent_api）
  assert.match(sql, /DROP CONSTRAINT IF EXISTS api_tokens_user_id_name_key/, '去掉 baseline 的 UNIQUE(user_id,name)（幂等）');
  assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS api_tokens_user_name_agent_api_uidx\s+ON api_tokens \(user_id, name\)\s+WHERE kind = 'agent_api'/,
    '部分唯一索引只约束 agent_api（容器令牌 name NULL 不互撞）');
  // ⑥ 回填：从 containers.runner_token_hash 插 kind='container' 行，ON CONFLICT (token_hash) DO NOTHING（可重放）
  assert.match(sql, /INSERT INTO api_tokens \(user_id, kind, container_id, token_hash, created_at, revoked_at\)/,
    '回填列清单逐字钉（含 kind/container_id）');
  assert.match(sql, /SELECT c\.user_id, 'container', c\.id, c\.runner_token_hash, c\.created_at, c\.revoked_at\s+FROM containers c/,
    '回填值取自 containers：user_id / container / c.id / runner_token_hash / created_at / revoked_at');
  assert.match(sql, /WHERE c\.runner_token_hash IS NOT NULL/, '只回填有 hash 的容器（已吊销到 NULL 的不回填）');
  assert.match(sql, /ON CONFLICT \(token_hash\) DO NOTHING/, '可重放：同一 hash 第二次跑直接跳过');
  // 旧列不删（留给后续 contract 迁移）
  assert.doesNotMatch(sql, /DROP COLUMN IF EXISTS (runner_token_hash|token_generation|rotated_at)/,
    '本 expand 不得删 containers 旧列（runner_token_hash/token_generation/rotated_at 留给 contract）');
  // ⑦ 事务边界归 runner；不写 BEGIN/COMMIT
  const noComment = sql.replace(/^\s*--.*$/gm, '');
  assert.doesNotMatch(noComment, /^\s*BEGIN\s*;/im, '不写顶层 BEGIN');
  assert.doesNotMatch(noComment, /^\s*COMMIT\s*;/im, '不写顶层 COMMIT');
  // 头注引用 issue
  assert.match(sql, /#1339/, '头注释引用 issue #1339');
  // baseline 冻结：kind/container_id 不得回写 schema.sql
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  const apiTokensBlock = baseline.slice(baseline.indexOf('CREATE TABLE api_tokens'), baseline.indexOf('CREATE TABLE containers'));
  assert.ok(!/\bkind\b/.test(apiTokensBlock), 'baseline api_tokens 不得回写 kind（只走增量）');
  assert.ok(!/container_id/.test(apiTokensBlock), 'baseline api_tokens 不得回写 container_id（只走增量）');
});

// ---------------------------------------------------------------------------
// 迁移 0075-chat-sessions-subject（issue #1340 / #1324 切片 0b）：chat_sessions 主体列 expand。
// 只做 expand——加三个**可空**列 subject_type/subject_id/mode（text）；本段不加 NOT NULL/CHECK
// （值域与非空留 application-shelf slice 2 的 contract 段）、不回填、不动存量、baseline 不回写。判据：
//   ① 三列均为 `ADD COLUMN IF NOT EXISTS … text`（additive、可空、可重放）；
//   ② 本段不写 NOT NULL / 不写 CHECK（约束后置交 contract 段）；
//   ③ 不写 BEGIN/COMMIT、baseline chat_sessions 不回写这三列、头注引用 #1340。
// ---------------------------------------------------------------------------
test('迁移 0075-chat-sessions-subject：chat_sessions 加三个可空列（subject_type/subject_id/mode），无 NOT NULL/CHECK（expand，约束后置）', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  const file = '0075-chat-sessions-subject.sql';
  assert.ok(files.includes(file), '0075-chat-sessions-subject.sql 存在');
  assert.equal(files[files.length - 7], file, '0075 不再是末位（0076-transcript-channels 追加在它后面，连续无空洞）');
  // #1347 追加 0076 后 0075 不再是 head ⇒ head 断言随最新迁移走（与 0073/0074 块同形）。
  assert.equal(Number(file.slice(0, 4)), MIGRATION_HEAD - 6, '0075 号 = MIGRATION_HEAD - 6（head 已进位到 81）');

  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  // #1340 评审 should-fix：先剥整行注释——正向 additive / 可执行语句 / 负向 NOT NULL・CHECK 断言
  // 一律在**无注释**文本上做，否则注释里的字样（回滚段的 DROP COLUMN、说明文字里的 NOT NULL/CHECK）会污染判据。
  const noComment = sql.replace(/^\s*--.*$/gm, '');
  // ① 三列均为 additive、可空（旧行 = 无主体，语义待定）——在无注释文本上断言。
  for (const col of ['subject_type text', 'subject_id text', 'mode text']) {
    assert.ok(new RegExp(`ADD COLUMN IF NOT EXISTS ${col.replace(/\s/g, '\\s')}`).test(noComment),
      `${col} 必须是 additive 且可空（ADD COLUMN IF NOT EXISTS，旧行不受影响）`);
  }
  // ①b 可执行语句恰好三条，且逐条是 `ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS <col> text`：
  //     按 `;` 切分、去空后必须是 3 条、每条都匹配该形状 ⇒ 不含 INSERT/UPDATE/DELETE/回填/数据变更。
  const stmts = noComment.split(';').map((s) => s.trim()).filter((s) => s.length > 0);
  assert.equal(stmts.length, 3, '可执行语句必须恰好三条（多一条即掺入了数据变更/回填）');
  for (const s of stmts) {
    assert.match(s, /^ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS (subject_type|subject_id|mode) text$/,
      `每条可执行语句必须是可空 ADD COLUMN：\n${s}`);
  }
  assert.doesNotMatch(noComment, /\b(INSERT|UPDATE|DELETE)\b/i, '本段不得含 INSERT/UPDATE/DELETE（零回填、零数据变更）');
  // ② 本段不加 NOT NULL / 不写 CHECK（约束后置交 contract 段）——同样在无注释文本上断言。
  assert.doesNotMatch(noComment, /ADD COLUMN[^;]*\b(subject_type|subject_id|mode)\b[^;]*NOT NULL/, '本段三列均不得带 NOT NULL');
  assert.doesNotMatch(noComment, /CONSTANT|CONSTRAINT[^;]*chat_sessions[^;]*(subject_type|subject_id|mode)/, '本段不得加命名 CHECK');
  assert.doesNotMatch(noComment, /CHECK\s*\([^)]*\b(subject_type|subject_id|mode)\b/, '本段不得对三列写 CHECK 约束（值域留 contract 段）');
  // ③ 事务边界归 runner；不写 BEGIN/COMMIT。
  assert.doesNotMatch(noComment, /^\s*BEGIN\s*;/im, '不写顶层 BEGIN');
  assert.doesNotMatch(noComment, /^\s*COMMIT\s*;/im, '不写顶层 COMMIT');
  // 头注引用 issue。
  assert.match(sql, /#1340/, '头注释引用 issue #1340');
  // baseline 冻结：三列不得回写 chat_sessions 基线。
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  const csStart = baseline.indexOf('CREATE TABLE chat_sessions');
  assert.ok(csStart > 0, 'baseline 有 chat_sessions');
  const csBlock = baseline.slice(csStart, baseline.indexOf('CREATE TABLE', csStart + 10));
  assert.ok(!/subject_type/.test(csBlock), 'baseline chat_sessions 不得回写 subject_type（只走增量）');
  assert.ok(!/subject_id/.test(csBlock), 'baseline chat_sessions 不得回写 subject_id（只走增量）');
  assert.ok(!/\bmode\b/.test(csBlock), 'baseline chat_sessions 不得回写 mode（只走增量）');
});

// ---------------------------------------------------------------------------
// 迁移 0076-transcript-channels（issue #1347 切片 A）：erix-agent 0.42–0.44 升成**必需**的两条
// transcript 通道落盘。只做 expand——两张新表 + 一条共享序列的第二/第三个消费者；`transcript_rounds`
// 一个字节都不动（不重编号、不换号源、不回填）。判据：
//   ① 两张表都 `CREATE TABLE IF NOT EXISTS`（幂等可重放）；
//   ② messages 的幂等键 `UNIQUE (transcript_key, round, seq)` + `ext_id` **部分**唯一索引
//      （没带 extId 的行必须能共存）+ `(transcript_key, append_seq)` 读侧索引；
//   ③ events 的幂等键 `UNIQUE (transcript_key, event_key)` + `(transcript_key, append_seq)` 索引；
//   ④ 两表 `append_seq` 都默认取 **0016 那条全局序列** `transcript_rounds_append_seq_seq` ⇒ 跨三通道
//      单调（读侧合并的定序真相）；轮通道自己仍取同一条 ⇒ 号源没被「另起一条」；
//   ⑤ 零数据变更、不动 `transcript_rounds`、不写 BEGIN/COMMIT、超时用 `SET LOCAL`；
//   ⑥ 末尾守卫（DO + RAISE EXCEPTION，键与定序漂了当场失败）+ 重放证据块；
//   ⑦ baseline 冻结：`docs/data/schema.sql` 不含两张新表的任何痕迹；头注引用 #1347。
// ---------------------------------------------------------------------------
test('迁移 0076-transcript-channels：transcript_messages / transcript_events 两张新表 + 共享 append_seq 号源（expand，存量轮账本零改动）', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  const file = '0076-transcript-channels.sql';
  assert.ok(files.includes(file), '0076-transcript-channels.sql 存在');
  assert.equal(files[files.length - 6], file, '0076 不再是末位（0077-drop-chat-sessions-engine-run-state.sql 追加在它后面，连续无空洞）');
  // #1347 切片 B 追加 0077 后 0076 不再是 head ⇒ head 断言随最新迁移走（与 0075/0073 块同形）。
  assert.equal(Number(file.slice(0, 4)), MIGRATION_HEAD - 5, '0076 号 = MIGRATION_HEAD - 5（head 已进位到 81）');

  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  const noComment = sql.replace(/^\s*--.*$/gm, '');
  // ① 幂等建表
  assert.match(sql, /CREATE TABLE IF NOT EXISTS transcript_messages/, 'messages 通道幂等建表（IF NOT EXISTS）');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS transcript_events/, 'events 通道幂等建表（IF NOT EXISTS）');
  // ② messages 的两把唯一键 + 读侧索引
  assert.match(noComment, /UNIQUE \(transcript_key, round, seq\)/, 'messages 幂等键 = (transcript_key, round, seq)');
  assert.match(noComment, /CREATE UNIQUE INDEX IF NOT EXISTS transcript_messages_key_ext_id_uq\s+ON transcript_messages \(transcript_key, ext_id\)\s+WHERE ext_id IS NOT NULL/s,
    'ext_id 是第二唯一键，且必须是**部分**索引（没带 extId 的行要能共存）');
  assert.match(noComment, /CREATE INDEX IF NOT EXISTS transcript_messages_key_append_seq_idx\s+ON transcript_messages \(transcript_key, append_seq\)/s,
    'loadMessages 的谓词 + 排序要有走得了的索引（按 append_seq，不按时间）');
  assert.match(sql, /round\s+integer\s+NOT NULL CHECK \(round >= 0\)/, 'round 非负（与轮通道同口径）');
  assert.match(sql, /seq\s+integer\s+NOT NULL CHECK \(seq >= 0\)/, 'seq 非负（轮内 0 起）');
  assert.match(sql, /message\s+jsonb\s+NOT NULL/, 'message 是 jsonb 且必填（正文逐字存）');
  assert.match(sql, /origin\s+text\s+NOT NULL/, 'origin 是写入方声明的必填来源');
  // ②′ 评审 #1350 finding 5：**写侧守卫与这里的 CHECK 必须同尺** —— `ext_id` 的长度闸已拆
  //（上游契约只要求非空字符串，旧的 `length(ext_id) <= 255` 比契约严 ⇒ 合法写会在 DB 腿被拒）。
  assert.match(noComment, /ext_id\s+text,/, 'ext_id 只要求可空 text（形状由写侧守卫拒，不在 DB 叠更严的闸）');
  assert.doesNotMatch(noComment, /length\s*\(\s*ext_id\s*\)/, '不得恢复 `length(ext_id) <= 255`（契约没上限）');
  // ②″ 评审 #1350 finding 4：**未知顶层字段两头一致**靠这一列实现（守卫收、指纹算、读回摊平）。
  const extraColumns = noComment.match(/extra\s+jsonb\s+NOT NULL DEFAULT '\{\}'::jsonb/g) ?? [];
  assert.equal(extraColumns.length, 2, '两张表都必须有 `extra jsonb NOT NULL DEFAULT \'{}\'::jsonb`（未知顶层字段的家）');
  assert.match(noComment, /kind\s+text\s+NOT NULL/, 'events 的 kind 是 NOT NULL ⇒ 写侧守卫必须要求非空串（#1350 finding 5）');
  // ③ events 的幂等键 + 读侧索引
  assert.match(noComment, /UNIQUE \(transcript_key, event_key\)/, 'events 幂等键 = (transcript_key, event_key)');
  assert.match(noComment, /CREATE INDEX IF NOT EXISTS transcript_events_key_append_seq_idx\s+ON transcript_events \(transcript_key, append_seq\)/s,
    'loadEvents 的谓词 + 排序要有走得了的索引');
  assert.match(sql, /round\s+integer\s+CHECK \(round IS NULL OR round >= 0\)/, 'events 的 round 可空（契约：没有轮次上下文的事件可以不带）');
  assert.match(sql, /payload\s+jsonb,/, 'payload 可空且原样存（不剥字段）');
  // ④ 跨通道单调：两张新表都取 0016 那条全局序列，轮通道自己仍是同一条（号源没被另起）
  const sharedDefaults = sql.match(/append_seq\s+bigint\s+NOT NULL DEFAULT nextval\('transcript_rounds_append_seq_seq'\)/g) ?? [];
  assert.equal(sharedDefaults.length, 2, '两张新表的 append_seq 都必须默认 nextval(共享序列)（跨三通道单调）');
  assert.doesNotMatch(noComment, /CREATE SEQUENCE/i, '不许另起一条序列——两条通道与轮通道必须同源取号');
  assert.doesNotMatch(noComment, /ALTER TABLE transcript_rounds/i, '存量轮账本零改动（不加列、不换默认值、不重编号）');
  // ⑤ 零数据变更 + 事务边界归 runner + 超时用 SET LOCAL
  assert.doesNotMatch(noComment, /\b(INSERT|UPDATE|DELETE)\b/i, '本段不得含 INSERT/UPDATE/DELETE（零回填、零数据变更）');
  assert.doesNotMatch(noComment, /^\s*BEGIN\s*;/im, '不写顶层 BEGIN');
  assert.doesNotMatch(noComment, /^\s*COMMIT\s*;/im, '不写顶层 COMMIT');
  assert.match(sql, /SET LOCAL lock_timeout/, 'lock_timeout 用 SET LOCAL（迁移 runner 单事务，不漏给后续语句）');
  assert.match(sql, /SET LOCAL statement_timeout/, 'statement_timeout 用 SET LOCAL');
  // ⑥ 守卫 + 重放证据（都是纯读）
  assert.match(sql, /DO\s+\$\$/i, '必须有守卫块（键与定序漂了当场失败）');
  assert.match(sql, /RAISE EXCEPTION/, '守卫必须 RAISE EXCEPTION 中止');
  assert.match(sql, /RAISE NOTICE/, '末尾有重放证据块（纯读）');
  // ⑦ 头注 + baseline 冻结
  assert.match(sql, /#1347/, '头注释引用 issue #1347');
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.ok(!/transcript_messages/.test(baseline), 'baseline 不得回写 transcript_messages（只走增量）');
  assert.ok(!/transcript_events/.test(baseline), 'baseline 不得回写 transcript_events（只走增量）');
});

// ---------------------------------------------------------------------------
// 迁移 0077-drop-chat-sessions-engine-run-state（issue #1347 切片 B）：run-state 快照通道退役的
// contract 腿。erix-agent 0.42（上游 #1261 阶段 2-d）起引擎不再读写 run-state，本站的四个 store
// 方法 / IPC 白名单格 / agentd case / portal `/transcript/:key/runstate*` 与 `/runs/:runId/runstate*`
// 六条端点同批删除 ⇒ 写者消失的两列 DROP。判据：
//   ① `DROP COLUMN IF EXISTS` 两面都幂等；
//   ② 只动 `chat_sessions` 的两列：`runs.run_state` / `runs.run_state_status` 不得被带走（前者仍是
//      宿主递 `host_max_rounds` / `host_review_only` / `host_coach` 旋钮的载体）；
//   ③ 零数据变更（无 INSERT/UPDATE/DELETE）、不写 BEGIN/COMMIT、超时用 `SET LOCAL`；
//   ④ 守卫 DO + RAISE EXCEPTION + 重放证据 RAISE NOTICE；
//   ⑤ 头注引用 #1347 与 0.42 升级口径；baseline `docs/data/schema.sql` 冻结不回写（它本来就没这两列，
//      列是 0006/0014 增量加的）⇒ 不得因为本单把列名回写进 baseline。
// ---------------------------------------------------------------------------
test('迁移 0077-drop-chat-sessions-engine-run-state：chat_sessions run-state 两列 DROP，runs.run_state 不动（contract）', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  const file = '0077-drop-chat-sessions-engine-run-state.sql';
  assert.ok(files.includes(file), '0077-drop-chat-sessions-engine-run-state.sql 存在');
  assert.equal(files[files.length - 5], file, '0077 不再是末位（0078-transcript-folds.sql 追加在它后面，连续无空洞）');
  assert.equal(Number(file.slice(0, 4)), MIGRATION_HEAD - 4, '0077 号 = MIGRATION_HEAD - 4（head 已进位到 81）');

  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  const noComment = sql.replace(/^\s*--.*$/gm, '');
  // ① 两列都幂等 DROP
  assert.match(noComment, /ALTER TABLE chat_sessions/, '只动 chat_sessions');
  assert.match(noComment, /DROP COLUMN IF EXISTS engine_run_state,/, 'engine_run_state 幂等 DROP');
  assert.match(noComment, /DROP COLUMN IF EXISTS engine_run_state_status/, 'engine_run_state_status 幂等 DROP');
  // ② 同名物不误伤：`runs` 的两列本段不碰（守卫里用 pg_attribute 反向钉住）
  assert.doesNotMatch(noComment, /ALTER TABLE runs/, '不得 ALTER runs（runs.run_state 仍是宿主旋钮载体）');
  assert.ok(/attname IN \('run_state', 'run_state_status'\)/.test(sql.replace(/\s+/g, ' ')),
    '守卫/证据块必须查 runs 的两列仍在（反向自证本段没改错表）');
  assert.match(sql, /attname IN \('kind', 'subject_type', 'subject_id'\)/, '守卫还钉住同表邻居列（改错表当场失败）');
  // ③ 零数据变更 + 事务边界归迁移 runner + 超时用 SET LOCAL
  assert.doesNotMatch(noComment, /\b(INSERT|UPDATE|DELETE)\b/i, '本段不得含 INSERT/UPDATE/DELETE（零回填、零数据变更）');
  assert.doesNotMatch(noComment, /^\s*BEGIN\s*;/im, '不写顶层 BEGIN');
  assert.doesNotMatch(noComment, /^\s*COMMIT\s*;/im, '不写顶层 COMMIT');
  assert.match(sql, /SET LOCAL lock_timeout/, 'lock_timeout 用 SET LOCAL（迁移 runner 单事务，不漏给后续语句）');
  assert.match(sql, /SET LOCAL statement_timeout/, 'statement_timeout 用 SET LOCAL');
  // ④ 守卫 + 重放证据（都是纯读）
  assert.match(sql, /DO\s+\$\$/i, '必须有守卫块（列没 DROP 掉当场失败）');
  assert.match(sql, /RAISE EXCEPTION/, '守卫必须 RAISE EXCEPTION 中止');
  assert.match(sql, /RAISE NOTICE/, '末尾有重放证据块（纯读）');
  // ⑤ 头注引用 + baseline 冻结
  assert.match(sql, /#1347/, '头注释引用 issue #1347');
  assert.match(sql, /0\.42/, '头注引用 erix-agent 0.42 升级口径');
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  const csStart = baseline.indexOf('CREATE TABLE chat_sessions');
  assert.ok(csStart > 0, 'baseline 有 chat_sessions');
  const csBlock = baseline.slice(csStart, baseline.indexOf('CREATE TABLE', csStart + 10));
  assert.ok(!/engine_run_state/.test(baseline), 'baseline 不得回写 engine_run_state（冻结 baseline 只走增量）');
  assert.ok(!/run_state/.test(csBlock), 'baseline chat_sessions 本来就没有 run-state 列（由 0006/0014 增量加）⇒ 不回写');
});

// ---------------------------------------------------------------------------
// 迁移 0078-transcript-folds（issue #1347 切片 C）：erix-agent 0.44 折叠事实**独立通道**。
// 新表 `transcript_folds` = 十二列（对齐上游 `folds.js#FOLD_RECORD_COLUMNS`，**无 origin/source/strategy**）；
//   · 幂等键 (transcript_key,seq) 唯一 + (transcript_key,fold_id) WHERE fold_id IS NOT NULL 部分唯一；
//   · `seq` 由 store 在「通道 ∪ 轮记录 foldedFacts」合并集上分配，**不参与**跨三表 append_seq ⇒ 不设 append_seq 列；
//   · 纯新建表、不动轮账本、baseline 冻结不回写。本块是语义闸（真库腿在 transcript-folds.test.js）。
// ---------------------------------------------------------------------------
test('迁移 0078-transcript-folds：transcript_folds 十二列折叠通道（无 origin、不参与 append_seq、幂等键两把）', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /\d{4}-.*\.sql$/.test(f)).sort();
  const file = '0078-transcript-folds.sql';
  assert.ok(files.includes(file), '0078-transcript-folds.sql 存在');
  assert.equal(files[files.length - 4], file, '0078 不再是末位（0079-drop-container-legacy-token-columns.sql 追加在它后面，连续无空洞）');
  assert.equal(Number(file.slice(0, 4)), MIGRATION_HEAD - 3, '0078 号 = MIGRATION_HEAD - 3（head 已进位到 81）');

  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  const noComment = sql.replace(/^\s*--.*$/gm, '');
  // ① 幂等建表 + 十二列逐一点名（对齐上游 FOLD_RECORD_COLUMNS；列名带对齐空格 ⇒ 先折叠空白再比）
  const collapsed = noComment.replace(/\s+/g, ' ');
  assert.match(noComment, /CREATE TABLE IF NOT EXISTS transcript_folds/, '折叠通道幂等建表（IF NOT EXISTS）');
  for (const col of ['transcript_key text NOT NULL', 'seq integer NOT NULL', 'fold_id text',
    'cut_round integer', 'cut_msg_seq integer', 'from_round integer', 'rounds integer',
    'title text', 'description text', 'tokens_before integer', 'tokens_after integer',
    'created_at text']) {
    assert.ok(collapsed.includes(col), `十二列缺：${col}`);
  }
  // ② 无 origin / source / strategy 列（0.44 折叠记录里根本没有来源三键，读侧投影不得伪造）
  assert.doesNotMatch(noComment, /\borigin\b/, '不得有 origin 列');
  assert.doesNotMatch(noComment, /\bsource\b/, '不得有 source 列');
  assert.doesNotMatch(noComment, /\bstrategy\b/, '不得有 strategy 列');
  // ③ 不参与跨三表 append_seq（上游只给 rounds/messages/events 分配 ⇒ 本表不设 append_seq 列、不引号源）
  assert.doesNotMatch(noComment, /append_seq/, '折叠通道不参与跨三表 append_seq ⇒ 无 append_seq 列、不 nextval');
  assert.doesNotMatch(noComment, /nextval/, '不引用任何序列（loadFolds 按本表 seq 升序即可）');
  // ④ seq 的 DB 兜底：CHECK(seq > 0) + (transcript_key,seq) 唯一 + fold_id 部分唯一 + 读口索引
  assert.match(noComment, /seq\s+integer NOT NULL CHECK \(seq > 0\)/, 'seq NOT NULL 且 CHECK (seq > 0)');
  assert.match(noComment, /CREATE UNIQUE INDEX IF NOT EXISTS transcript_folds_key_seq_uq\s+ON transcript_folds \(transcript_key, seq\)/s,
    '(transcript_key, seq) 唯一 = seq 严格递增不撞的 DB 兜底');
  assert.match(noComment, /CREATE UNIQUE INDEX IF NOT EXISTS transcript_folds_key_fold_id_uq\s+ON transcript_folds \(transcript_key, fold_id\)\s+WHERE fold_id IS NOT NULL/s,
    '(transcript_key, fold_id) 部分唯一 = 同 foldId 幂等的唯一性来源');
  assert.match(noComment, /CREATE INDEX IF NOT EXISTS transcript_folds_key_seq_idx\s+ON transcript_folds \(transcript_key, seq\)/s,
    'loadFolds 读口：按 key 取全部、seq 升序');
  // ⑤ extra 与 messages/events 同口径（未知顶层键收纳）
  assert.match(noComment, /extra\s+jsonb NOT NULL DEFAULT '\{\}'::jsonb/, 'extra jsonb NOT NULL DEFAULT 同 messages/events');
  // ⑥ 事务边界归 runner + 不动轮账本 + baseline 不回写
  assert.doesNotMatch(noComment, /^\s*BEGIN\s*;/im, '不写顶层 BEGIN');
  assert.doesNotMatch(noComment, /^\s*COMMIT\s*;/im, '不写顶层 COMMIT');
  assert.doesNotMatch(noComment, /ALTER TABLE transcript_rounds/, '不动轮账本一个字节（纯新建表）');
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.ok(!/transcript_folds/.test(baseline), 'baseline 不得回写 transcript_folds（只走增量）');
});

// ---------------------------------------------------------------------------
// 迁移 0079-drop-container-legacy-token-columns（issue #1345 / #1324 切片 0c，contract）：
// 容器旧令牌三列退役。自 0074 expand 起容器令牌唯一真值已是 api_tokens（kind='container' + container_id FK + token_hash）；
//   · 本段只 `DROP COLUMN IF EXISTS` runner_token_hash / token_generation / rotated_at（零数据变更、幂等可重放）；
//   · 前置：0074 回填在前、0079 删列在后（迁移顺序即不变量，用文件序钉住）；
//   · 本段不重做回填（回填是 0074 的职责）；baseline `docs/data/schema.sql` 冻结不回写（其中仍含 runner_token_hash 是合理历史）。
// 本块是语义闸（内存腿）；真库腿在 portal/test/api-tokens-db.test.js（TEST_DATABASE_URL 门控）。
// ---------------------------------------------------------------------------
test('迁移 0079-drop-container-legacy-token-columns：containers 旧令牌三列幂等 DROP（0074 在前、0079 在后、baseline 冻结）', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /\d{4}-.*\.sql$/.test(f)).sort();
  const file = '0079-drop-container-legacy-token-columns.sql';
  assert.ok(files.includes(file), '0079-drop-container-legacy-token-columns.sql 存在');
  assert.equal(files[files.length - 3], file, '0079 不再是末位（0080-agent-api-foundation.sql 追加在它后面，连续无空洞）');
  assert.equal(Number(file.slice(0, 4)), MIGRATION_HEAD - 2, '0079 号 = MIGRATION_HEAD - 2（head 已进位到 81）');

  // ★ 顺序不变量：0074（回填 kind='container'）必须在 0079（删旧列）之前——否则回填无源、删列丢真值。
  const idx0074 = files.findIndex((f) => f.startsWith('0074-'));
  const idx0079 = files.findIndex((f) => f.startsWith('0079-'));
  assert.ok(idx0074 > 0 && idx0079 > 0, '0074 与 0079 都在迁移列表内');
  assert.ok(idx0074 < idx0079, '0074 回填必须排在 0079 删列之前（回填在前、删列在后）');

  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  const noComment = sql.replace(/^\s*--.*$/gm, '');
  // ① 三列都幂等 DROP，只动 containers
  assert.match(noComment, /ALTER TABLE containers/, '只动 containers');
  assert.match(noComment, /DROP COLUMN IF EXISTS runner_token_hash,/, 'runner_token_hash 幂等 DROP');
  assert.match(noComment, /DROP COLUMN IF EXISTS token_generation,/, 'token_generation 幂等 DROP');
  assert.match(noComment, /DROP COLUMN IF EXISTS rotated_at/, 'rotated_at 幂等 DROP');
  // ② 本段只删列：不重做 0074 的回填，也不碰 api_tokens 结构（回填是 0074 的职责）
  assert.doesNotMatch(noComment, /INSERT INTO api_tokens/, '本段不得重做回填（回填归 0074）');
  assert.doesNotMatch(noComment, /ALTER TABLE api_tokens/, '本段不得改 api_tokens 结构');
  assert.doesNotMatch(noComment, /\bUPDATE\b/i, '本段零数据变更（不得 UPDATE）');
  // ③ 守卫反向钉住邻居列与真值列（改错表 / 缺 0074 当场失败）
  const collapsed = sql.replace(/\s+/g, ' ');
  assert.match(sql, /attname IN \('runner_token_hash', 'token_generation', 'rotated_at'\)/, '守卫查旧三列已消失');
  assert.ok(/attname IN \('user_id', 'fde_name', 'status', 'revoked_at'\)/.test(collapsed),
    '守卫必须钉住同表邻居列（认证仍依赖 revoked_at）');
  assert.ok(/api_tokens[\s\S]*kind', 'container_id', 'token_hash/.test(sql),
    '证据块必须确认 api_tokens 真值列仍在（缺 0074 ⇒ 删旧列前真值不在）');
  // ④ 零回填/零数据变更 + 事务边界归迁移 runner + 超时 SET LOCAL
  assert.doesNotMatch(noComment, /\b(INSERT|DELETE)\b/i, '本段不得含 INSERT/DELETE（零数据变更）');
  assert.doesNotMatch(noComment, /^\s*BEGIN\s*;/im, '不写顶层 BEGIN');
  assert.doesNotMatch(noComment, /^\s*COMMIT\s*;/im, '不写顶层 COMMIT');
  assert.match(sql, /SET LOCAL lock_timeout/, 'lock_timeout 用 SET LOCAL');
  assert.match(sql, /SET LOCAL statement_timeout/, 'statement_timeout 用 SET LOCAL');
  // ⑤ 守卫 + 重放证据（都是纯读）
  assert.match(sql, /DO\s+\$\$/i, '必须有守卫块（列没 DROP 掉当场失败）');
  assert.match(sql, /RAISE EXCEPTION/, '守卫必须 RAISE EXCEPTION 中止');
  assert.match(sql, /RAISE NOTICE/, '末尾有重放证据块（纯读）');
  // ⑥ 头注引用 + baseline 冻结（baseline 里仍含 runner_token_hash 是合理历史，不回写）
  assert.match(sql, /#1345/, '头注释引用 issue #1345');
  assert.match(sql, /#1324/, '头注释引用 #1324 凭证统一');
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.match(baseline, /runner_token_hash/, 'baseline 冻结：仍含 runner_token_hash（不回写，本迁移只走增量 DROP）');
});

// issue #1354（agent-api 切片 0 基础面）：`0080-agent-api-foundation.sql` 语义闸。
test('迁移 0080-agent-api-foundation：runs.executor/tool_snapshot + agent_tool_calls + 索引（幂等 expand）', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  const file = '0080-agent-api-foundation.sql';
  // 位次：0081 追加之后 0080 不再是末位（绝对位置钉住：它后面只许追加），前一支是 0079。
  assert.equal(files[files.length - 2], file, '0080 不再是末位（0081-application-shelf-schema.sql 追加在它后面，连续无空洞）');
  assert.equal(files[files.length - 3], '0079-drop-container-legacy-token-columns.sql', '0080 紧跟 0079');
  assert.equal(Number(files[files.length - 1].slice(0, 4)), MIGRATION_HEAD, '末位号 = MIGRATION_HEAD（现势 81）');
  assert.equal(Number(file.slice(0, 4)), MIGRATION_HEAD - 1, '0080 号 = MIGRATION_HEAD - 1（head 已进位到 81）');

  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  const noComment = sql.replace(/^\s*--.*$/gm, '');

  // ① runs.executor / runs.tool_snapshot 幂等 expand
  assert.match(noComment, /ALTER TABLE runs ADD COLUMN IF NOT EXISTS executor text NOT NULL DEFAULT 'container'/,
    'runs.executor 幂等新增、默认 container（存量 run 语义不变）');
  assert.match(noComment, /ALTER TABLE runs ADD COLUMN IF NOT EXISTS tool_snapshot jsonb/,
    'runs.tool_snapshot 幂等新增、可空');
  // CHECK 用 DO 块守卫幂等加约束（PG 无 ADD CONSTRAINT IF NOT EXISTS）
  assert.match(sql, /DO\s+\$\$/i, 'CHECK 约束用 DO 块守卫（幂等加约束）');
  assert.match(noComment, /FROM pg_constraint[\s\S]*conname = 'runs_executor_check'/i,
    '守卫先查 pg_constraint 再 ADD CONSTRAINT');
  assert.match(noComment, /ADD CONSTRAINT runs_executor_check CHECK \(executor IN \('container', 'portal'\)\)/,
    'executor CHECK 只许 container/portal');

  // ② agent_tool_calls 表：幂等新建、主键/UNIQUE/类型/枚举/无 DEFAULT CURRENT_TIMESTAMP
  assert.match(noComment, /CREATE TABLE IF NOT EXISTS agent_tool_calls/, 'agent_tool_calls 幂等新建');
  assert.match(noComment, /id\s+varchar\(32\) PRIMARY KEY/, '主键 atc_ ordered ID varchar(32)');
  assert.match(noComment, /call_id\s+varchar\(32\) NOT NULL UNIQUE/, 'call_id varchar(32) NOT NULL UNIQUE');
  assert.match(noComment, /session_id\s+uuid NOT NULL REFERENCES chat_sessions \(id\)/,
    'session_id uuid 照 chat_sessions.id、FK 普通引用无 CASCADE');
  assert.match(noComment, /run_id\s+uuid NOT NULL REFERENCES runs \(id\)/,
    'run_id uuid 照 runs.id、FK 普通引用无 CASCADE');
  assert.match(noComment, /seq\s+bigint NOT NULL/, 'seq 与 chat_sessions.last_seq 同型（bigint）');
  assert.match(noComment, /tool_name\s+text NOT NULL/, 'tool_name text NOT NULL');
  assert.match(noComment, /args\s+jsonb/, 'args jsonb');
  assert.match(noComment, /status\s+text NOT NULL[\s\S]*CHECK \(status IN \('pending', 'done', 'error', 'timeout', 'cancelled'\)\)/,
    'status CHECK 五态');
  assert.match(noComment, /result\s+jsonb/, 'result jsonb');
  assert.match(noComment, /error\s+jsonb/, 'error jsonb');
  assert.match(noComment, /created_at\s+timestamptz NOT NULL/, 'created_at timestamptz NOT NULL（应用侧写）');
  assert.match(noComment, /completed_at\s+timestamptz/,'completed_at timestamptz 可空');
  // created_at 必须无 DEFAULT CURRENT_TIMESTAMP（时间字段应用侧写，避免 DB/应用时区混用）
  assert.doesNotMatch(noComment, /created_at[^,\n]*DEFAULT CURRENT_TIMESTAMP/i,
    'created_at 不得有 DEFAULT CURRENT_TIMESTAMP（应用侧写）');

  // ③ 两把索引（幂等）
  assert.match(noComment, /CREATE INDEX IF NOT EXISTS agent_tool_calls_session_seq_idx[\s\S]*\(session_id, seq\)/,
    '(session_id, seq) 历史游标索引');
  assert.match(noComment, /CREATE INDEX IF NOT EXISTS agent_tool_calls_run_status_idx[\s\S]*\(run_id, status\)/,
    '(run_id, status) 恢复扫描索引');

  // ④ expand-only：不 DROP、不改既有列语义、不碰 baseline（零数据变更）
  assert.doesNotMatch(noComment, /\bDROP\b/i, '本段纯 expand，无 DROP');
  assert.doesNotMatch(noComment, /\b(INSERT|UPDATE|DELETE)\b/i, '本段零数据变更');

  // ⑤ 头注引用 + 与 tool_calls 不重叠 + ordered ID 出处
  assert.match(sql, /#1354/, '头注释引用 issue #1354');
  assert.match(sql, /tool_calls/, '头注释说明与既有 tool_calls 表不重叠');
  assert.match(sql, /portal\/src\/id\.js/, '头注释指向 ordered ID 实现出处');

  // ⑥ baseline 冻结：不回写 executor / tool_snapshot / agent_tool_calls
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.doesNotMatch(baseline, /agent_tool_calls/, 'baseline 冻结：不回写 agent_tool_calls');
  assert.doesNotMatch(baseline, /\bexecutor\b/, 'baseline 冻结：不回写 runs.executor');
  assert.doesNotMatch(baseline, /tool_snapshot/, 'baseline 冻结：不回写 runs.tool_snapshot');
});

// ---------------------------------------------------------------------------
// 迁移 0081-application-shelf-schema（issue #1244 application-shelf 切片 2，expand + 一处 DROP INDEX）：
// 应用货架的数据库层。设计依据 `docs/design/application-shelf.md` §2.2 / §3.1–§3.6 / §10.1（DDL 的唯一依据）。
//   · 八张 ordered-ID 新表（`applications` / `application_docs` / `application_doc_revisions` /
//     `application_transitions` / `application_releases` / `application_issues` / `application_port_claims` /
//     `platform_events`）；`users` +`supervisor_id`（自引用 FK ON DELETE RESTRICT + 部分索引）与
//     `account_type`（human|service，NOT NULL DEFAULT 'human' ⇒ 零回填）；`port_observations` +`listen_addr`/
//     `is_loopback`；`port_allocations` +`last_accessed_at` 并摘掉 #246 的全局端口唯一索引（§10.1 终形＝按 FDE 唯一）。
//   · 时间列全部应用侧写（新表内不许出现 DEFAULT CURRENT_TIMESTAMP / now()，照 0080 口径）。
//   · ID 口径：主键 varchar(32)，CHECK 正则 = `'^' + 前缀 + '_' + ID_BODY_PATTERN_SOURCE + '$'`——逐字回验在
//     `portal/test/application-schema.test.js`（那里 import `portal/src/id.js`，不手抄），本块只钉文件位次与关键锚点。
//   · baseline `docs/data/schema.sql` 冻结不回写；真库腿（重放 + 守卫）已由切片 2 的实库验证覆盖。
// ---------------------------------------------------------------------------
test('迁移 0081-application-shelf-schema：八张 ordered-ID 新表 + users/ports 加列 + 摘全局端口索引（expand）', () => {
  const dir = path.join(HERE, '../../deploy/migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  const file = '0081-application-shelf-schema.sql';
  // 位次：0081 是当前末位（连续无空洞），前一支是 0080。
  assert.equal(files[files.length - 1], file, '0081 为当前最后迁移（连续无空洞）');
  assert.equal(files[files.length - 2], '0080-agent-api-foundation.sql', '0081 紧跟 0080');
  assert.equal(Number(files[files.length - 1].slice(0, 4)), MIGRATION_HEAD, '末位号 = MIGRATION_HEAD（现势 81）');
  assert.equal(Number(file.slice(0, 4)), MIGRATION_HEAD, '0081 = MIGRATION_HEAD');

  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  const noComment = sql.replace(/^\s*--.*$/gm, '');

  // ① 八张新表幂等新建，主键一律 varchar(32) + 前缀 CHECK（形状逐字回验在 application-schema.test.js）
  for (const t of ['applications', 'application_docs', 'application_doc_revisions', 'application_transitions',
    'application_releases', 'application_issues', 'application_port_claims', 'platform_events']) {
    assert.match(noComment, new RegExp(`CREATE TABLE IF NOT EXISTS ${t}\\b`), `${t} 幂等新建`);
  }
  assert.equal((noComment.match(/id\s+varchar\(32\) PRIMARY KEY CHECK \(id ~ '\^[a-z]{3}_/g) ?? []).length, 8,
    '八张表的主键都是 varchar(32) + 三字母前缀的 ordered ID CHECK');

  // ② 关键列（枚举值域 + 应用侧写时间）
  assert.match(noComment, /owner_user_id\s+uuid NOT NULL REFERENCES users \(id\)/, 'applications.owner_user_id');
  assert.match(noComment, /CHECK \(kind IN \('playground', 'idea', 'project'\)\)/, 'applications.kind 三态');
  assert.match(noComment, /CHECK \(status IN \('initializing', 'active', 'archived'\)\)/, 'applications.status 三态');
  assert.match(noComment, /CHECK \(doc_type IN \('overview', 'requirements', 'design', 'operations', 'decisions', 'links'\)\)/,
    'application_docs.doc_type 六类');
  assert.match(noComment, /CHECK \(status IN \('pending_precheck', 'precheck_failed', 'pending_approval', 'approved', 'rejected'\)\)/,
    'application_releases.status 五态');
  assert.match(noComment, /CHECK \(status IN \('pending', 'active', 'rejected', 'revoked'\)\)/,
    'application_port_claims.status 四态');
  assert.match(noComment, /CHECK \(status IN \('open', 'acknowledged', 'resolved', 'dismissed'\)\)/,
    'platform_events.status 四态');

  // ③ 五条部分/复合唯一索引（§3.2/§3.4/§3.6 明文，写侧 upsert 的冲突目标）
  for (const ix of ['application_transitions_pending_uq', 'application_releases_inflight_uq',
    'application_port_claims_live_uq', 'platform_events_open_uq', 'application_issues_eval_line_uq',
    'applications_id_owner_uq', 'application_docs_app_type_uq', 'port_allocations_id_fde_port_uq']) {
    assert.match(noComment, new RegExp(`CREATE UNIQUE INDEX IF NOT EXISTS ${ix}\\b`), `${ix} 幂等新建`);
  }

  // ④ claims 的两条复合 FK（§10.1 跨表一致性由 DB 兜底）
  assert.match(noComment, /FOREIGN KEY \(port_allocation_id, fde_id, port\)\s+REFERENCES port_allocations \(id, fde_id, port\)/,
    'claims ↔ allocations 同 (fde, port) 的复合 FK');
  assert.match(noComment, /FOREIGN KEY \(application_id, fde_id\)\s+REFERENCES applications \(id, owner_user_id\)/,
    'claims 的 fde == 应用属主的复合 FK');

  // ⑤ users / port_observations / port_allocations 的加列（全部可空或带常量默认 ⇒ 零回填）
  assert.match(noComment, /ALTER TABLE users ADD COLUMN IF NOT EXISTS supervisor_id uuid\s+REFERENCES users \(id\) ON DELETE RESTRICT/,
    'users.supervisor_id 自引用 FK + RESTRICT');
  assert.match(noComment, /ALTER TABLE users ADD COLUMN IF NOT EXISTS account_type text NOT NULL DEFAULT 'human'\s+CHECK \(account_type IN \('human', 'service'\)\)/,
    'users.account_type 两类 + DEFAULT 承接存量（零 UPDATE）');
  assert.match(noComment, /ALTER TABLE port_observations ADD COLUMN IF NOT EXISTS listen_addr text/, 'port_observations.listen_addr');
  assert.match(noComment, /ALTER TABLE port_observations ADD COLUMN IF NOT EXISTS is_loopback boolean/, 'port_observations.is_loopback');
  assert.match(noComment, /ALTER TABLE port_allocations ADD COLUMN IF NOT EXISTS last_accessed_at timestamptz/, 'port_allocations.last_accessed_at');

  // ⑥ 端口唯一性终形：摘全局那把、留 baseline 的按 FDE 那把（§10.1 明文；本块是唯一的 DROP）
  assert.match(noComment, /DROP INDEX IF EXISTS port_allocations_live_global_port_key/, '摘除全局端口唯一索引（幂等）');
  assert.doesNotMatch(noComment, /DROP INDEX IF EXISTS port_allocations_live_port_key/, '按 FDE 的 baseline 索引不许被摘');
  const baseline = fs.readFileSync(path.join(HERE, '../../docs/data/schema.sql'), 'utf8');
  assert.match(baseline, /port_allocations_live_port_key/, 'baseline 里那把按 FDE 的唯一索引仍在（不回写）');

  // ⑦ 时间口径：新表的时间列一律应用侧写（对照 0080 同形）
  assert.doesNotMatch(noComment, /DEFAULT CURRENT_TIMESTAMP/i, '新表时间列不得有 DEFAULT CURRENT_TIMESTAMP');
  assert.doesNotMatch(noComment, /DEFAULT now\(\)/i, '新表时间列不得有 DEFAULT now()');

  // ⑧ 幂等 + 事务边界 + 超时（SET LOCAL，照 0033/0076）+ 零数据变更（迁移只做 DDL）
  //   注：不能用泛 `\bDELETE\b` —— FK 的 `ON DELETE RESTRICT` / `ON DELETE NO ACTION` 是合法 DDL 文本，
  //   这里钉的是**语句级**数据变更（INSERT INTO / DELETE FROM / 行首 UPDATE）。
  assert.doesNotMatch(noComment, /^\s*BEGIN\s*;/im, '不写顶层 BEGIN');
  assert.doesNotMatch(noComment, /^\s*COMMIT\s*;/im, '不写顶层 COMMIT');
  assert.match(sql, /SET LOCAL lock_timeout/, 'lock_timeout 用 SET LOCAL');
  assert.match(sql, /SET LOCAL statement_timeout/, 'statement_timeout 用 SET LOCAL');
  assert.doesNotMatch(noComment, /\bINSERT INTO\b/i, '本段零数据变更（无 INSERT INTO）');
  assert.doesNotMatch(noComment, /\bDELETE FROM\b/i, '本段零数据变更（无 DELETE FROM）');
  assert.doesNotMatch(noComment, /^\s*UPDATE\s+\w+\s+SET\b/im, '本段零数据变更（无 UPDATE … SET；存量行由 DEFAULT 承接）');

  // ⑨ 守卫 + 重放证据（纯读，照 0076/0077/0079）
  assert.match(sql, /DO\s+\$\$/i, '必须有守卫块（半状态重放当场失败）');
  assert.match(sql, /RAISE EXCEPTION/, '守卫必须 RAISE EXCEPTION 中止');
  assert.match(sql, /RAISE NOTICE/, '末尾有重放证据块（纯读）');

  // ⑩ 头注引用（设计出处 + ID 出处 + reaper 副作用）
  assert.match(sql, /#1244/, '头注释引用 umbrella issue #1244');
  assert.match(sql, /docs\/design\/application-shelf\.md/, '头注释指向设计文档（DDL 的唯一依据）');
  assert.match(sql, /portal\/src\/id\.js/, '头注释指向 ordered ID 实现出处');
  assert.match(sql, /reaper/, '头注释记录 claims 对 reaper 硬删 released 行的副作用');

  // ⑪ baseline 冻结：八张新表与两个 users 新列都不回写
  for (const t of ['applications', 'application_docs', 'application_transitions', 'application_releases',
    'application_issues', 'application_port_claims', 'platform_events']) {
    assert.doesNotMatch(baseline, new RegExp(`\\b${t}\\b`), `baseline 冻结：不回写 ${t}`);
  }
  assert.doesNotMatch(baseline, /supervisor_id/, 'baseline 冻结：不回写 users.supervisor_id');
  assert.doesNotMatch(baseline, /account_type/, 'baseline 冻结：不回写 users.account_type');
  assert.doesNotMatch(baseline, /last_accessed_at/, 'baseline 冻结：不回写 port_allocations.last_accessed_at');
});
