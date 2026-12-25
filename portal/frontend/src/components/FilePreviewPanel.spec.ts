// FilePreviewPanel 单测（issue #84 P6 预览第一版）：三种渲染分支（Markdown 复用 markdown.ts /
// 文本 <pre> / 图片 <img>）、三态（加载中/失败含 413 超限/成功）、region 语义与 Esc 关闭、
// 请求参数（cwd/path 编码，路径牢笼由后端 portal/test/file-preview.test.js 覆盖）。
// 事件断言用父级 onClose 回调（script-setup 组件 emitted() 不记录，仓库先例亦不用）。
// 注意：需 NODE_ENV=development 运行（仓库既有约定：NODE_ENV=development npm install && npm test）。
// #795 追加：native-office / native-zip 通道的挂载选择与 failed 降级（四个渲染组件全部 vi.mock 桩化，
//   jsdom 没有 canvas/layout，真库渲染不在单测里跑）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { h, nextTick } from 'vue';
import FilePreviewPanel from './FilePreviewPanel.vue';
import { i18n, setLocale } from '../i18n';

// #795：四个前端渲染组件按契约桩化（真库在 jsdom 里跑不动：docx/xlsx/pptx 要 layout/canvas）。
// 模态框层只钉两件事：按扩展名挂到哪个组件、子组件 failed 后怎么降级；渲染保真度真机验。
// vi.hoisted：mock 工厂在静态 import 阶段就会被调用，那时本文件顶层 const 还在 TDZ，
// 所以桩的**定义**必须先在 hoisted 块里造好（h 只在渲染时取用，那时 import 已完成）。
const { stubComponent } = vi.hoisted(() => {
  function stubComponent(name: string) {
    return {
      name,
      props: { cwd: { type: String, required: true }, path: { type: String, required: true } },
      emits: ['failed'],
      setup() {
        return () => h('div', { 'data-stub': name }, `STUB:${name}`);
      },
    };
  }
  return { stubComponent };
});
vi.mock('./OfficeDocxPreview.vue', () => ({ default: stubComponent('OfficeDocxPreview') }));
vi.mock('./OfficeSheetPreview.vue', () => ({ default: stubComponent('OfficeSheetPreview') }));
vi.mock('./OfficePptxPreview.vue', () => ({ default: stubComponent('OfficePptxPreview') }));
vi.mock('./ZipListing.vue', () => ({ default: stubComponent('ZipListing') }));

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function okFile(kind: 'text' | 'image', data: string, name = 'note.txt') {
  return jsonResponse(200, { name, path: `sub/${name}`, kind, data });
}

/** 真实推进 macrotask（jsdom Response.json）后再冲刷微任务，并再等一轮渲染——
 *  #1030 A1 起 SourceCodeView 是 defineAsyncComponent（Prism 独立 chunk），
 *  文本分支要等这轮异步组件落定才会出现 <pre>。 */
const tick = async (ms = 30) => {
  await new Promise((r) => setTimeout(r, ms));
  await flushPromises();
  await nextTick();
  await flushPromises();
};

/** 只等渲染（不推进时钟）：点击切换态、换 props 之后用。 */
const settle = async () => {
  await nextTick();
  await flushPromises();
  await nextTick();
};

