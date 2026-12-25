// issue #596 片 A：管理台「提示词」面板的**后端**判据（契约 `docs/api/portal.md` §4.19；本节判据已落在本文件）。
//
// 格子名（`P1`…`P10` + `T1`）写在测试标题里，主 agent 可以按名字点名复跑。分工：
//   · 模块层（`P1`–`P10`）—— 假 pool + 纯函数，判据是「哪一份文本生效、为什么、超没超限、存没存进去」。
//   · HTTP 层（`P7b`/`P8b` + DTO 那几条）—— 真 `createServer`，判据是「状态码 + `details.field` + 响应出自
//     `RETURNING` + 表不存在也是 200」。
//   · `T1` —— 改名链路（手工 + 自动两条）真的把 DB 生效值当 system 发出去（假 fetch 看请求体）。
//
// 隔离约定（docs/testing.md §2.1）：注入假 pool / 临时目录 / 桩 fetch，不碰真实 DB、真实容器、真实网络。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createServer } from '../src/http.js';
import { cookieSettings } from '../src/config.js';
import { hashToken } from '../src/auth.js';
import { FakePool } from './fake-pool.js';
import { isStandaloneFdeBindingQuery } from './fake-session-model-derive.js'; // #1081
import { createSessionTextHandler, engineTranscriptRow, inputTranscriptRow } from './fake-session-text.js';
import { generateAiTitle } from '../src/sessions.js';
import { generateAutoTitle } from '../src/session-title.js';
import { TITLE_SYSTEM_PROMPT, TITLE_SYSTEM_PROMPT_EN, titleSystemPromptFor } from '../src/title-llm.js';
import {
  renderHomeAgentsMd,
  renderAgentsMdBody,
  agentsMdRenderBudget,
  agentsMdRenderedBytes,
  agentsMdGateRenderBudget,
  agentsMdGateFdeName,
  agentsMdGateRenderTokens,
  agentsMdGateWorstTokens,
  agentsMdTemplateWorstTokens,
  agentsMdBodyInjectTokens,
  AGENTS_MD_EXAMPLE_FDE_NAME,
  AGENTS_MD_TEMPLATE_BODY,
  AGENTS_MD_TEMPLATE_BODY_EN,
} from '../src/materializer.js';
// 写侧 token 闸用引擎同一个估算器（issue #1153，261214-26）；测试直接拿它对账闸算子。
import { estimateTokens } from 'erix-agent';
// issue #1182 缺陷 2：占位符字面是闸最坏展开的单一真相，测试同一源取用。
import { LANGUAGE_TOKEN } from '../src/language-token.js';
// `P13`：写侧闸的最坏情况标识行必须从 `FDE_NAME_RE` 这条单一真相导出（不是手抄的 63）。
import { FDE_NAME_MAX_LEN, FDE_NAME_RE } from '../src/projects.js';
// 判据 `P9` 的跨包对账：portal 的注入上限必须等于 runner 注入侧的那个常量。
// ⚠ 只有**测试**跨包 import —— portal 镜像不含 `runner/`（`portal/Dockerfile` 只 `COPY portal/ portal/`），
//   运行期引它 = portal 起不来（先例：`runner/test/system-prompt.test.js` import `portal/src/previewpool.js`）。
import { AGENTS_MD_MAX_FILE_BYTES } from '../../runner/lib/agents-md.js';
import {
  OVERRIDE_MAX_BYTES, TITLE_PROMPT_MAX_BYTES, AGENTS_MD_INJECT_MAX_TOKENS,
  AUDIT_ACTION, AUDIT_TARGET, DEFAULT_READ_TIMEOUT_MS, PROMPT_FIELDS,
  READONLY_PROMPT_KEYS, READ_TIMEOUT_ENV_VAR, SAVE_SQL,
  COACH_JUDGE_PROMPT_MAX_BYTES, ENGINE_PROMPT_FIELD_MAX_BYTES, readCoachJudgePrompt,
  toPlatformPromptsDto,
  getPlatformPrompts, readTimeoutMs, resolveEffectiveAgentsMd, resolveEffectiveTitlePrompt,
  resolveFromRow, updatePlatformPrompts, resolveEnginePrompts,
} from '../src/platform-prompts.js';
import { JUDGE_SYSTEM_PROMPT } from '../src/coach-judge.js';

const sha = (text) => crypto.createHash('sha256').update(Buffer.from(String(text), 'utf8')).digest('hex');
const bytes = (text) => Buffer.byteLength(String(text ?? ''), 'utf8');

/** 收集 warn/debug 的假 log。 */
function captureLog() {
  const warns = [];
  const debugs = [];
  return {
    warns,
    debugs,
    log: { warn: (m) => warns.push(String(m)), debug: (m) => debugs.push(String(m)), info() {}, error() {} },
  };
}

/**
 * `platform_prompts` 的内存 fake：**按 SQL 说的做**（不把新语句当未知放行），
 * 并把迁移 0043 的 DB 事实当约束执行：只能有一行（`id = 1`）。
 * 注入位：`failSelect`（读抛错 = 表不存在）、`hangSelect`（读不返回 = 超时）、`failAudit`
 * （审计写失败 ⇒ 整条语句失败而设置**一格没变** = 语句级原子）、`failEnqueue`（入队抛错）、
 * `concurrent: N`（判据 `P12` 用：把「N 条保存同时在飞」建模进来，口径见 `query()` 里那段注释）、
 * `users: [{ id, fde_name, locale }]` + `failUsers` / `hangUsers`（判据 `P16` 用：#1008 的属主语言读取）。
 * `gitHosts: [{ fde_name, base_url, enabled }]` + `failGitHost` / `hangGitHost`（判据 #1254 用：
 * 平台托管 git host 地址的读取，口径同 `users` 那一对——读不到只是少一行文案，不是故障）。
 */
class PromptsFakePool {
  constructor({
    row = null, fdes = [], failSelect = null, hangSelect = false, failAudit = false, failEnqueue = false,
    concurrent = 0, failSaveWith = null, users = [], failUsers = null, hangUsers = false,
    gitHosts = [], failGitHost = null, hangGitHost = false,
  } = {}) {
    this.row = row;          // 单行表的当前行（null = 无行 = 三块全跟随内置）
    this.fdes = fdes;        // 启用中的 FDE id 列表（`enqueueMaterializeForAllFdes` 要列的就是这个集合）
    this.users = users;      // #1008 属主语言读取的靶子（`users` 表的最小切片：id / fde_name / locale）
    this.failSelect = failSelect;
    this.hangSelect = hangSelect;
    this.failUsers = failUsers;
    this.hangUsers = hangUsers;
    this.gitHosts = gitHosts;      // #1254 平台托管 git host 读取的靶子（`git_hosts` × `fde_git_accounts` 最小切片）
    this.failGitHost = failGitHost;
    this.hangGitHost = hangGitHost;
    this.failAudit = failAudit;
    this.failEnqueue = failEnqueue;
    this.failSaveWith = failSaveWith;   // 判据 `P15`：保存那条语句炸在**驱动**手里（约束/表名）
    this.statements = [];
    this.audit = [];
    this.outbox = [];
    this.revisions = [];
    // `P12` 的两件件：到达栅栏（N 条保存必须**同时在飞**）与行锁队列（只锁已存在的行）。
    this.arrivals = concurrent > 0 ? makeArrivalBarrier(concurrent) : null;
    this.lockTail = Promise.resolve();
  }

  async query(sql, params = []) {
    const s = sql.replace(/\s+/g, ' ').trim();
    this.statements.push({ sql: s, params });
    if (!s.includes('INSERT INTO platform_prompts')) return this.dispatch(s, params);
    if (!this.arrivals) return this.applySave(s, params);
    // ★ `P12` 把真库的两件事实建模出来（真并行与真锁在 `portal/integration/platform-prompts-db.mjs`）：
    //   ① **到达栅栏**：两条保存都进到这条语句里才放行 ⇒ 假池不会把「并发」默默跑成串行
    //      （串行 = 假绿，那才是这里最坑的错；等不齐会报错而不是挂死）。
    //   ② **行锁只在有行时存在**：`this.row !== null`（= 迁移 0043 已种首行）才排队 ⇒ 后一条的快照
    //      必然是前一条写完之后的；`this.row === null`（未种行的旧形态）时 `FOR UPDATE` 锁不到任何
    //      东西 ⇒ 两条各拿一份空快照（丢更新的成因，同一个假池同一对输入 ⇒ 病复现得出来）。
    await this.arrivals();
    const release = this.row !== null ? await this.takeRowLock() : null;
    try {
      // 旧值快照：`snap … FOR UPDATE` 的等价位置（**拿到锁之后**才读，与真库同序）。
      const prev = this.snapshotForSave();
      // 快照与写入之间的窗口：真库里这段时间就是另一条语句插进来的地方。
      await new Promise((resolve) => setImmediate(resolve));
      return this.applySave(s, params, prev);
    } finally {
      if (release) release();
    }
  }

  /** `snap … FOR UPDATE` 那一列的等价面：无行 ⇒ 三列全 `COALESCE(…, '')`（与 SQL 里同形）。 */
  snapshotForSave() {
    return {
      agents_md_override: this.row?.agents_md_override ?? '',
      title_prompt: this.row?.title_prompt ?? '',
      coach_judge_prompt: this.row?.coach_judge_prompt ?? '',
      engine_judge_prompt_system: this.row?.engine_judge_prompt_system ?? '',
      engine_judge_prompt_intro: this.row?.engine_judge_prompt_intro ?? '',
      engine_judge_prompt_instruction: this.row?.engine_judge_prompt_instruction ?? '',
      engine_judge_prompt_direction: this.row?.engine_judge_prompt_direction ?? '',
      engine_judge_prompt_appendix: this.row?.engine_judge_prompt_appendix ?? '',
      summarizer_prompt_system: this.row?.summarizer_prompt_system ?? '',
      summarizer_prompt_guide: this.row?.summarizer_prompt_guide ?? '',
    };
  }

  /** 行锁队列：先到先得（与 PG 的 wait queue 同形）；拿到后返回释放函数。 */
  async takeRowLock() {
    const wait = this.lockTail;
    let release;
    this.lockTail = new Promise((resolve) => { release = resolve; });
    await wait;
    return release;
  }

  /** 保存那条 CTE 的语义：形状闸 → 旧值快照 → 渲染闸 → upsert + 审计 → `RETURNING` 那一行。 */
  applySave(s, params, prevOverride) {
    // 形状闸：这四条是「保存 = 一条语句 + 并发下旧值是紧邻前值」的全部依靠，删一条就该红。
    if (!/\bFOR UPDATE\b/.test(s)) throw new Error('fake：snap 必须 `FOR UPDATE`（否则 previous_* 仍是隔条旧值）');
    if (!/ON CONFLICT \(id\) DO UPDATE/.test(s)) throw new Error('fake：写入必须是单条 upsert');
    if (!/WHERE gate\.rendered_tokens <= \$5::bigint/.test(s)) {
      throw new Error('fake：token 闸必须挂在喂给 INSERT 的 WHERE 上（超限 ⇒ 一格不写，而不是写完再拒）');
    }
    if (!/INSERT INTO audit_log/.test(s)) throw new Error('fake：审计必须与 upsert 同一条语句');
    if (params.length !== 7) throw new Error(`fake：保存语句应带 7 个参数，实际 ${params.length}`);
    const [column, text, actorId, renderedTokens, limit, action, target] = params;
    if (!PROMPT_FIELDS_FOR_FAKE.includes(column)) throw new Error(`fake：未知列名 ${column}`);
    if (typeof text !== 'string') throw new Error('fake：text 是 NOT NULL 列，不能是 undefined/null/数字');
    if (!Number.isFinite(Number(renderedTokens)) || Number(renderedTokens) < 0) {
      throw new Error('fake：注入正文 token 数必须是 JS 算好的非负数（不渲染的格传 0）');
    }
    if (!Number.isInteger(Number(limit)) || Number(limit) <= 0) {
      throw new Error('fake：token 上限必须是正整数常量（从 JS 常量传，不许拄数字）');
    }
    // prev 快照（无行 ⇒ `COALESCE(...,'')`，与 SQL 里的 LEFT JOIN + COALESCE 同形）。
    // ★ 读 `this.row` 这一刻**就是** SQL 里 `snap` 取快照那一刻 ⇒ `P12` 的并发建模就是把这一刻接出去
    //   （`prevOverride`），剩下的算术逐字走同一段。
    const prev = prevOverride ?? this.snapshotForSave();
    const next = { ...prev, [column]: text };
    // SQL 里 `gate` 那段比较的等价实现：token 数由 JS 算好后传进来（$4），SQL 只与上限（$5）比较，
    // 不在 SQL 里做字节算术。⇒ 假池直接拿传进来的 token 数与上限比（就是 SQL 看到的那一对）。
    const rendered = Number(renderedTokens);
    const allowed = rendered <= Number(limit);
    if (allowed && this.failAudit) throw new Error('fake：audit_log 写入失败（注入）');
    if (this.failSaveWith) throw this.failSaveWith;   // 驱动层报错（relation/constraint 字样在原文里）
    let written = 0;
    if (allowed) {
      written = 1;
      this.row = {
        ...next,
        updated_at: new Date('2026-11-16T09:00:00.000Z'),
        updated_by: actorId ?? null,
      };
      this.audit.push({
        actor_id: actorId ?? null,
        action,
        target,
        // 真库这列是 jsonb（`encode(sha256(convert_to(...)))`）；这里保持同形状的 JSON 文本，
        // 免得「形状变了」与「内容变了」两件事混成一条红（口径同 fake-pool 的 upload_settings 分支）。
        details: JSON.stringify({
          field: column,
          text_bytes: bytes(text),
          text_sha256: sha(text),
          previous_bytes: bytes(prev[column]),
          previous_sha256: sha(prev[column]),
        }),
      });
    }
    // `FROM gate LEFT JOIN upd ON TRUE` ⇒ 永远一行；被拒时 `upd` 那一半是 NULL。
    const upd = allowed
      ? { ...next, updated_at: this.row.updated_at, updated_by: this.row.updated_by ?? null }
      : { agents_md_override: null, title_prompt: null, coach_judge_prompt: null, updated_at: null, updated_by: null };
    return {
      rows: [{
        written,
        rendered_tokens: rendered,
        audit_rows: allowed ? 1 : 0,
        prev_text: prev[column],
        ...upd,
      }],
    };
  }

  /** 除了保存那条 CTE，其余语句按 SQL 文本分发（读侧 + 保存后的通知面）。 */
  dispatch(s, params) {
    // —— 读侧：单行表按 id = 1 取一行 ——
    if (s.includes('FROM platform_prompts')) {
      if (this.hangSelect) return new Promise(() => {});          // 发出去而**不返回**（超时判据用）
      if (this.failSelect) throw this.failSelect;                 // 表不存在 / 连接拒
      return { rows: this.row ? [{ ...this.row }] : [] };
    }

    // —— 属主语言（#1008 `P16`：`ownerLocaleOfUser` / `ownerLocaleOfFde` 各一条 SELECT）——
    // ★ 必须排在下面「启用中的 FDE」那条**前面**：工位名那条的 SQL 里也含 `FROM users`
    //   与 `fde_name IS NOT NULL`，两条谓词都命中的语句先匹配谁就归谁。
    if (s.startsWith('SELECT locale FROM users')) {
      if (this.failUsers) throw this.failUsers;
      if (this.hangUsers) return new Promise(() => {});        // 发出去而不返回 ⇒ 按读不到处理
      if (s.includes('fde_name = $1')) {
        if (!/WHERE fde_name = \$1 AND fde_name IS NOT NULL/.test(s)) {
          throw new Error('fake：按工位名取属主语言必须带 `fde_name = $1 AND fde_name IS NOT NULL`');
        }
        const rows = this.users
          .filter((u) => u.fde_name != null && u.fde_name === params[0])
          .map((u) => ({ locale: u.locale }));
        return { rows };
      }
      if (!/WHERE id = \$1$/.test(s)) {
        throw new Error('fake：按用户 id 取属主语言必须是 `WHERE id = $1`');
      }
      const rows = this.users.filter((u) => u.id === params[0]).map((u) => ({ locale: u.locale }));
      return { rows };
    }

    // —— 平台托管 git host（#1254 `resolveFdeGitHostUrl`：工位绑了哪台启用中的主机）——
    if (s.includes('JOIN fde_git_accounts')) {
      if (this.failGitHost) throw this.failGitHost;
      if (this.hangGitHost) return new Promise(() => {});       // 发出去而不返回 ⇒ 按读不到处理
      if (!/u\.fde_name = \$1/.test(s)) {
        throw new Error('fake：取 git host 必须按工位名取（`u.fde_name = $1`）');
      }
      if (!/h\.enabled = true/.test(s)) {
        throw new Error('fake：取 git host 必须只取启用中的（`h.enabled = true`），否则会把停用的主机写进提示词');
      }
      const rows = this.gitHosts
        .filter((g) => g.fde_name === params[0] && g.enabled === true)
        .slice(0, 1)
        .map((g) => ({ base_url: g.base_url }));
      return { rows };
    }

    // —— 保存后的通知面（`enqueueMaterializeForAllFdes` + `outbox.js`）——
    if (s.includes('FROM users') && s.includes('fde_name IS NOT NULL')) {
      if (!/status IN \('active', 'awaiting_credential'\)/.test(s)) {
        throw new Error('fake：启用中的 FDE 必须按 status IN (active, awaiting_credential) 取（与 rebuildAllFdes 同口径）');
      }
      return { rows: this.fdes.map((id) => ({ id })) };
    }
    if (s.includes('INSERT INTO materialize_revisions')) {
      if (this.failEnqueue) throw new Error('fake：入队失败（注入）');
      const revision = this.revisions.length + 1;
      this.revisions.push(revision);
      return { rows: [{ revision }] };
    }
    if (s.includes('INSERT INTO materialize_outbox')) {
      if (this.failEnqueue) throw new Error('fake：入队失败（注入）');
      this.outbox.push({ params });
      return { rows: [] };
    }

    throw new Error(`fake：未识别的 SQL：${s.slice(0, 140)}`);
  }

  async end() {}
}

/**
 * 「N 条语句**同时在飞**」的栅栏：凑齐才放行，凑不齐就报错（不挂死）。
 * 它存在的意义是把「假池把并发默默跑成串行」这种假绿变成红：串行 ⇒ 栅栏永远等不齐 ⇒ 就是这条消息。
 */
function makeArrivalBarrier(n, { timeoutMs = 2_000 } = {}) {
  let left = n;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  return async () => {
    if (--left <= 0) release();
    const tooSlow = await Promise.race([
      gate.then(() => false),
      new Promise((resolve) => setTimeout(() => resolve(true), timeoutMs)),
    ]);
    if (tooSlow) {
      throw new Error(`fake：并发栅栏只等到 ${n - left}/${n} 条保存同时在飞 ⇒ 这条路径被串行了（P12 的窗口不存在了）`);
    }
  };
}

const PROMPT_FIELDS_FOR_FAKE = [
  'agents_md_override', 'title_prompt', 'coach_judge_prompt',
  // 工单 261215-01（issue #1177 片 A）：引擎 judge 5 段 + 摘要器 2 段（与真库 SAVE_SQL 的列集同形）。
  'engine_judge_prompt_system', 'engine_judge_prompt_intro', 'engine_judge_prompt_instruction',
  'engine_judge_prompt_direction', 'engine_judge_prompt_appendix',
  'summarizer_prompt_system', 'summarizer_prompt_guide',
];

const ACTOR = 'a1111111-1111-4111-8111-111111111111';
// ---------------------------------------------------------------------------
// 1. 读侧：优先级、三种回落理由（`P1` / `P2`）
// ---------------------------------------------------------------------------

test('P1 无行 ⇒ 三块全 isDefault（且 resolveEffectiveAgentsMd 逐字节等于内置渲染）', async () => {
  const pool = new PromptsFakePool();
  const dto = await getPlatformPrompts({ pool, log: console });

  assert.equal(dto.agentsMd.isDefault, true, '覆写无值 = 用内置模板');
  assert.equal(dto.agentsMd.isOverridden, false);
  assert.equal(dto.titlePrompt.isDefault, true, '标题提示词无值 = 用内置');
  assert.equal(dto.titlePrompt.text, '');
  assert.equal(dto.titlePrompt.defaultText, TITLE_SYSTEM_PROMPT, 'defaultText 就是 title-llm.js 里那一份');
  assert.equal(dto.updatedAt, null, '从未保存过 ⇒ 没有"谁在什么时候改的"可说');
  assert.equal(dto.updatedBy, null);
  assert.equal(dto.reason, 'no_row');
  assert.deepEqual(dto.readonly.map((r) => r.key), READONLY_PROMPT_KEYS, '只读清单只给 key（中文在前端 i18n）');

  // 判据本体：**逐字节**等于内置渲染（不是"看起来一样"）。
  // 示例工位名**只有 `materializer.js` 一份**（`platform-prompts.js` 不再抄一份，见那边的注释与 `P11`）。
  for (const fdeName of ['alice', 'bob-x', AGENTS_MD_EXAMPLE_FDE_NAME]) {
    const eff = await resolveEffectiveAgentsMd({ pool, fdeName });
    const builtin = renderHomeAgentsMd({ fdeName });
    assert.equal(eff.text, builtin);
    assert.deepEqual(Buffer.from(eff.text), Buffer.from(builtin), `${fdeName}：必须是字节级相同`);
    assert.equal(eff.source, 'builtin');
    assert.equal(eff.override, '');
  }
  const title = await resolveEffectiveTitlePrompt({ pool });
  assert.equal(title.text, TITLE_SYSTEM_PROMPT, '无行 ⇒ 标题 system 就是内置那一份');
  assert.equal(title.isDefault, true);
});

