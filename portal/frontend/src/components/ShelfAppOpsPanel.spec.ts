// 生命周期面板单测（issue #1244 切片 5/7，`components/ShelfAppOpsPanel.vue`；设计 §4.1 / §8.2.1 / §9.2）。
//
// 直接挂组件 + fetch 桩（不发真请求）；红线（AGENTS §4）：不用 `w.emitted()`，判据全走 DOM 与请求桩。
//
// 用例编号就是交付报告里引用的编号：
//   ① 非 owner 只读：跃迁/发布/文档写入口整段不渲染；文档正文仍可读
//   ② owner 跃迁入钮按当前 kind 出；申请发 POST body `{kind}`；失败的服务端 message 原样上屏
//   ③ 提交发布仅 project 且 active；POST body 带 notes；预检失败时 reason 上屏
//   ④ 文档保存的乐观并发：更新 ⇒ PUT body 带 base_sha256（GET 回来的 content_sha256）；
//      新建 ⇒ 不带；409 doc_conflict ⇒ 服务端 message 原样上屏并重读列表换新基线
//   ⑤ 发布记录区显示状态/v 号/短 commit/notes/决定备注；issue 区显示 open 项 + severity
//   ⑥ appOps.* 双语成对（zh 真中文、en 真英文）
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import ShelfAppOpsPanel from './ShelfAppOpsPanel.vue';
import { i18n, setLocale } from '../i18n';
import { zhCN } from '../i18n/locales/zh-CN';
import { en } from '../i18n/locales/en';
import { applicationDocsPath, applicationReleasesPath, applicationIssuesPath } from '../api/approvals';
import type { ShelfApplication } from '../api/applications';

const CJK = /[\u4e00-\u9fff]/;
const APP_ID = 'app_play0000000000001';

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
    summary: null, ownerId: 'u-mine', ownerName: 'alice', updated_at: null, repo: null, ...over,
  };
}

const DOC_OVERVIEW = {
  id: 'doc_00000000000000001', application_id: APP_ID, doc_type: 'overview', title: 'overview',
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
    if (call.url === `${applicationIssuesPath(APP_ID)}`) return json(200, { items: [] });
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
    expect(put?.body).toEqual({ content_md: '# 新正文', base_sha256: 'a'.repeat(64), source_commit: 'b'.repeat(40) });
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
    expect(put?.body).toEqual({ content_md: '# 设计' });
    expect(put?.body && 'base_sha256' in put.body).toBe(false);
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
        if (call.url === applicationIssuesPath(APP_ID)) {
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
    const { wrapper } = await mountPanel({ app: app(), isOwner: false }, baseHandler());
    expect(wrapper.get('[data-test="app-ops-releases-empty"]').text()).toBe('还没有发布记录。');
    expect(wrapper.get('[data-test="app-ops-issues-empty"]').text()).toBe('没有未关闭的 issue。');
  });

  it('release 403（非 owner/主管/admin）⇒ 服务端 message 原样上屏，不影响文档/issue 区', async () => {
    const { wrapper } = await mountPanel(
      { app: app({ kind: 'project' }), isOwner: false },
      (call) => {
        if (call.url === applicationReleasesPath(APP_ID)) {
          return fail(403, 'release_forbidden', '发布仅对 owner、直属主管与管理员可见（§4.1 口径）');
        }
        return baseHandler()(call);
      },
    );
    expect(wrapper.get('[data-test="app-ops-releases-error"]').text())
      .toContain('发布仅对 owner、直属主管与管理员可见');
    expect(exists(wrapper, 'app-ops-issues-empty')).toBe(true);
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
