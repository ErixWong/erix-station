// 背景滚动锁（issue #1044 F4 复审）：**引用计数**的共享锁。
//
// 为什么不能各自 save/restore：多个浮层会同时开（预览面板窄屏 sheet + 会话选择器）。
// 各自存「进之前的值」时，后进的那个存到的已经是 `hidden`：
//   · 面板先锁 ⇒ Picker 存到 'hidden'
//   · 视口变宽 ⇒ 面板解锁，把 body 还原成 ''（Picker 还开着，锁没了）
//   · Picker 关 ⇒ 它把存到的 'hidden' 还原回去 ⇒ **锁泄漏，body 永久 hidden**
// 计数锁把「谁想要锁」和「body 实际是什么」分开：只要还有持有者，body 就保持 hidden；
// 全部释放时才还原**最初**那个值。
//
// 计数放在模块级（不是组件级）：同页多个浮层必须看到同一个计数。
import { onUnmounted, ref } from 'vue';

/** 当前持有锁的数量（模块级单例）。 */
let holders = 0;
/** 第一次上锁前 body 的原始 overflow；null = 当前没锁。 */
let restoreTo: string | null = null;

/** 让测试能读到状态（不要在生产代码里依赖它）。 */
export const scrollLockState = ref({ holders: 0, locked: false });

function sync() {
  scrollLockState.value = { holders, locked: restoreTo !== null };
}

/** 申请锁；返回释放函数（幂等——重复调用只释放一次）。 */
export function acquireBodyScrollLock(): () => void {
  holders += 1;
  if (restoreTo === null) {
    restoreTo = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
  }
  sync();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holders = Math.max(0, holders - 1);
    if (holders === 0 && restoreTo !== null) {
      document.body.style.overflow = restoreTo;
      restoreTo = null;
    }
    sync();
  };
}

/** 组件内用法：在需要时调用一次，卸载时自动释放。 */
export function useBodyScrollLock(): () => void {
  const release = acquireBodyScrollLock();
  onUnmounted(release);
  return release;
}

/** 仅测试用：把模块级计数复位（生产路径不该调用）。 */
export function __resetBodyScrollLockForTest(): void {
  holders = 0;
  restoreTo = null;
  document.body.style.overflow = '';
  sync();
}