test('P2 读侧永不抛：表不存在 / 抛错 / 不返回 ⇒ 回落内置，三种 reason 可区分（read_failed|read_timeout|no_row）', async () => {
  // ① 抛错（表不存在、连接拒）
  const { log, warns } = captureLog();
  const boom = new Error('relation "platform_prompts" does not exist');
  const boomPool = new PromptsFakePool({ failSelect: boom });
  const effFailed = await resolveEffectiveAgentsMd({ pool: boomPool, fdeName: 'alice', log });
  assert.equal(effFailed.text, renderHomeAgentsMd({ fdeName: 'alice' }), '抛错也必须照常渲染（物化不许 500）');
  assert.equal(effFailed.source, 'builtin');
  assert.equal(effFailed.reason, 'read_failed');
  assert.equal(warns.length, 1, '抛错是运维故障 ⇒ 必须留一条 warn');
  assert.match(warns[0], /platform_prompts/, 'warn 点名 DB 那张表');
  assert.match(warns[0], /内置/, 'warn 要说清现在用的是内置提示词');

  // ② 发出去而**不返回**（`catch` 抓不到这种情况 ⇒ 必须有超时）
  const hang = captureLog();
  const hangPool = new PromptsFakePool({ hangSelect: true });
  const t0 = Date.now();
  const effTimeout = await resolveEffectiveAgentsMd({ pool: hangPool, fdeName: 'alice', log: hang.log, timeoutMs: 20 });
  assert.ok(Date.now() - t0 < 2000, '超时必须真的到点给答案，不许无限等');
  assert.equal(effTimeout.reason, 'read_timeout', '不返回 ≠ 未配置（运维要能分清）');
  assert.equal(effTimeout.text, renderHomeAgentsMd({ fdeName: 'alice' }), '超时同样回落内置，且**不抛**');
  assert.equal(hang.warns.length, 0, '超时是这条路径的常态兜底 ⇒ 只留 debug，不刷 warn');
  assert.equal(hang.debugs.length, 1);

  // ③ 无行（正常态）
  const emptyPool = new PromptsFakePool();
  const effNoRow = await resolveEffectiveAgentsMd({ pool: emptyPool, fdeName: 'alice' });
  assert.equal(effNoRow.reason, 'no_row');
  assert.equal(effNoRow.source, 'builtin');
  assert.notEqual(effNoRow.reason, effFailed.reason);
  assert.notEqual(effNoRow.reason, effTimeout.reason);
  assert.notEqual(effFailed.reason, effTimeout.reason, '三种理由两两可区分（否则运维按错方向）');

  // 管理台 DTO 也不许 500（表不存在这一页也要能开）
  const dto = await getPlatformPrompts({ pool: boomPool, log });
  assert.equal(dto.reason, 'read_failed');
  assert.equal(dto.agentsMd.effectiveBytes > 0, true, '读失败也要给出「现在生效的是哪一份」');

  // 纯函数层：三种理由同样可区分（不依赖 IO）
  assert.equal(resolveFromRow(null, {}).reason, 'no_row');
  assert.equal(resolveFromRow(null, { readError: 'x' }).reason, 'read_failed');
  assert.equal(resolveFromRow(null, { timedOut: true }).reason, 'read_timeout',
    '超时**排**在 no_row 前：到点没回时 row 也是 null，报 no_row 就是把 DB 卡住说成"没配过"');
});

test('P2b 读超时旋钮：默认 1500、正整数生效、非法形状 ⇒ 默认 + warn（且不改优先级）', () => {
  const { log, warns } = captureLog();
  assert.equal(readTimeoutMs({ env: {}, log }), DEFAULT_READ_TIMEOUT_MS);
  assert.equal(readTimeoutMs({ env: { [READ_TIMEOUT_ENV_VAR]: '' }, log }), DEFAULT_READ_TIMEOUT_MS);
  assert.equal(readTimeoutMs({ env: { [READ_TIMEOUT_ENV_VAR]: '800' }, log }), 800);
  assert.equal(readTimeoutMs({ env: { [READ_TIMEOUT_ENV_VAR]: '1e3' }, log }), DEFAULT_READ_TIMEOUT_MS,
    '1e3 不是严格正整数写法 ⇒ 不许静默当 1000');
  assert.equal(readTimeoutMs({ env: { [READ_TIMEOUT_ENV_VAR]: '0' }, log }), DEFAULT_READ_TIMEOUT_MS);
  assert.equal(readTimeoutMs({ env: { [READ_TIMEOUT_ENV_VAR]: '-5' }, log }), DEFAULT_READ_TIMEOUT_MS);
  assert.equal(warns.length, 3, '每个非法形状各一条 warn');
  assert.match(warns[0], new RegExp(READ_TIMEOUT_ENV_VAR), 'warn 点名旋钮');
  assert.equal(READ_TIMEOUT_ENV_VAR, 'PLATFORM_PROMPTS_READ_TIMEOUT_MS');
});

test('P2c 读侧不做长度校验：手工 UPDATE 进来的超长值照常工作（不许偷偷换成内置）', async () => {
  // 契约 §2：DB 不写产品区间 ⇒ 读侧必须能面对超长值。写侧才是闸。
  const huge = 'y'.repeat(OVERRIDE_MAX_BYTES + 5000);
  const pool = new PromptsFakePool({ row: { agents_md_addendum: '', agents_md_override: huge, title_prompt: 'Z'.repeat(9000) } });
  const eff = await resolveEffectiveAgentsMd({ pool, fdeName: 'alice' });
  assert.equal(eff.override, huge, '超长覆写必须**照用**（换成内置会让管理台显示的和实际生效的对不上）');
  assert.ok(eff.text.includes(huge.slice(0, 40)), '超长覆写真的进了渲染');
  const title = await resolveEffectiveTitlePrompt({ pool });
  assert.equal(title.text, 'Z'.repeat(9000));
  assert.equal(title.isDefault, false);
});

test('P14 「从未保存过」的定义是没有写者：迁移种的那一行（`updated_by` 为 NULL）⇒ `updatedAt` 与 '
  + '`updatedBy` 一起回 null（新库上不许报一个没人做过的「最后保存」）', async () => {
  // 事实链：`0043-platform-prompts.sql` 会 `INSERT INTO platform_prompts (id) VALUES (1)` 种下首行，
  // 而那一列是 `updated_at timestamptz NOT NULL DEFAULT now()` ⇒ 全新库上那一行**存在**且
  // `updated_at` **非 null**（那个值是「迁移跑过的时刻」），`updated_by` 才是 NULL。
  // DTO 若只看 `updated_at` 非空，界面就会宣称一个管理员从没做过的「最后保存」（评审 R3）。
  // 裁决：**不在迁移里动 `updated_at`**（那会牵动已部署库），口径在 DTO 这一侧。
  const seededAt = new Date('2026-11-16T00:00:00.000Z');
  const seededRow = {
    agents_md_addendum: '', agents_md_override: '', title_prompt: '',
    updated_at: seededAt, updated_by: null,
  };
  const seedPool = new PromptsFakePool({ row: seededRow });
  const dto = await getPlatformPrompts({ pool: seedPool, log: console });
  assert.equal(dto.reason, null, '行确实在 ⇒ `reason` 仍是 null（这条只管「谁写的」，不管「有没有行」）');
  assert.equal(dto.updatedAt, null, '有行但没有写者 ⇒ 不许把迁移那一刻当「最后保存」报出去');
  assert.equal(dto.updatedBy, null, '写者本来就是 null（与上面同一口径，不许只抹一个）');

  // 常驻反例：`updated_by` 非空 ⇒ 两个字段**都出真值**（这条绿不许是靠把 `updatedAt` 一律拍成
  // null 糊出来的）。
  const byWriter = { ...seededRow, updated_by: ACTOR, agents_md_override: '已存的约定' };
  const savePool = new PromptsFakePool({ row: byWriter });
  const saved = await getPlatformPrompts({ pool: savePool, log: console });
  assert.equal(saved.updatedAt, seededAt.toISOString(), '有写者 ⇒ 时间必须照出（不许连坐成 null）');
  assert.equal(saved.updatedBy, ACTOR, '有写者 ⇒ 操作人必须照出');
  assert.equal(saved.agentsMd.isOverridden, true, '反例那一行确实不是默认态（不然两个绿都是空跑）');
});

// ---------------------------------------------------------------------------
// 1b. `#1008P16` 内置标题提示词的双语（只翻内置，管理员那份逐字节照搬）
// ---------------------------------------------------------------------------

const OWNER_EN = '00000000-0000-4000-8000-0000000000e1';
const OWNER_ZH = '00000000-0000-4000-8000-0000000000e2';
const OWNER_DIRTY = '00000000-0000-4000-8000-0000000000e3';
const OWNER_NULL = '00000000-0000-4000-8000-0000000000e4';

/** 一条英文属主 + 一条中文属主 + 一条脏值 + 一条 `locale` 为 NULL 的 `users` 表切片。 */
function localeUsers() {
  return [
    { id: OWNER_EN, fde_name: 'alice', locale: 'en' },
    { id: OWNER_ZH, fde_name: 'bob', locale: 'zh-CN' },
    { id: OWNER_DIRTY, fde_name: null, locale: 'fr' },      // 脏值：值域外的语言（`normalizeUserLocale` 判非法）
    { id: OWNER_NULL, fde_name: null, locale: null },       // 没设过语言
  ];
}

test('#1008P16a 属主 locale=en ⇒ resolveEffectiveTitlePrompt 的 text 逐字节等于 TITLE_SYSTEM_PROMPT_EN', async () => {
  const pool = new PromptsFakePool({ users: localeUsers() });
  const title = await resolveEffectiveTitlePrompt({ pool, userId: OWNER_EN, log: console });
  assert.equal(title.isDefault, true, '无覆写行 ⇒ 仍是内置（语言只改内置的哪一种，不改 source）');
  assert.equal(title.text, TITLE_SYSTEM_PROMPT_EN, '英文属主 ⇒ 英文内置');
  // 常驻反例：同一个池里中文属主拿到的必须还是中文那份（两条绿不是「随便什么都绿」）。
  const zh = await resolveEffectiveTitlePrompt({ pool, userId: OWNER_ZH, log: console });
  assert.equal(zh.text, TITLE_SYSTEM_PROMPT, '中文属主 ⇒ 中文内置（与今天逐字节相同）');
});

test('#1008P16b 属主 locale=null 或脏值（fr）⇒ text 逐字节等于中文内置（与今天一字不差）', async () => {
  const pool = new PromptsFakePool({ users: localeUsers() });
  for (const userId of [OWNER_NULL, OWNER_DIRTY]) {
    const title = await resolveEffectiveTitlePrompt({ pool, userId, log: console });
    assert.equal(title.text, TITLE_SYSTEM_PROMPT, `${userId} 的语言不是 'en' ⇒ 必须落中文`);
  }
  // 纯函数那一层同口径：`'en'` 之外的一切（含 `null` / 脏值 / 没传）都落中文。
  for (const locale of [null, undefined, '', 'fr', 'de-DE', 42, {}, 'en-XA']) {
    assert.equal(titleSystemPromptFor(locale), TITLE_SYSTEM_PROMPT, `locale=${JSON.stringify(locale)} 必须落中文`);
  }
  assert.equal(titleSystemPromptFor('en'), TITLE_SYSTEM_PROMPT_EN);
  assert.equal(titleSystemPromptFor('zh-CN'), TITLE_SYSTEM_PROMPT);
});

test('#1008P16c 管理员覆写（title_prompt 非空）⇒ 无论属主语言，text 都是 override 原文（逐字节）', async () => {
  const OVERRIDE = 'Only answer in Klingon. Keep it under 30 characters.';
  const pool = new PromptsFakePool({
    users: localeUsers(),
    row: { agents_md_addendum: '', agents_md_override: '', title_prompt: OVERRIDE, updated_at: null, updated_by: ACTOR },
  });
  for (const userId of [OWNER_EN, OWNER_ZH, OWNER_DIRTY]) {
    const title = await resolveEffectiveTitlePrompt({ pool, userId, log: console });
    assert.equal(title.isDefault, false);
    assert.equal(title.text, OVERRIDE, '管理员写的是什么就是什么，语言不参与任何加工');
  }
  // issue #1182 优化 6：覆写正文里**不含** `{{language}}` 占位符 ⇒ 根本不需要属主语言 ⇒ 一条 `SELECT locale`
  //   都不发（旧口径无条件多发一条，为 #1177 片的覆写占位符服务；现在只在默认分支或覆写含占位符时才读）。
  //   `text` 仍逐字节等于 OVERRIDE（上面逐 userId 断言已钉）。
  assert.equal(
    pool.statements.filter((st) => st.sql.startsWith('SELECT locale FROM users')).length, 0,
    '覆写且不含占位符 ⇒ 一条 SELECT locale 都不发',
  );
});

test('#1008P16c2 覆写正文含 {{language}} ⇒ 仍会读属主语言（为替换占位符服务）', async () => {
  const OVERRIDE = 'Answer in {{language}} only.';
  const pool = new PromptsFakePool({
    users: localeUsers(),
    row: { agents_md_addendum: '', agents_md_override: '', title_prompt: OVERRIDE, updated_at: null, updated_by: ACTOR },
  });
  const title = await resolveEffectiveTitlePrompt({ pool, userId: OWNER_EN, log: console });
  assert.equal(title.text, 'Answer in English only.', '覆写含占位符 ⇒ 按属主语言（en）替换');
  assert.ok(
    pool.statements.some((st) => st.sql.startsWith('SELECT locale FROM users')),
    '覆写含占位符 ⇒ 需要 locale 去替换 ⇒ 这条 SELECT 应发出',
  );
});

test('#1008P16d 不传 userId ⇒ 中文内置（向后兼容）且一条语言查询也不发', async () => {
  const pool = new PromptsFakePool({ users: localeUsers() });
  const title = await resolveEffectiveTitlePrompt({ pool, log: console });
  assert.equal(title.text, TITLE_SYSTEM_PROMPT, '既有调用点与既有单测吃的是这一格，一个字节不许变');
  assert.equal(
    pool.statements.filter((st) => st.sql.startsWith('SELECT locale FROM users')).length, 0,
    '没传属主 ⇒ 不查 users（兼容路径零额外语句）',
  );
});

test('#1008P16e 查 users 抛错 / 不返回 ⇒ 不抛、落中文（与读侧「永不抛」契约一致）', async () => {
  const { warns, debugs, log } = captureLog();
  const throwPool = new PromptsFakePool({ users: localeUsers(), failUsers: new Error('users 表不可达（注入）') });
  const t1 = await resolveEffectiveTitlePrompt({ pool: throwPool, userId: OWNER_EN, log });
  assert.equal(t1.text, TITLE_SYSTEM_PROMPT, '查语言炸了不能拖挂改名，也不能拖挂整个解析');


  const hangPool = new PromptsFakePool({ users: localeUsers(), hangUsers: true });
  const t2 = await resolveEffectiveTitlePrompt({ pool: hangPool, userId: OWNER_EN, log, timeoutMs: 5 });
  assert.equal(t2.text, TITLE_SYSTEM_PROMPT, '到点不返回 ⇒ 按读不到处理（落中文，不挂死）');

  assert.equal(warns.length, 0, '语言读不到是文案开关降级，不该刷 warn（口径同读超时）');
  assert.ok(debugs.some((m) => m.includes('读属主语言')), '但要在 debug 里留得出一条线索');
});

// ---------------------------------------------------------------------------
// issue #1254：注入正文里要告知「平台托管 git host 的地址」（动态行，按该工位的绑定出现）。
// 只写地址与范围，不提凭据文件、不让人读/写凭据（用户 2026-12-25 拍板）。
// ---------------------------------------------------------------------------

const GIT_HOST_BOUND = [{ fde_name: 'alice', base_url: 'https://git.example.test:8443/gitea', enabled: true }];

const dynamicHostLine = (url, locale = 'zh-CN') => {
  const body = renderAgentsMdBody({ locale, gitHostUrl: url });
  const lines = body.split('\n');
  return lines[lines.indexOf('## git') + 2];
};

test('#1254P18a 绑定了启用中 git host 的工位：body 与 text 都含地址，且动态行紧跟 `## git` 标题', async () => {
  const pool = new PromptsFakePool({ gitHosts: GIT_HOST_BOUND });
  const eff = await resolveEffectiveAgentsMd({ pool, fdeName: 'alice' });
  // `base_url` 带路径尾巴 ⇒ 进提示词的只是 `protocol + '//' + host`（不把库里的路径当仓库路径）。
  assert.equal(eff.gitHostUrl, 'https://git.example.test:8443');
  assert.ok(eff.body.includes('https://git.example.test:8443'), '正文必须给出地址');
  assert.ok(eff.text.includes('https://git.example.test:8443'), 'text 是同一份渲染，也要含');
  assert.equal(
    dynamicHostLine('https://git.example.test:8443'),
    '- 平台托管 git host：`https://git.example.test:8443`（直接用 `https://git.example.test:8443/<owner>/<repo>.git` 即可）',
    '动态行的字面与位置（`## git` 标题行 + 空行之后第一行）都是契约',
  );
  assert.ok(!/凭据|credential|token|~\/\.git-credentials|~\/\.config/i.test(dynamicHostLine('https://git.example.test:8443')),
    '这一行不提凭据这个事儿（不提凭据 / 不提凭据文件 / 不提 token：用户硬要求）');
  // 平台自己的凭据挂载与 CLI 配置目录不得出现在注入正文里（提示词只讲去哪连，不讲凭据在哪）。
  for (const forbidden of ['/run/erix/git', '.config/tea', '.config/gh', '.config/glab']) {
    assert.ok(!eff.body.includes(forbidden), `注入正文不得出现平台凭据路径 ${forbidden}`);
  }
});

test('#1254P18b 没绑定 / host 停用 / 地址不是 http(s) ⇒ 正文逐字节等于无动态行版', async () => {
  const cases = [
    ['库里一台都没绑', new PromptsFakePool({})],
    ['绑了但 host 停用了', new PromptsFakePool({ gitHosts: [{ fde_name: 'alice', base_url: 'https://git.example.test', enabled: false }] })],
    ['地址形状不是 http(s)', new PromptsFakePool({ gitHosts: [{ fde_name: 'alice', base_url: 'ssh://git.example.test', enabled: true }] })],
    ['地址是脏值解析不了', new PromptsFakePool({ gitHosts: [{ fde_name: 'alice', base_url: 'not a url', enabled: true }] })],
  ];
  for (const [what, pool] of cases) {
    const eff = await resolveEffectiveAgentsMd({ pool, fdeName: 'alice' });
    assert.equal(eff.gitHostUrl, null, `${what} ⇒ 地址当 null 处理`);
    assert.equal(eff.body, AGENTS_MD_TEMPLATE_BODY, `${what} ⇒ 正文不许出现动态行`);
    assert.equal(eff.text, renderHomeAgentsMd({ fdeName: 'alice' }), `${what} ⇒ text 逐字节等于今天`);
  }
});

test('#1254P18c git host 那条查询抛错 / 不返回 ⇒ 不抛、回落无动态行、不多出 warn', async () => {
  const { warns, debugs, log } = captureLog();
  const boom = await resolveEffectiveAgentsMd({
    pool: new PromptsFakePool({ gitHosts: GIT_HOST_BOUND, failGitHost: new Error('fde_git_accounts 不可达（注入）') }),
    fdeName: 'alice', log,
  });
  assert.equal(boom.body, AGENTS_MD_TEMPLATE_BODY, '查失败不能拖挂 claim，也不能写一个没验过的地址');
  const hang = await resolveEffectiveAgentsMd({
    pool: new PromptsFakePool({ gitHosts: GIT_HOST_BOUND, hangGitHost: true }),
    fdeName: 'alice', log, timeoutMs: 20,
  });
  assert.equal(hang.body, AGENTS_MD_TEMPLATE_BODY, '到点不返回 ⇒ 按读不到处理（不挂死）');
  assert.equal(warns.length, 0, '少一行文案不是运维故障 ⇒ 不刷 warn（`P2` 的 warn 计数口径不允）');
  assert.ok(debugs.some((m) => m.includes('git host')), '但两种降级都要在 debug 里留得出一条线索');
});

test('#1254P18d 覆写正文非空时不插动态行（管理员写的那份就是注入的那份）', async () => {
  const pool = new PromptsFakePool({
    row: { agents_md_override: '# 管理员正文', agents_md_addendum: '', title_prompt: '' },
    gitHosts: GIT_HOST_BOUND,
  });
  const eff = await resolveEffectiveAgentsMd({ pool, fdeName: 'alice' });
  assert.equal(eff.body, '# 管理员正文');
  assert.ok(eff.gitHostUrl, '地址仍然解析了，但不往覆写正文里添行');
});

