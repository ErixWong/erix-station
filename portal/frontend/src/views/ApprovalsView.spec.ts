// 审批工作台单测（issue #1244 切片 5/7，`views/ApprovalsView.vue`；设计 §4.2 / §8.1 / §9.2）。
//
// 装配照 `ShelfView.spec.ts`：直接挂视图 + 真实 i18n 单例 + 按 URL/方法分派的 fetch 桩（不发真请求）；
// 本页读 auth store（is_admin 判队列二、user.id 判自批），所以补 pinia 并直塞 user。
// 红线（AGENTS §4）：**不用 `w.emitted()`**，全部判据走 DOM 与请求桩。
//
// 用例编号就是交付报告里引用的编号：
//   ① 跃迁队列：服务端只回有权审批的（前端照单渲染）；显示应用名（书架 join）/属主/跃迁方向/发起时间；
//      「待评估」徽标（§8.3 v1 恒 pending_evaluation）
//   ② 发布队列仅 admin：admin 才请求 `/api/approvals/releases`；非 admin 队列二整段不渲染、零请求；
//      release 行显示短 commit / 发布说明 / 状态
//   ③ 自批不出假按钮：requested_by === 我的行不给批准/拒绝按钮，出「不允许自批」标注
//   ④ 拒绝必填备注：空备注点拒绝 ⇒ 只出提示、零 POST；填了才发，且 body 带 note
//   ⑤ 批准：body `{decision:'approved'}`（空备注 ⇒ 不带 note 键）；成功后重读队列
//   ⑥ 失败原样上屏：409 docs_gate_failed 的服务端 message 进 role=alert；队列内容不因失败清空
//   ⑦ 空态/加载/错误态照站内惯例（role=status / role=alert / syserr）
//   ⑧ i18n：`approvals.*` 叶子键两边一致，zh 真中文、en 真英文
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { createRouter, createWebHashHistory } from 'vue-router';
import ApprovalsView from './ApprovalsView.vue';
import { i18n, setLocale } from '../i18n';
import { zhCN } from '../i18n/locales/zh-CN';
import { en } from '../i18n/locales/en';
import { APPLICATIONS_PATH } from '../api/applications';
import { APPROVAL_RELEASES_PATH, APPROVAL_TRANSITIONS_PATH } from '../api/approvals';
import { useAuthStore, type AuthUser } from '../stores/auth';

const CJK = /[\u4e00-\u9fff]/;

// ── fetch 桩（照 MarketView/ShelfView 的分派写法）────────────────────────────
interface Recorded { url: string; method: string; body: unknown }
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
    const call: Recorded = { url, method, body: raw === null ? null : JSON.parse(raw) };
    calls.push(call);
    const response = handler(call);
    if (!response) throw new Error(`fetch 桩没有处理 ${method} ${url}`);
    return response;
  }));
  return calls;
}

// ── 夹具 ─────────────────────────────────────────────────────────────────────
const ME = 'u-mine';
const FDE_USER = {
  id: ME, login: 'alice', display_name: 'Alice', role: 'fde', fde_name: 'alice', auth_source: 'local',
} as AuthUser;
const ADMIN_USER = { ...FDE_USER, login: 'root', is_admin: true } as AuthUser;

/**
 * `GET /api/applications` 的行夹具：逐键照 `portal/src/applications.js#applicationDto` 的**真实响应形状**
 *（PR #1391 评审 S1：旧夹具只写了个当时从没下发的 `owner_login` ⇒ 后端不下发名字时「属主」列照样假绿；
 * 自此夹具带齐 DTO 全键（含 owner_login/owner_display_name），后端漏列时这里会变红而不是默认绿）。
 */
