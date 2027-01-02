// 生命周期面板单测（issue #1244 切片 5/7，`components/ShelfAppOpsPanel.vue`；设计 §4.1 / §8.2.1 / §9.2）。
//
// 直接挂组件 + fetch 桩（不发真请求）；红线（AGENTS §4）：不用 `w.emitted()`，判据全走 DOM 与请求桩。
//
// 用例编号就是交付报告里引用的编号：
//   ① 非 owner 只读：跃迁/发布/文档写入口整段不渲染；文档正文仍可读
//   ② owner 跃迁入钮按当前 kind 出；申请发 POST body `{kind}`；失败的服务端 message 原样上屏
//   ③ 提交发布仅 project 且 active；POST body 带 notes；预检失败时 reason 上屏
//   ④ 文档保存的乐观并发：更新 ⇒ PUT body 带 base_sha256（GET 回来的 content_sha256）；
//      新建 ⇒ 不带；409 doc_conflict ⇒ 服务端 message 原样上屏并重读列表换新基线；
//      发布失败只重读 issue 不动 docs，打开中的编辑器基线不被静默刷新（PR #1392 建议 1）；
//      新建撞 doc_exists 重读后，二次保存的 title/基线取新读到的现行行（PR #1392 建议 2）；
//   ⑤ 发布记录区显示状态/v 号/短 commit/notes/决定备注；issue 区显示 open 项 + severity；
//      issues 请求 URL 字面钉死（PR #1392 nit 3：防 path 常量与实现同源假绿）。
//   ⑥ appOps.* 双语成对（zh 真中文、en 真英文）
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import ShelfAppOpsPanel from './ShelfAppOpsPanel.vue';
import { i18n, setLocale } from '../i18n';
import { zhCN } from '../i18n/locales/zh-CN';
import { en } from '../i18n/locales/en';
import { applicationDocsPath, applicationIssuesPath, applicationReleasesPath, OPEN_ISSUES_QUERY } from '../api/approvals';
import type { ShelfApplication } from '../api/applications';

const CJK = /[\u4e00-\u9fff]/;
const APP_ID = 'app_play0000000000001';
/** issues 腿的真实请求 URL（PR #1391 评审 nit：path 与 query 拆开后的拼法仍必须逐字不变）。 */
const ISSUES_URL = `${applicationIssuesPath(APP_ID)}${OPEN_ISSUES_QUERY}`;

// ── fetch 桩 ─────────────────────────────────────────────────────────────────
interface Recorded { url: string; method: string; body: Record<string, unknown> | null }
type Handler = (call: Recorded) => Response | undefined;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}
function fail(status: number, code: string, message: string): Response {
  return json(status, { error: { code, message } });
}
function stubFetch(handler: Handler): Recorded[] {
  const calls: Recorded[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const raw = typeof init?.body === 'string' ? init.body : null;
    const call: Recorded = { url, method, body: raw === null ? null : JSON.parse(raw) as Record<string, unknown> };
    calls.push(call);
    const response = handler(call);
    if (!response) throw new Error(`fetch 桩没有处理 ${method} ${url}`);
    return response;
  }));
  return calls;
}

// ── 夹具 ─────────────────────────────────────────────────────────────────────
function app(over: Partial<ShelfApplication> = {}): ShelfApplication {
  return {
    id: APP_ID, displayName: '应用一', icon: null, kind: 'playground', status: 'active',
    summary: null, ownerId: 'u-mine', ownerSupervisorId: '', ownerName: 'alice', updated_at: null, repo: null, ...over,
  };
}

const DOC_OVERVIEW = {
  id: 'doc_00000000000000001', application_id: APP_ID, doc_type: 'overview',
  // title 故意与 doc_type 不同：保存时不带 title ⇒ 后端把自定义标题静默洗成 doc_type（PR #1391 评审 S4），
  // 同名字就验不出这个差。
  title: '概览·项目一',
  content_md: '# 旧正文', content_sha256: 'a'.repeat(64), source_commit: 'b'.repeat(40),
  updated_by: 'u-mine', updated_by_kind: 'user', created_at: '2026-02-01T00:00:00Z', updated_at: '2026-02-02T00:00:00Z',
};

