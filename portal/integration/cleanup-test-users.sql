-- cleanup-test-users.sql —— dev/测试库清理：删除测试用户及其**全部**依赖，保留真人账号。
--
-- ⚠️ 仅限 dev/测试库；**破坏性、不可回滚**（生产政策是 offboarding=只禁用不删除，见
--    docs/design/fde-platform.md §7.3——生产**不要**跑本脚本）。
--
-- 用法（默认保留 admin / eric，其余账号全部删除）：
--   # 1) 空跑看清影响面（末尾 ROLLBACK，不改数据）
--   { cat portal/integration/cleanup-test-users.sql; echo 'ROLLBACK;'; } \
--     | docker exec -i station-db psql -U station -d station -v ON_ERROR_STOP=1
--   # 2) 确认后正式执行
--   { cat portal/integration/cleanup-test-users.sql; echo 'COMMIT;'; } \
--     | docker exec -i station-db psql -U station -d station -v ON_ERROR_STOP=1
--
-- 改保留名单：编辑下面 tgt 的 `NOT IN ('admin','eric')`。
-- 清理范围（按 FK 依赖序，全部 NO ACTION 外键，顺序不可乱）：run 事件/工具调用/transcript/
-- messages/runs/chat_sessions → 路由投影（route_outbox/route_revisions 无 FK，按聚合键清）→
-- 端口分配/预览授权/用量 → 容器/项目 → FDE 附属（network/binding/onboarding/offboarding/git 账号）
-- → 账号附属（token/登录会话/幂等键/审计）→ users。测试 git host（github-e2e）一并删除，
-- 开发用 Gitea host（gitea-test）保留。
--
-- 注意：llm_binding / fde_network 的 PK 就是 fde_id，且 route_outbox.aggregate_id 存的就是该 fde_id；
-- tool_outputs.tool_call_id / approvals.tool_call_id 是 text（tool_calls.id 是 uuid）→ 需 ::text 转换。
BEGIN;

CREATE TEMP TABLE tgt ON COMMIT DROP AS
  SELECT id, login FROM users WHERE login NOT IN ('admin', 'eric');
CREATE TEMP TABLE tgt_sess ON COMMIT DROP AS
  SELECT id FROM chat_sessions WHERE user_id IN (SELECT id FROM tgt);
CREATE TEMP TABLE tgt_run ON COMMIT DROP AS
  SELECT id FROM runs WHERE session_id IN (SELECT id FROM tgt_sess);
CREATE TEMP TABLE tgt_container ON COMMIT DROP AS
  SELECT id FROM containers WHERE user_id IN (SELECT id FROM tgt);
CREATE TEMP TABLE tgt_proj ON COMMIT DROP AS
  SELECT id FROM projects WHERE user_id IN (SELECT id FROM tgt);
CREATE TEMP TABLE tgt_alloc ON COMMIT DROP AS
  SELECT id FROM port_allocations
   WHERE fde_id IN (SELECT id FROM tgt) OR run_id IN (SELECT id FROM tgt_run);
CREATE TEMP TABLE tgt_binding ON COMMIT DROP AS
  SELECT fde_id AS id FROM fde_llm_bindings WHERE fde_id IN (SELECT id FROM tgt);
CREATE TEMP TABLE tgt_net ON COMMIT DROP AS
  SELECT fde_id AS id FROM fde_networks WHERE fde_id IN (SELECT id FROM tgt);

-- 叶子层（先删引用方）
DELETE FROM tool_outputs WHERE run_id IN (SELECT id FROM tgt_run)
   OR tool_call_id IN (SELECT id::text FROM tool_calls WHERE run_id IN (SELECT id FROM tgt_run));
DELETE FROM approvals WHERE run_id IN (SELECT id FROM tgt_run)
   OR tool_call_id IN (SELECT id::text FROM tool_calls WHERE run_id IN (SELECT id FROM tgt_run));
DELETE FROM artifacts       WHERE run_id IN (SELECT id FROM tgt_run);
DELETE FROM judge_decisions WHERE run_id IN (SELECT id FROM tgt_run);
-- ⚠ 快照表那句 `DELETE` 已随 issue #640 删除：erix-agent 0.33.0 起 run snapshot 退役，
--   表由迁移 `0041-retire-run-checkpoints.sql` DROP ⇒ 留着这句会让本脚本在 0041 之后的库里
--   直接 `relation ... does not exist`（集成清理脚本没有 IF EXISTS 的余地）。
DELETE FROM transcript_rounds WHERE run_id IN (SELECT id FROM tgt_run)
   OR transcript_key IN (SELECT id::text FROM tgt_sess);
-- issue #500：恢复行（`transcript_recovery_rows`）是**独立表**、键只有 session transcript key
-- ⇒ 必须在这里单独清一遍，否则删完 session 会留下孤儿恢复行（本脚本声称删「全部依赖」）。
-- 只按 transcript_key 清：这张表没有 run_id 列（run 作用域在这张表上不存在）。
DELETE FROM transcript_recovery_rows WHERE transcript_key IN (SELECT id::text FROM tgt_sess);
DELETE FROM tool_calls WHERE run_id IN (SELECT id FROM tgt_run);
DELETE FROM run_events WHERE run_id IN (SELECT id FROM tgt_run)
   OR session_id IN (SELECT id FROM tgt_sess);
DELETE FROM run_queue WHERE run_id IN (SELECT id FROM tgt_run)
   OR container_id IN (SELECT id FROM tgt_container)
   OR owner_container_id IN (SELECT id FROM tgt_container);
DELETE FROM messages WHERE run_id IN (SELECT id FROM tgt_run)
   OR session_id IN (SELECT id FROM tgt_sess);

