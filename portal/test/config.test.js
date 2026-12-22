// 单测：config.js F12 —— FDE_IMAGE pin 双轨（issue #27）：prod 拒绝非不可变引用（fail-closed）、
// 两形态放行（repo digest / image ID）、dev 允许 tag 仅警告。
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';

const HEX64 = 'a'.repeat(64);
const PROD = { FDE_DEV_MODE: '0', SESSION_SIGNING_KEY: 'k'.repeat(32) };
const DEV = { FDE_DEV_MODE: '1', SESSION_SIGNING_KEY: 'dev-key' };

test('F12 prod：repo digest 形态（image@sha256:<64hex>）放行', () => {
  const cfg = loadConfig({ ...PROD, FDE_IMAGE: `erix-station/fde:1.0.0-abc@sha256:${HEX64}` });
  assert.equal(cfg.fdeImage, `erix-station/fde:1.0.0-abc@sha256:${HEX64}`);
});

test('F12 prod：image ID 形态（sha256:<64hex>，本地 build 无 RepoDigests）放行', () => {
  const cfg = loadConfig({ ...PROD, FDE_IMAGE: `sha256:${HEX64}` });
  assert.equal(cfg.fdeImage, `sha256:${HEX64}`);
});

test('F12 prod：tag 形态 fail-closed 抛错', () => {
  assert.throws(() => loadConfig({ ...PROD, FDE_IMAGE: 'erix-station/fde:1.0.0' }), /image@sha256/);
});

test('F12 prod：缺省（whoami 占位）同样 fail-closed', () => {
  assert.throws(() => loadConfig({ ...PROD }), /image@sha256/);
});

test('F12 prod：畸形串拒绝——63/65 hex、大写 hex、裸 digest 无前缀', () => {
  assert.throws(() => loadConfig({ ...PROD, FDE_IMAGE: `sha256:${'a'.repeat(63)}` }));
  assert.throws(() => loadConfig({ ...PROD, FDE_IMAGE: `sha256:${'a'.repeat(65)}` }));
  assert.throws(() => loadConfig({ ...PROD, FDE_IMAGE: `sha256:${'A'.repeat(64)}` }));
  assert.throws(() => loadConfig({ ...PROD, FDE_IMAGE: HEX64 })); // 无 sha256: 前缀
});

test('F12 prod（审计 #34 F-D）：lax-accept 收紧——伪 sha256: 尾缀不得通过', () => {
  const bad = [
    `evil-sha256:${HEX64}`,          // 无 @，前缀是任意串
    `repo@evilsha256:${HEX64}`,      // @ 前缀不是 sha256:
    `sha256:${HEX64}x`,              // 结尾多余字符
    `@sha256:${HEX64}`,              // 空引用
    `-bad/name@sha256:${HEX64}`,     // 引用不合法的起始字符
    `erix-station/fde:1.0 @sha256:${HEX64}`, // 引用含空格
    // 评审 A：仅字符集校验会放行的 malformed（docker reference 语法违规）
    `repo//foo@sha256:${HEX64}`,     // 空 path 段
    `repo/:@sha256:${HEX64}`,        // 空 path 段 + 空 tag
    `repo:tag:extra@sha256:${HEX64}`,// tag 中出现第二个冒号
    `repo/FOO@sha256:${HEX64}`,      // path 段大写（repository 必须小写）
    `repo./x@sha256:${HEX64}`,       // path 段以分隔符结尾
    // 评审 B：单标签首段大写——docker 视其为 namespace（须小写），不得借 host 解释放行
    `FOO/bar@sha256:${HEX64}`,
    `Foo/bar@sha256:${HEX64}`,
    // 评审 B 第四轮：host 分支缺外层分组导致「合法 host + :数字 + 非法尾缀」被拆成 port+path 放行
    `registry.example.com:5000x/fde@sha256:${HEX64}`,
    `gcr.io:5000v2/fde@sha256:${HEX64}`,
    `localhost:5000x/fde@sha256:${HEX64}`,
    `192.168.1.1:5000x/fde@sha256:${HEX64}`,
  ];
  for (const img of bad) {
    assert.throws(() => loadConfig({ ...PROD, FDE_IMAGE: img }), /image@sha256/, `应拒绝：${img}`);
  }
});

