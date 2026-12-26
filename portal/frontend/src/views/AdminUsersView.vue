<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import ModalShell from '../components/ModalShell.vue';
import AppIcon from '../components/AppIcon.vue'; // #817 步 3：表格动作列的图标（几何在 `lib/icons.ts`）
import Pagination from '../components/Pagination.vue'; // issue #1213：用户列表底部页码条
import UserLlmPane from '../components/UserLlmPane.vue';
import FdePreviewPortsPane from '../components/FdePreviewPortsPane.vue';
import { useAdminStore, type LlmModel, type AdminUser, type LlmProvider, type KeyUsageRow } from '../stores/admin';
import { modelOptionLabel } from '../lib/modelLabel';
import { fmtUsdCompact } from '../lib/money';
import { usageCadenceOf, usageKindOf } from '../lib/usageLabel';
import { useAuthStore } from '../stores/auth';
import { slotAcceptsType } from '@shared/llm-slots';

const { t, locale } = useI18n();
const admin = useAdminStore();
const auth = useAuthStore();
const searchTerm = ref(admin.usersQuery);
const rowErrors = reactive<Record<string, string>>({});
const rowMessages = reactive<Record<string, string>>({});
// issue #648：FDE 名漂移原因展开态（按 user.id 记住开/关）。**只在组件内**，不进 store。
const driftOpen = ref<Record<string, boolean>>({});
const toggleDrift = (id: string) => { driftOpen.value = { ...driftOpen.value, [id]: !driftOpen.value[id] }; };
const busyUserId = ref<string | null>(null);
const showAddUser = ref(false);
const showTotp = ref(false);
const resumeEditAfterTotp = ref(false);
const submitting = ref(false);
const userForm = reactive({
  login: '', display_name: '', password: '', email: '', fde_name: '', git_host_id: '', totpEnabled: false,
  llm: { provider_id: '', main_model_id: '', embedding_model_id: '', vision_model_id: '' },
});

const editUserId = ref<string | null>(null);
const editModalOpen = ref(false);
type EditTab = 'profile' | 'security' | 'mfa' | 'llm' | 'ports' | 'danger';
const editTab = ref<EditTab>('profile');
const deleteUserId = ref<string | null>(null);
const returnToEditAfterDelete = ref(false);
const editForm = reactive({
  display_name: '', email: '', role_id: '' as string, fde_name: '',
  // issue #1214 片 2b（迁移 0063）：per-user「**允许用口令登录**」。合取模型下它与下面两位**并列勾选**：
  // 勾选的每一项都必须通过。`=== true` 读法（缺键落在「未勾」侧，与 `totp_login_enabled` 同形）。
  password_login_enabled: false,
  // 2026-11-06：per-user 邮件验证码开关（与 TOTP 对称，管理员在 Security 里设）。
  mail_otp_enabled: false,
  // 工单 feat-261110-03（迁移 0030）：**允许用 TOTP 登录**，跟「绑过 TOTP」是两个维度；关掉
  // **不清 `totp_secret`**，随时可以再打开。现行口径是**合取**（旧「二选一」与 `chooseSecondFactor` /
  // `password_direct_no_second_factor` 已退场）：登录要过的是**有效因素集合** `requiredFactors(...)`
  // 算出的全部因素（`password` / `email_code` / `totp`），本开关与「绑过密钥」同时为真时 `totp`
  // 才进集合；各开关彼此独立，可同时勾、可都不勾。
  totp_login_enabled: false,
  // 2026-11-09（#472 片 A）：per-user「文件上传」开关。**三态**：`null` = 未知（DTO 缺键），
  // 不是 false。未知 ⇒ 勾选框与保存都禁用并显示「未知」（评审 blocker 3：把缺键折叠成 false
  // 会让管理员看到「已关闭」这个**服务端未曾证实的事实**，并在一次保存里替用户改掉它）。
  file_upload_enabled: null as boolean | null,
  // issue #1163（Milestone A，迁移 0060）：per-user「外网访问」开关。**两态**（不是 file_upload 那种三态）：
  // 后端 `safeUser` 的每个生产点都已补上这一列 ⇒ 恒带键，缺键只可能是旧后端/部分响应；`=== true` 把缺键
  // 读成「未勾」（保守读法）。这一位现已有执行方：portal reconciler 据它生成 rules.v4、宿主 `deploy/firewall/`
  // 的 systemd 单元按该用户 FDE 子网应用（前提宿主已装该单元）——不象 file_upload
  // 当年有 403 闸门（那是评审 blocker 3 要防的「把未知当已关闭，并在一次保存里替用户改掉它」）。
  // 建真实防火墙那一批（Milestone B）若需要，可改成与 file_upload 同形的三态。
  internet_access_enabled: false,
  // #828 + 工单 261214-21：默认语言两档（`'zh-CN'` / `'en'`）。迁移 0058 取消「跟随浏览器」⇒ 库里无 `null`
  // 这一档、写侧 `null` 也已被 400 拒。底层直接存真值（而非 `'auto'` 哨兵）；此处 `null` 只是表单初始占位，
  // 打开编辑窗时由 `user.locale` 回显覆盖（见下面的 `editForm.locale = …`）。
  locale: null as string | null,
});
const resetPasswordValue = ref('');
const deleteConfirmation = ref('');
const copiedTotpValue = ref('');
const totpCopyError = ref('');
const profileBusy = ref(false);
const passwordBusy = ref(false);
const totpBusy = ref(false);
const deleteBusy = ref(false);
const profileError = ref('');
const profileMessage = ref('');
const onboardingBusyId = ref<string | null>(null);
const offboardingBusyId = ref<string | null>(null);
const passwordError = ref('');
const passwordMessage = ref('');
const totpError = ref('');
const totpMessage = ref('');
const deleteError = ref('');
// #472 片 A：文件上传开关的独立 busy/反馈（照 mailOtp 那一套，不共用 profile 的），
// 否则「保存失败」会串到基本资料那一格去。
const fileUploadBusy = ref(false);
const fileUploadError = ref('');
const fileUploadMessage = ref('');
/** 三态里的「未知」：DTO 缺键（既不是 true 也不是 false）⇒ 不拿一个猜的值去编辑。 */
const fileUploadUnknown = computed(() => editForm.file_upload_enabled === null);
/**
 * 勾选框的写入面：底层 `editForm.file_upload_enabled` 是**三态**（`null` = 未知），
 * 而 `<input type=checkbox>` 只能读写布尔 —— 所以下面把未知读成「未勾选」（配合 disabled 与「未知」文案，
 * 不拿猜值去提交），上面把用户动作写回成真正的布尔（从此进入已知态）。
 */
const fileUploadDraft = computed<boolean>({
  get: () => editForm.file_upload_enabled === true,
  set: (value) => { editForm.file_upload_enabled = value === true; },
});
// issue #1163（Milestone A）：「外网访问」开关的独立 busy/反馈（同样不共用 profile 的，避免串格）。
const internetAccessBusy = ref(false);
const internetAccessError = ref('');
const internetAccessMessage = ref('');

const editUser = computed(() =>
  admin.users.find((user) => user.id === editUserId.value) ?? null,
);

// 切片 1（迁移 0064）：角色显示名与下拉选项。
// 行内显示用 `role_name`（真值）映射到 roles 列表的 `display_name`（拿不到就回退到名字本身）；
// 下拉选项来自 `GET /api/admin/roles`；若当前用户的 `role_id` 不在列表里（旧后端 / 尚未拉到）
// 就把它自己补进选项，以免表单显示空选项、保存时又把角色静静丢掉。
function roleLabel(user: AdminUser): string {
  const name = user.role_name ?? user.role ?? '';
  const hit = admin.roles.find((r) => (user.role_id && r.id === user.role_id) || r.name === name);
  if (hit) return hit.display_name || hit.name;
  if (name) return name;
  return user.is_admin === true ? t('admin.fde.roleAdmin') : t('admin.fde.roleFde');
}
const roleOptions = computed(() => {
  const list = admin.roles.map((r) => ({ id: r.id, name: r.name, display_name: r.display_name }));
  const cur = editUser.value;
  if (cur && cur.role_id && !list.some((r) => r.id === cur.role_id)) {
    const name = cur.role_name ?? cur.role ?? '';
    list.push({ id: cur.role_id, name, display_name: name });
  }
  return list;
});
const deleteUser = computed(() =>
  admin.users.find((user) => user.id === deleteUserId.value) ?? null,
);
const filteredUsers = computed(() => admin.users);
// 注：`filteredUsers` 现在是 `admin.users` 的透传（服务端已过滤）。
/**
 * issue #1213：列表不再做客户端过滤——搜索词现在走**服务端**（`?q=`），
 * 所以渲染的就是 `admin.users` 本身。保留这个名字只为少改模板（口径已变：它是一个透传）。
 * 搜索输入防抖（同 AdminAuditView 的 300ms）：连打不逐字发请求；到点后**重置到第 1 页**
 * 并带当前 `page_size`（`admin.usersPageSize` 在请求发出时就已乐观更新，见 `stores/admin.ts#loadUsers`）。
 */
const SEARCH_DEBOUNCE_MS = 300;
let searchTimer: ReturnType<typeof setTimeout> | null = null;
function onSearchInput() {
  if (searchTimer !== null) clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    searchTimer = null;
    // 数据集变了 ⇒ 页码回第 1 页（旧页码在新数据集下没有意义）；
    // 显式带上 `page_size`：若刚切过页长且响应未回，也要拿新值。
    void admin.loadUsers({ q: searchTerm.value, page: 1, page_size: admin.usersPageSize });
  }, SEARCH_DEBOUNCE_MS);
}
/**
 * 切每页条数时组件会**同发** `update:pageSize` 与 `update:page`(1)（见 Pagination.vue 头第 4 条）。
 * 两个事件在同一个同步 tick 里到达：这里由 `onPageSizeChange` 独占发一次请求（带新 page_size），
 * 紧随其后的那个 `update:page`(1) 必须被吞掉——否则它拿的是 store 里**还没回写的旧 page_size**
 * 再发一次请求，而 store 的代次保护会让后发的旧 size 请求胜出，条数就白切了。
 */
let skipPairedPageEvent = false;
/** 翻页：带当前搜索词与当前每页条数（旧页码从不当作该页的附庸）。 */
function onPageChange(page: number) {
  if (skipPairedPageEvent) return;
  void admin.loadUsers({ q: admin.usersQuery, page, page_size: admin.usersPageSize });
}
/** 切每页条数：页码归 1（`page_size` 以本次选中的值为准，同 tick 的配对 `update:page` 被上面吞掉）。
 * 若搜索防抖还在排队，先取消它——否则它到点后再发一条，拿的搜索词是新的但会顶掉本次请求。 */
function onPageSizeChange(pageSize: number) {
  if (searchTimer !== null) {
    clearTimeout(searchTimer);
    searchTimer = null;
  }
  skipPairedPageEvent = true;
  queueMicrotask(() => { skipPairedPageEvent = false; });
  void admin.loadUsers({ q: searchTerm.value, page: 1, page_size: pageSize });
}
const deleteMatchesLogin = computed(() =>
  // 口径与后端一致（大小写无关）：UI 层是 JS 归一，仅用于确认框（真正唯一性以 SQL 侧 lower() 为准）。
  Boolean(
    deleteUser.value
    && deleteConfirmation.value.toLowerCase() === deleteUser.value.login.toLowerCase(),
  ),
);
const onboardableGitHosts = computed(() =>
  admin.gitHostOptions.filter((host) => host.enabled && host.provider !== 'azure'),
);
// 槽位允许的模型类型是**单源**（#1091）：判据一律取 `@shared/llm-slots`，不在此自己维护一份。
// vision 是能看图的对话模型（后端 typeToMode('vision') 落 mode=chat），所以可当主模型。
// issue #1174：定价不全（`available === false`）的模型不进下拉——后端绑定时也会拒。
// `available !== false` 而不是 `available === true`：旧后端没这个字段时保持原行为（只看 enabled）。
const isEnabledModel = (model: LlmModel) => model.enabled && model.available !== false;
const onboardableLlmProviders = computed<LlmProvider[]>(() =>
  admin.providers.filter((provider) =>
    provider.models.some((model) => isEnabledModel(model) && slotAcceptsType('main', model.type) && model.tool_calling)),
);
const selectedNewLlmProvider = computed(() =>
  onboardableLlmProviders.value.find((provider) => provider.id === userForm.llm.provider_id) ?? null,
);
const newMainModelOptions = computed(() =>
  (selectedNewLlmProvider.value?.models ?? [])
    .filter((model) => isEnabledModel(model) && slotAcceptsType('main', model.type) && model.tool_calling),
);
const newEmbeddingModelOptions = computed(() =>
  (selectedNewLlmProvider.value?.models ?? []).filter((model) => isEnabledModel(model) && slotAcceptsType('embedding', model.type)),
);
const newVisionModelOptions = computed(() =>
  (selectedNewLlmProvider.value?.models ?? []).filter((model) => isEnabledModel(model) && slotAcceptsType('vision', model.type)),
);
const addUserLlmValid = computed(() =>
  admin.providersLoaded
  && !admin.llmErr
  && newMainModelOptions.value.some((model) => model.id === userForm.llm.main_model_id),
);
const canSubmitAddUser = computed(() =>
  !submitting.value
  && admin.gitHostOptionsLoaded
  && onboardableGitHosts.value.some((host) => host.id === userForm.git_host_id)
  && addUserLlmValid.value
  && userForm.login.trim() !== ''
  && userForm.password !== ''
  && userForm.email.trim() !== ''
  && userForm.fde_name.trim() !== '',
);

watch(() => userForm.llm.provider_id, () => {
  userForm.llm.main_model_id = '';
  userForm.llm.embedding_model_id = '';
  userForm.llm.vision_model_id = '';
});

function resetUserForm() {
  userForm.login = '';
  userForm.display_name = '';
  userForm.password = '';
  userForm.email = '';
  userForm.fde_name = '';
  userForm.git_host_id = '';
  userForm.totpEnabled = false;
  userForm.llm.provider_id = '';
  userForm.llm.main_model_id = '';
  userForm.llm.embedding_model_id = '';
  userForm.llm.vision_model_id = '';
}

function closeAddUser() {
  showAddUser.value = false;
  resetUserForm();
}

function randomIndex(max: number): number {
  const value = new Uint32Array(1);
  window.crypto.getRandomValues(value);
  return (value[0] ?? 0) % max;
}

