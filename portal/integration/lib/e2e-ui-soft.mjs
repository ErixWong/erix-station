// @ts-check
// #932：把「`E2E_UI_SOFT=1` 该不该把一次失败降级成 skip」与「`--host-resolver-rules` 怎么拼」
// 这两件此前各脚本各写一份的事收成一份。之前同一个策略有两份实现（admin-locale 有 message
// 参数并做分类、admin-nav-cols 没有 ⇒ 不分类），同一个坐标变量有两个名字（其余脚本用
// `E2E_RESOLVE`、admin-nav-cols 独用 `E2E_HOST_MAP`）。本模块是**唯一来源**，纯函数、无副作用。
//
// 只允许降级「**环境探测阶段**（`phase==='probe'`：还没碰过真浏览器/页面）**且原因属环境级**」的失败；
// 运行阶段（`phase==='run'`：真浏览器已开、已在导航/点击/断言）里炸出的错一律判红——若被软降级静默
// 吃掉，真回归就没了。
// #938 二轮办 A：probe 阶段也**只看显式传来的 `phase`、绝不从 message 猜阶段**，但**原因要看**——
// 非环境级（如 `HTTP 401` / `429` / `503` 这类服务端应答）soft 下也判红，否则 UI 腿静默 skip ⇒
// rc=0 与真跑同色（#937 点名要修的 bug 本体之一）。

/**
 * #878/#932/#938 二轮：`E2E_UI_SOFT=1` 到底该不该把一次失败降级成 skip——纯函数，三条规则**依次**：
 *  1. `soft` 为假（没点名软降级）⇒ false：不点名就不许降级，点名要跑就判红，与哨兵同口径。
 *  2. `phase !== 'probe'` ⇒ false：**阶段只认调用点显式传来的 `phase`，绝不从 message 猜**。
 *     `phase==='run'`（真浏览器已经开起来、已经在导航/点击/断言）里炸出的 `net::` 一律判红，
 *     这一步 `message` 不参与判定——那多半是用例中段页面自身的问题，若被降级成 skip，真回归就被静默吃掉了。
 *  3. probe 阶段**还要看原因**（#938 二轮办 A）：`isEnvironmentLevelReason(message)` 为真才放行，
 *     与 {@link assertNamedLegsRan} 共用同一个分类器，两处口径必须同源。原因不是环境级 ⇒ soft 下也判红：
 *     服务端应答（`HTTP 4xx/5xx` / `invalid_credentials` / `rate_limited` / `email_send_failed`）、
 *     `ETIMEDOUT…（已连接后无响应）`、`socket hang up`（连接建立后被掐）。环境级分**两族**（#938 三轮）：
 *     连通性族（Node 连接标记 + chromium 连通性错误名）与本机工具缺失族（docker 不可用 / playwright
 *     容器不在跑 / 容器里缺 playwright），只有这两族 soft 下才放行；未识别原因保守判红。缺口令（`HTTP 401`）
 *     不是环境级：口令在但内容错是产品/配置形状，仍判红。
 *     旧口径只卡阶段不看原因 ⇒ `E2E_UI=1 E2E_UI_SOFT=1` + 口令错 ⇒ UI 腿静默 skip ⇒ rc=0 与真跑同色。
 *
 * （阶段规则自 `admin-locale-e2e.mjs` 的规范版搬来；原因规则是 #938 二轮办 A 加的收紧。）
 */
export function shouldSoftSkip({ soft = false, phase, message = '' } = {}) {
  if (!soft) return false;
  if (phase !== 'probe') return false;
  return isEnvironmentLevelReason(message);
}

/**
 * #932：把 `E2E_UI_SOFT=1` 的判定收成一份（此前每支脚本各写 `process.env.E2E_UI_SOFT === '1'`）。
 */
export function uiSoft(env = process.env) {
  return env.E2E_UI_SOFT === '1';
}

// #937：合法软降级**只认环境级**网络故障——连不上/找不到主机/无路由/**连不上而超时**。
// 这是「环境没起或坐标指错」的形状，不是产品坏了；与之相对，401（凭据不对）/ 429（限流）/
// 503（服务端失败，如 email_send_failed）都是服务端**已经应答**的信号，点名要跑就必须判红。
// `ETIMEDOUT` 是坏坐标（如 `192.0.2.1` TEST-NET，无路由 ⇒ connect 到超时）的实际形状——与 `EHOSTUNREACH`
// 同族，属「连不上」而非服务端应答；非 soft 时这类 skip 照样判红（只是显式 `E2E_UI_SOFT=1` 才降级）。
// 用子串匹配（reason 是人读的中文串，里面夹着 `HTTP 401 invalid_credentials` / `ETIMEDOUT 20000ms` 这类信号）。
// #938 二轮办 B：**删掉 `socket hang up`**——它表达的是连接**建立之后**对端断开（服务活着却被掐），
// 环境级不成立，soft 下放行会把真回归洗绿；连接未建立的断连本来就报 `ECONNREFUSED` / `EHOSTUNREACH` /
// `ETIMEDOUT…（连接未建立）`，不需要这条 marker 兜。
const ENV_NETWORK_MARKERS = [
  'ECONNREFUSED',
  'ENOTFOUND',
  'EADDRNOTAVAIL',
  'EHOSTUNREACH',
  'ETIMEDOUT',
];

