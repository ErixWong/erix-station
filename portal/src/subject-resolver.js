// 会话主体解析器（application-shelf.md §5.1/§5.2/§5.3/§8.5/§8.6；#1244 切片 3 的 resolver 部分）。
//
// 干什么：把「subject_type + subject_id + 请求者」翻成「授权判据 + 派生 cwd + 允许根 + 可见性 + 生命周期」。
//   会话按 `(user_id, subject_type, subject_id, mode)` 绑定（§3.3）；新会话一律经本模块校验并派生 cwd，
//   **不接受任意 cwd**（§5.3：legacy/unknown cwd 不进新会话）。
//
// 为什么是代码侧注册表而不是 DB 表（§5.3）：主体类型是**类型集合**不是数据——新增类型 = 在这里加一个 resolver；
//   每类型的授权判据、cwd 派生、可见性、生命周期钩子都是代码语义，进表只会把判据拆成两处对不上账。
//
// 纯模块纪律：本文件**零 import**，一切行查询走 `deps` 参数注入（getApplication / getUser / …）
//   ⇒ 单测无需真库与 fs；`defaultSubjectDeps(pool)` 只是给调用方的便利工厂（查询失败响亮 500，不静默放行）。
//
// mode 语义（§5.1，两值硬边界）：
//   `writable` —— 解析器授予可写工作区（本人的 application 目录、评审 workspace 等）；
//   `readonly` —— 目标是**挂载级只读**的副本（§5.2 supervisor 问题会话 = projects_ro 副本）；
//   写能力只由 `mode` + resolver 决定，任务 prompt 决定目的；shell/网络/MCP 副作用不在本边界内（§5.2 文档化边界）。
//
// 依赖注入契约（各 resolver 需要的 deps 函数，见每个类型的 `requiredDeps`）：
//   getApplication(id) → { id, owner_user_id, kind, status } | null     status ∈ initializing|active|archived（§3.1）
//   getUser(id)        → { id, supervisor_id, status } | null           supervisor_id = 直属主管 id（§3.2，只认直属）；status 进 application 授权判据（停用=撤销，PR #1396 B1）
//   getToken(id)       → { id, user_id, kind, revoked_at } | null      api_tokens 行（kind='agent_api'）
//   getEvaluation(id)  → { id, assigned_to } | null                    评审任务归属（checklist-gate 切片注入）
//   getMacroRun(id)    → { id, user_id, cwd } | null                   宏执行账 + 其派生会话的既有 workspace
//   getSystemSubject(id) → { id, owner_user_id, cwd? } | null          平台内部系统对象（§5.3）
//   getLegacySubject(id) → { id, user_id } | null                      legacy 主体（旧 cwd 或旧会话 id）
//   isPlatformAdmin(id) → boolean                                       （可选）管理员判定
// 两类「查不到真相」的响亮拒绝分开定口径（#1379 评审，都 fail-closed，绝不静默放行）：
//   ① resolver 标了 `defaultDepsWired: false`（查询实现属后续切片，`defaultSubjectDeps` 未接线）
//     且缺注入 ⇒ **501 `subject_type_unavailable`**（与 documentation 同形：该类型在现部署上不可用，
//     不是服务器坏了）；evaluation / system / legacy 属这类。
//   ② 已接线类型（application/macro/agent_api）缺注入，或行查询自身抛错（表未迁移等）
//     ⇒ **500 `subject_source_invalid`**（部署/接线配置错）。

/** 主体类型注册表的键集合（§5.3 的 v1 类型清单；future 见文件尾注）。 */
export const SUBJECT_TYPES = Object.freeze(['application', 'evaluation', 'macro', 'system', 'documentation', 'agent_api', 'legacy']);
/** mode 值域（§3.3：readonly | writable，两值封闭）。 */
export const SUBJECT_MODES = Object.freeze(['writable', 'readonly']);
/** supervisor 只读副本的容器内挂载根（§5.2：`/run/erix/projects_ro`，`:ro` bind mount）。 */
export const PROJECTS_RO_ROOT = '/run/erix/projects_ro';