const MY_APP = {
  id: 'app_play0000000000001', display_name: '我的试验场', icon: '🧪', kind: 'playground', status: 'active',
  summary: null, owner_user_id: ME, owner_login: 'alice', owner_display_name: '爱丽丝',
  repo_host: null, repo_org: null, repo_name: null, repo_branch: null, repo_verified_at: null,
  created_at: '2026-01-30T08:00:00Z', updated_at: '2026-02-01T07:00:00Z',
  archived_at: null, archived_by: null, cwd: '~/projects/app_play0000000000001',
};
const REPORT_APP = {
  id: 'app_play0000000000002', display_name: '下属的试验场', icon: null, kind: 'playground', status: 'active',
  summary: null, owner_user_id: 'u-report', owner_login: 'bob', owner_display_name: 'Bob 下属',
  repo_host: null, repo_org: null, repo_name: null, repo_branch: null, repo_verified_at: null,
  created_at: '2026-01-31T08:00:00Z', updated_at: '2026-02-01T07:30:00Z',
  archived_at: null, archived_by: null, cwd: '~/projects/app_play0000000000002',
};
/** 主管队列里的一条：直属下级的 playground_to_idea（后端已滤自批/归档，前端照单渲染）。 */
const P2I_ROW = {
  id: 'atr_p2i0000000000001', application_id: REPORT_APP.id, kind: 'playground_to_idea',
  status: 'pending', requested_by: 'u-report', created_at: '2026-02-01T08:00:00Z',
};
/** admin 队列里的一条 idea_to_project + 一条自己发起的（防御性自批标注）。 */
const I2P_ROW = {
  id: 'atr_i2p0000000000002', application_id: 'app_idea0000000000003', kind: 'idea_to_project',
  status: 'pending', requested_by: 'u-someone', created_at: '2026-02-02T08:00:00Z',
};
const SELF_I2P_ROW = {
  id: 'atr_self0000000000003', application_id: 'app_idea0000000000004', kind: 'idea_to_project',
  status: 'pending', requested_by: ME, created_at: '2026-02-02T09:00:00Z',
};
/** admin 发布队列的一条 + 我自己发起的一条（发布队列服务端不滤自发行，403 拦在 decide）。 */
const RELEASE_ROW = {
  id: 'rel_00000000000000001', application_id: 'app_proj0000000000005',
  release_no: null, source_branch: 'main', commit_sha: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0',
  notes: '首个正式版', status: 'pending_approval', requested_by: 'u-report',
  created_at: '2026-02-03T08:00:00Z',
  display_name: '项目五号', owner_user_id: 'u-report',
};
const SELF_RELEASE_ROW = {
  id: 'rel_00000000000000002', application_id: 'app_proj0000000000006',
  source_branch: 'main', commit_sha: 'ffffffffffffffffffffffffffffffffffffffff',
  notes: null, status: 'pending_approval', requested_by: ME, created_at: '2026-02-03T09:00:00Z',
  display_name: '项目六号', owner_user_id: ME,
};

// ── 装配 ─────────────────────────────────────────────────────────────────────
function makeRouter() {
  return createRouter({
    history: createWebHashHistory(),
    routes: [
      { path: '/', name: 'workbench', component: { template: '<div />' } },
      { path: '/shelf', name: 'shelf', component: { template: '<div />' } },
      { path: '/approvals', name: 'approvals', component: ApprovalsView },
    ],
  });
}

interface MountOpts {
  user?: AuthUser | null;
  transitionsResponse?: Response;
  releasesResponse?: Response;
  handler?: Handler;
}

async function mountApprovals(opts: MountOpts = {}): Promise<{ wrapper: VueWrapper; calls: Recorded[] }> {
  const handler: Handler = opts.handler ?? ((call) => {
    if (call.url === `${APPROVAL_TRANSITIONS_PATH}?status=pending`) {
      return opts.transitionsResponse ?? json(200, { items: [], duplicate_check: { status: 'unavailable', pending_evaluation: true } });
    }
    if (call.url === `${APPROVAL_RELEASES_PATH}?status=pending_approval`) {
      return opts.releasesResponse ?? json(200, { items: [] });
    }
    if (call.url === APPLICATIONS_PATH) return json(200, { items: [MY_APP, REPORT_APP] });
    return undefined;
  });
  const calls = stubFetch(handler);
  const pinia = createPinia();
  setActivePinia(pinia);
  useAuthStore().user = opts.user === undefined ? FDE_USER : opts.user;
  const router = makeRouter();
  const wrapper = mount(ApprovalsView, { global: { plugins: [pinia, router, i18n] } });
  await flushPromises();
  return { wrapper, calls };
}

const exists = (w: VueWrapper, testId: string): boolean => w.find(`[data-test="${testId}"]`).exists();