test('#1254P18e 非法读超时旋钮：一次 resolveEffectiveAgentsMd 只留一条 warn（不随读取条数翻倍）', async () => {
  // `readTimeoutMs` 在 env 形状非法时要 warn；一次解析里有三处读取（提示词行 / 属主语言 / git host），
  // 各自现读旋钮 ⇒ 非法 env 就是一次物化刷三条一模一样的 warn ⇒ 入口只读一次、往下传。
  const previous = process.env[READ_TIMEOUT_ENV_VAR];
  try {
    for (const withLocale of [false, true]) {
      const { log, warns } = captureLog();
      process.env[READ_TIMEOUT_ENV_VAR] = 'abc';        // 非法形状：不是严格十进制正整数
      const eff = await resolveEffectiveAgentsMd({
        pool: new PromptsFakePool({ gitHosts: GIT_HOST_BOUND }),
        fdeName: 'alice', log,
        ...(withLocale ? { locale: 'zh-CN' } : {}),      // 传 / 不传两档：两条读取路径都只允许一条 warn
      });
      assert.ok(eff.gitHostUrl, '跑的是读得到的池子 ⇒ warn 只可能来自旋钮形状');
      assert.equal(warns.length, 1,
        `locale=${withLocale ? '显式传入' : '自己查'} ⇒ 非法旋钮只能 warn 一次，实际 ${warns.length}：${warns.join(' | ')}`);
      assert.match(warns[0], new RegExp(READ_TIMEOUT_ENV_VAR), 'warn 必须点名那根旋钮');
    }
  } finally {
    if (previous === undefined) delete process.env[READ_TIMEOUT_ENV_VAR];
    else process.env[READ_TIMEOUT_ENV_VAR] = previous;
  }
});

test('#1008P16f 英文内置的逐字形状：与中文那份同要求、不含 CJK、不超 title_prompt 上限', () => {
  // 英文文案本身是契约的一部分：改一个词就要在这里改一次（否则「翻了但翻错了」没人拦）。
  assert.equal(
    TITLE_SYSTEM_PROMPT_EN,
    'You name chat sessions. Given the session snippet below, produce a short title for this session. '
    + 'Requirements: at most 30 characters; match the language of the input text; '
    + 'output only the title itself — no quotes, no numbering, no explanation, no trailing punctuation.',
  );
  assert.doesNotMatch(TITLE_SYSTEM_PROMPT_EN, /[\u4e00-\u9fff]/, '英文那份不许混进汉字');
  assert.ok(
    Buffer.byteLength(TITLE_SYSTEM_PROMPT_EN, 'utf8') <= TITLE_PROMPT_MAX_BYTES,
    '内置英文自己要先装得下写侧上限（否则英文属主的默认值比管理员能写的还长）',
  );
  // 同一条要求的三格都在（长度 / 语言一致 / 只输出标题）：与中文那份逐格对得上。
  for (const needle of ['at most 30 characters', 'match the language of the input text', 'no quotes, no numbering, no explanation, no trailing punctuation']) {
    assert.ok(TITLE_SYSTEM_PROMPT_EN.includes(needle), `英文那份缺了要求的一格：${needle}`);
  }
});

// 主 agent 评审补：`~/AGENTS.md` 这一半也要有「按属主 locale 选」的判据——而且不止 `text`（那是预览/排障用的），
// **盘上那份文件**由 `buildFilePlan` 写，它只能从 `platformPrompts.locale` 拿语言。
test('#1008P16g resolveEffectiveAgentsMd 按工位属主选语言，并把 locale 随返回值带出去', async () => {
  const pool = new PromptsFakePool({ users: localeUsers() });
  const en = await resolveEffectiveAgentsMd({ pool, fdeName: 'alice', log: console });
  assert.equal(en.locale, 'en', '返回值必须带出 locale（buildFilePlan 靠它写盘）');
  assert.ok(en.text.startsWith('# FDE Seat Conventions'), '英文属主 ⇒ 英文内置正文');
  assert.ok(en.text.includes('(FDE identity: alice)'), '标识行也跟着语言走');

  const zh = await resolveEffectiveAgentsMd({ pool, fdeName: 'bob', log: console });
  assert.equal(zh.locale, 'zh-CN');
  assert.ok(zh.text.startsWith('# FDE 工位约定'), '中文属主 ⇒ 与今天逐字节相同的那份');

  const unknown = await resolveEffectiveAgentsMd({ pool, fdeName: 'nobody-here', log: console });
  assert.equal(unknown.locale, 'zh-CN', '查不到属主 ⇒ 落中文（= 今天行为）');

  const forced = await resolveEffectiveAgentsMd({ pool, fdeName: 'bob', locale: 'en', log: console });
  assert.equal(forced.locale, 'en', '显式 locale 优先于属主值（供预览/测试钉语言）');
  assert.ok(forced.text.startsWith('# FDE Seat Conventions'));

  // 管理员覆写：语言不参与加工，逐字节就是管理员那份（只差标识行）
  const OVERRIDE = '# 我们自己的约定\n\n- 一条就够。';
  const pool2 = new PromptsFakePool({
    users: localeUsers(), row: { agents_md_override: OVERRIDE, agents_md_addendum: '', title_prompt: '' },
  });
  const enOverridden = await resolveEffectiveAgentsMd({ pool: pool2, fdeName: 'alice', log: console });
  assert.ok(enOverridden.text.startsWith(OVERRIDE), '覆写文逐字节照搬（不因属主是英文而翻译）');
  assert.ok(enOverridden.text.endsWith('(FDE identity: alice)\n'), '标识行仍按语言追加');
});

// ---------------------------------------------------------------------------
// 2. 写侧：渲染规则与两条闸（`P3`–`P6`）
// ---------------------------------------------------------------------------

test('P4 保存整段覆写 ⇒ 正文主体换掉、标识行仍在、内置那 8 条不再出现', async () => {
  const pool = new PromptsFakePool();
  const myDoc = '# 我们公司自己的工位约定\n\n- 只有一条：别在周五下午发版。';
  await updatePlatformPrompts({ pool, field: 'agentsMd', text: myDoc, actorId: ACTOR });

  const eff = await resolveEffectiveAgentsMd({ pool, fdeName: 'alice' });
  assert.ok(eff.text.startsWith(myDoc), '覆写文就是文件开头（主体被换掉）');
  assert.equal(eff.text.includes('## 预览访问：外部浏览器要用这个应用，必须满足这 8 条'), false,
    '覆写模式**不保留**内置正文主体（契约 §5：那 8 条由管理员自己写）');
  assert.equal(eff.text.includes('## 应用约定'), false, '同上：内置模板的每一节都不该残留');
  assert.equal(eff.text.replace(/\n+$/, '').split('\n').pop(), '（FDE 标识：alice）',
    '标识行仍由代码追加 ⇒ 覆写模式也永远最后一行');
  assert.equal(eff.text, `${myDoc}\n\n（FDE 标识：alice）\n`,
    '排布钉死：正文 + 一个空行分隔 + 标识行 + 结尾换行（P3 退役后由这条承担分隔形状）');
});

test('P5 覆写设成 "" ⇒ 回到内置（逐字节等于 P1 的默认渲染）', async () => {
  const pool = new PromptsFakePool();
  await updatePlatformPrompts({ pool, field: 'agentsMd', text: '# 一次性试验\n', actorId: ACTOR });
  const overridden = await resolveEffectiveAgentsMd({ pool, fdeName: 'alice' });
  assert.notEqual(overridden.text, renderHomeAgentsMd({ fdeName: 'alice' }), '覆写期间确实不等于内置');

  const back = await updatePlatformPrompts({ pool, field: 'agentsMd', text: '', actorId: ACTOR });
  assert.equal(back.prompts.agentsMd.isDefault, true, '空串 = 不要覆写（没有"覆写成空文档"这种配置）');
  assert.equal(back.prompts.agentsMd.isOverridden, false);

  const eff = await resolveEffectiveAgentsMd({ pool, fdeName: 'alice' });
  assert.deepEqual(
    Buffer.from(eff.text),
    Buffer.from(renderHomeAgentsMd({ fdeName: 'alice' })),
    '恢复内置 ⇒ 与 P1 的默认渲染**逐字节**相同（⇒ 物化幂等：sha 不变 ⇒ 不重写文件）',
  );
});

test('P6 注入正文 token 超限 ⇒ 400 且**不落库**（JS 预闸一条写语句都不发）', async () => {
  // 261214-30（评审 MAJOR①）：闸值只由**本次要写入的值**算（不预读库 ⇒ 没有 TOCTOU）。
  // 注入正文 = `override || 内置模板` ⇒ 只有写覆写那一格会改变注入正文、才进这道闸。
  // 英文 1 token ≈ 3.5 字符 ⇒ 70000 个 'y' ≈ 20000 tokens > 16384。
  const OVER = 'y'.repeat(70000);
  assert.ok(agentsMdGateRenderTokens(OVER) > AGENTS_MD_INJECT_MAX_TOKENS,
    '前提：这份覆写正文的注入 token 数确实超上限');
  const pool = new PromptsFakePool({
    row: { agents_md_addendum: '', agents_md_override: '', title_prompt: '', updated_at: null, updated_by: null },
  });
  let err = null;
  try {
    await updatePlatformPrompts({ pool, field: 'agentsMd', text: OVER, actorId: ACTOR });
  } catch (caught) {
    err = caught;
  }
  assert.ok(err, '必须当场 400，而不是"保存成功但注入正文超 token"');
  assert.equal(err.code, 'validation_failed', '不新增错误码');
  assert.equal(err.httpStatus, 400);
  assert.deepEqual(err.details, {
    field: 'text',
    max_bytes: null,
    rendered_tokens: agentsMdGateRenderTokens(OVER),
    render_limit_tokens: AGENTS_MD_INJECT_MAX_TOKENS,
  }, 'details 必须把「哪一格、本次 token、token 上限」一次说全');
  assert.equal(pool.row.agents_md_override, '', '**不落库**：DB 里没动（token 闸在写**之前**，连写语句都没发）');
  assert.equal(pool.audit.length, 0, '被拒的保存不写审计');
  const writes = pool.statements.filter((r) => /INSERT INTO platform_prompts|INSERT INTO audit_log/.test(r.sql));
  assert.deepEqual(writes.map((r) => r.sql.slice(0, 40)), [], `超限必须一条写语句都不发，实际 ${writes.length} 条`);

  // 反向：另一格（titlePrompt）不改注入正文 ⇒ 即使库里现存的覆写超长，也不该拦它（闸只看本次写入值）。
  const poolAdd = new PromptsFakePool({
    row: { agents_md_override: OVER, title_prompt: '' },
  });
  const ok = await updatePlatformPrompts({ pool: poolAdd, field: 'titlePrompt', text: 'x'.repeat(100), actorId: ACTOR });
  assert.equal(ok.prompts.titlePrompt.text, 'x'.repeat(100), '写 titlePrompt 不改注入正文 ⇒ 不拦');
});
// #1153（token 口径）：写侧闸按**两门语言模板的最坏情况**算。只取中文那一份就会留一个
// 「中文那份模板 token 小、英文那份大」的洞（实测 zh≈4180 > en≈3019 ⇒ 这里是取大取到中文）。
// 旧版靠「中文装得下、英文节标题顶过 16 KiB」验「取大」；token 闸只看 `override || 模板`，
// 追加段 / 节标题 / 标识行都不进 prompt ⇒ 本格子改成钉「override 空 ⇒ 闸用两份模板取大那份」。
test('P6c 最坏情况模板：override 空 ⇒ 闸按中 / 英模板取大（不是只取小那份）', async () => {
  const worst = agentsMdTemplateWorstTokens();
  const zh = estimateTokens(AGENTS_MD_TEMPLATE_BODY);
  const en = estimateTokens(AGENTS_MD_TEMPLATE_BODY_EN);
  assert.equal(worst, Math.max(zh, en), '最坏情况 = 两份模板取大');
  assert.ok(zh !== en, '两份模板 token 数不同 ⇒ 取大不是恒等（本用例才有意义）');
  assert.equal(agentsMdGateRenderTokens(''), worst, 'override 空 ⇒ 闸用模板最坏情况那份');
  assert.ok(worst <= AGENTS_MD_INJECT_MAX_TOKENS, '模板 token ≪ 上限 ⇒ 默认态永远存得进');

  // 走一次真写：写覆写格、值为空串（= 恢复内置）⇒ 注入正文 = 模板 ⇒ $4 = 模板最坏情况那份（zh，不是 en）。
  // 261214-30（评审 MAJOR①）：闸值只由**本次写入的值**算（不预读库）⇒ 写 addendum 时闸值恒 0（正文不变）。
  const pool = new PromptsFakePool({ row: { agents_md_addendum: '', agents_md_override: '', title_prompt: '' } });
  const save = await updatePlatformPrompts({ pool, field: 'agentsMd', text: '', actorId: ACTOR });
  assert.equal(save.prompts.agentsMd.isDefault, true);
  const st = pool.statements.find((r) => /INSERT INTO platform_prompts/.test(r.sql));
  assert.ok(st, '这条要真走到 SQL');
  assert.equal(st.params[3], worst, '$4 送进 SQL 的 token 数 = 模板最坏情况那份（取大）');
  assert.equal(st.params[4], AGENTS_MD_INJECT_MAX_TOKENS, '$5 token 上限');
  // 写 titlePrompt 不改注入正文 ⇒ 闸值 0
  const addPool = new PromptsFakePool({ row: { agents_md_override: '', title_prompt: '' } });
  await updatePlatformPrompts({ pool: addPool, field: 'titlePrompt', text: 'x'.repeat(100), actorId: ACTOR });
  const addSt = addPool.statements.find((r) => /INSERT INTO platform_prompts/.test(r.sql));
  assert.equal(addSt.params[3], 0, '写 titlePrompt 不改注入正文 ⇒ 闸值 0（不预读库）');
});

test('P6b 等价性：SQL 侧那条渲染算术与 renderHomeAgentsMd 的真实字节逐组同数', () => {
  // 逐组钉「JS 算子 ≡ JS 真渲染」（口径同 0036 的 US-20）。两份预算各配**同名**的渲染：
  // 写侧闸那份配最坏情况名，DTO 预览那份配示例名。
  //
  // ⚠ 这条**只**管 JS 这一侧：SQL 里 `gate` 那段算术（`octet_length` / `convert_to`）在单测里**没有**
  //   执行过——在这里拄一遍 SQL 算式只是把一份算术誊成两份。那半边由真库腿
  //   `portal/integration/platform-prompts-db.mjs` 真的跑一次 `SAVE_SQL` 钉住（评审 F4 第 3 项）。
  const cases = ['', '# 覆写', 'O'.repeat(1000), '\n', '中文与 emoji 🚀 的字节数不是字符数'];
  const legs = [
    ['写侧闸那份（最坏情况名）', agentsMdGateRenderBudget(), agentsMdGateFdeName()],
    ['DTO 预览那份（示例名）', agentsMdRenderBudget({ fdeName: AGENTS_MD_EXAMPLE_FDE_NAME }), AGENTS_MD_EXAMPLE_FDE_NAME],
  ];
  for (const [label, budget, fdeName] of legs) {
    for (const override of cases) {
      const formula = agentsMdRenderedBytes(budget, { override });
      // #1008 方案 A：预算常量按**两门语言的逐项最大值**算（模板 / 节标题 / 标识行各自取大）⇒
      // 算子是「两门语言各自渲染的上界」，而**不是**某一次具体渲染的字节数：模板最大那份与标识行
      // 最大那份未必来自同一门语言（现在模板是英文大、标识行是中文大），混算的松弛最多几字节。
      // 所以这里钉的是**不得低估**（这才是闸的安全属性），不是逐字节相等。
      const zhBytes = bytes(renderHomeAgentsMd({ fdeName, override }));
      const enBytes = bytes(renderHomeAgentsMd({ fdeName, override, locale: 'en' }));
      assert.ok(formula >= zhBytes && formula >= enBytes,
        `${label}：override=${bytes(override)}B 时算子不得低估任何一门语言`
        + `（算子 ${formula}B，中文 ${zhBytes}B，英文 ${enBytes}B）`);
    }
    // 默认态：预算常量必须**至少**装得下那一档名字下的两份文件（中文那份逐字节不变由 M1 钉住）。
    const tail = budget.templateBytes + budget.identityTailBytes;
    assert.ok(
      tail >= bytes(renderHomeAgentsMd({ fdeName })) && tail >= bytes(renderHomeAgentsMd({ fdeName, locale: 'en' })),
      `${label}：默认态的预算常量必须装得下两门语言那份文件`,
    );
  }
});

/**
 * 评审 R8：SQL 侧那段渲染算术的**形状**闸（不是对账）。
 *
 * 为什么要常驻一条：`npm test` 是裸 `node --test`，`portal/integration/` 下的 `*.mjs` 不匹配它的
 * 测试文件名规则 ⇒ **假池从不执行 `SAVE_SQL`** 里那段 `octet_length(...)`。实测：把
 * `$5::bigint + octet_length(nxt.addendum)` 改回 `$5::bigint`（= 追加段那一列自己的字节不再进闸），
 * `npm test` 照样全绿 —— 拦住超限的是 JS 预闸（`P6`/`P13` 只跑假池）；只有真库腿 `P6b-db` 会红，
 * 而它不在 `npm test`/CI（R1 已把这句写进契约 §4.19-3）。
 *
 * 本格子挡的是「**SQL 那半边漂移**」：只钉算式的**片段形状**（两列各自的字节项 + 同一份常量预算），
 * 算式真值对账仍然归 `P6b-db`（它在真 PG 上逐组比 `gate.rendered_bytes` ≡ `agentsMdRenderedBytes`）。
 * 两边分工：这里挡住「改坏而默认流水线上没人报警」，那边挡住「写法对但值不对」。
 */

