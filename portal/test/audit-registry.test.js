// AUDIT_ACTIONS registry 完整性自检（issue #986 片C，里程碑1：registry 全量回填）。
// 只读 portal/shared/audit-actions.js，无 DB / 网络依赖，故 `node --test portal/test/*.test.js`
// 仍可在无 PG 的环境跑（不破坏 migrate-fresh-db 对「测试不碰 PG」的约定）。
// 真实结构：`AUDIT_ACTIONS` 是**数组**，每元素是一条冻结的元数据对象（含 action 字段）；
// `ACTIONS` 是 UPPER_SNAKE → 全动作字符串 的冻结对象，与动作一一对应。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AUDIT_ACTIONS, AUDIT_ACTION_LIST, ACTIONS, isKnownAction, readAuditFields, auditActionLabelKeys,
} from '../shared/audit-actions.js';

const NAMESPACE_ENUM = new Set([
  'admin', 'auth', 'user', 'llm', 'run', 'container', 'network', 'internal', 'approval', 'fde',
  // issue #1356 评审 cp-2612310958-m6d9g5 #6：`/api/agent/*` 写侧三个动作的命名空间。
  'agent_api',
  // PR #1387 评审必修2：`projects_ro.revoke`（#1244 切片 6 主管只读副本撤销）——namespace 必须等于
  // action 点号前缀（上面的机械一致性判据），动作登记即新增一个合法命名空间。
  'projects_ro',
]);
const SEVERITY_ENUM = new Set(['high', 'normal']);
const READ_AUDIT_ENUM = new Set(['required', 'not_required']);

test('registry 是数组、非空、每条冻结；投影清单 AUDIT_ACTION_LIST 一致且冻结且唯一', () => {
  assert.ok(Array.isArray(AUDIT_ACTIONS) && AUDIT_ACTIONS.length > 0);
  assert.ok(AUDIT_ACTIONS.every((e) => Object.isFrozen(e)));
  assert.ok(Object.isFrozen(AUDIT_ACTION_LIST));
  assert.deepEqual([...AUDIT_ACTION_LIST], AUDIT_ACTIONS.map((e) => e.action));
  assert.equal(new Set(AUDIT_ACTION_LIST).size, AUDIT_ACTION_LIST.length);
});

test('registry：每条动作元数据齐全、枚举合法、labelKey=audit.action.<action>', () => {
  for (const meta of AUDIT_ACTIONS) {
    const action = meta.action;
    assert.match(action, /^[a-z0-9_.]+$/, `${action}：动作名仅含小写字母数字下划线点`);
    assert.ok(NAMESPACE_ENUM.has(meta.namespace), `${action}：namespace 不在枚举`);
    assert.ok(SEVERITY_ENUM.has(meta.severity), `${action}：severity 不在枚举`);
    assert.ok(READ_AUDIT_ENUM.has(meta.readAudit), `${action}：readAudit 不在枚举`);
    assert.equal(meta.labelKey, `audit.action.${action}`, `${action}：labelKey 须等于 audit.action.<action>`);
    assert.ok(Array.isArray(meta.fields), `${action}：fields 须为数组`);
    if (meta.readAudit === 'not_required') {
      assert.ok(typeof meta.why === 'string' && meta.why.trim().length > 0,
        `${action}：not_required 须写非空 why`);
    }
    // 带点动作的 namespace 必须等于 action 的点号前缀；裸名（无点，历史遗留）归 internal。
    if (action.includes('.')) {
      assert.equal(meta.namespace, action.split('.')[0], `${action}：namespace 应等于 action 前缀`);
    }
  }
});

test('registry：required 读审计只给读他人私域的 admin.fde_*（不放宽到别的命名空间）', () => {
  for (const meta of AUDIT_ACTIONS) {
    if (meta.readAudit === 'required') {
      assert.match(meta.action, /^admin\.fde_/, `${meta.action}：required 仅允许 admin.fde_*`);
    }
  }
  // 至少要有一条 required（否则回填把读审计口径丢了）
  assert.ok(AUDIT_ACTIONS.some((e) => e.readAudit === 'required'));
});

test('registry：readAuditFields/auditActionLabelKeys/ACTIONS 与数组一致', () => {
  assert.deepEqual(readAuditFields('admin.capability_secrets_updated'),
    AUDIT_ACTIONS.find((e) => e.action === 'admin.capability_secrets_updated').fields);
  assert.ok(AUDIT_ACTIONS.find((e) => e.action === 'admin.capability_secrets_updated').fields.includes('names'));
  assert.deepEqual(readAuditFields('nope.missing'), []);
  assert.deepEqual(auditActionLabelKeys(), AUDIT_ACTIONS.map((e) => e.labelKey));
  // ACTIONS：UPPER_SNAKE 常量对象，每个值都必须是已登记动作，且与动作一一对应
  assert.equal(typeof ACTIONS, 'object');
  assert.ok(!Array.isArray(ACTIONS));
  const known = new Set(AUDIT_ACTION_LIST);
  for (const [key, value] of Object.entries(ACTIONS)) {
    assert.match(key, /^[A-Z0-9_]+$/, `ACTIONS.${key}：常量名须 UPPER_SNAKE`);
    assert.ok(known.has(value), `ACTIONS.${key}=${value}：须为已登记动作`);
  }
  assert.equal(Object.keys(ACTIONS).length, AUDIT_ACTION_LIST.length);
  // isKnownAction 对字面量与模板前缀都成立
  assert.ok(isKnownAction('admin.user_password_reset'));
  assert.ok(isKnownAction('admin.capability_secrets_updated'));
});

// 安全信号动作（任务口径）的 severity 必须为 high；回填/改动都不得把这些降级为 normal。
const HIGH_LOCK = [
  'auth.login_failed', 'auth.csrf_denied', 'auth.token_created', 'auth.token_revoked',
  'admin.user_password_reset', 'admin.user_totp_reset',
  'admin.tls_updated', 'admin.tls_rolled_back',
  'admin.git_credential_set', 'admin.git_credential_deleted',
  'admin.capability_secrets_updated',
];

test('registry：安全信号动作 severity=high 不得降级（片A/A2/D 零漂移）', () => {
  const byAction = new Map(AUDIT_ACTIONS.map((e) => [e.action, e]));
  for (const action of HIGH_LOCK) {
    const meta = byAction.get(action);
    assert.ok(meta, `回填不得删除动作 ${action}`);
    assert.equal(meta.severity, 'high', `${action}：severity 不得漂移为 normal`);
    assert.equal(meta.labelKey, `audit.action.${action}`, `${action}：labelKey 不得漂移`);
  }
  assert.ok(Object.isFrozen(AUDIT_ACTIONS));
});
