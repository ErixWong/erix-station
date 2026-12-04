// portal/test/market-mcp.test.js —— MCP 通道的 portal 侧判据（issue #608，契约 docs/design/mcp-integration.md）
//
// 为什么单独一个文件而不是塞进 market.test.js：那支用的是「尽量像真 SQL」的 FakePool，
// 已经 1000+ 行；MCP 的读面（槽位、加密值、内部通道）要另一组表，混进去会让两支测试互相牵制。
// 这里用一个**只认本文件需要的 SQL 形状**的小 fake：遇到不认识的 SQL 直接抛，缺 handler 不会静默。
//
// 覆盖（对应契约 §11 的 portal 部分）：
//   MC-1  MCP 字段面负例（transport / command / url / exposure / lifecycle / reason / resident）
//   MC-2  槽位矩阵（secret+context、stdio+header、http+env、保留名、重名、超限）
//   MC-3  发布：合法 MCP 条目落库（manifest 带 transport）、不写 capability_files
//   MC-4  发布闸门：配置不全不能发布（mcp_config_incomplete）
//   MC-5  安装：不落盘（disk='none'）、不碰 skills 目录
//   MC-6  启用：缺必填槽 ⇒ 409 capability_secret_missing（details.missing），补齐后可启用
//   MC-7  凭据只写不读：listSlots 回 has_value，**没有任何字段承载值**
//   MC-8  解析（内部通道）：只取 published && enabled && 非 hidden；fde 覆盖 global；缺槽进 missing
//   MC-9  skill 红色形状：detached:true ⇒ 400 capability_package_shape（反向：去掉该形状则通过）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, afterEach } from 'node:test';

import {
  MarketError, MCP_LIMITS, installCapability, listCapabilitiesForFde, listMcpServersForFde, listSlots, publishItem,
  missingRequiredSlotsForEnable, resolveMcpServersForFde, setCapabilityEnabled, setItemState, setSlotValues, updateItem, validateBundle,
  assertPlatformResidentTransport, validateMcpFields, readToolsCacheState, recordToolsCache,
} from '../src/market.js';


// ---- 夹具生命周期：mkdtemp 与注册 rm 必须在同一条用例内闭环（#880）----
// 本文件建的每一个 /tmp 目录都进 tmpDirs；漏一个就会在 /tmp 留下 mcp-market-*，
// 而 scripts/check-tmp-hygiene.mjs 正是数这个名字（增量口径：本轮新增必须为 0）。
const tmpDirs = [];
function trackTmp(dir) {
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    // rmSync 必须是真语句：注释掉它 while 就空转成死循环（#880 批一踩过）。
    // force 是本文件特有需求：MC-5/6/7 自己已在 `finally` 里 rm 了同一个 root，
    // 这里再清一次必须容忍「已经没了」（别处漏注册仍会被 #875 的闸当场抱住）。
    fs.rmSync(tmpDirs.pop(), { recursive: true, force: true, maxRetries: 3 });
  }
});


// ---------------------------------------------------------------------------
// 最小 fake：只认本文件用到的 SQL 形状
// ---------------------------------------------------------------------------

class McpFake {
  constructor() {
    this.items = [];
    this.files = new Map();
    this.installs = new Map();
    this.params = new Map();
    this.values = new Map();
    this.revisions = new Map();
    this.outbox = [];
    this.seq = 0;
  }

  paramsOf(itemId) { return [...this.params.values()].filter((p) => p.item_id === itemId); }

  /** `withTransaction` 需要 connect()/release()：fake 是单连接语义（同进程串行，够用）。 */
  async connect() {
    return { query: (sql, params) => this.query(sql, params), release: () => {} };
  }

  async query(sql, params = []) {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(s)) return { rows: [] };

    if (s.includes('INSERT INTO capability_items')) {
      const it = {
        id: `item-${++this.seq}`, kind: params[0], slug: params[1], name: params[2], summary: params[3],
        when_to_use: params[4], description_md: params[5], version: params[6], author: params[7],
        tags: params[8], license: params[9], state: params[10], manifest: JSON.parse(params[11]),
        security_score: params[12], security_warnings: JSON.parse(params[13]), created_by: params[14],
        published_at: params[10] === 'published' ? new Date() : null, retired_at: null,
        created_at: new Date(), updated_at: new Date(),
      };
      this.items.push(it);
      return { rows: [it] };
    }
    if (s.includes('FROM capability_items WHERE slug = $1')) {
      const it = this.items.find((x) => x.slug === params[0]);
      return { rows: it ? [it] : [] };
    }
    if (s.includes('FROM capability_items WHERE id = $1')) {
      const it = this.items.find((x) => x.id === params[0]);
      return { rows: it ? [it] : [] };
    }
    if (s.includes('SELECT inst.version, inst.enabled, inst.installed_at, inst.updated_at')) {
      const inst = [...this.installs.values()].find((x) => x.fde_id === params[0]
        && this.items.find((i) => i.id === x.item_id)?.slug === params[1]);
      return { rows: inst ? [{ version: inst.version, enabled: inst.enabled, installed_at: new Date(), updated_at: new Date() }] : [] };
    }
    if (s.includes('SELECT kind, manifest FROM capability_items')) {
      const it = this.items.find((x) => x.id === params[0]);
      return { rows: it ? [{ kind: it.kind, manifest: it.manifest }] : [] };
    }
    if (s.includes('SELECT id FROM capability_items WHERE slug')) {
      const it = this.items.find((x) => x.slug === params[0]);
      return { rows: it ? [{ id: it.id }] : [] };
    }
    if (s.includes('UPDATE capability_items') && s.includes('state = $2')) {
      const it = this.items.find((x) => x.id === params[0]);
      if (!it) return { rows: [] };
      it.state = params[1];
      return { rows: [it] };
    }
    if (s.includes('count(*)::int AS n FROM capability_files')) {
      return { rows: [{ n: [...this.files.keys()].filter((k) => k.startsWith(`${params[0]}|`)).length }] };
    }

    if (s.includes('DELETE FROM capability_params WHERE item_id')) {
      for (const [k, v] of [...this.params]) if (v.item_id === params[0]) this.params.delete(k);
      return { rows: [] };
    }
    if (s.includes('INSERT INTO capability_params')) {
      this.params.set(`${params[0]}|${params[1]}`, {
        item_id: params[0], name: params[1], kind: params[2], inject: params[3],
        required: params[4], description: params[5],
      });
      return { rows: [] };
    }
    if (s.includes('SELECT name, kind, inject, required, description FROM capability_params')) {
      return { rows: this.paramsOf(params[0]) };
    }
    if (s.includes('SELECT name, kind, inject, required FROM capability_params')) {
      return { rows: this.paramsOf(params[0]).map(({ name, kind, inject, required }) => ({ name, kind, inject, required })) };
    }
    if (s.includes('SELECT name, inject, required FROM capability_params')) {
      return { rows: this.paramsOf(params[0]).map(({ name, inject, required }) => ({ name, inject, required })) };
    }
    if (s.includes('SELECT name, kind FROM capability_params')) {
      return { rows: this.paramsOf(params[0]).map(({ name, kind }) => ({ name, kind })) };
    }

    if (s.includes('INSERT INTO capability_param_values')) {
      const [itemId, name, scope, fdeId, blob, actorId] = params;
      this.values.set(`${itemId}|${name}|${scope}|${fdeId ?? ''}`, {
        item_id: itemId, name, scope, fde_id: fdeId ?? null, value_plain: blob,
        updated_by: actorId ?? null, updated_at: new Date(),
      });
      return { rows: [] };
    }
    if (s.includes('DELETE FROM capability_param_values')) {
      const [itemId, name, scope] = params;
      const fdeId = s.includes('fde_id = $4') ? params[3] : null;
      this.values.delete(`${itemId}|${name}|${scope}|${fdeId ?? ''}`);
      return { rows: [] };
    }
    if (s.includes('SELECT name, scope, fde_id, value_plain FROM capability_param_values')) {
      const [itemId, fdeId] = params;
      return { rows: [...this.values.values()].filter((v) => v.item_id === itemId && (v.scope === 'global' || v.fde_id === fdeId)) };
    }
    if (s.includes('SELECT name, fde_id, updated_at FROM capability_param_values')) {
      return { rows: [...this.values.values()].filter((v) => v.item_id === params[0] && v.scope === 'fde') };
    }
    if (s.includes('FROM capability_params p LEFT JOIN capability_param_values v')) {
      const itemId = params[0];
      return {
        rows: this.paramsOf(itemId).map((p) => {
          const v = this.values.get(`${itemId}|${p.name}|global|`);
          return {
            name: p.name, kind: p.kind, inject: p.inject, required: p.required, description: p.description,
            scope: v ? 'global' : null, fde_id: null, updated_at: v?.updated_at ?? null,
            updated_by: v?.updated_by ?? null, has_value: Boolean(v),
          };
        }),
      };
    }
    if (s.includes('SELECT p.item_id, p.name, EXISTS')) {
      const fdeId = params[0];
      const ids = params[1];
      const rows = [];
      for (const id of ids) {
        for (const p of this.paramsOf(id).filter((x) => x.required)) {
          const has = [...this.values.values()].some((v) => v.item_id === id && v.name === p.name
            && (v.scope === 'global' || v.fde_id === fdeId));
          rows.push({ item_id: id, name: p.name, has_value: has });
        }
      }
      return { rows };
    }

