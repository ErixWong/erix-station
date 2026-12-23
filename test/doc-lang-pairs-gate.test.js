// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// 语言配对闸的落地覆盖（工单 261211-03 / issue #1025）：白名单里每份英文权威版必须有同目录中文镜像，
// 且两边的语言切换行互相点名。口径见 scripts/check-doc-lang-pairs.mjs 的文件头注释。
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'scripts', 'check-doc-lang-pairs.mjs');

/** 白名单（真仓库）：与脚本里的常量保持一致（#1026 起含 AGENTS.md；#1027 加三份活文档；#1029 加运维方法页）——
 *  白名单加一条这里必须同步一条，否则夹具绿例与真仓库会分叉。 */
const WHITELIST = [
  'README.md',
  'docs/README.md',
  'AGENTS.md',
  'docs/deploy/edge-routing.md',
  'docs/deploy/new-site-bringup.md',
  'docs/design/principles.md',
  'docs/ops/ci-release.md',
  'docs/ops/ledger-brick-inspection.md',
  'docs/ops/db-idle-load.md',
  'docs/ops/system-metrics.md',
  'docs/env.md',
  'docs/data/model.md',
  'docs/design/runner-integration.md',
  'docs/design/fde-platform.md',
  'docs/design/deploy-contract.md',
  'docs/design/topology.md',
  'docs/design/user-space.md',
  'deploy/README.md',
  'runner/README.md',
  'portal/README.md',
  'docs/assets/admin-console/README.md',
  'docs/design/event-platform/README.md',
  'deploy/migrations/README.md',
  'docs/api/portal.md',
  'docs/design/mcp-integration.md',
  'docs/design/mcp-platform.md',
  'docs/design/coach.md',
  'docs/design/admin-audit.md',
  'docs/design/conversation-state.md',
  'docs/design/event-platform/04-scenarios.md',
  'docs/design/event-platform/05-first-macros.md',
  'docs/design/event-platform/06-execution-and-recovery.md',
  'docs/design/event-platform/07-surfaces-and-panel.md',
  'docs/design/event-platform/08-watch-and-review.md',
  'docs/design/event-platform/09-observability.md',
  'docs/design/event-platform/10-implementation-contract.md',
  'docs/design/event-platform/01-decision-and-feasibility.md',
  'docs/design/event-platform/02-event-model-and-verdict.md',
  'docs/design/event-platform/03-macro-model-and-catalog.md',
  'docs/testing.md',
  'docs/ops/transcript-ledger-inspection.md',
  'docs/design/capability-market.md',
  'docs/design/skill-authoring.md',
  'docs/design/llm-gateway/new-api-api-analysis.md',
  'docs/design/directory-as-project.md',
  'docs/design/llm-gateway/llm-gateway-selection.md',
  'docs/design/skill-snapshot.md',
  'docs/design/toolcall-args-truncation.md',
  'docs/guides/fde-user-environment.md',
  'docs/design/application-shelf.md',

];

function runRepo() {
  return execFileSync(process.execPath, [CLI], { cwd: ROOT, encoding: 'utf8' });
}

/**
 * 在**夹具**里跑一次并留住退出码与输出。
 * ⚠ 必须跑夹具里那份副本：脚本的 ROOT 从它自己的文件位置推，跑仓库那份再改 cwd 也没用。
 */
function runCapture(dir) {
  const cli = path.join(dir, 'scripts', 'check-doc-lang-pairs.mjs');
  try {
    return { rc: 0, out: execFileSync(process.execPath, [cli], { cwd: dir, encoding: 'utf8' }) };
  } catch (/** @type {any} */ e) {
    return { rc: e.status ?? 1, out: `${e.stdout || ''}${e.stderr || ''}` };
  }
}