/** `SAVE_SQL` 里 `gate` 那段 `rendered_tokens` 的文本（取不到 ⇒ 不变式全算缺）。 */
function gateRenderTokensArithmeticOf(sql) {
  const start = sql.search(/\bgate\s+AS\s*\(/i);
  const aliasAt = sql.search(/\bAS\s+rendered_tokens\b/i);
  if (start < 0 || aliasAt <= start) return '';
  // 切片**包含**别名结尾（`AS rendered_tokens`），否则 `$4::bigint AS rendered_tokens` 整段进不来。
  const m = /\bAS\s+rendered_tokens\b/i.exec(sql.slice(aliasAt, aliasAt + 64));
  const aliasEnd = aliasAt + (m ? m[0].length : 'rendered_tokens'.length);
  return sql.slice(start, aliasEnd);
}

// #1153 token 闸：SQL 不再算字节，只把 JS 传来的 token 数与上限比。四条形状不变式（任一条破 ⇒ 闸漏 /
// 单位漂）。`renderedBytesShapeGaps` 的 token 后继：逐条报缺哪一条。
const INJECT_TOKENS_GATE_INVS = [
  { name: 'token 值由 SQL 参数 `$4::bigint` 带入', re: /\$4::bigint\s+AS\s+rendered_tokens/i },
  { name: 'SQL 的 gate 切片里**没有** `octet_length`（不再做字节算术）', no: /octet_length/i },
  { name: 'SQL 的 gate 切片里**没有** `+` 算术（不再拼接开销常量）', no: /\+/ },
];

/** 逐条判定一段 SQL 的 token 闸缺哪些不变式（返回**有序**缺失项名；全齐 ⇒ 空数组）。 */
function injectTokensGateGaps(sql) {
  const expr = gateRenderTokensArithmeticOf(sql);
  if (expr === '') {
    return ['找不到 `gate` CTE 里那段 `AS rendered_tokens` ⇒ 无法判定，当作全缺：'
      + INJECT_TOKENS_GATE_INVS.map((f) => f.name).join('；')];
  }
  const missing = INJECT_TOKENS_GATE_INVS.filter((f) => (f.re ? !f.re.test(expr) : f.no.test(expr))).map((f) => f.name);
  if (!/gate\.rendered_tokens\s*<=\s*\$5::bigint/i.test(sql)) {
    missing.push('比较式 `WHERE gate.rendered_tokens <= $5::bigint`（闸得真的拦得住 INSERT）');
  }
  return missing;
}

test('P6c SQL 侧 token 闸的形状闸：`$4` 带 token 数、gate 无字节算术、与 `$5` 比较（#1153）', () => {
  const gaps = injectTokensGateGaps(SAVE_SQL);
  assert.deepEqual(gaps, [], `真实 SQL 的 token 闸缺不变式：${gaps.join('；') || '（无）'}`);

  // 反向对照：只取 SQL 片段，逐条注入坏形状 ⇒ 形状闸逐条报缺（证明它真在盯每条，不是恒绿）。
  const noParam = SAVE_SQL.replace(/\$4::bigint\s+AS\s+rendered_tokens/, '0::bigint AS rendered_tokens');
  assert.ok(injectTokensGateGaps(noParam).includes(INJECT_TOKENS_GATE_INVS[0].name),
    '把 token 值换成硬编码 0 ⇒ 应报「没有 $4」');
  const withOctet = SAVE_SQL.replace(/\$4::bigint\s+AS\s+rendered_tokens/, "octet_length(nxt.override)::bigint AS rendered_tokens");
  assert.ok(injectTokensGateGaps(withOctet).includes(INJECT_TOKENS_GATE_INVS[1].name),
    'gate 里塞回字节算术 octet_length ⇒ 应报缺');
  const withPlus = SAVE_SQL.replace(/\$4::bigint\s+AS\s+rendered_tokens/, '$4::bigint + 0::bigint AS rendered_tokens');
  assert.ok(injectTokensGateGaps(withPlus).includes(INJECT_TOKENS_GATE_INVS[2].name),
    'gate 里塞回 `+` 算术 ⇒ 应报缺');
  const noCompare = SAVE_SQL.replace(/gate\.rendered_tokens <= \$5::bigint/, 'gate.rendered_tokens <= 99999999::bigint');
  assert.ok(injectTokensGateGaps(noCompare).some((n) => n.includes('$5::bigint')),
    '比较上限被硬编码（不走 $5 常量）⇒ 应报缺');
});

test('P13 闸只看注入正文、不看标识行 / 工位名（#1153）：override 空 ⇒ token = 模板最坏情况', async () => {
  // 旧口径按「最长合法工位名」的标识行字节卡上限；token 闸只算 `override || 模板`，
  // 标识行不进 prompt ⇒ 与工位名无关。这里钉：override 空 ⇒ 闸值恒 = 模板最坏情况，与标识行无关。
  const worst = agentsMdTemplateWorstTokens();
  assert.equal(agentsMdGateRenderTokens(''), worst, 'override 空 ⇒ 闸值 = 模板最坏情况 token 数');
  assert.ok(worst <= AGENTS_MD_INJECT_MAX_TOKENS, 'worst 远小于 16384 ⇒ 默认态存得进');

  // 走真写：拿真 SQL、真参数（save.params）钉住送进 SQL 的是**最坏情况**那份。
  // 261214-30：闸只看写入值 ⇒ 用覆写格写空串（恢复内置 = 模板）来验。
  const pool = new PromptsFakePool({ row: { agents_md_addendum: '', agents_md_override: '', title_prompt: '' } });
  await updatePlatformPrompts({ pool, field: 'agentsMd', text: '', actorId: ACTOR });
  const save = pool.statements.find((r) => /INSERT INTO platform_prompts/.test(r.sql));
  assert.ok(save, '这条要真走到 SQL');
  assert.equal(save.params.length, 7, 'SAVE_SQL 只带 7 参（标识行 / 模板字节那几份常量已退役）');
  assert.equal(save.params[3], worst, '$4 = 模板最坏情况 token 数（中 / 英取大）');
  assert.equal(save.params[4], AGENTS_MD_INJECT_MAX_TOKENS, '$5 = token 上限');
  // 闸不再按示例名 vs 最长工位名分两份预算：标识行字节不再进闸。
  assert.doesNotMatch(save.sql, /octet_length\(\s*nxt\./, 'gate 不再用 octet_length(nxt.*) 算字节');
});

test('P7 非字符串 / 缺字段 / 空 body ⇒ 400 validation_failed + details.field，且一格都不写', async () => {
  const bad = [
    ['数字', 42],
    ['布尔', true],
    ['对象', { a: 1 }],
    ['数组', ['x']],
    ['null', null],
    ['缺字段', undefined],
  ];
  for (const [label, value] of bad) {
    const pool = new PromptsFakePool({ row: { agents_md_override: '', title_prompt: '旧' } });
    let err = null;
    try {
      // `null` / `undefined` 走的是「键缺席」这一支（`text` 键值为 null ≡ 没填）。
      await updatePlatformPrompts({ pool, field: 'titlePrompt', text: value, actorId: ACTOR });
    } catch (caught) {
      err = caught;
    }
    assert.ok(err, `${label} 必须被拒`);
    assert.equal(err.code, 'validation_failed', `${label}：一律复用既有错误码`);
    assert.equal(err.details.field, 'text', `${label}：details.field 必须是 text`);
    assert.equal(pool.statements.length, 0, `${label}：一条语句都不该发（不落库）`);
    assert.equal(pool.row.title_prompt, '旧', `${label}：旧值仍在`);
  }

  // 空 body（`{}`）与 body 不是对象
  const pool = new PromptsFakePool();
  await assert.rejects(
    () => updatePlatformPrompts({ pool, field: 'titlePrompt', text: undefined, actorId: ACTOR }),
    (e) => e.code === 'validation_failed' && e.details.field === 'text' && e.details.max_bytes === TITLE_PROMPT_MAX_BYTES,
  );
  // 越界：标题提示词 2000 字节
  await assert.rejects(
    () => updatePlatformPrompts({ pool, field: 'titlePrompt', text: 'z'.repeat(TITLE_PROMPT_MAX_BYTES + 1), actorId: ACTOR }),
    (e) => e.details.field === 'text' && e.details.max_bytes === TITLE_PROMPT_MAX_BYTES,
    '标题提示词越界 ⇒ 同一形状的错误（超限也不落库）',
  );
  assert.equal(pool.statements.length, 0, '越界同样一条语句都没发');
  // 未知字段（路由拼错 / 以后加格子忘了登记）
  await assert.rejects(
    () => updatePlatformPrompts({ pool, field: 'nope', text: '', actorId: ACTOR }),
    (e) => e.code === 'validation_failed' && e.details.field === 'field',
  );
  // 边界值：正好等于上限 ⇒ 必须过（`>` 而不是 `>=`）
  const okPool = new PromptsFakePool();
  const ok = await updatePlatformPrompts({
    pool: okPool, field: 'titlePrompt', text: 'z'.repeat(TITLE_PROMPT_MAX_BYTES), actorId: ACTOR,
  });
  assert.equal(ok.prompts.titlePrompt.isDefault, false, '正好 2000 字节是合法值');
});

test('P9 各自守各自面：portal 的注入上限是 token，runner 的是字节，不再要求两常量相等（#1153）', () => {
  // 261214-26：portal 的写侧上限从「字节」改成「token」（引擎 estimateTokens）。
  // 它与 runner/lib/agents-md.js 的 AGENTS_MD_MAX_FILE_BYTES（盘上项目 AGENTS.md 的**字节**截断，
  // 本次不动）已不是同一件事 ⇒ 两者各自守各自的面，不再要求相等。
  assert.equal(AGENTS_MD_INJECT_MAX_TOKENS, 16 * 1024,
    'portal 注入正文的 token 上限钉在 16384 tokens');
  assert.equal(AGENTS_MD_MAX_FILE_BYTES, 16 * 1024,
    'runner 对盘上 AGENTS.md 的字节上限仍是 16 KiB（字节，本次不动）');
  // 两个 16384 只是数值巧合、单位不同（token ≠ 字节）⇒ 不能再拿一个去推另一个。
  assert.ok(estimateTokens(AGENTS_MD_TEMPLATE_BODY) !== AGENTS_MD_MAX_FILE_BYTES,
    '模板的 token 数（≪ 16384）与 runner 的字节上限数量级不同 ⇒ 证实两者不是一回事');
  // 261214-30（评审 MINOR③）：覆写那一格的字节上限退役（唯一上限是 token 闸）⇒ 字段表里 maxBytes=null。
  assert.equal(OVERRIDE_MAX_BYTES, 16 * 1024, '常量还在（老引用不炸），但字段表已不再用它当闸');
  assert.equal(PROMPT_FIELDS.agentsMd.maxBytes, null, '覆写格的字节上限退役：只有 token 闸');
  assert.equal(TITLE_PROMPT_MAX_BYTES, 2000);
  assert.equal(COACH_JUDGE_PROMPT_MAX_BYTES, 4000, '教练判官 system 写侧上限 = 4000');
  // 字段表与契约 §4 那张表逐格对齐（加格子必须同时登记上限与是否入队）
  assert.deepEqual(
    Object.entries(PROMPT_FIELDS).map(([k, v]) => [k, v.column, v.maxBytes, v.materialize]),
    [
      ['agentsMd', 'agents_md_override', null, true],
      ['titlePrompt', 'title_prompt', 2000, false],
      ['coachJudgePrompt', 'coach_judge_prompt', 4000, false],
      ['engineJudgePromptSystem', 'engine_judge_prompt_system', 2000, false],
      ['engineJudgePromptIntro', 'engine_judge_prompt_intro', 2000, false],
      ['engineJudgePromptInstruction', 'engine_judge_prompt_instruction', 2000, false],
      ['engineJudgePromptDirection', 'engine_judge_prompt_direction', 2000, false],
      ['engineJudgePromptAppendix', 'engine_judge_prompt_appendix', 2000, false],
      ['summarizerPromptSystem', 'summarizer_prompt_system', 2000, false],
      ['summarizerPromptGuide', 'summarizer_prompt_guide', 2000, false],
    ],
  );
});

// ---------------------------------------------------------------------------
// 3. 写侧的原子性与通知面（`P8` / `P10`）
// ---------------------------------------------------------------------------

test('P8 保存：写 platform_prompts 与审计在同一次 pool.query 里（三条字段路径逐条点名）', async () => {
  // ★ 判据本体是「**设置写与审计在同一条语句里**」，不是「整次保存只有一条 query」（评审 F4 第 2 项）：
  //   涉物化那两格本来就要 ① JS 预闸预读对面那一列的当前值 ② 列启用中的 FDE ③ 每台两条入队语句
  //   （bump revision + 写 outbox）。把「恰好一次 pool.query」当判据会把这条路径写死成不可扩展。
  //   ⇒ 这里数的是「**写 platform_prompts 的语句恰好 1 条**」，并把其余那几条**逐条点名**（多一条也红）。
  const countOf = (pool) => ({
    saves: pool.statements.filter((r) => /INSERT INTO platform_prompts/.test(r.sql)).length,
    audits: pool.statements.filter((r) => /INSERT INTO audit_log/.test(r.sql)).length,
    preReads: pool.statements.filter((r) => /^SELECT agents_md_addendum/.test(r.sql)).length,
    fdeList: pool.statements.filter((r) => /FROM users/.test(r.sql)).length,
    revisions: pool.statements.filter((r) => /INSERT INTO materialize_revisions/.test(r.sql)).length,
    outbox: pool.statements.filter((r) => /INSERT INTO materialize_outbox/.test(r.sql)).length,
    total: pool.statements.length,
    auditRows: pool.audit.length,
  });
  const assertSameStatement = (pool) => {
    const saves = pool.statements.filter((r) => /INSERT INTO platform_prompts/.test(r.sql));
    const audits = pool.statements.filter((r) => /INSERT INTO audit_log/.test(r.sql));
    assert.equal(saves.length, 1, '写 platform_prompts 的语句恰好 1 条');
    assert.equal(audits.length, 1, '写 audit_log 的语句恰好 1 条');
    assert.equal(audits[0].sql, saves[0].sql, '设置与审计是**同一条**语句（拆两条 = 退回旧的两个洞）');
    assert.match(saves[0].sql, /FOR UPDATE/, '旧值必须带行锁快照（并发保存才不会把 previous_* 记成自己进来之前）');
    assert.equal(pool.audit.length, 1, 'audit_log 恰好 1 行');
  };

  // —— 路径①：`title_prompt`（不进 `~/AGENTS.md` ⇒ 不预读、不入队）——
  const titlePool = new PromptsFakePool();
  const saved = await updatePlatformPrompts({ pool: titlePool, field: 'titlePrompt', text: '只用一句中文标题。', actorId: ACTOR });
  assertSameStatement(titlePool);
  assert.deepEqual(countOf(titlePool), {
    saves: 1, audits: 1, preReads: 0, fdeList: 0, revisions: 0, outbox: 0, total: 1, auditRows: 1,
  }, '这一格只可能有一条语句：预读与入队都只属于渲染那两格（多出来的每一条都要在这里点名）');
  assert.equal(saved.materializeEnqueued, 0, 'title-prompt 不涉物化 ⇒ 不入队');
  const details = JSON.parse(titlePool.audit[0].details);
  assert.equal(titlePool.audit[0].action, AUDIT_ACTION);
  assert.equal(titlePool.audit[0].target, AUDIT_TARGET);
  assert.deepEqual(Object.keys(details).sort(), ['field', 'previous_bytes', 'previous_sha256', 'text_bytes', 'text_sha256'],
    '审计只存摘要不存正文（契约 §4：16 KiB × 2 塞进 jsonb 不值）');
  assert.equal(details.field, 'title_prompt');
  assert.equal(details.text_sha256, sha('只用一句中文标题。'));
  assert.equal(details.previous_sha256, sha(''), '第一次保存的前一份就是空串');
  // 第二次保存：previous_* 必须是**紧邻的前一个值**（审计存在的唯一理由），且仍然每次恰好一条。
  await updatePlatformPrompts({ pool: titlePool, field: 'titlePrompt', text: '换一版。', actorId: ACTOR });
  const details2 = JSON.parse(titlePool.audit[1].details);
  assert.equal(details2.previous_sha256, sha('只用一句中文标题。'));
  assert.equal(details2.previous_bytes, bytes('只用一句中文标题。'));
  assert.equal(titlePool.audit.length, 2, '每次保存恰好一条审计，不多写');
  assert.equal(countOf(titlePool).saves, 2, '两次保存 = 两条写语句（一条都不能多）');

  // —— 路径②：`agents_md_override`（写 + 列 FDE + 每台两条入队）——
  const addPool = new PromptsFakePool({ fdes: ['f1', 'f2'] });
  const savedAdd = await updatePlatformPrompts({ pool: addPool, field: 'agentsMd', text: '新约定', actorId: ACTOR });
  assertSameStatement(addPool);
  assert.deepEqual(countOf(addPool), {
    saves: 1, audits: 1, preReads: 0, fdeList: 1, revisions: 2, outbox: 2, total: 6, auditRows: 1,
  }, '261214-30：预读退役（闸只看本次写入值）⇒ 写 1 + 列 FDE 1 + 每台 2×2 入队 = 6 条');
  assert.equal(savedAdd.materializeEnqueued, 2);

  // —— 路径③：`agents_md_override` 0 台启用中的工位 ⇒ 入队那四条不该存在 ——
  const ovrPool = new PromptsFakePool();
  const savedOvr = await updatePlatformPrompts({ pool: ovrPool, field: 'agentsMd', text: '# 整段覆写', actorId: ACTOR });
  assertSameStatement(ovrPool);
  assert.deepEqual(countOf(ovrPool), {
    saves: 1, audits: 1, preReads: 0, fdeList: 1, revisions: 0, outbox: 0, total: 2, auditRows: 1,
  }, '没有启用中的工位时不得凭空多出几条入队语句（列 FDE 那一条仍要在：它是“为什么是 0”的证据）');
  assert.equal(savedOvr.materializeEnqueued, 0);
});

test('P8b 审计写不进去 ⇒ 整条语句失败而设置一格没变（语句级原子）', async () => {
  const pool = new PromptsFakePool({
    row: { agents_md_override: '', title_prompt: '旧' }, failAudit: true,
  });
  await assert.rejects(
    () => updatePlatformPrompts({ pool, field: 'titlePrompt', text: '新', actorId: ACTOR }),
    (e) => e.code === 'internal' && e.httpStatus === 500,
    '审计失败要报 500，不许静默回 200',
  );
  assert.equal(pool.row.title_prompt, '旧', '设置没被改（这正是"一条语句"存在的理由）');
});

test('P15 保存炸在驱动手里 ⇒ 500 的 message 是静态串（表名/约束名不外泄），细节只进服务端日志', async () => {
  // 真库的报错原文长这样（PG 的措辞）：relation / column / constraint 名全在里面。`http.js` 是
  // 把 `err.message` 原样 `sendJson` 出去的 ⇒ 拼进响应就等于把 schema 形状送给浏览器（评审 R6）。
  // 先例：`upload-settings.js` 那两条 `internal` 用的都是静态串。
  const driverMsg = 'insert or update on table "platform_prompts" violates '
    + 'check constraint "platform_prompts_title_prompt_len"';
  const { log, warns } = captureLog();
  const pool = new PromptsFakePool({ row: SEEDED_ROW(), failSaveWith: new Error(driverMsg) });
  const err = await updatePlatformPrompts({ pool, field: 'titlePrompt', text: '新约定', actorId: ACTOR, log })
    .then(() => null, (e) => e);
  assert.ok(err instanceof Error && err.code === 'internal' && err.httpStatus === 500,
    `必须仍是 500 internal，实际 ${err?.code}/${err?.httpStatus}`);
  assert.doesNotMatch(err.message, /platform_prompts|relation|constraint|violates check/i,
    `500 的 message 里不许出现驱动字样（原文：${err.message}）`);
  const logged = warns.join('\n');
  assert.match(logged, /platform_prompts|constraint/i, '细节必须进服务端日志，否则值班无从下手');
  assert.doesNotMatch(logged, /WITH snap|octet_length/, '日志不许把整条 SQL 抄进去');
  assert.doesNotMatch(logged, /新约定/, '日志不许把参数值（提示词正文，可能含用户内容）抄进去');

  // HTTP 面：同一件事走真 `createServer`，响应体里也不许出现这些字样。
  const s = await startAdmin({ poolOpts: { failSaveWith: new Error(driverMsg) } });
  try {
    const got = await readResp(await call(s, {
      path: '/api/admin/prompts/title-prompt', method: 'PUT', body: { text: '新约定' },
    }));
    assert.equal(got.status, 500, `驱动失败必须 500；实际 ${got.status} ${got.text}`);
    assert.equal(got.json.error.code, 'internal', '不新增错误码（契约 §6）');
    assert.doesNotMatch(got.text, /platform_prompts|relation|constraint|violates check/i,
      `响应体泄露了驱动字样：${got.text}`);
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------
// `P12`：首写并发（评审 F1）。假池里两种快照 = 「已种行」（迁移 0043 现在的形态）与「无行」
// （加种行之前的形态）：同一个假池、同一对输入，一边绿一边病 ⇒ 钉住的才是「种行」这件事本身。
// 真并行与真行锁在 `portal/integration/platform-prompts-db.mjs`（真库腿）钉；这里钉的是语义。
// ---------------------------------------------------------------------------

/** 迁移 0043 种下的那一行：三列都是 DEFAULT `''`（= 跟随内置）。 */
const SEEDED_ROW = () => ({
  agents_md_override: '', title_prompt: '', updated_at: null, updated_by: null,
});

const saveAudit = (pool) => pool.audit.map((r) => JSON.parse(r.details));

test('P12a 同字段并发首写（已种行）⇒ 后落笔那条的 previous_* 是前一条的正文，不是空串', async () => {
  const texts = ['第一版平台约定', '第二版平台约定'];
  const run = (pool) => Promise.all(texts.map((text) => updatePlatformPrompts({ pool, field: 'titlePrompt', text, actorId: ACTOR })));

  const pool = new PromptsFakePool({ row: SEEDED_ROW(), concurrent: 2 });
  const saved = await run(pool);
  assert.equal(saved.length, 2, '两条保存都成功（一条也不该被拒）');
  assert.equal(pool.statements.filter((r) => /INSERT INTO platform_prompts/.test(r.sql)).length, 2,
    '两条保存语句都真到了库里（假池的到达栅栏会卡住“默默串行”的形状）');
  assert.equal(pool.audit.length, 2, '每次保存恰好一条审计 ⇒ 两条就是两条');
  const audits = saveAudit(pool);
  const textOf = (digest) => texts.find((t) => sha(t) === digest) ?? null;
  // 提交顺序 = 审计写入顺序（审计与写入是同一条语句），所以 audits[0] 就是先落笔那一条。
  assert.equal(audits[0].previous_sha256, sha(''), '先落笔那条看到的本来就是「没人配过」（种下来的是空行）');
  assert.notEqual(audits[1].previous_sha256, sha(''),
    '★ 后落笔那条的 previous_* 是空串 = 前一条被丢了（评审 F1 的丢更新形状）');
  assert.equal(audits[1].previous_sha256, audits[0].text_sha256,
    '★ previous_* 必须是前一条的正文指纹（审计存在的唯一理由）');
  assert.ok(textOf(audits[1].previous_sha256), 'previous_sha256 必须是本次两条正文里的那一条（不是任何第三份值）');
  assert.equal(audits[1].previous_bytes, bytes(textOf(audits[1].previous_sha256)),
    'previous_bytes 与 previous_sha256 得说同一件事');
  // 不假设谁先谁后：只要求「库里那份 = 后落笔那一条写的」。
  assert.equal(sha(pool.row.title_prompt), audits[1].text_sha256, '最后一笔赢，但绝不赢在空串上');

  // ★ 反向自证：同一个假池、同一对输入，把种子行拿掉（= 未种行的旧形态）⇒ 病必须复现得出来。
  //   复现不出来才真正可怕：那意味着上面那条绿是假池太宽松给的，不是种行给的。
  const old = new PromptsFakePool({ row: null, concurrent: 2 });
  await run(old);
  const oldAudits = saveAudit(old);
  assert.equal(oldAudits.length, 2, '两条也各写一条审计（审计不会少，会错）');
  assert.equal(oldAudits[1].previous_sha256, sha(''),
    '无行 ⇒ `FOR UPDATE` 锁不到任何东西 ⇒ 两条各拿一份空快照 ⇒ 后一条把前一条记成「之前没人配过」');
});

test('P12b 跨字段并发首写（已种行）⇒ 两格都在，先写那一格没被后一条刷成空', async () => {
  const run = (pool) => Promise.all([
    updatePlatformPrompts({ pool, field: 'agentsMd', text: 'A：平台补充约定', actorId: ACTOR }),
    updatePlatformPrompts({ pool, field: 'titlePrompt', text: 'B：只用一句中文标题。', actorId: ACTOR }),
  ]);

  const pool = new PromptsFakePool({ row: SEEDED_ROW(), concurrent: 2 });
  await run(pool);
  assert.equal(pool.row.agents_md_override, 'A：平台补充约定', '后写那条不得把别人那一格刷掉');
  assert.equal(pool.row.title_prompt, 'B：只用一句中文标题。');
  assert.equal(pool.audit.length, 2, '两格各一条审计');
  assert.deepEqual(saveAudit(pool).map((d) => d.field).sort(), ['agents_md_override', 'title_prompt']);

  // ★ 反向自证（未种行的旧形态）：后一条拿的是空快照 ⇒ 它把先写那一格当「本来就没值」刷掉了。
  const old = new PromptsFakePool({ row: null, concurrent: 2 });
  await run(old);
  const wiped = ['agents_md_override', 'title_prompt'].filter((c) => old.row[c] === '');
  assert.equal(wiped.length, 1, `丢更新：两格里必须恰好被刷掉一格（实际 ${JSON.stringify(old.row)}）`);
  assert.equal(saveAudit(old)[1].previous_sha256, sha(''), '跨字段也一样：后一条的 previous_* 记的是空串');
});

test('P10 入队条数 = 启用中的 FDE 数；入队抛错 ⇒ 保存仍然成功 + materializeEnqueued=0 + warn', async () => {
  const pool = new PromptsFakePool({ fdes: ['f1', 'f2', 'f3'] });
  const saved = await updatePlatformPrompts({ pool, field: 'agentsMd', text: '约定', actorId: ACTOR });
  assert.equal(saved.materializeEnqueued, 3,
    '三台启用中的工位 ⇒ 三条入队（N 的口径 = `enqueueMaterializeForAllFdes` '
    + '列启用中工位的谓词 `fde_name IS NOT NULL AND status IN ('
    + "'active', 'awaiting_credential')`，不是全量工位）");
  assert.equal(pool.outbox.length, 3);
  const outboxParams = pool.outbox.map((r) => r.params);
  assert.deepEqual(outboxParams.map((p) => p[0]).sort(), ['f1', 'f2', 'f3'], '每条都点名一台 FDE');
  // ★ `op` 必须是字面量 `upsert`（`outbox.js` 的 `enqueueMaterializeOp` 把 op 放在 `$2`）。
  //   旧写法 `/upsert/.test(JSON.stringify(params)) || true` 里那个 `|| true` 把整句变成恒真 ⇒ 这条
  //   什么都没断（op 漂成 `delete` 也照绿）。现在逐条比字面量。
  assert.deepEqual(outboxParams.map((p) => p[1]), ['upsert', 'upsert', 'upsert'],
    'op 逐条必须是 upsert（重物化不是销号：runner 侧按这个字面量决定要不要重建文件）');
  assert.deepEqual(outboxParams.map((p) => p[3]), ['{}', '{}', '{}'], 'payload 空对象（latest-wins，不携带正文）');
  assert.equal(pool.revisions.length, 3, '每条都先 bump 该 FDE 的 revision head（latest-wins 语义）');

  // 入队抛错：保存**仍然成功**（设置本身就是真相，入队只是通知）
  const { log, warns } = captureLog();
  const badPool = new PromptsFakePool({ fdes: ['f1', 'f2'], failEnqueue: true });
  const saved2 = await updatePlatformPrompts({ pool: badPool, field: 'agentsMd', text: '约定', actorId: ACTOR, log });
  assert.equal(saved2.prompts.agentsMd.override, '约定', '保存已成功');
  assert.equal(saved2.materializeEnqueued, 0, '=0 ⇒ 页面要说「已保存，但物化未通知」');
  assert.ok(warns.length >= 1, '必须留 warn（否则运维以为已经通知过了）');
  assert.match(warns.join('\n'), /物化|重建/, 'warn 要说清后果（等全量重建才收敛）');

  // 「列出启用中的 FDE」这一步就炸 ⇒ 同样是 0 + warn，不炸保存
  const listBad = new PromptsFakePool();
  listBad.statements.length = 0;
  const origQuery = listBad.query.bind(listBad);
  listBad.query = async (sql, params) => (sql.includes('fde_name IS NOT NULL')
    ? Promise.reject(new Error('db down')) : origQuery(sql, params));
  const saved3 = await updatePlatformPrompts({ pool: listBad, field: 'agentsMd', text: '# 覆写', actorId: ACTOR, log });
  assert.equal(saved3.prompts.agentsMd.override, '# 覆写');
  assert.equal(saved3.materializeEnqueued, 0);

  // 0 台启用中的 FDE（例：全被停用）⇒ 保存成功、条数 0、不发多余的语句
  const nonePool = new PromptsFakePool();
  const saved4 = await updatePlatformPrompts({ pool: nonePool, field: 'agentsMd', text: '# 覆写', actorId: ACTOR });
  assert.equal(saved4.materializeEnqueued, 0);
  assert.equal(nonePool.outbox.length, 0);
});

// ---------------------------------------------------------------------------
// 4. HTTP 层（`P7b` / `P8c` + DTO 契约）
// ---------------------------------------------------------------------------

const ADMIN = {
  id: 'd0000000-0000-4000-8000-0000000000a1', login: 'root', display_name: 'Root',
  role: 'admin', fde_name: null, auth_source: 'local', status: 'active',
};
const FDE_USER = {
  id: 'd0000000-0000-4000-8000-0000000000a2', login: 'alice', display_name: 'Alice',
  role: 'fde', fde_name: 'alice', auth_source: 'local', status: 'active',
};
// #664：第二个管理员（证限流 key 含**操作者**：root 被封不影响 root2）。
const ADMIN2 = {
  id: 'd0000000-0000-4000-8000-0000000000a3', login: 'root2', display_name: 'Root2',
  role: 'admin', fde_name: null, auth_source: 'local', status: 'active',
};

/**
 * FakePool + `platform_prompts` 那三条 SQL（HTTP 层要真走会话鉴权，所以复用 FakePool 的会话面）。
 *
 * ⚠ 审计计数**复用 FakePool 自己的 `audit` 数组**，不再在子类上写 `get audit()`：
 * `FakePool` 的 `audit` 是**构造期赋的自有数据属性**（`fake-pool.js` 里 `this.audit = []`），而派生类的
 * prototype getter 在 `super()` 之前就已生效 ⇒ 基类那句赋值当场报 `Cannot set property audit …
 * which has only a getter`（测试自己的坑，不是产品问题）。改测试侧：把假 pool 的审计账本**换成同一个数组**，
 * 断言仍写 `pool.audit`（口径不变，也不去改 `fake-pool.js` 迁就）。
 */
class HttpPromptsPool extends FakePool {
  constructor(opts = {}) {
    super({ users: [ADMIN, ADMIN2, FDE_USER] });
    this.prompts = new PromptsFakePool(opts);
    this.prompts.audit = this.audit;        // 同一个数组：两条计数入口合成一本账
    for (const u of [ADMIN, ADMIN2, FDE_USER]) {
      const token = `${u.login}-tok`;
      this.tokens = this.tokens || new Map();
      this.tokens.set(u.login, token);
      this.sessions.push({
        id: `s-${u.login}`, user_id: u.id, token_hash: hashToken(token),
        created_at: new Date(), expires_at: new Date(Date.now() + 3_600_000),
        last_seen_at: new Date(), revoked_at: null,
      });
    }
  }

  async query(sql, params = []) {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.includes('platform_prompts')) return this.prompts.query(sql, params);
    if (s.includes('fde_name IS NOT NULL')) return this.prompts.query(sql, params);
    if (s.includes('INSERT INTO materialize_revisions') || s.includes('INSERT INTO materialize_outbox')) {
      return this.prompts.query(sql, params);
    }
    return super.query(sql, params);
  }
}

async function startAdmin({ poolOpts = {}, rateLimit } = {}) {
  const pool = new HttpPromptsPool(poolOpts);
  const config = {
    cookie: cookieSettings('dev-http', 604800),
    sessionTtlSeconds: 604800,
    sessionRenewIntervalSeconds: 3600,
    pendingTokenTtlSeconds: 120,
    totp: { issuer: 'T', digits: 6, period: 30, window: 1 },
    loginRateLimit: { maxFailures: 5, windowMs: 60_000, blockMs: 60_000, maxEntries: 100 },
    totpRateLimit: { maxFailures: 5, windowMs: 60_000, blockMs: 60_000, perTokenMaxFailures: 5, maxEntries: 100 },
    kdfConcurrency: 2, kdfQueueLimit: 10, kdfQueueTimeoutMs: 30_000,
    maxLoginLength: 128, maxPasswordLength: 256,
    staticDir: fs.mkdtempSync(path.join(os.tmpdir(), 'station-static-prompts-')),
    userSpaceRoot: fs.mkdtempSync(path.join(os.tmpdir(), 'station-userspace-prompts-')),
    // #664：只给提示词限流留一个测试旋钮（不传 ⇒ http.js 默认 30）。
    ...(rateLimit ? { platformPromptsRateLimit: rateLimit } : {}),
    fdeUid: process.getuid?.() ?? 1000,
    fdeGid: process.getgid?.() ?? 1000,
  };
  const server = createServer({ pool, config });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    pool,
    base: `http://127.0.0.1:${server.address().port}`,
    cookieFor: (login) => `fde_session_dev=${pool.tokens.get(login)}`,
    close: () => new Promise((r) => server.close(r))
      .finally(() => fs.rmSync(config.staticDir, { recursive: true, force: true }))
      .finally(() => fs.rmSync(config.userSpaceRoot, { recursive: true, force: true })),
  };
}

const call = (s, { path: p, method = 'GET', body, login = 'root' } = {}) => fetch(`${s.base}${p}`, {
  method,
  headers: { cookie: s.cookieFor(login), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
  body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
});

async function readResp(res) {
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* 非 JSON：留给断言消息看 text */ }
  return { status: res.status, text, json };
}

test('P7b HTTP：空 body / 非字符串 ⇒ 400 validation_failed + details.field=text；表不存在也回 200', async () => {
  const s = await startAdmin();
  try {
    const empty = await readResp(await call(s, { path: '/api/admin/prompts/title-prompt', method: 'PUT', body: {} }));
    assert.equal(empty.status, 400, `空 body 必须 400；实际 ${empty.status} ${empty.text}`);
    assert.equal(empty.json.error.code, 'validation_failed', '不新增错误码（契约 §6）');
    assert.equal(empty.json.error.details.field, 'text');

    const number = await readResp(await call(s, { path: '/api/admin/prompts/title-prompt', method: 'PUT', body: { text: 42 } }));
    assert.equal(number.status, 400);
    assert.equal(number.json.error.details.field, 'text');

    // `text` 是 null ≡ 没填（契约：`''` 才是合法值）
    const nul = await readResp(await call(s, { path: '/api/admin/prompts/title-prompt', method: 'PUT', body: { text: null } }));
    assert.equal(nul.status, 400);
    assert.equal(nul.json.error.details.field, 'text');

    // 体不是对象
    const notObj = await readResp(await call(s, { path: '/api/admin/prompts/title-prompt', method: 'PUT', body: '"just a string"' }));
    assert.equal(notObj.status, 400);
    assert.equal(notObj.json.error.details.field, 'body');

    // 读失败（表不存在）⇒ GET 仍然 200（配置面坏了不该让这一页白屏，也不是 500）
    s.pool.prompts.failSelect = new Error('relation "platform_prompts" does not exist');
    const get = await readResp(await call(s, { path: '/api/admin/prompts' }));
    assert.equal(get.status, 200, `表不存在也必须 200；实际 ${get.status} ${get.text}`);
    assert.equal(get.json.reason, 'read_failed');
    assert.equal(get.json.titlePrompt.defaultText, TITLE_SYSTEM_PROMPT, '读失败也要能显示内置默认');
  } finally {
    await s.close();
  }
});

test('P8c HTTP：GET DTO 是契约 §6 那一套键；PUT 200 = 保存后的完整 GET DTO + materializeEnqueued（且审计恰好 1 条）', async () => {
  const s = await startAdmin({ poolOpts: { fdes: ['f1', 'f2'] } });
  try {
    const get = await readResp(await call(s, { path: '/api/admin/prompts' }));
    assert.equal(get.status, 200);
    assert.deepEqual(Object.keys(get.json).sort(), [
      // 工单 261215-01（issue #1177 片 A）：新增两个分组对象 engineJudgePrompt / summarizerPrompt。
      'agentsMd', 'coachJudgePrompt', 'engineJudgePrompt', 'readonly', 'reason', 'summarizerPrompt',
      'titlePrompt', 'updatedAt', 'updatedBy',
    ], 'GET DTO 的键集（多一个键就得让前端切片 B 一起知道）');
    assert.deepEqual(Object.keys(get.json.agentsMd).sort(), [
      // 工单 261214-21：`body` = 会被注入的那份正文；`defaultBody` = 代码里的内置正文。
      // #1153：`bodyTokens` / `templateTokens` / `renderedLimitTokens` 是 token 口径的展示与上限。
      'body', 'bodyTokens', 'defaultBody',
      'effectiveBytes', 'effectiveText', 'isDefault', 'isOverridden', 'maxBytes', 'override',
      'renderedLimitTokens', 'templateBytes', 'templateTokens',
    ]);
    assert.deepEqual(Object.keys(get.json.titlePrompt).sort(), ['bytes', 'defaultText', 'isDefault', 'maxBytes', 'text']);
    assert.deepEqual(get.json.readonly, [
      { key: 'runnerSystemPrompt' }, { key: 'childSystemPrompt' },
      { key: 'toolDescriptions' }, { key: 'engineNotices' },
    ]);
    assert.equal(get.json.agentsMd.renderedLimitTokens, AGENTS_MD_INJECT_MAX_TOKENS);
    assert.equal(get.json.agentsMd.templateTokens, agentsMdTemplateWorstTokens(),
      'templateTokens = 中 / 英模板取大的那份 token 数');
    assert.equal(get.json.agentsMd.bodyTokens, agentsMdBodyInjectTokens(get.json.agentsMd.body),
      'bodyTokens = 当前注入正文的 token 数（引擎同一个估算器）');
    assert.ok(get.json.agentsMd.bodyTokens > 0, '默认态注入正文（模板）token > 0');
    assert.equal(get.json.agentsMd.templateBytes, get.json.agentsMd.effectiveBytes, '默认态：两者就是同一份文件');
    assert.equal(get.json.agentsMd.effectiveText, renderHomeAgentsMd({ fdeName: 'example' }),
      'effectiveText 用固定示例名 example 渲染 ⇒ 可对比、可断言');
    assert.doesNotMatch(get.json.agentsMd.effectiveText, /\d{4}-\d{2}-\d{2}/, '零时间戳（prompt 缓存稳定前缀）');
    const again = await readResp(await call(s, { path: '/api/admin/prompts' }));
    assert.equal(again.json.agentsMd.effectiveText, get.json.agentsMd.effectiveText, '两次读逐字节相同（零动态量）');

    const put = await readResp(await call(s, {
      path: '/api/admin/prompts/agents-md', method: 'PUT', body: { text: '# 收工前跑 smoke。' },
    }));
    assert.equal(put.status, 200, `保存必须 200；实际 ${put.status} ${put.text}`);
    assert.equal(put.json.agentsMd.override, '# 收工前跑 smoke。', '响应出自 RETURNING，不是回显输入');
    assert.equal(put.json.materializeEnqueued, 2, '两台启用中的 FDE ⇒ 2');
    assert.ok(put.json.agentsMd.effectiveText.startsWith('# 收工前跑 smoke。'), 'PUT 响应就是**完整** GET DTO');
    assert.equal(put.json.updatedAt, '2026-11-16T09:00:00.000Z');
    assert.equal(s.pool.audit.length, 1, 'http.js 不得再补一笔 auth.audit ⇒ 审计恰好 1 条');

    // 越界（token 超限）在 HTTP 层同样 400：写覆写格、正文 token 超上限（261214-30：闸只看本次写入值）。
    const over = await readResp(await call(s, {
      path: '/api/admin/prompts/agents-md', method: 'PUT', body: { text: 'y'.repeat(60000) },
    }));
    assert.equal(over.status, 400);
    assert.equal(over.json.error.code, 'validation_failed');
    assert.equal(over.json.error.details.render_limit_tokens, AGENTS_MD_INJECT_MAX_TOKENS);
    assert.ok(over.json.error.details.rendered_tokens > AGENTS_MD_INJECT_MAX_TOKENS,
      'details.rendered_tokens 是本次注入正文的 token 数（> 上限）');
    assert.equal(s.pool.prompts.row.agents_md_override, '# 收工前跑 smoke。', '超限不落库（前一次成功保存的值不变）');

    // 鉴权与路由：非管理员 403、方法不对 405（零新错误码）
    const forbidden = await readResp(await call(s, { path: '/api/admin/prompts', login: 'alice' }));
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.json.error.code, 'forbidden');
    const badMethod = await readResp(await call(s, { path: '/api/admin/prompts', method: 'DELETE' }));
    assert.equal(badMethod.status, 405);
    assert.equal(badMethod.json.error.code, 'method_not_allowed');
    const badPath = await readResp(await call(s, { path: '/api/admin/prompts/nope', method: 'PUT', body: { text: '' } }));
    assert.equal(badPath.status, 404, '未知子路径 ⇒ 落到既有 404，不新造码');
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------
// 4b. #664 三条提示词 PUT 的速率限制（限流器口径照登录 / mailtest / tls）。
//   四条判据对应：③ 真请求打出 429 + code + retryable；④ 三条端点都覆盖；
//   key = 操作者 + 端点（换端点 / 换操作者互不影响）；反向自证见下一条 `P16b`。
// ---------------------------------------------------------------------------

test('#664P16 两条 PUT 各自独立限流：同端点第 4 次成功保存 ⇒ 429；换端点/换操作者不受影响', async () => {
  const s = await startAdmin({
    rateLimit: { maxFailures: 3, windowMs: 60_000, blockMs: 60_000, maxEntries: 100 },
  });
  try {
    // 两条端点逐个打满：前 3 次 200、第 4 次 429。key 含端点 slug ⇒ 两条互不影响
    // ⇒ 若 key 只按操作者，后一条端点会在 agents-md 已封后直接 429（这里前 3 次仍 200 ⇒ 键含端点）。
    for (const slug of ['agents-md', 'title-prompt']) {
      for (let i = 0; i < 3; i += 1) {
        const ok = await readResp(await call(s, {
          path: `/api/admin/prompts/${slug}`, method: 'PUT', body: { text: `约定-${slug}-${i}` },
        }));
        assert.equal(ok.status, 200, `端点 ${slug} 未触顶的第 ${i + 1} 次应 200；实际 ${ok.status} ${ok.text}`);
      }
      const res = await call(s, {
        path: `/api/admin/prompts/${slug}`, method: 'PUT', body: { text: `约定-${slug}-blocked` },
      });
      const blocked = await readResp(res);
      assert.equal(blocked.status, 429,
        `端点 ${slug} 漏挂限流器：第 4 次应当 429（key=platformPrompt:${slug}:<actor>）；实际 ${blocked.status} ${blocked.text}`);
      assert.equal(blocked.json.error.code, 'rate_limited', `端点 ${slug} 的 429 必须是 rate_limited 码`);
      assert.equal(blocked.json.error.retryable, true, `端点 ${slug} 的 429 必须 retryable:true`);
      assert.ok(Number(res.headers.get('retry-after')) > 0,
        `端点 ${slug} 的 429 必须带正数 Retry-After 头`);
    }
    // key 含操作者：root 已把两条都打到封禁，另一管理员 root2 保存 agents-md 仍应 200。
    const other = await readResp(await call(s, {
      path: '/api/admin/prompts/agents-md', method: 'PUT', body: { text: '另一个管理员' }, login: 'root2',
    }));
    assert.equal(other.status, 200,
      `限流 key 含操作者：root 已被封，root2 保存 agents-md 仍应 200；实际 ${other.status} ${other.text}`);
  } finally {
    await s.close();
  }
});

test('#664P16b 反向自证：把限流器摘掉（阈值放到 1000）⇒ 两条端点连打 6 次全 200、绝不 429', async () => {
  // 把阈值放到一个管理员不可能达到的值 ⇒ 等于摘掉限流器。三条端点连打都回 200、
  // 一个 429 也没 ⇒ 上一格（P16）那个 429 确实是限流器造的（而不是假池 / 别的闸），且每个端点都挂了它。
  // 反向自证：把 `http.js` 里某个端点的限流闸摘掉，P16 那条带 `端点 <slug>` 的断言必红并点名该端点。
  const s = await startAdmin({
    rateLimit: { maxFailures: 1000, windowMs: 60_000, blockMs: 60_000, maxEntries: 100 },
  });
  try {
    for (const slug of ['agents-md', 'title-prompt']) {
      for (let i = 0; i < 6; i += 1) {
        const r = await readResp(await call(s, {
          path: `/api/admin/prompts/${slug}`, method: 'PUT', body: { text: `连点-${slug}-${i}` },
        }));
        assert.notEqual(r.status, 429,
          `端点 ${slug}：限流器摘掉后第 ${i + 1} 次不该再 429；实际 ${r.status} ${r.text}`);
        assert.equal(r.status, 200, `端点 ${slug} 第 ${i + 1} 次应当 200；实际 ${r.status} ${r.text}`);
      }
    }
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------
// 5. `T1` 改名链路：两条路径都把 DB 生效值当 system 发出去
// ---------------------------------------------------------------------------

const TITLE_USER_ID = '00000000-0000-4000-8000-0000000000b1';
const TITLE_SESSION_ID = 'b1b2c3d4-2222-4222-8222-abcdefabcdef';
const TITLE_BINDING = {
  fde_id: TITLE_USER_ID, api_key: 'sk-secret-1', state: 'active', gateway: 'litellm',
  provider_id: 'deepseek', main_model_id: 'mi-1', main_model_name: 'deepseek-flash',
  embedding_model_id: null, vision_model_id: null,
};

function fakeChatFetch(content = '一个标题') {
  const calls = [];
  const fetchImpl = (url, init) => {
    calls.push({ url, init, body: (() => { try { return JSON.parse(init.body); } catch { return null; } })() });
    return Promise.resolve({ ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content } }] }) });
  };
  return { calls, fetchImpl };
}

/** 改名链路的最小 fake 会话池：锚点 + transcript + 活绑定 + `platform_prompts`（判据就是最后一项）+ 属主语言（#1008）。 */
class TitlePool {
  constructor({ prompts = null, locale = null } = {}) {
    this.sessionRow = {
      id: TITLE_SESSION_ID, user_id: TITLE_USER_ID, project_id: null, cwd: '~/projects/demo',
      title: '', title_source: 'auto', model: null, status: 'active', last_seq: 3,
      created_at: new Date(), updated_at: new Date(),
    };
    const anchored = [
      {
        id: 'm1', session_id: TITLE_SESSION_ID, run_id: 'r1', seq: 1, role: 'user',
        content: '帮我修复登录页白屏', synthetic: false, attachments: [],
      },
      {
        id: 'm2', session_id: TITLE_SESSION_ID, run_id: 'r1', seq: 2, role: 'assistant',
        content: '锚点侧的收尾旧文', synthetic: false, attachments: [],
      },
    ];
    this.prompts = prompts;
    this.locale = locale;      // 会话属主的 `users.locale`（null = 没设过 ⇒ 内置落中文）
    this.updates = [];
    this.text = createSessionTextHandler({
      messages: anchored,
      transcriptRows: [engineTranscriptRow({
        sessionId: TITLE_SESSION_ID, runId: 'r1', round: 1,
        userText: '帮我修复登录页白屏', assistantText: '已完成：登录页白屏已修复',
      }), inputTranscriptRow({ sessionId: TITLE_SESSION_ID, messageId: 'm1', text: '帮我修复登录页白屏' })],
      sessionId: TITLE_SESSION_ID,
    });
  }

  async query(sql, params = []) {
    const s = sql.replace(/\s+/g, ' ').trim();
    const hit = this.text(s, params);
    if (hit) return hit;
    if (s.includes('FROM platform_prompts')) return { rows: this.prompts ? [{ ...this.prompts }] : [] };
    if (s.startsWith('SELECT locale FROM users')) {
      return { rows: this.locale == null ? [] : [{ locale: this.locale }] };
    }
    if (s.includes('FROM chat_sessions s')) return { rows: [{ ...this.sessionRow }] };
    if (s.includes('SELECT id, user_id, title, title_source')) return { rows: [{ ...this.sessionRow }] };
    if (isStandaloneFdeBindingQuery(s)) return { rows: [TITLE_BINDING] }; // #1081：不认会话里那段派生子查询
    if (s.startsWith('UPDATE chat_sessions')) {
      this.updates.push(params[1]);
      return { rows: [{ ...this.sessionRow, title: params[1], updated_at: new Date() }] };
    }
    return { rows: [] };
  }
}

const DB_TITLE_PROMPT = '你是「工位命名员」。只输出六个字以内的中文标题，不要标点。';

test('T1 手工改名与自动改名都用 DB 生效值：systemPrompt 出现在请求 messages[0]（缺省仍是内置）', async () => {
  const pool = new TitlePool({
    prompts: { agents_md_addendum: '', agents_md_override: '', title_prompt: DB_TITLE_PROMPT, updated_at: null, updated_by: null },
  });

  // —— 手工「AI 改名」 ——
  const manual = fakeChatFetch('修复白屏');
  const row = await generateAiTitle(pool, {
    userId: TITLE_USER_ID, sessionId: TITLE_SESSION_ID,
    gatewayUrl: 'http://127.0.0.1:4100', fetchImpl: manual.fetchImpl, log: { warn() {}, info() {} },
  });
  assert.equal(manual.calls.length, 1);
  const manualPayload = manual.calls[0].body;
  assert.equal(manualPayload.messages[0].role, 'system');
  assert.equal(manualPayload.messages[0].content, DB_TITLE_PROMPT,
    '手工改名的 system 必须是 DB 里那份（判据本体）');
  assert.notEqual(manualPayload.messages[0].content, TITLE_SYSTEM_PROMPT);
  assert.equal(row.title, '修复白屏', '落库前照旧 sanitizeTitle（提示词不是守卫）');

  // —— 自动改名 ——
  const auto = fakeChatFetch('白屏修复');
  const title = await generateAutoTitle(pool, {
    sessionId: TITLE_SESSION_ID, runId: 'r1', userId: TITLE_USER_ID,
    gatewayUrl: 'http://127.0.0.1:4100', fetchImpl: auto.fetchImpl,
    log: { warn() {}, info() {} }, timeoutMs: 1000,
  });
  assert.equal(title, '白屏修复');
  assert.equal(auto.calls.length, 1);
  assert.equal(auto.calls[0].body.messages[0].role, 'system');
  assert.equal(auto.calls[0].body.messages[0].content, DB_TITLE_PROMPT,
    '自动改名吃的是同一条解析路径 ⇒ 两条链路不可能长成两套语义');

  // —— 无行 ⇒ 两条都回落内置（缺省行为逐字等于本单之前）——
  const empty = new TitlePool({ prompts: null });
  const manualDefault = fakeChatFetch('甲');
  await generateAiTitle(empty, {
    userId: TITLE_USER_ID, sessionId: TITLE_SESSION_ID,
    gatewayUrl: 'http://127.0.0.1:4100', fetchImpl: manualDefault.fetchImpl, log: { warn() {}, info() {} },
  });
  assert.equal(manualDefault.calls[0].body.messages[0].content, TITLE_SYSTEM_PROMPT);
  const autoDefault = fakeChatFetch('乙');
  await generateAutoTitle(empty, {
    sessionId: TITLE_SESSION_ID, runId: 'r1', userId: TITLE_USER_ID,
    gatewayUrl: 'http://127.0.0.1:4100', fetchImpl: autoDefault.fetchImpl,
    log: { warn() {}, info() {} }, timeoutMs: 1000,
  });
  assert.equal(autoDefault.calls[0].body.messages[0].content, TITLE_SYSTEM_PROMPT);
});

test('T1b 改名链路：读面炸了也不影响改名（永不抛 ⇒ 手工不 500、自动仍降级）', async () => {
  const pool = new TitlePool({ prompts: null });
  const orig = pool.query.bind(pool);
  pool.query = async (sql, params) => (sql.includes('FROM platform_prompts')
    ? Promise.reject(new Error('db down')) : orig(sql, params));
  const f = fakeChatFetch('照常起名');
  const row = await generateAiTitle(pool, {
    userId: TITLE_USER_ID, sessionId: TITLE_SESSION_ID,
    gatewayUrl: 'http://127.0.0.1:4100', fetchImpl: f.fetchImpl, log: { warn() {}, info() {} },
  });
  assert.equal(row.title, '照常起名', '配置面读不到 ≠ 改名失败');
  assert.equal(f.calls[0].body.messages[0].content, TITLE_SYSTEM_PROMPT);
});

test('#1008T1c 两条改名链路都把**会话属主**传下去：属主 locale=en ⇒ 请求里的 system 就是英文内置', async () => {
  // 这条钉的是**接线**：`sessions.js` / `session-title.js` 的调用点必须把 `userId` 喂给解析面。
  // 少了那一个入参，#1008P16a–e 五条全绿而真机上英文用户永远只能收到中文（参数漂在默认值里）。
  const pool = new TitlePool({ prompts: null, locale: 'en' });

  const manual = fakeChatFetch('fix white screen');
  await generateAiTitle(pool, {
    userId: TITLE_USER_ID, sessionId: TITLE_SESSION_ID,
    gatewayUrl: 'http://127.0.0.1:4100', fetchImpl: manual.fetchImpl, log: { warn() {}, info() {} },
  });
  assert.equal(manual.calls[0].body.messages[0].content, TITLE_SYSTEM_PROMPT_EN,
    '手工改名：属主是英文 ⇒ 发到网关的 system 必须是英文内置');

  const auto = fakeChatFetch('white screen fixed');
  await generateAutoTitle(pool, {
    sessionId: TITLE_SESSION_ID, runId: 'r1', userId: TITLE_USER_ID,
    gatewayUrl: 'http://127.0.0.1:4100', fetchImpl: auto.fetchImpl,
    log: { warn() {}, info() {} }, timeoutMs: 1000,
  });
  assert.equal(auto.calls[0].body.messages[0].content, TITLE_SYSTEM_PROMPT_EN,
    '自动改名：同一条解析路径 ⇒ 两条链路不能一条翻一条不翻');

  // 常驻反例：同一套链路、属主没设语言 ⇒ 中文那份逐字节不变（否则“接线”可以靠固定返英文糊过去）。
  const zh = new TitlePool({ prompts: null, locale: null });
  const zhFetch = fakeChatFetch('标题');
  await generateAiTitle(zh, {
    userId: TITLE_USER_ID, sessionId: TITLE_SESSION_ID,
    gatewayUrl: 'http://127.0.0.1:4100', fetchImpl: zhFetch.fetchImpl, log: { warn() {}, info() {} },
  });
  assert.equal(zhFetch.calls[0].body.messages[0].content, TITLE_SYSTEM_PROMPT);
});

// ---------------------------------------------------------------------------
// 6. `P11` ESM 循环依赖锁（这条锁的不是功能，是「明天有人在模块顶层再引一次对面」）
// ---------------------------------------------------------------------------

/**
 * `materializer.js` ⇄ `platform-prompts.js` 是**双向引用**（渲染器在 materializer，配置读侧在
 * platform-prompts；两边都只在**函数体里**用对面的导出）。ESM 的循环引用在这种写法下是安全的，
 * 但只要有人在**模块顶层**读一次对面的绑定（例：`export const EXAMPLE_FDE_NAME = AGENTS_MD_...`），
 * 求值顺序就决定了谁 TDZ —— 而求值顺序取决于**谁先被 import**，于是：
 *   · 从 `platform-prompts.js` 进 ⇒ 绿（对面先求值完）；
 *   · 从 `materializer.js` 进 ⇒ 整条链 `ReferenceError: Cannot access … before initialization`，
 *     凡 import 这条链的测试文件**全部连坐**（本单实测连坐 24 格）。
 * 一个只从单侧进的测试看不见这件事 ⇒ 本格起**两个子进程**，两种顺序各加载一次，**退出码判绿**。
 * 子进程而不是同进程 import：ESM 模块表是进程级的，一个进程里第二次 import 是空操作，测不到求值期。
 */
test('P11 循环依赖锁：materializer↔platform-prompts 两种加载顺序各自起进程都不许抛（退出码判绿）', () => {
  const srcAbs = (name) => fileURLToPath(new URL(`../src/${name}.js`, import.meta.url));
  const MAT = srcAbs('materializer');
  const PP = srcAbs('platform-prompts');
  assert.ok(fs.existsSync(MAT) && fs.existsSync(PP), `两个绝对路径必须存在：${MAT} / ${PP}`);

  // 两个顺序：`first` 先进事件循环 ⇒ 它的 import 图先求值。`a`/`b` 都 import 了，
  // 但**求值期**从 `first` 那侧开始 ⇒ TDZ 只会在顺序不对时出现。
  const orders = [
    { first: MAT, second: PP, firstType: 'renderHomeAgentsMd', secondType: 'updatePlatformPrompts' },
    { first: PP, second: MAT, firstType: 'updatePlatformPrompts', secondType: 'renderHomeAgentsMd' },
  ];
  for (const { first, second, firstType, secondType } of orders) {
    const code = `const a = await import(${JSON.stringify(first)});`
      + `const b = await import(${JSON.stringify(second)});`
      + `process.stdout.write(typeof a.${firstType} + '/' + typeof b.${secondType});`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
    const tag = path.basename(first);
    // ★ 判绿只看退出码（AGENTS §4）；stdout/stderr 只进断言消息，不参与判绿。
    assert.equal(r.status, 0, `${tag} 先加载 ⇒ 子进程没退干净（status=${r.status}）：${r.stderr}`);
    assert.equal(
      r.stdout,
      'function/function',
      `${tag} 先加载时对面没求值完（TDZ 症状就是这里少一个 function）：${r.stderr}`,
    );
    assert.equal(r.stderr, '', `${tag} 先加载时子进程 stderr 必须干净：${r.stderr}`);
  }
});

test('P11b 这条锁不是装饰：合成一对同样互相 import 的模块，顶层读对面就有一种顺序必炸', () => {
  // 两个临时模块**双向引用**（形状与本单那对完全一致）：
  //   · `a.js` 只用对面的**函数**（在函数体里）⇒ 安全；
  //   · `b.js` 在**模块顶层**读一次对面的常量 ⇒ 就是本次修掉的写法。
  // 于是「谁先被 import」决定炸不炸：先 `b` ⇒ 绿（`a` 先求值完）；先 `a` ⇒ TDZ。
  // ⇒ 「只从单侧进的一条测试」会绿着放过这颗雷，而本格的**两种顺序**都跑 ⇒ 一定抓得住。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-cycle-probe-'));
  try {
    const a = path.join(dir, 'a.js');
    const b = path.join(dir, 'b.js');
    const u = (p) => `file://${p}`;
    fs.writeFileSync(a, [
      "import { bHelper } from 'file://" + b + "';",
      "export const NAME = 'a-side-name';",
      'export function aFn() { return bHelper(); }',
      '',
    ].join('\n'));
    fs.writeFileSync(b, [
      "import { NAME } from 'file://" + a + "';",
      'export const ALIAS = NAME;   // ★ 顶层读对面：双向引用下这就是雷',
      'export function bHelper() { return NAME; }',
      '',
    ].join('\n'));

    const runFirst = (first) => spawnSync(
      process.execPath,
      ['--input-type=module', '-e', `const m = await import(${JSON.stringify(u(first))});`
        + 'process.stdout.write(String(m.NAME ?? m.ALIAS));'],
      { encoding: 'utf8' },
    );
    const fromB = runFirst(b);   // 对面（a）先求值完 ⇒ 顶层读得到值
    assert.equal(fromB.status, 0, `先 b 应当是绿的（读得到已初始化的值）：${fromB.stderr}`);
    assert.equal(fromB.stdout, 'a-side-name');

    const fromA = runFirst(a);   // b 在 a 求值完之前就要读 NAME ⇒ TDZ
    assert.notEqual(fromA.status, 0, '先 a 必须炸 —— 不炸说明这条锁测不到顶层跨模块引用');
    assert.match(fromA.stderr, /Cannot access '[^']*' before initialization/,
      `炸的原因必须是 TDZ（而不是路径写错之类的噪音）：${fromA.stderr}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * 取 `docs/api/portal.md` 里某一节的正文：从 `### <num> ` 那一行起，到**下一个** `## ` / `### ` 标题为止。
 *
 * ⚠ 为什么不是 `apiDoc.indexOf('### 4.18 ')` 那种前缀匹配 + 「切到 `## 5.`」的粗切法（本格子原先
 *   就是那么写的）：合并 `origin/main` 时 §4.16 一度存在**两个**标题（本单的提示词面板 + #586 的
 *   管理台「关于」），粗切会把邻居那一节乃至再下一节（#595 能力市场）整段吃进来 ⇒ 下面③那条
 *   「本节不许出现新错误码」判到的是**别人的**错误码（实测报红：`发明了：capability_budget_exceeded,
 *   capability_install_failed`）。节界只认「下一个同级/上级标题」才与文档结构同构；
 *   编号唯一性本身另有一条常驻闸：`portal/test/migrations.test.js`「文档编号唯一性闸」。
 * @param {string} doc portal.md 全文
 * @param {string} num 章节号（`'4.18'`；字母后缀写 `'4.4a'`）
 */
function apiSectionOf(doc, num) {
  const lines = doc.split('\n');
  const start = lines.findIndex((l) => l.startsWith(`### ${num} `));
  assert.ok(start >= 0, `docs/api/portal.md 必须有 §${num} 这一节（标题原文要以 "### ${num} " 开头）`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^###?\s/.test(lines[i])) { end = i; break; }   // `####`（本节内部的小节）不算界
  }
  return lines.slice(start, end).join('\n');
}

// —— 判据 `D1` 第④项用的两件小工具：全仓文本文件清单 + 「指向某一节的引用」扫描 ——

const SCAN_SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'coverage']);
const SCAN_EXTS = new Set(['.md', '.js', '.mjs', '.cjs', '.ts', '.vue', '.sql', '.yml', '.yaml',
  '.example', '.sh', '.txt']);
const SCAN_SKIP_NAMES = new Set(['package-lock.json']);

/** 仓库里的文本文件（`{name: 相对路径, text: 全文}`）；跳过依赖目录、lockfile 与二进制。 */
function repoTextFiles(rootUrl) {
  const root = fileURLToPath(rootUrl);
  const out = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SCAN_SKIP_DIRS.has(e.name) || SCAN_SKIP_NAMES.has(e.name)) continue;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) { walk(abs); continue; }
      if (!SCAN_EXTS.has(path.extname(e.name)) && e.name !== 'Dockerfile') continue;
      let text = null;
      try { text = fs.readFileSync(abs, 'utf8'); } catch { continue; }
      out.push({ name: path.relative(root, abs).split(path.sep).join('/'), text });
    }
  };
  walk(root);
  return out;
}

