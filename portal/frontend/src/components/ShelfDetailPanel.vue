<script setup lang="ts">
// 书架右栏的详情面板（issue #1244 切片 4，设计 §6 / §4.1）。
//
// 可见性口径（§4.1，本片判据）：
//   · **owner 且应用已就绪** ⇒ 有「进入对话」动作（writable 入口，§6「Enter conversation」）；
//   · **owner 但 `initializing`** ⇒ 不出该按钮（§3.1：目录就绪前不可进入，点下去是空跳），
//     改出一行中性说明（`shelf-enter-unavailable`）+ 上方那段初始化状态文案；
//   · **非 owner** ⇒ 只读详情，**没有任何 writable 入口**（按钮整段不出，不是禁用——
//     disabled 按钮仍是一张「点不动的入口」，对只读者是假选项）；给一行中性只读说明。
//   · supervisor 档（切片 6 已落地，§7）：`isSupervisor`（主管页签选中的下级应用）且应用已就绪 ⇒
//     出「只读提问会话」入口（在 `projects_ro` 上建只读会话，授权真值在服务端 resolver，非主管照 403
//     上屏）；未就绪/非主管仍是上面那条中性只读说明，两种缺席原因不叠加。
// 缺键纪律与列表同一套：「不知道」显示 `—`，不写「没有」（#390-A）。
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import type { ShelfApplication } from '../api/applications';

const props = defineProps<{
  app: ShelfApplication;
  isOwner: boolean;
  /** 主管视角（切片 6，§7）：仅在「我的下级」页里选中的非 owner 应用上为 true。 */
  isSupervisor?: boolean;
  /** 只读会话建会话请求在途 ⇒ 按钮禁用防双发。 */
  readonlyBusy?: boolean;
  /** 建只读会话失败的服务端 message（原样透传，站内口径）。 */
  readonlyError?: string | null;
}>();
defineEmits<{ (e: 'enter'): void; (e: 'enterReadonly'): void }>();

const { t } = useI18n();

/** owner 名：服务端没说 ⇒ `—`（不编「未知」，也不显示裸 ID 冒充人名）。 */
const ownerText = computed(() => props.app.ownerName ?? '—');
const summaryText = computed(() => props.app.summary ?? '—');
const updatedText = computed(() => props.app.updated_at ?? '—');
/**
 * 仓库一行：四段里的 `host/org/name` 拼成 `host/org/name`（缺哪段跳哪段）；
 * 整段没给 ⇒ `null` ⇒ 该 section 不出（不写「无仓库」的假话）。
 * `branch` 不在这一行里说（§3.1 它是独立一列，面板不伪造「默认分支 main」）。
 */
const repoText = computed<string | null>(() => {
  if (props.app.repo === null) return null;
  const parts = [props.app.repo.host, props.app.repo.org, props.app.repo.name].filter(
    (part): part is string => typeof part === 'string' && part !== '',
  );
  return parts.length > 0 ? parts.join('/') : null;
});

/**
 * 「进入对话」按钮的可见条件（PR #1377 评审 ④）：owner **且**已就绪。
 * `initializing` 的文案说「就绪前无法进入对话」（§3.1：目录不存在时不可进入），
 * 却仍渲染一个可点按钮（点下去是一跳不存在的会话）——那是文案与界面互相矛盾。
 * 于是初始化中不给按钮，只给下面那行状态说明（不拿 disabled 按钮冒充入口）。
 */
const canEnter = computed(() => props.isOwner && props.app.status !== 'initializing');
/**
 * 主管的只读提问会话入口（切片 6，§5/§7：主管可对直属下级应用开 readonly 会话）：
 * 只在「下级页选中的非 owner 应用」上出（`isSupervisor` 由父组件按页签判，面板不自己猜关系）；
 * `initializing` 不出（目录未就绪，resolver 那边同样拒，给了入口也是一跳必败）。前端不伪造 mode、
 * 不绕 resolver：点击只发 `{subject_type, subject_id, mode:'readonly'}`，授权真值在服务端（
 * `users.supervisor_id` 等值判据，PR #1396 B1 还含 owner 停用腿）；非主管/未授权 ⇒ 服务端 403，
 * message 原样上屏（`shelf-enter-readonly-error`），前端不拿它冒充「无关系 ⇒ 无入口」的判据。
 */
const canEnterReadonly = computed(
  () => props.isSupervisor === true && !props.isOwner && props.app.status !== 'initializing',
);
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

    <!-- §3.1：目录就绪前不可进入；这段是**状态说明**（初始化中的 owner 也只有这一行，没有按钮） -->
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

    <!-- writable 入口：只属于 owner 且已就绪（§4.1 / §3.1）。非 owner 这边这段**整体不渲染**。 -->
    <button
      v-if="canEnter"
      data-test="shelf-enter"
      type="button"
      class="justify-self-start rounded-md bg-brand px-3 py-1.5 text-sm text-white"
      @click="$emit('enter')"
    >{{ t('shelf.enterConversation') }}</button>
    <!-- 只读提问会话入口（切片 6）：只在主管视角的下级应用上出；writable 入口照旧只属于 owner。 -->
    <button
      v-else-if="canEnterReadonly"
      data-test="shelf-enter-readonly"
      type="button"
      class="justify-self-start rounded-md border border-black/20 px-3 py-1.5 text-sm hover:bg-black/5 disabled:opacity-50"
      :disabled="readonlyBusy === true"
      @click="$emit('enterReadonly')"
    >{{ t('shelf.readonlySession') }}</button>
    <p
      v-else-if="!isOwner"
      data-test="shelf-readonly-hint"
      class="text-xs text-black/45"
    >{{ t('shelf.readonlyHint') }}</p>
    <p
      v-else
      data-test="shelf-enter-unavailable"
      class="text-xs text-black/45"
    >{{ t('shelf.enterUnavailable') }}</p>
    <!-- 建只读会话的失败腿：服务端 message 原样上屏（站内口径），不拿它冒充入口判据。 -->
    <p
      v-if="readonlyError"
      data-test="shelf-enter-readonly-error"
      class="syserr text-sm"
      role="alert"
    >{{ readonlyError }}</p>
  </div>
</template>