function generatePassword(): string {
  const lower = 'abcdefghijklmnopqrstuvwxyz';
  const upper = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const digits = '0123456789';
  const alphabet = `${lower}${upper}${digits}`;
  const chars = [
    lower[randomIndex(lower.length)] ?? 'a',
    upper[randomIndex(upper.length)] ?? 'A',
    digits[randomIndex(digits.length)] ?? '0',
    ...Array.from({ length: 13 }, () => alphabet[randomIndex(alphabet.length)] ?? 'a'),
  ];
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = randomIndex(i + 1);
    const current = chars[i] ?? '';
    chars[i] = chars[j] ?? '';
    chars[j] = current;
  }
  return chars.join('');
}

function fillRandomPassword() {
  userForm.password = generatePassword();
}

async function onAddUser() {
  if (!canSubmitAddUser.value) return;
  submitting.value = true;
  try {
    const err = await admin.addUser({
      login: userForm.login.trim(),
      display_name: userForm.display_name.trim(),
      password: userForm.password,
      email: userForm.email.trim(),
      fde_name: userForm.fde_name.trim(),
      git_host_id: userForm.git_host_id,
      llm: {
        provider_id: userForm.llm.provider_id,
        main_model_id: userForm.llm.main_model_id,
        embedding_model_id: userForm.llm.embedding_model_id || null,
        vision_model_id: userForm.llm.vision_model_id || null,
      },
      totpEnabled: userForm.totpEnabled,
    });
    if (!err) {
      if (admin.lastReactivatedUserId) {
        delete rowErrors[admin.lastReactivatedUserId];
        rowMessages[admin.lastReactivatedUserId] = t('admin.fde.userReactivated');
      }
      // issue #1213（评审返修）：列表已服务端分页（按 `created_at ASC`，新建/刚重新激活的用户
      // 排最后）⇒ 默认每页 10 条时新建完根本看不到。`addUser` 里那次 `loadUsers()` 拿到的仍是
      // 搜索词下的第一页，所以这里**把搜索框换成新用户的 login 并回第 1 页重新按它拉一次**，
      // 让刚建的那一行一定在列表里。login 必须在 `closeAddUser()` 清空表单前先存下来。
      const createdLogin = userForm.login.trim();
      closeAddUser();
      if (admin.totpOnce) showTotp.value = true;
      if (createdLogin !== '') {
        searchTerm.value = createdLogin;
        await admin.loadUsers({ q: createdLogin, page: 1 });
      }
    }
  } finally {
    submitting.value = false;
  }
}

async function retryOnboarding(user: AdminUser) {
  if (onboardingBusyId.value) return;
  clearFeedback(user.id);
  onboardingBusyId.value = user.id;
  try {
    const error = await admin.retryOnboarding(user.id);
    if (error) {
      rowErrors[user.id] = error;
      if (editUserId.value === user.id) profileError.value = error;
    } else {
      rowMessages[user.id] = t('admin.fde.onboardingRetryQueued');
      if (editUserId.value === user.id) profileMessage.value = rowMessages[user.id];
    }
  } finally {
    onboardingBusyId.value = null;
  }
}

async function retryOffboarding(user: AdminUser) {
  if (offboardingBusyId.value) return;
  clearFeedback(user.id);
  offboardingBusyId.value = user.id;
  try {
    const error = await admin.retryOffboarding(user.id);
    if (error) {
      rowErrors[user.id] = error;
      if (editUserId.value === user.id) profileError.value = error;
    } else {
      rowMessages[user.id] = t('admin.fde.offboardingRetryQueued');
      if (editUserId.value === user.id) profileMessage.value = rowMessages[user.id];
    }
  } finally {
    offboardingBusyId.value = null;
  }
}

function closeTotp() {
  showTotp.value = false;
  admin.dismissTotpOnce();
  copiedTotpValue.value = '';
  totpCopyError.value = '';
  if (resumeEditAfterTotp.value && editUserId.value) {
    // feat-261110-02：TOTP 那一块已从「安全」搬进「登录认证方式」（#1214 片 2b 改名）⇒ 这个跳转的目标块动了，跟着改目标。
    editTab.value = 'mfa';
    void nextTick(() => {
      editModalOpen.value = true;
    });
  }
  resumeEditAfterTotp.value = false;
}

function ignoreTotpDismiss() {
  // The one-time secret stays visible until the administrator confirms it was saved.
}

async function copyTotpValue(key: string, value: string) {
  try {
    await navigator.clipboard.writeText(value);
    copiedTotpValue.value = key;
    totpCopyError.value = '';
  } catch (error) {
    totpCopyError.value = t('admin.fde.copyFailed') + (error instanceof Error ? error.message : String(error));
  }
}

function isCurrentUser(user: AdminUser): boolean {
  return auth.user?.id === user.id || auth.user?.login === user.login;
}

function clearFeedback(id: string) {
  delete rowErrors[id];
  delete rowMessages[id];
}

async function toggleStatus(user: AdminUser) {
  if (busyUserId.value) return;
  clearFeedback(user.id);
  busyUserId.value = user.id;
  try {
    const error = await admin.updateUser(user.id, {
      status: user.status === 'disabled' ? 'active' : 'disabled',
    });
    if (error) rowErrors[user.id] = error;
    else rowMessages[user.id] = t('admin.fde.statusUpdated');
  } finally {
    busyUserId.value = null;
  }
}

function clearSectionFeedback() {
  profileError.value = '';
  profileMessage.value = '';
  passwordError.value = '';
  passwordMessage.value = '';
  totpError.value = '';
  totpMessage.value = '';
  mfaError.value = '';
  mfaMessage.value = '';
  fileUploadError.value = '';
  fileUploadMessage.value = '';
  internetAccessError.value = '';
  internetAccessMessage.value = '';
}

function openEditModal(user: AdminUser) {
  clearFeedback(user.id);
  editUserId.value = user.id;
  editTab.value = 'profile';
  portsPaneMounted.value = false;
  editModalOpen.value = true;
  editForm.display_name = user.display_name ?? '';
  editForm.email = user.email ?? '';
  // issue #1214 片 2b：密码认证（三勾选之一）。`=== true` 读法同 `totp_login_enabled`（缺键落在「未勾」侧）。
  editForm.password_login_enabled = user.password_login_enabled === true;
  editForm.mail_otp_enabled = user.mail_otp_enabled === true;
  // 工单 feat-261110-03：与上一行同形。后端 `safeUser` 恒带这一键（缺键 = 旧后端/部分响应），
  // 所以 `=== true` 把「没读到」落在「未勾」那一侧，呷不了「管理员真的关掉了」这个事实。
  editForm.totp_login_enabled = user.totp_login_enabled === true;
  // #472：三态读取 —— 只有拿到**布尔**才填 true/false，缺键（undefined）一律 `null` = 未知。
  // 这里写 `user.file_upload_enabled === true ? true : false` 就是把「未知」当作「关」，正是评审 blocker 3。
  editForm.file_upload_enabled = typeof user.file_upload_enabled === 'boolean' ? user.file_upload_enabled : null;
  // issue #1163：与 `totp_login_enabled` 同形（两态）。判据 `=== true`：后端恒带这一键时读出真值；
  // 缺键（旧后端）落在「未勾」那一侧，而本里程碑无人执行这一位 ⇒ 不会因猜值断网。
  editForm.internet_access_enabled = user.internet_access_enabled === true;
  // 切片 1（迁移 0064）：角色下拉按 `role_id` 绑定（选项来自 `GET /api/admin/roles`）。
  editForm.role_id = user.role_id ?? '';
  editForm.fde_name = user.fde_name ?? '';
  // #828 + 工单 261214-21：回显——只认 `'zh-CN'` / `'en'` 两个真值；其余（`null` / 缺键 / 脏值）按平台默认
  // zh-CN 处理。库里 `users.locale` 自迁移 0058 起已 `NOT NULL DEFAULT 'zh-CN'`，没有「跟随浏览器」这一档。
  editForm.locale = user.locale === 'en' ? 'en' : 'zh-CN';
  resetPasswordValue.value = '';
  clearSectionFeedback();
}

function closeEditModal() {
  editModalOpen.value = false;
  editUserId.value = null;
  editTab.value = 'profile';
  portsPaneMounted.value = false;
}

// 预览端口 tab 懒挂载：打开该 tab 才拉 GET /api/admin/fdes/:fde/ports（读他人资源在服务端要落
// 一行审计 admin.fde_ports_listed ⇒ 没看一眼就发请求是审计噪声），开过一次就保留挂载与已填的起点。
const portsPaneMounted = ref(false);
function openPortsTab() {
  editTab.value = 'ports';
  portsPaneMounted.value = true;
}

function openDeleteModal(user: AdminUser) {
  clearFeedback(user.id);
  deleteUserId.value = null;
  deleteConfirmation.value = '';
  deleteError.value = '';
  returnToEditAfterDelete.value = editModalOpen.value && editUserId.value === user.id;
  if (returnToEditAfterDelete.value) {
    editTab.value = 'danger';
    editModalOpen.value = false;
    void nextTick(() => {
      deleteUserId.value = user.id;
    });
  } else {
    deleteUserId.value = user.id;
  }
}

function closeDeleteModal() {
  const shouldReturnToEdit = returnToEditAfterDelete.value;
  deleteUserId.value = null;
  deleteError.value = '';
  deleteBusy.value = false;
  returnToEditAfterDelete.value = false;
  if (shouldReturnToEdit && editUserId.value) {
    void nextTick(() => {
      editModalOpen.value = true;
    });
  }
}

function setSectionError(user: AdminUser, error: string, target: 'profile' | 'password' | 'totp') {
  if (target === 'profile') profileError.value = error;
  else if (target === 'password') passwordError.value = error;
  else totpError.value = error;
  rowErrors[user.id] = error;
}

async function saveProfile() {
  const user = editUser.value;
  if (!user || profileBusy.value) return;
  profileBusy.value = true;
  profileError.value = '';
  profileMessage.value = '';
  try {
    const error = await admin.updateUser(user.id, {
      display_name: editForm.display_name.trim(),
      // 留空 ⇒ 清空（`null`）。#449 的邮箱验证码通道需要它；清空后该账号只能走 TOTP 或口令。
      email: editForm.email.trim() || null,
      role_id: editForm.role_id,
      fde_name: editForm.fde_name.trim() || null,
      // #828 + 工单 261214-21：默认语言（`'zh-CN'` / `'en'`；迁移 0058 取消「跟随浏览器」，写侧 `null` 会被 400 拒）。
      locale: editForm.locale,
    });
    if (error) setSectionError(user, error, 'profile');
    else {
      profileMessage.value = t('admin.fde.profileUpdated');
      delete rowErrors[user.id];
      rowMessages[user.id] = profileMessage.value;
    }
  } finally {
    profileBusy.value = false;
  }
}

async function submitPasswordReset() {
  const user = editUser.value;
  if (!user || passwordBusy.value) return;
  passwordBusy.value = true;
  passwordError.value = '';
  passwordMessage.value = '';
  try {
    const error = await admin.resetPassword(user.id, resetPasswordValue.value);
    if (error) setSectionError(user, error, 'password');
    else {
      passwordMessage.value = t('admin.fde.passwordResetDone');
      resetPasswordValue.value = '';
      delete rowErrors[user.id];
      rowMessages[user.id] = passwordMessage.value;
    }
  } finally {
    passwordBusy.value = false;
  }
}

// 工单 feat-261110-03 + issue #1214 片 2b：「登录认证方式」那一档的三个勾选位
// （`password_login_enabled` / `mail_otp_enabled` / `totp_login_enabled`）的**共用**保存动作。
// 合取模型：**勾选的每一项都必须通过**（不再是「TOTP 或邮箱码二选一」）。
// 为什么不是一个勾选框一个按钮：勾选框住在折叠块**外面**（否则「取消勾选」
// 会把保存按钮一起收起 ⇒ 关掉这件事永远好不了），所以需要一个永远可见的出口。
const mfaBusy = ref(false);
const mfaError = ref('');
const mfaMessage = ref('');

/**
 * 相对**服务端当前值**改了哪几位（没改的一位不带）。
 * 不拿 `editForm` 整个发出去：夹带 display_name / email / fde_name 会把基本资料那一格的未保存
 * 编辑静默提交（同 #472 A-9 的口径）。比较基准是 `editUser`（computed，跟着 admin.users 走），
 * 所以保存成功后这一位自动清空。
 */
const mfaChanges = computed(() => {
  const user = editUser.value;
  const changes: { password_login_enabled?: boolean; totp_login_enabled?: boolean; mail_otp_enabled?: boolean } = {};
  if (!user) return changes;
  // issue #1214 片 2b：密码认证也是 diff 的一位（服务端 `updateUser` 收这一个字段，值真变才 bump 策略版本号）。
  if (editForm.password_login_enabled !== (user.password_login_enabled === true)) {
    changes.password_login_enabled = editForm.password_login_enabled;
  }
  if (editForm.totp_login_enabled !== (user.totp_login_enabled === true)) {
    changes.totp_login_enabled = editForm.totp_login_enabled;
  }
  if (editForm.mail_otp_enabled !== (user.mail_otp_enabled === true)) {
    changes.mail_otp_enabled = editForm.mail_otp_enabled;
  }
  return changes;
});
const mfaHasChanges = computed(() => Object.keys(mfaChanges.value).length > 0);
/**
 * 开了邮件码却没邮箱 ⇒ 服务端会 400（两条交叉防护之一）。这里只拦**本次要提交的那一位**：
 * 邮箱开着但本次没改它（例如只动了 TOTP）就不该阻止保存。
 */
const mfaMailNeedsEmail = computed(() =>
  Object.hasOwn(mfaChanges.value, 'mail_otp_enabled')
  && mfaChanges.value.mail_otp_enabled === true
  && !editUser.value?.email);
/**
 * 这个账号现在有没有**可用**的第二因素（#1214 片 2b：与后端「有效因素集合」同口径）：
 * ① 邮箱码勾了**且有邮箱**（没邮箱时服务端直接 400，这一条根本走不通）；
 * ② TOTP 勾了**且已绑密钥**（`totpUsable` 还要看 `hasTotpEnrollment`，所以「未绑定但列默认 true」不算）。
 */
