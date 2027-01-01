<script setup lang="ts">
// 书架右栏的详情面板（issue #1244 切片 4，设计 §6 / §4.1）。
//
// 可见性口径（§4.1，本片判据）：
//   · **owner** ⇒ 有「进入对话」动作（writable 入口，§6「Enter conversation」）；
//   · **非 owner** ⇒ 只读详情，**没有任何 writable 入口**（按钮整段不出，不是禁用——
//     disabled 按钮仍是一张「点不动的入口」，对只读者是假选项）；给一行中性只读说明。
//   · supervisor 的 readonly 入口是切片 6（`projects_ro`）的事，本片不预埋。
// 缺键纪律与列表同一套：「不知道」显示 `—`，不写「没有」（#390-A）。
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import type { ShelfApplication } from '../api/applications';

const props = defineProps<{ app: ShelfApplication; isOwner: boolean }>();
defineEmits<{ (e: 'enter'): void }>();

const { t } = useI18n();

/** owner 名：服务端没说 ⇒ `—`（不编「未知」，也不显示裸 ID 冒充人名）。 */
const ownerText = computed(() => props.app.ownerName ?? '—');
const summaryText = computed(() => props.app.summary ?? '—');
const updatedText = computed(() => props.app.updated_at ?? '—');
/** 仓库一行：四段拼 `host/org/name`（缺哪段跳哪段）；整段没给 ⇒ 不出（不写「无仓库」的假话）。 */
const repoText = computed(() => {
  if (props.app.repo === null) return null;
  return [props.app.repo.org, props.app.repo.name].filter(Boolean).join('/') || props.app.repo.name || null;
});
</script>

<template>
  <div data-test="shelf-detail" class="grid gap-3 rounded-lg border border-black/10 p-3">
    <div class="flex flex-wrap items-baseline gap-2">
      <h3 class="min-w-0 flex-1 break-words text-base font-medium" data-test="shelf-detail-name">{{ app.displayName }}</h3>
      <span
        data-test="shelf-detail-kind"
        class="rounded border border-black/10 px-1.5 text-xs text-black/55"
      >{{ t(`shelf.group.${app.kind}`) }}</span>
    </div>

    <!-- §3.1：目录就绪前不可进入；面板说状态，入口按钮仍出（点了由服务端报错），不自行猜不可点 -->
    <p
      v-if="app.status === 'initializing'"
      data-test="shelf-detail-initializing"
      class="text-xs text-black/55"
    >{{ t('shelf.detail.initializing') }}</p>

    <section>
      <h4 class="text-xs font-semibold text-black/55">{{ t('shelf.detail.summary') }}</h4>
      <p data-test="shelf-detail-summary" class="text-sm text-black/75">{{ summaryText }}</p>
    </section>

    <section>
      <h4 class="text-xs font-semibold text-black/55">{{ t('shelf.detail.owner') }}</h4>
      <p data-test="shelf-detail-owner" class="text-sm text-black/75">{{ ownerText }}</p>
    </section>

    <section>
      <h4 class="text-xs font-semibold text-black/55">{{ t('shelf.detail.updated') }}</h4>
      <p data-test="shelf-detail-updated" class="text-sm text-black/75">{{ updatedText }}</p>
    </section>

    <section v-if="repoText">
      <h4 class="text-xs font-semibold text-black/55">{{ t('shelf.detail.repo') }}</h4>
      <p data-test="shelf-detail-repo" class="break-all text-sm text-black/75">{{ repoText }}</p>
    </section>

    <!-- writable 入口：只属于 owner（§4.1）。非 owner 这边这段**整体不渲染**。 -->
    <button
      v-if="isOwner"
      data-test="shelf-enter"
      type="button"
      class="justify-self-start rounded-md bg-brand px-3 py-1.5 text-sm text-white"
      @click="$emit('enter')"
    >{{ t('shelf.enterConversation') }}</button>
    <p
      v-else
      data-test="shelf-readonly-hint"
      class="text-xs text-black/45"
    >{{ t('shelf.readonlyHint') }}</p>
  </div>
</template>
