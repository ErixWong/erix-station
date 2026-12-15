// issue #596 片 B：管理台「提示词」页的单测（`AdminPromptsView.vue`，契约 `docs/api/portal.md` §4.19）。
//
// 装配照 `AdminUploadView.spec.ts`：直接挂视图（本页不依赖路由）+ 真实 i18n 单例 + pinia +
// 按 URL/方法分派的 fetch 桩（判据要读**请求体**，所以桩必须把 body 记下来）。
// ⚠ 断言一律走 DOM / 请求桩，**不用 `w.emitted()`**（本机 `NODE_ENV=production` 下恒空 ⇒ 假红）。
//
// 用例名 F1–F7 就是工单里的判据编号：
//   F1 挂载只发 1 次 GET
//   F2 保存后页面显示的是**响应 DTO** 的值，不是输入值（响应出自 `RETURNING`）
//   F3 覆写态与默认态文案不同，且「恢复内置」发的 body 是 `{"text":""}`
//   F4 `materializeEnqueued=0` 时那句警告出现、`>0` 时不出现
//   F5 `400` 带 `details.field` 时对应输入框被标红（别的卡不标）
//   F6 只读卡 4 个 key 全渲染，且页面不含任何提示词全文
//   F7 生效时机三条各不相同（三张卡各自的时机文案，不许共用一句）
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import AdminPromptsView from './AdminPromptsView.vue';
import { i18n, setLocale } from '../i18n';
import { useAdminStore } from '../stores/admin';
import { READONLY_PROMPT_KEYS } from '../lib/platformPrompts';

const GET_PATH = '/api/admin/prompts';

// 引擎那 7 格（#1177 片 D）：slug 逐条照拄后端 `portal/src/http.js` 的路由白名单。
// 这里**故意不把字段名当输入去推 slug**：测试要能单独抓住「前端换算 slug」这类错。
const ENGINE_CELLS: Array<{
  field: string;
  path: string;
  group: 'engineJudgePrompt' | 'summarizerPrompt';
  slot: string;
}> = [
  { field: 'engineJudgePromptSystem', path: '/api/admin/prompts/engine-judge-system', group: 'engineJudgePrompt', slot: 'system' },
  { field: 'engineJudgePromptIntro', path: '/api/admin/prompts/engine-judge-intro', group: 'engineJudgePrompt', slot: 'intro' },
  { field: 'engineJudgePromptInstruction', path: '/api/admin/prompts/engine-judge-instruction', group: 'engineJudgePrompt', slot: 'instruction' },
  { field: 'engineJudgePromptDirection', path: '/api/admin/prompts/engine-judge-direction', group: 'engineJudgePrompt', slot: 'direction' },
  { field: 'engineJudgePromptAppendix', path: '/api/admin/prompts/engine-judge-appendix', group: 'engineJudgePrompt', slot: 'appendix' },
  { field: 'summarizerPromptSystem', path: '/api/admin/prompts/summarizer-system', group: 'summarizerPrompt', slot: 'system' },
  { field: 'summarizerPromptGuide', path: '/api/admin/prompts/summarizer-prompt-guide', group: 'summarizerPrompt', slot: 'promptGuide' },
];

/** 一格的契约形状：`defaultText` 恒 `null`（内置全文在 erix-agent 里），上限 2000 字节。 */
function engineCell(field: string, text: string, defaultText: string | null = null) {
  return { text, isDefault: text === '', defaultText, maxBytes: 2000, bytes: text.length };
}

/** 两个分组对象（`over` 按字段键给覆写文本，其余跟随内置）。 */
function engineDto(over: Record<string, string> = {}, defaults: Record<string, string | null> = {}) {
  const groups: Record<string, Record<string, unknown>> = { engineJudgePrompt: {}, summarizerPrompt: {} };
  for (const cell of ENGINE_CELLS) {
    groups[cell.group][cell.slot] = engineCell(cell.field, over[cell.field] ?? '', defaults[cell.field] ?? null);
  }
  return groups;
}

const PUT_PATHS = {
  agentsMd: '/api/admin/prompts/agents-md',
  titlePrompt: '/api/admin/prompts/title-prompt',
  coachJudgePrompt: '/api/admin/prompts/coach-judge-prompt',
  ...Object.fromEntries(ENGINE_CELLS.map((cell) => [cell.field, cell.path])),
} as Record<string, string>;

/**
 * 只读那 4 条**真实的开头**（取自 `runner/`）。它们一个字节都不该出现在页面上：
 * portal 镜像只 `COPY portal/ portal/`，后端 `readonly[]` 也只给 `key`。
 */
const RUNNER_TEXTS = [
  '你是运行在 FDE 工作台容器中的编码 agent',
  '你是由父 run 派出的**子 run**',
  'compaction_strategy_fallback',
];

/** 后端 `P8c` 钉住的 GET DTO（默认态：三块全跟随内置）。全文位都是可识别的哨兵。 */
function dto(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    agentsMd: {
      override: '', isOverridden: false, isDefault: true,
      body: 'BUILTIN-AGENTS-MD-BODY', defaultBody: 'BUILTIN-AGENTS-MD-BODY',
      templateBytes: 9231, effectiveBytes: 9231,
      effectiveText: 'EFFECTIVE-AGENTS-MD-FULL-TEXT',
      maxBytes: 16384, renderedLimitTokens: 16384, bodyTokens: 512, templateTokens: 4180,
    },
    titlePrompt: {
      text: '', isDefault: true, maxBytes: 2000, bytes: 0,
      defaultText: 'TITLE-SYSTEM-PROMPT-FULL-TEXT',
    },
    coachJudgePrompt: {
      text: '', isDefault: true, maxBytes: 4000, bytes: 0,
      defaultText: 'JUDGE-SYSTEM-PROMPT-FULL-TEXT',
    },
    // #1177 片 D：引擎 7 格（全跟随内置，`defaultText` 按契约是 null）。
    ...engineDto(),
    readonly: READONLY_PROMPT_KEYS.map((key) => ({ key })),
    updatedAt: null,
    updatedBy: null,
    reason: 'no_row',
    ...over,
  };
}