// ④ 判「哪个文件算提示词文件」用的是**文件级**口径（见下面
// `subjectRe.test(f.text)`：出现过一次标记就整本受管）。曾经为此豁免过两本
// 只追加的历史文件（逐单台账与原仓库根 `ISSUES.md`）：它们条目按时间往后长、
// 旧条目不回头改，历史行里的旧号在写它的那一年是对的。
// **2026-11-25 两本都已删除**（逐单台账退役；`ISSUES.md` 更早删）⇒ 豁免面归零：
// 全仓文本文件一律按「现势」受管，写旧号就是真漏改。

/**
 * 扫「指向 `docs/api/portal.md §<number>` 的**引用**」。
 * 只认引用形态（同一行出现 `portal.md … §N.N` 或「见/详见/契约/口径/contract … §N.N」），
 * 白话提及（「当年 §4.16 一度有两个标题」）不算；`ownerRe` 命中的行豁免（那一节真正的主人）。
 * 只扫提到 `subjectRe` 的文件。
 * 返回 `['path:line: 原文', …]`。
 */
function stalePortalSectionRefs({ files, number, subjectRe, ownerRe }) {
  const num = number.replace(/\./g, '\\.');
  const forms = [
    new RegExp(`portal\\.md[^\\n]*§\\s*${num}\\b`),
    new RegExp(`(?:见|詳见|详见|契约|口径|contract)[^\\n]*§\\s*${num}\\b`),
  ];
  const bare = new RegExp(`§\\s*${num}\\b`);
  const hits = [];
  for (const f of files) {
    if (!subjectRe.test(f.text)) continue;
    f.text.split('\n').forEach((line, i) => {
      if (!bare.test(line)) return;
      if (!forms.some((re) => re.test(line))) return;
      if (ownerRe && ownerRe.test(line)) return;
      hits.push(`${f.name}:${i + 1}: ${line.trim().slice(0, 100)}`);
    });
  }
  return hits;
}