// #938 三轮：连通性族的**浏览器侧**成员——chromium 的连通性错误名。逐个列名，**不许用 `net::`
// 前缀一把抓**：裸 `net::` 不算证据，`net::ERR_BLOCKED_BY_RESPONSE` / `net::ERR_ABORTED` 是浏览器
// 策略或应用侧中止，不是「连不上活栈」。同一纪律已在 `portal/integration/user-usage-e2e.mjs:806`
// （分诊文案的 `connLevel` 判定）立过，这里只把它从「登录后分诊」搬到「probe 阶段分类」。名字存成
// 裸 `ERR_*`（chromium 实际消息带 `net::` 前缀，子串匹配即可命中），名单里不含 BLOCKED/ABORTED。
const BROWSER_CONNECTIVITY_NAMES = [
  'ERR_CONNECTION_REFUSED',
  'ERR_CONNECTION_TIMED_OUT',
  'ERR_CONNECTION_RESET',
  'ERR_EMPTY_RESPONSE',
  'ERR_NAME_NOT_RESOLVED',
  'ERR_ADDRESS_UNREACHABLE',
  'ERR_TIMED_OUT',
  'ERR_INTERNET_DISCONNECTED',
  'ERR_NETWORK_CHANGED',
];

// #938 三轮：本机工具缺失族——没起 docker / 没起 playwright 容器 / 容器里没装 playwright，正是
// `E2E_UI_SOFT=1` 文案在教用户降级的那类。只认**具体短语**：`docker 不可用`（seat-content-e2e.mjs:104）、
// `不在跑`（:292）、及「`playwright` 且出现 `里没有`/`缺失`/`ENOENT`」（:297）。**反例必须判红**：
// `… ⇒ 容器腿没有对账基准`（version-surface-e2e.mjs:243，含「容器」但「没有」≠「里没有」且无
// playwright）、`/api/admin/version 抛错`（无 playwright）——否则会把真缺陷放行。
// `#938 四轮办②：同时认「不在跑」与「没在跑」——历史日志里两种措辞都出现过，只认一种会让
// 同一件事（playwright 容器没起）在不同脚本里一种判红一种兑，口径必须单一。
const LOCAL_TOOL_PHRASES = ['docker 不可用', '不在跑', '没在跑'];
const LOCAL_TOOL_MISSING_WORDS = ['里没有', '缺失', 'ENOENT'];

// #938 办④：服务端**已经应答**的信号。它们是「服务端答了话、只是答的是错」的形状，与「连不上」
// 互斥，所以优先级**高于**上面的环境级标记：`ENV_NETWORK_MARKERS` 是子串匹配，一条 reason 里只要同时
// 出现网络标记与 `HTTP 4xx/5xx`（封装把状态码与网络错拼进同一句就会这样），子串匹配会让环境标记胜出
// ⇒ `E2E_UI_SOFT=1` 把服务端应答放行掉。故先判这一组并直接认定「不是环境级」。
const SERVER_ANSWERED_MARKERS = ['invalid_credentials', 'rate_limited', 'email_send_failed'];
// #938 二轮办 C：状态码要带**词边界**（等价 `\bHTTP [45]\d\d\b`）——旧形态 `HTTP 4\d\d|HTTP 5\d\d` 连
// `HTTP 401ms` / `HTTP 4000` 这种**非精确状态码**的串也命中（偏保守误拒：不洗绿，但会把真环境级原因打成红）。
// 2xx/3xx（`HTTP 200` / `HTTP 302`）本来就不在该集合：它们不是「答的是错」的信号，不该触发优先拒绝。
const SERVER_ANSWERED_STATUS = /\bHTTP [45]\d\d\b/;

/** reason 里是否出现「服务端已应答」信号（状态码 4xx/5xx 或项目自定义的错误码名）。 */
function isServerAnsweredReason(s) {
  return SERVER_ANSWERED_STATUS.test(s) || SERVER_ANSWERED_MARKERS.some((m) => s.includes(m));
}

