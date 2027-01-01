// 业务总览页单测（issue #1244 切片 9，`DashboardView.vue`；设计 §4.3，后端契约 `portal/src/dashboard.js`）。
//
// 装配照 `MarketView.spec.ts`：直接挂视图 + 真实 i18n 单例 + 按 URL/方法分派的 fetch 桩，**不发真请求**。
// 红线（AGENTS §4）：不用 `w.emitted()`，判据全走 DOM 与请求桩。
//
// 用例编号：
//   ① 摘要计数：四个数逐键对上（total/idea/project/released），缺键 ⇒ — 而不是 0
//   ② 分组卡片：只含 idea/project（playground 行即便混进响应也不画）；卡片字段逐键（icon/名/owner/summary/updated_at/仓库链接/最新 release_no），缺值 ⇒ —
//   ③ **无排名红线**：整页（zh/en 两语）都不许出现 排名/排行/榜/rank；归一化产物同样无 rank 键
//   ④ 搜索/过滤/排序/分页：kind/owner/q/sort 变成 query 参数、翻页带 page；过滤变化页码归 1；
//      owner 候选项标签走 i18n（zh 全角/en 半角，不写死全角进 en 界面）
//   ⑤ 只读详情：点「详情」恰好 1 次 GET /api/applications/<id>（走既有接口，不新造）；面板无进入/编辑/审批动作
//   ⑤b 公开文档区（切片 9 挂账，§4.3）：点详情另发 1 次 GET .../docs；六类固定成行；
//      markdown 正文走站内渲染出口（**粗** ⇒ <strong>）；缺类显 —；docs 腿失败不牵连详情腿；无编辑入口
//   ⑤c 详情两条腿的独立与代次守卫（PR #1397 评审建议 1/8 跟进）：docs 永不 resolve 不拖死详情本体；
//      迟到的旧代次回包（成/败都有）不许盖新账、不污染 docsError
//   ⑥ 最近批准发布：应用名/release_no/批准时刻/短 SHA 逐条渲染；缺值 ⇒ —
//   ⑦ 双语成对：`dashboard.*` 叶子键 zh/en 一致，zh 真中文、en 真英文
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createRouter, createWebHashHistory } from 'vue-router';
import DashboardView from './DashboardView.vue';
import { i18n, setLocale } from '../i18n';
import { zhCN } from '../i18n/locales/zh-CN';
import { en } from '../i18n/locales/en';
import { DASHBOARD_PATH, normalizeDashboard } from '../api/dashboard';

interface Recorded { url: string; method: string; body: unknown }
// 返回 Promise ⇒ 该请求挂在途中（⑤c 的代次守卫/挂死腿用例靠这个控制回包时机）；async fetch 桩会自动接住。
type Handler = (call: Recorded) => Response | Promise<Response> | undefined;

const isDashboardUrl = (url: string) => url === DASHBOARD_PATH || url.startsWith(`${DASHBOARD_PATH}?`);
// 详情与文档两条腿各自可寻址（切片 9 挂账后一次点开会发两条 /api/applications/ 前缀的请求，
// 分类器必须把 `/docs` 从「详情本体」里分出去，否则⑤的「恰好 1 次」判据会被文档腿误伤）。
const isDetailUrl = (url: string) => url.startsWith('/api/applications/') && !url.endsWith('/docs');
const isDocsUrl = (url: string) => url.startsWith('/api/applications/') && url.endsWith('/docs');

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function stubFetch(handler: Handler): Recorded[] {
  const calls: Recorded[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const raw = typeof init?.body === 'string' ? init.body : null;
    const call: Recorded = { url, method, body: raw === null ? null : JSON.parse(raw) };
    calls.push(call);
    const response = handler(call);
    if (!response) throw new Error(`fetch 桩没有处理 ${method} ${url}`);
    return response;
  }));
  return calls;
}

// ── 夹具 ─────────────────────────────────────────────────────────────────────

