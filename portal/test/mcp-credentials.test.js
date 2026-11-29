// #946 阶段 3a —— 平台凭据管理面（`portal/src/mcp-credentials.js`）的判据。
//
// 隔离约定（docs/testing.md §2.1）：一律注入临时凭据目录（真 fs）或假 fs，绝不碰真实 平台凭据目录（解析顺序见 `resolveCredsDir`）。
//   判据①  PUT 写入后文件存在、mode=600、内容是值；GET 只回 `set:true` 不含值。
//   判据②  DELETE 后文件不存在；GET 回 `set:false`。
//   判据③  slug='../../etc/passwd' / slot='a/b' ⇒ 400，且**零写盘**（假 fs 断言无任何 mutating 调用）。
//   判据④  审计 `details` 里不含值（`JSON.stringify(details)` 不含哨兵值）。
//   判据⑤  变异：删掉 slug/slot 正则 ⇒ 判据③红（见工单「变异自证」，本文件不常驻这条）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  putPlatformCredential, deletePlatformCredential, listPlatformCredentials,
  McpCredentialError, CREDS_NAME_RE, VALUE_MAX,
} from '../src/mcp-credentials.js';

// ---- 假 pool：只喂 GET 需要的两条查询（platform+published 的 mcp 条目 / 每条目槽位声明）。 ----
function fakePool({ items = [], params = [] } = {}) {
  return {
    async query(sql, bind) {
      const s = String(sql).replace(/\s+/g, ' ');
      if (s.includes('FROM capability_items')) return { rows: items };
      if (s.includes('FROM capability_params')) return { rows: params.filter((p) => p.item_id === bind[0]) };
      throw new Error(`fakePool 不认识 SQL：${s}`);
    },
  };
}

// ---- 记调用的假 fs：任何 mutating 方法都被记下来（判据③ 断言「零写盘」）。 ----
function recordingFs({ exists = false } = {}) {
  const calls = [];
  return {
    calls,
    mutations: () => calls.filter((c) => ['mkdirSync', 'writeFileSync', 'chmodSync', 'renameSync', 'unlinkSync'].includes(c[0])),
    mkdirSync: (...a) => { calls.push(['mkdirSync', a[0]]); },
    writeFileSync: (...a) => { calls.push(['writeFileSync', a[0]]); },
    chmodSync: (...a) => { calls.push(['chmodSync', a[0]]); },
    renameSync: (...a) => { calls.push(['renameSync', a[0], a[1]]); },
    unlinkSync: (...a) => { calls.push(['unlinkSync', a[0]]); },
    existsSync: () => exists,
  };
}

const _tmpDirs = new Set();
process.on('exit', () => { for (const d of _tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* noop */ } } });
function tmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-creds-test-'));
  _tmpDirs.add(dir);
  return dir;
}

const collectAudit = () => { const seen = []; return { seen, audit: async (a) => { seen.push(a); } }; };

// ---------------------------------------------------------------------------
// 判据① + 判据④：PUT 写入（600/内容/原子），GET 只回 set，审计不含值
// ---------------------------------------------------------------------------
test('判据① PUT 写入文件（mode 600、内容是值），GET 只回 set:true 且响应不含值', async () => {
  const dir = tmpDir();
  const audits = collectAudit();
  const value = 'p@ssw0rd-SENTINEL-value-9F3C';
  const put = await putPlatformCredential({
    slug: 'github', slot: 'AUTHORIZATION', value, credsDir: dir, actorId: 'u1', audit: audits.audit,
  });
  assert.deepEqual(put, { ok: true, set: true }, 'PUT 回包只有 ok/set，不含值');

  const file = path.join(dir, 'github.AUTHORIZATION');
  assert.ok(fs.existsSync(file), '文件应存在');
  assert.equal(fs.readFileSync(file, 'utf8'), value, '内容就是值');
  // eslint-disable-next-line no-bitwise
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'mode 必须是 600');
  // 目录本身 700（首建）
  // eslint-disable-next-line no-bitwise
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700, '凭据目录 mode 应为 700');

  // GET：只回 set，不回值。
  const pool = fakePool({
    items: [{ id: 'i1', slug: 'github' }],
    params: [{ item_id: 'i1', name: 'AUTHORIZATION', required: true }],
  });
  const listed = await listPlatformCredentials({ pool, credsDir: dir });
  assert.deepEqual(listed, { items: [{ slug: 'github', slots: [{ name: 'AUTHORIZATION', required: true, set: true }] }] });
  assert.ok(!JSON.stringify(listed).includes(value), 'GET 响应绝不含凭据值');

  // 判据④：审计 details 不含值。
  assert.equal(audits.seen[0].action, 'admin.mcp_credential_rotated');
  assert.equal(audits.seen[0].target, 'capability:github');
  assert.equal(audits.seen[0].details.set, true);
  assert.ok(!JSON.stringify(audits.seen[0].details).includes(value), '审计 details 绝不含哨兵值');
});

