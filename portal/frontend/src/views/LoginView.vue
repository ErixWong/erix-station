<script setup lang="ts">
// 登录页：观感对齐旧 index.html renderLogin() 的 Bootstrap 登录卡（居中卡、品牌绿主按钮）。
// 字段/按钮文案/错误展示位置保持逐字等价。
// issue #101 P1：用户可见文案走 i18n（login.*，zh-CN/en 逐字等价），卡片右上角挂语言切换菜单。
// 注意：错误提示 auth.error 来自 auth store（P2 归 errors.*），本阶段保持原样。
// #1220 identifier-first：登录页分两步（同一张卡）——
//   ① identify：只收登录名 →「下一步」调 `auth.preflight(login)`；
//   ② methods：按后端 `required` 渲染必填项（口令 / 邮箱码 / TOTP），**没有任何勾选框**。
// 「登录」一次点击**串现有两步 API**：先 `login()` 拿 pending，再按 `required` 与 `verified` 的
// 差集把已填的码依次提交（`submitTotp` / `submitEmailCode`）；还没过齐就不切屏，只标出「还需…」并聚焦。
// 旧的 `factor` / `choiceMethods` / `switchFactor` / 三勾选框已删。
import { ref, nextTick, computed, watch, onUnmounted } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { useAuthStore, afterLoginRoute } from '../stores/auth';
// 工单 feat-261211-05（issue #1034）：忘记口令的两步重设（独立 store，不挤登录 store）。
import { usePasswordResetStore } from '../stores/passwordReset';
import { useSiteStore } from '../stores/site';
import { hasNoSeat } from '../lib/seat';
// feat-261202-01：判「这是不是用户面」只认**正面证据**（`userBaseUrl` 命中当前 host），与 router 同一口径。
import { isOnUserHost } from '../lib/hostGate';
import LocaleSwitch from '../components/LocaleSwitch.vue';

const { t } = useI18n();
const router = useRouter();
const route = useRoute();
const auth = useAuthStore();
const site = useSiteStore();

// 2026-11-06：**入口提示**。管理台是独立 host（`admin.<伞域>:9443`），而登录 cookie 是 host-only 的
// （`#6` 的隔离设计）⇒ 「在用户面登录了管理员账号」会被送到这里、且**还要再登录一次**。
// 不解释一句，用户看到的就是「我明明刚登录过，怎么又让我登」。判据只读 `/api/site` 的管理台公开 URL，
// 拿不到就不显示（fail-open，与 host 闸同口径）。
const isAdminEntry = computed(() => {
  const base = site.info?.adminBaseUrl;
  if (typeof base !== 'string') return false;
  try {
    return new URL(base).hostname.toLowerCase() === window.location.hostname.toLowerCase();
  } catch {
    return false;
  }
});
/**
 * 「这是用户面」的**正面证据**（`userBaseUrl` 的 hostname 命中当前地址栏）。
 *
 * 为什么不写成「不是管理台 ⇒ 就是用户面」（feat-261202-01 评审 blocker）：`/api/site` 只按面下发，
 * 管理台面拿不到 `adminBaseUrl` 时（端点抖动 / 形状不对）`isAdminEntry` 也为假，那种写法会把
 * **管理台的无工位管理员**当成用户面用户登出——管理台最常见的账号直接登不进来。判不出就放行（fail-open）。
 */
const onUserFace = computed(() => isOnUserHost(window.location.origin, site.info?.userBaseUrl));
void site.ensureSite();

// 2026-11-06（真机环）：**管理台入口只接受管理员**。
// 反例：在 `admin.<伞域>:9443` 用 FDE 账号登录 ⇒ 会话 cookie 种在**管理台 host**（host-only），
// 而 FDE 的落地页是 `/`（用户面 `station.<伞域>`）⇒ 跳过去立刻 401 ⇒ 又回登录页 ⇒
// 「登录成功却用不了」的来回重定向。这里直接拦住并说清楚，而不是把人送进那个环。
const entryRoleError = ref('');
async function guardEntryRole(): Promise<boolean> {
  if (!auth.user) return true;
  // 判面要先有站点信息（`ensureSite` 永不抛、已有值时不发请求；失败 ⇒ null ⇒ 面未知 ⇒ 下面两条都不动作）。
  await site.ensureSite();
  // ① 管理台入口：只接受管理员（否则会话种在管理台 host，而 FDE 落地页在用户面 ⇒ 立刻 401 被踢回）。
  if (isAdminEntry.value) {
    // 切片 1（迁移 0064）：管理员判据是 `is_admin === true`（roles.is_admin）。
    if (auth.user.is_admin === true) return true;
    const message = t('login.adminEntryFdeOnly');
    await auth.logout();          // 清本地态（管理台 host 上那个会话对用户面无效，留着只会再触发跳转）
    entryRoleError.value = message; // logout 之后设，免得被它清掉
    return false;
  }
  // ② 用户面：**无工位**（admin 与 fde 都算，#648）在这里没有任何可用功能（工作台每条 API 都会因缺
  //   fde_name 而 500/400）。两面严格隔离 ⇒ 不再把他送去管理台，只登出 + 一句**不带管理台地址**的提示。
  //   ⚠ 只在**确认是用户面**时执行（评审 blocker）：面未知时放行，否则管理台的无工位管理员会被误登出。
  if (onUserFace.value && hasNoSeat(auth.user)) {
    const message = t('login.workbenchEntrySeatlessAdmin');
    await auth.logout();
    entryRoleError.value = message;
    return false;
  }
  return true;
}

