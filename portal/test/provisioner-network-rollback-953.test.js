// #953 测试：ensureFdeNetwork 建网络失败必须回滚 + 结构化错误 + 调用方审计
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ensureFdeNetwork,
  reconcileOnce,
} from '../src/provisioner.js';

const USER_SPACE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'station-953-users-'));
test.after(() => fs.rmSync(USER_SPACE_ROOT, { recursive: true, force: true }));

const SELF_UID = process.getuid?.() ?? 1000;
const SELF_GID = process.getgid?.() ?? 1000;

// ---------------------------------------------------------------------------
// 格A：createNetwork 403 → removeNetwork 被调一次 + 错误结构化
// ---------------------------------------------------------------------------
test('#953-A: createNetwork 403 → removeNetwork 被调用一次 + 结构化错误', async () => {
  const removeCalls = [];
  const docker = {
    async inspectNetwork() { return { status: 404, data: null }; },
    async createNetwork() { return { status: 403, data: { message: 'invalid pool range' } }; },
    async removeNetwork(name) { removeCalls.push(name); return { status: 204 }; },
  };
  let err;
  try {
    await ensureFdeNetwork(docker, { name: 'fde-alice', subnet: '10.200.94.0/29', gateway: '10.200.94.1', fdeName: 'alice' });
  } catch (e) { err = e; }

  // (a) removeNetwork 被调一次，参数为网络名
  assert.deepEqual(removeCalls, ['fde-alice'], 'removeNetwork 必须被调用一次，参数是网络名');

  // (b) 结构化字段
  assert.equal(err.code, 'network_create_failed');
  assert.equal(err.status, 403);
  assert.ok(err.docker_message.includes('invalid pool'), 'docker_message 必须含 invalid pool');

  // (c) 原字符串 message 仍可读
  assert.ok(err.message.includes('create network fde-alice failed: HTTP 403'), '原 message 保持可读');
});

// ---------------------------------------------------------------------------
// 格B（反向格）：createNetwork 201 → 不许 removeNetwork + created === true
// ---------------------------------------------------------------------------
test('#953-B: createNetwork 201 → removeNetwork 不得被调用 + created === true', async () => {
  const removeCalls = [];
  const docker = {
    async inspectNetwork() { return { status: 404, data: null }; },
    async createNetwork() { return { status: 201, data: { Id: 'nid1' } }; },
    async removeNetwork(name) { removeCalls.push(name); return { status: 204 }; },
  };
  const result = await ensureFdeNetwork(docker, { name: 'fde-alice', subnet: '10.200.1.0/29', gateway: '10.200.1.1', fdeName: 'alice' });

  assert.equal(result.created, true);
  assert.deepEqual(removeCalls, [], '成功时不得调用 removeNetwork');
});

// ---------------------------------------------------------------------------
// 格C：removeNetwork 自己抛错 → 原始错误仍要抛出
// ---------------------------------------------------------------------------
test('#953-C: removeNetwork 抛错 → 原始 network_create_failed 错误仍抛出', async () => {
  const docker = {
    async inspectNetwork() { return { status: 404, data: null }; },
    async createNetwork() { return { status: 403, data: { message: 'invalid pool' } }; },
    async removeNetwork() { throw new Error('docker daemon 500'); },
  };
  let err;
  try {
    await ensureFdeNetwork(docker, { name: 'fde-alice', subnet: '10.200.94.0/29', gateway: '10.200.94.1', fdeName: 'alice' });
  } catch (e) { err = e; }

  assert.equal(err.code, 'network_create_failed', '清理失败不得盖掉原始错误');
  assert.equal(err.status, 403);
  assert.ok(err.docker_message.includes('invalid pool'));
});

// ---------------------------------------------------------------------------
// 格D：调用方（reconcileOnce）建网络失败时写审计
// ---------------------------------------------------------------------------
test('#953-D: reconcileOnce 建网络失败 → 写审计 fde.network_create_failed', async () => {
  const auditEntries = [];
  const pool = {
    async query(sql, params = []) {
      if (sql.includes('FROM users u') && sql.includes('JOIN fde_networks n')) {
        return { rows: [{ user_id: 'u1', fde_name: 'alice', subnet: '10.200.94.0/29', gateway: '10.200.94.1', network_name: 'fde-alice', container_id: null, container_name: 'fde-alice', container_status: null, runner_token_hash: null }] };
      }
      if (sql.includes('SELECT 1 FROM fde_networks WHERE fde_id')) {
        return { rows: [{ '?column?': 1 }] };
      }
      if (sql.includes('INSERT INTO audit_log') && sql.includes('fde.network_create_failed')) {
        auditEntries.push({ action: 'fde.network_create_failed', target: params[0], details: JSON.parse(params[1]) });
        return { rows: [] };
      }
      return { rows: [] };
    },
    async connect() { return { query: (sql, params) => pool.query(sql, params), release() {} }; },
    async end() {},
  };

  const docker = {
    async inspectNetwork() { return { status: 404, data: null }; },
    async createNetwork() { return { status: 403, data: { message: 'invalid pool' } }; },
    async removeNetwork() { return { status: 204 }; },
    async listContainers() { return { status: 200, data: [] }; },
    async listNetworks() { return { status: 200, data: [] }; },
  };

  const config = {
    userSpaceRoot: USER_SPACE_ROOT,
    userSpaceRootHost: '/tmp/erix-users-test',
    fdeUid: SELF_UID,
    fdeGid: SELF_GID,
    fdeImage: 'traefik/whoami',
    fdeCmd: ['-port', '4000'],
    fdeMemoryLimit: '512m',
    baseDomain: 'localhost',
    llmHost: 'llm.localhost',
  };
  const log = { log() {}, warn() {}, error() {} };

  await reconcileOnce(pool, config, { docker, log });

  // 审计必须被写入
  assert.equal(auditEntries.length, 1, '必须写一条 fde.network_create_failed 审计');
  const entry = auditEntries[0];
  assert.equal(entry.action, 'fde.network_create_failed');
  assert.equal(entry.target, 'fde:alice');
  assert.equal(entry.details.fde, 'alice');
  assert.equal(entry.details.network, 'fde-alice');
  assert.equal(entry.details.subnet, '10.200.94.0/29');
  assert.equal(entry.details.status, 403);
  assert.ok(entry.details.docker_message.includes('invalid pool'));
});
