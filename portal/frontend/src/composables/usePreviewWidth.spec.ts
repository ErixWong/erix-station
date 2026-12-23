// usePreviewWidth 单测（issue #1246）：
//   ① 纯函数：钳制边界（320/960/回退默认）、持久化读（缺失/非法/存储异常回退）写（钳制落盘/异常静默）；
//   ② composable 交互：onMounted 读回、pointer 拖拽实时改宽、双击复位、键盘 ←/→ ±16 微调并钳制。
// **方向与侧栏相反**：面板在右、把手在面板左缘，鼠标向左拖（clientX 减小）面板变宽；
// 键盘 ArrowLeft（向左）变宽 +16、ArrowRight（向右）变窄 -16。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { defineComponent } from 'vue';
import {
  clampPreviewWidth,
  loadPreviewWidth,
  savePreviewWidth,
  usePreviewWidth,
  PREVIEW_DEFAULT,
  PREVIEW_MAX,
  PREVIEW_MIN,
  PREVIEW_STEP,
  PREVIEW_STORAGE_KEY,
} from './usePreviewWidth';
import { setLocale } from '../i18n';

// ---- jsdom 指针事件补齐：setPointerCapture 等不存在，打桩为可断言的 spy ----
let captureSpy: ReturnType<typeof vi.fn>;
let releaseSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  localStorage.clear();
  // 与 WorkbenchView 把手一致：每例固定 zh-CN，保证 aria 文案稳定。
  setLocale('zh-CN');
  captureSpy = vi.fn();
  releaseSpy = vi.fn();
  Element.prototype.setPointerCapture = captureSpy as (pointerId: number) => void;
  Element.prototype.releasePointerCapture = releaseSpy as (pointerId: number) => void;
  Element.prototype.hasPointerCapture = vi.fn(() => true) as (pointerId: number) => boolean;
});

/** jsdom 无 PointerEvent 且 VTU trigger 对 getter-only 属性赋值会抛错：用 MouseEvent 改名派发 + defineProperty 补 pointerId。 */
function firePointer(el: Element, type: string, init: PointerEventInit = {}) {
  const ev = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button: init.button ?? 0,
    clientX: init.clientX ?? 0,
  });
  Object.defineProperty(ev, 'pointerId', { value: init.pointerId ?? 0 });
  el.dispatchEvent(ev);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('clampPreviewWidth · 钳制边界', () => {
  it('界内值保留（含 320/960 端点），浮点取整', () => {
    expect(clampPreviewWidth(320)).toBe(320);
    expect(clampPreviewWidth(960)).toBe(960);
    expect(clampPreviewWidth(640)).toBe(640);
    expect(clampPreviewWidth(640.6)).toBe(641);
  });

  it('越界值钳到端点', () => {
    expect(clampPreviewWidth(0)).toBe(PREVIEW_MIN);
    expect(clampPreviewWidth(319)).toBe(PREVIEW_MIN);
    expect(clampPreviewWidth(961)).toBe(PREVIEW_MAX);
    expect(clampPreviewWidth(99999)).toBe(PREVIEW_MAX);
  });

  it('非法输入（NaN / Infinity / null / undefined / 非数）回退默认 672', () => {
    expect(clampPreviewWidth(Number('abc'))).toBe(PREVIEW_DEFAULT);
    expect(clampPreviewWidth(Number.NaN)).toBe(PREVIEW_DEFAULT);
    expect(clampPreviewWidth(Infinity)).toBe(PREVIEW_DEFAULT);
    expect(clampPreviewWidth(-Infinity)).toBe(PREVIEW_DEFAULT);
    expect(clampPreviewWidth(null)).toBe(PREVIEW_DEFAULT);
    expect(clampPreviewWidth(undefined)).toBe(PREVIEW_DEFAULT);
  });
});

