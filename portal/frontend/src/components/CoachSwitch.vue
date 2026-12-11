<script setup lang="ts">
// 顶栏的「进度教练」pill + 面板（feat-261130-17，设计稿 `docs/design/coach.md` §10）。
//
// 落点（§10.1）：顶栏右簇第一项（`flex-1` 之后），与语言切换/登出同处右簇。
// （#1043 撤了宏 chip / 铃铛、#1051 撤了市场入口——这里只描述当前序列。）
//
// ⚠ 两条红线，都在这里：
//   ① **根节点必须是 `<div>`**：顶栏既有单测拿的是 `header > button` **直接子元素**序列
//      （登出必须是最后一颗，见 `WorkbenchView.vue` 里 #595 那段注释）。组件自己就是 button 的话，
//      那批用例会因为多出一颗直接子 button **假红**——所以这里是 div 套两颗 button。
//   ② **一次点击只做一件事**（`07` §3.1）：左半点开关（发 `PUT`），右半点面板（**不发请求**，
//      拉数是打开面板之后的事）。窄屏 `<md` 只留左半：顶栏放不下五个条目，倒计时在面板里看。
//
// 取数纪律（§10.2「数据来源只有一个」）：面板只读 `GET /api/sessions/:id/coach`，
// **不做乐观更新**——开关与间隔一律以 `PUT` 的响应体为准（它来自 `RETURNING`，说的是库里现在的值）。
// 请求失败（网络 / 409 `coach_busy` / 其它）⇒ 面板里一行错误 + **原状态原样留着**，
// 尤其不许把开关画成已开：用户要点第二次才知道没生效，那比慢一百毫秒糟。
//
// 两档轮询（§8，缺一条 chip 就会说谎）：这一档是**面板开着时每 15s**，关掉面板当场停；
// store 里那档是 armed 态每 60s。**两份生命周期，不合并**（合并 = 面板关了还在打 / 开着却只 60s）。
import { computed, onMounted, onScopeDispose, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  getSessionCoach,
  normalizeCoach,
  postSessionCoachCheck,
  putSessionCoach,
  toDisplayText,
  type CoachDTO,
} from '../api';

const props = withDefaults(defineProps<{
  /** 当前会话；`null` = 没打开会话 ⇒ 整颗 pill 只是「关」，任何点击都是 no-op。 */
  sessionId?: string | null;
  /** store 里那份 `session.coach`（`unknown`：收窄在 `normalizeCoach`，不在这里赌形状）。 */
  coach?: unknown;
}>(), {
  // `coach` **不给默认值**：`unknown` 形状的 prop 在 vue 的类型里要求默认值是个工厂函数，
  // 而这里根本不需要同步一个默认——`undefined` 与 `null` 走的是同一条路（`normalizeCoach` 退化成「关」）。
  sessionId: null,
});

/**
 * 把 GET/PUT 的响应体交给宿主写回 store（pill 与面板读同一份，见 `workbench.ts` 的 `sessionCoach`）。
 * 观测方式照 #496：单测不用 `emitted()`（devtools hook 在 `NODE_ENV=production` 下恒空），
 * 事件的效果同时**复述在组件自己的 DOM 上**，所以断言不必依赖 emit 也能钉住。
 */
const emit = defineEmits<{ (e: 'update', coach: CoachDTO): void }>();

const { t } = useI18n();

/** 面板那一档轮询（§8）。 */
const PANEL_POLL_MS = 15_000;
/** 倒计时的本地 1s 时钟：`next_check_at` 是绝对时刻，「还剩多久」是本地算术，不用问服务端。 */
const CLOCK_MS = 1_000;
/** §10.1 的「即将检查」门槛：≤ 1 分钟就不再说分钟数。 */
const SOON_MS = 60_000;
/** 拿不到时刻时的那个占位：**不是** 0、也不是编一个时间（与 #197「不把不可得编成 0」同口径）。 */
const NO_TIME = '—';
/** 面板的四个间隔档（§10.2；后端上限 4 小时、下限 5 分钟，这四档都在区间内）。 */
const INTERVAL_MS = [600_000, 1_200_000, 1_800_000, 3_600_000];

const dto = ref<CoachDTO>(normalizeCoach(props.coach));
// store 的 60s 轮询与 run 终态补拉都会换掉这份 props：以它为准（两条路拿到的都是服务端现值）。
watch(() => props.coach, (raw) => { dto.value = normalizeCoach(raw); });

const open = ref(false);
const busy = ref(false);
const rowError = ref<string | null>(null);
const now = ref(Date.now());
const root = ref<HTMLElement | null>(null);
let panelTimer: ReturnType<typeof setInterval> | null = null;
let clockTimer: ReturnType<typeof setInterval> | null = null;

// ---------------------------------------------------------------- 时钟与格式化