async function mountPanel(
  props: { app: ShelfApplication; isOwner: boolean },
  handler: Handler,
): Promise<{ wrapper: VueWrapper; calls: Recorded[] }> {
  const calls = stubFetch(handler);
  const wrapper = mount(ShelfAppOpsPanel, { props, global: { plugins: [i18n] } });
  await flushPromises();
  return { wrapper, calls };
}

/** 三读全 200 空表的缺省桩；可用 overrides 覆写。 */
function baseHandler(overrides: Partial<Record<string, Response | ((c: Recorded) => Response | undefined)>> = {}): Handler {
  return (call) => {
    for (const [prefix, value] of Object.entries(overrides)) {
      if (call.url === prefix || call.url.startsWith(prefix)) {
        return typeof value === 'function' ? value(call) : value;
      }
    }
    if (call.url === applicationDocsPath(APP_ID)) return json(200, { items: [] });
    if (call.url === applicationReleasesPath(APP_ID)) return json(200, { items: [] });
    if (call.url === ISSUES_URL) return json(200, { items: [] });
    return undefined;
  };
}

beforeEach(() => { localStorage.clear(); setLocale('zh-CN'); });
afterEach(() => { vi.unstubAllGlobals(); });

const exists = (w: VueWrapper, testId: string): boolean => w.find(`[data-test="${testId}"]`).exists();

describe('① 非 owner 只读', () => {
  it('跃迁按钮 / 发布表单 / 文档编辑钮整段不渲染；文档正文仍显示', async () => {
    const { wrapper } = await mountPanel(
      { app: app({ kind: 'idea' }), isOwner: false },
      baseHandler({ [applicationDocsPath(APP_ID)]: json(200, { items: [DOC_OVERVIEW] }) }),
    );
    expect(exists(wrapper, 'app-ops-actions')).toBe(false);
    expect(exists(wrapper, 'app-ops-request-i2p')).toBe(false);
    expect(exists(wrapper, 'app-ops-doc-edit-overview')).toBe(false);
    expect(wrapper.get('[data-test="app-ops-doc-overview"]').text()).toContain('# 旧正文');
  });
});