// ---------------------------------------------------------------------------
// 7. `D1` 两头说法：代码里的旋钮 / 端点 / DTO 键，文档必须同步点名
// ---------------------------------------------------------------------------

test('D1 两头说法：env 旋钮登记进 env.md 与 .env.example，端点与 DTO 键登记进 portal.md §4.19', async () => {
  // 只在代码里加的旋钮运维找不到；只在文档里写的端点等于没做。口径照
  // `portal/test/upload-settings.test.js` US-12/US-15（同一族「两头说法」判据）。
  const envDoc = fs.readFileSync(new URL('../../docs/env.md', import.meta.url), 'utf8');
  assert.match(envDoc, new RegExp(READ_TIMEOUT_ENV_VAR), `docs/env.md 必须登记 ${READ_TIMEOUT_ENV_VAR}`);
  assert.match(envDoc, /read_timeout/, 'env 文档要说清超时的表现（reason=read_timeout，不挡物化与改名）');
  assert.match(envDoc, /platform_prompts/, 'env 文档必须点名 DB 侧那张表（否则运维只看得见 env）');

  const example = fs.readFileSync(new URL('../../deploy/.env.example', import.meta.url), 'utf8');
  assert.match(example, new RegExp(READ_TIMEOUT_ENV_VAR), 'deploy/.env.example 必须登记这个旋钮');

  const apiDoc = fs.readFileSync(new URL('../../docs/api/portal.md', import.meta.url), 'utf8');
  const section = apiSectionOf(apiDoc, '4.19');
  // ① 端点表（文档开头那张清单）与 §4.19 都得写四条路径。
  for (const route of [
    'GET /api/admin/prompts',
    'PUT /api/admin/prompts/agents-md', 'PUT /api/admin/prompts/title-prompt',
  ]) {
    assert.ok(apiDoc.includes(route), `端点清单缺 ${route}`);
  }
  // ② 契约 §6 的 DTO 键**逐个**必须在文档里出现（少一个键 = 前端切片 B 按文档写就会漏字段）。
  const keyNames = new Set();
  const probe = await getPlatformPrompts({ pool: new PromptsFakePool() });
  for (const [group, value] of Object.entries(probe)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      for (const k of Object.keys(value)) keyNames.add(k);
    } else {
      keyNames.add(group);
    }
  }
  for (const key of keyNames) {
    assert.ok(section.includes(key), `§4.19 缺 DTO 键 ${key} 的语义`);
  }
  assert.ok(keyNames.has('materializeEnqueued') || section.includes('materializeEnqueued'),
    'materializeEnqueued 的语义（含 =0 的两种意思）必须写进文档');

  // ③ **不新增错误码**（契约 §6：一律 `validation_failed`）。两条一起测：
  //    §4.19 里出现的「像错误码的反引号词」必须全是既有码或 `reason` 取值；
  //    而通用错误码那一节（§1.2）不许被塞进一个提示词专用的新码。
  const KNOWN_CODES = ['forbidden', 'internal', 'method_not_allowed', 'validation_failed'];
  const KNOWN_REASONS = ['no_row', 'read_failed', 'read_timeout'];   // `reason` 的取值，不是错误码
  const codes = new Set();
  for (const m of section.matchAll(/`([a-z][a-z0-9_]{3,})`/g)) {
    const t = m[1];
    if (/_failed|_exceeded|_too_large|_not_allowed|_not_configured$/.test(t)) codes.add(t);
  }
  const invented = [...codes].filter((t) => !KNOWN_CODES.includes(t) && !KNOWN_REASONS.includes(t));
  assert.deepEqual(invented.sort(), [], `§4.19 只许用既有错误码（发明了：${invented.join(', ')}）`);
  const codeTable = apiDoc.slice(apiDoc.indexOf('### 1.2 The general error codes'), apiDoc.indexOf('### 1.3'));
  assert.ok(codeTable.length > 200, '通用错误码那一节必须还在（切片要用它当基线）');
  assert.doesNotMatch(codeTable, /prompt/i, '§1.2 不许出现提示词专用的新错误码（本单**零新码**）');

  // ④ **§号口径**：提示词面板是 §4.19。凡提到 `platform_prompts` 的文件，正文里都不许留下
  //    指向 `§4.16` 的**引用**（§4.16 现在是 #586 的管理台「关于」面板）。漏改的现场就在
  //    `deploy/.env.example`：`PLATFORM_PROMPTS_READ_TIMEOUT_MS` 那行的文档指引，在本单把它换
  //    成 4.19 之前指的就是邻居那一节（评审 R4）。本格子自己的注释也**不写成引用形态**，
  //    否则这条闸会扫到自己 —— `ownerRe` 只豁免 4.16 那一节现在真正的主人（#586）。
  //    白话提及（不带 `portal.md`、不带「见/契约/口径」那种）不算引用，不受这条约束。
  //    **扫描范围**：只追加的历史（现只剩台账一本）不归 ④ 管：
  //    历史条目不许回头改，号是当年对的；完整理由见上面那份名单。
  //    ⑤（邻域口径）**不**跟着排除：它按行判，本来咬不到历史行。
  const stale = stalePortalSectionRefs({
    files: repoTextFiles(new URL('../..', import.meta.url)),
    number: '4.16',
    subjectRe: /platform_prompts|PLATFORM_PROMPTS/,
    ownerRe: /#586|关于|about|version|版本/i,
  });
  assert.deepEqual(stale, [], '提示词相关文件的正文里不许残留指向 §4.16 的引用（应当指向 §4.19）：\n'
    + stale.join('\n'));

  // 常驻反向自证：同一个检查函数必须既能抓住退化式、也不误伤 §4.16 真正主人的合法引用，
  // 否则上面那条绿只是「什么都没扫到」。
  const REF_416 = '§' + '4.16';   // 拆着写：这一行本身不许被这条闸扫到
  const SELF = [
    // ① 退化式（env 示例那种形状）：必须被抓到，且点名文件与行号。
    ['deploy/.env.example', '# 读 platform_prompts 的超时。\n# 详见 docs/env.md §10.1 与 '
      + 'docs/api/portal.md ' + REF_416 + '\n', ['deploy/.env.example:2']],
    // ② #586 的合法引用（同一行点名了主人）：必须**不**被抓到。
    ['x.ts', '// issue #586：「关于」面板（契约 docs/api/portal.md ' + REF_416 + '）。\n', []],
    // ③ 本节自己的正确引用：必须不被抓到。
    ['y.md', 'platform_prompts 的契约见 docs/api/portal.md §4.19。\n', []],
  ];
  for (const [name, text, want] of SELF) {
    const got = stalePortalSectionRefs({
      files: [{ name, text }], number: '4.16',
      subjectRe: /platform_prompts|PLATFORM_PROMPTS/, ownerRe: /#586|关于|about|version|版本/i,
    }).map((h) => h.replace(/: .*$/, ''));
    assert.deepEqual(got, want, `反向自证「${name}」的抓取结果不对：${JSON.stringify(got)}`);
  }

  // —— 常驻反向自证（范围排除的两面）：不咬历史，也没掏空本闸 ——
  // ① **台账形状**合成输入 ⇒ ④ 不许判红：新条目里有提示词标记，
  //    文件级口径因此把整本受管；另有一条历史行写着当年对的旧号。
  //    这正是 2026-11-17 咬到人的现场；缺了它，排除就是样子货。
  // ② 现势形状的合成输入：必须判红并点名（现势配置写旧号 = 漏改）
  const CURRENT_SHAPED = '# 读 `platform_prompts` 的超时。\n'
    + '# 号：docs/env.md §10.1 与 docs/api/portal.md ' + REF_416 + '\n';
  const SCOPE_SELF = [
    { label: '④-② 现势形状（运维配置写旧号）必须照判红并点名',
      name: 'deploy/.env.example', text: CURRENT_SHAPED, want: 1 },
  ];
  for (const c of SCOPE_SELF) {
    const got = stalePortalSectionRefs({
      files: [{ name: c.name, text: c.text }], number: '4.16',
      subjectRe: /platform_prompts|PLATFORM_PROMPTS/, ownerRe: /#586|关于|about|version|版本/i,
    });
    assert.equal(got.length, c.want,
      `常驻反向自证·${c.label}：抓到 ${got.length} 条（期望 ${c.want}）：`
      + `\n${got.join('\n')}`);
    if (c.want === 1) {
      assert.ok(got[0].startsWith(`${c.name}:`),
        `常驻反向自证·${c.label} 必须点名 ${c.name}，实际：${got.join('\n')}`);
    }
  }

  // ⑤（补强+收尾扩邻域）悬空引用：提示词语境 + 引用旧号 ⇒ 违规。
  //    旧号 = §4.16（现 #586「关于」）或 §4.18（现 #608「MCP」）。
  //    语境标记：platform_prompts / PLATFORM_PROMPTS / /api/admin/prompts / 提示词面板
  //    只认引用形态（portal.md/见/契约/口径/contract 紧邻 §N）。
  //    ① 同行：标记与引用同处一行（原有判据，一条不松）。
  //    ② 邻域：真文件里标记与引用常不同行，只看引用行上方 N 行内有无
  //    标记，且只在标记在前、引用在后时成立（反向不算）。
  const PROMPT_LINE = /platform_prompts|PLATFORM_PROMPTS|\/api\/admin\/prompts|提示词面板/;
  const OWNER_LINE = /#586|关于|about|version|版本|#608|MCP|能力市场|marketplace/i;
  // 邻域窗口：真文件里旋钮说明与文档指引常不同行——.env.example 把
  // platform_prompts 写在首行，# 详见 … §4.19 落在下方第 4 行；只判
  // 同行 ⇒ 翻回旧号也不响（夹具比现实友好）。故再看上方 N 行。
  // N=5：旋钮说明块从标记行到指引行实测跨 4 行，N=5 覆盖整块并留 1 行
  // 余量；块间以空行/# 标题分隔，不会上溯到无关旋钮；全仓实测 N=5 仍
  // 0 误伤。
  const NEIGH_N = 5;
  const danglingRefs = (files, num) => {
    const esc = num.replace('.', '\\.');
    const ref = new RegExp('(?:portal\\.md[^\\n]{0,40}|(?:见|契约|口径|contract)'
      + '[^\\n§]{0,60})§\\s*' + esc + '\\b');
    const hits = [];
    for (const f of files) {
      const lines = f.text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const ln = lines[i];
        if (!ref.test(ln) || OWNER_LINE.test(ln)) continue;
        let mark = PROMPT_LINE.test(ln);   // ① 同行标记
        for (let k = Math.max(0, i - NEIGH_N); k < i && !mark; k++) {
          if (PROMPT_LINE.test(lines[k])) mark = true;   // ② 上方邻域（标记在前）
        }
        if (mark) hits.push(`${f.path || f.name}:${i + 1}: ${ln.trim().slice(0, 160)}`);
      }
    }
    return hits;
  };
  const allFiles = repoTextFiles(new URL('../..', import.meta.url));
  const dangling = [...danglingRefs(allFiles, '4.16'), ...danglingRefs(allFiles, '4.18')];
  assert.deepEqual(dangling, [], '提示词面板只许指 §4.19，悬空引用：\n'
    + dangling.join('\n'));

  // ⑥ portal.md 必须有 §4.19 那一节的标题。**261213 英文化之后权威标题是英文**
  // （`X.md` 是英文权威、`X.zh.md` 是逐字中文镜像），所以主钉改钉英文标题，
  // 并**另加一条**钉中文镜像里那个原标题 —— 断言只增不减（该文件 344 → 345）。
  assert.match(apiDoc, /^### 4\.19 The admin console's prompts panel/m,
    'docs/api/portal.md 必须有 `### 4.19 The admin console\'s prompts panel` 标题（英文权威侧）');
  const apiZhDoc = fs.readFileSync(new URL('../../docs/api/portal.zh.md', import.meta.url), 'utf8');
  assert.match(apiZhDoc, /^### 4\.19 管理台提示词面板/m,
    'docs/api/portal.zh.md 必须保留 `### 4.19 管理台提示词面板` 标题（中文镜像侧）');

  // 常驻反向自证·①：取 .env.example 的实际内容，只在内存里把一处
  // §4.19 换成 §4.18（标记在上、引用在下），喂同一函数 ⇒ 判红。
  // 不改磁盘那个文件（红线）；这条就是主 agent 那次翻旧号不响的变异。
  const envReal = fs.readFileSync(
    fileURLToPath(new URL('../../deploy/.env.example', import.meta.url)), 'utf8');
  const envLines = envReal.split(/\r?\n/);
  const envIdx = envLines.findIndex((l) => l.includes('§4.19'));
  assert.ok(envIdx >= 0, '前置：deploy/.env.example 必须真有 §4.19 可供变异');
  const envMut = envLines
    .map((l, i) => (i === envIdx ? l.replace('§4.19', '§4.18') : l)).join('\n');
  const gotReal = danglingRefs([{ path: 'deploy/.env.example', text: envMut }], '4.18');
  assert.ok(gotReal.length >= 1,
    '反向自证失效：真文件把 §4.19 换成 §4.18 却判绿（邻域口径没生效）');
  assert.ok(gotReal.some((h) => h.startsWith(`deploy/.env.example:${envIdx + 1}:`)),
    `须点名被改行 deploy/.env.example:${envIdx + 1}：${JSON.stringify(gotReal)}`);

  // 常驻反向自证·②（保留，不许被①顶替）：
  // 标记与引用同行的内存夹具也必须被同一函数抓到。
  const REF_418 = '§' + '4.18';   // 拆着写：这一行本身不许被⑤扫到
  const envProbe = [{ path: 'deploy/.env.example',
    text: 'PLATFORM_PROMPTS_READ_TIMEOUT_MS=8000  # 详见 docs/api/portal.md ' + REF_418 }];
  const got418 = danglingRefs(envProbe, '4.18').map((h) => h.replace(/: .*$/, ''));
  assert.deepEqual(got418, ['deploy/.env.example:1'],
    '反向自证：写成 §4.18 的 .env.example（同行）必须判红并点名那一行');

  // 常驻不许误伤（各一条，喂同一 danglingRefs ⇒ 必须判绿 []）。
  const NEG = [
    // 主人（#586 关于）那节的 §4.16 合法：引用行点名主人 ⇒ 豁免。
    ['#586 own 4.16', '# platform_prompts 的超时见别处。\n'
      + '# 关于面板契约 docs/api/portal.md §' + '4.16' + '。\n'],
    // 别家台账历史合法：§4.18 引用行旋钮标记在 5 行之外（邻域有界）。
    ['ledger 4.18 history', 'PLATFORM_PROMPTS_READ_TIMEOUT_MS=8000\n'
      + 'a\nb\nc\nd\ne\n契约 docs/api/portal.md §' + '4.18' + '。\n'],
    // 白话提及（不带 portal.md / 见/契约/口径/contract）不算引用形态。
    ['prose mention', 'platform_prompts 面板。\n'
      + '当年 §' + '4.16' + ' 一度有两个标题（合并 main 时）。\n'],
    // 方向闸：标记在引用下方不算（主人行历史上方偶有旋钮）。
    ['marker after ref', '详见 docs/api/portal.md §' + '4.18' + '。\n'
      + 'PLATFORM_PROMPTS_READ_TIMEOUT_MS=8000\n'],
  ];
  for (const [label, text] of NEG) {
    const one = [{ path: label, text }];
    const bad = [...danglingRefs(one, '4.16'), ...danglingRefs(one, '4.18')];
    assert.deepEqual(bad, [], `不许误伤「${label}」：${JSON.stringify(bad)}`);
  }
});

