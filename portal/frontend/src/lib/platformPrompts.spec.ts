// @vitest-environment node
// issue #596 片 B：`lib/platformPrompts.ts` 的纯函数单测。
//
// 为什么这一层必须单独有文件（照 `lib/uploadSettings.spec.ts` 的分工）：
//   * 「只读卡显示什么」的真判据是**归一化丢掉了什么** —— 后端 `readonly[]` 只给 `key`，
//     若归一化把没点名的键（例：日后有人加了 `text`）透传进状态，视图就会画出一份
//     portal 运行时根本读不到的文本（那才是撒谎）。这一族在 DOM 层只能看到结果。
//   * `materializeEnqueued` 的 `0` / 缺键 / `titlePrompt` 恒 0 三种形状，视图里各只有一句文案，
//     语义判据在纯函数层才钉得住。
//   * `'1e3'` / emoji 这类**字符串形状**在 `<textarea>` 里到不了 lib（DOM 给什么就是什么）。
import { describe, expect, it } from 'vitest';
import {
  PLATFORM_PROMPTS_PATH,
  READONLY_PROMPT_KEYS,
  ENGINE_PROMPT_FIELD_KEYS,
  LEGACY_PROMPT_FIELD_KEYS,
  PROMPT_FIELD_KEYS,
  LANGUAGE_PLACEHOLDER_TOKEN,
  buildPromptPayload,
  enginePromptBlockOf,
  materializeNoticeOf,
  normalizePlatformPrompts,
  platformPromptPath,
  promptValidationFieldOf,
  shortUuid,
  utf8ByteLength,
  draftDirtyOf,
} from './platformPrompts';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** 后端 `P8c` 钉住的那份 GET DTO（默认态，三块全跟随内置）。 */
const DTO = {
  agentsMd: {
    override: '', isOverridden: false, isDefault: true,
    templateBytes: 9231, effectiveBytes: 9231, effectiveText: '# FDE 工位约定\n（FDE 标识：example）\n',
    maxBytes: 16384, bodyTokens: 512, templateTokens: 4180, renderedLimitTokens: 16384,
  },
  titlePrompt: { text: '', isDefault: true, defaultText: '给这段对话起个标题', maxBytes: 2000, bytes: 0 },
  coachJudgePrompt: { text: '', isDefault: true, defaultText: '你是判定器，不干活，只判定。', maxBytes: 4000, bytes: 0 },
  readonly: [{ key: 'runnerSystemPrompt' }, { key: 'childSystemPrompt' },
    { key: 'toolDescriptions' }, { key: 'engineNotices' }],
  updatedAt: null,
  updatedBy: null,
  reason: 'no_row',
};

describe('utf8ByteLength：与后端的 UTF-8 口径一致（上限都是字节不是字符）', () => {
  it('ASCII / CJK / emoji 分别算 1 / 3 / 4 字节', () => {
    expect(utf8ByteLength('')).toBe(0);
    expect(utf8ByteLength('- 收工前跑 smoke。')).toBe(23);
    expect(utf8ByteLength('中文')).toBe(6);
  });

  it('代理对（emoji）算一个 4 字节字符，不被双计成 6', () => {
    expect(utf8ByteLength('🚧')).toBe(4);
    // 代理对在 UTF-16 里是 2 个 code unit，`.length` 会说 2 —— 那正是"按长度算字节"的经典假账
    expect('🚧'.length).toBe(2);
    expect(utf8ByteLength('a🚧中')).toBe(1 + 4 + 3);
  });

  it('非字符串输入不抛（归一化之外的调用方）', () => {
    expect(utf8ByteLength(undefined as unknown as string)).toBe(0);
    expect(utf8ByteLength(null as unknown as string)).toBe(0);
  });
});

