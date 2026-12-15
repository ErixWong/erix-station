-- 0061-engine-prompts.sql —— 把「引擎 judge 的 5 段 system 提示词」与「摘要器的 system + 引导语」开放到管理台
--   「提示词」面板（issue #1177 片 A）。
--
-- 背景：这两组提示词今天写死在 `erix-agent` 包里（引擎的 judge 5 段 `engine_judge_prompt_*` 与摘要器
--   2 段 `summarizer_prompt_*`），管理员想调判据语气 / 换摘要器口径，要改依赖版本再重建 station-portal
--   镜像。本迁移给 `platform_prompts` 加 7 列，把这些 system 文本搬进 DB，管理台可改 ⇒「保存 ⇒ 下一次
--   生效」，不发版、不重建容器。形状与 `title_prompt`（0043）/ `coach_judge_prompt`（0059）**完全一致**：
--   同一张表、同一套读写侧（`platform-prompts.js`）、同一决策口径——照先例做，不发明第二套。
--
-- 为什么 **`''` = 跟随内置**（与 `addendum` / `override` / `title_prompt` / `coach_judge_prompt` 同语义）
--   而不是 `NULL` + 「没配」：
--   * 列 `NOT NULL DEFAULT ''` ⇒ 读侧**不需要**区分「没配」与「配了空」，`isDefault` 判据只有一条
--     （`text === ''`）。可空列会造出第二个状态（NULL 与 '' 都想表达「用内置」），而两者在渲染上必须
--     同义 ⇒ 那就只有一个该存在。
--   * 任意一格取空串就是「用 erix-agent 里那份内置默认」。**没有「这一格覆写成空白」这种配置**：一段
--     空白的引擎 system 会让模型失去判据 / 摘要口径，与「跟随内置」同义，不必为它留一个 NULL 位置。
--
-- 为什么 **portal 不复制一份内置文本**（DTO 里这 7 格的 `defaultText` 恒 `null`，与 `titlePrompt`/
--   `coachJudgePrompt` 不同）：内置文本的真身在 `erix-agent` 依赖里，portal 若抄一份进 DTO 就是第二个
--   真相——依赖一升级就漂。管理台这 7 格只读得到「管理员写了什么」，空 ⇒ 跟随内置，至于内置长什么样由
--   引擎自己知道。下发（把 DB 值或内置送进 ticket / agentd / worker）在第三片 B 做，本片只把格子和读写侧建起来。
--
-- 为什么 **DB 不写产品上限**（2000 不进 CHECK）——与 0043/0059 同一分层，不是漏了：
--   * DB 只挡**物理荒谬**（这里连一条都不必挡：`text NOT NULL` 已经把「没有值」挡住，长度 0 是合法值
--     = 「跟随内置」，写不下的是 postgres 的 1 GiB 上限，不是本单的区间）。
--   * 产品上限是**策略**：由写侧 7 条 `PUT /api/admin/prompts/{engine-judge-*,summarizer-*}` 端点挡
--     （改天花板 = 改 `portal/src/platform-prompts.js` 的 `ENGINE_PROMPT_FIELD_MAX_BYTES` 一个常量，
--     不用 DDL、不用重放）。
--   * 读侧必须能面对一个「手工 `UPDATE` 进来的超长值」并**照常工作**（回落与生效由读侧既有规则处理）。
--     若把区间写成 CHECK，那条判据在真机上**根本进不去**（`UPDATE` 被 CHECK 拒），判据就只剩单测。
--
-- ⚠ **不涉物化**：这 7 格都不进 `~/AGENTS.md`（`PROMPT_FIELDS` 里 `renders:false, materialize:false`），
--   故保存不扇出物化（`materializeEnqueued` 恒 `0`），与 `title_prompt` / `coach_judge_prompt` 同口径。
--
-- 幂等可重放（deploy/migrations/README.md 单文件约定）：只有 `ALTER TABLE … ADD COLUMN IF NOT EXISTS`，
--   第二遍是零 DDL、零数据变化；不给这些列写值（新列吃 `DEFAULT ''` = 跟随内置）。末尾 DO 块**只读**，
--   打印重放证据（无行 / 新列都正常 ⇒ `NOTICE`，不是 `EXCEPTION`；读侧对无行照样回落内置）。
--   baseline `docs/data/schema.sql` 一个字节都不改（冻结，有 sha256 闸）。
--   编号现查为空闲：任务原派 0060，但 `0060-users-internet-access.sql`（issue #1163）已占该号 ⇒ 顺延到
--   0061（`migrations.test.js`「迁移编号 NNNN 全局唯一」闸 + migrate.js 台账反向对账）。

ALTER TABLE platform_prompts ADD COLUMN IF NOT EXISTS engine_judge_prompt_system    text NOT NULL DEFAULT '';
ALTER TABLE platform_prompts ADD COLUMN IF NOT EXISTS engine_judge_prompt_intro     text NOT NULL DEFAULT '';
ALTER TABLE platform_prompts ADD COLUMN IF NOT EXISTS engine_judge_prompt_instruction text NOT NULL DEFAULT '';
ALTER TABLE platform_prompts ADD COLUMN IF NOT EXISTS engine_judge_prompt_direction text NOT NULL DEFAULT '';
ALTER TABLE platform_prompts ADD COLUMN IF NOT EXISTS engine_judge_prompt_appendix  text NOT NULL DEFAULT '';
ALTER TABLE platform_prompts ADD COLUMN IF NOT EXISTS summarizer_prompt_system      text NOT NULL DEFAULT '';
ALTER TABLE platform_prompts ADD COLUMN IF NOT EXISTS summarizer_prompt_guide       text NOT NULL DEFAULT '';

-- 重放证据（只读）：打印当前行数，以及这 7 列各自的「跟随内置（= 空串）」情况。
-- 行数 0 仍然合法（手工 `DELETE` / 部分恢复的 dump）⇒ 那是 NOTICE 不是 EXCEPTION：读侧对无行照样回落内置。
DO $$
DECLARE
  row_count bigint;
  n_engine_follow bigint;
  n_summarizer_follow bigint;
BEGIN
  SELECT count(*) INTO row_count FROM platform_prompts;
  SELECT count(*) FILTER (
           WHERE engine_judge_prompt_system = ''
             AND engine_judge_prompt_intro = ''
             AND engine_judge_prompt_instruction = ''
             AND engine_judge_prompt_direction = ''
             AND engine_judge_prompt_appendix = ''
         ) INTO n_engine_follow
    FROM platform_prompts;
  SELECT count(*) FILTER (
           WHERE summarizer_prompt_system = ''
             AND summarizer_prompt_guide = ''
         ) INTO n_summarizer_follow
    FROM platform_prompts;
  IF row_count = 0 THEN
    RAISE NOTICE '0061: platform_prompts 行数=0（无行 = 含 engine_judge_prompt_* / summarizer_prompt_* 在内的 7 格全部跟随内置）';
  ELSE
    RAISE NOTICE '0061: platform_prompts 行数=%，engine_judge_prompt_* 五格全跟随内置的行数=%，summarizer_prompt_* 两格全跟随内置的行数=%（生效值以 portal 读侧为准）',
      row_count, n_engine_follow, n_summarizer_follow;
  END IF;
END $$;