/**
 * 连通性族：reason 是否表达「连不上活栈」。两路——Node 连接层标记（{@link ENV_NETWORK_MARKERS}，
 * 其中 `ETIMEDOUT` 只认「连接未建立」：封装拆成 `ETIMEDOUT 20000ms（连接未建立）`（坏坐标，环境级）
 * 与 `ETIMEDOUT 20000ms（已连接后无响应）`（服务活着却不响应，判红），裸 ETIMEDOUT 保守判红）；以及
 * chromium 连通性错误名（{@link BROWSER_CONNECTIVITY_NAMES}，逐个列名，见其上方与 `user-usage-e2e.mjs:806`
 * 同源纪律）。`net::ERR_BLOCKED_BY_RESPONSE` / `net::ERR_ABORTED` 不在名单 ⇒ 不误兑。
 */
function isConnectivityReason(s) {
  return ENV_NETWORK_MARKERS.some((m) => {
    if (!s.includes(m)) return false;
    if (m === 'ETIMEDOUT') return s.includes('连接未建立');
    return true;
  }) || BROWSER_CONNECTIVITY_NAMES.some((n) => s.includes(n));
}

/**
 * 本机工具缺失族：reason 是否表达「这台机器今天缺跑活栈所需的本机工具」。只认
 * {@link LOCAL_TOOL_PHRASES} 与「`playwright` 且出现 {@link LOCAL_TOOL_MISSING_WORDS} 之一」两种**具体
 * 形状**；宽词（裸「容器」「没有」）不算，否则 `… ⇒ 容器腿没有对账基准` 这类真缺陷会被误兑。
 */
function isLocalToolMissingReason(s) {
  if (LOCAL_TOOL_PHRASES.some((p) => s.includes(p))) return true;
  return s.includes('playwright') && LOCAL_TOOL_MISSING_WORDS.some((w) => s.includes(w));
}

/**
 * reason 里是否出现**环境级**原因（先分类，别在分类前 `if (soft)` 直接放行——#933 抓过的错）。
 * 三条收窄（都是 #938）：
 *  1. **优先拒绝**：只要同时出现服务端已应答信号（4xx/5xx / `invalid_credentials` / `rate_limited` /
 *     `email_send_failed`）就**不是**环境级，无论下面两族是否命中。
 *  2. 否则**分两族**（任一即环境级）：{@link isConnectivityReason}（连不上，含浏览器名）或
 *     {@link isLocalToolMissingReason}（本机工具缺失）。
 *  3. **未识别的 reason 一律不算环境级**（保守，宁可判红，不许悄悄兑）。
 */
function isEnvironmentLevelReason(reason) {
  const s = String(reason || '');
  if (isServerAnsweredReason(s)) return false;
  return isConnectivityReason(s) || isLocalToolMissingReason(s);
}

/**
 * #937：**结果级**判据——「点名了某条腿，那条腿到底跑没跑」。钉死「只点名 HTTP 腿（`E2E_HTTP=1`）
 * 却整腿静默 skip ⇒ rc=0 与真跑同色」的假通过（哨兵只核口令文件在不在，核不出「文件在但内容错」
 * ⇒ 登录 401 ⇒ 全部 HTTP 用例按 `probe.reasons[leg]` 静默 skip ⇒ 假通过）。
 *
 * 这是**加在** {@link shouldSoftSkip} 之上的结果级检查：#938 二轮办 A 之后 `shouldSoftSkip` 自己也看原因，
 * 而这里的 `envLevel` 与其内部走**同一个**分类器（{@link isEnvironmentLevelReason}）⇒ 单测里软口径
 * 两面各钉一遍即可同源；调用方在自己的「总是跑」用例里（不受 `E2E_UI`/`E2E_HTTP` 早退影响）汇总该支各 HTTP 腿的
 * `{name, skipped, reason}` 传进来，按返回结果决定 `assert.fail` / `t.diagnostic`。
 *
 * 语义（与 #933/#936 已立的裁决同形：**先分类再决定降级**）：
 *  1. `!requested` ⇒ 什么都不做：未点名允许 skip（本地没有活栈也得能跑 `npm test`）。
 *  1b. `requested` 但**登记表为空**（`legs` 省略或 `[]`）⇒ **判红**（#938 办①）：这时 `ranLegs=[]` 且
 *     `failures=[]` ⇒ `ok` 恒真 = 判据空转、等于没写，正是本单要根除的「rc=0 与真跑同色」形状。
 *  2. `requested` 且**所有** leg 都没跑（全 skip、也没被合法降级）⇒ 判红；消息逐条列 `name`+`reason`，
 *     能看见 `HTTP 401 invalid_credentials` / `429 rate_limited` / `503 email_send_failed` 这类服务端信号。
 *  3. `requested` 且部分 skip：每条被 skip 的 leg **先**判原因是否环境级，**再**叠加 `E2E_UI_SOFT` 开关——
 *     只有「`E2E_UI_SOFT=1`（`soft`）且原因是环境级」才放行并记进 `downgraded`（调用方 `t.diagnostic` 点名放行了哪条）；
 *     凭据不对（401）/ 限流（429）/ 503 一律判红，不降级。
 *  4. `soft` 的决定仍走 {@link shouldSoftSkip}（这里恒为 probe 阶段）——#938 二轮起它已内含环境级分类；
 *     这里再 `&& envLevel` 是**同源**双保险（同一个 `isEnvironmentLevelReason`），防任一侧将来独自演化。
 *
 * 纯函数、不 import `node:test`：返回 `{ ok, ran, downgraded, failures, message }` 交调用方落断言。
 * `requested` / `soft` 由调用方从 env 算好后显式传（单测也据此注入，不依赖真实环境）。
 */
