// 部署面 WRITABLE 宿主目录必须在 `/docker/<服务键>/` 下（issue #1197 里程碑 1）。
//
// 钉的是「compose 缺省值 + .env.example 值 + systemd 单元 PathModified」三处的**字面值一致性**：
// 历史上 portal 的 dynamic / firewall 缺省写成仓库相对目录 `./traefik/*`、artifacts 缺省写成 `/srv/erix/artifacts`，
// 而 `deploy/firewall/station-firewall.path` 的 PathModified 早按生产落点 `/docker/station-edge/firewall/rules.v4` 写死，
// 三者各说各话 ⇒ 缺省部署下宿主防火墙 apply 从不触发、仓库工作树还背着 WRITABLE 运行时状态。
// 本文件只断言字面值与「不含 /srv」，不改设计语义。读 compose 的做法照 `deploy-env-defaults.test.js`
// 的 `interpolationDefault` 取 `${VAR:-默认}`，但**不引入 YAML 库**——直接正则读原文（仓库无第三方依赖）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const COMPOSE = new URL('../../deploy/docker-compose.yml', import.meta.url);
const ENV_EXAMPLE = new URL('../../deploy/.env.example', import.meta.url);
const FW_PATH_UNIT = new URL('../../deploy/firewall/station-firewall.path', import.meta.url);

// 三个 WRITABLE 宿主目录变量的字面缺省值（issue #1197 里程碑 1 裁决；变量名与容器内路径不变）。
const EXPECTED = {
  TRAEFIK_DYNAMIC_DIR_HOST: '/docker/fde-station/edge/dynamic',
  FIREWALL_RULES_DIR_HOST: '/docker/fde-station/edge/firewall',
  ERIX_ARTIFACTS_ROOT_HOST: '/docker/fde-station/portal/artifacts',
  // 里程碑 2（#1197/#1216）：用户空间根也在这条判据里，宿主与 portal 容器内**同路径**
  ERIX_USERSPACE_ROOT_HOST: '/docker/fde-station/users',
};

/** 取 compose 原文里所有 `${VAR:-默认}` 的默认段（可能多处：portal 写方与 edge 只读方共用同一宿主目录）。 */
function composeDefaults(text, key) {
  const re = new RegExp('\\$\\{' + key + ':-([^}]*)\\}', 'g');
  const out = [];
  let m;
  while ((m = re.exec(text)) !== null) out.push(m[1]);
  assert.ok(out.length >= 1, `compose 里找不到 \${${key}:-…} 的插值默认段（判据坐标先失效）`);
  return out;
}

/**
 * **只算真正的挂载行**（`- ${VAR:-默认}:<容器路径>[:ro]`），注释里写的示例表达式不算。
 *
 * 为什么不能只看整份原文（#1198 评审实测出的两个洞）：
 *   1. 把只读侧那一处改成 `${VAR:?required}`（无默认值）后，全文件扫描仍能在写方命中一次
 *      ⇒ 去重后只剩一个值 ⇒ 旧断言全绿，而写方与读方已经指向不同目录；
 *   2. 两处真挂载都改成别的目录、只在**注释**里留一份正确表达式，旧断言同样全绿。
 * 所以这里按行判定：跳过注释行，只认形如 `- ${VAR:-…}:` 的挂载行，并把"用了该变量但不是
 * `${VAR:-…}:` 形态"（如 `${VAR:?…}`、裸 `${VAR}`）也收进来当违规证据。
 *
 * @returns {{defaults: string[], wrongShape: string[]}}
 */
function composeMountLines(text, key) {
  const shape = new RegExp('^\\$\\{' + key + ':-([^}]*)\\}:');
  const defaults = [];
  const wrongShape = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#') || !line.startsWith('- ')) continue;
    const body = line.slice(2).trim();
    const m = shape.exec(body);
    if (m) { defaults.push(m[1]); continue; }
    if (body.includes('${' + key)) wrongShape.push(line);
  }
  return { defaults, wrongShape };
}

/** 取 `.env.example` 里 `KEY=值` 的字面值（要求该行存在，返回其值；`#KEY=` 注释行不算）。 */
function envExampleValue(text, key) {
  const m = new RegExp('^' + key + '=(.*)$', 'm').exec(text);
  assert.ok(m, `.env.example 里必须登记 ${key}（缺行 ⇒ 运维不知道有这根旋钮）`);
  return m[1];
}

