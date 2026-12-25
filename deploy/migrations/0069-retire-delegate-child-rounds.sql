-- 0069-retire-delegate-child-rounds.sql —— 退役 delegate 子 run 轮数限制（issue #1280）
--
-- 语义：
--   * `delegate.child_rounds`（子 run 轮数预算）这一格整体退役：portal 注册表 / provisioner 注入 /
--     FDE env 白名单 / compose / baseline 都已删除，runner 侧改用宿主 `AbortSignal.timeout` 时间闸，
--     子 run 唯一硬闸是 `delegate.child_timeout_ms`。子 run 现在传一个足够大的轮数哨兵给引擎。
--   * `delegate.max` / `delegate.child_timeout_ms` 两格不受影响（值域原样）。
--
-- 数据处置：`DELETE FROM runtime_settings WHERE key = 'delegate.child_rounds'` 清掉这一格的历史设置行。
--   该行此后没有任何消费者（portal 不再注册、provisioner 不再注入）；留着只会让「库里有、代码不认」
--   成为一份没人读的旋钮账。
--
-- 回滚：**不可逆**（行删除即丢运维对该格的手工设置）；回滚 = 从备份恢复，或重新在管理台设一次
--   （但代码已不读它，恢复行也只是惰性账）。
--
-- 幂等：`DELETE ... WHERE key = 'delegate.child_rounds'` 第二遍是零变更；不改 schema.sql 基线（只动数据）。

DELETE FROM runtime_settings WHERE key = 'delegate.child_rounds';