describe('normalizePlatformPrompts：显式白名单 + 永不抛', () => {
  it('完整 DTO 归一化后逐块可用，来源由 `text === \'\'` 派生', () => {
    const got = normalizePlatformPrompts(DTO);
    expect(got.agentsMd.isOverridden).toBe(false);
    expect(got.agentsMd.templateBytes).toBe(9231);
    // #1153：token 口径三件套必须被归一化（不是字节口径那个 renderedLimitBytes 了）。
    expect(got.agentsMd.bodyTokens).toBe(512);
    expect(got.agentsMd.templateTokens).toBe(4180);
    expect(got.agentsMd.renderedLimitTokens).toBe(16384);
    expect(got.titlePrompt.defaultText).toBe('给这段对话起个标题');
    // #1162：教练判官那一格同样可用，来源同样由 `text === ''` 派生
    expect(got.coachJudgePrompt.defaultText).toBe('你是判定器，不干活，只判定。');
    expect(got.coachJudgePrompt.isDefault).toBe(true);
    expect(got.readonly).toEqual([...READONLY_PROMPT_KEYS]);
    expect(got.unknownReadonly).toEqual([]);
    expect(got.reason).toBe('no_row');
    // `GET` 不带这个键 ⇒ 「不知道」，不许折成 0（0 的意思是「一台都没入队」）
    expect(got.materializeEnqueued).toBeNull();
  });

  it('三种回落 reason 两两可区分；后端新增的第四种 ⇒ `unknown`（不塌成 `no_row`）', () => {
    for (const reason of ['no_row', 'read_failed', 'read_timeout'] as const) {
      expect(normalizePlatformPrompts({ ...DTO, reason }).reason).toBe(reason);
    }
    expect(normalizePlatformPrompts({ ...DTO, reason: 'read_lagging' }).reason).toBe('unknown');
    expect(normalizePlatformPrompts({ ...DTO, reason: null }).reason).toBeNull();
    expect(normalizePlatformPrompts(DTO).reason).toBe('no_row');
  });

  it('`PUT` 响应多出的 `materializeEnqueued` 收进状态；缺键是 null 而不是 0', () => {
    expect(normalizePlatformPrompts({ ...DTO, materializeEnqueued: 0 }).materializeEnqueued).toBe(0);
    expect(normalizePlatformPrompts({ ...DTO, materializeEnqueued: 7 }).materializeEnqueued).toBe(7);
    expect(normalizePlatformPrompts({ ...DTO, materializeEnqueued: '3' }).materializeEnqueued).toBeNull();
  });

  it('只认 `readonly[].key`：后端多塞 `text` 也不许进状态（portal 镜像不含 runner/ ⇒ 显示全文就是撒谎）', () => {
    const got = normalizePlatformPrompts({
      ...DTO,
      readonly: [
        { key: 'runnerSystemPrompt', text: '你是运行在 FDE 工作台容器中的编码 agent' },
        'childSystemPrompt',
        { key: 42 },
        { key: null },
        {},
        null,
      ],
    });
    expect(got.readonly).toEqual(['runnerSystemPrompt', 'childSystemPrompt']);
    expect(JSON.stringify(got)).not.toContain('编码 agent');
    expect(JSON.stringify(got)).not.toContain('42');
  });

  it('后端多给一个前端没登记的 key ⇒ 原样留在 `unknownReadonly`（不显示文案，也不丢消息）', () => {
    const got = normalizePlatformPrompts({
      ...DTO,
      readonly: [{ key: 'engineNotices' }, { key: 'engineSomethingNew' }],
    });
    expect(got.readonly).toEqual(['engineNotices']);
    expect(got.unknownReadonly).toEqual(['engineSomethingNew']);
  });

  // #390-A 纪律：键缺席不是 0 / false。`maxBytes` 没给 ⇒ 不许显示一个编出来的上限。
  it('键缺席的形状（`{}`、块不是对象、上限是字符串）都不抛，且数值位是 null', () => {
    for (const raw of [undefined, null, 'x', 42, [], { titlePrompt: 'x', agentsMd: 7 }]) {
      expect(() => normalizePlatformPrompts(raw)).not.toThrow();
    }
    const got = normalizePlatformPrompts({ titlePrompt: { maxBytes: '2000' }, agentsMd: [] });
    expect(got.titlePrompt.maxBytes).toBeNull();
    expect(got.titlePrompt.bytes).toBe(0);
    expect(got.agentsMd.maxBytes).toBeNull();
    expect(got.agentsMd.effectiveText).toBe('');
    expect(got.readonly).toEqual([]);
  });

  it('超长值照用（读侧不做长度校验）：手工 `UPDATE` 进来的 9 KiB 追加段不被换成内置', () => {
    const long = 'x'.repeat(9000);
    const got = normalizePlatformPrompts({ ...DTO, titlePrompt: { text: long, maxBytes: 2000 } });
    expect(got.titlePrompt.text).toBe(long);
    expect(got.titlePrompt.isDefault).toBe(false);
    expect(got.titlePrompt.bytes).toBe(9000);
  });

  it('`updatedAt` / `updatedBy` 只认非空字符串（空串当「没给」）', () => {
    const got = normalizePlatformPrompts({ updatedAt: '', updatedBy: '0f1e2d3c-0000-4000-8000-0000000000a1' });
    expect(got.updatedAt).toBeNull();
    expect(got.updatedBy).toBe('0f1e2d3c-0000-4000-8000-0000000000a1');
  });
});