// 每个变量在 compose 里**必须出现的挂载行数**（写方 + 只读方）：少一处 = 有一处不再走这个变量，
// 多一处 = 新增了挂载点却没进这条判据。#1198 评审：只断言"值相等"会被注释与 `${VAR:?}` 形态绕过。
const EXPECTED_MOUNT_LINES = {
  TRAEFIK_DYNAMIC_DIR_HOST: 2,   // portal 写方 + station-edge 只读方
  FIREWALL_RULES_DIR_HOST: 1,    // 只挂给 portal（reconciler 单一写方）
  ERIX_ARTIFACTS_ROOT_HOST: 1,   // 只挂给 portal（产物卷）
  // 用户空间根：proxy 只读 + portal 读写，两处都必须走本变量（#1199 评审：只看整份原文时，
  // 把这两条 volume 行删掉、只留 environment 里的插值，旧断言照样全绿 = 假绿）
  ERIX_USERSPACE_ROOT_HOST: 2,
};

test('#1198 compose 里三个 WRITABLE 宿主目录的插值缺省必须是 /docker/<服务键>/ 下的字面值', () => {
  const compose = fs.readFileSync(COMPOSE, 'utf8');
  const problems = [];
  for (const [key, expected] of Object.entries(EXPECTED)) {
    for (const def of composeDefaults(compose, key)) {
      if (def !== expected) {
        problems.push(`compose \${${key}:-…} 缺省 = ${JSON.stringify(def)}，期望 ${JSON.stringify(expected)}`);
      }
    }
  }
  assert.deepEqual(problems, [], problems.join('\n  '));
});

test('#1198 挂载行数量与形态：读写两侧必须都走 `${VAR:-默认}:` 形态，注释不算', () => {
  const compose = fs.readFileSync(COMPOSE, 'utf8');
  const problems = [];
  for (const [key, expectedLines] of Object.entries(EXPECTED_MOUNT_LINES)) {
    const { defaults, wrongShape } = composeMountLines(compose, key);
    if (wrongShape.length > 0) {
      problems.push(`${key} 有挂载行用了非 \${${key}:-默认}: 的形态（\${VAR:?…} 或裸 \${${key}} ⇒ 读写分叉或换目录）:\n    ${wrongShape.join('\n    ')}`);
    }
    if (defaults.length !== expectedLines) {
      problems.push(`${key} 的挂载行数 = ${defaults.length}，期望 ${expectedLines} 行（写方 + 只读方都在内；少一行 = 那个挂载点不再走本变量）`);
    }
    for (const def of defaults) {
      if (def !== EXPECTED[key]) problems.push(`${key} 挂载行缺省 = ${JSON.stringify(def)}，期望 ${JSON.stringify(EXPECTED[key])}`);
    }
  }
  assert.deepEqual(problems, [], problems.join('\n  '));
});

test('#1197-2 用户空间根的两条挂载行：容器内目标必须就是 /docker/fde-station/users（同路径，proxy 那条必须 ro）', () => {
  // 「宿主与 portal 容器内同路径」是 2A 的裁决（#1216 把缺省根换成了 /docker/fde-station/users）：materializer 不做路径翻译。
  // 目标路径写成别的（如 /srv/erix/users 或 /workspace）⇒ 容器内看到的路径与宿主账不一致。
  const compose = fs.readFileSync(COMPOSE, 'utf8');
  const re = /^\$\{ERIX_USERSPACE_ROOT_HOST:-([^}]*)\}:(.+)$/;
  const rows = [];
  for (const raw of compose.split('\n')) {
    const line = raw.trim();
    if (!line.startsWith('- ') || line.startsWith('- #')) continue;
    const m = re.exec(line.slice(2).trim());
    if (m) rows.push({ def: m[1], dest: m[2] });
  }
  assert.equal(rows.length, 2,
    `用户空间根的挂载行应为 2 行（portal RW + proxy RO），实到 ${rows.length} 行：${JSON.stringify(rows)}`);
  for (const r of rows) {
    assert.equal(r.def, '/docker/fde-station/users', `挂载行缺省 = ${JSON.stringify(r.def)}，期望 "/docker/fde-station/users"`);
  }
  assert.deepEqual([...rows.map((r) => r.dest)].sort(),
    ['/docker/fde-station/users', '/docker/fde-station/users:ro'],
    `两条挂载的容器内目标必须是 /docker/fde-station/users（portal 一条 RW、proxy 一条 RO），实到 ${JSON.stringify(rows.map((r) => r.dest))}`);
});