// ---------------------------------------------------------------------------
// 判据②：DELETE 后文件不存在、GET 回 set:false
// ---------------------------------------------------------------------------
test('判据② DELETE 后文件不存在，GET 回 set:false（删不存在的也成功）', async () => {
  const dir = tmpDir();
  await putPlatformCredential({ slug: 'srch', slot: 'TOKEN', value: 'v-1', credsDir: dir, audit: async () => {} });
  const file = path.join(dir, 'srch.TOKEN');
  assert.ok(fs.existsSync(file), '前置：文件已写入');

  const del = await deletePlatformCredential({ slug: 'srch', slot: 'TOKEN', credsDir: dir, actorId: 'u1', audit: async (a) => {} });
  assert.deepEqual(del, { ok: true, set: false });
  assert.ok(!fs.existsSync(file), 'DELETE 后文件应不存在');

  // GET：该槽 set:false。
  const pool = fakePool({
    items: [{ id: 'i2', slug: 'srch' }],
    params: [{ item_id: 'i2', name: 'TOKEN', required: false }],
  });
  const listed = await listPlatformCredentials({ pool, credsDir: dir });
  assert.equal(listed.items[0].slots[0].set, false, 'GET 应回 set:false');

  // 幂等：再删一次不报错。
  const again = await deletePlatformCredential({ slug: 'srch', slot: 'TOKEN', credsDir: dir, audit: async () => {} });
  assert.deepEqual(again, { ok: true, set: false }, '删不存在的文件也算成功');
});

test('判据② 审计 revoked 记 set:false 且不含值', async () => {
  const dir = tmpDir();
  await putPlatformCredential({ slug: 'srch', slot: 'TOKEN', value: 'SECRET-XYZ-123', credsDir: dir, audit: async () => {} });
  const audits = collectAudit();
  await deletePlatformCredential({ slug: 'srch', slot: 'TOKEN', credsDir: dir, actorId: 'u1', audit: audits.audit });
  assert.equal(audits.seen[0].action, 'admin.mcp_credential_revoked');
  assert.equal(audits.seen[0].target, 'capability:srch');
  assert.deepEqual(audits.seen[0].details, { slot: 'TOKEN', set: false });
});

// ---------------------------------------------------------------------------
// 判据③：路径穿越 ⇒ 400 且零写盘（用注入的假 fs 断言无任何 mutating 调用）
// ---------------------------------------------------------------------------
test('判据③ slug=../../etc/passwd ⇒ 400 且零写盘', async () => {
  const ffs = recordingFs();
  const audits = collectAudit();
  let err;
  try {
    await putPlatformCredential({
      slug: '../../etc/passwd', slot: 'TOKEN', value: 'x', credsDir: '/creds', fsImpl: ffs, audit: audits.audit,
    });
  } catch (e) { err = e; }
  assert.ok(err instanceof McpCredentialError, `应抛 McpCredentialError，实际 ${err?.name}: ${err?.message}`);
  assert.equal(err.httpStatus, 400);
  assert.equal(err.details.field, 'slug');
  assert.equal(ffs.mutations().length, 0, `非法 slug 不允许任何写盘，实际：${JSON.stringify(ffs.calls)}`);
  assert.equal(audits.seen.length, 0, '被拒 ⇒ 不写审计');
});