-- 路由投影（无 FK，按聚合键清；aggregate_id 存的是对应实体的 id）
DELETE FROM route_outbox WHERE (aggregate = 'port_allocation' AND aggregate_id IN (SELECT id FROM tgt_alloc))
    OR (aggregate = 'llm_binding' AND aggregate_id IN (SELECT id FROM tgt_binding))
    OR (aggregate = 'fde_network' AND aggregate_id IN (SELECT id FROM tgt_net));
DELETE FROM route_revisions WHERE (aggregate = 'port_allocation' AND aggregate_id IN (SELECT id FROM tgt_alloc))
    OR (aggregate = 'llm_binding' AND aggregate_id IN (SELECT id FROM tgt_binding))
    OR (aggregate = 'fde_network' AND aggregate_id IN (SELECT id FROM tgt_net));

DELETE FROM preview_grants WHERE user_id IN (SELECT id FROM tgt)
   OR issuer_id IN (SELECT id FROM tgt)
   OR allocation_id IN (SELECT id FROM tgt_alloc);
DELETE FROM usage_ledger WHERE user_id IN (SELECT id FROM tgt)
   OR project_id IN (SELECT id FROM tgt_proj)
   OR run_id IN (SELECT id FROM tgt_run);
DELETE FROM port_allocations WHERE id IN (SELECT id FROM tgt_alloc);

-- 主体层
-- issue #1299（0070 给 chat_sessions 加了 `parent_run_id → runs(id)`、`parent_session_id →
-- chat_sessions(id)`，两条都 NO ACTION、无级联）：一个测试用户名下若有子会话（kind='subagent'），
-- 子的 parent_run_id 指着同用户父 run（在 tgt_run）。本脚本先 `DELETE FROM runs` 再 `DELETE FROM
-- chat_sessions`⇒ 删父 run 时子上还挂着 parent_run_id → 撞 `chat_sessions_parent_run_id_fkey`。
-- ⇒ 删 runs 之前先把子的 parent_run_id 置空。parent_session_id 不用动：父会话与子会话同属一个
-- 用户、同在 tgt_sess，会在下面那一条 `DELETE FROM chat_sessions` 里一起删除（自引用外键允许同语句
-- 一起删）；且子会话有 CHECK `kind='main' OR parent_session_id IS NOT NULL`，置 NULL 反而违反它。
-- 评审 261226-02：UPDATE 限在**测试用户**的会话上（`user_id IN tgt`）——无同用户约束、schema 也允许
-- main 行带父指针 ⇒ 不限定就可能改到保留用户的行；正常 API 不会造出跳用户的父指针，若真有，这里
-- 宁可直接报错也不静默改保留用户的数据。
UPDATE chat_sessions SET parent_run_id = NULL
 WHERE parent_run_id IN (SELECT id FROM tgt_run)
   AND user_id IN (SELECT id FROM tgt);
DELETE FROM runs         WHERE id IN (SELECT id FROM tgt_run);
DELETE FROM chat_sessions WHERE id IN (SELECT id FROM tgt_sess);
DELETE FROM containers   WHERE id IN (SELECT id FROM tgt_container);
DELETE FROM projects     WHERE id IN (SELECT id FROM tgt_proj);

-- FDE 附属
DELETE FROM materialize_outbox    WHERE fde_id IN (SELECT id FROM tgt);
DELETE FROM materialize_revisions WHERE fde_id IN (SELECT id FROM tgt);
DELETE FROM fde_llm_bindings      WHERE fde_id IN (SELECT id FROM tgt);
DELETE FROM fde_networks          WHERE fde_id IN (SELECT id FROM tgt);
DELETE FROM fde_onboarding        WHERE fde_id IN (SELECT id FROM tgt);
DELETE FROM fde_offboarding       WHERE fde_id IN (SELECT id FROM tgt);
DELETE FROM fde_git_accounts      WHERE fde_id IN (SELECT id FROM tgt);

-- 账号附属
DELETE FROM api_tokens       WHERE user_id IN (SELECT id FROM tgt);
DELETE FROM login_sessions   WHERE user_id IN (SELECT id FROM tgt);
DELETE FROM login_pending    WHERE user_id IN (SELECT id FROM tgt);
DELETE FROM idempotency_keys WHERE user_id IN (SELECT id FROM tgt);
DELETE FROM audit_log        WHERE actor_id IN (SELECT id FROM tgt);

-- 测试 git host（github-e2e 属 e2e 产物；gitea-test 是开发实例，保留）
DELETE FROM git_hosts WHERE name = 'github-e2e';

-- 账号本体
DELETE FROM users WHERE id IN (SELECT id FROM tgt);

-- 残留校验：三项必须为 0
SELECT '残留检查' AS check,
       (SELECT count(*) FROM users WHERE login NOT IN ('admin', 'eric')) AS users_left,
       (SELECT count(*) FROM chat_sessions WHERE user_id NOT IN (SELECT id FROM users)) AS orphan_sessions,
       (SELECT count(*) FROM runs WHERE session_id NOT IN (SELECT id FROM chat_sessions)) AS orphan_runs;

-- 保留账号确认（#1299 顺手修既有缺陷：`users.role` 列已不存在，现在用户角色在 `role_id` FK → roles）。
SELECT u.login, r.name AS role, u.status FROM users u LEFT JOIN roles r ON r.id = u.role_id ORDER BY u.login;

-- 记得单独收尾（DB 之外）：测试 FDE 容器/网络/工作区
--   docker rm -f fde-<name>; docker network rm fde-<name>
--   docker run --rm -v /srv/erix/users:/u alpine rm -rf /u/<name>   # 属主是 FDE uid 1001/1002，eric 删不动
