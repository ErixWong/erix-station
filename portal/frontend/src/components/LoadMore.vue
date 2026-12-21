<script setup lang="ts">
// 通用「加载更多」页脚（issue #1213 第一片）。
//
// 职责边界：**只渲染那一个按钮**——不取数、不管游标、不懂搜索。取数/游标/重置全在调用方
// （store 或 view），本组件只把三件事收紧：
//   1. `hasMore === false` ⇒ 整个不渲染（「到底了」要不要说句话由调用方自己决定）。
//   2. `loading` 时禁用且**点击不 emit**（连点不会拿着同一个游标发两次请求）。
//   3. `label` 必须由调用方传（i18n 唯一在调用方；本组件不内置文案，免得再多一处要翻译的串）。
//
// 属性透传：`inheritAttrs` 保持 Vue 默认的 true ⇒ 调用方写的 `data-test` / `class` 等直接落到
// 根元素（就是那个 <button>）上——既有页面原有的 `data-test="audit-load-more"` 之类的判据原样可用。
const props = defineProps<{
  hasMore: boolean;
  loading: boolean;
  disabled?: boolean;
  label: string;
}>();

const emit = defineEmits<{ (e: 'loadMore'): void }>();

function onClick() {
  if (props.loading || props.disabled) return;
  emit('loadMore');
}
</script>

<template>
  <button
    v-if="props.hasMore"
    type="button"
    class="block px-2 py-1 text-left text-xs underline disabled:opacity-50 hover:opacity-70"
    :disabled="props.loading || props.disabled"
    @click="onClick"
  >{{ props.label }}</button>
</template>