/** 轮询等到条件成立（异步组件 chunk 解析要真实时钟，微任务冲刷不够）。 */
async function waitFor(cond: () => boolean, timeout = 5000): Promise<void> {
  const start = Date.now();
  for (;;) {
    await nextTick();
    await flushPromises();
    if (cond()) return;
    if (Date.now() - start > timeout) throw new Error('waitFor 超时：异步组件未落定');
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** 面板正文（#1030 起文本走 SourceCodeView：<pre> 内每行一个正文 span + 一个行号 span，
 *  所以不能拿 <pre>.text() 断言——那会把行号也读进来）。 */
function bodyText(wrapper: ReturnType<typeof mountPanel>): string {
  return wrapper.findAll('.file-source-line-content')
    .map((el) => (el.element as HTMLElement).textContent ?? '')
    .join('\n');
}

function mountPanel(handlers: { onClose?: () => void } = {}) {
  return mount(FilePreviewPanel, {
    props: { cwd: '~/projects/demo', path: 'sub/note.txt', ...handlers },
    global: { plugins: [i18n] }, // issue #101 P2：装配真实 i18n 单例（组件内 useI18n()）
    attachTo: document.body, // 焦点断言需要真实挂载
  });
}

/** 最后一次 /api/file 请求的 URL（参数编码断言用）。 */
function lastFetchUrl() {
  return String(vi.mocked(fetch).mock.calls.at(-1)![0]);
}

beforeEach(() => {
  vi.unstubAllGlobals();
  // 每例重置语言为 zh-CN（既有中文断言逐字不变）。
  localStorage.clear();
  setLocale('zh-CN');
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
  document.body.style.overflow = '';
});

describe('FilePreviewPanel（issue #84 P6 文件预览）', () => {
  it('region 语义：role=region + 预览路径标签（无 aria-modal），打开焦点进面板容器、关闭归还触发按钮', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okFile('text', 'hi')));
    // 触发按钮先聚焦（#1041：关闭后焦点要回到它）
    const trigger = document.createElement('button');
    document.body.appendChild(trigger);
    trigger.focus();
    const wrapper = mountPanel();
    await tick();
    const panel = wrapper.find('[role="region"]');
    expect(panel.exists()).toBe(true);
    // #1041：inline 面板不是模态——新契约**没有** aria-modal（删断言而非放宽）
    expect(panel.attributes('aria-modal')).toBeUndefined();
    expect(panel.attributes('aria-label')).toBe('预览 sub/note.txt');
    expect(document.activeElement).toBe(panel.element);
    // 头部信息（文件名 + 相对路径）
    expect(wrapper.text()).toContain('note.txt');
    expect(wrapper.text()).toContain('sub/note.txt');
    // 不锁滚动：打开期间 body.style.overflow 逐字未动（不是「锁了又还原」）
    expect(document.body.style.overflow).toBe('');
    wrapper.unmount();
    expect(document.activeElement).toBe(trigger); // 关闭归还触发按钮
    expect(document.body.style.overflow).toBe(''); // 打开→关闭后仍逐字不变
    trigger.remove();
  });

  it('请求参数：GET /api/file?cwd=&path=（URL 编码），一次且仅一次', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okFile('text', 'hi')));
    const wrapper = mountPanel();
    await tick();
    expect(lastFetchUrl()).toMatch(/^\/api\/file\?cwd=/);
    const u = new URL(lastFetchUrl(), 'http://localhost');
    expect(u.searchParams.get('cwd')).toBe('~/projects/demo');
    expect(u.searchParams.get('path')).toBe('sub/note.txt');
    expect(vi.mocked(fetch).mock.calls.length).toBe(1);
    wrapper.unmount();
  });

  it('文本分支：非 .md → 逐行渲染，行号 + 代码正文逐字不变（#1030 A1）', async () => {
    // 新契约：非 Markdown 文本走 SourceCodeView——最外层仍是 <pre>，但逐行拆分：
    //   每行一个 span.file-source-line[data-line-number=<1-based>]，行号是独立 aria-hidden span，
    //   正文在 span.file-source-line-content（.ts 会经 Prism 高亮，但 textContent 逐字 == 原行）。
    // src 刻意取缩进无、单空格、无尾空的行，令 text() 去首尾空白对其为恒等，join 后逐字还原。
    const src = 'const a = 1;\nconst b = 2;\nconsole.log(a + b);';
    vi.stubGlobal('fetch', vi.fn(async () => okFile('text', src, 'index.ts')));
    const wrapper = mount(FilePreviewPanel, {
      props: { cwd: '~/projects/demo', path: 'src/index.ts', onClose: () => {} },
      global: { plugins: [i18n] }, // issue #101 P2
      attachTo: document.body,
    });
    await tick();
    // SourceCodeView 是异步组件（Prism 独立 chunk）⇒ 等它落定
    await waitFor(() => wrapper.find('pre').exists());
    // 最外层仍是 <pre>
    expect(wrapper.find('pre').exists()).toBe(true);
    // 代码正文逐字不变：所有正文 span 的 text 用 \n 连起来 === 原 src
    const contents = wrapper.findAll('.file-source-line-content');
    expect(contents.map((w) => w.text()).join('\n')).toBe(src);
    // 行号存在且正确：数量 === 行数，第一个 data-line-number === '1'
    const numbered = wrapper.findAll('[data-line-number]');
    expect(numbered.length).toBe(src.split('\n').length);
    expect(numbered[0].attributes('data-line-number')).toBe('1');
    expect(wrapper.find('img').exists()).toBe(false);
    expect(wrapper.find('.md').exists()).toBe(false); // 非 Markdown 不走渲染器
    wrapper.unmount();
  });

  it('CSV/TSV 分支：kind=text 且 .csv → 走 DelimitedTable 表格（非 <pre>、非 .md）（#1030 A2）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okFile('text', 'name,qty\napple,3', 'sales.csv')));
    const wrapper = mount(FilePreviewPanel, {
      props: { cwd: '~/projects/demo', path: 'data/sales.csv', onClose: () => {} },
      global: { plugins: [i18n] },
      attachTo: document.body,
    });
    await tick();
    expect(wrapper.find('table').exists()).toBe(true);
    expect(wrapper.findAll('th').map((t) => t.text())).toEqual(['name', 'qty']);
    expect(wrapper.find('pre').exists()).toBe(false); // 表格分支不走源码视图
    expect(wrapper.find('.md').exists()).toBe(false);
    wrapper.unmount();
  });

  it('Markdown 分支：.md/.markdown → 复用 lib/markdown.ts 渲染（v-html 出标题标签）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okFile('text', '# 标题\n\n正文 **粗体**', 'README.md')));
    const wrapper = mount(FilePreviewPanel, {
      props: { cwd: '~/projects/demo', path: 'README.md', onClose: () => {} },
      global: { plugins: [i18n] }, // issue #101 P2
      attachTo: document.body,
    });
    await tick();
    expect(wrapper.find('pre').exists()).toBe(false);
    const md = wrapper.find('.md');
    expect(md.exists()).toBe(true);
    expect(md.html()).toContain('<h1>标题</h1>');
    expect(md.html()).toContain('<strong>粗体</strong>');
    wrapper.unmount();
  });

  it('Markdown 源码切换：默认 preview 渲染；点切换→源码视图（逐行+行号、无 .md）；再点回 preview（#1030 A3）', async () => {
    const mdSrc = '# 标题\n\n正文 **粗体**';
    vi.stubGlobal('fetch', vi.fn(async () => okFile('text', mdSrc, 'README.md')));
    const wrapper = mount(FilePreviewPanel, {
      props: { cwd: '~/projects/demo', path: 'README.md', onClose: () => {} },
      global: { plugins: [i18n] },
      attachTo: document.body,
    });
    await tick();
    // 默认 preview：有 .md 渲染、无 <pre>
    expect(wrapper.find('.md').exists()).toBe(true);
    expect(wrapper.find('pre').exists()).toBe(false);
    const toggle = wrapper.find('[aria-pressed]');
    expect(toggle.exists()).toBe(true);
    expect(toggle.attributes('aria-pressed')).toBe('false');
    // #1033 评审：切换按钮用**稳定名** + aria-pressed 表达状态。
    // 动作式文案会让屏幕阅读器在源码态读出「预览，已按下」，与真实状态相反。
    expect(toggle.text()).toBe('源码');
    // 切到源码：markdown 未注册 prism 语言⇒自然退纯文本，但仍是逐行 + 行号的 SourceCodeView
    await toggle.trigger('click');
    await settle();
    await waitFor(() => wrapper.find('pre').exists());
    expect(wrapper.find('.md').exists()).toBe(false);
    expect(wrapper.find('pre').exists()).toBe(true);
    const numbered = wrapper.findAll('[data-line-number]');
    expect(numbered.length).toBe(mdSrc.split('\n').length);
    expect(wrapper.findAll('.file-source-line-content').map((w) => w.text()).join('\n')).toBe(mdSrc);
    // 源码态下按钮名仍是「源码」，靠 aria-pressed 表达状态（不许换成「预览」）
    expect(wrapper.find('[aria-pressed]').text()).toBe('源码');
    expect(wrapper.find('[aria-pressed]').attributes('aria-pressed')).toBe('true');
    // 再点回 preview
    await wrapper.find('[aria-pressed]').trigger('click');
    await settle();
    expect(wrapper.find('pre').exists()).toBe(false);
    expect(wrapper.find('.md').exists()).toBe(true);
    wrapper.unmount();
  });

  it('Markdown 源码态：换文件（props.path 变）复位回 preview（#1030 A3）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okFile('text', '# 标题\n\n正文', 'README.md')));
    const wrapper = mount(FilePreviewPanel, {
      props: { cwd: '~/projects/demo', path: 'README.md', onClose: () => {} },
      global: { plugins: [i18n] },
      attachTo: document.body,
    });
    await tick();
    await wrapper.find('[aria-pressed]').trigger('click'); // 进源码态
    await settle();
    await waitFor(() => wrapper.find('pre').exists());
    expect(wrapper.find('pre').exists()).toBe(true);
    // 换到另一个 .md：模式复位到 preview（preview.data 不重新拉取，不影响复位断言）
    await wrapper.setProps({ path: 'docs/OTHER.md' });
    await settle();
    expect(wrapper.find('pre').exists()).toBe(false);
    expect(wrapper.find('.md').exists()).toBe(true);
    expect(wrapper.find('[aria-pressed]').attributes('aria-pressed')).toBe('false');
    wrapper.unmount();
  });

  it('切换按钮只对 .md 出现：.txt 无源码切换按钮（#1030 A3）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okFile('text', 'hello', 'note.txt')));
    const wrapper = mountPanel();
    await tick();
    expect(wrapper.find('[aria-pressed]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('头区右侧操作区靠右：非 Markdown 预览的下载/关闭也在 ml-auto 容器里（#1030 回归护栏）', async () => {
    // 回归现场：把 ml-auto 从下载链接移到「源码/预览」切换按钮上之后，非 md 预览（图片/PDF/
    // office/zip/纯文本）里没有任何元素有 ml-auto ⇒ 下载与关闭全挤在左边。jsdom 不算布局，
    // 只能钉「下载链接的父容器带 ml-auto」这个机械事实；真机视觉另由截图验。
    vi.stubGlobal('fetch', vi.fn(async () => okFile('image', 'data:image/png;base64,QUJD', 'logo.png')));
    const wrapper = mount(FilePreviewPanel, {
      props: { cwd: '~/projects/demo', path: 'img/logo.png', onClose: () => {} },
      global: { plugins: [i18n] },
      attachTo: document.body,
    });
    await tick();
    const dl = wrapper.findAll('a').find((a) => a.attributes('download'));
    expect(dl).toBeTruthy();
    expect(dl!.element.parentElement?.className ?? '').toContain('ml-auto');
    expect(wrapper.find('[aria-pressed]').exists()).toBe(false); // 非 md 无源码切换按钮
    wrapper.unmount();
  });

  it('图片分支：kind=image → <img> 直出 data URL', async () => {
    const dataUrl = 'data:image/png;base64,QUJD';
    vi.stubGlobal('fetch', vi.fn(async () => okFile('image', dataUrl, 'logo.png')));
    const wrapper = mount(FilePreviewPanel, {
      props: { cwd: '~/projects/demo', path: 'logo.png', onClose: () => {} },
      global: { plugins: [i18n] }, // issue #101 P2
      attachTo: document.body,
    });
    await tick();
    const img = wrapper.find('img');
    expect(img.exists()).toBe(true);
    expect(img.attributes('src')).toBe(dataUrl);
    expect(img.attributes('alt')).toBe('logo.png');
    wrapper.unmount();
  });

  it('加载中 → 成功：先显式加载态，请求完成后切换为内容（三态其一）', async () => {
    let resolveFetch: ((r: Response) => void) | undefined;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((r) => { resolveFetch = r; })));
    const wrapper = mountPanel();
    await flushPromises();
    expect(wrapper.text()).toContain('加载中…'); // 悬挂期显式加载态
    resolveFetch!(okFile('text', 'done'));
    await tick();
    expect(wrapper.text()).toContain('done');
    expect(wrapper.text()).not.toContain('加载中…');
    wrapper.unmount();
  });

  it('失败态：413 超限 / 415 二进制等错误 message 直显（role=alert），无内容区', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      jsonResponse(413, { error: { code: 'file_too_large', message: '文件超过预览上限（2MB）' } })));
    const wrapper = mountPanel();
    await tick();
    const alert = wrapper.find('[role="alert"]');
    expect(alert.exists()).toBe(true);
    expect(alert.text()).toContain('文件超过预览上限（2MB）');
    expect(wrapper.find('pre').exists()).toBe(false);
    expect(wrapper.find('img').exists()).toBe(false);
    wrapper.unmount();

    vi.stubGlobal('fetch', vi.fn(async () =>
      jsonResponse(415, { error: { code: 'unsupported_file_type', message: '二进制文件不支持预览' } })));
    const w2 = mountPanel();
    await tick();
    expect(w2.find('[role="alert"]').text()).toContain('二进制文件不支持预览');
    w2.unmount();
  });

  it('Esc 关闭（emit close 由父级 onClose 承接），遮罩点击同语义', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okFile('text', 'hi')));
    const onClose = vi.fn();
    const wrapper = mountPanel({ onClose });
    await tick();
    await wrapper.find('[role="region"]').trigger('keydown', { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    // 遮罩类名带 max-lg: 前缀（桌面不渲染遮罩）：CSS 选择器里的 `:` 与 `/` 都要转义
    await wrapper.find('.max-lg\\:bg-black\\/40').trigger('click');
    expect(onClose).toHaveBeenCalledTimes(2);
    wrapper.unmount();
  });
});