test('判据③ slot=a/b ⇒ 400 且零写盘', async () => {
  const ffs = recordingFs();
  let err;
  try {
    await putPlatformCredential({ slug: 'ok', slot: 'a/b', value: 'x', credsDir: '/creds', fsImpl: ffs, audit: async () => {} });
  } catch (e) { err = e; }
  assert.ok(err instanceof McpCredentialError, 'slot 含 / 应被拒');
  assert.equal(err.httpStatus, 400);
  assert.equal(err.details.field, 'slot');
  assert.equal(ffs.mutations().length, 0, '非法 slot 不允许任何写盘');
});

test('判据③ DELETE 也拦穿越（slot=..  ⇒ 400 且零 unlink）', async () => {
  const ffs = recordingFs();
  let err;
  try {
    await deletePlatformCredential({ slug: 'ok', slot: '..', credsDir: '/creds', fsImpl: ffs, audit: async () => {} });
  } catch (e) { err = e; }
  assert.ok(err instanceof McpCredentialError, '.. 不是合法 slot（防穿越）');
  assert.equal(err.httpStatus, 400);
  assert.equal(ffs.mutations().length, 0, '被拒 ⇒ 不应 unlink');
});

// ---------------------------------------------------------------------------
// value 形态：非字符串 / 空 / 超长 ⇒ 400（且零写盘）
// ---------------------------------------------------------------------------
test('value 空串 / 超长 / 非字符串 ⇒ 400（先于写盘）', async () => {
  for (const bad of ['', 'x'.repeat(VALUE_MAX + 1), 42, null, undefined]) {
    const ffs = recordingFs();
    let err;
    try {
      await putPlatformCredential({ slug: 'ok', slot: 'T', value: bad, credsDir: '/creds', fsImpl: ffs, audit: async () => {} });
    } catch (e) { err = e; }
    assert.ok(err instanceof McpCredentialError, `value=${JSON.stringify(bad)} 应被拒`);
    assert.equal(err.details.field, 'value', `value=${JSON.stringify(bad)} 的 field 应为 value`);
    assert.equal(ffs.mutations().length, 0, 'value 非法 ⇒ 零写盘');
  }
});

// ---------------------------------------------------------------------------
// 原子写：不留临时文件
// ---------------------------------------------------------------------------
test('PUT 原子写：目录里只剩目标文件，无残留临时文件', async () => {
  const dir = tmpDir();
  await putPlatformCredential({ slug: 'atomic', slot: 'T', value: 'v', credsDir: dir, audit: async () => {} });
  await putPlatformCredential({ slug: 'atomic', slot: 'T', value: 'v2', credsDir: dir, audit: async () => {} }); // 覆盖
  const files = fs.readdirSync(dir);
  assert.deepEqual(files, ['atomic.T'], `目录里只应有目标文件，实际：${files.join(',')}`);
  assert.equal(fs.readFileSync(path.join(dir, 'atomic.T'), 'utf8'), 'v2');
});

// 正则形状本身：合法名过，含 / 、含空格、空、超长拒（注意 `..` 字面上能过正则，靠组合校验拒）。
test('CREDS_NAME_RE 形状：合法名过，含 /、空格、空、超长拒', () => {
  for (const ok of ['github', 'my.srv-2_x', 'A', 'a'.repeat(64), '..', '.', '.x']) assert.ok(CREDS_NAME_RE.test(ok), `${ok} 应过正则`);
  for (const no of ['', 'a/b', 'a\\b', 'x'.repeat(65), 'a b', './x']) assert.ok(!CREDS_NAME_RE.test(no), `${no} 应被正则拒`);
});

// 组合校验：`..` 与 `.` 虽过正则，但 PUT/DELETE 仍拒（防 `credFilePath` 拼成 `..`）。
test('组合校验拒 slug/slot = . 与 ..（正则能过但写盘前拒、零写盘）', async () => {
  for (const bad of ['..', '.']) {
    for (const key of ['slug', 'slot']) {
      const ffs = recordingFs();
      const arg = { value: 'x', credsDir: '/creds', fsImpl: ffs, audit: async () => {} };
      arg[key] = bad; arg[key === 'slug' ? 'slot' : 'slug'] = 'ok';
      let err;
      try { await putPlatformCredential(arg); } catch (e) { err = e; }
      assert.ok(err instanceof McpCredentialError, `put ${key}=${bad} 应被拒`);
      assert.equal(err.httpStatus, 400);
      assert.equal(err.details.field, key);
      assert.equal(ffs.mutations().length, 0, '零写盘');
    }
  }
});