    if (s.includes('UPDATE fde_capability_installs SET enabled')) {
      const inst = this.installs.get(`${params[0]}|${params[1]}`);
      if (inst) inst.enabled = params[2];
      return { rows: inst ? [{ version: inst.version, enabled: inst.enabled }] : [] };
    }
    if (s.includes('SELECT id, slug FROM capability_items WHERE slug = ANY')) {
      const slugs = params[0] ?? [];
      return { rows: this.items.filter((i) => slugs.includes(i.slug)).map((i) => ({ id: i.id, slug: i.slug })) };
    }
    if (s.includes('INSERT INTO fde_capability_installs')) {
      this.installs.set(`${params[0]}|${params[1]}`, {
        fde_id: params[0], item_id: params[1], version: params[2], enabled: params[3],
      });
      return { rows: [] };
    }
    if (s.includes('count(*)::int AS n FROM fde_capability_installs')) {
      const kind = params[1] ?? 'skill';
      const n = [...this.installs.values()].filter((x) => {
        if (x.fde_id !== params[0] || !x.enabled) return false;
        return (this.items.find((i) => i.id === x.item_id)?.kind ?? 'skill') === kind;
      }).length;
      return { rows: [{ n }] };
    }
    if (s.includes('FROM fde_capability_installs inst') && s.includes("i.kind = 'skill'")) {
      const rows = [...this.installs.values()]
        .filter((x) => x.fde_id === params[0])
        .map((x) => ({ inst: x, item: this.items.find((i) => i.id === x.item_id) }))
        .filter(({ item }) => item && item.kind === 'skill' && item.state === 'published')
        .sort((a, b) => (a.item.slug < b.item.slug ? -1 : 1))
        .map(({ inst, item }) => ({
          slug: item.slug, name: item.name, summary: item.summary,
          when_to_use: item.when_to_use, manifest: item.manifest, enabled: inst.enabled,
        }));
      return { rows };
    }
    if (s.includes('FROM fde_capability_installs inst') && s.includes("i.kind = 'mcp'")) {
      const rows = [...this.installs.values()]
        .filter((x) => x.fde_id === params[0] && x.enabled)
        .map((x) => this.items.find((i) => i.id === x.item_id))
        .filter((i) => i && i.kind === 'mcp' && i.state === 'published')
        .sort((a, b) => (a.slug < b.slug ? -1 : 1))
        .map((i) => ({ slug: i.slug, name: i.name, summary: i.summary, manifest: i.manifest }));
      return { rows };
    }
    if (s.includes('INSERT INTO materialize_revisions')) {
      const next = (this.revisions.get(params[0]) ?? 0) + 1;
      this.revisions.set(params[0], next);
      return { rows: [{ revision: next }] };
    }
    if (s.includes('INSERT INTO materialize_outbox')) {
      this.outbox.push({ fde_id: params[0], op: params[1], revision: params[2] });
      return { rows: [] };
    }
    // #946 3b：启用闸对 platform 条目改走管理面 `listPlatformCredentials`（看凭据文件在不在）。
    if (s.includes("FROM capability_items WHERE kind = 'mcp' AND state = 'published' AND manifest->>'resident' = 'platform'")) {
      return { rows: this.items
        .filter((i) => i.kind === 'mcp' && i.state === 'published' && i.manifest?.resident === 'platform')
        .sort((a, b) => (a.slug < b.slug ? -1 : 1))
        .map((i) => ({ id: i.id, slug: i.slug })) };
    }
    if (s.includes('SELECT name, required FROM capability_params WHERE item_id = $1 ORDER BY name')) {
      return { rows: this.paramsOf(params[0])
        .map(({ name, required }) => ({ name, required }))
        .sort((a, b) => (a.name < b.name ? -1 : 1)) };
    }
    // #946 2b 必修③：updateItem 事务内查既有槽位（有行 ⇒ 400）。
    if (s.includes('SELECT 1 AS one FROM capability_params WHERE item_id = $1 LIMIT 1')) {
      return { rows: this.paramsOf(params[0]).length > 0 ? [{ one: 1 }] : [] };
    }
    // #946 3a：口径改为「不得有值行」——updateItem 事务内查 `capability_param_values`。
    if (s.includes('SELECT 1 AS one FROM capability_param_values')) {
      const has = [...this.values.values()].some((v) => v.item_id === params[0]);
      return { rows: has ? [{ one: 1 }] : [] };
    }
    // updateItem 的 mcp 分支：改元数据 + manifest（无 state）。
    if (s.includes('UPDATE capability_items') && s.includes('manifest = $10::jsonb')) {
      const it = this.items.find((x) => x.id === params[0]);
      if (!it) return { rows: [] };
      it.name = params[1]; it.summary = params[2]; it.when_to_use = params[3]; it.description_md = params[4];
      it.version = params[5]; it.author = params[6]; it.tags = params[7]; it.license = params[8];
      it.manifest = JSON.parse(params[9]);
      return { rows: [it] };
    }
    throw new Error(`McpFake 不认识这条 SQL：${s}`);
  }
}

const META = (slug) => ({
  slug, name: `名字 ${slug}`, summary: '一句话', when_to_use: '需要用它的时候就用', version: '1.0.0',
});

const MCP_FIELDS = (slug, extra = {}) => ({
  ...META(slug), kind: 'mcp', transport: 'stdio', command: 'node', args: ['server.mjs'],
  reason: 'stateful', slots: [{ name: 'ECHO_PREFIX', kind: 'secret', inject: 'env', required: true, description: '前缀' }],
  ...extra,
});

function tmpConfig() {
  const root = trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-market-')));
  return { config: { userSpaceRoot: root, fdeUid: null, fdeGid: null }, root };
}

const expectErr = async (p) => {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof MarketError, `应抛 MarketError，实际 ${e?.name}: ${e?.message}`);
    return e;
  }
  assert.fail('期望抛错但成功了');
};

// ---------------------------------------------------------------------------
// MC-1/MC-2：字段面与槽位矩阵
// ---------------------------------------------------------------------------

test('MC-1 MCP 字段面负例：transport/command/url/exposure/lifecycle/reason/resident', () => {
  const bad = (fields, code = 'validation_failed') => {
    let err;
    try { validateMcpFields(fields, { requireAll: true }); } catch (e) { err = e; }
    assert.ok(err, `应被拒：${JSON.stringify(fields)}`);
    assert.equal(err.code, code, `code 不符：${err.code} / ${err.message}`);
  };
  bad({ ...MCP_FIELDS('a'), transport: 'sse' });
  bad({ ...MCP_FIELDS('a'), command: 'node server.mjs' });
  bad({ ...MCP_FIELDS('a'), transport: 'http', url: 'file:///etc/passwd' });
  bad({ ...MCP_FIELDS('a'), transport: 'http', url: 'https://x.test/mcp', command: 'node' });
  bad({ ...MCP_FIELDS('a'), exposure: 'always' });
  bad({ ...MCP_FIELDS('a'), lifecycle: 'forever' });
  bad({ ...MCP_FIELDS('a'), reason: undefined }, 'capability_reason_required');
  bad({ ...MCP_FIELDS('a'), reason: 'because' }, 'capability_reason_required');
  bad({ ...MCP_FIELDS('a'), resident: 'container' }, 'capability_kind_unsupported');
  bad({ ...MCP_FIELDS('a'), timeout_ms: 999999 });
});

test('MC-2 槽位矩阵：secret+context / stdio+header / http+env / 保留名 / 重名 / 超限', () => {
  const bad = (slots, ctx, name) => {
    let err;
    try { validateMcpFields({ ...MCP_FIELDS('a'), slots }, { requireAll: true }); } catch (e) { err = e; }
    assert.ok(err, `应被拒：${name}`);
    assert.equal(err.code, 'capability_slot_invalid', `${name} 的 code 不符：${err.code}`);
  };
  const S = (extra) => [{ name: 'X_TOKEN', kind: 'secret', inject: 'env', required: true, description: 'd', ...extra }];
  bad(S({ inject: 'context' }), null, 'secret+context');
  bad(S({ inject: 'header' }), null, 'stdio+header');
  bad(S({ name: 'PATH' }), null, '保留名');
  bad(S({ name: 'ERIX_SOMETHING' }), null, '保留前缀');
  bad(S({ name: 'bad-name' }), null, '非法字符');
  bad([...S(), ...S()], null, '重名');
  bad(Array.from({ length: MCP_LIMITS.maxSlots + 1 }, (_, i) => ({
    name: `X${i}`, kind: 'config', inject: 'env', required: false, description: 'd',
  })), null, '超限');

  // 合法：stdio+env、http+header
  assert.equal(validateMcpFields(MCP_FIELDS('a'), { requireAll: true }).slots.length, 1);
  const http = validateMcpFields({
    ...MCP_FIELDS('b'), transport: 'http', url: 'https://srch.test/mcp', command: undefined, args: undefined,
    slots: [{ name: 'AUTHORIZATION', kind: 'secret', inject: 'header', required: true, description: 'token' }],
  }, { requireAll: true });
  assert.equal(http.manifest.transport, 'http');
  assert.equal(http.slots[0].inject, 'header');
});

// ---------------------------------------------------------------------------
// MC-3/MC-4：发布
// ---------------------------------------------------------------------------

test('MC-3/MC-4 发布：合法条目落库且 manifest 带 transport；配置不全不能发布', async () => {
  const pool = new McpFake();
  const item = await publishItem({ pool, actorId: null, fields: MCP_FIELDS('hub') });
  assert.equal(item.kind, 'mcp');
  assert.equal(pool.items[0].manifest.transport, 'stdio', 'manifest 必须带 transport（runner 靠它选传输）');
  assert.equal(pool.items[0].manifest.exposure, 'deferred', 'exposure 缺省 deferred');
  assert.equal(pool.params.size, 1, '槽位声明必须落 capability_params');

  // 配置不全（没有 command/url）⇒ 发布闸门拒
  pool.items[0].manifest = { transport: 'stdio' };
  const e = await expectErr(setItemState({ pool, itemId: pool.items[0].id, state: 'published' }));
  assert.equal(e.code, 'capability_not_published');
  assert.equal(e.details.reason, 'mcp_config_incomplete');
});

