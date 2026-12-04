// 本站自己的 ModelConfigProvider（erix-agent 0.35.0 起包根不再导出
// createJsonFileModelConfigProvider / resolveApiKey，上游 #929）。
//
// 契约形态与上游 src/config/json-file.js 同一套：读 `{ "slots": { "<name>": { … } } }`，
// `async resolve(name)` 返回该槽（缺省 "default"）。三条口径照抄上游：
//   1) 缺 `slots` 对象 ⇒ 抛（`config_invalid`）；
//   2) 未知槽名 ⇒ **抛并列出 available**，绝不回落 default（上游 #518：回落 = 跑的是另一个模型且永远不知道）；
//   3) key 只认 `apiKey` 一步。**刻意不抄上游的三步物化（apiKeyEnv / apiKeyFile）**：本站容器内零真实
//      凭据，config.json 里是占位 key，真实 key 由 Traefik 按来源子网注入（`docs/design/runner-integration.md`
//      §1.3 / §11：`apiKeyFile` / `resolveApiKey` 在 H-B 下一律不使用）。抄进来就是一段**永不生效**的分支
//      ——#331 那根「没人读的光纤」的同族；而且动态读 `env[entry.apiKeyEnv]` 会在 env 登记闸上留一个
//      「名字解析不出」的洞（`portal/test/deploy-env-delegate.test.js` 的 unsupported 段）。真要跑上游
//      `modelConfigProviderContract`（`docs/testing.md` §3.6.3 记的缺口）时，再补这一步并同批登记。
// 零依赖（只用 node: 内建）⇒ runner 与测试都能直接 import，不拖引擎。
import fs from 'node:fs';

/** 配置面错误（`code` 与上游 KitError 的两个 code 同值，便于运维 grep）。 */
export class ModelConfigError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ModelConfigError';
    this.code = code;
  }
}

/**
 * @param {{ path: string }} options
 * @returns {{ resolve: (name?: string) => Promise<object> }}
 */
export function createModelConfigProvider({ path } = {}) {
  if (typeof path !== 'string' || path === '') {
    throw new TypeError('createModelConfigProvider: path 必须是非空字符串');
  }
  return {
    async resolve(name) {
      const slot = name ?? 'default';
      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(path, 'utf8'));
      } catch (error) {
        throw new ModelConfigError('config_missing', `读不到模型配置 ${path}：${String(error?.message ?? error)}`);
      }
      const slots = parsed?.slots;
      if (slots === null || typeof slots !== 'object' || Array.isArray(slots)) {
        throw new ModelConfigError('config_invalid', `模型配置 ${path} 缺少 slots 对象`);
      }
      const entry = slots[slot];
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new ModelConfigError(
          'config_invalid',
          `模型配置里没有槽位 "${slot}"（available: ${Object.keys(slots).join(', ')}）`,
        );
      }
      // key 只认 `apiKey`（见文件头第 3 条）：缺席就原样返回，不发明第二个来源。
      return { ...entry };
    },
  };
}