// 登录守卫携带的 redirect 回跳（如未登录访问 /session/<id> 深链）；仅允许站内路径。
function loginRedirect(): string {
  const r = route.query.redirect;
  return typeof r === 'string' && r.startsWith('/') ? r : afterLoginRoute(auth.user!);
}
const login = ref('');
const password = ref('');
const passwordInput = ref<HTMLInputElement | null>(null);
const code = ref('');
const totpInput = ref<HTMLInputElement | null>(null);
const emailCode = ref('');
const emailInput = ref<HTMLInputElement | null>(null);

/**
 * #1220 identifier-first：必填项**完全由后端 `required` 驱动**（preflight 给、pending 响应覆盖），
 * 界面不再有任何勾选框。三项各自是否渲染只看 `auth.required` 里有没有它。
 */
const hasPassword = computed(() => auth.required.includes('password'));
const hasTotp = computed(() => auth.required.includes('totp'));
const hasEmailCode = computed(() => auth.required.includes('email_code'));
/** 一次点击会串多步 API（口令 → 码 → 码）：「下一步」「登录」「发送验证码」互斥，防重入。 */
const submitting = ref(false);

/** 因素 key → 界面上那块的名字（「还需：…」与 i18n 的**唯一**映射点）。 */
function factorLabel(factor: string): string {
  if (factor === 'password') return t('login.password');
  if (factor === 'email_code') return t('login.emailCodeLabel');
  if (factor === 'totp') return t('login.totpLabel');
  return factor;
}

/** 还缺什么（顺序沿用后端 `required`）——「不切屏」时那句提示读它。 */
const stillRequiredText = computed(() => {
  // 只在**已经过了第一步（pending 在手）**时才说「还需：…」：methods 刚进屏、或第一步就被拒
  // （401 invalid_credentials / 429…）时什么也没建立，此时列缺项只是噪音（`missingFactors` 本身按
  // #1220 契约为「不依赖 pendingToken」，所以这道闸在视图这一层）。
  if (!auth.pendingToken) return '';
  const missing = auth.missingFactors;
  if (missing.length === 0) return '';
  return t('login.stillRequired', { factors: missing.map(factorLabel).join(' / ') });
});

/** 收到会话就收摊：入口角色闸 → 跳落地页。返回「是不是已经处理完了」。 */
async function finishIfAuthenticated(): Promise<boolean> {
  if (!auth.user) return false;
  if (!(await guardEntryRole())) return true;
  router.replace(loginRedirect());
  return true;
}

/** 第一步真正要发的口令：#1220 只有 `required` 含 `password` 才带值；否则空串走免口令（判据全在服务端）。 */
function passwordForLogin(): string {
  return hasPassword.value ? password.value : '';
}

/** 识别步（identify）：「下一步」提交登录名 → preflight。失败错误由 store 落进 `auth.error`。 */
async function onIdentifySubmit() {
  if (submitting.value) return;
  submitting.value = true;
  try {
    await auth.preflight(login.value);
  } finally {
    submitting.value = false;
  }
}

/** 清掉视图里的口令/码输入（登录名 `login` 不动：人正在识别步打字，或者刚被回退到识别步）。 */
function clearFactorInputs() {
  password.value = '';
  code.value = '';
  emailCode.value = '';
}

/** 「换账号」：store 完整复位（回 identify），并清掉视图里的口令/码输入。 */
function onChangeAccount() {
  auth.resetAll();
  clearFactorInputs();
}