function ideaCard(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'app_idea0000000000001', kind: 'idea', display_name: '计费想法',
    icon: 'bulb', summary: '把计费规则做成可配置', owner_user_id: 'u-alice',
    owner_login: 'alice', owner_display_name: 'Alice',
    updated_at: '2026-09-20T10:00:00Z', repo_url: null, latest_release_no: null,
    ...over,
  };
}

function projectCard(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'app_proj0000000000001', kind: 'project', display_name: 'GitLight',
    icon: null, summary: 'git 快照与巡检', owner_user_id: 'u-bob',
    owner_login: 'bob', owner_display_name: null,
    updated_at: '2026-09-21T08:30:00Z',
    repo_url: 'https://gitea.example/org/gitlight', latest_release_no: 7,
    ...over,
  };
}

function dashboardBody(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    summary: { total: 2, idea_count: 1, project_count: 1, released_project_count: 1 },
    groups: [
      { kind: 'idea', items: [ideaCard()] },
      { kind: 'project', items: [projectCard()] },
    ],
    pagination: { page: 1, page_size: 10, total: 2, total_pages: 1 },
    recent_releases: [{
      release_id: 'rel_0000000000000001', application_id: 'app_proj0000000000001',
      application_name: 'GitLight', release_no: 7,
      approved_at: '2026-09-19T12:00:00Z', commit_short_sha: 'a1b2c3d',
    }],
    ...over,
  };
}

function appDetail(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'app_proj0000000000001', display_name: 'GitLight', icon: null,
    kind: 'project', status: 'active', summary: 'git 快照与巡检',
    owner_user_id: 'u-bob',
    repo_host: 'primary', repo_org: 'org', repo_name: 'gitlight', repo_branch: 'main',
    created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-21T08:30:00Z',
    ...over,
  };
}

/** docDto（逐键照后端 `application-transitions.js` 的 docDto 投影）。 */
function docRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'doc_overview0000001', application_id: 'app_proj0000000000001',
    doc_type: 'overview', title: '项目概览', content_md: '## 一句话\n\n**要粗**的正文',
    content_sha256: 'a'.repeat(64), source_commit: null, updated_at: '2026-09-20T10:00:00Z',
    ...over,
  };
}

/** 默认只给两类（overview/links）——缺的四类就该显 —。 */
function docsBody(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    items: [
      docRow(),
      docRow({ id: 'doc_links000000000001', doc_type: 'links', title: '相关链接', content_md: '- [仓库](https://gitea.example/org/gitlight)' }),
    ],
    ...over,
  };
}

function makeRouter() {
  return createRouter({
    history: createWebHashHistory(),
    routes: [
      { path: '/', name: 'workbench', component: { template: '<div />' } },
      { path: '/dashboard', name: 'dashboard', component: DashboardView },
    ],
  });
}

async function mountWith(handler: Handler): Promise<{ wrapper: VueWrapper; calls: Recorded[] }> {
  const calls = stubFetch(handler);
  const wrapper = mount(DashboardView, { global: { plugins: [i18n, makeRouter()] } });
  await flushPromises();
  return { wrapper, calls };
}

/** 默认桩：看板两行 + 详情一份 + 文档一份。 */
function defaultHandler(extra: Handler = () => undefined): Handler {
  return (call) => {
    if (call.method === 'GET' && isDashboardUrl(call.url)) return json(200, dashboardBody());
    if (call.method === 'GET' && isDocsUrl(call.url)) return json(200, docsBody());
    if (call.method === 'GET' && isDetailUrl(call.url)) return json(200, appDetail());
    return extra(call);
  };
}

const text = (w: VueWrapper, testId: string): string => w.get(`[data-test="${testId}"]`).text();
const exists = (w: VueWrapper, testId: string): boolean => w.find(`[data-test="${testId}"]`).exists();