/** 完整绿的一套：白名单里每一份英文权威版 + 同目录中文镜像，顶部都有切换行。 */
const GREEN_FILES = {
  'README.md': '# English\n\n> **Language:** English · [简体中文](README.zh.md)\n\nBody.\n',
  'README.zh.md': '# 中文\n\n> **语言：** [English](README.md) · 简体中文\n\n正文。\n',
  'docs/README.md': '# Map (English)\n\n> **Language:** English · [简体中文](README.zh.md)\n\nBody.\n',
  'docs/README.zh.md': '# 文档地图（中文）\n\n> **语言：** [English](README.md) · 简体中文\n\n正文。\n',
  'AGENTS.md': '# English\n\n> **Language:** English · [简体中文](AGENTS.zh.md)\n\nBody.\n',
  'AGENTS.zh.md': '# 中文\n\n> **语言：** [English](AGENTS.md) · 简体中文\n\n正文。\n',
  'docs/deploy/edge-routing.md': '# Edge routing (English)\n\n> **Language:** English · [简体中文](edge-routing.zh.md)\n\nBody.\n',
  'docs/deploy/edge-routing.zh.md': '# 边缘路由（中文）\n\n> **语言：** [English](edge-routing.md) · 简体中文\n\n正文。\n',
  'docs/design/principles.md': '# Design principles (English)\n\n> **Language:** English · [简体中文](principles.zh.md)\n\nBody.\n',
  'docs/design/principles.zh.md': '# 设计原理（中文）\n\n> **语言：** [English](principles.md) · 简体中文\n\n正文。\n',
  'docs/ops/ci-release.md': '# CI and GHCR release (English)\n\n> **Language:** English · [简体中文](ci-release.zh.md)\n\nBody.\n',
  'docs/ops/ci-release.zh.md': '# CI 与 GHCR 发布（中文）\n\n> **语言：** [English](ci-release.md) · 简体中文\n\n正文。\n',
  // #1029：子目录里的语言对——夹具必须跟着白名单走，否则白名单加一条就把绿例拉成 missing-*。
  'docs/ops/ledger-brick-inspection.md':
    '# English\n\n> **Language:** English · [简体中文](ledger-brick-inspection.zh.md)\n\nBody.\n',
  'docs/ops/ledger-brick-inspection.zh.md':
    '# 中文\n\n> **语言：** [English](ledger-brick-inspection.md) · 简体中文\n\n正文。\n',
  // docs(261214-03)：docs/ops/db-idle-load.md 语言对——夹具跟着白名单走。
  'docs/ops/db-idle-load.md':
    '# English\n\n> **Language:** English · [简体中文](db-idle-load.zh.md)\n\nBody.\n',
  'docs/ops/db-idle-load.zh.md':
    '# 中文\n\n> **语言：** [English](db-idle-load.md) · 简体中文\n\n正文。\n',
  // docs(261214-03)：docs/ops/system-metrics.md 语言对——夹具跟着白名单走。
  'docs/ops/system-metrics.md':
    '# English\n\n> **Language:** English · [简体中文](system-metrics.zh.md)\n\nBody.\n',
  'docs/ops/system-metrics.zh.md':
    '# 中文\n\n> **语言：** [English](system-metrics.md) · 简体中文\n\n正文。\n',
  // T2-片E-1：docs/env.md 语言对——夹具跟着白名单走。
  'docs/env.md':
    '# English\n\n> **Language:** English · [简体中文](env.zh.md)\n\nBody.\n',
  'docs/env.zh.md':
    '# 中文\n\n> **语言：** [English](env.md) · 简体中文\n\n正文。\n',
  // T2-片F-1：docs/data/model.md 语言对——夹具跟着白名单走。
  'docs/data/model.md':
    '# English\n\n> **Language:** English · [简体中文](model.zh.md)\n\nBody.\n',
  'docs/data/model.zh.md':
    '# 中文\n\n> **语言：** [English](model.md) · 简体中文\n\n正文。\n',
  // T2-片G-1：docs/design/runner-integration.md 语言对——夹具跟着白名单走。
  'docs/design/runner-integration.md':
    '# English\n\n> **Language:** English · [简体中文](runner-integration.zh.md)\n\nBody.\n',
  'docs/design/runner-integration.zh.md':
    '# 中文\n\n> **语言：** [English](runner-integration.md) · 简体中文\n\n正文。\n',
  // 261212-03：docs/deploy/new-site-bringup.md 语言对——夹具跟着白名单走。
  'docs/deploy/new-site-bringup.md':
    '# English\n\n> **Language:** English · [简体中文](new-site-bringup.zh.md)\n\nBody.\n',
  'docs/deploy/new-site-bringup.zh.md':
    '# 中文\n\n> **语言：** [English](new-site-bringup.md) · 简体中文\n\n正文。\n',
  // docs(261212-06)：docs/design/fde-platform.md 语言对——夹具跟着白名单走。
  'docs/design/fde-platform.md':
    '# English\n\n> **Language:** English · [简体中文](fde-platform.zh.md)\n\nBody.\n',
  'docs/design/fde-platform.zh.md':
    '# 中文\n\n> **语言：** [English](fde-platform.md) · 简体中文\n\n正文。\n',
  // docs(261212-07)：docs/design/deploy-contract.md 语言对——夹具跟着白名单走。
  'docs/design/deploy-contract.md':
    '# English\n\n> **Language:** English · [简体中文](deploy-contract.zh.md)\n\nBody.\n',
  'docs/design/deploy-contract.zh.md':
    '# 中文\n\n> **语言：** [English](deploy-contract.md) · 简体中文\n\n正文。\n',
  // docs(261212-08)：docs/design/topology.md 语言对——夹具跟着白名单走。
  'docs/design/topology.md':
    '# English\n\n> **Language:** English · [简体中文](topology.zh.md)\n\nBody.\n',
  'docs/design/topology.zh.md':
    '# 中文\n\n> **语言：** [English](topology.md) · 简体中文\n\n正文。\n',
  // docs(261212-09)：docs/design/user-space.md 语言对——夹具跟着白名单走。
  'docs/design/user-space.md':
    '# English\n\n> **Language:** English · [简体中文](user-space.zh.md)\n\nBody.\n',
  'docs/design/user-space.zh.md':
    '# 中文\n\n> **语言：** [English](user-space.md) · 简体中文\n\n正文。\n',
  // docs(261212-10 L-1)：deploy/README.md 语言对——夹具跟着白名单走。
  'deploy/README.md':
    '# English\n\n> **Language:** English · [简体中文](README.zh.md)\n\nBody.\n',
  'deploy/README.zh.md':
    '# 中文\n\n> **语言：** [English](README.md) · 简体中文\n\n正文。\n',
  // docs(261212-10 L-1)：runner/README.md 语言对——夹具跟着白名单走。
  'runner/README.md':
    '# English\n\n> **Language:** English · [简体中文](README.zh.md)\n\nBody.\n',
  'runner/README.zh.md':
    '# 中文\n\n> **语言：** [English](README.md) · 简体中文\n\n正文。\n',
  // docs(261212-10 L-2)：portal/README.md 语言对——夹具跟着白名单走。
  'portal/README.md':
    '# English\n\n> **Language:** English · [简体中文](README.zh.md)\n\nBody.\n',
  'portal/README.zh.md':
    '# 中文\n\n> **语言：** [English](README.md) · 简体中文\n\n正文。\n',
  // docs(261212-10 L-2)：docs/assets/admin-console/README.md 语言对——夹具跟着白名单走。
  'docs/assets/admin-console/README.md':
    '# English\n\n> **Language:** English · [简体中文](README.zh.md)\n\nBody.\n',
  'docs/assets/admin-console/README.zh.md':
    '# 中文\n\n> **语言：** [English](README.md) · 简体中文\n\n正文。\n',
  // docs(261212-10 L-3a)：docs/design/event-platform/README.md 语言对——夹具跟着白名单走。
  'docs/design/event-platform/README.md':
    '# English\n\n> **Language:** English · [简体中文](README.zh.md)\n\nBody.\n',
  'docs/design/event-platform/README.zh.md':
    '# 中文\n\n> **语言：** [English](README.md) · 简体中文\n\n正文。\n',
  // docs(261212-10 L-4a)：deploy/migrations/README.md 语言对——夹具跟着白名单走。
  'deploy/migrations/README.md':
    '# English\n\n> **Language:** English · [简体中文](README.zh.md)\n\nBody.\n',
  'deploy/migrations/README.zh.md':
    '# 中文\n\n> **语言：** [English](README.md) · 简体中文\n\n正文。\n',
  // docs(261213-01 M-1)：docs/api/portal.md 语言对——夹具跟着白名单走。
  'docs/api/portal.md':
    '# English\n\n> **Language:** English · [简体中文](portal.zh.md)\n\nBody.\n',
  'docs/api/portal.zh.md':
    '# 中文\n\n> **语言：** [English](portal.md) · 简体中文\n\n正文。\n',
  // docs(261223-02)：docs/design/mcp-platform.md 语言对——夹具跟着白名单走。
  'docs/design/mcp-platform.md':
    '# English\n\n> **Language:** English · [简体中文](mcp-platform.zh.md)\n\nBody.\n',
  'docs/design/mcp-platform.zh.md':
    '# 中文\n\n> **语言：** [English](mcp-platform.md) · 简体中文\n\n正文。\n',
  // docs(261213-02)：docs/design/mcp-integration.md 语言对——夹具跟着白名单走。
  'docs/design/mcp-integration.md':
    '# English\n\n> **Language:** English · [简体中文](mcp-integration.zh.md)\n\nBody.\n',
  'docs/design/mcp-integration.zh.md':
    '# 中文\n\n> **语言：** [English](mcp-integration.md) · 简体中文\n\n正文。\n',
  // docs(261213-03)：docs/design/coach.md 语言对——夹具跟着白名单走。
  // docs(261213-04)：docs/design/event-platform/01-decision-and-feasibility.md 语言对——夹具跟着白名单走。
  'docs/design/event-platform/01-decision-and-feasibility.md':
    '# English\n\n> **Language:** English · [简体中文](01-decision-and-feasibility.zh.md)\n\nBody.\n',
  'docs/design/event-platform/01-decision-and-feasibility.zh.md':
    '# 中文\n\n> **语言：** [English](01-decision-and-feasibility.md) · 简体中文\n\n正文。\n',
  // docs(261213-04)：docs/design/event-platform/02-event-model-and-verdict.md 语言对——夹具跟着白名单走。
  'docs/design/event-platform/02-event-model-and-verdict.md':
    '# English\n\n> **Language:** English · [简体中文](02-event-model-and-verdict.zh.md)\n\nBody.\n',
  'docs/design/event-platform/02-event-model-and-verdict.zh.md':
    '# 中文\n\n> **语言：** [English](02-event-model-and-verdict.md) · 简体中文\n\n正文。\n',
  'docs/design/coach.md':
    '# English\n\n> **Language:** English · [简体中文](coach.zh.md)\n\nBody.\n',
  'docs/design/coach.zh.md':
    '# 中文\n\n> **语言：** [English](coach.md) · 简体中文\n\n正文。\n',
  // docs(261213-06)：docs/design/event-platform/04-scenarios.md 语言对——夹具跟着白名单走。
  'docs/design/event-platform/04-scenarios.md':
    '# English\n\n> **Language:** English · [简体中文](04-scenarios.zh.md)\n\nBody.\n',
  'docs/design/event-platform/04-scenarios.zh.md':
    '# 中文\n\n> **语言：** [English](04-scenarios.md) · 简体中文\n\n正文。\n',
  // docs(261213-06)：docs/design/event-platform/05-first-macros.md 语言对——夹具跟着白名单走。
  'docs/design/event-platform/05-first-macros.md':
    '# English\n\n> **Language:** English · [简体中文](05-first-macros.zh.md)\n\nBody.\n',
  'docs/design/event-platform/05-first-macros.zh.md':
    '# 中文\n\n> **语言：** [English](05-first-macros.md) · 简体中文\n\n正文。\n',
  // docs(261213-06)：docs/design/event-platform/06-execution-and-recovery.md 语言对——夹具跟着白名单走。
  'docs/design/event-platform/06-execution-and-recovery.md':
    '# English\n\n> **Language:** English · [简体中文](06-execution-and-recovery.zh.md)\n\nBody.\n',
  'docs/design/event-platform/06-execution-and-recovery.zh.md':
    '# 中文\n\n> **语言：** [English](06-execution-and-recovery.md) · 简体中文\n\n正文。\n',
  // docs(261213-06)：docs/design/event-platform/07-surfaces-and-panel.md 语言对——夹具跟着白名单走。
  'docs/design/event-platform/07-surfaces-and-panel.md':
    '# English\n\n> **Language:** English · [简体中文](07-surfaces-and-panel.zh.md)\n\nBody.\n',
  'docs/design/event-platform/07-surfaces-and-panel.zh.md':
    '# 中文\n\n> **语言：** [English](07-surfaces-and-panel.md) · 简体中文\n\n正文。\n',
  // docs(261213-06)：docs/design/event-platform/08-watch-and-review.md 语言对——夹具跟着白名单走。
  'docs/design/event-platform/08-watch-and-review.md':
    '# English\n\n> **Language:** English · [简体中文](08-watch-and-review.zh.md)\n\nBody.\n',
  'docs/design/event-platform/08-watch-and-review.zh.md':
    '# 中文\n\n> **语言：** [English](08-watch-and-review.md) · 简体中文\n\n正文。\n',
  // docs(261213-06)：docs/design/event-platform/09-observability.md 语言对——夹具跟着白名单走。
  'docs/design/event-platform/09-observability.md':
    '# English\n\n> **Language:** English · [简体中文](09-observability.zh.md)\n\nBody.\n',
  'docs/design/event-platform/09-observability.zh.md':
    '# 中文\n\n> **语言：** [English](09-observability.md) · 简体中文\n\n正文。\n',
  // docs(261213-06)：docs/design/event-platform/10-implementation-contract.md 语言对——夹具跟着白名单走。
  'docs/design/event-platform/10-implementation-contract.md':
    '# English\n\n> **Language:** English · [简体中文](10-implementation-contract.zh.md)\n\nBody.\n',
  'docs/design/event-platform/10-implementation-contract.zh.md':
    '# 中文\n\n> **语言：** [English](10-implementation-contract.md) · 简体中文\n\n正文。\n',
  // docs(261213-05)：docs/design/event-platform/03 语言对——夹具跟着白名单走。
  'docs/design/event-platform/03-macro-model-and-catalog.md':
    '# English\n\n> **Language:** English · [简体中文](03-macro-model-and-catalog.zh.md)\n\nBody.\n',
  'docs/design/event-platform/03-macro-model-and-catalog.zh.md':
    '# 中文\n\n> **语言：** [English](03-macro-model-and-catalog.md) · 简体中文\n\n正文。\n',
  // docs(261213-08)：docs/design/admin-audit.md 语言对——切换行与互指
  'docs/design/admin-audit.md':
        '# English\n\n> **Language:** English · [简体中文](admin-audit.zh.md)\n\nBody.\n',
  'docs/design/admin-audit.zh.md':
        '# 中文\n\n> **语言：** [English](admin-audit.md) · 简体中文\n\n正文。\n',
  // docs(261213-07)：docs/design/conversation-state.md 语言对——切换行与互指
  'docs/design/conversation-state.md':
        '# English\n\n> **Language:** English · [简体中文](conversation-state.zh.md)\n\nBody.\n',
  'docs/design/conversation-state.zh.md':
        '# 中文\n\n> **语言：** [English](conversation-state.md) · 简体中文\n\n正文。\n',
  // docs(261214-01)：docs/testing.md 语言对——夹具跟着白名单走。
  'docs/testing.md':
    '# English\n\n> **Language:** English · [简体中文](testing.zh.md)\n\nBody.\n',
  'docs/testing.zh.md':
    '# 中文\n\n> **语言：** [English](testing.md) · 简体中文\n\n正文。\n',
  // docs(261214-02)：docs/ops/transcript-ledger-inspection.md 语言对——夹具跟着白名单走。
  'docs/ops/transcript-ledger-inspection.md':
    '# English\n\n> **Language:** English · [简体中文](transcript-ledger-inspection.zh.md)\n\nBody.\n',
  'docs/ops/transcript-ledger-inspection.zh.md':
    '# 中文\n\n> **语言：** [English](transcript-ledger-inspection.md) · 简体中文\n\n正文。\n',
  // docs(261214-04)：docs/design/capability-market.md 语言对——夹具跟着白名单走。
  'docs/design/capability-market.md':
    '# English\n\n> **Language:** English · [简体中文](capability-market.zh.md)\n\nBody.\n',
  'docs/design/capability-market.zh.md':
    '# 中文\n\n> **语言：** [English](capability-market.md) · 简体中文\n\n正文。\n',
  // docs(261214-05)：docs/design/skill-authoring.md 语言对——夹具跟着白名单走。
  'docs/design/skill-authoring.md':
    '# English\n\n> **Language:** English · [简体中文](skill-authoring.zh.md)\n\nBody.\n',
  'docs/design/skill-authoring.zh.md':
    '# 中文\n\n> **语言：** [English](skill-authoring.md) · 简体中文\n\n正文。\n',
  // docs(261214-06)：docs/design/llm-gateway/new-api-api-analysis.md 语言对——夹具跟着白名单走。
  'docs/design/llm-gateway/new-api-api-analysis.md':
    '# English\n\n> **Language:** English · [简体中文](new-api-api-analysis.zh.md)\n\nBody.\n',
  'docs/design/llm-gateway/new-api-api-analysis.zh.md':
    '# 中文\n\n> **语言：** [English](new-api-api-analysis.md) · 简体中文\n\n正文。\n',
  // docs(261214-08)：docs/design/directory-as-project.md 语言对——夹具跟着白名单走。
  'docs/design/directory-as-project.md':
    '# English\n\n> **Language:** English · [简体中文](directory-as-project.zh.md)\n\nBody.\n',
  'docs/design/directory-as-project.zh.md':
    '# 中文\n\n> **语言：** [English](directory-as-project.md) · 简体中文\n\n正文。\n',
  // docs(261223-06)：docs/design/application-shelf.md 语言对——夹具跟着白名单走（补上此前漏同步的第 50 对）。
  'docs/design/application-shelf.md':
    '# English\n\n> **Language:** English · [简体中文](application-shelf.zh.md)\n\nBody.\n',
  'docs/design/application-shelf.zh.md':
    '# 中文\n\n> **语言：** [English](application-shelf.md) · 简体中文\n\n正文。\n',
  // docs(261214-08)：docs/design/llm-gateway/llm-gateway-selection.md 语言对——夹具跟着白名单走。
  'docs/design/llm-gateway/llm-gateway-selection.md':
    '# English\n\n> **Language:** English · [简体中文](llm-gateway-selection.zh.md)\n\nBody.\n',
  'docs/design/llm-gateway/llm-gateway-selection.zh.md':
    '# 中文\n\n> **语言：** [English](llm-gateway-selection.md) · 简体中文\n\n正文。\n',
  // docs(261214-12)：docs/design/skill-snapshot.md 语言对——夹具跟着白名单走。
  'docs/design/skill-snapshot.md':
    '# English\n\n> **Language:** English · [简体中文](skill-snapshot.zh.md)\n\nBody.\n',
  'docs/design/skill-snapshot.zh.md':
    '# 中文\n\n> **语言：** [English](skill-snapshot.md) · 简体中文\n\n正文。\n',
  // docs(261214-12)：docs/design/toolcall-args-truncation.md 语言对——夹具跟着白名单走。
  'docs/design/toolcall-args-truncation.md':
    '# English\n\n> **Language:** English · [简体中文](toolcall-args-truncation.zh.md)\n\nBody.\n',
  'docs/design/toolcall-args-truncation.zh.md':
    '# 中文\n\n> **语言：** [English](toolcall-args-truncation.md) · 简体中文\n\n正文。\n',
  'docs/guides/fde-user-environment.md':
    '# English\n\n> **Language:** English · [简体中文](fde-user-environment.zh.md)\n\nBody.\n',
  'docs/guides/fde-user-environment.zh.md':
    '# 中文\n\n> **语言：** [English](fde-user-environment.md) · 简体中文\n\n正文。\n',

};