/** 主体解析的错误载体：形状与 SessionError 一致（code/httpStatus/details/en），由接线层翻成 HTTP。 */
export class SubjectError extends Error {
  constructor(code, message, { httpStatus = 400, details, en } = {}) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
    this.en = en;
  }
}

export function isSubjectType(value) {
  return typeof value === 'string' && SUBJECT_TYPES.includes(value);
}

/** 安全的一级路径段（cwd 拼路径的唯一闸）：一级、无穿越、无控制字符、非 . / ..。 */
function safeSegment(value, { subjectType, field }) {
  const bad = () => new SubjectError('validation_failed', `${subjectType} 的 subject_id 必须是一级安全路径段`, {
    details: { field, subject_type: subjectType },
    en: `${subjectType} subject_id must be a single safe path segment`,
  });
  if (typeof value !== 'string' || value === '' || value === '.' || value === '..') throw bad();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) || /[\x00-\x1f\x7f]/.test(value)) throw bad();
  return value;
}

function modeNotAllowed(requested, allowed, subjectType) {
  return new SubjectError('mode_not_allowed', `${subjectType} 主体不支持 mode=${requested}`, {
    httpStatus: 403,
    details: { field: 'mode', subject_type: subjectType, allowed },
    en: `mode=${requested} is not allowed for ${subjectType} subjects`,
  });
}

function notFound(subjectType) {
  return new SubjectError('subject_not_found', `主体不存在：${subjectType}`, {
    httpStatus: 404,
    details: { subject_type: subjectType },
    en: `subject not found: ${subjectType}`,
  });
}

function forbidden(subjectType) {
  return new SubjectError('subject_forbidden', `无权对该主体建会话（公开 idea/project 只读详情不给会话）`, {
    httpStatus: 403,
    details: { subject_type: subjectType },
    en: 'no session access for this subject (public idea/project viewers get details only, no session)',
  });
}

/**
 * 生命周期钩子（§3.1/§5.3/§8.6）：archived 的 application 拒绝新会话与新 run。
 */
function applicationLifecycleOpen(subject) {
  return subject?.status !== 'archived';
}

/**
 * PR #1396 评审 B1：停用是授权真值的撤销。application 的 owner（报告人）users.status 处于撤销态
 * ⇒ 本人可写会话与直属主管只读会话都不再授权（fail-closed）。闸序：关系确认后、在分支内才判
 * （陌生人先撞 forbidden，不泄露 owner 状态）。缺 status（旧注入未返回）按撤销态拒（fail-closed）。
 *
 * PR #1396 复审建议 2：「活状态」口径与全仓同源（provisioner.js / materializer.js，issue #183/#185）：
 * `awaiting_credential` 工位/容器/工作区都在，只是 Git 凭据待补 ⇒ 是活状态，不得误拒（旧口径只认
 * active：主管被 provisioner 翻成 awaiting_credential 时，拷贝被当孤儿删、本人新会话被拒在门外，
 * 翻回 active 又无人补）。`disabled`（含未知/缺失 status）才是撤销态。与 `projects-ro.js` 授权 SQL
 * 的 `IN ('active', 'awaiting_credential')`、`admin.js#reconcileProjectsRoAfterCommit` 的
 * disabledNow/enabledNow 同一口径，改这里必须同改那两处。
 */
function ownerUserActive(ownerUser) {
  return ownerUser?.status === 'active' || ownerUser?.status === 'awaiting_credential';
}

function ownerUserDisabled(subject, ownerUser) {
  return new SubjectError('user_disabled', `application 的 owner 已停用（status=${String(ownerUser?.status ?? null)}），拒绝新会话：${String(subject?.id ?? subject?.owner_user_id ?? '')}`, {
    httpStatus: 403,
    details: { subject_type: 'application', field: 'owner_status', owner_user_id: subject?.owner_user_id ?? null, status: ownerUser?.status ?? null },
    en: 'the application owner user is disabled: new sessions are rejected',
  });
}