describe('FilePreviewPanel 四通道分流（#366 P0/P1/P2）', () => {
  /** 任意 path 的弹窗（通道由 previewRoute 纯函数定，表已在 previewRoute.spec 钉死）。 */
  function mountAt(path: string, handlers: { onClose?: () => void } = {}) {
    return mount(FilePreviewPanel, {
      props: { cwd: '~/projects/demo', path, ...handlers },
      global: { plugins: [i18n] },
      attachTo: document.body,
    });
  }

  it('PDF → <object> 指 stream 通道，零 JSON 请求', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okFile('text', 'x')));
    const wrapper = mountAt('specs/design.pdf');
    await tick();
    const obj = wrapper.find('object[type="application/pdf"]');
    expect(obj.exists()).toBe(true);
    expect(obj.attributes('data')).toContain('mode=stream');
    expect(obj.attributes('data')).toContain('specs%2Fdesign.pdf');
    expect(vi.mocked(fetch).mock.calls.length).toBe(0); // 原生元素自加载，前端不发 JSON
    wrapper.unmount();
  });

  it('mp4 → <video controls>；mp3 → <audio controls>；均指 stream', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okFile('text', 'x')));
    const w1 = mountAt('media/clip.mp4');
    await tick();
    const video = w1.find('video');
    expect(video.exists()).toBe(true);
    expect(video.attributes('src')).toContain('mode=stream');
    expect(video.attributes('controls')).toBeDefined();
    w1.unmount();
    const w2 = mountAt('media/song.mp3');
    await tick();
    expect(w2.find('audio[controls]').exists()).toBe(true);
    expect(vi.mocked(fetch).mock.calls.length).toBe(0);
    w2.unmount();
  });

  // #795：office/zip 改前端渲染（服务端签票与可用性探针通道已下线），
  // 换成下面这组：挂载选择（按扩展名）+ failed 降级（提示 + 下载）+ doc 归 other。
  it('docx → OfficeDocxPreview；弹窗自身零请求（字节由组件自己经 useFileBytes 取）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okFile('text', 'x')));
    const wrapper = mountAt('docs/report.docx');
    await tick();
    expect(wrapper.find('[data-stub="OfficeDocxPreview"]').exists()).toBe(true);
    expect(wrapper.text()).toContain('STUB:OfficeDocxPreview');
    expect(wrapper.find('iframe').exists()).toBe(false);
    expect(vi.mocked(fetch).mock.calls.length).toBe(0); // 不签票、不探针、不发 JSON
    wrapper.unmount();
  });

  it('xlsx / xls → OfficeSheetPreview；pptx → OfficePptxPreview；zip → ZipListing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okFile('text', 'x')));
    const cases = [
      ['docs/a.xlsx', 'OfficeSheetPreview'],
      ['docs/a.xls', 'OfficeSheetPreview'],
      ['docs/deck.pptx', 'OfficePptxPreview'],
      ['pack/site.zip', 'ZipListing'],
    ] as const;
    for (const [path, stubName] of cases) {
      const wrapper = mountAt(path);
      await tick();
      expect(wrapper.find(`[data-stub="${stubName}"]`).exists()).toBe(true);
      expect(wrapper.find('iframe').exists()).toBe(false);
      wrapper.unmount();
    }
    expect(vi.mocked(fetch).mock.calls.length).toBe(0);
  });

  it('doc → other 文案（不支持预览 + 下载），不挂渲染组件、零请求', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okFile('text', 'x')));
    const wrapper = mountAt('docs/legacy.doc');
    await tick();
    expect(wrapper.text()).toContain('该格式不支持在线预览');
    expect(wrapper.find('[data-stub="OfficeDocxPreview"]').exists()).toBe(false);
    expect(wrapper.find('a[href*="mode=download"]').attributes('href')).toContain('mode=download');
    expect(vi.mocked(fetch).mock.calls.length).toBe(0);
    wrapper.unmount();
  });

  it('子组件 failed(too_large) ⇒ 20MB 文案 + 下载链接，渲染组件让位', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okFile('text', 'x')));
    const wrapper = mountAt('docs/huge.pptx');
    await tick();
    wrapper.findComponent({ name: 'OfficePptxPreview' }).vm.$emit('failed', 'too_large');
    await flushPromises();
    const alert = wrapper.find('[role="alert"]');
    expect(alert.text()).toContain('文件超过 20MB，不在此渲染，请下载后查看');
    expect(alert.find('a[href*="mode=download"]').attributes('href')).toContain('mode=download');
    expect(wrapper.find('[data-stub="OfficePptxPreview"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('子组件 failed(render_failed) ⇒ 「无法在此渲染」文案（zip 走同一条降级）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okFile('text', 'x')));
    const wrapper = mountAt('pack/broken.zip');
    await tick();
    wrapper.findComponent({ name: 'ZipListing' }).vm.$emit('failed', 'render_failed');
    await flushPromises();
    expect(wrapper.find('[role="alert"]').text()).toContain('该文件无法在此渲染，请下载后查看');
    expect(wrapper.find('a[href*="mode=download"]').exists()).toBe(true);
    wrapper.unmount();
  });

  // #1269：四个 Office/ZIP 组件改异步挂载后新增的两条（不动上面任何既有断言）。
  // 用 vi.resetModules + vi.doMock 造一个可控的 chunk（pending / reject-then-resolve），
  // 再动态 import 一份全新的 panel——不依赖顶部那份对四个组件的永久桩，也**不改**上面的断言。
  it('异步挂载（#1269）：chunk 未决时显示加载态（不留白），落定后出内容', async () => {
    vi.resetModules();
    let release: (m: { default: unknown }) => void = () => {};
    vi.doMock('./OfficePptxPreview.vue', () =>
      new Promise<{ default: unknown }>((resolve) => { release = (m) => resolve(m); }));
    try {
      vi.stubGlobal('fetch', vi.fn(async () => okFile('text', 'x')));
      const { default: AsyncPanel } = await import('./FilePreviewPanel.vue');
      const wrapper = mount(AsyncPanel, {
        props: { cwd: '~/projects/demo', path: 'docs/deck.pptx' },
        global: { plugins: [i18n] },
        attachTo: document.body,
      });
      // 面板自身 loading 收掉（office 分支挂载）后、chunk 仍悬着的窗口：显示加载态，不留白。
      await tick();
      expect(wrapper.find('[data-testid="preview-async-loading"]').exists()).toBe(true);
      expect(wrapper.text()).toContain('加载中…');
      expect(wrapper.find('[data-stub="OfficePptxPreview"]').exists()).toBe(false);
      // 放行 chunk ⇒ 内容出现，加载占位让位。
      release({ default: stubComponent('OfficePptxPreview') });
      await waitFor(() => wrapper.find('[data-stub="OfficePptxPreview"]').exists());
      expect(wrapper.find('[data-testid="preview-async-loading"]').exists()).toBe(false);
      wrapper.unmount();
    } finally {
      vi.doUnmock('./OfficePptxPreview.vue');
      vi.resetModules();
    }
  });

  it('异步挂载（#1269）：chunk 加载失败出可见出口（提示+重新加载+下载），点按钮真的 location.reload()', async () => {
    vi.resetModules();
    vi.doMock('./OfficePptxPreview.vue', () => Promise.reject(new Error('chunk load failed')));
    const origLocation = window.location;
    try {
      // jsdom 的 location.reload 会抛 Not-implemented(navigation)；换成可断言的 spy，且点击不能被吞成恒真。
      const reload = vi.fn();
      Object.defineProperty(window, 'location', {
        configurable: true, writable: true, value: { ...window.location, reload },
      });
      vi.stubGlobal('fetch', vi.fn(async () => okFile('text', 'x')));
      const { default: AsyncPanel } = await import('./FilePreviewPanel.vue');
      const wrapper = mount(AsyncPanel, {
        props: { cwd: '~/projects/demo', path: 'docs/deck.pptx' },
        global: { plugins: [i18n] },
        attachTo: document.body,
      });
      await tick();
      // 失败出口：提示文案 + 重新加载按钮 + 下载链接同时在场，渲染组件不在场（不留白）。
      const err = wrapper.find('[data-testid="preview-chunk-error"]');
      expect(err.exists()).toBe(true);
      expect(err.text()).toContain('预览组件加载失败，请重新加载页面或下载后查看');
      expect(err.find('a[href*="mode=download"]').exists()).toBe(true);
      expect(wrapper.find('[data-stub="OfficePptxPreview"]').exists()).toBe(false);
      // 点「重新加载页面」⇒ 真的触发 location.reload()（浏览器缓存失败模块，原地 import 是假重试）。
      const reloadBtn = wrapper.get('[data-testid="preview-chunk-reload"]');
      expect(reloadBtn.text()).toContain('重新加载页面');
      expect(reload).not.toHaveBeenCalled();
      await reloadBtn.trigger('click');
      expect(reload).toHaveBeenCalledTimes(1);
      wrapper.unmount();
    } finally {
      vi.doUnmock('./OfficePptxPreview.vue');
      vi.resetModules();
      Object.defineProperty(window, 'location', {
        configurable: true, writable: true, value: origLocation,
      });
    }
  });

  it('other：清单外零请求，直接给「不支持预览 + 下载」', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okFile('text', 'x')));
    const wrapper = mountAt('data/blob.parquet');
    await tick();
    expect(vi.mocked(fetch).mock.calls.length).toBe(0); // 不猜格式，探针都不发
    expect(wrapper.text()).toContain('该格式不支持在线预览');
    expect(wrapper.find('a[href*="mode=download"]').attributes('href')).toContain('mode=download');
    wrapper.unmount();
  });

  it('native-json 失败态（415）：错误文案 + 下载链接同时在场（P0 死路页出口）', async () => {
    // 415 只能来自 native-json 通道的后端嗅探：扩展名在文本桶但内容实为二进制（.tsv 命中 TEXT 清单）。
    vi.stubGlobal('fetch', vi.fn(async () =>
      jsonResponse(415, { error: { code: 'unsupported_file_type', message: '二进制文件不支持预览' } })));
    const wrapper = mountAt('data/table.tsv');
    await tick();
    const alert = wrapper.find('[role="alert"]');
    expect(alert.text()).toContain('二进制文件不支持预览');
    expect(alert.find('a[href*="mode=download"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it('头部下载链接常驻：所有通道都能下载（含成功态）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okFile('text', 'hello')));
    const wrapper = mountAt('a/b/note.txt');
    await tick();
    const head = wrapper.find('.flex.items-center a[href*="mode=download"]');
    expect(head.exists()).toBe(true);
    expect(head.attributes('href')).toContain(`path=${encodeURIComponent('a/b/note.txt')}`);
    wrapper.unmount();
  });

});

