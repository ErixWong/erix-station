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

/** 取 `.env.example` 里 `KEY=值` 的字面值（要求该行存在，返回其值；`#KEY=` 注释行不算）。 */
function envExampleValue(text, key) {
  const m = new RegExp('^' + key + '=(.*)$', 'm').exec(text);
  assert.ok(m, `.env.example 里必须登记 ${key}（缺行 ⇒ 运维不知道有这根旋钮）`);
  return m[1];
}

test('#1197 compose 里三个 WRITABLE 宿主目录的插值缺省必须是 /docker/<服务键>/ 下的字面值', () => {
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

test('#1197 portal 写方与 edge 只读方必须指向同一个 dynamic 宿主目录（只改一处会让读写分叉）', () => {
  const compose = fs.readFileSync(COMPOSE, 'utf8');
  const defs = [...new Set(composeDefaults(compose, 'TRAEFIK_DYNAMIC_DIR_HOST'))];
  assert.equal(defs.length, 1,
    `dynamic 宿主目录在 compose 里出现多个不同缺省 ⇒ 写方/读方指向不同目录：${defs.join(' vs ')}`);
  assert.equal(defs[0], '/docker/station-edge/dynamic');
});

test('#1197 .env.example 里这三个变量必须存在且等于同一批字面值', () => {
  const env = fs.readFileSync(ENV_EXAMPLE, 'utf8');
  for (const [key, expected] of Object.entries(EXPECTED)) {
    assert.equal(envExampleValue(env, key), expected,
      `.env.example 的 ${key} 必须等于字面值 ${JSON.stringify(expected)}（与 compose 缺省同值，否则模板与实际缺省分叉）`);
  }
});

test('#1197 这三个宿主路径在 compose 与 .env.example 里都不许出现 /srv（/srv 命名空间已废除）', () => {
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

test('#1163/#1197 station-firewall.path 的 PathModified 必须等于 FIREWALL_RULES_DIR_HOST 缺省 + /rules.v4', () => {
  const compose = fs.readFileSync(COMPOSE, 'utf8');
  const unit = fs.readFileSync(FW_PATH_UNIT, 'utf8');
  const defs = composeDefaults(compose, 'FIREWALL_RULES_DIR_HOST');
  assert.equal(defs.length, 1, `compose 里 FIREWALL_RULES_DIR_HOST 应只有一处插值默认，实到 ${defs.length} 处`);
  const expectedPath = defs[0] + '/rules.v4';
  const m = /^PathModified=(.*)$/m.exec(unit);
  assert.ok(m, 'deploy/firewall/station-firewall.path 里必须有 PathModified= 行');
  assert.equal(m[1], expectedPath,
    `PathModified=${JSON.stringify(m[1])} 与 compose 缺省 ${defs[0]} + /rules.v4（=${expectedPath}）对不上`
    + ' ⇒ 缺省部署下 portal 写 rules.v4 不会触发宿主防火墙 apply');
});
