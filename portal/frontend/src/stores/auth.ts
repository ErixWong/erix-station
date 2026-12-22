// auth store（pinia）：/api/me、/api/auth/login、/api/auth/login/totp、/api/auth/login/email-code、
// /api/auth/login/email-code/resend、/api/auth/logout。
// 语义逐字段对照旧 portal/static/index.html 的 renderLogin()/boot()：
//   ① 未注册 TOTP 且邮件通道未启用 → 密码直通建会话（响应含 user）；② 已注册 TOTP → pending_token 切第二步；
//   ③ 错误展示取服务端 error.message；④ 登出后回到未登录态。
// #1214 片 2a（新契约）：登录改成**合取多因素**——管理员勾了几项，登录就必须过几项。
// 第一步 `POST /api/auth/login` 要么直通（`{status:'authenticated', user}` + cookie），要么回
// `{status:'pending', pending_token, required, verified}`；`required`/`verified` 是后端的字面值
// （`'password' | 'email_code' | 'totp'`），本 store 只照抄、不重排、不补项。
// 旧的 `totp_required` / `email_code_required` / `second_factor_choice` 三个形状与「二选一通道」已删；
// 第二步的 `login/totp` 与 `login/email-code` 都可能回 pending（还没过齐）或直接发会话。
import { defineStore } from 'pinia';
import { api, ApiError, toDisplayText } from '../api';
import { seatAwareLanding } from '../lib/seat';
// issue #431：「本轮用户结束」的应用级信号（接回工作台认领，详见 lib/userScope.ts）。
import { notifyUserScopeReset } from '../lib/userScope';
// #449：非组件上下文取词（与 workbench store 同一口径：i18n.global.t，随 locale 响应式取值）。
// #828：`hasUserChosenLocale` 是「这台浏览器上用户有没有亲自点过语言开关」的唯一判据（见下方 `applyAccountLocale`）。
// （不能用「载体里有没有值」当判据：`setLocale` 双写载体，账号种子初次登录就把载体填满了，判据会恒真。）
import { i18n, isAppLocale, setLocale, hasUserChosenLocale, type AppLocale } from '../i18n';

export interface AuthUser {
  id: string;
  login: string;
  display_name: string | null;
  /** 兼容字段：值 = 角色名（`role_name`）。**不要拿它判管理员**——用 `is_admin`。 */
  role: string;
  /** 切片 1（迁移 0064）：`users.role_id`（外键到 `roles`）。 */
  role_id?: string | null;
  /** 切片 1：角色名（`roles.name`）。 */
  role_name?: string | null;
  /**
   * 切片 1：**「管理员」的唯一真相**（`roles.is_admin`）。判据一律 `=== true`：
   * 缺键（旧后端/残缺响应）按非管理员处理，不放大权限。
   */
  is_admin?: boolean;
  fde_name: string | null;
  auth_source: string;
  /**
   * #255（portal.md §2.6）：当前会话是否**受限**（`users.must_change_password=true`，口令由管理员代设）。
   * 纯 additive：旧响应缺这个键按 `false` 处理（`=== true` 判定），存量部署与既有测试桩不因此改行为。
   */
  must_change_password?: boolean;
  /**
   * issue #472（portal.md §4.14）：这个账号有没有「往自己磁盘上传文件」的能力。
   * 由管理员在管理台 Edit → Security 开（per-user，迁移 0029）。
   * ⚠ **三态而不是两态**：`true` 才显示上传按钮；`false` 与**缺键**都不显示 —— 缺键的含义是
   * 「这个 DTO 没告诉我」（旧服务端 / 旧会话形状），此时给一个点了必 403 的按钮比不给更坏。
   * 服务端同口径（`http.js` 的判据是 `=== true`），后端还会再挡一次 403 `upload_disabled`。
   */
  file_upload_enabled?: boolean;
  /**
   * issue #828（portal.md §2.2）：账号上存的界面语言偏好。`'zh-CN'` / `'en'`（迁移 0058 起库里
   * `users.locale` 是 `NOT NULL DEFAULT 'zh-CN'`，「跟随浏览器」那一档已取消）。
   * `null` 只是签名上的缺省/缺键（旧后端、残缺响应），**不是** 一个语言值——登录侧据此决定要不要改
   * 界面语言（见 `applyAccountLocale`）：非 `null` 且与当前不同才应用，`null` 一字不动既有优先级链。
   */
  locale?: string | null;
}

interface MeResponse {
  user: AuthUser;
}

/**
 * #1214：一次登录要过的因素（后端 `required` / `verified` 的字面值）。
 * 顺序口径是 `['password', 'email_code', 'totp']`，但**本前端不自己排序**：`required` 原样照抄。
 */
export type LoginFactor = 'password' | 'email_code' | 'totp';