test('F12 prod（审计 #34 F-D）：合法引用形态不误伤（registry/tag/path）', () => {
  const good = [
    `erix-station/fde:1.0.0-abc@sha256:${HEX64}`,
    `localhost:5000/fde@sha256:${HEX64}`,
    `registry.example.com:8443/ns/sub/fde:v2@sha256:${HEX64}`,
    // 单标签 host + 端口（含 `:` → docker 视为 registry；评审 B 实测的 false-reject 回归）
    `registry:5000/fde@sha256:${HEX64}`,
    `192.168.1.1:5000/fde@sha256:${HEX64}`,
    `myhost:5000/fde@sha256:${HEX64}`,
    `harbor:5000/ns/fde@sha256:${HEX64}`,
    `Localhost:5000/fde@sha256:${HEX64}`,
    `fde@sha256:${HEX64}`,
    `sha256:${HEX64}`,
    // docker 允许 `__` / 多个 `-` 作名称段分隔符（评审 B info：旧模式会误拒，fail-closed 但口径不符）
    `foo__bar@sha256:${HEX64}`,
    `foo--bar@sha256:${HEX64}`,
    `foo.bar@sha256:${HEX64}`,
  ];
  for (const img of good) {
    assert.equal(loadConfig({ ...PROD, FDE_IMAGE: img }).fdeImage, img, `应放行：${img}`);
  }
});

test('F12 dev：tag 允许（仅警告，不抛错）', () => {
  const cfg = loadConfig({ ...DEV, FDE_IMAGE: 'traefik/whoami' });
  assert.equal(cfg.fdeImage, 'traefik/whoami');
});

test('F12 dev：digest 两形态同样放行', () => {
  assert.equal(loadConfig({ ...DEV, FDE_IMAGE: `sha256:${HEX64}` }).fdeImage, `sha256:${HEX64}`);
  assert.equal(
    loadConfig({ ...DEV, FDE_IMAGE: `erix-station/fde:x@sha256:${HEX64}` }).fdeImage,
    `erix-station/fde:x@sha256:${HEX64}`,
  );
});

test('F12 prod：FDE_MEMORY_LIMIT 默认 4g（issue #27 已决），env 覆盖生效', () => {
  assert.equal(loadConfig({ ...PROD, FDE_IMAGE: `sha256:${HEX64}` }).fdeMemoryLimit, '4g');
  assert.equal(
    loadConfig({ ...PROD, FDE_IMAGE: `sha256:${HEX64}`, FDE_MEMORY_LIMIT: '0' }).fdeMemoryLimit,
    '0',
  );
});

// ---------------------------------------------------------------------------
// issue #114：ERIX_SESSION_AUTO_TITLE 默认翻转为关（默认标题改由首条消息截断 + 手工/AI 改名承担）
// ---------------------------------------------------------------------------

test('issue #114：sessionAutoTitle 默认关；仅显式 ERIX_SESSION_AUTO_TITLE=1 开回 #88 行为', () => {
  const base = { ...DEV, FDE_IMAGE: 'traefik/whoami' };
  assert.equal(loadConfig(base).sessionAutoTitle, false, '缺省 → 关（#114 修订）');
  assert.equal(loadConfig({ ...base, ERIX_SESSION_AUTO_TITLE: '0' }).sessionAutoTitle, false);
  assert.equal(loadConfig({ ...base, ERIX_SESSION_AUTO_TITLE: '1' }).sessionAutoTitle, true, '显式 1 → 开');
  assert.equal(loadConfig({ ...base, ERIX_SESSION_AUTO_TITLE: 'yes' }).sessionAutoTitle, false, '非 1 值不视为开');
  assert.equal(loadConfig(base).sessionAutoTitleMinNew, 3, '防抖阈值缺省不变');
});

