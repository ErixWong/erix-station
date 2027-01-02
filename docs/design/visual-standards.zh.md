# 视觉标准（DESIGN.md）

> **语言：** [English](visual-standards.md) · 简体中文

> 本文是 portal 前端（`portal/frontend/`）的视觉契约，内容取自 `portal/frontend/src/` 的现有实现。
> 新增页面或组件时以本文为参照：先复用既有令牌与模式，再考虑新样式。样式真相源是
> `portal/frontend/src/style.css`（Tailwind v4 主题 + markdown/源码视图样式）；各组件的 class
> 写法（`src/**/*.vue`）是可工作的实例。

## 1. 基础

- **技术栈**：Vue 3 SFC + Tailwind CSS v4（`@tailwindcss/vite`，没有 `tailwind.config` 文件）。
  主题令牌写在 `style.css` 的 `@theme` 块；markdown / 源码视图的共享规则写在同一文件的普通 CSS 类里。
- **主题**：**仅浅色**。没有暗色模式或主题切换。表面是白色；层次用黑色透明度边框和轻阴影表达，
  不靠深色背景。
- **品牌令牌**：`--color-brand: #0a7`（主色）、`--color-brand-hover: #086`、
  `--color-brand-active: #075`（`bg-brand` / `hover:bg-brand-hover` / `active:bg-brand-active`，
  以及 `border-brand`、`ring-brand/40`、`bg-brand/5`、拖拽把手 `bg-brand/60`）。
- **中性墨色与表面**：
  - 边框：卡片/分区 `border-black/10`，输入框与次要按钮 `border-black/20`，hover/分隔线
    `border-black/5` / `border-black/10`。
  - 文字层级：正文默认黑；次要 `text-black/60`；弱化 `text-black/50`；三级/状态说明
    `text-black/45`；时间戳 `text-black/35`；占位/提示 `text-black/40`。部分管理台表格用
    `slate-200/300/500/600` 作中性分隔与文字。
  - 轻底色：`bg-black/[0.03]`（hover 可 `bg-black/5`）；代码/面板灰 `#f5f5f5`；边框灰
    `#e0e0e0`；markdown 强调色 `#245bce`。
- **语义色**（必须与文字或图标/标签配对，不能只靠颜色）：
  - 错误：`text-red-600` / `text-red-700`、`bg-red-50`、`border-red-600` / `border-red-300`；
    旧 `.syserr` 用 `#dc3545`。
  - 警告 / 合成内容：琥珀/黄——`bg-amber-50`、`text-amber-700/800/900`、
    `border-amber-300/500/600`；judge 面板与 synthetic 消息用 `#ffc107` 左边框 + `#fff3cd` 底色。
  - 成功：`text-green-700` / `text-emerald-700`、`bg-green-50`。
  - 信息：`bg-sky-50`、`text-sky-700/800`、`border-sky-500/600`；用户聊天气泡用 `#eff6ff`
    + `1px solid rgba(59, 130, 246, .2)`。
  - **D9 例外**：收工灯的红/黄/绿是进度状态，不是警报。使用状态词（如「未收工」/「未推送」/
    「已收工」）与中性样式；红色状态不要给告警底色。

## 2. 字体排版

- **无衬线**：Tailwind 默认系统 UI 字体栈（不打包 webfont）。中英文共用同一套字号；
  所有可见文案都走 `src/i18n/`（zh-CN + en）本地化。
- **字号阶梯**：
  - 页面/登录/工作台标题：`text-xl font-medium`（`FDE Station`、登录标题）。
  - 分区/弹窗标题：`text-sm font-medium`，按层级用 `text-base`/`text-lg`。
  - 正文/控件：`text-sm`；密集元数据与标签：`text-xs`；时间戳：`text-[11px]`；
    书架磁贴说明：`text-[11px] leading-[1.3]`。
  - 聊天消息正文：`14px`（`.msg`）；markdown 段落 `line-height: 1.7`；用户气泡
    `line-height: 1.6`。
  - 代码/等宽：`ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`；行内代码
    `0.92em`，代码块语言栏 `11px`，表格 `13px`。
- **字重**：标题与强调用 `font-medium`；代码块语言栏、表头、markdown strong 用
  `font-semibold`/`650`；正文保持 regular。

## 3. 形状、间距、层次

- **圆角**：按钮、输入框、徽标、控件默认 `rounded-md`；卡片/弹窗 `rounded-lg`；
  书架磁贴 `rounded-[10px]`；代码块与表格 `rounded-[7px]`；行内代码 `rounded-[5px]`；
  用户气泡 `12px`；移动端弹窗顶部 `rounded-t-lg`。
- **间距**：Tailwind 4px 阶梯；常用 `gap-1`–`gap-3`；顶栏 `px-3 py-2`；卡片内边距 `p-4`
  （登录）或 `p-2`（侧栏）；控件 `px-3 py-1.5`（输入/按钮）或 `px-2 py-0.5`（徽标）；
  消息内边距 `8px 12px`。
- **层次**：登录卡 `shadow-sm`，弹窗 `shadow-xl`，移动抽屉 `shadow-lg`；多数表面是平的，
  用 `border-black/10` 分隔。
