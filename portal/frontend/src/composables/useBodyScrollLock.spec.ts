// 共享滚动锁单测（#1044 F4 复审）：重点是**引用计数**语义——多个浮层同时开时不许互相踩。
// 复审反例（真实可达）：预览面板窄屏先锁 ⇒ 会话选择器存到的"原值"已是 hidden ⇒
// 视口变宽面板解锁把 body 还原成空 ⇒ 选择器关闭再把 hidden 还原回去 ⇒ **锁泄漏，body 永久 hidden**。
import { afterEach, describe, expect, it } from 'vitest';
import { defineComponent, h, nextTick } from 'vue';
import { mount } from '@vue/test-utils';
import {
  __resetBodyScrollLockForTest, acquireBodyScrollLock, scrollLockState, useBodyScrollLock,
} from './useBodyScrollLock';

afterEach(() => { __resetBodyScrollLockForTest(); });

describe('useBodyScrollLock（#1044 F4 复审）', () => {
  it('第一个持有者锁住并记住原值；最后一个释放才还原', () => {
    document.body.style.overflow = 'auto';
    const release1 = acquireBodyScrollLock();
    expect(document.body.style.overflow).toBe('hidden');
    const release2 = acquireBodyScrollLock();
    expect(scrollLockState.value.holders).toBe(2);

    release1(); // 还有持有者 ⇒ 不许解锁
    expect(document.body.style.overflow).toBe('hidden');
    expect(scrollLockState.value.holders).toBe(1);

    release2(); // 最后一个 ⇒ 还原成**最初**的值
    expect(document.body.style.overflow).toBe('auto');
    expect(scrollLockState.value.holders).toBe(0);
  });

  it('复审反例：面板先锁、Picker 后锁，面板先释放后 body 仍锁着（不泄漏、不提前解）', () => {
    document.body.style.overflow = '';
    const releasePanel = acquireBodyScrollLock(); // 面板（窄屏）
    const releasePicker = acquireBodyScrollLock(); // 会话选择器
    expect(document.body.style.overflow).toBe('hidden');

    releasePanel(); // 面板解锁（如视口变宽）
    expect(document.body.style.overflow).toBe('hidden'); // Picker 还开着 ⇒ 必须仍锁

    releasePicker(); // Picker 关闭 ⇒ 还原最初值
    expect(document.body.style.overflow).toBe('');
  });

  it('释放是幂等的：重复调用不会把计数减成负数、也不会二次还原', () => {
    document.body.style.overflow = 'auto';
    const release = acquireBodyScrollLock();
    release();
    release();
    release();
    expect(scrollLockState.value.holders).toBe(0);
    expect(document.body.style.overflow).toBe('auto');
  });

  it('组件卸载时自动释放（useBodyScrollLock）', async () => {
    document.body.style.overflow = '';
    const C = defineComponent({ setup() { useBodyScrollLock(); return () => h('div'); } });
    const w = mount(C);
    await nextTick();
    expect(document.body.style.overflow).toBe('hidden');
    w.unmount();
    expect(document.body.style.overflow).toBe('');
    expect(scrollLockState.value.holders).toBe(0);
  });

  it('测试复位钩子把计数与 body 一起复位（防止用例间串味）', () => {
    document.body.style.overflow = 'hidden';
    acquireBodyScrollLock();
    __resetBodyScrollLockForTest();
    expect(scrollLockState.value.holders).toBe(0);
    expect(document.body.style.overflow).toBe('');
  });
});