// ---------------------------------------------------------------------------
// MC-5/MC-6/MC-7：安装 / 启用 / 凭据
// ---------------------------------------------------------------------------

test('MC-5/MC-6/MC-7 安装不落盘；启用缺槽 409；写值后 has_value=true 且 API 不含值', async () => {
  const pool = new McpFake();
  const { config, root } = tmpConfig();
  const fde = { id: 'fde-1', name: 'alice' };
  try {
    const item = await publishItem({ pool, fields: MCP_FIELDS('hub') });
    await setItemState({ pool, itemId: item.id, state: 'published' });

    const inst = await installCapability({ pool, config, fde, slug: 'hub' });
    assert.equal(inst.disk, 'none', 'MCP 安装不落盘');
    assert.equal(fs.existsSync(path.join(root, 'alice', 'home', '.erix', 'skills')), false, '不该创建 skills 目录');
    // 安装**不自动启用**：启用要过「必填槽齐」那道闸，安装面没有闸 ⇒ 默认启用就是绕闸（审计必修）。
    assert.equal(inst.enabled, false, 'MCP 安装默认必须 enabled=false');
    // 显式 enabled:true 的安装也要过同一道闸（install 不是 setCapabilityEnabled 的旁路）
    const instBlocked = await expectErr(
      installCapability({ pool, config, fde, slug: 'hub', enabled: true }));
    assert.equal(instBlocked.code, 'capability_secret_missing');
    assert.deepEqual(instBlocked.details.missing, ['ECHO_PREFIX']);

    // 缺槽 ⇒ 启用被 409 拦住（fail-closed）
    const e = await expectErr(setCapabilityEnabled({ pool, fde, slug: 'hub', enabled: true, config }));
    assert.equal(e.code, 'capability_secret_missing');
    assert.deepEqual(e.details.missing, ['ECHO_PREFIX']);

    // 写值（global）⇒ 明文入库；listSlots 只回元数据
    await setSlotValues({ pool, itemId: item.id, actorId: null, scope: 'global', values: { ECHO_PREFIX: 'PFX' } });
    const stored = [...pool.values.values()][0];
    // 明文存库（决策见 0042 迁移）：这里断言的是「存进去的就是原值」，
    // **不是**「存的是密文」——后者是已撤销的设计。
    assert.equal(stored.value_plain, 'PFX');

    const slots = await listSlots({ pool, itemId: item.id });
    assert.equal(slots[0].has_value, true);
    assert.equal(JSON.stringify(slots).includes('PFX'), false, 'listSlots 的响应里不许出现值');

    // 补齐后可以启用
    const ok = await setCapabilityEnabled({ pool, fde, slug: 'hub', enabled: true, config });
    assert.equal(ok.enabled, true);

    // 删除值（null）⇒ 又变成缺槽
    await setSlotValues({ pool, itemId: item.id, scope: 'global', values: { ECHO_PREFIX: null } });
    assert.equal((await listSlots({ pool, itemId: item.id }))[0].has_value, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// MC-8：内部通道的解析面
// ---------------------------------------------------------------------------

test('MC-8 解析：只取 published && enabled && 非 hidden；fde 覆盖 global；缺槽进 missing', async () => {
  const pool = new McpFake();
  const fde = { id: 'fde-1', name: 'alice' };

  const a = await publishItem({ pool, fields: MCP_FIELDS('alpha') });
  await setItemState({ pool, itemId: a.id, state: 'published' });
  await installCapability({ pool, config: tmpConfig().config, fde, slug: 'alpha' });
  await setSlotValues({ pool, itemId: a.id, scope: 'global', values: { ECHO_PREFIX: 'G' } });
  await setCapabilityEnabled({ pool, fde, slug: 'alpha', enabled: true });

  // hidden 条目：即使装了也不该出现在物化/解析面
  const h = await publishItem({ pool, fields: MCP_FIELDS('ghost', { exposure: 'hidden' }) });
  await setItemState({ pool, itemId: h.id, state: 'published' });
  await installCapability({ pool, config: tmpConfig().config, fde, slug: 'ghost' });
  await setSlotValues({ pool, itemId: h.id, scope: 'global', values: { ECHO_PREFIX: 'G' } });
  await setCapabilityEnabled({ pool, fde, slug: 'ghost', enabled: true });

  const listed = await listMcpServersForFde(pool, fde.id);
  assert.deepEqual(listed.map((s) => s.name), ['alpha'], 'hidden 整条不物化');

  const resolved = await resolveMcpServersForFde({ pool, fde });
  assert.deepEqual(resolved.servers.map((s) => s.name), ['alpha']);
  assert.deepEqual(resolved.servers[0].values, { ECHO_PREFIX: 'G' });

  // fde 覆盖 global
  await setSlotValues({ pool, itemId: a.id, scope: 'fde', fdeId: fde.id, values: { ECHO_PREFIX: 'F' } });
  assert.deepEqual((await resolveMcpServersForFde({ pool, fde })).servers[0].values, { ECHO_PREFIX: 'F' });

  // 停用 ⇒ 两个面都不再出现
  await setCapabilityEnabled({ pool, fde, slug: 'alpha', enabled: false });
  assert.deepEqual(await listMcpServersForFde(pool, fde.id), []);
  assert.deepEqual((await resolveMcpServersForFde({ pool, fde })).servers, []);
});

// ---------------------------------------------------------------------------
// MC-10：两个清单互不串味（真机 e2e 抓到的缺陷）
// ---------------------------------------------------------------------------

test('MC-10【反向】MCP 条目不许出现在 skills 清单里（kind 过滤），反之亦然', async () => {
  const pool = new McpFake();
  const fde = { id: 'fde-1', name: 'alice' };
  const mcp = await publishItem({ pool, fields: MCP_FIELDS('hub') });
  await setItemState({ pool, itemId: mcp.id, state: 'published' });
  await installCapability({ pool, config: tmpConfig().config, fde, slug: 'hub' });
  await setSlotValues({ pool, itemId: mcp.id, scope: 'global', values: { ECHO_PREFIX: 'G' } });
  await setCapabilityEnabled({ pool, fde, slug: 'hub', enabled: true });

  // MCP 装了并启用 ⇒ mcp 清单有它、skills 清单**一条都没有**
  assert.equal((await listMcpServersForFde(pool, fde.id)).length, 1);
  assert.deepEqual(await listCapabilitiesForFde(pool, fde.id), [],
    'MCP 条目混进 skills 清单 ⇒ capabilities.json 会宣称一个不存在的技能包');

  // 反过来：造一条 skill 条目（fake 里直接塞）⇒ skills 清单有它、mcp 清单没有
  pool.items.push({
    id: 'item-skill', kind: 'skill', slug: 'real-skill', name: '真技能', summary: 's',
    when_to_use: 'w', manifest: { skill_id: 'real-skill', tools: [{ name: 't' }] },
    state: 'published', version: '1.0.0',
  });
  pool.installs.set(`fde-1|item-skill`, { fde_id: 'fde-1', item_id: 'item-skill', version: '1.0.0', enabled: true });
  const skills = await listCapabilitiesForFde(pool, fde.id);
  assert.deepEqual(skills.map((x) => x.id), ['real-skill']);
  assert.equal((await listMcpServersForFde(pool, fde.id)).length, 1, 'skills 也不许串进 mcp 清单');
});

// ---------------------------------------------------------------------------
// MC-9：skill 红色形状
// ---------------------------------------------------------------------------

test('MC-9 skill 包红色形状硬拒；去掉该形状则通过（反向）', () => {
  const mk = (src) => ({
    slug: 'shape-test',
    whenToUse: '当用户要测试形状闸的时候使用',
    bundle: {
      files: [
        { path: 'skill.mjs', content_base64: Buffer.from(src).toString('base64') },
        { path: 'SKILL.md', content_base64: Buffer.from('# x\n').toString('base64') },
      ],
    },
  });
  const base = `
export async function getSkillDefinition() {
  return { schema_version: 1, skill: { id: 'shape-test', entrypoint: 'skill.mjs' },
    tools: [{ name: 'run', description: '这是一个足够长的工具描述，长度必须超过二十个字符才能通过发布校验', inputSchema: { type: 'object' } }] };
}
export async function run() { return 'ok'; }
`;
  // 反向：干净包必须过（否则「拒掉一切」也会让上面那条绿）
  assert.ok(validateBundle(mk(base)).manifest.skill_id === 'shape-test');

  let err;
  try {
    validateBundle(mk(`${base}\nconst p = spawn('x', { detached: true });\n`));
  } catch (e) { err = e; }
  assert.ok(err, 'detached:true 必须被拒');
  assert.equal(err.code, 'capability_package_shape');
  assert.ok(err.details.hits.some((h) => h.code === 'detached_spawn'));

  let err2;
  try {
    validateBundle(mk(`${base}\nsetInterval(() => {}, 1000);\n`));
  } catch (e) { err2 = e; }
  assert.ok(err2, '模块级定时器必须被拒');
  assert.equal(err2.code, 'capability_package_shape');
});

// ---------------------------------------------------------------------------
// #946 阶段 2b：平台常驻（resident='platform' ⇒ transport:'hub'、FDE 侧零槽位/零凭据）
// ---------------------------------------------------------------------------

/** 带 SQL 流水的 fake：用于断言「hub 条目根本不碰凭据表」。 */
class RecordingMcpFake extends McpFake {
  constructor() { super(); this.sqlLog = []; }
  async query(sql, params) {
    this.sqlLog.push(String(sql).replace(/\s+/g, ' ').trim());
    return super.query(sql, params);
  }
}

test('#946 3a：resident=platform **允许**声明槽位（hub 靠声明去平台凭据文件取值），resident=fde 仍 409', () => {
  // 判据：platform-resident 且声明了槽位 ⇒ **放行**（2b 那句「不得声明槽位」已被本单修正）。
  // hub 读面仍会把它改写成 transport:'hub' + slots:[]（见下一条 read 面测试）。
  const ok = validateMcpFields(MCP_FIELDS('plat', { resident: 'platform' }), { requireAll: true });
  assert.equal(ok.manifest.resident, 'platform');
  assert.equal(ok.slots.length, 1, 'platform 条目的槽位声明应被保留（hub 靠它去平台凭据文件取值）');

  // 零槽位的 platform-resident 也合法。
  assert.equal(validateMcpFields(MCP_FIELDS('plat', { resident: 'platform', slots: [] }), { requireAll: true }).manifest.resident, 'platform');

  // 其它值（如 'fde'）仍 capability_kind_unsupported 409（错误码不变）
  let err2;
  try { validateMcpFields(MCP_FIELDS('plat', { resident: 'fde', slots: [] }), { requireAll: true }); } catch (e) { err2 = e; }
  assert.ok(err2, "resident='fde' 必须仍被拒");
  assert.equal(err2.code, 'capability_kind_unsupported');
  assert.equal(err2.httpStatus, 409);
});

test('#946 平台常驻：list 面 transport=hub/slots=[]/command=null，resolve 面对 hub 不查 param_values', async () => {
  const pool = new RecordingMcpFake();
  const fde = { id: 'fde-1', name: 'alice' };

  // 平台常驻条目：无槽位，transport 仍按平台实际（stdio+command）发布；读面会改写成 hub。
  const it = await publishItem({ pool, fields: MCP_FIELDS('plat', { resident: 'platform', slots: [] }) });
  await setItemState({ pool, itemId: it.id, state: 'published' });
  await installCapability({ pool, config: tmpConfig().config, fde, slug: 'plat' });
  await setCapabilityEnabled({ pool, fde, slug: 'plat', enabled: true });
  // 哨兵：即便数据表里仍有该 item 的**槽位声明 + 值行**（平台侧自己声明的/历史遗留），
  // hub 读面也必须：slots 给 []、values 给 {}，且**根本不碰** capability_param_values。
  pool.params.set(`${it.id}|SENTINEL`, {
    item_id: it.id, name: 'SENTINEL', kind: 'secret', inject: 'env', required: false, description: '哨兵',
  });
  pool.values.set(`${it.id}|SENTINEL|global|`, {
    item_id: it.id, name: 'SENTINEL', scope: 'global', fde_id: null, value_plain: 'PLAINTEXT_SECRET_XYZ',
    updated_by: null, updated_at: new Date(),
  });

  const listed = await listMcpServersForFde(pool, fde.id);
  assert.equal(listed.length, 1);
  const s = listed[0];
  assert.equal(s.name, 'plat');
  assert.equal(s.transport, 'hub', '平台常驻必须改写为 hub 传输');
  assert.deepEqual(s.slots, [], 'FDE 侧零槽位（即使数据表里有声明行也不下发）');
  assert.equal(s.command, null, 'hub 不下发 command');
  assert.deepEqual(s.args, []);
  assert.equal(s.url, null);
  assert.equal(s.resident, 'platform');

  // resolve 面：hub 条目 values 恒空、绝不进 missing，且不查 capability_param_values。
  pool.sqlLog.length = 0;
  const resolved = await resolveMcpServersForFde({ pool, fde });
  assert.deepEqual(resolved.servers.map((x) => x.name), ['plat']);
  assert.deepEqual(resolved.servers[0].values, {}, 'hub 不下发任何凭据值');
  assert.deepEqual(resolved.missing, [], 'hub 本就没有槽位，绝不进 missing');
  assert.equal(resolved.servers[0].transport, 'hub');
  assert.ok(
    !resolved.servers[0].values || Object.keys(resolved.servers[0].values).length === 0,
    '哨兵值绝不允许出现在 hub 条目的 values 里');
  assert.ok(
    !pool.sqlLog.some((q) => q.includes('capability_param_values')),
    `hub 条目不得查 capability_param_values，实际 SQL:\n${pool.sqlLog.join('\n')}`);
});

// ---------------------------------------------------------------------------
// #946 2b 必修③：resident 切 'platform' 时查库内既有槽位 + 防回潮（不给 resident 不默认回 false）
// ---------------------------------------------------------------------------
test('#946 3a 判据① DB 有槽位声明但无值行 + 请求 resident=platform ⇒ 放行；hub 读面 slots=[]/transport=hub', async () => {
  const pool = new McpFake();
  // 用非必填声明槽：既在 capability_params 留下行（变异基准靠它），又不触发 2b 的启用门（只查 required）。
  const it = await publishItem({ pool, fields: MCP_FIELDS('ga', {
    slots: [{ name: 'HUB_TOKEN', kind: 'secret', inject: 'env', required: false, description: 'hub 侧注入' }],
  }) });
  assert.ok(pool.paramsOf(it.id).length > 0, '前置：DB 里确有槽位声明行');
  assert.equal([...pool.values.values()].filter((v) => v.item_id === it.id).length, 0, '前置：无值行');
  const updated = await updateItem({ pool, itemId: it.id, fields: { resident: 'platform' } });
  assert.ok(updated, '有声明无值 ⇒ 应放行（平台常驻可以有声明）');
  assert.equal(pool.items.find((x) => x.id === it.id).manifest.resident, 'platform');

  // 读面：平台常驻仍 slots:[] + transport:hub（2b 实现，本单不动）。
  await setItemState({ pool, itemId: it.id, state: 'published' });
  const fde = { id: 'fde-ga', name: 'ga' };
  await installCapability({ pool, config: tmpConfig().config, fde, slug: 'ga' });
  await setCapabilityEnabled({ pool, fde, slug: 'ga', enabled: true });
  const listed = await listMcpServersForFde(pool, fde.id);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].transport, 'hub');
  assert.deepEqual(listed[0].slots, [], 'FDE 侧零槽位（即使有声明行也不下发）');
});

test('#946 3a 判据② DB 有值行 ⇒ 400 capability_resident_conflict（值只放平台凭据文件，不进库）', async () => {
  const pool = new McpFake();
  const it = await publishItem({ pool, fields: MCP_FIELDS('ga2') });   // 带声明
  // 直接往值表插一行（模拟历史遗留/误写的值）。
  pool.values.set(`${it.id}|ECHO_PREFIX|global|`, {
    item_id: it.id, name: 'ECHO_PREFIX', scope: 'global', fde_id: null, value_plain: 'SECRET',
    updated_by: null, updated_at: new Date(),
  });
  const err = await expectErr(updateItem({ pool, itemId: it.id, fields: { resident: 'platform' } }));
  assert.equal(err.code, 'capability_resident_conflict', `应报 capability_resident_conflict，实际 ${err.code}`);
  assert.equal(err.httpStatus, 400);
  assert.match(err.message, /值只放平台凭据文件/, `message 要说明值不进库：${err.message}`);
  assert.notEqual(pool.items.find((x) => x.id === it.id).manifest.resident, 'platform', '被拒 ⇒ 不该写库');
});

// ---------------------------------------------------------------------------
// #981①（评审必修）：**发布状态闸门**是第三条路——存量/直接改库造成的 platform+http 条目，
// 可以靠 publish 动词绕过 `validateMcpFields` 与 `updateItem` 两处校验，必须在 state 闸门再判一次。
// ---------------------------------------------------------------------------
test('#981① 存量 platform+http 条目不能靠「发布」绕过校验', async () => {
  const pool = new McpFake();
  const it = await publishItem({ pool, fields: MCP_FIELDS('h3', { slots: [] }) });
  // 模拟「校验层拒之前就写进库的存量行」：直接改 fake 里的 manifest，绕过全部校验路径。
  pool.items.find((x) => x.id === it.id).manifest = { resident: 'platform', transport: 'http', url: 'https://x.test/mcp' };
  const err = await expectErr(setItemState({ pool, itemId: it.id, state: 'published' }));
  assert.equal(err.code, 'capability_kind_unsupported', `应报 capability_kind_unsupported，实际 ${err.code}`);
  assert.equal(err.httpStatus, 409);
  assert.notEqual(pool.items.find((x) => x.id === it.id).state, 'published', '被拒 ⇒ 不得落 published');
});

test('#946③ 格b DB 无槽位 ⇒ 允许切 platform，且 manifest.resident=platform', async () => {
  const pool = new McpFake();
  const it = await publishItem({ pool, fields: MCP_FIELDS('gb', { slots: [] }) });   // 无槽位
  assert.equal(pool.paramsOf(it.id).length, 0, '前置：无槽位行');
  const updated = await updateItem({ pool, itemId: it.id, fields: { resident: 'platform' } });
  assert.ok(updated, '无槽位时应放行');
  assert.equal(pool.items.find((x) => x.id === it.id).manifest.resident, 'platform');
});

// ---------------------------------------------------------------------------
// #981①（评审补盲区）：**部分更新**只改一侧也必须拒——判据落在 `updateItem` 合并后的 manifest 上。
// 只测 `validateMcpFields` 会漏掉这条：请求里两个字段根本不同时出现（一个来自请求、一个来自库里）。
// ---------------------------------------------------------------------------
test('#981① 已存在的 http 条目，PUT 只把 resident 改成 platform ⇒ 409（合并后 platform+http）', async () => {
  const pool = new McpFake();
  const it = await publishItem({ pool, fields: MCP_FIELDS('h1', {
    // http 传输只允许 inject ∈ header（stdio 的 env 槽位在这里不合法）⇒ 这一格用空槽位
    transport: 'http', url: 'https://x.test/mcp', command: undefined, args: undefined, slots: [],
  }) });
  const err = await expectErr(updateItem({ pool, itemId: it.id, fields: { resident: 'platform' } }));
  assert.equal(err.code, 'capability_kind_unsupported', `应报 capability_kind_unsupported，实际 ${err.code}`);
  assert.equal(err.httpStatus, 409);
  assert.equal(err.details?.field, 'transport', 'details.field 要点名 transport（是它没有 hub 实现）');
  assert.notEqual(pool.items.find((x) => x.id === it.id).manifest.resident, 'platform', '被拒 ⇒ 不该写库');
});

test('#981① 已存在的 platform 条目，PUT 只把 transport 改成 http ⇒ 409（合并后 platform+http）', async () => {
  const pool = new McpFake();
  const it = await publishItem({ pool, fields: MCP_FIELDS('h2', { slots: [] }) });
  await updateItem({ pool, itemId: it.id, fields: { resident: 'platform' } });
  assert.equal(pool.items.find((x) => x.id === it.id).manifest.resident, 'platform', '前置：已切 platform');
  const cur = pool.items.find((x) => x.id === it.id).version;
  const err = await expectErr(updateItem({ pool, itemId: it.id, fields: {
    transport: 'http', url: 'https://x.test/mcp', command: undefined, args: undefined,
    version: `${cur}-bump`,   // 改 transport 本来就必须 bump version，否则先撞另一条校验
  } }));
  assert.equal(err.code, 'capability_kind_unsupported', `应报 capability_kind_unsupported，实际 ${err.code}`);
  assert.equal(err.httpStatus, 409);
  assert.equal(pool.items.find((x) => x.id === it.id).manifest.transport, 'stdio', '被拒 ⇒ manifest 不该被改成 http');
});

test('#946③ 格c 已是 platform，只改 summary（不给 resident）⇒ manifest.resident 仍是 platform', async () => {
  const pool = new McpFake();
  const it = await publishItem({ pool, fields: MCP_FIELDS('gc', { slots: [] }) });
  await updateItem({ pool, itemId: it.id, fields: { resident: 'platform' } });
  assert.equal(pool.items.find((x) => x.id === it.id).manifest.resident, 'platform', '前置：已切 platform');
  await updateItem({ pool, itemId: it.id, fields: { summary: '改一下描述' } });   // 不给 resident
  assert.equal(pool.items.find((x) => x.id === it.id).manifest.resident, 'platform',
    '一次只改描述的编辑不得把 platform 默默盖回 false');
});

// #946 3a 重写格d：platform 常驻**允许**声明槽位 ⇒ 一次「省略 resident + 带非空 slots」的 PUT 不再冲突，
// 新声明合法写入（读面仍会 slots:[]，不会下发给 FDE）。
// （变异基准：若把 updateItem 的校验退回查 capability_params，本用例就会 400 ⇒ 红。）
test('#946 3a 格d 已是 platform、DB 无声明，PUT 不给 resident 但带非空 slots 声明 ⇒ 放行（不再冲突）', async () => {
  const pool = new McpFake();
  const it = await publishItem({ pool, fields: MCP_FIELDS('gd', { slots: [] }) });
  await updateItem({ pool, itemId: it.id, fields: { resident: 'platform' } });
  assert.equal(pool.items.find((x) => x.id === it.id).manifest.resident, 'platform', '前置：已切 platform');
  assert.equal(pool.paramsOf(it.id).length, 0, '前置：DB 里确实没有槽位声明');

  const updated = await updateItem({ pool, itemId: it.id, fields: {
    transport: 'stdio', slots: [{ name: 'X', kind: 'secret', inject: 'env', description: '新声明' }],   // 不给 resident
  } });
  assert.ok(updated, '平台常驻允许声明槽位 ⇒ 不应再报冲突');
  assert.equal(pool.items.find((x) => x.id === it.id).manifest.resident, 'platform', '防回潮：manifest 仍 platform');
  assert.equal(pool.paramsOf(it.id).length, 1, '新声明应写入 capability_params');
});

test('#946 3a 判据④ secrets 写入路径不许给 platform 条目写值（评审必修的绕过口）', async () => {
  // 评审 `cp-2611300220-by4pqp` 必修：`updateItem` 的 resident 校验拦不住**这条**
  // secrets 写入路径（`setSlotValues`）⇒ 管理员能给 platform 条目 PUT 值，值就进了
  // `capability_param_values`，与平台凭据文件形成两份真相。这一格钉住写入口的拦截。
  const calls = [];
  // 评审 `cp-2611300231-awcx3v` 必修后：检查搬进了 `withTransaction`，并且先锁条目行
  // （`FOR UPDATE`）⇒ 假 pool 必须支持 connect/BEGIN/COMMIT，且**任何写语句**都记账后抛，
  // 这样「零写」才是被证明的而不是假设的。
  const clientQuery = async (sql, params) => {
    calls.push({ sql: String(sql), params });
    const text = String(sql);
    if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(text)) return { rows: [] };
    // #946 剩余缺口：声明查询现在发生在事务**之内**（`FOR UPDATE` 之后），仍必须放行——
    // 本格钉的是 resident 拦截，声明读返回什么不影响它（API_TOKEN 本就声明了）。
    if (/FROM capability_params WHERE item_id/.test(text)) {
      return { rows: [{ name: 'API_TOKEN', kind: 'secret' }] };
    }
    if (/SELECT manifest->>'resident'/.test(text)) return { rows: [{ resident: 'platform' }] };
    throw new Error(`不该走到写语句：${text.slice(0, 60)}`);
  };
  const pool = {
    query: clientQuery,
    connect: async () => ({ query: clientQuery, release: () => {} }),
  };
  await assert.rejects(
    () => setSlotValues({ pool, itemId: 'item-1', values: { API_TOKEN: 'SENTINEL-X' } }),
    (err) => {
      assert.equal(err.code, 'capability_resident_conflict', `错误码必须是 resident_conflict：${err.code}`);
      assert.ok(!String(err.message).includes('SENTINEL-X'), '错误消息不得含值');
      return true;
    },
  );
  // 只在「取 manifest」这一条查询上停住 ⇒ 证明**没有任何写盘/写值**发生
  // 只认**语句开头**的写操作： 里也有 UPDATE 字样，不能算写。
  const writes = calls.filter((c) => /^\s*(INSERT|UPDATE|DELETE)\b/i.test(c.sql));
  assert.equal(writes.length, 0, `任何写之前就必须拦下：${writes.map((c) => c.sql.slice(0, 40))}`);
  assert.ok(calls.some((c) => /FOR UPDATE/.test(c.sql)), '检查前必须锁条目行（串行化 resident 切换）');
});

// ---------------------------------------------------------------------------
// #946 阶段 3b：平台常驻条目的启用闸看「凭据文件」而不是 resolveSlots（库里值行）。
// 判据：① platform 条目声明 required 槽但凭据文件不存在 ⇒ 409 capability_secret_missing；
//       ② 凭据文件补齐 ⇒ 允许启用（install enabled:true 与 setCapabilityEnabled 都放行）；
//       ③ 非 platform 条目仍走 resolveSlots（由 MC-6 既有绿格守住，此处不重复）。
// ---------------------------------------------------------------------------

function credFileOf(dir, slug, slot) { return path.join(dir, `${slug}.${slot}`); }

test('#946 3b 启用闸：platform 条目声明必填槽但无凭据文件 ⇒ 409；写文件后放行（不看库）', async () => {
  const pool = new McpFake();
  const root = trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-market-')));
  const credsDir = path.join(root, 'creds');
  const config = { userSpaceRoot: root, fdeUid: null, fdeGid: null, mcpCredsDir: credsDir };
  const fde = { id: 'fde-1', name: 'alice' };

  // 平台常驻 + 声明一个 required 槽：库里没有值行（platform 的值只活在凭据文件里）。
  const item = await publishItem({
    pool,
    fields: MCP_FIELDS('platg', {
      resident: 'platform',
      slots: [{ name: 'API_TOKEN', kind: 'secret', inject: 'env', required: true, description: '令牌' }],
    }),
  });
  await setItemState({ pool, itemId: item.id, state: 'published' });

  // ① 凭据文件不存在 ⇒ install(enabled:true) 被 409 拦住，missing=[API_TOKEN]。
  const blockedInstall = await expectErr(
    installCapability({ pool, config, fde, slug: 'platg', enabled: true }));
  assert.equal(blockedInstall.code, 'capability_secret_missing');
  assert.deepEqual(blockedInstall.details.missing, ['API_TOKEN']);

  // 已安装后，setCapabilityEnabled(enabled:true) 同样被拦（同一道闸的第二个入口）。
  await installCapability({ pool, config, fde, slug: 'platg' });   // 安装（默认不启用）
  const blockedEnable = await expectErr(
    setCapabilityEnabled({ pool, fde, slug: 'platg', enabled: true, config }));
  assert.equal(blockedEnable.code, 'capability_secret_missing');
  assert.deepEqual(blockedEnable.details.missing, ['API_TOKEN']);

  // 证明闸真的看了「文件」而不是库里值：库里此刻一行值都没有。
  assert.equal([...pool.values.values()].filter((v) => v.item_id === item.id).length, 0,
    'platform 条目库里不该有任何值行');

  // ② 写凭据文件（模拟管理员经 PUT 管理面落盘）⇒ 允许启用。
  fs.mkdirSync(credsDir, { recursive: true });
  fs.writeFileSync(credFileOf(credsDir, 'platg', 'API_TOKEN'), 'SECRET-VALUE', { mode: 0o600 });

  const ok = await setCapabilityEnabled({ pool, fde, slug: 'platg', enabled: true, config });
  assert.equal(ok.enabled, true, '凭据文件齐了 ⇒ 平台条目应能启用');
  // install(enabled:true) 也应放行（幂等重入这条路径同样过闸）。
  const okInstall = await installCapability({ pool, config, fde, slug: 'platg', enabled: true, force: true });
  assert.equal(okInstall.enabled, true, '文件齐 ⇒ enabled:true 安装放行');
});

test('#946 3b 启用闸：platform 条目非必填槽缺文件不拦（只有 required 才进 missing）', async () => {
  const pool = new McpFake();
  const root = trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-market-')));
  const credsDir = path.join(root, 'creds');
  const config = { userSpaceRoot: root, fdeUid: null, fdeGid: null, mcpCredsDir: credsDir };
  const fde = { id: 'fde-1', name: 'alice' };

  const item = await publishItem({
    pool,
    fields: MCP_FIELDS('platopt', {
      resident: 'platform',
      slots: [{ name: 'OPT', kind: 'secret', inject: 'env', required: false, description: '可选' }],
    }),
  });
  await setItemState({ pool, itemId: item.id, state: 'published' });
  await installCapability({ pool, config, fde, slug: 'platopt' });
  const ok = await setCapabilityEnabled({ pool, fde, slug: 'platopt', enabled: true, config });
  assert.equal(ok.enabled, true, '非必填槽无文件不该拦住启用');
});

test('#946 3b 启用闸（fail-closed）：retired 的平台条目查不到凭据条目 ⇒ 必填槽按「全缺」拦下', async () => {
  // 评审 `cp-2611300309-88b8cw` 必修①：`listPlatformCredentials` 只列 published，
  // 而 `setCapabilityEnabled` 不检查状态 ⇒ 旧写法在查不到 entry 时回 `[]` ⇒ 放行。
  const calls = [];
  const pool = {
    query: async (sql, params) => {
      calls.push({ sql: String(sql), params });
      const text = String(sql);
      if (/FROM capability_params WHERE item_id = \$1 AND required/.test(text)) {
        return { rows: [{ name: 'API_TOKEN' }] };
      }
      if (/FROM capability_items WHERE slug = ANY/.test(text)) return { rows: [] };  // retired ⇒ 列不出来
      if (/kind = 'mcp' AND state = 'published' AND manifest->>'resident' = 'platform'/.test(text)) return { rows: [] };  // retired ⇒ 列不出来
      throw new Error(`未预期 SQL：${text.slice(0, 70)}`);
    },
  };
  const missing = await missingRequiredSlotsForEnable({
    pool,
    item: { id: 'item-retired', slug: 'gone', manifest: { resident: 'platform' } },
    fdeId: 'fde-1',
    config: {},
  });
  assert.deepEqual(missing, ['API_TOKEN'], `fail-closed：查不到条目 ⇒ 必填槽全缺，实际 ${JSON.stringify(missing)}`);
});

// ---------------------------------------------------------------------------
// #946 剩余缺口：`setSlotValues` 的**槽位声明读取必须在事务内、且在 `FOR UPDATE` 之后**。
// 旧写法在事务外读声明 ⇒ 读完到写入之间若 `updateItem`/删声明把某槽位删掉，写值会撞
// `capability_param_values` 的复合外键 (item_id,name)→capability_params ON DELETE CASCADE
// ⇒ Postgres 23503（500，带 SQL 细节），而不是干净的 capability_slot_invalid（400）。
// 三格：①顺序（读声明在锁之后、BEGIN 之后、COMMIT 之前）；②过期声明（锁内读不到该槽
// ⇒ 400 capability_slot_invalid 且零写）；③正常路径回归（写入照旧、changed 对、null 走 DELETE）。
// ---------------------------------------------------------------------------

/**
 * 记账型假 pool：`pool.query` 与 `client.query` 共用同一函数（与 `McpFake` 同源的
 * 单连接语义），所有语句按发生顺序记进 `calls`；写语句（开头 INSERT/UPDATE/DELETE）另记进
 * `writes`，`allowWrites:false` 时**记账后抛**（证明零写，而非假设）。resident 默认非 platform。
 */
function declTxPool({ declared, resident = null, allowWrites = true }) {
  const calls = [];
  const writes = [];
  // 评审 `cp-2611301545-gquge9`：光记顺序不够——`FOR UPDATE` 若走 `pool.query`（事务外），
  // 顺序断言照样绿，但锁根本没生效。所以每条都记下**走的是哪条通道**。
  const makeQuery = (via) => async (sql, params) => {
    const text = String(sql);
    calls.push({ sql: text, params, via });
    if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(text)) return { rows: [] };
    if (/SELECT name, kind FROM capability_params WHERE item_id/.test(text)) {
      return { rows: declared.map((d) => ({ name: d.name, kind: d.kind })) };
    }
    if (/SELECT manifest->>'resident'/.test(text)) return { rows: [{ resident }] };
    if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(text)) {
      writes.push({ sql: text, params });
      if (!allowWrites) throw new Error(`不该发生写语句：${text.slice(0, 60)}`);
      return { rows: [] };
    }
    throw new Error(`未预期 SQL：${text.slice(0, 70)}`);
  };
  return {
    calls,
    writes,
    pool: { query: makeQuery('pool'), connect: async () => ({ query: makeQuery('client'), release: () => {} }) },
  };
}

