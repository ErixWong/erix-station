// 运维视图 + 事件收件箱单测（issue #1244 切片 9，`AdminOpsView.vue`；设计 §4.4 + §3.6，
// 后端契约 `portal/src/ops-view.js` / `portal/src/platform-events.js`）。
//
// 装配照 `MarketView.spec.ts`：挂视图 + 真实 i18n + 按 URL/方法分派的 fetch 桩，**不发真请求**；
// 红线（AGENTS §4）：不用 `w.emitted()`，判据全走 DOM 与请求桩。
//
// 用例编号：
//   ① 挂载：四块各恰好 1 次请求（health/fdes/warnings/events）
//   ② 平台健康：逐键字面期望；探针未接入 ⇒ 三态文案「未知」+「没查」旁注，**不拿 false 冒充不可达、不拿 0 冒充不健康数**
//   ③ 每 FDE 资源表：缺值 ⇒ —（CPU/内存/磁盘/心跳）；扫描器未接 ⇒ 「未扫描」而非 0 字节；平台库总大小只出现一次（平台指标，不是按应用排名）
//   ④ 告警：Gitea fail-closed 三态横幅；failed precheck 的 note 原文露面；
//      projects_ro 以生产扫描器 `createRoScanner` 的**对象行**为夹具：计数如实、明细逐条拼字段；
//      数组非空但一行认不出 ⇒ `—`（读不懂≠没有）；空数组才报 0；字符串旧形状仍原样收
//   ⑤ 事件收件箱：open 行三个动作、acknowledged 行只余两个、终态行零动作 + 处置备注展示；
//      状态 null/值域外 ⇒ 零动作但不说「已终态」；处置响应不认识 ⇒ 不崩、照常重读；
//      acknowledge 空备注可发（body 不带 note）；resolve/dismiss **备注必填**——空备注点击零请求，填了才发且 body 带 note；成功后重读列表
//   ⑥ admin 路由权限：`/admin` 的 children 里 `ops` → `admin-ops`，meta {requiresRole:'admin'}，懒加载
//   ⑦ 双语成对：`admin.ops.*` 叶子键 zh/en 一致（zh 真中文、en 真英文）
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import AdminOpsView from './AdminOpsView.vue';
import { i18n, setLocale } from '../i18n';
import { zhCN } from '../i18n/locales/zh-CN';
import { en } from '../i18n/locales/en';
import { routes } from '../router';
import { ADMIN_EVENTS_PATH, OPS_FDES_PATH, OPS_HEALTH_PATH, OPS_WARNINGS_PATH } from '../api/ops';

interface Recorded { url: string; method: string; body: unknown }
type Handler = (call: Recorded) => Response | undefined;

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

// ── 夹具（字段逐键对齐 ops-view.js / platform-events.js 的投影）────────────────

function healthBody(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    generated_at: '2026-09-27T03:00:00Z',
    gitea: {
      configured: true,
      hosts: [{ name: 'primary', base_url: 'https://gitea.example', mode: 'push', enabled: true }],
      reachable: false, checked_at: '2026-09-27T02:59:50Z',
      probe_available: true, probe_failed: false,
    },
    db: { status: 'up', size_bytes: 1610612736 },
    containers: {
      running: 4, stopped: 1, unhealthy: null,
      by_status: { creating: 0, running: 4, stopped: 1, exited: 0, removed: 0 },
    },
    agentd: { running_total: 4, fresh: 3, stale: 1, stale_after_ms: 60000 },
    review_queue: {
      releases_by_status: { pending_precheck: 2, pending_approval: 1, precheck_failed: 0, approved: 9, rejected: 1 },
      run_queue_pending: 5, checklist_evaluations: null,
    },
    port_sweep: {
      recent_events: [{ action: 'internal.port_sweep_killed', target: 'fde:alice:9', details: { port: 9 }, created_at: '2026-09-27T01:00:00Z' }],
      last_event_at: '2026-09-27T01:00:00Z', killed_24h: 2, warned_24h: 3,
    },
    ...over,
  };
}