describe('② owner 跃迁申请', () => {
  it('playground 只出 p2i 钮；idea 只出 i2p 钮；project 两个都不出', async () => {
    const playground = await mountPanel({ app: app({ kind: 'playground' }), isOwner: true }, baseHandler());
    expect(exists(playground.wrapper, 'app-ops-request-p2i')).toBe(true);
    expect(exists(playground.wrapper, 'app-ops-request-i2p')).toBe(false);

    const idea = await mountPanel({ app: app({ kind: 'idea' }), isOwner: true }, baseHandler());
    expect(exists(idea.wrapper, 'app-ops-request-p2i')).toBe(false);
    expect(exists(idea.wrapper, 'app-ops-request-i2p')).toBe(true);

    const project = await mountPanel({ app: app({ kind: 'project' }), isOwner: true }, baseHandler());
    expect(exists(project.wrapper, 'app-ops-request-p2i')).toBe(false);
    expect(exists(project.wrapper, 'app-ops-request-i2p')).toBe(false);
  });

  it('点申请 ⇒ POST /transitions body 恰为 `{kind:"playground_to_idea"}`；成功提示上屏', async () => {
    const { wrapper, calls } = await mountPanel(
      { app: app({ kind: 'playground' }), isOwner: true },
      (call) => {
        if (call.method === 'POST' && call.url === `/api/applications/${APP_ID}/transitions`) {
          return json(201, { transition: {}, docs_gate: null, duplicate_check: { status: 'unavailable', pending_evaluation: true } });
        }
        return baseHandler()(call);
      },
    );
    await wrapper.get('[data-test="app-ops-request-p2i"]').trigger('click');
    await flushPromises();
    const post = calls.find((c) => c.method === 'POST');
    expect(post?.url).toBe(`/api/applications/${APP_ID}/transitions`);
    expect(post?.body).toEqual({ kind: 'playground_to_idea' });
    expect(wrapper.get('[data-test="app-ops-transition-msg"]').text()).toBe('申请已提交，等待审批。');
  });

  it('失败（409 no_supervisor_route）的服务端 message 原样进 role=alert', async () => {
    const { wrapper } = await mountPanel(
      { app: app({ kind: 'playground' }), isOwner: true },
      (call) => {
        if (call.method === 'POST') {
          return fail(409, 'no_supervisor_route', '没有直属主管，playground → idea 没有审批通道（§8.1）');
        }
        return baseHandler()(call);
      },
    );
    await wrapper.get('[data-test="app-ops-request-p2i"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="app-ops-transition-error"]').text())
      .toBe('没有直属主管，playground → idea 没有审批通道（§8.1）');
  });

  it('门禁失败行本地化（PR #1391 评审 nit）：枚举码 design: stale ⇒ 人话；表外新码原样显', async () => {
    const { wrapper } = await mountPanel(
      { app: app({ kind: 'idea' }), isOwner: true },
      (call) => {
        if (call.method === 'POST' && call.url === `/api/applications/${APP_ID}/transitions`) {
          return json(201, {
            transition: {},
            docs_gate: { status: 'failed', failures: [
              { doc_type: 'design', reason: 'stale' },
              { doc_type: 'operations', reason: 'brand_new_code' },
            ] },
            duplicate_check: { status: 'unavailable', pending_evaluation: true },
          });
        }
        return baseHandler()(call);
      },
    );
    await wrapper.get('[data-test="app-ops-request-i2p"]').trigger('click');
    await flushPromises();
    const gate = wrapper.get('[data-test="app-ops-transition-gate"]').text();
    // 已知码：docType 走 `appOps.docType.*`、reason 走 `appOps.gateReason.*`，不再是裸枚举码。
    expect(gate).toContain('设计: 文档的 source_commit 与钉住的提交不一致（文档不许悄悄描述旧提交）');
    expect(gate).not.toContain('design: stale');
    // 表外的新 reason 不猜 ⇒ 原样显码（docType 同理：这里 operations 已知 ⇒ 「运维」）。
    expect(gate).toContain('运维: brand_new_code');
  });
});

