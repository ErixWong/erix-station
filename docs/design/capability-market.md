# Capability market (skill market) contract — P0

> **Language:** English · [简体中文](capability-market.zh.md)

> Positioning: **the platform materializes a "skill package" into a per-FDE-authorized read-only snapshot (`platform/skills` → in the container `/run/erix/skills`, ro),
> and turns "how the model knows this thing exists" into a deterministic host-side injection**. The admin console owns publish/retire; the workbench owns browse/install/enable.
> ⚠ **Since #946 the landing point has changed**: skills are no longer laid down in `~/.erix/skills/`, but in a platform-held content-hash snapshot (the old directory keeps read compatibility only,
> and the loader no longer sees it) — for snapshots / pointers / rollback see `skill-snapshot-2026-11-29.md`.
> ⚠ **The MCP consumer has shipped** (#946 phases 2a–3d, `2026-11-30`): `kind='mcp'` is no longer 409; in-run stdio / remote
> HTTP / **platform-side shared hub (form ③)** — all three can be installed and run; the protocol contract, the platform credential file, the authorization criteria, and the metric definitions are in
> [`mcp-integration.md`](mcp-integration.md), in its opening "current status" (「现状」) section. This page covers only the "package" concept and the general market contract.
>
> Look at the three mechanism layers separately (design discussion 2026-11-16):
> - **L1 landing plane**: package directory + scripts + dependencies ⇒ written once by the platform, owner `erix`(1000):1000
> - **L2 tool plane**: `buildSkillTools` lays every skill's `tools[]` in full into the model schema (**sent every turn**)
> - **L3 context plane**: today there is only the tool `description`; this design adds a host-injected "platform skills" (「平台技能」) section

## 1. Three hard constraints (read first)

1. **The platform does not execute skill code**. portal **never** `import()`s a skill module for validation — that would put untrusted code into the
   portal process. Validation is static only (file names / sizes / source regexes / manifest declarations); **the real runtime validation is done by the loader inside the FDE**
   (the loader's `errors` only cause that skill to be skipped, they do not kill the run).
2. **The platform adds no new dependencies**. Package transfer uses a **JSON bundle** (`{files:[{path, content_base64}]}`), not zip:
   Node has no built-in decompression, and pulling in `adm-zip`/`yauzl` for P0 is not worth it; zip support belongs to P1.
3. **Any materialized file newly added under `~/.erix` must first be pinned into a secret-scan test case** (`docs/design/user-space.md` §4.1.2).
   ⇒ adding `~/.erix/capabilities.json` must, at the same time, add a "no secrets" case to `portal/test/materializer.test.js`.

## 2. Data model (migration `deploy/migrations/0039-capability-market.sql`)

Following this repo's status quo: **uuid primary key** (not the global §3.4 string ID — this repo's DDL is all uuid, following the repo's fact),
snake_case, `timestamptz`.

```sql
CREATE TABLE capability_items (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind              text NOT NULL DEFAULT 'skill' CHECK (kind IN ('skill','mcp')),
  slug              text NOT NULL UNIQUE,           -- directory name = slug (unique, ^[a-z0-9][a-z0-9-]{0,63}$)
  name              text NOT NULL,
  summary           text NOT NULL,                  -- one sentence (list card)
  when_to_use       text NOT NULL,                  -- "when to use" — the L3 routing signal, required
  description_md    text NOT NULL DEFAULT '',       -- detail-page body (may be empty)
  version           text NOT NULL,
  author            text,
  tags              text[] NOT NULL DEFAULT '{}',
  license           text,
  state             text NOT NULL DEFAULT 'draft' CHECK (state IN ('draft','published','retired')),
  manifest          jsonb NOT NULL,                 -- {skill_id, entrypoint, tools:[{name,description}], files:[{path,bytes}]}
  security_score    int  NOT NULL DEFAULT 100,
  security_warnings jsonb NOT NULL DEFAULT '[]',    -- [{code, path, line, note}]
  created_by        uuid REFERENCES users (id),
  published_at      timestamptz,
  retired_at        timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

-- package content: stored by (item, version), **immutable** (a revision = a new row + items.version advanced forward)
CREATE TABLE capability_files (
  item_id  uuid NOT NULL REFERENCES capability_items (id) ON DELETE CASCADE,
  version  text NOT NULL,
  path     text NOT NULL,        -- relative path, validated (no absolute path / no .. / no symlink)
  content  bytea NOT NULL,
  bytes    int  NOT NULL,
  PRIMARY KEY (item_id, version, path)
);

CREATE TABLE fde_capability_installs (
  fde_id       uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  item_id      uuid NOT NULL REFERENCES capability_items (id) ON DELETE CASCADE,
  version      text NOT NULL,
  enabled      boolean NOT NULL DEFAULT true,
  installed_at timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (fde_id, item_id)
);
```

## 3. Package specification and publish validation (`portal/src/market.js#validateBundle`)

- **Layout**: the root must have `skill.mjs`; optional `SKILL.md` (the detail body, readFile by the model on demand), `scripts/*`,
  `references/*`, `assets/*`; **forbidden** is any entrypoint declaration other than `skill.mjs` in a subdirectory.
- **Path safety**: every path must be relative, must not contain `..`, must not start with `/`, must not contain `\`, length ≤ 200;
  file count ≤ 50; total bytes ≤ 2 MiB; single file ≤ 512 KiB.
- **Static validation** (all return 400 `validation_failed` + `details.field`):
  - `slug` matches `^[a-z0-9][a-z0-9-]{0,63}$`;
  - `skill.id` can be statically extracted from the source (`/id:\s*['"]([^'"]+)['"]/`) and **equals slug** (otherwise the enable/disable switch cannot match by id);
  - `tools[]` count 1..12, each `name` unique and matching `^[a-z][a-z0-9_]{1,63}$`, `description` length ≥ 20;
  - `when_to_use` length 8..500.
- **Static scan (advisory, not a boundary)**: each hit on the following patterns records one warning, `security_score = max(0, 100 - 10×n)`:
  `child_process` / `eval(` / `new Function` / `process.env` / `fetch(` / `https.request` /
  `rmSync|rm(` / `chmod`. **The scan result is used only for hints and ordering, not as an install gate**.
- **Script self-location**: the convention is "in-package scripts always locate via `import.meta.url`" (the loader does not chdir, does not pass a directory;
  [measured] the `cwd: process.cwd()` at `runner/skills/github/skill.mjs:121` = the project directory). The publish page spells this out explicitly.

## 4. Install / uninstall / enable-disable (`portal/src/market.js`)

- **Install directory**: `<userSpaceRoot>/<fde>/home/.erix/skills/<slug>/`, owner `1000:1000`,
  directories `0755`, files `0644` (the worker runs as uid 1002 / gid 1000, must be group-readable).
- **Idempotent**: same version already installed ⇒ 200 with no side effects; a different version ⇒ clear that directory then rewrite (**delete only the slug directory, never recursively delete
  `.erix/skills`**); write `<slug>.tmp-<rand>` first, then `rename` for an atomic replace.
- **Uninstall**: delete the directory + delete the installs row; returns 200 even if the directory does not exist (idempotent).
- **Enable/disable**: only change `installs.enabled`, **do not delete files** (re-enable is zero download).
- **Budget gate** (policy, not an ops parameter, no env knob): a single FDE's **enabled** skills ≤ 12 (`MAX_ENABLED_SKILLS`),
  exceeding it is 409 `capability_budget_exceeded`. Reason: each tool schema ≈ 200 token/turn ([measured] `github_fetch` 730 B),
  skills lay the schema statically, so installing too many is paid every turn.
- **Skills land in the platform read-only snapshot, no longer bundled in the image** (#946): the image no longer `COPY skills` (no `/opt/erix/skills`);
  market install/uninstall only rebuilds `<root>/snapshots/<hash>` and atomically switches `active.json` (the old `~/.erix/skills` write side keeps read compatibility only,
  and the loader no longer reads it because the worker passes `skillsDir`). Enable/disable does not delete files (only changes `enabled`, relying on `excludeSkillIds` to block assembly).
- **Drift**: the platform does not reconcile (`skills/` is FDE self-managed content, `user-space.md:553`). If the user manually edits/deletes files,
  the DB still records the 「已装」 state ("installed"); the page offers a 「重新安装」 ("reinstall") button. **No new reconciler is added**.

## 5. Materialization contract: `~/.erix/capabilities.json` (the source of truth for L3)

materializer adds one entry in `buildFilePlan` (root:root 0644, listed alongside `config.json`/`ports.json`):

```json
{
  "version": 1,
  "skills": [
    {
      "id": "pdf-tools",
      "name": "PDF 工具",
      "summary": "抽取 PDF 文本与表格",
      "when_to_use": "读、转、检查 PDF 时",
      "enabled": true,
      "tools": ["pdf_extract"],
      "readme": "/run/erix/skills/<active>/pdf-tools/SKILL.md"
    }
  ]
}
```

- Source = `capability_items` ⨝ `fde_capability_installs` (`state='published'`, ascending by `slug`).
- **Rendering must be byte-deterministic** (the system prompt is a stable prefix of the prompt cache): no timestamps/runId/random values;
  no install ⇒ `{"version":1,"skills":[]}` (**an empty array, not an empty file**; the shape is constant).
- Secret-scan test case: add one to `materializer.test.js` ("capabilities.json contains no token/secret shapes").
- `materialize()`'s inputs gain `capabilities` (filled by the loop by querying the DB per fde); a failed query ⇒ use the previous value or an empty array +
  `warn`; **never let reconciliation stop because a market table query errors out**.

## 6. runner wiring

1. **`excludeSkillIds`** (already exists upstream, `erix-agent/src/skills/loader.js:292`, not wired on this site):
   read `~/.erix/capabilities.json` and pass in the `id` of those with `enabled=false`. The user's own skills (not in the file) are unaffected.
2. **Capability index section** (new `runner/lib/capability-index.js`, following the four rules of `runner/lib/agents-md.js`:
   only from source / byte-deterministic / degrade on failure / upper bound):
   - Rendering: `## 平台技能（能力市场）` + one line per entry
     `- <id>（<name>）— <summary>；何时用：<when_to_use>；工具：a,b；说明：<readme>（需要时 readFile）`
   - Upper bound 4 KiB, truncate on overflow and write 「（还有 N 项未列出）」 ("N more items are not listed"); **ordering fixed by id**.
   - Empty / unreadable / bad JSON ⇒ return an empty string (the system prompt is byte-identical to the status quo) + one `MSG.LOG` warn.
3. **System prompt fix**: the current sentence 「**工具面只有这些**：文件工具… shell… note_*」 ("the tool surface is only these": file tools… shell… note_*) is false once skills are installed.
   Change it to 「工具面 = 文件/shell/note_* + 本提示词末尾「平台技能」段列出的技能工具」 (the tool surface = file/shell/note_* + the skill tools listed in the "platform skills" section at the end of this prompt), and also sync
   the anti-drift assertion in `runner/test/system-prompt.test.js`.
4. **Review runs continue to get no skills** (#537); delegation sub-runs continue to exclude skills.

## 7. API contract (`docs/api/portal.md` adds §4.17)

Admin plane (`/api/admin/market/*`, admin-console entry only):

| Method | Path | Description |
|---|---|---|
| GET | `/api/admin/market/items?state=` | list (includes draft/retired), with an `installs` count |
| POST | `/api/admin/market/items` | publish a new entry: `{slug,name,summary,when_to_use,version,author?,tags?,license?,description_md?,bundle}` |
| PUT | `/api/admin/market/items/:id` | edit metadata / publish a new version (`bundle` optional) |
| POST | `/api/admin/market/items/:id/publish` / `/retire` | state transition |
| GET | `/api/admin/market/items/:id` | detail (includes the file listing and scan results, **does not return the package content**) |

User plane (`/api/market/*`, user entry):

| Method | Path | Description |
|---|---|---|
| GET | `/api/market/items` | returns only `published`; each carries `installed`/`enabled`/`version` |
| GET | `/api/market/items/:slug` | detail (includes the `SKILL.md` body) |
| POST | `/api/market/items/:slug/install` | install (`{enabled?:true}`) |
| POST | `/api/market/items/:slug/uninstall` | uninstall |
| POST | `/api/market/items/:slug/enabled` | `{enabled:boolean}` |

Error codes: `validation_failed` / `capability_not_found`(404) / `capability_not_published`(409) /
`capability_budget_exceeded`(409) / `capability_kind_unsupported`(409, P0's `kind='mcp'`) /
`capability_install_failed`(500, disk-write failed, with `details.reason`).

## 8. UI

- **管理台**：新 tab `admin-market`（`AdminMarketView.vue`）：条目表（state/slug/版本/安装数/安全分）+
  发布/编辑 modal（元数据 + 多文件选择，浏览器侧打包成 bundle）+ 发布/下线按钮 + 扫描结果展示。
- **工作台**：新路由 `#/market`（`MarketView.vue`）+ 顶栏入口「市场」。卡片列表（name/summary/tags/
  工具数/安全分/已装态）+ 详情抽屉（when_to_use、SKILL.md 正文、工具清单）+ 安装/卸载/启停按钮。
- **i18n**：`zh`/`en` 两份同时加（`src/i18n/locales/*`），`localeParity.spec.ts` 会拦漏翻。
- 文案口径：红/黄/绿不引入；「已安装但未启用」用中性灰字，不用告警色。

## 9. 不做清单（P0 明确不做，别再顺手加）

- ~~**MCP 消费者**：runner 侧 MCP 客户端 / 单 `mcp` 网关工具 / `~/.erix/mcp.json` 生成~~ ⇒ **已交付**
  （#946 阶段 2a–3d，见 [`mcp-integration.md`](mcp-integration.md)）。留在这里只作历史：P0 当时只留 `kind`
  列、`kind='mcp'` 一律 409。
- zip/tar 上传、git URL 源、npm 源。
- 版本回滚 UI（DB 已按版本存，但页面只给「重装当前版本」）。
- 子进程隔离（技能仍是 in-process dynamic import，ADR-008）。
- 按 FDE 的可见性/分配（全员可见）。
- 任何对平台技能快照的手工对账（快照由市场装卸时按全量技能集重建，非增量 reconciler）。
- 工具预算的**自动**缩容（只做安装期拒绝，不做事后裁剪）。

## 10. 验收判据（P0 完成 = 全部成立）

单测：
- `portal/test/market.test.js`：bundle 校验 9 条负例（zip-slip/绝对路径/超大/无 skill.mjs/id≠slug/
  tools 超限/description 过短/空 bundle/非 utf8）、安装幂等、卸载幂等、预算闸、`kind='mcp'` 拒绝、
  扫描打分、卸载只删 slug 目录。
- `portal/test/materializer.test.js`：`capabilities.json` 形状 + 逐字节确定 + 秘密扫描。
- `runner/test/capability-index.test.js`：渲染逐字节确定 / 空输入空串 / 超限截断 / 坏 JSON 降级。
- `runner/test/skills-channel.test.js`：新增「`excludeSkillIds` 接线后禁用技能工具不在面」用例。
- 前端：`AdminMarketView.spec.ts` / `MarketView.spec.ts`（**不用 `w.emitted()`**，断言 DOM 与请求桩）。

真机 e2e（主 agent 亲自跑）：
1. admin 发布一个探针技能（`echo_probe` 工具返回固定 marker）→ 状态 published；
2. `alice` 在 `#/market` 安装并启用 → 宿主 `users/alice/home/.erix/skills/<slug>/skill.mjs` 存在且属主 1000:1000；
3. 工作台新建会话，让它「调用 echo_probe」→ transcript 里出现工具调用 + marker 回显（证明 L1+L2+L3）；
4. 页面上禁用 → 新 run 里该工具不可用（模型报 Unknown tool 或工具面不含它）；
5. 卸载 → 目录消失，DB 行消失。