// ── #1041：预览从居中 modal 改成右侧面板（桌面 inline / 移动全屏 sheet）────────────────
// jsdom 不算布局（matchMedia 也没有实现），所以这里钉的是**契约**：语义属性 + 两档形态的类名
// 字面量。真实几何（消息流被压缩、面板满高、遮罩只在 <768px 出现）由真机截图验收。
describe('FilePreviewPanel 右侧面板形态（#1041）', () => {
  it('根容器是 region：role=region、无 aria-modal、aria-label 逐字为「预览 sub/note.txt」', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okFile('text', 'hi')));
    const wrapper = mountPanel();
    await tick();
    const region = wrapper.find('[role="region"]');
    expect(region.exists()).toBe(true);
    expect(region.attributes('aria-modal')).toBeUndefined();
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
    expect(region.attributes('aria-label')).toBe('预览 sub/note.txt');
    expect(region.attributes('id')).toBe('file-preview-panel');
    wrapper.unmount();
  });

  it('两档形态的类名都在（#1044 F1 抬到 lg 断点）：桌面 lg:w-[var(--preview-w,42rem)] 可被压缩 满高左边框；移动 max-lg:fixed max-lg:inset-0 max-lg:z-50；md: 前缀彻底消失', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okFile('text', 'hi')));
    const wrapper = mountPanel();
    await tick();
    // 外层容器（面板的父元素）：移动全屏固定层，桌面 lg:contents ⇒ 面板直接成 <main> 的 flex item
    // （根容器前有注释节点 ⇒ 组件是 fragment，wrapper.element 不可靠，用 region 的 parentElement 定位）
    const shell = wrapper.find('[role="region"]').element.parentElement as HTMLElement;
    const shellCls = shell.className;
    for (const cls of ['max-lg:fixed', 'max-lg:inset-0', 'max-lg:z-50', 'lg:contents']) {
      expect(shellCls).toContain(cls);
    }
    // 旧 md: 断点（=768px）已抬到 lg（=1024px）：768–1023 塞不下「侧栏 480 + 消息 24rem + 面板」
    for (const dead of ['max-md:fixed', 'max-md:inset-0', 'max-md:z-50', 'md:contents']) {
      expect(shellCls).not.toContain(dead);
    }
    const panelCls = (wrapper.find('[role="region"]').element as HTMLElement).className;
    for (const cls of ['lg:shrink', 'lg:w-[var(--preview-w,42rem)]', 'lg:h-full', 'lg:border-l', 'lg:border-black/10']) {
      expect(panelCls).toContain(cls);
    }
    for (const cls of ['max-lg:absolute', 'max-lg:inset-x-0', 'max-lg:bottom-0']) {
      expect(panelCls).toContain(cls);
    }
    // 面板上任何形态类都不再带 md: / max-md: 前缀（断点已整体抬到 lg）
    for (const dead of ['md:shrink', 'md:w-[var(--preview-w,42rem)]', 'md:h-full', 'md:border-l', 'max-md:absolute', 'max-md:inset-x-0', 'max-md:bottom-0']) {
      expect(panelCls).not.toContain(dead);
    }
    // 旧的居中定位必须彻底消失（inline 面板不再居中浮层）
    for (const dead of ['md:left-1/2', 'md:top-1/2', 'md:-translate-x-1/2', 'md:-translate-y-1/2', 'md:h-[80vh]', 'md:max-w-[92vw]']) {
      expect(panelCls).not.toContain(dead);
    }
    wrapper.unmount();
  });

  it('遮罩只在 max-lg 下存在：遮罩元素只带 max-lg: 前缀类，桌面 lg:hidden（无 md: 残留）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okFile('text', 'hi')));
    const wrapper = mountPanel();
    await tick();
    const shell = wrapper.find('[role="region"]').element.parentElement as HTMLElement;
    const overlay = shell.firstElementChild as HTMLElement;
    expect(overlay).toBeTruthy();
    const cls = overlay.className;
    for (const c of ['max-lg:absolute', 'max-lg:inset-0', 'max-lg:bg-black/40', 'lg:hidden']) {
      expect(cls).toContain(c);
    }
    // 无前缀的 absolute / bg-black/40 不许留：留着等于桌面无条件画一层遮罩
    expect(cls).not.toMatch(/(^|\s)absolute(\s|$)/);
    expect(cls).not.toMatch(/(^|\s)bg-black\/40(\s|$)/);
    // md: / max-md: 前缀已全部换成 lg: / max-lg:
    expect(cls).not.toContain('max-md:');
    expect(cls).not.toMatch(/(^|\s)md:/);
    wrapper.unmount();
  });

  it('打开到关闭全程不锁背景滚动（body.style.overflow 逐字不变）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okFile('text', 'hi')));
    document.body.style.overflow = 'auto'; // 父级原本设了什么，面板一个字都不许改
    const wrapper = mountPanel();
    await tick();
    expect(document.body.style.overflow).toBe('auto');
    wrapper.unmount();
    expect(document.body.style.overflow).toBe('auto');
  });
});