describe('③ 提交发布', () => {
  it('仅 project 且 active 出表单；POST body 带 notes；预检失败 ⇒ note 上屏', async () => {
    const initializing = await mountPanel(
      { app: app({ kind: 'project', status: 'initializing' }), isOwner: true }, baseHandler(),
    );
    expect(exists(initializing.wrapper, 'app-ops-release-form')).toBe(false);
    const notProject = await mountPanel({ app: app({ kind: 'idea' }), isOwner: true }, baseHandler());
    expect(exists(notProject.wrapper, 'app-ops-release-form')).toBe(false);

    vi.unstubAllGlobals();
    const { wrapper, calls } = await mountPanel(
      { app: app({ kind: 'project', status: 'active' }), isOwner: true },
      (call) => {
        if (call.method === 'POST' && call.url === applicationReleasesPath(APP_ID)) {
          return json(201, {
            release: { id: 'rel_00000000000000001', application_id: APP_ID, status: 'precheck_failed', requested_by: 'u-mine', commit_sha: 'c'.repeat(40) },
            precheck: { outcome: 'failed', note: '工作树有 2 个未提交修改：commit 后重新申请' },
          });
        }
        return baseHandler()(call);
      },
    );
    await wrapper.get('[data-test="app-ops-release-notes"]').setValue('发版说明');
    await wrapper.get('[data-test="app-ops-release-submit"]').trigger('click');
    await flushPromises();
    const post = calls.find((c) => c.method === 'POST');
    expect(post?.body).toEqual({ notes: '发版说明' });
    expect(wrapper.get('[data-test="app-ops-release-msg"]').text()).toContain('预检未通过');
    expect(wrapper.get('[data-test="app-ops-release-precheck-note"]').text())
      .toBe('工作树有 2 个未提交修改：commit 后重新申请');
  });

  it('仓库绑定分支跟着请求走（PR #1391 评审 S2）：有 branch ⇒ body 带 source_branch；无仓库/无 branch ⇒ 不带键', async () => {
    const bound = await mountPanel(
      {
        app: app({
          kind: 'project', status: 'active',
          repo: { host: 'git.test', org: 'acme', name: 'widget', branch: 'release/1.2' },
        }),
        isOwner: true,
      },
      (call) => {
        if (call.method === 'POST' && call.url === applicationReleasesPath(APP_ID)) {
          return json(201, {
            release: { id: 'rel_00000000000000001', application_id: APP_ID, status: 'pending_approval', requested_by: 'u-mine' },
            precheck: { outcome: 'passed' },
          });
        }
        return baseHandler()(call);
      },
    );
    await bound.wrapper.get('[data-test="app-ops-release-notes"]').setValue('绑分支发版');
    await bound.wrapper.get('[data-test="app-ops-release-submit"]').trigger('click');
    await flushPromises();
    const post = bound.calls.find((c) => c.method === 'POST');
    // 不是 `main` 的绑定分支不递上去 ⇒ 服务端拿 `main` 去对 ⇒ 恒 wrong_branch（评审指出的死路）。
    expect(post?.body).toEqual({ notes: '绑分支发版', source_branch: 'release/1.2' });

    // 仓库在但没分支格 / 整段无仓库：都不带键，服务端回落 `main`（旧行为不变）。
    vi.unstubAllGlobals();
    const unbound = await mountPanel(
      { app: app({ kind: 'project', status: 'active', repo: { host: 'git.test', org: null, name: 'w', branch: null } }), isOwner: true },
      baseHandler({
        [applicationReleasesPath(APP_ID)]: (call) => call.method === 'POST'
          ? json(201, { release: { id: 'rel_00000000000000002', application_id: APP_ID, status: 'pending_approval', requested_by: 'u-mine' }, precheck: { outcome: 'passed' } })
          : json(200, { items: [] }),
      }),
    );
    await unbound.wrapper.get('[data-test="app-ops-release-submit"]').trigger('click');
    await flushPromises();
    const post2 = unbound.calls.find((c) => c.method === 'POST');
    expect(post2?.body).toEqual({});
    expect(post2?.body && 'source_branch' in post2.body).toBe(false);
  });

  it('预置条件 409（服务端已开 blocking issue 并 COMMIT）⇒ message 上屏 + issue 区当场重读可见（PR #1391 评审 S3）', async () => {
    const NEW_ISSUE = {
      id: 'ais_precheck00000001', application_id: APP_ID, source: 'precheck',
      title: '发布预检未通过：wrong_branch', status: 'open', severity: 'blocking', created_at: '2026-02-05T00:00:00Z',
    };    let issuesReads = 0;
    const { wrapper } = await mountPanel(
      { app: app({ kind: 'project', status: 'active' }), isOwner: true },
      (call) => {
        if (call.method === 'POST' && call.url === applicationReleasesPath(APP_ID)) {
          return fail(409, 'release_precondition_failed', '当前分支是 main，不是申请的目标分支 release/1.2：请切回后重新申请');
        }
        if (call.url === ISSUES_URL) {
          issuesReads += 1;
          return json(200, { items: issuesReads === 1 ? [] : [NEW_ISSUE] });
        }
        return baseHandler()(call);
      },
    );
    // 首读：issue 区还是空的（失败还没发生）。
    expect(exists(wrapper, 'app-ops-issue-ais_precheck00000001')).toBe(false);
    await wrapper.get('[data-test="app-ops-release-submit"]').trigger('click');
    await flushPromises();
    // message 原样上屏（旧行为不变）…
    expect(wrapper.get('[data-test="app-ops-release-error"]').text())
      .toBe('当前分支是 main，不是申请的目标分支 release/1.2：请切回后重新申请');
    // …且 issue 区不必刷新页面就能看见服务端刚开的那张单（旧行为：要刷新才见）。
    expect(issuesReads).toBeGreaterThanOrEqual(2);
    expect(wrapper.get('[data-test="app-ops-issue-ais_precheck00000001"]').text())
      .toContain('发布预检未通过：wrong_branch');
  });

  it('发布失败只重读 issue，不重读 docs（PR #1392 建议 1）：打开中的编辑器基线不被静默刷新', async () => {
    let docsReads = 0;
    const { wrapper, calls } = await mountPanel(
      { app: app({ kind: 'project', status: 'active' }), isOwner: true },
      (call) => {
        if (call.method === 'GET' && call.url === applicationDocsPath(APP_ID)) {
          docsReads += 1;
          // 第二读若发生（旧行为整表 load(true) 的症状），回的是被人改过的新版（sha 'f'）：
          // 基线若被静默刷新，后续保存会拿 'f' 当 base ⇒ 旧编辑内容静默盖掉并发写。
          const sha = docsReads === 1 ? 'a'.repeat(64) : 'f'.repeat(64);
          return json(200, { items: [{ ...DOC_OVERVIEW, content_sha256: sha }] });
        }
        if (call.method === 'POST' && call.url === applicationReleasesPath(APP_ID)) {
          return fail(409, 'release_precondition_failed', '工作树有未提交修改：commit 后重新申请');
        }
        if (call.method === 'PUT') {
          return json(200, { doc: { ...DOC_OVERVIEW, content_md: '# 我的改动' } });
        }
        return baseHandler()(call);
      },
    );
    // 先开编辑器（基线 = 首读的 'a'*64），再让发布失败——失败腿只该补 issue 账，不该动 docs。
    await wrapper.get('[data-test="app-ops-doc-edit-overview"]').trigger('click');
    await wrapper.get('[data-test="app-ops-release-submit"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="app-ops-release-error"]').text())
      .toBe('工作树有未提交修改：commit 后重新申请');
    // 旧行为：发布失败整表 load(true) ⇒ docs 第二读发生、docsByType 被刷成 'f'。
    expect(docsReads).toBe(1);
    // 保存的基线仍是开编辑时的 'a'*64 ⇒ 并发写过的文档会撞 doc_conflict，而不是被旧内容静默盖掉。
    await wrapper.get('[data-test="app-ops-doc-editor"]').setValue('# 我的改动');
    await wrapper.get('[data-test="app-ops-doc-save"]').trigger('click');
    await flushPromises();
    const put = calls.find((c) => c.method === 'PUT');
    expect(put?.body?.base_sha256).toBe('a'.repeat(64));
  });
});