describe('buildPromptPayload：服务端才是闸 ⇒ 只有「连长度都算不出」才不发请求', () => {
  it('任何字符串都放行（含越界的 20 KiB 与 `\'\'`）', () => {
    expect(buildPromptPayload('')).toEqual({ text: '' });
    expect(buildPromptPayload('x'.repeat(20 * 1024))).toEqual({ text: 'x'.repeat(20 * 1024) });
    expect(buildPromptPayload('  带空白  ')).toEqual({ text: '  带空白  ' });
    expect(buildPromptPayload('1e3')).toEqual({ text: '1e3' });
    expect(buildPromptPayload('🚧')).toEqual({ text: '🚧' });
  });

  it('非字符串 ⇒ null（调用方不发请求，也不发 `{text:null}`）', () => {
    for (const bad of [undefined, null, 42, {}, [], true]) {
      expect(buildPromptPayload(bad)).toBeNull();
    }
  });
});

describe('platformPromptPath：slug 只有一处拼法', () => {
  it('三个字段各自的 URL 与后端路由一致', () => {
    expect(PLATFORM_PROMPTS_PATH).toBe('/api/admin/prompts');
    expect(platformPromptPath('titlePrompt')).toBe('/api/admin/prompts/title-prompt');
    expect(platformPromptPath('agentsMd')).toBe('/api/admin/prompts/agents-md');
    expect(platformPromptPath('titlePrompt')).toBe('/api/admin/prompts/title-prompt');
    expect(platformPromptPath('coachJudgePrompt')).toBe('/api/admin/prompts/coach-judge-prompt');
  });
});

describe('promptValidationFieldOf：`details.field` 不点卡片名，所以「哪张卡」只能由发送方给', () => {
  const err = (status: number, details?: Record<string, unknown>) => ({ status, details });

  it('400 + `text` / `body` / `field` ⇒ 指到刚保存的那张卡', () => {
    for (const field of ['text', 'body', 'field']) {
      expect(promptValidationFieldOf(err(400, { field }), 'agentsMd')).toBe('agentsMd');
    }
  });

  it('渲染超限的 400（details 带四个键）同样指到那张卡', () => {
    expect(promptValidationFieldOf(
      err(400, { field: 'text', max_bytes: 8192, rendered_tokens: 20000, render_limit_tokens: 16384 }),
      'agentsMd',
    )).toBe('agentsMd');
  });

  it('非 400 / 没有 details / 认不出的 field ⇒ null（退化成整页一条错误，不猜是哪个框）', () => {
    expect(promptValidationFieldOf(err(500, { field: 'text' }), 'titlePrompt')).toBeNull();
    expect(promptValidationFieldOf(err(403), 'titlePrompt')).toBeNull();
    expect(promptValidationFieldOf(err(400, { max_bytes: 8192 }), 'titlePrompt')).toBeNull();
    expect(promptValidationFieldOf(err(400, { field: 'unknown_thing' }), 'titlePrompt')).toBeNull();
    expect(promptValidationFieldOf(null, 'titlePrompt')).toBeNull();
    expect(promptValidationFieldOf('boom', 'titlePrompt')).toBeNull();
  });
});