// #1044 F2/F4：评审抓出的两条真缺陷。F2 = 换目标必须重载；F4 = 窄屏是模态、宽屏是并列。
describe('FilePreviewPanel 换目标重载（#1044 F2）', () => {
  it('面板不卸载时换文件 ⇒ 真的再发一次 /api/file，且内容换成新文件', async () => {
    // 回归现场：旧实现只在 onMounted 拉一次；侧栏不再被面板盖住，用户能连着点两个文件，
    // 结果标题变成 B 而正文还是 A。判据必须是「第二次请求 + 正文是 B」，只看标题会漏。
    const fetchMock = vi.fn(async (url: string) =>
      String(url).includes('b.txt') ? okFile('text', 'BBB', 'b.txt') : okFile('text', 'AAA', 'a.txt'));
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = mount(FilePreviewPanel, {
      props: { cwd: '~/projects/demo', path: 'a.txt' },
      global: { plugins: [i18n] },
      attachTo: document.body,
    });
    await tick();
    expect(bodyText(wrapper)).toBe('AAA');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await wrapper.setProps({ path: 'b.txt' });
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1][0])).toContain('b.txt');
    expect(bodyText(wrapper)).toBe('BBB');
    wrapper.unmount();
  });

  it('换文件时清掉上一个文件的错误态（不许新文件一打开就顶着旧 413）', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse(413, { error: { code: 'file_too_large', message: '超过上限' } }))
      .mockResolvedValueOnce(okFile('text', 'ok', 'b.txt'));
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = mount(FilePreviewPanel, {
      props: { cwd: '~/projects/demo', path: 'a.txt' },
      global: { plugins: [i18n] },
      attachTo: document.body,
    });
    await tick();
    expect(wrapper.find('[role="alert"]').exists()).toBe(true);

    await wrapper.setProps({ path: 'b.txt' });
    await tick();
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(bodyText(wrapper)).toBe('ok');
    wrapper.unmount();
  });
});

