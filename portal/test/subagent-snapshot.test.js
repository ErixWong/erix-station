// T12：子 run 快照的纯函数判据（确定性：同输入同输出，无本机路径/坐标/时钟）。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SUBAGENT_SNAPSHOT_SOURCE,
  subagentSnapshotDedupKey,
  formatSnapshotDuration,
  renderSubagentSnapshot,
  LIVE_SUBAGENT_RUN_STATUSES,
} from '../src/subagent-snapshot.js';

test('SUBAGENT_SNAPSHOT_SOURCE 字面值', () => {
  assert.equal(SUBAGENT_SNAPSHOT_SOURCE, 'subagent-snapshot');
});

test('subagentSnapshotDedupKey：:host: 命名空间字面形状', () => {
  assert.equal(
    subagentSnapshotDedupKey('sess-1', 'run-9'),
    'sess-1:host:subagent-snapshot:run-9',
  );
  // 变异判据：命名空间必须是 :host:（resume-manager 据此判宿主行），漏了会落进引擎命名空间。
  assert.ok(subagentSnapshotDedupKey('s', 'r').includes(':host:subagent-snapshot:'));
});

test('formatSnapshotDuration：三档确定性格式', () => {
  assert.equal(formatSnapshotDuration(0), '0s');
  assert.equal(formatSnapshotDuration(45_000), '45s');      // <60s ⇒ Ns
  assert.equal(formatSnapshotDuration(59_999), '59s');       // 60s 边界下沿
  assert.equal(formatSnapshotDuration(60_000), '1m 0s');     // 进分钟档
  assert.equal(formatSnapshotDuration(90_000), '1m 30s');
  assert.equal(formatSnapshotDuration(3_599_000), '59m 59s'); // <3600s 上沿
  assert.equal(formatSnapshotDuration(3_600_000), '1h 0m');   // 进小时档
  assert.equal(formatSnapshotDuration(3_720_000), '1h 2m');
  // 负数 / NaN / 非有限 ⇒ 视作 0，不编造负数或 NaN 文本
  assert.equal(formatSnapshotDuration(-5_000), '0s');
  assert.equal(formatSnapshotDuration(Number.NaN), '0s');
  assert.equal(formatSnapshotDuration(Number.POSITIVE_INFINITY), '0s');
});

test('renderSubagentSnapshot：空 children ⇒ 空串（零噪声，不写行）', () => {
  assert.equal(renderSubagentSnapshot({ children: [], now: Date.now() }), '');
  assert.equal(renderSubagentSnapshot({ now: Date.now() }), '');
  assert.equal(renderSubagentSnapshot(), '');
});

test('renderSubagentSnapshot：1 个子含数量/run id/时长/delegate list', () => {
  const now = Date.parse('2026-01-01T00:05:00.000Z');
  const text = renderSubagentSnapshot({
    children: [{ child_run_id: 'child-A', since: Date.parse('2026-01-01T00:00:00.000Z') }],
    now,
  });
  assert.match(text, /1 个在跑的子 run/, '含数量');
  assert.match(text, /child-A/, '含子 run id');
  assert.match(text, /已运行 5m 0s/, '含已运行时长');
  assert.match(text, /delegate list/, '指路实时状态查询');
  assert.match(text, /启动时刻/, '明说取自 run 启动时刻');
  assert.match(text, /可能已变化/, '明说之后可能变化');
});

test('renderSubagentSnapshot：2 个子各列一行、数量正确', () => {
  const now = Date.parse('2026-01-01T00:10:00.000Z');
  const text = renderSubagentSnapshot({
    children: [
      { child_run_id: 'child-A', since: '2026-01-01T00:05:00.000Z' }, // 5m
      { child_run_id: 'child-B', since: '2026-01-01T00:09:20.000Z' }, // 40s
    ],
    now,
  });
  assert.match(text, /2 个在跑的子 run/);
  assert.match(text, /- 子 run child-A：已运行 5m 0s/);
  assert.match(text, /- 子 run child-B：已运行 40s/);
  // 每个子各占一行
  assert.equal((text.match(/- 子 run /g) ?? []).length, 2);
});

test('renderSubagentSnapshot：确定性（同输入两次逐字相同），且无本机绝对路径', () => {
  const now = Date.parse('2026-01-01T00:10:00.000Z');
  const input = { children: [{ child_run_id: 'child-A', since: '2026-01-01T00:00:00.000Z' }], now };
  assert.equal(renderSubagentSnapshot(input), renderSubagentSnapshot(input));
  assert.ok(!/\/home\/|\/Users\/|[A-Z]:\\/.test(renderSubagentSnapshot(input)), '不含本机绝对路径');
});

test('LIVE_SUBAGENT_RUN_STATUSES：与 coach-loop 活跃子谓词同值（源码锁）', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const coachSrc = fs.readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'coach-loop.js'), 'utf8');
  // coach-loop 的 has_active_child_run 用的状态集必须与本模块常量同值，否则两处会漂。
  assert.match(coachSrc, /cr\.status IN \('queued','running','cancelling'\)/);
  assert.deepEqual([...LIVE_SUBAGENT_RUN_STATUSES].sort(), ['cancelling', 'queued', 'running'].sort());
});