test('issue #117 phase 1：gateway 配置默认 self，并从环境读取 admin API 和 master key', () => {
  const base = { ...DEV, FDE_IMAGE: 'traefik/whoami' };
  const defaults = loadConfig(base);
  // #677 env 清理：`LLM_GATEWAY_MODE` 已删（只校验不生效；指向外部网关靠 LLM_GATEWAY_HOST/ADMIN_URL）
  assert.equal(defaults.llmGatewayUrl, 'http://127.0.0.1:4100');
  assert.equal(defaults.llmGatewayAdminUrl, 'http://station-litellm:4000');
  assert.equal(defaults.llmGatewayMasterKey, '');

  const configured = loadConfig({
    ...base,
    LLM_GATEWAY_HOST: 'https://gateway.example.test',
    LLM_GATEWAY_ADMIN_URL: 'https://gateway.example.test',
    LLM_GATEWAY_MASTER_KEY: 'sk-test-only',
  });
  assert.equal(configured.llmGatewayUrl, 'https://gateway.example.test');
  assert.equal(configured.llmGatewayAdminUrl, 'https://gateway.example.test');
  assert.equal(configured.llmGatewayMasterKey, 'sk-test-only');
});

test('issue #110：workspace retention 默认 0（永不自动清理），正数显式开启且拒绝负数', () => {
  const base = { ...DEV, FDE_IMAGE: 'traefik/whoami' };
  assert.equal(loadConfig(base).workspaceRetentionDays, 0);
  assert.equal(loadConfig({ ...base, ERIX_WORKSPACE_RETENTION_DAYS: '0' }).workspaceRetentionDays, 0);
  assert.equal(loadConfig({ ...base, ERIX_WORKSPACE_RETENTION_DAYS: '14' }).workspaceRetentionDays, 14);
  assert.equal(loadConfig({ ...base, ERIX_WORKSPACE_RETENTION_DAYS: '-1' }).workspaceRetentionDays, 0);
});

test('PORTAL_INTERNAL_HOSTS：缺省为空，逗号分隔值 trim 并过滤空项', () => {
  const base = { ...DEV, FDE_IMAGE: 'traefik/whoami' };
  assert.deepEqual(loadConfig(base).portalInternalHosts, []);
  assert.deepEqual(
    loadConfig({
      ...base,
      PORTAL_INTERNAL_HOSTS: ' tailnet-host, , internal.example.test ,, ',
    }).portalInternalHosts,
    ['tailnet-host', 'internal.example.test'],
  );
});

// ---------------------------------------------------------------------------
// issue #450 / feat-261105-01：管理台独立入口的配置面（host / 端口 / 来源白名单 / 对外 URL）。
// 判据都能红：默认值、显式覆盖、非法形态回退、空清单不挂中间件。
// ---------------------------------------------------------------------------

const ADMIN_BASE = { ...DEV, FDE_IMAGE: 'traefik/whoami' };

test('#450 adminHost：缺省 = admin.<BASE_DOMAIN>；ADMIN_PUBLIC_HOST 显式覆盖优先', () => {
  assert.equal(loadConfig(ADMIN_BASE).adminHost, 'admin.localhost');
  assert.equal(loadConfig({ ...ADMIN_BASE, BASE_DOMAIN: 'fde.erix.vip' }).adminHost, 'admin.fde.erix.vip');
  // 显式值优先（现网 admin.fde.erix.vip 就是这条路径）
  assert.equal(
    loadConfig({ ...ADMIN_BASE, BASE_DOMAIN: 'fde.erix.vip', ADMIN_PUBLIC_HOST: 'ops-admin.fde.erix.vip' }).adminHost,
    'ops-admin.fde.erix.vip',
  );
  // 空白字符串视为未设（compose 里 `ADMIN_PUBLIC_HOST: ${ADMIN_PUBLIC_HOST:-}` 注入的就是空串）
  assert.equal(
    loadConfig({ ...ADMIN_BASE, BASE_DOMAIN: 'fde.erix.vip', ADMIN_PUBLIC_HOST: '   ' }).adminHost,
    'admin.fde.erix.vip',
  );
});