describe('loadPreviewWidth · 持久化读回退', () => {
  it('缺失 key 回退默认', () => {
    expect(loadPreviewWidth()).toBe(PREVIEW_DEFAULT);
  });

  it('合法值读回；越界值钳制；非法字符串/空串回退默认', () => {
    localStorage.setItem(PREVIEW_STORAGE_KEY, '500');
    expect(loadPreviewWidth()).toBe(500);
    localStorage.setItem(PREVIEW_STORAGE_KEY, '9999');
    expect(loadPreviewWidth()).toBe(PREVIEW_MAX);
    localStorage.setItem(PREVIEW_STORAGE_KEY, 'abc');
    expect(loadPreviewWidth()).toBe(PREVIEW_DEFAULT);
    localStorage.setItem(PREVIEW_STORAGE_KEY, '');
    expect(loadPreviewWidth()).toBe(PREVIEW_DEFAULT);
  });

  it('纯空白字符串按缺失处理，回退默认 672（而非被钳到下限 320）', () => {
    localStorage.setItem(PREVIEW_STORAGE_KEY, '   ');
    expect(loadPreviewWidth()).toBe(PREVIEW_DEFAULT);
  });

  it('存储抛异常（隐私模式等）回退默认，不抛出', () => {
    const broken = { getItem: () => { throw new Error('denied'); } };
    expect(loadPreviewWidth(broken)).toBe(PREVIEW_DEFAULT);
  });
});

describe('savePreviewWidth · 持久化写入', () => {
  it('写入钳制后的字符串值', () => {
    savePreviewWidth(500);
    expect(localStorage.getItem(PREVIEW_STORAGE_KEY)).toBe('500');
    savePreviewWidth(9999);
    expect(localStorage.getItem(PREVIEW_STORAGE_KEY)).toBe(String(PREVIEW_MAX));
    savePreviewWidth(Number.NaN);
    expect(localStorage.getItem(PREVIEW_STORAGE_KEY)).toBe(String(PREVIEW_DEFAULT));
  });

  it('存储抛异常时静默降级，不阻断交互', () => {
    const broken = { setItem: () => { throw new Error('denied'); } };
    expect(() => savePreviewWidth(500, broken)).not.toThrow();
  });
});

describe('localStorage 属性 getter 本身抛异常（隐私模式/被禁用）', () => {
  it('loadPreviewWidth() 回退默认、savePreviewWidth(500) 不抛', () => {
    // 旧写法默认参数 `= localStorage` 在函数体 try 之前求值，getter 抛异常会漏出；
    // 新写法将 localStorage 放进 try 内求值，因此两个调用都不应抛出。
    const original = Object.getOwnPropertyDescriptor(window, 'localStorage');
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() { throw new Error('denied'); },
    });
    try {
      expect(loadPreviewWidth()).toBe(PREVIEW_DEFAULT);
      expect(() => savePreviewWidth(500)).not.toThrow();
    } finally {
      if (original) Object.defineProperty(window, 'localStorage', original);
      else delete (window as unknown as { localStorage?: unknown }).localStorage;
    }
  });
});

/** 内联测试组件：复刻 WorkbenchView 把手语义（aria/事件绑定与视图一致），隔离验证 composable 交互。 */
const HandleStub = defineComponent({
  setup() {
    const p = usePreviewWidth();
    return { p, PREVIEW_MIN, PREVIEW_MAX };
  },
  template: `
    <div
      class="handle"
      :class="p.dragging.value ? 'bg-brand/60' : 'bg-black/10'"
      role="separator"
      aria-orientation="vertical"
      aria-label="调整预览面板宽度"
      :aria-valuenow="p.width.value"
      :aria-valuemin="PREVIEW_MIN"
      :aria-valuemax="PREVIEW_MAX"
      tabindex="0"
      @pointerdown="p.onHandlePointerDown"
      @dblclick="p.resetWidth"
      @keydown="p.onHandleKeydown"
    ></div>
  `,
});