test('#946 声明读取在事务内：读 capability_params 必须排在 FOR UPDATE 之后、BEGIN 之后、COMMIT 之前', async () => {
  const { calls, pool } = declTxPool({ declared: [{ name: 'A', kind: 'secret' }] });
  await setSlotValues({ pool, itemId: 'item-1', scope: 'global', values: { A: 'v' } });

  const iBegin = calls.findIndex((c) => /^BEGIN$/.test(c.sql));
  const iLock = calls.findIndex((c) => /FOR UPDATE/.test(c.sql));
  const iDecl = calls.findIndex((c) => /FROM capability_params WHERE item_id/.test(c.sql));
  const iCommit = calls.findIndex((c) => /^COMMIT$/.test(c.sql));

  assert.ok(iBegin >= 0, '必须 BEGIN');
  assert.ok(iLock >= 0, '必须锁条目行 FOR UPDATE');
  assert.ok(iDecl >= 0, '必须读声明 SELECT');
  assert.ok(iCommit >= 0, '必须 COMMIT');
  assert.ok(iBegin < iLock, `FOR UPDATE 必须在 BEGIN 之后（锁在事务内才有效）：begin@${iBegin} lock@${iLock}`);
  assert.ok(iBegin < iDecl, `读声明必须在 BEGIN 之后（事务内）：begin@${iBegin} decl@${iDecl}`);
  assert.ok(iLock < iDecl, `读声明必须在 FOR UPDATE 之后（锁内）：lock@${iLock} decl@${iDecl}`);
  assert.ok(iDecl < iCommit, `读声明必须在 COMMIT 之前：decl@${iDecl} commit@${iCommit}`);
  // 锁的行必须是 capability_items.id（与 updateItem 的 FOR UPDATE 同一行，才能与「删声明」互斥）。
  const lockSql = calls[iLock].sql;
  assert.ok(/FROM capability_items WHERE id = \$1 FOR UPDATE/.test(lockSql), '锁的必须是 capability_items 那一行');
  // 评审 `cp-2611301545-gquge9`：**通道**也要钉——`FOR UPDATE` 走 `pool.query` 等于没锁。
  assert.equal(calls[iLock].via, 'client', 'FOR UPDATE 必须走事务客户端（走 pool 等于事务外，锁不生效）');
  assert.equal(calls[iDecl].via, 'client', '声明读必须走事务客户端（走 pool 就是本单要修的那个 bug）');
  // 评审 `cp-2611301601-y4vw9c`：**所有**事务内语句都要钉通道——事务边界与写语句也算。
  //   任何一条走 `pool.query` 就等于在事务外执行：边界失效、写不入事务（回滚不回滚它）。
  assert.equal(calls[iBegin].via, 'client', 'BEGIN 必须走事务客户端');
  assert.equal(calls[iCommit].via, 'client', 'COMMIT 必须走事务客户端');
  const dml = calls.filter((c) => /^\s*(INSERT|UPDATE|DELETE)\b/i.test(c.sql));
  assert.ok(dml.length > 0, '本格应当至少有一条写语句（否则通道断言是空的）');
  assert.deepEqual(dml.filter((c) => c.via !== 'client').map((c) => c.sql.slice(0, 40)), [],
    '写语句必须全部走事务客户端（走 pool 就是事务外写，回滚不回滚它）');
});