const mfaHasSecondFactor = computed(() =>
  (editForm.mail_otp_enabled === true && Boolean(editUser.value?.email))
  || (editForm.totp_login_enabled === true && editUser.value?.totp_enabled === true));
/** 勾了密码认证（合取模型下它也是一项「必须通过」的方式）。 */
const mfaPasswordEnabled = computed(() => editForm.password_login_enabled === true);
/**
 * 有效因素集合为空（密码认证未勾 + 没有可用第二因素）⇒ 服务端 `updateUser` 会 400 `validation_failed`。
 * 前端只做「禁用保存 + 红字」，与后端同口径。
 */
const mfaNoUsableFactor = computed(() => !mfaPasswordEnabled.value && !mfaHasSecondFactor.value);

async function saveMfaSettings() {
  const target = editUser.value;
  if (!target || mfaBusy.value) return;
  const changes = mfaChanges.value;
  // 没改动 ⇒ 不发请求（也是第二道闸：按钮已禁用，但「把一模一样的值再提交一次」本身就是错的动作）。
  if (Object.keys(changes).length === 0) return;
  if (mfaMailNeedsEmail.value) {
    mfaError.value = t('admin.fde.mailOtpNeedsEmail');
    return;
  }
  // #1214 片 2b：有效因素集合为空 ⇒ 服务端 400（第二道闸：按钮已禁用，但不把不可能的事发出去）。
  if (mfaNoUsableFactor.value) {
    mfaError.value = t('admin.fde.loginMethodsNoUsableFactor');
    return;
  }
  mfaError.value = '';
  mfaMessage.value = '';
  mfaBusy.value = true;
  try {
    const error = await admin.updateUser(target.id, changes);
    if (error) {
      mfaError.value = error;
      return;
    }
    // `editUser` 是 computed ⇒ 服务端回读后界面自动更新，这里再把本地勾选框对齐一次，
    // 避免「界面开了但服务端没改」的错觉。
    const fresh = admin.users.find((user) => user.id === target.id);
    if (fresh) {
      editForm.password_login_enabled = fresh.password_login_enabled === true;
      editForm.totp_login_enabled = fresh.totp_login_enabled === true;
      editForm.mail_otp_enabled = fresh.mail_otp_enabled === true;
    }
    mfaMessage.value = t('admin.fde.mfaSettingsSaved');
  } finally {
    mfaBusy.value = false;
  }
}

// 2026-11-09（#472 片 A）：per-user「文件上传」开关（迁移 0029）。与上面两块对称：单独保存、单独反馈。
async function saveFileUpload() {
  const target = editUser.value;
  if (!target || fileUploadBusy.value) return;
  // 未知态不该能触发保存（按钮也已禁用），这里是第二道闸：把 `null` 发出去会被服务端 400，
  // 但「把不知道的东西提交一次」本身就是错的动作，不该靠服务端兑。
  if (fileUploadUnknown.value) return;
  fileUploadError.value = '';
  fileUploadMessage.value = '';
  fileUploadBusy.value = true;
  try {
    // 载荷只带这一个字段（A-9）：夹带 display_name 等会把另一格的未保存编辑静默提交。
    const error = await admin.updateUser(target.id, {
      file_upload_enabled: editForm.file_upload_enabled === true,
    });
    if (error) {
      fileUploadError.value = error;
      return;
    }
    // 与 saveMfaSettings 同理：`editUser` 是 computed（跟着 admin.users 走）⇒ 服务端回读后界面自动更新，
    // 这里再对齐一次本地勾选框，避免「界面开了但服务端没改」的错觉（回读缺键 ⇒ 退回未知态）。
    const fresh = admin.users.find((u) => u.id === target.id);
    editForm.file_upload_enabled = typeof fresh?.file_upload_enabled === 'boolean' ? fresh.file_upload_enabled : null;
    fileUploadMessage.value = t('admin.fde.fileUploadSaved');
  } finally {
    fileUploadBusy.value = false;
  }
}

// 2026-12-14（issue #1163，Milestone A）：per-user「外网访问」开关（迁移 0060）。与上一块对称：
// 单独保存、单独反馈。载荷只带这一个字段（同 A-9 口径：夹带别的字段会把另一格的未保存编辑静默提交）。
// 值写进库并经 DTO 回显；执行已落地：portal reconciler 据它生成 rules.v4，宿主 `deploy/firewall/` 的 systemd 单元按该用户 FDE 子网应用（前提宿主已装该单元，见 deploy/firewall/README.md）。
async function saveInternetAccess() {
  const target = editUser.value;
  if (!target || internetAccessBusy.value) return;
  internetAccessError.value = '';
  internetAccessMessage.value = '';
  internetAccessBusy.value = true;
  try {
    const error = await admin.updateUser(target.id, {
      internet_access_enabled: editForm.internet_access_enabled === true,
    });
    if (error) {
      internetAccessError.value = error;
      return;
    }
    // 同 saveFileUpload：`editUser` 是 computed（跟着 admin.users 走）⇒ 服务端回读后界面自动更新，
    // 这里再对齐一次本地勾选框，避免「界面开了但服务端没改」的错觉。
    const fresh = admin.users.find((u) => u.id === target.id);
    editForm.internet_access_enabled = fresh?.internet_access_enabled === true;
    internetAccessMessage.value = t('admin.fde.internetAccessSaved');
  } finally {
    internetAccessBusy.value = false;
  }
}

async function confirmTotpReset() {
  const user = editUser.value;
  if (!user || totpBusy.value) return;
  totpBusy.value = true;
  totpError.value = '';
  totpMessage.value = '';
  try {
    const error = await admin.resetTotp(user.id);
    if (error) setSectionError(user, error, 'totp');
    else {
      totpMessage.value = t('admin.fde.totpResetDone');
      delete rowErrors[user.id];
      rowMessages[user.id] = totpMessage.value;
    }
  } finally {
    totpBusy.value = false;
  }
}

async function confirmTotpEnroll() {
  const user = editUser.value;
  if (!user || totpBusy.value) return;
  totpBusy.value = true;
  totpError.value = '';
  totpMessage.value = '';
  try {
    const error = await admin.enrollTotp(user.id);
    if (error) setSectionError(user, error, 'totp');
    else {
      totpMessage.value = t('admin.fde.totpEnrollDone');
      delete rowErrors[user.id];
      rowMessages[user.id] = totpMessage.value;
      editModalOpen.value = false;
      resumeEditAfterTotp.value = true;
      void nextTick(() => {
        showTotp.value = true;
      });
    }
  } finally {
    totpBusy.value = false;
  }
}

async function confirmUserDelete() {
  const user = deleteUser.value;
  if (!user || !deleteMatchesLogin.value || isCurrentUser(user) || deleteBusy.value) return;
  deleteBusy.value = true;
  deleteError.value = '';
  try {
    const error = await admin.deleteUser(user.id);
    if (error) {
      deleteError.value = error;
      rowErrors[user.id] = error;
    } else {
      delete rowErrors[user.id];
      if (admin.users.some((entry) => entry.id === user.id && entry.offboarding)) {
        rowMessages[user.id] = t('admin.fde.offboardingQueued');
      } else {
        delete rowMessages[user.id];
      }
      if (editUserId.value === user.id) closeEditModal();
      deleteUserId.value = null;
      returnToEditAfterDelete.value = false;
    }
  } finally {
    deleteBusy.value = false;
  }
}

/**
 * 时间点格式化（**不碰空值**）：空值措辞是每一格自己的语义，不能在这一层统一兜。
 * 解析不出来的值原样回显（旧行为，不发明新口径）。
 */
function formatMoment(value: string): string {
  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? value : new Date(timestamp).toLocaleString(locale.value);
}

/**
 * issue #1086 评审必修②：开户/下线失败原因的**双语选择**。
 * 后端存两条腿：`error` 是中文原文（既有字段，含义与取值一字未动），`errorEn` 是**新增可选**的英文。
 * 判据是「两个字段都在 ⇒ 按当前 locale 选一条」，**不是**「用 errorEn 替掉 error」：
 * `locale !== 'en'` 或 `errorEn` 缺失（旧数据、未带 `en` 的抛错）时，渲染结果与改前逐字相同。
 * 文案本身来自后端 ⇒ 本层**不新增 i18n 键**，只在「选哪个字符串」这一层加逻辑。
 */
function workflowErrorText(workflow: { error?: string | null; errorEn?: string | null } | null | undefined): string {
  if (locale.value === 'en' && workflow?.errorEn) return workflow.errorEn;
  return workflow?.error ?? '';
}

/**
 * issue #1086 评审必修②（复审第 2 轮）：开户面板的失败原因。
 * LLM 绑定是**单步失败**——此时外层 `onboarding.error` 为 `null`，错误挂在嵌套的 `llm_binding` 上，
 * 原来面板只看外层 ⇒ 那种失败在资料面板里**一个字都不显示**。这里逐层回落，且每层都走
 * `workflowErrorText`，保证英文管理员拿到的是英文腿。
 */
function onboardingErrorText(onboarding: { error?: string | null; errorEn?: string | null; llm_binding?: { error?: string | null; errorEn?: string | null } | null } | null | undefined): string {
  return workflowErrorText(onboarding) || workflowErrorText(onboarding?.llm_binding);
}

/** issue #497：「最后活动」= 最近一次**用户输入**。空值措辞必须是「从未活动」。 */
function formatLastActivity(value: string | null): string {
  // ⚠ 红线：`null` 走「从未活动」，**绝不**渲染成「今天」或空串——
  //   「活动」是承诺，没数据就没资格承诺（口径同收工灯：⚪ 不得渲染成绿）。
  return value ? formatMoment(value) : t('admin.fde.neverActive');
}

/** 登录时刻（另一条时间线；空值措辞是「从未登录」，与「从未活动」分开）。 */
function formatLastLogin(value: string | null): string {
  return value ? formatMoment(value) : t('admin.fde.neverLoggedIn');
}

// issue #800：用户列表「周期 / 用量」列。按 fde_name 取 key-usage 行（网关 bulk 端点整表一次）。
const keyUsageByFde = computed(() => {
  const map = new Map<string, KeyUsageRow>();
  for (const row of admin.keyUsage) {
    if (row && row.fde_name != null) map.set(String(row.fde_name), row);
  }
  return map;
});

type UsageCell = { kind: 'pending' | 'unknown' | 'period' | 'lifetime'; text: string; title: string; muted: boolean };

/** 一格同时给出周期与已用金额；spend_scope 是「本周期 vs 终身」的唯一判据。 */
function usageCell(user: AdminUser): UsageCell {
  // 加载未完且尚未报错 ⇒ 占位（不拿「—」冒充「没有」）。
  if (!admin.keyUsageLoaded && !admin.keyUsageErr) {
    return { kind: 'pending', text: '…', title: '', muted: false };
  }
  const row = user.fde_name ? keyUsageByFde.value.get(String(user.fde_name)) : undefined;
  // 找不到行 / spend==null / spend_scope==null ⇒ 未知（**不得渲染成 0**）；lifetime / period 的判据
  // 全在 `lib/usageLabel.ts`（与用户面徽标共用同一判断源，不再就地写一遍）。文案仍各自面用自己的 key。
  const kind = usageKindOf(row);
  if (kind === 'unknown') {
    return { kind: 'unknown', text: '—', title: t('admin.fde.usageTooltipUnknown'), muted: true };
  }
  const spendText = fmtUsdCompact(row!.spend);
  // lifetime（未设额度）：灰字 + 「累」，**绝不能出现「本周期」字样**。
  if (kind === 'lifetime') {
    return {
      kind: 'lifetime',
      text: `${t('admin.fde.usageLifetimeShort')} ${spendText}`,
      title: t('admin.fde.usageTooltipLifetime', { spend: spendText }),
      muted: true,
    };
  }
  // period：周期短标签 + 金额。归一化（网关 budget_duration 优先、白名单外不猜）在 `usageCadenceOf`；
  // 白名单外 ⇒ null ⇒ 走未知标签（猜错就是把周读成月）。
  const cadence = usageCadenceOf(row);
  const periodLabel = cadence === '1d'
    ? t('admin.fde.usagePeriodDay')
    : cadence === '1mo'
      ? t('admin.fde.usagePeriodMonth')
      : t('admin.fde.usagePeriodUnknown');
  const budgetText = row!.max_budget != null ? fmtUsdCompact(row!.max_budget) : null;
  const resetText = row!.budget_reset_at ? formatLastLogin(row!.budget_reset_at) : null;
  // hover 里用**完整词**（格内用短标签是为了塞进窄列，hover 没这个约束，不该继续说黑话）。
  // 周期认不出来时不得拿「本月」糊弄：换成「周期未知」的专门说法（钱是真的，窗口才是未知的）。
  const parts: string[] = [cadence === '1d' || cadence === '1mo'
    ? t('admin.fde.usageTooltipUsed', {
      period: cadence === '1d' ? t('admin.fde.usagePeriodFullDay') : t('admin.fde.usagePeriodFullMonth'),
      spend: spendText,
    })
    : t('admin.fde.usageTooltipUsedUnknown', { spend: spendText })];
  if (budgetText != null) parts.push(t('admin.fde.usageTooltipBudget', { budget: budgetText }));
  if (resetText != null) parts.push(t('admin.fde.usageTooltipReset', { reset: resetText }));
  return { kind: 'period', text: `${periodLabel} ${spendText}`, title: parts.join(' · '), muted: false };
}

// ── issue #817 步 1：工位列（原「开户 / 下线」）——**一态一行** ─────────────────────────
// 四态：`—`（没开过工）/ `就绪`（默认态 ⇒ 淡）/ `已下线`（异常 ⇒ 黑）/ 进行中与失败沿用现文案。
// 为什么并行：旧形状是 `onboarding` 一行 + `offboarding` 一行，再叠一句「· workspace 保留中」
// ⇒ 这一格长期是三行话，比它管的三个问题还难读。一句话能说清的语义就不要拆三行：
// 「这个人的工位现在怎么样」是一个问题，答案是**一个词**。
// `workspace 保留中` 从常驻文案**降级到 hover**：它是清理排期的细节（且只在 hover 里才该读到），
// 不是「工位现在什么状态」的一部分 —— 旧版把它印在每个已下线的人后面，一行里塞了两件事。
interface SeatCell {
  /** 可见文本：**保证一行**（多段用 ` · ` 连，不靠换行）。 */
  text: string;
  /** 颜色档：默认态淡（`/45`）、异常红、已下线给黑 —— 只有**异常**值得抢注意力。 */
  cls: string;
  /** hover 全文：`工位 <name> · <状态>[ · workspace 保留中][ · 清理排期]`；有错误时是错误原文。 */
  title: string;
  /** DOM 锚点（既有 `onboarding-status` / `offboarding-status` 用例靠它取格，不能退场）。 */
  anchor: 'onboarding-status' | 'offboarding-status' | undefined;
  retryOnboarding: boolean;
  retryOffboarding: boolean;
}