export function assertNamedLegsRan({ requested = false, phase, legs = [], soft = uiSoft() } = {}) {
  const label = phase === 'ui' ? 'UI' : 'HTTP';
  const legList = Array.isArray(legs) ? legs : [];
  const ranLegs = legList.filter((l) => !l.skipped);
  // (1) 未点名 ⇒ 什么都不做（未点名允许 skip）。
  if (!requested) return { ok: true, ran: ranLegs.length, downgraded: [], failures: [], message: '' };

  // (1b) 点名了却一条腿都没登记 ⇒ 判红（#938 办①）。
  if (legList.length === 0) {
    return {
      ok: false, ran: 0, downgraded: [], failures: [],
      message: `${label} 腿被点名（E2E_${label}=1）却**一条腿都没登记**（legs 省略或 []）⇒ 登记为空 ⇒ 判据空转，等于没写：`
        + '没有一条腿被核对过，rc=0 与真跑同色 = 假通过。把该支每条被点名的腿都登记进来（name + skipped + reason）。',
    };
  }

  const downgraded = [];
  const failures = [];
  for (const leg of legList.filter((l) => l.skipped)) {
    // 先分类：这条 skip 的原因是不是环境级（与 soft 无关地先算出来）。
    const envLevel = isEnvironmentLevelReason(leg.reason);
    // 再决定降级：soft 开关走 shouldSoftSkip（本检查里这些都是探测阶段产生的 skip，恒传 'probe'）。
    const softAllows = shouldSoftSkip({ soft, phase: 'probe', message: leg.reason });
    if (softAllows && envLevel) downgraded.push(leg);
    else failures.push(leg);
  }

  const ok = failures.length === 0;
  let message = '';
  if (!ok) {
    const allSilent = ranLegs.length === 0 && downgraded.length === 0;
    const lines = failures.map((l) => `  - ${l.name}：${l.reason || '(无原因)'}`);
    message = `${label} 腿被点名（E2E_${label}=1）却没跑，下列腿判红：\n${lines.join('\n')}\n`
      + (allSilent
        ? '点名了却整腿静默 skip ⇒ rc=0 与真跑同色 = 假通过（哨兵只核口令文件在不在，核不出「文件在但内容错」⇒ 登录 401 ⇒ 全腿静默 skip）。'
        : '点名要跑就不能用 skip 冒充通过；401（凭据不对）/ 429（限流）/ 503（服务端失败）都不算环境级，不降级。')
      + '要么修好环境（凭据 / 服务 / 坐标），要么显式带 E2E_UI_SOFT=1（只放行环境级原因）。';
  }
  return { ok, ran: ranLegs.length, downgraded, failures, message };
}

// 缺省映射：把管理台与用户面两个 host 都映到本机（与各活栈脚本现有默认值一致）。
// 用逗号分隔——chromium 的 `--host-resolver-rules` 多条规则**必须逗号分隔**，空格分隔会
// `ERR_NAME_NOT_RESOLVED`（已实测）。坐标只写形态，值即本机回环。
const DEFAULT_RESOLVE = 'admin.fde.erix.vip=127.0.0.1,station.fde.erix.vip=127.0.0.1';