/** @param {{ files?: Record<string, string> }} [spec] */
function makeFixture(spec = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'langpairs-gate-'));
  mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  copyFileSync(CLI, path.join(dir, 'scripts', 'check-doc-lang-pairs.mjs'));
  for (const [rel, body] of Object.entries(spec.files ?? GREEN_FILES)) {
    const abs = path.join(dir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  }
  return dir;
}

test('语言配对闸：真仓库最终树必须全绿（白名单两份都在、镜像都在）', () => {
  let out = '';
  try {
    out = runRepo();
  } catch (/** @type {any} */ e) {
    assert.fail(`闸门红：\n${e.stdout || ''}${e.stderr || ''}`);
  }
  assert.match(out, /VERDICT ok/);
  assert.match(out, new RegExp(`白名单 ${WHITELIST.length} 对`));
});

test('夹具绿例：两份都成对且互相点名', (t) => {
  const dir = makeFixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = runCapture(dir);
  assert.equal(r.rc, 0, `该绿却红：\n${r.out}`);
  assert.match(r.out, new RegExp(`VERDICT ok（白名单 ${WHITELIST.length} 对 / 成对且互相点名 ${WHITELIST.length} 对）`));
});

test('红例 1：中文镜像缺失必须点名 missing-zh', (t) => {
  const { 'README.zh.md': _drop, ...rest } = GREEN_FILES;
  const dir = makeFixture({ files: rest });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = runCapture(dir);
  assert.equal(r.rc, 1, `缺镜像却 exit 0：\n${r.out}`);
  assert.match(r.out, /^RED missing-zh: README\.zh\.md 不存在/m);
  assert.match(r.out, /VERDICT red（1 条）/);
});