describe('FilePreviewPanel 视口语义（#1044 F4）', () => {
  /** 桩 matchMedia：wide=true ⇒ 命中 (min-width: 1024px)。 */
  function stubViewport(wide: boolean) {
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: wide,
      media: q,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
  }

  it('宽屏：role=region、无 aria-modal、不锁背景滚动（并列面板，锁了就没法边看边聊）', async () => {
    stubViewport(true);
    vi.stubGlobal('fetch', vi.fn(async () => okFile('text', 'hi')));
    document.body.style.overflow = 'auto'; // 父级原本的值，必须原样保留
    const wrapper = mountPanel();
    await tick();
    const el = wrapper.find('[role="region"]');
    expect(el.exists()).toBe(true);
    expect(el.attributes('aria-modal')).toBeUndefined();
    expect(document.body.style.overflow).toBe('auto');
    wrapper.unmount();
    expect(document.body.style.overflow).toBe('auto');
  });

  it('窄屏：role=dialog + aria-modal=true，且真的锁背景滚动、关闭后还原', async () => {
    stubViewport(false);
    vi.stubGlobal('fetch', vi.fn(async () => okFile('text', 'hi')));
    document.body.style.overflow = 'auto';
    const wrapper = mountPanel();
    await tick();
    const el = wrapper.find('[role="dialog"]');
    expect(el.exists()).toBe(true);
    expect(el.attributes('aria-modal')).toBe('true');
    expect(wrapper.find('[role="region"]').exists()).toBe(false);
    expect(document.body.style.overflow).toBe('hidden');
    wrapper.unmount();
    expect(document.body.style.overflow).toBe('auto'); // 还原成父级原值，不是空串
  });

  it('窄屏：Tab 在面板内循环，不许游走到背景（焦点约束）', async () => {
    stubViewport(false);
    vi.stubGlobal('fetch', vi.fn(async () => okFile('text', 'hi')));
    const wrapper = mountPanel();
    await tick();
    const root = wrapper.find('[role="dialog"]');
    const buttons = root.findAll('button');
    expect(buttons.length).toBeGreaterThan(0);
    const last = buttons[buttons.length - 1].element as HTMLElement;
    last.focus();
    await root.trigger('keydown', { key: 'Tab' });
    // 末位再 Tab ⇒ 回到首位（面板内第一个可聚焦元素），而不是跑到 body 之外
    const first = root.findAll('a[href], button')[0].element as HTMLElement;
    expect(document.activeElement).toBe(first);
    wrapper.unmount();
  });

  it('宽屏：Tab 不受约束（并列面板，用户本来就该能 Tab 到旁边的对话）', async () => {
    stubViewport(true);
    vi.stubGlobal('fetch', vi.fn(async () => okFile('text', 'hi')));
    const wrapper = mountPanel();
    await tick();
    const root = wrapper.find('[role="region"]');
    const buttons = root.findAll('button');
    const last = buttons[buttons.length - 1].element as HTMLElement;
    last.focus();
    await root.trigger('keydown', { key: 'Tab' });
    expect(document.activeElement).toBe(last); // 未被拦截
    wrapper.unmount();
  });
});