/** 覆写态的 DTO（`override` 非空 ⇒ 「已偏离内置模板」）。 */
function overriddenDto(over: Record<string, unknown> = {}) {
  return dto({
    agentsMd: {
      override: '- 收工前跑 smoke。', isOverridden: true, isDefault: false,
      body: '- 收工前跑 smoke。', defaultBody: 'BUILTIN-AGENTS-MD-BODY',
      templateBytes: 9231, effectiveBytes: 9260,
      effectiveText: 'EFFECTIVE-AGENTS-MD-FULL-TEXT',
      maxBytes: 16384, renderedLimitTokens: 16384, bodyTokens: 512, templateTokens: 4180,
    },
    updatedAt: '2026-11-16T09:00:00.000Z',
    updatedBy: '3f2c0000-0000-4000-8000-0000000000a1',
    reason: null,
    ...over,
  });
}

interface RecordedCall { url: string; method: string; body: unknown }
type Handler = (call: RecordedCall) => Response | undefined | Promise<Response | undefined>;

function stubFetch(handler: Handler): RecordedCall[] {
  const calls: RecordedCall[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const raw = typeof init?.body === 'string' ? init.body : null;
    const call: RecordedCall = { url, method, body: raw === null ? null : JSON.parse(raw) };
    calls.push(call);
    const response = await handler(call);
    if (!response) throw new Error(`fetch 桩没有处理 ${method} ${url}`);
    return response;
  }));
  return calls;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function errorResponse(status: number, code: string, message: string, details?: Record<string, unknown>): Response {
  return jsonResponse(status, { error: { code, message, retryable: false, ...(details ? { details } : {}) } });
}

/** 把「刚保存那一格」换成落库后的值（其余保持默认）+ `materializeEnqueued: 2`。 */
function savedDto(path: string, text: string): Record<string, unknown> {
  if (path === PUT_PATHS.agentsMd) {
    return dto({
      agentsMd: {
        override: text, isOverridden: text !== '', isDefault: text === '',
        body: text === '' ? 'BUILTIN-AGENTS-MD-BODY' : text,
        defaultBody: 'BUILTIN-AGENTS-MD-BODY',
        templateBytes: 9231, effectiveBytes: 9231,
        effectiveText: 'EFFECTIVE-AGENTS-MD-FULL-TEXT',
        maxBytes: 16384, renderedLimitTokens: 16384, bodyTokens: 512, templateTokens: 4180,
      },
      materializeEnqueued: 2,
    });
  }
  if (path === PUT_PATHS.titlePrompt) {
    return dto({
      titlePrompt: {
        text, isDefault: text === '', maxBytes: 2000, bytes: text.length,
        defaultText: 'TITLE-SYSTEM-PROMPT-FULL-TEXT',
      },
      materializeEnqueued: 0,
    });
  }
  if (path === PUT_PATHS.coachJudgePrompt) {
    return dto({
      coachJudgePrompt: {
        text, isDefault: text === '', maxBytes: 4000, bytes: text.length,
        defaultText: 'JUDGE-SYSTEM-PROMPT-FULL-TEXT',
      },
      materializeEnqueued: 0,
    });
  }
  // 引擎 7 格：只换刚写那一格，其余照旧跟随内置；物化恒不涉（那个 0 不会被页面当「未通知」）。
  const engineCellHit = ENGINE_CELLS.find((cell) => cell.path === path);
  if (engineCellHit) {
    return dto({ ...engineDto({ [engineCellHit.field]: text }), materializeEnqueued: 0 });
  }
  return dto({
    materializeEnqueued: 2,
  });
}

/** 默认桩：GET 回 `get`；PUT 回 `put(call)`（缺省 = 原样落库 + 通知 2 台）。 */
function stubDefault(
  get: unknown,
  put?: (call: RecordedCall) => Response,
): RecordedCall[] {
  const putPaths: readonly string[] = Object.values(PUT_PATHS);
  return stubFetch((call) => {
    if (call.url === GET_PATH && call.method === 'GET') return jsonResponse(200, get);
    if (call.method === 'PUT' && putPaths.includes(call.url)) {
      const text = (call.body as { text: string }).text;
      return put ? put(call) : jsonResponse(200, savedDto(call.url, text));
    }
    return undefined;
  });
}

async function mountView(): Promise<VueWrapper> {
  const wrapper = mount(AdminPromptsView, { global: { plugins: [i18n] } });
  await flushPromises();
  return wrapper;
}

const text = (w: VueWrapper, testId: string) => w.get(`[data-test="${testId}"]`).text();
const exists = (w: VueWrapper, testId: string) => w.find(`[data-test="${testId}"]`).exists();
const textareaEl = (w: VueWrapper, field: string) =>
  w.get(`[data-test="input-${field}"]`).element as HTMLTextAreaElement;
const gets = (calls: RecordedCall[]) => calls.filter((c) => c.method === 'GET');
const puts = (calls: RecordedCall[]) => calls.filter((c) => c.method === 'PUT');

async function setDraft(w: VueWrapper, field: string, value: string) {
  await w.get(`[data-test="input-${field}"]`).setValue(value);
  await flushPromises();
}

async function click(w: VueWrapper, testId: string) {
  await w.get(`[data-test="${testId}"]`).trigger('click');
  await flushPromises();
}