// ── 注册表 ──────────────────────────────────────────────────────────────────────
// 每个 resolver 提供：modes / 授权判据（authorize）/ 派生 cwd 与允许根 / 可见性声明 / 生命周期钩子。
// authorize(ctx) → { mode, cwd, allowed_roots, origin? }，ctx = { subjectId, mode?, actorId, subject, deps }。
// 拒绝一律 throw SubjectError；「查无此行」→ 404、「无权限」→ 403、「archived」→ 409 响亮拒绝。

const RESOLVERS = {
  // application（§5.3 判据逐字）：owner → writable（cwd = ~/projects/<applicationId>）；
  //   直属主管（users.supervisor_id = 我，**只认直属、不递归**）→ readonly（cwd = /run/erix/projects_ro/<report>/<applicationId>）；
  //   其他人无会话——公开 idea/project 只给只读详情，不给会话（§4.1/§5.1）。
  application: {
    availableInV1: true,
    modes: ['writable', 'readonly'],
    requiredDeps: ['getApplication', 'getUser'],
    defaultDepsWired: true,
    visibility: 'owner_and_direct_supervisor_readonly',
    newSessionAllowed: applicationLifecycleOpen,
    newRunAllowed: applicationLifecycleOpen,
    fetchSubject: ({ subjectId, deps }) => deps.getApplication(subjectId),
    async authorize({ subjectId, mode, actorId, subject, deps }) {
      // PR #1396 评审 B1：授权真值含 owner 的 users.status。owner 停用（disabled）或查无 status
      // ⇒ 无论本人可写支还是主管只读支，都不再授权（fail-closed；awaiting_credential 是活状态，
      // 与全仓口径对齐，PR #1396 复审建议 2）。
      const ownerUser = await deps.getUser(subject.owner_user_id);
      if (subject.owner_user_id === actorId) {
        if (mode !== undefined && mode !== 'writable') throw modeNotAllowed(mode, ['writable'], 'application');
        if (!ownerUserActive(ownerUser)) throw ownerUserDisabled(subject, ownerUser);
        const dir = safeSegment(subject.id ?? subjectId, { subjectType: 'application', field: 'subject_id' });
        return { mode: 'writable', cwd: `~/projects/${dir}`, allowed_roots: [`~/projects/${dir}`] };
      }
      // 直属主管：只看 owner 这一行的 supervisor_id 字段（一次等值比较；**不调用任何递归/祖先查询**）。
      // 停用报告人（owner）= 授权真值撤销 ⇒ 主管不得新建只读会话（fail-closed，PR #1396 B1）。
      if (ownerUser?.supervisor_id === actorId) {
        if (mode !== undefined && mode !== 'readonly') throw modeNotAllowed(mode, ['readonly'], 'application');
        if (!ownerUserActive(ownerUser)) throw ownerUserDisabled(subject, ownerUser);
        const dir = safeSegment(subject.id ?? subjectId, { subjectType: 'application', field: 'subject_id' });
        const report = safeSegment(subject.owner_user_id, { subjectType: 'application', field: 'owner_user_id' });
        const cwd = `${PROJECTS_RO_ROOT}/${report}/${dir}`;
        return { mode: 'readonly', cwd, allowed_roots: [cwd] };
      }
      throw forbidden('application');
    },
  },

  // evaluation（§5.3/§9.2）：评审/checker agent 的任务主体；解析器给评审 workspace（可写副本）+ 只读 projects_ro 根；
  //   可见性 reviewer/admin；**没有 application-owner 会话语义**（申请人对该主体无会话）。
  //   `defaultDepsWired: false` —— 查询实现属后续切片（checklist-gate），`defaultSubjectDeps` 未接线 ⇒
  //   公开端点上 deps 缺失报 **501 `subject_type_unavailable`**（未接线 ≠ 服务器坏了 500），fail-closed 不变。
  evaluation: {
    availableInV1: true,
    modes: ['writable'],
    requiredDeps: ['getEvaluation'],
    defaultDepsWired: false,
    visibility: 'reviewer_and_admin',
    newSessionAllowed: (subject) => subject != null,
    newRunAllowed: (subject) => subject != null,
    fetchSubject: ({ subjectId, deps }) => deps.getEvaluation(subjectId),
    async authorize({ subjectId, mode, actorId, subject, deps }) {
      if (mode !== undefined && mode !== 'writable') throw modeNotAllowed(mode, ['writable'], 'evaluation');
      const admin = deps.isPlatformAdmin ? await deps.isPlatformAdmin(actorId) : false;
      if (subject.assigned_to !== actorId && !admin) throw forbidden('evaluation');
      const dir = safeSegment(subject.id ?? subjectId, { subjectType: 'evaluation', field: 'subject_id' });
      const cwd = `~/review/${dir}`; // 评审 workspace（§9.2 cwd 白名单：~/review/<evaluationId>）
      return { mode: 'writable', cwd, allowed_roots: [cwd, `${PROJECTS_RO_ROOT}/${dir}`] };
    },
  },

  // macro（§5.3）：宏会话与 review:<macroRunId> 审查会话都映射到这里；
  //   解析器给**既有** cwd/workspace（不新造路径），可见性限属主（宏审查会话不静默并入属主应用会话）。
  //   mode（§5.1 硬边界）：`readonly` = 挂载级只读**副本**（projects_ro）——macro 复用既有可写 workspace、
  //   没有 ro 副本 ⇒ 只开放 `writable`；请求 readonly → 403 `mode_not_allowed`（#1379 评审）。
  macro: {
    availableInV1: true,
    modes: ['writable'],
    requiredDeps: ['getMacroRun'],
    defaultDepsWired: true,
    visibility: 'owner_only',
    newSessionAllowed: (subject) => subject != null,
    newRunAllowed: (subject) => subject != null,
    fetchSubject: ({ subjectId, deps }) => deps.getMacroRun(subjectId),
    async authorize({ mode, actorId, subject, deps }) {
      if (mode !== undefined && mode !== 'writable') throw modeNotAllowed(mode, ['writable'], 'macro');
      if (subject.user_id !== actorId && !(deps.isPlatformAdmin ? await deps.isPlatformAdmin(actorId) : false)) {
        throw forbidden('macro');
      }
      if (typeof subject.cwd !== 'string' || subject.cwd.trim() === '') {
        throw new SubjectError('subject_source_invalid', 'macro 主体缺少既有 workspace cwd', {
          httpStatus: 500,
          en: 'macro subject carries no existing workspace cwd',
        });
      }
      return { mode: 'writable', cwd: subject.cwd, allowed_roots: [subject.cwd] };
    },
  },

  // system（§5.3）：平台/系统工作会话（非 macro/evaluation/application）；user_id 仍是真实属主/服务账号；
  //   可见性收紧到平台内部，**永不上 bookshelf**。
  //   mode 同 macro 口径（§5.1：readonly = 挂载级只读副本，system 没有 ro 副本）⇒ 只开放 `writable`，
  //   请求 readonly → 403 `mode_not_allowed`（#1379 评审）。
  system: {
    availableInV1: true,
    modes: ['writable'],
    requiredDeps: ['getSystemSubject'],
    defaultDepsWired: false, // 表属后续切片；未接线 ⇒ 501（见 evaluation 同款注释）
    visibility: 'internal_only',
    newSessionAllowed: (subject) => subject != null,
    newRunAllowed: (subject) => subject != null,
    fetchSubject: ({ subjectId, deps }) => deps.getSystemSubject(subjectId),
    async authorize({ mode, actorId, subject, deps }) {
      if (mode !== undefined && mode !== 'writable') throw modeNotAllowed(mode, ['writable'], 'system');
      const admin = deps.isPlatformAdmin ? await deps.isPlatformAdmin(actorId) : false;
      if (subject.owner_user_id !== actorId && !admin) throw forbidden('system');
      return { mode: 'writable', cwd: subject.cwd ?? null, allowed_roots: subject.cwd ? [subject.cwd] : [] };
    },
  },

  // documentation（§5.3）：**future/optional，v1 不开**——v1 docs 由 owner/owner-agent 经 issue 修复，
  //   没有平台侧文档 agent 会话。判据照定义留着（评审快照 workspace + reviewer/admin 可见），
  //   但 resolve 在授权前就拒（`subject_type_unavailable`），避免 v1 出现「主体注册了但没人写文档」的幽灵会话。
  documentation: {
    availableInV1: false,
    modes: ['writable', 'readonly'],
    requiredDeps: ['getApplication', 'isPlatformAdmin'],
    defaultDepsWired: false, // v1 不开（availableInV1=false 先拦），接线状态也如实标未接线
    visibility: 'reviewer_and_admin',
    newSessionAllowed: () => false,
    newRunAllowed: () => false,
    fetchSubject: ({ subjectId, deps }) => deps.getApplication(subjectId),
    async authorize({ subjectId }) {
      const dir = safeSegment(subjectId, { subjectType: 'documentation', field: 'subject_id' });
      const cwd = `${PROJECTS_RO_ROOT}/${dir}`;
      return { mode: 'readonly', cwd, allowed_roots: [cwd] };
    },
  },

  // agent_api（agent-api.md §2 逐字）：subject_id = 拥有该会话的 api_tokens 凭证；**无 cwd/workspace**、
  //   按令牌属主授权、无容器运行。既有 /api/agent/* 创建路径在 agent-api.js 自带 INSERT，行为逐字不变。
  agent_api: {
    availableInV1: true,
    modes: ['writable'],
    requiredDeps: ['getToken'],
    defaultDepsWired: true,
    visibility: 'token_owner_only',
    newSessionAllowed: (subject) => subject != null,
    newRunAllowed: (subject) => subject != null && subject.revoked_at == null,
    fetchSubject: ({ subjectId, deps }) => deps.getToken(subjectId),
    async authorize({ mode, actorId, subject }) {
      if (subject.kind !== undefined && subject.kind !== 'agent_api') throw notFound('agent_api'); // 不泄露存在性
      if (subject.revoked_at != null) throw forbidden('agent_api');
      if (subject.user_id !== actorId) throw forbidden('agent_api');
      if (mode !== undefined && mode !== 'writable') throw modeNotAllowed(mode, ['writable'], 'agent_api');
      return { mode: 'writable', cwd: null, allowed_roots: [], origin: 'agent_api' };
    },
  },

  // legacy（§3.3/§5.3/§12）：迁移映射不到主体的旧会话；subject_id = 旧 cwd 或旧会话 id；
  //   **只读/审计面**：`newSessionAllowed` 恒 false ⇒ **不允许新建会话**（§5.3：新会话一律经真实主体；
  //   legacy 只是既有旧会话的读侧投影，#1379 评审）。既有 legacy 会话**仍可继续起 run**：
  //   `newRunAllowed` 只认既有行（subject != null），mode 的 writable 拒绝由 authorize 把关。
  legacy: {
    availableInV1: true,
    modes: ['readonly'],
    requiredDeps: ['getLegacySubject'],
    defaultDepsWired: false, // 迁移映射属 §12 后续切片；未接线 ⇒ 501（见 evaluation 同款注释）
    visibility: 'audit_readonly',
    newSessionAllowed: () => false,
    newRunAllowed: (subject) => subject != null,
    fetchSubject: ({ subjectId, deps }) => deps.getLegacySubject(subjectId),
    async authorize({ mode, actorId, subject }) {
      if (mode === 'writable') {
        throw new SubjectError('mode_not_allowed', 'legacy 主体只读：不能起 writable 会话/新 run', {
          httpStatus: 403,
          details: { field: 'mode', subject_type: 'legacy', allowed: ['readonly'] },
          en: 'legacy subjects are read-only: writable sessions/runs are rejected',
        });
      }
      if (subject.user_id !== actorId) throw forbidden('legacy');
      return { mode: 'readonly', cwd: null, allowed_roots: [] };
    },
  },
};

