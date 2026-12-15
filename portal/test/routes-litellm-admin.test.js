// issue #1193：LiteLLM 管理面 host `litellm.<base>` 的 Traefik 路由（含内置 UI `/ui`）。
// 钉具体字面期望：双 router（web + secure）、rule 逐字、无 middlewares、独立 service llm-admin-gateway。
// 用单测断言文本，不引 YAML parser、不用脚本闸审语义（与 routes.test.js 同一口径）。
import test from 'node:test';
import assert from 'node:assert/strict';

import { generateTraefikConfig } from '../src/routes.js';
import { assertRenderedRouteText, reservedPlatformHosts } from '../src/routebackends.js';
import { loadConfig } from '../src/config.js';

// 共用入参：与 routes.test.js 的 base 同形（单入口 web，admin 段开但 allowlist 空）。
const BASE = {
  portalHost: 'station.localhost',
  portalBackendUrl: 'http://127.0.0.1:18080',
  entryPoint: 'web',
  allocations: [],
  sourceRanges: [],
  adminHost: 'admin.localhost',
  adminEntryPoint: 'adminsecure',
  adminIpAllowlist: [],
};

test('#1193 生成双 router：litellm-admin(web) + litellm-admin-secure(websecure, tls)，rule 逐字、无 middlewares', () => {
  const text = generateTraefikConfig({
    ...BASE,
    secureEntryPoint: 'websecure',
    llmAdminHost: 'litellm.fde.erix.vip',
    llmGatewayUrl: 'http://127.0.0.1:4100',
  });
  const lines = text.split('\n');

  // router 块逐字：web 一条不带 tls。
  assert.ok(
    lines.includes('    litellm-admin:'),
    'web 入口的 litellm-admin router 必须存在',
  );
  assert.ok(
    lines.includes('      entryPoints: [web]'),
    'litellm-admin 必须挂 web 入口',
  );
  // 两个 router 的 rule 行逐字（双引号包裹是 yq 的产物）。
  const ruleLine = '      rule: "Host(`litellm.fde.erix.vip`)"';
  assert.ok(
    lines.filter((l) => l === ruleLine).length >= 2,
    'web 与 secure 两条 router 的 rule 行都必须逐字等于 Host(`litellm.fde.erix.vip`)',
  );

  // secure router：挂 websecure + 紧邻下一行 tls: {}。
  assert.ok(lines.includes('    litellm-admin-secure:'), 'secure 入口的 litellm-admin-secure router 必须存在');
  const secureIdx = lines.indexOf('    litellm-admin-secure:');
  assert.ok(secureIdx >= 0);
  assert.ok(lines[secureIdx + 1] === '      entryPoints: [websecure]', 'secure router 必须挂 websecure');
  assert.ok(lines.includes('      tls: {}'), 'secure router 必须带 tls: {}');
  // secure router 块内：entryPoints、rule、priority、service、tls 顺序逐字。
  assert.deepEqual(
    lines.slice(secureIdx, secureIdx + 6),
    [
      '    litellm-admin-secure:',
      '      entryPoints: [websecure]',
      ruleLine,
      '      priority: 200',
      '      service: llm-admin-gateway',
      '      tls: {}',
    ],
    'litellm-admin-secure router 块必须逐字成立',
  );
  // web router 块逐字（不带 tls）。
  const webIdx = lines.indexOf('    litellm-admin:');
  assert.ok(webIdx >= 0);
  assert.deepEqual(
    lines.slice(webIdx, webIdx + 5),
    [
      '    litellm-admin:',
      '      entryPoints: [web]',
      ruleLine,
      '      priority: 200',
      '      service: llm-admin-gateway',
    ],
    'litellm-admin(web) router 块必须逐字成立且不带 tls',
  );
  // 确认 web 块紧跟的是下一个 router/段，不是 tls（web 不带 tls）。
  assert.notEqual(lines[webIdx + 5], '      tls: {}', 'web 入口 router 不能带 tls（带 tls 会从 web 消失）');

  // 两个管理面 router 块里都没有 middlewares 行（不注入、不加 ClientIP）。
  // litellm-admin 是最后一个 router，紧接 `  middlewares:` 段头 ⇒ 取两者之间即恰好覆盖两个 router 块。
  const mwSectionIdx = lines.indexOf('  middlewares:');
  const adminRouterLines = lines.slice(webIdx, mwSectionIdx);
  assert.ok(
    !adminRouterLines.some((l) => l.trim().startsWith('middlewares:')),
    '#1193：管理面两个 router 都不能带 middlewares（Authorization 透传，鉴权归 LiteLLM）',
  );
  assert.ok(mwSectionIdx > webIdx, 'sanity：middlewares 段头必须在 litellm-admin 之后');
});

