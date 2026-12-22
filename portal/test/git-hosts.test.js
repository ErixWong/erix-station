import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createGitHost,
  deleteGitHost,
  GitHostError,
  listGitHosts,
  listGitHostOptions,
  updateGitHost,
} from '../src/git-hosts.js';
import { createServer } from '../src/http.js';
import { cookieSettings } from '../src/config.js';
import { hashToken } from '../src/auth.js';
import { FakePool } from './fake-pool.js';

const ID = '00000000-0000-4000-8000-000000000118';
const ADMIN_ID = '00000000-0000-4000-8000-000000000001';
const FDE_ID = '00000000-0000-4000-8000-000000000002';
const ADMIN_TOKEN = 'git-host-admin-session';
const FDE_TOKEN = 'git-host-fde-session';

class GitHostPool {
  constructor() {
    this.hosts = [];
    this.accounts = [];
    this.calls = [];
  }

  async query(sql, params = []) {
    this.calls.push({ sql, params });
    if (sql.includes('SELECT COUNT(*)::int AS total FROM git_hosts')) return { rows: [{ total: this.hosts.length }] };
    if (sql.includes('FROM git_hosts ORDER BY name')) {
      let rows = [...this.hosts].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      const lim = /LIMIT \$(\d+)/.exec(sql);
      const off = /OFFSET \$(\d+)/.exec(sql);
      if (off) rows = rows.slice(Number(params[Number(off[1]) - 1]));
      if (lim) rows = rows.slice(0, Number(params[Number(lim[1]) - 1]));
      return { rows };
    }
    if (sql.includes('INSERT INTO git_hosts')) {
      const [name, provider, base_url, admin_key, mode, enabled] = params;
      const row = {
        id: `host-${this.hosts.length + 1}`, name, provider, base_url, admin_key, mode, enabled,
        created_at: new Date(), updated_at: new Date(),
      };
      this.hosts.push(row);
      return { rows: [row] };
    }
    if (sql.includes('DELETE FROM git_hosts')) {
      const i = this.hosts.findIndex((host) => host.id === params[0]);
      if (i < 0) return { rows: [] };
      const [row] = this.hosts.splice(i, 1);
      return { rows: [{ id: row.id }] };
    }
    if (sql.includes('SELECT 1 FROM fde_git_accounts')) {
      return { rows: this.accounts.some((account) => account.git_host_id === params[0]) ? [{ '?column?': 1 }] : [] };
    }
    if (sql.includes('FROM git_hosts WHERE id')) {
      return { rows: this.hosts.filter((host) => host.id === params[0]) };
    }
    if (sql.includes('UPDATE git_hosts')) {
      const [id, name, provider, base_url, admin_key, mode, enabled] = params;
      const row = this.hosts.find((host) => host.id === id);
      if (!row) return { rows: [] };
      Object.assign(row, { name, provider, base_url, admin_key, mode, enabled, updated_at: new Date() });
      return { rows: [row] };
    }
    return { rows: [] };
  }
}

class HttpGitHostPool extends FakePool {
  constructor() {
    super({
      users: [
        { id: ADMIN_ID, login: 'admin', role: 'admin', status: 'active', auth_source: 'local' },
        { id: FDE_ID, login: 'alice', role: 'fde', fde_name: 'alice', status: 'active', auth_source: 'local' },
      ],
    });
    this.hosts = [];
    this.accounts = [];
  }

