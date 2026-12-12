// 单测：routes.js（来源规则派生 /29 与 /28、revision head 过滤 + tombstone 丢弃、显式 router+service、
//       issue #117 LLM 段发布：per-FDE key 注入、单一 LiteLLM service、权限 600）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parse as parseYaml } from 'yaml';
import os from 'node:os';
import path from 'node:path';
import {
  deriveSourceRanges,
  filterCurrentHead,
  generateTraefikConfig,
  generateLlmTraefikConfig,
  LLM_EMPTY_CONFIG,
  validateTraefikConfig,
  validateLlmTraefikConfig,
  rebuildRoutes,
  startRoutesLoop,
  FULL_REBUILD_AGGREGATE_ID,
} from '../src/routes.js';

test('deriveSourceRanges：从 fde_networks 精确 subnet 派生（/29 与 /28），禁止 /16 池', () => {
  const ranges = deriveSourceRanges([
    { subnet: '10.200.1.0/29' },
    { subnet: '10.201.7.0/28' },
  ]);
  assert.deepEqual(ranges, ['10.200.1.0/29', '10.201.7.0/28']);
  // 池范围 ≠ 放行范围：不得出现 /16 聚合。
  assert.ok(!ranges.some((r) => r.endsWith('/16')));
});

test('internal router：priority > portal（200 > 100）+ PathPrefix + ipAllowList 精确 subnet', () => {
  const text = generateTraefikConfig({
    portalHost: 'station.localhost',
    portalBackendUrl: 'http://127.0.0.1:18080',
    entryPoint: 'web',
    allocations: [],
    sourceRanges: ['10.200.1.0/29', '10.201.7.0/28'],
    // #450：管理台入口（allowlist 留空 ⇒ 三条管理台路由**不带 middlewares 行**，快照同步）
    adminHost: 'admin.localhost',
    adminEntryPoint: 'adminsecure',
    adminIpAllowlist: [],
  });
  // 不设额外 Host 时，完整 routes.yml 保持字节快照（#450 之后：含管理台三路由 + 两条 deny）。
  assert.equal(text, [
    'http:',
    '  routers:',
    '    portal:',
    '      entryPoints: [web]',
    '      rule: "Host(`station.localhost`)"',
    '      priority: 100',
    '      service: portal',
    '    internal:',
    '      entryPoints: [web]',
    '      rule: "Host(`station.localhost`) && PathPrefix(`/api/internal`)"',
    '      priority: 200',
    '      middlewares: [internal-allow]',
    '      service: portal',
    '    admin-api:',
    '      entryPoints: [adminsecure]',
    '      rule: "Host(`admin.localhost`) && PathPrefix(`/api/admin`)"',
    '      priority: 200',
    '      service: portal',
    '      tls: {}',
    '    admin-auth:',
    '      entryPoints: [adminsecure]',
    '      rule: "Host(`admin.localhost`) && (PathPrefix(`/api/auth`) || PathPrefix(`/api/me`) || PathPrefix(`/api/site`))"',
    '      priority: 200',
    '      service: portal',
    '      tls: {}',
    '    admin-spa:',
    '      entryPoints: [adminsecure]',
    '      rule: "Host(`admin.localhost`)"',
    '      priority: 100',
    '      service: portal',
    '      tls: {}',
    '    admin-deny-user:',
    '      entryPoints: [web]',
    '      rule: "Host(`station.localhost`) && PathPrefix(`/api/admin`)"',
    '      priority: 300',
    '      middlewares: [admin-deny]',
    '      service: noop@internal',
    '    admin-deny-api:',
    '      entryPoints: [adminsecure]',
    '      rule: "Host(`admin.localhost`) && PathPrefix(`/api`) && !PathPrefix(`/api/admin`) && !PathPrefix(`/api/auth`) && !PathPrefix(`/api/me`) && !PathPrefix(`/api/site`)"',
    '      priority: 300',
    '      middlewares: [admin-deny]',
    '      service: noop@internal',
    '      tls: {}',
    '  middlewares:',
    '    fde-auth:',
    '      forwardAuth:',
    '        address: "http://127.0.0.1:18080/api/forward-auth"',
    '        trustForwardHeader: false',
    '        authRequestHeaders: [X-Forwarded-Host, X-Forwarded-Uri, X-Forwarded-Method, X-Forwarded-Proto, Cookie, Origin, Access-Control-Request-Method, Accept-Language]',
    '        authResponseHeaders: [X-Auth-User]',
    '    strip-cookie:',
    '      headers:',
    '        customRequestHeaders:',
    '          Cookie: ""',
    '    internal-allow:',
    '      ipAllowList:',
    '        sourceRange: ["10.200.1.0/29", "10.201.7.0/28"]',
    '    admin-deny:',
    '      # #450 隔离 deny：恒拒并返 404（不代理到 portal，也不落任何服务）',
    '      ipAllowList:',
    '        sourceRange: ["192.0.2.0/24"]',
    '        rejectStatusCode: 404',
    '  services:',
    '    portal:',
    '      loadBalancer:',
    '        servers:',
    '          - url: "http://127.0.0.1:18080"',
    '',
  ].join('\n'));
  // ipAllowList 精确 /29 与 /28，不含 /16 池
  assert.match(text, /sourceRange: \["10\.200\.1\.0\/29", "10\.201\.7\.0\/28"\]/);
  assert.ok(!text.includes('10.200.0.0/16'));
  assert.ok(!text.includes('10.201.0.0/16'));
  // internal 挂 internal-allow 中间件（ipAllowList），无 forwardAuth
  assert.ok(text.includes('middlewares: [internal-allow]'));
  assert.ok(!/    internal:\n(?:.*\n)*?forwardAuth:/.test(text));
});

// #241（方案 B）：预检免鉴权与 deny 回显 ACAO 都发生在 portal，但两个依赖头必须先被
// Traefik 放进 auth 子请求——authRequestHeaders 是**白名单**（未列出的头全丢），所以它属于
// 路由生成器的契约面，必须在这里钉住（否则 portal 侧代码会默默失效）。
test('#241 forwardAuth.authRequestHeaders 白名单含 Origin 与 Access-Control-Request-Method，且中间件链不变', () => {
  const text = generateTraefikConfig({
    portalHost: 'station.localhost',
    portalBackendUrl: 'http://127.0.0.1:18080',
    entryPoint: 'web',
    allocations: [{ id: 'pa1', hostname: 'alice-p-4016.fde.erix.vip', port: 4016, backendUrl: 'http://10.200.1.2:4016' }],
    sourceRanges: ['10.200.1.0/29'],
  });
  const m = text.match(/^\s+authRequestHeaders: \[(.+)\]$/m);
  assert.ok(m, 'authRequestHeaders 必须存在');
  const list = m[1].split(',').map((s) => s.trim());
  for (const h of [
    'X-Forwarded-Host', 'X-Forwarded-Uri', 'X-Forwarded-Method', 'X-Forwarded-Proto', 'Cookie',
    'Origin', 'Access-Control-Request-Method',
    // #1031：预览 host 的 deny 文案要按读者语言出，而 auth 子请求只拿得到白名单里的头
    // ⇒ 不列 `Accept-Language`，没设过 locale cookie 的用户就恒落回中文。
    'Accept-Language',
  ]) {
    assert.ok(list.includes(h), `auth 子请求头白名单缺 ${h}`);
  }
  // 中间件链**未变**：fde router 仍是 [fde-auth, strip-cookie]，边缘不加 cors/headers 中间件
  //（上游应用已自带 ACAO，再叠一层会变成「multiple values」而打断本已正常的带凭据请求）。
  assert.match(text, /middlewares: \[fde-auth, strip-cookie\]/);
  assert.ok(!/\bcors:/.test(text), '未在边缘引入 Traefik cors 中间件（方案 B）');
});

test('internal router：额外域名与 IPv4 Host 只扩展 internal 规则并明确分组', () => {
  const text = generateTraefikConfig({
    portalHost: 'station.localhost',
    portalInternalHosts: ['tailnet-host', 'internal.example.test'],
    portalBackendUrl: 'http://127.0.0.1:18080',
    entryPoint: 'web',
    allocations: [],
    sourceRanges: [],
  });
  assert.ok(text.includes(
    'rule: "(Host(`station.localhost`) || Host(`tailnet-host`) || Host(`internal.example.test`)) && PathPrefix(`/api/internal`)"',
  ));
  assert.ok(text.includes('rule: "Host(`station.localhost`)"'), 'portal UI 入口仍只匹配 PORTAL_HOST');
});

test('deriveSourceRanges：非 FDE 网段（backend 等）不在 allowlist（只取传入的 fde_networks 行）', () => {
  // deriveSourceRanges 只投影 fde_networks 行；backend 子网不进入（由 readRouteDesiredState 从 fde_networks 表过滤）。
  const ranges = deriveSourceRanges([{ subnet: '10.200.1.0/29' }]);
  assert.deepEqual(ranges, ['10.200.1.0/29']);
  assert.ok(!ranges.includes('172.32.0.0/24'));
});

