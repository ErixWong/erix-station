# Visual Standards (DESIGN.md)

> **Language:** English · [简体中文](visual-standards.zh.md)

> This is the visual contract for the portal frontend (`portal/frontend/`), derived from the
> implementation in `portal/frontend/src/`. It is the reference for any new screen or component:
> reuse the existing tokens and patterns before inventing new ones. The CSS source of truth is
> `portal/frontend/src/style.css` (Tailwind v4 theme + markdown/source-view styles); component
> classes in `src/**/*.vue` are the working examples.

## 1. Foundations

- **Stack**: Vue 3 SFC + Tailwind CSS v4 (`@tailwindcss/vite`, no `tailwind.config` file).
  Theme tokens live in the `@theme` block of `style.css`; shared markdown/source-view rules
  live in plain CSS classes in the same file.
- **Theme**: **light only**. There is no dark mode or theme switch. Surfaces are white; depth is
  expressed with black-alpha borders and subtle shadows, not with dark backgrounds.
- **Brand tokens**: `--color-brand: #0a7` (primary), `--color-brand-hover: #086`,
  `--color-brand-active: #075` (`bg-brand` / `hover:bg-brand-hover` / `active:bg-brand-active`,
  `border-brand`, `ring-brand/40`, `bg-brand/5`, `bg-brand/60` for drag handles).
- **Neutral ink and surfaces**:
  - Borders: `border-black/10` for cards/sections, `border-black/20` for inputs and secondary
    buttons, `border-black/5` / `border-black/10` for hover/dividers.
  - Text hierarchy: primary default black; secondary `text-black/60`; muted `text-black/50`;
    tertiary/status notes `text-black/45`; timestamps `text-black/35`; placeholder-like
    `text-black/40`. A few admin tables use `slate-200/300/500/600` for neutral dividers/text.
  - Subtle fills: `bg-black/[0.03]` (or `bg-black/5` on hover), code/panel gray `#f5f5f5`,
    border gray `#e0e0e0`, markdown accent `#245bce`.
- **Semantic colors** (always paired with text or an icon/label; never color-only):
  - Error: `text-red-600` / `text-red-700`, `bg-red-50`, `border-red-600` / `border-red-300`;
    legacy `.syserr` uses `#dc3545`.
  - Warning / synthetic: amber/yellow — `bg-amber-50`, `text-amber-700/800/900`,
    `border-amber-300/500/600`; judge panels and synthetic messages use `#ffc107` left border with
    `#fff3cd` background.
  - Success: `text-green-700` / `text-emerald-700`, `bg-green-50`.
  - Informational: `bg-sky-50`, `text-sky-700/800`, `border-sky-500/600`; user chat bubble uses
    `#eff6ff` with `1px solid rgba(59, 130, 246, .2)`.
  - **D9 exception**: the wrap-up light's red/yellow/green states are progress states, not
    alarms. Use state words (`未收工` / `未推送` / `已收工` etc.) and neutral styling; do not
    give the red state an alarm background.

## 2. Typography

- **Sans**: Tailwind's default system UI stack (no webfont is bundled). Chinese and English copy
  share the same scale; every visible string is localized through `src/i18n/` (zh-CN + en).
- **Scale**:
  - Page/login/workbench title: `text-xl font-medium` (`FDE Station`, login title).
  - Section/dialog headings: `text-sm font-medium` or `text-base`/`text-lg` depending on weight.
  - Body/controls: `text-sm`; dense metadata and labels: `text-xs`; timestamps:
    `text-[11px]`; shelf tile captions: `text-[11px] leading-[1.3]`.
  - Chat message body: `14px` (`.msg`); markdown paragraphs `line-height: 1.7`; user bubble
    `line-height: 1.6`.
  - Code/monospace: `ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`; inline code
    `0.92em`, code-block language header `11px`, tables `13px`.
- **Weight**: `font-medium` for titles and active emphasis; `font-semibold`/`650` for code-block
  headers, table headers, markdown strong; body stays regular.

## 3. Shape, spacing, elevation

- **Radii**: `rounded-md` is the default for buttons, inputs, badges, and controls;
  `rounded-lg` for cards/modals; `rounded-[10px]` for shelf tiles; `rounded-[7px]` for code blocks
  and tables; `rounded-[5px]` for inline code; user bubbles use `12px`; mobile modal top corners
  use `rounded-t-lg`.
- **Spacing**: Tailwind 4px scale; common gaps are `gap-1`–`gap-3`; header padding `px-3 py-2`;
  card padding `p-4` (login) or `p-2` (sidebar); controls `px-3 py-1.5` (inputs/buttons) or
  `px-2 py-0.5` (badges); message padding `8px 12px`.
- **Elevation**: `shadow-sm` for login card, `shadow-xl` for modals, `shadow-lg` for mobile
  drawer; most surfaces are flat with `border-black/10`.