  async query(sql, params = []) {
    if (sql.includes('SELECT COUNT(*)::int AS total FROM git_hosts')) return { rows: [{ total: this.hosts.length }] };
    if (sql.includes('FROM git_hosts ORDER BY name')) {
      let rows = [...this.hosts].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      const lim = /LIMIT \$(\d+)/.exec(sql);
      const off = /OFFSET \$(\d+)/.exec(sql);
      if (off) rows = rows.slice(Number(params[Number(off[1]) - 1]));
      if (lim) rows = rows.slice(0, Number(params[Number(lim[1]) - 1]));
      return { rows };
    }
    if (sql.includes('INSERT INTO git_hosts')) {
      const [name, provider, base_url, admin_key, mode, enabled] = params;
      const row = { id: ID, name, provider, base_url, admin_key, mode, enabled };
      this.hosts.push(row);
      return { rows: [row] };
    }
    if (sql.includes('SELECT 1 FROM fde_git_accounts')) {
      return { rows: this.accounts.some((account) => account.git_host_id === params[0]) ? [{ '?column?': 1 }] : [] };
    }
    if (sql.includes('DELETE FROM git_hosts')) {
      const index = this.hosts.findIndex((host) => host.id === params[0]);
      if (index < 0) return { rows: [] };
      this.hosts.splice(index, 1);
      return { rows: [{ id: params[0] }] };
    }
    if (sql.includes('FROM git_hosts WHERE id')) {
      return { rows: this.hosts.filter((host) => host.id === params[0]) };
    }
    if (sql.includes('UPDATE git_hosts')) {
      const [id, name, provider, base_url, admin_key, mode, enabled] = params;
      const row = this.hosts.find((host) => host.id === id);
      if (!row) return { rows: [] };
      Object.assign(row, { name, provider, base_url, admin_key, mode, enabled });
      return { rows: [row] };
    }
    return super.query(sql, params);
  }
}