function fdesBody(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    platform_db_size_bytes: 1610612736,
    items: [{
      user_id: 'u-alice', fde_name: 'alice', login: 'alice', display_name: 'Alice',
      account_type: 'human', user_status: 'active',
      container: {
        status: 'running', last_heartbeat: null,
        cpu_percent: null, memory_bytes: null, health: null,
      },
      ports: { active: 2, pending: 1 },
      disk: { projects_bytes: null, projects_ro_bytes: null, caches_bytes: null, scanned: false },
      repos: [{
        application_id: 'app_proj0000000000001', display_name: 'GitLight',
        repo_url: 'https://gitea.example/org/gitlight', size_bytes: null,
      }],
    }],
    pagination: { page: 1, page_size: 10, total: 1, total_pages: 1 },
    ...over,
  };
}

function warningsBody(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    // projects_ro 行以**生产扫描器 `createRoScanner`（`portal/src/ops-probes.js:241-258`）的对象输出**为准
    //（同 `portal/test/ops-probes.test.js:220` 钉住的形状）；别照抄 `ops-view.test.js` 的字符串桩——那是后端测的简化入参，不是生产形状。
    projects_ro: {
      stale_copies: [
        { fde_name: 'boss', report_user_id: 'b0000000-0000-4000-8000-00000000000b', application_id: 'app_arch000000000000', reason: 'application_archived' },
        { fde_name: 'boss', report_user_id: 'c0000000-0000-4000-8000-00000000000c', application_id: null, reason: 'supervisor_relation_missing' },
      ],
      orphan_review_workspaces: [{ fde_name: 'reviewer', entry: 'evl_old000000000000000', age_ms: 216000000 }],
      scanned: true,
    },
    offboarding_exceptions: [{
      fde_id: 'u-bob', fde_name: 'bob', state: 'failed', last_error: 'workspace busy',
      attempt: 3, workspace_purge_after: '2026-10-01T00:00:00Z', updated_at: '2026-09-26T22:00:00Z',
    }],
    gitea_fail_closed: {
      configured: true,
      hosts: [{ name: 'primary', base_url: 'https://gitea.example', mode: 'push', enabled: true }],
      reachable: false, banner: true,
    },
    sweep_warnings: [{ action: 'internal.port_sweep_warned', target: 'fde:bob:7', details: null, created_at: '2026-09-26T20:00:00Z' }],
    failed_prechecks: [{
      release_id: 'rel_1', application_id: 'app_proj0000000000001', application_name: 'GitLight',
      release_no: 3, precheck_attempts: 2, precheck_note: 'pinned commit not on remote branch',
    }],
    checklist_evaluations: null,
    ...over,
  };
}

function eventRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'evt_aaaaaaaaaaaaaaaa', event_key: 'gitea_unreachable:primary', type: 'gitea_unreachable',
    severity: 'critical', status: 'open', title: 'Gitea 不可达', body: '连续 3 次探活失败',
    detail: null, source: 'watchdog', subject_type: 'git_host', subject_id: 'primary',
    first_seen_at: '2026-09-27T02:00:00Z', last_seen_at: '2026-09-27T02:58:00Z', occurrence_count: 4,
    acknowledged_by: null, acknowledged_at: null, resolved_by: null, resolved_at: null,
    resolution_note: null, created_at: '2026-09-27T02:00:00Z', updated_at: '2026-09-27T02:58:00Z',
    ...over,
  };
}

function eventsBody(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    items: [
      eventRow(),
      eventRow({ id: 'evt_bbbbbbbbbbbbbbbb', type: 'sweep_warning', severity: 'warning', status: 'acknowledged', title: '清扫告警持续', source: 'service', occurrence_count: 2 }),
      eventRow({ id: 'evt_cccccccccccccccc', type: 'job_timeout', severity: 'info', status: 'resolved', title: '任务超时已恢复', resolution_note: '重启 worker 后恢复', resolved_at: '2026-09-27T01:00:00Z' }),
    ],
    pagination: { page: 1, page_size: 10, total: 3, total_pages: 1 },
    ...over,
  };
}