- **Widths**: login card `max-w-[22rem]`; default modal `md:w-[26rem]` (overridable via
  `dialogClass`); chat column `max-w-[46rem]`; workbench sidebar `w-60` (15rem) and resizable on
  desktop via CSS variable; admin sidebar 210px wide track, 44px icon rail on narrow screens.

## 4. Layout patterns

- **Workbench**: full-height white shell (`h-screen flex flex-col bg-white`); top header with
  bottom divider, wrapping on narrow viewports; left sidebar with independent scroll and a
  draggable 1px-width handle; main area fills remaining width; mobile navigation uses a
  fixed drawer with `bg-black/40` backdrop. Two scroll surfaces only: sidebar list and main.
- **Admin console**: separate host/app shell with a grouped left sidebar (6 groups + bottom
  "About"), each group collapsible and remembered in `localStorage`; sidebar and main scroll
  independently; narrow screens collapse to a 44px icon rail with hover/focus-visible labels
  (keyboard reachable, not mouse-only).
- **Login**: centered single card on white; identifier-first two-step form; language switch in
  the card header; inline forgot-password panel replaces the form rather than opening a new route.
- **Modals**: `ModalShell` — `bg-black/40` backdrop, white dialog, desktop centered, mobile
  anchored near the top; focus moves to the first input/button, `Escape` closes, body scroll is
  locked while open.

## 5. Component conventions

- **Buttons**:
  - Primary: `rounded-md bg-brand hover:bg-brand-hover active:bg-brand-active text-white py-1.5`
    (full width in forms); disabled uses `disabled:opacity-75`/`opacity-60`.
  - Secondary: `rounded-md border border-black/20 text-black/80 py-1.5 hover:bg-black/5`
    (header buttons use `text-sm px-2.5 py-1`).
  - Link-like actions: underlined `text-black/60 hover:text-black` text buttons; no `<a>` when the
    action does not navigate.
- **Inputs**: `w-full rounded-md border border-black/20 px-3 py-1.5`; focus uses
  `focus:outline-none focus:ring-2 focus:ring-brand/40 focus:border-brand`. Labels are
  `text-xs text-black/50` above the field; errors are `text-red-600 text-sm` with `role="alert"`.
- **Badges/chips**: small bordered pills (`rounded-md border border-black/10 px-2 py-0.5
  text-sm text-black/60`) or semantic soft backgrounds (`bg-red-50`, `bg-amber-50`, `bg-sky-50`)
  with matching text; always include a text label or `aria-label`.
- **Icons**: self-maintained inline SVG only (`components/AppIcon.vue` + `lib/icons.ts`), no icon
  library; `viewBox="0 0 24 24"`, `fill="none"`, `stroke="currentColor"`, `stroke-width="1.5"`,
  `stroke-linecap="round"`, `stroke-linejoin="round"`, `aria-hidden="true"`, size `h-4 w-4`
  (`shrink-0`). A missing icon name renders an empty SVG, never throws.
- **Messages**: user messages are right-aligned light-blue bubbles; assistant messages are plain
  text without a bubble; synthetic/judge messages use the amber left-bar panel; partial output
  uses a neutral left bar (`rgba(0,0,0,.18)`), not red; cancelled input is struck through on the
  body only with a separate neutral state line.
- **Markdown**: rendered HTML uses the `.md*` rules in `style.css` — 14px base, 1.7 line-height,
  accent links/lists `#245bce`, inline code with subtle inset ring, code blocks with language
  header and 7px radius, blockquotes with 3px left border and subtle fill, tables with rounded
  border, zebra rows and horizontal scroll, mermaid toggle button.
- **Shelf tiles** (`ShelfAppCard.vue`): centered grid tile, `rounded-[10px] border p-2`, selected
  state `border-brand bg-brand/5`, hover `bg-black/5`, 48px icon block `rounded-[10px]
  bg-black/[.04]`, truncated caption.

## 6. Motion and accessibility

- Transitions are limited to color/background transitions (`transition-colors`) and simple
  hover/focus states; no decorative animation or parallax.
- Every interactive control has a visible focus state (`focus:ring-2 focus:ring-brand/40`,
  `:focus-visible` for icon-rail overlays) and an accessible name (`aria-label`/visible text).
- Color is never the sole carrier of meaning: pair status colors with text (state words), icons,
  or `title`/`aria-label`. Respect `prefers-reduced-motion` where animation exists.
- DOM hooks used by tests (`data-test`, `data-icon`, `aria-current="page"`, `role="dialog"`,
  `role="alert"`, `role="status"`) are part of the contract; do not rename them while restyling.

## 7. Rules for new work

- Reuse existing tokens/classes and components; do not add a new color palette, font, icon
  library, or dark-mode branch without an explicit design decision.
- Keep new UI strings in both `zh-CN` and `en` locale files; no bare i18n keys or hard-coded
  user-facing copy.
- Do not use local-machine coordinates (intranet hosts, ports, credential paths) in UI copy,
  comments, or screenshots committed to the repository.
- When a new visual pattern is needed, add it to this document (and its Chinese mirror) and
  reference the implementation file that owns it.
