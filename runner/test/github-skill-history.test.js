// #1260 F4：github 技能 update 路径的**行为**测试——描述承诺「update=已有浅/全仓 fetch+reset 补全历史」，
// 这里用真 git（本地裸仓/源仓 + 浅克隆，全程不触网）钉住实现确实兑现：
//   1) 浅仓：判浅后走 `fetch --unshallow` 把历史补全（提交数从 1 涨到全量），并真的 reset；
//   2) 全仓：`--unshallow` 对全仓会报错 ⇒ 必须先判浅跳过，走普通 fetch，同样 reset，成功不受影响。
// 直接 import deploy 技能本体（`skills-channel.test.js` 已在装配层引用同一文件）；github_fetch 用
// process.cwd() 解析相对 dir，故用例 chdir 进临时目录、结束还原（本文件独立进程，chdir 安全）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { github_fetch } from '../../deploy/platform-skills/github/skill.mjs';

function git(args, cwd) {
  // init.defaultBranch=main 让 origin/HEAD 稳定指向 main（reset 目标可预期）；其余不改用户全局配置。
  return execFileSync('git', ['-c', 'init.defaultBranch=main', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8' });
}

/** 建一个有 N 个提交的源仓，返回其绝对路径。 */
function makeSourceRepo(base, commits) {
  const src = path.join(base, 'src');
  fs.mkdirSync(src);
  git(['init'], src);
  git(['config', 'user.email', 't@example.test'], src);
  git(['config', 'user.name', 'tester'], src);
  for (let i = 1; i <= commits; i++) {
    fs.writeFileSync(path.join(src, `f${i}.txt`), `content ${i}\n`);
    git(['add', '.'], src);
    git(['commit', '-m', `c${i}`], src);
  }
  return src;
}

/** 在临时目录里跑一段（chdir 进去、跑完还原并清目录）。 */
async function inTemp(fn) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gh-skill-test-')));
  const prev = process.cwd();
  try {
    process.chdir(base);
    return await fn(base);
  } finally {
    process.chdir(prev);
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  }
}

test('#1260-F4 update 对浅仓判浅后 --unshallow 补全历史并真 reset（全量历史回来）', () => {
  return inTemp(async (base) => {
    const src = makeSourceRepo(base, 3);
    git(['clone', '--depth', '1', `file://${src}`, 'work'], base);

    // 前置态：浅、只有 1 个提交。
    assert.equal(git(['-C', 'work', 'rev-parse', '--is-shallow-repository'], base).trim(), 'true');
    assert.equal(git(['-C', 'work', 'rev-list', '--count', 'HEAD'], base).trim(), '1');

    const res = await github_fetch({ url: 'https://github.com/acme/src.git', action: 'update', dir: 'work' });
    assert.equal(typeof res, 'string');
    assert.match(res, /github_fetch fetch 成功/u, 'update 应报告成功');
    assert.match(res, /--unshallow 补全浅仓/u, '浅仓必须走 --unshallow 分支');
    assert.match(res, /reset→/u, '必须真的执行了 reset（成功语义）');

    // 后置态：不再是浅仓，历史补全到 3 条。
    assert.equal(git(['-C', 'work', 'rev-parse', '--is-shallow-repository'], base).trim(), 'false',
      'update 后必须是全仓');
    assert.equal(git(['-C', 'work', 'rev-list', '--count', 'HEAD'], base).trim(), '3',
      '浅仓补全后应拿到全部 3 个提交');
  });
});

test('#1260-F4 update 对全仓跳过 --unshallow（避免对全仓报错）但仍 fetch+reset 成功', () => {
  return inTemp(async (base) => {
    const src = makeSourceRepo(base, 3);
    git(['clone', `file://${src}`, 'workfull'], base); // 全量克隆

    assert.equal(git(['-C', 'workfull', 'rev-parse', '--is-shallow-repository'], base).trim(), 'false');

    const res = await github_fetch({ url: 'https://github.com/acme/src.git', action: 'update', dir: 'workfull' });
    assert.match(res, /github_fetch fetch 成功/u, '全仓 update 应直接成功');
    assert.doesNotMatch(res, /unshallow/u, '全仓不得触发 --unshallow（那会让 git 报错、退到代理白跑）');
    assert.match(res, /reset→/u, '全仓同样要真的 reset');
    assert.equal(git(['-C', 'workfull', 'rev-list', '--count', 'HEAD'], base).trim(), '3');
  });
});

// #1260 F4（评审补充）：reset 的破坏性必须收敛——脏工作区不覆盖；feature 分支没上游不乱 reset；
// 远端前进时 reset 真把 HEAD 带到新提交；非 git 仓库（tarball 快照）给可执行指引而不是含糊 git 错误。
test('#1260-F4 远端前进后 update 真把 HEAD 带到新提交（reset 生效）', () => {
  return inTemp(async (base) => {
    const src = makeSourceRepo(base, 2);
    git(['clone', `file://${src}`, 'work'], base);
    // 远端前进一格
    fs.writeFileSync(path.join(src, 'f3.txt'), 'content 3\n');
    git(['add', '.'], src);
    git(['commit', '-m', 'c3'], src);
    const srcHead = git(['rev-parse', 'HEAD'], src).trim();

    const res = await github_fetch({ url: 'https://github.com/acme/src.git', action: 'update', dir: 'work' });
    assert.match(res, /reset→/u, 'update 应报告 reset 成功');
    assert.equal(git(['-C', 'work', 'rev-parse', 'HEAD'], base).trim(), srcHead,
      'update 后 HEAD 必须等于远端最新提交');
  });
});

test('#1260-F4 脏工作区跳过 reset（不覆盖本地未提交改动）', () => {
  return inTemp(async (base) => {
    const src = makeSourceRepo(base, 2);
    git(['clone', `file://${src}`, 'work'], base);
    // 远端前进 + 本地有未提交改动（已跟踪文件被改）
    fs.writeFileSync(path.join(src, 'f3.txt'), 'content 3\n');
    git(['add', '.'], src);
    git(['commit', '-m', 'c3'], src);
    fs.writeFileSync(path.join(base, 'work', 'f1.txt'), 'LOCAL EDIT\n');
    const localHead = git(['-C', 'work', 'rev-parse', 'HEAD'], base).trim();

    const res = await github_fetch({ url: 'https://github.com/acme/src.git', action: 'update', dir: 'work' });
    assert.match(res, /reset 跳过（工作区有未提交改动/u, '脏工作区必须跳过 reset 并说明原因');
    assert.equal(git(['-C', 'work', 'rev-parse', 'HEAD'], base).trim(), localHead, 'HEAD 不得被移动');
    assert.equal(fs.readFileSync(path.join(base, 'work', 'f1.txt'), 'utf8'), 'LOCAL EDIT\n',
      '本地未提交改动必须原样保留');
  });
});

test('#1260-F4 feature 分支无上游时跳过 reset（不被 origin/HEAD 拖回默认分支）', () => {
  return inTemp(async (base) => {
    const src = makeSourceRepo(base, 2);
    git(['clone', `file://${src}`, 'work'], base);
    // 切一个本地 feature 分支并提交（无 upstream 跟踪）
    git(['-C', 'work', 'checkout', '-b', 'feature/x'], base);
    fs.writeFileSync(path.join(base, 'work', 'feat.txt'), 'feature work\n');
    git(['-C', 'work', 'add', '.'], base);
    git(['-C', 'work', 'commit', '-m', 'feature commit'], base);
    const featHead = git(['-C', 'work', 'rev-parse', 'HEAD'], base).trim();

    const res = await github_fetch({ url: 'https://github.com/acme/src.git', action: 'update', dir: 'work' });
    assert.match(res, /reset 跳过（当前分支没有上游跟踪/u, 'feature 分支无上游必须跳过 reset');
    assert.equal(git(['-C', 'work', 'rev-parse', '--abbrev-ref', 'HEAD'], base).trim(), 'feature/x',
      '不得切回默认分支');
    assert.equal(git(['-C', 'work', 'rev-parse', 'HEAD'], base).trim(), featHead, '分支指针不得被移动');
  });
});

test('#1260-F4 非 git 目录（tarball 快照）update 给可执行指引，不崩', () => {
  return inTemp(async (base) => {
    fs.mkdirSync(path.join(base, 'snap'));
    fs.writeFileSync(path.join(base, 'snap', 'README.md'), 'snapshot\n');
    const res = await github_fetch({ url: 'https://github.com/acme/snap.git', action: 'update', dir: 'snap' });
    assert.match(res, /不是 git 仓库/u, '必须点明目录不是 git 仓库');
    assert.match(res, /重新 clone/u, '必须给出可执行的下一步');
    assert.equal(fs.existsSync(path.join(base, 'snap', '.git')), false, '不得偷偷 git init 改用户目录');
  });
});

// #1260 复查补修（评审阻塞 2）：分支跟踪非 origin 的 remote 时，fetch 必须拉那个 remote（否则
// reset 会回到陈旧提交）；仓库子目录必须被拒（不能借 update 误动父仓）。
test('#1260-F4 分支上游是非 origin remote 时，update 拉那个 remote 并 reset 到它', () => {
  return inTemp(async (base) => {
    const src = makeSourceRepo(base, 2);
    git(['clone', `file://${src}`, 'work'], base);
    // 把 remote 改名成 upstream 并把 main 的上游改指它（模拟跟踪非 origin remote 的仓）
    git(['-C', 'work', 'remote', 'rename', 'origin', 'upstream'], base);
    git(['-C', 'work', 'branch', '--set-upstream-to=upstream/main'], base);
    // 远端前进一格
    fs.writeFileSync(path.join(src, 'f3.txt'), 'content 3\n');
    git(['add', '.'], src);
    git(['commit', '-m', 'c3'], src);
    const srcHead = git(['rev-parse', 'HEAD'], src).trim();

    const res = await github_fetch({ url: 'https://github.com/acme/src.git', action: 'update', dir: 'work' });
    assert.match(res, /reset→@\{u\}/u, '应 reset 到当前分支的上游');
    assert.equal(git(['-C', 'work', 'rev-parse', 'HEAD'], base).trim(), srcHead,
      'fetch 必须拉 upstream 这个 remote（写死 origin 会拉不到、reset 回陈旧提交）');
  });
});

test('#1260-F4 仓库子目录调用 update 被拒（不误动父仓）', () => {
  return inTemp(async (base) => {
    const src = makeSourceRepo(base, 2);
    git(['clone', `file://${src}`, 'work'], base);
    fs.mkdirSync(path.join(base, 'work', 'sub'));
    const before = git(['-C', 'work', 'rev-parse', 'HEAD'], base).trim();
    const res = await github_fetch({ url: 'https://github.com/acme/src.git', action: 'update', dir: 'work/sub' });
    assert.match(res, /不是 git 仓库根/u, '仓库子目录必须被拒（update 只作用于仓库根）');
    assert.equal(git(['-C', 'work', 'rev-parse', 'HEAD'], base).trim(), before, '父仓 HEAD 不得被动');
  });
});
