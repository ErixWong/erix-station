// 视口宽窄判定（issue #1044 F4）：面板在宽屏是**并列的 region**、窄屏是**模态 sheet**，
// 两种语义不能共用一套属性——窄屏有全屏遮罩却声明非模态时，键盘 Tab 与读屏会游走到被遮住的内容。
//
// 为什么用 `matchMedia` 而不是纯 Tailwind 类：类只改样式，改不了 `role` / `aria-modal` /
// 是否锁背景滚动 / 是否做焦点约束——那四件是行为，必须由 JS 知道当前档位。
//
// **jsdom 没有 `matchMedia` 实现** ⇒ 缺失时降级为 `true`（按宽屏、非模态处理）：
// 降级方向必须与「不做额外约束」一致，否则测试环境里会凭空锁住 body 滚动。
// 要测窄屏行为就在 spec 里 `vi.stubGlobal('matchMedia', ...)`。
import { onUnmounted, ref, type Ref } from 'vue';

/** 宽屏门槛：与组件里 `lg:` 断点（1024px）保持一致，改一处必须改另一处。 */
export const WIDE_QUERY = '(min-width: 1024px)';

/**
 * 当前视口是否宽屏（≥1024px）。响应 `change` 事件；组件卸载时移除监听。
 * 无 `matchMedia`（jsdom）⇒ 恒为 `true`。
 */
export function useIsWide(query: string = WIDE_QUERY): Ref<boolean> {
  const isWide = ref(true);
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return isWide;
  const mql = window.matchMedia(query);
  isWide.value = mql.matches;
  const onChange = (e: MediaQueryListEvent) => { isWide.value = e.matches; };
  mql.addEventListener('change', onChange);
  onUnmounted(() => mql.removeEventListener('change', onChange));
  return isWide;
}