test('#450 adminHost：非法形态**回退默认值并 warn**（不新增错误码、不拦启动）', () => {
  const bad = [
    'ADMIN.fde.erix.vip',        // 大写：hostname grammar 不收（与预览域名同口径）
    'admin_x.fde.erix.vip',      // 下划线
    'admin..fde.erix.vip',       // 空标签
    '-admin.fde.erix.vip',       // 标签以连字符开头
    `${'a'.repeat(64)}.fde.erix.vip`, // 单标签 > 63
    'admin.fde.erix.vip\nX-Injected: 1', // 换行（YAML 注入面）
  ];
  const origWarn = console.warn;
  const warns = [];
  console.warn = (msg) => warns.push(String(msg));
  try {
    for (const value of bad) {
      const cfg = loadConfig({ ...ADMIN_BASE, BASE_DOMAIN: 'fde.erix.vip', ADMIN_PUBLIC_HOST: value });
      assert.equal(cfg.adminHost, 'admin.fde.erix.vip', `非法 ADMIN_PUBLIC_HOST=${JSON.stringify(value)} 必须回退默认`);
    }
  } finally {
    console.warn = origWarn;
  }
  assert.ok(warns.some((m) => m.includes('ADMIN_PUBLIC_HOST')), '回退必须留下 warn（静默回退等于让人以为配置生效了）');
});

test('#450 adminPort：默认 9443，TRAEFIK_ADMIN_PORT 覆盖；非法值回退默认', () => {
  assert.equal(loadConfig(ADMIN_BASE).adminPort, 9443);
  assert.equal(loadConfig({ ...ADMIN_BASE, TRAEFIK_ADMIN_PORT: '8444' }).adminPort, 8444);
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    assert.equal(loadConfig({ ...ADMIN_BASE, TRAEFIK_ADMIN_PORT: '70000' }).adminPort, 9443);
    assert.equal(loadConfig({ ...ADMIN_BASE, TRAEFIK_ADMIN_PORT: '0' }).adminPort, 9443);
    assert.equal(loadConfig({ ...ADMIN_BASE, TRAEFIK_ADMIN_PORT: 'abc' }).adminPort, 9443);
    assert.equal(loadConfig({ ...ADMIN_BASE, TRAEFIK_ADMIN_PORT: '' }).adminPort, 9443);
  } finally {
    console.warn = origWarn;
  }
});

test('#450 adminIpAllowlist：空 = 空数组（不挂 ipAllowList）；非空 = trim 后的 CIDR 数组', () => {
  assert.deepEqual(loadConfig(ADMIN_BASE).adminIpAllowlist, []);
  assert.deepEqual(loadConfig({ ...ADMIN_BASE, ADMIN_IP_ALLOWLIST: '  ,  ' }).adminIpAllowlist, []);
  assert.deepEqual(
    loadConfig({ ...ADMIN_BASE, ADMIN_IP_ALLOWLIST: ' 100.64.0.0/10 , 10.0.0.0/8 ,, ' }).adminIpAllowlist,
    ['100.64.0.0/10', '10.0.0.0/8'],
  );
});

test('#450 adminIpAllowlist：单个非法条目被丢弃并 warn；全部非法 ⇒ 明确 warn「入口不再受限」', () => {
  const origWarn = console.warn;
  const warns = [];
  console.warn = (msg) => warns.push(String(msg));
  try {
    assert.deepEqual(
      loadConfig({ ...ADMIN_BASE, ADMIN_IP_ALLOWLIST: 'nope,10.1.0.0/16,300.0.0.0/8' }).adminIpAllowlist,
      ['10.1.0.0/16'],
    );
    assert.ok(warns.some((m) => m.includes('nope')), '非法条目必须点名 warn');
    assert.deepEqual(loadConfig({ ...ADMIN_BASE, ADMIN_IP_ALLOWLIST: 'nope' }).adminIpAllowlist, []);
    assert.ok(
      warns.some((m) => m.includes('不挂 ipAllowList')),
      '全部条目非法时必须显式告知「管理台入口对任何来源放行」——这条的安全含义不能靠人推',
    );
  } finally {
    console.warn = origWarn;
  }
});

