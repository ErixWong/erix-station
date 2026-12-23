// 预览面板宽度拖拽调整（issue #1246）：右侧文件预览面板左缘把手，pointer 拖拽 + 键盘微调 + 双击复位。
// 与 useSidebarWidth 同风格：钳制/持久化抽成纯函数便于单测；composable 只负责交互编排与响应式状态。
// **方向与侧栏相反**：面板在右侧、把手在面板左缘，鼠标向左拖（clientX 减小）面板变宽。
import { computed, onMounted, ref } from 'vue';

export const PREVIEW_MIN = 320; // 钳制下限
export const PREVIEW_MAX = 960; // 钳制上限
export const PREVIEW_DEFAULT = 672; // 默认宽（= 旧 lg:w-[42rem]，保持现状），双击把手复位到此值
export const PREVIEW_STEP = 16; // 键盘 ←/→ 微调步长
export const PREVIEW_STORAGE_KEY = 'station.previewWidth';

/** 钳制到 [min, max]；非法输入（NaN / Infinity / 非数）回退默认。 */
export function clampPreviewWidth(value: number | null | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return PREVIEW_DEFAULT;
  return Math.min(PREVIEW_MAX, Math.max(PREVIEW_MIN, Math.round(value)));
}

/** 从 localStorage 读回宽度；缺失 / 纯空白 / 非法值 / 存储不可用（含属性 getter 抛异常）回退默认。 */
export function loadPreviewWidth(storage?: Pick<Storage, 'getItem'>): number {
  try {
    const raw = (storage ?? localStorage).getItem(PREVIEW_STORAGE_KEY);
    // 纯空白按缺失处理：否则 Number('   ')=0 会被钳到下限 320，而非默认 672。
    if (raw === null || raw.trim() === '') return PREVIEW_DEFAULT;
    return clampPreviewWidth(Number(raw));
  } catch {
    return PREVIEW_DEFAULT; // 隐私模式等存储不可用：静默回退默认
  }
}

/** 写入 localStorage（先钳制再落盘）；存储异常静默降级，不阻断交互。 */
export function savePreviewWidth(width: number, storage?: Pick<Storage, 'setItem'>): void {
  try {
    // localStorage 放进 try 内求值：属性 getter 本身抛异常（隐私模式等）也走 catch。
    (storage ?? localStorage).setItem(PREVIEW_STORAGE_KEY, String(clampPreviewWidth(width)));
  } catch { /* 存储不可用：本次会话内宽度仍生效，仅不持久化 */ }
}

export function usePreviewWidth() {
  const width = ref(PREVIEW_DEFAULT);
  const dragging = ref(false);

  // onMounted 读回持久化宽度（非法值在 loadPreviewWidth 内已回退默认）
  onMounted(() => { width.value = loadPreviewWidth(); });

  /** 统一改宽入口：钳制 + 持久化。 */
  function setWidth(w: number) {
    width.value = clampPreviewWidth(w);
    savePreviewWidth(width.value);
  }

  function resetWidth() {
    setWidth(PREVIEW_DEFAULT); // 双击把手恢复默认
  }

  // pointerdown → setPointerCapture → pointermove 实时改宽（仅内存）→ 收尾落盘并结束。
  // 收尾有三条触发路径：pointerup（正常松手）/ pointercancel（系统中断，如手势/弹窗抢占指针）/
  // lostpointercapture（捕获丢失）。releasePointerCapture 会再次触发 lostpointercapture，故用幂等
  // finish 收尾（ended 守卫保证只执行一次：dragging 复位、按最终宽度落盘一次、release、移除全部监听）。
  // 持久化节流：onMove 高频触发不写 localStorage，避免拖拽途中反复同步写；收尾按最终宽度写一次。
  // 把手是消息 section 与 FilePreviewPanel 之间的 flex 兄弟（≥lg），窄屏隐藏（面板为全屏 sheet）。
  // 方向与侧栏相反：面板在右、把手在面板左缘，鼠标向左拖（clientX 减小）⇒ 面板变宽，故用 startX - clientX。
  function onHandlePointerDown(e: PointerEvent) {
    const el = e.currentTarget as HTMLElement;
    if (e.button !== 0) return; // 只响应主键，避免误占中/右键
    e.preventDefault();
    el.setPointerCapture(e.pointerId);
    dragging.value = true;
    const startX = e.clientX;
    const startWidth = width.value;
    const onMove = (ev: PointerEvent) => {
      // 节流落盘：拖拽中只改内存宽度，localStorage 写推迟到收尾（按最终宽度写一次）
      width.value = clampPreviewWidth(startWidth + (startX - ev.clientX));
    };
    // 幂等收尾：pointerup / pointercancel / lostpointercapture 任一路径只执行一次
    // （releasePointerCapture 会再触发 lostpointercapture，ended 守卫避免重复落盘/移除监听）。
    let ended = false;
    const finish = (ev: PointerEvent) => {
      if (ended) return;
      ended = true;
      dragging.value = false;
      savePreviewWidth(width.value); // 收尾落盘：此时 width 已是钳制后的最终值
      if (el.hasPointerCapture(ev.pointerId)) el.releasePointerCapture(ev.pointerId);
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', finish);
      el.removeEventListener('pointercancel', finish);
      el.removeEventListener('lostpointercapture', finish);
    };
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', finish);
    el.addEventListener('pointercancel', finish);
    el.addEventListener('lostpointercapture', finish);
  }

  // 键盘 ←/→ ±PREVIEW_STEP 微调（无障碍：role=separator 的标准交互）。
  // 方向与侧栏相反：把手在面板左缘，←（向左）让面板变宽、→（向右）让面板变窄。
  function onHandleKeydown(e: KeyboardEvent) {
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      setWidth(width.value + PREVIEW_STEP); // 向左 ⇒ 变宽
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      setWidth(width.value - PREVIEW_STEP); // 向右 ⇒ 变窄
    }
  }

  // 宽度只作用于 ≥lg 桌面 inline 面板：<lg 窄屏预览是全屏 sheet，不受行内宽 / CSS 变量影响。
  // CSS 变量挂在 WorkbenchView 的 <main> 上，面板用 lg:w-[var(--preview-w,42rem)] 读取（保留 42rem 回退）。
  // 上下限配合消息区 lg:min-w-[24rem]：面板撞到 PREVIEW_MAX 后压缩到此，消息流仍留 ≥24rem。
  const mainStyle = computed(() => ({ '--preview-w': `${width.value}px` }));

  return {
    width,
    dragging,
    mainStyle,
    setWidth,
    resetWidth,
    onHandlePointerDown,
    onHandleKeydown,
  };
}
