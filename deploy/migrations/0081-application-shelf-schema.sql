-- 0081-application-shelf-schema.sql —— 应用货架（application-shelf）切片 2：数据库层（umbrella issue #1244）
--
-- 设计依据：`docs/design/application-shelf.md` §2.2 / §3.1–§3.6 / §10.1（DDL 的唯一依据；本节只落 DDL，
-- 语义/权限/工作流归后续切片）。一次性迁移指南（expand → backfill → contract 的存量目录改名、会话主体
-- 回填、旧端口全量释放、路由重生成）是切片 2 的另一半，**不在本文件**（那是维护窗口的数据操作，见 §12）。
--
-- 做四件事（全部 expand：新建表 + 可空/带默认值的加列 + 索引，不给既有表加"无默认值的 NOT NULL"）：
--   ① 八张 ordered-ID 新表：`applications` / `application_docs` / `application_doc_revisions` /
--      `application_transitions` / `application_releases` / `application_issues` /
--      `application_port_claims` / `platform_events`（§3.1–§3.4 / §3.6）。
--   ② `users` 加 `supervisor_id`（可空自引用 FK，ON DELETE RESTRICT + 索引；NULL = 无上级，不是 root 标志）
--      与 `account_type`（`human` | `service`，NOT NULL DEFAULT 'human' ⇒ 存量行由 DEFAULT 承接，零 UPDATE）。
--   ③ `port_observations` 加 `listen_addr` / `is_loopback`（§3.4/§10.2 扫描器据此区分回环与外放监听）；
--      `port_allocations` 加 `last_accessed_at`（§10.3：forwardAuth 放行的预览 HTTP 访问时刻，写侧节流）。
--   ④ 端口唯一性对齐 §10.1 的终形「按 FDE 唯一」：baseline 的 `port_allocations_live_port_key`
--      实测就是 `(fde_id, port) WHERE state <> 'released'`（schema.sql:266，0018 的幂等冲突目标）⇒ **原样保留**；
--      要摘的是 #246 由 0019 追加的全局唯一索引 `port_allocations_live_global_port_key (port)
--      WHERE state <> 'released'` —— §10.1 明文「the old global unique port index ... superseded and removed」。
--      ⚠ 摘除后跨 FDE 撞同号不再 23505：端口在 FDE 自己的 netns 内、不发宿主端口（不变式 1 / D4），
--      且 hostname 全局唯一仍由 `port_allocations_live_hostname_key` 兜住路由 ⇒ 摘索引先行是安全的；
--      写侧块分配器的改造（`portalloc.js` 的 `preview_port_block_taken` 翻译路径）归切片 8。
--
-- ID 口径（全局 AGENTS §3.4 / 冷层 `id-convention.md` / 设计 §2.2）：新表主键一律字符串单层
-- `varchar(32)`，值为 `<prefix>_` + 16 位有序 ID（`portal/src/id.js` `newId(prefix)`；前缀登记表见
-- `ID_PREFIXES`，未登记前缀抛错）。每列 id 的 CHECK 用 `ID_BODY_PATTERN_SOURCE` 逐字拼出
-- （`'^<prefix>_[23456789abcdefghjkmnpqrstuvwxyz]{16}$'`，31 安全字符集 + 定长 16；一致性由
-- `portal/test/application-schema.test.js` 对 `portal/src/id.js` 导出值逐字回验）。既有 UUID 表不回写。
--
-- 时间口径：新表所有时间列**由应用侧写入**，DDL 不写 `DEFAULT CURRENT_TIMESTAMP` / `now()`
-- （避免 DB 与应用时区混用；对照 0080 同形）。`port_observations.observed_at` / `created_at` 的
-- baseline DEFAULT 属既有表，不动。
--
-- 类型照现有 PK（0080 口径）：指向 `applications.id` / `application_docs.id` 的列都是 varchar(32)
-- （ordered ID 是字符串，不是 uuid）；指向 users/runs/port_allocations/chat_sessions 的列是 uuid。
--
-- FK 动作：普通引用无 CASCADE（站内约定，schema.sql 口径）；唯一例外 `users.supervisor_id` 按 §3.2
-- 显式 `ON DELETE RESTRICT`（删上级必须先显式改挂下级）。复合 FK 落地 §10.1 的跨表一致性：
-- claims 的 `(port_allocation_id, fde_id, port)` 必须命中 allocations 的 `(id, fde_id, port)`，
-- claims 的 `(application_id, fde_id)` 必须命中 applications 的 `(id, owner_user_id)`
-- ——「claim 的端口=所引用分配行的端口、claim 的 FDE=应用属主」从此由 DB 保证。
-- ⚠ 副作用：`port_allocations` 被 claims 钉住后，§4 归档策略里"reaper 硬删过期 released 行"（现状：代码
-- 未实现）将来落地时必须先处置引用它的 claims；§10.1 的新口径本就是「历史行保留备审」，方向一致。
--
-- 设计留白（照 §3.5/§14 的分层惯例，值域/语义闸放写侧，DB 只钉可机械判定形状）：
--   `platform_events.type` 开放集（§3.6 的取值是举例）⇒ 无 CHECK；`supervisor_id` 的成环检测（长度 ≥2）
--   归应用侧（DB 只钉自引用 CHECK）；`account_type` 建后不可变归应用侧；doc 内容长度/消毒、
--   `kind='project' ⇒ 仓库绑定必填`（§8.2「required columns present」是服务端机械检查）均不进 DDL。
--
-- baseline `docs/data/schema.sql` 冻结不回写；幂等：`CREATE TABLE/INDEX IF NOT EXISTS` +
-- `ADD COLUMN IF NOT EXISTS` + `DROP INDEX IF EXISTS`（inline CHECK/FK 随 CREATE TABLE / ADD COLUMN
-- 一体生成，重放整段跳过即整体一致）；末尾守卫与证据块都是纯读。不写 BEGIN/COMMIT（事务边界归
-- `migrate.js` runner）。`SET LOCAL`（不是 `SET`）：随迁移事务结束自动失效（照 0033/0076）。
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '20min';

-- ── ① users：上级森林与账号类型（§3.2 / §3.5）──────────────────────────────────────
-- `supervisor_id` NULL = 无上级（内置 admin 按惯例居顶层；这不是存储的 root 标志/角色）。
-- 只算直属下级（`WHERE supervisor_id = me`），不做递归。自引用由 CHECK 挡在 DB（廉价可机械判定）；
-- 多节点成环归应用侧。`ON DELETE RESTRICT`：删/退账号必须先显式改挂其下级（§3.2 明文）。
ALTER TABLE users ADD COLUMN IF NOT EXISTS supervisor_id uuid
  REFERENCES users (id) ON DELETE RESTRICT
  CHECK (supervisor_id IS NULL OR supervisor_id <> id);
-- `account_type` 只承载主体类别（登录、上级/审批人资格、组织选择器、审计角色语义）；容器存在性是
-- 正交事实（`containers` / `fde_name`），由类型在建号时固定、此后不变（§3.5 裁决：两类，不设第三类）。
-- NOT NULL DEFAULT 'human' ⇒ 存量行全部由 DEFAULT 承接（零 UPDATE，照 0021 的常量默认值口径）；
-- 「建后不可变」是应用侧约束（无转换路径，§3.5）。
ALTER TABLE users ADD COLUMN IF NOT EXISTS account_type text NOT NULL DEFAULT 'human'
  CHECK (account_type IN ('human', 'service'));
-- 直属下级查询（主管页签 / 审批路由）；NULL 不入索引（多数账号无上级）。
CREATE INDEX IF NOT EXISTS users_supervisor_idx
  ON users (supervisor_id) WHERE supervisor_id IS NOT NULL;

-- ── ② applications：注册表即真值（§2.1/§3.1）───────────────────────────────────────
-- 目录名即短 ID（`~/projects/<id>`）；「有行无目录 = 报错，有目录无行 = 不上货架」。
-- `status`：initializing（建行即此态，runner 确认本地 git 后由应用侧推 active）→ active → archived
-- （软隐藏，可恢复；硬删是 admin 显式动作）。无 DEFAULT ⇒ 写侧必须显式表态（照 0080 的 status 口径）。
CREATE TABLE IF NOT EXISTS applications (
  id               varchar(32) PRIMARY KEY CHECK (id ~ '^app_[23456789abcdefghjkmnpqrstuvwxyz]{16}$'),
  display_name     text NOT NULL,                    -- 任意文本（中英混排/空格）；短 ID 保持 ASCII
  icon             text,                             -- 可空：预设键/emoji 或平台托管上传件引用（§3.1）
  owner_user_id    uuid NOT NULL REFERENCES users (id),
  kind             text NOT NULL CHECK (kind IN ('playground', 'idea', 'project')),
  status           text NOT NULL CHECK (status IN ('initializing', 'active', 'archived')),
  summary          text,                             -- 一句话简介（公开卡片用，可空）
  -- 仓库绑定（`project` 专用，§8.4；两态 host mode 的验证与 repo_verified_at 由应用侧写）
  repo_host        text,
  repo_org         text,
  repo_name        text,
  repo_branch      text,
  repo_verified_at timestamptz,
  -- 时间列全部应用侧写（无 DEFAULT，见头注时间口径）
  created_at       timestamptz NOT NULL,
  updated_at       timestamptz NOT NULL,
  archived_at      timestamptz,
  archived_by      uuid REFERENCES users (id)
);
-- §10.1 ownership 复合 FK 的靶（id 本身已唯一，这组列只为让 claims 能引用 (id, owner_user_id)）。
CREATE UNIQUE INDEX IF NOT EXISTS applications_id_owner_uq
  ON applications (id, owner_user_id);
-- 自己的货架（含 archived 过滤读）。
CREATE INDEX IF NOT EXISTS applications_owner_idx
  ON applications (owner_user_id);
-- 公开看板读口：idea/project 非归档、按更新时间排序（§4.3；playground 不上公开看板）。
CREATE INDEX IF NOT EXISTS applications_public_idx
  ON applications (kind, updated_at) WHERE kind IN ('idea', 'project') AND status <> 'archived';

-- ── ③ application_docs / application_doc_revisions：文档 v1 在场 + 追加式修订账（§3.2/§8.2.1）──
-- 每 (application_id, doc_type) 一行"现行文档"；每次更新追加一行修订。只 owner 可写（UI 或 owner
-- runner 工具），agent 不得静默覆盖更新的 human 修订（乐观 base_sha256，冲突转提案修订）——均在写侧。
-- 长度/消毒/无秘钥 属内容治理（§3.2），不进 DDL；可见性随应用。
CREATE TABLE IF NOT EXISTS application_docs (
  id              varchar(32) PRIMARY KEY CHECK (id ~ '^doc_[23456789abcdefghjkmnpqrstuvwxyz]{16}$'),
  application_id  varchar(32) NOT NULL REFERENCES applications (id),
  doc_type        text NOT NULL CHECK (doc_type IN ('overview', 'requirements', 'design', 'operations', 'decisions', 'links')),
  title           text NOT NULL,
  content_md      text NOT NULL,                     -- 允许空串（「空文档」由门禁判，不由 NULL 承载）
  content_sha256  text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),   -- 乐观并发基线（64 位小写 hex）
  source_commit   text CHECK (source_commit IS NULL OR source_commit ~ '^[0-9a-f]{40}$'),  -- 文档所描述的仓库提交（§8.2.1 门禁钉 == 目标 commit）
  updated_by      uuid NOT NULL REFERENCES users (id),
  updated_by_kind text NOT NULL CHECK (updated_by_kind IN ('user', 'agent')),
  created_at      timestamptz NOT NULL,
  updated_at      timestamptz NOT NULL
);
-- 一应用每类型恰一行现行文档：完整唯一索引（NULL 不参与，两列皆 NOT NULL）。
CREATE UNIQUE INDEX IF NOT EXISTS application_docs_app_type_uq
  ON application_docs (application_id, doc_type);

CREATE TABLE IF NOT EXISTS application_doc_revisions (
  id              varchar(32) PRIMARY KEY CHECK (id ~ '^dcr_[23456789abcdefghjkmnpqrstuvwxyz]{16}$'),
  doc_id          varchar(32) NOT NULL REFERENCES application_docs (id),
  content_md      text NOT NULL,
  content_sha256  text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  source_commit   text CHECK (source_commit IS NULL OR source_commit ~ '^[0-9a-f]{40}$'),
  updated_by      uuid NOT NULL REFERENCES users (id),
  updated_by_kind text NOT NULL CHECK (updated_by_kind IN ('user', 'agent')),
  created_at      timestamptz NOT NULL               -- 追加式（audit/revert/门禁快照），不改不删
);
CREATE INDEX IF NOT EXISTS application_doc_revisions_doc_idx
  ON application_doc_revisions (doc_id, created_at);

-- ── ④ application_transitions：kind 迁移审批（§3.2/§8.1）────────────────────────────
-- 无 from_kind/to_kind（kind 两两相邻，`kind` 已穷举）；v1 不带 checklist_version/evidence 列
-- （检查硬编码在代码，动作进 audit_log，§3.2）。审批人资格（主管/非自批）归应用侧。
CREATE TABLE IF NOT EXISTS application_transitions (
  id             varchar(32) PRIMARY KEY CHECK (id ~ '^atr_[23456789abcdefghjkmnpqrstuvwxyz]{16}$'),
  application_id varchar(32) NOT NULL REFERENCES applications (id),
  kind           text NOT NULL CHECK (kind IN ('playground_to_idea', 'idea_to_project')),
  status         text NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
  requested_by   uuid NOT NULL REFERENCES users (id),
  decided_by     uuid REFERENCES users (id),
  decided_at     timestamptz,
  decision_note  text,
  created_at     timestamptz NOT NULL
);
-- 每 (application_id, kind) 恰一条 pending（§3.2 明文的部分唯一索引）。
CREATE UNIQUE INDEX IF NOT EXISTS application_transitions_pending_uq
  ON application_transitions (application_id, kind) WHERE status = 'pending';

-- ── ⑤ application_releases：project 发布 + 审批（§3.2/§9.2）─────────────────────────
-- `release_no` 批准时才原子发放（被拒/预检失败不耗号）⇒ pending 期为 NULL；PG 唯一索引
-- NULLS DISTINCT ⇒ 多条 pending 不互撞，(application_id, release_no) 完整唯一即可。
-- `commit_sha` 收请求即钉死（远端 source_branch 头，§9.2；此后不再回读动枝）。
CREATE TABLE IF NOT EXISTS application_releases (
  id                varchar(32) PRIMARY KEY CHECK (id ~ '^rel_[23456789abcdefghjkmnpqrstuvwxyz]{16}$'),
  application_id    varchar(32) NOT NULL REFERENCES applications (id),
  release_no        integer,                          -- 批准时发放的单调版本号（显示为 v1/v2/…）
  source_branch     text NOT NULL DEFAULT 'main',     -- §3.2 明文的默认值；无 tag/git_ref 输入
  commit_sha        text NOT NULL CHECK (commit_sha ~ '^[0-9a-f]{40}$'),
  notes             text,                             -- release notes（§8.2.1：notes 留本表不进 docs）
  status            text NOT NULL CHECK (status IN ('pending_precheck', 'precheck_failed', 'pending_approval', 'approved', 'rejected')),
  precheck_run_id   uuid REFERENCES runs (id),        -- 预检 run 的关联（评审服务账号的 run）
  precheck_attempts integer NOT NULL DEFAULT 0,
  precheck_note     text,                             -- 预检失败原因（含 docs 门禁失败）
  requested_by      uuid NOT NULL REFERENCES users (id),
  decided_by        uuid REFERENCES users (id),
  decided_at        timestamptz,
  decision_note     text,
  created_at        timestamptz NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS application_releases_app_no_uq
  ON application_releases (application_id, release_no);
-- 每应用至多一条在飞发布（§3.2 明文）：pending_precheck / pending_approval 占坑，
-- precheck_failed / approved / rejected 不挡新请求。
CREATE UNIQUE INDEX IF NOT EXISTS application_releases_inflight_uq
  ON application_releases (application_id) WHERE status IN ('pending_precheck', 'pending_approval');
-- 公开看板「最近批准发布」读口（§4.3 可选条目）。
CREATE INDEX IF NOT EXISTS application_releases_approved_idx
  ON application_releases (decided_at) WHERE status = 'approved';

-- ── ⑥ application_issues：评审/门禁开出的应用侧工单（§3.2）───────────────────────────
-- 评审者对 docs 只读，缺文档 → 开 issue（source=precheck|transition|evaluation）；owner 修复后
-- 门禁通过即关（或带 note 手关）。页面展示 open 项 + 预填会话动作（不自动发，D9）。
CREATE TABLE IF NOT EXISTS application_issues (
  id              varchar(32) PRIMARY KEY CHECK (id ~ '^ais_[23456789abcdefghjkmnpqrstuvwxyz]{16}$'),
  application_id  varchar(32) NOT NULL REFERENCES applications (id),
  source          text NOT NULL CHECK (source IN ('evaluation', 'precheck', 'transition', 'user')),
  title           text NOT NULL,
  body_md         text,
  status          text NOT NULL CHECK (status IN ('open', 'closed')),
  severity        text NOT NULL CHECK (severity IN ('blocking', 'advisory')),
  evaluation_id   uuid,                               -- 指向 checklist_evaluations：表未落地（checklist-gate 草案）⇒ 无 FK，类型 uuid 照设计
  line_key        text,                               -- 命中的检查项键（可空）
  created_by      uuid REFERENCES users (id),         -- system 来源可空（created_by_kind='system'）
  created_by_kind text NOT NULL CHECK (created_by_kind IN ('agent', 'user', 'system')),
  created_at      timestamptz NOT NULL,
  closed_by       uuid REFERENCES users (id),
  closed_at       timestamptz,
  closed_note     text
);
-- 重试幂等（§3.2 的部分唯一）：同一评估同一检查项只开一条；非评估来源（两列可空）不互撞。
CREATE UNIQUE INDEX IF NOT EXISTS application_issues_eval_line_uq
  ON application_issues (evaluation_id, line_key) WHERE evaluation_id IS NOT NULL AND line_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS application_issues_open_idx
  ON application_issues (application_id) WHERE status = 'open';

-- ── ⑦ application_port_claims：按应用注册/预留端口（§3.4/§10.1）─────────────────────
-- 「注册即预留」：pending+active 都占坑（部分唯一索引），revoked/rejected 历史保留且端口可复用。
-- ≤10 active/FDE 自动放行、超额入 pending 待 admin 批（配额判定在事务 + per-FDE 锁里做，写侧）。
-- `port` 不再叠范围 CHECK：复合 FK 已钉 port == 所引用 allocations 行的 port。
-- ⚠ 号段（活行 22000–29999）由 0019 在 allocations 的状态分段 CHECK 承载，但复合 FK 不校验 allocation 的
-- state：claim 指向一条 state='released' 的历史 allocation 时 DB 不拦号段 ⇒ 号段白名单由写侧
-- `isPreviewPortInPool()` 兜底（现状如此）。
CREATE UNIQUE INDEX IF NOT EXISTS port_allocations_id_fde_port_uq
  ON port_allocations (id, fde_id, port);         -- 复合 FK 的靶（id 已唯一；§10.1 明示形状）
CREATE TABLE IF NOT EXISTS application_port_claims (
  id                  varchar(32) PRIMARY KEY CHECK (id ~ '^apc_[23456789abcdefghjkmnpqrstuvwxyz]{16}$'),
  fde_id              uuid NOT NULL REFERENCES users (id),
  application_id      varchar(32) NOT NULL REFERENCES applications (id),
  -- ⚠ 可空：pending 的 claim 还没拿 allocation（未批准不生成路由/URL，批准时才落），只有 active 必有
  --（见下面 CHECK）。MATCH SIMPLE 语义：任一列 NULL 时复合 FK 不校验 ⇒ pending/rejected/revoked 行
  -- 不参与 §10.1 跨表一致性的那条 FK，这是有意的口径。
  port_allocation_id  uuid REFERENCES port_allocations (id),
  port                integer NOT NULL,
  launch_command      text NOT NULL,                   -- 期望启动命令（扫描器比对 cmdline 的依据，§10.2）
  status              text NOT NULL CHECK (status IN ('pending', 'active', 'rejected', 'revoked')),
  -- 审计痕迹（§3.4）：申请人 + 时间戳必填（应用侧写，调用方必须传 actor）；裁决人/裁决备注可空
  requested_by        uuid NOT NULL REFERENCES users (id),  -- 发起 claim 的属主（切片 8 claimPort 写入）
  created_at          timestamptz NOT NULL,
  updated_at          timestamptz NOT NULL,
  decided_by          uuid REFERENCES users (id),      -- 超额 pending → active/rejected 的 admin 动作
  decided_at          timestamptz,
  decision_note       text,                            -- 批准/驳回/撤销的原因（切片 8 写）
  -- active 必有 allocation（pending 期尚无）——这条形状 CHECK 是「active 必已预留」的 DB 闸
  CONSTRAINT application_port_claims_active_alloc_ck
    CHECK (port_allocation_id IS NOT NULL OR status <> 'active'),
  -- §10.1 跨表一致性的两条复合 FK（claim ↔ allocation 同 (fde,port)；claim 的 fde == 应用属主）
  CONSTRAINT application_port_claims_alloc_fde_port_fkey
    FOREIGN KEY (port_allocation_id, fde_id, port)
    REFERENCES port_allocations (id, fde_id, port),
  CONSTRAINT application_port_claims_app_owner_fkey
    FOREIGN KEY (application_id, fde_id)
    REFERENCES applications (id, owner_user_id)
);
-- 端口预留唯一性（§10.1 明文）：pending+active 占坑；revoked/rejected 放行复用。
CREATE UNIQUE INDEX IF NOT EXISTS application_port_claims_live_uq
  ON application_port_claims (fde_id, port) WHERE status IN ('pending', 'active');
-- 每应用/每 FDE 的活端口清单（UI 与心跳下发 claim 集的读口；fde 侧前缀走上面的部分唯一索引）。
CREATE INDEX IF NOT EXISTS application_port_claims_app_idx
  ON application_port_claims (application_id) WHERE status IN ('pending', 'active');

-- ── ⑧ port_observations：监听地址观测（§3.4/§10.2）─────────────────────────────────
-- 扫描器的 kill 安全闸要求「观测完整才可信」⇒ 两列都**可空**：NULL = 未采样/不完整 ⇒ 只告警不杀。
-- `listen_addr` 用 text 而非 inet：/proc 原样所见（含 IPv6 zone id 等 inet 会拒/改写的形态），
-- 观测表存原始事实，归一与回环判定归读侧（is_loopback 由采样侧按 127.0.0.0/8 与 ::1 判定后报告）。
ALTER TABLE port_observations ADD COLUMN IF NOT EXISTS listen_addr text;
ALTER TABLE port_observations ADD COLUMN IF NOT EXISTS is_loopback boolean;

-- ── ⑨ port_allocations：预览访问时刻 + 摘除全局端口唯一索引（§10.1/§10.3）────────────
-- `last_accessed_at`：forwardAuth 放行预览 HTTP 时更新（写侧节流 ≥60s，§10.3）；NULL = 从未被经
-- Traefik 访问过。**只覆盖经平台入口的预览流量**（容器内直连不算）——不是全量网络审计。
ALTER TABLE port_allocations ADD COLUMN IF NOT EXISTS last_accessed_at timestamptz;
-- 端口唯一性终形 = 按 FDE（§10.1）：摘 0019 的全局索引，留 baseline 的 (fde_id, port) 部分唯一。
-- 既有数据一行不动（「全量释放旧分配 + 重生成路由」是 §12 一次性指南的运行时动作，归切片 8）。
DROP INDEX IF EXISTS port_allocations_live_global_port_key;

-- ── ⑩ platform_events：平台级事件与管理员收件箱（§3.6）──────────────────────────────
-- 事件不因时间自动消失：open/acknowledged 同 event_key 重复出现由写侧更新 last_seen_at /
-- occurrence_count（部分唯一索引即 upsert 冲突目标）；resolved/dismissed 后同键可再开新事件。
CREATE TABLE IF NOT EXISTS platform_events (
  id               varchar(32) PRIMARY KEY CHECK (id ~ '^evt_[23456789abcdefghjkmnpqrstuvwxyz]{16}$'),
  event_key        text NOT NULL,                     -- 去重键（如 job_timeout:<run_id>）
  type             text NOT NULL,                     -- 开放集（§3.6 取值是举例；写侧白名单，同 0036/0046 分层）
  severity         text NOT NULL CHECK (severity IN ('critical', 'warning', 'info')),
  status           text NOT NULL CHECK (status IN ('open', 'acknowledged', 'resolved', 'dismissed')),
  title            text NOT NULL,
  body             text,
  detail           jsonb CHECK (detail IS NULL OR jsonb_typeof(detail) = 'object'),  -- 证据快照（仅查询门面的字段才进列，§2.3）
  source           text NOT NULL CHECK (source IN ('watchdog', 'manager_agent', 'service')),
  subject_type     text,                              -- 跨表指向（run/release/…）⇒ 无 FK；§5.3 主体词汇表
  subject_id       text,
  first_seen_at    timestamptz NOT NULL,
  last_seen_at     timestamptz NOT NULL,
  occurrence_count bigint NOT NULL DEFAULT 1,
  acknowledged_by  uuid REFERENCES users (id),
  acknowledged_at  timestamptz,
  resolved_by      uuid REFERENCES users (id),
  resolved_at      timestamptz,
  resolution_note  text,
  created_at       timestamptz NOT NULL,
  updated_at       timestamptz NOT NULL
);
-- 同一未决事件不重复开行（§3.6 明文：open/acknowledged 上去重）。
CREATE UNIQUE INDEX IF NOT EXISTS platform_events_open_uq
  ON platform_events (event_key) WHERE status IN ('open', 'acknowledged');
-- 收件箱列表（按状态过滤、最近出现排序）。
CREATE INDEX IF NOT EXISTS platform_events_inbox_idx
  ON platform_events (status, last_seen_at);

-- ── ⑪ 守卫与重放证据（纯读，照 0076/0077/0079）─────────────────────────────────────
DO $$
DECLARE
  missing text;
BEGIN
  -- 八张新表 + 五把关键部分/支撑唯一索引 + 两条复合 FK 必须都在（半状态重放当场失败）。
  SELECT string_agg(t, ', ') INTO missing
  FROM unnest(ARRAY[
    'applications', 'application_docs', 'application_doc_revisions', 'application_transitions',
    'application_releases', 'application_issues', 'application_port_claims', 'platform_events'
  ]) AS t
  WHERE to_regclass(t) IS NULL;
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION '0081: application-shelf 建表不完整，缺：%', missing;
  END IF;

  SELECT string_agg(t, ', ') INTO missing
  FROM unnest(ARRAY[
    'users_supervisor_idx', 'applications_id_owner_uq',
    'application_docs_app_type_uq', 'application_transitions_pending_uq',
    'application_releases_app_no_uq', 'application_releases_inflight_uq',
    'application_issues_eval_line_uq',
    'port_allocations_id_fde_port_uq', 'application_port_claims_live_uq',
    'platform_events_open_uq'
  ]) AS t
  WHERE to_regclass(t) IS NULL;
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION '0081: application-shelf 索引不完整，缺：%', missing;
  END IF;

  SELECT string_agg(c, ', ') INTO missing
  FROM unnest(ARRAY[
    'users.supervisor_id', 'users.account_type',
    'port_observations.listen_addr', 'port_observations.is_loopback',
    'port_allocations.last_accessed_at'
  ]) AS c
  WHERE NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = to_regclass(split_part(c, '.', 1))::oid
      AND attname = split_part(c, '.', 2)
      AND attnum > 0 AND NOT attisdropped
  );
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION '0081: application-shelf 加列不完整，缺：%', missing;
  END IF;

  SELECT string_agg(k, ', ') INTO missing
  FROM unnest(ARRAY[
    'application_port_claims_alloc_fde_port_fkey', 'application_port_claims_app_owner_fkey'
  ]) AS k
  WHERE NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = k AND conrelid = 'application_port_claims'::regclass
  );
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION '0081: application_port_claims 复合 FK 缺失：%', missing;
  END IF;

  -- §10.1 终形反向自证：全局端口唯一索引必须已摘，按 FDE 的那把必须还在。
  IF to_regclass('port_allocations_live_global_port_key') IS NOT NULL THEN
    RAISE EXCEPTION '0081: 全局端口唯一索引 port_allocations_live_global_port_key 未摘除（§10.1 终形是按 FDE 唯一）';
  END IF;
  IF to_regclass('port_allocations_live_port_key') IS NULL THEN
    RAISE EXCEPTION '0081: 按 FDE 的端口唯一索引 port_allocations_live_port_key 丢失（baseline 那把必须保留）';
  END IF;

  RAISE NOTICE '[0081] application-shelf schema 就位：新表 8 张，users +2 列，port_observations +2 列，port_allocations +1 列，全局端口唯一索引已摘（重放第 N 遍同样通过）';
END $$;
