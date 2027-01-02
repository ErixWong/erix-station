// 工作台共享常量（portal/static/index.html 内联 JS 逐字平移）。

// issue #55 A2：距底超过该值视为「离开底部」，暂停自动跟随。
export const AUTO_FOLLOW_GAP = 80;

// issue #107：会话标题长度上限——与后端 sessions.updateSession 的校验口径一致（>200 → 400）。
// 前端超长时先截断再提交（不把 400 抛给用户）；`maxlength` 输入框同样按此值限长。
export const SESSION_TITLE_MAX_LEN = 200;