test('filterCurrentHead：revision==head 发布；revision<head 晚到旧事件/旧 tombstone 丢弃', () => {
  const rows = [
    { aggregate: 'port_allocation', aggregate_id: 'a1', revision: 1, op: 'upsert' },
    { aggregate: 'port_allocation', aggregate_id: 'a1', revision: 2, op: 'delete' }, // 旧 tombstone 晚到（head 已 3）
    { aggregate: 'port_allocation', aggregate_id: 'a2', revision: 3, op: 'upsert' },
  ];
  const heads = new Map([['port_allocation:a1', 3], ['port_allocation:a2', 3]]);
  const { current, stale } = filterCurrentHead(rows, heads);
  assert.deepEqual(current.map((r) => r.revision), [3]);
  assert.deepEqual(stale.map((r) => r.revision), [1, 2]);
});

test('filterCurrentHead：head 缺失视为 current（防御）', () => {
  const rows = [{ aggregate: 'x', aggregate_id: 'y', revision: 1, op: 'upsert' }];
  const { current, stale } = filterCurrentHead(rows, new Map());
  assert.equal(current.length, 1);
  assert.equal(stale.length, 0);
});

test('generateTraefikConfig：portal 路由 + internal ipAllowList + 每 allocation 一条显式 router+service', () => {
  const text = generateTraefikConfig({
    portalHost: 'station.localhost',
    portalBackendUrl: 'http://127.0.0.1:18080',
    entryPoint: 'web',
    allocations: [
      { id: 'pa1', hostname: 'alice-p-4016.fde.erix.vip', port: 4016, backendUrl: 'http://10.200.1.2:4016' },
    ],
    sourceRanges: ['10.200.1.0/29'],
  });
  // 显式 router（非通配）
  assert.match(text, /fde-alice-p-4016:/);
  assert.match(text, /Host\(`alice-p-4016\.fde\.erix\.vip`\)/);
  // 每 allocation 一条 service，backend 为该容器 IP:port
  assert.match(text, /url: "http:\/\/10\.200\.1\.2:4016"/);
  // portal 路由沿用
  assert.match(text, /Host\(`station\.localhost`\)/);
  // forwardAuth 占位 + strip-cookie
  assert.match(text, /forwardAuth:/);
  assert.match(text, /api\/forward-auth/);
  assert.match(text, /strip-cookie/);
  // internal ipAllowList 精确 subnet（非 /16）
  assert.match(text, /sourceRange: \["10\.200\.1\.0\/29"\]/);
  assert.ok(!text.includes('10.200.0.0/16'));
  assert.ok(!text.includes('10.201.0.0/16'));
});

test('generateTraefikConfig：大 FDE /28 来源规则精确写入', () => {
  const text = generateTraefikConfig({
    portalHost: 'station.localhost',
    portalBackendUrl: 'http://127.0.0.1:18080',
    entryPoint: 'web',
    allocations: [{ id: 'pa1', hostname: 'bob-p-4000.fde.erix.vip', port: 4000, backendUrl: 'http://10.201.7.2:4000' }],
    sourceRanges: ['10.201.7.0/28'],
  });
  assert.match(text, /sourceRange: \["10\.201\.7\.0\/28"\]/);
  assert.ok(!text.includes('/16'));
});

test('validateTraefikConfig：结构断言 / 控制字符 / 重复 router 名拒绝', () => {
  const allocs = [{ hostname: 'alice-p-4016.fde.erix.vip' }];
  const name = 'fde-alice-p-4016';
  const good = ['http:', '  routers:', `    ${name}:`, '  middlewares:', '  services:', `    ${name}:`].join('\n');
  assert.equal(validateTraefikConfig(good, allocs), true);
  assert.throws(() => validateTraefikConfig('', allocs), /empty/);
  assert.throws(() => validateTraefikConfig('foo', allocs), /missing sections/);
  assert.throws(() => validateTraefikConfig(`${good}\n\u0000`, allocs), /control/);
  assert.throws(() => validateTraefikConfig(good, [allocs[0], allocs[0]]), /duplicate/);
});

// ---------------------------------------------------------------------------
// issue #38 Phase B1：LLM 段发布（generateLlmTraefikConfig，纯函数渲染）
// ---------------------------------------------------------------------------

const BINDING_ALICE = {
  fdeName: 'alice',
  subnet: '10.200.1.0/29',
  apiKey: 'sk-test-1234567890', // 假 key（红线：测试断言不得出现真 key）
};
const BINDING_BOB = {
  fdeName: 'bob',
  subnet: '10.201.7.0/28',
  apiKey: 'sk-test-0987654321',
};

// 第二个 FDE 也使用单一共享网关 service。
const BINDING_CAROL = { ...BINDING_ALICE, fdeName: 'carol', subnet: '10.202.3.0/29' };

function llmArgs(bindings) {
  return {
    entryPoint: 'web',
    llmHost: 'llm.localhost',
    llmGatewayUrl: 'http://station-litellm:4000',
    llmBindings: bindings,
  };
}

test('LLM 段渲染——per-FDE router + key 注入 middleware + 单一 LiteLLM service', () => {
  const text = generateLlmTraefikConfig(llmArgs([BINDING_ALICE]));
  // router：llm-<fdeName>，Host(llmHost) && ClientIP(精确 subnet)，无兜底路由
  assert.match(text, /    llm-alice:/);
  assert.ok(text.includes('rule: "Host(`llm.localhost`) && ClientIP(`10.200.1.0/29`)"'));
  assert.ok(!text.includes('rule: "Host(`llm.localhost`)"'), '禁止无 ClientIP 条件的兜底路由（fail-closed）');
  assert.ok(text.includes('      middlewares: [llm-key-alice]'));
  assert.ok(text.includes('      service: llm-gateway'));
  // middleware：llm-key-<fdeName> 注入明文 key（Traefik v3 headers.customRequestHeaders，e2e 实测口径）
  assert.match(text, /    llm-key-alice:/);
  assert.ok(text.includes('          Authorization: "Bearer sk-test-1234567890"'));
  assert.ok(text.includes('        customRequestHeaders:'));
  assert.match(text, /    llm-gateway:/);
  assert.ok(text.includes('          - url: "http://station-litellm:4000"'));
  assert.equal(text.split('\n').filter((line) => line === '    llm-gateway:').length, 1);
});

test('B1：发布幂等——同 DB 状态两次渲染字节相同（纯函数 + 排序）', () => {
  const bindings = [BINDING_BOB, BINDING_ALICE]; // 乱序输入也应产出确定排序
  const t1 = generateLlmTraefikConfig(llmArgs(bindings));
  const t2 = generateLlmTraefikConfig(llmArgs(bindings));
  assert.equal(t1, t2);
  // 排序：alice 在 bob 前
  assert.ok(t1.indexOf('llm-alice:') < t1.indexOf('llm-bob:'));
  validateLlmTraefikConfig(t1, bindings);
});

test('B1：tombstone——delete/revoke 后产物不含该 FDE 的 llm-<name> router/middleware', () => {
  const before = generateLlmTraefikConfig(llmArgs([BINDING_ALICE, BINDING_BOB]));
  assert.ok(before.includes('llm-alice:') && before.includes('llm-key-alice:'));
  // 消费 delete tombstone 后等价于「渲染时该行已不在 active 集合」——全量重建天然幂等收敛
  const after = generateLlmTraefikConfig(llmArgs([BINDING_BOB]));
  assert.ok(!after.includes('llm-alice:'), 'router 必须摘除');
  assert.ok(!after.includes('llm-key-alice:'), 'middleware 必须摘除');
  assert.ok(!after.includes('sk-test-1234567890'), 'key 注入必须随 FDE 一起消失');
  assert.ok(after.includes('llm-bob:') && after.includes('llm-key-bob:'), '其它 FDE 不受影响');
  validateLlmTraefikConfig(after, [BINDING_BOB]);
});

test('LLM service 共享——多个 FDE 只生成一份 LiteLLM service；无 binding 不生成配置', () => {
  const shared = generateLlmTraefikConfig(llmArgs([BINDING_ALICE, BINDING_CAROL]));
  assert.equal(shared.split('\n').filter((l) => l === '    llm-gateway:').length, 1);
  assert.ok(shared.includes('      service: llm-gateway'));
  // 最后一个引用者删除 → service 段整体为空 → 产物为 null（调用方 unlink；任何空文件形态都被 Traefik 拒且连坐目录）
  const empty = generateLlmTraefikConfig(llmArgs([]));
  assert.equal(empty, LLM_EMPTY_CONFIG);
  assert.equal(empty, null);
});

test('B1：fail-closed——api_key 为 NULL（未配置）的 binding 不生成路由、不注入空凭据', () => {
  const text = generateLlmTraefikConfig(llmArgs([{ ...BINDING_ALICE, apiKey: null }]));
  assert.equal(text, LLM_EMPTY_CONFIG);
});