interface LoginResponse {
  /** `'authenticated'`（直通，已发会话）或 `'pending'`（还有因素没过齐）。 */
  status?: string;
  user?: AuthUser;
  pending_token?: string;
  expires_in?: number;
  /** #1214 合取：本次登录**要求**过的因素（`required` 里每一项都过了才发会话）。 */
  required?: string[];
  /** #1214：已经过掉的因素（第一步的密码过了就含 `'password'`）。 */
  verified?: string[];
  /** #449（§2.2）：`email_code_required` 带的脱敏收件人（`a***@e***.com`），只用于「发到哪个邮箱了」。 */
  email_hint?: string;
  /**
   * #449（2026-11-10）：邮箱验证码的有效期（秒）。登录页要写「N 分钟内有效」——
   * TTL 由后端 `EMAIL_CODE_TTL_SECONDS` 决定（默认 600s）⇒ **前端不许写死 10 分钟**。
   * 缺席（旧后端）⇒ 整句不渲染：宁可不写，也不写一个可能与配置不符的数字。
   */
  email_code_ttl_seconds?: number;
  /**
   * #1214：`true` = 邮件通道可用，但**第一步一封邮件都不发**（合取模型下懒发信是常态）。
   * 本 store 不读它做判据：「手上有没有码」本地就是 `emailSent`，第一条码只由 resend 发出去。
   */
  email_deferred?: boolean;
  /**
   * #255（§2.2/§2.3）：本次下发的会话是否受限。**两个发会话的分支都带**（第一步直通与第二步过齐），
   * `pending` 中间响应与 401 失败响应都不带。后端保证「恒为布尔」，前端仍用 `=== true` 收口：
   * 缺字段 ⇒ false ⇒ 不会把所有人误挡在门外（前后端缺省同为「不受限」）。
   */
  password_change_required?: boolean;
}

/** #1220 identifier-first preflight 响应：`required` 固定顺序 `['password','email_code','totp']`。 */
interface PreflightResponse {
  required?: string[];
  /** 仅当 `required` 含 `'email_code'` 时出现。**没有 `email_hint`**（未认证面不暴露掩码邮箱）。 */
  email_code_ttl_seconds?: number;
}

/** #449（§2.3b）重发响应：新码有效期 + 下一次允许重发的冷却秒数。 */
interface ResendEmailCodeResponse {
  expires_in?: number;
  resend_after?: number;
  /** 与 `LoginResponse.email_code_ttl_seconds` 同源（重发时刷新一次，TTL 不会变但口径只有一个）。 */
  email_code_ttl_seconds?: number;
}

/**
 * #449：邮箱验证码这条链路上的错误码 → 本地化文案（`errors.*`）。
 * 只收录**本单新增**的码；其余（`invalid_credentials` / `rate_limited` / `totp_invalid` …）一律退回服务端
 * `error.message`（`toDisplayText` 收口）——TOTP 与口令直通两条既有路径的文案因此一字不改。
 */
const EMAIL_LOGIN_ERROR_KEYS = {
  email_code_invalid: 'errors.emailCodeInvalid',
  email_send_failed: 'errors.emailSendFailed',
  pending_expired: 'errors.pendingExpired',
} as const;

type EmailLoginErrorCode = keyof typeof EMAIL_LOGIN_ERROR_KEYS;

function isEmailLoginErrorCode(code: string | undefined): code is EmailLoginErrorCode {
  return code !== undefined && Object.prototype.hasOwnProperty.call(EMAIL_LOGIN_ERROR_KEYS, code);
}

/**
 * 错误 → 可展示文案：本单新增的码走 i18n（`errors.*`），其余原样取服务端 message。
 * 服务端 message 仍是唯一真相的兜底（`toDisplayText`：非字符串/对象也不至于渲染成 `[object Object]`）。
 */
function loginErrorText(err: unknown): string {
  const apiErr = err instanceof ApiError ? err : null;
  if (isEmailLoginErrorCode(apiErr?.code)) {
    return i18n.global.t(EMAIL_LOGIN_ERROR_KEYS[apiErr.code]);
  }
  return toDisplayText(err instanceof Error ? err.message : err);
}

/** #449：`401 pending_expired`——pending 过期/不存在/已消费（§2.3a），第二步不可能再成功。 */
function isPendingExpired(err: unknown): boolean {
  return err instanceof ApiError && err.code === 'pending_expired';
}

/** #449：`503 email_send_failed`（发信失败，`retryable: true`，pending 不作废）。 */
function isEmailSendFailed(err: unknown): boolean {
  return err instanceof ApiError && err.code === 'email_send_failed';
}

/**
 * 邮箱码有效期的形状收口：**只认正数**（秒）。缺席 / 0 / 负数 / 字符串 / NaN 一律 `null`
 * = 「不知道」⇒ 界面上那句「N 分钟内有效」不渲染（不猜、也不退化成 0 分钟）。
 */
