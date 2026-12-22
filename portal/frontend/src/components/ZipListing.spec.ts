// ZipListing 单测（issue #795 zip 列目录 + issue #1213 分页切片三：客户端分页）。
// jszip 桩化（jsdom 里不真读 zip 文件）；取字节走 useFileBytes 的 fetch 桩（不碰真实后端）。
// 事件/状态一律走 DOM 观测（仓库红线：不取 wrapper.emitted()）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import ZipListing from './ZipListing.vue';
import { i18n, setLocale } from '../i18n';

/**
 * jszip 桩：`JSZip.loadAsync()` 返回的实例只需 `forEach`（组件唯一的用法）。
 * 条目内容由每个用例写进 `zipStub.entries`，mock 工厂里不引任何外部变量。
 */
const { zipStub } = vi.hoisted(() => {
  const zipStub = {
    entries: [] as Array<{ name: string; dir: boolean; size: number; date: Date | null }>,
  };
  return { zipStub };
});

vi.mock('jszip', () => ({
  default: {
    loadAsync: vi.fn(async () => ({
      forEach(cb: (path: string, file: unknown) => void) {
        for (const entry of zipStub.entries) {
          cb(entry.name, {
            name: entry.name,
            dir: entry.dir,
            date: entry.date,
            _data: { uncompressedSize: entry.size },
          });
        }
      },
    })),
  },
}));

/** 造一份 n 个条目的压缩包目录（名字 e01…en 便于断言顺序）。 */
function buildEntries(n: number) {
  return Array.from({ length: n }, (_, i) => {
    const idx = String(i + 1).padStart(2, '0');
    const name = i === 0 ? 'adir' : `e${idx}.txt`;
    return { name, dir: i === 0, size: 100 + i, date: new Date('2026-01-02T03:04:05.000Z') };
  });
}

const tick = async () => {
  await flushPromises();
  await flushPromises();
  await flushPromises();
};

function mountZip() {
  return mount(ZipListing, {
    props: { cwd: '~/projects/a', path: 'pack/site.zip' },
    global: { plugins: [i18n] },
  });
}

const rows = (wrapper: ReturnType<typeof mountZip>) =>
  wrapper.findAll('[data-test="zip-entry-row"]').map((r) => r.find('td').text());

beforeEach(() => {
  localStorage.clear();
  setLocale('zh-CN');
  vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 })));
});

afterEach(() => {
  vi.unstubAllGlobals();
  zipStub.entries = [];
});

describe('ZipListing · issue #1213 客户端分页', () => {
  it('默认每页 10 条：第 1 页 10 条、第 2 页只剩剩余 2 条；切 page_size 回第 1 页', async () => {
    zipStub.entries = buildEntries(12);
    const wrapper = mountZip();
    await tick();

    // 默认每页 10 条 ⇒ 12 条分成 2 页。
    expect(wrapper.get('[data-test="zip-pagination"]').text()).toContain('共 12 条');
    expect(wrapper.get('[data-test="zip-pagination"]').text()).toContain('第 1 / 2 页');
    expect(rows(wrapper)).toHaveLength(10);
    expect(rows(wrapper)[0]).toBe('adir/'); // 目录带尾斜杠
    expect(rows(wrapper)).not.toContain('e11.txt');

    await wrapper.get('[data-test="pagination-page-2"]').trigger('click');
    await flushPromises();
    expect(rows(wrapper)).toEqual(['e11.txt', 'e12.txt']); // 只是剩余条目
    expect(wrapper.get('[data-test="zip-pagination"]').text()).toContain('第 2 / 2 页');

    // 切每页条数 ⇒ 页码归 1，且 12 条全部装下（只剩一页）。
    await wrapper.get('[data-test="pagination-size"]').setValue('20');
    await flushPromises();
    expect(rows(wrapper)).toHaveLength(12);
    expect(wrapper.get('[data-test="zip-pagination"]').text()).toContain('第 1 / 1 页');
    expect(wrapper.find('[data-test="pagination-page-2"]').exists()).toBe(false);
  });

  it('条目 ≤ 10 时只有 1 页（无第 2 页按钮，下一页禁用）', async () => {
    zipStub.entries = buildEntries(5);
    const wrapper = mountZip();
    await tick();

    expect(wrapper.get('[data-test="zip-pagination"]').text()).toContain('第 1 / 1 页');
    expect(rows(wrapper)).toHaveLength(5); // 全部显示在同一页
    expect(wrapper.find('[data-test="pagination-page-2"]').exists()).toBe(false);
    expect((wrapper.get('[data-test="pagination-next"]').element as HTMLButtonElement).disabled).toBe(true);
    expect((wrapper.get('[data-test="pagination-prev"]').element as HTMLButtonElement).disabled).toBe(true);
  });

  it('空压缩包：显示空态文案，不渲染表格与页码条', async () => {
    zipStub.entries = [];
    const wrapper = mountZip();
    await tick();

    expect(wrapper.find('[data-test="zip-entry-row"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="zip-pagination"]').exists()).toBe(false);
    expect(wrapper.text()).toContain('空压缩包');
  });
});
