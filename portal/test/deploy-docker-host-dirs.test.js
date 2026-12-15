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

const COMPOSE = new URL('../../deploy/docker-compose.yml', import.meta.url);
const ENV_EXAMPLE = new URL('../../deploy/.env.example', import.meta.url);
const FW_PATH_UNIT = new URL('../../deploy/firewall/station-firewall.path', import.meta.url);

// 三个 WRITABLE 宿主目录变量的字面缺省值（issue #1197 里程碑 1 裁决；变量名与容器内路径不变）。
const EXPECTED = {
  TRAEFIK_DYNAMIC_DIR_HOST: '/docker/station-edge/dynamic',
  FIREWALL_RULES_DIR_HOST: '/docker/station-edge/firewall',
  ERIX_ARTIFACTS_ROOT_HOST: '/docker/station-portal/artifacts',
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

test('#1198 portal 写方与 edge 只读方必须指向同一个 dynamic 宿主目录（只改一处会让读写分叉）', () => {
  const compose = fs.readFileSync(COMPOSE, 'utf8');
  const defs = [...new Set(composeMountLines(compose, 'TRAEFIK_DYNAMIC_DIR_HOST').defaults)];
  assert.equal(defs.length, 1,
    `dynamic 宿主目录在 compose 里出现多个不同缺省 ⇒ 写方/读方指向不同目录：${defs.join(' vs ')}`);
  assert.equal(defs[0], '/docker/station-edge/dynamic');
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
