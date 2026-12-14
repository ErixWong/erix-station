-- 0058-users-locale-required.sql —— 取消「跟随浏览器」：账号必须选一个语言（工单 261214-21）
--
-- 背景（用户 2026-12-14 拍板）：`users.locale` 同时决定**界面语言**与 **agent 的回复语言**
-- （`RUN_LOCALE` → `replyLocaleSection()` 在 system 末尾强制）。NULL 那一档在界面上叫
-- 「跟随浏览器」，但**跑 run 的时候没有浏览器**：它落到 agent 侧的真实语义是「没有任何语言指令」，
-- 于是模型在「一句英文平台文档」和「一句按用户消息语言来」之间自己权衡，中文提问拿到英文回复。
--
-- 本迁移做两件事：
--   ① 存量 NULL 落成平台默认 `zh-CN`（`portal/src/locale.js` 的 `DEFAULT_LOCALE`，HTTP 协商也用这个值）；
--   ② 列改成 `NOT NULL DEFAULT 'zh-CN'` ⇒ 从此「没设过」这个状态在库里不存在。
--
-- ⚠ 行为变更（已写进 PR 正文）：存量 NULL 账号的界面会变成中文（一次点击可切英文）。
-- 幂等：`UPDATE ... WHERE locale IS NULL` 重放零行；`SET NOT NULL` 在已 NOT NULL 时是 no-op。

UPDATE users SET locale = 'zh-CN' WHERE locale IS NULL;

ALTER TABLE users ALTER COLUMN locale SET DEFAULT 'zh-CN';
ALTER TABLE users ALTER COLUMN locale SET NOT NULL;
