// 宿主侧防火墙 apply 交付物的形状闸（issue #1163 Milestone C）。
//
// 为什么存在：Milestone B 的 portal 侧已有 portal/test/firewall.test.js 把关（生成什么规则）；
// 这一半是**跑在宿主 root 下的 bash + systemd**，没有集成环境可跑（不允许动真 iptables），
// 所以只能上「形状 + 红线」型断言：文件在不在、能不能解析、危险命令有没有写错、
// 标记/池段/兜底形状在不在、systemd 的 ExecStart/PathModified 指对了没有。
// 这些一旦漂了，症状都是「装上去没效果」或「把宿主/Docker 的链清掉了」——后者是事故，不是缺陷。
//
// 口径来源：docs/design/deploy-contract.md §4.4（模型/幂等/fail-closed/恢复）、
// docs/design/topology.md §6.1（两层规则），安装步骤 deploy/firewall/README.md。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DIR = path.join(REPO, 'deploy/firewall');
const SCRIPT = path.join(DIR, 'station-firewall-apply');
const SERVICE = path.join(DIR, 'station-firewall.service');
const PATH_UNIT = path.join(DIR, 'station-firewall.path');
const DROP_IN = path.join(DIR, 'docker.service.drop-in.conf');
const README_EN = path.join(DIR, 'README.md');
const README_ZH = path.join(DIR, 'README.zh.md');

/** 读文本（文件不存在 ⇒ 直接点名，别让人去猜是哪一份）。 */
function read(p) {
  assert.ok(fs.existsSync(p), `缺少交付物：${path.relative(REPO, p)}（#1163 Milestone C 的宿主侧安装件）`);
  return fs.readFileSync(p, 'utf8');
}

