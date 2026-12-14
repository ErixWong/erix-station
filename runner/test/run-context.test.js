// 「本次 run 的位置」注入段（`lib/run-context.js`）的字面判据。
//
// 为什么钉字面而不是钉形状：这一段是**给模型看的位置声明**，改一个词就可能从「你在 ~/projects/demo」
// 变成一句谁都能套用的空话（模型仍然不知道自己在哪）。所以期望值按**具体句子**写死，改文案就得改测试
// ——这正是 AGENTS.md §3 要的「文本正确性由单测钉具体字面期望」，不是拿 if/else 去审措辞。
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderRunContextSection, RUN_CONTEXT_TITLE } from '../lib/run-context.js';

const HOME = '/home/erix';
const CWD = '/home/erix/projects/demo';

test('位置段写清 `~` 写法 + 绝对路径，且规则句是「除非用户明确要求，否则不读其他 folder」', () => {
  const section = renderRunContextSection({ cwd: CWD, home: HOME });

  // 前导 `\n\n`：与 renderAgentsMdSection 同形，`SYSTEM_PROMPT + section` 直接拼（不能靠调用方补空行）。
  assert.ok(section.startsWith('\n\n'), `段必须自带前导空行，实际开头：${JSON.stringify(section.slice(0, 4))}`);
  assert.ok(section.includes(RUN_CONTEXT_TITLE), '标题必须出现（模型靠它定位这一段）');

  // ① 两个路径写法都要给：`~` 用于文档/回复，绝对路径用于 shell（模型少跑一次 pwd）。
  assert.ok(section.includes('工作目录 = `~/projects/demo`'), `必须给出 ~ 写法：${section}`);
  assert.ok(section.includes('（绝对路径 `/home/erix/projects/demo`）'), `必须给出绝对路径：${section}`);
  assert.ok(section.includes('shell 默认就在这里跑'), '必须说明 shell 的起点就是这个目录');

  // ② 规则句逐字钉：主语（读其他 folder）+ 例外（用户明确要求）+ 兜底（先说清要读哪一处）。
  assert.ok(
    section.includes('- **除非用户在本次任务里明确要求，否则不要去读其他 folder**：'),
    `范围约束句被改写了：${section}`,
  );
  assert.ok(section.includes('`~/projects/` 下别的目录是别的项目，不属于这次任务'), '必须点名兄弟目录是别的项目');
  assert.ok(section.includes('先说清要读哪一处、为什么，再读'), '必须给出「要读时怎么做」，否则模型只会绕去 shell');
  assert.ok(section.includes('也不要在里面留下改动'), '必须写明不要留改动');
});

test('cwd 不在 home 之下时只给绝对路径（不硬拼一个指向不存在位置的 ~/…）', () => {
  const section = renderRunContextSection({ cwd: '/srv/erix/users/alice/projects/demo', home: HOME });
  assert.ok(section.includes('工作目录 = `/srv/erix/users/alice/projects/demo`'), section);
  // 只查「工作目录」那一行：规则句里本来就有 `~/projects/`（那是讲兄弟目录的普遍写法，与本次 cwd 无关）。
  const cwdLine = section.split('\n').find((line) => line.includes('工作目录 ='));
  assert.ok(cwdLine, `必须有一行写工作目录：${section}`);
  assert.doesNotMatch(cwdLine, /`~/, `越界时工作目录不得出现 ~ 写法：${cwdLine}`);
  assert.doesNotMatch(cwdLine, /绝对路径/, '同一路径不用给两遍');
});

test('home 缺失 / 脏值 ⇒ 退化成绝对路径，仍然给出规则句（不是整段消失）', () => {
  for (const home of [undefined, null, '', 42]) {
    const section = renderRunContextSection({ cwd: CWD, home });
    assert.ok(section.includes(`工作目录 = \`${CWD}\``), `home=${String(home)} 时必须退化成绝对路径：${section}`);
    assert.ok(section.includes('不要去读其他 folder'), '规则句与 home 无关，不得跟着消失');
  }
});

test('cwd 不可用 ⇒ 空串（system 逐字节等于没有这一段，绝不抛）', () => {
  for (const cwd of [undefined, null, '', '   ', 42, {}, []]) {
    assert.equal(renderRunContextSection({ cwd, home: HOME }), '', `cwd=${JSON.stringify(cwd)} 必须返回空串`);
  }
  // 不传参 / 传 null 也不能抛（worker 的调用点就在 runToolLoop 之前，抛 = worker 死 = requeue）。
  assert.equal(renderRunContextSection(), '');
  assert.equal(renderRunContextSection(null), '');
});

test('逐字节确定：同一入参两次渲染完全相同，且不含每次会变的量（时间戳 / run id）', () => {
  const a = renderRunContextSection({ cwd: CWD, home: HOME });
  const b = renderRunContextSection({ cwd: CWD, home: HOME });
  assert.equal(a, b, 'system 是 prompt 缓存稳定前缀：同项目每次渲染必须逐字节相同');
  assert.doesNotMatch(a, /\d{4}-\d{2}-\d{2}|\b\d{2}:\d{2}\b/, '不得出现日期 / 时刻（会让每条 run 的前缀缓存失效）');
});
