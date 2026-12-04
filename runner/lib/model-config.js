// 本站自己的 ModelConfigProvider（erix-agent 0.35.0 起包根不再导出
// createJsonFileModelConfigProvider / resolveApiKey，上游 #929）。
//
// 契约形态与上游 src/config/json-file.js 同一套：读 `{ "slots": { "<name>": { … } } }`，
// `async resolve(name)` 返回该槽（缺省 "default"）。三条口径照抄上游：
//   1) 缺 `slots` 对象 ⇒ 抛（`config_invalid`）；
//   2) 未知槽名 ⇒ **抛并列出 available**，绝不回落 default（上游 #518：回落 = 跑的是另一个模型且永远不知道）；
//   3) key 物化三步：`apiKey` → `apiKeyEnv` → `apiKeyFile`。本站只用第一步（容器内零真实凭据，
//      config.json 里是占位 key，真实 key 由 Traefik 按来源子网注入），另两步是契约面。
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

function materializeApiKey(entry, env) {
  if (entry.apiKey !== undefined) return entry.apiKey;
  if (entry.apiKeyEnv !== undefined && env[entry.apiKeyEnv] !== undefined) return env[entry.apiKeyEnv];
  if (entry.apiKeyFile !== undefined) return fs.readFileSync(entry.apiKeyFile, 'utf8').trim();
  return undefined;
}

/**
 * @param {{ path: string, env?: Record<string, string|undefined> }} options
 * @returns {{ resolve: (name?: string) => Promise<object> }}
 */
export function createModelConfigProvider({ path, env = process.env } = {}) {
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
      const apiKey = materializeApiKey(entry, env);
      return apiKey === undefined ? { ...entry } : { ...entry, apiKey };
    },
  };
}