// ---- issue #1008 方案 A：管理台 DTO 的内置文本按请求语言渲染（HTTP 层 locale 由主 agent 真机验）----
import * as PP1008 from '../src/platform-prompts.js';
import * as MM1008 from '../src/materializer.js';
import { test as test1008b } from 'node:test';
import assert1008 from 'node:assert/strict';

test1008b('#1008-M3 toPlatformPromptsDto(locale=en) ⇒ 内置那份是英文', () => {
  const resolved = { override: '', titlePrompt: '' };
  const en = PP1008.toPlatformPromptsDto({ resolved, row: null, locale: 'en' });
  const zh = PP1008.toPlatformPromptsDto({ resolved, row: null });
  assert1008.equal(en.titlePrompt.defaultText, TITLE_SYSTEM_PROMPT_EN);
  assert1008.ok(en.agentsMd.effectiveText.startsWith('# FDE Seat Conventions'));
  assert1008.ok(zh.agentsMd.effectiveText.startsWith('# FDE 工位约定'));
  assert1008.ok(zh.titlePrompt.defaultText.includes('不超过 30 个字符'));
});

// ---------------------------------------------------------------------------
// issue #1162：教练判官 system 提示词（第四格 `coachJudgePrompt` / 列 `coach_judge_prompt`）
// ---------------------------------------------------------------------------

const COACH_CELL_KEYS = ['bytes', 'defaultText', 'isDefault', 'maxBytes', 'text'];

test('#1162 CJ1 读侧默认（DB 空串）⇒ DTO coachJudgePrompt 跟随内置：defaultText 逐字节等于 JUDGE_SYSTEM_PROMPT、isDefault', async () => {
  const pool = new PromptsFakePool({
    row: { agents_md_addendum: '', agents_md_override: '', title_prompt: '', coach_judge_prompt: '' },
  });
  const dto = await getPlatformPrompts({ pool, log: console });
  assert.deepEqual(Object.keys(dto.coachJudgePrompt).sort(), COACH_CELL_KEYS, '第四格键形同 titlePrompt');
  assert.equal(dto.coachJudgePrompt.text, '');
  assert.equal(dto.coachJudgePrompt.isDefault, true, "DB `''` ⇒ 跟随内置");
  assert.equal(dto.coachJudgePrompt.defaultText, JUDGE_SYSTEM_PROMPT, '内置默认 = 代码里那份逐字');
  assert.equal(dto.coachJudgePrompt.maxBytes, COACH_JUDGE_PROMPT_MAX_BYTES);
  assert.equal(dto.coachJudgePrompt.bytes, 0);
});

test('#1162 CJ2 readCoachJudgePrompt：DB 非空⇒用 DB；空串⇒内置；无行/读失败/读超时三态可区分；永不抛', async () => {
  const log = captureLog().log;
  // DB 非空 ⇒ 用 DB 值
  const dbPool = new PromptsFakePool({
    row: { agents_md_addendum: '', agents_md_override: '', title_prompt: '', coach_judge_prompt: 'CUSTOM 判官' },
  });
  assert.deepEqual(await readCoachJudgePrompt({ pool: dbPool, log }),
    { text: 'CUSTOM 判官', source: 'db', reason: null });
  // `''` ⇒ 内置（正常态，reason null）
  const emptyPool = new PromptsFakePool({
    row: { agents_md_addendum: '', agents_md_override: '', title_prompt: '', coach_judge_prompt: '' },
  });
  assert.deepEqual(await readCoachJudgePrompt({ pool: emptyPool, log }),
    { text: JUDGE_SYSTEM_PROMPT, source: 'builtin', reason: null });
  // 无行（空表）⇒ no_row
  assert.deepEqual(await readCoachJudgePrompt({ pool: new PromptsFakePool(), log }),
    { text: JUDGE_SYSTEM_PROMPT, source: 'builtin', reason: 'no_row' });
  // 读招错 ⇒ read_failed（永不抛）
  assert.deepEqual(await readCoachJudgePrompt({ pool: new PromptsFakePool({ failSelect: true }), log }),
    { text: JUDGE_SYSTEM_PROMPT, source: 'builtin', reason: 'read_failed' });
  // 读不返回 ⇒ read_timeout（小超时）
  assert.deepEqual(await readCoachJudgePrompt({ pool: new PromptsFakePool({ hangSelect: true }), timeoutMs: 5, log }),
    { text: JUDGE_SYSTEM_PROMPT, source: 'builtin', reason: 'read_timeout' });
  // 无 pool ⇒ read_failed，不抛
  assert.equal((await readCoachJudgePrompt({ log })).reason, 'read_failed');
});

test('#1162 CJ3 resolveFromRow 带出 coachJudgePrompt：有行取列、无行回空串', () => {
  assert.equal(resolveFromRow({ coach_judge_prompt: 'X' }).coachJudgePrompt, 'X');
  assert.equal(resolveFromRow(null, {}).coachJudgePrompt, '');
  // 非字符串（schema 漂）⇒ 当跟随内置（''），不猜不抛
  assert.equal(resolveFromRow({ coach_judge_prompt: null }).coachJudgePrompt, '');
});

test('#1162 CJ4 保存 coachJudgePrompt：写库+审计同一条语句、不涉物化（materializeEnqueued 0）、响应携新值', async () => {
  const pool = new PromptsFakePool();
  const saved = await updatePlatformPrompts({ pool, field: 'coachJudgePrompt', text: '只看测试与 git。', actorId: ACTOR });
  // 写侧只发一条语句（写与审计同句），无物化扇出
  const saves = pool.statements.filter((r) => /INSERT INTO platform_prompts/.test(r.sql));
  assert.equal(saves.length, 1, '保存 = 恰好一条 upsert');
  assert.match(saves[0].sql, /INSERT INTO audit_log/, '写与审计是同一条语句');
  assert.equal(pool.audit.length, 1);
  assert.equal(pool.audit[0].action, AUDIT_ACTION);
  assert.equal(pool.audit[0].target, AUDIT_TARGET);
  assert.equal(pool.audit[0].actor_id, ACTOR);
  const [audit] = saveAudit(pool);
  assert.equal(audit.field, 'coach_judge_prompt', '审计记的是列名（与写侧白名单同口径）');
  assert.equal(audit.previous_bytes, 0, '首存旧值 = 空（跟随内置）');
  assert.equal(audit.text_bytes, bytes('只看测试与 git。'));
  assert.equal(saved.prompts.coachJudgePrompt.text, '只看测试与 git。');
  assert.equal(saved.prompts.coachJudgePrompt.isDefault, false);
  assert.equal(saved.prompts.coachJudgePrompt.bytes, bytes('只看测试与 git。'));
  assert.equal(saved.materializeEnqueued, 0, '判官不涉物化 ⇒ 恒 0（照 titlePrompt 路径）');
  // 读回来仍是新值
  const again = await getPlatformPrompts({ pool, log: console });
  assert.equal(again.coachJudgePrompt.text, '只看测试与 git。');
  assert.equal(again.coachJudgePrompt.isDefault, false);
});