Object.freeze(RESOLVERS);

// future（§5.3 注记，本切片只留注释不实现）：
//   transition —— 应用 kind 变更（atr_）的审批讨论会话，resolver 指向应用快照/仓库；
//   release    —— 发布（rel_）的审批讨论会话，同上。
//   泛化绑定（subject_type/subject_id 两列）已为它们留位；等 §8/§9 的审批面落地再加 resolver 条目即可。

/** 解析器注册表的只读视图（单测/接线层用）。 */
export const SUBJECT_RESOLVERS = RESOLVERS;

/**
 * 主入口：校验「谁能对该主体建会话」并派生 cwd。返回绑定四元组 + 派生物；拒绝即 throw SubjectError。
 * 闸序：参数校验 → 未注册/未开放 → deps → 查行（404）→ authorize（403）→ 生命周期闸（409）。
 * @param {object} input
 * @param {string} input.subjectType 主体类型（未知/未注册 ⇒ 400 unknown_subject_type）
 * @param {string} input.subjectId   主体标识（各类型自有形状；应用类 = ordered id / 凭证 id / 宏 run id…）
 * @param {'writable'|'readonly'|undefined} [input.mode] 缺省 = 该主体授权的缺省 mode
 * @param {string} input.actorId     请求者 user id（人机会话的 user_id / 服务账号 id）
 * @param {object} [input.deps]      注入的行查询函数集（见文件头契约）
 */