function startClock(): void {
  if (clockTimer !== null) return;
  clockTimer = setInterval(() => { now.value = Date.now(); }, CLOCK_MS);
  (clockTimer as unknown as { unref?: () => void }).unref?.();
}

function stopClock(): void {
  if (clockTimer === null) return;
  clearInterval(clockTimer);
  clockTimer = null;
}

/** 本地时、分两位（`15:12`）；不可解 ⇒ {@link NO_TIME}。 */
function clockText(iso: string | null): string {
  if (!iso) return NO_TIME;
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return NO_TIME;
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** 时长字面量：整小时走 `h`，其余走 `m`（`10m / 20m / 30m / 1h` 就是这条式子的四个取值）。 */
function durationText(ms: number): string {
  if (ms % 3_600_000 === 0) return `${Math.max(1, Math.round(ms / 3_600_000))}h`;
  return `${Math.max(1, Math.round(ms / 60_000))}m`;
}

// ---------------------------------------------------------------- pill 文案（§10.1）

type ChipKey =
  | 'off' | 'waiting' | 'soon' | 'checking' | 'done' | 'blocked' | 'userStop' | 'degraded' | 'escalated' | 'archived';

/** 自动关的那几格：`disabled_reason` → chip 键。 */
const AUTO_OFF: Record<string, ChipKey> = {
  done: 'done', blocked: 'blocked', user_stop: 'userStop', degraded: 'degraded', archived: 'archived',
  // `escalated` 在 §11 里是**自动关**的一态（§10.1 那张表漏了它，§10.5 的文案面却没漏）：
  // 它得有自己的格子——否则 pill 只说「关」、面板也关着不可达，「为什么停」就永久无人知道。
  escalated: 'escalated',
};

/** 距下次检查还剩多久；没有 `next_check_at` ⇒ `null`（不编一个倒计时）。 */
const remainingMs = computed<number | null>(() => {
  const at = Date.parse(dto.value.next_check_at ?? '');
  if (!Number.isFinite(at)) return null;
  return Math.max(0, at - now.value);
});

const chipKey = computed<ChipKey>(() => {
  const c = dto.value;
  if (!c.enabled) {
    // `user_off` / 从没开过 走中性「关」（§10.1：那一态只有左半、没有倒计时）；
    // 其余自动关各有自己的状态词。pill 不自己造没依据的词（`disabled_reason` 不认识 ⇒ 当「关」）。
    return (c.disabled_reason ? AUTO_OFF[c.disabled_reason] : undefined) ?? 'off';
  }
  if (c.state === 'checking') return 'checking';
  // §11 第 9 行：armed 但心跳陈旧 = 判定不可用 —— 与自动关那一族同一个事实、同一个词。
  if (c.state === 'degraded') return 'degraded';
  if (c.state === 'due') return 'soon';
  const left = remainingMs.value;
  if (left !== null && left <= SOON_MS) return 'soon';
  return 'waiting';
});

/**
 * `{left}` 那个数字：有 `next_check_at` 就是剩余整分（§10.1「显示剩余整分」，向上取整，
 * 因为「还剩 11 分 30 秒」说成 11 分会让人以为还能拖一轮）；
 * 没有它（武装了但一个终态 run 都没有，§8：`next_check_at` 就是 `null`）只能报间隔本身——
 * 它读作「空闲满 20m 就判」，与面板那句 hint 同一件事，不是编出来的倒计时。
 */
const countdownText = computed(() => {
  const left = remainingMs.value;
  return durationText(left === null ? dto.value.interval_ms : left);
});

/** 整句：进 `title` / `aria-label`（颜色与位置都不承重，完整口径必须能读出来）。 */
const chipLabel = computed(() => {
  const key = chipKey.value;
  return key === 'waiting'
    ? t('coach.chip.waiting', { left: countdownText.value })
    : t(`coach.chip.${key}`);
});

/** 可见文案的拆法：`off` 只有左半（整句），其余左半是品牌词、右半是状态词/倒计时。 */
const leftText = computed(() => (chipKey.value === 'off' ? chipLabel.value : t('coach.chipPart.brand')));
const rightText = computed(() => (
  chipKey.value === 'waiting'
    ? t('coach.chipPart.waiting', { left: countdownText.value })
    : t(`coach.chipPart.${chipKey.value}`)
));
/** 右半（面板入口）在「关」时不渲染：没有倒计时可言（§10.2 同一条），也没东西可开。 */
const showRight = computed(() => chipKey.value !== 'off');

// ---------------------------------------------------------------- 面板内容（§10.2）

const intervalLabel = computed(() => durationText(dto.value.interval_ms));

const stateText = computed(() => {
  const c = dto.value;
  if (!c.enabled) {
    // 关着：状态格只说「没在跑」+ 是谁把它关的，**不显示倒计时**（没有下次可言）。
    return c.disabled_reason
      ? t('coach.panel.offWithReason', { reason: t(`coach.reason.${c.disabled_reason}`) })
      : t('coach.panel.off');
  }
  const next = clockText(c.next_check_at);
  const count = c.nudge_count;
  if (!c.checked_at || !c.last_verdict) return t('coach.panel.armedNeverJudged', { next, count });
  if (next === NO_TIME) return t('coach.panel.armedNoNext', { last: clockText(c.checked_at), verdict: tVerdict(c.last_verdict), count });
  return t('coach.panel.armed', {
    last: clockText(c.checked_at),
    verdict: tVerdict(c.last_verdict),
    next,
    count,
  });
});

function tVerdict(verdict: CoachDTO['last_verdict']): string {
  return verdict ? t(`coach.state.${verdict}`) : '';
}

// ---------------------------------------------------------------- 请求（一律以响应体为准）

function applyCoach(coach: CoachDTO): void {
  dto.value = coach;
  emit('update', coach);
}

async function runCall(call: () => Promise<{ coach: CoachDTO }>): Promise<void> {
  if (busy.value || !props.sessionId) return;
  busy.value = true;
  rowError.value = null;
  try {
    applyCoach((await call()).coach); // ← 不做乐观更新：写进界面的只有响应体
  } catch (e) {
    // 原状态原样留着（`dto` 一个字节没改）：失败的那次响应没有任何可信内容。
    rowError.value = t('coach.panel.error', { message: toDisplayText(e instanceof Error ? e.message : e) });
  } finally {
    busy.value = false;
  }
}

function onToggle(): void {
  void runCall(() => putSessionCoach(props.sessionId as string, { enabled: !dto.value.enabled }));
}

function onInterval(ms: number): void {
  void runCall(() => putSessionCoach(props.sessionId as string, { interval_ms: ms }));
}

function onCheck(): void {
  void runCall(() => postSessionCoachCheck(props.sessionId as string));
}

// ---------------------------------------------------------------- 面板的 15s 那一档（§8）

function stopPanelPoll(): void {
  if (panelTimer === null) return;
  clearInterval(panelTimer);
  panelTimer = null;
}

async function refreshPanel(): Promise<void> {
  const sid = props.sessionId;
  if (!sid || busy.value) return;
  busy.value = true;
  try {
    applyCoach((await getSessionCoach(sid)).coach);
  } catch {
    // 轮询失败不写错误行：浮层每 15s 敲一次，一次网络抖动不该说话；
    // 服务端真的判不动时说的是 `last_error`（上面状态格会显它），不是这条轮询通路。
  } finally {
    busy.value = false;
  }
}

function togglePanel(): void {
  open.value = !open.value;
  if (open.value) {
    rowError.value = null;
    void refreshPanel(); // §10.2：打开面板即拉一次
    panelTimer = setInterval(() => { void refreshPanel(); }, PANEL_POLL_MS);
    (panelTimer as unknown as { unref?: () => void }).unref?.();
  } else {
    stopPanelPoll(); // 关掉面板即停：短命浮层不许留定时器
  }
}

// ---------------------------------------------------------------- 外点关闭与收摊（照 GitLightBadge）

function onDocPointerDown(event: MouseEvent): void {
  if (!open.value) return;
  if (root.value && event.target instanceof Node && root.value.contains(event.target)) return;
  open.value = false;
  stopPanelPoll();
}

// 换会话：面板是「这个会话的教练」的浮层，跟着关掉（`coach` props 也会跟着换 ⇒ 不留上一份的间隔/建议）。
watch(() => props.sessionId, () => {
  open.value = false;
  rowError.value = null;
  stopPanelPoll();
});

// 1s 时钟只在有倒计时的形态下才需要：关着时一个字节都不动，没必要每秒重渲染一次。
watch(showRight, (on) => (on ? startClock() : stopClock()), { immediate: true });

onMounted(() => {
  if (typeof document !== 'undefined') document.addEventListener('mousedown', onDocPointerDown);
});

onScopeDispose(() => {
  if (typeof document !== 'undefined') document.removeEventListener('mousedown', onDocPointerDown);
  stopPanelPoll();
  stopClock();
});
</script>

<template>
  <!-- 根节点是 <div>（红线①）：两颗 button 全在它里面，顶栏 `header > button` 序列看不见它们。 -->
  <div ref="root" class="relative" data-test="coach-pill">
    <div
      class="flex items-stretch overflow-hidden rounded-md border text-sm"
      :class="dto.enabled ? 'border-black/20 bg-white' : 'border-black/10 bg-black/[0.03] text-black/55'"
    >
      <!-- 左半 = 开关（红线②：这一点只做开关） -->
      <button
        type="button"
        data-test="coach-switch"
        role="switch"
        :aria-checked="dto.enabled ? 'true' : 'false'"
        :aria-label="chipLabel"
        :title="chipLabel"
        :disabled="!sessionId || busy"
        class="px-2 py-0.5 hover:bg-black/5 disabled:opacity-60"
        @click="onToggle"
      >{{ leftText }}</button>
      <!-- 右半 = 状态词 / 倒计时（点它只开面板，不发请求）；`<md` 收掉（红线②的后半句） -->
      <button
        v-if="showRight"
        type="button"
        data-test="coach-countdown"
        class="max-md:hidden border-l border-black/10 px-2 py-0.5 hover:bg-black/5"
        :aria-label="t('coach.panel.openPanel')"
        :aria-expanded="open ? 'true' : 'false'"
        :title="chipLabel"
        @click="togglePanel"
      >{{ rightText }}</button>
    </div>

    <div
      v-if="open"
      class="absolute right-0 z-30 mt-1 w-80 rounded-md border border-black/10 bg-white p-2.5 shadow-lg"
      data-test="coach-panel"
      role="dialog"
      :aria-label="t('coach.panel.aria')"
    >
      <div class="flex items-center justify-between gap-2">
        <p class="text-sm font-medium" data-test="coach-panel-title">{{ t('coach.panel.title') }}</p>
        <button
          type="button"
          data-test="coach-panel-switch"
          role="switch"
          :aria-checked="dto.enabled ? 'true' : 'false'"
          :aria-label="dto.enabled ? t('coach.panel.switchOff') : t('coach.panel.switchOn')"
          :disabled="!sessionId || busy"
          class="rounded-md border border-black/20 px-2 py-0.5 text-sm hover:bg-black/5 disabled:opacity-60"
          @click="onToggle"
        >{{ dto.enabled ? t('coach.panel.switchOff') : t('coach.panel.switchOn') }}</button>
      </div>
      <p class="mt-1 text-[11px] leading-[1.5] text-black/55" data-test="coach-panel-hint">
        {{ t('coach.panel.hint', { interval: intervalLabel }) }}
      </p>

      <dl class="mt-2 space-y-1.5 text-sm">
        <!-- 四格之一：状态（armed 给全账：上次判定/判了什么/下次时刻/今天几次；关着只说没在跑 + 原因） -->
        <div class="flex gap-2">
          <dt class="w-10 shrink-0 text-black/45">{{ t('coach.panel.stateLabel') }}</dt>
          <dd data-test="coach-state" class="min-w-0 break-words">
            {{ stateText }}
            <!-- 服务端那句 `last_error` 原样透传（§3：面板可见，不许静默；不是前端造的文案，不翻译） -->
            <span v-if="dto.last_error" class="block text-[11px] text-black/45">{{ dto.last_error }}</span>
          </dd>
        </div>
        <!-- 四格之二：建议（判定给的那一句，原样；没有就整行不出） -->
        <div v-if="dto.last_advice" class="flex gap-2">
          <dt class="w-10 shrink-0 text-black/45">{{ t('coach.panel.adviceLabel') }}</dt>
          <dd data-test="coach-advice" class="min-w-0 break-words">{{ dto.last_advice }}</dd>
        </div>
        <!-- 四格之三 + 四：间隔四档、现在检查一次（间隔只由 PUT 响应决定，点下去不代表已改成） -->
        <div class="flex items-center gap-2">
          <dt class="w-10 shrink-0 text-black/45">{{ t('coach.panel.intervalLabel') }}</dt>
          <dd data-test="coach-interval" class="flex flex-wrap items-center gap-1">
            <button
              v-for="ms in INTERVAL_MS"
              :key="ms"
              type="button"
              data-test="coach-interval-option"
              :data-ms="ms"
              :aria-pressed="ms === dto.interval_ms ? 'true' : 'false'"
              :disabled="!sessionId || busy"
              class="rounded border px-1.5 py-0.5 text-[12px]"
              :class="ms === dto.interval_ms ? 'border-black/30 bg-black/[0.06]' : 'border-black/10 hover:bg-black/5'"
              @click="onInterval(ms)"
            >{{ durationText(ms) }}</button>
          </dd>
          <button
            type="button"
            data-test="coach-check"
            class="ml-auto rounded-md border border-black/20 px-2 py-0.5 text-sm hover:bg-black/5 disabled:opacity-50"
            :disabled="!sessionId || !dto.enabled || busy"
            :title="dto.enabled ? t('coach.panel.checkHint') : t('coach.panel.checkOffHint')"
            @click="onCheck"
          >{{ t('coach.panel.checkNow') }}</button>
        </div>
      </dl>

      <!-- 失败那一行：只在真失败时出，且原状态一个字节没改（开关不会被画成已开） -->
      <p v-if="rowError" class="mt-2 text-[11px] text-red-600" data-test="coach-error">{{ rowError }}</p>
    </div>
  </div>
</template>