/** 四路都接住的默认桩；`extra` 优先（可覆写某一路）。 */
function defaultHandler(extra: Handler = () => undefined): Handler {
  return (call) => {
    const overridden = extra(call);
    if (overridden) return overridden;
    if (call.method === 'GET' && (call.url === OPS_HEALTH_PATH || call.url.startsWith(`${OPS_HEALTH_PATH}?`))) return json(200, healthBody());
    if (call.method === 'GET' && call.url.startsWith(`${OPS_FDES_PATH}?`)) return json(200, fdesBody());
    if (call.method === 'GET' && (call.url === OPS_WARNINGS_PATH || call.url.startsWith(`${OPS_WARNINGS_PATH}?`))) return json(200, warningsBody());
    if (call.method === 'GET' && call.url.startsWith(`${ADMIN_EVENTS_PATH}?`)) return json(200, eventsBody());
    // 处置 POST：后端恒回处置后的整行 event DTO。
    if (call.method === 'POST' && call.url.startsWith(`${ADMIN_EVENTS_PATH}/`)) return json(200, eventRow());
    return undefined;
  };
}

function makeRouter() {
  return createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: AdminOpsView }],
  });
}

async function mountWith(handler: Handler): Promise<{ wrapper: VueWrapper; calls: Recorded[] }> {
  const calls = stubFetch(handler);
  const wrapper = mount(AdminOpsView, { global: { plugins: [i18n, makeRouter()] } });
  await flushPromises();
  return { wrapper, calls };
}

const text = (w: VueWrapper, testId: string): string => w.get(`[data-test="${testId}"]`).text();
const exists = (w: VueWrapper, testId: string): boolean => w.find(`[data-test="${testId}"]`).exists();
const get = (w: VueWrapper, testId: string) => w.get(`[data-test="${testId}"]`);