export async function resolveSessionSubject({ subjectType, subjectId, mode, actorId, deps = {} } = {}) {
  if (typeof subjectType !== 'string' || subjectType.trim() === '') {
    throw new SubjectError('validation_failed', 'subject_type 必填', {
      details: { field: 'subject_type' }, en: 'subject_type is required',
    });
  }
  const resolver = RESOLVERS[subjectType];
  if (!resolver) {
    throw new SubjectError('unknown_subject_type', `未注册的主体类型：${subjectType}`, {
      details: { field: 'subject_type', known: [...SUBJECT_TYPES] },
      en: `unknown subject type: ${subjectType}`,
    });
  }
  if (typeof subjectId !== 'string' || subjectId.trim() === '' || subjectId.length > 512) {
    throw new SubjectError('validation_failed', 'subject_id 必须是非空字符串（≤512）', {
      details: { field: 'subject_id' }, en: 'subject_id must be a non-empty string of at most 512 characters',
    });
  }
  if (typeof actorId !== 'string' || actorId.trim() === '') {
    throw new SubjectError('validation_failed', 'actorId 必填', {
      details: { field: 'actor_id' }, en: 'actorId is required',
    });
  }
  const effMode = mode === undefined || mode === null || mode === '' ? undefined : mode;
  if (effMode !== undefined && !SUBJECT_MODES.includes(effMode)) {
    throw new SubjectError('validation_failed', `mode 必须是 ${SUBJECT_MODES.join(' | ')}`, {
      details: { field: 'mode', allowed: [...SUBJECT_MODES] },
      en: 'mode must be writable or readonly',
    });
  }
  if (!resolver.availableInV1) {
    throw new SubjectError('subject_type_unavailable', `${subjectType} 主体在 v1 不开会话`, {
      httpStatus: 501,
      details: { subject_type: subjectType },
      en: `${subjectType} subjects do not open sessions in v1`,
    });
  }
  const ctx = { subjectId, mode: effMode, actorId, deps };
  for (const dep of resolver.requiredDeps) {
    if (typeof deps[dep] !== 'function') {
      // 未接线的类型（查询实现属后续切片）⇒ 501「该类型暂不可用」（与 documentation 同形），不是 500；
      // 已接线类型缺注入才是配置错 ⇒ 500。两条都 fail-closed：查不到真相就不建会话（#1379 评审）。
      if (resolver.defaultDepsWired === false) {
        throw new SubjectError('subject_type_unavailable', `${subjectType} 主体的查询实现尚未接线（属后续切片）：缺 ${dep}`, {
          httpStatus: 501,
          details: { subject_type: subjectType, dep },
          en: `${subjectType} subject queries are not wired yet (later slice); missing dep: ${dep}`,
        });
      }
      throw new SubjectError('subject_source_invalid', `${subjectType} 主体缺少注入查询：${dep}`, {
        httpStatus: 500,
        details: { subject_type: subjectType, dep },
        en: `subject resolver is missing injected query: ${dep}`,
      });
    }
  }
  const subject = await resolver.fetchSubject(ctx);
  if (subject == null) throw notFound(subjectType);
  // 闸序（#1379 评审 nit）：**先授权、后生命周期**——陌生人对 archived 主体不得先拿 409（否则归档态可被
  //   未授权者枚举）；先过 authorize（无权限 → 403），过了授权再看生命周期闸（不可新建 → 409）。
  const decided = await resolver.authorize({ ...ctx, subject });
  if (resolver.newSessionAllowed(subject) === false) {
    // 两种不可新建共用 409，但 code/文案分开：「归档」与「只读投影面从不新建」（legacy）不是同一件事。
    if (subject?.status === 'archived') {
      throw new SubjectError('subject_archived', `主体已归档，拒绝新会话：${subjectType}`, {
        httpStatus: 409,
        details: { subject_type: subjectType, subject_id: subjectId, status: subject.status },
        en: 'subject is archived: new sessions are rejected',
      });
    }
    throw new SubjectError('subject_new_session_not_allowed', `${subjectType} 主体是只读/审计投影面，不允许新建会话`, {
      httpStatus: 409,
      details: { subject_type: subjectType, subject_id: subjectId, status: subject?.status ?? null },
      en: `${subjectType} subjects are read-only/audit projections: new sessions are never created`,
    });
  }
  return {
    subject_type: subjectType,
    subject_id: subjectId,
    mode: decided.mode,
    cwd: decided.cwd ?? null,
    allowed_roots: decided.allowed_roots ?? [],
    visibility: resolver.visibility,
    origin: decided.origin ?? null,
  };
}