/**
 * #1220 评审返修：**任何**路径回到识别步（不只「换账号」——`pending_expired` / 会话过期 / 登录成功都走
 * `resetAll()`）都要把口令/验证码从内存里清掉。否则回 identify 再重新 preflight 进 methods 时，
 * 上一个人（或上一轮）的旧验证码会原样回到输入框里——那是别人的凭证痕迹。
 * 只在 stage 真的发生迁移（methods → identify）时清：进屏时 stage 本就是 identify，不能白清一次。
 */
watch(
  () => auth.stage,
  (stage, previous) => {
    if (stage === 'identify' && previous === 'methods') clearFactorInputs();
  },
);

/** 把光标交给第一个还缺的因素（没得聚焦就什么都不做）。 */
async function focusFirstMissing(): Promise<void> {
  const missing = auth.missingFactors;
  await nextTick();
  for (const factor of missing) {
    // 口令块在 pending 建立后锁住（只补码），锁着的不聚焦。
    if (factor === 'password' && hasPassword.value && !auth.pendingToken) {
      passwordInput.value?.focus();
      return;
    }
    if (factor === 'totp' && hasTotp.value) {
      totpInput.value?.focus();
      return;
    }
    if (factor === 'email_code' && hasEmailCode.value) {
      emailInput.value?.focus();
      return;
    }
  }
}

/**
 * 按「还缺什么」把手上**已经填了**的码依次提交，直到拿到会话或没有可提交的。
 * 合取语义（#1214）：一次点击就可能连着过 TOTP 与邮箱码两项；某一步失败（码错 / 限流）立刻停手，
 * 错误照常展示在卡片底部那条 `role="alert"`。
 */
async function submitAvailableCodes(): Promise<void> {
  for (let pass = 0; pass < 2; pass += 1) {
    const missing = auth.missingFactors;
    if (missing.length === 0) break;
    let submitted = false;
    if (missing.includes('totp') && hasTotp.value && code.value.trim() !== '') {
      await auth.submitTotp(code.value);
      submitted = true;
      if (await finishIfAuthenticated()) return;
      if (auth.error) return;
    }
    if (missing.includes('email_code') && hasEmailCode.value && emailCode.value.trim() !== '') {
      await auth.submitEmailCode(emailCode.value);
      submitted = true;
      if (await finishIfAuthenticated()) return;
      if (auth.error) return;
    }
    if (!submitted) break;
  }
  if (!auth.user) await focusFirstMissing();
}

/**
 * 「登录」一次点击串现有两步 API（#1220 identifier-first + #1214 合取）：
 *   ① 还没有 pending ⇒ 用 `auth.preflightLogin` 与（`required` 含 password 时的）口令跑 `auth.login()`；
 *   ② pending 在手 ⇒ 按 `required` 与 `verified` 的差集，把**已经填了**的码依次提交；
 *   ③ 还没过齐 ⇒ **不切屏**：同一张卡上聚焦仍缺的输入框 + 一句「还需：…」。
 */
async function onLoginSubmit() {
  if (submitting.value) return;
  submitting.value = true;
  try {
    if (!auth.pendingToken) {
      await auth.login(auth.preflightLogin, passwordForLogin());
      if (await finishIfAuthenticated()) return;
      // 第一步就被拒（401 / 429 / 503…）：错误行已经写进 `auth.error`，什么也别做。
      if (!auth.pendingToken) return;
    }
    await submitAvailableCodes();
  } finally {
    submitting.value = false;
  }
}

/**
 * 邮箱码块里的「发送验证码 / 重发验证码」（#1214/#1220）：没有 pending 时**先跑第一步**（用当前口令 /
 * 免口令，登录名取 preflight 记下的那个）拿到 pending，再调 resend；第一步失败就**不发信**
 * （错误照常展示，由卡片底部那条 alert 说）。
 */
async function onEmailSend() {
  if (submitting.value) return;
  submitting.value = true;
  try {
    if (!auth.pendingToken) {
      await auth.login(auth.preflightLogin, passwordForLogin());
      if (await finishIfAuthenticated()) return;
      if (!auth.pendingToken) return;
    }
    // 手上还没有码 ⇒ `requestEmailCode`（第一封由它发，不重入）；已经有 ⇒ 走重发。
    if (auth.emailSent) await auth.resendEmailCode();
    else await auth.requestEmailCode();
  } finally {
    submitting.value = false;
  }
}

