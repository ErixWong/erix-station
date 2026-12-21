// 文档级断言：工作区目录权限口径 = **0770**（issue #273），且**同段**给出「setgid 不承载行为」的理由。
//
// 病根（#273 之前）：`docs/design/user-space.md` §6.2 承诺 `2770`（setgid + 组 rwx），真机稳定 `0770`
// 且**将来也不会**是 2770（mkdir 交不出 setgid；portal 缺 CAP_FSETID 时 chmod 被内核静默清位）。
// 文档承诺是这单的**唯一交付物**——没有机器判据，它必然再次漂回 2770（历史上 wp2a §④ 断言已漂过一次）。
//
// 判据形状（照 portal/test/deploy-env-defaults.test.js 的先例：读文件文本，不跑部署）：
//   1. §6.2 的**工作区目录那一行**必须写 `0770`，且不许写 `2770`（承诺语气）；
//   2. §6.2 必须同时给出理由：`CAP_FSETID` 与「setgid 不承载行为」；
//   3. 全仓 docs 里任何残留的 `2770`（`0o2770` 代码字面量除外）必须处在「说真话」的上下文里
//      （同一行出现 0770 / 遗留 / 静默 / 对照组 / 兑现成 这类限定词）——不许还有承诺语气。
//
// 变异自证：把 §6.2 那行的 `0770` 改回 `2770` ⇒ 本文件必须红（见工单 feat-261024-03-273 验收）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const USER_SPACE = path.join(REPO, 'docs/design/user-space.md');

/** 取 `### 6.2` 到下一个 `###` 之间的正文（§6.2 = 目录/文件权限与 umask 的唯一真相段）。 */
function section62(text) {
  const start = text.indexOf('### 6.2');
  assert.notEqual(start, -1, 'user-space.md 里找不到 §6.2（口径的唯一真相段被删/改名了）');
  const rest = text.slice(start + '### 6.2'.length);
  const end = rest.search(/\n#{1,3} /); // 收进 §6.2 下的 #### 子标题，止于下一个 ###/##/#
  return end === -1 ? rest : rest.slice(0, end);
}

/** 列出 §6.2 里描述「工作区目录」的那一行（`<fde>/` 及其下目录那行）。 */
function workspaceDirRow(sec) {
  // #1216 起宿主目录根是 /docker/fde-station/users/<fde>/（不带 fde- 前缀的目录名）。
  const rows = sec.split('\n').filter((l) => l.startsWith('|') && l.includes('/docker/fde-station/users/<fde>/'));
  assert.equal(rows.length, 1,
    `§6.2 里描述工作区目录（/docker/fde-station/users/<fde>/ 及其下）的表格行必须恰好 1 行，实得 ${rows.length} 行`);
  return rows[0];
}

test('#273 文档口径：§6.2 工作区目录权限写 0770（无 setgid），不许再承诺 2770', () => {
  const row = workspaceDirRow(section62(fs.readFileSync(USER_SPACE, 'utf8')));
  assert.match(row, /0770/, `§6.2 工作区目录行必须写明 0770（真机实测口径）：${row}`);
  assert.doesNotMatch(row, /2770/,
    `§6.2 工作区目录行不许再出现 2770（那是历史遗留的代码意图值，落盘恒为 0770）：${row}`);
});

test('#273 文档口径：§6.2 同段给出「setgid 不承载行为」的理由（含 CAP_FSETID 根因）', () => {
  const sec = section62(fs.readFileSync(USER_SPACE, 'utf8'));
  assert.match(sec, /CAP_FSETID/,
    '§6.2 必须写明根因里的 CAP_FSETID（缺它 ⇒ chmod 被内核静默清 setgid），否则下一个人只会看到「0770」这个数字');
  assert.match(sec, /setgid[^。\n]*不承载|setgid[^.\n]*carries no (behavior|access)/i,
    '§6.2 必须写明「setgid 不承载任何行为」——这是「不是缺陷」的结论句，防止下一个人顺手补 CAP_FSETID 去兑现 2770（EN 权威版：setgid carries no behavior）');
  assert.match(sec, /umask/,
    '§6.2 必须点明将来真要组协作要动的是 umask / 组成员关系（而不是 setgid），防止下一个人修错地方');
});

test('#273 文档口径：全仓 docs 里残留的 2770 必须处在「说真话」的上下文里', () => {
  const docsDir = path.join(REPO, 'docs');
  const offenders = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && p.endsWith('.md')) {
        const lines = fs.readFileSync(p, 'utf8').split('\n');
        lines.forEach((line, i) => {
          if (!line.includes('2770')) return;
          if (line.includes('0o2770')) return; // 代码字面量（本单明确不改）
          // 允许的上下文：同一行必须限定它（现状 0770 / 历史遗留 / 静默清位 / 对照组 / 「别兑现成 2770」）
          if (/0770|遗留|静默|对照组|兑现成|leftover|silently|Control group|come true|historical framing|real-machine/.test(line)) return;
          offenders.push(`${path.relative(REPO, p)}:${i + 1}: ${line.trim()}`);
        });
      }
    }
  };
  walk(docsDir);
  assert.deepEqual(offenders, [],
    `docs 里仍有把 2770 当承诺的地方（#273：口径是 0770，2770 只是历史遗留的代码意图值）：\n${offenders.join('\n')}`);
});