beforeEach(() => {
  setLocale('zh-CN');
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('① 摘要计数逐键对上（缺键 ⇒ —，不是 0）', () => {
  it('四个计数分别来自 summary 的四个键', async () => {
    const { wrapper } = await mountWith(defaultHandler());
    expect(text(wrapper, 'dashboard-summary-total')).toBe('2');
    expect(text(wrapper, 'dashboard-summary-idea')).toBe('1');
    expect(text(wrapper, 'dashboard-summary-project')).toBe('1');
    expect(text(wrapper, 'dashboard-summary-released')).toBe('1');
  });

  it('summary 缺键 ⇒ —（`Number(null)` 是 0，「0 个应用」是编值）', async () => {
    const { wrapper } = await mountWith((call) => {
      if (isDashboardUrl(call.url)) {
        return json(200, dashboardBody({ summary: {}, groups: [], pagination: { total: 0, total_pages: 0, page: 1, page_size: 10 }, recent_releases: [] }));
      }
      return undefined;
    });
    expect(text(wrapper, 'dashboard-summary-total')).toBe('—');
    expect(text(wrapper, 'dashboard-summary-released')).toBe('—');
  });

  it('summary 全 0 时如实显示 0（服务端说了 0，与缺键是两回事）', async () => {
    const { wrapper } = await mountWith((call) => {
      if (isDashboardUrl(call.url)) {
        return json(200, dashboardBody({
          summary: { total: 0, idea_count: 0, project_count: 0, released_project_count: 0 },
          groups: [], recent_releases: [],
          pagination: { page: 1, page_size: 10, total: 0, total_pages: 0 },
        }));
      }
      return undefined;
    });
    expect(text(wrapper, 'dashboard-summary-total')).toBe('0');
    expect(exists(wrapper, 'dashboard-empty')).toBe(true);
  });
});

describe('② 分组卡片（只含 idea/project；字段逐键；缺值 —）', () => {
  it('idea 与 project 各自成组，组内卡片字段逐键渲染', async () => {
    const { wrapper } = await mountWith(defaultHandler());
    expect(exists(wrapper, 'dashboard-card-app_idea0000000000001')).toBe(true);
    expect(exists(wrapper, 'dashboard-card-app_proj0000000000001')).toBe(true);
    // owner：显示名优先；缺显示名退登录名
    expect(text(wrapper, 'dashboard-card-owner-app_idea0000000000001')).toContain('Alice');
    expect(text(wrapper, 'dashboard-card-owner-app_proj0000000000001')).toContain('bob');
    // updated_at / summary 原文
    expect(text(wrapper, 'dashboard-card-updated-app_idea0000000000001')).toContain('2026-09-20T10:00:00Z');
    expect(text(wrapper, 'dashboard-card-summary-app_idea0000000000001')).toBe('把计费规则做成可配置');
    // project 的仓库链接（服务端拼好的 repo_url，原样 href）
    const repo = wrapper.get('[data-test="dashboard-card-repo-app_proj0000000000001"]');
    expect(repo.attributes('href')).toBe('https://gitea.example/org/gitlight');
    // 最新已批准 release_no
    expect(text(wrapper, 'dashboard-card-release-app_proj0000000000001')).toContain('#7');
    expect(text(wrapper, 'dashboard-card-release-app_idea0000000000001')).toContain('—');
  });

  it('playground 行即便混进响应也不画（§4.3：playground 不上公开看板，前端白名单兜底）', async () => {
    const { wrapper } = await mountWith((call) => {
      if (isDashboardUrl(call.url)) {
        return json(200, dashboardBody({
          groups: [
            { kind: 'idea', items: [ideaCard(), ideaCard({ id: 'app_pg00000000000001', kind: 'playground', display_name: '偷偷混进来的试验场' })] },
            { kind: 'project', items: [] },
          ],
        }));
      }
      return undefined;
    });
    expect(exists(wrapper, 'dashboard-card-app_pg00000000000001')).toBe(false);
    expect(wrapper.text()).not.toContain('偷偷混进来的试验场');
  });

  it('缺值 ⇒ —：summary/owner/updated/repo 缺键不编词', async () => {
    const { wrapper } = await mountWith((call) => {
      if (isDashboardUrl(call.url)) {
        return json(200, dashboardBody({
          groups: [{
            kind: 'project',
            items: [projectCard({
              summary: null, owner_display_name: null, owner_login: null,
              updated_at: null, repo_url: null, latest_release_no: null,
            })],
          }],
        }));
      }
      return undefined;
    });
    expect(text(wrapper, 'dashboard-card-summary-app_proj0000000000001')).toBe('—');
    expect(text(wrapper, 'dashboard-card-owner-app_proj0000000000001')).toContain('—');
    expect(text(wrapper, 'dashboard-card-updated-app_proj0000000000001')).toContain('—');
    // 仓库链接解不出 ⇒ 不出链接，退化成 `仓库：—`（不写「无仓库」的假话，也不留死链）
    expect(exists(wrapper, 'dashboard-card-repo-app_proj0000000000001')).toBe(false);
    expect(exists(wrapper, 'dashboard-card-repo-missing-app_proj0000000000001')).toBe(true);
    expect(text(wrapper, 'dashboard-card-release-app_proj0000000000001')).toContain('—');
  });

  it('图标三档画法：预设键画站内 SVG、emoji 画文本、不认识的回退 kind 图标（不打印裸键名）', async () => {
    const { wrapper } = await mountWith((call) => {
      if (isDashboardUrl(call.url)) {
        return json(200, dashboardBody({
          groups: [
            { kind: 'idea', items: [ideaCard({ id: 'app_a0000000000000001', icon: 'flask' }), ideaCard({ id: 'app_b0000000000000002', icon: '🚀' }), ideaCard({ id: 'app_c0000000000000003', icon: 'ic_ab12cd' })] },
            { kind: 'project', items: [] },
          ],
        }));
      }
      return undefined;
    });
    expect(wrapper.get('[data-test="dashboard-card-icon-app_a0000000000000001"] svg').attributes('data-icon')).toBe('flask');
    expect(text(wrapper, 'dashboard-card-icon-app_b0000000000000002')).toContain('🚀');
    const fallback = text(wrapper, 'dashboard-card-icon-app_c0000000000000003');
    expect(fallback).not.toContain('ic_ab12cd');
  });
});

describe('③ 无排名红线（§4.3）', () => {
  const RANK_WORDS = ['排名', '排行', '榜', 'rank', 'Rank', 'leaderboard'];

  it('zh 界面整页没有出现任何排名措辞', async () => {
    await setLocale('zh-CN');
    const { wrapper } = await mountWith(defaultHandler());
    const page = wrapper.text();
    for (const word of RANK_WORDS) expect(page, word).not.toContain(word);
  });

  it('en 界面同样没有 rank/leaderboard 措辞', async () => {
    // #1270：en 语言表是动态加载——必须 await，否则挂载瞬间还是 zh 文案（测了个寂寞）。
    await setLocale('en');
    const { wrapper } = await mountWith(defaultHandler());
    const page = wrapper.text();
    for (const word of ['rank', 'Rank', 'leaderboard', 'Leaderboard']) expect(page, word).not.toContain(word);
    await setLocale('zh-CN');
  });

  it('归一化产物只有声明过的键：没有 rank/leaderboard 键（服务端混进 rankings 段也带不进视图）', () => {
    const page = normalizeDashboard(dashboardBody({
      rankings: [{ app: 'app_proj0000000000001', access_rank: 1 }],
    }), { page: 1, pageSize: 10 });
    const keys = Object.keys(page);
    expect(keys).toEqual(['summary', 'groups', 'recentReleases', 'pagination']);
    const cardKeys = Object.keys(page.groups.project[0]).sort();
    expect(cardKeys).toEqual([
      'displayName', 'icon', 'id', 'kind', 'latestReleaseNo', 'ownerId', 'ownerName', 'repoUrl', 'summary', 'updatedAt',
    ]);
  });
});

describe('④ 搜索/过滤/排序/分页（判据全在请求桩的 URL 上）', () => {
  it('挂载恰好 1 次看板请求，且带 page/page_size', async () => {
    const { calls } = await mountWith(defaultHandler());
    const lists = calls.filter((c) => isDashboardUrl(c.url));
    expect(lists).toHaveLength(1);
    expect(lists[0].url).toContain('page=1');
    expect(lists[0].url).toContain('page_size=10');
  });

  it('kind 过滤：选 project ⇒ 重发带 kind=project 且 page 归 1', async () => {
    const { wrapper, calls } = await mountWith(defaultHandler());
    await wrapper.get('[data-test="dashboard-filter-kind"]').setValue('project');
    await flushPromises();
    const last = calls.filter((c) => isDashboardUrl(c.url)).at(-1)!;
    expect(last.url).toContain('kind=project');
    expect(last.url).toContain('page=1');
  });

  it('关键词 + 属主 + 排序：点「搜索」后拼进 query', async () => {
    const { wrapper, calls } = await mountWith(defaultHandler());
    await wrapper.get('[data-test="dashboard-filter-q"]').setValue('git 快照');
    await wrapper.get('[data-test="dashboard-filter-owner"]').setValue('u-bob');
    await wrapper.get('[data-test="dashboard-filter-sort"]').setValue('name');
    await wrapper.get('[data-test="dashboard-filter-apply"]').trigger('click');
    await flushPromises();
    const last = calls.filter((c) => isDashboardUrl(c.url)).at(-1)!;
    // 用 URLSearchParams 解参数再对值（桩里的编码形态是 `+`/`%20` 两种都合法，判据在解码后的值）。
    const params = new URLSearchParams(last.url.split('?')[1] ?? '');
    expect(params.get('q')).toBe('git 快照');
    expect(params.get('owner')).toBe('u-bob');
    expect(params.get('sort')).toBe('name');
  });

  it('owner 候选项标签走 i18n：zh 全角括号、en 半角（写死全角会让 en 界面出现全角标点，PR #1389 nit）', async () => {
    const zh = await mountWith(defaultHandler());
    expect(zh.wrapper.get('[data-test="dashboard-filter-owner"]').text()).toContain('Alice（用户 u-alice）');

    await setLocale('en');
    const enMount = await mountWith(defaultHandler());
    const enLabel = enMount.wrapper.get('[data-test="dashboard-filter-owner"]').text();
    expect(enLabel).toContain('Alice (user u-alice)');
    expect(enLabel).not.toContain('（');
  });

  it('翻页：total 超一页时点第 2 页 ⇒ page=2', async () => {
    const { wrapper, calls } = await mountWith((call) => {
      if (isDashboardUrl(call.url)) {
        return json(200, dashboardBody({ pagination: { page: 1, page_size: 10, total: 30, total_pages: 3 } }));
      }
      return undefined;
    });
    await wrapper.get('[data-test="dashboard-pagination"] [data-test="pagination-page-2"]').trigger('click');
    await flushPromises();
    const last = calls.filter((c) => isDashboardUrl(c.url)).at(-1)!;
    expect(last.url).toContain('page=2');
  });
});

describe('⑤ 只读详情（走既有 GET /api/applications/:id，不新造接口）', () => {
  it('点卡片「详情」：恰好 1 次详情请求；面板渲染后没有进入/编辑/归档动作', async () => {
    const { wrapper, calls } = await mountWith(defaultHandler());
    await wrapper.get('[data-test="dashboard-card-detail-app_proj0000000000001"]').trigger('click');
    await flushPromises();
    const details = calls.filter((c) => isDetailUrl(c.url));
    expect(details).toHaveLength(1);
    expect(details[0].url).toBe('/api/applications/app_proj0000000000001');
    expect(details[0].method).toBe('GET');
    // 文档腿另计 1 次（不新造接口：走审批片已合入的 GET /api/applications/:id/docs）
    const docsCalls = calls.filter((c) => isDocsUrl(c.url));
    expect(docsCalls).toHaveLength(1);
    expect(docsCalls[0].url).toBe('/api/applications/app_proj0000000000001/docs');

    expect(text(wrapper, 'dashboard-detail-name')).toBe('GitLight');
    expect(text(wrapper, 'dashboard-detail-summary')).toBe('git 快照与巡检');
    // 详情的仓库四键（host/org/name 拼合，分支单独一行）
    expect(text(wrapper, 'dashboard-detail-repo')).toBe('primary/org/gitlight');
    expect(text(wrapper, 'dashboard-detail-branch')).toContain('main');

    // 只读：整份详情里没有任何动作按钮（进入对话 / 编辑 / 归档都在书架，不在这里）
    const buttons = wrapper.get('[data-test="dashboard-detail"]').findAll('button');
    expect(buttons.map((b) => b.text())).toEqual(['收起']);
  });

  it('详情请求失败 ⇒ 面板说错误，不拿空壳冒充详情', async () => {
    const { wrapper } = await mountWith((call) => {
      if (isDashboardUrl(call.url)) return json(200, dashboardBody());
      if (isDetailUrl(call.url)) return json(404, { error: { code: 'not_found', message: '应用不存在' } });
      if (isDocsUrl(call.url)) return json(404, { error: { code: 'not_found', message: '应用不存在' } });
      return undefined;
    });
    await wrapper.get('[data-test="dashboard-card-detail-app_proj0000000000001"]').trigger('click');
    await flushPromises();
    expect(exists(wrapper, 'dashboard-detail-error')).toBe(true);
    expect(text(wrapper, 'dashboard-detail-error')).toContain('应用不存在');
  });
});

describe('⑤b 只读详情公开文档区（切片 9 挂账，§4.3：六类固定成行；markdown 走站内渲染出口；缺类显 —；只读）', () => {
  const SIX = ['overview', 'requirements', 'design', 'operations', 'decisions', 'links'];

  it('点详情另发恰好 1 次 GET .../docs；六类固定成行全在，有类的标题与正文都渲染', async () => {
    const { wrapper } = await mountWith(defaultHandler());
    await wrapper.get('[data-test="dashboard-card-detail-app_proj0000000000001"]').trigger('click');
    await flushPromises();
    expect(exists(wrapper, 'dashboard-detail-docs')).toBe(true);
    for (const docType of SIX) expect(exists(wrapper, `dashboard-detail-doc-${docType}`), docType).toBe(true);
    expect(text(wrapper, 'dashboard-detail-doc-title-overview')).toBe('项目概览');
    // markdown 走站内统一出口 `lib/markdown`（不自造渲染器）：**粗** ⇒ <strong>，## 标题 ⇒ <h2>，而不是裸星号
    const overviewHtml = wrapper.get('[data-test="dashboard-detail-doc-content-overview"]').element.innerHTML;
    expect(overviewHtml).toContain('<strong>要粗</strong>');
    expect(overviewHtml).toContain('<h2>');
    expect(overviewHtml).not.toContain('**要粗**');
    // links 正文里的 markdown 链接渲染成真链接（href 原样，target/rel 由渲染器白名单口径自带）
    expect(wrapper.get('[data-test="dashboard-detail-doc-content-links"]').element.innerHTML)
      .toContain('href="https://gitea.example/org/gitlight"');
  });

  it('缺类显 —（不拿空壳冒充有正文）；有类不显缺失标记', async () => {
    const { wrapper } = await mountWith(defaultHandler());
    await wrapper.get('[data-test="dashboard-card-detail-app_proj0000000000001"]').trigger('click');
    await flushPromises();
    for (const docType of ['requirements', 'design', 'operations', 'decisions']) {
      expect(text(wrapper, `dashboard-detail-doc-missing-${docType}`), docType).toBe('—');
      expect(exists(wrapper, `dashboard-detail-doc-content-${docType}`), docType).toBe(false);
    }
    expect(exists(wrapper, 'dashboard-detail-doc-missing-overview')).toBe(false);
  });

  it('docs 腿失败不牵连详情腿：docs 500 ⇒ 只有文档区报错（message 原样），简介照常渲染', async () => {
    const { wrapper } = await mountWith((call) => {
      if (isDashboardUrl(call.url)) return json(200, dashboardBody());
      if (isDetailUrl(call.url)) return json(200, appDetail());
      if (isDocsUrl(call.url)) return json(500, { error: { code: 'internal', message: '文档服务炸了' } });
      return undefined;
    });
    await wrapper.get('[data-test="dashboard-card-detail-app_proj0000000000001"]').trigger('click');
    await flushPromises();
    expect(text(wrapper, 'dashboard-detail-docs-error')).toContain('文档服务炸了');
    expect(text(wrapper, 'dashboard-detail-summary')).toBe('git 快照与巡检');
    // 出错态不拿六行假「—」冒充「查过且没有」
    expect(exists(wrapper, 'dashboard-detail-doc-overview')).toBe(false);
  });

  it('只读：文档区零按钮/零输入（编辑入口都在书架，不在这里）', async () => {
    const { wrapper } = await mountWith(defaultHandler());
    await wrapper.get('[data-test="dashboard-card-detail-app_proj0000000000001"]').trigger('click');
    await flushPromises();
    const docsSection = wrapper.get('[data-test="dashboard-detail-docs"]');
    expect(docsSection.findAll('button')).toHaveLength(0);
    expect(docsSection.findAll('input, textarea, select')).toHaveLength(0);
  });
});

describe('⑤c 详情两条腿独立落地与 detailSeq 代次守卫（PR #1397 评审建议 1/8 跟进）', () => {
  /** 手动可控的 fetch 桩：按 URL 登记 deferred，测试自己决定谁先回包、谁迟到。 */
  interface Deferred { promise: Promise<Response>; resolve: (r: Response) => void; reject: (e: unknown) => void }
  function makeDeferred(): Deferred {
    let resolve!: (r: Response) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<Response>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  }

  it('docs 腿永不 resolve ⇒ 详情本体照常出现（docs 慢/挂住不许把详情钉在 loading，建议 1）', async () => {
    // 永不 settle 的 docs 腿（挂在 fetch 里）：只验「详情腿不等它」，测试本身不阻塞在它上面。
    const never: Promise<Response> = new Promise(() => {});
    const { wrapper } = await mountWith((call) => {
      if (isDashboardUrl(call.url)) return json(200, dashboardBody());
      if (isDetailUrl(call.url)) return json(200, appDetail());
      if (isDocsUrl(call.url)) return never;
      return undefined;
    });
    await wrapper.get('[data-test="dashboard-card-detail-app_proj0000000000001"]').trigger('click');
    await flushPromises();
    // 详情腿自己落地：简介/仓库照常渲染，详情 loading 已收（此前 allSettled 写法会整块钉在 loading）。
    expect(exists(wrapper, 'dashboard-detail-loading')).toBe(false);
    expect(text(wrapper, 'dashboard-detail-summary')).toBe('git 快照与巡检');
    expect(text(wrapper, 'dashboard-detail-repo')).toBe('primary/org/gitlight');
    expect(exists(wrapper, 'dashboard-detail-readonly')).toBe(true);
    // docs 区老实显示自己的 loading（诚实读数：还在转，不是报错也不是空）。
    expect(exists(wrapper, 'dashboard-detail-docs-loading')).toBe(true);
  });

  it('点 A（两腿挂起）→ 点 B（立刻回包）→ 放行 A 迟到：面板仍是 B，docsError 不被 A 的失败污染（建议 8）', async () => {
    // A = idea 卡（app_idea…），两腿都拿 deferred 挂住；B = project 卡（app_proj…），两腿立刻回包。
    const detailA = makeDeferred();
    const docsA = makeDeferred();
    const { wrapper } = await mountWith((call) => {
      if (isDashboardUrl(call.url)) return json(200, dashboardBody());
      if (call.url === '/api/applications/app_idea0000000000001') return detailA.promise;
      if (call.url === '/api/applications/app_idea0000000000001/docs') return docsA.promise;
      if (isDetailUrl(call.url)) return json(200, appDetail()); // B：GitLight
      if (isDocsUrl(call.url)) return json(200, docsBody()); // B 的 docs
      return undefined;
    });
    await wrapper.get('[data-test="dashboard-card-detail-app_idea0000000000001"]').trigger('click');
    await flushPromises();
    expect(exists(wrapper, 'dashboard-detail-loading')).toBe(true); // A 在途：详情转 loading
    // 切去 B：两腿立刻回包 ⇒ 面板已是 B。
    await wrapper.get('[data-test="dashboard-card-detail-app_proj0000000000001"]').trigger('click');
    await flushPromises();
    expect(text(wrapper, 'dashboard-detail-name')).toBe('GitLight');
    expect(text(wrapper, 'dashboard-detail-doc-title-overview')).toBe('项目概览');
    // 放行 A 的迟到回包：详情腿「成功」但带着 A 的名字，docs 腿直接失败。
    detailA.resolve(json(200, appDetail({ id: 'app_idea0000000000001', display_name: '计费想法', summary: 'A 的迟到简介' })));
    docsA.reject(new Error('A 的文档腿迟到了'));
    await flushPromises();
    // 代次守卫：迟到的 A 不许盖 B 的账（名称/简介/文档都仍是 B）。
    expect(text(wrapper, 'dashboard-detail-name')).toBe('GitLight');
    expect(text(wrapper, 'dashboard-detail-summary')).toBe('git 快照与巡检');
    expect(text(wrapper, 'dashboard-detail-doc-title-overview')).toBe('项目概览');
    // docsError 不被 A 的失败污染：B 的文档区照常是六行，没有红色错误。
    expect(exists(wrapper, 'dashboard-detail-docs-error')).toBe(false);
    expect(exists(wrapper, 'dashboard-detail-doc-overview')).toBe(true);
  });
});

describe('⑥ 最近批准发布列表', () => {
  it('应用名 / release_no / 批准时刻 / 短 SHA 逐条渲染', async () => {
    const { wrapper } = await mountWith(defaultHandler());
    const row = text(wrapper, 'dashboard-release-rel_0000000000000001');
    expect(row).toContain('GitLight');
    expect(row).toContain('#7');
    expect(row).toContain('2026-09-19T12:00:00Z');
    expect(text(wrapper, 'dashboard-release-sha-rel_0000000000000001')).toBe('a1b2c3d');
  });

  it('空列表 ⇒ 该段整体不出（没有已批准发布就不立一块假看板）', async () => {
    const { wrapper } = await mountWith((call) => {
      if (isDashboardUrl(call.url)) return json(200, dashboardBody({ recent_releases: [] }));
      return undefined;
    });
    expect(exists(wrapper, 'dashboard-releases')).toBe(false);
  });
});

describe('⑦ 双语成对（dashboard.* 与 admin.tabs.ops）', () => {
  const CJK = /[\u4e00-\u9fff]/;
  function leafPaths(value: unknown, prefix = ''): string[] {
    if (value !== null && typeof value === 'object') {
      return Object.entries(value as Record<string, unknown>)
        .flatMap(([key, child]) => leafPaths(child, prefix ? `${prefix}.${key}` : key));
    }
    return [prefix];
  }

  it('dashboard.* 的叶子键两边完全一致，zh 真中文、en 真英文', () => {
    const zh = leafPaths(zhCN.dashboard, 'dashboard').sort();
    const enKeys = leafPaths(en.dashboard, 'dashboard').sort();
    expect(enKeys).toEqual(zh);
    expect(zh.length).toBeGreaterThan(20);
    const read = (root: unknown, path: string): string => path.split('.').reduce<unknown>(
      (node, seg) => (node as Record<string, unknown>)[seg], root,
    ) as string;
    for (const path of zh) {
      expect(read(zhCN, path), path).toMatch(CJK);
      expect(read(en, path), path).not.toMatch(CJK);
    }
  });

  it('admin 导航的「运维」双语都在（只加路由不加 tab ⇒ 这页没入口，等于没做）', () => {
    expect(zhCN.admin.tabs.ops).toMatch(CJK);
    expect(en.admin.tabs.ops).toBe('Operations');
  });
});