// #1044 复审抓的两条：过期响应覆盖、原生媒体控件不在焦点循环里。
describe('FilePreviewPanel 复审补丁（#1044 二轮）', () => {
  it('过期响应不许覆盖：A 慢、B 快 ⇒ 先回 B 再回 A，正文必须停在 B', async () => {
    // 反例：没有请求序号时，A 的后到响应会把 preview 覆盖成 A（标题是 B、正文是 A）。
    let resolveA: ((r: Response) => void) | undefined;
    const fetchMock = vi.fn((url: string) => {
      if (String(url).includes('a.txt')) return new Promise<Response>((res) => { resolveA = res; });
      return Promise.resolve(okFile('text', 'BBB', 'b.txt'));
    });
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = mount(FilePreviewPanel, {
      props: { cwd: '~/projects/demo', path: 'a.txt' },
      global: { plugins: [i18n] },
      attachTo: document.body,
    });
    await flushPromises();
    await wrapper.setProps({ path: 'b.txt' }); // A 还悬着就切到 B
    await tick();
    expect(bodyText(wrapper)).toBe('BBB');

    resolveA!(okFile('text', 'AAA', 'a.txt')); // A 迟到的响应
    await tick();
    expect(bodyText(wrapper)).toBe('BBB'); // 不许被 A 覆盖
    expect(wrapper.find('[role="region"], [role="dialog"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it('窄屏焦点循环包含原生媒体控件：视频是末位可聚焦元素，从它 Tab 要回绕到首位', async () => {
    // 反例：选择器漏掉 video[controls] ⇒ 关闭按钮被当成末位 ⇒ 媒体控件永远 Tab 不到。
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: false, media: q, addEventListener: () => {}, removeEventListener: () => {},
    }));
    vi.stubGlobal('fetch', vi.fn(async () => new Response('x', { status: 200 })));
    const wrapper = mount(FilePreviewPanel, {
      props: { cwd: '~/projects/demo', path: 'clip.mp4' },
      global: { plugins: [i18n] },
      attachTo: document.body,
    });
    await tick();
    const root = wrapper.find('[role="dialog"]');
    expect(root.find('video').exists()).toBe(true);
    // jsdom 不能把 <video> 变成 activeElement，所以换个可判别的角度：
    // DOM 顺序是「头部按钮 → 正文视频」。**视频被算进可聚焦集合时**，关闭按钮就不是末位 ⇒
    // 从它按 Tab 不该回绕；**漏掉视频时**关闭按钮成了末位 ⇒ 会回绕到首个链接（下载）。
    // 于是「焦点是否仍停在关闭按钮上」就是这条修复的判据。
    const closeBtn = root.findAll('button').at(-1)!.element as HTMLElement;
    closeBtn.focus();
    expect(document.activeElement).toBe(closeBtn);
    await root.trigger('keydown', { key: 'Tab' });
    expect(document.activeElement).toBe(closeBtn); // 未回绕 ⇒ 视频确实被算作末位
    wrapper.unmount();
  });
});