/**
 * 生命周期钩子（§8.6 撤销/归档契约给 run 路径用）：该主体此刻还允许**新 run** 吗？
 * fail-closed：未知类型 / 无行 / resolver 说停 ⇒ 一律 false（「stale copies are never trusted」的账本版）。
 */
export function subjectAllowsNewRun(subjectType, subject) {
  const resolver = RESOLVERS[subjectType];
  if (!resolver || !resolver.availableInV1) return false;
  if (subject == null) return false;
  return resolver.newRunAllowed(subject) === true;
}

/**
 * 默认 deps 工厂（便利件，不是唯一入口）：给**已迁移到对应表**的部署用；
 * evaluation/system/legacy 三类主体的表属后续切片（resolver 上标了 `defaultDepsWired: false`），
 * 由那些切片注入——现部署上这三类打到公开端点 ⇒ 501 `subject_type_unavailable`（不是 500）。
 * 查询抛错（如 applications/supervisor_id 未迁移）原样上抛 ⇒ 500 响亮，绝不静默放行。
 */
export function defaultSubjectDeps(pool) {
  const one = async (sql, params) => (await pool.query(sql, params)).rows?.[0] ?? null;
  return {
    getApplication: (id) => one('SELECT id, owner_user_id, kind, status FROM applications WHERE id = $1', [id]),
    getUser: (id) => one('SELECT id, supervisor_id, status FROM users WHERE id = $1', [id]),
    getToken: (id) => one("SELECT id, user_id, kind, revoked_at FROM api_tokens WHERE id = $1 AND kind = 'agent_api'", [id]),
    getMacroRun: (id) => one(
      `SELECT r.id, a.user_id, s.cwd
         FROM macro_runs r
         JOIN macro_assignments a ON a.id = r.assignment_id
         LEFT JOIN chat_sessions s ON s.id = r.child_session_id
        WHERE r.id = $1`,
      [id],
    ),
  };
}