test('#946 错误码优先级：platform 条目 + 未声明槽 ⇒ capability_slot_invalid（不是 resident_conflict）', async () => {
  // 评审 `cp-2611301545-gquge9` 必修：校验搬到锁内后，若把 resident 判定提到校验之前，
  // 「platform 条目 + 未声明槽/非字符串值」会从 `capability_slot_invalid`（字段错）变成
  // `capability_resident_conflict`（常驻冲突）⇒ 对外错误码语义被改。这条钉住原优先级。
  const { pool } = declTxPool({ declared: [{ name: 'A', kind: 'secret' }], resident: 'platform' });
  const err = await setSlotValues({ pool, itemId: 'item-1', scope: 'global', values: { NOPE: 'v' } })
    .then(() => null, (e) => e);
  assert.ok(err, '必须抛错');
  assert.equal(err.code, 'capability_slot_invalid', `未声明槽必须先报字段错，实际 ${err.code}`);
});

test('#946 错误码优先级（反向）：platform 条目 + 已声明槽 ⇒ capability_resident_conflict', async () => {
  const { pool } = declTxPool({ declared: [{ name: 'A', kind: 'secret' }], resident: 'platform' });
  const err = await setSlotValues({ pool, itemId: 'item-1', scope: 'global', values: { A: 'v' } })
    .then(() => null, (e) => e);
  assert.ok(err);
  assert.equal(err.code, 'capability_resident_conflict', `已声明槽才轮到常驻冲突，实际 ${err.code}`);
});

