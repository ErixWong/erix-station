// 默认语言（zh-CN）——i18n key 的权威来源（issue #101 P1；P2 补工作台全量文案，P3 补管理台）。
//
// 约定：
//   ① 新增文案一律先加在这里，再补 en.ts 对译（en.ts 用 `satisfies MessageSchema` 保证键集一致）；
//   ② 命名空间按页面/组件划分：common.*（跨页面复用）、locale.*（语言切换菜单自身）、
//      login.*（登录页）、workbench.*（工作台壳/顶栏）、sidebar.*（侧栏）、tree.*（目录树）、
//      stream.*（消息流 + SSE 事件状态行）、composer.*（输入区）、picker.*（会话浏览 modal）、
//      preview.*（文件预览 modal）、errors.*（运行时错误/兜底提示文案）、
//      admin.*（管理台：llm.* 供应商/模型区 + per-user pane、fde.* FDE 用户区）；
//   ③ `as const` 保留字面量类型，供 vue-i18n 泛型与 DefineLocaleMessage 推导 key 类型；
//   ④ 语言名（locale.zhCN / locale.en）用母语自名（endonym），两种语言下取值相同，不随当前 locale 翻译；
//   ⑤ 插值片段（stream.event.dash / paren）是「可选后缀」的载体：调用方按条件传空串占位，
//      zh 与 en 各自决定后缀的形态（全角/半角括号、破折号间距）。
//   ⑥ 代码注释一律保持中文原文（注释不是用户可见文案，不进 i18n）。