function seatCell(user: AdminUser): SeatCell {
  const seatName = t('admin.fde.seatHover', { name: user.fde_name || '—' });
  const ob = user.offboarding;
  const ib = user.onboarding;
  const purgeAt = ob?.workspace_purge_after ? formatLastLogin(ob.workspace_purge_after) : null;
  // 有错误时 hover 让位给错误原文（旧行为，AdminView 有用例钉着）：那一格里错误比重新描述一遍状态有用。
  // ⚠ #1086 评审必修②（复审第 2 轮）：**取文案必须走 `workflowErrorText`**——这里原来直取
  //   `ob.error` / `ib.error` / `ib.llm_binding.error`，于是英文管理员 hover 看到的仍是中文腿。
  //   `pickErr` 保持既有「只在 error 非 null 时才让位」的判定（空串/缺失照旧回落状态描述），
  //   只把「取哪条腿」换成按 locale 选。
  const pickErr = (w?: { error?: string | null; errorEn?: string | null } | null) =>
    ((w?.error ?? null) === null ? null : workflowErrorText(w));
  const err = ob?.state === 'failed'
    ? pickErr(ob)
    : ib?.llm_binding?.state === 'failed'
      ? pickErr(ib.llm_binding)
      : ib?.state === 'failed' ? pickErr(ib) : null;
  const hover = (stateText: string, retained: boolean) => {
    const parts = [seatName, stateText];
    if (retained) parts.push(t('admin.fde.workspaceRetained'));
    if (purgeAt) parts.push(t('admin.fde.workspacePurgeAfter', { date: purgeAt }));
    return err ?? parts.join(' · ');
  };
  // ② 已下线：offboarding 走完了。它是**异常态**（这个工位已经没了，但账号还排在表里）⇒ 黑。
  if (ob && ob.state === 'done') {
    const text = t('admin.fde.seatOffline');
    return {
      text, cls: 'text-black', title: hover(text, true), anchor: 'offboarding-status',
      retryOnboarding: false, retryOffboarding: false,
    };
  }
  // ③ 就绪：默认态 ⇒ 淡（`text-black/45`）。九成的人在这里，它们不该和异常争注意力。
  if (ib && ib.state === 'done' && !ob) {
    const text = t('admin.fde.seatReady');
    return {
      text, cls: 'text-black/45', title: hover(text, false), anchor: 'onboarding-status',
      retryOnboarding: false, retryOffboarding: false,
    };
  }
  // ④ 进行中 / 失败：沿用现文案（`下线中` / `开户中` / `待凭据` / `失败`），失败点红并保留失败步骤与
  //    LLM 绑定失败这两个「可读的错误细节」（旧行为）；`offboarding` 存在时它赢 —— 一行只放一个答案。
  if (ob) {
    const failed = ob.state === 'failed';
    let text = t(`admin.fde.offboarding.${ob.state}`);
    if (ob.step) text += ` · ${t(`admin.fde.offboardingSteps.${ob.step}`)}`;
    return {
      text, cls: failed ? 'text-red-700' : 'text-black/65', title: hover(text, false),
      anchor: 'offboarding-status', retryOnboarding: false, retryOffboarding: failed,
    };
  }
  if (ib) {
    const llmFailed = ib.llm_binding?.state === 'failed';
    const failed = ib.state === 'failed' || llmFailed;
    let text = t(`admin.fde.onboarding.${ib.state}`);
    // ⚠ 分隔符必须是 ` · `（两侧真空格）：AdminView 有正则钉 `待凭据\s+·\s+LLM 绑定失败`。
    if (llmFailed) text += ` · ${t('admin.fde.llmBindingFailed')}`;
    return {
      text, cls: failed ? 'text-red-700' : 'text-black/65', title: hover(text, false),
      anchor: 'onboarding-status', retryOnboarding: failed, retryOffboarding: false,
    };
  }
  // ① 从未开户也从未下线 ⇒ 破折号（不是「无」、不是空串）。
  // ① 从未开户也从未下线 ⇒ 破折号（不是「无」、不是空串）；hover 只说「这是谁的工位」，
  //    不拿「从未活动」那种属于另一列（最后活动）的词去填这一格。
  return {
    text: '—', cls: 'text-black/35', title: seatName,
    anchor: undefined, retryOnboarding: false, retryOffboarding: false,
  };
}

onMounted(() => {
  // issue #800：这一列与列表并行拉，且**各自吞错**（load* 返回 null/字符串）：网关挂了只影响那一列。
  void Promise.all([admin.loadUsers(), admin.loadProviders(), admin.loadGitHostOptions(), admin.loadKeyUsage(), admin.loadRoles()]);
});

let lifecyclePoll: ReturnType<typeof setInterval> | null = null;
watch(
  () => admin.users.some((user) =>
    user.onboarding?.state === 'pending' || user.onboarding?.state === 'running'
    || user.offboarding?.state === 'pending' || user.offboarding?.state === 'running'),
  (active) => {
    if (active && lifecyclePoll === null) {
      lifecyclePoll = setInterval(() => {
        // issue #1213：轮询**只刷当前页**（同搜索词、同页码、同每页条数），不重置页码也不丢状态。
        if (!admin.usersLoading) void admin.refreshUsers();
      }, 3000);
    } else if (!active && lifecyclePoll !== null) {
      clearInterval(lifecyclePoll);
      lifecyclePoll = null;
    }
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  if (lifecyclePoll !== null) clearInterval(lifecyclePoll);
  lifecyclePoll = null;
  if (searchTimer !== null) clearTimeout(searchTimer);
  searchTimer = null;
  if (admin.totpOnce) admin.dismissTotpOnce();
});
</script>