test('LLM 渲染注入面拒绝——api_key、gateway URL、fdeName 和 subnet 均 fail-closed', () => {
  assert.throws(
    () => generateLlmTraefikConfig(llmArgs([{ ...BINDING_ALICE, apiKey: 'sk-test\ninjected: yes' }])),
    /apiKey contains control characters/,
  );
  assert.throws(() => generateLlmTraefikConfig({ ...llmArgs([BINDING_ALICE]), llmGatewayUrl: 'http://gateway.test\nx' }), /control characters/);
  assert.throws(() => generateLlmTraefikConfig({ ...llmArgs([BINDING_ALICE]), llmGatewayUrl: 'ftp://gateway.test' }), /http\/https/);
  assert.throws(
    () => generateLlmTraefikConfig(llmArgs([{ ...BINDING_ALICE, fdeName: 'Alice' }])),
    /invalid fde name/,
  );
  assert.throws(
    () => generateLlmTraefikConfig(llmArgs([{ ...BINDING_ALICE, subnet: '10.200.1.0/99' }])),
    /prefix|CIDR|subnet/i,
  );
});

test('generateTraefikConfig：hostname/router key 注入面拒绝（换行/控制字符/非法字符）', () => {
  const base = {
    portalHost: 'station.localhost',
    portalBackendUrl: 'http://127.0.0.1:18080',
    entryPoint: 'web',
    allocations: [],
    sourceRanges: [],
  };
  assert.throws(
    () => generateTraefikConfig({ ...base, allocations: [{ id: 'pa1', hostname: 'alice-p-4016.fde.erix.vip\nbad', port: 4016, backendUrl: 'http://10.200.1.2:4016' }] }),
    /invalid allocation hostname/,
  );
  assert.throws(
    () => generateTraefikConfig({ ...base, allocations: [{ id: 'pa1', hostname: 'ALICE.fde.localhost', port: 4016, backendUrl: 'http://10.200.1.2:4016' }] }),
    /invalid allocation hostname/,
  );
  assert.throws(() => generateTraefikConfig({ ...base, portalHost: 'station.localhost\n' }), /invalid portal hostname/);
});

test('generateTraefikConfig：internal Host 校验拒绝注入字符和非法 IPv4', () => {
  const base = {
    portalHost: 'station.localhost',
    portalBackendUrl: 'http://127.0.0.1:18080',
    entryPoint: 'web',
    allocations: [],
    sourceRanges: [],
  };
  for (const host of ['bad\nhost', '*', 'bad\u0001host', '999.100.0.3']) {
    assert.throws(
      () => generateTraefikConfig({ ...base, portalInternalHosts: [host] }),
      /invalid portal internal hostname/,
      `必须拒绝：${JSON.stringify(host)}`,
    );
  }
});

test('LLM gateway service 含 responseForwarding.flushInterval ≤ 100ms（流式必需）', () => {
  const text = generateLlmTraefikConfig(llmArgs([BINDING_ALICE]));
  assert.ok(text.includes('    llm-gateway:'));
  assert.ok(text.includes('        responseForwarding:'));
  assert.match(text, /flushInterval: 100ms/);
});

test('M3：含换行/控制字符的 portalBackendUrl/entryPoint 拒绝（不落盘）', () => {
  const base = {
    portalHost: 'station.localhost',
    portalBackendUrl: 'http://127.0.0.1:18080',
    entryPoint: 'web',
    allocations: [],
    sourceRanges: [],
  };
  assert.throws(() => generateTraefikConfig({ ...base, portalBackendUrl: 'http://127.0.0.1:18080\nx' }), /control characters/);
  assert.throws(() => generateTraefikConfig({ ...base, entryPoint: 'web\t' }), /control characters/);
  assert.throws(() => generateTraefikConfig({ ...base, portalBackendUrl: 'ftp://127.0.0.1:8080' }), /http\/https/);
});

test('validateTraefikConfig：tab/CR 控制字符拒绝（不含合法换行分隔符）', () => {
  const allocs = [{ hostname: 'alice-p-4016.fde.erix.vip' }];
  const name = 'fde-alice-p-4016';
  const good = ['http:', '  routers:', `    ${name}:`, '  middlewares:', '  services:', `    ${name}:`].join('\n');
  assert.equal(validateTraefikConfig(good, allocs), true);
  assert.throws(() => validateTraefikConfig(`${good}\n\t`, allocs), /control/);
  assert.throws(() => validateTraefikConfig(good.replace(/\n/g, '\r\n'), allocs), /control/);
});