/**
 * 邮箱码有效期（分钟，至少 1）：**只从服务端给的秒数换算**（`email_code_ttl_seconds`）。
 * 服务端没给（旧后端 / 脏值）⇒ `0` ⇒ 那句话整句不渲染——宁可不写，也不写一个可能与
 * `EMAIL_CODE_TTL_SECONDS` 不符的数字（默认 600s ⇒ 10 分钟）。
 */
const emailCodeTtlMinutes = computed(() => {
  const secs = auth.emailCodeTtlSeconds;
  if (typeof secs !== 'number' || !(secs > 0)) return 0;
  return Math.max(1, Math.round(secs / 60));
});

/**
 * 按钮文案：发信失败 ⇒ 「重新发送」（且不受冷却限制，§2.3b 评审返修 ①：此时服务端还没有码行）；
 * 冷却中 ⇒ 「{n} 秒后可重发」；还没发过第一封 ⇒ 「发送验证码」；其余 ⇒ 「重发验证码」。
 */
const resendLabel = computed(() => {
  if (auth.sendFailed) return t('login.emailResendFailed');
  if (auth.cooldownSeconds > 0) return t('login.emailResendIn', { seconds: auth.cooldownSeconds });
  return auth.emailSent ? t('login.emailResend') : t('login.emailSend');
});

// 冷却倒计时：秒数由 store 持有（服务端 `resend_after` / `Retry-After`），这里只负责每秒滴答。
// 为什么计时器在视图：store 不该持有 setInterval（换页/登出后没人清），而按钮只在本视图存在。
let cooldownTimer: ReturnType<typeof setInterval> | null = null;
function stopCooldownTicker() {
  if (cooldownTimer !== null) {
    clearInterval(cooldownTimer);
    cooldownTimer = null;
  }
}
watch(
  () => auth.cooldownSeconds,
  (seconds) => {
    if (seconds <= 0) {
      stopCooldownTicker();
      return;
    }
    if (cooldownTimer !== null) return; // 已在滴答：不重置相位
    cooldownTimer = setInterval(() => {
      auth.tickCooldown();
      if (auth.cooldownSeconds <= 0) stopCooldownTicker();
    }, 1000);
  },
  // immediate：进屏时就带着冷却（上一个视图实例留下的秒数）也要能自己走完，不能卡成永久禁用。
  { immediate: true },
);
onUnmounted(stopCooldownTicker);

// ---- 工单 feat-261211-05（issue #1034）：「忘记口令」两步重设 ----
// 流程状态全在 `stores/passwordReset.ts`（独立 store，理由见那个文件的头注释）。这里只做四件事：
//   ① 面板开关（`resetPanelOpen` 是**纯视图态**：「现在看的是重设面还是登录面」不是应用状态，
//      不进 store 才不会与 `auth.pendingToken`（登录第二步）拼出「两个第二步」那种脏组合）；
//   ② 四个输入框的绑定；
//   ③ 确认口令不一致时**就地拦**（不发那次必然 400 的往返）；
//   ④ 429 冷却的每秒滴答（计时器在视图、秒数在 store，与上面 `auth.cooldownSeconds` 完全同口径）。
const reset = usePasswordResetStore();
const resetPanelOpen = ref(false);
const resetLogin = ref('');
const resetCode = ref('');
const resetNew = ref('');
const resetConfirm = ref('');
/** 口令不一致只在**用户已经试过提交**之后说（一边打词一边飘红是噪音，不是信息）。 */
const mismatchShown = ref(false);
const resetMismatch = computed(() => mismatchShown.value && resetNew.value !== resetConfirm.value);
/** 重设成功后回到登录表单时的那句提示（一次性：打开重设面板时清掉）。 */
const resetDoneNotice = ref('');

function openResetPanel() {
  reset.startReset();
  // 登录名带上已经输入的那一个：多数人是输错口令才发现要重设，登录名那一项本来就是对的。
  resetLogin.value = login.value;
  clearResetInputs();
  resetDoneNotice.value = '';
  resetPanelOpen.value = true;
}

/**
 * 清空重设面板上的四项输入与不一致旗标（评审返修 ②）。
 *
 * 为什么必须清：面板只是被 `v-if` 藏起来，组件还挂载着 —— 验证码与新口令会**留在内存里**。
 * 「关掉面板 → 别人过来用这台机器」这种场景下，那是最不该留的东西。打开与关闭两条路径都调它。
 */
function clearResetInputs() {
  resetCode.value = '';
  resetNew.value = '';
  resetConfirm.value = '';
  mismatchShown.value = false;
}

function closeResetPanel() {
  resetPanelOpen.value = false;
  reset.closeReset();
  clearResetInputs();
  stopResetCooldownTicker();
}