describe('materializeNoticeOf：`0` 是要显式说出口的事，`titlePrompt` 的 0 是另一回事', () => {
  it('整段覆写：>0 已通知；0 未通知；缺键未知', () => {
    for (const field of ['agentsMd'] as const) {
      expect(materializeNoticeOf(field, 3)).toBe('enqueued');
      expect(materializeNoticeOf(field, 0)).toBe('not_enqueued');
      expect(materializeNoticeOf(field, null)).toBe('enqueued_unknown');
    }
  });

  it('标题提示词不涉物化 ⇒ 恒 `no_materialize`（此时说「物化未通知」是撒谎）', () => {
    expect(materializeNoticeOf('titlePrompt', 0)).toBe('no_materialize');
    expect(materializeNoticeOf('titlePrompt', 5)).toBe('no_materialize');
    expect(materializeNoticeOf('titlePrompt', null)).toBe('no_materialize');
  });

  it('#1162 教练判官也不涉物化 ⇒ 恒 `no_materialize`', () => {
    expect(materializeNoticeOf('coachJudgePrompt', 0)).toBe('no_materialize');
    expect(materializeNoticeOf('coachJudgePrompt', 5)).toBe('no_materialize');
    expect(materializeNoticeOf('coachJudgePrompt', null)).toBe('no_materialize');
  });
});

