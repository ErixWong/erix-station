-- 0059-coach-judge-prompt.sql —— 把「进度教练判官的 system 提示词」开放到管理台「提示词」面板（issue #1162）。
--
-- 背景：判官喂给模型的 system 提示词今天写死在 `portal/src/coach-judge.js` 的 `JUDGE_SYSTEM_PROMPT`
--   里（`deploy/migrations` 之外的一段常量）。管理员想调判据语气、补一条平台约定，要改代码再重建
--   station-portal 镜像。本迁移给 `platform_prompts` 加一列 `coach_judge_prompt`，把这段 system 搬进 DB，
--   管理台可改 ⇒「保存 ⇒ 下一次判定生效」，不发版、不重建容器。形状与 `title_prompt`（迁移 0043）
--   **完全一致**：同一张表、同一套读写侧（`platform-prompts.js`）、同一决策口径——照先例做，不发明第二套。
--
-- 为什么 **`''` = 跟随内置**（与 `addendum` / `override` / `title_prompt` 同语义）而不是 `NULL` + 「没配」：
--   * 列 `NOT NULL DEFAULT ''` ⇒ 读侧**不需要**区分「没配」与「配了空」，`isDefault` 判据只有一条
--     （`text === ''`）。可空列会造出第二个状态（NULL 与 '' 都想表达「用内置」），而两者在渲染上必须
--     同义 ⇒ 那就只有一个该存在。
--   * 判官的 system 提示词取空串就是「用代码里那份内置默认」。**没有「判官的 system 覆写成空白」这种
--     配置**：一段空白的判官 system 会让模型失去判据，与「跟随内置」同义，不必为它留一个 NULL 位置。
--
-- 为什么 **DB 不写产品上限**（4000 不进 CHECK）——与 0043 同一分层，不是漏了：
--   * DB 只挡**物理荒谬**（这里连一条都不必挡：`text NOT NULL` 已经把「没有值」挡住，长度 0 是合法值
--     = 「跟随内置」，写不下的是 postgres 的 1 GiB 上限，不是本单的区间）。
--   * 产品上限是**策略**：由写侧 `PUT /api/admin/prompts/coach-judge-prompt` 挡（改天花板 = 改
--     `portal/src/platform-prompts.js` 的 `COACH_JUDGE_PROMPT_MAX_BYTES` 一个常量，不用 DDL、不用重放）。
--   * 读侧必须能面对一个「手工 `UPDATE` 进来的超长值」并**照常工作**（回落与生效由读侧既有规则处理）。
--     若把区间写成 CHECK，那条判据在真机上**根本进不去**（`UPDATE` 被 CHECK 拒），判据就只剩单测。
--
-- ⚠ **只开放 system 提示词，不开放末行输出契约**：判官输出的末行协议（`COACH_VERDICT: DONE|CONTINUE|BLOCKED`）
--   由 `coach-judge.js` 的 `OUTPUT_CONTRACT` + `parseCoachVerdict` 固定，**不进这张表**。理由：解析器是
--   机械解析，管理员若改掉那行契约字面会让每次判定解析失败 ⇒ 连续 2 次失败自动关教练（`fail_count` 达
--   `COACH_ESCALATE_AT`）。所以可配的只有语义/判据/语气那段 system，契约不在其中。
--
-- 幂等可重放（deploy/migrations/README.md 单文件约定）：只有 `ALTER TABLE … ADD COLUMN IF NOT EXISTS`，
--   第二遍是零 DDL、零数据变化；不给这一列写值（新列吃 `DEFAULT ''` = 跟随内置，**不覆盖**管理员可能已
--   存在的整行配置之外的东西——它本就是一格新列，默认即内置）。末尾 DO 块**只读**，打印重放证据
--   （无行 / 新列都正常 ⇒ `NOTICE`，不是 `EXCEPTION`；读侧对无行照样回落内置）。
--   baseline `docs/data/schema.sql` 一个字节都不改（冻结，有 sha256 闸）。
--   编号现查为空闲：`migrations.test.js`「迁移编号 NNNN 全局唯一」闸 + migrate.js 台账反向对账。

ALTER TABLE platform_prompts ADD COLUMN IF NOT EXISTS coach_judge_prompt text NOT NULL DEFAULT '';

-- 重放证据（只读）：打印当前行数、这一列是否仍在跟随内置，以及整表四列的跟随情况。
-- 行数 0 仍然合法（手工 `DELETE` / 部分恢复的 dump）⇒ 那是 NOTICE 不是 EXCEPTION：读侧对无行照样回落内置。
DO $$
DECLARE
  row_count bigint;
  c_default boolean;
BEGIN
  SELECT count(*) INTO row_count FROM platform_prompts;
  SELECT coach_judge_prompt = '' INTO c_default FROM platform_prompts WHERE id = 1;
  IF row_count = 0 OR c_default IS NULL THEN
    RAISE NOTICE '0059: platform_prompts 行数=%（无行 = 含 coach_judge_prompt 在内全部跟随内置提示词）', row_count;
  ELSE
    RAISE NOTICE '0059: platform_prompts 行数=%，coach_judge_prompt 跟随内置=%（生效值以 portal 读侧为准）',
      row_count, c_default;
  END IF;
END $$;