<template>
  <!-- issue #923：这里**不能**留 `max-w-5xl`（1024px）。下方表格的 `min-width: 1150px` 是 #817 实测定的
       「中英两趟 11 列都不折行」下限；容器上限卡在 1024 ⇒ 1024 < 1150，两者永远打架约 126px，
       **任何**视口都得横滚才点得到「操作」列，#818 的 210px 侧栏又吃掉一档。
       现在宽屏把内容区上限放开到 1400。换算口径（别把上限当成「视口要多宽」）：
       不横滚需要 `视口 − 侧栏 210 − 内边距/滚动条约 26 ≥ 1150` ⇒ **视口约 ≥ 1386px**；
       而 1400 这个上限要到约 **1636px** 视口才真正生效（再宽的屏幕上表格宽度停在上限）。
       900–1385px 这段窄桌面视口**仍会横滚**（11 列在 ~1100px 内容宽里装不下，而 #817 明确禁止拆行）——
       这是刻意口径：宽屏不滚、窄屏由 `data-test="user-table-scroll"` 容器自己滚、页面本身不横溢。 -->
  <section class="mx-auto w-full max-w-[1400px]">
    <header class="mb-3 flex flex-wrap items-center gap-3">
      <h2 class="text-base font-semibold">{{ t('admin.fde.sectionTitle') }}</h2>
      <div class="ml-auto flex w-full flex-wrap items-center gap-2 sm:w-auto">
        <label class="relative min-w-0 flex-1 sm:w-64 sm:flex-none">
          <span class="sr-only">{{ t('admin.fde.searchPlaceholder') }}</span>
          <span aria-hidden="true" class="absolute left-2 top-1/2 -translate-y-1/2 text-black/45">🔍</span>
          <input
            v-model="searchTerm"
            data-test="user-search"
            type="search"
            class="w-full rounded-md border border-black/20 py-1.5 pl-8 pr-2 text-sm"
            :placeholder="t('admin.fde.searchPlaceholder')"
            @input="onSearchInput"
          >
        </label>
        <button
          type="button"
          data-test="open-add-user"
          class="shrink-0 rounded-md bg-brand px-2.5 py-1.5 text-sm text-white hover:bg-brand-hover"
          @click="showAddUser = true"
        >{{ t('admin.fde.createUser') }}</button>
      </div>
    </header>

    <p v-if="admin.fdeErr" class="syserr mb-2 flex flex-wrap items-center gap-2" role="alert">
      <span>{{ admin.fdeErr }}</span>
      <button
        type="button"
        data-test="retry-users"
        class="rounded border border-current px-2 py-0.5 text-xs hover:bg-black/5"
        @click="admin.loadUsers()"
      >{{ t('common.retry') }}</button>
    </p>

    <!-- issue #1213 第一片：后端 `key-usage` 会明说「这是部分结果（网关 key 没取完）」。
         不说的话，一列缺钥匙的 `—` 会被读成「真的没花钱」——钱的事不能含糊。 -->
    <p
      v-if="admin.keyUsageTruncated"
      data-test="key-usage-truncated"
      class="mb-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs text-amber-800"
      role="status"
    >{{ t('admin.fde.keyUsageTruncated') }}</p>

    <div data-test="user-list" class="rounded-lg border border-black/10 bg-white">
      <div
        v-if="!admin.usersLoaded && admin.usersLoading"
        data-test="user-skeleton"
        :aria-label="t('admin.fde.loadingUsers')"
      >
        <div v-for="n in 3" :key="n" class="flex h-12 items-center gap-4 border-b border-black/10 px-4 last:border-b-0">
          <span class="h-3 w-24 animate-pulse rounded bg-black/10"></span>
          <span class="h-3 w-32 animate-pulse rounded bg-black/10"></span>
          <span class="h-3 w-14 animate-pulse rounded bg-black/10"></span>
          <span class="h-3 w-20 animate-pulse rounded bg-black/10"></span>
          <span class="h-3 w-16 animate-pulse rounded bg-black/10"></span>
        </div>
      </div>

      <!-- issue #1213 第一片：搜索现在走服务端 ⇒ 空结果分两种（「一个用户都没有」vs「搜索没命中」）：
           判据取 `admin.usersQuery`（当前已加载列表对应的搜索词），不能只看 `users.length === 0`——
           否则搜一个不存在的词会弹出「还没有用户，去建一个」的误导空态。 -->
      <div v-else-if="admin.usersLoaded && admin.users.length === 0 && admin.usersQuery.trim() === ''" class="px-4 py-10 text-center">
        <p class="muted">{{ t('admin.fde.emptyUsers') }}</p>
        <button
          type="button"
          class="mt-3 rounded-md bg-brand px-3 py-1.5 text-sm text-white hover:bg-brand-hover"
          @click="showAddUser = true"
        >{{ t('admin.fde.createUser') }}</button>
      </div>

      <div v-else-if="admin.usersLoaded && admin.users.length === 0" class="px-4 py-8 text-center muted">
        {{ t('admin.fde.searchEmpty') }}
      </div>

      <!-- issue #817 步 4（版式总则）：窄屏**整表横滚**，而不是把列拆行。
           容器 `overflow-x-auto` + 表 `min-width: 1150px`（中英两趟都不折行的实测下限）：
           窄屏时页面本身不横溢（滚的是表），宽屏时 `w-full` 照旧撑满。
           `table-fixed` **保留**：去掉它以后浏览器会按内容重算列宽，`colgroup` 的百分比与 `min-width`
           就变成两套规则打架（实测：英文趟里「Provisioning」把显示名列顶宽、操作列被挤到折行）。
           口径：`table-fixed`（列宽只听 colgroup）+ `min-width`（整张表的下限）+ 全表单行（见末尾 `<style>`）。 -->
      <div
        v-else-if="admin.usersLoaded"
        data-test="user-table-scroll"
        class="table-scroll user-table-scroll overflow-x-auto"
      >
      <table data-test="user-table" class="w-full table-fixed text-left text-sm" style="min-width: 1150px">
          <colgroup>
            <!-- issue #800：新增「周期 / 用量」列；#828 再加「默认语言」列（现 11 列，百分比总和必须 = 100）。
                 用量列给 10%（真机 e2e：8% 时表头「周期 / 用量」被挤到换行，中文还拆断了「用量」）。
                 #817 步 4 重排（**语义与列序一个没动，只是数值**，总和仍 = 100）：
                 登录名 11 / 显示名 8 / 角色 6 / 默认语言 7 / FDE 10 / MFA 4 / 状态 8 / 工位 10 /
                 周期·用量 9 / 最后活动 14 / 操作 13。窄的那些列（MFA 4、角色 6）只能装一个符号 / 一个短词，
                 宽的那些（最后活动 14）要装两个时间行 —— 在 `min-width: 1150px` 上它们各自都装得下。 -->
            <col class="w-[11%]">
            <col class="w-[8%]">
            <col class="w-[6%]">
            <col class="w-[7%]">
            <col class="w-[10%]">
            <col class="w-[4%]">
            <col class="w-[8%]">
            <col class="w-[10%]">
            <col class="w-[9%]">
            <col class="w-[14%]">
            <col class="w-[13%]">
          </colgroup>
          <thead class="border-b border-black/10 bg-black/[0.025] text-xs text-black/55">
            <tr>
              <th scope="col" class="px-3 py-2 font-medium">{{ t('admin.fde.colLogin') }}</th>
              <th scope="col" class="px-3 py-2 font-medium">{{ t('admin.fde.colDisplayName') }}</th>
              <th scope="col" class="px-3 py-2 font-medium">{{ t('admin.fde.colRole') }}</th>
              <th scope="col" class="px-3 py-2 font-medium">{{ t('admin.fde.colDefaultLanguage') }}</th>
              <th scope="col" class="px-3 py-2 font-medium">{{ t('admin.fde.colFde') }}</th>
              <th scope="col" class="px-3 py-2 font-medium">{{ t('admin.fde.colMfa') }}</th>
              <th scope="col" class="px-3 py-2 font-medium">{{ t('admin.fde.colStatus') }}</th>
              <th scope="col" class="px-3 py-2 font-medium">{{ t('admin.fde.colLifecycle') }}</th>
              <th scope="col" class="px-3 py-2 font-medium">{{ t('admin.fde.colPeriodUsage') }}</th>
              <th scope="col" class="px-3 py-2 font-medium">{{ t('admin.fde.lastActivity') }}</th>
              <th scope="col" class="px-3 py-2 font-medium">{{ t('admin.fde.colActions') }}</th>
            </tr>
          </thead>
          <tbody>
            <template v-for="user in filteredUsers" :key="user.id">
              <tr
                data-test="user-row"
                class="border-b border-black/10"
                :class="user.fde_name_drift?.ok === false ? 'border-l-4 border-l-red-500 bg-red-50/40' : ''"
              >
                <td class="px-3 py-2.5 font-mono font-medium">
                  <!-- issue #648：登录名旁一个 `!`，点开展漂移原因。颜色不是唯一信号：还有 `!` 图标
                       + aria-label/title + 可展开的文字原因（反向判据：仅 ok===false 才渲染）。 -->
                  <div class="flex items-center gap-1.5">
                    <span class="truncate" :title="user.login">{{ user.login }}</span>
                    <button
                      v-if="user.fde_name_drift?.ok === false"
                      type="button"
                      data-test="fde-drift-toggle"
                      class="shrink-0 rounded-full border border-red-500 px-1.5 text-xs leading-tight text-red-600 hover:bg-red-50"
                      :aria-label="t('admin.fde.fdeNameDriftTitle')"
                      :title="t('admin.fde.fdeNameDriftTitle')"
                      @click.stop="toggleDrift(user.id)"
                    >!</button>
                  </div>
                </td>
                <td class="truncate px-3 py-2.5 text-black/65" :title="user.display_name ?? user.login">
                  {{ user.display_name || user.login }}
                </td>
                <td class="px-3 py-2.5">
                  <span class="inline-flex rounded-full border border-black/20 px-2 py-0.5 text-xs text-black/70">
                    {{ roleLabel(user) }}
                  </span>
                </td>
                <!-- #828 + 工单 261214-21：默认语言列。迁移 0058 起库里 NOT NULL，`null` / 缺键 / 脏值一律按平台默认 zh-CN 渲染（不再有「跟随浏览器」档）。 -->
                <td class="truncate px-3 py-2.5" data-test="user-locale-cell">
                  <!-- 工单 261214-21：库里已 NOT NULL；旧数据/缺键按平台默认 zh-CN 渲染（不再有第三档）。 -->
                  <span>{{ user.locale === 'en' ? t('admin.fde.localeEn') : t('admin.fde.localeZh') }}</span>
                </td>
                <td class="truncate px-3 py-2.5">
                  <span v-if="user.fde_name" class="max-w-full truncate">{{ user.fde_name }}</span>
                  <span v-else class="text-black/35">—</span>
                </td>
                <td class="px-3 py-2.5">
                  <span :aria-label="user.totp_enabled ? t('admin.fde.mfaEnabled') : t('admin.fde.mfaDisabled')">
                    {{ user.totp_enabled ? '✓' : '—' }}
                  </span>
                </td>
                <td class="px-3 py-2.5">
                  <!-- issue #817 步 2：去装饰点，改**形状**（`✓` / `◌` / `⊘`）。
                       理由：绿色在这张表里是**合法取值**（活跃就是绿，不是「读数缺失的兜底色」），
                       所以下面不能再靠「加深 / 变浅」补语义 —— 颜色已经名草有主。
                       能补语义的是**字符形状**：勾（通过）/ 虚线圆（暂停、待定）/ 斜标（不该发生），
                       它们在色弱、灰阶、黑白打印下仍然可分；旧版的 `●`/`○` 在灰阶下是同一个圆。
                       圆点只留在「状态与圆点分离」的地方（号池占用、在线状态），这张表不留。 -->
                  <span v-if="user.status === 'active'" class="inline-flex items-center gap-1.5 text-green-700">
                    <span aria-hidden="true">✓</span>{{ t('admin.fde.statusActive') }}
                  </span>
                  <span v-else-if="user.status === 'disabled'" class="inline-flex items-center gap-1.5 text-black/50">
                    <span aria-hidden="true">◌</span>{{ t('admin.fde.statusDisabled') }}
                  </span>
                  <span v-else class="inline-flex items-center gap-1.5 text-black/50">
                    <span aria-hidden="true">⊘</span>{{ t('admin.fde.statusAwaitingCredential') }}
                  </span>
                </td>
                <!-- issue #817 步 1：生命周期两格合一（详见 script 里 `seatCell` 的注释）：
                     一个答案、一行字、重试按钮同行。形状全靠 `seatCell()` 算，模板只负责渲染。 -->
                <td class="px-2 py-2.5" data-test="seat-cell">
                  <!-- ⚠ 外层必须是 `div` 不是 `span`：既有用例用 `td.find('span')` 取「那一行的状态字」，
                       外层再套一个 span 会抢中选中（title 拿到 undefined）。 -->
                  <div class="flex items-center gap-1 whitespace-nowrap">
                    <span
                      :data-test="seatCell(user).anchor"
                      :class="seatCell(user).cls"
                      :title="seatCell(user).title"
                      class="min-w-0 truncate"
                    >{{ seatCell(user).text }}</span>
                    <button
                      v-if="seatCell(user).retryOnboarding"
                      type="button"
                      data-test="retry-onboarding"
                      class="shrink-0 rounded border border-black/15 px-1 py-0.5 text-xs hover:bg-black/5 disabled:opacity-50"
                      :disabled="onboardingBusyId !== null"
                      @click.stop="retryOnboarding(user)"
                    >{{ t('admin.fde.retryOnboarding') }}</button>
                    <button
                      v-if="seatCell(user).retryOffboarding"
                      type="button"
                      data-test="retry-offboarding"
                      class="shrink-0 rounded border border-black/15 px-1 py-0.5 text-xs hover:bg-black/5 disabled:opacity-50"
                      :disabled="offboardingBusyId !== null"
                      @click.stop="retryOffboarding(user)"
                    >{{ t('admin.fde.retryOffboarding') }}</button>
                  </div>
                </td>
                <td class="px-3 py-2.5">
                  <span
                    :data-test="`user-usage-${usageCell(user).kind}`"
                    :class="usageCell(user).muted ? 'text-black/35' : ''"
                    :title="usageCell(user).title"
                  >{{ usageCell(user).text }}</span>
                </td>
                <td class="truncate px-3 py-2.5">
                  <!-- issue #497（迁移 0031）：两行同格——主行是「最后活动」（最近一次用户输入），
                       副行小字是「登录于 …」。两条时间线各说各话，所以活动那一行**不**跟着登录变。
                       列序账：#800 在本格左边插了「周期 / 用量」⇒ 本格是第 9 格（colgroup / th 共 10 格）。 -->
                  <div class="flex flex-col">
                    <span
                      data-test="user-activity-main"
                      class="block truncate"
                      :class="user.last_activity_at ? '' : 'text-black/35'"
                      :title="formatLastActivity(user.last_activity_at)"
                    >{{ formatLastActivity(user.last_activity_at) }}</span>
                    <!-- 从未登录 ⇒ 整行不渲染（而不是显示「登录于 从未登录」这种病句）。 -->
                    <!-- ⚠ `:title` 是**真机 e2e 抓到的回归**补回来的（M5）：旧形态整格带 title，两行化之后
                         副行被列宽截断成「登录于 2026/11/12,…」而 hover 什么也给不出 ⇒ 「看全文」这个既有能力
                         丢了。title 与显示文本**同一个 t() 调用同一时间源**（`last_login_at`），
                         所以 hover 出来的就是被截断的那一行全文，不会跟显示值漂（也不许拿活动时间去填）。 -->
                    <span
                      v-if="user.last_login_at"
                      data-test="user-login-sub"
                      class="block truncate text-xs text-black/45"
                      :title="t('admin.fde.loginAt', { time: formatLastLogin(user.last_login_at) })"
                    >{{ t('admin.fde.loginAt', { time: formatLastLogin(user.last_login_at) }) }}</span>
                  </div>
                </td>
                <td class="px-2 py-2">
                  <div class="flex flex-wrap items-center justify-end gap-1">
                    <!-- issue #817 步 5（用户拍板的口径变更）：这一列（操作列）改**纯图标**，
                         不再放可见文字。语义分两层承载：`aria-label` 是**可靠**的那层（读屏与辅助技术都读它）；
                         `title` 只覆盖**桌面鼠标悬停**——键盘聚焦与触屏拿不到它（原生 title 的固有限制），
                         所以别把「有 title」当成「发现性已解决」。文案都取完整 t()（会话/文件、启用/停用、编辑）。
                         ⚠ 这是用户对**这一列**的专门决定：#817 原来定的「图标必须配文字」在
                         其它地方（侧栏、弹窗、顶栏）仍然适用，只在用户表这一列不再适用。emoji 仍不算图标。 -->
                    <router-link
                      v-if="user.fde_name"
                      data-test="seat-content-link"
                      :to="{ name: 'admin-seat-content', query: { fde: user.fde_name } }"
                      :aria-label="t('admin.seatContent.fromUsersLink')"
                      :title="t('admin.seatContent.fromUsersLink')"
                      class="inline-flex items-center gap-1 rounded-md border border-black/15 px-2 py-1 text-xs hover:bg-black/5"
                    ><AppIcon name="folder" /></router-link>
                    <!-- 启用 / 停用（#817 步 5）：改纯图标。它是这一行唯一的危险动作（停用 ⇒ 立刻把人推出工位），
                         所以**两个方向用两张不同图标**：停用用 `pause`、启用用 `play`；危险方向（停用，即当前是启用态）
                         额外上红色（`text-red-600` 白底约 4.8:1；边框用 `border-red-500`（约 3.4:1）而不是 red-300——后者约 2:1，
                         作控件边界太淡；`hover:bg-red-50` 只是极轻的底色提示，不承担语义）。
                         busy 时 `disabled:opacity-50` 会整体淡化（含红色），那是禁用态，可接受。
                         ⚠ 颜色不许是唯一信号：图标形状（pause vs play）+ `aria-label`/`title` 全词同时存在，
                         色弱/黑白屏/读屏都不靠颜色也能区分两个动作。启用（非破坏）保持中性不给红。 -->
                    <button
                      v-if="!user.offboarding"
                      type="button"
                      data-test="toggle-user-status"
                      class="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs disabled:opacity-50"
                      :class="user.status === 'disabled' ? 'border-black/15 hover:bg-black/5' : 'text-red-600 border-red-500 hover:bg-red-50'"
                      :disabled="busyUserId !== null"
                      :aria-label="user.status === 'disabled' ? t('admin.fde.enableUser') : t('admin.fde.disableUser')"
                      :title="user.status === 'disabled' ? t('admin.fde.enableUser') : t('admin.fde.disableUser')"
                      @click.stop="toggleStatus(user)"
                    ><AppIcon :name="user.status === 'disabled' ? 'play' : 'pause'" /></button>
                    <button
                      type="button"
                      data-test="edit-user"
                      class="inline-flex items-center gap-1 rounded-md border border-black/15 px-2 py-1 text-xs hover:bg-black/5"
                      :aria-label="t('admin.fde.editAction')"
                      :title="t('admin.fde.editAction')"
                      @click.stop="openEditModal(user)"
                    ><AppIcon name="pencil" /></button>
                  </div>
                </td>
              </tr>
              <!-- issue #648：点开 `!` 后列每条漂移原因（同 rowErrors 那种跨 11 列整行展开，
                   只在 `ok===false` 且已展开时出现）。 -->
              <tr v-if="user.fde_name_drift?.ok === false && driftOpen[user.id]" class="border-b border-black/10 bg-red-50/40">
                <td colspan="11" class="user-msg-cell px-3 py-1.5 text-xs text-red-700">
                  <p class="font-medium">{{ t('admin.fde.fdeNameDriftReasons') }}</p>
                  <ul class="mt-1 space-y-0.5">
                    <li v-for="(r, i) in user.fde_name_drift?.reasons ?? []" :key="i" data-test="fde-drift-reason">
                      {{ t('admin.fde.fdeNameDriftRow', { table: r.table, expected: r.expected, actual: r.actual }) }}
                    </li>
                  </ul>
                </td>
              </tr>
              <tr v-if="rowErrors[user.id] || rowMessages[user.id]" class="border-b border-black/10">
                <!-- 全表单行的**唯一例外**（见末尾 `<style>`）：这是跨 11 列的整行消息，不是数据列。
                     不让它折行 ⇒ 一句长错误会把整张表顶到横向滚动（错误反而须滚动才看全）。 -->
                <td colspan="11" class="user-msg-cell px-3 py-1.5 text-xs">
                  <p v-if="rowErrors[user.id]" class="syserr" role="alert">{{ rowErrors[user.id] }}</p>
                  <p v-else class="text-green-700" role="status">{{ rowMessages[user.id] }}</p>
                </td>
              </tr>
            </template>
          </tbody>
        </table>
      </div><!-- /user-table-scroll（#817 步 4：整表横滚的容器） -->
      <!-- issue #1213：页码条（取代旧「加载更多」）。`usersTotal > 0` 才显示——
           越界页（items 空而 total 真）也保留页码条，否则管理员翻过头就无路可退。 -->
      <Pagination
        v-if="admin.usersLoaded && admin.usersTotal > 0"
        :page="admin.usersPage"
        :page_size="admin.usersPageSize"
        :total="admin.usersTotal"
        :total_pages="admin.usersTotalPages"
        :loading="admin.usersLoading"
        data-test="users-pagination"
        @update:page="onPageChange"
        @update:page-size="onPageSizeChange"
      />
    </div>
  </section>

  <ModalShell v-if="showAddUser" :label="t('admin.fde.addUserTitle')" @close="closeAddUser">
    <div class="flex items-center gap-2 border-b border-black/10 px-3 py-2">
      <h2 class="text-sm font-medium">{{ t('admin.fde.addUserTitle') }}</h2>
      <button
        type="button"
        :aria-label="t('common.close')"
        class="ml-auto shrink-0 rounded-md px-2 py-1 text-sm hover:bg-black/5"
        @click="closeAddUser"
      >✕</button>
    </div>
    <form data-test="add-user-form" class="grid gap-3 px-3 py-3" @submit.prevent="onAddUser">
      <label class="flex flex-col gap-1 text-xs text-black/55">
        {{ t('admin.fde.loginLabel') }}
        <input
          v-model="userForm.login"
          required
          autocomplete="off"
          pattern="[A-Za-z0-9][A-Za-z0-9._@+-]*"
          :title="t('admin.fde.loginCharsetHint')"
          class="rounded-md border border-black/20 px-2 py-1 text-sm"
        >
      </label>
      <label class="flex flex-col gap-1 text-xs text-black/55">
        {{ t('admin.fde.displayNameLabel') }}
        <input v-model="userForm.display_name" autocomplete="off" class="rounded-md border border-black/20 px-2 py-1 text-sm">
      </label>
      <div class="flex flex-col gap-1 text-xs text-black/55">
        <label for="new-user-password">{{ t('admin.fde.passwordLabel') }}</label>
        <div class="flex gap-2">
          <input
            id="new-user-password"
            v-model="userForm.password"
            type="text"
            required
            autocomplete="new-password"
            :placeholder="t('admin.fde.createPasswordPlaceholder')"
            class="min-w-0 flex-1 rounded-md border border-black/20 px-2 py-1 text-sm text-black"
          >
          <button
            type="button"
            data-test="generate-password"
            class="shrink-0 rounded-md border border-black/20 px-2 py-1 text-sm text-black hover:bg-black/5"
            @click="fillRandomPassword"
          >{{ t('admin.fde.randomPassword') }}</button>
        </div>
      </div>
      <label class="flex flex-col gap-1 text-xs text-black/55">
        {{ t('admin.fde.emailLabel') }}
        <input v-model="userForm.email" data-test="user-email" type="email" required autocomplete="email" class="rounded-md border border-black/20 px-2 py-1 text-sm">
      </label>
      <label class="flex flex-col gap-1 text-xs text-black/55">
        {{ t('admin.fde.fdeNameLabel') }}
        <input v-model="userForm.fde_name" data-test="user-fde-name" required placeholder="alice" autocomplete="off" class="rounded-md border border-black/20 px-2 py-1 text-sm">
      </label>
      <label class="flex flex-col gap-1 text-xs text-black/55">
        {{ t('admin.fde.gitHostLabel') }}
        <select v-model="userForm.git_host_id" data-test="new-user-git-host" required class="rounded-md border border-black/20 bg-white px-2 py-1 text-sm">
          <option disabled value="">{{ t('admin.fde.selectGitHost') }}</option>
          <option v-for="host in onboardableGitHosts" :key="host.id" :value="host.id">{{ host.name }} ({{ host.provider }})</option>
        </select>
        <span v-if="admin.gitHostOptionsLoading" data-test="git-host-options-loading" class="text-black/55" role="status">{{ t('admin.fde.loadingGitHosts') }}</span>
        <span v-else-if="admin.gitHostOptionsErr" data-test="git-host-options-error" class="syserr" role="alert">
          {{ t('admin.fde.gitHostsLoadError', { error: admin.gitHostOptionsErr }) }}
          <button type="button" data-test="retry-git-hosts" class="ml-1 underline" @click="admin.loadGitHostOptions()">{{ t('admin.fde.retryGitHosts') }}</button>
        </span>
        <span v-else-if="admin.gitHostOptionsLoaded && onboardableGitHosts.length === 0" class="text-amber-800">{{ t('admin.fde.noOnboardableGitHosts') }}</span>
      </label>
      <section class="grid gap-2 rounded-md border border-black/10 p-2" data-test="new-user-llm">
        <h3 class="text-xs font-medium text-black/70">{{ t('admin.fde.llmModelSection') }}</h3>
        <p v-if="admin.llmErr" class="syserr" role="alert">
          {{ t('admin.fde.llmCatalogError', { error: admin.llmErr }) }}
          <button type="button" class="ml-1 underline" @click="admin.loadProviders()">
            {{ t('admin.fde.retryLlmCatalog') }}
          </button>
        </p>
        <p v-else-if="!admin.providersLoaded" class="text-xs text-black/55" role="status">
          {{ t('admin.fde.loadingLlmCatalog') }}
        </p>
        <p v-else-if="onboardableLlmProviders.length === 0" class="text-xs text-amber-800" role="alert">
          {{ t('admin.fde.noOnboardableLlmModels') }}
        </p>
        <label class="flex flex-col gap-1 text-xs text-black/55">
          {{ t('admin.fde.llmProviderLabel') }}
          <select
            v-model="userForm.llm.provider_id"
            data-test="new-user-llm-provider"
            required
            :disabled="!admin.providersLoaded || Boolean(admin.llmErr) || onboardableLlmProviders.length === 0"
            class="rounded-md border border-black/20 bg-white px-2 py-1 text-sm"
          >
            <option disabled value="">{{ t('admin.fde.selectLlmProvider') }}</option>
            <option v-for="provider in onboardableLlmProviders" :key="provider.id" :value="provider.id">{{ provider.name }}</option>
          </select>
        </label>
        <label class="flex flex-col gap-1 text-xs text-black/55">
          {{ t('admin.fde.llmMainModelLabel') }}
          <select
            v-model="userForm.llm.main_model_id"
            data-test="new-user-main-model"
            required
            :disabled="!selectedNewLlmProvider || Boolean(admin.llmErr)"
            class="rounded-md border border-black/20 bg-white px-2 py-1 text-sm"
          >
            <option disabled value="">{{ t('admin.fde.selectLlmMainModel') }}</option>
            <option v-for="model in newMainModelOptions" :key="model.id" :value="model.id">
              {{ modelOptionLabel(model) }}
            </option>
          </select>
        </label>
        <label class="flex flex-col gap-1 text-xs text-black/55">
          {{ t('admin.fde.llmEmbeddingModelLabel') }}
          <select
            v-model="userForm.llm.embedding_model_id"
            data-test="new-user-embedding-model"
            :disabled="!selectedNewLlmProvider || Boolean(admin.llmErr)"
            class="rounded-md border border-black/20 bg-white px-2 py-1 text-sm"
          >
            <option value="">{{ t('admin.fde.llmModelNotConfigured') }}</option>
            <option v-for="model in newEmbeddingModelOptions" :key="model.id" :value="model.id">
              {{ modelOptionLabel(model) }}
            </option>
          </select>
        </label>
        <label class="flex flex-col gap-1 text-xs text-black/55">
          {{ t('admin.fde.llmVisionModelLabel') }}
          <select
            v-model="userForm.llm.vision_model_id"
            data-test="new-user-vision-model"
            :disabled="!selectedNewLlmProvider || Boolean(admin.llmErr)"
            class="rounded-md border border-black/20 bg-white px-2 py-1 text-sm"
          >
            <option value="">{{ t('admin.fde.llmModelNotConfigured') }}</option>
            <option v-for="model in newVisionModelOptions" :key="model.id" :value="model.id">
              {{ modelOptionLabel(model) }}
            </option>
          </select>
        </label>
      </section>
      <div class="flex flex-col gap-1 text-xs text-black/55">
        <label class="flex items-center gap-2">
          <input
            v-model="userForm.totpEnabled"
            data-test="user-totp-enabled"
            type="checkbox"
            class="rounded border-black/20"
          >
          {{ t('admin.fde.totpEnabledOpt') }}
        </label>
        <p>{{ t('admin.fde.totpEnabledHint') }}</p>
      </div>
      <p v-if="admin.fdeErr" class="syserr" role="alert">{{ admin.fdeErr }}</p>
      <div class="flex gap-2">
        <button
          type="submit"
          :disabled="!canSubmitAddUser"
          class="flex-1 rounded-md bg-brand px-2.5 py-1 text-sm text-white hover:bg-brand-hover disabled:opacity-50"
        >{{ t('admin.fde.addUser') }}</button>
        <button
          type="button"
          class="flex-1 rounded-md border border-black/20 px-2.5 py-1 text-sm hover:bg-black/5"
          @click="closeAddUser"
        >{{ t('common.cancel') }}</button>
      </div>
    </form>
  </ModalShell>

  <ModalShell
    v-if="showTotp && admin.totpOnce"
    :label="admin.totpOnce.purpose === 'enrolled'
      ? t('admin.fde.totpEnrollTitle')
      : admin.totpOnce.purpose === 'reactivated'
        ? t('admin.fde.totpReactivatedTitle')
        : t('admin.fde.totpTitle')"
    dialog-class="max-h-[90vh] overflow-y-auto md:w-[32rem]"
    @close="ignoreTotpDismiss"
  >
    <div class="flex items-center gap-2 border-b border-black/10 px-3 py-2">
      <h2 class="text-sm font-medium">
        {{ admin.totpOnce.purpose === 'enrolled'
          ? t('admin.fde.totpEnrollTitle')
          : admin.totpOnce.purpose === 'reactivated'
            ? t('admin.fde.totpReactivatedTitle')
            : t('admin.fde.totpTitle') }}
      </h2>
    </div>
    <div data-test="totp-box" class="grid gap-3 p-3 text-[0.85rem]">
      <img :src="admin.totpOnce.qr" :alt="t('admin.fde.qrAlt')" class="my-1 block h-48 w-48" style="image-rendering: pixelated">
      <i18n-t v-if="admin.totpOnce.purpose === 'created'" keypath="admin.fde.totpCreated" tag="div" scope="global">
        <template #login><b>{{ admin.totpOnce.login }}</b></template>
        <template #onlyOnce><b>{{ t('admin.fde.totpOnlyOnce') }}</b></template>
      </i18n-t>
      <i18n-t v-else-if="admin.totpOnce.purpose === 'reactivated'" keypath="admin.fde.totpReactivated" tag="div" scope="global">
        <template #login><b>{{ admin.totpOnce.login }}</b></template>
        <template #onlyOnce><b>{{ t('admin.fde.totpOnlyOnce') }}</b></template>
      </i18n-t>
      <i18n-t v-else keypath="admin.fde.totpEnrolled" tag="div" scope="global">
        <template #login><b>{{ admin.totpOnce.login }}</b></template>
        <template #onlyOnce><b>{{ t('admin.fde.totpOnlyOnce') }}</b></template>
      </i18n-t>
      <div>
        <div class="mb-1">{{ t('admin.fde.otpauthUri') }}</div>
        <div class="flex items-start gap-2">
          <code class="min-w-0 flex-1 break-all select-all">{{ admin.totpOnce.uri }}</code>
          <button
            type="button"
            data-test="copy-totp-uri"
            class="shrink-0 rounded border border-black/20 px-2 py-1 text-xs hover:bg-black/5"
            @click="copyTotpValue('uri', admin.totpOnce.uri)"
          >{{ copiedTotpValue === 'uri' ? t('common.copied') : t('common.copy') }}</button>
        </div>
      </div>
      <div>
        <div class="mb-1">{{ t('admin.fde.totpSecret') }}</div>
        <div class="flex items-start gap-2">
          <code class="min-w-0 flex-1 break-all select-all">{{ admin.totpOnce.secret }}</code>
          <button
            type="button"
            data-test="copy-totp-secret"
            class="shrink-0 rounded border border-black/20 px-2 py-1 text-xs hover:bg-black/5"
            @click="copyTotpValue('secret', admin.totpOnce.secret)"
          >{{ copiedTotpValue === 'secret' ? t('common.copied') : t('common.copy') }}</button>
        </div>
      </div>
      <p v-if="totpCopyError" class="syserr" role="alert">{{ totpCopyError }}</p>
      <p>{{ t('admin.fde.nextStep') }}</p>
      <p v-if="copiedTotpValue" class="text-sm text-green-700" role="status">{{ t('admin.fde.copiedFeedback') }}</p>
      <button
        type="button"
        data-test="totp-saved"
        class="w-full rounded-md bg-brand px-2.5 py-2 text-sm text-white hover:bg-brand-hover"
        @click="closeTotp"
      >{{ t('admin.fde.totpSaved') }}</button>
    </div>
  </ModalShell>

  <ModalShell
    v-if="editModalOpen && editUser"
    data-test="user-edit-modal"
    :label="t('admin.fde.editUserTitle')"
    dialog-class="flex max-h-[90vh] flex-col overflow-y-auto md:w-[40rem]"
    @close="closeEditModal"
  >
    <header class="flex shrink-0 items-center gap-3 border-b border-black/10 px-3 py-2">
      <div class="min-w-0">
        <h2 class="truncate text-sm font-medium">{{ t('admin.fde.editUserTitle') }}</h2>
        <p class="truncate text-xs text-black/55">{{ editUser.login }}</p>
      </div>
      <button
        type="button"
        :aria-label="t('common.close')"
        class="ml-auto shrink-0 rounded-md px-2 py-1 text-sm hover:bg-black/5"
        @click="closeEditModal"
      >✕</button>
    </header>
    <div role="tablist" class="flex shrink-0 flex-wrap gap-1 border-b border-black/10 px-3 py-2">
      <button
        id="edit-tab-profile"
        type="button"
        role="tab"
        data-test="edit-tab-profile"
        :aria-selected="editTab === 'profile'"
        aria-controls="edit-panel-profile"
        :class="editTab === 'profile' ? 'border-black/30 bg-black/5 font-medium' : 'border-transparent hover:bg-black/5'"
        class="rounded-md border px-2.5 py-1.5 text-sm"
        @click="editTab = 'profile'"
      >{{ t('admin.fde.editTabProfile') }}</button>
      <button
        id="edit-tab-security"
        type="button"
        role="tab"
        data-test="edit-tab-security"
        :aria-selected="editTab === 'security'"
        aria-controls="edit-panel-security"
        :class="editTab === 'security' ? 'border-black/30 bg-black/5 font-medium' : 'border-transparent hover:bg-black/5'"
        class="rounded-md border px-2.5 py-1.5 text-sm"
        @click="editTab = 'security'"
      >{{ t('admin.fde.editTabSecurity') }}</button>
      <button
        id="edit-tab-mfa"
        type="button"
        role="tab"
        data-test="edit-tab-mfa"
        :aria-selected="editTab === 'mfa'"
        aria-controls="edit-panel-mfa"
        :class="editTab === 'mfa' ? 'border-black/30 bg-black/5 font-medium' : 'border-transparent hover:bg-black/5'"
        class="rounded-md border px-2.5 py-1.5 text-sm"
        @click="editTab = 'mfa'"
      >{{ t('admin.fde.editTabMfa') }}</button>
      <button
        id="edit-tab-llm"
        type="button"
        role="tab"
        data-test="edit-tab-llm"
        :aria-selected="editTab === 'llm'"
        aria-controls="edit-panel-llm"
        :class="editTab === 'llm' ? 'border-black/30 bg-black/5 font-medium' : 'border-transparent hover:bg-black/5'"
        class="rounded-md border px-2.5 py-1.5 text-sm"
        @click="editTab = 'llm'"
      >{{ t('admin.fde.editTabLlm') }}</button>
      <button
        id="edit-tab-ports"
        type="button"
        role="tab"
        data-test="edit-tab-ports"
        :aria-selected="editTab === 'ports'"
        aria-controls="edit-panel-ports"
        :class="editTab === 'ports' ? 'border-black/30 bg-black/5 font-medium' : 'border-transparent hover:bg-black/5'"
        class="rounded-md border px-2.5 py-1.5 text-sm"
        @click="openPortsTab"
      >{{ t('admin.fde.editTabPorts') }}</button>
      <button
        id="edit-tab-danger"
        type="button"
        role="tab"
        data-test="edit-tab-danger"
        :aria-selected="editTab === 'danger'"
        aria-controls="edit-panel-danger"
        :class="editTab === 'danger' ? 'border-black/30 bg-black/5 font-medium' : 'border-transparent hover:bg-black/5'"
        class="rounded-md border px-2.5 py-1.5 text-sm"
        @click="editTab = 'danger'"
      >{{ t('admin.fde.editTabDanger') }}</button>
    </div>

    <div class="min-h-0 flex-1 overflow-y-auto p-3">
      <section
        id="edit-panel-profile"
        v-show="editTab === 'profile'"
        role="tabpanel"
        tabindex="0"
        data-test="edit-panel-profile"
        aria-labelledby="edit-tab-profile"
        class="rounded-lg border border-black/10 p-3"
      >
        <h3 class="mb-2 font-semibold">{{ t('admin.fde.basicProfileSection') }}</h3>
        <form data-test="user-profile-form" class="grid gap-3" @submit.prevent="saveProfile">
          <label class="flex flex-col gap-1 text-xs text-black/55">
            {{ t('admin.fde.displayNameLabel') }}
            <input v-model="editForm.display_name" autocomplete="off" class="rounded-md border border-black/20 px-2 py-1.5 text-sm text-black">
          </label>
          <label class="flex flex-col gap-1 text-xs text-black/55">
            {{ t('admin.fde.emailLabel') }}
            <input
              v-model="editForm.email"
              data-test="edit-email"
              type="email"
              autocomplete="off"
              placeholder="user@example.com"
              class="rounded-md border border-black/20 px-2 py-1.5 text-sm text-black"
            >
          </label>
          <label class="flex flex-col gap-1 text-xs text-black/55">
            {{ t('admin.fde.colRole') }}
            <select
              v-model="editForm.role_id"
              data-test="edit-role"
              class="rounded-md border border-black/20 bg-white px-2 py-1.5 text-sm text-black"
            >
              <option v-for="r in roleOptions" :key="r.id" :value="r.id">{{ r.display_name || r.name }}</option>
            </select>
          </label>
          <label class="flex flex-col gap-1 text-xs text-black/55">
            {{ t('admin.fde.fdeNameLabel') }}
            <input v-model="editForm.fde_name" autocomplete="off" class="rounded-md border border-black/20 px-2 py-1.5 text-sm text-black">
          </label>
          <!-- #828 + 工单 261214-21：默认语言两档（`'zh-CN'` / `'en'`）。迁移 0058 取消「跟随浏览器」这一档
               ⇒ 表单不再有绑定 `:value="null"` 的选项，写侧 `null` 会被 400 拒。 -->
          <label class="flex flex-col gap-1 text-xs text-black/55">
            {{ t('admin.fde.defaultLanguageLabel') }}
            <select
              v-model="editForm.locale"
              data-test="edit-locale"
              class="rounded-md border border-black/20 bg-white px-2 py-1.5 text-sm text-black"
            >
              <!-- 工单 261214-21（用户 2026-12-14 拍板）：**取消「跟随浏览器」**——必须选一个语言。
                   那一档在 agent 侧等于「没有语言指令」（run 里没有浏览器），中文提问会被英文平台文档带走。 -->
              <option value="zh-CN">{{ t('admin.fde.localeZh') }}</option>
              <option value="en">{{ t('admin.fde.localeEn') }}</option>
            </select>
            <span class="text-xs text-black/45">{{ t('admin.fde.defaultLanguageHint') }}</span>
          </label>
          <p v-if="profileError" class="syserr" role="alert">{{ profileError }}</p>
          <p v-if="profileMessage" class="text-sm text-green-700" role="status">{{ profileMessage }}</p>
          <button
            type="submit"
            :disabled="profileBusy"
            class="justify-self-end rounded-md bg-brand px-3 py-1.5 text-sm text-white disabled:opacity-50"
          >{{ t('admin.fde.updateProfile') }}</button>
        </form>
        <section v-if="editUser?.onboarding" data-test="profile-onboarding" class="mt-4 grid gap-2 border-t border-black/10 pt-3 text-sm">
          <h4 class="font-semibold">{{ t('admin.fde.colOnboarding') }}</h4>
          <p>{{ t(`admin.fde.onboarding.${editUser.onboarding.state}`) }}</p>
          <p v-if="onboardingErrorText(editUser.onboarding)" class="break-words text-red-700" :title="onboardingErrorText(editUser.onboarding)">
            {{ onboardingErrorText(editUser.onboarding) }}
          </p>
          <button
            v-if="editUser.onboarding.state === 'failed' && !editUser.offboarding"
            type="button"
            data-test="retry-onboarding-profile"
            class="justify-self-start rounded-md border border-black/20 px-2.5 py-1 text-sm hover:bg-black/5 disabled:opacity-50"
            :disabled="onboardingBusyId !== null"
            @click="retryOnboarding(editUser)"
          >{{ t('admin.fde.retryOnboarding') }}</button>
        </section>
        <section v-if="editUser?.offboarding" data-test="profile-offboarding" class="mt-4 grid gap-2 border-t border-black/10 pt-3 text-sm">
          <h4 class="font-semibold">{{ t('admin.fde.offboardingTitle') }}</h4>
          <p>{{ t(`admin.fde.offboarding.${editUser.offboarding.state}`) }}
            <span v-if="editUser.offboarding.step"> · {{ t(`admin.fde.offboardingSteps.${editUser.offboarding.step}`) }}</span>
          </p>
          <p v-if="editUser.offboarding.workspace_purge_after">
            {{ t('admin.fde.workspacePurgeAfter', { date: formatLastLogin(editUser.offboarding.workspace_purge_after) }) }}
          </p>
          <p v-if="editUser.offboarding.error" class="break-words text-red-700" :title="workflowErrorText(editUser.offboarding)">
            {{ workflowErrorText(editUser.offboarding) }}
          </p>
          <button
            v-if="editUser.offboarding.state === 'failed'"
            type="button"
            data-test="retry-offboarding-profile"
            class="justify-self-start rounded-md border border-black/20 px-2.5 py-1 text-sm hover:bg-black/5 disabled:opacity-50"
            :disabled="offboardingBusyId !== null"
            @click="retryOffboarding(editUser)"
          >{{ t('admin.fde.retryOffboarding') }}</button>
        </section>
      </section>

      <section
        id="edit-panel-security"
        v-show="editTab === 'security'"
        role="tabpanel"
        tabindex="0"
        data-test="edit-panel-security"
        aria-labelledby="edit-tab-security"
        class="space-y-3"
      >
        <section class="rounded-lg border border-black/10 p-3">
          <h3 class="font-semibold">{{ t('admin.fde.resetPasswordTitle') }}</h3>
          <p class="mt-1 text-sm text-black/65">{{ t('admin.fde.resetPasswordHint') }}</p>
          <form data-test="user-password-form" class="mt-3 grid gap-3" @submit.prevent="submitPasswordReset">
            <label class="flex flex-col gap-1 text-xs text-black/55">
              {{ t('admin.fde.newPassword') }}
              <input v-model="resetPasswordValue" type="password" required autocomplete="new-password" class="rounded-md border border-black/20 px-2 py-1.5 text-sm text-black">
            </label>
            <p v-if="passwordError" class="syserr" role="alert">{{ passwordError }}</p>
            <p v-if="passwordMessage" class="text-sm text-green-700" role="status">{{ passwordMessage }}</p>
            <button
              type="submit"
              :disabled="passwordBusy"
              class="justify-self-end rounded-md border border-black/20 px-3 py-1.5 text-sm hover:bg-black/5 disabled:opacity-50"
            >{{ t('admin.fde.submitPasswordReset') }}</button>
          </form>
        </section>

        <!-- 2026-11-09（#472 片 A）：per-user「文件上传」开关（迁移 0029）。与上面两块对称：单独保存、单独反馈。
             **三态**：DTO 缺键 ⇒ 勾选框禁用 + 显示「未知」+ 保存禁用（不得折叠成「已关闭」，评审 blocker 3）。
             服务端 403 才是真正的闸门（片 B）——这里只是入口与授权位。 -->
        <section class="rounded-lg border border-black/10 p-3" data-test="file-upload-section">
          <h3 class="font-semibold">{{ t('admin.fde.fileUploadSection') }}</h3>
          <p class="mt-1 text-sm text-black/65">{{ t('admin.fde.fileUploadHint') }}</p>
          <!-- 工单 feat-261110-03：控制件回到普通勾选框（用户的原话是「用checkbox吧，两个checkbox就行」）。
               三态判据一字未改：缺键 ⇒ 勾选框禁用 + 「未知」文案 + 保存禁用（`fileUploadDraft` 那个写入面
               把「未知」读成未勾选，配合 disabled 不拿猜值提交）。 -->
          <label class="mt-3 flex items-start gap-2 text-sm">
            <input
              v-model="fileUploadDraft"
              type="checkbox"
              data-test="edit-file-upload"
              :disabled="fileUploadUnknown || fileUploadBusy"
              class="mt-0.5 rounded border-black/20"
            >
            <span>
              {{ t('admin.fde.fileUploadEnabledLabel') }}
              <span class="block text-xs text-black/50">{{ t('admin.fde.fileUploadEnabledHint') }}</span>
            </span>
          </label>
          <p v-if="fileUploadUnknown" class="mt-2 text-xs text-amber-700" role="status" data-test="file-upload-unknown">
            {{ t('admin.fde.fileUploadUnknown') }}
          </p>
          <p v-if="fileUploadError" class="syserr mt-2" role="alert">{{ fileUploadError }}</p>
          <p v-if="fileUploadMessage" class="mt-2 text-sm text-green-700" role="status">{{ fileUploadMessage }}</p>
          <div class="mt-3 flex justify-end">
            <button
              type="button"
              data-test="save-file-upload"
              :disabled="fileUploadBusy || fileUploadUnknown"
              class="rounded-md border border-black/20 px-3 py-1.5 text-sm hover:bg-black/5 disabled:opacity-50"
              @click="saveFileUpload"
            >{{ t('admin.fde.saveFileUpload') }}</button>
          </div>
        </section>

        <!-- 2026-12-14（issue #1163，Milestone A）：per-user「外网访问」开关（迁移 0060）。
             勾上 = 允许访问外网（默认，= 今天的现状）；取消 = 只允许内网，由平台宿主防火墙按该用户的
             FDE 子网执行（portal reconciler 生成 rules.v4 + 宿主 deploy/firewall/ 应用，需宿主已装该单元）。
             本块负责把这一位写进账号并经 DTO 回显。两态：缺键读成
             「未勾」（理由见 `editForm` 那一块的注释）。 -->
        <section class="rounded-lg border border-black/10 p-3" data-test="internet-access-section">
          <h3 class="font-semibold">{{ t('admin.fde.internetAccessSection') }}</h3>
          <p class="mt-1 text-sm text-black/65">{{ t('admin.fde.internetAccessHint') }}</p>
          <label class="mt-3 flex items-start gap-2 text-sm">
            <input
              v-model="editForm.internet_access_enabled"
              type="checkbox"
              data-test="edit-internet-access"
              :disabled="internetAccessBusy"
              class="mt-0.5 rounded border-black/20"
            >
            <span>
              {{ t('admin.fde.internetAccessEnabledLabel') }}
              <span class="block text-xs text-black/50">{{ t('admin.fde.internetAccessEnabledHint') }}</span>
            </span>
          </label>
          <p v-if="internetAccessError" class="syserr mt-2" role="alert">{{ internetAccessError }}</p>
          <p v-if="internetAccessMessage" class="mt-2 text-sm text-green-700" role="status">{{ internetAccessMessage }}</p>
          <div class="mt-3 flex justify-end">
            <button
              type="button"
              data-test="save-internet-access"
              :disabled="internetAccessBusy"
              class="rounded-md border border-black/20 px-3 py-1.5 text-sm hover:bg-black/5 disabled:opacity-50"
              @click="saveInternetAccess"
            >{{ t('admin.fde.saveInternetAccess') }}</button>
          </div>
        </section>
      </section>

      <!-- feat-261110-02：TOTP 与邮件验证码从「安全」里搬出来单独一档。
           feat-261110-03 + issue #1214 片 2b：形态是「三个勾选框（密码认证 / 验证码认证 / TOTP 认证）+
           勾上才展开对应块」，语义改成**合取**：勾选的每一项都必须通过（旧的「或」口径已退场）。 -->
      <section
        id="edit-panel-mfa"
        v-show="editTab === 'mfa'"
        role="tabpanel"
        tabindex="0"
        data-test="edit-panel-mfa"
        aria-labelledby="edit-tab-mfa"
        class="space-y-3"
      >
        <!-- #1214 片 2b：两档校验（与后端 `updateUser` 同口径，前端只做禁用 + 红字）。
             ① 有效因素集合为空（密码认证未勾 + 没有可用第二因素）⇒ **禁用保存** + 红字；
             ② 只勾了密码认证、没有可用第二因素 ⇒ 红字警告，**允许保存**（现状）。 -->
        <p v-if="mfaNoUsableFactor" class="syserr" role="alert" data-test="mfa-no-usable-factor">
          ⚠ {{ t('admin.fde.loginMethodsNoUsableFactor') }}
        </p>
        <p v-else-if="mfaPasswordEnabled && !mfaHasSecondFactor" class="syserr" role="alert" data-test="mfa-no-factor">
          ⚠ {{ t('admin.fde.mailOtpSwitchWarning') }}
        </p>

        <!-- 勾选框行。刻意住在折叠块**外面**：若勾选框也在 v-if 里，「取消勾选」这个动作会把
             自己与保存按钮一起收起 ⇒ 关掉这件事再也无法提交（上一版的同类陷阱）。 -->
        <div class="grid gap-2 rounded-lg border border-black/10 p-3" data-test="mfa-factors">
          <!-- 写死一句 AND 口径（不随账号状态分叉）：勾选的每一项都必须通过。 -->
          <p class="text-xs text-black/60" data-test="login-methods-and">{{ t('admin.fde.loginMethodsAndNote') }}</p>
          <!-- #1214 片 2b：三个勾选位并列（密码认证 / 验证码认证 / TOTP 认证），各自的前提状态就地显示。 -->
          <div class="flex flex-wrap items-center gap-2" data-test="password-login-row">
            <label class="flex items-start gap-2 text-sm">
              <input
                v-model="editForm.password_login_enabled"
                type="checkbox"
                data-test="password-login-checkbox"
                :disabled="mfaBusy"
                class="mt-0.5 rounded border-black/20"
              >
              {{ t('admin.fde.passwordLoginEnabledLabel') }}
            </label>
          </div>
          <div class="flex flex-wrap items-center gap-2" data-test="mfa-mail-otp-row">
            <label class="flex items-start gap-2 text-sm">
              <input
                v-model="editForm.mail_otp_enabled"
                type="checkbox"
                data-test="mail-otp-enabled"
                :disabled="mfaBusy || !editUser.email"
                class="mt-0.5 rounded border-black/20"
              >
              {{ t('admin.fde.mailOtpCheckboxLabel') }}
            </label>
            <!-- 前提状态就地可见：没邮箱时这一项根本走不通（服务端直接 400）。 -->
            <span
              class="text-xs"
              :class="editUser.email ? 'text-black/50' : 'text-red-700'"
              data-test="mail-otp-email-state"
            >{{ editUser.email ? t('admin.fde.mailOtpCurrentEmail', { email: editUser.email }) : t('admin.fde.mailOtpNeedsEmail') }}</span>
          </div>
          <div class="flex flex-wrap items-center gap-2" data-test="mfa-totp-row">
            <label class="flex items-start gap-2 text-sm">
              <input
                v-model="editForm.totp_login_enabled"
                type="checkbox"
                data-test="mfa-totp-checkbox"
                :disabled="!editUser.totp_enabled || mfaBusy"
                class="mt-0.5 rounded border-black/20"
              >
              {{ t('admin.fde.totpLoginEnabledLabel') }}
            </label>
            <!-- 「允许登录」与「绑过密钥」是两件事（迁移 0030）⇒ 绑定状态必须就地可见。 -->
            <span
              class="text-xs"
              :class="editUser.totp_enabled ? 'text-black/50' : 'text-red-700'"
              data-test="mfa-totp-bound"
            >{{ editUser.totp_enabled ? t('admin.fde.totpEnrolledState') : t('admin.fde.totpNotEnrolled') }}</span>
            <!-- 未绑定时 TOTP 这一位根本走不通（`totpUsable` 还要看 `hasTotpEnrollment`），所以勾选框
                 禁用，出口就是既有那个「绑定 TOTP」按钮——搬到这里，不新造按钮。 -->
            <button
              v-if="!editUser.totp_enabled"
              type="button"
              data-test="confirm-totp-enroll"
              :disabled="totpBusy"
              class="ml-auto rounded-md bg-brand px-3 py-1.5 text-sm text-white hover:bg-brand-hover disabled:opacity-50"
              @click="confirmTotpEnroll"
            >{{ t('admin.fde.enrollTotp') }}</button>
          </div>
          <!-- 保存必须永远可见（两个折叠块都收起时也得能提交「都关掉」）。 -->
          <p v-if="mfaError" class="syserr" role="alert">{{ mfaError }}</p>
          <p v-if="mfaMessage" class="text-sm text-green-700" role="status">{{ mfaMessage }}</p>
          <div class="flex justify-end">
            <button
              type="button"
              data-test="save-mfa-settings"
              :disabled="mfaBusy || !mfaHasChanges || mfaMailNeedsEmail || mfaNoUsableFactor"
              class="rounded-md border border-black/20 px-3 py-1.5 text-sm hover:bg-black/5 disabled:opacity-50"
              @click="saveMfaSettings"
            >{{ t('admin.fde.saveMfaSettings') }}</button>
          </div>
        </div>

        <!-- #1214 片 2b：密码认证勾上才展开的说明块（与下面两块同形态）。 -->
        <section
          v-if="editForm.password_login_enabled"
          class="rounded-lg border border-black/10 p-3"
          data-test="password-login-section"
        >
          <h3 class="font-semibold">{{ t('admin.fde.passwordLoginSection') }}</h3>
          <p class="mt-1 text-sm text-black/65">{{ t('admin.fde.passwordLoginHint') }}</p>
        </section>

        <!-- 勾上才展开（v-if，不是 v-show：没启用就不该把一堆按钮留在 DOM 里）。原有整块原样搬进来。 -->
        <section
          v-if="editForm.totp_login_enabled"
          class="rounded-lg border border-black/10 p-3"
          data-test="totp-settings-section"
        >
          <h3 class="font-semibold">{{ t('admin.fde.totpSection') }}</h3>
          <p class="mt-1 text-sm text-black/65">{{ t('admin.fde.totpSectionHint') }}</p>
          <p class="mt-2 text-sm text-black/65">
            {{ editUser.totp_enabled ? t('admin.fde.reenrollTotpHint') : t('admin.fde.enrollTotpHint') }}
          </p>
          <p v-if="editUser.totp_enabled" class="mt-2 text-sm text-black/65">{{ t('admin.fde.resetTotpHint') }}</p>
          <p v-if="totpError" class="syserr mt-2" role="alert">{{ totpError }}</p>
          <p v-if="totpMessage" class="mt-2 text-sm text-green-700" role="status">{{ totpMessage }}</p>
          <div class="mt-3 flex flex-wrap justify-end gap-2">
            <!-- 已绑定时才在这一块里重绑（未绑定的「绑定 TOTP」在上面的勾选框行，两者不同时存在）。 -->
            <button
              v-if="editUser.totp_enabled"
              type="button"
              data-test="confirm-totp-enroll"
              :disabled="totpBusy"
              class="rounded-md bg-brand px-3 py-1.5 text-sm text-white hover:bg-brand-hover disabled:opacity-50"
              @click="confirmTotpEnroll"
            >{{ t('admin.fde.reenrollTotp') }}</button>
            <button
              v-if="editUser.totp_enabled"
              type="button"
              data-test="confirm-totp-reset"
              :disabled="totpBusy"
              class="rounded-md bg-red-700 px-3 py-1.5 text-sm text-white hover:bg-red-800 disabled:opacity-50"
              @click="confirmTotpReset"
            >{{ t('admin.fde.confirmTotpReset') }}</button>
          </div>
        </section>

        <!-- 2026-11-06：per-user「验证码认证」说明块（迁移 0028）；勾上才展开。
             #1214 片 2b：语义改成合取 —— 与 TOTP / 密码同时勾选时必须全过；仍不与 TOTP 互斥、不清密钥。 -->
        <section
          v-if="editForm.mail_otp_enabled"
          class="rounded-lg border border-black/10 p-3"
          data-test="mail-otp-section"
        >
          <h3 class="font-semibold">{{ t('admin.fde.mailOtpSection') }}</h3>
          <p class="mt-1 text-sm text-black/65">{{ t('admin.fde.mailOtpHint') }}</p>
          <p class="mt-2 text-sm text-black/65">
            <!-- #1214 片 2b：已绑 TOTP 的账号在合取模型下要两项全过（旧的分叉口径已退场）⇒ 标签与说明跟着分叉。 -->
            {{ editUser.totp_enabled ? t('admin.fde.mailOtpEnabledLabelAlt') : t('admin.fde.mailOtpEnabledLabel') }}
            <span class="block text-xs text-black/50">
              {{ editUser.totp_enabled ? t('admin.fde.mailOtpAltHint') : t('admin.fde.mailOtpEnabledHint') }}
            </span>
          </p>
          <p v-if="editUser.email" class="mt-2 text-xs text-black/50">
            {{ t('admin.fde.mailOtpCurrentEmail', { email: editUser.email }) }}
          </p>
          <p v-else class="mt-2 text-xs text-amber-700">{{ t('admin.fde.mailOtpNeedsEmail') }}</p>
          <!-- feat-261111-01：这一块里原来的「保存邮件码设置」按钮（`save-mail-otp` + `saveMailOtp()`）已删：
               它的载荷 `{mail_otp_enabled}` 严格是上面 `save-mfa-settings` 那一份 diff 的子集，「没邮箱不许开」
               它也已有 `:disabled` 一份平行实现 ⇒ 留着只是第二个入口，不携带任何独有能力。保存的唯一出口是
               勾选框行上那个永远可见的 `save-mfa-settings`，块内的保存后反馈也随之退场。 -->
        </section>

      </section>

      <section
        id="edit-panel-llm"
        v-show="editTab === 'llm'"
        role="tabpanel"
        tabindex="0"
        data-test="edit-panel-llm"
        aria-labelledby="edit-tab-llm"
      >
        <h3 class="mb-2 font-semibold">{{ t('admin.fde.llmSection') }}</h3>
        <div class="rounded-lg border border-black/10 p-3">
          <p v-if="!editUser.fde_name" class="muted">{{ t('admin.fde.noFdeNameHint') }}</p>
          <UserLlmPane
            v-else
            :key="`${editUser.id}:${editUser.fde_name}`"
            :user="editUser"
            :providers="admin.providers"
            :git-hosts="admin.gitHostOptions"
            :git-hosts-loading="admin.gitHostOptionsLoading"
            :git-hosts-error="admin.gitHostOptionsErr"
            @retry-git-hosts="admin.loadGitHostOptions()"
          />
        </div>
      </section>

      <section
        id="edit-panel-ports"
        v-show="editTab === 'ports'"
        role="tabpanel"
        tabindex="0"
        data-test="edit-panel-ports"
        aria-labelledby="edit-tab-ports"
      >
        <h3 class="mb-2 font-semibold">{{ t('previewPorts.title') }}</h3>
        <div class="rounded-lg border border-black/10 p-3">
          <!-- #246 交付② 单 B：预览端口 + 管理员改块（搬迁）。列表与改块都只在这一 tab 打开后才拉。 -->
          <p v-if="!editUser.fde_name" class="muted">{{ t('previewPorts.noFdeName') }}</p>
          <FdePreviewPortsPane
            v-else-if="portsPaneMounted"
            :key="`${editUser.id}:${editUser.fde_name}`"
            :fde-name="editUser.fde_name"
          />
        </div>
      </section>

      <section
        id="edit-panel-danger"
        v-show="editTab === 'danger'"
        role="tabpanel"
        tabindex="0"
        data-test="edit-panel-danger"
        aria-labelledby="edit-tab-danger"
        class="rounded-lg border border-red-200 bg-red-50/50 p-3"
      >
        <h3 class="mb-2 font-semibold text-red-800">{{ t('admin.fde.dangerSection') }}</h3>
        <button
          v-if="!isCurrentUser(editUser)"
          type="button"
          data-test="open-user-delete"
          class="rounded-md px-2.5 py-1.5 text-sm text-red-700 underline hover:bg-red-100"
          @click="openDeleteModal(editUser)"
        >{{ t('admin.fde.deleteUser') }}</button>
      </section>
    </div>
  </ModalShell>

  <ModalShell
    v-if="deleteUser"
    data-test="user-delete-modal"
    :label="t('admin.fde.deleteUserTitle')"
    dialog-class="md:w-[30rem]"
    @close="closeDeleteModal"
  >
    <header class="flex items-center gap-3 border-b border-black/10 px-3 py-2">
      <h2 class="text-sm font-medium">{{ t('admin.fde.deleteUserTitle') }}</h2>
      <button
        type="button"
        :aria-label="t('common.close')"
        class="ml-auto shrink-0 rounded-md px-2 py-1 text-sm hover:bg-black/5"
        @click="closeDeleteModal"
      >✕</button>
    </header>
    <form class="grid gap-3 p-3" @submit.prevent="confirmUserDelete">
      <p class="text-sm text-black/65">{{ t('admin.fde.deleteUserHint', { login: deleteUser.login }) }}</p>
      <label class="flex flex-col gap-1 text-xs text-black/55">
        {{ t('admin.fde.deleteLoginLabel') }}
        <input
          v-model="deleteConfirmation"
          data-test="delete-login-confirmation"
          autocomplete="off"
          :placeholder="t('admin.fde.deleteLoginPlaceholder')"
          class="rounded-md border border-black/20 px-2 py-1.5 text-sm text-black"
        >
      </label>
      <p v-if="deleteError" class="syserr" role="alert">{{ deleteError }}</p>
      <div class="flex justify-end gap-2">
        <button type="button" class="rounded-md border border-black/20 px-3 py-1.5 text-sm" @click="closeDeleteModal">{{ t('common.cancel') }}</button>
        <button
          type="submit"
          data-test="confirm-user-delete"
          :disabled="!deleteMatchesLogin || deleteBusy || isCurrentUser(deleteUser)"
          class="rounded-md bg-red-700 px-3 py-1.5 text-sm text-white hover:bg-red-800 disabled:opacity-50"
        >{{ t('admin.fde.confirmDeleteUser') }}</button>
      </div>
    </form>
  </ModalShell>
</template>


<style scoped>
/* issue #817 步 4（版式总则）：用户表**全表单行**。
   为什么钉在 th/td 上、而不是只在容器上写一个 `whitespace-nowrap`：`white-space` 虽然可继承，
   但格子里已有的 `.truncate` / `.block` 之类会各自重新声明它，写在容器上「看着对」不等于每一格
   真的不折。红线：这里**不许**出现 `overflow-wrap: break-word` / `word-break` —— 它们的语义是
   「允许把词切开」，正是 #800 那次表头「用量」被拆成两半的机制（窄列 + 允许切词 = 迟早折行）。
   需要收口的格子自己带 `truncate`（overflow-hidden + text-ellipsis + nowrap），全文交给 `:title`。
   唯一例外是 `user-msg-cell`：跨 11 列的整行错误/提示，不是数据列（见模板里的注释）。 */
.user-table-scroll th,
.user-table-scroll td {
  white-space: nowrap;
}
.user-table-scroll td.user-msg-cell {
  white-space: normal;
}
</style>