beforeEach(() => {
  localStorage.clear();
  setLocale('zh-CN');
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('① kind 跃迁队列呈现', () => {
  it('服务端回什么显什么：应用名（书架 join）、属主名、跃迁方向、发起时间', async () => {
    const { wrapper } = await mountApprovals({
      transitionsResponse: json(200, {
        items: [P2I_ROW],
        duplicate_check: { status: 'unavailable', pending_evaluation: true },
      }),
    });
    const card = wrapper.get(`[data-test="approval-transition-${P2I_ROW.id}"]`);
    expect(card.get('[data-test="approval-transition-app"]').text()).toBe('下属的试验场');
    expect(card.get(`[data-test="approval-transition-direction-${P2I_ROW.id}"]`).text())
      .toBe('试验场 → 想法（playground → idea）');
    // 属主名：夹具自此是真实响应形状（S1 后后端真的下发两键），ownerName 读 display_name 优先于 login。
    expect(card.text()).toContain('Bob 下属');
    expect(card.text()).toContain('2026-02-01T08:00:00Z');
    // §8.3 v1：平台查重恒「待评估」，徽标上队列头。
    expect(wrapper.get('[data-test="approvals-duplicate-pending"]').text()).toBe('平台查重：待评估');
  });

  it('join 不到名字 ⇒ 退化成 application_id（真实信息，不编名字）', async () => {
    const { wrapper } = await mountApprovals({
      transitionsResponse: json(200, { items: [I2P_ROW], duplicate_check: { status: 'unavailable', pending_evaluation: true } }),
    });
    expect(wrapper.get(`[data-test="approval-transition-${I2P_ROW.id}"]`)
      .get('[data-test="approval-transition-app"]').text()).toBe(I2P_ROW.application_id);
  });

  it('不认识的值整行不进（未知 kind / 未知 status 不猜）', async () => {
    const weird = { id: 'atr_weird000000000000', application_id: 'app_x00000000000000001', kind: 'widget_to_idea', status: 'pending', requested_by: 'u-x' };
    const { wrapper } = await mountApprovals({
      transitionsResponse: json(200, { items: [weird], duplicate_check: { status: 'unavailable', pending_evaluation: true } }),
    });
    expect(exists(wrapper, `approval-transition-${weird.id}`)).toBe(false);
    expect(exists(wrapper, 'approvals-transitions-empty')).toBe(true);
  });
});

describe('② 发布队列仅 admin', () => {
  it('admin：请求 pending_approval 队列并显示短 commit / 发布说明 / 状态 / 应用名', async () => {
    const { wrapper, calls } = await mountApprovals({
      user: ADMIN_USER,
      handler: (call) => {
        if (call.url === `${APPROVAL_TRANSITIONS_PATH}?status=pending`) {
          return json(200, { items: [], duplicate_check: { status: 'unavailable', pending_evaluation: true } });
        }
        if (call.url === `${APPROVAL_RELEASES_PATH}?status=pending_approval`) {
          return json(200, { items: [RELEASE_ROW] });
        }
        if (call.url === APPLICATIONS_PATH) return json(200, { items: [] });
        return undefined;
      },
    });
    expect(calls.some((c) => c.method === 'GET' && c.url === `${APPROVAL_RELEASES_PATH}?status=pending_approval`)).toBe(true);
    const card = wrapper.get(`[data-test="approval-release-${RELEASE_ROW.id}"]`);
    expect(card.get('[data-test="approval-release-app"]').text()).toBe('项目五号');
    // 短 SHA：前 8 位（不打印整串 40 位）。
    expect(card.text()).toContain('a1b2c3d4');
    expect(card.text()).not.toContain('a1b2c3d4e5f6');
    expect(card.text()).toContain('首个正式版');
    expect(card.get('[data-test="approval-release-status"]').text()).toContain('待审批');
    // PR #1391 评审 nit：「预检: 已通过」是无条件常量（行里根本没预检字段）⇒ 已删；
    // 这里钉「不再拿常量冒充行数据」（两个 i18n 键也随删，残留会在这里变红）。
    expect(card.text()).not.toContain('预检');
  });

  it('非 admin：队列二整段不渲染，且对发布队列零请求', async () => {
    const { wrapper, calls } = await mountApprovals({ user: FDE_USER });
    expect(exists(wrapper, 'approvals-release-queue')).toBe(false);
    expect(calls.filter((c) => c.url.startsWith(APPROVAL_RELEASES_PATH))).toHaveLength(0);
  });

  it('非 admin 跃迁队列为空 ⇒ 空态（不是错误）', async () => {
    const { wrapper } = await mountApprovals({ user: FDE_USER });
    expect(exists(wrapper, 'approvals-transitions-empty')).toBe(true);
    expect(exists(wrapper, 'approvals-transitions-error')).toBe(false);
  });
});

describe('③ 自批不出假按钮', () => {
  it('跃迁行 requested_by === 我 ⇒ 无批准/拒绝按钮 + 「不允许自批」标注', async () => {
    const { wrapper } = await mountApprovals({
      user: ADMIN_USER,
      handler: (call) => {
        if (call.url === `${APPROVAL_TRANSITIONS_PATH}?status=pending`) {
          return json(200, { items: [SELF_I2P_ROW], duplicate_check: { status: 'unavailable', pending_evaluation: true } });
        }
        if (call.url === `${APPROVAL_RELEASES_PATH}?status=pending_approval`) return json(200, { items: [] });
        if (call.url === APPLICATIONS_PATH) return json(200, { items: [] });
        return undefined;
      },
    });
    expect(exists(wrapper, `approval-transition-approve-${SELF_I2P_ROW.id}`)).toBe(false);
    expect(exists(wrapper, `approval-transition-reject-${SELF_I2P_ROW.id}`)).toBe(false);
    expect(wrapper.get(`[data-test="approval-transition-self-${SELF_I2P_ROW.id}"]`).text())
      .toContain('不允许自批');
  });

  it('发布行我自己发起的（服务端队列不滤）⇒ 同样无按钮 + 标注（后端 403，前端不给假按钮）', async () => {
    const { wrapper } = await mountApprovals({
      user: ADMIN_USER,
      handler: (call) => {
        if (call.url === `${APPROVAL_TRANSITIONS_PATH}?status=pending`) {
          return json(200, { items: [], duplicate_check: { status: 'unavailable', pending_evaluation: true } });
        }
        if (call.url === `${APPROVAL_RELEASES_PATH}?status=pending_approval`) return json(200, { items: [SELF_RELEASE_ROW] });
        if (call.url === APPLICATIONS_PATH) return json(200, { items: [] });
        return undefined;
      },
    });
    expect(exists(wrapper, `approval-release-approve-${SELF_RELEASE_ROW.id}`)).toBe(false);
    expect(exists(wrapper, `approval-release-reject-${SELF_RELEASE_ROW.id}`)).toBe(false);
    expect(exists(wrapper, `approval-release-self-${SELF_RELEASE_ROW.id}`)).toBe(true);
  });
});

describe('④ 拒绝必填备注', () => {
  it('空备注点拒绝 ⇒ 出提示、零 POST', async () => {
    const { wrapper, calls } = await mountApprovals({
      handler: (call) => {
        if (call.url === `${APPROVAL_TRANSITIONS_PATH}?status=pending`) {
          return json(200, { items: [P2I_ROW], duplicate_check: { status: 'unavailable', pending_evaluation: true } });
        }
        if (call.url === APPLICATIONS_PATH) return json(200, { items: [MY_APP, REPORT_APP] });
        return undefined;
      },
    });
    await wrapper.get(`[data-test="approval-transition-reject-${P2I_ROW.id}"]`).trigger('click');
    await flushPromises();
    expect(wrapper.get(`[data-test="approval-transition-need-note-${P2I_ROW.id}"]`).text())
      .toBe('拒绝必须填写备注。');
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });

  it('填了备注点拒绝 ⇒ POST decide body `{decision:"rejected", note:"…"}`', async () => {
    const decideUrl = `/api/applications/transitions/${P2I_ROW.id}/decide`;
    let posted: unknown = null;
    const { wrapper } = await mountApprovals({
      handler: (call) => {
        if (call.url === `${APPROVAL_TRANSITIONS_PATH}?status=pending`) {
          return json(200, { items: [P2I_ROW], duplicate_check: { status: 'unavailable', pending_evaluation: true } });
        }
        if (call.url === APPLICATIONS_PATH) return json(200, { items: [MY_APP, REPORT_APP] });
        if (call.url === decideUrl && call.method === 'POST') {
          posted = call.body;
          return json(200, { transition: { ...P2I_ROW, status: 'rejected' } });
        }
        return undefined;
      },
    });
    await wrapper.get(`[data-test="approval-transition-note-${P2I_ROW.id}"]`).setValue('重复申请，先合并');
    await wrapper.get(`[data-test="approval-transition-reject-${P2I_ROW.id}"]`).trigger('click');
    await flushPromises();
    expect(posted).toEqual({ decision: 'rejected', note: '重复申请，先合并' });
  });
});

describe('⑤ 批准', () => {
  it('点批准 ⇒ POST decide body 恰为 `{decision:"approved"}`（空备注不带 note 键）；成功后重读队列', async () => {
    const decideUrl = `/api/applications/transitions/${P2I_ROW.id}/decide`;
    let posted: unknown = null;
    let queueReads = 0;
    const { wrapper, calls } = await mountApprovals({
      handler: (call) => {
        if (call.url === `${APPROVAL_TRANSITIONS_PATH}?status=pending`) {
          queueReads += 1;
          // 裁决后重读：队列里这条已消失（服务端按 pending 过滤）。
          return json(200, { items: queueReads === 1 ? [P2I_ROW] : [], duplicate_check: { status: 'unavailable', pending_evaluation: true } });
        }
        if (call.url === APPLICATIONS_PATH) return json(200, { items: [MY_APP, REPORT_APP] });
        if (call.url === decideUrl && call.method === 'POST') {
          posted = call.body;
          return json(200, { transition: { ...P2I_ROW, status: 'approved' } });
        }
        return undefined;
      },
    });
    await wrapper.get(`[data-test="approval-transition-approve-${P2I_ROW.id}"]`).trigger('click');
    await flushPromises();
    expect(posted).toEqual({ decision: 'approved' });
    // 成功后队列重读 ⇒ 这条消失、空态回来。
    expect(exists(wrapper, `approval-transition-${P2I_ROW.id}`)).toBe(false);
    expect(exists(wrapper, 'approvals-transitions-empty')).toBe(true);
    // 除首读 + decide + 重读 + 书架名外零请求。
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });
});

describe('⑥ 失败原样上屏', () => {
  it('409 docs_gate_failed：服务端 message 进 role=alert；卡片不被移除', async () => {
    const decideUrl = `/api/applications/transitions/${P2I_ROW.id}/decide`;
    const { wrapper } = await mountApprovals({
      handler: (call) => {
        if (call.url === `${APPROVAL_TRANSITIONS_PATH}?status=pending`) {
          return json(200, { items: [P2I_ROW], duplicate_check: { status: 'unavailable', pending_evaluation: true } });
        }
        if (call.url === APPLICATIONS_PATH) return json(200, { items: [MY_APP, REPORT_APP] });
        if (call.url === decideUrl && call.method === 'POST') {
          return fail(409, 'docs_gate_failed', '文档门禁未通过，批准被挡（修复后重新批准即可）');
        }
        return undefined;
      },
    });
    await wrapper.get(`[data-test="approval-transition-approve-${P2I_ROW.id}"]`).trigger('click');
    await flushPromises();
    expect(wrapper.get(`[data-test="approval-transition-error-${P2I_ROW.id}"]`).text())
      .toBe('文档门禁未通过，批准被挡（修复后重新批准即可）');
    expect(exists(wrapper, `approval-transition-${P2I_ROW.id}`)).toBe(true);
  });
});

describe('⑦ 空态 / 加载 / 错误态', () => {
  it('队列 500：syserr + role=alert，服务端 message 原样；不显空态', async () => {
    const { wrapper } = await mountApprovals({
      transitionsResponse: fail(500, 'db_down', '数据库不可用'),
    });
    expect(exists(wrapper, 'approvals-transitions-error')).toBe(true);
    expect(wrapper.get('[data-test="approvals-transitions-error"]').text()).toContain('数据库不可用');
    expect(exists(wrapper, 'approvals-transitions-empty')).toBe(false);
  });

  it('发布队列 403（服务端 release_not_admin）：message 原样上屏（防御：is_admin 旗标骗人也不静默）', async () => {
    const { wrapper } = await mountApprovals({
      user: ADMIN_USER,
      releasesResponse: fail(403, 'release_not_admin', '发布审批队列仅管理员可见'),
    });
    expect(wrapper.get('[data-test="approvals-releases-error"]').text()).toContain('发布审批队列仅管理员可见');
  });

  it('挂载请求形态：跃迁队列带 status=pending，书架名 join 用 GET /api/applications，零写请求', async () => {
    const { calls } = await mountApprovals({ user: ADMIN_USER });
    expect(calls.some((c) => c.method === 'GET' && c.url === `${APPROVAL_TRANSITIONS_PATH}?status=pending`)).toBe(true);
    expect(calls.some((c) => c.method === 'GET' && c.url === APPLICATIONS_PATH)).toBe(true);
    expect(calls.filter((c) => c.method !== 'GET')).toHaveLength(0);
  });
});

describe('⑧ approvals.* 双语成对', () => {
  const leaves = (value: unknown, prefix = ''): string[] =>
    value !== null && typeof value === 'object'
      ? Object.entries(value as Record<string, unknown>).flatMap(([k, c]) => leaves(c, prefix ? `${prefix}.${k}` : k))
      : [prefix];
  const read = (root: object, path: string): string => path.split('.').reduce<unknown>(
    (node, seg) => (node as Record<string, unknown>)[seg], root,
  ) as string;

  it('叶子键集合两边一致，zh 真中文、en 真英文', () => {
    const zhKeys = leaves(zhCN.approvals, 'approvals').sort();
    const enKeys = leaves(en.approvals, 'approvals').sort();
    expect(enKeys).toEqual(zhKeys);
    expect(zhKeys.length).toBeGreaterThanOrEqual(20);
    for (const path of zhKeys) {
      expect(read(zhCN, path), path).toMatch(CJK);
      expect(read(en, path), path).not.toMatch(CJK);
    }
  });
});