- **宽度**：登录卡 `max-w-[22rem]`；默认弹窗 `md:w-[26rem]`（可用 `dialogClass` 覆盖）；
  聊天列 `max-w-[46rem]`；工作台侧栏 `w-60`（15rem），桌面可经 CSS 变量拖拽调宽；
  管理台侧栏宽轨 210px，窄屏收 44px 图标轨。

## 4. 布局模式

- **工作台**：全高白色外壳（`h-screen flex flex-col bg-white`）；顶栏底部有分隔线，窄屏换行；
  左侧栏独立滚动，旁边 1px 宽的拖拽把手；主区占满剩余宽度；移动端导航用固定抽屉 +
  `bg-black/40` 遮罩。只保留两处滚动面：侧栏列表与主区。
- **管理台**：独立 host/应用外壳，左侧分组侧栏（6 组 + 底部「关于」），每组可折叠并记住
  `localStorage` 状态；侧栏与主区各自独立滚动；窄屏收成 44px 图标轨，hover/focus-visible
  显示标签（键盘可达，不只绑鼠标）。
- **登录**：白色背景居中单卡；identifier-first 两步表单；语言切换在卡片头部；忘记口令在同一张
  卡内切换面板，不新开路由。
- **弹窗**：`ModalShell`——`bg-black/40` 遮罩、白色对话框、桌面居中、移动端贴顶；焦点移到
  第一个输入框/按钮，`Escape` 关闭，打开时锁定 body 滚动。

## 5. 组件约定

- **按钮**：
  - 主按钮：`rounded-md bg-brand hover:bg-brand-hover active:bg-brand-active text-white py-1.5`
    （表单内全宽）；禁用用 `disabled:opacity-75`/`opacity-60`。
  - 次按钮：`rounded-md border border-black/20 text-black/80 py-1.5 hover:bg-black/5`
    （顶栏按钮用 `text-sm px-2.5 py-1`）。
  - 文字链式操作：下划线 `text-black/60 hover:text-black` 文本按钮；不导航时不用 `<a>`。
- **输入框**：`w-full rounded-md border border-black/20 px-3 py-1.5`；聚焦用
  `focus:outline-none focus:ring-2 focus:ring-brand/40 focus:border-brand`。标签是字段上方
  `text-xs text-black/50`；错误用 `text-red-600 text-sm` 且 `role="alert"`。
- **徽标/标签**：小号描边胶囊（`rounded-md border border-black/10 px-2 py-0.5 text-sm
  text-black/60`）或语义浅底（`bg-red-50`、`bg-amber-50`、`bg-sky-50`）配同色文字；
  必须带文字标签或 `aria-label`。
- **图标**：只用自维护内联 SVG（`components/AppIcon.vue` + `lib/icons.ts`），不引图标库；
  `viewBox="0 0 24 24"`、`fill="none"`、`stroke="currentColor"`、`stroke-width="1.5"`、
  `stroke-linecap="round"`、`stroke-linejoin="round"`、`aria-hidden="true"`，尺寸 `h-4 w-4`
  （`shrink-0`）。缺失的图标名渲染空 SVG，不抛错。
- **消息**：用户消息是右对齐浅蓝气泡；助手消息是无气泡直排文本；synthetic/judge 消息用琥珀
  左边条面板；半截输出用中性左边条（`rgba(0,0,0,.18)`），不用红色；被取消的输入只在正文
  加删除线，并附一条独立的中性状态行。
- **Markdown**：渲染 HTML 走 `style.css` 的 `.md*` 规则——14px 基准、1.7 行高、链接/列表
  强调色 `#245bce`、行内代码带轻微 inset 描边、代码块带语言栏和 7px 圆角、引用块 3px 左
  边框 + 轻底色、表格圆角边框 + 斑马行 + 横向滚动、mermaid 切换按钮。
- **书架磁贴**（`ShelfAppCard.vue`）：居中网格磁贴，`rounded-[10px] border p-2`，选中态
  `border-brand bg-brand/5`，hover `bg-black/5`，48px 图标块 `rounded-[10px] bg-black/[.04]`，
  说明文字截断。

## 6. 动效与可访问性

- 过渡只用于颜色/背景（`transition-colors`）与简单 hover/focus；不做装饰性动画或视差。
- 每个交互控件都有可见聚焦态（`focus:ring-2 focus:ring-brand/40`，图标轨浮层用
  `:focus-visible`）与可访问名称（`aria-label`/可见文字）。
- 颜色永不单独承载语义：状态色必须配文字（状态词）、图标或 `title`/`aria-label`；
  有动画处尊重 `prefers-reduced-motion`。
- 测试用 DOM 钩子（`data-test`、`data-icon`、`aria-current="page"`、`role="dialog"`、
  `role="alert"`、`role="status"`）属于契约；改样式时不要改名。

## 7. 新增工作规则

- 复用既有令牌/类与组件；没有明确设计决定时，不新增配色、字体、图标库或暗色分支。
- 新增 UI 文案同时写进 `zh-CN` 与 `en` locale；不出现裸 i18n key 或硬编码用户文案。
- UI 文案、注释、提交进仓库的截图里不写本机坐标（内网主机、端口、凭据路径）。
- 需要新视觉模式时，把它补进本文（及英文权威版）并注明实现文件。