test('#450 adminPublicBaseUrl：https + adminHost + 端口；443 时不带端口（与 websecure 同口径）', () => {
  assert.equal(loadConfig({ ...ADMIN_BASE, BASE_DOMAIN: 'fde.erix.vip' }).adminPublicBaseUrl, 'https://admin.fde.erix.vip:9443');
  assert.equal(
    loadConfig({ ...ADMIN_BASE, BASE_DOMAIN: 'fde.erix.vip', TRAEFIK_ADMIN_PORT: '443' }).adminPublicBaseUrl,
    'https://admin.fde.erix.vip',
  );
  // 管理台 URL 的推导**不得**污染用户面 URL（后者有字节快照钉着）
  const cfg = loadConfig({ ...ADMIN_BASE, BASE_DOMAIN: 'fde.erix.vip', TRAEFIK_ENTRYPOINT: 'websecure', TRAEFIK_WEBSECURE_PORT: '8443' });
  assert.equal(cfg.portalPublicBaseUrl, 'https://station.fde.erix.vip:8443');
  assert.equal(cfg.adminPublicBaseUrl, 'https://admin.fde.erix.vip:9443');
});

test('#450 traefikAdminEntryPoint：默认 adminsecure，env 可覆盖', () => {
  assert.equal(loadConfig(ADMIN_BASE).traefikAdminEntryPoint, 'adminsecure');
  assert.equal(loadConfig({ ...ADMIN_BASE, TRAEFIK_ADMIN_ENTRYPOINT: 'adminx' }).traefikAdminEntryPoint, 'adminx');
});

// ---- issue #1163 Milestone B：防火墙 reconciler 的配置面 ----
test('#1163 FIREWALL_ENABLED：默认 true；0/1 严格；非法值回落默认 + warn', () => {
  assert.equal(loadConfig(ADMIN_BASE).firewallEnabled, true, '缺省默认开');
  assert.equal(loadConfig({ ...ADMIN_BASE, FIREWALL_ENABLED: '1' }).firewallEnabled, true);
  assert.equal(loadConfig({ ...ADMIN_BASE, FIREWALL_ENABLED: '0' }).firewallEnabled, false);
  const origWarn = console.warn;
  const warns = [];
  console.warn = (msg) => warns.push(String(msg));
  try {
    assert.equal(loadConfig({ ...ADMIN_BASE, FIREWALL_ENABLED: 'nope' }).firewallEnabled, true, '非法值按默认 true');
    assert.ok(warns.some((m) => m.includes('FIREWALL_ENABLED')));
  } finally {
    console.warn = origWarn;
  }
});

test('#1163 firewallRulesDir / firewallRulesFile：默认 /etc/traefik/firewall + rules.v4，env 可覆盖', () => {
  const cfg = loadConfig(ADMIN_BASE);
  assert.equal(cfg.firewallRulesDir, '/etc/traefik/firewall');
  assert.equal(cfg.firewallRulesFile, 'rules.v4');
  assert.equal(loadConfig({ ...ADMIN_BASE, FIREWALL_RULES_DIR: '/var/fw' }).firewallRulesDir, '/var/fw');
  assert.equal(loadConfig({ ...ADMIN_BASE, FIREWALL_RULES_FILE: 'rules.custom.v4' }).firewallRulesFile, 'rules.custom.v4');
});

