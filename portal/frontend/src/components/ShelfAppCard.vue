<script setup lang="ts">
// 书架上的一张应用卡片（issue #1244 切片 4，设计 §6：icon 网格 + **小号显示名 caption 在 icon 下方**）。
//
// 呈现口径：
//   · `icon` 给了（预设键/emoji，§3.1；上传图引用的解析是后端切片 3 的开放问题 §14）⇒ 按文本字形渲染；
//   · `icon` 没给 ⇒ 按 kind 回退到站内自维护 SVG（`lib/icons.ts`，零图标依赖口径不变）；
//   · caption 是**服务端下发的原文**（中文/英文/大小写/空格都原样，§2.2），前端不做大小写变换、不截断语义，
//     只在过长时省略号（`truncate` + title 全文）。
import { computed } from 'vue';
import AppIcon from './AppIcon.vue';
import type { ApplicationKind, ShelfApplication } from '../api/applications';

const props = defineProps<{ app: ShelfApplication; selected: boolean }>();
defineEmits<{ (e: 'select', id: string): void }>();

/** kind 回退图标（`icon` 缺席时）；语义键名按 lib/icons.ts 口径 ①。 */
const KIND_ICON: Record<ApplicationKind, string> = {
  playground: 'flask',
  idea: 'bulb',
  project: 'folder',
};

const glyph = computed(() => props.app.icon);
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
      <span v-if="glyph" class="select-none">{{ glyph }}</span>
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
