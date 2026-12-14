// 「本次 run 的位置」注入段（`lib/run-context.js`）的字面判据。
//
// 为什么钉字面而不是钉形状：这一段是**给模型看的位置声明**，改一个词就可能从「你在 ~/projects/demo」
// 变成一句谁都能套用的空话（模型仍然不知道自己在哪）。所以期望值按**具体句子**写死，改文案就得改测试
// ——这正是 AGENTS.md §3 要的「文本正确性由单测钉具体字面期望」，不是拿 if/else 去审措辞。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renderRunContextSection } from '../lib/run-context.js';

const HOME = '/home/erix';
const CWD = '/home/erix/projects/demo';

test('位置段写清 `~` 写法 + 绝对路径，标题按字面钉（不从实现 import）', () => {
  const section = renderRunContextSection({ cwd: CWD, home: HOME });

  // 前导 `\n\n`：与 renderAgentsMdSection 同形，`SYSTEM_PROMPT + section` 直接拼（不能靠调用方补空行）。
  assert.ok(section.startsWith('\n\n'), `段必须自带前导空行，实际开头：${JSON.stringify(section.slice(0, 4))}`);
  // ⚠ 标题写**字面**而不是 import 常量：两边一起改名时 import 版仍然绿，等于没钉住注入面。
  assert.ok(section.includes('\n## 本次 run 的位置\n'), `标题必须逐字是「## 本次 run 的位置」：${section}`);

  // 两个路径写法都要给：`~` 用于文档/回复，绝对路径用于 shell（模型少跑一次 pwd）。
  assert.ok(section.includes('工作目录 = `~/projects/demo`'), `必须给出 ~ 写法：${section}`);
  assert.ok(section.includes('（绝对路径 `/home/erix/projects/demo`）'), `必须给出绝对路径：${section}`);
  assert.ok(section.includes('shell 默认就在这里跑'), '必须说明 shell 的起点就是这个目录');

  // 反向：行为规则（不翻别的 folder）不住这里，它住平台约定（materializer 的目录约定节）。
  assert.doesNotMatch(section, /folder|别的项目|不要读/, '本段只讲路径事实，规则句不得抄进来（第二份会漂的真相）');
});

test('cwd 不在 home 之下时只给绝对路径（不硬拼一个指向不存在位置的 ~/…）', () => {
  const section = renderRunContextSection({ cwd: '/srv/erix/users/alice/projects/demo', home: HOME });
  assert.ok(section.includes('工作目录 = `/srv/erix/users/alice/projects/demo`'), section);
  const cwdLine = section.split('\n').find((line) => line.includes('工作目录 ='));
  assert.ok(cwdLine, `必须有一行写工作目录：${section}`);
  assert.doesNotMatch(cwdLine, /`~/, `越界时工作目录不得出现 ~ 写法：${cwdLine}`);
  assert.doesNotMatch(cwdLine, /绝对路径/, '同一路径不用给两遍');
});

test('home 缺失 / 脏值 ⇒ 退化成绝对路径，仍然渲染（不是整段消失）', () => {
  for (const home of [undefined, null, '', 42, 'relative/home']) {
    const section = renderRunContextSection({ cwd: CWD, home });
    assert.ok(section.includes(`工作目录 = \`${CWD}\``), `home=${String(home)} 时必须退化成绝对路径：${section}`);
  }
});

test('cwd 不可用（缺失 / 非字符串 / 相对路径）⇒ 空串（system 逐字节等于没有这一段，绝不抛）', () => {
  for (const cwd of [undefined, null, '', '   ', 42, {}, [], 'projects/demo', './demo', '~/projects/demo']) {
    assert.equal(renderRunContextSection({ cwd, home: HOME }), '',
      `cwd=${JSON.stringify(cwd)} 必须返回空串（相对写法会被 path.resolve 按 worker 自己的 cwd 解析 ⇒ 给一个与本次 run 无关的目录，比不给更坏）`);
  }
  // 不传参 / 传 null 也不能抛（worker 的调用点就在 runToolLoop 之前，抛 = worker 死 = requeue）。
  assert.equal(renderRunContextSection(), '');
  assert.equal(renderRunContextSection(null), '');
});

test('含换行 / 控制字符的 cwd ⇒ 空串（不许把路径行拆开注入额外提示行）', () => {
  for (const cwd of [
    '/home/erix/projects/a\nb', '/home/erix/projects/a\rb', '/home/erix/projects/a\u2028b',
    '/home/erix/projects/a\u2029b', '/home/erix/projects/a\u0000b', '/home/erix/projects/a\u0085b',
    '/home/erix/projects/a\u009fb',
  ]) {
    assert.equal(renderRunContextSection({ cwd, home: HOME }), '',
      `cwd=${JSON.stringify(cwd)} 必须降级成空串`);
  }
  // cwd 本身干净、但 realpath 指向名字里带换行的目录 ⇒ 同样降级（只看入参不够）。
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'erix-runctx-ctl-')));
  try {
    const dirtyDir = path.join(base, 'proj\nx');
    fs.mkdirSync(dirtyDir);
    const link = path.join(base, 'clean-link');
    fs.symlinkSync(dirtyDir, link);
    assert.equal(renderRunContextSection({ cwd: link, home: HOME }), '',
      'realpath 带换行时也必须降级成空串');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
  // 含控制字符的 home 只被忽略（退回绝对路径写法），不连累整段。
  const section = renderRunContextSection({ cwd: CWD, home: '/home/erix\nX' });
  assert.ok(section.includes(`工作目录 = \`${CWD}\``), `脏 home 必须退化成绝对路径：${section}`);
});

test('symlink 项目目录走 realpath（与 shell 的 realpath 根同口径），不显示成另一个 `~` 路径', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'erix-runctx-')));
  try {
    const real = path.join(tmp, 'real-project');
    fs.mkdirSync(real);
    const link = path.join(tmp, 'link-project');
    fs.symlinkSync(real, link);
    const section = renderRunContextSection({ cwd: link, home: tmp });
    assert.ok(section.includes('工作目录 = `~/real-project`'), `应显示 realpath 后的目录（~ 写法）：${section}`);
    assert.ok(section.includes(`（绝对路径 \`${real}\`）`), `绝对路径也必须是 realpath 后的：${section}`);
    assert.ok(!section.includes('link-project'), `不得把 symlink 名当工作目录展示：${section}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('路径含反引号时改用双引号包（不破坏代码跨度、不修改路径本身）', () => {
  const section = renderRunContextSection({ cwd: '/srv/x/`weird`', home: '/srv/elsewhere' });
  assert.ok(section.includes('工作目录 = "/srv/x/`weird`"'), `带反引号的路径必须换引号包：${section}`);
  assert.ok(!section.includes('工作目录 = `'), '此时不得再用反引号包（会把格式打断）');
});

test('逐字节确定：同一入参两次渲染完全相同，且不含每次会变的量（时间戳 / run id）', () => {
  const a = renderRunContextSection({ cwd: CWD, home: HOME });
  const b = renderRunContextSection({ cwd: CWD, home: HOME });
  assert.equal(a, b, 'system 是 prompt 缓存稳定前缀：同目录每次渲染必须逐字节相同');
  assert.doesNotMatch(a, /\d{4}-\d{2}-\d{2}|\b\d{2}:\d{2}\b/, '不得出现日期 / 时刻（会让每条 run 的前缀缓存失效）');
});
