// portal 镜像仍然装 git —— 但它**不再是「收工灯」的硬前置**（issue #1272 P0 止血：宿主侧的 git
// 执行路径已被摘掉，灯先返 ⚪ 灰；恢复亮灯与它需要的 git 用法见后续单 #1274 / #1275）。
//
// 为什么这三条还要钉：镜像里的 git 仍给 portal 侧后续功能与运维排障用，而**装法本身的三条纪律
// 会漂**：① apt 必须带 `--no-install-recommends` 且**同层**清理 apt 列表；② git 层必须排在
// `npm ci` 之前（重且稳定的层在前，改代码不触发重装）；③ 不许顺手装进前端 builder。
// 判据形状照 `runner-image-cache-dir.test.js` / `deploy-env-defaults.test.js` 先例：读文件文本，
// 不跑部署、不 build 镜像。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DOCKERFILE = path.join(REPO, 'portal', 'Dockerfile');

/** 按 stage 切段（`FROM ... AS name` / 裸 `FROM`），返回 [{ header, body, index }]。 */
function stages(text) {
  const parts = text.split(/^FROM\s/m).slice(1);
  const headers = text.split('\n').filter((l) => /^FROM\s/.test(l));
  return parts.map((body, i) => ({ header: headers[i], body }));
}

test('portal 运行镜像必须装 git（镜像级能力，具体用途见 #1274 / #1275）', () => {
  const text = fs.readFileSync(DOCKERFILE, 'utf8');
  const runtime = stages(text).find((s) => /portal\/src\/cli\.js/.test(s.body));
  assert.ok(runtime, '找不到运行阶段（CMD 里那句 portal/src/cli.js 是定位锚，改它请同步本判据）');
  assert.match(runtime.body, /apt-get install[^\n]*--no-install-recommends/, 'apt 必须带 --no-install-recommends（控制体积，同 runner/Dockerfile）');
  assert.match(runtime.body, /apt-get install[\s\S]{0,400}\bgit\b/, '运行阶段必须装 git');
  assert.match(runtime.body, /rm -rf \/var\/lib\/apt\/lists\/\*/, 'apt 列表必须**同层**清理（异层清理等于没清，评审 F6 先例）');
});

test('git 层必须排在 npm ci 之前（重且稳定的层在前，改代码不触发重装）', () => {
  const text = fs.readFileSync(DOCKERFILE, 'utf8');
  const aptAt = text.search(/apt-get install[^\n]*--no-install-recommends/);
  const ciAt = text.indexOf('npm ci --omit=dev');
  assert.ok(aptAt >= 0 && ciAt >= 0, '两处锚点都必须存在（改层序时同步本判据）');
  assert.ok(aptAt < ciAt, 'apt 层必须排在 `npm ci --omit=dev` 之前（照 runner/Dockerfile 的层序纪律）');
});

test('git 只装在运行阶段，不许顺手装进前端 builder（builder 里有 vite/tailwind，不需要 git）', () => {
  const text = fs.readFileSync(DOCKERFILE, 'utf8');
  const builder = stages(text).find((s) => /frontend-builder/.test(s.header));
  assert.ok(builder, '前端 builder 阶段必须还在');
  assert.doesNotMatch(builder.body, /apt-get/, 'builder 阶段不该装 apt 包（它只需要 npm 依赖做 vite 构建）');
});