async function onResetRequest() {
  await reset.requestReset(resetLogin.value.trim());
}

/**
 * 第二步提交。两件事按顺序做：
 *   ① 两个新口令不一致 ⇒ **就地拦**、不发请求（后端最多回一个 400 `validation_failed`，而这一次往返
 *      对用户没有任何信息量——两个框里写的不一样，前端已经知道了）；
 *   ② 成功 ⇒ 关面板、回登录表单，并给一句「口令已重设，请用新口令登录」。
 *      **不自动登录**：这一步已经把该账号的**全部旧会话**吊销了，能用的只有「用户拿新口令重登」。
 */
async function onResetVerify() {
  if (resetNew.value !== resetConfirm.value) {
    mismatchShown.value = true;
    return;
  }
  const ok = await reset.verifyReset({
    login: resetLogin.value.trim(),
    code: resetCode.value.trim(),
    newPassword: resetNew.value,
  });
  if (!ok) return;
  resetDoneNotice.value = t('passwordReset.done');
  resetPanelOpen.value = false;
  reset.closeReset();
  clearResetInputs();
  stopResetCooldownTicker();
  // 登录表单里的旧口令已经没有意义（旧会话全被吊销），留着只会让人拿它再撞一次登录。
  password.value = '';
  login.value = resetLogin.value;
}

// 429 冷却倒计时：秒数由 store 持有（`Retry-After`），这里只负责每秒滴答（计时器不进 store 的理由与
// 上面 `cooldownTimer` 完全一样）。面板关掉时就停：面板不在屏上，没人看那个数字。
let resetCooldownTimer: ReturnType<typeof setInterval> | null = null;
function stopResetCooldownTicker() {
  if (resetCooldownTimer !== null) {
    clearInterval(resetCooldownTimer);
    resetCooldownTimer = null;
  }
}
watch(
  () => reset.resetCooldownSeconds,
  (seconds) => {
    if (seconds <= 0) {
      stopResetCooldownTicker();
      return;
    }
    if (resetCooldownTimer !== null) return; // 已在滴答：不重置相位
    resetCooldownTimer = setInterval(() => {
      reset.tickResetCooldown();
      if (reset.resetCooldownSeconds <= 0) stopResetCooldownTicker();
    }, 1000);
  },
  { immediate: true },
);
onUnmounted(stopResetCooldownTicker);
</script>