beforeEach(() => {
  localStorage.clear();
  setLocale('zh-CN');
  setActivePinia(createPinia());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('F1 挂载只发 1 次 GET', () => {
  it('一次 GET 打到 /api/admin/prompts；来源、字节数与上限一起渲染', async () => {
    const calls = stubDefault(dto());
    const w = await mountView();

    expect(gets(calls).filter((c) => c.url === GET_PATH)).toHaveLength(1);
    expect(gets(calls)[0].url).toBe(GET_PATH);
    expect(puts(calls)).toHaveLength(0);
    // 「三块都在跟随内置」+ 每卡的字节数与上限（少一条这一页就没价值）
    expect(text(w, 'source-agentsMd')).toContain('跟随内置');
    // #1153：agentsMd 那一卡现在按 token 显示（fixture bodyTokens=512）：当前正文 tokens vs 上限 tokens。
    expect(text(w, 'bytes-agentsMd')).toContain('512 tokens');
    expect(text(w, 'bytes-agentsMd')).toContain('16384 tokens');
    expect(exists(w, 'input-agentsMd')).toBe(true);
    expect(text(w, 'bytes-titlePrompt')).toContain('1.95 KiB');
    expect(text(w, 'agents-md-render-budget')).toContain('16384 tokens');
    // 预算口径必须说清：DTO 那个数用示例名 `example` 渲染，而写侧闸按最长合法工位名算
    // （契约 §4.19-3 评审 F2）⇒ 不写清就变成「页面没顶到上限就存得进去」的错承诺。
    expect(text(w, 'agents-md-render-budget-note')).toContain('example');
    expect(text(w, 'agents-md-render-budget-note')).toContain('token 闸');
  });

  it('store 侧：loadPlatformPrompts 成功返回 null 且 loaded=true（区分「没请求」与「服务端回的是内置」）', async () => {
    stubDefault(dto());
    await mountView();
    const store = useAdminStore();
    expect(store.platformPromptsLoaded).toBe(true);
    expect(store.platformPromptsErr).toBeNull();
    expect(store.platformPrompts?.reason).toBe('no_row');
  });

  it('GET 失败（非 200）⇒ 给错误条，不白屏', async () => {
    stubFetch((call) => (call.method === 'GET'
      ? errorResponse(500, 'internal', 'db down')
      : undefined));
    const w = await mountView();
    expect(exists(w, 'prompts-load-error')).toBe(true);
    expect(exists(w, 'card-agentsMd')).toBe(false);
  });

  it('`reason` 三种回落各一句话，后端新增的 reason 不许塌成「没配过」', async () => {
    stubDefault(dto({ reason: 'read_timeout' }));
    const w = await mountView();
    expect(text(w, 'prompts-reason')).toContain('PLATFORM_PROMPTS_READ_TIMEOUT_MS');

    stubDefault(dto({ reason: 'read_failed' }));
    const w2 = await mountView();
    expect(text(w2, 'prompts-reason')).toContain('读不到 platform_prompts');

    stubDefault(dto({ reason: 'read_lagging' }));
    const w3 = await mountView();
    expect(text(w3, 'prompts-reason')).toContain('不认识');
  });
});

describe('F2 保存后显示响应 DTO 的值，不是输入值', () => {
  it('输入「我敲的」，服务端回的是「落库的」⇒ 文本框变成后者', async () => {
    stubDefault(dto(), () => jsonResponse(200, dto({
      agentsMd: {
        override: '落库的（RETURNING 那份）', body: '落库的（RETURNING 那份）',
        defaultBody: 'BUILTIN-AGENTS-MD-BODY',
        isOverridden: true, isDefault: false, templateBytes: 9231, effectiveBytes: 9260,
        effectiveText: 'EFFECTIVE-AGENTS-MD-FULL-TEXT', maxBytes: 16384, renderedLimitTokens: 16384, bodyTokens: 512, templateTokens: 4180,
      },
      materializeEnqueued: 2,
    })));
    const w = await mountView();
    await setDraft(w, 'agentsMd', '我敲的');
    await click(w, 'save-agentsMd');

    expect(textareaEl(w, 'agentsMd').value).toBe('落库的（RETURNING 那份）');
    expect(text(w, 'source-agentsMd')).toContain('DB 覆写');
    expect(exists(w, 'saved-agentsMd')).toBe(true);
  });

  it('保存失败时草稿保持用户写的内容（不许把他刚写的清空）', async () => {
    stubDefault(dto(), () => errorResponse(400, 'validation_failed', 'text 超过上限 8192 字节', {
      field: 'text', max_bytes: 8192,
    }));
    const w = await mountView();
    await setDraft(w, 'agentsMd', '一段越界的话');
    await click(w, 'save-agentsMd');

    expect(textareaEl(w, 'agentsMd').value).toBe('一段越界的话');
    expect(exists(w, 'saved-agentsMd')).toBe(false);
  });

  it('请求体只有一个 `text`（字符串，原样不 trim）', async () => {
    const calls = stubDefault(dto());
    const w = await mountView();
    await setDraft(w, 'titlePrompt', '  带空白  ');
    await click(w, 'save-titlePrompt');

    expect(puts(calls)).toHaveLength(1);
    expect(puts(calls)[0].url).toBe(PUT_PATHS.titlePrompt);
    expect(JSON.stringify(puts(calls)[0].body)).toBe('{"text":"  带空白  "}');
  });
});

describe('F3 覆写态与默认态文案不同 + 恢复内置', () => {
  it('默认态：「跟随内置模板」，没有「恢复内置」按钮', async () => {
    stubDefault(dto());
    const w = await mountView();
    expect(text(w, 'agents-md-follows')).toContain('跟随内置模板');
    expect(exists(w, 'agents-md-deviated')).toBe(false);
    expect(exists(w, 'restore-agentsMd')).toBe(false);
    expect(exists(w, 'restore-titlePrompt')).toBe(false);
  });

  it('覆写态：「已偏离内置模板」+ 恢复内置按钮，且两态文案不是一句', async () => {
    stubDefault(overriddenDto());
    const w = await mountView();
    expect(text(w, 'agents-md-deviated')).toContain('已偏离内置模板');
    expect(exists(w, 'agents-md-follows')).toBe(false);
    expect(text(w, 'source-agentsMd')).toContain('DB 覆写');
    expect(exists(w, 'restore-agentsMd')).toBe(true);
    // 标题提示词这时仍是内置 ⇒ 它的恢复按钮不出现（按钮按 `isDefault` 逐卡出）。
    expect(exists(w, 'restore-titlePrompt')).toBe(false);
  });

  it('点「恢复内置」发的 body 恰好是 {"text":""}（不是另一个端点、不带别的键）', async () => {
    const calls = stubFetch((call) => {
      if (call.url === GET_PATH && call.method === 'GET') return jsonResponse(200, overriddenDto());
      if (call.url === PUT_PATHS.agentsMd && call.method === 'PUT') {
        return jsonResponse(200, dto({ materializeEnqueued: 2 }));
      }
      return undefined;
    });
    const w = await mountView();
    await click(w, 'restore-agentsMd');

    expect(puts(calls)).toHaveLength(1);
    expect(puts(calls)[0].url).toBe(PUT_PATHS.agentsMd);
    expect(JSON.stringify(puts(calls)[0].body)).toBe('{"text":""}');
    // 恢复之后页面回到默认态（响应 DTO 就是新的真相）
    expect(exists(w, 'agents-md-follows')).toBe(true);
    expect(textareaEl(w, 'agentsMd').value).toBe('BUILTIN-AGENTS-MD-BODY');
  });

  it('标题提示词被改过 ⇒ 它自己也有「恢复内置」，点了发的就是 {"text":""}', async () => {
    const calls = stubFetch((call) => {
      if (call.url === GET_PATH && call.method === 'GET') {
        return jsonResponse(200, dto({
          titlePrompt: { text: 'CUSTOM-TITLE', isDefault: false, maxBytes: 2000, bytes: 12, defaultText: 'TITLE-SYSTEM-PROMPT-FULL-TEXT' },
        }));
      }
      if (call.url === PUT_PATHS.titlePrompt && call.method === 'PUT') return jsonResponse(200, dto());
      return undefined;
    });
    const w = await mountView();
    expect(exists(w, 'restore-titlePrompt')).toBe(true);
    await click(w, 'restore-titlePrompt');
    expect(puts(calls)).toHaveLength(1);
    expect(puts(calls)[0].url).toBe(PUT_PATHS.titlePrompt);
    expect(JSON.stringify(puts(calls)[0].body)).toBe('{"text":""}');
  });

  it('「查看当前生效全文」默认收起，展开后是只读的 `effectiveText` 且可复制', async () => {
    stubDefault(dto());
    const w = await mountView();
    expect(exists(w, 'effective-text')).toBe(false);
    await click(w, 'toggle-effective');
    expect(text(w, 'effective-text')).toBe('EFFECTIVE-AGENTS-MD-FULL-TEXT');
    expect(w.get('[data-test="effective-text"]').element.tagName).toBe('PRE');

    const written: string[] = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (value: string) => { written.push(value); } },
    });
    await click(w, 'copy-effective');
    expect(written).toEqual(['EFFECTIVE-AGENTS-MD-FULL-TEXT']);
    expect(exists(w, 'copy-ok')).toBe(true);
  });
});

