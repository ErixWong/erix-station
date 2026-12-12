// 工单 feat-261211-05（issue #1034）：「忘记口令」两步重设的应用状态（pinia）。
//
// 为什么是**独立 store** 而不是塞进 `stores/auth.ts`（工单给了二选一）：登录那条链已经有
// `pendingToken` / `factor` / `cooldownSeconds` 三组交织的态（#449），而重设是**另一条不建会话**的链路
// ——它成功时该账号的**全部旧会话都被吊销**，界面必须回到登录表单让人用新口令重登（不许自动登录）。
// 挂进 auth 只会让「重设进行中」与「登录第二步」这两套互斥的界面态在同一份 state 里互相污染。
//
// 后端契约（另一分支已实现，形状写死，前端不许改）：
//   POST /api/auth/password-reset/request  body `{login}`
//     ⇒ **恒 200** `{status:'code_sent'}`：账号不存在 / 已停用 / 没绑邮箱 / 发信失败**全是同一个响应**
//       （防枚举）。所以本 store **一个字段都不读**它的响应，也绝不允许把「200」翻译成
//       「已发送到你的邮箱」——那等于替后端宣告「这个账号存在」。
//   POST /api/auth/password-reset/verify   body `{login, code, new_password}`
//     ⇒ 200 `{status:'ok'}`；401 `password_reset_code_invalid`；
//       400 `validation_failed`（`error.details.field='new_password'`）；429 `rate_limited` + `Retry-After`。
import { defineStore } from 'pinia';
import { api, ApiError, toDisplayText } from '../api';
// 非组件上下文取词（与 stores/auth.ts 同一口径：i18n.global.t，随 locale 响应式取值）。
import { i18n } from '../i18n';

/** 端点路径（唯一真相：store 与测试共用，别在测试里另抄一份字面量）。 */
export const PASSWORD_RESET_REQUEST_PATH = '/api/auth/password-reset/request';
export const PASSWORD_RESET_VERIFY_PATH = '/api/auth/password-reset/verify';

/** 两步流程的哪一步（`'done'` = verify 成功，界面该回登录表单并提示重登）。 */
export type PasswordResetStep = 'request' | 'verify' | 'done';

/**
 * 本单新增的错误码 → 本地化文案（`errors.*`），形状照 `stores/auth.ts:100-131` 的
 * `EMAIL_LOGIN_ERROR_KEYS`：只收录**本单新增**的码，其余（`validation_failed` / `rate_limited` /
 * 网络失败…）一律退回服务端 `error.message`（`toDisplayText` 收口）——未收录的码不编一套前端猜测。
 */
const PASSWORD_RESET_ERROR_KEYS = {
  password_reset_code_invalid: 'errors.passwordResetCodeInvalid',
} as const;

type PasswordResetErrorCode = keyof typeof PASSWORD_RESET_ERROR_KEYS;

function isPasswordResetErrorCode(code: string | undefined): code is PasswordResetErrorCode {
  return code !== undefined && Object.prototype.hasOwnProperty.call(PASSWORD_RESET_ERROR_KEYS, code);
}

/**
 * 错误 → 可展示文案：本单新增的码走 i18n，其余原样取服务端 message。
 * 服务端连 message 都没给（`toDisplayText` 收成空串）⇒ 退到 `passwordReset.genericFailure`，
 * 因为「红字区是空的」对用户等于什么都没发生（这条链路失败时人最需要知道下一步做什么）。
 */
export function passwordResetErrorText(err: unknown): string {
  const apiErr = err instanceof ApiError ? err : null;
  if (isPasswordResetErrorCode(apiErr?.code)) {
    return i18n.global.t(PASSWORD_RESET_ERROR_KEYS[apiErr.code]);
  }
  const text = toDisplayText(err instanceof Error ? err.message : err);
  return text === '' ? i18n.global.t('passwordReset.genericFailure') : text;
}

/** 带 `Retry-After` 的限流（判据与 `auth.ts:585-589` 的 `adoptRetryAfter` 同一条：有正数秒数才算）。 */
function retryAfterSeconds(err: unknown): number | null {
  if (err instanceof ApiError && typeof err.retryAfter === 'number' && err.retryAfter > 0) {
    return err.retryAfter;
  }
  return null;
}

