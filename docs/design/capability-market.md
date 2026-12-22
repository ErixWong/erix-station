# Capability market (skill market) contract — P0

> **Language:** English · [简体中文](capability-market.zh.md)

> Positioning: **the platform materializes a "skill package" into a per-FDE-authorized read-only snapshot (`platform/skills` → in the container `/run/erix/skills`, ro),
> and turns "how the model knows this thing exists" into a deterministic host-side injection**. The admin console owns publish/retire; the workbench owns browse/install/enable.
> ⚠ **Since #946 the landing point has changed**: skills are no longer laid down in `~/.erix/skills/`, but in a platform-held content-hash snapshot (the old directory keeps read compatibility only,
> and the loader no longer sees it) — for snapshots / pointers / rollback see `skill-snapshot.md`.
> ⚠ **The legacy MCP consumer has been retired** (issue #1237 slice 5, migration `0065-retire-legacy-mcp.sql`): `kind='mcp'` entries,
> the in-run stdio / remote HTTP transports and the platform-side shared hub (form ③) are gone, and `kind:'mcp'` is `409 capability_kind_unsupported`
> again. The old contract [`mcp-integration.md`](mcp-integration.md) is kept as a superseded historical record only; MCP now lives in the
> platform — [`mcp-platform.md`](mcp-platform.md) (admin surface portal.md §4.26, internal endpoints §4.18-3).
> This page covers only the "package" concept and the general market contract.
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

- **Admin console**: new tab `admin-market` (`AdminMarketView.vue`): entry table (state/slug/version/install-count/security-score) +
  publish/edit modal (metadata + multi-file selection, packaged into a bundle on the browser side) + publish/retire button + scan-result display.
- **Workbench**: new route `#/market` (`MarketView.vue`) + top-bar entry 「市场」 ("Market"). Card list (name/summary/tags/
  tool-count/security-score/installed-state) + detail drawer (when_to_use, SKILL.md body, tool listing) + install/uninstall/enable-disable buttons.
- **i18n**: add both the `zh`/`en` copies at once (`src/i18n/locales/*`); `localeParity.spec.ts` blocks missed translations.
- Wording policy: red/yellow/green are not introduced; the 「已安装但未启用」 ("installed but not enabled") state uses neutral gray text, not a warning color.

## 9. Explicitly not done (P0 will not do these — don't add them back on the side)

- ~~**MCP consumer**: runner-side MCP client / a single `mcp` gateway tool / generating `~/.erix/mcp.json`~~ ⇒ **shipped**
  (#946 phases 2a–3d, see [`mcp-integration.md`](mcp-integration.md)). Kept here only as history: P0 at the time kept only the `kind`
  column, and `kind='mcp'` was always 409.
- zip/tar upload, git URL source, npm source.
- Version-rollback UI (the DB already stores by version, but the page only offers "reinstall the current version").
- Subprocess isolation (skills are still in-process dynamic import, ADR-008).
- Per-FDE visibility/assignment (visible to everyone).
- Any manual reconciliation of the platform skill snapshot (the snapshot is rebuilt from the full skill set on market install/uninstall, not an incremental reconciler).
- **Automatic** shrinkage of the tool budget (only install-time rejection, no after-the-fact trimming).

## 10. Acceptance criteria (P0 done = all of these hold)

Unit tests:
- `portal/test/market.test.js`: 9 bundle-validation negative cases (zip-slip/absolute path/oversize/no skill.mjs/id≠slug/
  tools over limit/description too short/empty bundle/not utf8), install idempotency, uninstall idempotency, budget gate, rejecting `kind='mcp'`,
  scan scoring, uninstall deletes only the slug directory.
- `portal/test/materializer.test.js`: `capabilities.json` shape + byte-determinism + secret scan.
- `runner/test/capability-index.test.js`: rendering byte-deterministic / empty input empty string / over-limit truncation / bad-JSON degradation.
- `runner/test/skills-channel.test.js`: add a case "after `excludeSkillIds` is wired, a disabled skill's tool is not in the surface".
- Frontend: `AdminMarketView.spec.ts` / `MarketView.spec.ts` (**do not use `w.emitted()`**; assert the DOM and request stubs).

Real-machine e2e (the main agent runs it personally):
1. admin publishes a probe skill (the `echo_probe` tool returns a fixed marker) → state published;
2. `alice` installs and enables it at `#/market` → the host `users/alice/home/.erix/skills/<slug>/skill.mjs` exists and is owned by 1000:1000;
3. create a new session in the workbench and have it "call echo_probe" → the transcript shows the tool call + the marker echoed (proving L1+L2+L3);
4. disable it on the page → in a new run the tool is unavailable (the model reports Unknown tool or the tool surface does not include it);
5. uninstall → the directory is gone, the DB row is gone.
