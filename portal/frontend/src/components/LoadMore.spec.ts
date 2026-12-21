// LoadMore 单测（issue #1213 第一片）：本组件只做「加载更多」按钮本身。
// 判据：hasMore=false 不渲染；loading ⇒ 禁用且点击不 emit；hasMore=true 点击 emit loadMore；
// data-test 等属性透传到按钮上（既有页面按 data-test 找按钮的判据靠这个）。
//
// ⚠ 事件**不用** test-utils 的 `emitted()`（仓库红线，issue #496：它靠 Vue devtools hook，
// `NODE_ENV=production` 下恒空 ⇒ 假红）。改用「父级回调」观测：`onLoadMore` 作为 props 传进来。
import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import LoadMore from './LoadMore.vue';

describe('LoadMore（通用加载更多按钮）', () => {
  it('hasMore=false ⇒ 什么都不渲染（不占位、不触发回调）', () => {
    const onLoadMore = vi.fn();
    const wrapper = mount(LoadMore, {
      props: { hasMore: false, loading: false, label: '加载更多', onLoadMore },
    });
    expect(wrapper.find('button').exists()).toBe(false);
    expect(wrapper.text()).toBe('');
    expect(onLoadMore).not.toHaveBeenCalled();
  });

  it('hasMore=true：渲染 label；点击触发一次 loadMore 回调', async () => {
    const onLoadMore = vi.fn();
    const wrapper = mount(LoadMore, {
      props: { hasMore: true, loading: false, label: '加载更多', onLoadMore },
    });
    const btn = wrapper.get('button');
    expect(btn.text()).toBe('加载更多');
    expect(btn.attributes('disabled')).toBeUndefined();

    await btn.trigger('click');
    expect(onLoadMore).toHaveBeenCalledTimes(1);
  });

  it('loading=true ⇒ 按钮禁用，点击不触发回调（连点不重复发同一游标）', async () => {
    const onLoadMore = vi.fn();
    const wrapper = mount(LoadMore, {
      props: { hasMore: true, loading: true, label: '加载更多', onLoadMore },
    });
    const btn = wrapper.get('button');
    expect(btn.attributes('disabled')).toBeDefined();
    await btn.trigger('click');
    expect(onLoadMore).not.toHaveBeenCalled();
    // 加载完（loading 回 false）⇒ 再点就该生效（反向护栏：别把按钮永久焊死）
    await wrapper.setProps({ loading: false });
    await wrapper.get('button').trigger('click');
    expect(onLoadMore).toHaveBeenCalledTimes(1);
  });

  it('disabled=true ⇒ 同样禁用且点击不触发回调', async () => {
    const onLoadMore = vi.fn();
    const wrapper = mount(LoadMore, {
      props: { hasMore: true, loading: false, disabled: true, label: '加载更多', onLoadMore },
    });
    const btn = wrapper.get('button');
    expect(btn.attributes('disabled')).toBeDefined();
    await btn.trigger('click');
    expect(onLoadMore).not.toHaveBeenCalled();
  });

  it('data-test 等属性透传到按钮上（既有页面的判据原样可用）', async () => {
    const onLoadMore = vi.fn();
    const wrapper = mount(LoadMore, {
      props: { hasMore: true, loading: false, label: '加载更多', onLoadMore },
      attrs: { 'data-test': 'users-load-more', class: 'extra' },
    });
    const btn = wrapper.get('[data-test="users-load-more"]');
    expect(btn.element.tagName).toBe('BUTTON');
    expect(btn.classes()).toContain('extra');
    await btn.trigger('click');
    expect(onLoadMore).toHaveBeenCalledTimes(1);
  });

  it('label 由调用方给（i18n 只在调用方）：换文案即换按钮文字', () => {
    const wrapper = mount(LoadMore, {
      props: { hasMore: true, loading: false, label: 'Load more' },
    });
    expect(wrapper.get('button').text()).toBe('Load more');
  });
});