test('#1198 portal 写方与 edge 只读方必须指向同一个 dynamic 宿主目录（只改一处会让读写分叉）', () => {
  const compose = fs.readFileSync(COMPOSE, 'utf8');
  const defs = [...new Set(composeMountLines(compose, 'TRAEFIK_DYNAMIC_DIR_HOST').defaults)];
  assert.equal(defs.length, 1,
    `dynamic 宿主目录在 compose 里出现多个不同缺省 ⇒ 写方/读方指向不同目录：${defs.join(' vs ')}`);
  assert.equal(defs[0], '/docker/fde-station/edge/dynamic');
});

test('#1198 .env.example 里这三个变量必须存在且等于同一批字面值', () => {
  const env = fs.readFileSync(ENV_EXAMPLE, 'utf8');
  for (const [key, expected] of Object.entries(EXPECTED)) {
    assert.equal(envExampleValue(env, key), expected,
      `.env.example 的 ${key} 必须等于字面值 ${JSON.stringify(expected)}（与 compose 缺省同值，否则模板与实际缺省分叉）`);
  }
});

test('#1198 这三个宿主路径在 compose 与 .env.example 里都不许出现 /srv（/srv 命名空间已废除）', () => {
  const compose = fs.readFileSync(COMPOSE, 'utf8');
  const env = fs.readFileSync(ENV_EXAMPLE, 'utf8');
  const problems = [];
  for (const key of Object.keys(EXPECTED)) {
    for (const def of composeDefaults(compose, key)) {
      if (def.includes('/srv')) problems.push(`compose \${${key}:-…} = ${def} 仍带 /srv`);
    }
    const v = envExampleValue(env, key);
    if (v.includes('/srv')) problems.push(`.env.example ${key}=${v} 仍带 /srv`);
  }
  assert.deepEqual(problems, [], problems.join('\n  '));
});

test('#1198/#1163 station-firewall.path 的 PathModified 必须等于 FIREWALL_RULES_DIR_HOST 缺省 + /rules.v4', () => {
  const compose = fs.readFileSync(COMPOSE, 'utf8');
  const unit = fs.readFileSync(FW_PATH_UNIT, 'utf8');
  const defs = composeMountLines(compose, 'FIREWALL_RULES_DIR_HOST').defaults;
  assert.equal(defs.length, EXPECTED_MOUNT_LINES.FIREWALL_RULES_DIR_HOST, `compose 里 FIREWALL_RULES_DIR_HOST 的挂载行应为 ${EXPECTED_MOUNT_LINES.FIREWALL_RULES_DIR_HOST} 行，实到 ${defs.length} 行`);
  const expectedPath = defs[0] + '/rules.v4';
  const m = /^PathModified=(.*)$/m.exec(unit);
  assert.ok(m, 'deploy/firewall/station-firewall.path 里必须有 PathModified= 行');
  assert.equal(m[1], expectedPath,
    `PathModified=${JSON.stringify(m[1])} 与 compose 缺省 ${defs[0]} + /rules.v4（=${expectedPath}）对不上`
    + ' ⇒ 缺省部署下 portal 写 rules.v4 不会触发宿主防火墙 apply');
});

// ---------------------------------------------------------------------------
// issue #1197 里程碑 2 / #1216：用户空间根迁入 `/docker/fde-station/users`（自造的旧顶层命名空间废除），
// FDE 目录名 = `<fde_name>`（不再带 `fde-` 前缀）。本段钉字面缺省与 `/srv` 清零。
// ---------------------------------------------------------------------------