describe('usePreviewWidth · composable 交互', () => {
  it('onMounted 从 localStorage 读回宽度；无值时默认 672', async () => {
    localStorage.setItem(PREVIEW_STORAGE_KEY, '555');
    const w1 = mount(HandleStub);
    await flushPromises();
    expect(w1.find('.handle').attributes('aria-valuenow')).toBe('555');
    w1.unmount();

    localStorage.clear();
    const w2 = mount(HandleStub);
    await flushPromises();
    expect(w2.find('.handle').attributes('aria-valuenow')).toBe(String(PREVIEW_DEFAULT));
  });

  it('pointer 拖拽（方向与侧栏相反）：向左拖 60px 变宽（672→732）；capture → move 仅内存 → up 落盘一次并 release', async () => {
    const wrapper = mount(HandleStub);
    await flushPromises();
    const el = wrapper.find('.handle').element;

    firePointer(el, 'pointerdown', { button: 0, clientX: 500, pointerId: 7 });
    await wrapper.vm.$nextTick();
    expect(captureSpy).toHaveBeenCalledWith(7);
    expect(wrapper.find('.handle').classes()).toContain('bg-brand/60'); // 拖拽中高亮

    // 向左拖 60px（clientX 500→440）：672 → 732（实时改宽，但 localStorage 不写——节流落盘）
    firePointer(el, 'pointermove', { clientX: 440 });
    await wrapper.vm.$nextTick();
    expect(wrapper.find('.handle').attributes('aria-valuenow')).toBe('732');
    expect(localStorage.getItem(PREVIEW_STORAGE_KEY)).toBeNull(); // 拖拽中不落盘

    // 向右拖变窄：clientX 500→560 ⇒ 672 + (500-560) = 612
    firePointer(el, 'pointermove', { clientX: 560 });
    await wrapper.vm.$nextTick();
    expect(wrapper.find('.handle').attributes('aria-valuenow')).toBe('612');
    expect(localStorage.getItem(PREVIEW_STORAGE_KEY)).toBeNull();

    // 拖过上限（大幅向左）：钳到 960（仍不落盘）
    firePointer(el, 'pointermove', { clientX: -10000 });
    await wrapper.vm.$nextTick();
    expect(wrapper.find('.handle').attributes('aria-valuenow')).toBe(String(PREVIEW_MAX));
    expect(localStorage.getItem(PREVIEW_STORAGE_KEY)).toBeNull();

    firePointer(el, 'pointerup', { pointerId: 7 });
    await wrapper.vm.$nextTick();
    expect(localStorage.getItem(PREVIEW_STORAGE_KEY)).toBe(String(PREVIEW_MAX)); // 松手按最终宽度写一次
    expect(releaseSpy).toHaveBeenCalledWith(7);
    expect(wrapper.find('.handle').classes()).toContain('bg-black/10'); // 结束恢复
  });

  it('pointercancel 收尾：拖拽中取消 ⇒ dragging 恢复、按当前最终宽度落盘、监听已移除（后续 move 不再改宽）', async () => {
    const wrapper = mount(HandleStub);
    await flushPromises();
    const el = wrapper.find('.handle').element;

    firePointer(el, 'pointerdown', { button: 0, clientX: 500, pointerId: 9 });
    await wrapper.vm.$nextTick();
    expect(wrapper.find('.handle').classes()).toContain('bg-brand/60');

    firePointer(el, 'pointermove', { clientX: 440 }); // 向左拖 60 ⇒ 672→732
    await wrapper.vm.$nextTick();
    expect(wrapper.find('.handle').attributes('aria-valuenow')).toBe('732');
    expect(localStorage.getItem(PREVIEW_STORAGE_KEY)).toBeNull(); // 拖拽中不落盘

    firePointer(el, 'pointercancel', { pointerId: 9 });
    await wrapper.vm.$nextTick();
    expect(wrapper.find('.handle').classes()).toContain('bg-black/10'); // dragging 恢复
    expect(localStorage.getItem(PREVIEW_STORAGE_KEY)).toBe('732'); // 按当前最终宽度落盘一次
    expect(releaseSpy).toHaveBeenCalledWith(9);

    // 监听已移除：之后继续 pointermove 不再改宽
    firePointer(el, 'pointermove', { clientX: 300 });
    await wrapper.vm.$nextTick();
    expect(wrapper.find('.handle').attributes('aria-valuenow')).toBe('732');
    expect(localStorage.getItem(PREVIEW_STORAGE_KEY)).toBe('732');
  });

  it('拖拽中途多次 pointermove 后 localStorage 未变，pointerup 后等于最终宽度', async () => {
    const wrapper = mount(HandleStub);
    await flushPromises();
    const el = wrapper.find('.handle').element;
    firePointer(el, 'pointerdown', { button: 0, clientX: 300, pointerId: 3 });
    const moves = [270, 240, 260, 220, 250]; // 来回多次向左移动
    for (const x of moves) {
      firePointer(el, 'pointermove', { clientX: x });
      await wrapper.vm.$nextTick();
      expect(localStorage.getItem(PREVIEW_STORAGE_KEY)).toBeNull();
    }
    // 672 + (300-250) = 722，内存实时生效
    expect(wrapper.find('.handle').attributes('aria-valuenow')).toBe('722');
    firePointer(el, 'pointerup', { pointerId: 3 });
    await wrapper.vm.$nextTick();
    expect(localStorage.getItem(PREVIEW_STORAGE_KEY)).toBe('722'); // 仅最终值落盘
  });

  it('pointerdown 非主键（button=2）不进入拖拽', async () => {
    const wrapper = mount(HandleStub);
    await flushPromises();
    firePointer(wrapper.find('.handle').element, 'pointerdown', { button: 2, clientX: 500, pointerId: 1 });
    await wrapper.vm.$nextTick();
    expect(captureSpy).not.toHaveBeenCalled();
    expect(wrapper.find('.handle').classes()).toContain('bg-black/10');
  });

  it('双击把手恢复默认 672 并持久化', async () => {
    localStorage.setItem(PREVIEW_STORAGE_KEY, '900');
    const wrapper = mount(HandleStub);
    await flushPromises();
    await wrapper.find('.handle').trigger('dblclick');
    expect(wrapper.find('.handle').attributes('aria-valuenow')).toBe(String(PREVIEW_DEFAULT));
    expect(localStorage.getItem(PREVIEW_STORAGE_KEY)).toBe(String(PREVIEW_DEFAULT));
  });

  it('键盘 ←/→ 以 16px 步长微调并即时落盘：←变宽 / →变窄（与侧栏相反），键盘路径不受拖拽节流影响', async () => {
    const wrapper = mount(HandleStub);
    await flushPromises();
    const handle = wrapper.find('.handle');

    // ArrowLeft 向左 ⇒ 变宽 +16
    await handle.trigger('keydown', { key: 'ArrowLeft' });
    expect(handle.attributes('aria-valuenow')).toBe(String(PREVIEW_DEFAULT + PREVIEW_STEP));
    // ArrowRight 向右 ⇒ 变窄 -16（两次 ⇒ 相对默认 -16）
    await handle.trigger('keydown', { key: 'ArrowRight' });
    await handle.trigger('keydown', { key: 'ArrowRight' });
    expect(handle.attributes('aria-valuenow')).toBe(String(PREVIEW_DEFAULT - PREVIEW_STEP));

    // 连续 ← 到上限：钳在 960
    for (let i = 0; i < 40; i++) await handle.trigger('keydown', { key: 'ArrowLeft' });
    expect(handle.attributes('aria-valuenow')).toBe(String(PREVIEW_MAX));
    // 连续 → 到下限：钳在 320
    for (let i = 0; i < 60; i++) await handle.trigger('keydown', { key: 'ArrowRight' });
    expect(handle.attributes('aria-valuenow')).toBe(String(PREVIEW_MIN));
    expect(localStorage.getItem(PREVIEW_STORAGE_KEY)).toBe(String(PREVIEW_MIN));
  });
});
