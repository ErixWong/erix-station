// portal/src/gitlight.js —— 「收工灯」的**纯投影**（issue #1276，方案 B 第 3 张）。
//
// 本模块**没有 fs / spawn / DB**：它只做一件事——把容器侧上报的**事实**（`git_light_snapshots.facts`）
// 投影成前端消费的**颜色 DTO**。为什么必须是纯函数：颜色聚合的口径（决策 D9 + #494）是这张灯唯一
// 的「承诺语义」，它必须能脱离磁盘和 git 二进制被逐条钉住（旧实现里这些判据要造真仓库、真 git 才测得到，
// 于是「shell 不拉高灯色」「红不被压灰」这类判据长期只有集成形状的用例覆盖）。
//
// **本模块不许出现 `child_process`**：宿主以 uid=0 跑 `git status` 会被用户仓库 `.git/config` 里的
// `core.fsmonitor` 反向执行代码（#1272 止血的原因）。判定在容器内做（#1275），这里只算颜色。
//
// 消费方：`http.js#handleGitLight`（`GET /api/git-light`）与 `coach-loop.js` 的 git 证据，
// 两者都经 `gitlight-snapshot.js#readGitLightSnapshot` 取快照，再调本函数——**同一份新鲜度口径**。
//
// 响应形状与 `portal/frontend/src/lib/gitLight.ts` 的 `GitLightPayload`/`GitLightRepoRow` 对齐
// （前端只认它点名的键，多给的键会被消毒掉，见下面 `snapshot_available` 的注）。

/** 四色从最差到最好；「取最差」就是按这个顺序找第一个命中的仓库（旧模块同名常量，口径不变）。 */
export const LIGHT_ORDER = Object.freeze(['red', 'yellow', 'grey', 'green']);

/**
 * 「这一格没判完」的 reason 集合（旧模块同名常量）。两个用途：① 全绿但有仓库没判完 ⇒ 压灰；
 * ② 出参 `partial`（「这不是一个完整结论」）的判据之一。
 */
export const UNCHECKED_REASONS = Object.freeze(
  new Set(['unchecked_partial', 'unchecked_failed', 'git_unavailable', 'busy', 'unreadable']));

/**
 * 快照新鲜度上限（服务端判定，**不信客户端时钟**）：`received_at` 超过这个时长 ⇒ 灰。
 * 取值 = 上报周期（#1275：30s）× 2 ⇒ 允许丢一轮上报，丢两轮就说明这条链路真的断了。
 */
export const GIT_LIGHT_FRESH_MS = 60_000;

/**
 * 三个「读侧灰」的 reason（**不是** facts 里的判定，而是「这一份快照没资格当结论」）。
 * 前端 `KNOWN_GIT_LIGHT_REASONS` 目前不认识它们 ⇒ 落 `gitLight.reason.unknown` 文案（不猜颜色，
 * 仍是灰）；文案补全在 #1277。
 */
export const GIT_LIGHT_UNAVAILABLE_REASONS = Object.freeze(['container_unavailable', 'no_snapshot', 'stale']);

/** 灰门（无结论）的 DTO。`primary: null` + `repos: []` 是刻意的：不把过期事实的仓库行继续摆着，
 *  否则展开态会显示一份「看起来很具体」的旧事实，而它已经被判为不可信。 */
function unavailable(reason, { cwd, receivedAt, now }) {
  return {
    light: 'grey',
    reason,
    primary: null,
    cwd: cwd ?? null,
    outer_repo: false,
    repos: [],
    counts: { red: 0, yellow: 0, grey: 0, green: 0 },
    // 灰门本身就是「这不是一个完整结论」⇒ `partial: true`（前端据此不给绿、给 ↻）。
    partial: true,
    git_available: false,
    truncated_repos: 0,
    checked_at: new Date(receivedAt ?? now()).toISOString(),
    // 额外给的一格（前端消毒会忽略）：读侧与 coach-loop 用它区分「有结论但灰」和「压根没结论」。
    snapshot_available: false,
  };
}

const isPlainObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
/** `jsonb` 出来的布尔：**只有 `true` 算真**（脏值/缺格 ⇒ false，保守侧：少承诺一个「干净」）。 */
const boolOf = (v) => v === true;
/** 计数：非有限数或负数 ⇒ 0（「不知道有多少」不能把灯染红，也不能把红洗掉——后者由 check_state 管）。 */
const intOf = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
};
/** 字符串：非字符串 ⇒ null（`branch` 的「没有分支」就是 null，与旧实现同形状）。 */
const strOf = (v) => (typeof v === 'string' && v !== '' ? v : null);
/** 仓库显示名：根仓库（`rel === ''`）用目录名，子仓库用路径末段（旧实现同口径，只是不再碰 path 模块）。 */
function repoName(rel, cwd) {
  if (rel !== '') return rel.split('/').filter(Boolean).pop() ?? '';
  const seg = String(cwd ?? '').split('/').filter(Boolean);
  return seg.pop() ?? '';
}