test('#1162 CJ5 保存回空串 ⇒ 回到内置（isDefault 重新为 true、defaultText 逐字等于内置）', async () => {
  const pool = new PromptsFakePool();
  await updatePlatformPrompts({ pool, field: 'coachJudgePrompt', text: '一次试验', actorId: ACTOR });
  const back = await updatePlatformPrompts({ pool, field: 'coachJudgePrompt', text: '', actorId: ACTOR });
  assert.equal(back.prompts.coachJudgePrompt.isDefault, true);
  assert.equal(back.prompts.coachJudgePrompt.text, '');
  assert.equal(back.prompts.coachJudgePrompt.defaultText, JUDGE_SYSTEM_PROMPT);
  // 旧值快照：第二次保存的 previous_* = 第一次的值「一次试验」
  const audits = saveAudit(pool);
  assert.equal(audits.length, 2);
  assert.equal(audits[1].previous_bytes, bytes('一次试验'));
  assert.equal(audits[1].previous_sha256, sha('一次试验'));
});

test('#1162 CJ6 写侧上限 4000：逐字节卡线，非字符串 / 缺字段 ⇒ 400 validation_failed 且不落库', async () => {
  const pool = new PromptsFakePool();
  const ok = await updatePlatformPrompts({
    pool, field: 'coachJudgePrompt', text: 'z'.repeat(COACH_JUDGE_PROMPT_MAX_BYTES), actorId: ACTOR,
  });
  assert.equal(ok.prompts.coachJudgePrompt.bytes, COACH_JUDGE_PROMPT_MAX_BYTES, '4000 字节恰好合法');
  for (const value of ['z'.repeat(COACH_JUDGE_PROMPT_MAX_BYTES + 1), undefined, null, 123, {}, ['a']]) {
    const p = new PromptsFakePool();
    let err = null;
    try {
      await updatePlatformPrompts({ pool: p, field: 'coachJudgePrompt', text: value, actorId: ACTOR });
    } catch (e) { err = e; }
    assert.ok(err, `必须 400：${String(value)}`);
    assert.equal(err.code, 'validation_failed');
    assert.equal(err.details.field, 'text');
    assert.equal(p.statements.length, 0, '拒于写侧 ⇒ 一条语句都不发');
  }
});

test('#1162 CJ7 未知字段报错文案含四格（coachJudgePrompt 已开放）', async () => {
  const pool = new PromptsFakePool();
  let err = null;
  try {
    await updatePlatformPrompts({ pool, field: 'nope', text: '', actorId: ACTOR });
  } catch (e) { err = e; }
  assert.ok(err && err.code === 'validation_failed');
  assert.match(String(err.message), /coachJudgePrompt/);
});

// #1260 F9：未知字段报错文案必须从 `PROMPT_FIELDS` 派生（列全），不能只写旧的 3 格。
test('#1260-F9 未知字段报错文案从 PROMPT_FIELDS 派生（列全每一格，不止旧 3 格）', async () => {
  const pool = new PromptsFakePool();
  let err = null;
  try {
    await updatePlatformPrompts({ pool, field: 'nope', text: '', actorId: ACTOR });
  } catch (e) { err = e; }
  assert.ok(err && err.code === 'validation_failed');
  const msg = String(err.message);
  // 旧硬编码只列 agentsMd / titlePrompt / coachJudgePrompt，漏了 7 个引擎 judge / 摘要器格 ⇒ 误导。
  // 现从 PROMPT_FIELDS 键全集派生：每一格的名字都必须出现在文案里。
  for (const key of Object.keys(PROMPT_FIELDS)) {
    assert.ok(msg.includes(key), `未知字段文案必须列出已登记字段 ${key}`);
  }
  // 钉住“靠派生”而非碰巧硬编码：旧 3 格外新增的两格必须靠派生补上。
  for (const key of ['engineJudgePromptSystem', 'summarizerPromptGuide']) {
    assert.ok(msg.includes(key), `${key} 不在旧硬编码 3 格里，只能靠从 PROMPT_FIELDS 派生补上`);
  }
});

// ===========================================================================
// 工单 261215-01（issue #1177 片 A）：引擎 judge 5 段 + 摘要器 2 段进管理台（迁移 0061）
//   + 7 个单字段写端点 + `{{language}}` 在标题/教练渲染点的替换。DTO 每格形状与 titlePrompt 一致，
//   但 defaultText 恒 null（内置文本在 erix-agent，portal 不复制第二份真相）。
// ===========================================================================

const ENGINE_CELL_KEYS = ['bytes', 'defaultText', 'isDefault', 'maxBytes', 'text'];
// field（DTO/写侧字段名）→ column（DB 列）→ slug（HTTP 路由段）→ [分组对象, 组内键]。
const ENGINE_PROMPT_DEFS = [
  { field: 'engineJudgePromptSystem', column: 'engine_judge_prompt_system', slug: 'engine-judge-system', group: 'engineJudgePrompt', cell: 'system' },
  { field: 'engineJudgePromptIntro', column: 'engine_judge_prompt_intro', slug: 'engine-judge-intro', group: 'engineJudgePrompt', cell: 'intro' },
  { field: 'engineJudgePromptInstruction', column: 'engine_judge_prompt_instruction', slug: 'engine-judge-instruction', group: 'engineJudgePrompt', cell: 'instruction' },
  { field: 'engineJudgePromptDirection', column: 'engine_judge_prompt_direction', slug: 'engine-judge-direction', group: 'engineJudgePrompt', cell: 'direction' },
  { field: 'engineJudgePromptAppendix', column: 'engine_judge_prompt_appendix', slug: 'engine-judge-appendix', group: 'engineJudgePrompt', cell: 'appendix' },
  { field: 'summarizerPromptSystem', column: 'summarizer_prompt_system', slug: 'summarizer-system', group: 'summarizerPrompt', cell: 'system' },
  { field: 'summarizerPromptGuide', column: 'summarizer_prompt_guide', slug: 'summarizer-prompt-guide', group: 'summarizerPrompt', cell: 'promptGuide' },
];

test('#261215-01E1 常量 + PROMPT_FIELDS：七格各 maxBytes=2000、renders:false、materialize:false（不进 AGENTS.md、不入队）', () => {
  assert.equal(ENGINE_PROMPT_FIELD_MAX_BYTES, 2000, '引擎/摘要器每格写侧上限 = 2000');
  for (const d of ENGINE_PROMPT_DEFS) {
    const spec = PROMPT_FIELDS[d.field];
    assert.ok(spec, `PROMPT_FIELDS 必须登记 ${d.field}`);
    assert.equal(spec.column, d.column, `${d.field} 的列名`);
    assert.equal(spec.maxBytes, ENGINE_PROMPT_FIELD_MAX_BYTES);
    assert.equal(spec.renders, false, `${d.field} 不进渲染（无 token 闸）`);
    assert.equal(spec.materialize, false, `${d.field} 不物化 ⇒ materializeEnqueued 恒 0`);
  }
});

test('#261215-01E2 DTO：默认态 engineJudgePrompt 五格 + summarizerPrompt 两格（defaultText 恒 null、isDefault 真、bytes 0）', async () => {
  const dto = await getPlatformPrompts({ pool: new PromptsFakePool() });
  assert.deepEqual(Object.keys(dto.engineJudgePrompt).sort(),
    ['appendix', 'direction', 'instruction', 'intro', 'system']);
  assert.deepEqual(Object.keys(dto.summarizerPrompt).sort(), ['promptGuide', 'system']);
  for (const d of ENGINE_PROMPT_DEFS) {
    const cell = dto[d.group][d.cell];
    assert.deepEqual(Object.keys(cell).sort(), ENGINE_CELL_KEYS, `${d.group}.${d.cell} 形状与 titlePrompt 逐键一致`);
    assert.equal(cell.text, '');
    assert.equal(cell.isDefault, true, "'' = 跟随内置");
    assert.equal(cell.defaultText, null, '内置文本在 erix-agent，portal 不复制一份（DTO 里恒 null）');
    assert.equal(cell.maxBytes, 2000);
    assert.equal(cell.bytes, 0);
  }
});

test('#261215-01E3 DTO：写入态每格 text 回显、isDefault 假、bytes = utf8 字节；defaultText 仍 null', async () => {
  const row = { agents_md_override: '', title_prompt: '', coach_judge_prompt: '' };
  for (const d of ENGINE_PROMPT_DEFS) row[d.column] = `值-${d.column}`;
  const dto = await getPlatformPrompts({ pool: new PromptsFakePool({ row }) });
  for (const d of ENGINE_PROMPT_DEFS) {
    const cell = dto[d.group][d.cell];
    assert.equal(cell.text, `值-${d.column}`);
    assert.equal(cell.isDefault, false);
    assert.equal(cell.defaultText, null);
    assert.equal(cell.bytes, Buffer.byteLength(`值-${d.column}`, 'utf8'));
  }
});

test('#261215-01E4 写侧：七字段各超 2000 字节 ⇒ 400 validation_failed（details.field=text、max_bytes=2000、零语句）；正好 2000 过', async () => {
  for (const d of ENGINE_PROMPT_DEFS) {
    const pool = new PromptsFakePool();
    let err = null;
    try {
      await updatePlatformPrompts({ pool, field: d.field, text: 'x'.repeat(2001), actorId: ACTOR });
    } catch (e) { err = e; }
    assert.ok(err, `${d.field} 超 2000 必须被拒`);
    assert.equal(err.code, 'validation_failed');
    assert.equal(err.details.field, 'text', '超限的 details.field 与 title/coach 同形');
    assert.equal(err.details.max_bytes, 2000);
    assert.equal(pool.statements.length, 0, '超限是 JS 预闸，一条 SQL 都不该发（不落库）');

    const okPool = new PromptsFakePool();
    const ok = await updatePlatformPrompts({ pool: okPool, field: d.field, text: 'z'.repeat(2000), actorId: ACTOR });
    assert.equal(ok.prompts[d.group][d.cell].isDefault, false, '正好 2000 字节是合法值');
  }
});

test('#261215-01E5 保存后回读 = 写入值；写回空串 ⇒ isDefault 真（跟随内置）', async () => {
  for (const d of ENGINE_PROMPT_DEFS) {
    const pool = new PromptsFakePool();
    await updatePlatformPrompts({ pool, field: d.field, text: `存-${d.slug}`, actorId: ACTOR });
    const back = await getPlatformPrompts({ pool });
    assert.equal(back[d.group][d.cell].text, `存-${d.slug}`, '回读等于写入值');
    assert.equal(back[d.group][d.cell].isDefault, false);
    // 写回空串 = 跟随内置。
    await updatePlatformPrompts({ pool, field: d.field, text: '', actorId: ACTOR });
    const cleared = await getPlatformPrompts({ pool });
    assert.equal(cleared[d.group][d.cell].text, '');
    assert.equal(cleared[d.group][d.cell].isDefault, true);
  }
});

test('#261215-01E6 审计一条（沿用 P8 形状）：七字段共用同一条 FOR UPDATE→写→审计语句，且新列已并进 SAVE_SQL', async () => {
  // 源码级：七列必须都出现在那条唯一的 SAVE_SQL 里（新格没另开第二条写路径）。
  for (const d of ENGINE_PROMPT_DEFS) {
    assert.ok(SAVE_SQL.includes(d.column), `SAVE_SQL 必须处理 ${d.column}`);
  }
  for (const st of ['FOR UPDATE', 'ON CONFLICT (id) DO UPDATE', 'INSERT INTO platform_prompts', 'INSERT INTO audit_log']) {
    assert.ok(SAVE_SQL.includes(st), `SAVE_SQL 仍是那条「预读 FOR UPDATE→写→审计」的单条语句：缺 ${st}`);
  }
  // 运行级：保存一个新格 ⇒ 恰好一条语句、恰好一条审计，字段名进审计 details.field。
  const pool = new PromptsFakePool();
  await updatePlatformPrompts({ pool, field: 'engineJudgePromptSystem', text: '引擎判官', actorId: ACTOR });
  const saves = pool.statements.filter((s) => s.sql.includes('INSERT INTO platform_prompts'));
  assert.equal(saves.length, 1, '保存只发一条语句（不新开第二条写路径）');
  assert.equal(pool.audit.length, 1, '一条保存 = 一条审计');
  assert.deepEqual(JSON.parse(pool.audit[0].details).field, 'engine_judge_prompt_system');
  assert.equal(pool.audit[0].action, AUDIT_ACTION);
});

test('#261215-01E7 标题渲染点：覆写正文里的 {{language}} 按属主语言替换（en/zh-CN/脏值与 NULL ⇒ 三档）', async () => {
  const makePool = () => new PromptsFakePool({
    users: localeUsers(),
    row: { agents_md_override: '', title_prompt: 'Reply in {{language}} please.', coach_judge_prompt: '' },
  });
  const en = await resolveEffectiveTitlePrompt({ pool: makePool(), userId: OWNER_EN, log: console });
  assert.equal(en.isDefault, false);
  assert.equal(en.text, 'Reply in English please.');
  const zh = await resolveEffectiveTitlePrompt({ pool: makePool(), userId: OWNER_ZH, log: console });
  assert.equal(zh.text, 'Reply in 中文 please.');
  // 脏值与 NULL 都被读侧归一成 null ⇒ 第三档「跟随用户消息的语言」。
  for (const uid of [OWNER_DIRTY, OWNER_NULL]) {
    const t = await resolveEffectiveTitlePrompt({ pool: makePool(), userId: uid, log: console });
    assert.equal(t.text, 'Reply in 跟随用户消息的语言 please.', `userId=${uid} ⇒ 第三档`);
  }
});

test('#261215-01E8 HTTP：七个新端点各 400（超 2000）/ 200（写入后 GET 回显），全部不涉物化', async () => {
  const s = await startAdmin();
  try {
    for (const d of ENGINE_PROMPT_DEFS) {
      const over = await readResp(await call(s, {
        path: `/api/admin/prompts/${d.slug}`, method: 'PUT', body: { text: 'x'.repeat(2001) },
      }));
      assert.equal(over.status, 400, `${d.slug} 超 2000 必须 400；实际 ${over.status} ${over.text}`);
      assert.equal(over.json.error.code, 'validation_failed', '不新增错误码（契约 §6）');
      assert.equal(over.json.error.details.field, 'text');
      assert.equal(over.json.error.details.max_bytes, 2000);
    }
    for (const d of ENGINE_PROMPT_DEFS) {
      const put = await readResp(await call(s, {
        path: `/api/admin/prompts/${d.slug}`, method: 'PUT', body: { text: `端点值-${d.slug}` },
      }));
      assert.equal(put.status, 200, `${d.slug} 合法保存应 200；实际 ${put.status} ${put.text}`);
      assert.equal(put.json.materializeEnqueued, 0, '不涉物化 ⇒ 恒 0（与 title/coach 同口径）');
    }
    const get = await readResp(await call(s, { path: '/api/admin/prompts' }));
    assert.equal(get.status, 200);
    for (const d of ENGINE_PROMPT_DEFS) {
      const cell = get.json[d.group][d.cell];
      assert.equal(cell.text, `端点值-${d.slug}`, `GET 回显 slug=${d.slug} 写入值（证明 slug→DTO 字段映射对）`);
      assert.equal(cell.isDefault, false);
      assert.equal(cell.defaultText, null);
    }
  } finally {
    await s.close();
  }
});

// ==== issue #1182 缺陷 1：只含空白的文本不能保存，也不得下发 ====
test('#1182-B1a 写侧：PUT "   " / "\n" ⇒ 400 validation_failed（details.field=text）且一条写语句都不发；"" 仍合法', async () => {
  for (const [label, blank] of [['空格', '   '], ['换行', '\n'], ['混合空白', ' \t\n ']]) {
    const pool = new PromptsFakePool({ row: { agents_md_override: '', title_prompt: '旧' } });
    let err = null;
    try {
      await updatePlatformPrompts({ pool, field: 'titlePrompt', text: blank, actorId: ACTOR });
    } catch (caught) {
      err = caught;
    }
    assert.ok(err, `${label}：只含空白必须被拒`);
    assert.equal(err.code, 'validation_failed', `${label}：复用既有错误码`);
    assert.equal(err.details.field, 'text', `${label}：details.field 必须是 text`);
    assert.equal(pool.statements.length, 0, `${label}：一条语句都不该发（不落库）`);
    assert.equal(pool.row.title_prompt, '旧', `${label}：旧值仍在`);
  }
  // `""` 仍是合法值（= 跟随内置）：空白闸不能误伤空串。
  const emptyPool = new PromptsFakePool();
  const ok = await updatePlatformPrompts({ pool: emptyPool, field: 'titlePrompt', text: '', actorId: ACTOR });
  assert.equal(ok.prompts.titlePrompt.isDefault, true, '"" 仍是合法的「跟随内置」值');
});

test('#1182-B1b 读侧 resolveEnginePrompts：空白串值不下发（防手工 UPDATE 绕过写侧闸）', async () => {
  const log = { debug() {}, info() {}, warn() {}, error() {} };
  // 部分空白：只保留 trim 后非空的那格。
  const mixedPool = new PromptsFakePool({
    row: {
      agents_md_override: '', title_prompt: '',
      engine_judge_prompt_system: '   ',
      engine_judge_prompt_intro: '真实值',
      summarizer_prompt_system: '\n\t',
    },
  });
  assert.deepEqual(
    await resolveEnginePrompts({ pool: mixedPool, locale: null, log }),
    { judge: { intro: '真实值' } },
    '空白串键被剔除，真实值保留，summarizer 全空 ⇒ 该组不出现',
  );
  // 全空白 ⇒ {}（与「未配置」逐字节同形）。
  const allBlankPool = new PromptsFakePool({
    row: { engine_judge_prompt_system: ' ', summarizer_prompt_guide: '  \n  ' },
  });
  assert.deepEqual(await resolveEnginePrompts({ pool: allBlankPool, locale: null, log }), {}, '全空白 ⇒ {}');
});

// ==== issue #1182 缺陷 2：{{language}} 不得绕过写侧 token 闸 ====
test('#1182-B2a 原文 token 不超、含若干 {{language}} 且最坏渲染超 ⇒ PUT agentsMd 400、一条写语句不发', async () => {
  // 每处 `{{language}}` 未渲染 12 ASCII 字节（≈几个 token），最坏展开为 `跟随用户消息的语言`（9 CJK 字 ⇒ ≈16 token）。
  // 堆足够多占位符 ⇒ 原文不超闸、最坏渲染超闸；闸若只看原文就会漏放。
  const over = LANGUAGE_TOKEN.repeat(1200);
  assert.ok(agentsMdGateRenderTokens(over) <= AGENTS_MD_INJECT_MAX_TOKENS,
    `前提：未渲染原文 token 不超（实际 ${agentsMdGateRenderTokens(over)}）`);
  assert.ok(agentsMdGateWorstTokens(over) > AGENTS_MD_INJECT_MAX_TOKENS,
    `前提：最坏渲染 token 超（实际 ${agentsMdGateWorstTokens(over)}）`);
  const pool = new PromptsFakePool({ row: { agents_md_override: '', title_prompt: '' } });
  let err = null;
  try {
    await updatePlatformPrompts({ pool, field: 'agentsMd', text: over, actorId: ACTOR });
  } catch (caught) {
    err = caught;
  }
  assert.ok(err, '最坏渲染超限必须被拒');
  assert.equal(err.code, 'validation_failed');
  assert.equal(err.details.field, 'text');
  assert.equal(err.details.render_limit_tokens, AGENTS_MD_INJECT_MAX_TOKENS);
  assert.ok(err.details.rendered_tokens > AGENTS_MD_INJECT_MAX_TOKENS, '报错里的 rendered_tokens 是最坏情况数');
  assert.equal(pool.statements.filter((r) => /INSERT INTO platform_prompts/.test(r.sql)).length, 0,
    '一条写语句都不发');
});

test('#1182-B2b 贴着上限但最坏渲染仍不超 ⇒ 通过（最坏闸不能误伤真能放下的覆写）', async () => {
  // 逐字符铺到「最坏渲染正好 == 上限」（不超），含一处占位符 ⇒ 应能保存。
  let s = LANGUAGE_TOKEN;
  while (agentsMdGateWorstTokens(s) < AGENTS_MD_INJECT_MAX_TOKENS) s += 'x';
  assert.equal(agentsMdGateWorstTokens(s), AGENTS_MD_INJECT_MAX_TOKENS, '正好贴上限（==不超）');
  const pool = new PromptsFakePool({ row: { agents_md_override: '', title_prompt: '' } });
  const ok = await updatePlatformPrompts({ pool, field: 'agentsMd', text: s, actorId: ACTOR });
  assert.equal(ok.prompts.agentsMd.isDefault, false, '贴上限但未超 ⇒ 保存成功');
});