<template>
  <div class="min-h-screen flex items-start md:items-center justify-center bg-white px-3 py-12">
    <div class="w-full max-w-[22rem] rounded-lg border border-black/10 bg-white shadow-sm">
      <div class="p-4">
        <!-- 卡片头部：标题 + 语言切换（flex 头部，不遮挡表单） -->
        <div class="flex items-start justify-between gap-2 mb-3">
          <h2 class="text-xl font-medium">{{ t('login.title') }}</h2>
          <LocaleSwitch />
        </div>

        <!-- 入口提示（2026-11-06）：管理台入口 + 工作台入口是两个登录态，说清楚免得「刚登录又要登录」 -->
        <p v-if="isAdminEntry" data-test="login-entry-notice" class="mb-3 rounded-md bg-black/[0.03] px-3 py-2 text-xs leading-relaxed text-black/60">
          {{ t('login.adminEntryNotice') }}
        </p>
        <p v-if="entryRoleError" data-test="login-entry-role-error" class="syserr mb-3 text-xs" role="alert">
          {{ entryRoleError }}
        </p>

        <!-- 工单 feat-261211-05（issue #1034）：「忘记口令」就在**登录卡内**切面板，不新开路由/新页面
             （重设完还要回到同一张卡上的登录表单，新开一路反而要把人再送一次）。面板与下面的
             登录/二因素表单**互斥**（`v-if` / `v-else`）：面板在屏上时登录 form 根本不渲染，所以
             `wrapper.find('form')` 这类按结构定位的既有断言不会被新面板干扰。
             ⚠ 面板里的非错误类提示一律 `role="status"`，不用 `role="alert"`：既有断言用
             `find('[role="alert"]')` 取**第一个** alert（上面那条入口提示 + 下面那条 `auth.error`）。 -->
        <div v-if="resetPanelOpen" data-test="forgot-password-panel">
          <!-- 第一步：只要登录名。⚠ 这个端点**恒 200**（防枚举）⇒ 第二步顶部的文案只能说
               「如果该账号存在并绑定了邮箱，验证码已发出」。 -->
          <form v-if="reset.resetStep === 'request'" @submit.prevent="onResetRequest">
            <p class="text-sm font-medium mb-1">{{ t('passwordReset.requestTitle') }}</p>
            <p class="text-black/50 text-sm mb-3">{{ t('passwordReset.requestHint') }}</p>
            <label class="block text-xs text-black/50 mb-1" for="resetLogin">{{ t('passwordReset.loginLabel') }}</label>
            <input
              id="resetLogin" data-test="forgot-password-login" v-model="resetLogin"
              autocomplete="username" :placeholder="t('passwordReset.loginPlaceholder')"
              class="w-full rounded-md border border-black/20 px-3 py-1.5 mb-3 focus:outline-none focus:ring-2 focus:ring-brand/40 focus:border-brand"
            >
            <button
              type="submit" data-test="forgot-password-submit" :disabled="reset.resetting"
              class="w-full rounded-md bg-brand hover:bg-brand-hover active:bg-brand-active text-white py-1.5 disabled:opacity-75"
            >{{ reset.resetting ? t('passwordReset.submitting') : t('passwordReset.submit') }}</button>
            <button
              type="button" data-test="forgot-password-back" :disabled="reset.resetting"
              class="w-full rounded-md border border-black/20 text-black/80 py-1.5 mt-2 hover:bg-black/5 disabled:opacity-60"
              @click="closeResetPanel()"
            >{{ t('passwordReset.back') }}</button>
          </form>
          <!-- 第二步：6 位验证码 + 新口令 + 确认新口令。确认不一致由 `resetMismatch` 就地挡。 -->
          <form v-else @submit.prevent="onResetVerify">
            <p class="text-sm font-medium mb-1">{{ t('passwordReset.verifyTitle') }}</p>
            <p data-test="forgot-password-code-sent" role="status" class="text-black/50 text-sm mb-2">
              {{ t('passwordReset.codeSent') }}
            </p>
            <p class="text-black/50 text-sm mb-3">{{ t('passwordReset.verifyHint') }}</p>
            <label class="block text-xs text-black/50 mb-1" for="resetCode">{{ t('passwordReset.codeLabel') }}</label>
            <input
              id="resetCode" data-test="forgot-password-code" v-model="resetCode"
              inputmode="numeric" maxlength="6" autocomplete="one-time-code"
              class="w-full rounded-md border border-black/20 px-3 py-1.5 mb-3 focus:outline-none focus:ring-2 focus:ring-brand/40 focus:border-brand"
            >
            <label class="block text-xs text-black/50 mb-1" for="resetNew">{{ t('passwordReset.newPasswordLabel') }}</label>
            <input
              id="resetNew" data-test="forgot-password-new" v-model="resetNew"
              type="password" autocomplete="new-password"
              class="w-full rounded-md border border-black/20 px-3 py-1.5 mb-3 focus:outline-none focus:ring-2 focus:ring-brand/40 focus:border-brand"
            >
            <label class="block text-xs text-black/50 mb-1" for="resetConfirm">{{ t('passwordReset.confirmPasswordLabel') }}</label>
            <input
              id="resetConfirm" data-test="forgot-password-confirm" v-model="resetConfirm"
              type="password" autocomplete="new-password"
              class="w-full rounded-md border border-black/20 px-3 py-1.5 mb-3 focus:outline-none focus:ring-2 focus:ring-brand/40 focus:border-brand"
            >
            <p v-if="resetMismatch" data-test="forgot-password-mismatch" role="alert" class="text-red-600 text-sm mb-3 -mt-1">
              {{ t('passwordReset.mismatch') }}
            </p>
            <button
              type="submit" data-test="forgot-password-submit" :disabled="reset.resetting"
              class="w-full rounded-md bg-brand hover:bg-brand-hover active:bg-brand-active text-white py-1.5 disabled:opacity-75"
            >{{ reset.resetting ? t('passwordReset.submitting') : t('passwordReset.verifySubmit') }}</button>
            <button
              type="button" data-test="forgot-password-back" :disabled="reset.resetting"
              class="w-full rounded-md border border-black/20 text-black/80 py-1.5 mt-2 hover:bg-black/5 disabled:opacity-60"
              @click="closeResetPanel()"
            >{{ t('passwordReset.back') }}</button>
          </form>
          <!-- 两步共用的失败行：限流时只说「等多少秒」（数字来自 `Retry-After`），其余说 store 已本地化的
               失败文案。两者不会同时出现（有 `Retry-After` 时 store 不另写一条 `resetError`）。 -->
          <p v-if="reset.resetCooldownSeconds > 0" data-test="forgot-password-cooldown" role="status" class="text-black/60 text-sm mt-2 mb-0">
            {{ t('passwordReset.cooldown', { seconds: reset.resetCooldownSeconds }) }}
          </p>
          <p v-if="reset.resetError" data-test="forgot-password-error" role="alert" class="text-red-600 text-sm mt-2 mb-0">
            {{ reset.resetError }}
          </p>
        </div>

        <!-- 登录面：面板在屏上时整块隐掉（与上面的 `v-if="resetPanelOpen"` 互斥）。 -->
        <template v-else>
        <!-- 重设成功后的落点：回到登录表单 + 一句「请用新口令登录」（**不自动登录**：旧会话已被吊销）。
             它挂在 `<template v-else>` **内部**：这是「登录表单上方的一条提示」，不是与登录表单并列的
             第三种界面态（写成 `v-else-if` 会让提示把登录表单顶掉，人就没地方输入新口令了）。 -->
        <p v-if="resetDoneNotice" data-test="password-reset-done" role="status" class="text-sm text-emerald-700 mb-3">
          {{ resetDoneNotice }}
        </p>

        <!-- #1220 identifier-first：两张子形态共享同一张卡 —— 识别（只要登录名）→ 必填项（按后端 required 渲染）。
             界面**没有任何勾选框**：哪些因素要过由服务端 preflight 的 `required` 决定（pending 响应会覆盖它）。 -->
        <!-- 第一步（identify）：登录名 + 「下一步」（preflight）。忘记口令入口原样保留。 -->
        <form v-if="auth.stage === 'identify'" @submit.prevent="onIdentifySubmit">
          <label class="block text-xs text-black/50 mb-1" for="loginName">{{ t('login.loginName') }}</label>
          <input
            id="loginName" data-test="login-name" v-model="login" autocomplete="username"
            class="w-full rounded-md border border-black/20 px-3 py-1.5 mb-3 focus:outline-none focus:ring-2 focus:ring-brand/40 focus:border-brand"
          >
          <button
            type="submit" data-test="login-next" :disabled="auth.loading || submitting"
            class="w-full rounded-md bg-brand hover:bg-brand-hover active:bg-brand-active text-white py-1.5 disabled:opacity-75"
          >{{ auth.loading || submitting ? t('login.submitting') : t('login.next') }}</button>

          <!-- 工单 feat-261211-05（issue #1034）：忘记口令入口。`auth.loading` 时禁用（提交中不插队）。
               用 `<button type="button">` 而不是 `<a href>`：点了不换路由，只切卡片内的面板。 -->
          <button
            type="button" data-test="forgot-password-link" :disabled="auth.loading"
            class="w-full text-black/60 text-sm py-1.5 mt-1 underline hover:text-black"
            @click="openResetPanel()"
          >{{ t('passwordReset.link') }}</button>
        </form>

        <!-- 第二步（methods）：当前登录名 + 「换账号」，下面按 `auth.required` 渲染必填项输入块。 -->
        <template v-else>
          <div class="mb-3 flex items-start justify-between gap-2">
            <div class="min-w-0">
              <p class="text-sm font-medium break-all" data-test="login-preflight-login">{{ auth.preflightLogin }}</p>
              <p class="text-black/50 text-xs" data-test="login-methods-title">{{ t('login.methodsTitle') }}</p>
            </div>
            <button
              type="button" data-test="login-change-account" :disabled="auth.loading || submitting"
              class="shrink-0 text-black/60 text-sm underline hover:text-black disabled:opacity-60"
              @click="onChangeAccount()"
            >{{ t('login.changeAccount') }}</button>
          </div>

          <form @submit.prevent="onLoginSubmit">
            <!-- 口令块（required 含 password 才渲染）。pending 一建立就锁住：只补码，不重输口令。 -->
            <template v-if="hasPassword">
              <label class="block text-xs text-black/50 mb-1" for="loginPass">{{ t('login.password') }}</label>
              <input
                id="loginPass" ref="passwordInput" data-test="login-password" v-model="password" type="password" autocomplete="current-password"
                :disabled="!!auth.pendingToken"
                class="w-full rounded-md border border-black/20 px-3 py-1.5 mb-3 focus:outline-none focus:ring-2 focus:ring-brand/40 focus:border-brand disabled:opacity-60"
              >
              <p
                v-if="auth.pendingToken"
                data-test="password-locked"
                class="text-black/50 text-xs mb-3 -mt-2"
              >{{ t('login.passwordVerified') }}</p>
            </template>

            <!-- 邮箱验证码块（required 含 email_code 才渲染）。第一步一封邮件都不发：第一条码只由这里的按钮发出去。 -->
            <template v-if="hasEmailCode">
              <div data-test="email-block" class="mb-3 rounded-md border border-black/10 p-2">
                <label class="block text-xs text-black/50 mb-1" for="emailCode">{{ t('login.emailCodeLabel') }}</label>
                <input
                  id="emailCode" ref="emailInput" v-model="emailCode" data-test="email-code-input"
                  :disabled="auth.emailSending"
                  inputmode="numeric" maxlength="6" autocomplete="one-time-code"
                  class="w-full rounded-md border border-black/20 px-3 py-1.5 mb-2 focus:outline-none focus:ring-2 focus:ring-brand/40 focus:border-brand disabled:opacity-60"
                >
                <!-- 2026-11-10：有效期写在页面上。分钟数来自服务端 `email_code_ttl_seconds`，缺省整句不出。 -->
                <p
                  v-if="emailCodeTtlMinutes > 0"
                  data-test="emailCodeTtl"
                  class="text-black/50 text-xs mb-2"
                >{{ t('login.emailCodeTtl', { minutes: emailCodeTtlMinutes }) }}</p>
                <p v-if="auth.emailSending" data-test="emailSendingHint" class="text-black/50 text-xs mb-2">
                  {{ t('login.emailSending') }}
                </p>
                <p v-else-if="auth.emailSent" data-test="emailSentHint" class="text-black/50 text-xs mb-2">
                  {{ auth.emailHint ? t('login.emailStepHint', { email: auth.emailHint }) : t('login.emailSentGeneric') }}
                </p>
                <button
                  id="emailResend" type="button"
                  :disabled="auth.loading || submitting || auth.emailSending || (!auth.sendFailed && auth.cooldownSeconds > 0)"
                  class="w-full rounded-md border border-black/20 text-black/80 py-1.5 hover:bg-black/5 disabled:opacity-75"
                  @click="onEmailSend"
                >{{ resendLabel }}</button>
              </div>
            </template>

            <!-- 验证器（TOTP）块（required 含 totp 才渲染）。 -->
            <template v-if="hasTotp">
              <div data-test="totp-block" class="mb-3 rounded-md border border-black/10 p-2">
                <p class="text-black/50 text-xs mb-1">{{ t('login.totpHint') }}</p>
                <label class="block text-xs text-black/50 mb-1" for="totpCode">{{ t('login.totpLabel') }}</label>
                <input
                  id="totpCode" ref="totpInput" v-model="code" data-test="totp-code-input"
                  inputmode="numeric" maxlength="6" autocomplete="one-time-code"
                  class="w-full rounded-md border border-black/20 px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-brand/40 focus:border-brand"
                >
              </div>
            </template>

            <!-- 还没过齐时的那句「还需：…」（`role="status"`，不与下面那条 `role="alert"` 抢位置）。 -->
            <p
              v-if="stillRequiredText"
              data-test="login-still-required"
              role="status"
              class="text-black/60 text-sm mb-2"
            >{{ stillRequiredText }}</p>

            <button
              type="submit" data-test="login-submit" :disabled="auth.loading || submitting"
              class="w-full rounded-md bg-brand hover:bg-brand-hover active:bg-brand-active text-white py-1.5 disabled:opacity-75"
            >{{ submitting ? t('login.submitting') : t('login.submit') }}</button>

            <!-- 工单 feat-261211-05（issue #1034）：忘记口令入口。`auth.loading` 时禁用（提交中不插队）。
                 用 `<button type="button">` 而不是 `<a href>`：点了不换路由，只切卡片内的面板。 -->
            <button
              type="button" data-test="forgot-password-link" :disabled="auth.loading"
              class="w-full text-black/60 text-sm py-1.5 mt-1 underline hover:text-black"
              @click="openResetPanel()"
            >{{ t('passwordReset.link') }}</button>
          </form>
        </template>

        <p class="text-red-600 text-sm mt-3 mb-0" role="alert">{{ auth.error }}</p>
        </template>
        <!-- ↑ 闭合上面的 `<template v-else>`（工单 feat-261211-05）：登录面（含 `auth.error`）这一整块
             在面板在屏上时隐掉（面板自带一条 `data-test="forgot-password-error"`，不要把登录错误漏到
             面板下面）。内部行**不重新缩进**：源码级断言只比对 trim 后的行，缩进不影响它。 -->
      </div>
    </div>
  </div>
</template>