describe('F4 materializeEnqueued=0 的警告不许静默', () => {
  it('保存覆写回 0 ⇒ 出现「已保存，但物化未通知（portal 重启后全量重建收敛）」', async () => {
    stubDefault(dto(), () => jsonResponse(200, dto({
      agentsMd: {
        override: '- 收工前跑 smoke。', body: '- 收工前跑 smoke。', defaultBody: 'BUILTIN-AGENTS-MD-BODY',
        isOverridden: true, isDefault: false, templateBytes: 9231, effectiveBytes: 9260,
        effectiveText: 'EFFECTIVE-AGENTS-MD-FULL-TEXT', maxBytes: 16384, renderedLimitTokens: 16384, bodyTokens: 512, templateTokens: 4180,
      },
      materializeEnqueued: 0,
    })));
    const w = await mountView();
    await setDraft(w, 'agentsMd', '- 收工前跑 smoke。');
    await click(w, 'save-agentsMd');

    expect(text(w, 'materialize-agentsMd')).toContain('已保存，但物化未通知');
    expect(text(w, 'materialize-agentsMd')).toContain('portal 重启后全量重建收敛');
    expect(text(w, 'materialize-agentsMd')).not.toContain('已生效');
  });

  it('同一个保存回 2 ⇒ 那句不出现，改成「已通知 2 台」', async () => {
    stubDefault(dto(), () => jsonResponse(200, dto({
      agentsMd: {
        override: '- 收工前跑 smoke。', body: '- 收工前跑 smoke。', defaultBody: 'BUILTIN-AGENTS-MD-BODY',
        isOverridden: true, isDefault: false, templateBytes: 9231, effectiveBytes: 9260,
        effectiveText: 'EFFECTIVE-AGENTS-MD-FULL-TEXT', maxBytes: 16384, renderedLimitTokens: 16384, bodyTokens: 512, templateTokens: 4180,
      },
      materializeEnqueued: 2,
    })));
    const w = await mountView();
    await setDraft(w, 'agentsMd', '- 收工前跑 smoke。');
    await click(w, 'save-agentsMd');

    expect(exists(w, 'materialize-agentsMd')).toBe(true);
    expect(text(w, 'materialize-agentsMd')).not.toContain('物化未通知');
    expect(text(w, 'materialize-agentsMd')).toContain('已通知 2 个');
  });

  it('响应没带那个键 ⇒ 按「未通知」处理，不许说成已生效', async () => {
    stubDefault(dto(), () => jsonResponse(200, dto({
      agentsMd: {
        override: 'x', body: 'x', defaultBody: 'BUILTIN-AGENTS-MD-BODY',
        isOverridden: true, isDefault: false, templateBytes: 9231, effectiveBytes: 9260,
        effectiveText: 'EFFECTIVE-AGENTS-MD-FULL-TEXT', maxBytes: 16384, renderedLimitTokens: 16384, bodyTokens: 512, templateTokens: 4180,
      },
    })));
    const w = await mountView();
    await setDraft(w, 'agentsMd', 'x');
    await click(w, 'save-agentsMd');
    expect(text(w, 'materialize-agentsMd')).toContain('没回 materializeEnqueued');
  });

  it('标题提示词的 `materializeEnqueued=0` 不说「物化未通知」（它本来就不涉物化）', async () => {
    stubDefault(dto(), () => jsonResponse(200, dto({
      titlePrompt: {
        text: '起个短标题', isDefault: false, maxBytes: 2000, bytes: 15,
        defaultText: 'TITLE-SYSTEM-PROMPT-FULL-TEXT',
      },
      materializeEnqueued: 0,
    })));
    const w = await mountView();
    await setDraft(w, 'titlePrompt', '起个短标题');
    await click(w, 'save-titlePrompt');

    expect(exists(w, 'materialize-titlePrompt')).toBe(false);
    expect(text(w, 'saved-titlePrompt')).toContain('已保存');
  });
});