describe('shortUuid：只有 uuid、没有显示名 ⇒ 短形式或原样，绝不空着', () => {
  it('uuid 取前 8 位 + 省略号；非 uuid 原样给（不裁成看不懂的片段）', () => {
    expect(shortUuid('3f2c0000-0000-4000-8000-0000000000a1')).toBe('3f2c0000…');
    expect(shortUuid('not-a-uuid')).toBe('not-a-uuid');
    expect(shortUuid(null)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 契约节号机械闸（#596）：提示词面板那批源码只许引用 portal.md §4.19。
// 为什么常驻：本节号连撞三次，肉眼发现漂移太脆，改成机器判。
// §4.16 现是「关于」(#586)、§4.18 现是「MCP」(#608)，§4.20 是预留位——
// 专属文件整文件判；共享文件只判提示词语境行，不误伤别人的 §4.16
// 不扫本 spec：反向自证的 §4.18 样本是内存字符串，不该把文件判红。
// ---------------------------------------------------------------------------

/** 只认 §4.16 / §4.18 / §4.20 三号违规，§4.19 不在其列。 */
const FORBIDDEN_SECTION = /§4\.16|§4\.18|§4\.20/;

/** 提示词上下文标记，用于把别人合法的 §4.16 从共享文件里排除。 */
const PROMPT_CONTEXT = /提示词|[Pp]rompts/;

/** 提示词面板专属文件：整文件都是本页 ⇒ 任何旧/预留节号算漂移。 */
const PROMPT_OWNED = [
  './platformPrompts.ts',
  '../views/AdminPromptsView.vue',
  '../views/AdminPromptsView.spec.ts',
];

/** 共享文件：他面板同处一文件 ⇒ 只判提示词语境行上的旧号。 */
const SHARED_FILES = [
  '../stores/admin.ts',
  '../router.ts',
  '../i18n/locales/zh-CN.ts',
  '../i18n/locales/en.ts',
];

/**
 * 命中 §4.16 / §4.18 / §4.20 的行，返回 label:行号: 那一行。
 * requireContext=true（共享文件）时，只算同一行还带提示词上下文的那些。
 */
function findSectionDrift(text: string, label: string, requireContext: boolean): string[] {
  const bad: string[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!FORBIDDEN_SECTION.test(line)) continue;
    if (requireContext && !PROMPT_CONTEXT.test(line)) continue;
    bad.push(`${label}:${i + 1}: ${line.trim()}`);
  }
  return bad;
}

describe('契约节号机械闸：面板只许 §4.19（第三次撞号后的常驻闸）', () => {
  it('扫面板那批源码，不得出现 §4.16 / §4.18 / §4.20', () => {
    const here = fileURLToPath(new URL('./', import.meta.url));
    const drift: string[] = [];
    for (const rel of PROMPT_OWNED) {
      drift.push(...findSectionDrift(readFileSync(here + rel, 'utf8'), rel, false));
    }
    for (const rel of SHARED_FILES) {
      drift.push(...findSectionDrift(readFileSync(here + rel, 'utf8'), rel, true));
    }
    expect(drift, `发现漂移的旧契约节号：\n${drift.join('\n')}`).toEqual([]);
  });

  it('反向自证：写着 §4.18 的样本喂进函数必须判红并点名', () => {
    // 提示词语境行 + §4.18 ⇒ 必须红（共享文件 requireContext=true）。
    const sample = 'NODE=x\n// 提示词面板旧号 §4.18-2（测试样本，非真引用）\n';
    const hits = findSectionDrift(sample, '.env.example', true);
    expect(hits, '提示词语境的旧号 §4.18 必须被判红').toHaveLength(1);
    expect(hits[0]).toContain('.env.example:2');
    expect(hits[0]).toContain('§4.18-2');
    // 反向自证另半边：同行没有提示词上下文（他人 §4.16）不该红。
    const notMine = findSectionDrift('// 关于面板 §4.16', 'other.ts', true);
    expect(notMine, '非提示词语境的 §4.16 不该判红').toEqual([]);
  });
});

// ── issue #801：生效面 lib 判据（N1–N6）────────────────────────────────────────
describe('draftDirtyOf：草稿是否偏离落库那份', () => {
  it('N5 draftDirtyOf', () => {
    expect(draftDirtyOf('', '')).toBe(false);
    expect(draftDirtyOf('a', '')).toBe(true);
    expect(draftDirtyOf('', 'a')).toBe(true);
    // 非串输入不抛
    expect(() => draftDirtyOf(undefined as unknown as string, '' as string)).not.toThrow();
    expect(draftDirtyOf(undefined as unknown as string, '' as string)).toBe(false);
  });
});

describe('#1162 coachJudgePrompt 归一化（形状同 titlePrompt，旧后端缺格不抛）', () => {
  it('空串⇒跟随内置（defaultText 原样带出）；非空⇒用 DB 值', () => {
    const d = normalizePlatformPrompts({ ...DTO, coachJudgePrompt: { text: '', isDefault: true, defaultText: '判官内置默认', maxBytes: 4000, bytes: 0 } });
    expect(d.coachJudgePrompt).toEqual({ text: '', isDefault: true, maxBytes: 4000, bytes: 0, defaultText: '判官内置默认' });
    const o = normalizePlatformPrompts({ ...DTO, coachJudgePrompt: { text: '自定义判官', isDefault: false, defaultText: '判官内置默认', maxBytes: 4000, bytes: 18 } });
    expect(o.coachJudgePrompt.text).toBe('自定义判官');
    expect(o.coachJudgePrompt.isDefault).toBe(false);
  });

  it('缺格（旧后端没这键）⇒ 跟随内置、不抛（逐键取值的白名单语义）', () => {
    const miss = normalizePlatformPrompts({ ...DTO, coachJudgePrompt: undefined });
    expect(miss.coachJudgePrompt).toEqual({ text: '', isDefault: true, maxBytes: null, bytes: 0, defaultText: '' });
  });
});

// ---------------------------------------------------------------------------
// issue #1177 片 D：引擎 judge 5 段 + 摘要器 2 段的归一化与端点映射。
// 为什么单独一档：这 7 格在 GET DTO 里住在**两个分组对象**里，写侧却是 7 个独立端点，
// 而 `defaultText` 现契约**恒 null**（内置全文在 erix-agent 依赖里，portal 不复制第二份）。
// 「null 不许塌成 `\'\'`」是界面那句「跟随引擎内置」成立的前提，只能在纯函数层钉住。
// ---------------------------------------------------------------------------

/** 引擎两组的契约形状（每格 `defaultText: null`、上限 2000 字节）。 */
function engineGroups(over: Record<string, string> = {}) {
  const cell = (field: string) => {
    const text = over[field] ?? '';
    return { text, isDefault: text === '', defaultText: null, maxBytes: 2000, bytes: utf8ByteLength(text) };
  };
  return {
    engineJudgePrompt: {
      system: cell('engineJudgePromptSystem'),
      intro: cell('engineJudgePromptIntro'),
      instruction: cell('engineJudgePromptInstruction'),
      direction: cell('engineJudgePromptDirection'),
      appendix: cell('engineJudgePromptAppendix'),
    },
    summarizerPrompt: {
      system: cell('summarizerPromptSystem'),
      promptGuide: cell('summarizerPromptGuide'),
    },
  };
}

describe('#1177 引擎 7 格归一化（分组对象 ⇒ 逐格可用，漏键/脏形状不炸）', () => {
  it('完整两组逐格可用：文本、isDefault、上限照契约带出', () => {
    const got = normalizePlatformPrompts({ ...DTO, ...engineGroups({ engineJudgePromptSystem: '只许判定，不许动手' }) });
    expect(got.engineJudgePrompt.system.text).toBe('只许判定，不许动手');
    expect(got.engineJudgePrompt.system.isDefault).toBe(false);
    expect(got.engineJudgePrompt.system.maxBytes).toBe(2000);
    expect(got.engineJudgePrompt.intro).toEqual({ text: '', isDefault: true, defaultText: null, maxBytes: 2000, bytes: 0 });
    expect(got.summarizerPrompt.promptGuide.text).toBe('');
  });

  it('`defaultText` 恒 null：缺键、null、脏形状（数字/数组/空串之外的怪形状）都不许塌成 `\'\'`', () => {
    const dirty = normalizePlatformPrompts({
      ...DTO,
      engineJudgePrompt: {
        system: { text: 'x', isDefault: false, defaultText: 123, maxBytes: 2000, bytes: 1 },
        intro: { text: '', isDefault: true, defaultText: ['a'], maxBytes: 2000, bytes: 0 },
        // instruction / direction / appendix 整格缺失
      },
      summarizerPrompt: { system: null, promptGuide: '不是对象' },
    });
    expect(dirty.engineJudgePrompt.system.defaultText).toBeNull();
    expect(dirty.engineJudgePrompt.intro.defaultText).toBeNull();
    expect(dirty.engineJudgePrompt.instruction).toEqual({ text: '', isDefault: true, defaultText: null, maxBytes: null, bytes: 0 });
    expect(dirty.summarizerPrompt.system.defaultText).toBeNull();
    expect(dirty.summarizerPrompt.promptGuide.defaultText).toBeNull();
    // 脏的那一格自身的其余位照归一（不连带整页崩）
    expect(dirty.engineJudgePrompt.system.text).toBe('x');
    expect(dirty.engineJudgePrompt.system.isDefault).toBe(false);
  });

  it('将来后端真给出内置全文 ⇒ 原样带出（类型本就是 `string | null`，不必改）', () => {
    const got = normalizePlatformPrompts({
      ...DTO,
      engineJudgePrompt: { ...engineGroups().engineJudgePrompt, system: { text: '', isDefault: true, defaultText: 'ENGINE-BUILT-IN-SYSTEM', maxBytes: 2000, bytes: 0 } },
    });
    expect(got.engineJudgePrompt.system.defaultText).toBe('ENGINE-BUILT-IN-SYSTEM');
  });

  it('两组整个缺失（旧后端）⇒ 七格都在且都是「跟随内置」，不抛', () => {
    const got = normalizePlatformPrompts(DTO);
    expect(Object.keys(got.engineJudgePrompt)).toEqual(['system', 'intro', 'instruction', 'direction', 'appendix']);
    expect(Object.keys(got.summarizerPrompt)).toEqual(['system', 'promptGuide']);
    expect(got.engineJudgePrompt.appendix).toEqual({ text: '', isDefault: true, defaultText: null, maxBytes: null, bytes: 0 });
    expect(got.summarizerPrompt.system).toEqual({ text: '', isDefault: true, defaultText: null, maxBytes: null, bytes: 0 });
    // 分组是数组 / 数字这种整块脏形状也不抛
    expect(() => normalizePlatformPrompts({ ...DTO, engineJudgePrompt: [], summarizerPrompt: 7 })).not.toThrow();
  });

  it('enginePromptBlockOf：按字段键解分组槽位；非引擎键 ⇒ null（视图不抄第二份槽位表）', () => {
    const got = normalizePlatformPrompts({ ...DTO, ...engineGroups({ summarizerPromptGuide: '按问题摘' }) });
    expect(enginePromptBlockOf(got, 'summarizerPromptGuide')?.text).toBe('按问题摘');
    expect(enginePromptBlockOf(got, 'engineJudgePromptAppendix')?.defaultText).toBeNull();
    expect(enginePromptBlockOf(got, 'agentsMd')).toBeNull();
    expect(enginePromptBlockOf(got, 'coachJudgePrompt')).toBeNull();
  });
});

describe('#1177 字段名单与 7 个端点 URL', () => {
  it('3 + 7 = 10 个字段键，无重复（少一格或多一格都会在这里红）', () => {
    expect(LEGACY_PROMPT_FIELD_KEYS).toEqual(['agentsMd', 'titlePrompt', 'coachJudgePrompt']);
    expect(ENGINE_PROMPT_FIELD_KEYS).toHaveLength(7);
    expect(PROMPT_FIELD_KEYS).toEqual([...LEGACY_PROMPT_FIELD_KEYS, ...ENGINE_PROMPT_FIELD_KEYS]);
    expect(new Set(PROMPT_FIELD_KEYS).size).toBe(10);
  });

  it('七个引擎 slug 逐条与后端 `http.js` 的路由一致（不是 camel→kebab 的机械换算）', () => {
    expect(platformPromptPath('engineJudgePromptSystem')).toBe('/api/admin/prompts/engine-judge-system');
    expect(platformPromptPath('engineJudgePromptIntro')).toBe('/api/admin/prompts/engine-judge-intro');
    expect(platformPromptPath('engineJudgePromptInstruction')).toBe('/api/admin/prompts/engine-judge-instruction');
    expect(platformPromptPath('engineJudgePromptDirection')).toBe('/api/admin/prompts/engine-judge-direction');
    expect(platformPromptPath('engineJudgePromptAppendix')).toBe('/api/admin/prompts/engine-judge-appendix');
    expect(platformPromptPath('summarizerPromptSystem')).toBe('/api/admin/prompts/summarizer-system');
    expect(platformPromptPath('summarizerPromptGuide')).toBe('/api/admin/prompts/summarizer-prompt-guide');
  });

  it('七个引擎格都不涉物化 ⇒ 恒 `no_materialize`（对它们说「物化未通知」是撒谎）', () => {
    for (const field of ENGINE_PROMPT_FIELD_KEYS) {
      expect(materializeNoticeOf(field, 0)).toBe('no_materialize');
      expect(materializeNoticeOf(field, 3)).toBe('no_materialize');
      expect(materializeNoticeOf(field, null)).toBe('no_materialize');
    }
  });

  it('`{{language}}` 字面与后端 `portal/src/language-token.js` 认的那一个逐字相同', () => {
    const here = fileURLToPath(new URL('./', import.meta.url));
    const backend = readFileSync(here + '../../../src/language-token.js', 'utf8');
    expect(LANGUAGE_PLACEHOLDER_TOKEN).toBe('{{language}}');
    expect(backend).toContain(`export const LANGUAGE_TOKEN = '${LANGUAGE_PLACEHOLDER_TOKEN}';`);
  });
});