export const usePasswordResetStore = defineStore('passwordReset', {
  state: () => ({
    /** 任一步的请求在飞（两步共用一个旗标：界面上同一时刻只有一个提交按钮）。 */
    resetting: false,
    /** 现在在第几步。`'request'` 也是「面板刚打开」的初值。 */
    resetStep: 'request' as PasswordResetStep,
    /** 上一次的失败文案（已本地化）；空串 = 没有错误。 */
    resetError: '',
    /** 限流冷却剩余秒数（来自 `Retry-After`）；视图每秒滴答，到 0 自己停。 */
    resetCooldownSeconds: 0,
    /**
     * 流程代际（评审返修）。每次开面板/关面板 +1；异步动作在**发起时**记下当时的值，回来时
     * 只有代际没变才允许改状态。
     *
     * 为什么必须有它：`resetting` 只是个展示旗标，**拦不住已经在飞的请求**。没有代际时，
     * 「提交后立刻点返回 → 换登录名重开」会让旧请求的 resolve 落到**新面板**上——
     * 旧的 request 成功会把新面板直接推进第二步（码属于上一个登录名），
     * 旧的 verify 成功会关掉新面板并显示「口令已重设」。这类错乱在慢网/重试下是可达的。
     */
    resetEpoch: 0,
  }),
  actions: {
    /** 打开面板 / 重开一轮：两步的本地态整组归零（不许留着上一个人的验证码与新口令）。 */
    startReset() {
      this.resetEpoch += 1; // 作废任何在飞请求的结果（见 `resetEpoch` 注释）
      this.resetting = false;
      this.resetStep = 'request';
      this.resetError = '';
      this.resetCooldownSeconds = 0;
    },

    /** 关闭面板（返回登录、重设成功）：同样整组归零，下次进来是干净的第一步。 */
    closeReset() {
      this.resetEpoch += 1; // 同上：关面板 = 这一轮作废
      this.resetting = false;
      this.resetStep = 'request';
      this.resetError = '';
      this.resetCooldownSeconds = 0;
    },

    /**
     * 第一步：发验证码。返回 `true` = 可以进第二步。
     *
     * ⚠ 防枚举（工单红线）：这个端点**恒 200**，所以「成功」只代表「服务端收下了这个请求」，
     * **不代表**邮箱存在、账号存在、信真的发出去了。界面文案因此只能说「如果该账号存在并绑定了
     * 邮箱，验证码已发出」（`passwordReset.codeSent`），本 store 也不把响应体里的任何东西交给界面。
     */
    async requestReset(login: string): Promise<boolean> {
      if (this.resetting) return false;
      const epoch = this.resetEpoch;
      this.resetting = true;
      this.resetError = '';
      try {
        await api(PASSWORD_RESET_REQUEST_PATH, { method: 'POST', body: JSON.stringify({ login }) });
        if (this.resetEpoch !== epoch) return false; // 面板已被关/重开：这个结果不属于现在这一轮
        this.resetStep = 'verify';
        return true;
      } catch (err) {
        // request 步：不原样广播服务端 message（见 absorbFailure 的 allowServerMessage 注释）
        if (this.resetEpoch === epoch) this.absorbFailure(err, { allowServerMessage: false });
        return false;
      } finally {
        if (this.resetEpoch === epoch) this.resetting = false;
      }
    },

    /**
     * 第二步：验证码 + 新口令。返回 `true` = 口令已改掉（`resetStep` 落 `'done'`）。
     * 请求体是 `new_password`（契约是 snake_case，action 入参用 camelCase 跟前端一致）。
     * 成功后**不要**顺手登录：全部旧会话已被吊销，能用的只有「用户拿着新口令再登一次」。
     */
    async verifyReset(input: { login: string; code: string; newPassword: string }): Promise<boolean> {
      if (this.resetting) return false;
      const epoch = this.resetEpoch;
      this.resetting = true;
      this.resetError = '';
      try {
        await api(PASSWORD_RESET_VERIFY_PATH, {
          method: 'POST',
          body: JSON.stringify({ login: input.login, code: input.code, new_password: input.newPassword }),
        });
        // 代际变了 ⇒ 用户已经放弃这一轮（关面板/重开）。**绝不能**在这里落 `'done'`：
        // 调用方看到 true 会关掉当前面板并显示「口令已重设」，而那说的是上一轮的事。
        if (this.resetEpoch !== epoch) return false;
        this.resetStep = 'done';
        this.resetCooldownSeconds = 0;
        return true;
      } catch (err) {
        if (this.resetEpoch === epoch) this.absorbFailure(err);
        return false;
      } finally {
        if (this.resetEpoch === epoch) this.resetting = false;
      }
    },

    /**
     * 失败的收口：带 `Retry-After` ⇒ 只落成冷却秒数（界面那行「请 {seconds} 秒后再试」要说的是数字，
     * 不是服务端那句英文）；否则清掉可能还在滴答的旧冷却并显示错误文案——**不能**让上一轮的冷却行
     * 把这一轮真正的失败（例如 401 验证码不对）盖住。
     */
    /**
     * @param {{allowServerMessage?: boolean}} [opts]
     *   `allowServerMessage` 缺省 true（verify 步：服务端说的是「码错/口令不合规」，与账号状态无关）。
     *   request 步传 false —— 那个端点的契约是「恒 200 同形」，**任何**错误分支都不该被前端原样广播；
     *   只有 `code === 'validation_failed'` 才放行服务端原文（那是**请求形状**错，说的是哪个字段，
     *   与账号状态无关；后端该端点唯一的 400 就是它：`login 为必填字段`）。
     *
     *   ⚠ 为什么按 **code** 而不是按 `status === 400` 放行（评审返修）：状态码不是语义。若将来有人
     *   在该端点加一条 `400 email_not_registered`（或任何带账号状态的 4xx），按状态码放行就会让界面
     *   替它广播「这个账号没有邮箱」——防枚举被一个状态码宽度抹掉。按 code 白名单，新码默认走通用文案。
     *   这是对「契约将来被违反」的防御，不是当前已确认的泄漏（现行契约只有 `validation_failed`）。
     */
    absorbFailure(err: unknown, { allowServerMessage = true } = {}) {
      const seconds = retryAfterSeconds(err);
      if (seconds !== null) {
        this.resetCooldownSeconds = seconds;
        this.resetError = '';
        return;
      }
      this.resetCooldownSeconds = 0;
      const isShapeError = err instanceof ApiError && err.code === 'validation_failed';
      this.resetError = allowServerMessage || isShapeError
        ? passwordResetErrorText(err)
        : i18n.global.t('passwordReset.genericFailure');
    },

    /** 冷却倒计时的一秒（由视图的定时器驱动，与 `auth.tickCooldown` 同口径）。 */
    tickResetCooldown() {
      if (this.resetCooldownSeconds > 0) this.resetCooldownSeconds -= 1;
    },
  },
});
