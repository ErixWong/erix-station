// 评审 #1350 finding 6：`appendMessage` / `appendEvent` 的**畸形应答**不许被读成「确认过的幂等重复」。
//
// 为什么单开一个文件：这条判据只关于 `runner/lib/store.js` 的**应答形状闸**，与 IPC 路由、
// agentd 的载荷转换都无关；塞进 `recovery-rows-adapter.test.js` 会把两种不同方向的保守解释混在
// 一处——恢复行的「缺布尔 ⇒ 读成 false」是**保守**（「没写成」），而账本写的 `false` 是**肯定性结论**
// （「对端确认这行早就在了」）。同一个 `readFlag` 服务两种语义，就是这条 finding 的根因。
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeStore } from '../lib/store.js';

const KEY = 'sess-channel-shape';

const storeWith = (respond) => makeStore(KEY, { request: async () => respond(), runId: 'run-shape' });

for (const method of ['appendMessage', 'appendEvent']) {
  const record = method === 'appendMessage'
    ? { round: 1, seq: 0, role: 'assistant', origin: 'model', message: { role: 'assistant', content: [] } }
    : { eventKey: 'cancel:t1', kind: 'cancel' };

  test(`#1350 finding 6：${method} 的显式 boolean 照常透传（true=落行 / false=确认的幂等重复）`, async () => {
    assert.equal(await storeWith(() => ({ inserted: true }))[method](KEY, record), true);
    assert.equal(await storeWith(() => ({ inserted: false }))[method](KEY, record), false);
  });

  test(`#1350 finding 6：${method} 应答缺 {inserted} ⇒ 抛 malformed（旧写法会读成「确认重复」而静默成功）`, async () => {
    await assert.rejects(
      () => storeWith(() => ({}))[method](KEY, record),
      (err) => /malformed/.test(err.message) && err.message.includes(method) && /\{inserted:boolean\}/.test(err.message),
      '错误要点名方法名与期望形状（与 `listRecoveryRows` 的「非数组 ⇒ 抛」同纪律）',
    );
    // 非 boolean 的「有值」也不算答案：真库/JSON 里没有「字符串 true」这种布尔。
    for (const value of [undefined, null, 'true', 1, 0, 'false']) {
      await assert.rejects(
        () => storeWith(() => ({ inserted: value }))[method](KEY, record),
        /malformed/, `${method} 应答带 ${JSON.stringify(value)} 必须报 malformed，实得值不可当幂等确认`,
      );
    }
    // 应答压根不是对象（传输层给出 null / 字符串）同样 fail-closed。
    for (const value of [null, 'ok', 42]) {
      await assert.rejects(() => storeWith(() => value)[method](KEY, record), /malformed/);
    }
  });
}

test('#1350 finding 6：恢复行那一侧的保守解释没被顺手改掉（`{added}` 缺字段仍读成 false）', async () => {
  // 反向对照：同一件 `readFlag` 的既有语义**不许**跟着收紧——对恢复行「没写成」才是保守方向，
  // 把它也改成抛会让 #500 的既有判据漂（那里要的是「没加成功」，不是「读不到」）。
  const store = storeWith(() => ({}));
  assert.equal(await store.appendRecoveryRow(KEY, { dedupKey: 'k1' }), false);
  assert.equal(await store.clearRecoveryRows(KEY), false);
  // 而读面照旧 fail-closed（两个方向的界线就是这条）。
  await assert.rejects(() => storeWith(() => ({})).listRecoveryRows(KEY), /malformed|unreadable/);
});