async function startHttpServer() {
  const config = {
    cookie: cookieSettings('git-host-test', 600),
    sessionTtlSeconds: 600,
    sessionRenewIntervalSeconds: 3600,
    loginRateLimit: { maxFailures: 20, windowMs: 60_000, blockMs: 60_000, maxEntries: 100 },
    totpRateLimit: {
      maxFailures: 20, windowMs: 60_000, blockMs: 60_000, perTokenMaxFailures: 20, maxEntries: 100,
    },
    kdfConcurrency: 1,
    kdfQueueLimit: 10,
    kdfQueueTimeoutMs: 1000,
    staticDir: process.cwd(),
  };
  const pool = new HttpGitHostPool();
  for (const [id, token] of [[ADMIN_ID, ADMIN_TOKEN], [FDE_ID, FDE_TOKEN]]) {
    pool.sessions.push({
      id: `session-${id}`,
      user_id: id,
      token_hash: hashToken(token),
      created_at: new Date(),
      expires_at: new Date(Date.now() + 60_000),
      last_seen_at: new Date(),
      revoked_at: null,
    });
  }
  const server = createServer({ pool, config, log: { error() {}, warn() {} } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    pool,
    adminCookie: `${config.cookie.name}=${ADMIN_TOKEN}`,
    fdeCookie: `${config.cookie.name}=${FDE_TOKEN}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('Git host CRUD derives mode, returns a key mask, and never echoes the admin key', async () => {
  const pool = new GitHostPool();
  const secret = 'gitea-admin-secret-7392';
  const created = await createGitHost(pool, {
    name: 'Internal Gitea',
    provider: 'gitea',
    base_url: 'https://git.example.test/',
    admin_key: secret,
  });
  assert.equal(created.mode, 'minted');
  assert.equal(created.base_url, 'https://git.example.test');
  assert.equal(created.admin_key, '****7392');
  assert.equal(created.admin_key_configured, true);
  assert.ok(!JSON.stringify(created).includes(secret));

  const list = await listGitHosts(pool);
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].admin_key, '****7392');
  assert.ok(!JSON.stringify(list).includes(secret));

  const updated = await updateGitHost(pool, 'host-1', { enabled: false });
  assert.equal(updated.enabled, false);
  assert.equal(updated.admin_key_configured, true, 'omitted key preserves existing key');
  assert.ok(!JSON.stringify(updated).includes(secret));

  const gitlab = await createGitHost(pool, {
    name: 'Internal GitLab',
    provider: 'gitlab',
    base_url: 'https://gitlab.example.test',
  });
  assert.equal(gitlab.mode, 'per_fde_pat');
  assert.equal(gitlab.admin_key, null);
  assert.equal(gitlab.admin_key_configured, false);
});

test('Git host validation rejects Azure, invalid URLs, and client-selected mode', async () => {
  const pool = new GitHostPool();
  await assert.rejects(
    createGitHost(pool, { name: 'Azure', provider: 'azure', base_url: 'https://dev.azure.com' }),
    (err) => err instanceof GitHostError && err.code === 'provider_unsupported'
      && err.httpStatus === 400 && err.details.field === 'provider',
  );
  await assert.rejects(
    createGitHost(pool, { name: 'Bad URL', provider: 'gitea', base_url: 'https://user:pass@git.example.test' }),
    (err) => err instanceof GitHostError && err.code === 'validation_failed' && err.details.field === 'base_url',
  );
  await assert.rejects(
    createGitHost(pool, { name: 'Bad object', provider: 'gitea', base_url: 'https://git.example.test', mode: 'minted' }),
    (err) => err instanceof GitHostError && err.code === 'validation_failed',
  );
  assert.equal(pool.hosts.length, 0);

  const host = await createGitHost(pool, {
    name: 'Gitea',
    provider: 'gitea',
    base_url: 'https://git.example.test',
    admin_key: 'valid-secret',
  });
  await assert.rejects(
    updateGitHost(pool, host.id, { provider: 'github' }),
    (err) => err instanceof GitHostError
      && err.code === 'admin_key_unsupported'
      && err.httpStatus === 400
      && err.details.field === 'admin_key',
  );
  assert.equal(pool.hosts.find((row) => row.id === host.id).provider, 'gitea', 'a rejected switch leaves the provider untouched');
  const switched = await updateGitHost(pool, host.id, { provider: 'github', clear_admin_key: true });
  assert.equal(switched.provider, 'github');
  assert.equal(switched.mode, 'per_fde_pat');
  assert.equal(switched.admin_key, null);
  await assert.rejects(
    updateGitHost(pool, host.id, { admin_key: 'github-minted' }),
    (err) => err instanceof GitHostError && err.code === 'admin_key_unsupported' && err.details.field === 'admin_key',
  );

  pool.hosts.push({
    id: 'legacy-github',
    name: 'Legacy GitHub',
    provider: 'github',
    base_url: 'https://github.com',
    admin_key: null,
    mode: 'per_fde_pat',
    enabled: true,
    created_at: new Date(),
    updated_at: new Date(),
  });
  const legacyUpdated = await updateGitHost(pool, 'legacy-github', {
    name: 'Legacy GitHub retained',
    provider: 'github',
    enabled: false,
  });
  assert.equal(legacyUpdated.provider, 'github');
  assert.equal(legacyUpdated.name, 'Legacy GitHub retained');
  assert.equal(legacyUpdated.enabled, false);

  await assert.rejects(
    updateGitHost(pool, host.id, { clear_admin_key: true, admin_key: 'new-secret' }),
    (err) => err instanceof GitHostError && err.code === 'validation_failed',
  );
  const cleared = await updateGitHost(pool, host.id, { clear_admin_key: true });
  assert.equal(cleared.mode, 'per_fde_pat');
  assert.equal(cleared.admin_key, null);
});

test('GitHub hosts are created in per_fde_pat mode and reject admin_key', async () => {
  const pool = new GitHostPool();
  const created = await createGitHost(pool, {
    name: 'GitHub',
    provider: 'github',
    base_url: 'https://github.com',
  });
  assert.equal(created.provider, 'github');
  assert.equal(created.mode, 'per_fde_pat');
  assert.equal(created.admin_key, null);
  assert.equal(created.admin_key_configured, false);

  await assert.rejects(
    createGitHost(pool, {
      name: 'GitHub with key',
      provider: 'github',
      base_url: 'https://github.com',
      admin_key: 'gh-pat',
    }),
    (err) => err instanceof GitHostError
      && err.code === 'admin_key_unsupported'
      && err.httpStatus === 400
      && err.details.field === 'admin_key',
  );
  assert.equal(pool.hosts.length, 1, 'a rejected GitHub admin key does not persist a row');
});

test('Git host delete refuses referenced hosts and reports missing ids', async () => {
  const pool = new GitHostPool();
  const host = await createGitHost(pool, {
    name: 'GitLab',
    provider: 'gitlab',
    base_url: 'https://gitlab.example.test',
  });
  pool.accounts.push({ fde_id: 'fde-1', git_host_id: host.id });
  await assert.rejects(
    deleteGitHost(pool, host.id),
    (err) => err instanceof GitHostError && err.code === 'host_in_use' && err.httpStatus === 409,
  );
  pool.accounts = [];
  await deleteGitHost(pool, host.id);
  assert.equal(pool.hosts.length, 0);
  await assert.rejects(
    deleteGitHost(pool, ID),
    (err) => err instanceof GitHostError && err.code === 'not_found' && err.httpStatus === 404,
  );
});

test('admin Git host HTTP routes enforce requireAdmin and bind GET/POST/PATCH/DELETE', async () => {
  const { base, pool, adminCookie, fdeCookie, close } = await startHttpServer();
  try {
    const collection = `${base}/api/admin/git-hosts`;
    assert.equal((await fetch(collection)).status, 401);
    assert.equal((await fetch(collection, { headers: { cookie: fdeCookie } })).status, 403);
    assert.deepEqual(await (await fetch(collection, { headers: { cookie: adminCookie } })).json(), {
      items: [],
      pagination: { page: 1, page_size: 10, total: 0, total_pages: 0 },
    });

    let response = await fetch(collection, {
      method: 'POST',
      headers: { cookie: adminCookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Azure',
        provider: 'azure',
        base_url: 'https://dev.azure.com',
      }),
    });
    assert.equal(response.status, 400);
    const azureError = await response.json();
    assert.equal(azureError.error.code, 'provider_unsupported');
    assert.deepEqual(azureError.error.details, { field: 'provider' });
    assert.equal(pool.hosts.length, 0);

    const secret = 'never-return-this-git-host-key';
    response = await fetch(collection, {
      method: 'POST',
      headers: { cookie: adminCookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Gitea',
        provider: 'gitea',
        base_url: 'https://git.example.test',
        admin_key: secret,
      }),
    });
    assert.equal(response.status, 201);
    let body = await response.text();
    assert.ok(!body.includes(secret));
    assert.ok(body.includes('****-key'));

    response = await fetch(`${collection}/${ID}`, {
      method: 'PATCH',
      headers: { cookie: adminCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).host.enabled, false);

    response = await fetch(`${collection}/${ID}`, { method: 'DELETE', headers: { cookie: adminCookie } });
    assert.equal(response.status, 204);
    assert.equal(pool.hosts.length, 0);

    response = await fetch(collection, {
      method: 'POST',
      headers: { cookie: adminCookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'GitLab',
        provider: 'gitlab',
        base_url: 'https://gitlab.example.test',
      }),
    });
    assert.equal(response.status, 201);
    response = await fetch(`${collection}/${ID}`, { method: 'DELETE', headers: { cookie: adminCookie } });
    assert.equal(response.status, 204);
    assert.equal(pool.hosts.length, 0);
  } finally {
    await close();
  }
});

test('admin Git host HTTP routes create GitHub hosts as per_fde_pat and reject admin_key', async () => {
  const { base, pool, adminCookie, close } = await startHttpServer();
  try {
    const collection = `${base}/api/admin/git-hosts`;
    let response = await fetch(collection, {
      method: 'POST',
      headers: { cookie: adminCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'GitHub', provider: 'github', base_url: 'https://github.com' }),
    });
    assert.equal(response.status, 201);
    const githubHost = (await response.json()).host;
    assert.equal(githubHost.provider, 'github');
    assert.equal(githubHost.mode, 'per_fde_pat');
    assert.equal(githubHost.admin_key, null);
    assert.equal(githubHost.admin_key_configured, false);
    assert.equal(pool.hosts.length, 1);

    response = await fetch(collection, {
      method: 'POST',
      headers: { cookie: adminCookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'GitHub with key',
        provider: 'github',
        base_url: 'https://github.com',
        admin_key: 'gh-pat-secret',
      }),
    });
    assert.equal(response.status, 400);
    const githubKeyError = await response.json();
    assert.equal(githubKeyError.error.code, 'admin_key_unsupported');
    assert.deepEqual(githubKeyError.error.details, { field: 'admin_key' });
    assert.equal(pool.hosts.length, 1, 'a rejected key does not persist a second host');

    response = await fetch(`${collection}/${ID}`, {
      method: 'PATCH',
      headers: { cookie: adminCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'github', admin_key: 'gh-pat-secret' }),
    });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, 'admin_key_unsupported');

    response = await fetch(`${collection}/${ID}`, { method: 'DELETE', headers: { cookie: adminCookie } });
    assert.equal(response.status, 204);
    assert.equal(pool.hosts.length, 0);
  } finally {
    await close();
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// issue #1213 / §1.3：页码式分页 + 下拉用的最小全量 options 读面
// ─────────────────────────────────────────────────────────────────────────────
test('#1213 git hosts 页码式分页：翻页并集不重不漏、pagination 四字段、越界短路、options 恒全量最小字段', async () => {
  const pool = new GitHostPool();
  for (let i = 0; i < 12; i += 1) {
    pool.hosts.push({
      id: `host-${String(i).padStart(2, '0')}`, name: `host-${String(i).padStart(2, '0')}`,
      provider: 'gitea', base_url: `https://g${i}.example.test`,
      admin_key: 'secret-key', mode: 'minted', enabled: i % 2 === 0,
    });
  }
  const p1 = await listGitHosts(pool, { page: '1', page_size: '5' });
  assert.deepEqual(p1.pagination, { page: 1, page_size: 5, total: 12, total_pages: 3 });
  const p2 = await listGitHosts(pool, { page: '2', page_size: '5' });
  const p3 = await listGitHosts(pool, { page: '3', page_size: '5' });
  const all = [...p1.items, ...p2.items, ...p3.items];
  assert.equal(all.length, 12);
  assert.equal(new Set(all.map((h) => h.id)).size, 12, '并集不重不漏');
  assert.deepEqual(all.map((h) => h.id), pool.hosts.map((h) => h.id).sort(), '稳定全序 name ASC');

  // 非法值回落：page<=0 / 非数字 ⇒ 1；page_size 超上限 ⇒ 100；缺省 ⇒ 10
  assert.deepEqual((await listGitHosts(pool, { page: '0', page_size: '1000' })).pagination,
    { page: 1, page_size: 100, total: 12, total_pages: 1 });
  assert.equal((await listGitHosts(pool)).pagination.page_size, 10);
  assert.equal((await listGitHosts(pool, { page: 'abc' })).pagination.page, 1);

  // 越界/极大 page：COUNT 后短路，不跑主查询
  let mainQueries = 0;
  const orig = pool.query.bind(pool);
  pool.query = async (sql, params = []) => {
    if (sql.includes('LIMIT $')) mainQueries += 1;
    return orig(sql, params);
  };
  const oob = await listGitHosts(pool, { page: '999999' });
  assert.deepEqual(oob.items, [], '越界页返空 items');
  assert.deepEqual(oob.pagination, { page: 999999, page_size: 10, total: 12, total_pages: 2 });
  assert.equal(mainQueries, 0, '越界页不得跑主查询');
  pool.query = orig;

  // options：最小字段（不含 base_url / admin_key）+ 恒全量（不随分页缩水）
  const options = await listGitHostOptions(pool);
  assert.equal(options.items.length, 12, 'options 恒全量');
  assert.deepEqual(Object.keys(options.items[0]).sort(), ['base_url', 'enabled', 'id', 'mode', 'name', 'provider']);
  assert.equal('admin_key' in options.items[0], false);
});

test('#1213 GET /api/admin/git-hosts/options 路由不被 /:id 吃掉，且仍要求管理员', async () => {
  const { base, pool, adminCookie, close } = await startHttpServer();
  try {
    assert.equal((await fetch(`${base}/api/admin/git-hosts/options`)).status, 401);
    pool.hosts.push({
      id: ID, name: 'Gitea', provider: 'gitea', base_url: 'https://git.example.test',
      admin_key: 'secret', mode: 'minted', enabled: true,
    });
    const res = await fetch(`${base}/api/admin/git-hosts/options`, { headers: { cookie: adminCookie } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.items.length, 1);
    assert.deepEqual(Object.keys(body.items[0]).sort(), ['base_url', 'enabled', 'id', 'mode', 'name', 'provider']);
    const paged = await (await fetch(`${base}/api/admin/git-hosts?page=1&page_size=5`, { headers: { cookie: adminCookie } })).json();
    assert.equal(paged.pagination.page_size, 5);
    assert.equal(paged.pagination.total, 1);
  } finally {
    await close();
  }
});