test('M3：含换行/控制字符的 LiteLLM gateway URL 在发布路径被拒绝且两份文件都不落盘', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'routes-m3-'));
  const pool = {
    async query(sql) {
      if (sql.includes('FROM fde_networks')) {
        return { rows: [{ fde_id: 'u1', subnet: '10.200.1.0/29', fde_name: 'alice' }] };
      }
      if (sql.includes('FROM fde_llm_bindings b')) {
        return {
          rows: [{
            fde_id: 'u1', api_key: 'sk-test-1234567890',
            fde_name: 'alice', subnet: '10.200.1.0/29',
          }],
        };
      }
      if (sql.includes('FROM port_allocations')) {
        return { rows: [] };
      }
      return { rows: [] };
    },
  };
  const config = {
    portalHost: 'station.localhost',
    portalBackendUrl: 'http://127.0.0.1:18080',
    traefikEntryPoint: 'web',
    llmHost: 'llm.localhost',
    llmGatewayUrl: 'http://station-litellm:4000\ninjected: yes',
    traefikDynamicDir: dir,
    traefikDynamicFile: 'routes.yml',
    traefikLlmDynamicFile: 'llm-routes.yml',
  };
  await assert.rejects(() => rebuildRoutes(pool, config), /control characters/);
  assert.equal(fs.existsSync(path.join(dir, 'routes.yml')), false, '渲染失败时主文件也不得落盘');
  assert.equal(fs.existsSync(path.join(dir, 'llm-routes.yml')), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// issue #38 Phase B1：rebuildRoutes 文件发布——拆分（routes.yml 0644 / llm-routes.yml 0600）
// ---------------------------------------------------------------------------

function makePublishPool({ bindings = [] } = {}) {
  const pool = {
    sqlLog: [],
    async query(sql, params = []) {
      this.sqlLog.push({ sql, params });
      if (sql.includes('FROM fde_networks')) {
        return { rows: [{ fde_id: 'u1', subnet: '10.200.1.0/29', fde_name: 'alice' }] };
      }
      if (sql.includes('FROM fde_llm_bindings b')) {
        return { rows: bindings };
      }
      if (sql.includes('FROM port_allocations')) {
        return { rows: [] };
      }
      return { rows: [] };
    },
  };
  return pool;
}

const PUBLISH_CONFIG_BASE = {
  portalHost: 'station.localhost',
  portalBackendUrl: 'http://127.0.0.1:18080',
  traefikEntryPoint: 'web',
  llmHost: 'llm.localhost',
  llmGatewayUrl: 'http://station-litellm:4000',
  traefikDynamicFile: 'routes.yml',
  traefikLlmDynamicFile: 'llm-routes.yml',
};

test('rebuildRoutes 拆两份发布——routes.yml 0644 无密钥 / llm-routes.yml 0600 含 key 注入', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'routes-b1-'));
  const pool = makePublishPool({
    bindings: [{
      fde_id: 'u1', api_key: 'sk-test-1234567890',
      fde_name: 'alice', subnet: '10.200.1.0/29',
    }],
  });
  const config = { ...PUBLISH_CONFIG_BASE, traefikDynamicDir: dir };
  const out = await rebuildRoutes(pool, config);
  assert.equal(out.target, path.join(dir, 'routes.yml'));
  assert.equal(out.llmTarget, path.join(dir, 'llm-routes.yml'));

  const mainText = fs.readFileSync(out.target, 'utf8');
  const llmText = fs.readFileSync(out.llmTarget, 'utf8');
  // 权限红线：含 api_key 明文的文件必须 600；主文件保持 644
  assert.equal(fs.statSync(out.target).mode & 0o777, 0o644, 'routes.yml 无密钥，0644');
  assert.equal(fs.statSync(out.llmTarget).mode & 0o777, 0o600, 'llm-routes.yml 含明文 key，必须 0600');
  // 密钥隔离：key 只出现在 llm 文件
  assert.ok(llmText.includes('Authorization: "Bearer sk-test-1234567890"'));
  assert.ok(!mainText.includes('sk-test-1234567890'), '主文件不得含任何 api_key 明文');
  assert.ok(!mainText.includes('llm-alice'), '主文件不再携带 LLM 段');
  // llm 文件内容来自 fde_llm_bindings + fde_networks 的 DB 事实
  assert.ok(llmText.includes('Host(`llm.localhost`) && ClientIP(`10.200.1.0/29`)'));
  assert.ok(llmText.includes('      service: llm-gateway'));

  // 幂等：同状态二次发布字节相同（含权限不变）
  const out2 = await rebuildRoutes(pool, config);
  assert.equal(fs.readFileSync(out2.target, 'utf8'), mainText);
  assert.equal(fs.readFileSync(out2.llmTarget, 'utf8'), llmText);
  assert.equal(fs.statSync(out2.llmTarget).mode & 0o777, 0o600);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('B1：无 LLM 配置的 FDE 发布——llm 文件不存在（null 契约）、主文件正常、权限仍 644', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'routes-b1-none-'));
  const config = { ...PUBLISH_CONFIG_BASE, traefikDynamicDir: dir };
  const out = await rebuildRoutes(makePublishPool({ bindings: [] }), config);
  const mainText = fs.readFileSync(out.target, 'utf8');
  assert.equal(out.llmPublished, false, '零 binding → 不写 llm 文件');
  assert.equal(fs.existsSync(out.llmTarget), false, 'llm 文件不得存在（空文件形态被 Traefik 拒且连坐目录）');
  assert.ok(mainText.includes('Host(`station.localhost`)'), '无 LLM 配置不影响主路由发布');
  assert.equal(fs.statSync(out.target).mode & 0o777, 0o644, '主文件 644（无密钥）');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('rebuildRoutes：透传额外 internal Host 到 routes.yml', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'routes-internal-hosts-'));
  try {
    const out = await rebuildRoutes(makePublishPool({ bindings: [] }), {
      ...PUBLISH_CONFIG_BASE,
      portalInternalHosts: ['tailnet-host'],
      traefikDynamicDir: dir,
    });
    const text = fs.readFileSync(out.target, 'utf8');
    assert.ok(text.includes(
      'rule: "(Host(`station.localhost`) || Host(`tailnet-host`)) && PathPrefix(`/api/internal`)"',
    ));
    assert.ok(text.includes('rule: "Host(`station.localhost`)"'), 'portal UI 入口不扩展');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// F5：gateway URL / entryPoint 注入面收口。
// ---------------------------------------------------------------------------

test('F5：gateway URL 注入面——仅 http/https URL 可作为单一 service 后端', () => {
  for (const bad of ['not a url', 'ftp://gateway.test', 'javascript:alert(1)']) {
    assert.throws(
      () => generateLlmTraefikConfig({ ...llmArgs([BINDING_ALICE]), llmGatewayUrl: bad }),
      /valid URL|http\/https/i,
      `llmGatewayUrl=${JSON.stringify(bad)} 必须拒绝`,
    );
  }
  assert.ok(generateLlmTraefikConfig(llmArgs([BINDING_ALICE])).includes('llm-gateway'));
});

test('F5：entryPoint 注入面——仅安全 token（^[a-zA-Z0-9_-]+$），非法即抛（LLM 段 + 主配置同口径）', () => {
  for (const bad of ['web,internal', 'web: x', 'web#x', 'web x', 'web]x']) {
    assert.throws(
      () => generateLlmTraefikConfig({ ...llmArgs([BINDING_ALICE]), entryPoint: bad }),
      /entryPoint/,
      `entryPoint=${JSON.stringify(bad)} 必须拒绝`,
    );
  }
  // 控制字符仍由 assertSafeString 先行拒绝（报错信息区分两层原因）
  assert.throws(
    () => generateLlmTraefikConfig({ ...llmArgs([BINDING_ALICE]), entryPoint: 'web\nx' }),
    /control characters/,
  );
  assert.ok(
    generateLlmTraefikConfig({ ...llmArgs([BINDING_ALICE]), entryPoint: 'web_secure-1' }).includes('entryPoints: [web_secure-1]'),
    '合法安全 token 通过',
  );
  // 主配置同一白名单（entryPoint 裸拼进 entryPoints flow list，同注入面）
  const base = {
    portalHost: 'station.localhost',
    portalBackendUrl: 'http://127.0.0.1:18080',
    allocations: [],
    sourceRanges: [],
  };
  assert.throws(() => generateTraefikConfig({ ...base, entryPoint: 'web,internal' }), /entryPoint/);
  assert.throws(() => generateTraefikConfig({ ...base, entryPoint: 'web: x' }), /entryPoint/);
  assert.ok(generateTraefikConfig({ ...base, entryPoint: 'web-1' }).includes('entryPoints: [web-1]'));
});

// ---------------------------------------------------------------------------
// F3：发布 fail-closed——先发含密文件、再无密主文件；任一步失败按红线处置
// ---------------------------------------------------------------------------

test('F3：零 binding → 摘除残留 llm-routes.yml（unlink 成功路径），主文件正常发布', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'routes-f3-unlink-'));
  const llmTarget = path.join(dir, 'llm-routes.yml');
  // 预置旧含密文件（上一代 key 仍在盘上 = 评审发现的残留场景）
  fs.writeFileSync(llmTarget, 'http:\n  routers:\n    llm-alice:\n      # stale secret-bearing content\n', { mode: 0o600 });
  const out = await rebuildRoutes(makePublishPool({ bindings: [] }), { ...PUBLISH_CONFIG_BASE, traefikDynamicDir: dir });
  assert.equal(out.llmPublished, false);
  assert.equal(fs.existsSync(llmTarget), false, '零 binding 时残留含密文件必须被摘除');
  assert.ok(fs.existsSync(out.target), '主文件正常发布');
  assert.equal(fs.statSync(out.target).mode & 0o777, 0o644);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('F3：零 binding 但 unlink 失败（EACCES）→ 抛错并明示「含密文件可能残留」，绝不静默', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'routes-f3-unlink-fail-'));
  const llmTarget = path.join(dir, 'llm-routes.yml');
  fs.writeFileSync(llmTarget, 'stale-secret-bearing-content', { mode: 0o600 });
  fs.chmodSync(dir, 0o000); // 目录只读：unlink 必然 EACCES
  const errors = [];
  const warns = [];
  const log = { warn: (m) => warns.push(m), error: (m) => errors.push(m) };
  try {
    await assert.rejects(
      () => rebuildRoutes(makePublishPool({ bindings: [] }), { ...PUBLISH_CONFIG_BASE, traefikDynamicDir: dir }, { log }),
      /含密文件可能残留/,
      'unlink 失败必须抛出含「可能残留」语义的错',
    );
  } finally {
    fs.chmodSync(dir, 0o700); // 恢复权限供清理（也供下方断言读到残留文件）
  }
  assert.ok(errors.some((m) => m.includes('含密文件可能残留')), '日志必须明示异常态（旧 key 可能仍被 Traefik 使用）');
  assert.ok(warns.length === 0, '摘除失败不是 warn 级，必须 error 级');
  assert.ok(fs.existsSync(llmTarget), '摘除失败时旧含密文件确实仍在盘上（正是要报告的异常态）');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('F3：有 binding 先发密后发明——主文件发布失败时新版含密文件已发布，随后 fail-closed 摘除', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'routes-f3-rollback-'));
  const llmTarget = path.join(dir, 'llm-routes.yml');
  // 预置旧含密文件（旧 key 代）+ 把 routes.yml 预置为目录：第 2 步 rename 目标非法 → 主文件发布失败
  fs.writeFileSync(llmTarget, 'old-generation-secret', { mode: 0o600 });
  fs.mkdirSync(path.join(dir, 'routes.yml'));
  const warns = [];
  const log = { warn: (m) => warns.push(m), error: () => {} };
  const pool = makePublishPool({
    bindings: [{
      fde_id: 'u1', api_key: 'sk-test-1234567890',
      fde_name: 'alice', subnet: '10.200.1.0/29',
    }],
  });
  await assert.rejects(
    () => rebuildRoutes(pool, { ...PUBLISH_CONFIG_BASE, traefikDynamicDir: dir }, { log }),
    /ENOTDIR|EISDIR|rename/i,
    '主文件发布失败必须把 rename 错误向上抛',
  );
  // fail-closed 回滚：含密文件被摘除——旧 key 不得在新主文件缺位的情况下继续被 Traefik 使用
  assert.equal(fs.existsSync(llmTarget), false, '主文件失败 → 含密文件必须 fail-closed 摘除');
  assert.ok(
    warns.some((m) => m.includes('fail-closed') && m.includes('已摘除 llm-routes.yml')),
    '日志必须能看出「已按 fail-closed 摘除含密文件」',
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test('N4（Round C 评审）：主文件发布失败 + 含密文件摘除失败 → error 级日志明示「可能残留」+ 抛出含「可能残留」的错误，绝不谎称已摘除', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'routes-n4-rollback-unlink-fail-'));
  const llmTarget = path.join(dir, 'llm-routes.yml');
  // 有 binding → 第 1 步成功写含密文件；routes.yml 预置为目录 → 第 2 步 rename 失败；
  // 注入 unlink 失败（仅 llm-routes.yml）→ 回滚摘除失败（旧代码会吞掉并谎称「已摘除」）。
  fs.mkdirSync(path.join(dir, 'routes.yml'));
  const pool = makePublishPool({
    bindings: [{
      fde_id: 'u1', api_key: 'sk-test-1234567890',
      fde_name: 'alice', subnet: '10.200.1.0/29',
    }],
  });
  const errors = [];
  const warns = [];
  const log = { warn: (m) => warns.push(m), error: (m) => errors.push(m) };
  const fsp = fs.promises;
  const origUnlink = fsp.unlink;
  fsp.unlink = async (p) => {
    if (String(p) === llmTarget) {
      const e = new Error('EPERM: injected unlink failure');
      e.code = 'EPERM';
      throw e;
    }
    return origUnlink(p);
  };
  try {
    await assert.rejects(
      () => rebuildRoutes(pool, { ...PUBLISH_CONFIG_BASE, traefikDynamicDir: dir }, { log }),
      /含密文件可能残留/,
      '摘除失败必须把「可能残留」事实带进抛出的错误',
    );
  } finally {
    fsp.unlink = origUnlink; // 恢复，避免影响其它用例
  }
  assert.ok(fs.existsSync(llmTarget), '含密文件确实残留在盘上（正是要报告的异常态）');
  assert.ok(
    errors.some((m) => m.includes('含密文件可能残留') && m.includes('Traefik')),
    '必须 error 级日志明示「含密文件可能残留，旧 api_key 可能仍被 Traefik 使用」',
  );
  assert.ok(
    warns.every((m) => !m.includes('已摘除 llm-routes.yml')),
    '摘除失败时绝不谎称「已摘除」（旧代码的撒谎行为）',
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test('D3（Round D 评审）：回滚摘除遇 ENOENT（含密文件本就不在）→ 视为 fail-closed 达成，不误报「可能残留」', async () => {
  // 场景 1（第 2 步回滚分支）：零 binding + 主文件 publish 失败（routes.yml 预置为目录），
  // llm-routes.yml 本就不存在 → 回滚 unlink 必然 ENOENT = fail-closed 已达成。
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'routes-d3-rollback-enoent-'));
    fs.mkdirSync(path.join(dir, 'routes.yml'));
    const errors = [];
    const log = { warn: () => {}, error: (m) => errors.push(m) };
    try {
      await assert.rejects(
        () => rebuildRoutes(makePublishPool({ bindings: [] }), { ...PUBLISH_CONFIG_BASE, traefikDynamicDir: dir }, { log }),
        /ENOTDIR|EISDIR|rename/,
        '只抛原始的主文件发布错误（不得带「可能残留」后缀）',
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    assert.equal(errors.length, 0, 'ENOENT 不是异常态：不得 error 级日志、不得报「含密文件可能残留」');
  }

  // 场景 2（第 1 步回滚分支）：有 binding 但含密文件写失败（目录只读 → EACCES），
  // 回滚摘除遇 ENOENT（文件本就不在；stub 注入以摆脱目录权限对 unlink 错误码的干扰）。
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'routes-d3-step1-enoent-'));
    fs.chmodSync(dir, 0o000);
    const errors = [];
    const log = { warn: () => {}, error: (m) => errors.push(m) };
    const pool = makePublishPool({
      bindings: [{
        fde_id: 'u1', api_key: 'sk-test-1234567890',
        fde_name: 'alice', subnet: '10.200.1.0/29',
      }],
    });
    const fsp = fs.promises;
    const origUnlink = fsp.unlink;
    fsp.unlink = async (p) => {
      if (String(p) === path.join(dir, 'llm-routes.yml')) {
        const e = new Error("ENOENT: no such file or directory, unlink 'llm-routes.yml'");
        e.code = 'ENOENT';
        throw e;
      }
      return origUnlink(p);
    };
    try {
      await assert.rejects(
        () => rebuildRoutes(pool, { ...PUBLISH_CONFIG_BASE, traefikDynamicDir: dir }, { log }),
        (e) => /llm-routes.yml publish failed/.test(e.message) && !/含密文件可能残留/.test(e.message),
        'ENOENT 摘除不得把「可能残留」带进错误',
      );
    } finally {
      fsp.unlink = origUnlink; // 恢复，避免影响其它用例
      fs.chmodSync(dir, 0o700);
      fs.rmSync(dir, { recursive: true, force: true });
    }
    assert.equal(errors.length, 0, 'ENOENT 不得 error 级误报「含密文件可能残留」');
  }
});