export const zhCN = {
  // 跨页面复用骨架
  common: {
    copy: '复制',
    copied: '已复制',
    close: '关闭',
    loading: '加载中…',
    retry: '重试',
    cancel: '取消',
    create: '创建',
    // 会话默认标题（后端未生成标题时展示）
    unnamedSession: '未命名会话',
    // 会话运行态徽标（侧栏列表项 / 会话浏览 modal）
    runningBadge: '● 运行中',
    // 空态/占位
    emptyDir: '（空目录）',
    noDir: '（无应用）',
    createFirstDir: '先创建应用',
    logout: '登出',
    // issue #1213：通用页码分页组件的文案（components/Pagination.vue）
    paginationLabel: '分页',
    paginationPrev: '上一页',
    paginationNext: '下一页',
    paginationPageSize: '每页条数',
    paginationPageSizeOption: '每页 {size} 条',
    paginationSummary: '共 {total} 条 · 第 {page} / {totalPages} 页',
    // issue #1240：窄档分页摘要（带对象名，如「会话 共 N 条 · 第 X / Y 页」）
    paginationSummaryCompact: '{object} 共 {total} 条 · 第 {page} / {totalPages} 页',
    // 会话对象名（窄档分页摘要用；侧栏会话条 / 管理台会话条共用）
    paginationObjectSessions: '会话',
    // issue #332：`platformAdminHint` / `goToAdmin` 两句已删——无工位的平台管理员被路由守卫
    // 直接送进管理台，上两句在工作台上永久不可达（不留「以防万一」的死文案）。en.ts 同步删。
  },
  // 语言切换菜单自身文案
  locale: {
    label: '语言',
    zhCN: '中文',
    en: 'English',
    // #828 复核查：顶栏语言回写 `PATCH /api/me/locale` 失败时的小字提示（不弹红条、不打断切换）。
    accountSaveFailed: '语言偏好未保存到账号',
  },
  // 登录页（views/LoginView.vue）——覆盖该视图全部用户可见文案。
  // 注意：登录失败/校验失败的提示来自服务端 error.message（auth store 原样透传），不在前端翻译范围内。
  login: {
    workbenchEntrySeatlessAdmin: '这个账号没有工位，无法使用工作台。',
    adminEntryFdeOnly: '当前账号不是管理员，不能在这里登录。',
    adminEntryNotice: '这是管理台入口，仅供管理员使用。两个入口的登录状态互不相通（安全隔离），需要在各自入口分别登录。',
    title: 'FDE Station 登录',
    loginName: '登录名',
    password: '口令',
    submit: '登录',
    submitting: '登录中…',
    // #1220 identifier-first：先填登录名（下一步 preflight），再按后端 `required` 渲染必填项表单。
    next: '下一步',
    changeAccount: '换账号',
    methodsTitle: '请完成以下验证',
    // pending 建立后口令块锁住（只补码，不重输口令）时的说明。
    passwordVerified: '口令已通过验证，不用再输一遍。',
    // 还没过齐时那句提示：`{factors}` 是仍缺的因素名（用 ` / ` 连接，见 LoginView.factorLabel）。
    stillRequired: '还需：{factors}',
    totpHint: '输入认证器 6 位码（本地账号两步登录）。',
    totpLabel: 'TOTP',
    // 合取模型下第一步一封邮件都不发 ⇒ 第一封由「发送验证码」发出去（`emailSend`）。
    emailStepHint: '验证码已发送到 {email}。没收到可以重发。',
    emailSentGeneric: '验证码已发送。没收到可以重发。',
    emailCodeLabel: '验证码',
    // 2026-11-10 用户要求「10 分钟有效这个写到 web 页面上」：分钟数来自服务端 `email_code_ttl_seconds`
    // （`EMAIL_CODE_TTL_SECONDS` 可覆盖），**前端不写死 10**；服务端没给 ⇒ 整句不渲染。
    emailCodeTtl: '验证码 {minutes} 分钟内有效。',
    emailSend: '发送验证码',
    emailResend: '重发验证码',
    emailResendIn: '{seconds} 秒后可重发',
    emailResendFailed: '重新发送',
    emailSending: '正在发送验证码…',
  },
  // 工单 feat-261211-05（issue #1034）：「忘记口令」两步重设（stores/passwordReset.ts + 登录卡内面板）。
  // ⚠ 防枚举红线：`/api/auth/password-reset/request` **恒 200**（账号不存在 / 停用 / 没绑邮箱 / 发信失败
  // 四种情况响应完全一样），所以 `codeSent` 只能说「**如果**该账号存在并绑定了邮箱」——写成
  // 「已发送到你的邮箱」就是替后端宣告「这个账号存在」，把防枚举设计的用意抵消掉了。
  passwordReset: {
    link: '忘记口令？',
    requestTitle: '重设口令',
    requestHint: '输入登录名；如果该账号存在并绑定了邮箱，验证码会发到那个邮箱。',
    loginLabel: '登录名',
    loginPlaceholder: '你的登录名',
    submit: '发送验证码',
    verifySubmit: '重设口令',
    submitting: '处理中…',
    codeSent: '如果该账号存在并绑定了邮箱，验证码已发出',
    verifyTitle: '输入验证码并设置新口令',
    verifyHint: '新口令要满足口令强度要求；改完后原来的登录状态全部失效，要用新口令重新登录。',
    codeLabel: '验证码',
    newPasswordLabel: '新口令',
    confirmPasswordLabel: '确认新口令',
    mismatch: '两次输入的新口令不一致：请把新口令再输一遍。',
    cooldown: '尝试太频繁，已被临时限流：请 {seconds} 秒后再提交，期间反复点只会更久。',
    back: '← 返回登录',
    done: '口令已重设，请用新口令登录',
    // 未收录的错误码一律退到服务端 message（见 passwordResetErrorText）；服务端连 message 都没给时
    // 用这一句，免得红字区空着——空着对用户等于「什么都没发生」。
    genericFailure: '这次重设没有成功：请核对登录名后重试，仍然失败就联系管理员。',
  },
  // #255 首登强制改密（views/ForcePasswordChangeView.vue）：受限会话（portal.md §2.11a）的唯一出口界面文案。
  // 约束：不硬编码端口/域名（部署形态可变、docs/api/portal.md §2.5 cookie 口径与 host 无关），
  // 也不承诺口令最小长度（后端 §2.9.4 现状无该规则，前端不得先于后端承诺）。
  forcePassword: {
    title: '请先修改初始口令',
    intro: '你的口令由管理员代为设置，还没经过你本人之手。改好新口令之前，平台功能保持锁定。',
    currentLabel: '当前口令',
    newPasswordLabel: '新口令',
    confirmPasswordLabel: '确认新口令',
    submit: '修改口令',
    submitting: '修改中…',
    mismatch: '两次输入的新口令不一致',
    incomplete: '请填写当前口令和新口令',
    // 失败态文案：① 留下的 `serverError` / `genericError`（把 code/message 原样拼一句）已被
    // 下面的 `errors.*` 映射表整取代码（码 → 可行动文案），不在 locale 里留旧键免得后人以为还有两条链路。
    // 会话语义（§2.6a）：自助改密保留当前会话、只吊销其它会话 ⇒ 不要写成「需要重新登录」。
    sessionHint: '改密后本次登录继续有效，你在别处登录的会话会失效。',
    logout: '换个账号 / 退出登录',
    // #255 前端 ②：**错误码 → 可行动文案**映射表（portal.md §1.2 / §2.6a / §2.11 / §2.11a）。
    // 每条只写「下一步做什么」；服务端原文与错误码由 `detail` 统一附在句尾（error.message 不在前端翻译范围）。
    // 键名 = 服务端 `error.code`（`unknown_code` / `no_*` 是前端自造的兜底键，不对应任何码）。
    errors: {
      // 401 invalid_credentials：§2.6a 明确「与登录失败同一个码」⇒ 与 401 unauthorized 只能靠 code 区分，
      // 状态码映射绝不能盖过 code 映射（否则输错旧口令会被当成会话过期踢回登录页）。
      invalid_credentials: '「当前口令」不对：请重新输入你现在正在用的那一枚（不是准备换上的新口令）；想不起来就点下面的「换个账号 / 退出登录」，请管理员重新代设一枚。',
      validation_failed: '「{field}」这一项没通过校验：请按说明改好这一项再提交。',
      // 401 unauthorized：会话没了 ⇒ 改密屏已经没有能改密的会话，唯一出路是重新登录（行为见 action=relogin）。
      unauthorized: '本次登录已过期：改密需要一枚有效会话，请点下面的「换个账号 / 退出登录」回到登录页重新登录。',
      forbidden: '当前账号不能执行这次改密：请联系管理员确认账号状态后重试。',
      // 403 cross_origin_forbidden（#234 同源防线，§2.11）：与 forbidden 的差别是「没资格发这个请求」。
      cross_origin_forbidden: '浏览器把这次提交判定为跨站请求，已被同源防线拦下：请在浏览器地址栏里直接打开本站页面后重试，别从其它站点内嵌的窗口里改密。',
      // 405：§2.11a 特意让本端点「不限方法」，就是为了让它不被门改写成 403 ⇒ 见到 405 说明方法在半路被改。
      method_not_allowed: '这个接口只接受 POST：请求方法多半被代理或缓存改写了，请强制刷新页面后重试，仍然失败就把下面这行错误码交给管理员。',
      // 429 / 503 都带 Retry-After（§2.6a）：等待秒数由 {seconds} 注入；缺头时退到 *_no_retry 键。
      rate_limited: '改密尝试太频繁，已被临时限流：请 {seconds} 秒后再提交，期间反复点只会更久。',
      rate_limited_no_retry: '改密尝试太频繁，已被临时限流：请等一会儿再提交，期间反复点只会更久。',
      kdf_busy: '服务器正忙（口令派生的并发闸已满，一次改密要跑两次 scrypt）：这不是你的口令有问题，请 {seconds} 秒后重试。',
      kdf_busy_no_retry: '服务器正忙（口令派生的并发闸已满）：这不是你的口令有问题，请稍后重试。',
      internal: '服务端出错，这次改密没写成：请稍后重试一次，仍然失败就把下面这行错误码原样交给管理员。',
      // 409 `llm_model_not_found`（#289 切片 B2，§1.2 / §4.3）：绑定的 `model_info.id` 在网关里已不存在
      // （模型被删/重建 ⇒ id 变）。与 `forbidden` 的差别：不是没权限，而是**配的那东西没了**；
      // 解法只有一个（管理员在管理台重新选模型），故文案不带参数（`resolveErrorCode` 不给本键注参数）。
      llm_model_not_found: '绑定的模型已在 LLM 网关里被删除或重建：请到管理台 /admin 重新选择该槽位的模型后重试（无权限请联系管理员）。',
      // 未知码兜底：**不许静默成通用错误**，必须把 code 与 HTTP 状态码原样带出来供报障。
      unknown_code: '未收录的错误（HTTP {status}，错误码 {code}）：请重试一次，仍然失败就把上面这行状态码与错误码原样交给管理员。',
      // 统一附在句尾的原始证据（服务端 message 原样透传，不翻译）。
      detail: '服务端说明：{message}（错误码 {code}）',
      // 401 把人送回登录页后，登录页顶部要能解释「为什么被送回来」（措辞不再指改密屏上的按钮）。
      sessionExpiredNotice: '登录已过期：本次改密没有生效，请重新登录后再改一次（口令没有被改掉）。',
      no_message: '服务端未给出说明',
      no_code: '无错误码',
      // validation_failed 的 `error.details.field`（§4.7a 口径：把错误指到具体输入框）。
      field: {
        current_password: '当前口令',
        new_password: '新口令',
        confirm_password: '确认新口令',
        // 契约只保证 field 是字段名；出现没见过的名字（含非字符串）就原样带出来并明说认不出。
        other: '{field}（未收录的字段名）',
        // details 里根本没带 field（或 field 是空串）：不许渲染成空引号「」。
        missing: '未指明字段',
      },
    },
  },
  // 工作台壳（views/WorkbenchView.vue 顶栏 + workbench store 的展示文案/通知）
  workbench: {
    nav: '☰ 导航',
    openNavigation: '打开导航',
    // who 拼接：login（role / fde_name）；无 fde_name 时用 whoNoFde（en 侧改半角括号）
    who: '{login}（{role} / {fde}）',
    whoNoFde: '{login}（{role}）',
    cwdCopyTitle: '{cwd}（点击复制）',
    // issue #1081：顶栏「当前模型」徽标。值 = 会话属主 active FDE 绑定的 main_model_name（后端读时派生）。
    // 语义：「**下一个 run 会用哪个模型**」，不是「当前 run 正在用哪个」（runs 无 model 列、run_start 不下 SSE）。
    modelBadge: '{name}',
    modelBadgeTitle: '{name}',
    toLatest: '↓ 最新',
    resizeSidebar: '调整侧栏宽度',
    resizePreview: '调整预览面板宽度',
    // issue #816 第③⑥步：折叠常驻条 / 展开面板 / 右侧竖串。**外壳文案在这里**，
    // 而「第 7–12 轮」与标题那半句是**数据派生串**（lib/foldIndex：常驻条/面板/竖串卡三处共用同一个写法）。
    foldBar: {
      summary: '🗜 已折叠 {rounds} 轮 · {headline}',
      // 没有可读标题（或标题与范围同字）时用这一条：`{rounds}` 与范围常常是同一个数字，拼起来就是重复（#816②）
      summaryBare: '🗜 已折叠 {rounds} 轮',
      // 范围文案（#816①：lib 只给结构，措辞在这里，否则 en 下会混排中文）
      range: '第 {from}–{to} 轮',
      rangeSingle: '第 {to} 轮',
      rangeTail: '到第 {to} 轮',
      rangeUnknown: '更早的轮次',
      panelTitle: '全部折叠（{count} 条）',
      truncated: '（摘要被夹断）',
      railAria: '折叠位置（点击展开明细）',
      nodeAria: '已折叠到第 {round} 轮',
      // #816④a：面板行内的「查看原文」（懒加载那段折叠前原文；与旧横幅同一个词）
      viewOriginal: '查看原文',
    },
    // composer 占位符（store.inputPlaceholder 计算属性）
    inputPlaceholder: '输入任务，Enter 发送（Shift+Enter 换行）',
    // synthetic 消息前缀（store.addMessage 拼接）
    systemInjection: '〔系统注入〕{content}',
    // 停止请求已发出（消息流分隔行）
    stopRequested: '已请求停止…',
    // 桌面通知（run_end 且页面在后台）
    notifyFailed: '运行失败：{code} — {message}',
    notifyEnded: '运行结束：{reason}',
    notifyDone: '运行完成',
    // issue #808：顶栏「账周期 + 本周期用量」徽标 + 明细弹窗。判断在 lib/usageLabel，金额在 lib/money。
    usage: {
      title: '账周期与用量',
      loading: '…',
      reading: '正在读取…',
      shortDay: '日',
      shortMonth: '月',
      shortUnknown: '?',
      shortLifetime: '累',
      badgeUnknownTitle: '暂时拿不到读数',
      // #1195：徽标「状态词」（颜色不单独承重，色觉差异用户也要能读出接近/用满/超额）。
      badgeNearLimit: '接近额度',
      badgeUsedUp: '额度已用满',
      badgeOverLimit: '已超额度 {amount}',
      fullDay: '本日',
      fullMonth: '本月',
      fullUnknown: '周期未知',
      tipUsed: '{period}已用 {spend}',
      tipUsedUnknown: '已用 {spend}（周期未知：key 上的重置周期不在白名单里）',
      tipBudget: '额度 {budget}',
      tipRemaining: '剩余 {remaining}',
      tipReset: '{reset} 清零',
      tipLifetime: '未设额度：{spend} 是建 key 以来累计，不随周期清零',
      usedOf: '已用 {spend} / {budget}',
      overage: '已超额 {amount}',
      remaining: '剩余 {remaining}',
      resetAt: '{reset} 清零',
      noBudget: '未设额度，当前为终身累计 {spend}',
      noReading: '暂时拿不到读数',
      retry: '重试',
      noData: '该区间无数据',
      chartLabel: '每日用量',
      // 紧贴 chart 上方的一句摘要（同一行 `·` 分隔）：替代会被读反的 y 轴左右标签。
      chartSummaryTotal: '近 30 天合计 {spend}',
      chartSummaryMax: '单日最高 {amount}（{day}）',
      chartSummaryNoSpend: '近 30 天无花费',
      close: '关闭',
    },
  },
  // 侧栏（components/SidebarPanel.vue / DirSelect.vue）
  sidebar: {
    dirLabel: '应用',
    newDirOption: '＋ 新建应用',
    refreshTitle: '刷新应用列表与文件树',
    newDirTitle: '新建应用',
    newDirLabel: '应用名（小写字母、数字、下划线、连字符；不能以连字符或下划线开头/结尾；最长 63 字符）',
    newDirPlaceholder: '例如 my-app',
    newSession: '＋ 新会话',
    browse: '浏览会话',
    browseTitle: '浏览会话（Ctrl/⌘+K）',
    noSessions: '暂无会话',
    // PR #1415 评审 N-3：§8.5 起创建入口只在书架 ⇒ 工作台空态必须给一条去书架的路（不是死胡同）。
    noAppGoShelf: '还没有属于你的应用：先到应用书架扫描磁盘建架，再回来开对话。',
    goShelf: '→ 去应用书架',
    // issue #1240：目录数 > 100 时下拉旁的一行提示（不做目录翻页）
    dirsOverflowHint: '共 {total} 个目录，仅列前 100',
    // issue #107：会话卡片内联重命名（铅笔图标按钮的 title/aria-label + 编辑框占位符；#112 改 SVG 图标）
    rename: '重命名',
    renamePlaceholder: '会话名称',
    // issue #114：「AI 改名」按钮（点击才调一次 LLM 生成标题）+ 行内 loading 提示
    aiRename: 'AI 改名',
    aiRenaming: 'AI 命名中…',
    // issue #197：会话列表项副行的每会话消息数（口径同头部状态行：全量 messages 行含 synthetic）
    messageCount: '{count} 条消息',
    // issue #488：会话「隐藏」。**D1：界面一律用「隐藏」，不许出现「删除/delete」字样**
    //（tooltip、aria-label、确认文案、键名全算）——后端 DELETE /api/sessions/:id 写的是 status='archived'，
    // 账本（transcript / runs / messages / run_events）一个字节都不动，叫「删除」就是在撒谎。
    hide: '隐藏',
    hideBusy: '隐藏中…',
    hideConfirm: '隐藏这个会话？',
    hideConfirmOk: '确认隐藏',
    // **D2 的唯一补救提示，不是装饰**：全仓没有 unarchive 端点、listSessions 也不带 include_archived
    // ⇒ 隐藏后界面上找不回来。这句话必须出现在确认态里，否则用户会以为能从哪儿 Undo。
    hideConfirmNote: '隐藏后它不会再出现在列表里，界面上找不回来；如需找回请联系管理员。',
  },
  // 目录树面板（components/DirectoryTree.vue）
  tree: {
    title: '文件树',
    selectDirFirst: '先选择应用',
    reloadHint: '刷新文件树',
    // issue #1213 第一片：目录树的 keyset 分页（`GET /api/files/tree?after=&limit=`）——每个还有下一页的
    // 目录在其子项末尾多一行「加载更多」（复用通用 `LoadMore` 组件）。
    loadMore: '加载更多',
    // issue #472：上传（`POST /api/files/upload`）。文案覆盖工单要求的八项：按钮 / 上传中 / 成功 /
    // 失败 / 覆盖确认 / upload_disabled / 超限 / 断流。
    upload: {
      button: '上传',
      hint: '上传文件到当前应用（需管理员为该账号开启「文件上传」）',
      busy: '上传中…',
      success: '已上传 {count} 个文件',
      allSkipped: '未上传（{count} 个已存在的文件都选了不覆盖）',
      overwriteConfirm: '「{name}」已经存在。要用上传的版本覆盖它吗？（覆盖会丢掉磁盘上的现有内容）',
      errDisabled: '这个账号没有上传权限：请让管理员在管理台的用户编辑里开启「文件上传」。',
      errTooLarge: '文件超过单文件大小上限（FILE_UPLOAD_MAX_BYTES）。',
      errInterrupted: '上传中断了（网络或页面被切走），重试即可。',
      errNoDir: '目标应用不存在了：先 ↻ 刷新文件树。',
      errGeneric: '上传失败（HTTP {status}）。',
    },
  },
  // 消息流（components/StreamPanel.vue）+ SSE 事件状态行（composables/useEventStream.ts）
  stream: {
    chooseOrNewSession: '选择或新建会话',
    // issue #867：实时流（SSE）连接态状态条（`components/StreamStatusBanner.vue`）。
    // 措辞铁律：只用状态词——历史正文仍在屏上，这里说的只是「实时更新断了」，
    // 不是界面坏了（所以不用告警红、不用弹窗，也不许出现「错误 / 失败 / 崩溃」那类词）。
    status: {
      disconnected: '实时更新已断开',
      disconnectedHint: '已加载的内容仍在，但收不到新消息',
      reconnecting: '实时更新重连中…',
      reconnectingHint: '正在重新接上实时流',
      reconnect: '点此重连',
    },
    // 工具卡片单行摘要兜底（参数 JSON 尚未成形）
    argsPending: '（参数生成中…）',
    // 工具卡片 dig 兜底（tool_call_delta 阶段，args 仍在流式生成）
    argsStreaming: '（参数流式生成中…）',
    // issue #188：助手推理块标题（与正文分离、默认收起、可展开）
    reasoning: '推理过程',
    // issue #189：折叠段（compaction）横幅：独立分隔条样式 + 摘要默认收起 + 查看原文（只读懒加载）
    folded: {
      // #375：横幅只说轮范围。原先那个「N 条」取自投影 `meta.foldedPayloadMessages`，而 erix-agent
      // 0.25.0（erix-agent#461）之后它的语义变成「本条记录携带的归档条数」（会话级去重 + 夹断之后），
      // 长会话上会明显偏小 ⇒ 再说「已压缩 N 条」就是说假话。缺 range 的存量行才退回条数口径。
      range: '已压缩第 {from}–{to} 轮',
      countOnly: '已压缩 {count} 条消息',
      bare: '已压缩',
      // D 片（issue #392）：可见性说明。标题只回答「压缩了什么」，这一行回答「现在谁看不见它」——
      // 折叠之后原文对模型不再逐字可见，只剩摘要；而「有没有摘要」直接决定这句话是安慰还是空头
      // 支票，所以必须两态。`hasSummary` **键缺席**（旧 DTO）⇒ 整行不渲染，延续 #390-A「键缺席=不知道」
      // 那一条纪律：宁可不说，也不拿旧数据凭空断言「这次没摘要」。轮数只在有 `foldedRoundRange` 时报；
      // 拿 `foldedPayloadMessages` 报轮数是 #375 已经定过性的假话（那玩样儿是归档条数）。
      visibility: '这 {n} 轮原文对模型已不再逐字可见；下面这份摘要就是它留下的全部。',
      visibilityNoSummary: '这 {n} 轮原文对模型已不再逐字可见；本次没有生成摘要，要看原文请点「查看原文」。',
      visibilityBare: '这部分原文对模型已不再逐字可见；下面这份摘要就是它留下的全部。',
      visibilityNoSummaryBare: '这部分原文对模型已不再逐字可见；本次没有生成摘要，要看原文请点「查看原文」。',
      // issue #440：**三态**的前两态（数据来自账本 `foldedFacts`，不是 `hasSummary`）。
      // 第一态必须把「LLM 语义摘要」说出口：fold-llm 把 `record.summary` 写成字面量 "missing"，
      // 旧实现据此说「本次没有生成摘要」——而账本里明明躺着 2048 B 语义摘要，那是 #440 的原文病症。
      visibilityLlm: '这 {n} 轮原文对模型已不再逐字可见；留下的是 LLM 语义摘要（fold-llm），完整细节请看原文。',
      visibilityLlmBare: '这部分原文对模型已不再逐字可见；留下的是 LLM 语义摘要（fold-llm），完整细节请看原文。',
      // 第二态：只有机械替代物（fold-statistical）。如实说「没有 LLM 语义摘要」，不把它包装成语义摘要。
      visibilityMechanical: '这 {n} 轮原文对模型已不再逐字可见；本次只留下机械替代物（fold-statistical），没有 LLM 语义摘要，细节请看原文。',
      visibilityMechanicalBare: '这部分原文对模型已不再逐字可见；本次只留下机械替代物（fold-statistical），没有 LLM 语义摘要，细节请看原文。',
      // 「摘要被夹断」标记（账本 `truncated:true`）——挂在同一行末尾，零新增 UI 结构。
      summaryTruncated: '（摘要过长，已被夹断；完整内容请点「查看原文」。）',
      viewOriginal: '查看原文',
      // #388：原文块自己的收起入口（只隐藏、不清缓存，再展开不重发）
      collapseOriginal: '收起原文',
      // 原文只读展示
      originalEmpty: '（无文本内容）',
      // #384：一个 turn 在账本里有四类内容（`text` / `reasoning` / `toolCalls[]` / user 身份），旧实现只画
      // `text` ⇒ 真的干了活的那几轮（只有思考 + 工具调用）整片渲染成上面那个占位符（真机 round 100 的
      // 112 条里 40 条如此）。现四类都画，占位符语义收窄成「四类真的都空」。
      // #816 ④b：`originalRoleUser`（旧「角色标签」文案）下线——正文改用主对话同款 `MessageBubble`，
      // 角色由 `.msg.<role>` 气泡自己表达，标签重复且不再对齐主对话。
      originalTool: '🔧 {name}｜{args}',
      originalToolFailed: '（失败）',
      // #375：404 语义已收窄成「range 与归档两条路都拿不出正文」。旧文案那句「上游未保留折叠前载荷」
      // 在 0.25.0 之后会在数据完好时说假话（差分被去重吸空也会走这条）。
      originalMissing: '这一段没有可显示的原文（账本里也没有）',
      // 归档只是差分/被夹断：用后端 `truncated` 布尔位判，条数取 `dropped_messages`
      //（只给布尔、截断标记由前端出，同 §4.4a-1 口径）。
      originalTruncated: '本次归档被截断（另有 {count} 条未单独存档），以下为按轮号从账本补齐的原文',
      originalError: '原文加载失败：{message}',
    },
    // issue #189（追加）：当前会话头部状态行「N 条消息 · 已压缩 M 次」+ 克制提示（仅 M≥1）
    sessionStats: '{count} 条消息',
    sessionStatsCompacted: '已压缩 {count} 次',
    sessionCompactionHint: '上下文已开始压缩；如需保留完整细节，建议新开会话',
    // #451（compactionStats 观测面）：会话头部的**本会话累计**压缩行。
    // 为什么单独一行而不并进上面那句：上面那个 folded 是「本页 DTO 里带 folded 字段的消息数」，
    // 口径不同（那是投影里看得见的折叠横幅条数，这是引擎逐轮写的层统计）；两个数并列会互相矛盾。
    // 措辞钉住两件事：① 是本会话累计（不是本次 run）；② 压缩是正常工作，不是故障（不红、不警告）。
    sessionCompactionSummary: '本会话压缩：{parts}',
    sessionCompactionLayer: '{layer} {count} 次',
    sessionCompactionLayerSaved: '{segment}（省 {saved} token）',
    sessionCompactionHintTitle: '累计自 {rounds} 轮统计，最近一次在第 {last} 轮',
    sessionCompactionHintTitleNoRound: '累计自 {rounds} 轮统计',
    // 层名（键 = 引擎 `COMPACTION_PIPELINE` 的 id；顺序由前端 lib 定，不靠对象键序）
    // 层名自带「折叠」二字：计数单位是「次」（TTL 折的是工具结果、窗口折的是整轮，都不是「条消息」，
    // 说「次」才两边都真）。模板因此只留 `{layer} {count} 次`，中文不必在标签后硬塞一个空格。
    sessionCompactionLayers: {
      ttl: 'TTL 折叠',
      slidingWindow: '窗口折叠',
      foldStatistical: '统计折叠',
      foldLlm: '策略折叠',
      anchors: '锚点折叠',
      enforceSize: '裁剪折叠',
    },
    // 试用台账 #10：更早消息分页入口（后端一直分页，前端此前从不取更早批次）。
    loadOlder: '加载更早消息',
    loadOlderLoading: '正在加载…',
    // issue #300：被停止/失败的 run 零助手锚点 ⇒ 正文区本来一片空白；历史端点把已生成的
    // assistant_delta 聚合成一条合成项下发。**中性口径**：既不说「已完成」（它没完成）也不说
    // 「错误」（半截正文不是错），zh 语义必为「已中止 · 部分输出」。
    partialOutput: {
      label: '已中止 · 部分输出',
      truncated: '输出在停止前未生成完全（已截断）',
      // issue #502 形态 M（#278 底线）：这次 run **一个字都没留住**（无 assistant 锚点，
      // `round_end.final_text` 与 `run_end.partial_text` 两处都空）⇒ 历史投影给一条占位合成项，
      // 界面出一行**中性**提示而不是空气泡。措辞不许写成故障（不是红色 .syserr 行）。
      placeholder: '这段输出的正文没能留存（中止时未落库），下面按终态继续。',
    },
    // issue #243：终局正文是「被文本化的工具调用」⇒ 该轮助手气泡的一行中性状态词。
    // run 正常结束，这不是故障 ⇒ 文案只用「可能不完整」，不用「错误/失败」这类告警词。
    textualized: {
      label: '这条回复是机器标记 · 报告可能不完整',
      hint: '模型把工具调用写进了正文；本次运行正常结束，但最终答复可能不是结论',
    },
    // issue #346：这句输入所属的 run 在起跑前就被停止（一个字都没执行）。
    // 界面仍看得见那句话（正文画删除线），额外给一行语义文字做无障碍/语义兜底。
    cancelled: {
      label: '已取消（未执行）',
    },
    // mermaid 图块（参考 pi-web MermaidBlock）：预览/源码切换按钮文案与渲染失败提示
    mermaid: {
      preview: '预览',
      source: '源码',
      error: '图表渲染失败（语法错误），以上展示源码',
    },
    event: {
      resync: '事件流需重同步（{why}），正在重连补发…',
      resyncBufferOverflow: '服务端缓冲溢出',
      // issue #502 形态 M：这里原本的 `partialOutputLost` **是故意删掉的**：SSE 快照帧已不带占位
      //（后端在缓冲为空时**根本不发帧**），那行分隔行再也响不响；「正文没留住」这行现在由历史投影
      // 走 `stream.partialOutput.placeholder`。（旧文案尾巴「…后端帧 `source:'none'` + `placeholder:true`，
      // 中性分隔行不是错误」一并删除；本次跑不依赖它。）
      attempt: 'round {round} · 尝试 {attempt}/{max}',
      // issue #288（缺陷 B）：worker 被宿主杀掉并重排（之前用户只看到同一个工具卡片亮 3 次，
      // 最后拿一句没原因的 attempts exhausted）。载荷是 portal 在 release-requeue 分支合成的：
      // {attempt, max_attempts, reason, killed_by, silent_ms?}。**{silent} 是可选后缀片段**，
      // 调用方没时长时传空串（同 dash/paren 口径），所以本文案不得依赖 {silent} 非空。
      attemptKilled: '第 {attempt}/{max} 次尝试被终止（{cause}），已重排等待重试{silent}',
      // killed_by 只认这两个值（docs/api/portal.md §5.3）；键名用上报值原文，不 camelCase。
      attemptKilledCause: {
        watchdog: '执行期静默超时，被看门狗终止',
        crash: 'worker 非预期退出',
      },
      // 静默时长后缀：单位由 lib/toolSummary.formatDuration 连着数值一起给（文案不自带 ms）。
      attemptKilledSilent: '（静默 {dur}）',
      // killed_by 是 additive 字段：未知/缺失时的兼容文案（不得出现 [object Object] / undefined）。
      attemptKilledUnknown: '原因未知',
      // issue #288（缺陷 C）：崩溃恢复时引擎把「有 tool_use、无 tool_result」的挂起工具**不再
      // 自动重放**（runner 传 `replayPolicy: 'per-tool-declaration'`），是否重试交回模型。中性文案：
      // 不重放 ≠ 失败（工具卡片已由成对的 tool_result 亮成失败），所以走灰色分隔行而不是错误行。
      // {tool} 是**可选后缀片段**（同 attemptKilledSilent 口径）：工具名不可信时调用方传空串。
      toolReplaySkipped: '工具执行被中断，未重放，由模型决定是否重试{tool}',
      // 工具名后缀：名字来自 payload（引擎透传，属外来数据），脏值在调用方已被 typeof 守卫拦掉。
      toolReplayTool: '（{name}）',
      // issue #371-A：引擎 `persistence_error{fatal:false}`（erix-agent#461 起）——落盘失败但**不终止
      // 本次任务**（剥掉的是折叠归档，原文仍在各轮记录里，#375 负责取回）⇒ 中性分隔行，不用红色。
      // 致命的那条（`fatal:true` 或旧版无字段）不在这里刷，由 `run_end` 的 `persistence_failed` 红面负责。
      persistenceDegraded: '落盘降级：{operation} 记录未存入（本次任务不受影响）',
      // issue #421：引擎承诺、本站以前订不到的 4 类诊断事件（均为**中性分隔行**，不刷红——
      // 它们说的是“配置没生效 / 能力缺失 / 这批没入账”，不是“本轮失败”）。
      strategyFallback: '压缩未使用配置的策略：引擎兜底 sliding-window（整轮丢弃、不摘要，第 {round} 轮起）',
      metadataMissing: '模型上下文元数据缺失：本次 run 的压缩与聚合输出预算已关闭',
      capabilityDegraded: '存储端缺少 {method} 能力：本次 run 对应的持久化被跳过（中途崩溃不可恢复）',
      resumeJournalSkipped: '崩溃轮的 {count} 条工具结果未入账（第 {round} 轮），下次恢复将依赖账本（run snapshot 已于 #640 退役）',
      resumeJournalSome: '若干',
      // issue #438 切片 B（erix-agent 0.29.0）：`LoopEvent` 新增的两类**展示类**诊断事件。
      // 数字没给就 `?`（#283）、外来标识符过形状闸（#261）——调用方已归一，文案不得再编数。
      compactionDeferred: '本轮未折叠：请求尾部是未结清的工具调用（第 {round} 轮，{reason}），下一轮再折',
      budgetBelowWorkingSet: '折叠后仍超预算：工作集 {workingSet} tokens > 预算 {budget} tokens（连续 {attempts} 次），本次 run 提前收尾；引擎建议预算 ≥ {suggested}',
      // issue #442（erix-agent 0.30.0）：`LoopEvent` 27 类里唯一「进时间线」的新类型。它是随后那次上游 400
      // 的**唯一归因信号**，所以用中性分隔行（不是红面：「请求已原样发出」不是「本轮已失败」）。
      userTurnGuardUnrecoverable: '请求视图仍缺 user 轮（回补全失败，第 {round} 轮，{channel}/{reason}）：请求已原样发出，上游可能拒绝它',
      // 工单 261204-06（erix-agent 0.35.0）：`resume_input_dropped`（发射点 0.35.0 `orchestrator.js:2840`，
      // 载荷 `{ runId, round: 0, fields: string[] }`）——**续跑时调用方这次递进来的输入被丢掉了**。本站
      // `resume` 会传 task ⇒ 这是用户看得见的损失（「我刚才补的那句没生效」），所以进时间线、且刷新后仍在。
      // 中性分隔行而非红面：它说的是「这次输入没进来」，不是「本轮已失败」。`{fields}` 由调用方逐个过
      // 形状闸（#261）后交出，整份缺失是 `?`（#283）⇒ 文案不得再自己编字段名或补数（载荷里 `round` 恒为 0，
      // 那是引擎的占位值，不是「第 0 轮」）。
      resumeInputDropped: '续跑输入被丢弃：调用方这次递进来的 {fields} 没有进入本次续跑的请求，模型看不到它',
      recovering: '重试中（{attempt}/{max}）',
      recovered: '重试成功',
      // issue #321（erix-station）：judge 永远只是**意见**，不是验收——分轴展示（工具审计 / 目标判断 /
      // 方向 / 扩轮是不同维度，可同时非空，不做三个互斥态）。「已完成」唯一来源是 run 终态分隔行
      //（run_end）；本站 runner 不传 finalGuard ⇒ verification 恒 skipped，本组文案一律不得出现
      //「已核验 / 已验证」这类承诺。axes 之间用「 · 」由调用方拼接。
      judgeAxes: 'judge：{axes}',
      // 轴一 · 工具审计：executed 的语义是「本次工具调用被放行」，不是任务完成（原试用反馈第 4 条放大器）。
      judgeAuditExecuted: '工具审计：已放行（非任务完成）',
      judgeAuditPassThrough: '工具审计：已放行（{mode}，非任务完成）',
      judgeAuditBlocked: '工具审计：已拦截（本次工具调用未执行）',
      // extend / extend+redirect / decline_extend 是扩轮处置而非审计结论（实测存在 kind=intercept 而
      // action=extend+redirect、真实审计为拦截的情形）⇒ 从这类 action 反推「工具已执行」会被骗，
      // 工具是否真的执行以**工具卡片**为准，这里只做中性说明。
      judgeAuditUndecided: '工具审计：结果未知（{action}），执行与否以工具卡片为准',
      // 轴二 · 目标判断：done=true 固定为「评审认为目标已达成（未独立核验）」并声明收尾由模型自判
      //——「任务主体完成但还有扫尾工作」是合法状态，不许写成「已完成」。confidence 仅有限数才透出。
      judgeGoalDoneTrue: '评审认为目标已达成（未独立核验；是否收尾由模型自行判定）',
      judgeGoalDoneFalse: '评审认为目标未达成',
      judgeConfidence: '（置信度 {confidence}）',
      judgeReason: '评审理由：{value}',
      // 轴三 · 方向：on_track 是常态不刷屏；uncertain / off_track 不得被 passThrough/extend 分支遮掉。
      judgeDirectionOffTrack: '方向：可能偏离',
      judgeDirectionUncertain: '方向：不确定',
      // 轴四 · 扩轮意见（来自 decision.extend；不虚构 tier、不做成本估算，那些属 #282）。
      judgeExtendSuggest: '建议扩轮',
      judgeExtendDecline: '不建议扩轮',
      // 中性降级：评审调用失败（degraded）与引擎新增的未知 action——灰色 judge 面板行，不刷红、不解读。
      judgeDegraded: '评审降级（{error}），本轮未给出意见',
      judgeUnknownAction: '评审动作：{action}',
      judgeNoDetail: '评审事件（无可解读细节）',
      compaction: '上下文折叠（round {round}，策略 {strategy}）：{folded} 轮折叠，{before} → {after} tokens{degrade}',
      // #464 A：策略名是引擎写实例上的那个名字（含库层兜底 `sliding-window`），不是配置项原文；
      // 旧事件没这个字段 ⇒ 拿它填一个显式的「未知」，而不是留空让人以为「策略叫不出名字」。
      compactionStrategyUnknown: '未知',
      // erix-agent #469 后续（A2）：折叠事实在引擎侧是**故意静默**的（只进
      // `CompactionStat.foldSummary`，不新增事件类型），不拼这里就只有去看日志的人才知道。
      // `degradeNote` 由本文件拼好（括号整块交给文案，代码不拼标点）。
      // ⚠ issue #442（erix-agent 0.30.0）：`compactionDegraded`（「摘要已降级：{kind}」）**已删除**
      // —— 引擎不再生产 `foldSummary.degradeKind`（摘要器失败现在是终局错误，见下面
      // `runErrorCode.summarizerFailed`）。删掉而不是留着，是为了让「已退役的键不许复活」在 i18n
      // 这一层也有据可查：想加回来就必须同时改这一行注释与那两条判据。
      compactionDegradeNote: '（⚠ {body}）',
      compactionBudgetExhausted: '摘要预算耗尽（没来得及自愈重试）',
      compactionInputClipped: '摘要输入被裁（丢 {rounds} 轮 / {messages} 条，据不完整材料写成）',
      compactionTruncated: '摘要被输出预算截断',
      finalGuard: 'final guard：{action}{dash}',
      forcedFinal: 'forced final（round {round}）：{reason}',
      // issue #442（erix-agent 0.30.0 / 上游 #476）：终稿正文是**引擎兜底文案**时的中性标记
      // （`termination.finalTextFallback === true`）。**中性、不进红色面**：它不是故障，
      // 是引擎在如实交代「这次收尾没产出正文」。缺这条的用户体验：正文区那段话看起来像模型写的。
      finalTextFallback: '（本次收尾未产出正文：以上为引擎兜底文案，非模型输出）',
      // issue #243（第 3 步）：终局正文是一段**被文本化的工具调用**（模型把 tool call 吐进 content，
      // 引擎当最终文本收下 ⇒ run 正常 finished，但交付报告没生成）。措辞是**状态词、不是警报**：
      // 不许出现「⚠ / 失败 / 错误」，也不许渲染成红色（它落在中性 `.roundsep` 分隔行上）。
      // `{dash}` 是命中的那条特征片段（`stream.event.dash`），**没给就是空串**——整句必须独立成立。
      toolCallTextualized: '模型把工具调用写进了正文，这次调用没有真的执行{dash}',
      runEnd: 'run 结束：{reason}{usage}',
      runEndNormal: '正常完成',
      missedRunEnd: '连接中断期间该 run 已结束（详情见运行记录）',
      runFailed: 'run 失败：{code} — {message}',
      // issue #442（erix-agent 0.30.0 / 上游 #661）：run 级错误码 → 人话。码表在
      // `lib/terminationReasons.ts#RUN_ERROR_CODE_LABELS`（与 `RUN_RETRYABLE_ERROR_CODES` 同一处，
      // 单一真相），这里只放文案。缺这条的用户体验：`failed — No summary was produced...`
      // （引擎原文，英文技术句），用户读不出「这是摘要器的问题，可以重试」。
      runErrorCode: {
        summarizerFailed: '压缩摘要器调用失败 ⇒ 本次运行失败（不是降级：上下文没能压缩，重试即可）',
        // issue #802：上游正文是 Go `http.NotFound` 的默认串（`404 page not found`）⇒ 网关根本不服务
        // 这个路径（典型：绑定的 base_url 缺 `/v1` 前缀），**不是**模型不存在。判据在
        // `lib/terminationReasons.ts#isGatewayMuxNotFound`（code + message 双条件，只按 code 会误伤真 404）。
        llmEndpointNotFound: '上游网关不认识这个请求路径（404）⇒ 检查绑定的 base_url（常见原因：缺 /v1 前缀），或该模型在网关里已被下线',
      },
      // issue #212：失败原因的用户可读标签（双语必须同时补，en.ts 的 `satisfies MessageSchema`
      // 会在漏译时编译报错）。键名故意用引擎 reason 原文（不 camelCase），以便与
      // lib/terminationReasons.ts 的 RUN_END_LABEL_REASONS 逐项对齐。
      // issue #236：**除 `end_turn` 外的每个 reason 都有标签**（`end_turn` 走 runEndNormal）。#212 那条
      // 「既有 failed / aborted / max_rounds_cap 保持原样透传」在 #236 验收面（「按停止后看到的是母语
      // 文案」）下作废；且终态分隔条现在会从历史投影出来，任何 reason 都会上屏。引擎新增的未知值
      // 不进本表 ⇒ 文案回落 reason 原文（§5.3 向后兼容）。
      runEndReason: {
        // 账本没落盘（transcript 轮记录 / run-state 写失败）→ 崩溃恢复可能重复工具副作用，语义最重。
        // ⚠ 措辞随 issue #640 改过：0.33 起本站没有 run snapshot，但 `persistence_failed` 这个
        //   **错误类型与红色分级一字未动**（裁决理由见 docs/data/model.md §1.7）——改的只是「落盘的是什么」。
        persistence_failed: '账本未落盘（崩溃恢复可能重复副作用）',
        // 终稿未经 final guard 核验 → 用户必须自己复核
        final_guard_unverified: '终稿未经核验',
        // issue #236：用户主动停止（最常看到的那一条，此前上屏是裸英文 `aborted`）
        aborted: '已中止',
        // 引擎判定失败（`termination.errorCode` 有值时另追加 `（code=…）`）
        failed: '运行失败',
        // 撞轮数上限（finished 收场，但属异常截断）
        max_rounds_cap: '达到轮数上限',
        // 模型不再调工具就收尾（引擎的正常终态之一）
        no_tool: '模型未再调用工具',
        // 评审判定「已完成」（意见，不是独立核验）
        judge_done: '评审判定完成',
        // 连续多轮没有新输出
        stall: '进展停滞',
        // 续跑（continuation）次数耗尽
        continuation_exhausted: '续跑次数耗尽',
      },
      // issue #212：persistence_failed 的落盘细节（worker 透传引擎 termination 的
      // operation/phase/sideEffect；工作台必须能看见 phase）
      runEndPersistence: '落盘细节 {operation}/{phase}/{sideEffect}',
      // 工具卡片结果行（tool_result：ok/err 标记 + 摘要 + 耗时）。括号里的时长由调用方
      // `formatDuration(ms)` 给全量可读串（`12ms` / `4.3s` / `1m 5s`），文案不再自带 `ms` 单位
      //（issue #283：单位与数值必须一起格式化，否则无法支持非毫秒档）。
      toolResult: '{mark} {digest}（{dur}）',
      // 没有时长时的同一行（issue #283：引擎未给 duration 的调用不得伪造成 `0ms`，也不得留空括号）
      toolResultNoDur: '{mark} {digest}',
      // 可选后缀片段（调用方按条件传空串占位）
      dash: ' — {value}',
      paren: '（{value}）',
    },
  },
  // 输入框上方常驻动量状态条 + 消息时刻（issue #282 A/B 两块）。
  // 口径（「不伪装精确」）：`~` 是速率估算标记（rateHint 双语都写了）；tokens 段只出 run_end.usage
  // 真值（拿不到就整段不出，绝不显示 0）；时长未知就不出（不写 00:00）。
  runStatus: {
    aria: '运行状态',
    running: '运行中',
    idle: '空闲',
    // `round` 是引擎侧标识符（不翻译），只拼数字
    round: 'round {round}',
    // 输出量（前端按收到的流式增量累计的 UTF-8 字节数）
    output: '↑ {size}',
    // 速率：**必须**带 `~`（前端滑窗估算，不是上游真值）
    rate: '~{rate} tok/s',
    rateHint: '速率是前端按字符数近似的估算值（非上游真值）',
    // 终态 tokens：只出 run_end.usage 真值；没给就整段不出（不显示 0 tokens）
    tokens: 'tokens ↑{input} ↓{output}',
    tokensInput: 'tokens ↑{input}',
    tokensOutput: 'tokens ↓{output}',
    runElapsed: '本 run {dur}',
    lastRunElapsed: '上次 run {dur}',
    tools: '工具 {count} 次',
    toolsAvg: '（均 {dur}）',
    // 冻结判据：最后一次流式/工具事件距今 > RUN_FROZEN_THRESHOLD_MS（5s）。#425 后这句只在
    // **相位未知**（旧后端/首帧前）时才用；颜色改由 RUN_STALL_THRESHOLD_MS 负责（见下面 phase*）。
    frozen: '已 {sec}s 没有新内容',
    // 硬刷新边界（状态条 tooltip）：`run_end` 不在历史回放白名单；#425 只把历史 `round_end` 的累计用量放进来了。
    refreshBoundary: '刷新后运行中的速率与时长会丢失（run_end 不在历史回放白名单）；上次 run 的 token 与上下文窗口仍会显示（来自历史 round_end 的累计用量）',
    runningElapsed: '已运行 {dur}',
    runningHint: '该 run 仍在执行：数值每 1 秒刷新',
    messageTimeTitle: '消息时刻',
    // ---- issue #425：相位与 token（目标：界面一直说得出自己在等什么，不让用户猜）----
    // 相位三选一（运行中常驻）。名字里的 {tool} 是上游给的工具名（英文标识符，不翻译）。
    phaseAwaiting: '等待模型回复中 {sec}s',
    phaseAwaitingHint: '请求已发出，模型还没开始回话。上下文越大，“首字节前的静默”可以正常地长达几十秒，这不是故障',
    phaseTool: '正在执行工具 {tool}（{sec}s）',
    phaseToolNoName: '正在执行工具（{sec}s）',
    phaseToolHint: '工具在容器内真实执行（构建/测试/dev server 等），这一步的时长不取决于模型',
    phaseStreaming: '正在生成',
    phaseSilent: '已 {sec}s 没有新内容',
    // 上下文占用：分子 = 本轮输入 token（上游真值），分母 = 模型窗口（管理员给该模型配的值）。
    context: '上下文 {pct}%（{used}/{window}）',
    contextHint: '本轮发给模型的上下文：{used} tokens，模型窗口 {window} tokens（接近满时平台会自动折叠旧轮内容）',
    // 本轮 / 本 run token：全部是上游真值（`usage` / `round_end`），不带 `~`。
    roundTokens: '本轮 tokens ↑{input} ↓{output}',
    roundTokensInput: '本轮 tokens ↑{input}',
    roundTokensOutput: '本轮 tokens ↓{output}',
    roundTokensHint: '本轮真实用量（上游返回的 usage）；↑ 是发给模型的上下文，不是花费',
    runTokens: '累计 {tokens}',
  },
  // 输入区（components/ComposerBar.vue）
  composer: {
    send: '发送',
    stop: '■ 停止',
    // issue #261B：上一条发送以失败终局收场时的一键重发（仅输入框为空 + 无活跃 run 时可见）。
    retry: '重试上一条',
    // issue #370：运行中说话的两个动作。命名纪律：叫「转向」不叫「打断并转向」——语义与 pi 的
    // steer 完全一致（当前轮工具调用跑完、下一次 LLM 调用之前停下），但 5 个字会在用户最需要
    // 按下它的那一刻把人吓住（理由全文见 docs/portal.md §4.3a）。
    placeholderRunning: '运行中也能说话：Enter 转向，Alt+Enter 排队',
    steer: '转向',
    steerHint: '当前这一轮跑完就停下来，用这句话继续（正在执行的工具会先跑完）· Enter',
    followUp: '排队',
    followUpHint: '等当前任务正常结束后，按顺序把这句话发出去 · Alt+Enter',
    hintEnterSend: '发送',
    hintEnterSteer: '转向',
    hintAltFollowUp: '排队',
    hintShiftNewline: '换行',
    hintSlash: '查看命令',
    hintAt: '引用文件',
  },
  // issue #370：待发送输入队列条（components/QueuedInputsBar.vue）
  queued: {
    count: '{n} 条待发送',
    steerCount: '{n} 条转向',
    followUpCount: '{n} 条排队',
    expand: '展开',
    collapse: '收起',
    // #816：行首的「编号 + 类型」里的类型词。**不复用** `steerCount`/`followUpCount`——那是带量词的
    // 整句（「{n} 条转向」），塞进行首会变成「1 1 条转向：…」。
    kindSteer: '转向',
    kindFollowUp: '排队',
    recall: '全部取回',
    recallHint: '把队列里的话全部取回输入框（取回的文在前、已打的草稿在后）',
    // 暂停投递的原因（`queue_update.blocked`）。键名即服务端的机器码，拼成 `queued.blocked.<code>`
    // ——**服务端发码、前端出话**（#294：不在 SSE 里塞成人话）。
    blocked: {
      container_not_running: '容器未运行，队列暂停投递（容器起来后自动继续）',
      deliver_failed: '上次投递没成功，队列已暂停，可取回后重发',
      // #805：本轮被「非正常收尾」结束（用户按停止 / failed / 超轮数 …）⇒ 这句本轮不投。
      // 语气必须是中性状态而不是错误：队列行**没丢**（仍是 pending），下一次正常收尾还会再试。
      not_deliverable_at_terminal: '这句会等下一次正常收尾再发（本次运行被中断结束，不算正常收尾）',
    },
  },
  // 会话浏览 modal（components/SessionPickerModal.vue）
  picker: {
    title: '浏览会话',
    scopeLabel: '会话范围',
    currentDir: '当前应用：{name}',
    currentDirTitle: '当前应用：{cwd}',
    noDirSelected: '未选择应用',
    allDirs: '全部应用',
    listLabel: '会话列表',
    empty: '该范围暂无会话',
    staleListKept: '（旧列表已保留）',
    // issue #1213 分页切片 3：接 `next_cursor` 续页（LoadMore 按钮文案）
    loadMore: '加载更多会话',
  },
  // 子 run（delegation）只读抽屉 + 工具卡（issue #delegate P3）。
  // 状态键集 = `lib/delegate.ts#DELEGATE_ROSTER_STATES` 的 7 值 + `unknown`（脏值/缺位的中性态），
  // 分级尺规在 `delegateBadgeKind`，这里只出文案；`viewerTitle` 带短码占位 `{id}`。
  delegate: {
    openViewer: '查看子任务',
    closeViewer: '关闭子任务',
    viewerTitle: '子任务 {id}',
    refresh: '刷新',
    polling: '运行中，自动刷新',
    truncated: '只加载了最近一段，更早的记录未包含在内',
    viewer: {
      starting: '子任务正在启动，暂无输出',
      empty: '这个子任务没有留下任何输出',
      error: '读取子任务输出失败',
      // issue #602：父 run 已结束、名册却还写着活态（后台子随父 worker 进程消失 ⇒ `finishRun` 永不跑）。
      // 它是「状态未知」，**不是**失败（与 `activity.staleParentEnded` 同一口径），所以这句不带 ⚠ 也不染红。
      parentEnded: '父 run 已结束，子任务状态不再更新（实际状态未知）',
    },
    state: {
      queued: '排队中',
      running: '运行中',
      completed: '已完成',
      failed: '失败',
      aborted: '已停止',
      timeout: '超时',
      interrupted: '已中断',
      unknown: '状态未知',
    },
    // issue #592：活跃子 run 徽标（RunStatusBar 尾部）与展开面板（状态条下方）。
    // 状态词汇**复用**上面的 `state.*`（不另造一份）；这里的 `{count}` 是**活态**子数
    // （尺规 = `lib/delegate.ts#DELEGATE_LIVE_STATES`，终态子不计数）。
    activity: {
      title: '子任务 {count}',
      // 「读不到」与「没有」必须两种说法（徒标的降级态；设计 §4.2 末段 + D9 口径）。
      titleUnknown: '子任务 ?',
      toggleUnknown: '展开或收起子任务面板（状态暂不可读）',
      panelTitle: '子任务 {count}',
      toggle: '展开或收起子任务面板（{count} 个在跑）',
      hint: '每 2 秒刷新，只读当前 run 派出的子任务',
      collapse: '收起',
      elapsed: '已跑 {dur}',
      view: '查看',
      viewAria: '查看子任务 {id}',
      unreadable: '子任务状态暂不可读',
      // 名册还写着活态、但父 run 已终态（后台子随父进程消失 ⇒ `finishRun` 永远不会跑）。
      // 它是「状态未知」，不是失败也不是在跑（D9 的 ⚪ 口径）。
      staleParentEnded: '父 run 已结束，状态未知',
      // issue #1302 D1：父空闲时也能从面板里停某一个子（旧子无会话 id ⇒ 只能说「停不了」）。
      stop: '停止',
      stopping: '停止中…',
      stopAria: '停止子任务 {id}',
      stopPending: '已请求停止，等待收尾',
      stopUnavailable: '无法停止（无子会话）',
      stopNoSession: '这个子任务没有对应的子会话（旧数据），停不了。',
      // issue #1302 F4：全局单飞时「其它行」也被禁用 ⇒ 原因也必须看得见（不然就是「按不动但不知为何」）。
      stopBusyOther: '正在停止另一个子任务，请稍候',
      stopAriaBlocked: '无法停止子任务 {id}：{reason}',
      // issue #1302 F1：父已结束、子卡在名册里（状态未知）时，徒标/标题不能说「0 个在跑」。
      toggleStale: '展开或收起子任务面板（{count} 个状态未知）',
      panelTitleStale: '子任务：{count} 个状态未知',
    },
  },
  // 文件预览 modal（components/FilePreviewPanel.vue）
  preview: {
    title: '预览 {path}',
    download: '下载',
    downloadInstead: '下载该文件',
    notPreviewable: '该格式不支持在线预览',
    pdfUnsupported: '当前浏览器无法内嵌显示此 PDF，请用右上角下载后本地打开',
    // #795：前端渲染通道（docx/xlsx/xls/pptx/zip）的两条降级文案 + zip 列头。
    officeTooLarge: '文件超过 20MB，不在此渲染，请下载后查看',
    officeRenderFailed: '该文件无法在此渲染，请下载后查看',
    zipEmpty: '空压缩包',
    zipSize: '大小',
    zipDate: '时间',
    // #1030 A1：源码视图退化提示（文件过大或该语言无语法时退纯文本，仍保留行号）。
    tooManyLines: '文件行数过多，已关闭行号与语法高亮（仅纯文本展示）',
    highlightDegraded: '文件过大或该语言暂不支持语法高亮，已以纯文本显示（保留行号）',
    // #1030 A2：CSV/TSV 表格预览的超行提示与空表文案。
    tableTruncated: '仅显示前 {shown} 行，共 {total} 行',
    tableColsTruncated: '列数超过上限，仅显示前 {max} 列',
    tableEmpty: '空表格',
    // #1030 A3：Markdown 预览/源码两态切换按钮文案。
    // 切换按钮用**稳定名** + aria-pressed 表达状态（#1033 评审：动作式文案会让
    // 屏幕阅读器读出「预览，已按下」而实际处于源码态）。故只有 modeSource 一个键。
    modeSource: '源码',
    // #1269：Office/ZIP 预览组件改异步挂载后的 chunk 加载失败出口（异步挂载新洞：
    // chunk 下载失败时子组件永不挂载、父层 @failed 不触发 ⇒ 必须在这里给可见的重新加载 + 下载）。
    // 浏览器会缓存失败的模块，原地 import 是假重试，故出口是「重新加载页面」而非「重试」。
    chunkLoadFailed: '预览组件加载失败，请重新加载页面或下载后查看',
    chunkLoadReload: '重新加载页面',
  },
  // 预览端口面板（issue #246 交付② 单 B：工作台「预览端口」区块 + 管理台 FDE 详情面板）。
  // 口径红线（portal.md §4.7a）：`active` 只代表「首次凭证放行过」⇒ 状态文案一律不写「健康 / 运行中」；
  // 服务端 error.message 原文透传（错误码 + 原文都要显示，不许吞成「操作失败」）。
  previewPorts: {
    title: '预览端口',
    adminTitle: '{fde} 的预览端口',
    // 工作台折叠条（issue #308 起在左侧栏底部，与目录树各自独立折叠；收起态也要给出可用信息）
    // #468 追加 A：端口池面板退役（用户裁定只要「端口池 总量/空闲」两个数），所以只剩进程监听一个折叠条；
    // poolToggle / poolToggleCount / poolToggleFailed 随池面板一起删除（零消费者，localeParity 守成对）。
    procToggle: '进程监听情况',
    procToggleCount: '进程监听（{count} 个）',
    // #468 追加 A D8：折叠条上的池用量，顺序是**池大小/空闲**（用户举例 `10/8`）。
    // 未 loaded 或有错误 ⇒ 整段不渲染（绝不显示 0/0），所以这里不需要「失败」版文案。
    poolUsage: '端口池 {total}/{idle}',
    poolUsageTitle: '端口池共 {total} 个，其中 {idle} 个空闲（没有进程在监听）',
    procEmpty: '当前项目里没有进程在监听。',
    spareGroup: '空闲（{count}）',
    // #468 D2：反推不出项目（cwd 在 ~//tmp 等非项目目录，或跨 uid 读不到 cwd）的观测**单列一组**，不许丢弃。
    unknownGroup: '未知项目（{count}）',
    // #468：未知项目组里每行前面那个黄色叹号的完整口径（鼠标悬停 / 读屏用）
    unknownMarkTitle: '这个进程不属于当前项目',
    currentBadge: '当前应用',
    colPort: '端口',
    colHostname: '预览域名',
    colState: '状态',
    colActions: '操作',
    openAction: '打开预览',
    signing: '签发通行票…',
    // issue #247：一键开整组（一次点击 = 签 + 开；不做二次确认——票 60 秒过期）
    // issue #256 交付②：429/503 带 Retry-After 时把「多久后重试」说成秒数（缺头走上面不带秒数的键）
    // issue #286：面向**人**的 Cookie 告知（边缘整体剥 Cookie 头是 by design，不是 bug；
    // 工位内的 agent 已由容器内 ~/AGENTS.md 第 7 条被告知，人类开发者在此告知）
    hostnameCopyTitle: '{url}（点击复制完整地址）',
    copiedUrl: '预览地址已复制到剪贴板。',
    copyFailed: '复制失败：',
    state: {
      // allocated = 已分配但从未放行过；active = 首次凭证放行过（不代表有应用在监听）
      allocated: '已分配 · 待首次访问',
      active: '已放行过（仅表示首次放行过）',
    },
    stateUnknown: '未知状态（{state}）',
    // issue #308：侧栏紧凑形态（variant='list'，约 163px 宽）的**短**标签；完整口径仍走 state.*，
    // 以同一元素的 title/aria-label 可达（不得只靠颜色传达）。键集与 state.* 一一对应（localeParity 钉）。
    stateShort: {
      allocated: '待首次访问',
      active: '已放行过',
    },
    stateShortUnknown: '未知状态',
    // issue #308 §3.4：端口是工位级资源；观测 MVP 后工作台视图按当前目录过滤——文案说真实行为。
    // 人侧文案面向不懂技术的业务用户：不出现端口/进程/监听这类词，只说动作层能执行的话；
    // 技术事实（Cookie 剥除、端口角色等）一律留在 agent 侧 ~/AGENTS.md，不进 UI。
    // 观测层 MVP（迁移 0022）：真实运行注解；无注解的行不渲染任何反向文案（null ≠ 空闲）。
    observedTitle: '正在使用这个地址的程序',
    observedUptime: '已运行 {ago}',
    // #468 D7：跨 uid（无 CAP_SYS_PTRACE + Yama）时 pid/cwd/cmd/branch 全读不到 ⇒ 行里给这句，不留空白行。
    observedOpaque: '进程细节不可读（跨用户）',
    duplicateWarn: '⚠ {cwd} 同时在 {ports} 两个地址上开着——可能是新旧两个版本并存，先确认哪个才是你要看的（旧任务留下的程序不会自己关）。',
    unroutedNote: '这个程序还不能用预览地址打开——可让助理把它改到分配好的端口上。',
    stateHint: '「已放行过」只表示该端口首次凭证放行过，不代表容器里有应用在监听。',
    emptySelf: '你还没有预览端口（平台尚未为账号分段，或已全部释放）。',
    emptyFde: '该 FDE 没有活着的预览端口（可能尚未开户或已下线）。',
    loadFailed: '预览端口加载失败（{code}）：{message}',
    ticketFailed: '签发预览通行票失败（{code}）：{message}',
    // issue #256 交付②：同上，单张签票的 429 提示
    ticketFailedRetry: '签发预览通行票失败（{code}）：{message}（约 {seconds} 秒后可重试）',
    popupBlocked: '浏览器拦截了新标签；',
    popupBlockedLink: '点此打开预览',
    noFdeName: '该用户没有 fde_name，因此没有预览端口。',
    // 管理台改块（搬迁）区（components/FdePreviewPortsPane.vue）
    admin: {
      moveTitle: '改块（搬迁预览端口段）',
      moveAction: '改块…',
      moving: '搬迁中…',
      blockStartLabel: '新块起点',
      blockStartPlaceholder: '例如 22010',
      blockHint: '号池 22000–29999，每段 10 个，起点必须按 10 对齐；改块是搬迁整段，不是再发一块。',
      alignHint: '该起点不在号池内或未按 10 对齐：服务端会拒绝（block_start 不合法）。',
      currentBlock: '当前段：{block}（{count} 条活端口）',
      currentBlockNone: '当前没有活预览端口段。',
      notInteger: 'block_start 必须是整数（例如 22010）。',
      confirmTitle: '确认迁移预览端口段',
      confirmBody: '把 {fde} 的预览端口段从 {oldBlock} 搬到 {newBlock}（{count} 条活端口）。',
      confirmBodyNoBlock: '为 {fde} 新建预览端口段 {newBlock}。',
      confirmWarning: '旧段的预览域名会立刻失效（真机实测直接 404），FDE 手里的旧链接会断，且不可撤销。',
      confirmOk: '确认搬迁',
      moved: '搬迁完成：{oldBlock} → {newBlock}；释放 {released} 条旧分配、撤销 {revoked} 条预览凭证、新分配 {inserted} 条。',
      movedNoop: '目标段 {block} 已经是该 FDE 的现有整块：零写入，什么都没改。',
      movedPorts: '新段端口：{ports}',
      fieldErrorBlockStart: '字段 block_start 不合法：{message}',
      moveFailed: '改块失败（{code}）：{message}',
      blockTakenHint: '该段已被占用（服务端不会自动换段）：换一个整块空闲的对齐起点后重试。',
      // issue #350：改块区接上「号池占用总览」（引用式：本面板**不**因看到空闲段就改输入框/自动提交）
      usageRefHint: '选段前先看号池占用总览：哪几段被谁占、哪几段整段空闲。',
      usageRefLink: '打开号池占用总览',
      occupancyTitle: '最近一次总览里这一段：',
      occupancyOccupied: '被占用（占用者：{names}；{count} 个活行）——改块会被服务端拒绝（409），请换一段。',
      occupancyOccupiedNoCount: '被占用（占用者：{names}）——改块会被服务端拒绝（409），请换一段。',
      occupancyOccupiedNoNames: '被占用（占用者未给出；{count} 个活行）——改块会被服务端拒绝（409），请换一段。',
      occupancyOccupiedBare: '被占用（占用者与活行数未给出）——改块会被服务端拒绝（409），请换一段。',
      occupancyFree: '整段空闲（在最近一次总览的空闲列表里）。',
      occupancyUnknown: '不知道这一段空不空：它不在最近一次总览的空闲列表里（那份列表是截断的），以服务端校验为准。',
    },
  },
  // 应用书架·用户面（views/ShelfView.vue，issue #1244 切片 4；设计 docs/design/application-shelf.md §6）。
  // 口径：kind 三组在中文里带上代码术语（设计稿未给三种 kind 定中文名，§14 术语问题未决，不自创译名）。
  shelf: {
    title: '应用书架',
    backToWorkbench: '← 返回工作台',
    reload: '刷新',
    loading: '正在读取应用列表…',
    empty: '书架还是空的：还没有已注册的应用。',
    intro: '已注册的应用都在这里：点图标看详情，属主可以从详情面板进入对话；归档的应用不在架上。',
    group: {
      playground: '试验场（playground）',
      idea: '想法（idea）',
      project: '项目（project）',
    },
    detail: {
      placeholder: '点左侧的应用图标查看详情。',
      initializing: '初始化中：目录与本地仓库尚未就绪，就绪前无法进入对话。',
      summary: '简介',
      owner: '属主',
      updated: '更新于',
      repo: '代码仓库',
    },
    enterConversation: '进入对话',
    // 初始化中的 owner：不给入口，只说为什么没有入口（与 `detail.initializing` 同口径，不重复一遍完整描述）。
    enterUnavailable: '初始化完成后才能进入对话。',
    readonlyHint: '只读详情：你不是这个应用的属主。',
    approvalsEntry: '审批工作台',
    // 切片 6（§7 主管页签）：可见性判据在服务端（list SQL 的 supervisor 分支），这里只呈现。
    // 评审 S2：这一页签渲染的是「我可见的全部」（本人件 + 全站公开件），叫「我的应用」名不符实。
    tabOwn: '我的书架',
    tabSub: '我的下级',
    // 评审 B2：旧文案暗示「你不是主管」，但主管没有下级时同样看到它 ⇒ 说假话。改成如实陈述。
    subEmpty: '当前没有直属下级的应用。',
    subOwner: '下级：{name}',
    readonlySession: '只读提问会话',
    // §8.5 一次性切换：旧 cwd 路径退役后的冷启动入口（`POST /api/applications/scan`）。
    scan: '扫描磁盘并创建书架',
    scanToolbar: '扫描磁盘',
    scanning: '扫描中…',
    scanHint: '书架是空的。扫描磁盘会把已有项目目录一次性收进来（有远端 git 的建为 project，其余建为 playground）。',
    scanResult: '扫描完成：新建 {created} 个，跳过 {skipped} 个，错误 {errors} 个',
    scanFailed: '扫描失败：{message}',
    scanErrorItem: '目录 {dir}：{message}',
  },
  // 审批工作台（views/ApprovalsView.vue，issue #1244 切片 5/7，设计 §4.2/§8.1/§9.2）。
  // 权限判据全在服务端（队列只回有权的；发布队列 admin 专用）；这里只管呈现。
  approvals: {
    title: '审批工作台',
    backToShelf: '← 返回书架',
    reload: '刷新',
    loading: '正在读取审批队列…',
    intro: '这里只列你有权裁决的申请：直属主管收直属下级的 playground → idea；管理员收 idea → project 与发布申请。本页不依赖容器。',
    transitionsTitle: '待审批的 kind 跃迁',
    releasesTitle: '待审批的发布',
    transitionEmpty: '没有待你审批的 kind 跃迁。',
    releaseEmpty: '没有待审批的发布申请。',
    duplicatePending: '平台查重：待评估',
    selfHint: '这条是你自己发起的：不允许自批，故不提供裁决按钮。',
    fieldOwner: '属主',
    fieldRequestedAt: '发起时间',
    notePlaceholder: '裁决备注（拒绝必填，批准可选）',
    noteRequired: '拒绝必须填写备注。',
    approve: '批准',
    reject: '拒绝',
    pinnedCommit: '钉住提交',
    fieldBranch: '分支',
    fieldNotes: '发布说明',
    // PR #1391 评审 nit：删「预检: 已通过」无条件常量（队列只回 pending_approval，行里没有预检字段，
    // 写死的「已通过」是拿行集判据冒充行数据；状态徽标已写「待审批」）——precheckLabel/precheckPassed 随删。
    direction: {
      playground_to_idea: '试验场 → 想法（playground → idea）',
      idea_to_project: '想法 → 项目（idea → project）',
    },
    transitionStatus: {
      pending: '待审批',
      approved: '已批准',
      rejected: '已拒绝',
    },
    releaseStatus: {
      pending_precheck: '预检中',
      precheck_failed: '预检未通过',
      pending_approval: '待审批',
      approved: '已批准',
      rejected: '已拒绝',
    },
  },
  // 应用详情栏的生命周期面板（components/ShelfAppOpsPanel.vue，#1244 切片 5/7，§8.2.1/§9.2/§4.1）。
  // 写入口只属于 owner；非 owner 只读（服务端同时把守，前端不给假按钮）。
  appOps: {
    title: '生命周期（跃迁 / 文档 / 发布 / 问题）',
    loading: '正在读取生命周期数据…',
    actionsTitle: '属主动作',
    requestP2I: '申请 playground → idea',
    requestI2P: '申请 idea → project',
    actionsHint: '跃迁需审批：playground → idea 由直属主管批（无直属主管则无审批通道）；idea → project 由管理员批并过文档门禁。',
    requested: '申请已提交，等待审批。',
    releaseNotesLabel: '发布说明（可留空）',
    submitRelease: '提交发布',
    releaseAccepted: '发布申请已受理，预检通过，已进入待审批。',
    releaseQueuedForReview: '发布申请已受理，确定性预检已过；评审作业已排队，评审收尾后才决定进待审批还是退回预检失败。',
    releaseWaitingReviewer: '发布申请已受理，但平台上暂无可用的 reviewer 工位：发布停在待预检，等工位上线后重跑预检即可入队。',
    releasePrecheckFailed: '发布已受理但预检未通过，原因见下；修复后重新申请。',
    docsTitle: '应用文档',
    docMissing: '未创建',
    docUpdatedAt: '更新于',
    docSourceCommit: '描述提交',
    docEdit: '编辑',
    docCreate: '新建',
    docSave: '保存',
    docCancel: '取消',
    docSaved: '已保存。',
    sourceCommitPlaceholder: 'source_commit（40 位十六进制，可留空）',
    // 发布区可见性 403 的中性说明（PR #1391 评审 nit：不是错误态，普通登录用户看公开 project 必然撞这条）。
    releasesHidden: '发布记录仅对属主、直属主管与管理员可见，你对这一面只读。',
    // 文档门禁失败原因（后端枚举码 → 人话；口径照 `application-transitions.js` 的 GATE_REASON_TEXT）。
    gateReason: {
      missing: '缺少该文档（门禁要求概览/需求/设计/运维四类齐）',
      empty: '文档正文为空（门禁要求非空）',
      stale: '文档的 source_commit 与钉住的提交不一致（文档不许悄悄描述旧提交）',
      no_commit: '钉住的提交不可得，门禁无法判定（fail-closed，不猜提交）',
    },
    docType: {
      overview: '概览',
      requirements: '需求',
      design: '设计',
      operations: '运维',
      decisions: '决策记录',
      links: '链接',
    },
    releasesTitle: '发布记录',
    releasesEmpty: '还没有发布记录。',
    commitLabel: '提交',
    notesLabel: '说明',
    decisionNoteLabel: '决定备注',
    releaseStatus: {
      pending_precheck: '预检中',
      precheck_failed: '预检未通过',
      pending_approval: '待审批',
      approved: '已批准',
      rejected: '已拒绝',
    },
    issuesTitle: '未决问题（issue）',
    issuesEmpty: '没有未关闭的 issue。',
    severity: {
      blocking: '阻塞',
      advisory: '建议',
    },
  },
  // 平台级业务看板·用户面（views/DashboardView.vue，issue #1244 切片 9；设计 docs/design/application-shelf.md §4.3）。
  // 红线：只含公开 idea/project，**无排名**（文案里不许出现「榜/排名」）；缺值显示 `—`。
  dashboard: {
    title: '业务总览',
    backToWorkbench: '← 返回工作台',
    reload: '刷新',
    loading: '正在读取业务总览…',
    empty: '看板上还没有公开的应用（idea 与 project）。',
    intro: '全平台公开的「想法（idea）」与「项目（project）」都在这里：只读浏览，试验场（playground）不上这块板。',
    footnote: '这里是只读的业务总览：看别人的应用请从卡片上点「详情」；仓库链接只对已绑定 Git 仓库的项目出现。',
    summary: {
      total: '公开应用总数',
      idea: '想法（idea）',
      project: '项目（project）',
      released: '已批准发布的项目',
    },
    group: {
      idea: '想法（idea）',
      project: '项目（project）',
    },
    filter: {
      kind: '种类',
      kindAll: '全部种类',
      owner: '属主',
      ownerAll: '全部属主',
      ownerOption: '{owner}（用户 {id}）',
      sortLabel: '排序',
      sortUpdated: '最近更新',
      qPlaceholder: '按名称/简介关键词搜索',
      apply: '搜索',
      sort: {
        updated_at: '按更新时间',
        name: '按名称',
      },
    },
    card: {
      owner: '属主 {owner}',
      updated: '更新于 {at}',
      repo: '代码仓库',
      latestRelease: '最新已批准发布 {release}',
    },
    detail: {
      open: '详情',
      close: '收起',
      loading: '正在读取应用详情…',
      summary: '简介',
      owner: '属主',
      updated: '更新于',
      repo: '代码仓库',
      branch: '分支 {branch}',
      latestRelease: '最新已批准发布',
      // §4.3 只读详情的公开文档区：六类按类固定成行（类名走 appOps.docType.*，不各写一份）；
      // 缺类显示 —，只读（没有编辑入口）。
      docsTitle: '公开文档',
      docsLoading: '正在读取公开文档…',
      readonly: '只读详情：总览不提供编辑/审批/进入会话的动作。',
    },
    releases: {
      title: '最近批准发布',
    },
  },
  // 能力市场·用户面（views/MarketView.vue，issue #595；契约 docs/design/capability-market.md §8）。
  // 口径（§8）：红黄绿不引入——「已安装但未启用」是中性灰字，不是告警。
  market: {
    title: '能力市场',
    backToWorkbench: '← 返回工作台',
    reload: '刷新',
    loading: '正在读取市场目录…',
    empty: '还没有已发布的条目（技能包或 MCP 服务）。',
    intro: '这里列的是平台已发布的技能包与 MCP 服务：安装到你的 FDE 工位，启用后才会进入模型的工具面。',
    budgetHint: '一个启用的技能会把它的全部工具铺进每一轮请求：单个 FDE 最多同时启用 {max} 个。',
    footnote: '停用只改开关，不删文件也不重新下载；手改过包里的文件可以用「重新安装」盖回去；' +
      '卸载会真的删掉 <你的工位>/.erix/skills 下那个目录。',
    version: '版本 {version}',
    tools: '工具：{count}',
    securityScore: '安全分：{score}',
    scanHints: '{count} 条静态扫描提示',
    // #608 §8.3：种类 / 准入理由 / MCP 专有的展示文案（用户面与管理台共用同一套，不各写一份）。
    kind: {
      skill: '技能包',
      mcp: 'MCP 服务',
      unknown: '未知种类',
    },
    reasonLabel: '准入理由：{reason}',
    reason: {
      stateful: '有状态：连接或会话要跳过多轮，不适合包成一次性函数',
      tool_surface_gt_12: '工具面超过 12 个：平铺进上下文会吃掉一整块预算',
      shared_quota: '共享配额：上游限流/计费是整个团队共用的，必须在平台侧控住',
      credential_boundary: '凭据边界：密钥不能交给技能代码，只能由平台注入',
      unknown: '未列出的准入理由',
    },
    mcp: {
      // §8.2：必填槽没齐 ⇒ 启用禁用，并把原因写在卡面上（用户自己不能填值，只能等管理员）
      secretsPending: '等待管理员配置凭据',
      exposureLabel: '暴露档：{exposure}',
      exposure: {
        direct: '直接展开（模型能直接调每个工具）',
        deferred: '经网关递道（先查后调，默认）',
        hidden: '隐藏（装了但不生效）',
        unknown: '未知暴露档',
      },
      toolsUnknown: '工具数未知（还没有 FDE 连过这个 server）',
    },
    driftHint: '已装版本 {installed}，市场版本 {version}：可重新安装覆盖。',
    installed: {
      notInstalled: '未安装',
      installedDisabled: '已安装 · 未启用',
      installedEnabled: '已安装 · 已启用',
    },
    install: '安装',
    reinstall: '重新安装',
    uninstall: '卸载',
    enable: '启用',
    disable: '禁用',
    busy: '处理中…',
    state: {
      draft: '草稿',
      published: '已发布',
      retired: '已下线',
      unknown: '未知状态',
    },
    result: {
      installed: '已安装 {name}；启用后下一次 run 就能用。',
      reinstalled: '已重新安装 {name}。',
      uninstalled: '已卸载 {name}（包目录已删除）。',
      enabled: '已启用 {name}；下一次 run 生效。',
      disabled: '已停用 {name}；文件保留，重新启用不需重新下载。',
    },
    detail: {
      open: '详情',
      close: '收起',
      loading: '正在读取详情…',
      whenToUse: '何时用',
      tools: '工具清单',
      toolsUnknown: '没拿到工具清单（服务端未下发）。',
      params: '参数：{params}',
      readme: 'SKILL.md 正文',
      readmeMissing: '这个包没附带 SKILL.md。',
      files: '文件清单',
    },
    errors: {
      notFound: '这个条目已经不在市场里了（可能被下线了）：刷新一下看看。',
      notPublished: '这个条目当前不是已发布态，装不了：需要管理员先发布。',
      budgetExceeded: '启用数量已达上限：单个 FDE 最多同时启用 {max} 个技能。' +
        '请先禁用一个再启用这一个。',
      kindUnsupported: 'MCP 类型的条目 P0 还不支持（runner 侧没有 MCP 客户端），只能看不能装。',
      installFailed: '安装没成功：{reason}',
      reasonUnknown: '原因未给出',
      validationFailed: '参数不合法：服务端点名了字段 {field}。',
      validationGeneric: '参数不合法：服务端没点名具体字段。',
      // #608 §7.3 的五个新码（一个不落）
      reasonRequired: '缺准入理由：MCP 条目必须说清为什么走 MCP 通道。',
      slotInvalid: '配置槽的组合不合法：{combo} 不在矩阵里（stdio 只能 env，http 只能 header）。',
      secretMissing: '启用不了：管理员还没配这几个槽的值（{slots}）。',
      packageShape: '技能包里命中了禁止的形状：{shape}（常驻类形状 P1 不收）。',
      generic: '请求失败（HTTP {status}）：{message}',
    },
  },
  // 管理台（views/AdminLayout.vue / AdminUsersView.vue / AdminView.vue + components/UserLlmPane.vue）
  // 注：服务端透传的 error.message 一律不译，仅译前端自产文案（含「错误：」前缀与 409 拒绝前缀）。
  admin: {
    title: 'FDE Station 管理台',
    // 前端自产的错误前缀（拼在服务端 error.message 之前）
    errorPrefix: '错误：',
    // 供应商/模型/用户通用状态与动作
    enabled: '启用',
    disabled: '停用',
    delete: '删除',
    edit: '编辑',
    save: '保存',
    confirmDeleteTitle: '确认删除',
    expand: '展开',
    collapse: '收起',
    tabs: {
      label: '管理台栏目',
      users: '用户管理',
      // issue #727 片 2：「工位内容」（某个 FDE 的会话与文件，只读）；views/AdminSeatContentView.vue。
      // 紧跟 users：它是「看人」的延伸。
      seatContent: '工位内容',
      llm: 'LLM 管理',
      repos: '仓库管理',
      mail: '邮件通道',
      tls: '证书',
      previewPool: '号池占用',
      // issue #485 片 A：上传上限（views/AdminUploadView.vue，契约 docs/api/portal.md §4.15）。
      // 放在证书之后、号池占用（只读运维快照）之前：它是一处**平台配置**。
      upload: '上传上限',
      // issue #596 片 B：平台提示词面板（views/AdminPromptsView.vue，契约 docs/api/portal.md §4.19）。
      // 顺序 upload → prompts：两者都是「改一行而不必重建 station-portal」的平台配置。
      prompts: '提示词',
      // issue #677 P2b：运行时设置列表（views/AdminRuntimeSettingsView.vue，契约 §4.21）。
      // 紧跟 prompts：三块（upload / prompts / runtime）都是「改一行而不必重建镜像」的平台配置。
      runtime: '运行时设置',
      // issue #1237 切片 4：MCP 平台（views/AdminMcpView.vue）。
      mcp: 'MCP',
      // issue #1237 切片 4：角色管理（views/AdminRolesView.vue）。
      roles: '角色',
      // issue #595 M2：能力市场发布台（views/AdminMarketView.vue，契约 §7 管理面）。
      // 排在上传之后、号池占用（只读运维快照）之前：它是一处平台配置。
      market: '能力市场',
      // issue #586：「关于」（版本三格，只读）；views/AdminAboutView.vue。
      about: '关于',
      // issue #650：「系统」（宿主 CPU / 内存 / 磁盘 / 容器数，只读）；views/AdminSystemView.vue。
      // 插在能力市场之后、号池占用之前：与号池占用同属只读宿主快照（工单 §tab 位置）。
      system: '系统',
      // issue #964：「审计日志」（`audit_log` 只读分页面）；views/AdminAuditView.vue。
      // 与系统/号池同属只读观测快照，侧栏归入「运行观察」组。
      audit: '审计',
      // issue #1244 切片 9：运维视图（views/AdminOpsView.vue，设计 §4.4/§3.6）。
      // 与系统/号池/审计同属只读观测快照，侧栏归入「运行观察」组末位。
      ops: '运维',
      // issue #528（事件平台 W5）：宏模板与宏流水的管理台栏目（按 `07` §21.1 的键名表）。
      macros: '宏模板',
      macroRuns: '宏流水',
    },
    // issue #818：左侧**分组**侧栏的 6 个组名（组内项名仍用上表的 `admin.tabs.*`，一个字没改）。
    // 顺序 = 侧栏渲染顺序；组名是新语义，**不复用项名**（工单红线）。
    // issue #964：审计日志只读分页面（views/AdminAuditView.vue，后端 GET /api/admin/audit）。
    // 错误前缀复用 `admin.errorPrefix`（不另开一份）。
    // issue #1244 切片 9：运维视图（views/AdminOpsView.vue，设计 §4.4 + §3.6）。
    // 红线：缺值一律 `—`（探针没接 = 「不知道」，不是「没问题」）；平台库总大小只是平台指标，不做按应用排名。
    ops: {
      title: '运维视图',
      intro: '平台健康 / 每 FDE 资源 / 运维告警 / 事件收件箱；只读为主，探针与扫描器没接入的读数显示 —，不编数。',
      reload: '刷新全部',
      loading: '正在读取…',
      healthTitle: '平台健康',
      gitea: 'Gitea 可达性',
      reachableYes: '可达',
      reachableNo: '不可达（平台已 fail-closed）',
      reachableUnknown: '未知（探针未接入或探针失败）',
      giteaProbeMissing: '探活未接入：这一格是「没查」，不是「没问题」。',
      giteaProbeFailed: '探活执行失败：按缺数据投影，不猜可达性。',
      db: 'Portal 数据库',
      dbSize: '库大小',
      containers: '容器计数',
      running: '运行中 {count}',
      stopped: '停止 {count}',
      unhealthy: '不健康 {count}',
      unhealthyNotInDb: 'docker 健康不在库里：只有注入的巡检器能给这个数。',
      agentd: 'agentd 心跳',
      fresh: '新鲜 {count}',
      stale: '陈旧 {count}',
      reviewQueue: '评审/预检队列',
      queueCounts: '待预检 {precheck} · 待审批 {approval} · 预检失败 {failed} · 待跑任务 {runQueue}',
      checklistNotLanded: 'checklist 评估表未落地：没有这一路读数（不拿 0 冒充「查过且没有」）。',
      portSweep: '端口清扫',
      sweepCounts: '24h 击杀 {killed} · 24h 告警 {warned}',
      sweepLast: '最近执法事件：{at}',
      giteaFailClosedBanner: 'Gitea 不可达：平台已 fail-closed，平台性工作已停摆，先修好 Gitea 再继续。',
      giteaBannerUnknown: 'Gitea 探活未接入：fail-closed 横幅无法判定（不拿「没探针」冒充「没问题」）。',
      fdesTitle: '每 FDE 资源视图',
      platformDbSize: '平台库总大小',
      platformDbSizeNote: '只作平台容量指标，不按应用归因/排名',
      fdesEmpty: '没有带工位（fde_name）的账号。',
      colFde: 'FDE 工位',
      colContainer: '容器状态',
      colCpuMem: 'CPU / 内存',
      colHeartbeat: '最后心跳',
      colPorts: '端口 claim',
      colDisk: '磁盘（projects / projects_ro / 缓存）',
      colRepos: '仓库',
      portsActive: '生效 {count}',
      portsPending: '待批 {count}',
      diskNotScanned: '未扫描（扫描器未接入，不在请求里跑 du）',
      reposNone: '无已绑定仓库的项目',
      warningsTitle: '运维告警',
      projectsRo: 'projects_ro 拷贝',
      projectsRoNotScanned: '扫描器未接入：陈旧拷贝与孤儿工作区都「不知道」（不是「没有」）。',
      projectsRoStale: '陈旧拷贝：{count}',
      projectsRoOrphans: '孤儿评审工作区：{count}',
      offboarding: 'offboarding 清理例外',
      attempts: '尝试 {count} 次',
      none: '无',
      sweepWarnings: '清扫告警',
      failedPrechecks: '失败的预检',
      eventsTitle: '平台事件收件箱',
      eventsIntro: '高层平台事件：不因时间自动消失，直到管理员确认/解决/驳回；终态处置必填备注。',
      eventStatus: '状态',
      eventSeverity: '严重级',
      eventSource: '来源',
      filterAll: '全部',
      eventsEmpty: '收件箱里没有匹配的事件。',
      eventSubject: '主体',
      eventSeen: '首次 {first} · 最近 {last}',
      eventOccurrences: '出现 {count} 次',
      eventResolutionNote: '处置备注：{note}',
      notePlaceholder: '处置备注（解决/驳回必填）',
      noteRequired: '解决与驳回必须填写处置备注（§3.6：with a note）。',
      eventTerminal: '已终态：不再提供处置动作。',
      eventStatusUnknown: '状态读数：{status}（读不出或不认识）——不给处置动作，也不说「已终态」。',
      severity: {
        critical: '严重',
        warning: '警告',
        info: '提示',
      },
      status: {
        open: '未处置',
        acknowledged: '已确认',
        resolved: '已解决',
        dismissed: '已驳回',
      },
      source: {
        watchdog: '看门狗（watchdog）',
        manager_agent: '平台管理员 agent',
        service: '平台服务',
      },
      action: {
        acknowledge: '确认',
        resolve: '解决',
        dismiss: '驳回',
      },
    },
    audit: {
      title: '审计日志',
      colTime: '时间',
      colAction: '动作',
      colTarget: '目标',
      colActor: '操作者',
      filterPlaceholder: '按动作前缀过滤',
      empty: '暂无',
      loadMore: '加载更多',
      loading: '加载中…',
      detailsLabel: '详情',
      fromLabel: '起始时间',
      toLabel: '结束时间',
      filterActionLabel: '动作',
      filterActorLabel: '操作者',
      filterTargetLabel: '目标',
      actionAllOption: '全部动作',
      actorPlaceholder: '按 login 或 uuid',
      targetPlaceholder: '目标前缀',
      exportCsv: '导出 CSV',
      exportFailed: '导出失败（弹窗被拦截，请允许弹出窗口后重试）',
    },
    navGroup: {
      usersSeats: '用户与工位',
      models: '模型与能力',
      platformAccess: '平台接入',
      platformConfig: '平台配置',
      observe: '运行观察',
      macros: '宏',
    },
    // issue #818 §④ 与 §③：侧栏自身的三条 UI 文案（skip 链接、「跳到…」过滤框、无匹配行）
    // 加折叠开关的无障碍名。skip 链接的文本必须是「跳到主内容」这种能当朗读指令读的话。
    nav: {
      skip: '跳到主内容',
      filterPlaceholder: '跳到…',
      noMatch: '没有匹配项',
      collapse: '收起侧栏（只留图标）',
      expand: '展开侧栏',
      // 切片 9 挂账（§3.6「and a nav badge」）：「运维」项的 open 事件计数角标；计数为 0 或请求失败都不画。
      opsBadge: '未处理事件 {count}',
    },
    // issue #727 片 2：「工位内容」页（views/AdminSeatContentView.vue + components/AdminTranscript.vue，
    // 契约 §4.22）。只读页：文案里不得出现「发送/停止/上传」这类写侧动词。
    seatContent: {
      title: '工位内容',
      // users 行上的跳转链接文案（views/AdminUsersView.vue）。
      fromUsersLink: '会话/文件',
      readOnly: '只读',
      readOnlyHint: '本页只能看，不能改：没有任何写入、发送或上传入口。',
      fdeLabel: '工位（FDE）',
      selectFde: '选择一个工位…',
      loadingUsers: '正在读取工位列表…',
      noFdeUsers: '还没有带工位的用户。',
      empty: {
        title: '未选中内容',
        hint: '从左边点一条会话看对话，或点一个文件看预览。',
      },
      sessions: {
        title: '会话',
        searchPlaceholder: '搜索标题或应用',
        includeArchived: '含已归档',
        empty: '这个工位还没有会话。',
        loadMore: '加载更多会话',
        untitled: '（无标题）',
        dirLabel: '应用',
        dirAll: '全部应用',
        dirsLoadFailed: '应用列表加载失败（已保留上一页）：',
        refresh: '刷新',
        running: '运行中',
        runningCount: '{count} 运行',
        queuedCount: '{count} 排队',
      },
      files: {
        title: '文件',
        empty: '这个目录是空的。',
        loadMore: '加载更多文件',
        rootHint: '根目录 = 该工位的 ~/projects',
      },
      meta: {
        cwd: '应用',
        model: '模型',
        status: '状态',
        createdAt: '创建',
        updatedAt: '更新',
        messages: '消息数',
        unknown: '—',
      },
      transcript: {
        loadEarlier: '加载更早',
        noEarlier: '已到最早一条',
        loadEarlierMessages: '加载更早消息',
        noEarlierMessages: '消息已到最早一条',
        empty: '这条会话还没有消息。',
        toolDetails: '展开/收起详情',
        toolDuration: '耗时 {duration}',
        foldedBanner: '这段已被压缩折叠（第 {round} 轮的摘要）',
        viewOriginal: '查看原文',
        hideOriginal: '收起原文',
        originalLoading: '正在读取原文…',
        originalUnavailable: '原文已不可用（这个范围里没有留下正文）。',
        originalFailed: '原文读取失败：{message}',
        reasoning: '推理过程',
        partialTruncated: '（正文被截断，上游只留了这一段）',
        partialPlaceholder: '（这次运行没有留下可展示的正文）',
        loading: '正在读取对话…',
      },
      preview: {
        loading: '正在读取文件…',
        download: '下载',
        downloadInstead: '改为下载',
        notPreviewable: '这类文件不在预览清单里，只能下载。',
        imageAlt: '图片预览：{name}',
        tooLargeHint: '文件太大或格式不支持，可以用下面的下载。',
      },
    },
    // 能力市场·发布台（views/AdminMarketView.vue，issue #595 M2；契约 §7 管理面 + §8 管理台）。
    market: {
      title: '能力市场',
      intro: '发布与维护技能包：元数据 + 多文件包体。包内容的合法与否由服务端判。',
      footnote: '静态扫描是**提示不是闸门**（§3）：分数低不会拦住发布，也不会拦住安装。' +
        '路径/字节/条数的硬校验在服务端（validateBundle），本页只挡绝对路径与 `..` 这类一眼假。',
      loading: '正在读取条目…',
      empty: '还没有条目：点「发布新条目」建一个。',
      reload: '刷新',
      filterLabel: '状态',
      filterAll: '全部',
      colState: '状态',
      colSlug: '标识（slug）',
      colVersion: '版本',
      colInstalls: '安装数',
      colScore: '安全分',
      colActions: '操作',
      publish: '发布',
      retire: '下线',
      edit: '编辑',
      detail: '详情',
      close: '关闭',
      detailLoading: '正在读取详情…',
      files: '文件清单',
      filesUnknown: '没拿到文件清单（服务端未下发）。',
      scanScore: '静态扫描：{score} 分',
      scanClean: '扫描没有提示。',
      scanHintCount: '{count} 条提示',
      createTitle: '发布新条目',
      editTitle: '编辑条目',
      submitCreate: '发布',
      submitSave: '保存',
      cancel: '取消',
      fKind: '条目种类 *',
      kindHint: '技能包＝一次性函数调用（要上传包体）；MCP＝有状态能力（只声明连接与配置槽，没有包体）。',
      toolsCacheTitle: '工具清单（runner 回填）',
      toolsCacheEmpty: '还没有 FDE 连过这个 server：清单要等第一次 `mcp list` 回填。',
      toolsCacheAt: '回填时间：{at}',
      // #608 §8.1：详情里的「凭据」区。**只写不读**（§3.1），所以这里没有任何「查看值」的文案。
      secrets: {
        title: '凭据',
        hint: '只写不读：这一区只显示「有没有设过」，平台不会把值读回来给你看。',
        loading: '正在读取凭据声明…',
        noSlots: '这个条目没声明配置槽。',
        set: '设置',
        setTitle: '设置凭据：{name}',
        setHint: '输入框永远从空白开始（旧值读不回来）；保存后只会告诉你「已设置」。',
        valueLabel: '新值',
        valueHint: '留空提交＝删除这个槽的值（§7.2：`null` = 删除），不是写入一个空串。',
        scopeLabel: '作用域',
        scopeGlobal: '全局（所有 FDE 共用）',
        scopeFde: '单个 FDE',
        fdeLabel: 'FDE 标识（uuid）',
        save: '写入',
        hasValue: '已设置',
        missing: '未设置',
        setResult: '{name} 已设置（值不会回显）。',
        cleared: '{name} 的值已删除。',
        kind: {
          config: 'config（非秘密）',
          secret: 'secret（加密存储）',
        },
      },
      // #946 3b：平台常驻条目（`manifest.resident==='platform'`）的平台凭据面板。
      mcpCreds: {
        title: '平台凭据',
        hint: '平台常驻条目的值只存在平台凭据文件里：管理台永不回读值，只显示「已设置 / 未设置」。',
        loading: '正在读取平台凭据状态…',
        noSlots: '这个条目没声明槽位。',
        set: '设置/轮换',
        revoke: '吊销',
        statusSet: '已设置',
        statusMissing: '未设置',
        setTitle: '设置平台凭据：{name}',
        setHint: '输入框永远从空白开始（旧值读不回来）；保存后只会告诉你「已设置」。',
        valueLabel: '新值',
        save: '写入',
        setResult: '{name} 已设置（值不会回显）。',
        revokeResult: '{name} 已吊销。',
      },
      // #608 §8.1 的 MCP 字段组（`kind='mcp'` 时才出现）。
      form: {
        mcp: {
          title: 'MCP 连接声明',
          transport: 'transport（传输）',
          transportHint: 'stdio＝在 FDE 里拉起子进程；http＝连远端 MCP 端点。它同时锁住槽位的 inject 档位。',
          command: 'command（stdio 可执行文件）',
          commandHint: '只填程序名（例：npx）；参数全部往下面那框放（服务端会拒含空格的 command）。',
          args: 'args（一行一个参数）',
          argsHint: "例：-y 与 {'@'}modelcontextprotocol/server-github 各占一行（行内空格保留）。",
          url: 'url（http 端点）',
          urlHint: '例：https://srch.erix.vip/mcp；协议与可达性由服务端判（portal 自己不连它）。',
          exposure: 'exposure（暴露档）',
          exposureHint: {
            direct: 'direct：工具展开成独立工具，模型可直接调（省一次搜索往返），但每个工具每轮多吃 ≈200 token，direct 预算 ≤8 个。',
            deferred: 'deferred（默认）：只多一个网关工具，模型要先 search 拿 schema 再 call；上下文成本 0。',
            hidden: 'hidden：整条不物化（P1 没有审批通道 ⇒ 危险工具只能这么标，装了等于不生效）。',
          },
          lifecycle: 'lifecycle（生命周期）',
          lifecycleHint: 'P1 两档行为相同（run 内懒启、run 收尾全停）；`run-keep-alive` 是为 P2 留的字段。',
          timeout: 'timeout_ms（超时）',
          timeoutHint: '留空用服务端默认；上限 300000 毫秒（§10-8）。',
          reason: 'reason（准入理由）',
          reasonPick: '请选择准入理由（MCP 必填）',
          reasonHint: '必填：说不清为什么要走 MCP 通道就别上（服务端缺它回 400）。',
          slots: 'slots（配置槽）',
          slotAdd: '新增槽位',
          slotRemove: '删除该行',
          slotName: '槽名（例：GITHUB_TOKEN）',
          slotDescription: '说明（服务端要求非空；会进模型可见的清单）',
          slotRequired: '必填',
          slotsNone: '没有配置槽：这个 server 不需要任何凭据或配置。',
          injectLocked: 'inject 由 transport 锁死：{transport} ⇒ {inject}（§4.2 组合矩阵；要换档只能改 transport）。',
          issueReason: '没选准入理由（MCP 必填）',
          issueCommand: 'stdio 必须有 command',
          issueUrl: 'http 必须有 url',
          issueTimeout: 'timeout_ms 得是 1..300000 之间的整数毫秒',
          issueSlotName: '有配置槽没填名字',
          issueSlotDuplicate: '配置槽名字重复',
        },
      },
      formIntro: '带 * 的字段由服务端必填校验；本表单不做前端必填拦截。',
      fSlug: '标识（slug）*',
      slugHint: '目录名，全小写字母/数字/连字符；服务端还要求包里的 `skill.id` 等于它。',
      fName: '名称 *',
      fSummary: '一句话简介 *',
      fWhenToUse: '何时用 *',
      whenToUseHint: '这段会被注入模型的系统提示做路由信号（服务端限 8..500 字）。',
      fVersion: '版本 *',
      fAuthor: '作者',
      fTags: '标签',
      tagsHint: '逗号分隔（例：pdf,docs）。',
      fLicense: '许可证',
      fDescription: '详情正文（markdown）',
      filesLabel: '包内文件（可多选）',
      bundleHint: '根目录必须有 `skill.mjs`。path 取目录相对路径（没选目录就是文件名）；' +
        '文件数/字节上限、缺入口、id 对不上都由服务端报错。',
      noFilesPicked: '没选文件：新建时必须选，编辑时不选就是只改元数据。',
      detailMissingHint: '这个条目的详情没读到：「何时用」「正文」可能是空的，' +
        '请补齐再提交（否则可能把原值清空）。',
      pickedSummary: '已选 {count} 个文件，共 {bytes}',
      pathIssue: {
        empty: '路径是空的',
        absolute: '绝对路径（不允许）',
        separator: '路径里有反斜杠',
        parentRef: '路径含 `..`',
        tooLong: '路径太长（超 200 字节）',
      },
      resultCreated: '已发布条目 {slug}。',
      resultUpdated: '已更新条目 {slug}。',
      resultPublished: '已发布 {slug}（状态转成 published）。',
      resultRetired: '已下线 {slug}（已装的人仍可继续用）。',
    },
    macros: {
      title: '宏模板',
      intro: '配置自动化模板：先选类型，再填参数。类型建好之后不可修改。',
      loading: '正在读取模板…',
      loadFailed: '读取模板失败',
      retry: '重试',
      empty: '还没有模板。',
      includeDeleted: '含已删除',
      colName: '名称',
      colKind: '类型',
      colVisible: '可见',
      colStatus: '状态',
      colSubscribers: '订阅数',
      colActions: '操作',
      subscriberUnknown: '—',
      audienceAll: '全员可见',
      audienceAdmin: '仅管理员',
      deletedLabel: '已删除',
      deletedSuffix: '（已删除）',
      enable: '启用',
      disable: '停用',
      del: '删除',
      edit: '编辑',
      editFormTitle: '编辑模板',
      submitEdit: '保存',
      createTitle: '新建模板',
      pickKindFirst: '先选类型，再填下面的表。',
      kindLocked: '类型一旦创建就不可修改。',
      name: '名称',
      audience: '可见范围',
      paramsTitle: '参数',
      fixedByCode: '以下由代码固定',
      fixedHint: '这些判据与工具面由代码写死，不在这里配置。',
      fixedScope: '订阅范围：{scope}',
      scopeSession: '会话（session）',
      scopeUser: '用户（user）',
      cancel: '取消',
      submitCreate: '创建',
      createdTitle: '已创建 · 用户视角预览',
      userPreview: '用户在订阅里会看到：',
      triggerCost: '一次触发成本估算：{estimate}',
      triggerCostUnknown: '一次触发成本估算：暂无法估算',
      deleteHint: '删除后平台按数据自动判定：三处引用都不存在就物理删除；只要还有执行账或通知，就只能软删除（保留历史）。',
      deleteConfirm: '确定删除这个模板吗？',
      resultDeleted: '已物理删除。',
      resultDeletedWithAssignments: '已物理删除，并级联清除了 {count} 条订阅。',
      resultSoft: '已软删除（保留历史）：执行账 {runs} 条、通知 {notifications} 条。',
    },
    macroRuns: {
      title: '宏执行历史',
      intro: '按模板 / 状态 / 判决 / 时间 / 用户筛选；翻页用游标（keyset）。',
      loading: '正在读取执行历史…',
      loadFailed: '读取执行历史失败',
      retry: '重试',
      empty: '没有匹配的记录。',
      loadMore: '加载更多',
      noMore: '没有更多了',
      colTime: '开始时间',
      colTemplate: '模板',
      colUser: '用户',
      colStatus: '状态',
      colVerdict: '判决',
      colCriterion: '判据',
      colDuration: '耗时',
      colUsage: '花费',
      usageUnknown: '—',
      deletedSuffix: '（已删除）',
      summaryTitle: '汇总（随筛选变化）',
      sumTriggered: '触发',
      sumDone: '完成',
      sumSkipped: '跳过',
      sumFailed: '失败',
      sumSkippedHint: '跳过率偏高通常意味着参数配错，而不是正常。',
      verdictRatio: '判决占比（分母 = 完成）',
      ratioNote: '百分比的分母是「完成」，不是「触发」——被跳过的没有判决。',
      ratioValue: '{label}：{count}（{pct}%）',
      ratioNoDone: '没有已完成的记录，无法计算判决占比。',
    },
    // issue #485 片 A：单文件上传上限（`upload_settings` 单行表，迁移 0035）。
    // 这一页的存在理由只有一条：改一个数字不该要重建容器。所以文案的重心在「当前生效值 + 来源」，
    // 而不是「保存成功」——只报保存成功，运维仍然不知道现在到底听哪一边的。
    upload: {
      title: '单文件上传上限',
      intro: '工作台「上传」能传进来的单个文件最大多少字节。这里改完**不需要重启 portal、不需要重建容器**：上限是每次上传现读的，所以下一次上传就按新值走。',
      loading: '正在读取上传上限…',
      notLoaded: '尚未加载上传上限（还没请求）。',
      unknown: '未知',
      statusEffective: '当前生效值',
      statusSource: '来源',
      statusUpdatedAt: '最后修改',
      updatedAtNever: '从未修改（还没人在管理台存过这个值）',
      updatedAtUnknown: '时间无法解析：{value}',
      limits: '允许区间：{min} – {max}',
      field: '新的上限（字节）',
      fieldHint: '服务端才是闸：填了整数就照发（越界会报错并标红这个框），前端不提前拦。只接受整数，`1.5` / `1e7` 这种写法不算整数。',
      draftIs: '你填的是：{value}',
      draftNotInteger: '还不是一个整数（空、小数、科学计数法都算不是）——此时不会发请求。',
      hintBelow: '这个值低于允许区间（{min} – {max}），保存会被服务端拒。',
      hintAbove: '这个值高于允许区间（{min} – {max}），保存会被服务端拒。',
      save: '保存',
      reload: '重新读取',
      saved: '已保存，**下一次上传起生效**（显示的数就是服务端落库后回读的那一个）。',
      sourceDb: '管理台（DB 里的 upload_settings）',
      sourceEnv: '环境变量 FILE_UPLOAD_MAX_BYTES',
      sourceDefault: '内置默认（32 MiB）',
      reasonNoRow: '管理台还没存过值，现在用的是环境变量（没设则是默认）。在这里存一个数就会覆盖它。',
      reasonInvalid: 'DB 里那个值用不了（不在允许区间，或形状不对），已回落环境变量/默认值——所以下面那个数不是管理台里存的数。',
      reasonReadFailed: '读不到 upload_settings（表缺失或数据库抖动），已回落环境变量/默认值；上传本身不受影响。',
      reasonReadTimeout: '读 upload_settings 超时（数据库没在 UPLOAD_SETTINGS_READ_TIMEOUT_MS 内回答），已回落环境变量/默认值；上传本身不受影响。',
      srcDb: 'DB 里的值（可用时）',
      srcEnv: '环境变量那一档',
      srcDefault: '内置默认',
      envNotSet: '环境变量并未显式设置',
      footnote: '这是**单文件**上限，不是磁盘总量上限（总量配额是 #485 片 B，未实现）。它与 JSON 请求体上限（`http.js` 的模块常量 `DEFAULT_JSON_BODY_LIMIT`，默认 64 KiB；消息端点另走 `MESSAGE_BODY_LIMIT` 1 MiB）是两个不同的旋钮：上传不走后者。',
    },
    // issue #596 片 B：管理台「提示词」面板（views/AdminPromptsView.vue，契约 docs/api/portal.md §4.19）。
    // 三条生效时机各不相同 ⇒ 故意是三个键而不是一个共用句（判据 F7：三张卡不许共用一句）。
    // readonly 四条只写「住在哪 + 改它要付什么代价」，不写全文：portal 镜像不含 runner/。
    // ⚠ 这一段的值是纯文本渲染的（本页没有 markdown 渲染器，也不打算加依赖）⇒ 值里不许写成对星号
    //   当强调：它在界面上只是一串杂字符。要强调请用 class；机械闸见 localeParity.spec.ts。
    prompts: {
      title: '平台提示词',
      intro: '平台喂给模型的文本里，portal 侧可控的十条：3 条是 portal 自己的，7 条是引擎内置提示词的覆写。改完不重启 portal、不重建镜像：物化与改名每次都现读数据库那一行。空串就是「跟随内置」。',
      loading: '正在读取提示词…',
      notLoaded: '尚未加载提示词（还没请求）。',
      unknown: '未知',
      never: '—',
      updatedAt: '最后保存',
      updatedBy: '操作人',
      updatedAtNever: '从未保存过（还没有人在管理台存过）',
      updatedAtUnparsable: '时间无法解析：{value}',
      deliveryNote: '上面这个框里的正文就是每次 run 会注入给模型的那一段——它随 claim ticket 直接下发、不落盘，所以没有「盘上那份」可比、也不需要在任何工位上等物化。保存后从下一次 run 起生效。',
      reasonNoRow: '管理台从没存过任何一条 ⇒ 现在发出去的是内置提示词；在这里存一份就会覆盖它。',
      reasonReadFailed: '读不到 platform_prompts（表缺失或数据库抖动）⇒ 已回落内置提示词；物化与改名照常，不会被 500 弄挂。',
      reasonReadTimeout: '读 platform_prompts 超时（数据库没在 PLATFORM_PROMPTS_READ_TIMEOUT_MS 内回答）⇒ 已回落内置提示词；这不是「没人配过」，真故障在连接上。',
      reasonUnknown: '服务端回了一个本页不认识的回落原因（后端新加的 reason？）⇒ 现在用的是内置提示词，具体原因看服务端日志。',
      source: '当前来源',
      sourceDb: 'DB 覆写',
      sourceBuiltin: '跟随内置',
      sourceDbNote: '（这一格现在是管理台存的值，不是代码里那一份）',
      bytesOf: '当前 {bytes} / 上限 {max}',
      draftBytes: '草稿：{bytes}',
      overLimit: '草稿 {bytes} 已超过上限 {max}：保存会被服务端拒（400）——这里不提前拦，服务端才是闸。',
      cardAgentsMd: '平台提示词正文（每次 run 注入 system prompt 的那一段）',
      agentsMdLabel: '覆写正文',
      agentsMdHint: '这段正文随 claim ticket 注入 system prompt（不落盘）；末尾的「FDE 标识」行仍由代码追加，永远是最后一行、改不掉。',
      timingAgentsMd: '生效时机：保存后从下一次 run 起生效（随 claim ticket 下发，不落盘、不等物化）。',
      cardTitlePrompt: '会话标题提示词（AI 改名时的 system）',
      titlePromptLabel: '标题提示词',
      titlePromptHint: '它只决定「给会话起什么名」：不进平台提示词，也不参与物化。提示词不是守卫——落库前照旧 sanitize 标题。',
      timingTitlePrompt: '生效时机：下一次改名就生效（手工「AI 改名」与自动改名走同一条解析路径；每次现读、无缓存，不用等 run，也不通知物化）。',
      cardCoachJudge: '教练判官提示词（进度教练判定器的 system）',
      coachJudgeLabel: '判官 system 提示词',
      coachJudgeHint: '它只决定判官的判定口径（语义 / 判据 / 语气）：不进平台提示词，也不参与物化。❗ 输出契约（末行 COACH_VERDICT: DONE|CONTINUE|BLOCKED 协议）由代码里的解析器固定，改这段文字不会改它。',
      timingCoachJudge: '生效时机：下一次判定就生效（每次现读、读不到则回落内置默认，不等 run，也不通知物化）。',
      deviated: '已偏离内置模板：现在发出去的是你写的这份正文主体。',
      followsTemplate: '跟随内置模板：没有覆写，发出去的就是代码里那一份。',
      renderBudget: '注入正文：渲染 {effective} / 上限 {limit}（内置正文渲染出来是 {template}）',
      renderBudgetNote: '这个数用固定示例工位名 example 渲染、按引擎同一个估算器估出（零时间戳 ⇒ 可对比）；真正的注入正文 token 闸只算 override 或内置模板（中 / 英取大的最坏情况），标识行不进 prompt ⇒ 不进闸（#1153）。',
      viewEffective: '查看当前生效全文',
      hideEffective: '收起生效全文',
      copy: '复制',
      copied: '已复制。',
      copyFailed: '复制失败（浏览器没给剪贴板能力），请手动选中。',
      restoreBuiltin: '恢复内置',
      fillDefault: '填入默认值（代码里的内置正文）',
      titlePromptDefaultBytes: '内置默认（跟随内置时实际发出去的就是它）：{bytes}',
      titlePromptDefaultView: '查看内置默认全文',
      titlePromptDefaultHide: '收起内置默认全文',
      coachJudgeDefaultBytes: '内置默认（跟随内置时实际发出去的就是它）：{bytes}',
      coachJudgeDefaultView: '查看内置默认全文',
      coachJudgeDefaultHide: '收起内置默认全文',
      // ── issue #1177 片 D：引擎内置提示词的覆写（判官 5 段 + 摘要器 2 段）─────────────────
      // 这 7 格与上面三格的不同处：内置全文住在 erix-agent 依赖里、portal 不复制 ⇒ DTO 的 defaultText 恒 null
      // ⇒ 界面不能给「填入默认值」（给了就是谎称 portal 知道内置长什么样）。
      // ⚠ 值是纯文本渲染（本页无 markdown 渲染器）⇒ 不写成对星号当强调（#596 踩过）。
      portalGroupTitle: 'portal 自己发出的三条（平台提示词正文 / 会话改名 / 教练判官）',
      engineJudgeGroupTitle: '引擎判官提示词的覆写（5 段）',
      engineGroupIntro: '下面 7 格覆写的是引擎（erix-agent）自带提示词的某一段：留空 = 跟随引擎内置；写了字 = 只换掉写了字的那一段，空着的那一段引擎照旧用自己的内置。占位符 {token} 可用：认领这次 run 时按该账号的语言替换（zh-CN ⇒ 中文、en ⇒ English、没设语言 ⇒ 跟随用户消息的语言）。',
      followsEngineBuiltin: '跟随引擎内置：这一格的内置全文在 erix-agent 依赖里，portal 不复制第二份 ⇒ 这里没有「填入默认值」可点，也显示不了它长什么样（空串就是唯一确定的「跟随」信号）。',
      cardEngineJudgeSystem: '引擎判官 · system 段（判定器的角色与总口径）',
      engineJudgeSystemLabel: '判官 system 段覆写',
      engineJudgeSystemHint: '下发进引擎的 reflection.judgePrompt.system；不进平台提示词、不参与物化，也不改引擎自己的解析契约。',
      timingEngineJudgeSystem: '生效时机：保存后从下一次 run 起生效（随 claim ticket 下发进 runner config），不等物化、也不通知物化。',
      cardEngineJudgeIntro: '引擎判官 · intro 段（判官被唤起时的开场那一段）',
      engineJudgeIntroLabel: '判官 intro 段覆写',
      engineJudgeIntroHint: '下发进引擎的 reflection.judgePrompt.intro；它只换开场那一段，其余四段照旧各自跟随内置或自己的覆写。',
      timingEngineJudgeIntro: '生效时机：下一次 run 里判官被唤起时就用这一格（每一次 run 都重新下发，不需要重启任何东西）。',
      cardEngineJudgeInstruction: '引擎判官 · instruction 段（要它做什么、按什么判据）',
      engineJudgeInstructionLabel: '判官 instruction 段覆写',
      engineJudgeInstructionHint: '下发进引擎的 reflection.judgePrompt.instruction；判据写得再硬也不是守卫——引擎的解析器仍然只认它自己的输出协议。',
      timingEngineJudgeInstruction: '生效时机：下一次 run 起的判定文案就带上这一格；已经在跑的那一次拿的是它 claim 时那份，中途不追改。',
      cardEngineJudgeDirection: '引擎判官 · direction 段（判定方向与语气）',
      engineJudgeDirectionLabel: '判官 direction 段覆写',
      engineJudgeDirectionHint: '下发进引擎的 reflection.judgePrompt.direction；调的是方向与语气，阈值与状态机不在这一格里。',
      timingEngineJudgeDirection: '生效时机：下一次 run 起生效，且不通知物化（这一组都不写文件，所以没有「盘上那份」要收敛）。',
      cardEngineJudgeAppendix: '引擎判官 · appendix 段（附在判官文本末尾的补充）',
      engineJudgeAppendixLabel: '判官 appendix 段覆写',
      engineJudgeAppendixHint: '下发进引擎的 reflection.judgePrompt.appendix；引擎升级改了它自己的内置措辞时，你这格内容原样送过去，不跟版本漂。',
      timingEngineJudgeAppendix: '生效时机：同样从下一次 run 起生效；它只追加补充，不改前面四段各自的下发判定。',
      summarizerGroupTitle: '摘要器提示词的覆写（2 段）',
      summarizerGroupIntro: '这两格与上面判官那 5 格走同一条通道、同一套语义：留空 = 跟随引擎内置，写了字 = 只换这一格。占位符 {token} 同样可用（替换规则见上面那组那句说明）。',
      cardSummarizerSystem: '摘要器 · system 段（折叠摘要器的角色与口径）',
      summarizerSystemLabel: '摘要器 system 段覆写',
      summarizerSystemHint: '下发进引擎的 folding.context.summarizerPrompt.system；它改的是「怎么摘」，不是「什么时候摘」（触发条件在压缩旋钮里）。',
      timingSummarizerSystem: '生效时机：下一次发生上下文压缩时用到（压缩发生在 run 内，随同一条 ticket 下发）。',
      cardSummarizerPromptGuide: '摘要器 · promptGuide 段（摘要的引导语与侧重点）',
      summarizerGuideLabel: '摘要器 promptGuide 段覆写',
      summarizerGuideHint: '下发进引擎的 folding.context.summarizerPrompt.promptGuide；引导语只影响摘要的组织方式，不改被压缩的内容本身，也不通知物化。',
      timingSummarizerPromptGuide: '生效时机：下一次压缩时生效；已经摘完的那一段不会重摘。',
      save: '保存',
      reload: '重新读取',
      saved: '已保存（下面显示的就是服务端落库后回读的那一份，不是你敲的那一串）。',
      savedEnqueued: '已通知 {count} 个启用中的工位重新物化 ⇒ 各自下一次 run 生效。',
      savedButNotNotified: '已保存，但物化未通知（portal 重启后全量重建收敛）。',
      savedNoticeCountUnknown: '已保存，但服务端没回 materializeEnqueued ⇒ 本页按「未通知」处理，不说「已生效」。',
      readonlyTitle: '住在镜像里的四条（本页只读）',
      readonlyIntro: '这四条第一期不开放在线覆写。下面只写它们住在哪、改它要付什么代价。',
      readonlyNoFullText: '本页不显示它们的全文：portal 镜像里没有 runner/（Dockerfile 只 COPY portal/），后端运行时读不到、也只把 key 发过来——在这里显示全文就是撑不起的承诺。要看全文请读仓库源码。',
      readonlyUnknown: '服务端还列了本页没有说明文案的条目：{keys}（不猜它是什么）。',
      readonly: {
        runnerSystemPrompt: {
          where: '住在 runner/worker.js 的 SYSTEM_PROMPT：每个主 run 的 system，拼在平台提示词与项目约定段之前。',
          cost: '改它 = 改代码 + 重建并推送 FDE 镜像 + 重建全部 fde-* 容器（不是 station-portal），即一次全站发版；数据库里没有它的位置。',
        },
        childSystemPrompt: {
          where: '住在 runner/lib/delegation.js 的 CHILD_SYSTEM_PROMPT：被派出去的子 run 的 system（明说它没有 delegate 工具）。',
          cost: '同上：改代码 + 重建 FDE 镜像 + 重建容器。第一期不开放在线覆写（issue #596 把它排在 portal 侧三条之后）。',
        },
        toolDescriptions: {
          where: '住在 runner/lib/file-tools.js、shell-tools.js、notes-tools.js 等文件里每个工具 schema 的 description 字段。',
          cost: '改一句就要重建 FDE 镜像；工具描述直接决定模型怎么调参，回归面是全部工位的全部 run——比改措辞贵得多。',
        },
        engineNotices: {
          where: '住在 runner/lib/engine-notices.js：把引擎诊断事件翻译成人能读的 LOG 的那一层（界面之外的那一半）。',
          cost: '改它 = 改代码 + 重建 FDE 镜像，且它与 run_events 的键名逐条对账（runner/test/engine-notices.test.js）——不能只改字不改判据。',
        },
      },
      errNotText: '这一格的草稿不是一个文本，连长度都算不出 ⇒ 没有发请求。',
      footnote: '这十条之外平台还有 4 条提示词住在 runner 镜像里（见上面那张只读卡）。本期不做 per-FDE 覆盖，也不做版本历史：想知道是谁改的去看审计 action=admin.platform_prompts_updated（审计只存摘要，正文在这一行里）。',
      followsBuiltinPlaceholder: '留空 = 不覆写：实际发出去的是上面「当前生效」那张卡里的那一份。',
      reloadDiscard: '放弃草稿并重新读取',
      reloadedAt: '已重新读取 {time}',
    },
    // issue #677 P2b：管理台「运行时设置」列表（views/AdminRuntimeSettingsView.vue，契约 §4.21）。
    // 与 admin.upload 同族，但**是一列表**（P3 会往 registry 里逐格加旋钮）⇒ 文案里不许出现
    // 「这一个旋钮」那种硬编码口径，也不许写具体区间（区间是服务端 registry 的真相，不在 i18n 第抄）。
    // ⚠ 值是纯文本渲染（本页无 markdown 渲染器）⇒ 值里不写成对星号当强调（#596 踩过）。
    runtime: {
      title: '运行时设置',
      intro: '平台运行旋钮的管理台入口。每一项连同它的「来源」与「生效方式」一起显示：'
        + '只报一个数，运维不知道「改的这个数到底听不听」。'
        + '这一页改的值存进数据库，按 DB > 环境变量 > 内置默认 的优先级盖过前者，改完不必重建镜像。',
      loading: '正在读取运行时设置…',
      loadError: '列表没读出来 ⇒ 下面只列错误，不拿旧数据当现状（错误文案是服务端原文）：',
      notLoaded: '尚未加载运行时设置（还没请求）。',
      empty: '服务端没有列出任何可管理的配置项（registry 里还无可写的旋钮）。',
      colKey: '配置项',
      colValue: '当前值',
      colSource: '来源',
      colApplyMode: '生效方式',
      colUpdatedAt: '更新时间',
      colChange: '改这个值',
      unknown: '未知',
      never: '从未（这一项还没被管理台存过）',
      sourceDb: '管理台（DB）',
      sourceEnv: '环境变量',
      sourceDefault: '内置默认',
      applyHot: '立即生效',
      applyRestart: '需重启',
      save: '保存',
      saving: '正在保存…',
      saved: '已保存（下面那个数就是服务端落库后回读的那一个），{apply}',
      reload: '重新读取',
      errNotInteger: '不是整数（空、小数、科学计数法都算不是）⇒ 没有发请求。',
      errNoItem: '服务端没回配置项内容（响应里没有 item）⇒ 这一行没刷新，也没当成保存成功。',
      fieldKey: '配置项名字',
      fieldValue: '新的值',
      fieldBody: '请求体',
      fieldPointed: '（服务端说错在：{field}）',
      // 尾注三件事：① 前端不抢服务端的闸；② restart 档「已保存 ≠ 生效」；③ §4.21 的生效时机边界
      // —— 读侧缓存按进程，所以「立即」只对处理这次 PUT 的那个进程成立，多副本最多 5 秒后才收敛。
      footnote: '前端不做区间校验：解析得出整数就照发（越界由服务端拒并零写库，§4.21）。'
        + '生效方式显示「需重启」的项，改完不会立刻作用到正在跑的东西——要重启什么以这一行下方的说明为准'
        + '（有的要重启 station-portal，有的要重建 FDE 容器，而重建 FDE 容器会打断该工位正在跑的 run）。'
        + '页面上那句「已保存」不等于生效。'
        + '而「立即生效」也不越进程：多副本部署下，其它 station-portal 进程最多 5 秒后才看到新值。',
    },
    // issue #449 管理台切片：邮件通道配置（views/AdminMailView.vue，契约 docs/api/portal.md §4.12）。
    // 本页是登录第二因素「邮箱验证码」的唯一开关；口令**只写不读**（服务端只回 hasPassword）。
    // 服务端透传的 error.message 一律不译（只加本地化前缀），故这里的键大多是前缀/自产文案。
    mail: {
      title: '邮件通道（SMTP）',
      intro: '登录第二因素「邮箱验证码」的唯一开关：这里配好 smtp 且保存后，没注册 TOTP 的账号登录才会走邮箱码；disabled 就退回纯口令。口令只写不读——服务端只回「已设置 / 未设置」，任何响应都不带明文。',
      loading: '正在读取邮件配置…',
      notLoaded: '尚未加载邮件配置（还没请求）。',
      unknownValue: '—',
      statusTransport: '当前通道',
      statusPassword: '口令',
      statusUpdatedAt: '最后修改',
      updatedAtNever: '从未修改（服务端回的是默认 DTO）',
      updatedAtUnknown: '时间无法解析：{value}',
      passwordSet: '已设置',
      passwordUnset: '未设置',
      transport: '通道',
      transportDisabled: 'disabled（不发信）',
      transportSmtp: 'smtp（真发信）',
      transportHint: 'disabled 时主机与发件人都不必填（后端也不校验），表单仍可编辑：可以先关掉再慢慢配。',
      host: 'SMTP 主机',
      hostHint: '内网 relay 填主机名即可（不带协议前缀）；transport=smtp 时必填。',
      port: '端口',
      secure: '使用隐式 TLS（465 形态）',
      secureHint: '勾选 = implicit TLS（常见 465）；不勾 = STARTTLS（常见 587）。',
      user: '认证用户名',
      userHint: '可空：内网 relay 常按来源 IP 放行，不需要认证。',
      password: 'SMTP 口令',
      passwordKeep: '已设置，留空不修改',
      passwordPlaceholder: '未设置（留空则保持未设置）',
      passwordHint: '口令不回填、不进页面状态、不写日志与地址栏：它只在输入框里，只在保存时随请求体走。',
      clearPassword: '清除已保存的口令',
      from: '发件人地址',
      fromHint: '验证码邮件的 From；transport=smtp 时必填，且必须是有效邮箱地址。',
      advanced: '高级：超时（毫秒）',
      timeoutConnection: '连接超时',
      timeoutGreeting: '握手超时',
      timeoutSocket: '套接字超时',
      timeoutHint: '正整数（上限 600000）；留空就用服务端默认值。',
      save: '保存配置',
      saving: '保存中…',
      saveOk: '已保存：服务端已让缓存失效，配置立刻生效。',
      testTitle: '测试发信',
      testIntro: '用已保存的配置真发一封探活信（不是用表单里还没保存的草稿）。每管理员每小时最多 5 次。',
      testTo: '收件人',
      testToPlaceholder: "ops{'@'}example.com",
      testSend: '发一封测试信',
      testing: '发送中…',
      testDisabledHint: '当前通道不是 smtp（未启用）：发不了信。先把通道改成 smtp 并保存。',
      testFormUnsaved: '表单里的通道和已保存的不一致：测试发信用的是已保存的配置。',
      testOk: '测试信已发出：{to}（{at}）',
      testOkNoTime: '服务端未给时间',
      testNotConfiguredPrefix: '邮件通道未启用（409 mail_not_configured）：',
      testFailedPrefix: '发信失败（502 email_send_failed）：',
      testRateLimited: '测试发信太频繁（429 rate_limited）：每位管理员每小时最多 5 次，请 {seconds} 秒后再试。',
      testRateLimitedNoRetry: '测试发信太频繁（429 rate_limited）：每位管理员每小时最多 5 次，请稍后再试。',
      testReason: '服务端原因：{reason}',
    },
    // issue #456 M2 前端切片：管理台「证书」页（views/AdminTlsView.vue，契约 docs/api/portal.md §4.13）。
    // 服务端透传的 error.message 一律不译（只加本地化前缀）；`warnings` 是机器码，文案在这里。
    tls: {
      title: '管理台证书',
      intro: '管理台入口（admin.<伞域>）用的那张证书：看现状 / 真机校验 / 上传更新 / 回滚。盘上的证书文件是唯一真相，数据库只是台账。',
      loading: '正在读取证书状态…',
      notLoaded: '尚未加载证书状态（还没请求）。',
      unknownValue: '—',
      statusTitle: '当前证书',
      configured: '已配置',
      notConfigured: '未配置',
      notConfiguredHint: '管理台入口当前用 Traefik 内建自签证书，浏览器会告警。用下面的表单装一张正式证书即可。',
      subjectCN: 'Subject CN',
      sans: 'SAN（证书覆盖的名字）',
      sansEmpty: '这张证书没有 DNS SAN（覆盖判定退回 CN）',
      issuerCN: 'Issuer CN',
      validFrom: '生效时间',
      validTo: '到期时间',
      fingerprint: 'SHA-256 指纹',
      copy: '复制',
      copied: '已复制',
      coverageOk: '覆盖管理台域名 {host}',
      coverageBad: '这张证书不覆盖 {host}，浏览器会报证书错误',
      expirySoon: '证书还有 {days} 天到期（{date}）',
      expiryToday: '证书今天到期（{date}）',
      expiryExpired: '证书已过期（{date}）',
      liveTitle: '真机校验',
      liveIntro: '连一次管理台入口，比对手里拿到的证书指纹与盘上的是否同一张。连不上只是探针失败，不影响上传/回滚。',
      liveCheck: '检查线上证书',
      liveChecking: '检查中…',
      liveNever: '还没检查过',
      liveCheckedAt: '检查时间：{at}',
      liveLive: '线上握手拿到的就是这张证书（指纹一致）',
      liveMismatch: '线上端出来的是另一张证书',
      liveMismatchChainIncomplete: '线上指纹与盘上一致，但服务端只发了 1 张证书（链深 {depth}）：客户端可能链校验失败（unable to verify the first certificate）。把中间证书一起拼进 PEM（叶子在前）后重新上传即可。',
      liveUnreachable: '连不上管理台入口',
      liveExpected: '盘上指纹',
      liveActual: '线上指纹',
      liveError: '错误原文：{error}',
      uploadTitle: '上传 / 更新证书',
      uploadIntro: '第一步「解析」只读不写：把整份 fullchain 与私钥粘进来，抽出证书里的域名；确认无误后第二步才真正安装。',
      certLabel: '证书 PEM（可以整份 fullchain，叶子证书在前）',
      certHint: '≤ 64 KiB。粘贴后点「解析证书」，不会立刻生效。',
      keyLabel: '私钥 PEM',
      keyHint: '≤ 64 KiB。只在本页输入框里，提交后立即清空；不进浏览器存储、不进日志、不进地址栏。',
      inspect: '解析证书',
      inspecting: '解析中…',
      inspectEmpty: '服务端没有返回证书信息（响应里没有 cert）。',
      inspectTitle: '解析结果',
      keyMatchesOk: '私钥与证书配对',
      keyMismatchBad: '私钥与这张证书不配对：装上去管理台入口会握手失败，不能安装',
      keyNotProvided: '没有提供私钥，无法判断是否配对',
      domainsTitle: '这张证书要覆盖的域名',
      domainsIntro: '已按证书里的 SAN 预填（没有 SAN 时用 CN）。可以改、可以删、可以加；但加不出证书覆盖不到的名字（后端会拒）。',
      domainsAdminTag: '管理台域名（必须包含）',
      domainAdd: '加一行',
      domainRemove: '删除',
      domainsEmpty: '一个域名都没有：至少保留管理台域名。',
      domainsMustInclude: '必须包含 {host}：不覆盖它的证书后端会拒绝安装。',
      coverageBlocksInstall: '这张证书不覆盖 {host}，后端会拒绝安装。',
      install: '确认并安装',
      installing: '安装中…',
      installOk: '已安装：线上证书已更新，状态卡已刷新。',
      installNeedsKey: '需要私钥才能安装（后端要用它做配对校验）。',
      warnExpired: '这张证书已过期：装上去浏览器会直接拒绝。',
      warnNotYetValid: '这张证书还没生效（notBefore 在未来）。',
      warnNoSans: '这张证书没有 DNS SAN：覆盖判定会退回 CN，现代浏览器不再看 CN。',
      warnNotCovered: '这张证书覆盖不到管理台域名。',
      warnLeafOnly: '这张证书只有叶子一张：Traefik 能加载，但客户端严格校验可能失败（unable to verify the first certificate）。建议把中间证书一起拼进 PEM（叶子在前），可以照常安装。',
      warnChainOrderSuspect: '证书顺序可能是反的：第一段看起来是中间证书，不是你的域名证书。这种形态 Traefik 会直接拒加载这张证书（退回内置自签），请把叶子证书放在最前面。',
      warnChainBroken: '证书链在段间接不上（拼进来的证书不是签发你这张叶子的那张）：客户端一定链校验失败。请核对中间证书。',
      rollbackTitle: '回滚',
      rollbackIntro: '把上一代证书装回线上（只保留一代，回滚不改写备份本身，可以重复点）。',
      rollbackPreviousCN: '上一代 Subject CN',
      rollbackPreviousFingerprint: '上一代指纹',
      rollbackPreviousSavedAt: '备份时间',
      rollback: '回滚到上一代',
      rollingBack: '回滚中…',
      rollbackConfirmTitle: '确认回滚？',
      rollbackConfirmBody: '回滚会立刻把上一代证书装回线上（管理台入口会重载）。这一步不能从界面撤销，只能再上传一次。',
      rollbackConfirmYes: '确认回滚',
      rollbackConfirmNo: '取消',
      rollbackOk: '已回滚：状态卡已刷新。',
      errCertInvalid: '证书 PEM 解析不出来（400 tls_cert_invalid）：',
      errKeyInvalid: '私钥 PEM 解析不出来（400 tls_key_invalid）：',
      errKeyMismatch: '私钥与证书不配对（400 tls_key_mismatch）：',
      errCertExpired: '证书已过期（400 tls_cert_expired）：',
      errDomainMismatch: '证书覆盖不到要求的域名（400 tls_cert_domain_mismatch）：',
      errDomainMissing: '缺少：{missing}',
      errNoPrevious: '没有可回滚的上一代证书（404 tls_no_previous）：',
      errValidation: '参数不合法（400 validation_failed）：',
      errRateLimited: '操作太频繁（429 rate_limited）：请 {seconds} 秒后再试。',
      errRateLimitedNoRetry: '操作太频繁（429 rate_limited）：请稍后再试。',
    },
    // issue #350：预览号池占用总览（views/PreviewPoolUsageView.vue）。**只读**：本页零写操作、
    // 不提供「一键用这段」，也不碰改块输入框（#256 口径：显式指定的段被占要报错，禁止偷偷换段）。
    previewPool: {
      title: '预览号池占用总览',
      intro: '只读快照：哪几段被谁占、哪几段整段空闲。给 FDE 选段（改块）之前先看这里，别再靠试错。',
      loading: '正在读取号池占用…',
      notLoaded: '尚未加载号池占用（还没请求）。',
      poolRange: '号池 {start}–{end}：每段 {size} 个端口，共 {total} 段。',
      poolMissing: '服务端没有给出号池边界（pool 缺失）：本页只显示它明确给出的数，不推断段边界。',
      summaryTitle: '汇总（按段计）',
      summaryTotal: '总段数',
      summaryFree: '整段空闲',
      summaryPartial: '部分占用',
      summaryOccupied: '整段占满',
      unknownValue: '—',
      occupiedTitle: '被占用的段（{count} 段）',
      occupiedEmpty: '服务端说当前没有任何被占用的段。',
      occupiedMissing: '服务端没有给出被占用段列表（occupied_blocks 缺失）。',
      occupiedCount: '{count} 个活行',
      occupiedCountUnknown: '活行数未给出',
      occupiedBy: '占用者：{names}',
      occupiedByUnknown: '占用者未给出',
      freeTitle: '整段空闲的段（已列出 {count} 段）',
      freeEmpty: '服务端说当前没有整段空闲的段。',
      freeMissing: '服务端没有给出空闲段列表（free_blocks 缺失）。',
      freeMore: '只显示前 {shown} 段，还有更多（服务端 limit={limit}）：别以为号池只剩这些。',
      freeMoreNoLimit: '只显示前 {shown} 段，还有更多：别以为号池只剩这些。',
      // issue #1213 分页切片 3：空闲段续页（`?after=<next_after>`，LoadMore 按钮文案）
      loadMore: '加载更多空闲段',
      partialTitle: '注意：{count} 个段被「部分占用」——选段时要避开',
      partialBody: '这些段里已经有 1 到「每段端口数 − 1」个活行，它们不是空闲段（也不在空闲列表里）。改块选段请绕开它们，否则服务端会 409。',
      inconsistent: '服务端返回的数自相矛盾（{issues}）：本页按原样显示，请勿据此选段。',
      issueSep: '；',
      issue: {
        total: '总段数 ≠ 空闲 + 部分占用 + 整段占满',
        occupiedList: '被占用段列表比 occupied 计数还多',
        freeList: '空闲段列表比 free 计数还多',
        hasMore: 'has_more=true 但 free 计数不大于已列条数',
      },
    },
    // LLM 供应商/模型区（AdminView #llmSection + UserLlmPane）
    // issue #586：「关于」面板（views/AdminAboutView.vue，契约 docs/api/portal.md §4.16）。
    // 重心不在「有个版本号」，在**三格各自是谁、各自从哪儿读**：v0.1.69 那次 portal 烘了停在 0.1.68 的
    // 旧工作树，两边分裂一小时而界面上一个读面都没有 ⇒ 文案必须让人一眼看出哪格不作准。
    about: {
      title: '关于本站',
      intro: '只读。三个版本号各来自一处、互不代替：服务端与平台侧引擎读 portal 镜像里烘的 build-info.json；每台 FDE 的引擎读库里的派生副本。',
      loading: '正在读取版本信息…',
      notLoaded: '尚未加载版本信息（还没请求）。',
      fieldVersion: '版本',
      fieldRevision: '构建修订（git revision）',
      fieldBuiltAt: '构建时刻',
      unknown: '未知',
      unparsable: '无法解析：{value}',
      serverTitle: '服务端（portal 镜像）',
      serverHint: '这一格说的是 portal 容器自己在跑哪份构建。',
      sourceBuildInfo: '来源：镜像内 build-info.json（构建产物，唯一权威）',
      sourceEnv: '来源：环境变量显式覆盖（测试 / 临时钉版本用的），不是镜像里烘的那份',
      sourcePackage: '来源：本地 package.json（源码态退路，不是镜像里的构建产物）',
      sourceUnknown: '来源：未知（build-info.json 与 package.json 都没读到）',
      sourceUnknownShape: '来源：服务端没给或给了不认识的形状（不猜）',
      // 实际去读的 build-info 路径（`STATION_BUILD_INFO_PATH` / `ERIX_BUILD_INFO_PATH` 能改它 ⇒ 必须可见）。
      buildInfoPath: '读取路径：{path}',
      // #643 B：只在服务端自己说「这是本地构建」时才出现的标注。
      // 算法在服务端，前端不推（见 lib/versionSurface.ts）。
      // 中性状态词：要说清没烘 build-info、不能当发布件对账。
      localBuild: '本地构建：这份 portal 镜像里没烘 build-info，'
        + '不能当发布件对账（镜像 tag / digest 都对不上）',
      engineTitle: '平台侧引擎（portal 镜像内的 erix-agent）',
      engineHint: 'portal 进程自己用的那份引擎，不是每台 FDE 里跑的那份——那是下面第三格。',
      // 引擎那格的来源标注：跟着服务端推导出的 provenance 走（前端不自己判）。
      // `package.json` = 源码态退路 / 这份镜像里根本没烘 build-info.json（旧镜像）⇒ 不许顶着「构建产物」的标签。
      engineSourceBuildInfo: '来源：镜像内 build-info.json 的 engine_version（构建产物，唯一权威）',
      engineSourcePackage: '来源：本地 node_modules/erix-agent/package.json —— 源码态退路，或这份镜像里根本没有 build-info.json（旧镜像），不是镜像里的构建产物',
      engineSourceEnv: '来源：环境变量覆盖（portal 侧本不该出现，出现就说明它不是镜像构建产物）',
      engineSourceUnknown: '来源：未知（build-info.json 与 package.json 都没读到）',
      engineSourceUnknownShape: '来源：服务端没给或给了不认识的形状（不猜）',
      fdesTitle: '每台 FDE 的引擎',
      fdesHint: '读的是 containers.agent_version —— 派生副本，不作准。',
      snapshotProvision: 'provision 时快照',
      snapshotUnknown: '口径未给出',
      fdeProvisionedAt: 'provision 于 {at}',
      revoked: '已吊销',
      fdesEmpty: '服务端说当前没有 FDE 容器。',
      fdesUnreadable: '读不到 containers.agent_version（这是「读不到」，不是「没有 FDE」）。',
      caveat: '口径：唯一权威是镜像内烘的 build-info.json；package.json 只是构建输入，而 git tag / 镜像 tag / digest / containers.agent_version 都是派生副本，展示时必须标口径。',
    },
    // 宿主资源快照（views/AdminSystemView.vue，issue #650；契约 docs/api/portal.md §4.20）。
    // 四条硬口径（逐条有 spec 用例钉住）：拿不到一律说「未知」（绝不渲染成 0）；
    // 采样关闭 / 没第一拍 / 历史不可用是**三句不同的话**；load 必须给归一化幅度；
    // 磁盘按设备一行且读不到的路径要露面。
    system: {
      title: '系统（宿主资源）',
      intro: '只读。采样器每 30s 读一次 /proc 与 statfs 并落库；卡片读内存里最新一拍，图读库里的分桶结果——两个读数来自同一个采样器，可以差一个采样周期。',
      retention: '历史保留 {days} 天',
      rangeLabel: '历史区间',
      loading: '正在读取宿主读数…',
      notLoaded: '尚未加载宿主读数（还没请求）。',
      unknown: '未知',
      noSample: '还没有采样拍，这一格没有读数（不是 0）。',
      noData: '该区间无数据',
      historyUnavailable: '历史不可用：{reason}',
      // 三态：服务端说 `enabled:false` 才说「已关闭」（附一句怎么开）；`enabled:true` 而没读数才是「等首拍」；
      // `enabled` 缺失（老后端）⇒ 两句都别说，那是「没说」而不是「说了不是」。
      samplingDisabled: '采样已关闭（SYSTEM_METRICS_ENABLED=0）：这里看不到新读数。要打开：把 SYSTEM_METRICS_ENABLED=1 写进 portal 的环境并重启 portal。',
      waitingFirstSample: '采样已开启，但还没采到第一拍（最多等一个采样周期，默认 30 秒）。',
      cpuTitle: 'CPU',
      cpuUsage: '使用率（两点相减，启动那一拍算不出）',
      cpuCores: '核数',
      // 归一化（工单点名）：36 核机器上裸 load=5 会被读成「快炸了」。`≈` 而不是 `=`：
      // load 含不可中断 IO 且不按核加权，它是幅度不是使用率。
      loadLine: 'load {load} / {cores} 核 ≈ {pct}',
      memTitle: '内存',
      memAvailable: '可用',
      memCached: '缓存',
      memSwap: 'swap 已用',
      chartCpuAvg: '使用率趋势',
      chartCpuMax: '峰值使用率趋势',
      chartLoad1: 'load1 趋势（原始值，未除核数）',
      chartMemUsed: '已用趋势',
      chartMemAvailable: '可用趋势',
      chartMemCached: '缓存趋势',
      chartMemSwap: 'swap 已用趋势',
      chartContainers: '运行中容器数趋势',
      chartDiskUsed: '已用趋势',
      disksUnavailable: '磁盘历史不可用：{reason}',
      diskTitle: '磁盘',
      diskMonitored: '已监控 {count} 个文件系统（按设备去重，一块物理盘一行）',
      diskNone: '这一拍没有读到任何文件系统（SYSTEM_METRICS_DISK_PATHS 没配或全部读不到）。',
      diskAvail: '可用 {value}',
      diskUnreadable: '读不到：{reason}',
      diskUnreadableNone: '本轮配的路径全部读到了（没有读不到的）。',
      // 口径边界（issue #650 明文）：没挂进 portal 的盘**不会自动出现**，界面不声称「宿主全部磁盘」。
      diskCaveat: '口径：只列被挂进 portal 的文件系统（宿主没挂载进来的盘不会出现），本面不声称「宿主全部磁盘」。',
      containersTitle: '容器',
      containersUnreadable: '容器数读不到（docker 不可达）——这是「读不到」，不是「0 台」。',
      containersStation: 'station 标注',
      containersFde: 'FDE（在跑 / 总数）',
      containersPausedStopped: '暂停 / 停止',
      driftLine: '对账：DB {db} 台 ↔ Docker {docker} 台',
      driftUnknown: '对账未给出（没读到 DB 侧的容器名，所以说不出一致不一致）。',
      driftOnlyDb: '只在 DB 里：{names}',
      driftOnlyDocker: '只在 Docker 里：{names}',
      sampledAt: '采样时刻：{at}',
      agoNow: '刚刚',
      agoSeconds: '{value} 秒前',
      agoMinutes: '{value} 分钟前',
      agoHours: '{value} 小时前',
      agoDays: '{value} 天前',
      timeFuture: '时间在未来：{value}（采样器与本机时钟不一致，不夹成「刚刚」）',
      timeUnparsable: '时间不可解析：{value}',
      bucketSeconds: '每个点 = {value} 秒',
      bucketMinutes: '每个点 = {value} 分钟',
      bucketHours: '每个点 = {value} 小时',
      droppedPoints: '历史里有 {count} 个点形状不认识，已丢弃',
      diskDropped: '磁盘里有 {count} 行形状不认识，已丢弃',
      caveat: '口径：本面是**宿主**读数（portal 容器内读 /proc 与 statfs，未 cgroup 化），生效区间 {range}；不是每台 FDE 容器自己的用量。',
    },
    // 能力调用计数（views/AdminSystemView.vue，#946 阶段 3d；契约 docs/api/portal.md §4.20 的 additive 字段）。
    // 硬口径：这是**平台侧执行面（hub）**的计数，**不含** FDE 容器内 stdio MCP 的调用——界面上必须写明，
    // 否则会被误读成全平台 MCP 调用量。分布为空说「暂无」，不渲染空白表格。
    metrics: {
      capabilitiesTitle: '能力调用（hub 代打）',
      callsLabel: 'hub 调用（成功 / 失败）',
      byErrorClassLabel: '按错误类分布',
      deniedLabel: '策略拒绝分布',
      empty: '暂无',
      scopeNote: '口径：这是平台侧执行面（hub）的计数，不含 FDE 容器内 stdio MCP 的调用；且是「当前这个 portal 进程」的进程内计数——多副本不聚合、重启归零。',
    },
    llm: {
      sectionTitle: 'LLM 供应商',
      emptyProviders: '暂无供应商，先在下方新增。',
      // 模型明细展开按钮：{count} 为模型数量
      modelsCount: '模型明细（{count}）',
      collapseModels: '收起模型',
      // issue #1187：列出上游 OpenAI 兼容 `/models` 的弹框文案。
      listUpstreamModels: '列出上游模型',
      upstreamModelsTitle: '{name} 的上游模型',
      upstreamModelsSearch: '搜索模型 id',
      upstreamModelsLoading: '正在从上游读取模型列表…',
      upstreamModelsEmpty: '没有匹配的模型',
      emptyModels: '该供应商下暂无模型',
      modelSearchPlaceholder: '搜索模型（调用名 / 展示名）',
      modelSearchEmpty: '没有匹配的模型',
      colCallName: '调用名（FDE 请求实际发的名字）',
      colDisplayName: '显示名',
      editCallNameHint: '数据面真名：FDE 请求里发的就是它，`fde_llm_bindings.*_model_name` 与虚拟 key 白名单存的都是它。改了会立刻同步到这些 FDE 的绑定与白名单（新旧名并存，在途请求不断）。',
      editDisplayNameHint: '只改管理台/选择器里的展示，不影响 FDE 请求里发的名字。',
      callNameRequired: '调用名不能为空：它是 FDE 请求实际发的名字。',
      duplicateCallName: '调用名重复',
      duplicateCallNameHint: '多个模型共用同一个调用名：网关按名字选 deployment，会在它们之间轮询，而模型列表里只列一个。',
      confirmCallNameTitle: '确认修改调用名',
      confirmCallNameBody: '把调用名从 {from} 改成 {to}：FDE 请求里实际发的名字会跟着变，正在跑的任务也会立刻改用新名。',
      confirmCallNameWarning: '旧名会从路由里消失（白名单保留旧名，所以不再伪装成 auth 错误），仍在发旧名的请求会失败。',
      confirmCallNameAction: '确认改名',
      colType: '类型',
      colContextWindow: '上下文窗口',
      colMaxTokens: '最大输出 tokens',
      // #1181：退役 max_output_tokens 后只剩一个输出上限字段 max_tokens。下面是推荐值与软提醒键（都不阻断保存）。
      maxTokensRecommended: '推荐值：{value}（= min(窗口/4, 65536)）',
      maxTokensFillRecommended: '填入推荐值',
      maxTokensFillNeedsWindow: '没填上下文窗口 ⇒ 算不出推荐值，先填窗口。',
      maxTokensWarnMissing: '未设置最大输出 tokens（引擎无法计算上下文预算，压缩将关闭）。',
      maxTokensWarnTruncate: '小于 8192，单次回复可能被截断。',
      maxTokensWarnOverBudget: '大于 65536，会挤占上下文折叠预算。',
      maxTokensWarnSmallWindow: '上下文窗口小于 128000（小窗口），请确认是否有意为之。',
      maxTokensWarnNoWindow: '设置了 max_tokens 但缺 context_window，无法校验 1/4 上限。',
      colPricing: '定价',
      inputCostLabel: 'Input 单价（USD / 1M tokens）',
      outputCostLabel: 'Output 单价（USD / 1M tokens）',
      pricingMissing: '未设定价',
      pricingIncomplete: '定价不全（缺 cache 单价）',
      cacheReadCostLabel: 'Cache read 单价（USD / 1M tokens）',
      cacheWriteCostLabel: 'Cache write 单价（USD / 1M tokens）',
      pricingHintAdd: 'input / output / cache read / cache write 四个单价齐全，该模型才可用；缺任一项（cache-only 也算）一律不可绑定。留空表示该项未设：LiteLLM 在有任何显式定价时对该模型不再查内置价目表，未设的 input/output 按 0 计、未设的 cache 项按 input 全价计费。cache write 按上游渠道的价目表填：Claude 5 分钟 TTL 常见 input × 1.25、1 小时 TTL 常见 input × 2；不单独收 cache write 的模型（如 OpenAI 官方 API、多数开源模型）填 0（0 是有效值）；部分聚合/中转渠道对 OpenAI 模型也收 1.25×，以渠道价目表为准。cache read 用该模型在渠道价目表里的缓存读取折扣。',
      pricingHintEdit: '留空保持现有值不变；填写后改为本模型显式定价。四个单价齐全模型才可用，缺任一项不可用。勾选清空会一次清空四个单价。',
      pricingFromCostMap: '当前定价来自 LiteLLM 内置价目表（未显式设定）。',
      pricingClear: '清空定价（改为未设定价）',
      upstreamModelId: '上游模型 ID',
      colStatus: '状态',
      addModel: '＋ 新增模型',
      addModelTitle: '新增模型',
      providerName: '供应商名',
      addProvider: '＋ 新增供应商',
      addProviderTitle: '新增供应商',
      editProviderTitle: '编辑供应商 {name}',
      providerApiKeyLabel: '上游 API Key',
      providerApiKeyAddHint: '选填；mock 模型可留空，真实上游请填写 API key。',
      providerApiKeyEditHint: '留空保持原值不变；出于安全考虑不会回显已保存的 key。',
      editModelTitle: '编辑模型 {model}',
      editContextWindowHint: '留空保持现有值；当前 API 不支持清空该值。',
      editMaxTokensHint: '留空保持现有值不变。',
      editUpstreamModelHint: '填写 LiteLLM 使用的完整模型 ID（例如 openai/gpt-4o）；留空保持原值不变。',
      confirmDeleteProvider: '确认删除供应商 {name}？其下模型将一并删除。',
      confirmDeleteModel: '确认删除模型 {model}？',
      // per-user LLM 配置 pane（UserLlmPane.vue）
      loadingPane: '加载 LLM 配置…',
      activeRunWarn: '⚠️ 有活跃 run：更换供应商或 API key 会被服务端拒绝（影响进行中的 run）；纯模型变更不受影响。',
      providerLabel: '供应商',
      virtualKeyLabel: '当前虚拟 key：',
      mainModelLabel: '主模型',
      mainModelCapabilities: 'text / vision · tool_calling',
      embeddingLabel: 'Embedding（可空）',
      visionLabel: 'Vision（可空）',
      notConfigured: '（不配置）',
      save: '保存 LLM 配置',
      saved: '已保存：主模型 {model}',
      provision: 'provision 容器',
      provisionDone: 'provision 完成：{container}（{network} {subnet}）',
      // 409 active_run_conflict：前缀译，其后拼服务端原因（不译）
      conflictPrefix: '已拒绝（409）：',
      forceSave: '确认无影响，强制保存',
      budgetTitle: '额度（USD / 周期）',
      budgetLabel: '额度（USD）',
      budgetPlaceholder: '留空 = 不限',
      budgetPeriodLabel: '周期',
      budgetPeriodMonthly: '每月',
      budgetPeriodDaily: '每日',
      budgetPeriodUnset: '未设置',
      budgetPeriodDefaultHint: '未设置时保存按「每月」下发',
      budgetSave: '保存额度',
      budgetSaved: '额度已保存',
      budgetSpendPeriod: '本周期已用',
      budgetSpendLifetime: '累计已用（未设额度）',
      budgetRemaining: '剩余',
      budgetResetAt: '下次重置',
      budgetUnlimited: '不限',
      usageTitle: '近 30 天用量',
      usageBucketNote: '按 UTC 日分桶，与额度周期无关',
      usageDate: '日期',
      usageSpend: '花费 (USD)',
      usageTokens: 'Token 合计',
      usageEmpty: '暂无用量数据',
      unpricedWarning: '所选模型里有未定价或定价不全（缺 cache 单价）的模型：其用量按 0 或按 input 全价误计，额度可能不生效；这类模型下次保存配置/改绑会被拒。',
      budgetLoadFailed: '无法读取额度（网关错误）',
      usageLoadFailed: '无法读取用量（网关错误）',
    },
    // FDE 用户区（AdminView #fdeSection）
    fde: {
    mailOtpSection: '邮件验证码',
    // issue #1214 片 2b：三种方式（密码认证 / 验证码认证 / TOTP 认证）**并列多选**，口径从「二选一」
    // 改成**合取**——勾选的每一项都必须通过。旧的「作为 TOTP 的替代方式」与审计口径 `email_code_alt`
    // 已随合取模型退场（不再有「较弱的那一条」）。
    mailOtpHint: '为该用户启用邮箱验证码。这是按用户的开关，与密码认证、TOTP 认证并列：勾选的每一项都必须通过。邮件通道（SMTP）只决定「能不能发信」。',
    mailOtpEnabledLabel: '登录时要求邮箱验证码',
    mailOtpEnabledHint: '未勾选时登录流程不要求邮箱验证码；勾选后这一项必须通过。',
    // 已绑 TOTP 的账号：合取模型下两项都要过（不再二选一），标签与说明跟着分叉。
    mailOtpEnabledLabelAlt: '验证码认证（与 TOTP 同时勾选时两项都要通过）',
    mailOtpAltHint: '该账号已绑定 TOTP。同时勾选验证码认证与 TOTP 认证时，登录必须两项都通过，不再是二选一。',
    mailOtpCurrentEmail: '验证码将发到：{email}',
    mailOtpNeedsEmail: '该用户还没有邮箱 —— 请先在「基本资料」里填写，否则无法启用。',
    // 工单 feat-261110-03：「二次验证」改成勾选框 + 勾上才展开；#1214 片 2b 改成「登录认证方式」三勾选。
    // 这一句是「**只勾了密码认证**、没有任何可用第二因素」时的红字（**允许保存**）。
    // 「可用」拄后端同口径：TOTP 要已绑密钥且勾上、邮箱码要有邮箱且勾上。
    mailOtpSwitchWarning: '该账号只勾选了密码认证：登录时只用口令，没有第二因素。',
    // 勾选框行上的短标签（长句说明仍在折叠块里的 mailOtpEnabled* / mailOtpAlt 那几条）。
    mailOtpCheckboxLabel: '验证码认证',
    totpLoginEnabledLabel: 'TOTP 认证',
    totpEnrolledState: '已绑定',
    totpNotEnrolled: '未绑定',
    // issue #1214 片 2b：勾选框行顶上的固定口径句（AND，不随账号状态分叉）。
    loginMethodsAndNote: '勾选的每一项都必须通过。',
    // 有效因素集合为空（密码认证未勾 + 没有可用第二因素）⇒ 与后端 `updateUser` 同口径：不许保存。
    loginMethodsNoUsableFactor: '该账号没有任何可用的登录认证方式：密码认证未勾选，且没有可用的第二因素（已绑定并勾选的 TOTP 认证，或已有邮箱并勾选的验证码认证）。',
    // 密码认证（新，迁移 0063）：合取模型下三个勾选之一。
    passwordLoginSection: '密码认证',
    passwordLoginHint: '登录时必须输入口令；取消勾选后该账号走免口令路径，其余被勾选的方式仍须全过。',
    passwordLoginEnabledLabel: '密码认证',
    saveMfaSettings: '保存登录认证方式',
    mfaSettingsSaved: '登录认证方式已保存。',
    // 2026-11-09（#472 片 A）：per-user「文件上传」开关（迁移 0029 / docs/api/portal.md）。
    // 开关只决定「能不能传」，服务端 403 才是闸；界面把三态说清（开启 / 关闭 / 未知）。
    fileUploadSection: '文件上传',
    fileUploadHint: '允许该用户从工作台往自己的工位目录上传文件。这是按用户的开关，与 TOTP / 邮件验证码同一口径：新建账号一律关闭，需管理员在这里显式打开。',
    fileUploadEnabledLabel: '允许上传文件',
    fileUploadEnabledHint: '关闭时上传会被服务端拒（403），工作台上也不会出现上传入口。停用后重新开户的账号会被清零，需重新打开。',
    fileUploadUnknown: '未知（该账号的开关未能读取，刷新后重试）—— 未知不等于已关闭，所以保存暂时禁用。',
    fileUploadSaved: '文件上传设置已保存。',
    saveFileUpload: '保存文件上传设置',
    // issue #1163（Milestone A）：按用户「外网访问」开关（迁移 0060，默认 true = 今天的现状）。
    internetAccessSection: '外网访问',
    internetAccessHint: '控制该用户的工作台能不能访问外网。勾上 = 允许访问外网；取消 = 只允许内网。默认允许，与今天的行为一致；关闭后由平台宿主防火墙按该用户 FDE 子网执行（需宿主已安装 station-firewall 单元）。',
    internetAccessEnabledLabel: '允许访问外网',
    internetAccessEnabledHint: '关闭后该用户只允许访问内网（由平台宿主防火墙按该用户的 FDE 子网生效，需宿主已安装 station-firewall 单元）。停用后重新开户会回到默认值「允许」，权限不跨任期继承。',
    internetAccessSaved: '外网访问设置已保存。',
    saveInternetAccess: '保存外网访问设置',
      sectionTitle: 'FDE 用户',
      emptyUsers: '暂无用户。',
      noFdeName: '无 fde_name',
      noFdeNameHint: '该用户未配置 fde_name，无需 LLM 配置。',
      searchPlaceholder: '搜索登录名、显示名或 FDE 名称',
      searchEmpty: '没有匹配的用户。',
      // issue #1213：服务端分页的 key-usage 截断提示（页码条本身在 common.pagination* 里）。
      keyUsageTruncated: '用量数据不完整：网关的密钥未全部取回，部分用户的「周期 / 用量」显示为「—」。以下数据仅供参照。',
      loadingUsers: '正在加载用户',
      // issue #648：FDE 名漂移（`users.fde_name` 被改名后 5 张表还钉旧名）的标红与展开原因文案。
      fdeNameDriftTitle: 'FDE 名已漂移（有表还钉在旧名上），点击查看原因',
      fdeNameDriftReasons: 'FDE 名漂移原因',
      fdeNameDriftRow: '{table}：期望 {expected}，实际 {actual}',
      createUser: '＋ 创建用户',
      colLogin: '登录名',
      colDisplayName: '显示名',
      colRole: '角色',
      colFde: 'FDE',
      colMfa: 'MFA',
      colStatus: '状态',
      colOnboarding: '开户状态',
      // issue #817：这一列的语义从「开户 / 下线」两件事收成一件事：这人的工位还在不在。
      // ⚠ 只改文案、不改键名（换键要连带动调用点与按下标断言的 spec）。
      colLifecycle: '工位',
      // issue #817 步 1：工位列四态。`onboarding.done`（「已就绪」）在**编辑面板**里照用；
      // 表格里要的是两字的「就绪」（列窄，且它是默认态不值得三个字的强调），所以另开一键：
      // 两套并存但各管各的落点，不拿一个词去坑两个位置。
      seatReady: '就绪',
      seatOffline: '已下线',
      workspaceRetained: 'workspace 保留中',
      seatHover: '工位 {name}',
      colPeriodUsage: '周期 / 用量',
      colDefaultLanguage: '默认语言',
      defaultLanguageLabel: '默认语言',
      defaultLanguageHint: '必选。它同时决定界面语言与 agent 的回复语言；选定后登录或换设备自动沿用。',
      localeFollowBrowser: '跟随浏览器（已取消）',
      localeZh: '简体中文',
      localeEn: 'English',
      usagePeriodDay: '日',
      usagePeriodMonth: '月',
      usagePeriodUnknown: '?',
      usagePeriodFullDay: '本日',
      usagePeriodFullMonth: '本月',
      usageLifetimeShort: '累',
      usageTooltipUnknown: '没有可用的网关读数（无 active key，或网关不可达）',
      usageTooltipLifetime: '未设额度：{spend} 是建 key 以来累计，不随周期清零',
      usageTooltipUsed: '{period}已用 {spend}',
      usageTooltipUsedUnknown: '已用 {spend}（周期未知：key 上的重置周期不在白名单里）',
      usageTooltipBudget: '额度 {budget}',
      usageTooltipReset: '下次重置 {reset}',
      colActions: '操作',
      roleFde: 'FDE',
      roleAdmin: '管理员',
      statusActive: '活跃',
      statusDisabled: '停用',
      statusAwaitingCredential: '等待凭据',
      retryOnboarding: '重试',
      onboardingRetryQueued: '开户任务已重新排队。',
      userReactivated: '已重新激活既有 FDE 账号；历史与审计记录已保留，开户任务已重新排队。',
      llmBindingFailed: 'LLM 绑定失败',
      offboardingQueued: '已开始下线；账号立即停用，资源正在清理。',
      retryOffboarding: '重试下线',
      offboardingRetryQueued: '下线任务已重新排队。',
      offboardingTitle: '下线状态',
      workspacePurgeAfter: 'workspace 计划于 {date} 清理',
      onboarding: {
        pending: '开户中',
        running: '开户中',
        awaiting_credential: '待凭据',
        done: '已就绪',
        failed: '失败',
      },
      offboarding: {
        pending: '下线中',
        running: '下线中',
        done: '已下线；workspace 保留中',
        failed: '下线失败',
      },
      offboardingSteps: {
        'disable-user': '停用账号并停止 run',
        'stop-container': '停止 FDE 容器',
        'revoke-runner-token': '吊销 runner token',
        'revoke-llm-key': '吊销 LLM key',
        'delete-git-credential': '删除 Git 凭据',
        'revoke-git-account-access': '吊销上游 Git 账号访问',
        'release-network-routes': '释放网络与路由',
        'schedule-workspace-purge': '安排清除 workspace',
      },
      mfaEnabled: '已启用',
      mfaDisabled: '未启用',
      editAction: '编辑',
      enableUser: '启用',
      disableUser: '停用',
      editUserTitle: '编辑用户资料',
      editTabProfile: '资料',
      editTabSecurity: '安全',
      // feat-261110-02：TOTP 与邮件验证码从「安全」里搬出来单独一档。
      editTabMfa: '登录认证方式',
      editTabLlm: 'LLM 与仓库',
      editTabPorts: '预览端口',
      editTabDanger: '危险操作',
      basicProfileSection: '基本资料',
      llmSection: 'LLM 绑定',
      dangerSection: '危险操作',
      totpSection: 'TOTP 设置',
      totpSectionHint: '管理该用户的 TOTP 注册状态；重新注册会立即使旧密钥失效。',
      // issue #497（迁移 0031）：「最后活动」= 最近一次用户输入，与「最近登录」是两个维度。
      // ⚠ 旧键 `lastLogin`（'最近登录'）已删：第 8 格换了语义之后它**零引用**（现验
      //   `grep -rn "fde\.lastLogin'" portal/frontend/src` 只剩 spec 里的反向断言），
      //   留着会让后来人以为那一格还是登录列。**只删这一个键**：下面 `neverLoggedIn` 仍在用
      //   （副行「登录于 …」与清退日期两格都读它）——相邻两键一起删是本单实际踩过一次的坑。
      neverLoggedIn: '从未登录',
      // ⚠ 措辞红线：「从未活动」/「从未登录」两个词必须分开，且都不许写成「今天」或留空
      //（空值渲染成「今天」= 没数据却做出承诺）。副行的「登录于 …」在从未登录时整行不渲染。
      lastActivity: '最后活动',
      neverActive: '从未活动',
      loginAt: '登录于 {time}',
      updateProfile: '保存资料',
      profileUpdated: '资料已更新。',
      statusUpdated: '用户状态已更新。',
      resetPasswordTitle: '重置用户密码',
      resetPasswordHint: '重置后，用户需要使用新密码重新登录。',
      newPassword: '新密码',
      submitPasswordReset: '确认重置密码',
      passwordResetDone: '密码已重置，用户需要重新登录。',
      resetTotpHint: '此操作会清除用户当前的 TOTP 绑定并撤销其登录会话。',
      confirmTotpReset: '确认重置 TOTP',
      totpResetDone: 'TOTP 已重置，用户需要重新登录。',
      enrollTotp: '绑定 TOTP',
      reenrollTotp: '重绑 TOTP（旧码作废）',
      enrollTotpHint: '将为该账号生成新的 TOTP 密钥并撤销其全部登录会话。新密钥仅本次显示。',
      reenrollTotpHint: '旧密钥将立即作废，用户的全部登录会话将被撤销；新密钥仅本次显示。',
      totpEnrollDone: 'TOTP 已绑定/重绑，用户需要重新登录。',
      deleteUser: '停用用户',
      deleteUserTitle: '停用用户并下线',
      deleteUserHint: '账号将立即停用并开始 FDE 下线；用户记录永久保留，workspace 默认不会自动清理。请输入登录名 {login} 以确认。',
      deleteLoginLabel: '输入登录名确认',
      deleteLoginPlaceholder: '输入登录名',
      confirmDeleteUser: '停用账号并开始下线',
      randomPassword: '随机生成',
      copyFailed: '复制失败：',
      createPasswordPlaceholder: '输入密码或随机生成',
      totpSaved: '我已保存',
      copiedFeedback: '已复制到剪贴板。',
      addUserTitle: '新增 FDE 用户',
      loginLabel: '登录名',
      loginCharsetHint: "只能包含英文字母、数字与 . _ - {'@'} +，且以字母或数字开头（登录名可以是邮箱）",
      displayNameLabel: '显示名',
      passwordLabel: '口令',
      fdeNameLabel: 'fde_name',
      emailLabel: '邮箱',
      gitHostLabel: 'Git host',
      selectGitHost: '选择 Git host',
      noOnboardableGitHosts: '没有可用的 Git host，请先添加并启用非 Azure host。',
      loadingGitHosts: '正在加载 Git host 选项…',
      gitHostsLoadError: '无法加载 Git host 选项。{error}',
      retryGitHosts: '重试加载 Git host 选项',
      llmModelSection: 'LLM 模型（必选）',
      llmCatalogError: '无法加载 LiteLLM 模型目录。请先启用或修复可选 LiteLLM profile 后再创建用户。{error}',
      retryLlmCatalog: '重试加载目录',
      loadingLlmCatalog: '正在加载 LiteLLM 模型目录…',
      noOnboardableLlmModels: '没有可用的启用中、支持 tool-calling 的文本模型。请在 LLM 管理中添加或启用模型。',
      llmProviderLabel: '供应商',
      selectLlmProvider: '选择供应商',
      llmMainModelLabel: '主模型（必选）',
      selectLlmMainModel: '选择主模型',
      llmEmbeddingModelLabel: 'Embedding 模型（可选）',
      llmVisionModelLabel: 'Vision 模型（可选）',
      llmModelNotConfigured: '（不配置）',
      totpEnabledOpt: '启用 TOTP',
      totpEnabledHint: '默认不启用；启用后需用认证器 App 扫码绑定。',
      addUser: '创建用户',
      totpTitle: '用户已创建 · TOTP 设置',
      totpReactivatedTitle: '用户已重新激活 · TOTP 设置',
      totpEnrollTitle: 'TOTP 已绑定 · 一次性密钥',
      qrAlt: 'TOTP 认证器二维码',
      // 一次性 TOTP 盒：{login} 与 {onlyOnce} 由模板插槽加粗（见 AdminView 模板）
      totpCreated: '用户 {login} 已创建。请用认证器 App 录入以下 otpauth URI 或种子（{onlyOnce}）：',
      totpReactivated: '用户 {login} 已重新激活，旧 TOTP 已替换。请用认证器 App 录入以下 otpauth URI 或种子（{onlyOnce}）：',
      totpEnrolled: '用户 {login} 的 TOTP 已绑定或重绑。请录入以下新密钥（{onlyOnce}；旧密钥已作废）：',
      totpOnlyOnce: '仅此一次显示',
      otpauthUri: 'otpauth URI：',
      totpSecret: 'TOTP 种子：',
      nextStep: '请妥善保存并安全地分享 TOTP 信息。确认已保存密钥后关闭此提示。',
    },
    repos: {
      title: '仓库管理',
      empty: '暂无 Git host，先添加一个。',
      add: '＋ 新增 Git host',
      addTitle: '新增 Git host',
      editTitle: '编辑 Git host',
      name: '名称',
      provider: '提供方',
      baseUrl: 'Base URL',
      adminKey: '平台 admin key（可选）',
      adminKeyPlaceholder: 'Gitea / GitLab 管理员凭据',
      adminKeyKeep: '留空保持不变',
      adminKeyConfigured: '已配置 key：{key}',
      clearAdminKey: '清除已配置 key（改为需凭据）',
      modeAuto: '模式由提供方与 admin key 自动判定；GitHub 和未配置管理员 key 的 host 需逐 FDE 提供凭据。',
      githubHint: 'GitHub 无法由平台代铸：请勿配置 admin key，该 host 的模式恒为「需凭据」。每个 FDE 需在 portal 投放自己的 PAT（gh CLI 读取容器内 ~/.config/gh/hosts.yml）。',
      modeMinted: '代铸',
      modeCredential: '需凭据',
      confirmDelete: '确认删除 Git host「{name}」？已分配给 FDE 的 host 不能删除。',
      selectHost: 'Git host',
      noHost: '不配置 Git host',
      credentialTitle: '录入 FDE 的 Git 凭据',
      credentialHint: '此 host 需要 FDE 本人的凭据；token 只写入该 FDE 的凭据文件，不保存到数据库。',
      credentialUsername: 'Git 用户名',
      credentialToken: 'Personal access token',
      saveCredential: '保存凭据',
      credentialSaved: '凭据已保存，FDE 账号已启用。',
      credentialGitHostsLoading: '正在加载 Git host 选项…',
      credentialGitHostsError: '无法加载 Git host 选项：{error}',
      credentialGitHostMissing: '找不到该用户绑定的 Git host（选项为空或已删除），无法显示凭据表单。',
      retryGitHosts: '重试',
    },
    // issue #1237 切片 4：MCP 平台管理页（views/AdminMcpView.vue；设计 docs/design/mcp-platform.md §6，
    // 契约 docs/api/portal.md §4.26）。凭据只写不读、启用闸 409 要说人话、历史占用是逻辑数据大小。
    mcp: {
      title: 'MCP 平台',
      intro: '登记远端 MCP 服务器、按角色授权、查看调用历史。凭据值只写不读；未通过启用闸的服务器不会被任何会话调用。',
      tabsAria: 'MCP 平台子页',
      tab: { servers: '服务器', grants: '授权矩阵', history: '调用历史' },
      listSeparator: '、',
      createTitle: '新建服务器',
      editTitle: '编辑服务器',
      reload: '重新加载',
      loading: '加载中…',
      empty: '还没有登记任何 MCP 服务器。',
      colMark: 'mark',
      colName: '名称',
      colDescription: '描述',
      colUrl: 'URL',
      colEnabled: '启用',
      colToolCount: '工具数',
      colGrantedRoles: '已授权角色',
      colLastCheck: '最近连通',
      colHistoryBytes: '历史占用',
      colActions: '操作',
      colTime: '时间',
      colServer: '服务器',
      colRole: '角色',
      colUser: '用户',
      colKind: '类型',
      colTool: '工具',
      colOutcome: '结果',
      colDuration: '耗时(ms)',
      colBytes: '字节',
      enabled: '已启用',
      disabled: '已停用',
      detail: '详情',
      edit: '编辑',
      enable: '启用',
      disable: '停用',
      test: '测试连通性',
      refresh: '刷新工具',
      del: '删除',
      confirmDelete: '确认删除',
      confirmDeleteHint: '确认删除服务器「{mark}」？凭据与授权会一并删除，调用历史保留。',
      cancel: '取消',
      save: '保存',
      close: '关闭',
      yes: '是',
      no: '否',
      formMark: 'mark（唯一；小写字母/数字/下划线/连字符）',
      formName: '名称',
      formDescription: '描述',
      formUrl: 'URL（只支持 http/https）',
      formProtocol: '协议版本',
      formTimeout: '超时（毫秒，1000..300000）',
      formCredentials: '凭据声明',
      formHeaders: '请求头',
      addHeader: '加一行',
      headersTitle: '请求头',
      headerKey: 'Header 名',
      headerValue: '值',
      headerValueKeep: '留空不修改',
      headerSensitive: '敏感（不回显）',
      headerHint: '以 HTTP 请求头发给上游；敏感值保存后不再回显，留空表示保持原值。',
      addSlot: '加一行',
      removeSlot: '删',
      slotValueLabel: '凭据值（只写）',
      slotValueKeep: '留空表示不修改',
      lastCheckOk: '{when} 通过',
      lastCheckFail: '{when} 失败（{code}）',
      lastCheckNever: '从未测试',
      testResultOk: '测试通过：延迟 {latencyMs} ms，工具 {toolCount} 个',
      testResultFail: '测试失败：{errorCode}',
      refreshResultOk: '工具已刷新：{count} 个',
      refreshResultFail: '刷新失败：{errorCode}',
      detailTitle: '服务器详情',
      headersEmpty: '这台服务器还没有配置请求头。',
      toolsTitle: '工具清单',
      toolsEmpty: '还没有缓存到工具：点「刷新工具」拉一次 tools/list。',
      toolsCacheAt: '工具缓存时间',
      gateReady: '启用闸已满足：连通性已通过、工具清单非空。',
      gateTitle: '还不能启用，先做这些：',
      gateActionHint: '补齐之后可以再点一次「启用」；停用随时可用。',
      gateReason: {
        not_tested: '还没做过连通性测试（点「测试连通性」）',
        tools_not_refreshed: '工具清单还是空的（点「刷新工具」）',
      },
      serverHistoryTitle: '这台服务器的调用历史',
      serverHistoryEmpty: '这台服务器还没有调用记录。',
      clearServerLogs: '清理这台服务器的历史',
      logicalSizeNote: '逻辑数据大小（不等于磁盘占用）',
      clearedCount: '已清理 {count} 条',
      grantsHint: '授予整台服务器的全部工具（现在和未来）；默认全关，管理员角色也不例外。',
      grantsEmpty: '还没有角色或 MCP 服务器，先到对应的页面建一个。',
      grantsRoleCol: '角色 \\ 服务器',
      grantsServerDisabled: '已停用：可授权，但不可调用',
      grantsAdminBadge: '管理员',
      grantCellAria: '角色 {role} 的服务器 {server} 授权',
      filterServer: '服务器',
      filterRole: '角色',
      filterUser: '用户',
      filterUserPlaceholder: '用户 uuid',
      filterAll: '全部',
      filterApply: '查询',
      occupancyTitle: '历史占用：',
      clearAllLogs: '清空全部历史',
      clearAllConfirm: '确认清空全部服务器的调用历史？',
      clearServerConfirm: '确认清理这台服务器的调用历史？',
      clear: '清理',
      logsEmpty: '没有符合条件的调用记录。',
      loadMore: '加载更多',
      logEmptyCell: '—',
      logKind: { call: '调用', tools_list: '工具清单', test: '连通性测试' },
      logOutcome: { ok: '成功', error: '失败' },
      logDetailTitle: '调用历史详情',
      logDetailRequest: '请求原文',
      logDetailResponse: '响应原文',
      logDetailNone: '这条记录没有保存原文。',
      logDetailToggle: '展开/收起原文',
      errors: {
        markTaken: 'mark 已被占用，换一个再试。',
        notReady: '还不能启用：{reasons}',
        notReadyGeneric: '还不能启用：服务器尚未满足启用条件（凭据 / 连通性测试 / 工具清单）。',
      },
    },
    // issue #1237 切片 4：角色管理页（views/AdminRolesView.vue；设计 §6.4）。
    roles: {
      title: '角色管理',
      intro: '角色决定「是不是管理员」（is_admin）与 MCP 授权。一人一个角色；指派在用户管理页改。',
      createTitle: '新建角色',
      editTitle: '编辑角色',
      reload: '重新加载',
      loading: '加载中…',
      empty: '还没有任何角色。',
      colName: '角色名',
      colDisplayName: '显示名',
      colDescription: '描述',
      colIsAdmin: '管理员',
      colUserCount: '用户数',
      colGrantCount: 'MCP 授权数',
      colActions: '操作',
      isAdminYes: '是',
      isAdminNo: '否',
      edit: '编辑',
      del: '删除',
      save: '保存',
      cancel: '取消',
      confirmDelete: '确认删除',
      confirmDeleteHint: '确认删除角色「{name}」？仍有用户属于它时会被拒绝。',
      hintOneRole: '一人一角色：把用户指到某个角色请在「用户管理」页改；本页只管角色本身。',
      formName: '角色名（唯一）',
      formDisplayName: '显示名',
      formDescription: '描述',
      formIsAdmin: '这是管理员角色',
      formIsAdminHint: 'is_admin 是「管理员」的唯一真相；关掉最后一个管理员角色会被拒绝。',
      errors: {
        nameConflict: '角色名已被占用，换一个再试。',
        roleInUse: '仍有 {count} 个用户属于这个角色，先到「用户管理」把这些用户改到别的角色再删。',
        lastAdmin: '删掉或降级这个角色会让系统没有活跃管理员，不能这么做；先给别的角色开管理员或调整用户角色。',
      },
    },
  },
  // #986 片 B：审计动作名。labelKey 由后端 registry（portal/shared/audit-actions.js）给出，
  // 形如 `audit.action.<namespace>.<name>`（点号是 vue-i18n 的嵌套分隔符）。动作名是契约
  // （docs/design/admin-audit.md §3）：逐条对应 AUDIT_ACTIONS，一条不漏；两语言键集必须对齐。
  audit: {
    action: {
      admin: {
        git_host_created: '创建 Git 主机',
        git_host_updated: '更新 Git 主机',
        git_host_deleted: '删除 Git 主机',
        macro_template_created: '创建宏模板',
        macro_template_updated: '更新宏模板',
        macro_template_deleted: '删除宏模板',
        llm_provider_created: '创建 LLM 供应商',
        llm_provider_updated: '更新 LLM 供应商',
        llm_provider_deleted: '删除 LLM 供应商',
        llm_model_created: '创建 LLM 模型',
        llm_model_updated: '更新 LLM 模型',
        llm_model_deleted: '删除 LLM 模型',
        llm_model_blocked: '封禁 LLM 模型',
        llm_model_unblocked: '解封 LLM 模型',
        llm_budget_updated: '更新 LLM 预算',
        audit_exported: '导出审计日志',
        // issue #1237 切片 2 / 切片 4：MCP 平台配置面与凭据面的动作名
        // （portal/shared/audit-actions.js 的 labelKey 逐条对应）。
        mcp_server_created: '创建 MCP 服务器',
        mcp_server_updated: '更新 MCP 服务器',
        mcp_server_deleted: '删除 MCP 服务器',
        mcp_server_enabled: '启用 MCP 服务器',
        mcp_server_disabled: '停用 MCP 服务器',
        mcp_server_tested: '测试 MCP 服务器连通性',
        mcp_tools_refreshed: '刷新 MCP 工具清单',
        mcp_credential_set: '设置 MCP 凭据',
        mcp_credential_cleared: '清除 MCP 凭据',
        mcp_grant_updated: '更新 MCP 授权',
        mcp_logs_cleared: '清理 MCP 调用历史',
      },
      mcp_policy_denied: 'MCP 策略拒绝调用',
      // PR #1387 评审必修2：#1244 切片 6 主管只读副本（projects_ro）的动作名，与
      // portal/shared/audit-actions.js 的 labelKey 逐条对应（两语言键集对齐，见 localeParity）。
      projects_ro: {
        revoke: '撤销下级只读访问',
      },
      auth: {
        login_failed: '登录失败',
      },
    },
  },
  // 运行时错误/兜底提示（api.ts + workbench store + 目录树）
  errors: {
    requestFailed: '请求失败（HTTP {status}）',
    sessionLoadFailed: '会话加载失败，可刷新重试',
    // issue #281：工作台初始化（GET /api/dirs 那一站）失败的**可见**文案。此前 onMounted 里的 await
    // 没人 catch ⇒ 失败只在控制台，界面停在「选择或新建会话」空态，用户以为服务没起。
    workspaceLoadFailed: '工作台初始化失败：{message}（可刷新重试；持续失败请联系管理员）',
    createSessionFailed: '建会话失败：{message}',
    noApplicationSelected: '未选择应用：请先到书架选择或扫描创建应用。',
    stopFailed: '停止失败：{message}',
    sendFailed: '发送失败：{message}',
    // issue #41：LLM 未绑定预检 409 → 友好指引（fde 角色可能无 /admin 权限 → 措辞兜底「联系管理员」）
    sendFailedLlmNotConfigured: '发送失败：该 FDE 未配置 LLM 上游，请到管理台 /admin 配置（无权限请联系管理员）',
    // 拼在 sendFailed 之后的可选后缀（zh 全角括号、en 前置空格 + 半角括号）
    sendFailedLlmModelNotFound: '发送失败：本 FDE 绑定的模型在 LLM 网关里已不存在（槽位 {slot}，模型 {model}）：请到管理台 /admin 重新选择模型后再发一次（无权限请联系管理员）',
    runInProgress: '（已有进行中任务）',
    treeLoadFailed: '文件树加载失败：{message}',
    // issue #107：侧栏内联重命名——空串本地拦截 / 提交失败回退旧标题时的轻提示
    renameEmpty: '会话名称不能为空',
    renameFailed: '重命名失败：{message}',
    // issue #114：AI 改名失败（message 为服务端文案：409 未配置 LLM / 502 上游失败）
    aiRenameFailed: 'AI 改名失败：{message}',
    // issue #488：隐藏会话失败。409 `run_in_progress` 沿用后端既有拒绝（**D5：不改契约、不加错误码**），
    // 界面只负责给母语提示 + **点名出路**（先停止再隐藏）；其它失败把服务端 message 拼在本地化前缀后
    //（服务端透传的 error.message 不译，沿用 stores/admin.ts 既有口径）。
    hideFailed: '隐藏失败：{message}',
    hideRunInProgress: '这个会话还有任务在跑，先停止再隐藏。',
    // issue #449：邮箱验证码这条链路的错误码文案（码 → 可行动文案，映射见 stores/auth.ts 的
    // EMAIL_LOGIN_ERROR_KEYS）。只写「下一步做什么」；不承诺「重试必成功」，也不写强度口径。
    emailCodeInvalid: '验证码不对或已失效：可以点「重发验证码」换一枚，或返回上一步重新登录。',
    emailSendFailed: '验证码邮件这次没发出去：点「重新发送」再试一次，不用重新输入口令。',
    pendingExpired: '这次登录等待已过期：请重新输入登录名与口令。',
    // feat-261211-05（issue #1034）：`401 password_reset_code_invalid`（映射见 stores/passwordReset.ts）。
    // 口径与 emailCodeInvalid 一致：只说下一步做什么，不承诺重试必然成功。
    passwordResetCodeInvalid: '验证码不对或已失效：请返回上一步重新发送一枚，或重新填写登录名再来一次。',
  },
  gitLight: {
    loading: '检查中…',
    partialBadge: '未查完',
    panelAria: '收工灯详情',
    noRepos: '这个应用里没找到 git 仓库。',
    label: { red: '未落地', yellow: '未推送', green: '已收工', grey: '未检查' },
    reason: {
      uncommitted: '有改动还没提交',
      untracked: '有文件还没纳入 git（未跟踪）',
      no_commits: '目录里有内容，但一次提交都没有',
      unpushed_or_diverged: '提交还没推送（或与远端分叉）',
      no_remote: '还没配远端，提交只存在这台机器上',
      no_upstream: '当前分支没有对应的远端跟踪分支',
      never_fetched: '有远端但从没 fetch 过，无法确认是否已推送',
      detached: '游离 HEAD（不在任何分支上）',
      synced: '已提交，且与你已知的远端一致',
      no_repo: '这个应用还不是 git 仓库（工作没有任何保护）',
      covered_by_outer_repo: '没找到独立仓库（外层另有仓库时以工作树为准）',
      empty: '目录是空的',
      unchecked_partial: '还没检查完',
      unchecked_failed: '有仓库没判完',
      busy: '有仓库正忙（git 索引被占用）',
      unreadable: '有仓库读不动',
      git_unavailable: '服务端没有 git，判不了未提交与未跟踪',
      shell: '应用根目录只是外壳，真正的仓库在它里面',
      container_unavailable: '采集 git 状态的容器当前不可用。',
      no_snapshot: '还没有为这个应用采集到 git 快照。',
      stale: '快照太旧或时间戳无效，这不是当前的结论。',
      unknown: '还没推送，或没有可比对的上游（判不了是否与远端一致）',
      unrecognized: '说不清（服务端给了不认识的状态）',
      noData: '还没有当前结论（检查没成功）',
    },
    tip: {
      partial: '这是没检查完的结果：未检查的部分按未知处理，不得当成已收工。',
      partialWithRed: '这个红是亲眼看见的（看到的确实没落地）；本次检查没走完（目录太多、或某个仓库没判完），可能还有没被点到名的。',
      truncatedRepos: '仓库太多，另有 {count} 个目录没检查。',
      gitUnavailable: '服务端没有 git，未提交与未跟踪判不了。',
      greenHonest: '绿只表示与你已知的远端一致；同事推过而你还没 fetch 到的东西，这里看不见。',
      error: '本次检查失败（HTTP {status} / {code}），没有可显示的当前结果（不当作已收工）。',
      checkedAgo: '检查于 {ago} 前。',
    },
    row: {
      shellNote: '外壳：真正的仓库在它里面。',
      counts: '{tracked} 处改动 / {untracked} 个未跟踪文件。',
      truncated: '改动条目过多，只数了前 50 条。',
    },
    action: {
      finish: '让 AI 收尾',
      ask: '问 AI',
      refresh: '重新检查',
      finishHint: '只是把话填进输入框，不替你发送（发送就是一次运行）。',
    },
    prefill: {
      thisDir: '这个应用',
      moreSuffix: '（另有 {count} 个未列出）',
      finish: '【收工】请把这些仓库的改动收进 git：{repos}{more}。要求：未跟踪的文件也一并 git add（别漏）；一个应用里有多个仓库就逐个仓库分别提交（父目录的仓库不包含子目录的仓库）；有远端就 push，没远端或没配 upstream 的先问我，别替我猜远端。',
      ask: '【收工检查】这个应用的收工灯报「{state}：{reason}」（应用 {cwd}）。请逐个仓库讲清楚：哪些工作还没被 git 保护、后果是什么、收工要一步步做什么（提交 / 推送 / 配远端）。',
    },
  },
  // issue #528（事件平台 W5）用户面文案。键名按 `07` §21.1 定下的表（键名一旦定就不再改，
  // 改名 = 双语同时改，容易漏一边）。⚠ 原文枚举（`quiet_hours` 等）**不进 UI**：
  // 人话对照在 `lib/macroView.ts` 的 `skipMessageKey` / `verdictMessageKey` 里映射。
  macro: {
    loading: '加载中…',
    loadFailed: '加载失败',
    filter: {
      template: '模板',
      verdict: '判决',
      allTemplates: '全部模板',
      allVerdicts: '全部判决',
      clear: '清除筛选',
      status: '状态',
      allStatuses: '全部状态',
      from: '起（含）',
      to: '止（含）',
      user: '用户',
      allUsers: '全部用户',
    },
    status: {
      pending: '排队中',
      running: '进行中',
      done: '已完成',
      skipped: '已跳过',
      failed: '失败',
      superseded: '已被取代',
      unknown: '状态未知',
    },
    // `07` §6.1 的唯一用词（旧稿的「未通过」「未达成」已全部替换）。
    verdict: {
      pass: '通过',
      red: '整改',
      noop: '未证实有改动',
      human: '需人工',
      unclassified: '未判',
    },
    // `09` §3.3 的人话对照。`humanPresent` **写中性事实不归责用户**（不写「因为你在说话」）。
    skip: {
      budget: '今日额度用完',
      quietHours: '静默时段（22:00–08:00）',
      humanPresent: '你刚发了消息，不插话',
      runInProgress: '会话里有 run 在跑',
      deferred: '会话里有 run 在跑，等它结束再送',
      deferredTimeout: '等排位超过 10 分钟，放弃',
      activeRunInCwd: '同一应用有 run 在跑',
      cancelledByUser: '你取消了值守',
      unknown: '被门禁挡下（原因未知）',
      aggregate: '最近 {count} 次同原因',
    },
    kind: {
      runNotify: '终态通知',
      runSilence: '静默告警',
      runReview: '完成审查',
      scheduledTask: '定时任务',
      unknown: '未知类型',
      desc: {
        runNotify: 'run 进终态时通知你',
        runSilence: '工具卡住超过阈值时告警',
        runReview: 'run 结束后审一遍，整改一次',
        scheduledTask: '每天固定时刻自己起一个宏会话',
        unknown: '这个类型还没有说明',
      },
    },
    // #850 A2：宏分派失败原因（`macro_runs.reason`）里的稳定机器码按语言渲染；未知值由组件原样显示（不吞、不空）。
    reason: {
      dispatchUnknownKind: '分派失败：未知的模板类型',
    },
    field: {
      name: '名称',
      states: '盯哪些终态',
      channel: '通知渠道',
      threshold: '静默阈值',
      phases: '盯哪些相位',
      reviewDepth: '审查深度',
      onFail: '不过怎么办',
      maxRounds: '最多几轮',
      at: '时刻',
      cwd: '应用',
      task: '任务描述',
    },
    // `07` §17.2 的业务空态（技术态另走 `loading` / `loadFailed`）。
    empty: {
      noSubscription: '这个会话没挂模板',
      neverTriggered: '已启用 {count} 个，还没触发过。上次评估 {at}',
      filtered: '没有匹配的记录',
      chooseTemplate: '选择模板',
    },
  },
  // coach（进度教练，feat-261130-17，`docs/design/coach.md` §10）：顶栏 pill + 面板 + 发送降级排队。
  // 措辞纪律（D9）：只说状态词（已完成 / 卡住了 / 你按了停止 / 判定不可用 / 已归档），
  // 不用「异常」「失败」这类告警词——教练说「卡住了」是在陈述会话的状态，不是在报警。
  coach: {
    // 顶栏 pill 的**整句**：进 `title` / `aria-label`，也是单测钉的那一份（两颗 button 的可见文案拆在 `chipPart`）。
    chip: {
      off: '教练 关',
      waiting: '教练 · {left} 后',
      soon: '教练 · 即将检查',
      checking: '教练 · 判定中',
      done: '教练 · 已完成',
      blocked: '教练 · 卡住了',
      userStop: '教练 · 你按了停止',
      degraded: '教练 · 判定不可用',
      escalated: '教练 · 督促到上限了',
      archived: '教练 · 已归档',
    },
    // 可见文案的拆法（§10.1「一个 pill、两个点击区」）：左半只放品牌词（开关），右半放状态词/倒计时（开面板）。
    // `off` 没有右半（没有倒计时可言），那一态左半直接是整句 `chip.off`。
    chipPart: {
      brand: '教练',
      waiting: '· {left} 后',
      soon: '· 即将检查',
      checking: '· 判定中',
      done: '· 已完成',
      blocked: '· 卡住了',
      userStop: '· 你按了停止',
      degraded: '· 判定不可用',
      escalated: '· 督促到上限了',
      archived: '· 已归档',
    },
    // 判定给的那一句（§5.3 的四个 verdict）：面板状态格里「判「还有活」」插的就是它。
    state: {
      done: '完成了',
      continue: '还有活',
      blocked: '卡住了',
      unclassified: '没判出来',
    },
    // `disabled_reason` 的七个值（§3）：关着的时候要说清**是谁**把它关的（D9：陈述，不追责）。
    reason: {
      user_off: '你关掉了',
      done: '判到完成了',
      blocked: '判到卡住了',
      escalated: '督促到上限了',
      user_stop: '你按了停止',
      degraded: '判定不可用',
      archived: '会话已归档',
    },
    panel: {
      title: '进度教练',
      aria: '进度教练面板',
      hint: '空闲超过 {interval} 就请一个独立判定看还差什么；还差就直接接着做，判完自动关。',
      stateLabel: '状态',
      adviceLabel: '建议',
      intervalLabel: '间隔',
      armed: '已武装 · 上次 {last} 判「{verdict}」· 下次 {next} · 今天 {count} 次',
      armedNeverJudged: '已武装 · 还没判过 · 下次 {next} · 今天 {count} 次',
      armedNoNext: '已武装 · 上次 {last} 判「{verdict}」· 还没有可排的下次 · 今天 {count} 次',
      off: '没在跑（已关）',
      offWithReason: '没在跑（已关）· {reason}',
      checkNow: '现在检查一次',
      checkHint: '不等间隔，现在跑一拍；判定已在飞时会让你等一等。',
      checkOffHint: '关着不能手动检查：先把开关打开。',
      error: '没改成：{message}',
      switchOn: '打开教练',
      switchOff: '关掉教练',
      openPanel: '打开教练面板',
      closePanel: '关闭教练面板',
    },
    // §10.3：发送撞上在飞的 run ⇒ 降级成排队。这个括注沿用 `errors.runInProgress` 的说法
    //（同一件事只有一种说法，#276 拆 errorMap 时立的规矩）。
    queuedInstead: '这条已排进队列（已有进行中任务），那轮跑完会自动接上；输入框里的内容没丢。',
  },
  // `07` §21.3：独立 `notifications` 表 + 顶铃铛（不复用会话流）。
  notifications: {
    title: '通知',
    aria: '通知，未读 {count} 条',
    loading: '加载中…',
    failed: '通知加载失败',
    empty: '暂无通知',
    markRead: '标记已读',
    // issue #850：通知**标题**存的是键 + 参数（写入方是调度器，没有语言），渲染时才按读者语言拼。
    // 下面四条的**字面必须与写入侧的旧成品中文逐字一致**（存量行与回退面长一样）。
    macroExpired: '宏「{name}」已到期',
    macroTriggered: '宏「{name}」',
    reviewUnavailable: '完成审查暂未启用',
    macroFailed: '宏「{name}」执行失败',
    // coach §9（feat-261130-17）：教练**自动关**的那几族不产生新 run、也没有 SSE 帧，「必须让人知道」
    // 这一笔全押在站内通知上 ⇒ 四条标题同样存键 + 参数（#850 的口径），按读者语言拼。
    // 措辞照 D9：状态词，不带「异常/失败」。
    coachDone: '进度教练：判到完成了',
    coachBlocked: '进度教练：卡住了',
    coachEscalated: '进度教练：督促到上限了',
    coachDegraded: '进度教练：判定不可用',
  },
} as const;

/**
 * 消息 schema：由 zh-CN（key 权威来源）递归推导，叶子值放宽为 string。
 * 用途：① createI18n<[MessageSchema], AppLocale> 泛型；② DefineLocaleMessage 注入（见 ../types.d.ts）。
 * 之所以放宽叶子：en 的文案字面量与 zh-CN 不同，schema 只约束键结构 + 叶子类型（string）。
 */
export type MessageSchema = WidenLeaves<typeof zhCN>;

type WidenLeaves<T> = { [K in keyof T]: T[K] extends string ? string : WidenLeaves<T[K]> };