describe('F5 400 按 details.field 标红对应的框', () => {
  it('保存覆写回 400 + details.field=text ⇒ 只有覆写那个框 aria-invalid', async () => {
    stubDefault(dto(), () => errorResponse(400, 'validation_failed', '注入正文超过注入上限（token）', {
      field: 'text', max_bytes: 16384, rendered_tokens: 23000, render_limit_tokens: 16384,
    }));
    const w = await mountView();
    // #1153：这一格的上限是 16384 **tokens** ⇒ 越界样本要长到 tokens 过上限（~60000 ASCII）。
    await setDraft(w, 'agentsMd', 'x'.repeat(60000));
    await click(w, 'save-agentsMd');

    expect(textareaEl(w, 'agentsMd').getAttribute('aria-invalid')).toBe('true');
    expect(textareaEl(w, 'titlePrompt').getAttribute('aria-invalid')).not.toBe('true');
    expect(text(w, 'field-error-agentsMd')).toContain('注入上限');
    expect(useAdminStore().promptSaveField).toBe('agentsMd');
    // 越界的提前提示也在（不拦截：请求真的发出去了）
    expect(exists(w, 'over-limit-agentsMd')).toBe(true);
  });

  it('存整段覆写时的 400 标的是覆写那个框（`details.field` 不点卡片名 ⇒ 由发送方定）', async () => {
    stubDefault(dto(), () => errorResponse(400, 'validation_failed', 'text 必须是字符串', {
      field: 'text', max_bytes: 16384,
    }));
    const w = await mountView();
    await setDraft(w, 'agentsMd', '正文');
    await click(w, 'save-agentsMd');

    expect(textareaEl(w, 'agentsMd').getAttribute('aria-invalid')).toBe('true');
  });

  it('认不出的 details.field ⇒ 不猜是哪个框（退化成整页一条错误）', async () => {
    stubDefault(dto(), () => errorResponse(400, 'validation_failed', '请求体必须是对象', {
      field: 'something_else',
    }));
    const w = await mountView();
    await setDraft(w, 'agentsMd', 'x');
    await click(w, 'save-agentsMd');

    expect(useAdminStore().promptSaveField).toBeNull();
    for (const field of ['agentsMd', 'titlePrompt']) {
      expect(textareaEl(w, field).getAttribute('aria-invalid')).not.toBe('true');
    }
    expect(useAdminStore().promptSaveErr).toContain('请求体必须是对象');
  });

  it('500 不指字段（只有 400 才映射到框）', async () => {
    stubDefault(dto(), () => errorResponse(500, 'internal', '保存成功但审计写了 0 行'));
    const w = await mountView();
    await setDraft(w, 'agentsMd', 'x');
    await click(w, 'save-agentsMd');
    expect(useAdminStore().promptSaveField).toBeNull();
    expect(useAdminStore().promptSaveErr).toContain('审计写了 0 行');
  });
});

describe('F6 只读卡：4 个 key 全渲染，且页面不含任何提示词全文', () => {
  it('4 个 key 各有一条「住在哪 + 改它的代价」，并明写本页不显示全文', async () => {
    stubDefault(dto());
    const w = await mountView();

    for (const key of READONLY_PROMPT_KEYS) {
      expect(exists(w, `readonly-${key}`), `只读条目 ${key} 必须渲染`).toBe(true);
      expect(text(w, `readonly-${key}`)).toContain(key);
      expect(text(w, `readonly-${key}`)).toContain('住在');
      expect(text(w, `readonly-${key}`)).toContain('镜像');
    }
    expect(text(w, 'readonly-no-fulltext')).toContain('不显示它们的全文');
    expect(text(w, 'readonly-no-fulltext')).toContain('runner/');
    // `updatedBy` 没给 ⇒ 「—」而不是空（空着就是"没人改过"的样子）
    expect(text(w, 'prompts-updated-by')).toBe('—');
    expect(text(w, 'prompts-updated-at')).toContain('从未保存');
  });

  it('后端即使误发 `text` 也不显示；镜像里那几条的全文一个字节都不出现在页面上', async () => {
    stubDefault(dto({
      readonly: [
        { key: 'runnerSystemPrompt', text: RUNNER_TEXTS[0] },
        { key: 'childSystemPrompt', text: RUNNER_TEXTS[1] },
        { key: 'toolDescriptions', text: '文件工具怎么用（照做可省掉大量返工）' },
        { key: 'engineNotices', text: RUNNER_TEXTS[2] },
      ],
    }));
    const w = await mountView();
    const page = w.text();
    for (const runnerText of RUNNER_TEXTS) {
      expect(page, `页面不该出现 runner 文本：${runnerText}`).not.toContain(runnerText);
    }
    expect(w.find('[data-test="card-readonly"] pre').exists()).toBe(false);
    expect(w.find('[data-test="card-readonly"] textarea').exists()).toBe(false);
    // 生效全文（portal 自己渲染的 ~/AGENTS.md）默认收起 ⇒ 首屏也不含任何全文
    expect(page).not.toContain('EFFECTIVE-AGENTS-MD-FULL-TEXT');
    expect(page).not.toContain('TITLE-SYSTEM-PROMPT-FULL-TEXT');
  });

  it('后端多给一个前端没文案的 key ⇒ 按原文列出来，不编一句说明', async () => {
    stubDefault(dto({
      readonly: [{ key: 'engineNotices' }, { key: 'engineSomethingNew' }],
    }));
    const w = await mountView();
    expect(text(w, 'readonly-unknown')).toContain('engineSomethingNew');
    expect(exists(w, 'readonly-engineNotices')).toBe(true);
  });

  it('`updatedBy` 只有 uuid ⇒ 显示成短 uuid，不是空着像没改过', async () => {
    stubDefault(overriddenDto());
    const w = await mountView();
    expect(text(w, 'prompts-updated-by')).toContain('3f2c0000');
    expect(text(w, 'prompts-updated-by').trim()).not.toBe('');
    expect(text(w, 'prompts-updated-at')).not.toContain('从未保存');
  });
});

describe('F7 生效时机各不相同', () => {
  it('两张卡各自的时机文案不同，各自点到自己的落点', async () => {
    stubDefault(dto());
    const w = await mountView();

    // 工单 261214-21 / 261214-31：只剩「平台提示词」「标题提示词」「教练判官」三卡。
    const prompt = text(w, 'timing-agentsMd');
    const title = text(w, 'timing-titlePrompt');
    expect(prompt).not.toBe(title);
    expect(prompt).toContain('下一次 run');
    expect(prompt).not.toContain('改名');
    expect(title).toContain('下一次改名');
    expect(title).not.toContain('下一次 run');
  });

  it('英文 locale 下两张同样各不相同（双语都真的写了）', async () => {
    setLocale('en');
    stubDefault(dto());
    const w = await mountView();
    const two = [text(w, 'timing-agentsMd'), text(w, 'timing-titlePrompt')];
    expect(new Set(two).size).toBe(2);
    expect(two[1]).toContain('next rename');
    expect(text(w, 'source-agentsMd')).toContain('built-in');
  });
});