// ---------------------------------------------------------------------------
// Desired-state 只依赖活动的 LiteLLM binding，不再连接本地 provider 表。
// ---------------------------------------------------------------------------

test('readRouteDesiredState 的 LLM 查询只依赖活动 LiteLLM binding，不 JOIN 退役目录表', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'routes-f2-gateway-'));
  const pool = makePublishPool({ bindings: [] });
  await rebuildRoutes(pool, { ...PUBLISH_CONFIG_BASE, traefikDynamicDir: dir });
  const llmSql = pool.sqlLog.find((e) => e.sql.includes('FROM fde_llm_bindings b'));
  assert.ok(llmSql, '应发起 LLM desired-state 查询');
  assert.match(llmSql.sql, /b\.state = 'active'/);
  assert.match(llmSql.sql, /b\.gateway = 'litellm'/);
  assert.doesNotMatch(llmSql.sql, /llm_providers|llm_models|provider_id/);
  // 零 binding 的渲染输入 → 无 LLM 路由。
  assert.equal(generateLlmTraefikConfig(llmArgs([])), LLM_EMPTY_CONFIG);
  assert.equal(fs.existsSync(path.join(dir, 'llm-routes.yml')), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// F3-5：启动重建失败 → 写 full_rebuild outbox 行作为循环重试信号（不改成高频轮询）
// ---------------------------------------------------------------------------

class LoopFakePool {
  constructor() {
    this.sqlLog = [];
  }

  #dispatch(sql) {
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
    if (sql.includes('INSERT INTO route_revisions')) return { rows: [{ revision: 1 }] };
    return { rows: [] };
  }

  async query(sql, params = []) {
    this.sqlLog.push({ sql, params });
    return this.#dispatch(sql);
  }

  async connect() {
    const self = this;
    return {
      query: async (sql, params = []) => { self.sqlLog.push({ sql, params }); return self.#dispatch(sql); },
      release: () => {},
    };
  }
}

// F3'（Round B 评审）：aggregate_id 是 uuid NOT NULL（schema.sql §9），必须断言 UUID 形态，
// 不得断言非 UUID 字面量（'startup' 曾把真实 DB 上的类型错误写成单测期望）。
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

test('F3-5：startRoutesLoop 启动重建失败 → 写 full_rebuild outbox 行（循环消费到即重试全量重建）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'routes-f3-loop-'));
  fs.chmodSync(dir, 0o000); // 发布必然失败 → 触发启动重建失败分支
  const pool = new LoopFakePool();
  const warns = [];
  const log = { warn: (m) => warns.push(m), error: () => {} };
  const loop = startRoutesLoop(pool, { ...PUBLISH_CONFIG_BASE, traefikDynamicDir: dir }, { log });
  await new Promise((r) => setTimeout(r, 300));
  loop.stop();
  assert.equal(FULL_REBUILD_AGGREGATE_ID, '00000000-0000-0000-0000-000000000000', '哨兵为固定 nil UUID');
  assert.ok(warns.some((m) => m.includes('startup rebuild failed')), '启动重建失败必须告警');
  assert.ok(
    pool.sqlLog.some((e) => e.sql.includes('INSERT INTO route_revisions') && e.params[0] === 'full_rebuild' && UUID_RE.test(String(e.params[1]))),
    '必须写 full_rebuild 的 revisions head（aggregate_id 满足 uuid 形态）',
  );
  assert.ok(
    pool.sqlLog.some((e) => e.sql.includes('INSERT INTO route_outbox') && e.params[0] === 'full_rebuild' && UUID_RE.test(String(e.params[1]))),
    '必须写 full_rebuild pending outbox 行（循环消费到即重试全量重建；aggregate_id 满足 uuid 形态）',
  );
  fs.chmodSync(dir, 0o700);
  fs.rmSync(dir, { recursive: true, force: true });
});

// N5（Round C 评审）：入队也失败（DB 抖动）→ 内存标记置位，此后每轮循环（消费 outbox 前）重试入队。
class N5LoopFakePool {
  constructor() {
    this.sqlLog = [];
    this.fullRebuildEnqueueAttempts = 0; // fake 记录的调用序列（供断言）
    this.failEnqueueTimes = 1;           // 首次入队（启动路径）失败，其后成功
  }

  #dispatch(sql, params) {
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
    if (sql.includes('INSERT INTO route_revisions') && params?.[0] === 'full_rebuild') {
      this.fullRebuildEnqueueAttempts += 1;
      if (this.fullRebuildEnqueueAttempts <= this.failEnqueueTimes) throw new Error('db unavailable (injected)');
      return { rows: [{ revision: this.fullRebuildEnqueueAttempts }] };
    }
    if (sql.includes('INSERT INTO route_revisions')) return { rows: [{ revision: 1 }] };
    return { rows: [] };
  }

  async query(sql, params = []) {
    this.sqlLog.push({ sql, params });
    return this.#dispatch(sql, params);
  }

  async connect() {
    const self = this;
    return {
      query: async (sql, params = []) => { self.sqlLog.push({ sql, params }); return self.#dispatch(sql, params); },
      release: () => {},
    };
  }
}