describe('④ 文档保存的乐观并发', () => {
  it('更新已有文档 ⇒ PUT body 带 base_sha256 = GET 回来的 content_sha256', async () => {
    const { wrapper, calls } = await mountPanel(
      { app: app(), isOwner: true },
      (call) => {
        if (call.method === 'GET' && call.url === applicationDocsPath(APP_ID)) {
          return json(200, { items: [DOC_OVERVIEW] });
        }
        if (call.method === 'PUT') {
          return json(200, { doc: { ...DOC_OVERVIEW, content_md: '# 新正文', content_sha256: 'd'.repeat(64) } });
        }
        return baseHandler()(call);
      },
    );
    await wrapper.get('[data-test="app-ops-doc-edit-overview"]').trigger('click');
    await wrapper.get('[data-test="app-ops-doc-editor"]').setValue('# 新正文');
    await wrapper.get('[data-test="app-ops-doc-save"]').trigger('click');
    await flushPromises();
    const put = calls.find((c) => c.method === 'PUT');
    expect(put?.url).toBe(`/api/applications/${APP_ID}/docs/overview`);
    // title 必带（PR #1391 评审 S4）：后端对缺省 title 派生 `title = doc_type`，不带 ⇒ 自定义标题
    // 「概览·项目一」每次保存都被静默洗成 'overview'。
    expect(put?.body).toEqual({
      content_md: '# 新正文', title: '概览·项目一', base_sha256: 'a'.repeat(64), source_commit: 'b'.repeat(40),
    });
  });

  it('新建文档 ⇒ PUT body 不带 base_sha256（服务端对「新建带基线」400）', async () => {
    const { wrapper, calls } = await mountPanel(
      { app: app(), isOwner: true },
      (call) => {
        if (call.method === 'PUT') return json(200, { doc: { ...DOC_OVERVIEW, doc_type: 'design', content_sha256: 'e'.repeat(64) } });
        return baseHandler()(call);
      },
    );
    // 六类固定成行；缺的类型显示「未创建」+ 新建钮。
    expect(wrapper.get('[data-test="app-ops-doc-design"]').text()).toContain('未创建');
    await wrapper.get('[data-test="app-ops-doc-edit-design"]').trigger('click');
    await wrapper.get('[data-test="app-ops-doc-editor"]').setValue('# 设计');
    await wrapper.get('[data-test="app-ops-doc-save"]').trigger('click');
    await flushPromises();
    const put = calls.find((c) => c.method === 'PUT');
    expect(put?.url).toBe(`/api/applications/${APP_ID}/docs/design`);
    // 新建腿没有历史 title ⇒ 不带 title 键（服务端派生 doc_type 作首标题，那是创建不是静默改写）。
    expect(put?.body).toEqual({ content_md: '# 设计' });
    expect(put?.body && 'base_sha256' in put.body).toBe(false);
    expect(put?.body && 'title' in put.body).toBe(false);
  });

  it('409 doc_conflict ⇒ 服务端 message 原样上屏，并重读文档列表换新基线（编辑内容留着）', async () => {
    let docsReads = 0;
    const { wrapper, calls } = await mountPanel(
      { app: app(), isOwner: true },
      (call) => {
        if (call.method === 'GET' && call.url === applicationDocsPath(APP_ID)) {
          docsReads += 1;
          // 第二次读：别人已改过，sha 变 'f'*64（新基线）。
          return json(200, { items: [{ ...DOC_OVERVIEW, content_sha256: docsReads === 1 ? 'a'.repeat(64) : 'f'.repeat(64) }] });
        }
        if (call.method === 'PUT') {
          return fail(409, 'doc_conflict', '乐观并发冲突：现行文档已被更新，本次内容已存为提案修订待属复核');
        }
        return baseHandler()(call);
      },
    );
    await wrapper.get('[data-test="app-ops-doc-edit-overview"]').trigger('click');
    await wrapper.get('[data-test="app-ops-doc-editor"]').setValue('# 我的改动');
    await wrapper.get('[data-test="app-ops-doc-save"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="app-ops-doc-error"]').text())
      .toBe('乐观并发冲突：现行文档已被更新，本次内容已存为提案修订待属复核');
    // 冲突后自动重读（第二读发生）；编辑器留着内容，重试会带新基线。
    expect(docsReads).toBeGreaterThanOrEqual(2);
    expect((wrapper.get('[data-test="app-ops-doc-editor"]').element as HTMLTextAreaElement).value)
      .toBe('# 我的改动');
    await wrapper.get('[data-test="app-ops-doc-save"]').trigger('click');
    await flushPromises();
    const puts = calls.filter((c) => c.method === 'PUT');
    expect(puts[1]?.body?.base_sha256).toBe('f'.repeat(64));
  });

  it('新建保存撞 409 doc_exists ⇒ 重读出抢先创建的文档后，二次保存的 title/基线取新读到的现行行（PR #1392 建议 2）', async () => {
    // 抢先创建的文档：title 与 doc_type 不同——旧代码的 editTitle 快照在开编辑时是 null，
    // 二次保存不带 title ⇒ 后端把自定义标题洗成 doc_type。新代码从保存时点的 existing 现取。
    const PREEMPT = { ...DOC_OVERVIEW, doc_type: 'design', title: '别人抢先建的自定义标题', content_sha256: 'c'.repeat(64) };
    let docsReads = 0;
    let putCount = 0;
    const { wrapper, calls } = await mountPanel(
      { app: app(), isOwner: true },
      (call) => {
        if (call.method === 'GET' && call.url === applicationDocsPath(APP_ID)) {
          docsReads += 1;
          // 首读：design 不存在（走新建腿）；冲突后的重读：抢先创建的现行文档出现了。
          return json(200, { items: docsReads === 1 ? [] : [PREEMPT] });
        }
        if (call.method === 'PUT') {
          putCount += 1;
          return putCount === 1
            ? fail(409, 'doc_exists', '并发新建冲突：该类型文档已被创建')
            : json(200, { doc: { ...PREEMPT, content_md: '# 我的设计' } });
        }
        return baseHandler()(call);
      },
    );
    await wrapper.get('[data-test="app-ops-doc-edit-design"]').trigger('click');
    await wrapper.get('[data-test="app-ops-doc-editor"]').setValue('# 我的设计');
    await wrapper.get('[data-test="app-ops-doc-save"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="app-ops-doc-error"]').text())
      .toBe('并发新建冲突：该类型文档已被创建');
    expect(docsReads).toBeGreaterThanOrEqual(2);
    // 二次保存走更新腿：title 与 base_sha256 都取自重读到的现行行（同一时点）。
    await wrapper.get('[data-test="app-ops-doc-save"]').trigger('click');
    await flushPromises();
    const puts = calls.filter((c) => c.method === 'PUT');
    expect(puts.length).toBe(2);
    expect(puts[0]?.body && 'title' in puts[0].body).toBe(false); // 新建腿不带 title（旧行为不变）
    expect(puts[1]?.body?.title).toBe('别人抢先建的自定义标题');
    expect(puts[1]?.body?.base_sha256).toBe('c'.repeat(64));
  });
});