/** 把 `host=ip,host=ip` 解析成 `[{host, ip}]`；没有 `=` 或 host/ip 为空的条目丢弃。 */
function parseResolveEntries(raw) {
  return String(raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((pair) => {
      const i = pair.indexOf('=');
      if (i < 0) return null;
      const host = pair.slice(0, i).trim();
      const ip = pair.slice(i + 1).trim();
      if (!host || !ip) return null;
      return { host, ip };
    })
    .filter(Boolean);
}

// #932 切片 3（用户裁决 (c)）：旧名 `E2E_HOST_MAP` 已从「迁移期兼容输入」改为「非空即判红」。
// 停用消息字面里**不许**出现环境级短语（不在跑 / 没在跑 / docker 不可用 / net:: / ENOENT / 里没有 / 缺失），
// 否则会被调用方 `E2E_UI_SOFT` 的分类器（isEnvironmentLevelReason）判成环境级、把该红降级掉。
export const HOST_MAP_RETIRED_MESSAGE = 'E2E_HOST_MAP 已停用：改用 E2E_RESOLVE（旧名不再生效）';

/**
 * #932：拼 `--host-resolver-rules` 串（唯一来源）。
 *
 * 取值优先级（#932 切片 3，用户裁决 (c)）：`E2E_RESOLVE` →（没有才）缺省串；**旧名 `E2E_HOST_MAP` 一律不参与取值**。
 * 旧名已**停用**：只要 `E2E_HOST_MAP` 非空（空串按未提供）就在返回结构里给一条 `retired`（{@link HOST_MAP_RETIRED_MESSAGE}），
 * 由调用方在自己的「总是跑」用例里 `assert.fail`——**不区分是否同时设了 `E2E_RESOLVE`、也不区分值是否相同**。
 * 纯函数、不写 stdout、不在模块加载时打印；连停用检测一起删的判据见 docs/testing.md §1.2.3（不按版本或世代计时）。
 *
 * 第二参 `{ fallback }`（#932 切片 2）：调用方各自的缺省映射串并不全同（有的只映 admin，有的 admin+station），
 * 所以**不统一各脚本的缺省串**——调用方把自己的原缺省串作为 `fallback` 传进来，只有在 `E2E_RESOLVE` **未非空提供**时
 * 才取代模块内的 `DEFAULT_RESOLVE`；只要 `E2E_RESOLVE` 非空，`fallback` 就不参与（旧名从不参与取值，与 fallback 无关）。
 * 不传第二参 ⇒ 行为与切片 1 逐字一致（仍用 `DEFAULT_RESOLVE`）。
 *
 * 返回 `{ rules, entries, retired }`：
 *  - `rules`  给 chromium 的 `--host-resolver-rules` 串，形如 `MAP a 1.2.3.4,MAP b 5.6.7.8`（逗号连接）；
 *  - `entries` 解析后的 `[{host, ip}]`（供宿主 HTTP 腿按 host 找映射 IP、以及给人看的诊断复用）；
 *  - `retired` 旧名被使用的停用提示串（{@link HOST_MAP_RETIRED_MESSAGE}，调用方据此判红），否则 `null`。
 */
export function hostResolverRules(env = process.env, { fallback } = {}) {
  const resolve = env.E2E_RESOLVE;
  const legacy = env.E2E_HOST_MAP;
  const hasResolve = resolve !== undefined && resolve !== '';
  const hasLegacy = legacy !== undefined && legacy !== '';

  // #932 切片 3（用户裁决 (c)）：旧名非空即判红——retired 只取决于 hasLegacy，与 raw 取值完全解耦。
  const retired = hasLegacy ? HOST_MAP_RETIRED_MESSAGE : null;

  let raw;
  if (hasResolve) {
    raw = resolve;
  } else {
    // 无 E2E_RESOLVE ⇒ 调用方自带的缺省串优先；没传才退回模块内的 DEFAULT_RESOLVE（旧名一律不参与）。
    raw = (fallback !== undefined && fallback !== '') ? fallback : DEFAULT_RESOLVE;
  }

  // #932 切片 2 必修 C：按 host 去重、**后者胜出**。调用方普遍用 `Object.fromEntries(entries)` 派生
  // 宿主 host→ip map，那种 map 天然只留最后一条；若不去重，浏览器侧（rules 把重复 host 的多条全拼进去）
  // 与宿主侧（map 只留末条）会对同一 host 拿到两套坐标。去重后 `rules` 与 `entries` 由同一份结果生成，两侧同源。
  // （Map.set 复用已有键会更新值并保留其原有插入位置 ⇒ 末值胜出、顺序取该 host 首次出现处。）
  const byHost = new Map();
  for (const e of parseResolveEntries(raw)) byHost.set(e.host, e);
  const entries = [...byHost.values()];
  const rules = entries.map((h) => `MAP ${h.host} ${h.ip}`).join(',');
  return { rules, entries, retired };
}