/** 顶部区 = 第一个二级标题之前（同 scripts/check-doc-lang-pairs.mjs 的口径：正文里顺带提到不算）。 */
function headRegion(text) {
  const head = [];
  for (const line of text.split('\n')) {
    if (/^##\s/.test(line)) break;
    head.push(line);
  }
  return head.join('\n');
}

test('Milestone C 交付物齐备，apply 脚本带可执行位（要 install 到 /usr/local/bin 直接跑）', () => {
  for (const p of [SCRIPT, SERVICE, PATH_UNIT, DROP_IN, README_EN, README_ZH]) {
    assert.ok(fs.existsSync(p), `缺少交付物：${path.relative(REPO, p)}`);
  }
  const mode = fs.statSync(SCRIPT).mode;
  assert.ok(mode & 0o111, `station-firewall-apply 必须有可执行位（实得 mode=${(mode & 0o777).toString(8)}）`);
  // git 里的模式位也一起钉住：没有 100755，install 之后 systemd 跑不起来。
  const ls = spawnSync('git', ['ls-files -s', '--', 'deploy/firewall/station-firewall-apply'], {
    cwd: REPO, encoding: 'utf8',
  });
  if (ls.status === 0 && ls.stdout.trim() !== '') {
    assert.match(ls.stdout, /^100755\b/m,
      `git 里 station-firewall-apply 的模式必须是 100755，实得：${ls.stdout.trim()}`);
  }
});

test('apply 脚本能被 bash 解析（bash -n 退出码 0）', () => {
  const r = spawnSync('bash', ['-n', SCRIPT], { encoding: 'utf8' });
  assert.equal(r.status, 0, `bash -n 失败（rc=${r.status}）：${r.stderr}`);
});

test('apply 脚本红线：只清两个 own chain，绝不清宿主的 INPUT / FORWARD / DOCKER-USER', () => {
  const src = read(SCRIPT);
  for (const banned of ['-F INPUT', '-F FORWARD', '-F DOCKER-USER']) {
    assert.ok(!src.includes(banned), `脚本里不许出现 "${banned}"（那是宿主/Docker 自己的链，清空 = 事故）`);
  }
  assert.ok(src.includes('-F "$CHAIN_INPUT"'), '必须清空 own chain STATION-INPUT');
  assert.ok(src.includes('-F "$CHAIN_DOCKER_USER"'), '必须清空 own chain STATION-DOCKER-USER');
  assert.ok(!/-P\s+\S+\s+DROP/.test(src), '脚本不许改任何链的默认策略（-P … DROP）');
  assert.match(src, /set -euo pipefail/, '必须是 set -euo pipefail 风格');
});

test('apply 脚本：标记字面量 station-fw、两个池的兜底 DROP、dry-run、插跳转', () => {
  const src = read(SCRIPT);
  assert.ok(src.includes('station-fw'), '跳转规则必须带标记字面量 station-fw（deploy-contract §4.4 ③）');
  assert.match(src, /-m comment --comment "\$MARKER" -j "\$CHAIN_INPUT"/, 'INPUT 侧跳转要带标记并指向 STATION-INPUT');
  assert.match(src, /-m comment --comment "\$MARKER" -j "\$CHAIN_DOCKER_USER"/, 'DOCKER-USER 侧跳转要带标记并指向 STATION-DOCKER-USER');
  // 先删后插（删净旧跳转 + 插到位置 1），否则重复执行会堆跳转。
  assert.match(src, /iptables -C "\$hook"/, '必须用 iptables -C 判定旧跳转是否存在（-C 失败是正常分支）');
  assert.match(src, /iptables -D "\$hook"/, '存在则 iptables -D 删除');
  assert.ok(src.includes('-I INPUT'), '必须有 iptables -I INPUT …（挂宿主流入跳转）');
  assert.ok(src.includes('-I DOCKER-USER'), '必须有 iptables -I DOCKER-USER …（挂转发面跳转）');
  // dry-run 在提交之前。
  assert.match(src, /iptables-restore --test --noflush/, '必须先跑 iptables-restore --test --noflush 做 dry-run');
  assert.ok(src.indexOf('iptables-restore --test') < src.indexOf('iptables-restore --noflush < "$RULES_FILE"'),
    'dry-run 必须在正式提交之前');
  // 兜底 DROP 的形状（deploy-contract §4.4 ④）：两个池段 + 443 例外 + DNAT DROP。
  assert.ok(src.includes('10.200.0.0/16'), '兜底 DROP 必须覆盖默认池 10.200.0.0/16');
  assert.ok(src.includes('10.201.0.0/16'), '兜底 DROP 必须覆盖大池 10.201.0.0/16');
  assert.match(src, /-s "\$pool" -p tcp --dport 443 -j ACCEPT/, '兜底：池段 → 宿主 :443 仍放行（Traefik）');
  assert.match(src, /-s "\$pool" -j DROP/, '兜底：池段 → 宿主其它本地端口 DROP');
  assert.match(src, /-s "\$pool" -m conntrack --ctstate DNAT -j DROP/, '兜底：池段的 DNAT/发布路径 DROP');
  assert.match(src, /-m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT/, '兜底也要先放行回包，否则连 443 都断');
  // 修复 1（MAJOR）：兜底必须覆盖 FDE 池的一般转发出站——DOCKER-USER 里对每个池加一条
  // `-s "$pool" -j DROP`（不是 DNAT），且位置必须在 DOCKER-USER 的 ESTABLISHED accept 之前；
  // 否则普通 FDE→互联网（非 DNAT）匹配不到 DROP ⇒ fail-closed 不成立。按源码行号比较，变异可红。
  const generalDropDu = src.indexOf('iptables -A "$CHAIN_DOCKER_USER" -s "$pool" -j DROP');
  const establishedDu = src.indexOf('iptables -A "$CHAIN_DOCKER_USER" -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT');
  assert.ok(generalDropDu >= 0, '兜底：CHAIN_DOCKER_USER 必须有面向池段的一般转发出站 DROP（-s "$pool" -j DROP）');
  assert.ok(establishedDu >= 0, '兜底：CHAIN_DOCKER_USER 必须有 ESTABLISHED,RELATED ACCEPT 放行回包');
  assert.ok(generalDropDu < establishedDu,
    '兜底：CHAIN_DOCKER_USER 的一般 DROP 必须在 ESTABLISHED accept 之前（否则普通出站在 accept 处被放行）');
});

test('apply 脚本：规则文件路径口径、FIREWALL_ENABLED 开关、缺依赖退出码 2', () => {
  const src = read(SCRIPT);
  assert.ok(src.includes('STATION_FIREWALL_RULES_FILE'), '必须支持环境变量 STATION_FIREWALL_RULES_FILE');
  assert.ok(src.includes('/docker/fde-station/edge/firewall/rules.v4'), '缺省规则文件路径 = /docker/fde-station/edge/firewall/rules.v4');
  assert.ok(src.includes('FIREWALL_ENABLED'), '必须读 FIREWALL_ENABLED 开关');
  assert.ok(src.includes('/etc/default/station-firewall'), '必须支持可选的 /etc/default/station-firewall（与 service 的 EnvironmentFile 同一处）');
  assert.match(src, /firewall disabled/, 'FIREWALL_ENABLED=0 时要打一行「firewall disabled」');
  assert.match(src, /command -v iptables/, '缺 iptables 要显式检查（⇒ stderr + 退出码 2）');
  assert.match(src, /iptables -V/, '要检查后端是否 iptables-nft');
  assert.match(src, /nf_tables/, '后端判据的字面量是 nf_tables');
});

test('systemd 单元：service / path / docker drop-in 指向正确的可执行与路径', () => {
  const svc = read(SERVICE);
  assert.match(svc, /^After=docker\.service/m, 'service 必须 After=docker.service（DOCKER-USER 由 docker 建）');
  assert.match(svc, /^ExecStart=\/usr\/local\/bin\/station-firewall-apply$/m, 'service 的 ExecStart 必须指向安装位置');
  assert.match(svc, /^Type=oneshot$/m, 'service 必须是 oneshot');
  assert.match(svc, /^WantedBy=multi-user\.target$/m, 'service 必须 WantedBy=multi-user.target（开机重放）');
  assert.match(svc, /^EnvironmentFile=-\/etc\/default\/station-firewall$/m, 'service 应可选加载开关文件');

  const p = read(PATH_UNIT);
  assert.match(p, /^PathModified=\/docker\/fde-station\/edge\/firewall\/rules\.v4$/m,
    'path 必须盯生产路径 /docker/fde-station/edge/firewall/rules.v4（与 compose 的 FIREWALL_RULES_DIR_HOST 对齐）');
  assert.match(p, /^Unit=station-firewall\.service$/m, 'path 必须触发 station-firewall.service');
  assert.match(p, /^WantedBy=multi-user\.target$/m, 'path 必须 WantedBy=multi-user.target');

  const dropIn = read(DROP_IN);
  assert.match(dropIn, /^\[Service\]$/m, 'drop-in 必须有 [Service] 段');
  assert.match(dropIn, /^ExecStartPost=\/usr\/local\/bin\/station-firewall-apply$/m,
    'drop-in 必须用 ExecStartPost 重放（docker daemon 重启会清空 DOCKER-USER）');
  assert.ok(dropIn.includes('/etc/systemd/system/docker.service.d/station-firewall.conf'),
    'drop-in 要写明安装路径，否则没人知道它该放哪');
});

test('deploy/firewall 的 README 成对存在且顶部互相点名（照 check-doc-lang-pairs 口径）', () => {
  const en = read(README_EN);
  const zh = read(README_ZH);
  assert.ok(headRegion(en).includes('README.zh.md'), 'README.md 顶部区（第一个 ## 之前）必须点名 README.zh.md');
  assert.ok(headRegion(zh).includes('README.md'), 'README.zh.md 顶部区（第一个 ## 之前）必须点名 README.md');
  // 安装口径要在（缺了它，下一个装的人只能靠 grep 脚本猜）。
  for (const [text, label] of [[en, 'README.md'], [zh, 'README.zh.md']]) {
    assert.ok(text.includes('/usr/local/bin/station-firewall-apply'), `${label} 必须写明脚本安装位置`);
    assert.ok(text.includes('/etc/systemd/system/station-firewall.path'), `${label} 必须写明 unit 安装位置`);
    assert.ok(text.includes('systemctl daemon-reload'), `${label} 必须写明 daemon-reload 这一步`);
    assert.ok(text.includes('FIREWALL_RULES_DIR_HOST'), `${label} 必须说明被盯路径要与 compose 的 FIREWALL_RULES_DIR_HOST 对齐`);
    assert.ok(text.includes('iptables -S STATION-INPUT'), `${label} 必须给出回读验收命令`);
  }
});