// 评审 #273（review273 finding 1，blocker）：改口时曾把「混的」写成「一致 0770」——那是一条新假话。
// 真机实测（2026-10-24，dev 栈 /srv/erix/users）：`<fde>/projects/probe-343`、`blind/projects/r1-app`、
// `tetris/projects/tetris-arena` = **2770**；同树 `<fde>/projects/probe-261014` = 770；遗留 `home/worktrees` = 2755。
// 机制在成因 (a) 第 2 步：只创建一次的目录首轮属组仍 == 进程 egid 0 ⇒ setgid 落得下，且没人再来清它。
// 所以口径不是「全树 0770」，而是「portal 反复 reconcile 的目录 0770 + 只建一次的目录 2770，混着」。
test('#273 文档口径：§6.2 必须承认 setgid 状态在同一棵树里是混的（不许写回“一致 0770”）', () => {
  const sec = section62(fs.readFileSync(USER_SPACE, 'utf8'));
  const mixed = sec.split('\n').filter((l) => l.startsWith('|') && /projects\/<p>/.test(l));
  assert.equal(mixed.length, 1,
    `§6.2 必须单独一行描述「只创建一次的 projects/<p>/」（实测 2770），实得 ${mixed.length} 行`);
  // 判据必须落在**模式列**上（第 3 格），不能整行扫：同一行的说明列本来就会引用真机值 2770，
  // 整行扫会让「把模式抹平成 0770」这条变异假绿（主 agent 第一次写这条时就这么错，已用变异抓回）。
  const cells = mixed[0].split('|').map((c) => c.trim());
  const modeCell = cells[3] ?? '';
  assert.match(modeCell, /2770/,
    `projects/<p> 那行的**模式列**必须写实测值 2770，不许并入 0770 那行（review273 finding 1）：${modeCell}`);
  assert.doesNotMatch(modeCell, /^\*\*?`?0770`?/,
    `projects/<p> 的模式列不许写成 0770（那是反复 reconcile 的目录，不是一次性创建的）：${modeCell}`);
  assert.match(mixed[0], /混的|混着|mixed/,
    `projects/<p> 那行必须明说同一棵树里 setgid 位是混的，防止下一个人拿它当一致状态：${mixed[0]}`);
  assert.match(sec, /继承[^\n]*setgid|setgid[^\n]*继承|inherit[^\n]*setgid|setgid[^\n]*inherit/i,
    '§6.2 必须解释 2755/2775 这类形态的来源（在 2770 父目录里新建会继承 setgid），否则运维看到 2755 会再开一张单');
});