/** 取 compose 里**非插值**的 `KEY: 值` 字面环变量（容器内路径类，直接写字面量，如 `ERIX_USERSPACE_ROOT: /docker`）。 */
function composeLiteralEnv(text, key) {
  const re = new RegExp('^\\s*' + key + ':\\s*(\\S.*)$', 'm');
  const m = re.exec(text);
  assert.ok(m, `compose 里找不到 \`${key}: <值>\` 字面环变量行（判据坐标先失效）`);
  return m[1].trim();
}

test('#1197 compose：用户空间根插值缺省必须是 /docker/fde-station/users（宿主与容器内同路径）', () => {
  const compose = fs.readFileSync(COMPOSE, 'utf8');
  // ERIX_USERSPACE_ROOT_HOST 在 proxy(ro 挂载) 与 portal(RW 挂载) 多处插值 ⇒ 每一处缺省都必须相同，
  // 否则 proxy 只读根与 portal 读写根指向不同目录。
  for (const def of composeDefaults(compose, 'ERIX_USERSPACE_ROOT_HOST')) {
    assert.equal(def, '/docker/fde-station/users', `compose \${ERIX_USERSPACE_ROOT_HOST:-…} 缺省 = ${JSON.stringify(def)}，期望 /docker/fde-station/users`);
  }
});

test('#1197 compose：ERIX_USERSPACE_ROOT / USERSPACE_ROOT 容器内路径字面缺省 = /docker/fde-station/users', () => {
  const compose = fs.readFileSync(COMPOSE, 'utf8');
  assert.equal(composeLiteralEnv(compose, 'ERIX_USERSPACE_ROOT'), '/docker/fde-station/users',
    'portal 的 ERIX_USERSPACE_ROOT 必须与宿主同路径 /docker/fde-station/users');
  assert.equal(composeLiteralEnv(compose, 'USERSPACE_ROOT'), '/docker/fde-station/users',
    'proxy 的 USERSPACE_ROOT（容器内 realpath 根）必须同为 /docker/fde-station/users');
});

test('#1197 compose：ERIX_ARTIFACTS_ROOT 容器内路径字面缺省 = /docker/fde-station/portal/artifacts（与宿主同名）', () => {
  const compose = fs.readFileSync(COMPOSE, 'utf8');
  assert.equal(composeLiteralEnv(compose, 'ERIX_ARTIFACTS_ROOT'), '/docker/fde-station/portal/artifacts',
    'artifacts 容器内路径必须与宿主同名（消掉里程碑 1 留下的 /srv/erix/artifacts 分叉）');
});

test('#1197 .env.example：ERIX_USERSPACE_ROOT_HOST 必须等于 /docker/fde-station/users', () => {
  const env = fs.readFileSync(ENV_EXAMPLE, 'utf8');
  assert.equal(envExampleValue(env, 'ERIX_USERSPACE_ROOT_HOST'), '/docker/fde-station/users',
    '.env.example 的 ERIX_USERSPACE_ROOT_HOST 必须与 compose 缺省同为 /docker/fde-station/users');
});

test('#1216 compose 与 .env.example 里不再出现 /docker/station- 与 /srv/erix（新部署缺省统一 /docker/fde-station/）', () => {
  // 机械字面事实：两个部署面文件里都不能再出现旧命名空间前缀（不审文档语义）。
  const compose = fs.readFileSync(COMPOSE, 'utf8');
  const env = fs.readFileSync(ENV_EXAMPLE, 'utf8');
  for (const [name, text] of [['deploy/docker-compose.yml', compose], ['deploy/.env.example', env]]) {
    for (const lit of ['/docker/station-', '/srv/erix']) {
      const n = text.split(lit).length - 1;
      assert.equal(n, 0, `${name} 里不得再出现 ${lit}（实到 ${n} 次）`);
    }
  }
});

test('#1197 整个 compose 与 .env.example 里 /srv 出现 0 次（旧顶层命名空间已整体废除）', () => {
  const compose = fs.readFileSync(COMPOSE, 'utf8');
  const env = fs.readFileSync(ENV_EXAMPLE, 'utf8');
  const hits = (t) => (t.match(/\/srv/g) ?? []).length;
  assert.equal(hits(compose), 0, `deploy/docker-compose.yml 里 /srv 必须 0 次，实到 ${hits(compose)} 次`);
  assert.equal(hits(env), 0, `deploy/.env.example 里 /srv 必须 0 次，实到 ${hits(env)} 次`);
});