test('#1193 service：新建 llm-admin-gateway，url 逐字 = http://127.0.0.1:4100 且带 flushInterval 100ms', () => {
  const text = generateTraefikConfig({
    ...BASE,
    llmAdminHost: 'litellm.fde.erix.vip',
    llmGatewayUrl: 'http://127.0.0.1:4100',
  });
  const lines = text.split('\n');
  const svcIdx = lines.indexOf('    llm-admin-gateway:');
  assert.ok(svcIdx >= 0, 'service llm-admin-gateway 必须存在');
  assert.deepEqual(
    lines.slice(svcIdx, svcIdx + 6),
    [
      '    llm-admin-gateway:',
      '      loadBalancer:',
      '        servers:',
      '          - url: "http://127.0.0.1:4100"',
      '        responseForwarding:',
      '          flushInterval: 100ms',
    ],
    'llm-admin-gateway service 必须逐字成立（含 flushInterval）',
  );
  // 不复用 llm-gateway：主动态配置里不应出现独立的 `llm-gateway:` service 定义。
  assert.ok(!lines.includes('    llm-gateway:'), '主动态配置不得定义 llm-gateway（那条属于 llm-routes.yml）');
});

test('#1193 缺省/空串 llmAdminHost ⇒ 输出完全没有 litellm-admin（与不传新参数逐字相等）', () => {
  const withoutParam = generateTraefikConfig({ ...BASE });
  const withEmpty = generateTraefikConfig({ ...BASE, llmAdminHost: '', llmGatewayUrl: 'http://127.0.0.1:4100' });
  const withNull = generateTraefikConfig({ ...BASE, llmAdminHost: null, llmGatewayUrl: 'http://127.0.0.1:4100' });
  assert.ok(!withoutParam.includes('litellm-admin'), '缺省不生成');
  assert.ok(!withEmpty.includes('litellm-admin'), '空串不生成');
  assert.ok(!withNull.includes('litellm-admin'), 'null 不生成');
  // 与改动前的入参（不传新参数）逐字相等 ⇒ 老部署 routes.yml 字节不变。
  assert.equal(withEmpty, withoutParam, '空串入参的输出必须与完全不传新参数逐字相等');
  assert.equal(withNull, withoutParam, 'null 入参的输出必须与完全不传新参数逐字相等');
});

test('#1193 非法 llmAdminHost（含换行）抛错；llmGatewayUrl 非法/缺失抛错', () => {
  assert.throws(
    () => generateTraefikConfig({
      ...BASE,
      llmAdminHost: 'litellm.fde.erix.vip\nbad',
      llmGatewayUrl: 'http://127.0.0.1:4100',
    }),
    /invalid llm admin hostname/,
  );
  // 给了 host 但网关 URL 非法 ⇒ assertHttpUrl 抛错。
  assert.throws(
    () => generateTraefikConfig({
      ...BASE,
      llmAdminHost: 'litellm.fde.erix.vip',
      llmGatewayUrl: 'ftp://127.0.0.1:4100',
    }),
    /http\/https|llmGatewayUrl/,
  );
  // 给了 host 但网关 URL 缺失（null）⇒ 抛错。
  assert.throws(
    () => generateTraefikConfig({
      ...BASE,
      llmAdminHost: 'litellm.fde.erix.vip',
      llmGatewayUrl: null,
    }),
    /llmGatewayUrl/,
  );
});

test('#1193 reservedPlatformHosts 纳入 llmAdminHost；assertRenderedRouteText 接受 Host(litellm.<base>)', () => {
  const cfg = {
    baseDomain: 'fde.erix.vip',
    portalHost: 'station.fde.erix.vip',
    portalInternalHosts: [],
    portalBackendUrl: 'http://127.0.0.1:18080',
    adminHost: 'admin.fde.erix.vip',
    llmHost: 'llm.fde.erix.vip',
    llmGatewayUrl: 'http://127.0.0.1:4100',
    llmAdminHost: 'litellm.fde.erix.vip',
  };
  // 保留集合必须含 litellm host（否则 Host(litellm...) 会被当非预览 host 拒绝）。
  assert.ok(reservedPlatformHosts(cfg).has('litellm.fde.erix.vip'));

  const text = [
    'http:',
    '  routers:',
    '    litellm-admin:',
    '      entryPoints: [web]',
    '      rule: "Host(`litellm.fde.erix.vip`)"',
    '      priority: 200',
    '      service: llm-admin-gateway',
    '  services:',
    '    llm-admin-gateway:',
    '      loadBalancer:',
    '        servers:',
    '          - url: "http://127.0.0.1:4100"',
    '        responseForwarding:',
    '          flushInterval: 100ms',
    '',
  ].join('\n');
  // 不抛错即视为通过（Host 在保留集合、url === llmGatewayUrl）。
  assert.equal(assertRenderedRouteText(text, cfg), true);
});

test('#1193 config：缺省 litellm.<BASE_DOMAIN>；LLM_ADMIN_HOST 覆盖；都缺省 ⇒ 空串', () => {
  assert.equal(loadConfig({ BASE_DOMAIN: 'x.y' }).llmAdminHost, 'litellm.x.y');
  // 显式 LLM_ADMIN_HOST 覆盖缺省。
  assert.equal(
    loadConfig({ BASE_DOMAIN: 'x.y', LLM_ADMIN_HOST: 'litellm.example.test' }).llmAdminHost,
    'litellm.example.test',
  );
  // 无 BASE_DOMAIN 且无 LLM_ADMIN_HOST ⇒ 空串（⇒ 不生成路由）。
  assert.equal(loadConfig({}).llmAdminHost, '');
  // 即便 BASE_DOMAIN 缺省，显式 LLM_ADMIN_HOST 仍生效。
  assert.equal(loadConfig({ LLM_ADMIN_HOST: 'litellm.z.w' }).llmAdminHost, 'litellm.z.w');
});
