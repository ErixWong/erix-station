// `CoachSwitch` 的单测（feat-261130-17，工单 §8 的八条钉字面 + 一条失败面）。
//
// 两件装配口径：
//   · **api 用 `vi.mock`**（保留 `normalizeCoach` / `toDisplayText` 真的：`importOriginal` 展开后只替换
//     三个网络函数）——「以响应体为准」这类判据必须钉在**调用与响应**上，不能靠 fetch 打桩。
//   · **事件不用 `emitted()`**（issue #496 的环境地板：它靠 Vue devtools hook，`NODE_ENV=production`
//     下恒空），改用父级回调 + 宿主 DOM 复述（见 `mountHost`）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import CoachSwitch from './CoachSwitch.vue';
import { getSessionCoach, postSessionCoachCheck, putSessionCoach, type CoachDTO } from '../api';
import { i18n, setLocale } from '../i18n';

vi.mock('../api', async (importOriginal) => {
  const real = await importOriginal<typeof import('../api')>();
  return { ...real, getSessionCoach: vi.fn(), putSessionCoach: vi.fn(), postSessionCoachCheck: vi.fn() };
});

const getCalls = vi.mocked(getSessionCoach);
const putCalls = vi.mocked(putSessionCoach);
const checkCalls = vi.mocked(postSessionCoachCheck);

/** 一个「关着、从没开过」的 DTO（后端没有 coach 行时就是这个形状，§8）。 */
function coachOf(over: Partial<CoachDTO> = {}): CoachDTO {
  return {
    enabled: false,
    interval_ms: 1_200_000,
    state: 'off',
    nudge_count: 0,
    checked_at: null,
    ticked_at: null,
    nudged_at: null,
    next_check_at: null,
    last_verdict: null,
    last_advice: null,
    last_error: null,
    disabled_reason: null,
    ...over,
  };
}

function isoIn(ms: number): string {
  return new Date(Date.now() + ms).toISOString();
}

/** armed（已武装）+ 下次检查在 12 分钟后（§10.1 那一格的原文）。 */
function armedOf(over: Partial<CoachDTO> = {}): CoachDTO {
  return coachOf({
    enabled: true,
    state: 'waiting',
    next_check_at: isoIn(12 * 60_000),
    ticked_at: isoIn(-20_000),
    ...over,
  });
}

function mountSwitch(props: Record<string, unknown> = {}) {
  return mount(CoachSwitch, {
    props: { sessionId: 's1', coach: coachOf(), ...props },
    global: { plugins: [i18n] },
  });
}

/**
 * 事件复述宿主（#496）：把 `update` 收到的那份响应体**渲染进宿主 DOM**，
 * 断言读渲染出来的文本，不读 spy 的内部状态。
 */
function mountHost(props: Record<string, unknown> = {}) {
  const last = ref('none');
  const Host = defineComponent({
    setup: () => () => h('div', [
      h(CoachSwitch, {
        sessionId: 's1',
        coach: coachOf(),
        ...props,
        onUpdate: (coach: CoachDTO) => { last.value = String(coach.enabled); },
      }),
      // 复述位：把回调收到的东西**渲染出来**，断言读 DOM，不读 spy 内部状态（#496）。
      h('span', { 'data-test': 'host-update' }, last.value),
    ]),
  });
  return { wrapper: mount(Host, { global: { plugins: [i18n] } }), last };
}