describe('FilePreviewPanel 三轮复审：挂载请求的 loading 收尾（#1044）', () => {
  it('首次请求迟到返回时，不许把「后一次请求仍在加载」的转圈清掉', async () => {
    // 反例：onMounted 末尾无条件 loading=false。A 悬着 → 切到 B（B 也在飞）→ A 迟到返回
    // 被序号丢弃，但末尾那句仍执行 ⇒ 转圈消失、正文空白，看着像「空文件」。
    let resolveA: ((r: Response) => void) | undefined;
    let resolveB: ((r: Response) => void) | undefined;
    vi.stubGlobal('fetch', vi.fn((url: string) => new Promise<Response>((res) => {
      if (String(url).includes('a.txt')) resolveA = res; else resolveB = res;
    })));
    const wrapper = mount(FilePreviewPanel, {
      props: { cwd: '~/projects/demo', path: 'a.txt' },
      global: { plugins: [i18n] },
      attachTo: document.body,
    });
    await flushPromises();
    await wrapper.setProps({ path: 'b.txt' }); // B 也开始请求，仍在加载
    await flushPromises();

    resolveA!(okFile('text', 'AAA', 'a.txt')); // A 迟到
    await tick();
    // B 还没回 ⇒ 必须仍显示加载态，且不许出现 A 的内容
    expect(wrapper.text()).toContain('加载中');
    expect(wrapper.text()).not.toContain('AAA');

    resolveB!(okFile('text', 'BBB', 'b.txt'));
    await tick();
    expect(bodyText(wrapper)).toBe('BBB');
    expect(wrapper.text()).not.toContain('加载中');
    wrapper.unmount();
  });
});

describe('FilePreviewPanel 四轮复审：焦点归还落空（#1044）', () => {
  it('触发元素不可聚焦（等价于窄屏隐藏侧栏里的按钮）⇒ 焦点交给顶栏锚点，不掉到 body', async () => {
    // 反例：窄屏切会话时侧栏被 max-md:hidden，按钮仍 isConnected 但 focus() 被浏览器静默忽略，
    // 焦点落到 <body>。判据必须是「focus 真落地了吗」，不是算样式可见性（jsdom 无布局）。
    vi.stubGlobal('fetch', vi.fn(async () => okFile('text', 'hi')));
    const header = document.createElement('header');
    const headerBtn = document.createElement('button');
    header.appendChild(headerBtn);
    document.body.appendChild(header);
    // 打开前焦点在触发按钮上（可聚焦，正常路径）⇒ 面板把它记成 previousFocus
    const trigger = document.createElement('button');
    document.body.appendChild(trigger);
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    const wrapper = mount(FilePreviewPanel, {
      props: { cwd: '~/projects/demo', path: 'a.txt' },
      global: { plugins: [i18n] },
      attachTo: document.body,
    });
    await tick();
    // 模拟「浏览器静默忽略对隐藏元素的 focus」：调用不生效
    trigger.focus = () => {};
    wrapper.unmount();
    expect(document.activeElement).toBe(headerBtn);
  });

});

describe('FilePreviewPanel 终评 F1：跨通道切换时旧响应必须失效（#1044）', () => {
  it('JSON 预览切到非 JSON（PDF）时，旧请求迟到不许改标题', async () => {
    // 反例（终评 99% 置信度、给了复现步骤）：切到 b.pdf 后不会再调 loadJson，序号不变，
    // 旧响应回来仍被判「当前」⇒ 头部显示 📄 a.txt，正文却是 PDF。只判正文抓不到，必须判标题。
    let resolveA: ((r: Response) => void) | undefined;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((res) => { resolveA = res; })));
    const wrapper = mount(FilePreviewPanel, {
      props: { cwd: '~/projects/demo', path: 'a.txt' },
      global: { plugins: [i18n] },
      attachTo: document.body,
    });
    await flushPromises();
    await wrapper.setProps({ path: 'b.pdf' }); // 非 JSON 通道：不会再发 /api/file
    await flushPromises();
    resolveA!(okFile('text', 'AAA', 'a.txt')); // 旧请求迟到成功
    await tick();
    expect(wrapper.text()).not.toContain('a.txt');
    expect(wrapper.text()).toContain('b.pdf');
    wrapper.unmount();
  });

  it('JSON 预览切到非 JSON 时，旧请求的**失败**也不许盖住新内容', async () => {
    // 旧请求失败会写 error，而模板里 error 分支排在通道分支之前 ⇒ 整块变成错误页 + 下载链接，
    // 但下载链接指向新文件。比成功覆盖更难察觉。
    let rejectA: (() => void) | undefined;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((res, rej) => {
      rejectA = () => rej(new Error('boom'));
      void res;
    })));
    const wrapper = mount(FilePreviewPanel, {
      props: { cwd: '~/projects/demo', path: 'a.txt' },
      global: { plugins: [i18n] },
      attachTo: document.body,
    });
    await flushPromises();
    await wrapper.setProps({ path: 'b.pdf' });
    await flushPromises();
    rejectA!();
    await tick();
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    wrapper.unmount();
  });
});