/**
 * 单个仓库：facts 里的一格 → 一行 DTO（`GitLightRepoRow`）。
 *
 * 档位顺序是**判据顺序**，改动会改颜色：
 *   ① `check_state !== 'ok'` ⇒ 灰（四种「没判」的成因各自保留 reason 名，界面要说清是哪一种）；
 *   ② `tracked_count` / `untracked_count` 同罪 ⇒ 红（零兜底）。⚠ 这两格排在 `no_commits` **之前**：
 *      旧实现先判 `no_commits`，于是「0 提交 + 已 `git add` 但没 commit」会被说成 `no_commits`。
 *      颜色两者都是红（等价），但 reason 说「有未提交改动」更准；而旧那条 `has_content === false`
 *      会落到 ⚪ `empty` 的角落（staged 后把文件删掉）在这种顺序下是红 ⇒ **保守侧**（红是证据）。
 *   ③ `no_commits`：空壳（只包着别的仓库）⇒ ⚪ `shell`；有内容 ⇒ 🔴；啥都没有 ⇒ ⚪ `empty`。
 *   ④ `status_truncated` ⇒ ⚪ `unchecked_partial`（没看到全貌；「有东西」已在 ② 红掉了）。
 *   ⑤ 干净时才谈推送：`synced` ⇒ 🟢（唯一给绿的形状）；`unpushed_or_diverged` ⇒ 🟡；
 *      `unknown` ⇒ 🟡（旧实现的 `no_remote`/`no_upstream`/`never_fetched`/`detached` 都归这一档，
 *      **不是绿**：拿不到 upstream 就没资格承诺「已同步」）。未知值同归 `unknown`。
 */
function projectRepo(item, { cwd }) {
  const row = {
    rel: typeof item?.rel === 'string' ? item.rel : '',
    repo: '',
    light: 'grey',
    reason: 'unchecked_partial',
    shell: false,
    branch: null,
    no_commits: false,
    tracked_count: 0,
    untracked_count: 0,
    truncated: false,
    push_state: 'unknown',
  };
  const checkState = typeof item?.check_state === 'string' ? item.check_state : 'unchecked_partial';
  row.rel = typeof item?.rel === 'string' ? item.rel : '';
  row.repo = repoName(row.rel, cwd);
  row.branch = strOf(item?.branch);
  row.no_commits = boolOf(item?.no_commits);
  row.tracked_count = intOf(item?.tracked_count);
  row.untracked_count = intOf(item?.untracked_count);
  row.truncated = boolOf(item?.status_truncated);
  row.push_state = item?.push_state === 'synced' || item?.push_state === 'unpushed_or_diverged'
    ? item.push_state : 'unknown';

  if (checkState === 'unreadable' || checkState === 'busy'
      || checkState === 'git_unavailable' || checkState === 'unchecked_partial') {
    row.reason = checkState; // ⚪：灰，成因保留原名
    return row;
  }
  if (checkState !== 'ok') { row.reason = 'unchecked_partial'; return row; } // 枚举外的脏值 ⇒ 没判

  if (row.tracked_count > 0) { row.light = 'red'; row.reason = 'uncommitted'; return row; }
  if (row.untracked_count > 0) { row.light = 'red'; row.reason = 'untracked'; return row; }

  if (row.no_commits) {
    const nested = intOf(item?.nested_count);
    if (nested > 0) {
      // 根空壳（worker 自动 init、0 提交、里面全是别的仓库）：只出那一行解释，**不参与拉高灯色**
      // ——它恒为红会把一切染红（#359 §4.0/§4.3）。
      row.shell = true;
      row.reason = 'shell';
      return row;
    }
    if (boolOf(item?.has_content)) { row.light = 'red'; row.reason = 'no_commits'; return row; }
    row.reason = 'empty';
    return row;
  }

  if (row.truncated) { row.reason = 'unchecked_partial'; return row; }

  if (row.push_state === 'synced') { row.light = 'green'; row.reason = 'synced'; return row; }
  if (row.push_state === 'unpushed_or_diverged') { row.light = 'yellow'; row.reason = 'unpushed_or_diverged'; return row; }
  row.light = 'yellow';
  row.reason = 'unknown'; // 旧 no_remote / no_upstream / never_fetched / detached 的归宿：黄，不是绿
  return row;
}

/**
 * facts（`git_light_snapshots.facts`）+ 服务端元数据 → 灯色 DTO。
 *
 * @param {object|null} facts 容器上报的事实；`null`/非对象 ⇒ 灰 `no_snapshot`（无行）。
 * @param {object} [opts]
 * @param {string} [opts.cwd] 回显给前端的 `~/projects/<name>`
 * @param {number|null} [opts.receivedAt] **服务端**收到这一份的时刻（ms）；缺失/过期/未来 ⇒ 灰 `stale`
 * @param {() => number} [opts.now=Date.now]
 * @param {number} [opts.freshMs=GIT_LIGHT_FRESH_MS]
 * @param {boolean} [opts.containerAlive=true] 容器是否还活着（判据见 `gitlight-snapshot.js`）；
 *   `false` ⇒ 灰 `container_unavailable`（事实是「那个跑 git 的东西没了」，旧快照不能再当结论）。
 * @returns {object} `GitLightPayload` 形状的 DTO
 *
 * 新鲜度排在**容器之后、facts 之前**判：容器死了 ⇒ 连「这份快照会不会被更新」都不成立；
 * 而 `receivedAt > now` 也判 `stale`——时钟回拨（NTP 校正、宿主休眠）会让一份旧快照看起来永远新鲜。
 */