beforeEach(() => {
  setLocale('zh-CN');
  getCalls.mockReset().mockResolvedValue({ coach: coachOf() });
  putCalls.mockReset().mockResolvedValue({ coach: coachOf() });
  checkCalls.mockReset().mockResolvedValue({ coach: coachOf() });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('CoachSwitch（顶栏 pill + 面板）', () => {
  it('① 关态：渲染「教练 关」，且**不**渲染倒计时那一半（§10.1：off 只有左半）', () => {
    const w = mountSwitch();
    expect(w.text()).toContain('教练 关');
    expect(w.find('[data-test="coach-countdown"]').exists()).toBe(false);
    // 没点右半就没有面板：关着时一个浮层字节都不该在 DOM 里
    expect(w.find('[data-test="coach-panel"]').exists()).toBe(false);
  });

  it('② state=waiting + next_check_at=+12m ⇒ 文案含「12m」，整句是「教练 · 12m 后」', () => {
    const w = mountSwitch({ coach: armedOf() });
    const right = w.find('[data-test="coach-countdown"]');
    expect(right.exists()).toBe(true);
    expect(right.text()).toContain('12m');
    // 完整口径同时能读出来（颜色与位置都不是唯一语义通道）
    expect(w.find('[data-test="coach-switch"]').attributes('title')).toBe('教练 · 12m 后');
    expect(w.find('[data-test="coach-countdown"]').attributes('title')).toBe('教练 · 12m 后');
  });

  it('③ state=due ⇒「即将检查」；state=checking ⇒「判定中」', () => {
    const due = mountSwitch({ coach: armedOf({ state: 'due' }) });
    expect(due.text()).toContain('即将检查');
    const checking = mountSwitch({ coach: armedOf({ state: 'checking' }) });
    expect(checking.text()).toContain('判定中');
  });

  it('④ 自动关（done）：pill 说「已完成」，开关仍可点 = 一键重开（PUT enabled:true）', async () => {
    putCalls.mockResolvedValue({ coach: armedOf() });
    const w = mountSwitch({ coach: coachOf({ state: 'done', disabled_reason: 'done' }) });
    expect(w.text()).toContain('已完成');
    const sw = w.find('[data-test="coach-switch"]');
    expect(sw.attributes('disabled')).toBeUndefined();
    await sw.trigger('click');
    await flushPromises();
    expect(putCalls).toHaveBeenCalledTimes(1);
    expect(putCalls).toHaveBeenCalledWith('s1', { enabled: true });
  });

  it('⑤ 面板四格都在（coach-state / coach-advice / coach-interval / coach-check），状态格带判定与当日次数', async () => {
    const coach = armedOf({
      checked_at: isoIn(-20 * 60_000),
      last_verdict: 'continue',
      last_advice: '先把失败的测试跑绿，再回去改那个返回值。',
      nudge_count: 3,
    });
    getCalls.mockResolvedValue({ coach });
    const w = mountSwitch({ coach });
    await w.find('[data-test="coach-countdown"]').trigger('click');
    await flushPromises();
    for (const key of ['coach-state', 'coach-advice', 'coach-interval', 'coach-check']) {
      expect(w.find(`[data-test="${key}"]`).exists(), key).toBe(true);
    }
    const state = w.find('[data-test="coach-state"]').text();
    expect(state).toContain('已武装');
    expect(state).toContain('还有活'); // `coach.state.continue`
    expect(state).toContain('今天 3 次');
    expect(w.find('[data-test="coach-advice"]').text()).toContain('先把失败的测试跑绿');
    // 四档间隔的字面（§10.2）
    expect(w.findAll('[data-test="coach-interval-option"]').map((b) => b.text()))
      .toEqual(['10m', '20m', '30m', '1h']);
  });

  it('⑤b 没有 last_advice ⇒ 建议那一格整行不出（不是画一个空行）', async () => {
    const coach = armedOf({ checked_at: isoIn(-60_000), last_verdict: 'done', last_advice: null });
    getCalls.mockResolvedValue({ coach });
    const w = mountSwitch({ coach });
    await w.find('[data-test="coach-countdown"]').trigger('click');
    await flushPromises();
    expect(w.find('[data-test="coach-advice"]').exists()).toBe(false);
  });

  it('⑥ 点左半 ⇒ 调 putSessionCoach，且**以响应体为准**（响应 enabled:false ⇒ pill 变关，不是乐观更新）', async () => {
    putCalls.mockResolvedValue({ coach: coachOf({ disabled_reason: 'user_off' }) });
    const { wrapper: w } = mountHost({ coach: armedOf() });
    expect(w.text()).toContain('12m'); // 点之前是 armed
    await w.find('[data-test="coach-switch"]').trigger('click');
    await flushPromises();
    expect(putCalls).toHaveBeenCalledTimes(1);
    expect(putCalls).toHaveBeenCalledWith('s1', { enabled: false });
    expect(w.text()).toContain('教练 关'); // 界面说的是响应里那个 enabled:false
    expect(w.find('[data-test="host-update"]').text()).toBe('false'); // 交回 store 的也是同一份
  });

  it('⑦ 关着时「现在检查一次」禁用（面板里关掉教练 ⇒ 那颗按钮当场哑掉，状态格换成「没在跑（已关）· 原因」）', async () => {
    const coach = armedOf();
    getCalls.mockResolvedValue({ coach });
    putCalls.mockResolvedValue({ coach: coachOf({ disabled_reason: 'user_off' }) });
    const w = mountSwitch({ coach });
    await w.find('[data-test="coach-countdown"]').trigger('click');
    await flushPromises();
    expect(w.find('[data-test="coach-check"]').attributes('disabled')).toBeUndefined();
    await w.find('[data-test="coach-panel-switch"]').trigger('click');
    await flushPromises();
    expect(w.find('[data-test="coach-check"]').attributes('disabled')).toBeDefined();
    expect(w.find('[data-test="coach-state"]').text()).toContain('没在跑（已关）· 你关掉了');
    // 关着不显示倒计时（§10.2 最后一条）：状态格里没有「下次」也没有分钟数
    expect(w.find('[data-test="coach-state"]').text()).not.toMatch(/下次|[0-9]+m/);
  });

  it('⑧ 面板打开期间每 15s 拉一次、关掉即停（这一档轮询不许泄漏成常驻定时器）', async () => {
    vi.useFakeTimers();
    const coach = armedOf();
    getCalls.mockResolvedValue({ coach });
    const w = mountSwitch({ coach });
    expect(getCalls).toHaveBeenCalledTimes(0); // 没开面板就不打这一档
    await w.find('[data-test="coach-countdown"]').trigger('click');
    await vi.advanceTimersByTimeAsync(0);
    expect(getCalls).toHaveBeenCalledTimes(1); // 打开面板即拉一次（§10.2）
    await vi.advanceTimersByTimeAsync(15_000);
    expect(getCalls).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(getCalls).toHaveBeenCalledTimes(4);
    await w.find('[data-test="coach-countdown"]').trigger('click'); // 关掉面板
    await vi.advanceTimersByTimeAsync(90_000);
    expect(getCalls).toHaveBeenCalledTimes(4); // 之后一拍都不许再打
  });

  it('⑨ PUT 失败（coach_busy / 网络）⇒ 面板一行错误 + 原状态原样留着（开关不许画成已开）', async () => {
    const coach = armedOf();
    getCalls.mockResolvedValue({ coach }); // 面板打开那一次拉的也是「还 armed」（否则测不到失败那一步改了什么）
    putCalls.mockRejectedValue(new Error('coach busy'));
    const w = mountSwitch({ coach: armedOf() });
    await w.find('[data-test="coach-countdown"]').trigger('click');
    await flushPromises();
    await w.find('[data-test="coach-panel-switch"]').trigger('click');
    await flushPromises();
    expect(w.find('[data-test="coach-error"]').text()).toContain('coach busy');
    expect(w.text()).toContain('12m'); // 还是 armed：失败那次没有改动任何状态
    expect(w.find('[data-test="coach-switch"]').attributes('aria-checked')).toBe('true');
  });
});