beforeEach(() => {
  setLocale('zh-CN');
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('① 挂载：四块各恰好 1 次请求', () => {
  it('health / fdes / warnings / events 各 1 次，fdes 与 events 带分页参数', async () => {
    const { calls } = await mountWith(defaultHandler());
    expect(calls.filter((c) => c.url === OPS_HEALTH_PATH)).toHaveLength(1);
    expect(calls.filter((c) => c.url.startsWith(`${OPS_FDES_PATH}?`))).toHaveLength(1);
    expect(calls.filter((c) => c.url.startsWith(`${OPS_FDES_PATH}?`))[0].url).toContain('page=1');
    expect(calls.filter((c) => c.url.startsWith(OPS_WARNINGS_PATH))).toHaveLength(1);
    expect(calls.filter((c) => c.url.startsWith(`${ADMIN_EVENTS_PATH}?`))).toHaveLength(1);
    expect(calls.filter((c) => c.url.startsWith(`${ADMIN_EVENTS_PATH}?`))[0].url).toContain('page_size=10');
  });
});

describe('② 平台健康（逐键字面期望；探针缺 ⇒ 不编值）', () => {
  it('Gitea reachable=false ⇒ 说「不可达」；库大小换算成 GiB；unhealthy null ⇒ — 并附「不在库里」旁注', async () => {
    const { wrapper } = await mountWith(defaultHandler());
    expect(text(wrapper, 'ops-gitea-reachable')).toContain('不可达');
    expect(text(wrapper, 'ops-db-status')).toBe('up');
    // 1610612736 B = 1.5 GiB（单一真相 formatBytes）
    expect(text(wrapper, 'ops-db-size')).toBe('1.5 GiB');
    expect(text(wrapper, 'ops-containers-running')).toContain('4');
    expect(text(wrapper, 'ops-containers-stopped')).toContain('1');
    expect(text(wrapper, 'ops-containers-unhealthy')).toContain('—');
    expect(exists(wrapper, 'ops-containers-unhealthy-note')).toBe(true);
    expect(text(wrapper, 'ops-agentd-fresh')).toContain('3');
    expect(text(wrapper, 'ops-agentd-stale')).toContain('1');
    expect(text(wrapper, 'ops-queue')).toContain('待预检 2');
    expect(text(wrapper, 'ops-queue')).toContain('待跑任务 5');
    expect(exists(wrapper, 'ops-checklist-notlanded')).toBe(true);
    expect(text(wrapper, 'ops-sweep-last')).toContain('2026-09-27T01:00:00Z');
    expect(wrapper.findAll('[data-test="ops-sweep-event"]')).toHaveLength(1);
  });

  it('探针未注入 ⇒ 可达性说「未知」并点名「没查」，不拿 false 冒充不可达', async () => {
    const { wrapper } = await mountWith((call) => {
      if (call.url === OPS_HEALTH_PATH) {
        return json(200, healthBody({
          gitea: { configured: true, hosts: [], reachable: null, checked_at: null, probe_available: false, probe_failed: false },
          db: { status: 'up', size_bytes: null },
        }));
      }
      return undefined;
    });
    expect(text(wrapper, 'ops-gitea-reachable')).toContain('未知');
    expect(exists(wrapper, 'ops-gitea-probe-missing')).toBe(true);
    expect(text(wrapper, 'ops-db-size')).toBe('—');
  });

  it('探针跑了但失败 ⇒ 说「执行失败」，同样不猜可达性', async () => {
    const { wrapper } = await mountWith((call) => {
      if (call.url === OPS_HEALTH_PATH) {
        return json(200, healthBody({
          gitea: { configured: true, hosts: [], reachable: null, checked_at: null, probe_available: true, probe_failed: true },
        }));
      }
      return undefined;
    });
    expect(exists(wrapper, 'ops-gitea-probe-failed')).toBe(true);
    expect(exists(wrapper, 'ops-gitea-probe-missing')).toBe(false);
  });
});

describe('③ 每 FDE 资源表（缺值 —，不编 0）', () => {
  it('CPU/内存/心跳/磁盘缺值 ⇒ —；扫描器未接 ⇒ 「未扫描」', async () => {
    const { wrapper } = await mountWith(defaultHandler());
    expect(text(wrapper, 'ops-fde-cpumem-alice')).toContain('—');
    expect(text(wrapper, 'ops-fde-heartbeat-alice')).toBe('—');
    expect(text(wrapper, 'ops-fde-disk-alice')).toContain('未扫描');
    expect(text(wrapper, 'ops-fde-ports-alice')).toContain('生效 2');
    expect(text(wrapper, 'ops-fde-ports-alice')).toContain('待批 1');
    // 仓库条目：链接 + 大小缺值 ⇒ —（不是 0 B）
    const repo = text(wrapper, 'ops-fde-repo-app_proj0000000000001');
    expect(repo).toContain('GitLight');
    expect(repo).toContain('—');
    expect(repo).not.toContain('0 B');
  });

  it('平台库总大小只在顶层出现一次：它是平台指标，条目行里没有任何库大小/排名', async () => {
    const { wrapper } = await mountWith(defaultHandler());
    expect(text(wrapper, 'ops-platform-db-size')).toBe('1.5 GiB');
    const row = get(wrapper, 'ops-fde-container-alice').element.closest('tr')!.textContent ?? '';
    expect(row).not.toContain('GiB');
    expect(row).not.toContain('1.5');
  });
});

describe('④ 告警与 Gitea fail-closed 横幅（三态）', () => {
  it('banner=true ⇒ 红色横幅存在（role=alert）', async () => {
    const { wrapper } = await mountWith(defaultHandler());
    const banner = get(wrapper, 'ops-gitea-banner');
    expect(banner.attributes('role')).toBe('alert');
    expect(banner.text()).toContain('fail-closed');
  });

  it('banner=null（探针没接）⇒ 说「无法判定」，不出横幅也不说没事', async () => {
    const { wrapper } = await mountWith((call) => {
      if (call.url.startsWith(OPS_WARNINGS_PATH)) {
        return json(200, warningsBody({ gitea_fail_closed: { configured: true, hosts: [], reachable: null, banner: null } }));
      }
      return undefined;
    });
    expect(exists(wrapper, 'ops-gitea-banner')).toBe(false);
    expect(exists(wrapper, 'ops-gitea-banner-unknown')).toBe(true);
  });

  it('banner=false ⇒ 既无横幅也无「无法判定」旁注', async () => {
    const { wrapper } = await mountWith((call) => {
      if (call.url.startsWith(OPS_WARNINGS_PATH)) {
        return json(200, warningsBody({ gitea_fail_closed: { configured: true, hosts: [], reachable: true, banner: false } }));
      }
      return undefined;
    });
    expect(exists(wrapper, 'ops-gitea-banner')).toBe(false);
    expect(exists(wrapper, 'ops-gitea-banner-unknown')).toBe(false);
  });

  it('projects_ro 扫描器未接 ⇒ 说「不知道」而不是 0 条；失败预检的 note 原文露面', async () => {
    const { wrapper } = await mountWith((call) => {
      if (call.url.startsWith(OPS_WARNINGS_PATH)) {
        return json(200, warningsBody({ projects_ro: { stale_copies: null, orphan_review_workspaces: null, scanned: false } }));
      }
      return undefined;
    });
    expect(exists(wrapper, 'ops-projects-ro-unknown')).toBe(true);
    expect(exists(wrapper, 'ops-projects-ro-stale')).toBe(false);
    expect(text(wrapper, 'ops-precheck-rel_1')).toContain('pinned commit not on remote branch');
  });

  it('projects_ro 对象行（`createRoScanner` 真实形状）⇒ 计数为 2 且明细逐条渲染（字段拼，不拿对象 toString）', async () => {
    const { wrapper } = await mountWith(defaultHandler());
    expect(text(wrapper, 'ops-projects-ro-stale')).toContain('陈旧拷贝：2');
    const staleItems = wrapper.findAll('[data-test="ops-projects-ro-stale-item"]');
    expect(staleItems).toHaveLength(2);
    // 字段逐条拼进文案（fde / report 用户 / 应用 / 原因）；缺的应用 id 不占位、不编词。
    expect(staleItems[0].text()).toContain('boss');
    expect(staleItems[0].text()).toContain('b0000000-0000-4000-8000-00000000000b');
    expect(staleItems[0].text()).toContain('app_arch000000000000');
    expect(staleItems[0].text()).toContain('application_archived');
    expect(staleItems[1].text()).toContain('supervisor_relation_missing');
    // 不是 `[object Object]`，也不是 JSON 原样抛面：只拼认出的字段。
    for (const item of staleItems) {
      expect(item.text()).not.toContain('[object Object]');
      expect(item.text()).not.toContain('{');
    }
    expect(text(wrapper, 'ops-projects-ro-orphans')).toContain('孤儿评审工作区：1');
    const orphanItems = wrapper.findAll('[data-test="ops-projects-ro-orphan-item"]');
    expect(orphanItems).toHaveLength(1);
    expect(orphanItems[0].text()).toContain('reviewer');
    expect(orphanItems[0].text()).toContain('evl_old000000000000000');
    expect(orphanItems[0].text()).toContain('216000000ms');
    expect(orphanItems[0].text()).not.toContain('[object Object]');
  });

  it('projects_ro 数组非空但一行都认不出 ⇒ 计数 `—`（读不懂≠没有，不拿空投影冒充 0）；真·空数组才报 0', async () => {
    const { wrapper } = await mountWith((call) => {
      if (call.url.startsWith(OPS_WARNINGS_PATH)) {
        return json(200, warningsBody({
          projects_ro: {
            // 形状全不认识：无已知键的对象 / 数字 / 空对象——一行都认不出。
            stale_copies: [{ nope: 1 }, 42, {}],
            // 旧字符串形状仍收：原样显示。
            orphan_review_workspaces: ['evl_legacy'],
            scanned: true,
          },
        }));
      }
      return undefined;
    });
    expect(text(wrapper, 'ops-projects-ro-stale')).toContain('—');
    expect(wrapper.findAll('[data-test="ops-projects-ro-stale-item"]')).toHaveLength(0);
    expect(text(wrapper, 'ops-projects-ro-orphans')).toContain('1');
    expect(text(wrapper, 'ops-projects-ro-orphan-item')).toContain('evl_legacy');
  });

  it('projects_ro 空数组 ⇒ 如实报 0（扫描器说「没有」，与「读不懂/没查」三态分明）', async () => {
    const { wrapper } = await mountWith((call) => {
      if (call.url.startsWith(OPS_WARNINGS_PATH)) {
        return json(200, warningsBody({ projects_ro: { stale_copies: [], orphan_review_workspaces: [], scanned: true } }));
      }
      return undefined;
    });
    expect(text(wrapper, 'ops-projects-ro-stale')).toContain('0');
    expect(text(wrapper, 'ops-projects-ro-orphans')).toContain('0');
  });
});

describe('⑤ 事件收件箱（动作集合按前置状态；备注必填；处置后重读）', () => {
  it('open 行三个动作齐全；acknowledged 行没有「确认」；终态行零动作且显示处置备注', async () => {
    const { wrapper } = await mountWith(defaultHandler());
    const open = get(wrapper, 'ops-event-evt_aaaaaaaaaaaaaaaa');
    expect(open.find('[data-test="ops-event-acknowledge-evt_aaaaaaaaaaaaaaaa"]').exists()).toBe(true);
    expect(open.find('[data-test="ops-event-resolve-evt_aaaaaaaaaaaaaaaa"]').exists()).toBe(true);
    expect(open.find('[data-test="ops-event-dismiss-evt_aaaaaaaaaaaaaaaa"]').exists()).toBe(true);

    const ack = get(wrapper, 'ops-event-evt_bbbbbbbbbbbbbbbb');
    expect(ack.find('[data-test="ops-event-acknowledge-evt_bbbbbbbbbbbbbbbb"]').exists()).toBe(false);
    expect(ack.find('[data-test="ops-event-resolve-evt_bbbbbbbbbbbbbbbb"]').exists()).toBe(true);

    const done = get(wrapper, 'ops-event-evt_cccccccccccccccc');
    expect(done.findAll('button')).toHaveLength(0);
    expect(done.find('[data-test="ops-event-terminal"]').exists()).toBe(true);
    expect(text(wrapper, 'ops-event-note-evt_cccccccccccccccc')).toContain('重启 worker 后恢复');
  });

  it('事件行显示严重级/来源/主体/first·last seen/出现次数', async () => {
    const { wrapper } = await mountWith(defaultHandler());
    expect(text(wrapper, 'ops-event-severity-evt_aaaaaaaaaaaaaaaa')).toContain('严重');
    expect(text(wrapper, 'ops-event-subject-evt_aaaaaaaaaaaaaaaa')).toContain('git_host / primary');
    expect(text(wrapper, 'ops-event-count-evt_aaaaaaaaaaaaaaaa')).toContain('4');
    const row = text(wrapper, 'ops-event-evt_aaaaaaaaaaaaaaaa');
    expect(row).toContain('2026-09-27T02:00:00Z');
    expect(row).toContain('2026-09-27T02:58:00Z');
  });

  it('acknowledge：空备注也能发，body 不带 note；成功后**重读列表**', async () => {
    const { wrapper, calls } = await mountWith(defaultHandler());
    const before = calls.filter((c) => c.url.startsWith(`${ADMIN_EVENTS_PATH}?`)).length;
    await get(wrapper, 'ops-event-acknowledge-evt_aaaaaaaaaaaaaaaa').trigger('click');
    await flushPromises();
    const posts = calls.filter((c) => c.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0].url).toBe('/api/admin/events/evt_aaaaaaaaaaaaaaaa/acknowledge');
    expect(posts[0].body).toEqual({});
    const after = calls.filter((c) => c.url.startsWith(`${ADMIN_EVENTS_PATH}?`)).length;
    expect(after).toBe(before + 1);
  });

  it('resolve 备注必填：空备注点击 ⇒ **零 POST** + 页面点名必填；填了才发且 body 带 note', async () => {
    const { wrapper, calls } = await mountWith(defaultHandler());
    await get(wrapper, 'ops-event-resolve-evt_aaaaaaaaaaaaaaaa').trigger('click');
    await flushPromises();
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
    expect(exists(wrapper, 'ops-event-note-required-evt_aaaaaaaaaaaaaaaa')).toBe(true);

    await get(wrapper, 'ops-event-note-input-evt_aaaaaaaaaaaaaaaa').setValue('已修好 Gitea 网络');
    await get(wrapper, 'ops-event-resolve-evt_aaaaaaaaaaaaaaaa').trigger('click');
    await flushPromises();
    const posts = calls.filter((c) => c.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0].url).toBe('/api/admin/events/evt_aaaaaaaaaaaaaaaa/resolve');
    expect(posts[0].body).toEqual({ note: '已修好 Gitea 网络' });
    expect(exists(wrapper, 'ops-event-note-required-evt_aaaaaaaaaaaaaaaa')).toBe(false);
  });

  it('dismiss 同样必填备注；服务端拒绝（409 状态已被并发修改）⇒ 文案露面，不静默', async () => {
    const { wrapper, calls } = await mountWith(defaultHandler((call) => {
      if (call.method === 'POST') {
        return json(409, { error: { code: 'invalid_status', message: '事件状态已被并发修改，本次处置未生效' } });
      }
      return undefined;
    }));
    await get(wrapper, 'ops-event-dismiss-evt_bbbbbbbbbbbbbbbb').trigger('click');
    await flushPromises();
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0); // 空备注先被前端拦下

    await get(wrapper, 'ops-event-note-input-evt_bbbbbbbbbbbbbbbb').setValue('误报：演练流量');
    await get(wrapper, 'ops-event-dismiss-evt_bbbbbbbbbbbbbbbb').trigger('click');
    await flushPromises();
    const posts = calls.filter((c) => c.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0].url).toBe('/api/admin/events/evt_bbbbbbbbbbbbbbbb/dismiss');
    expect(text(wrapper, 'ops-event-action-error')).toContain('并发修改');
  });

  it('状态没读出来（null）/ 值域外的状态 ⇒ 零动作但不说「已终态」（那是编语义）', async () => {
    const { wrapper } = await mountWith((call) => {
      if (call.url.startsWith(`${ADMIN_EVENTS_PATH}?`)) {
        return json(200, eventsBody({
          items: [
            eventRow({ id: 'evt_dddddddddddddddd', status: null }),
            eventRow({ id: 'evt_eeeeeeeeeeeeeeee', status: 'archived' }),
          ],
          pagination: { page: 1, page_size: 10, total: 2, total_pages: 1 },
        }));
      }
      return undefined;
    });
    for (const id of ['evt_dddddddddddddddd', 'evt_eeeeeeeeeeeeeeee']) {
      const row = get(wrapper, `ops-event-${id}`);
      expect(row.findAll('button')).toHaveLength(0);
      expect(row.find('[data-test="ops-event-terminal"]').exists()).toBe(false);
    }
    // null ⇒ 状态显示 `—`；值域外 ⇒ 原文露面（不猜语义也不藏）；两行都指到「状态不认识」文案。
    expect(text(wrapper, 'ops-event-status-evt_dddddddddddddddd')).toBe('—');
    expect(text(wrapper, 'ops-event-status-evt_eeeeeeeeeeeeeeee')).toBe('archived');
    expect(exists(wrapper, 'ops-event-status-unknown-evt_dddddddddddddddd')).toBe(true);
    expect(exists(wrapper, 'ops-event-status-unknown-evt_eeeeeeeeeeeeeeee')).toBe(true);
  });

  it('处置 POST 返回形状不认识（null 行）⇒ 不崩、照常重读列表（界面以服务端为准）', async () => {
    const { wrapper, calls } = await mountWith(defaultHandler((call) => {
      if (call.method === 'POST' && call.url.startsWith(`${ADMIN_EVENTS_PATH}/`)) {
        return json(200, { unexpected: 'shape' });
      }
      return undefined;
    }));
    await get(wrapper, 'ops-event-acknowledge-evt_aaaaaaaaaaaaaaaa').trigger('click');
    await flushPromises();
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    expect(exists(wrapper, 'ops-event-action-error')).toBe(false);
    const lists = calls.filter((c) => c.url.startsWith(`${ADMIN_EVENTS_PATH}?`));
    expect(lists).toHaveLength(2); // 初次 + 处置后重读
  });

  it('状态过滤：选 open ⇒ 重发带 status=open 且 page=1', async () => {
    const { wrapper, calls } = await mountWith(defaultHandler());
    await get(wrapper, 'ops-event-filter-status').setValue('open');
    await flushPromises();
    const last = calls.filter((c) => c.url.startsWith(`${ADMIN_EVENTS_PATH}?`)).at(-1)!;
    expect(last.url).toContain('status=open');
    expect(last.url).toContain('page=1');
  });
});