test('#946 过期声明：事务内读不到要写的槽 ⇒ capability_slot_invalid（400）且零写，不是 23503 外键 500', async () => {
  // 声明里**没有** GONE（模拟「刚被别的请求 updateItem/删声明拿掉」）；任何写都记账后抛。
  const { calls, writes, pool } = declTxPool({
    declared: [{ name: 'A', kind: 'secret' }],   // 声明里没有 GONE
    allowWrites: false,
  });
  const err = await expectErr(setSlotValues({ pool, itemId: 'item-1', scope: 'global', values: { GONE: 'SENTINEL-X' } }));
  assert.equal(err.code, 'capability_slot_invalid', `必须报 capability_slot_invalid（而不是外键 500），实际 ${err.code}`);
  assert.equal(err.details?.reason, 'undeclared', `reason 应为 undeclared，实际 ${JSON.stringify(err.details)}`);
  assert.equal(err.httpStatus, 400, `必须 400，实际 ${err.httpStatus}`);
  assert.ok(!String(err.message).includes('SENTINEL-X'), '错误消息不得含值');
  assert.equal(writes.length, 0, `零写：${writes.map((w) => w.sql.slice(0, 40))}`);
  assert.ok(calls.some((c) => /FOR UPDATE/.test(c.sql)), '仍然先锁行再读声明（与声明同锁）');
  // 评审 `cp-2611301614-nkrxja`：**失败路径**也要钉通道——回滚走 `pool.query` 就等于
  //   没回滚（错误被吞、事务留在半截状态）。本格必然抛错，正好是 ROLLBACK 的现场。
  const iRollback = calls.findIndex((c) => /^ROLLBACK$/.test(c.sql));
  assert.ok(iRollback >= 0, '抛错后必须 ROLLBACK');
  assert.equal(calls[iRollback].via, 'client', 'ROLLBACK 必须走事务客户端（走 pool 等于没回滚）');
});