// ---------------------------------------------------------------------------
// issue #1197 里程碑 2C：旧顶层命名空间 `/srv/erix` 已从源码里整体退场。
// 不依赖 `/docker` 或 `/srv` 真实存在（只读仓库源文件），也不写死文件名清单。
// ---------------------------------------------------------------------------
const REPO_ROOT = new URL('../../', import.meta.url);
const MIGRATE_SH = new URL('../../deploy/migrate-userspace-to-docker.sh', import.meta.url);

/** 递归列出目录下 .js/.mjs 源文件（跳过 test 目录与 *.test.js）。 */
function listSourceFiles(dirUrl, acc = []) {
  const abs = decodeURIComponent(dirUrl.pathname);
  const base = dirUrl.href.endsWith('/') ? dirUrl.href : dirUrl.href + '/';
  for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
    const childUrl = new URL(encodeURIComponent(ent.name), base);
    if (ent.isDirectory()) {
      if (ent.name === 'test' || ent.name === 'node_modules') continue;
      listSourceFiles(childUrl, acc);
    } else if (/\.(js|mjs)$/.test(ent.name)) {
      if (/\.test\.js$/.test(ent.name)) continue;
      acc.push(childUrl);
    }
  }
  return acc;
}

/** 剥掉块注释与行注释（不剥字符串里的 `://`，只剥非引号后的 `//`）。 */
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:'"\\])\/\/.*$/gm, '$1');
}

function functionalLines(relDir) {
  const out = [];
  for (const f of listSourceFiles(new URL(relDir, REPO_ROOT.href))) {
    const text = stripComments(fs.readFileSync(f, 'utf8'));
    const rel = decodeURIComponent(f.pathname).slice(decodeURIComponent(REPO_ROOT.pathname).length);
    text.split('\n').forEach((line, i) => out.push({ rel, line: i + 1, text: line }));
  }
  return out;
}

test('#1197-2C 用户空间根 /srv/erix/users 在 portal/src、portal/shared、runner 的功能性代码里必须为 0', () => {
  const offenders = [];
  for (const dir of ['portal/src/', 'portal/shared/', 'runner/']) {
    for (const l of functionalLines(dir)) {
      if (l.text.includes('/srv/erix/users')) offenders.push(`${l.rel}:${l.line}  ${l.text.trim()}`);
    }
  }
  assert.deepEqual(offenders, [], '旧用户空间根 /srv/erix/users 不得出现在功能代码里：\n  ' + offenders.join('\n  '));
});

test('#1197-2C /srv/erix/artifacts 在功能代码里只能作为死分支缺省（?? 兑底）存在，不得当活路径写', () => {
  // 已知遗留：http.js 的 `ctx.config.artifactsRoot ?? '/srv/erix/artifacts'` 是死分支（config.js:340 恒给 /docker 值）。
  // 本闸不放过**新**的活路径写法（行里没有 `??` 就红），也不阻止他们清掉那两处（清完 0 条仍绿）。
  const offenders = [];
  for (const dir of ['portal/src/', 'portal/shared/', 'runner/']) {
    for (const l of functionalLines(dir)) {
      if (l.text.includes('/srv/erix/artifacts') && !l.text.includes('??')) {
        offenders.push(`${l.rel}:${l.line}  ${l.text.trim()}`);
      }
    }
  }
  assert.deepEqual(offenders, [], '/srv/erix/artifacts 只能作为 ?? 死兑底存在：\n  ' + offenders.join('\n  '));
});

test('#1197-2C /srv 在 portal/src、portal/shared、runner、deploy/fde-proxy 源码里出现 0 次（逐字面，含注释）', () => {
  // 迁移后 /srv 只是历史；这四个目录的功能源码（含注释）里不该再把 /srv 当事实。
  // 用 fs 递归遍历目录（不写死文件名清单），不依赖 /srv 或 /docker 真实存在；listSourceFiles 已跳过 test 目录与 *.test.js。
  const dirs = ['portal/src/', 'portal/shared/', 'runner/', 'deploy/fde-proxy/'];
  assert.equal(dirs.length, 4, '四个目录必须在列');
  const offenders = [];
  for (const d of dirs) {
    for (const fileUrl of listSourceFiles(new URL(d, REPO_ROOT))) {
      const raw = fs.readFileSync(fileUrl, 'utf8');
      if (raw.includes('/srv')) offenders.push(decodeURIComponent(fileUrl.pathname));
    }
  }
  assert.deepEqual(offenders, [], `源码里仍出现 /srv：\n  ${offenders.join('\n  ')}`);
});

