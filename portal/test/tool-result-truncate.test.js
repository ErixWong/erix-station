// 共享工具结果截断 helper 单测（issue #1359 切片 2，agent-api §6.4）。
// 纯函数、无 DB / 网络，`node --test portal/test/*.test.js` 可直接跑。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  truncateToolResultText, clipToolResultPayload,
  TOOL_RESULT_HEAD_BYTES, TOOL_RESULT_TAIL_BYTES, TOOL_RESULT_MAX_BYTES,
} from '../shared/tool-result-truncate.js';

test('常量口径：头 12KiB + 尾 8KiB = 总量 20KiB（1024 计）', () => {
  assert.equal(TOOL_RESULT_HEAD_BYTES, 12288);
  assert.equal(TOOL_RESULT_TAIL_BYTES, 8192);
  assert.equal(TOOL_RESULT_MAX_BYTES, 20480);
});

test('未超限原样返回、不裁剪', () => {
  const short = 'hello';
  const r = truncateToolResultText(short);
  assert.equal(r.truncated, false);
  assert.equal(r.text, short);
  assert.equal(r.originalBytes, 5);
});

test('恰好等于总预算（20480 字节）不裁剪', () => {
  const s = 'a'.repeat(TOOL_RESULT_MAX_BYTES);
  const r = truncateToolResultText(s);
  assert.equal(r.truncated, false);
  assert.equal(Buffer.byteLength(r.text, 'utf8'), TOOL_RESULT_MAX_BYTES);
});

test('超一个字节即裁剪：保留内容严格 ≤ 头+尾，头尾之间插省略标记', () => {
  const s = 'a'.repeat(TOOL_RESULT_MAX_BYTES + 1);
  const r = truncateToolResultText(s);
  assert.equal(r.truncated, true);
  assert.ok(r.keptBytes <= TOOL_RESULT_MAX_BYTES, `keptBytes=${r.keptBytes}`);
  // 保留内容 = 头 12288 + 尾 8192（纯 ASCII，切点天然落字节边界）
  assert.equal(r.keptBytes, TOOL_RESULT_MAX_BYTES);
  assert.match(r.text, /\[truncated: \d+ bytes elided\]/);
  assert.ok(r.text.startsWith('a'.repeat(100)));
  assert.ok(r.text.endsWith('a'.repeat(100)));
});

test('头 12KiB 与尾 8KiB 精确对应原文的头部与尾部字节', () => {
  // 纯 ASCII（单字节），切点天然落字节边界，可逐字节反查头尾来自正确区间。
  const bytes = Buffer.alloc(TOOL_RESULT_MAX_BYTES + 5000);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i % 26) + 97; // a..z
  const s = bytes.toString('ascii');
  const r = truncateToolResultText(s, { headBytes: 128, tailBytes: 64 });
  assert.equal(r.keptBytes, 128 + 64);
  const head = s.slice(0, 128);
  const tail = s.slice(s.length - 64);
  const parts = r.text.split(/\n\n…\[truncated: \d+ bytes elided\]…\n\n/);
  assert.equal(parts.length, 2, '标记必须把文本切成头尾两段');
  assert.equal(parts[0], head);
  assert.equal(parts[1], tail);
});

test('UTF-8 多字节：切点绝不劈开字符（头尾均落字符首字节边界，无 U+FFFD）', () => {
  // 每个字符 3 字节（CJK），令总字节超预算且切点必落在多字节序列中部。
  const s = '字'.repeat(9000); // 27000 字节 > 20480
  const r = truncateToolResultText(s);
  assert.equal(r.truncated, true);
  assert.ok(!r.text.includes('\uFFFD'), '不得出现替换字符');
  assert.ok(r.keptBytes <= TOOL_RESULT_MAX_BYTES);
  // 头尾都应是完整「字」的整数倍（3 字节/字），即 keptBytes % 3 === 0。
  assert.equal(r.keptBytes % 3, 0);
  // 逐字符回验：去标记后每个残留字符仍是合法的「字」。
  const body = r.text.replace(/\n\n…\[truncated: \d+ bytes elided\]…\n\n/, '');
  assert.match(body, /^字*$/u);
});

test('UTF-8 尾边界：4 字节 emoji 跨越尾部起点也不劈开', () => {
  const filler = 'x'.repeat(TOOL_RESULT_HEAD_BYTES); // ASCII 头恰等于头预算
  const emoji = '😀'.repeat(3000);                    // 每枚 4 字节，尾段（>8192 B ⇒ 尾起点落在 emoji 区）
  const s = filler + emoji;
  const r = truncateToolResultText(s);
  assert.equal(r.truncated, true);
  assert.ok(!r.text.includes('\uFFFD'));
  // 尾段残留必须是完整 emoji（4 字节/枚）：按标记切成头尾两段后逐字符回验。
  const parts = r.text.split(/\n\n…\[truncated: \d+ bytes elided\]…\n\n/);
  assert.equal(parts.length, 2);
  assert.match(parts[0], /^x*$/u);   // 头段全是 ASCII 填充
  assert.match(parts[1], /^😀*$/u);  // 尾段全是完整 emoji，无半个
});

test('null / undefined / 空串 → 空文本、不裁剪', () => {
  for (const v of [null, undefined, '']) {
    const r = truncateToolResultText(v);
    assert.equal(r.text, '');
    assert.equal(r.truncated, false);
  }
});

// ── 载荷规范化 clipToolResultPayload ────────────────────────────────────────────
test('clipToolResultPayload：短字符串原样、结构保留', () => {
  const r = clipToolResultPayload(true, 'ok output');
  assert.equal(r.value, 'ok output');
  assert.equal(r.truncated, false);
});

test('clipToolResultPayload：小对象保留结构（不降级为字符串）', () => {
  const obj = { a: 1, b: [1, 2, 3] };
  const r = clipToolResultPayload(true, obj);
  assert.deepEqual(r.value, obj);
  assert.equal(r.truncated, false);
});

test('clipToolResultPayload：大字符串被裁、大对象序列化后降级为文本', () => {
  const bigStr = 'z'.repeat(TOOL_RESULT_MAX_BYTES + 100);
  const rs = clipToolResultPayload(true, bigStr);
  assert.equal(rs.truncated, true);
  assert.equal(typeof rs.value, 'string');

  const bigObj = { data: 'q'.repeat(TOOL_RESULT_MAX_BYTES + 100) };
  const ro = clipToolResultPayload(false, bigObj);
  assert.equal(ro.truncated, true);
  assert.equal(typeof ro.value, 'string'); // 超限降级为裁剪文本
});

test('clipToolResultPayload：null 载荷 → null', () => {
  assert.deepEqual(clipToolResultPayload(true, null), { value: null, truncated: false });
  assert.deepEqual(clipToolResultPayload(false, undefined), { value: null, truncated: false });
});
