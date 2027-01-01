<script setup lang="ts">
// 书架上的一张应用卡片（issue #1244 切片 4，设计 §6：icon 网格 + **小号显示名 caption 在 icon 下方**）。
//
// 呈现口径（§3.1：`icon` 是「预设键 / emoji / 平台托管图引用」**三选一**，三者画法不同）：
//   ① **命中 `lib/icons.ts` 的 `ICON_PATHS` 键名**（`flask` / `bulb` / `folder`…）⇒ 渲染 `<AppIcon>`；
//      成员判定用 `lib/ownValue.ts#hasOwnKey`（`icon === 'constructor'` 不许命中 `Object.prototype` 上的函数）。
//   ② **短文本且含非 ASCII 字符**（emoji、单个汉字）⇒ 按文本字形渲染。
//   ③ **其余一律回退 kind 图标**（`lib/icons.ts` 的站内自维护 SVG，零图标依赖口径不变）：
//      托管图引用（§14 上传存储契约未定，前端还解不出可渲染的 URL）、没听过的键名（`widget`）、
//      空串、缺省——把 `ic_ab12cd` 或 `widget` 当图标**打印**出来是一张假图标，
//      不认识就不猜（站内纪律：kind 回退图标至少说了「它是哪一类应用」这句真话）。
//   · caption 是**服务端下发的原文**（中文/英文/大小写/空格都原样，§2.2），前端不做大小写变换、不截断语义，
//     只在过长时省略号（`truncate` + title 全文）。
import { computed } from 'vue';
import AppIcon from './AppIcon.vue';
import { ICON_PATHS } from '../lib/icons';
import { hasOwnKey } from '../lib/ownValue';
import type { ApplicationKind, ShelfApplication } from '../api/applications';

const props = defineProps<{ app: ShelfApplication; selected: boolean }>();
defineEmits<{ (e: 'select', id: string): void }>();

/** kind 回退图标（`icon` 缺席时）；语义键名按 lib/icons.ts 口径 ①。 */
const KIND_ICON: Record<ApplicationKind, string> = {
  playground: 'flask',
  idea: 'bulb',
  project: 'folder',
};

/** 情形 ①：命中预设键 ⇒ 站内 SVG。不命中（含 `constructor` 这类继承名）⇒ null。 */
const presetIcon = computed<string | null>(() => {
  const icon = props.app.icon;
  return icon !== null && hasOwnKey(ICON_PATHS, icon) ? icon : null;
});

/** 码点上限：emoji 带 ZWJ / 肤色修饰符最多 7 个码点（👩‍👩‍👧‍👦），再长就不是「一个字形」了。 */
const GLYPH_MAX_CODEPOINTS = 8;

/** 情形 ②：emoji/符号 ⇒ 至少含一个非 ASCII 字符，且短到一个字形以内。 */
function isGlyph(icon: string): boolean {
  const codePoints = [...icon];
  return codePoints.length > 0
    && codePoints.length <= GLYPH_MAX_CODEPOINTS
    && codePoints.some((c) => (c.codePointAt(0) ?? 0) > 0x7f);
}

const glyph = computed<string | null>(() => {
  const icon = props.app.icon;
  return icon !== null && presetIcon.value === null && isGlyph(icon) ? icon : null;
});
</script>

<template>
  <button
    type="button"
    :data-test="`shelf-card-${app.id}`"
    :aria-pressed="selected"
    class="grid w-full justify-items-center gap-1 rounded-[10px] border p-2 text-center transition-colors hover:bg-black/5"
    :class="selected ? 'border-brand bg-brand/5' : 'border-black/10'"
    @click="$emit('select', app.id)"
  >
    <!-- icon 位（caption 必须排在它**下面**——DOM 顺序即判据，ShelfView.spec 钉这一点） -->
    <span
      :data-test="`shelf-icon-${app.id}`"
      class="grid h-12 w-12 place-items-center rounded-[10px] bg-black/[.04] text-2xl leading-none text-black/70"
    >
      <AppIcon v-if="presetIcon" :name="presetIcon" />
      <span v-else-if="glyph" class="select-none">{{ glyph }}</span>
      <AppIcon v-else :name="KIND_ICON[app.kind]" />
    </span>
    <!-- 小号显示名 caption（设计 §6「small display-name caption below it」） -->
    <span
      :data-test="`shelf-caption-${app.id}`"
      :title="app.displayName"
      class="block w-full truncate text-[11px] leading-[1.3] text-black/65"
    >{{ app.displayName }}</span>
  </button>
</template>