test('#1197-2C 迁移脚本存在、bash -n 通过、含 --dry-run / --allow-existing / stat -c %d / cp -a 四类字面要素', () => {
  assert.ok(fs.existsSync(MIGRATE_SH), 'deploy/migrate-userspace-to-docker.sh 必须存在');
  const src = fs.readFileSync(MIGRATE_SH, 'utf8');
  for (const lit of ['--dry-run', '--allow-existing', 'stat -c %d', 'cp -a', '/docker/fde-station', '--self-test']) {
    assert.ok(src.includes(lit), `迁移脚本缺字面要素：${lit}`);
  }
  // 「目标根下已有、源根里没有同名项」的目录清单必须**被调用**，不只是定义了：旧布局残留的 D8 期目录
  // （内含 work/）在新形态下会被 workspaceExists() 当成真实工位，迁移前不报出来 = 运维跑完仍有幽灵工位。
  // 返修 #1216-2：函数改名（不再叫「孤儿」，也不再让人「清掉」），调用仍在（定义 + 调用共 2 处）。
  const reportCalls = src.split('report_target_only_dirs').length - 1;
  assert.ok(reportCalls >= 2,
    `迁移脚本必须定义并调用 report_target_only_dirs（定义 + 调用共 2 处），实到 ${reportCalls} 处`);
  execFileSync('bash', ['-n', decodeURIComponent(MIGRATE_SH.pathname)], { stdio: 'pipe' });
});

test('#1197-2C 迁移脚本纯逻辑钉死：--map-name alice → /docker/fde-station/users/alice；非法名拒；--self-test 退 0', () => {
  const sh = decodeURIComponent(MIGRATE_SH.pathname);
  assert.equal(execFileSync('bash', [sh, '--map-name', 'alice'], { encoding: 'utf8' }).trim(), '/docker/fde-station/users/alice');
  assert.equal(execFileSync('bash', [sh, '--map-name', 'my-fde'], { encoding: 'utf8' }).trim(), '/docker/fde-station/users/my-fde');
  assert.throws(() => execFileSync('bash', [sh, '--map-name', '..'], { encoding: 'utf8', stdio: 'pipe' })); // rc!=0
  execFileSync('bash', [sh, '--self-test'], { stdio: 'pipe' }); // 抛错即红
});

test('#1216 迁移脚本认两个源：#1197 布局 /docker/fde-<name> 与 /srv/erix，且不再把已迁入工位叫「孤儿」', () => {
  const sh = decodeURIComponent(MIGRATE_SH.pathname);
  const src = fs.readFileSync(MIGRATE_SH, 'utf8');
  // #1197 布局作为第二个迁移源
  assert.ok(src.includes('/docker/station-portal/artifacts'), '迁移脚本必须把 #1197 布局的 artifacts 源列为迁移源');
  assert.ok(src.includes('map_legacy_docker_userspace_name'), '必须有 #1197 布局目录名的纯函数');
  assert.equal(
    execFileSync('bash', [sh, '--map-legacy-name', 'fde-alice'], { encoding: 'utf8' }).trim(),
    '/docker/fde-station/users/alice',
    '#1197 布局 /docker/fde-alice 必须映射到 users/alice（剥 fde- 前缀）');
  assert.throws(() => execFileSync('bash', [sh, '--map-legacy-name', 'fde-station'], { encoding: 'utf8', stdio: 'pipe' }));
  // 报告口径：不得出现「清掉」类指令（迁移后重跑 dry-run 会把所有已迁入工位列进去）
  assert.ok(!/清掉/.test(src.split('\n').filter((l) => l.trim().startsWith('log ')).join('\n')),
    '迁移脚本的提示文案里不得让运维「清掉」目标根下已有目录');
});