test('#1163 FIREWALL_INTRANET_CIDRS：合法多条（去重）、非法条目丢弃 warn、空 ⇒ []', () => {
  assert.deepEqual(loadConfig(ADMIN_BASE).firewallIntranetCidrs, [], '缺省空 ⇒ []');
  assert.deepEqual(
    loadConfig({ ...ADMIN_BASE, FIREWALL_INTRANET_CIDRS: '192.168.10.0/24,10.10.0.0/16' }).firewallIntranetCidrs,
    ['192.168.10.0/24', '10.10.0.0/16'],
  );
  // 去重（同一网络地址不同写法归一后去重）
  assert.deepEqual(
    loadConfig({ ...ADMIN_BASE, FIREWALL_INTRANET_CIDRS: '192.168.10.0/24,192.168.10.0/24' }).firewallIntranetCidrs,
    ['192.168.10.0/24'],
  );
  const origWarn = console.warn;
  const warns = [];
  console.warn = (msg) => warns.push(String(msg));
  try {
    assert.deepEqual(
      loadConfig({ ...ADMIN_BASE, FIREWALL_INTRANET_CIDRS: 'bogus,192.168.10.0/24,300.0.0.0/8' }).firewallIntranetCidrs,
      ['192.168.10.0/24'],
    );
    assert.ok(warns.some((m) => m.includes('bogus')), '非法条目必须点名 warn');
  } finally {
    console.warn = origWarn;
  }
});

test('#1163 ipamPools：默认取 DEFAULT_IPAM_POOLS，env 越界覆盖 fail-closed', () => {
  assert.equal(loadConfig(ADMIN_BASE).ipamPools.default.cidr, '10.200.0.0/16');
  assert.equal(loadConfig(ADMIN_BASE).ipamPools.large.cidr, '10.201.0.0/16');
  // 越界覆盖（不在 baseline 保留段 10.200.0.0/16 内）⇒ resolveIpamPools fail-closed 抛错。
  assert.throws(() => loadConfig({ ...ADMIN_BASE, IPAM_POOL_DEFAULT: '10.210.0.0/16' }), /IPAM_POOL_DEFAULT|ipam_pool_env_invalid/);
});

test('#1237 切片 2a-2 mcpLogRetentionDays：默认 30；0 = 永久保留；空串/非法值回落 30 + warn', () => {
  assert.equal(loadConfig(ADMIN_BASE).mcpLogRetentionDays, 30, '缺省 30 天');
  assert.equal(loadConfig({ ...ADMIN_BASE, MCP_LOG_RETENTION_DAYS: '0' }).mcpLogRetentionDays, 0, '0 = 永久保留');
  assert.equal(loadConfig({ ...ADMIN_BASE, MCP_LOG_RETENTION_DAYS: '7' }).mcpLogRetentionDays, 7);
  assert.equal(loadConfig({ ...ADMIN_BASE, MCP_LOG_RETENTION_DAYS: ' 14 ' }).mcpLogRetentionDays, 14, '两侧空白被 trim');
  // 空串（compose env_file 里写了键却没填）⇒ 回落默认，**不是** 0
  assert.equal(loadConfig({ ...ADMIN_BASE, MCP_LOG_RETENTION_DAYS: '' }).mcpLogRetentionDays, 30);
  assert.equal(loadConfig({ ...ADMIN_BASE, MCP_LOG_RETENTION_DAYS: '   ' }).mcpLogRetentionDays, 30);

  const origWarn = console.warn;
  const warns = [];
  console.warn = (msg) => warns.push(String(msg));
  try {
    for (const bad of ['-1', '1.5', 'abc', '1e999', '30d']) {
      assert.equal(loadConfig({ ...ADMIN_BASE, MCP_LOG_RETENTION_DAYS: bad }).mcpLogRetentionDays, 30, `${bad} ⇒ 30`);
    }
    assert.ok(warns.some((m) => m.includes('MCP_LOG_RETENTION_DAYS')), '非法值必须点名 warn');
  } finally {
    console.warn = origWarn;
  }
});