test('#946 正常路径回归：声明齐全的非 platform 条目 ⇒ 写入成功、changed 计数对、null 仍走 DELETE', async () => {
  const { calls, writes, pool } = declTxPool({
    declared: [{ name: 'A', kind: 'secret' }, { name: 'B', kind: 'config' }],
  });
  const res = await setSlotValues({ pool, itemId: 'item-1', scope: 'global', values: { A: 'va', B: null } });
  assert.equal(res.changed, 2, 'changed 应为 2（一个写值 + 一个删除）');
  assert.equal(res.scope, 'global');
  assert.equal(res.fde_id, null);
  assert.ok(calls.some((c) => /^COMMIT$/.test(c.sql)), '正常路径必须 COMMIT');

  const ins = writes.filter((w) => /^\s*INSERT\b/i.test(w.sql));
  const del = writes.filter((w) => /^\s*DELETE\b/i.test(w.sql));
  assert.equal(ins.length, 1, 'A 应有一次 INSERT');
  assert.equal(del.length, 1, 'B=null 应走一次 DELETE');
  assert.ok(ins[0].params.includes('A'), 'INSERT 针对槽 A');
  assert.ok(ins[0].params.includes('va'), 'INSERT 写入 A 的值');
  assert.ok(del[0].params.includes('B'), 'DELETE 针对槽 B');
});

// ---------------------------------------------------------------------------
// issue #981 ①：平台常驻（形态③）+ transport='http' 在校验层当场 409
// ---------------------------------------------------------------------------

test('#981① 平台常驻+http 被拒：同时给两字段 ⇒ 409 capability_kind_unsupported；stdio 仍放行；部分更新合并后判', () => {
  // 格 1：发布/全量提交（requireAll）——两个字段同时给 ⇒ validateMcpFields 当场拒。
  let err;
  try {
    validateMcpFields({
      ...MCP_FIELDS('a'), resident: 'platform', transport: 'http', url: 'https://x.test/mcp', command: undefined,
    }, { requireAll: true });
  } catch (e) { err = e; }
  assert.ok(err, 'platform + http 应被拒');
  assert.ok(err instanceof MarketError, `应抛 MarketError，实际 ${err?.name}: ${err?.message}`);
  assert.equal(err.code, 'capability_kind_unsupported', `code 不符：${err.code}`);
  assert.equal(err.httpStatus, 409);
  assert.equal(err.details.field, 'transport');
  assert.equal(err.details.resident, 'platform');
  assert.equal(err.details.transport, 'http');

  // 格 2：平台常驻 + stdio 仍然放行（回归面，照 #946 3a 的写法）。
  const ok = validateMcpFields(MCP_FIELDS('plat', { resident: 'platform' }), { requireAll: true });
  assert.equal(ok.manifest.resident, 'platform');
  assert.equal(ok.manifest.transport, 'stdio');

  // 格 3：部分更新合并后拒（单元层）——直接叫 assertPlatformResidentTransport。
  let mergedErr;
  try { assertPlatformResidentTransport({ resident: 'platform', transport: 'http' }); } catch (e) { mergedErr = e; }
  assert.ok(mergedErr, '{platform, http} 应抛');
  assert.equal(mergedErr.code, 'capability_kind_unsupported');
  assert.equal(mergedErr.httpStatus, 409);
  assert.equal(mergedErr.details.field, 'transport');
  // 两种合法形态不抛：platform+stdio、非常驻+http。
  assertPlatformResidentTransport({ resident: 'platform', transport: 'stdio' });
  assertPlatformResidentTransport({ resident: false, transport: 'http' });
});

test('#981①发布 platform+http：publishItem 被拒且零物化行（不写 capability_items）', async () => {
  const pool = new RecordingMcpFake();
  const e = await expectErr(publishItem({
    pool, actorId: null,
    fields: {
      ...MCP_FIELDS('x'), resident: 'platform', transport: 'http', url: 'https://x.test/mcp', command: undefined,
    },
  }));
  assert.equal(e.code, 'capability_kind_unsupported', `code 不符：${e.code}`);
  assert.equal(e.httpStatus, 409);
  assert.equal(e.details.field, 'transport');

  // 零写：没有任何一条 INSERT INTO capability_items，也没有新条目入内存。
  const inserts = pool.sqlLog.filter((q) => q.includes('INSERT INTO capability_items'));
  assert.equal(inserts.length, 0, `应零物化行，实际 SQL:\n${pool.sqlLog.join('\n')}`);
  assert.equal(pool.items.length, 0, '内存里也不应多出一条 item');
});


// ---------------------------------------------------------------------------
// issue #981 ⑤：`tools_cache_gen` 的 DB 级 CAS（回填不能被旧结果覆盖）
// 专用假 pool：只认本单需要的两条形状（readToolsCacheState 的 SELECT、recordToolsCache
// 的 CAS/非 CAS UPDATE），别的 SQL 直接抛（照本文件 McpFake 的口径：只实现自己声称的谓词）。
// ---------------------------------------------------------------------------
class ToolsCasFake {
  constructor(manifest = {}) {
    this.row = { id: 'item-1', slug: 'hub.demo', kind: 'mcp', manifest: { ...manifest } };
    this.writes = [];   // 记录每次真正落库的 tools_cache，便于断言「谁覆盖了谁」
  }

  // 库里当前的 tools_cache_gen（缺省 '0'），模拟 DB 里的 COALESCE(manifest->>'tools_cache_gen','0')。
  curGen() {
    const g = this.row.manifest.tools_cache_gen;
    return g === undefined || g === null ? '0' : String(g);
  }

  // 复刻实现里的脏值闸（必修②）：非 1..9 位十进制一律当 0（CAS 比较）/ +1 归 1（genExpr）。
  static isCleanGen(t) { return /^[0-9]{1,9}$/.test(t); }
  static nextGenOf(t) { return ToolsCasFake.isCleanGen(t) ? String(Number(t) + 1) : '1'; }
  static casGenOf(t) { return ToolsCasFake.isCleanGen(t) ? t : '0'; }

  async query(sql, params = []) {
    const s = sql.replace(/\s+/g, ' ').trim();

    // readToolsCacheState 的 SELECT（同时取 tools_cache 与 tools_cache_gen）。
    if (s.includes("SELECT manifest->'tools_cache' AS tools_cache")
      && s.includes("COALESCE(manifest->>'tools_cache_gen', '0') AS tools_cache_gen")) {
      return { rows: [{ tools_cache: this.row.manifest.tools_cache ?? null, tools_cache_gen: this.curGen() }] };
    }

    // recordToolsCache 的 UPDATE（CAS 与非 CAS 两种形状）。
    if (s.startsWith('UPDATE capability_items SET manifest = jsonb_set') && s.includes("'{tools_cache}'")) {
      // 必修③（假 pool 不许替实现兜底，§8.14）：这条 UPDATE 必须**自己**更新 tools_cache_gen。
      // 实现要是把 '{tools_cache_gen}' 那段从 SET 里删了，这里必须抛——fake 不替它把代号补上。
      if (!s.includes("'{tools_cache_gen}'") || !s.includes('to_jsonb')) {
        throw new Error('fake: 实现没有更新 tools_cache_gen');
      }
      // CAS 形状的识别认的是**谓词本身**（`... END = $2`），不是参数位置：
      // 删掉 CAS 谓词就该退化成无条件写（TC-1/TC-4 转红）——这正是想要的变异灵敏度。
      const isCas = s.includes('END = $2');
      if (isCas && ToolsCasFake.casGenOf(this.curGen()) !== String(params[1])) return { rows: [] };   // 代号已变 ⇒ 0 行（CAS 落空）
      const toolsParamIdx = isCas ? 2 : 1;   // CAS: [slug, expectedGen, tools]；非 CAS: [slug, tools]
      const nextGen = ToolsCasFake.nextGenOf(this.curGen());   // 复刻脏值安全的 genExpr（必修②）
      this.row.manifest.tools_cache = JSON.parse(params[toolsParamIdx]);
      this.row.manifest.tools_cache_gen = nextGen;
      this.writes.push(JSON.parse(params[toolsParamIdx]));
      return { rows: [{ id: this.row.id, slug: this.row.slug }] };
    }

    throw new Error(`ToolsCasFake 不认识的 SQL：${s}`);
  }
}

