// 工单 261204-08：`runner/lib/model-config.js` 的两条判据。
//
// 覆盖两条评审必修点各自的回归格：
//   · R1-3（未知槽名读原型链）：`__proto__` / `constructor` / `toString` 此前会拿到 `Object.prototype`
//     等继承属性 ⇒ 混过形状检查、返回 `{}` 而不是既承诺的 `config_invalid`（改后走 `Object.hasOwn`）。
//   · R1-4（坏 JSON 被报成文件不存在）：读文件与解析此前共用一个 catch ⇒ 格式错误也抛 `config_missing`；
//     改后：读失败（含 ENOENT）⇒ `config_missing`，读到了但解析失败 ⇒ `config_invalid`。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createModelConfigProvider, ModelConfigError } from '../lib/model-config.js';

/** 在临时目录写一份配置文件并返回其路径（内容省略 ⇒ 只建目录、不建文件，用于「不存在」格）。 */
function cfgPath(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'modelcfg-'));
  const p = path.join(dir, 'config.json');
  if (content !== undefined) fs.writeFileSync(p, content, 'utf8');
  return p;
}

function expectCode(fn, code, label) {
  return assert.rejects(fn, (err) => {
    assert.ok(err instanceof ModelConfigError, `${label}：应抛 ModelConfigError，实拿 ${err?.name}：${err?.message}`);
    assert.equal(err.code, code, `${label}：应 ${code}，实拿 ${err.code}（${err.message}）`);
    return true;
  }, `${label}：应当 reject 成 ${code}`);
}

test('R1-3 未知槽名 __proto__ / constructor / toString 各抛 config_invalid（不读原型链）', async () => {
  const p = cfgPath(JSON.stringify({ slots: { default: { apiKey: 'sk-default' } } }));
  const provider = createModelConfigProvider({ path: p });
  for (const slot of ['__proto__', 'constructor', 'toString']) {
    await expectCode(() => provider.resolve(slot), 'config_invalid', `未知槽 "${slot}"`);
  }
});

test('R1-3 正常槽名照旧返回 {...entry}（副本、不是原型链上的东西）', async () => {
  const entry = { apiKey: 'sk-1', model: 'gpt-x' };
  const p = cfgPath(JSON.stringify({ slots: { default: entry } }));
  const provider = createModelConfigProvider({ path: p });
  const got = await provider.resolve();
  assert.deepEqual(got, entry, 'default 槽内容原样返回');
  assert.notEqual(got, entry, '返回的是 {...entry} 副本，不是 config 里那个对象本体');
  assert.equal((await provider.resolve('default')).apiKey, 'sk-1', '显式 default 同样能取到');
});

test('R1-4 文件不存在 ⇒ config_missing', async () => {
  const p = cfgPath(); // 只建临时目录、不建文件
  const provider = createModelConfigProvider({ path: p });
  await expectCode(() => provider.resolve(), 'config_missing', '缺文件');
});

test('R1-4 坏 JSON ⇒ config_invalid（不再误报成「文件不存在」的 config_missing）', async () => {
  const p = cfgPath('{ "slots": { 这不是合法 JSON ');
  const provider = createModelConfigProvider({ path: p });
  await expectCode(() => provider.resolve(), 'config_invalid', '坏 JSON');
});