function normalizeEmailCodeTtl(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

/** 自助改密响应（§2.6a）。`password_change_required` 固定 false，但本单**不拿它做放行依据**（见 changeOwnPassword）。 */
interface ChangePasswordResponse {
  ok?: boolean;
  password_change_required?: boolean;
  sessions_revoked?: number;
}

/**
 * 受限会话改密失败态（前端 ② 的形状）：除了 `code`/`message`（① 口径：原样成字符串），
 * 还带 `status` / `details` / `retryAfter` ⇒ 文案映射表能把「下一步做什么」说完整
 * （哪个框不对、等多少秒、要不要重登），见 lib/forcePasswordErrors.ts。
 */
export interface ChangePasswordError {
  code: string;
  message: string;
  /** HTTP 状态码（0 = 非 HTTP 失败，如网络层报错）。 */
  status: number;
  /** 服务端 `error.details`（`validation_failed` 靠 `details.field` 指到输入框）。 */
  details?: Record<string, unknown>;
  /** `Retry-After` 秒数（429 / 503 带）。 */
  retryAfter?: number | null;
}

// afterLoginRoute：没有工位（`!fde_name`）→ /admin（默认重定向至 /admin/users）；有工位回工作台。
// issue #332：判据与落点**不在这里抄第二份**——工作台准入闸（lib/workbenchGate.workbenchGateDecision）
// 与共用的 `seatAwareLanding` 是同一个函数 ⇒「登录后去哪」与「工作台放不放人」不可能漂移；
// 第 ② 类人（role=admin 但 fde_name 有值）两边都回 `/`（他能进工作台，也保留管理台入口）。
// issue #648：判据从 `role==='admin' && !fde_name` 改成**只看工位** ⇒ 第 ④ 类人（`fde` 且无 `fde_name`）
// 登录后也不再落在一个他一进去就 `/api/dirs` 500 / `/api/sessions` 400 的页面上。
export function afterLoginRoute(user: AuthUser | null | undefined): string {
  return seatAwareLanding(user);
}

/**
 * issue #828：登录后把账号上存的 `locale` 应用到界面（写 cookie + localStorage + 切 UI，全走 `setLocale`）。
 *
 * **优先级（新语义，#828 复核查修正）**：只有在这台浏览器上用户**没亲自点过语言开关**时才跟随账号值。
 * 判据是 `hasUserChosenLocale()`（读 `locale.userChosen` 标记），**不是**「载体里有没有值」：
 * `setLocale` 会双写 cookie+localStorage，账号种子初次登录就把载体填满，「载体里有值」此后恒真，
 * 会把「用户后来改了账号默认语言」永久挡掉（旧缺陷）。改成显式标记后语义钉住：
 * - **没点过开关** ⇒ 账号默认语言变了会跟随（初次灌种子 + 用户后来在别处改了账号默认语言都会跟上）；
 * - **点过开关** ⇒ 本地说话，账号值不再抢（这台浏览器的语言是用户自己定的）；
 * - **清了站点数据** ⇒ 标记随载体一起没 ⇒ 回到「新设备」= 账号值重新生效。
 * 账号种子走 `setLocale(next)`（**不传 `fromUser`**）⇒ 不立标记，不会把自己当成用户的选择。
 *
 * 应用仍需两个条件同时成立：① 账号确实设过（`locale` 非 `null` 且是受支持的 locale）；
 * ② 这台浏览器用户没点过开关（`hasUserChosenLocale()` 为 false）。再叠一层「与当前界面语言不同才切」：
 * `setLocale` 会写 cookie，若无条件调用，「写 cookie → 再拉 /api/me」会来回打转（这行保留，防打转）。
 * `null`（没设过）⇒ 什么都不做：行为与今天逐字一致（cookie → localStorage → 浏览器语言 → zh-CN）。
 */
function applyAccountLocale(user: AuthUser | null | undefined): void {
  const next = user?.locale;
  if (!isAppLocale(next)) return; // null / 缺键 / 脏值：不碰现有优先级
  if (hasUserChosenLocale()) return; // 这台浏览器上用户亲自点过开关：本地说话，账号值不再抢
  if (next === i18n.global.locale.value) return; // 与当前一致：不重写，防打转
  setLocale(next); // 账号种子：不传 fromUser ⇒ 不立「用户点过」标记
}

export const useAuthStore = defineStore('auth', {
  state: () => ({
    user: null as AuthUser | null,
    /**
     * #1220 identifier-first：登录页两步的阶段。`identify` = 只收登录名（下一步调 preflight）；
     * `methods` = 按 `required` 渲染必填项表单。preflight 成功才进 methods；`resetAll()` 回 identify。
     */
    stage: 'identify' as 'identify' | 'methods',
    /** #1220：preflight 成功时收下的登录名（trim 过）——后续 login / 换账号都以它为准。 */
    preflightLogin: '',
    pendingToken: null as string | null,
    /**
     * #1214 合取 / #1220：本次登录**要求**过的因素（`password` / `email_code` / `totp`）。
     * preflight 给，pending 响应的 `required` 覆盖它；**不因 pendingToken 缺席而清空**
     * （methods 阶段未建 pending 时也要能按它渲染表单）。`resetAll()` 才清。
     */
    required: [] as string[],
    /**
     * #1214：已经过掉的因素（后端 `verified` 原样照抄）。`required` 与它的差集就是「还缺什么」
     * （见 `missingFactors`）——**不自己在本地猜**已过项。
     */
    verified: [] as string[],
    /** #449：脱敏收件人（`email_hint`），只用于「验证码发到哪个邮箱了」。 */
    emailHint: null as string | null,
    /**
     * 邮箱码有效期（秒），登录页据此渲染「N 分钟内有效」。`null` = 服务端没给（旧后端 / 脏值）
     * ⇒ 那句话整句不渲染（见 `LoginResponse.email_code_ttl_seconds` 的口径）。与 `pendingToken` 同生共死。
     */
    emailCodeTtlSeconds: null as number | null,
    /**
     * #1214：**手上到底有一枚发出去的码没有**。合取模型下第一步一封都不发 ⇒ 第一条码只由
     * 「发送验证码」（`resendEmailCode`）发出去；已经发过就不再重复寄。
     * 置 `true` 的两条路：resend 成功、`email_send_failed` 的 patch 路径（用户已有码或可立即重试）。
     * 与 `pendingToken` 同生共死。
     */
    emailSent: false,
    /** 发信**正在请求中**：UI 据此禁用按钮，`requestEmailCode()` 据此不重入。 */
    emailSending: false,
    /** #449：发信失败（503 `email_send_failed`）——UI 把按钮换成「重新发送」，且不受冷却限制（服务端此时还没有码行）。 */
    sendFailed: false,
    /**
     * #449：距下一次可以再试的**秒数**（`resend_after` 或 `Retry-After`，见 §2.3a/§2.3b）。
     * >0 时「重发验证码」按钮倒计时禁用；由视图的定时器每秒 `tickCooldown()` 递减。
     */
    cooldownSeconds: 0,
    // me 探测是否已完成（全局守卫据此决定跳不跳 /login，避免每次导航都打 /api/me）。
    ready: false,
    /**
     * #828：**已登录**时用户在顶栏点了语言 ⇒ 先存下这次选择，等 `/api/me` 回来（或登录成功）
     * 后由 `flushPendingLocale()` 补发一次。`null` = 没有待补发的选择。
     * 为什么要「先记后发」而不直接发：导航到另一个 origin 后立刻点语言 ⇒ pinia 的 `/api/me` 探测还没回
     * ⇒ 直接发会刷 401；而完全不记又会把账号里的过期值留在那（#828 真机腿抓的回写丢失缺陷）。
     * ⚠ **无会话（`user` 为 `null`）时根本不会记到这里**（#902 ②：登录页切的是这台设备的偏好，
     * 不是某个人的账号偏好）——记的入口只有 `LocaleSwitch.vue` 里「有登录用户」那一条路。
     * #828 复核查：带**账号归属**（`login`）——无会话时不再记（#902 ②：旧哨兵 `NO_SESSION_LOCALE_OWNER` 已删）；换账号后
     * 归属对不上的待补发会被丢弃，不替下一个人改偏好（见 `flushPendingLocale` 与 `logout` / 失效路径的清理）。
     */
    // #902 ②（边界，故意不实现）：pendingLocaleWrite 是内存态、刷新即丢——刷新后本地语言靠
    // cookie/localStorage 保住但不回写账号；故意不持久化，否则会把刷新前那个过期选择带过去
    // （#828 P2b 修过的那类跨会话污染）。要给账号写就登录后再点一次。
    pendingLocaleWrite: null as { login: string; locale: AppLocale } | null,
    // #828 复核查：最后一次 `PATCH /api/me/locale` 是否失败（不回滞到界面、不弹窗，仅供顶栏显示
    // 一行小字「语言偏好未保存到账号」）。任何一次新回写尝试开始都先置 false；成功保持 false。
    localeSyncFailed: false,
    loading: false,
    error: null as string | null,
    /**
     * #255 受限会话旗标（唯一落点：App.vue 的闸门与路由守卫都只读它）。
     * ⚠ **只允许出在两个服务端回答上**：登录/ TOTP 响应的 `password_change_required`，或
     * `GET /api/me` 的 `user.must_change_password`。自助改密成功后必须重新拉 `GET /api/me` 才能翻回
     * false（见 `changeOwnPassword`）——本地直接置 false 会把一个仍然受限的会话放进工作台。
     */
    passwordChangeRequired: false,
    changePasswordError: null as ChangePasswordError | null,
  }),
  getters: {
    /**
     * #1214 合取：`required` 里**还没过**的因素（顺序沿用后端 `required`）。
     * 空数组 = 没有没过的（或根本不在 pending 态）——**不自己补项、不自己排序**。
     */
    missingFactors(state): string[] {
      // #1220：**不再要求 `pendingToken` 存在**——methods 阶段未建 pending 时 `verified=[]` ⇒ 缺全部。
      return state.required.filter((f) => !state.verified.includes(f));
    },
  },
  actions: {
    /** boot() 等价：GET /api/me；401/403 → 保持未登录（守卫跳 /login）。 */
    async ensureMe() {
      if (this.ready) return;
      try {
        const me = await api<MeResponse>('/api/me');
        this.user = me.user;
        // §2.6/§2.11a：本端点在受限会话门的放行清单里 ⇒ 它是**刷新后重建改密屏的唯一数据源**。
        this.passwordChangeRequired = me.user?.must_change_password === true;
        // #828：账号语言偏好（非 null 且与当前不同才应用；null 什么都不做）。
        applyAccountLocale(me.user);
        void this.flushPendingLocale(); // #828：会话就绪 ⇒ 补发未就绪时被丢弃的语言回写（若有）
      } catch (err) {
        if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
          this.user = null; // 未登录：守卫负责跳转
          // #828：会话已确认失效 ⇒ 上一位的语言待补发不能留到下一位，一并清掉。
          this.pendingLocaleWrite = null;
          this.passwordChangeRequired = false; // 没有会话就谈不上受限
        } else {
          this.ready = true;
          throw err;
        }
      } finally {
        this.ready = true;
      }
    },

    /**
     * 不受 `ready` 门禁的 `GET /api/me`：#255 改密成功后用它取**真实**旗标。
     * 这是「禁止本地把旗标改 false 就放行」的落点：放行的唯一依据是服务端此刻的回答。
     */
    async refreshMe() {
      const me = await api<MeResponse>('/api/me');
      this.user = me.user;
      this.passwordChangeRequired = me.user?.must_change_password === true;
      applyAccountLocale(me.user); // #828：同 ensureMe，取到真实 user 后顺手应用账号语言
      void this.flushPendingLocale(); // #828：拿到真实 user 后补发未就绪时被丢弃的语言回写（若有）
      this.ready = true;
      return me.user;
    },

    /**
     * #828：会话就绪后补发被丢弃的语言回写。
     *
     * 顶栏语言切换在 `user` 还没就绪时不会发 `PATCH /api/me/locale`（登录页也不该发，否则刷 401），
     * 只把选择记进 `pendingLocaleWrite`。这里在**拿到真实 user 之后**（`ensureMe` / `refreshMe` /
     * 三条登录路径都调它）补发一次。三条口径：① 没有 pending 直接返回；② 只在 pending 与账号
     * 当前值**不同**时才发（相同就是无事可做，顺手清掉，别打转）；③ **失败静默**——界面在点语言那
     * 一刻已经切过去了，补发只是把账号里那份过期值纠正回来，不是用户能在界面上修的东西。
     *
     * #828 复核查：pending 带**账号归属**——记时是另一个真人（login 与当前用户不同）⇒ 直接丢弃不发，
     * 不替新账号改偏好。（#902 ②：已删「无主哨兵」放行——登录页无会话时根本不会记 pending，
     * 所以这里只剩一条判据：pending 的 login 必须与当前用户一致才补发。）
     */
    async flushPendingLocale(): Promise<void> {
      const pending = this.pendingLocaleWrite;
      if (!pending) return;
      // 防御分支：记 pending 的唯一入口要求「有登录用户」，所以 pending 非 null 时按理应总有 user；
      // 但中途会话被清（如 /api/me 探到 401 把 user 置 null）时不能替一个不存在的账号发 PATCH。
      // 留着待发、等下一次真正拿到 user 时再补（#902 评审：这条分支由 auth-locale.spec.ts 钉住）。
      if (!this.user) return;
      // #902 ②：只剩一条归属判据——记时那个真人（A）而现在站着 B（login 不同）⇒ 这是 A 的选择，
      // 不发、直接丢弃（不替 B 改偏好）。旧的「无主哨兵也算」那条放行已删（无会话时不再记 pending）。
      if (pending.login !== this.user.login) {
        this.pendingLocaleWrite = null; // 归属对不上：这是另一个人的选择，不发、直接丢弃
        return;
      }
      if (this.user.locale === pending.locale) {
        this.pendingLocaleWrite = null; // 账号已是这个值：无事可做，不发（防打转）
        return;
      }
      this.pendingLocaleWrite = null; // 先清，避免并发/重复补发
      this.localeSyncFailed = false; // 一次新的回写尝试开始：先复位失败旗标
      try {
        await api('/api/me/locale', { method: 'PATCH', body: JSON.stringify({ locale: pending.locale }) });
        this.user = { ...this.user, locale: pending.locale }; // 本地同步账号值，下次比较不再误判
      } catch {
        // #828 复核查：静默不打断（界面已切），但把「账号没存上」记进可见旗标，供顶栏显示一行小字。
        this.localeSyncFailed = true;
      }
    },

    /**
     * 第一步（#1214 合取模型）：`{login, password?}`。
     * - `password` 缺省/空串 ⇒ **免口令路径**——本 store 只是把空串**照发**，判据全在服务端
     *   （仅用户面 host 生效；管理台 host / 未知 host / 未配 portalPublicBaseUrl / 受限账号 ⇒ 401）；
     * - 直通（`required` 恰为 `['password']`）⇒ 响应带 `user` + cookie，这里直接建会话；
     * - 其余 ⇒ `{status:'pending', pending_token, required, verified}`，落进 pending 态；
     * - 第一步**一封邮件都不发**（懒发信）⇒ `emailSent` 保持 false，第一条码由「发送验证码」发。
     * 错误码（`401 invalid_credentials` / `429 rate_limited` / `503 email_channel_unavailable` /
     * `400 validation_failed` / `503 kdf_busy`）一律走 `loginErrorText`（服务端 message 为真相）。
     */
    /**
     * #1220 identifier-first 第一步：`POST /api/auth/login/preflight` `{login}`。
     * - 成功 ⇒ 进 `methods` 阶段：`preflightLogin` 记下登录名、`required` 照抄后端、清掉上一轮
     *   pending 残留（`resetPending()` 保留 `required`，随后由响应覆盖）；`email_code_ttl_seconds` 同源收下。
     * - 失败（400 validation_failed / 429 rate_limited / 网络）⇒ **留在 identify**，错误走 `loginErrorText`；
     *   429 的 `Retry-After` 沿用既有冷却字段（不新造状态）。
     */
    async preflight(login: string) {
      this.loading = true;
      this.error = null;
      try {
        const data = await api<PreflightResponse>('/api/auth/login/preflight', {
          method: 'POST',
          body: JSON.stringify({ login: login.trim() }),
        });
        this.stage = 'methods';
        this.preflightLogin = login.trim();
        this.resetPending();
        this.required = Array.isArray(data.required) ? data.required.filter((f) => typeof f === 'string') : [];
        this.emailCodeTtlSeconds = normalizeEmailCodeTtl(data.email_code_ttl_seconds);
      } catch (err) {
        this.stage = 'identify';
        this.adoptRetryAfter(err);
        this.error = loginErrorText(err);
      } finally {
        this.loading = false;
      }
    },

    async login(login: string, password: string) {
      this.loading = true;
      this.error = null;
      // 上一轮第二步的残留（含发信失败收下的 pending）先清干净：新的一次口令提交必须从干净的第一步开始。
      // #1220：只清 pending 残留、**保留** preflight 给的 `required`（下面按它决定发不发口令）。
      this.resetPending();
      try {
        // #1220：口令**只在 `required` 含 `'password'` 时提交**；否则发空串走免口令（判据全在服务端）。
        const submittedPassword = this.required.includes('password') ? password : '';
        const data = await api<LoginResponse>('/api/auth/login', {
          method: 'POST',
          body: JSON.stringify({ login: login.trim(), password: submittedPassword }),
        });
        if (data.status !== 'pending' && data.user) {
          // 直通：`required` 恰为 `['password']`，会话已经随 cookie 发下来了。
          this.adoptSession(data.user, data.password_change_required === true);
        } else {
          // 其余一律是 pending（合取模型）：`required`/`verified` 原样收下，不发信、不猜。
          this.adoptPending(data);
        }
      } catch (err) {
        this.error = loginErrorText(err);
      } finally {
        this.loading = false;
      }
    },

    /**
     * #1214：一条登录响应**真的发到会话**时的唯一收口（第一步直通 / 第二步过齐，两条路共用）。
     * pending 态与错误一并收摊（进了会话就不该留着上一个人的令牌）。
     */
    adoptSession(user: AuthUser, passwordChangeRequired: boolean) {
      this.user = user;
      // 进了会话：pending 与 preflight 阶段一并收摊，回 identify（下次登录从第一步开始）。
      this.resetAll();
      // #255：cookie 落下的这一刻就知道受限（§2.2），不等「先碰一个 403 再猜」。
      this.passwordChangeRequired = passwordChangeRequired === true;
      applyAccountLocale(user); // #828：登录成功即应用账号语言（null ⇒ 不动）
      void this.flushPendingLocale(); // #828：登录建会话后补发未就绪时被丢弃的语言回写（若有）
    },

    /**
     * #1214：把一条 `pending` 响应落进 pending 态（第一步 / TOTP 第二步 / 邮箱码第二步，三条路共用）。
     * `required` / `verified` **原样照抄**后端（不排序、不裁剪、不补项）；`email_*` 只在 `required`
     * 含 `'email_code'` 时才有值。**不发信**：`emailSent` 保持原值（第一步过后恒为 false）。
     */
    adoptPending(data: LoginResponse) {
      this.pendingToken = data.pending_token ?? this.pendingToken ?? null;
      this.required = Array.isArray(data.required) ? data.required.filter((f) => typeof f === 'string') : [];
      this.verified = Array.isArray(data.verified) ? data.verified.filter((f) => typeof f === 'string') : [];
      this.emailHint = data.email_hint ?? null;
      this.emailCodeTtlSeconds = normalizeEmailCodeTtl(data.email_code_ttl_seconds);
      // 还没会话 ⇒ 受限旗标无从谈起（它是「这条会话」的属性，§2.2）。
      this.passwordChangeRequired = false;
    },

    /**
     * 第二步（TOTP，#1214）：`pending_token + code`。**两种成功形状**：
     * ① 过齐了 ⇒ 发会话（`{password_change_required, user}` + cookie）⇒ `adoptSession`；
     * ② 还没过齐（合取，还有别的因素没验）⇒ `200 {status:'pending', required, verified, …}` ⇒
     *    `adoptPending`（**不算失败**：同一个 pending 接着补下一项）。
     * 失败：`401 totp_invalid`（留在 pending 可重试）/ `401 pending_expired`（含策略变更 ⇒ 清 pending 回第一步）/
     * `429 rate_limited`（`Retry-After` 落成冷却秒数）。
     */
    async submitTotp(code: string) {
      this.loading = true;
      this.error = null;
      try {
        const body = await api<LoginResponse>('/api/auth/login/totp', {
          method: 'POST',
          body: JSON.stringify({ pending_token: this.pendingToken, code: code.trim() }),
        });
        if (body.status !== 'pending' && body.user) {
          this.adoptSession(body.user, body.password_change_required === true);
        } else {
          this.adoptPending(body);
        }
      } catch (err) {
        // #1220：`pending_expired`（任一步）⇒ 回 identify 并清全部，再落本地化提示。
        if (isPendingExpired(err)) this.resetAll();
        else this.adoptRetryAfter(err);
        this.error = loginErrorText(err);
      } finally {
        this.loading = false;
      }
    },

    /**
     * 第二步（邮箱验证码，#1214）：`pending_token + code`，成功形状与 TOTP 逐字同口径
     * （过齐 ⇒ 发会话；还没过齐 ⇒ `200 pending`，接着补下一项）。
     * 失败：`401 email_code_invalid`（留在 pending 可重发）/ `401 pending_expired`（清干净回第一步）/
     * `429 rate_limited`（`Retry-After` 落成可显示的秒数）。
     */
    async submitEmailCode(code: string) {
      this.loading = true;
      this.error = null;
      try {
        const body = await api<LoginResponse>('/api/auth/login/email-code', {
          method: 'POST',
          body: JSON.stringify({ pending_token: this.pendingToken, code: code.trim() }),
        });
        if (body.status !== 'pending' && body.user) {
          this.adoptSession(body.user, body.password_change_required === true);
        } else {
          this.adoptPending(body);
        }
      } catch (err) {
        if (isPendingExpired(err)) {
          // pending 没了（过期/已消费/策略变了）⇒ 第二步不可能再成功：清干净回第一步，并说清为什么。
          this.resetAll();
          this.error = i18n.global.t('errors.pendingExpired');
          return;
        }
        this.adoptRetryAfter(err);
        this.error = loginErrorText(err);
      } finally {
        this.loading = false;
      }
    },

    /**
     * 重发验证码（#449 §2.3b）：成功 ⇒ `resend_after` 落成冷却秒数，并记「手上有一枚码了」（`emailSent`）；
     * `429 rate_limited`（冷却中/超次数/按 IP 的发信频率）⇒ 用 `Retry-After` 覆盖冷却；
     * `503 email_send_failed` ⇒ 标记 `sendFailed`（按钮回「重新发送」且**不受冷却限制**，§2.3b 评审返修 ①）。
     *
     * 懒发信（feat-261110-01）之后它兼任**首次发信**的通道（`recordResend`：该 pending 下零码行
     * = 当首次发信、不套 60s 冷却）⇒ `requestEmailCode()` 直接复用本函数，不复制第二份请求代码。
     *
     * @returns 服务端是否真的发出了新的一枚码（只有 `true` 才该把 `emailSent` 算成已发）
     */
    async resendEmailCode(): Promise<boolean> {
      this.loading = true;
      this.error = null;
      try {
        const body = await api<ResendEmailCodeResponse>('/api/auth/login/email-code/resend', {
          method: 'POST',
          body: JSON.stringify({ pending_token: this.pendingToken }),
        });
        this.sendFailed = false;
        this.cooldownSeconds = typeof body.resend_after === 'number' ? Math.max(0, body.resend_after) : 0;
        // 重发也带同一字段：旧后端缺席 ⇒ 保留已知值（`null` 仍然是 `null`，不会把已知的 600 抹掉）。
        this.emailCodeTtlSeconds = normalizeEmailCodeTtl(body.email_code_ttl_seconds) ?? this.emailCodeTtlSeconds;
        // 懒发信的落点：这一封**可能就是第一封**（零码行 = 首次发信）。
        this.emailSent = true;
        return true;
      } catch (err) {
        if (isPendingExpired(err)) {
          this.resetAll();
          this.error = i18n.global.t('errors.pendingExpired');
          return false;
        }
        if (isEmailSendFailed(err)) {
          // §2.3b 的 503 **不带** details（令牌本来就在手上）：不作废 pending、不设冷却，等用户再点。
          this.sendFailed = true;
          this.cooldownSeconds = 0;
        } else {
          this.sendFailed = false;
          this.adoptRetryAfter(err);
        }
        this.error = loginErrorText(err);
        return false;
      } finally {
        this.loading = false;
      }
    },

    /**
     * 「发送验证码」（#1214）：**必须先有 pending**（第一步已经跑过）。
     * 没 pending / 已经发过 / 正在发 ⇒ 空操作（不重入）——「没 pending 就先跑第一步」那一步是**视图**的事
     * （它手上有口令与勾选，store 这里只有令牌）。
     * 请求细节（冷却、`sendFailed`、pending 过期的收摊）全在 `resendEmailCode()` 里。
     */
    async requestEmailCode(): Promise<void> {
      if (!this.pendingToken || this.emailSent || this.emailSending) return;
      this.emailSending = true;
      try {
        await this.resendEmailCode();
      } finally {
        this.emailSending = false;
      }
    },

    /**
     * #449：把 `Retry-After`（`ApiError.retryAfter`，秒）落成可显示的冷却秒数。
     * 校验被限流（429）与重发冷却（429）共用这一个字段：「等 N 秒再试」在两种情况下是同一句话，
     * 且校验被限流的这段时间里重发也没有意义。
     */
    adoptRetryAfter(err: unknown) {
      if (err instanceof ApiError && typeof err.retryAfter === 'number' && err.retryAfter > 0) {
        this.cooldownSeconds = err.retryAfter;
      }
    },

    /** #449：冷却倒计时的一秒（由视图的定时器驱动，到 0 即停）。 */
    tickCooldown() {
      if (this.cooldownSeconds > 0) this.cooldownSeconds -= 1;
    },

    /**
     * #1220：清掉 pending（第二轮以后）的本地态，**保留 `required` / `stage` / `preflightLogin`**。
     * 用于 preflight 成功后的收摊、以及 `login()` 起手清上一轮残留——preflight 给的 `required`
     * 必须活到 `login()` 里决定发不发口令（不能一进来就把它清掉）。
     */
    resetPending() {
      this.pendingToken = null;
      this.verified = [];
      this.emailHint = null;
      this.emailCodeTtlSeconds = null;
      this.sendFailed = false;
      this.cooldownSeconds = 0;
      // 「手上有没有码」也是上一个人的账（新的一次登录必须从「还没发」重新开始）。
      this.emailSent = false;
      this.emailSending = false;
    },

    /**
     * #1220：**换账号 / 登出**的完整复位：回 `identify` 并清掉全部登录态（含 `preflightLogin` / `required`）。
     * 视图侧还要顺手清掉口令/码输入（那是视图态）。
     */
    resetAll() {
      this.resetPending();
      this.required = [];
      this.preflightLogin = '';
      this.stage = 'identify';
      this.error = null;
    },

    /**
     * #1214：清掉「第二步」的全部本地态。**pending 是一个人的凭证**（#428/#431 的纪律）——
     * 换账号 / 登出 / 会话过期 / 登录成功，统一走完整复位（#1220 `resetAll()`）。
     * 保留旧名给非登录页的调用点（workbench 的换账号复位）。
     */
    resetPendingLogin() {
      this.resetAll();
    },

    /**
     * #255 自助改密（§2.6a `POST /api/me/password`）：body 三字段（旧/新/确认），
     * `Content-Type: application/json` 由 api() 的默认头给出（缺了它服务端直接 400 validation_failed）。
     *
     * 成功后**必须** `GET /api/me` 取真实旗标再放行：响应体里的 `password_change_required:false`
     * 只说明这一次调用成功，「现在到底还限不限」的真相只认 `GET /api/me`（与刷新后同一个数据源）。
     * 当前会话**保留**（服务端只吊销其它会话）⇒ 这里绝不跳登录页、绝不清 user。
     *
     * @returns 是否已解除限制（true ⇒ 闸门/守卫放行；false ⇒ 留在改密屏继续改）
     */
    async changeOwnPassword(payload: {
      current_password: string;
      new_password: string;
      confirm_password: string;
    }): Promise<boolean> {
      this.loading = true;
      this.error = null;
      this.changePasswordError = null;
      try {
        await api<ChangePasswordResponse>('/api/me/password', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        await this.refreshMe();
        return !this.passwordChangeRequired;
      } catch (err) {
        const apiErr = err instanceof ApiError ? err : null;
        this.changePasswordError = {
          code: apiErr ? toDisplayText(apiErr.code) : '',
          message: toDisplayText(err instanceof Error ? err.message : err),
          // 非 ApiError（fetch 抛 TypeError 等）没有状态码 ⇒ 0，文案侧退到 unknown_code 带「HTTP 0」。
          status: apiErr?.status ?? 0,
          details: apiErr?.details,
          retryAfter: apiErr?.retryAfter ?? null,
        };
        this.error = this.changePasswordError.message;
        return false;
      } finally {
        this.loading = false;
      }
    },

    /**
     * #255 全局兜底的**唯一旗标写点**（§2.11a）：任意请求返回 `403 password_change_required`
     * ⇒ 说明服务端认为这个会话欠一次改密（即便登录响应与上一轮 `GET /api/me` 都没这么说）。
     *
     * 调用方：`router.ts` 里注册的全局监听器（接线在 lib/restrictedSession.ts）。**视图不得直接调**：
     * 判码散进视图 ⇒ 第二个视图接入必漏。这里不改 `user`（会话仍然有效，§2.11a 的判据是「已认证」）。
     */
    markRestrictedSession() {
      this.passwordChangeRequired = true;
    },

    /**
     * #255：会话已死（改密时收到 401 `unauthorized`）⇒ 本地收摊，回登录页重登。
     * 不调服务端 logout（会话本来就没了），也**不能**留在改密屏反复撞 401。
     * 无会话 ⇒ 受限态一并清掉（否则 App 闸门会把登录页也挡死，与 `logout()` 同口径）。
     */
    forgetExpiredSession() {
      // issue #431：会话已死 ⇒ 同样先收摊（断 SSE + 清工作台的上一个账号可见面），再清 auth 态。
      notifyUserScopeReset();
      this.user = null;
      // #828：会话已确认死 ⇒ 上一位的语言待补发一并清掉，不能留给下一位（与 logout 同口径）。
      this.pendingLocaleWrite = null;
      // #449：登录第二步的待决凭证也属于「上一个人」，跟着一起清（#1220 连 preflight 阶段一起复位）。
      this.resetAll();
      this.ready = true;
      this.passwordChangeRequired = false;
      this.error = null;
      // 保留 changePasswordError：改密屏已卸载，但下一轮进屏时 onSubmit 会重置它。
    },

    /** 返回重新登录：清全部登录态（旧版 location.reload() 的等价重置）。 */
    backToLogin() {
      this.resetAll();
    },

    /** 登出：撤销服务端会话 + 清本地态（旧版 reload 走渲染未登录，SPA 改为跳 /login）。 */
    async logout() {
      // issue #431：**在 `await` 之前**先收摊——三颗登出按钮（工作台 / 管理台顶栏 / 强制改密屏）
      // 都只调本函数 ⇒ 它是唯一的汇合点；而工作台那条 SSE 不能等服务端回包（会话本来就可能已经死了，
      // 下面也 catch 了失败），晚一步就是一个带死会话的无限重连。具体后果见 lib/userScope.ts。
      notifyUserScopeReset();
      try {
        await api('/api/auth/logout', { method: 'POST' });
      } catch {
        // 会话已失效也按登出处理（旧版对 logout 失败不敏感，reload 后同样未登录态）。
      }
      this.user = null;
      // #828：登出 = 换人的起点 ⇒ 上一位未补发的语言回写一并清掉，不能隔会话漏给下一个账号。
      this.pendingLocaleWrite = null;
      // #449/#1220：登出 = 换人的起点 ⇒ 第二步的待决凭证与 preflight 阶段一并复位（回 identify）。
      this.resetAll();
      this.error = null;
      // 登出后没有会话 ⇒ 受限态一并清掉（否则 App 的闸门会把登录页也挡死）。
      this.passwordChangeRequired = false;
      this.changePasswordError = null;
    },
  },
});
