-- 0075-chat-sessions-subject.sql —— chat_sessions 主体列 expand（issue #1340 / #1324 切片 0b）
--
-- 干什么：给 `chat_sessions` 加三个**可空**列，为后续「会话归属主体」模型（#1324 切片 2）做准备：
--   · `subject_type text` —— 会话归属主体的类型（取值域留给 contract 段用 CHECK 收口）。
--   · `subject_id   text` —— 归属主体的标识（与 subject_type 成对；此处不加外键、不加 NOT NULL）。
--   · `mode         text` —— 会话模式（同样先留宽，值域交应用侧/contract 段）。
--
-- 为什么本段只加可空列、不加 NOT NULL/CHECK（都不是「好看」）：
--   ① 这是 **expand** 段：只加列、零回填、不动存量行 ⇒ 存量会话逐字不变，任何时刻都可回退。
--   ② 值域/非空约束属 **contract** 段，归 application-shelf slice 2 的 contract 迁移落地；
--      本段先加 NOT NULL 会逼着对存量行回填一个语义待定值，语义没定死之前不锁死形状。
--      列已存在即可被应用侧读写，约束后置不影响本切片交付。
--   ③ baseline `docs/data/schema.sql` 已冻结、**不回写**（改它会让所有既有部署拒绝启动，见 #977）。
--
-- 幂等（可重放）：全部 `ADD COLUMN IF NOT EXISTS`；事务边界归 migrate.js runner ⇒ 本文件不写 BEGIN/COMMIT。

-- ① subject_type：会话归属主体类型（可空；值域交 contract 段的 CHECK，本段不收）。
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS subject_type text;

-- ② subject_id：会话归属主体标识（可空；与 subject_type 成对，本段不加外键/NOT NULL）。
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS subject_id text;

-- ③ mode：会话模式（可空；值域交应用侧/contract 段，本段不写 CHECK）。
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS mode text;

-- 回滚面（contract 段前，本 expand 的可回退动作；仅描述，不自动执行）：
--   ALTER TABLE chat_sessions DROP COLUMN IF EXISTS subject_type;
--   ALTER TABLE chat_sessions DROP COLUMN IF EXISTS subject_id;
--   ALTER TABLE chat_sessions DROP COLUMN IF EXISTS mode;