describe('store 层：save action 与「连长度都算不出」那道闸', () => {
  it('agentsMd / titlePrompt 各打自己的 URL（slug 只在 lib 一处）', async () => {
    const calls = stubDefault(dto());
    await mountView();
    const store = useAdminStore();

    await store.saveAgentsMdPrompt('b');
    await store.saveTitlePrompt('c');
    expect(puts(calls).map((call) => call.url)).toEqual([
      PUT_PATHS.agentsMd, PUT_PATHS.titlePrompt,
    ]);
  });

  it('草稿不是字符串 ⇒ 零请求 + 指到那张卡（不发一个必然 400 的垃圾体）', async () => {
    const calls = stubDefault(dto());
    await mountView();
    const store = useAdminStore();

    const err = await store.saveAgentsMdPrompt(undefined);
    expect(err).toContain('连长度都算不出');
    expect(puts(calls)).toHaveLength(0);
    expect(gets(calls).filter((c) => c.url === GET_PATH)).toHaveLength(1);
    expect(store.promptSaveField).toBe('agentsMd');
    expect(store.promptSavedField).toBeNull();
  });

  it('成功后状态里是响应 DTO（含 materializeEnqueued），`promptNotice` 是语义结论', async () => {
    stubDefault(dto(), () => jsonResponse(200, dto({
      agentsMd: {
        override: '落库的', isOverridden: true, isDefault: false,
        body: '落库的', defaultBody: 'BUILTIN-AGENTS-MD-BODY',
        templateBytes: 9231, effectiveBytes: 9231,
        effectiveText: '落库的', maxBytes: null, renderedLimitTokens: 16384, bodyTokens: 9, templateTokens: 4180,
      },
      materializeEnqueued: 0,
    })));
    await mountView();
    const store = useAdminStore();

    await store.saveAgentsMdPrompt('x');
    expect(store.platformPrompts?.agentsMd.override).toBe('落库的');
    expect(store.platformPrompts?.materializeEnqueued).toBe(0);
    expect(store.promptNotice).toBe('not_enqueued');
    expect(store.promptSavedField).toBe('agentsMd');
    expect(store.promptSaving).toBe(false);
  });
});

describe('英文 locale 的同一页（双语都真的写了）', () => {
  it('物化未通知那句、只读卡那句都是英文', async () => {
    setLocale('en');
    stubDefault(dto(), () => jsonResponse(200, dto({
      materializeEnqueued: 0,
    })));
    const w = await mountView();
    await setDraft(w, 'agentsMd', 'x');
    await click(w, 'save-agentsMd');

    expect(text(w, 'materialize-agentsMd')).toContain('materialization was not notified');
    expect(text(w, 'readonly-no-fulltext')).toContain('does not show their text');
    expect(text(w, 'source-agentsMd')).not.toMatch(/[一-鿿]/);
  });
});

// 界面缺陷回归（issue #596 片 B）：这一页把 markdown 星号**原样显示**出来了 —— 宿主截图
// `/docker/erix_station_playwright/596-after-save.png` 里肉眼可见 `**next run**`、`**not**`。
// 成因：整个前端**没有 markdown 渲染器**（也不打算为一句文案加依赖），i18n 文案在模板里是
// `{{ t('…') }}` 纯文本插值 ⇒ 文案里的记号就是界面上的杂字符。要强调请用 class（那些
// `text-emerald-800` / `text-amber-700` 已经在做）。
// 断言走 DOM（**不用 `w.emitted()`**：本机 NODE_ENV=production 下恒空 ⇒ 假红）。
// ⚠ 只钉被点名的那几行：`readonly-*` 条目里的 `fde-*` 是真 glob 写法，不是 markdown。
describe('markdown 星号不许进界面：三张卡的 timing-* 与 readonly-no-fulltext（#596）', () => {
  const MARKER_TARGETS = [
    'timing-agentsMd', 'timing-agentsMd', 'timing-titlePrompt',
    // 后两条是工单里一并点名的残留：整段覆写卡的预算免责那句（zh 侧原本写着 `**最长合法工位名**`）
    'readonly-no-fulltext', 'agents-md-render-budget-note',
  ];

  for (const locale of ['zh-CN', 'en'] as const) {
    it(`${locale}：三张卡的 timing-* 与 readonly-no-fulltext 渲染出来的文本不含 *`, async () => {
      setLocale(locale);
      stubDefault(dto());
      const w = await mountView();

      for (const testId of MARKER_TARGETS) {
        const rendered = text(w, testId); // w.get() ⇒ 元素缺失当场红，不会空跑假绿
        expect(rendered.trim(), `${locale} ${testId} 不许是空文本`).not.toBe('');
        expect(rendered, `${locale} ${testId} 渲染出了 markdown 星号`).not.toContain('*');
      }
      // 兼带一道全屏闸：任何一张卡新写进文案的成对星号都会在这里现形（单星号只在上面那五个
      // 被点名的位置上当杂字符处理 —— readonly 条目里的 `fde-*` 是真 glob，不是 markdown）。
      expect(w.text(), `${locale} 整页还带着 markdown 强调记号`).not.toContain('**');
    });
  }
});

// ── issue #801：生效面主视图（F8–F13）───────────────────────────────────────────
describe('F11 内置标题全文给出来', () => {
  it('点 toggle-title-default ⇒ title-default-text 出现且等于 defaultText', async () => {
    stubDefault(dto());
    const w = await mountView();
    expect(exists(w, 'title-default-text')).toBe(false);
    await click(w, 'toggle-title-default');
    await flushPromises();
    expect(text(w, 'title-default-text')).toContain('TITLE-SYSTEM-PROMPT-FULL-TEXT');
  });
});

describe('F12 重新读取有反馈且吃草稿有言', () => {
  it('改草稿 ⇒ 按钮变「放弃草稿并重新读取」；点它 ⇒ 多发一次 GET、出现重读时间、草稿回到落库值', async () => {
    const calls = stubDefault(dto());
    const w = await mountView();
    expect(text(w, 'prompts-reload-label')).toBe('重新读取');
    await setDraft(w, 'agentsMd', '未存的草稿');
    expect(text(w, 'prompts-reload-label')).toBe('放弃草稿并重新读取');

    const before = gets(calls).filter((c) => c.url === GET_PATH).length;
    await click(w, 'prompts-reload');
    await flushPromises();
    expect(exists(w, 'prompts-reloaded-at')).toBe(true);
    expect(gets(calls).filter((c) => c.url === GET_PATH).length).toBe(before + 1);
    // 草稿回到落库那份（fixture 的 body = 内置正文），按钮也退回普通文案
    expect((w.get('[data-test="input-agentsMd"]').element as HTMLTextAreaElement).value).toBe('BUILTIN-AGENTS-MD-BODY');
    expect(text(w, 'prompts-reload-label')).toBe('重新读取');
  });
});

describe('F13 只读卡仍然没有 4 条全文', () => {
  it('只读卡只列位置与代价，页面不含任何 runner 提示词全文', async () => {
    stubDefault(dto());
    const w = await mountView();
    expect(exists(w, 'readonly-no-fulltext')).toBe(true);
    const html = w.html();
    for (const snippet of RUNNER_TEXTS) {
      expect(html, `页面不该出现只读全文片段：${snippet}`).not.toContain(snippet);
    }
  });
});

