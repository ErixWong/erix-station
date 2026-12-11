// useViewport（issue #1044 F4）：面板按视口分档决定语义（宽=并列 region，窄=模态 sheet），
// 分档信号来自 useIsWide()。钉的是这个 composable 的契约本身——组件级测试（FilePreviewPanel.spec
// 的 stubViewport）只验证「档位如何落到 role/aria-modal/滚动锁」，这里验证「档位如何算出来」：
//   ① 命中 min-width:1024px ⇒ true；不命中 ⇒ false；
//   ② matchMedia 缺失（jsdom）⇒ 降级 true（与「不做额外约束」同向，避免测试环境凭空锁滚动）；
//   ③ change 事件 ⇒ ref 跟着变；
//   ④ 组件卸载 ⇒ 移除监听（不泄漏）。
// 用一个小宿主组件挂载来走完整生命周期（onUnmounted 需组件上下文）。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, type Ref } from 'vue';
import { mount } from '@vue/test-utils';
import { useIsWide, WIDE_QUERY } from './useViewport';

interface MqlStub {
  matches: boolean;
  media: string;
  addEventListener: ReturnType<typeof vi.fn>;
  removeEventListener: ReturnType<typeof vi.fn>;
  /** 测试侧手动派发 change（模拟视口跨越断点）。 */
  emit: (matches: boolean) => void;
}

/** 造一个可编程的 MediaQueryList 桩；记下 onChange，emit 时回放。 */
function makeMql(initial: boolean, media: string): MqlStub {
  let onChange: ((e: { matches: boolean }) => void) | null = null;
  const stub: MqlStub = {
    matches: initial,
    media,
    addEventListener: vi.fn((_type: string, cb: (e: { matches: boolean }) => void) => { onChange = cb; }),
    removeEventListener: vi.fn(),
    emit(matches: boolean) {
      stub.matches = matches;
      onChange?.({ matches });
    },
  };
  return stub;
}

/** 挂一个把 ref 暴露出来的宿主组件，返回 ref 与 wrapper（卸载用 wrapper）。 */
function mountWithComposable(query?: string) {
  let captured: Ref<boolean> | null = null;
  const Host = defineComponent({
    setup() {
      captured = useIsWide(query);
      return () => h('div');
    },
  });
  const wrapper = mount(Host);
  return { refValue: captured as unknown as Ref<boolean>, wrapper };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('useIsWide（#1044 F4）', () => {
  it('matchMedia 缺失 ⇒ 降级 true（jsdom 无 matchMedia 时不做额外约束）', () => {
    // 显式让 window.matchMedia 不是函数：走 useViewport 的降级分支。
    vi.stubGlobal('matchMedia', undefined);
    const { refValue, wrapper } = mountWithComposable();
    expect(refValue.value).toBe(true);
    wrapper.unmount();
  });

  it('命中 (min-width:1024px) ⇒ true；不命中 ⇒ false', () => {
    const wide = makeMql(true, WIDE_QUERY);
    vi.stubGlobal('matchMedia', vi.fn(() => wide));
    const wideCase = mountWithComposable();
    expect(wideCase.refValue.value).toBe(true);
    wideCase.wrapper.unmount();

    const narrow = makeMql(false, WIDE_QUERY);
    vi.stubGlobal('matchMedia', vi.fn(() => narrow));
    const narrowCase = mountWithComposable();
    expect(narrowCase.refValue.value).toBe(false);
    narrowCase.wrapper.unmount();
  });

  it('默认查询串与组件里的 lg 断点同源（(min-width: 1024px)）', () => {
    const mql = makeMql(true, WIDE_QUERY);
    const mm = vi.fn(() => mql);
    vi.stubGlobal('matchMedia', mm);
    const { wrapper } = mountWithComposable(); // 不传 query ⇒ 用 WIDE_QUERY 默认
    expect(mm).toHaveBeenCalledWith('(min-width: 1024px)');
    wrapper.unmount();
  });

  it('视口跨越断点 ⇒ ref 跟着 change 事件更新', () => {
    const mql = makeMql(false, WIDE_QUERY);
    vi.stubGlobal('matchMedia', vi.fn(() => mql));
    const { refValue, wrapper } = mountWithComposable();
    expect(refValue.value).toBe(false);
    mql.emit(true); // 变宽
    expect(refValue.value).toBe(true);
    mql.emit(false); // 变窄
    expect(refValue.value).toBe(false);
    wrapper.unmount();
  });

  it('卸载 ⇒ 移除 change 监听（不泄漏）', () => {
    const mql = makeMql(true, WIDE_QUERY);
    vi.stubGlobal('matchMedia', vi.fn(() => mql));
    const { wrapper } = mountWithComposable();
    expect(mql.addEventListener).toHaveBeenCalledWith('change', expect.any(Function));
    wrapper.unmount();
    expect(mql.removeEventListener).toHaveBeenCalledWith('change', expect.any(Function));
  });

  it('自定义查询串透传给 matchMedia', () => {
    const mql = makeMql(true, '(min-width: 1200px)');
    const mm = vi.fn(() => mql);
    vi.stubGlobal('matchMedia', mm);
    const { wrapper } = mountWithComposable('(min-width: 1200px)');
    expect(mm).toHaveBeenCalledWith('(min-width: 1200px)');
    wrapper.unmount();
  });
});

// 顺带钉住常量导出本身（组件模板里写死的 lg: 断点若被改，这里会红，提醒两处必须同步）。
describe('WIDE_QUERY 常量（#1044 F4）', () => {
  it('门槛 = 1024px，与 Tailwind lg: 一致', () => {
    expect(WIDE_QUERY).toBe('(min-width: 1024px)');
  });
});