test('红例 2：英文文件被改名（白名单里的名字没了）也判红——改名绕过不算', (t) => {
  const { 'docs/README.md': _drop, ...rest } = GREEN_FILES;
  const dir = makeFixture({ files: rest });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = runCapture(dir);
  assert.equal(r.rc, 1, `白名单里的英文文件没了却 exit 0：\n${r.out}`);
  assert.match(r.out, /^RED missing-en: docs\/README\.md 不存在/m);
});

test('红例 3：英文文件缺语言切换行（正文没有镜像 basename 字面）', (t) => {
  const dir = makeFixture({
    files: { ...GREEN_FILES, 'README.md': '# English\n\n> 顶部没有切换行。\n\nBody.\n' },
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = runCapture(dir);
  assert.equal(r.rc, 1, `切换行缺失却 exit 0：\n${r.out}`);
  assert.match(r.out, /^RED switch-en: README\.md 顶部区（第一个 ## 之前）没有「README\.zh\.md」字面/m);
});

test('红例 4：中文镜像缺语言切换行（正文没有英文文件名）', (t) => {
  const dir = makeFixture({
    files: { ...GREEN_FILES, 'docs/README.zh.md': '# 文档地图（中文）\n\n> 顶部没有切换行。\n\n正文。\n' },
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = runCapture(dir);
  assert.equal(r.rc, 1, `中文侧切换行缺失却 exit 0：\n${r.out}`);
  assert.match(r.out, /^RED switch-zh: docs\/README\.zh\.md 顶部区（第一个 ## 之前）没有「README\.md」字面/m);
});

test('红例 5：删掉顶部切换行、但正文仍然提到对方文件名 ⇒ 必须红（#1032 评审：全文 includes 不承重）', (t) => {
  const dir = makeFixture({
    files: {
      ...GREEN_FILES,
      // 顶部区（第一个 ## 之前）已经没有 README.zh.md，但目录表那一行仍然列它。
      'README.md': '# English\n\n> 顶部没有切换行了。\n\n## Layout\n\n| `README.zh.md` | the Chinese mirror |\n',
    },
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = runCapture(dir);
  assert.equal(r.rc, 1, `顶部切换行被删却仍 exit 0：\n${r.out}`);
  assert.match(r.out, /^RED switch-en: README\.md 顶部区（第一个 ## 之前）没有「README\.zh\.md」字面/m);
});

test('红例 6：切换行存在但被挤到正文（第一个 ## 之后）⇒ 同样红', (t) => {
  const dir = makeFixture({
    files: {
      ...GREEN_FILES,
      'docs/README.zh.md': '# 文档地图（中文）\n\n## 一、现有文档\n\n> **语言：** [English](README.md) · 简体中文\n',
    },
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = runCapture(dir);
  assert.equal(r.rc, 1, `切换行不在顶部区却仍算通过：\n${r.out}`);
  assert.match(r.out, /^RED switch-zh: docs\/README\.zh\.md 顶部区/m);
});