test('N5（Round C 评审）：启动重建失败 + 入队也失败 → needsFullRebuild 标记置位；下一轮重试入队成功 → 清位（fake 记录调用序列）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'routes-n5-loop-'));
  fs.chmodSync(dir, 0o000); // 发布必然失败 → 触发启动重建失败分支
  const pool = new N5LoopFakePool();
  const warns = [];
  const log = { warn: (m) => warns.push(m), error: () => {} };
  const loop = startRoutesLoop(pool, { ...PUBLISH_CONFIG_BASE, traefikDynamicDir: dir }, { log });
  await new Promise((r) => setTimeout(r, 900)); // 循环 250ms/轮，足够跑过「重试成功」轮
  loop.stop();

  // 调用序列：启动路径 1 次（失败，置标记）+ 循环重试 1 次（成功，清位）——之后不再重试。
  assert.equal(pool.fullRebuildEnqueueAttempts, 2, '启动 1 次失败 + 循环重试 1 次成功，共 2 次');
  const enqueues = pool.sqlLog.filter((e) => e.sql.includes('INSERT INTO route_revisions') && e.params?.[0] === 'full_rebuild');
  assert.equal(enqueues.length, 2);
  assert.ok(warns.some((m) => m.includes('startup rebuild failed')), '启动重建失败必须告警');
  assert.ok(warns.some((m) => m.includes('enqueue full_rebuild row failed') && m.includes('needsFullRebuild')), '入队失败必须置位并告警');
  assert.ok(warns.some((m) => m.includes('入队重试成功')), '重试成功必须清位并告知');
  assert.ok(
    warns.filter((m) => m.includes('入队重试仍失败')).length === 0,
    '重试成功后不得再无谓重试（标记已清）',
  );
  fs.chmodSync(dir, 0o700);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// issue #450 / feat-261105-01：管理台独立入口（adminsecure）+ 双向 deny 的生成器判据。
// 结构断言走 yaml 解析（不是字符串匹配）：改一条规则/优先级/entryPoint 都会红。
// ---------------------------------------------------------------------------

const ADMIN_ARGS = {
  portalHost: 'station.fde.erix.vip',
  portalBackendUrl: 'http://127.0.0.1:18080',
  entryPoint: 'web',
  allocations: [{ id: 'pa1', hostname: 'eric-p-22000.fde.erix.vip', port: 22000, backendUrl: 'http://10.200.1.2:22000' }],
  sourceRanges: ['10.200.1.0/29'],
  adminHost: 'admin.fde.erix.vip',
  adminEntryPoint: 'adminsecure',
};

function adminRoutesDoc(extra = {}) {
  return parseYaml(generateTraefikConfig({ ...ADMIN_ARGS, ...extra })).http;
}

test('#450 管理台三条路由：adminsecure 入口 + admin host + tls:{} + 优先级（admin API 200 / SPA 100）', () => {
  const http = adminRoutesDoc();
  const api = http.routers['admin-api'];
  assert.deepEqual(api.entryPoints, ['adminsecure'], '管理 API 只能从管理台入口进（D2）');
  assert.equal(api.rule, 'Host(`admin.fde.erix.vip`) && PathPrefix(`/api/admin`)');
  assert.equal(api.priority, 200);
  assert.equal(api.service, 'portal');
  assert.deepEqual(api.tls, {}, '管理台路由必须带 tls:{}（走 dynamic/tls.yml 装的那张证书）');

  const auth = http.routers['admin-auth'];
  assert.deepEqual(auth.entryPoints, ['adminsecure']);
  assert.equal(auth.rule, 'Host(`admin.fde.erix.vip`) && (PathPrefix(`/api/auth`) || PathPrefix(`/api/me`) || PathPrefix(`/api/site`))');
  assert.equal(auth.priority, 200);
  assert.deepEqual(auth.tls, {});

  const spa = http.routers['admin-spa'];
  assert.deepEqual(spa.entryPoints, ['adminsecure']);
  assert.equal(spa.rule, 'Host(`admin.fde.erix.vip`)', 'SPA 静态是管理台 host 的 catch-all');
  assert.equal(spa.priority, 100);
  assert.ok(spa.priority < api.priority, 'SPA catch-all 必须低于 API 路由，否则 /api/* 会被它吃掉');
  assert.deepEqual(spa.tls, {});
});

test('#450 两条 deny 路由：规则 / 优先级 / 指向 noop@internal（不代理到 portal）', () => {
  const http = adminRoutesDoc();
  // 用户入口：挡 /api/admin/*
  const denyUser = http.routers['admin-deny-user'];
  assert.deepEqual(denyUser.entryPoints, ['web'], 'deny 挂在用户入口（跟着 config.traefikEntryPoint 走）');
  assert.equal(denyUser.rule, 'Host(`station.fde.erix.vip`) && PathPrefix(`/api/admin`)');
  assert.equal(denyUser.priority, 300);
  assert.ok(denyUser.priority > http.routers.portal.priority, 'deny 必须压过 portal catch-all（100）');
  assert.ok(denyUser.priority > http.routers.internal.priority, 'deny 必须压过 internal（200）——不依赖「路径永不重叠」');
  assert.deepEqual(denyUser.middlewares, ['admin-deny']);
  assert.equal(denyUser.service, 'noop@internal', 'deny 不许指向 portal（否则就是「代理过去再让应用层挡」= 今天的现状）');

  // 管理台入口：除三条白名单外的 /api/* 也走同一个 deny
  const denyApi = http.routers['admin-deny-api'];
  assert.deepEqual(denyApi.entryPoints, ['adminsecure']);
  assert.equal(
    denyApi.rule,
    'Host(`admin.fde.erix.vip`) && PathPrefix(`/api`) && !PathPrefix(`/api/admin`) && !PathPrefix(`/api/auth`) && !PathPrefix(`/api/me`) && !PathPrefix(`/api/site`)',
  );
  assert.equal(denyApi.priority, 300);
  assert.deepEqual(denyApi.middlewares, ['admin-deny']);
  assert.equal(denyApi.service, 'noop@internal');
  assert.deepEqual(denyApi.tls, {}, '管理台入口只接受 TLS 连接 ⇒ deny 路由也必须带 tls:{} 才匹配得上');
});

test('#450 deny 中间件：404 + 恒拒（不用空 sourceRange —— 实测 Traefik 会拒建该中间件）', () => {
  const http = adminRoutesDoc();
  const deny = http.middlewares['admin-deny'];
  assert.equal(deny.ipAllowList.rejectStatusCode, 404, '隔离语义是 404（不是 403/401：不告诉探测者「这里有东西」）');
  const ranges = deny.ipAllowList.sourceRange;
  assert.ok(Array.isArray(ranges) && ranges.length > 0, 'sourceRange 不得为空数组（实测会被 Traefik 拒建 → 路由静默回落 catch-all）');
  assert.deepEqual(ranges, ['192.0.2.0/24'], 'RFC 5737 文档网段：不可路由、永不匹配真实客户端 ⇒ 恒拒');
});

test('#450 ipAllowList：allowlist 为空 ⇒ 三条管理台路由**不出现** middlewares / 不生成 admin-allow', () => {
  const http = adminRoutesDoc({ adminIpAllowlist: [] });
  assert.equal(http.middlewares['admin-allow'], undefined, '空清单不生成中间件');
  for (const name of ['admin-api', 'admin-auth', 'admin-spa']) {
    assert.equal(http.routers[name].middlewares, undefined, `${name} 不得引用不存在的中间件（空 sourceRange 会被 Traefik 拒建）`);
  }
  assert.ok(!generateTraefikConfig({ ...ADMIN_ARGS, adminIpAllowlist: [] }).includes('admin-allow'));
});

test('#450 ipAllowList：allowlist 非空 ⇒ 出现且值逐项相等（三条管理台路由都挂）', () => {
  const allow = ['100.64.0.0/10', '10.8.0.0/16'];
  const http = adminRoutesDoc({ adminIpAllowlist: allow });
  assert.deepEqual(http.middlewares['admin-allow'].ipAllowList.sourceRange, allow);
  for (const name of ['admin-api', 'admin-auth', 'admin-spa']) {
    assert.deepEqual(http.routers[name].middlewares, ['admin-allow'], `${name} 必须挂来源白名单`);
  }
  // deny 路由不受 allowlist 影响（它永远是 admin-deny，不是 admin-allow）
  assert.deepEqual(http.routers['admin-deny-api'].middlewares, ['admin-deny']);
});

test('#450 预览路由只挂原入口：管理台入口上没有 preview router', () => {
  const http = adminRoutesDoc({ adminIpAllowlist: ['100.64.0.0/10'] });
  const previewRouters = Object.entries(http.routers).filter(([name]) => name.startsWith('fde-'));
  assert.ok(previewRouters.length > 0, '样本里必须有预览路由，否则这条断言是空转');
  for (const [name, router] of previewRouters) {
    assert.deepEqual(router.entryPoints, ['web'], `预览路由 ${name} 只能挂用户入口`);
    assert.ok(!router.entryPoints.includes('adminsecure'), `预览路由 ${name} 不得挂到管理台入口（admin host 够不到别人的预览）`);
  }
  // 反方向：管理台入口上只有三条管理台路由 + 一条 deny-api，没有别的
  const onAdminEntry = Object.entries(http.routers)
    .filter(([, r]) => (r.entryPoints ?? []).includes('adminsecure'))
    .map(([name]) => name)
    .sort();
  assert.deepEqual(onAdminEntry, ['admin-api', 'admin-auth', 'admin-deny-api', 'admin-spa']);
});

test('#450 管理台段可缺省：不带 adminHost 时不生成（单入口老部署字节不变），带了则非法值 fail-closed', () => {
  const legacy = generateTraefikConfig({
    portalHost: 'station.localhost',
    portalBackendUrl: 'http://127.0.0.1:18080',
    entryPoint: 'web',
    allocations: [],
    sourceRanges: [],
  });
  assert.ok(!legacy.includes('adminsecure'), '没有管理台 host 就不生成管理台段');
  assert.ok(!legacy.includes('admin-deny'), '没有管理台段也就不需要 deny');

  const bad = [
    { adminHost: 'ADMIN.fde.erix.vip' },
    { adminHost: 'admin..fde.erix.vip' },
    { adminHost: 'admin.fde.erix.vip\nX: 1' },
    { adminEntryPoint: 'admin secure' },
    { adminIpAllowlist: ['not-a-cidr'] },
  ];
  for (const extra of bad) {
    assert.throws(() => generateTraefikConfig({ ...ADMIN_ARGS, ...extra }), `必须拒绝：${JSON.stringify(extra)}`);
  }
});

// ---------------------------------------------------------------------------
// #450 D5：tls.yml 与 routes.yml/llm-routes.yml **互不重叠、各自独立物化**（失败隔离）。
// ---------------------------------------------------------------------------
test('#450 rebuildRoutes：两证书齐 ⇒ 同轮物化 tls.yml，且不改动两份路由文件的内容', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'routes-tls-'));
  try {
    const certDir = path.join(dir, 'certs');
    fs.mkdirSync(certDir);
    fs.writeFileSync(path.join(certDir, 'tls.crt'), '-----BEGIN CERTIFICATE-----\nCERT\n-----END CERTIFICATE-----\n');
    fs.writeFileSync(path.join(certDir, 'tls.key'), '-----BEGIN PRIVATE KEY-----\nKEY\n-----END PRIVATE KEY-----\n');
    const config = { ...PUBLISH_CONFIG_BASE, adminHost: 'admin.localhost', traefikAdminEntryPoint: 'adminsecure', traefikDynamicDir: dir };
    const out = await rebuildRoutes(makePublishPool({ bindings: [] }), config);
    assert.equal(out.tlsPublished, true, '两文件齐必须生成 tls.yml');
    assert.equal(out.tlsTarget, path.join(dir, 'tls.yml'));
    const tlsText = fs.readFileSync(out.tlsTarget, 'utf8');
    assert.ok(tlsText.includes(`certFile: "${path.join(certDir, 'tls.crt')}"`));
    assert.ok(!tlsText.includes('BEGIN PRIVATE KEY'), '私钥正文不得进 tls.yml');
    // 三份文件各管一段：tls.yml 里没有任何 http 路由内容
    assert.ok(!tlsText.includes('routers:'), 'tls.yml 不得掺路由（#456 将来只重写这一个文件）');
    const routesText = fs.readFileSync(out.target, 'utf8');
    assert.ok(!routesText.includes('certFile'), 'routes.yml 不得掺证书装载面');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('#450 rebuildRoutes：证书面坏掉（certs/tls.crt 是目录）⇒ 路由照常发布，只降级 tls（失败隔离）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'routes-tls-bad-'));
  try {
    fs.mkdirSync(path.join(dir, 'certs', 'tls.crt'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'certs', 'tls.key'), 'KEY');
    // 预置一份上一轮的 tls.yml：证书面坏掉时必须被摘除，不能留在盘上指向坏路径
    fs.writeFileSync(path.join(dir, 'tls.yml'), 'tls: {}\n');
    const config = { ...PUBLISH_CONFIG_BASE, adminHost: 'admin.localhost', traefikAdminEntryPoint: 'adminsecure', traefikDynamicDir: dir };
    const out = await rebuildRoutes(makePublishPool({ bindings: [] }), config);
    assert.equal(out.tlsPublished, false);
    assert.equal(fs.existsSync(path.join(dir, 'tls.yml')), false, '坏证书面必须摘除旧 tls.yml');
    const routesText = fs.readFileSync(out.target, 'utf8');
    assert.ok(routesText.includes('Host(`station.localhost`)'), '证书面失败不得影响路由发布');
    assert.ok(routesText.includes('adminsecure'), '管理台路由照常生成');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// issue #450 A2：`/api/site` 在两个入口上都要可达。
//
// 「允许面被 deny 吃掉」这件事**不能用字符串匹配来验**：`admin-deny-api` 的规则是一条带 `!PathPrefix`
// 的排除式表达式，只有**真的把规则求值**才知道某个路径最终命中哪条 router（deny 优先级 300 > 允许 200）。
// 于是这里带一个最小规则求值器（只支持本文件生成器实际产出的语法：`Host(...)`、`PathPrefix(...)`、
// `!`、`&&`、`||`、括号），按优先级取赢家。变异靶子：把 `!PathPrefix(`/api/site`)` 从 deny 规则里删掉
// ⇒ 下面「/api/site 命中 admin-auth」必红。
// ---------------------------------------------------------------------------

/** 把 Traefik 规则串切成 token（`Host` / `PathPrefix` / 反引号字符串 / `&&` `||` `!` `(` `)`）。 */
function tokenizeRule(rule) {
  const tokens = [];
  let i = 0;
  while (i < rule.length) {
    const ch = rule[i];
    if (ch === ' ' || ch === '\t') { i += 1; continue; }
    const two = rule.slice(i, i + 2);
    if (two === '&&' || two === '||') { tokens.push(two); i += 2; continue; }
    if (ch === '!' || ch === '(' || ch === ')') { tokens.push(ch); i += 1; continue; }
    if (ch === '`') {
      const end = rule.indexOf('`', i + 1);
      assert.ok(end > i, `规则里的反引号没有闭合：${rule}`);
      tokens.push({ str: rule.slice(i + 1, end) });
      i = end + 1;
      continue;
    }
    const m = /^[A-Za-z]+/.exec(rule.slice(i));
    assert.ok(m, `规则里有无法识别的字符 ${JSON.stringify(ch)}：${rule}`);
    tokens.push(m[0]);
    i += m[0].length;
  }
  return tokens;
}

/** 规则求值：{ host, path } → 布尔（未知 matcher 直接抛错，不静默当 false）。 */
function evalRule(rule, req) {
  const tokens = tokenizeRule(rule);
  let pos = 0;
  const peek = () => tokens[pos];
  const eat = (expected) => {
    const t = tokens[pos];
    assert.deepEqual(t, expected, `规则解析错位（期望 ${String(expected)}，实际 ${String(t)}）：${rule}`);
    pos += 1;
    return t;
  };
  const matcher = (name, arg) => {
    if (name === 'Host') return req.host === arg;
    if (name === 'PathPrefix') return req.path.startsWith(arg);
    throw new Error(`规则求值器不支持 matcher ${name}`);
  };
  const parsePrimary = () => {
    const t = peek();
    if (t === '(') {
      eat('(');
      const v = parseOr();
      eat(')');
      return v;
    }
    assert.equal(typeof t, 'string', `规则语法错位：${rule}`);
    pos += 1;
    // Traefik 的 matcher 形状是 `Name(`arg`)`：名字后面先是一个括号，再是反引号字符串。
    eat('(');
    const arg = peek();
    assert.equal(typeof arg, 'object', `matcher ${t} 的参数必须是反引号字符串：${rule}`);
    pos += 1;
    eat(')');
    return matcher(t, arg.str);
  };
  const parseUnary = () => {
    if (peek() === '!') { eat('!'); return !parseUnary(); }
    return parsePrimary();
  };
  const parseAnd = () => {
    let v = parseUnary();
    while (peek() === '&&') { eat('&&'); const r = parseUnary(); v = v && r; }
    return v;
  };
  const parseOr = () => {
    let v = parseAnd();
    while (peek() === '||') { eat('||'); const r = parseAnd(); v = v || r; }
    return v;
  };
  const value = parseOr();
  assert.equal(pos, tokens.length, `规则没有被完整解析（剩 ${tokens.length - pos} 个 token）：${rule}`);
  return value;
}

/** 某个入口上命中 {host, path} 的 router 名，按优先级从高到低（同优先级保持文件顺序）。 */
function winningRouters(http, { host, path, entryPoint }) {
  return Object.entries(http.routers)
    .filter(([, r]) => (r.entryPoints ?? []).includes(entryPoint))
    .filter(([, r]) => evalRule(r.rule, { host, path }))
    .sort((a, b) => (b[1].priority ?? 0) - (a[1].priority ?? 0))
    .map(([name]) => name);
}

test('#450 A2：管理台入口上 /api/site 命中 admin-auth（不是 admin-deny-api）——允许面与排除列表互补', () => {
  const http = adminRoutesDoc();
  const adminHost = 'admin.fde.erix.vip';
  const onAdmin = (path) => winningRouters(http, { host: adminHost, path, entryPoint: 'adminsecure' });

  // 逐条：白名单里的每条路径，赢家必须是它对应的**允许面**路由（deny 优先级更高，漏一条就被吃掉）。
  for (const [path, expected] of [
    ['/api/site', 'admin-auth'],
    ['/api/auth/login', 'admin-auth'],
    ['/api/me', 'admin-auth'],
    ['/api/admin/users', 'admin-api'],
    ['/', 'admin-spa'],
  ]) {
    assert.equal(onAdmin(path)[0], expected, `${path} 在管理台入口必须命中 ${expected}，实际 ${onAdmin(path)[0]}`);
  }
  // 反方向：白名单之外的 /api/* 仍然被 deny 挡住（不能为了 /api/site 把整条 deny 放宽）。
  for (const path of ['/api/sessions', '/api/internal/claim', '/api/dirs']) {
    assert.equal(onAdmin(path)[0], 'admin-deny-api', `${path} 必须仍被管理台入口的 deny 挡住`);
  }
  // 用户入口不变：/api/site 落到 portal catch-all，/api/admin/* 落到 deny。
  assert.equal(winningRouters(http, { host: 'station.fde.erix.vip', path: '/api/site', entryPoint: 'web' })[0], 'portal');
  assert.equal(winningRouters(http, { host: 'station.fde.erix.vip', path: '/api/admin/users', entryPoint: 'web' })[0], 'admin-deny-user');
});

test('#450 A3：用户面的**两个**入口都必须挂 /api/admin/* 的 deny（8443 也不能漏）', () => {
  // 病根（2026-11-09 真机实测）：deny 只按 `entryPoint`（web）生成，而用户面 HTTPS（websecure = 8443）
  // 是后来加的 ⇒ 8443 上 `/api/admin/*` 直达 portal：无票 401 / FDE 403 / **管理员 200**。
  // 这条判据钉的是「凡按入口生成的安全规则都必须覆盖全部用户入口」，不是某一条路径的具体行为。
  const http = adminRoutesDoc({ secureEntryPoint: 'websecure' });
  const byEntry = (ep) => Object.entries(http.routers)
    .filter(([, r]) => r.rule.includes('PathPrefix(`/api/admin`)') && r.service === 'noop@internal'
      && Array.isArray(r.entryPoints) && r.entryPoints.includes(ep))
    .map(([name]) => name);
  assert.deepEqual(byEntry('web'), ['admin-deny-user'], 'web（8090）必须有 deny');
  assert.deepEqual(byEntry('websecure'), ['admin-deny-user-websecure'], 'websecure（8443）也必须有一条 deny —— 漏了它等于用户入口不设防');
  // ⚠ 安全入口上的 deny **必须带 `tls: {}`**：本仓 websecure 是「逐 router 开 TLS」的形态，
  // 不带 tls 的 router 只匹配明文请求 ⇒ HTTPS 请求不命中 ⇒ deny 形同不存在（第一版真机 401/200 的根因）。
  assert.deepEqual(http.routers['admin-deny-user-websecure'].tls, {}, 'websecure 的 deny 必须带 tls:{}，否则 HTTPS 请求不命中它');
  assert.equal(http.routers['admin-deny-user'].tls, undefined, 'web（明文）入口不带 tls');
  // 两条 deny 的规则 / 优先级 / 中间件必须逐字一致（只有入口名不同）——避免「补了一条但补错了」。
  const a = http.routers['admin-deny-user'];
  const b = http.routers['admin-deny-user-websecure'];
  assert.equal(b.rule, a.rule);
  assert.equal(b.priority, a.priority);
  assert.deepEqual(b.middlewares, a.middlewares);
  assert.equal(b.service, 'noop@internal');
  // 没有 secureEntryPoint 的老部署（单入口）：字节面不许多出路由（既有快照继续成立）。
  const legacy = adminRoutesDoc();
  assert.equal(legacy.routers['admin-deny-user-websecure'], undefined, '单入口部署不得凭空多一条 router');
  // 两个入口同名时不得生成重复 router。
  const same = adminRoutesDoc({ secureEntryPoint: 'web' });
  assert.equal(Object.keys(same.routers).filter((n) => n.startsWith('admin-deny-user')).length, 1, 'entryPoint 与 secureEntryPoint 同名时只能一条');
});

test('#450 A2：允许面与 deny 排除列表**逐条互补**（结构不变量，不依赖某条路径的具体断言）', () => {
  const http = adminRoutesDoc();
  const adminHost = 'admin.fde.erix.vip';
  // 从两条规则里各抽出前缀集合：允许面 = admin-auth 的 PathPrefix 并集；排除面 = deny 的 !PathPrefix 并集。
  const prefixesOf = (rule, negated) => {
    const out = [];
    const re = negated ? /!PathPrefix\(`([^`]+)`\)/g : /(?<!!)PathPrefix\(`([^`]+)`\)/g;
    for (const m of rule.matchAll(re)) out.push(m[1]);
    return out.sort();
  };
  const authRule = http.routers['admin-auth'].rule;
  const denyRule = http.routers['admin-deny-api'].rule;
  const allowed = [...prefixesOf(authRule, false), ...prefixesOf(http.routers['admin-api'].rule, false)].sort();
  const excluded = prefixesOf(denyRule, true);
  assert.deepEqual(excluded, allowed,
    '管理台入口的「允许面」与 deny 的排除列表必须逐条相等：少一条 = deny（300）把允许（200）吃掉');
});

// ---------------------------------------------------------------------------
// 2026-11-06：用户面 HTTPS 入口（`TRAEFIK_SECURE_ENTRYPOINT=websecure` ⇒ 8443）。
// 只挂用户面两类 router（portal + 预览 host）；`internal` 与 LLM 路由**不加**（容器内经 http 直连，
// 给它们 `tls: {}` 会让容器请求当场失败）。
// ---------------------------------------------------------------------------
test('routes：secureEntryPoint 缺省 ⇒ 输出字节不变（老部署不受影响）', () => {
  const base = {
    portalHost: 'station.example.test',
    portalBackendUrl: 'http://127.0.0.1:8080',
    entryPoint: 'web',
    allocations: [],
    sourceRanges: ['10.0.0.0/8'],
  };
  assert.equal(generateTraefikConfig(base), generateTraefikConfig({ ...base, secureEntryPoint: null }));
  assert.equal(generateTraefikConfig(base), generateTraefikConfig({ ...base, secureEntryPoint: '' }));
  assert.match(generateTraefikConfig(base), /entryPoints: \[web\]/, '缺省只有一个入口');
});

test('routes：secureEntryPoint 设了 ⇒ portal 与预览 host **各生成两个独立 router**（TLS 与非 TLS 必须分开）', () => {
  const text = generateTraefikConfig({
    portalHost: 'station.example.test',
    portalBackendUrl: 'http://127.0.0.1:8080',
    entryPoint: 'web',
    secureEntryPoint: 'websecure',
    allocations: [
      { hostname: 'eric-p-22000.example.test', backendUrl: 'http://10.0.0.5:22000' },
    ],
    sourceRanges: ['10.0.0.0/8'],
  });
  // 2026-11-06 真机教训：**不能**写成一个 router 挂 [web, websecure] + tls ——
  // traefik v3.7.13 里带 `tls: {}` 的 router 在**非 TLS entrypoint 上直接不匹配**（回 Traefik 自己的 404），
  // 症状是「https 通了、http 全挂」。所以 TLS 那份必须是独立 router。
  assert.match(text, /    portal:\n      entryPoints: \[web\]\n/, 'portal 的非 TLS router 必须只挂 web');
  assert.match(text, /    portal-secure:\n      entryPoints: \[websecure\]\n/, 'portal 的 TLS router 只挂 websecure');
  assert.match(text, /    portal-secure:[\s\S]{0,200}      tls: \{\}/, 'portal-secure 必须带 tls');
  const prevName = /    (fde-[a-z0-9-]+):\n      entryPoints: \[web\]\n/.exec(text);
  assert.ok(prevName, '预览 router 必须只挂 web');
  assert.match(text, new RegExp(`    ${prevName[1]}-secure:\\n      entryPoints: \\[websecure\\]`), '预览的 TLS router 必须存在');
  assert.match(text, new RegExp(`    ${prevName[1]}-secure:[\\s\\S]{0,240}      tls: \\{\\}`), '预览 TLS router 必须带 tls');
  // 不得再出现「一个 router 挂两个 entrypoint」的写法
  assert.equal((text.match(/entryPoints: \[web, websecure\]/g) ?? []).length, 0, '禁止单 router 双入口（真机 404 的成因）');
  // internal 不挂 secure
  assert.match(text, /    internal:\n      entryPoints: \[web\]\n/, 'internal 不得挂 secure 入口');
  // tls 段只出现在两份 secure router 上
  assert.equal((text.match(/      tls: \{\}/g) ?? []).length, 2, 'tls 段只应出现在两份 secure router');
});

test('routes：secureEntryPoint 走同一个安全 token 白名单（注入面收口）', () => {
  assert.throws(() => generateTraefikConfig({
    portalHost: 'station.example.test',
    portalBackendUrl: 'http://127.0.0.1:8080',
    entryPoint: 'web',
    secureEntryPoint: 'web, evil]',
    allocations: [],
    sourceRanges: ['10.0.0.0/8'],
  }), /entryPoint|token/i);
});