describe('⑤ 发布记录与 issue 区', () => {
  it('release 行显示状态/v 号/短 commit/notes/决定备注；issue 行显示 severity + 标题', async () => {
    const { wrapper } = await mountPanel(
      { app: app({ kind: 'project' }), isOwner: true },
      (call) => {
        if (call.url === applicationReleasesPath(APP_ID)) {
          return json(200, {
            items: [{
              id: 'rel_00000000000000001', application_id: APP_ID, release_no: 3, source_branch: 'main',
              commit_sha: '9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c', notes: '第三个版本', status: 'approved',
              requested_by: 'u-mine', decided_at: '2026-02-04T00:00:00Z', decision_note: '同意发布',
              created_at: '2026-02-03T00:00:00Z',
            }],
          });
        }
        if (call.url === ISSUES_URL) {
          return json(200, {
            items: [{
              id: 'ais_00000000000000001', application_id: APP_ID, source: 'transition',
              title: '文档门禁未通过：design', status: 'open', severity: 'blocking', created_at: '2026-02-02T00:00:00Z',
            }],
          });
        }
        return baseHandler()(call);
      },
    );
    const release = wrapper.get('[data-test="app-ops-release-rel_00000000000000001"]');
    expect(release.get('[data-test="app-ops-release-status"]').text()).toBe('已批准');
    expect(release.text()).toContain('v3');
    expect(release.text()).toContain('9f8e7d6c');
    expect(release.text()).toContain('第三个版本');
    expect(release.text()).toContain('同意发布');
    expect(exists(wrapper, 'app-ops-releases-empty')).toBe(false);

    const issue = wrapper.get('[data-test="app-ops-issue-ais_00000000000000001"]');
    expect(issue.get('[data-test="app-ops-issue-severity-ais_00000000000000001"]').text()).toBe('阻塞');
    expect(issue.text()).toContain('文档门禁未通过：design');
  });

  it('空 release / 空 issue 各给空态文案', async () => {
    const { wrapper, calls } = await mountPanel({ app: app(), isOwner: false }, baseHandler());
    expect(wrapper.get('[data-test="app-ops-releases-empty"]').text()).toBe('还没有发布记录。');
    expect(wrapper.get('[data-test="app-ops-issues-empty"]').text()).toBe('没有未关闭的 issue。');
    // nit 3：字面 URL 钉死——本文件其余断言的 ISSUES_URL 由实现常量拼出（与实现同源），
    // 若 path/query 拼法漂移会跟着一起变（假绿）；这里逐字面写死，漂了就红。
    expect(calls.some((c) => c.method === 'GET'
      && c.url === '/api/applications/app_play0000000000001/issues?status=open')).toBe(true);
  });

  it('发布面 403（非 owner/主管/admin 的普通登录用户看公开 project）⇒ 中性灰字说明，不是红色错误态（PR #1391 评审 nit）', async () => {
    const { wrapper } = await mountPanel(
      { app: app({ kind: 'project' }), isOwner: false },
      (call) => {
        if (call.url === applicationReleasesPath(APP_ID)) {
          return fail(403, 'release_forbidden', '发布仅对 owner、直属主管与管理员可见（§4.1 口径）');
        }
        return baseHandler()(call);
      },
    );
    // 可见性 403 是设计不是故障：syserr/role=alert 的 `app-ops-releases-error` 不出，
    // 改出中性说明（不带 syserr 类、不带 role=alert，也不叠「还没有发布记录」的假空态）。
    expect(exists(wrapper, 'app-ops-releases-error')).toBe(false);
    const note = wrapper.get('[data-test="app-ops-releases-hidden"]');
    expect(note.text()).toContain('发布记录仅对属主、直属主管与管理员可见');
    expect(note.classes().join(' ')).not.toContain('syserr');
    expect(note.attributes('role') ?? '').not.toBe('alert');
    expect(exists(wrapper, 'app-ops-releases-empty')).toBe(false);
    // 不牵连其它区：issue 区照常出空态。
    expect(exists(wrapper, 'app-ops-issues-empty')).toBe(true);
  });

  it('发布面非 403 的失败（500）仍是红色错误态：syserr + role=alert + 服务端 message 原样', async () => {
    const { wrapper } = await mountPanel(
      { app: app({ kind: 'project' }), isOwner: false },
      (call) => {
        if (call.url === applicationReleasesPath(APP_ID)) return fail(500, 'db_down', '数据库不可用');
        return baseHandler()(call);
      },
    );
    expect(exists(wrapper, 'app-ops-releases-hidden')).toBe(false);
    const err = wrapper.get('[data-test="app-ops-releases-error"]');
    expect(err.text()).toContain('数据库不可用');
    expect(err.classes().join(' ')).toContain('syserr');
    expect(err.attributes('role')).toBe('alert');
  });
});

describe('⑥ appOps.* 双语成对', () => {
  const leaves = (value: unknown, prefix = ''): string[] =>
    value !== null && typeof value === 'object'
      ? Object.entries(value as Record<string, unknown>).flatMap(([k, c]) => leaves(c, prefix ? `${prefix}.${k}` : k))
      : [prefix];
  const read = (root: object, path: string): string => path.split('.').reduce<unknown>(
    (node, seg) => (node as Record<string, unknown>)[seg], root,
  ) as string;

  it('叶子键集合两边一致，zh 真中文、en 真英文', () => {
    const zhKeys = leaves(zhCN.appOps, 'appOps').sort();
    const enKeys = leaves(en.appOps, 'appOps').sort();
    expect(enKeys).toEqual(zhKeys);
    expect(zhKeys.length).toBeGreaterThanOrEqual(30);
    for (const path of zhKeys) {
      expect(read(zhCN, path), path).toMatch(CJK);
      expect(read(en, path), path).not.toMatch(CJK);
    }
  });
});