describe('⑥ admin 路由权限（只加视图不加路由/角色 ⇒ 这页既进不去也没入口）', () => {
  it('`/admin` children 里有 `ops` → `admin-ops`，meta {requiresRole:\'admin\'}，懒加载', () => {
    const adminRoute = routes.find((route) => route.path === '/admin')!;
    const opsRoute = (adminRoute.children ?? []).find((child) => child.name === 'admin-ops')!;
    expect(opsRoute.path).toBe('ops');
    expect(opsRoute.meta).toEqual({ requiresRole: 'admin' });
    expect(typeof opsRoute.component).toBe('function');
  });

  it('业务总览路由在用户面：`/dashboard` 存在且**不**要求 admin 角色（登录即可）', () => {
    const dashboardRoute = routes.find((route) => route.path === '/dashboard');
    expect(dashboardRoute).toBeDefined();
    expect(dashboardRoute!.name).toBe('dashboard');
    expect(dashboardRoute!.meta?.requiresRole).toBeUndefined();
  });
});

describe('⑦ 双语成对（admin.ops.*）', () => {
  const CJK = /[\u4e00-\u9fff]/;
  function leafPaths(value: unknown, prefix = ''): string[] {
    if (value !== null && typeof value === 'object') {
      return Object.entries(value as Record<string, unknown>)
        .flatMap(([key, child]) => leafPaths(child, prefix ? `${prefix}.${key}` : key));
    }
    return [prefix];
  }

  it('admin.ops.* 的叶子键两边完全一致，zh 真中文、en 真英文', () => {
    const zh = leafPaths(zhCN.admin.ops, 'admin.ops').sort();
    const enKeys = leafPaths(en.admin.ops, 'admin.ops').sort();
    expect(enKeys).toEqual(zh);
    expect(zh.length).toBeGreaterThan(40);
    const read = (root: unknown, path: string): string => path.split('.').reduce<unknown>(
      (node, seg) => (node as Record<string, unknown>)[seg], root,
    ) as string;
    for (const path of zh) {
      const zhValue = read(zhCN, path);
      const enValue = read(en, path);
      // 双语语义都要真写：允许「—」这类中性符号占位（两边同值），其余 zh 必须含中文、en 必须不含。
      if (zhValue === '—' && enValue === '—') continue;
      expect(zhValue, path).toMatch(CJK);
      expect(enValue, path).not.toMatch(CJK);
    }
  });
});