// ---------------------------------------------------------------------------
// #1162：教练判官 system 提示词那一卡（渲染 / 保存 / 恢复内置 / 不涉物化）
// ---------------------------------------------------------------------------
describe('#1162 教练判官 system 提示词卡', () => {
  it('默认态：内置默认字节数可见、全文默认收起（展开才现）、有保存、默认下无恢复', async () => {
    stubDefault(dto());
    const w = await mountView();
    expect(exists(w, 'input-coachJudgePrompt')).toBe(true);
    expect(text(w, 'coach-judge-prompt-default')).toContain('内置默认');
    expect(exists(w, 'coach-judge-default-text')).toBe(false); // 全文默认收起
    await click(w, 'toggle-coach-judge-default');
    expect(text(w, 'coach-judge-default-text')).toContain('JUDGE-SYSTEM-PROMPT-FULL-TEXT');
    expect(exists(w, 'save-coachJudgePrompt')).toBe(true);
    expect(exists(w, 'restore-coachJudgePrompt')).toBe(false); // 默认态无「恢复内置」
  });

  it('保存走 coach-judge-prompt 的 PUT，页面回填响应 DTO 那份，且不出现物化行', async () => {
    const calls = stubDefault(dto());
    const w = await mountView();
    await setDraft(w, 'coachJudgePrompt', '  只看测试  ');
    await click(w, 'save-coachJudgePrompt');
    expect(puts(calls)[0].url).toBe(PUT_PATHS.coachJudgePrompt);
    expect(puts(calls)[0].body).toEqual({ text: '  只看测试  ' });
    expect(textareaEl(w, 'coachJudgePrompt').value).toBe('  只看测试  ');
    expect(exists(w, 'materialize-coachJudgePrompt')).toBe(false); // 不涉物化
    expect(text(w, 'saved-coachJudgePrompt')).toContain('已保存');
  });

  it('非默认态⇒有恢复；点「恢复内置」往 coach 那一格 PUT 空串', async () => {
    const calls = stubFetch((call) => {
      if (call.url === GET_PATH && call.method === 'GET') {
        return jsonResponse(200, dto({ coachJudgePrompt: { text: 'CUSTOM-JUDGE', isDefault: false, maxBytes: 4000, bytes: 12, defaultText: 'JUDGE-SYSTEM-PROMPT-FULL-TEXT' } }));
      }
      if (call.url === PUT_PATHS.coachJudgePrompt && call.method === 'PUT') {
        return jsonResponse(200, savedDto(PUT_PATHS.coachJudgePrompt, (call.body as { text: string }).text));
      }
      return undefined;
    });
    const w = await mountView();
    expect(exists(w, 'restore-coachJudgePrompt')).toBe(true);
    await click(w, 'restore-coachJudgePrompt');
    expect(puts(calls)[0].url).toBe(PUT_PATHS.coachJudgePrompt);
    expect(puts(calls)[0].body).toEqual({ text: '' });
  });

  it('timing 那一行存在且说明「下一次判定生效」（不出现物化通知行）', async () => {
    stubDefault(dto());
    const w = await mountView();
    expect(text(w, 'timing-coachJudgePrompt')).toContain('下一次判定');
  });
});