test('TC-1 CAS 落空：读到的代号被别人抢先 +1 ⇒ recordToolsCache 放弃写（stale、不抛），库里保持别人的值', async () => {
  const pool = new ToolsCasFake({ tools_cache: [] });
  const st = await readToolsCacheState({ pool, slug: 'hub.demo' });
  assert.equal(st.exists, true);
  assert.equal(st.empty, true);
  assert.equal(st.gen, '0');

  // 模拟别的副本先写：库里 tools_cache 变成「别人的」，代号 +1。
  pool.row.manifest.tools_cache = [{ name: 'other', description: '' }];
  pool.row.manifest.tools_cache_gen = '1';

  const out = await recordToolsCache({ pool, slug: 'hub.demo', tools: [{ name: 'mine' }], expectedGen: st.gen });
  assert.equal(out.written, false, `应放弃写：${JSON.stringify(out)}`);
  assert.equal(out.reason, 'stale');
  assert.equal(out.slug, 'hub.demo');
  assert.equal(out.tools, 1);
  // 库里 tools_cache 没被动过（仍是别人的），代号也没被这条落空的写 +1。
  assert.deepEqual(pool.row.manifest.tools_cache, [{ name: 'other', description: '' }]);
  assert.equal(pool.row.manifest.tools_cache_gen, '1');
});

test('TC-2 CAS 命中：代号未变 ⇒ 写入新值并把 tools_cache_gen +1', async () => {
  const pool = new ToolsCasFake({ tools_cache: [] });
  const st = await readToolsCacheState({ pool, slug: 'hub.demo' });
  assert.equal(st.gen, '0');
  const out = await recordToolsCache({ pool, slug: 'hub.demo', tools: [{ name: 'a' }], expectedGen: st.gen });
  assert.equal(out.written, true);
  assert.equal(out.tools, 1);
  assert.deepEqual(pool.row.manifest.tools_cache, [{ name: 'a', description: '' }]);
  assert.equal(pool.row.manifest.tools_cache_gen, '1');
});

test('TC-3 runner 上报路径（无 expectedGen）⇒ 无条件写成功，代号仍 +1（让后续 CAS 正确失效）', async () => {
  const pool = new ToolsCasFake({ tools_cache: [{ name: 'old', description: '' }], tools_cache_gen: '2' });
  const out = await recordToolsCache({ pool, slug: 'hub.demo', tools: [{ name: 'runner' }] });
  assert.equal(out.written, true);
  assert.deepEqual(pool.row.manifest.tools_cache, [{ name: 'runner', description: '' }]);
  assert.equal(pool.row.manifest.tools_cache_gen, '3');
});

test('TC-4 两个回填乱序（本单正题）：旧结果后提交 ⇒ 库里是先提交那份，旧的回填报 stale 且不覆盖', async () => {
  const pool = new ToolsCasFake({ tools_cache: [] });
  // 两个回填都在慢操作前读到同一个代号（gen '0'）。
  const stA = await readToolsCacheState({ pool, slug: 'hub.demo' });
  const stB = await readToolsCacheState({ pool, slug: 'hub.demo' });
  assert.equal(stA.gen, '0');
  assert.equal(stB.gen, '0');

  // 「新结果」B 先提交：CAS 命中 ⇒ 写入 B、代号→'1'。
  const outB = await recordToolsCache({ pool, slug: 'hub.demo', tools: [{ name: 'B-fresh' }], expectedGen: stB.gen });
  assert.equal(outB.written, true);

  // 「旧结果」A（携带旧 tools）后提交，仍带旧代号 '0' ⇒ CAS 落空。
  const outA = await recordToolsCache({ pool, slug: 'hub.demo', tools: [{ name: 'A-stale' }], expectedGen: stA.gen });
  assert.equal(outA.written, false, `后提交的旧结果应落空：${JSON.stringify(outA)}`);
  assert.equal(outA.reason, 'stale');

  // 最终库里是**先提交**那份 B；旧结果 A 没有覆盖它。
  assert.deepEqual(pool.row.manifest.tools_cache, [{ name: 'B-fresh', description: '' }]);
  assert.equal(pool.row.manifest.tools_cache_gen, '1');
  assert.equal(pool.writes.length, 1, '只应有 B 一次真正落库');
});

// 必修②：代号被手改成非数字（脏值）时，写表达式必须自己兜住，不能把回填变成 500。
test('TC-5 脏代号（库里被改成非数字）⇒ 无代号上报路径不抛、写成功且代号归 1', async () => {
  const pool = new ToolsCasFake({ tools_cache: [{ name: 'old', description: '' }], tools_cache_gen: 'abc' });
  const out = await recordToolsCache({ pool, slug: 'hub.demo', tools: [{ name: 'runner' }] });
  assert.equal(out.written, true, `脏代号不该抛，应写成功：${JSON.stringify(out)}`);
  assert.deepEqual(pool.row.manifest.tools_cache, [{ name: 'runner', description: '' }]);
  assert.equal(pool.row.manifest.tools_cache_gen, '1', '脏值 ⇒ 归 1（不是 NaN，也不抛 22P02）');
});

// 必修②：CAS 谓词比较也要同口径——脏值当 0，所以携 expectedGen '0' 的 CAS 写能命中脏行。
test('TC-6 脏代号下的 CAS 写：谓词把脏值当 0 ⇒ expectedGen=0 命中、写成功且代号归 1', async () => {
  const pool = new ToolsCasFake({ tools_cache: [], tools_cache_gen: 'abc' });
  const st = await readToolsCacheState({ pool, slug: 'hub.demo' });
  assert.equal(st.gen, '0', '读侧把脏代号当 0');
  const out = await recordToolsCache({ pool, slug: 'hub.demo', tools: [{ name: 'a' }], expectedGen: st.gen });
  assert.equal(out.written, true, `脏值被谓词归 0 ⇒ 应命中：${JSON.stringify(out)}`);
  assert.equal(pool.row.manifest.tools_cache_gen, '1', '脏值 ⇒ +1 归 1');
});

// ---------------------------------------------------------------------------
// 必修①：updateItem 必须拿**锁内重读**的 manifest 做合并基线，不能让旧快照把代号写回去。
// 假 pool：锁前读与锁内读返回**不同**的 manifest（锁内那份代号已被回填推进到 5）。
// ---------------------------------------------------------------------------
class GenRegressionFake {
  constructor() {
    this.staleManifest = { transport: 'stdio', command: 'node', args: [], reason: 'stateful', tools_cache: [], tools_cache_gen: '0' };
    this.freshManifest = { transport: 'stdio', command: 'node', args: [], reason: 'stateful', tools_cache: [{ name: 'fresh', description: '' }], tools_cache_gen: '5' };
    this.writtenManifest = null;
  }
  async connect() { return { query: (sql, params) => this.query(sql, params), release: () => {} }; }
  async query(sql, params = []) {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(s)) return { rows: [] };
    if (s === 'SELECT id FROM capability_items WHERE id = $1 FOR UPDATE') return { rows: [{ id: 'item-1' }] };
    // 锁内重读（必修①新加的那条）：返回被回填推进后的**新**快照。
    if (s === 'SELECT manifest FROM capability_items WHERE id = $1') return { rows: [{ manifest: this.freshManifest }] };
    if (s.includes('SELECT 1 AS one FROM capability_param_values')) return { rows: [] };
    if (s.includes('UPDATE capability_items') && s.includes('manifest = $10::jsonb')) {
      this.writtenManifest = JSON.parse(params[9]);
      return { rows: [{ id: 'item-1', kind: 'mcp', slug: 'hub', name: params[1], summary: params[2], when_to_use: params[3], description_md: params[4], version: params[5], author: params[6], tags: params[7], license: params[8], state: 'published', manifest: this.writtenManifest, security_score: null, security_warnings: [], created_by: null, published_at: new Date(), retired_at: null, created_at: new Date(), updated_at: new Date() }] };
    }
    // 事务外的锁前读（多列）：返回回填**之前**的旧快照（代号 0）。
    if (s.includes('FROM capability_items WHERE id = $1')) {
      return { rows: [{ id: 'item-1', kind: 'mcp', slug: 'hub', name: '名字', summary: '旧摘要', when_to_use: 'w', description_md: '', version: '1.0.0', author: null, tags: [], license: null, state: 'published', manifest: this.staleManifest, security_score: null, security_warnings: [], created_by: null, published_at: new Date(), retired_at: null, created_at: new Date(), updated_at: new Date() }] };
    }
    throw new Error(`GenRegressionFake 不认识：${s}`);
  }
}

test('UR-1 updateItem 锁前读到旧快照 ⇒ 落库必须是锁内重读那份，代号不回退（必修①）', async () => {
  const pool = new GenRegressionFake();
  await updateItem({ pool, itemId: 'item-1', fields: { summary: '新摘要' } });
  assert.ok(pool.writtenManifest, '应发生一次落库');
  assert.equal(pool.writtenManifest.tools_cache_gen, '5',
    `落库的代号必须是锁内重读到的 '5'（不回退）；写成 '0' 说明用了锁前快照：${JSON.stringify(pool.writtenManifest)}`);
  assert.deepEqual(pool.writtenManifest.tools_cache, [{ name: 'fresh', description: '' }],
    'tools_cache 也必须是锁内那份，不能被旧快照抹掉');
  assert.equal(pool.writtenManifest.summary === undefined, true, 'summary 是列不是 manifest，不该混进 manifest');
});