export function projectGitLightFacts(facts, {
  cwd = null,
  receivedAt = null,
  now = Date.now,
  freshMs = GIT_LIGHT_FRESH_MS,
  containerAlive = true,
} = {}) {
  const nowMs = now();
  if (containerAlive === false) return unavailable('container_unavailable', { cwd, receivedAt: null, now });
  if (!isPlainObject(facts)) return unavailable('no_snapshot', { cwd, receivedAt: null, now });

  const recv = Number.isFinite(Number(receivedAt)) ? Number(receivedAt) : null;
  const freshMsNum = Number.isFinite(Number(freshMs)) && Number(freshMs) >= 0 ? Number(freshMs) : GIT_LIGHT_FRESH_MS;
  if (recv === null || nowMs - recv > freshMsNum || recv > nowMs) {
    return unavailable('stale', { cwd, receivedAt: recv, now });
  }

  const rawRepos = Array.isArray(facts.repos) ? facts.repos : [];
  // 脏条目（非对象）直接丢掉：它给不出 `rel`，摆一行空壳只会让展开态多一行读不懂的东西。
  const repos = rawRepos.filter(isPlainObject).map((item) => projectRepo(item, { cwd }));
  const factsPartial = boolOf(facts.partial);
  const truncatedRepos = intOf(facts.truncated_repos);
  const outer = boolOf(facts.outer_repo_covered);
  // `git_available`：容器自报 ∧ 「没有一个仓库报 git_unavailable」。**两个来源取 AND**（保守侧：
  // 任一来源说没有 git，就不许对外宣称有 git）。
  const gitAvailable = boolOf(facts.git_available) && !repos.some((r) => r.reason === 'git_unavailable');
  const unchecked = repos.some((r) => UNCHECKED_REASONS.has(r.reason));
  const notFullyScanned = factsPartial || truncatedRepos > 0;

  if (repos.length === 0) {
    // 「确实没有仓库」与「被上层仓库覆盖」都是灰（§4.1：不给红也不给绿）。**不**被下面的 #494
    // 改写：reason 要说的是「这里没有仓库」，而 `partial` 已经如实说了「也可能只是没找到」（#494 评审）。
    return {
      light: 'grey',
      reason: outer ? 'covered_by_outer_repo' : 'no_repo',
      primary: null,
      cwd: cwd ?? null,
      outer_repo: outer,
      repos: [],
      counts: { red: 0, yellow: 0, grey: 0, green: 0 },
      // `partial` 必须把 `truncated_repos > 0` 也算进来：写侧契约允许 `{partial:false, truncated_repos:1, repos:[]}`
      // （`internal.js` 三格分别校验，没禁止这个组合），那一格若只看 `factsPartial` 就会谎报「完整结论」。
      partial: notFullyScanned,
      git_available: gitAvailable,
      truncated_repos: truncatedRepos,
      checked_at: new Date(recv).toISOString(),
      snapshot_available: true,
    };
  }

  const counts = { red: 0, yellow: 0, grey: 0, green: 0 };
  for (const r of repos) if (!r.shell) counts[r.light] += 1;

  let light = 'green';
  let primary = null;
  for (const want of LIGHT_ORDER) {
    const hit = repos.find((r) => !r.shell && r.light === want);
    if (hit) { light = want; primary = hit; break; }
  }
  let reason = primary?.reason ?? light;
  // #494：**红是证据**（亲眼看见的脏），**绿/黄是承诺**（没扫完就没资格承诺）。
  // 所以「没扫完」只作废承诺（绿/黄压灰），**不作废已证实的红**（保留 light 与 primary）。
  if (notFullyScanned && light !== 'red') { light = 'grey'; primary = null; reason = 'unchecked_partial'; }
  else if (light === 'green' && unchecked) { light = 'grey'; primary = null; reason = 'unchecked_partial'; }

  return {
    light,
    reason,
    primary: primary ? { rel: primary.rel, repo: primary.repo } : null,
    cwd: cwd ?? null,
    outer_repo: outer,
    repos,
    counts,
    // `partial` 的语义 = 「这不是一个完整结论」（没扫完 / 仓库数封顶 / 任一仓库没判完），差在哪由 `reason` 说。
    partial: notFullyScanned || unchecked,
    git_available: gitAvailable,
    truncated_repos: truncatedRepos,
    checked_at: new Date(recv).toISOString(),
    snapshot_available: true,
  };
}

/**
 * 四色 + reason 的最小消毒（coach-loop 用：把 DTO 变成一句可读的证据行）。
 * 不认识的 light ⇒ `grey`（与前端同一红线：绝不落到绿）。
 */
export function safeGitLightState(light) {
  return light === 'red' || light === 'yellow' || light === 'green' || light === 'grey' ? light : 'grey';
}