// ---------------------------------------------------------------------------
// issue #1177 片 D：引擎 judge 5 段 + 摘要器 2 格（分组渲染 / 7 个端点 / 无「填入默认值」/ 超限）。
// 判据集中在四件事：① 十格都得可编辑且每格都带来源/上限/时机；② URL 与请求体逐格对得上；
// ③ `defaultText: null` 的格**不给**「填入默认值」（portal 手里没那份全文）；④ 超限只提示不拦。
// ---------------------------------------------------------------------------
describe('#1177 引擎 judge/摘要器 7 格', () => {
  it('七格都成卡：来源、字节与上限、生效时机一样不缺，且不出现物化行', async () => {
    stubDefault(dto());
    const w = await mountView();
    for (const cell of ENGINE_CELLS) {
      expect(exists(w, `card-${cell.field}`), `缺卡：${cell.field}`).toBe(true);
      expect(exists(w, `input-${cell.field}`), `缺输入框：${cell.field}`).toBe(true);
      expect(text(w, `source-${cell.field}`)).toContain('跟随内置');
      expect(text(w, `bytes-${cell.field}`)).toContain('1.95 KiB'); // 2000 字节上限
      expect(text(w, `timing-${cell.field}`)).not.toBe('');
      // 不涉物化：对它们说「已保存，但物化未通知」是撒谎
      expect(exists(w, `materialize-${cell.field}`)).toBe(false);
    }
  });

  it('服务端漏了两组 / 把分组写成脏形状 ⇒ 七格照旧渲染，不炸', async () => {
    stubDefault(dto({ ...engineDto(), engineJudgePrompt: { system: 7, intro: '不是对象' }, summarizerPrompt: null }));
    const w = await mountView();
    for (const cell of ENGINE_CELLS) {
      expect(exists(w, `card-${cell.field}`), `脏形状下缺卡：${cell.field}`).toBe(true);
    }
    expect(text(w, 'source-summarizerPromptGuide')).toContain('跟随内置');
    expect(exists(w, 'prompts-load-error')).toBe(false);
  });

  it('分组呈现：判官 5 格一组、摘要器 2 格一组，说明里给全 `{{language}}` 的口径', async () => {
    stubDefault(dto());
    const w = await mountView();
    expect(text(w, 'group-title-portal')).toContain('portal');
    expect(text(w, 'group-title-engineJudge')).toContain('引擎判官');
    expect(text(w, 'group-title-summarizer')).toContain('摘要器');

    // 卡真的落在各自那一组里（不是只多了三个标题）
    const judgeGroup = w.get('[data-test="group-title-engineJudge"]').element.parentElement as HTMLElement;
    expect(judgeGroup.querySelectorAll('[data-test^="card-engineJudgePrompt"]').length).toBe(5);
    expect(judgeGroup.querySelectorAll('[data-test^="card-summarizerPrompt"]').length).toBe(0);
    const sumGroup = w.get('[data-test="group-title-summarizer"]').element.parentElement as HTMLElement;
    expect(sumGroup.querySelectorAll('[data-test^="card-summarizerPrompt"]').length).toBe(2);

    // 两句分组说明都必须把占位符原样写出来，并说清三档替换（中文 / English / 跟随用户消息）
    for (const key of ['engineJudge', 'summarizer']) {
      const intro = text(w, `group-intro-${key}`);
      expect(intro).toContain('{{language}}');
      expect(intro).toContain('留空');
    }
    expect(text(w, 'group-intro-engineJudge')).toContain('没设语言');
    // portal 那一组没有引擎说明（那句只属于引擎那 7 格）
    expect(exists(w, 'group-intro-portal')).toBe(false);
  });

  it('`defaultText: null` ⇒ 不出「填入默认值」，改成一句「跟随引擎内置」', async () => {
    stubDefault(dto());
    const w = await mountView();
    for (const cell of ENGINE_CELLS) {
      expect(exists(w, `fill-default-${cell.field}`), `不该有填入默认：${cell.field}`).toBe(false);
      expect(text(w, `engine-follows-${cell.field}`)).toContain('跟随引擎内置');
    }
    // portal 自己那三格不受影响（agentsMd 那一卡的「填入默认值」仍在）
    expect(exists(w, 'fill-default')).toBe(true);
  });

  it('将来契约真给出内置全文 ⇒ 按钮自动出现，点了只填草稿不发请求', async () => {
    const calls = stubDefault(dto({ ...engineDto({}, { engineJudgePromptSystem: 'ENGINE-SYSTEM-BUILTIN' }) }));
    const w = await mountView();
    expect(exists(w, 'fill-default-engineJudgePromptSystem')).toBe(true);
    await click(w, 'fill-default-engineJudgePromptSystem');
    expect(textareaEl(w, 'engineJudgePromptSystem').value).toBe('ENGINE-SYSTEM-BUILTIN');
    expect(puts(calls)).toHaveLength(0);
  });

  it('七格各自打对的 PUT URL、请求体 `{"text":…}`，且不出现物化行', async () => {
    for (const cell of ENGINE_CELLS) {
      setActivePinia(createPinia()); // 逐格隔离 store（promptSavedField 等不得串卡）
      const calls = stubDefault(dto());
      const w = await mountView();
      const draft = `覆写-${cell.field}`;
      await setDraft(w, cell.field, draft);
      await click(w, `save-${cell.field}`);
      const sent = puts(calls);
      expect(sent, cell.field).toHaveLength(1);
      expect(sent[0].url, cell.field).toBe(cell.path);
      expect(sent[0].body, cell.field).toEqual({ text: draft });
      expect(text(w, `saved-${cell.field}`)).toContain('已保存');
      expect(exists(w, `materialize-${cell.field}`), cell.field).toBe(false);
    }
  });

  it('保存后页面上是服务端回读那份（不是刚敲的那串），来源行同步切成覆写', async () => {
    stubFetch((call) => {
      if (call.url === GET_PATH && call.method === 'GET') return jsonResponse(200, dto());
      if (call.url === PUT_PATHS.engineJudgePromptSystem && call.method === 'PUT') {
        return jsonResponse(200, dto({ ...engineDto({ engineJudgePromptSystem: 'SERVER-READ-BACK' }) }));
      }
      return undefined;
    });
    const w = await mountView();
    await setDraft(w, 'engineJudgePromptSystem', '  我敲的那一串  ');
    await click(w, 'save-engineJudgePromptSystem');
    expect(textareaEl(w, 'engineJudgePromptSystem').value).toBe('SERVER-READ-BACK');
    expect(text(w, 'source-engineJudgePromptSystem')).toContain('DB 覆写');
    expect(exists(w, 'restore-engineJudgePromptSystem')).toBe(true);
  });

  it('覆写态才有「恢复内置」，点一下往那一格发 `{"text":""}`（不是另一个端点）', async () => {
    const calls = stubDefault(dto({ ...engineDto({ summarizerPromptGuide: 'ENGINE-GUIDE-OVERRIDE' }) }));
    const w = await mountView();
    expect(exists(w, 'restore-summarizerPromptGuide')).toBe(true);
    await click(w, 'restore-summarizerPromptGuide');
    expect(puts(calls)[0].url).toBe(PUT_PATHS.summarizerPromptGuide);
    expect(puts(calls)[0].body).toEqual({ text: '' });
  });

  it('超限提示按 2000 字节算，只说不动手（保存按钮仍可点）', async () => {
    stubDefault(dto());
    const w = await mountView();
    await setDraft(w, 'engineJudgePromptIntro', 'x'.repeat(2001));
    expect(text(w, 'over-limit-engineJudgePromptIntro')).toContain('2001');
    expect(text(w, 'over-limit-engineJudgePromptIntro')).toContain('2000');
    expect(text(w, 'draft-bytes-engineJudgePromptIntro')).toContain('2001');
    // 其他格不被连带误报
    expect(exists(w, 'over-limit-engineJudgePromptSystem')).toBe(false);
    expect(w.get('[data-test="save-engineJudgePromptIntro"]').attributes('disabled')).toBeUndefined();
    // 回到阈值内那句话消失
    await setDraft(w, 'engineJudgePromptIntro', 'x'.repeat(2000));
    expect(exists(w, 'over-limit-engineJudgePromptIntro')).toBe(false);
  });

  it('en 语言下这七格同样齐全（不缺译：分组标题 / 跟随内置那句 / 占位符 / 生效时机都是英文）', async () => {
    setLocale('en');
    try {
      stubDefault(dto());
      const w = await mountView();
      expect(text(w, 'group-title-engineJudge')).toContain('Engine judge');
      expect(text(w, 'group-title-summarizer')).toContain('Summarizer');
      expect(text(w, 'group-intro-engineJudge')).toContain('{{language}}');
      expect(text(w, 'engine-follows-summarizerPromptGuide')).toContain('engine built-in');
      expect(text(w, 'timing-engineJudgePromptSystem')).toContain('next run');
    } finally {
      setLocale('zh-CN');
    }
  });

  it('越界被服务端 400 打回 ⇒ 只标红那一格的输入框（前端不抢闸）', async () => {
    stubFetch((call) => {
      if (call.url === GET_PATH && call.method === 'GET') return jsonResponse(200, dto());
      if (call.method === 'PUT' && call.url === PUT_PATHS.summarizerPromptSystem) {
        return errorResponse(400, 'validation_failed', 'too big', { field: 'text' });
      }
      return undefined;
    });
    const w = await mountView();
    await setDraft(w, 'summarizerPromptSystem', 'x'.repeat(2001));
    await click(w, 'save-summarizerPromptSystem');
    expect(text(w, 'field-error-summarizerPromptSystem')).not.toBe('');
    expect(w.get('[data-test="input-summarizerPromptSystem"]').attributes('aria-invalid')).toBe('true');
    expect(exists(w, 'field-error-engineJudgePromptSystem')).toBe(false);
  });
});
