# Testing & Acceptance Contract (testing.md)

> Status: **contract baseline (closes the D5 gap that blocks P1 delivery)** · **Language:** English · [简体中文](testing.zh.md)
> Basis: global conventions [`~/projects/AGENTS.md`](../../../projects/AGENTS.md) §2.2/§2.3/§3.2 (referred to below as "global §x"), [`fde-platform.md`](design/fde-platform.md) (master spec, "spec §x"), [`topology.md`](design/topology.md) (single source of truth for the H-B topology, "topology §x"), [`user-space.md`](design/user-space.md) (user-space materialization contract, "user-space §x"), [`deploy-contract.md`](design/deploy-contract.md) (P1 deployment contract, "deploy §x"), [`runner-integration.md`](design/runner-integration.md) (in-container process model, "runner §x"), [`portal.md`](api/portal.md) (portal API contract, "portal §x"), [`schema.sql`](data/schema.sql) + [`model.md`](data/model.md) (data model, "schema.sql §x" / "model §x"), [`env.md`](env.md) (deployment parameters, "env §x").
>
> **This document defines only the contract for "what to test, how to test, what counts as passing" and the executable acceptance plan; it does not write implementation code.** Every command is executable on the local machine (Node 22/24, `~/.dotnet`, python venv, direct docker access — the local docker-group quirk is in the cold layer — and psql via the `postgres:16` image); there are no pseudo-commands. For any security-regression case that involves "target-environment facts", this document separates two tiers, "runnable in local development" vs. "must run on a real target-environment machine", to avoid false passes.
>
> Global convention (global §3.2): **syntax/compile floor → unit tests green → browser verification (Playwright screenshot → vision reads the image)**. There is no real browser on the local machine, so browser verification uses Playwright MCP (global §2.2) + vision MCP (global §2.3).

---

## 0. Three invariants (acceptance red lines, read first)

The final acceptance verdict is whether the three invariants in the repo [`README.md`](../README.md) hold. Any test that verifies only implementation details without guarding these three does not count as passing:

1. **The container is the trust boundary**: an FDE container publishes no port, does not mount `docker.sock`, and holds no platform secret.
2. **Ingress is the only path**: any route reachable "without going through Traefik" is a bug.
3. **The DB is the source of truth for state**: containers are cattle and must be recoverable from DB + volumes after rebuild.

Every must-test item (§3) is tagged with which invariant it guards.

---

## 1. Test layers and command table

### 1.1 Layer overview

| Layer | Goal | Runtime | Command (executable locally) | Expected duration | Verdict criteria |
|---|---|---|---|---|---|
| **Syntax/compile floor** | check on every change, zero dependencies | host Node 22/24 | `node --check <file>` (JS); `~/.dotnet/dotnet build` (.NET — the current project has no .NET code, placeholder only) | <1s/file | exit code 0, no output |
| **Unit tests** | pure logic: seq allocation, idempotency keys, hostname grammar, revision CAS, manifest validation, exposure-matrix verdict | host, `node --test` | `npm test` (repo AGENTS.md §4); tests needing `await using` add Node 24: `PATH=~/.local/node24/bin:$PATH npm test` | seconds | all green (exit code 0), 0 failed |
| **Hygiene gate (temp dirs)** | this run's tests must not leave new fixture residue under `/tmp` | host Node | `npm run check:tmp-hygiene` (before running tests, first `node scripts/check-tmp-hygiene.mjs snapshot`) | seconds | exit code 0 = 0 new additions this run; 1 = new residue (the message names the prefix) or no baseline; 2 = the prefix list is empty (the gate is blind) |
| **Integration tests** | real Postgres + temporary docker networks + fake FDE containers, verify DB constraints / routing / materialization / leases | host + a temporary `postgres:16` container | the §2.2 temporary-stack commands | minutes | each assertion has an explicit exit code / output match |
| **End-to-end (e2e)** | complete "login → create project → converse → tool card → stop" on a real machine | local docker compose platform stack + Playwright MCP | the §1.4 P1 acceptance checklist + the §3.7 browser flow | tens of minutes | screenshot + vision reads the image to confirm + key assertions pass |
| **Security regression** | network isolation / authentication / credential red lines, **must be on a real machine** | target environment (some can run in the local dev environment, see §3.1) | the §3.1/§3.2 commands | minutes | item-by-item against the topology §6.1 acceptance matrix |

> **Current repository state (precondition, B8)**: `portal/`, `runner/`, `deploy/` have landed (including `package.json`). The code-class commands in §1 (`npm test`, `node --check <file>`) are runnable now; the commands in this document evolve with the implementation, so **rely on the current repository state**.
> The unit-test count drifts with development, **do not treat it as an acceptance basis** — look only at the exit code and the failed count. 2026-10-08 snapshot: root `npm test` **731 items / 730 passed / 1 skipped**, `runner/` **126 all green**, `portal/frontend/` **302 all green** (+ `vue-tsc`).

### 1.2 Layered commands and verdicts

#### 1.2.1 Syntax/compile floor

```bash
# Every changed JS file (the variables are placeholders; swap in the real paths after implementation lands)
PORTAL_JS="portal/src/foo.js"   # ⚠️ template placeholder: the file does not exist yet, replace it with a real changed file after it lands
RUNNER_JS="runner/src/bar.js"   # same as above
node --check "$PORTAL_JS"
node --check "$RUNNER_JS"
# Expectation: exit code 0, no stderr/stdout
```

Verdict criteria: `node --check` on a zero-dependency Node ESM file performs syntax validation only; any syntax error → fix immediately, do not proceed to the next step (the global §3.2 floor).

#### 1.2.2 Unit tests

```bash
cd /home/devuser/projects/erix-station
# ✅ precondition already satisfied: portal/ and package.json have landed (see the §1.1 note for counts, rely on the actual output)
npm test                                    # Node 22 by default
PATH=~/.local/node24/bin:$PATH npm test     # if the tests use await using (Node 24)
```

Verdict criteria: `node --test` all green. Unit tests test **pure logic** only, and are forbidden from touching real docker/DB/host paths (the §2.1 isolation rules).

> **The frontend gate is also just one command** (the #862 rework): `npm run check:frontend` (root = `typecheck` → `vitest` → a `vite build --manifest` → the first-load gzip budget gate `check:frontend-budget`; the npm steps already do `env -u NODE_ENV`). Since #1269 it also builds once (with a manifest) and sums the `WorkbenchView` static-import closure's gzip against a fixed budget — **over budget exits non-zero, near budget prints a WARN** (verdict is the exit code, same rule as below).
> **The verdict is the exit code only, do not grep the summary line**: [measured] when "all cases green + one **uncaught exception**" occurs, vitest still prints `Test Files 101 passed / Tests 2154 passed`,
> but **rc=1** — this is exactly how #862 slipped through (`scrollIntoView` does not exist in jsdom, thrown in an event callback outside any test ⇒ not a single case fails, only the exit code knows).
> Another false cause: **`NODE_ENV=production` makes `emitted()` always empty** ⇒ false red, so downstream scripts strip it themselves (when a human runs it by hand, also use `env -u NODE_ENV`).

> **The syntax leg that runs together with `npm test`**: `npm test` chains `node scripts/check-integration-syntax.mjs` (run alone: `npm run check:integration-syntax`). The live-stack e2e scripts are "scripts nested in scripts" (code that runs inside the browser is written as a `String.raw` template and then sent into the container); a single stray backtick inside the template closes the outer template early — yet **the outer `node --check` is still legal** (#804 [measured]: unit tests and `npm test` all green, only actually running the browser leg explodes), so both the outer layer and the embedded fragment are checked; if a file contains the `String.raw` marker but **0 segments** are extracted, or the whole-repo total segment count is 0 ⇒ **immediately red** (after the marker is renamed/quotes are swapped, no one checks the inner script anymore; "0 segments also count as all-passed" is false green). The boundary is spelled out: what is extracted is the **uninterpolated** template source (`${…}` is literal text to this leg; to pass values into the inner layer use `cfg`), and the inner script itself **must not write backticks**; whether the semantics are correct still can only be proven by actually running the browser leg once (§1.2.3). **Bilingual coverage of server-side copy does not design a counting gate** (#803 has been through this once, see the verdict at `docs/design/principles.md` §3): track progress in the #803 ledger; the flipped-over part is pinned by unit tests (registry `label↔labelEn` parity = `RS-64`; the default Chinese unchanged verbatim = `RS-66`/`RS-67`; HTTP-level error copy = `RS-API-13`), and the un-flipped part still emits Chinese, which is not a fault.

> **Temp-directory hygiene gate (#875, not in the `npm test` main chain)**: `npm run check:tmp-hygiene` — first `node scripts/check-tmp-hygiene.mjs snapshot` to write the current `/tmp` manifest to disk, run the tests, then `check`; it counts only **this run's new additions** (existing inventory is not charged), **only reports, never deletes**, and the prefix list is read live from the source of `portal runner test scripts` (hard-writing prefixes into the gate = false green). **The verdict is the exit code only**: 0 = 0 new additions this run, 1 = new residue (naming which prefix accumulated how many) or no baseline to compare against (must not pretend it is 0), **2 = the live-read list is empty** (the scan surface changed = the gate itself is blind, not clean). Unit test: `portal/test/tmp-hygiene.test.js`.
> **`check` is "the increment relative to the baseline", not the inventory (#880)**: the same command [measured] an increment of **604** / an inventory of **264,163**, three orders of magnitude apart.
> So the incremental output carries the baseline age (`基线写入于 …（距今 n 分钟）`, i.e. "baseline written at … (n minutes ago)"), and to get the **inventory** use `node scripts/check-tmp-hygiene.mjs check --all`
> (read-only, does not delete; it counts `/tmp` directly by the live-read prefixes, including the baseline's inventory). **Do not mistake the increment for the total ledger** — cells ⑧⑨ of `portal/test/tmp-hygiene.test.js` pin these two facts.

> **Pure-verdict integration gate (#938 round four, not in the `npm test` main chain)**: `npm run test:integration:pure`
> —— `node --test` runs the **unnamed legs** of 7 live-stack e2e scripts directly. **Its only purpose: catch stale assertions hidden inside integration scripts**
> —— the root `npm test` (`node --test` only scans `test/` + syntax checks, `package.json:11`) **does not cover** `portal/integration/*.mjs`,
> so a stale pin inside an integration script that contradicts the shared verdict can hide for a whole round under the green of "root `npm test` RC=0" (#938 round four caught exactly one such case:
> `admin-locale` pins `net::ERR_CONNECTION_REFUSED ⇒ false`, contradicting the three-round classifier). The verdict is the exit code only, requires RC=0.
>
> **It is not a read-only gate — even unnamed, it still touches the live stack**: four call `await gather()` at module load (`seat-content-e2e.mjs:302`,
> `llm-usage-e2e.mjs:369`, `user-usage-e2e.mjs:345`, `version-surface-e2e.mjs:276`); `version-surface-e2e.mjs:193`
> unconditionally does `GET /api/health`; the **unauthenticated H0 GET** of `admin-nav-cols-e2e.mjs:819-832`, `llm-usage-e2e.mjs:395-405`, `user-usage-e2e.mjs:371-383`
> is executed as well — of these, the llm/user two scripts retry the H0 up to 3 times with a 20s per-attempt timeout (`llm-usage-e2e.mjs:147-169`,
> `user-usage-e2e.mjs:167-188`), so when the coordinate is a **black hole** (not an immediate refusal) it may hit the test timeout and make RC≠0.
>
> **Why feed empty credential files**: the command points both `ADMIN_PASSWORD_FILE` and `E2E_FDE_PASSWORD_FILE` (the two names the seven scripts actually honor)
> to an **existing empty file** inside the repo, `portal/integration/testdata/no-creds`. When env is set, `credFiles()` **uses only that env entry and does not fall back**
> to the default candidate list (`user-usage-e2e.mjs:89-92`), and `readCred()`/`readPassword()` read empty content as `null` (`:230-234`,
> `llm-usage-e2e.mjs:211-218`, `version-surface-e2e.mjs:163-168`) ⇒ legs that depend on login skip per `probe.reasons`.
> **There are only two write operations** (both change quota): `llm-usage-e2e.mjs:476` (H2) and `user-usage-e2e.mjs:535` (H5) — [measured] both are `# SKIP` in the new gate.
> The other write entry points do not execute: `admin-locale`'s `PATCH` and `psql UPDATE` (`:878` ⇒ `:197`) are inside the UI leg and, when unnamed, exit early at
> `:668-671` ⇒ they skip. **Do not be fooled by the log**: the two lines in the output
> `清理没成功（不影响判据）：docker exec psql: could not connect to server` ("cleanup failed (does not affect the verdict): docker exec psql: could not connect to server") **are not** a real DB connection, they are the fake `runPsql`
> injected by the two pure-verdict cases at `:925`/`:931` (`boom` throws exactly this sentence).
>
> **So what this gate proves is**: the **pure-verdict assertions** inside the integration scripts are not stale. **It does not prove that any feature leg depending on valid credentials has run**
> (the unauthenticated H0 and `/api/health` still run, that is a separate matter). To verify a feature leg you must name `E2E_UI=1` / `E2E_HTTP=1`.
#### 1.2.3 Integration (temporary stack)

The temporary-stack up/down commands are in §2.2. Integration tests are driven by `node --test` or standalone scripts, but **must** satisfy the §2.2 isolation and cleanup rules; the verdict = the test process exit code 0 + the temporary resources (containers/networks/data volumes) already cleaned up (§2.2.4).

> **Another integration tier: live-stack e2e (does not start a new isolated stack)** — `portal/integration/version-surface-e2e.mjs` (`npm run test:integration:version`) and `portal/integration/seat-content-e2e.mjs` (`npm run test:integration:seat`) verify **the stack that is alive on this machine** (the admin entry `E2E_UI_BASE` defaults to `https://admin.fde.erix.vip:9443`; the password is read from a dev password file under `mcp/creds/` below `~/.config/` (the AGENTS §4 credential-directory convention; the new path takes priority, the old path is a fallback; the file name and rotation are in the cold layer `~/projects/docs/station-dev-machine.md`; the env `ADMIN_PASSWORD_FILE` can name it explicitly to override); the HTTP leg always runs, the browser leg runs only when named: `E2E_UI=1 npm run test:integration:seat` (if the playwright container is missing, skip — not counted as red); named (`E2E_UI=1` or `E2E_HTTP=1`) yet the password file cannot be found ⇒ the script exits 1, no silently skipping everything to grab rc=0 (false pass); when unnamed, skip is still allowed. `portal/integration/llm-usage-e2e.mjs` (`npm run test:integration:llm-usage`) is the third live-stack script under the same convention, verifying the "period / usage" columns and the bulk key-usage endpoint: the HTTP leg (401 without credentials, `spend_scope` self-consistency, the response never carries a key, quota round-trip with teardown on the spot) always runs; the browser leg runs only when named (`E2E_UI=1`), pinning the header column names, the usage-cell data-test being valid and not leaving a loading state behind, lifetime grey text that the whole page must not render as `本周期` (this period), the period hover using the full word, no bare i18n key, and amount formatting; when the live stack runs the pre-change image (endpoint 404, no such column on the frontend) it skips by environment shape, not counted as red. `portal/integration/user-usage-e2e.mjs` (`npm run test:integration:user-usage`) is yet another live-stack script under the same convention, verifying the **user surface**: the HTTP leg (401 without credentials, the `llm-quota` 8 keys and the key red line, the `llm-usage` 6 keys and the `days` validation, out-of-scope parameters being ignored, admin without `fde_name` returning 400, lifetime quota round-trip restored on the spot and sleeping past the 30s endpoint cache) always runs; the browser leg runs only when named (`E2E_UI=1`), pinning the top-bar badge immediately after the username, the period copy with a full-word hover, the dialog's used/progress-bar/30-day chart, both the button and Esc closing it, the top bar not wrapping, and saving one screenshot in each language; when the live stack runs the pre-change image (endpoint 404, no badge on the frontend) it likewise skips by environment shape, not counted as red. There is also a resident pure-UI leg `portal/integration/admin-locale-e2e.mjs` (`npm run test:integration:locale`) that verifies admin-console language switching + the language preference shared across hosts via a same-site cookie (after switching to English in the admin console, the user surface in the same browser ctx should also be English — this is the fault #804 is meant to fix); likewise the browser leg runs only when `E2E_UI=1`, the password goes through the credential directory above (same convention, coordinates not restated); but this leg is **a hard requirement once named**: named yet the environment is not ready (missing password / `docker 不可用` (docker unavailable) / container not running / no playwright module in the container / entry `net::` unreachable) is judged red uniformly, and to fall back to skip you must explicitly pass `E2E_UI_SOFT=1` (an escape hatch). In the same run there is also an **account-level language-preference** leg (#828 P3, the verdict body): open another ctx, use another dev script account (name from the cold layer; the password is another file in the same credential directory above, the env `E2E_FDE_PASSWORD_FILE` can name it) — on the **user surface**, clicking the top bar to switch to English must really fire a `PATCH /api/me/locale` (pinned via a request listener on method + URL + that value in the request body; only the UI changing does not count), then clear that origin's cookie and `localStorage` and read back to confirm it was truly cleared (residue counts as red, not green: otherwise "still English after re-login" may be fooled out of residue), then re-login **without clicking anything**: the top-bar copy should be English directly, and both carriers should be refilled by the account value; the cleanup in the `finally` restores that account's `locale` to `null` and reads back to confirm (do not leave the dev account in the English state). **The build installed inside the container is shared**: while verifying, when you swap the local build artifacts into the static directory, a parallel session can swap it for another one at any time (#804 [measured] got overwritten once, the probe reported on the spot "the top bar has no language control", which looks like a regression but is really someone swapping the package) ⇒ after swapping, first match the md5 of your own `dist/index.html` against `curl … <admin entry>/ | md5sum` before running the browser leg; when the reading does not match the local build, **suspect the package first**, do not change the code first. Another of #817/#818: `portal/integration/admin-nav-cols-e2e.mjs` (`npm run test:integration:admin-ui`) verifies the admin-console **navigation leg** (#818: the grouped sidebar's 15 links / 6 group titles / `关于` (About) fixed at the bottom and not grouped, clicking into each one sets the current item `aria-current="page"`, no horizontal overflow in the document, two scroll surfaces for the sidebar and main, the narrow-viewport two states (#929 chosen form: narrow screen + any group expanded ⇒ the sidebar temporarily renders as a 210px readable wide track, child text legible; narrow screen with all collapsed or manually folded ⇒ a ~44px icon-only track, the 6 group icons and the bottom `关于` present, in-group children hidden by CSS but all 15 links still in the DOM, hover and keyboard focus-visible reveal a single-line full word and the overlay does not widen the track), only the current group expanded by default and navigating to another group auto-expands, after refresh the expanded state is kept from `localStorage`) and the **table leg** (#817: all `thead` headers single-line, at a narrow viewport the table's outer scroll container scrolls horizontally itself while the page does not overflow, the `工位` (workstation) column has one status per row and `workspace 保留中` (workspace retained) only on hover, the status column is a `✓/◌/⊘` shape rather than a `●` decorative dot, the action column's `会话/文件` (Sessions/Files) and `编辑` (Edit) each contain an inline `<svg>` and still have text), plus a general 0 pageerror / 0 console error outside the whitelist / no bare i18n key; the HTTP leg (admin-console entry unauthenticated `GET /api/admin/users` returns 401) always runs, the browser leg runs only when `E2E_UI=1`, the password goes through the same credential directory above (coordinates not restated); **a hard requirement once named** (missing password / `docker 不可用` (docker unavailable) / container not running / no playwright in the container / entry `net::` unreachable all judged red uniformly), to fall back to skip requires an explicit `E2E_UI_SOFT=1`; when the live stack runs the pre-change image (no sidebar grouping or no workstation column) it skips by environment shape and writes a diagnosis, not loosening assertions to manufacture green; screenshots land in a temp directory, `REPORT:{json}` carries all [measured] values. The verdict **pins the set and counts, not only the total**: the sidebar pins the set of 15 data-tests (missing/extra/renamed all red), the header pins 11 cells with non-empty copy (otherwise "header single-line" false-greens when the header is emptied out); after measuring the Chinese state, switch to English and measure the header row boxes and document overflow once more (that #817 header-wrap first showed up on long English labels), then switch back to Chinese, and not being able to switch back also counts as red (do not leave the dev account in the English state). The cost of #929's chosen two states: on a narrow screen "seeing all 15 items in one screen" is no longer possible; and when manually folded the group-title caret still shows the expanded state but children are invisible (an inconsistency kept on purpose). Those 14 child links in the folded state go through `display:none` ⇒ **out of the Tab order and the accessibility tree** ("still in the DOM" does not equal still accessible; [measured] focusable sidebar links on the live stack: 3 in the wide-track state, 1 in the folded state, the reachable targets being the 6 group buttons + `关于` (About)). There is another narrow-screen criterion pinning both states to the same convention: after collapsing everything, once you type a filter term, the sidebar must switch to a legible wide track and the matching links must really be visible (filtering forces expansion; if the wide-track verdict only looks at the explicit expanded state, it hides the filter results on the spot). A third tier under the same convention covers the **agent-api outward chain**: `portal/integration/agent-api-e2e.mjs` (`npm run test:integration:agent-api`) drives a live portal plus a real LLM upstream with **no browser leg at all** (the entry is `E2E_BASE`, the admin password comes from the same credential directory as above, and the agent side authenticates with a one-time bearer token minted by the admin console, with `Origin` sharing the entry origin); it covers the whole token life cycle (mint → use → revoke, the revoked bearer answering `401`) and the session/tool chain (awaiting `agent_tool_call` over SSE → returning the result to its endpoint → history showing that call as `done` with the number inside the answer → the session back to non-busy → a continue still quoting that number → cancel, with a late result answering `409 tool_call_expired` → a revoke cancelling the in-flight run). It really calls the model, so it is slow and named; a missing password or an unreachable entry skips by environment shape instead of pretending to be red, and neither the token nor the password ever reaches the log. TLS is verified by default: pointing `E2E_BASE` at an HTTPS entry with a self-signed chain fails to connect on purpose, and `E2E_INSECURE_TLS=1` is the explicit opt-out meant for an isolated self-signed stack only (which is what the default deployed entry needs).

> **Admin-console sidebar narrow-viewport two states (`admin-nav-cols-e2e.mjs`'s S1–S5, #929)**: each child link's label is wrapped in
> `span.nav-label` (without it, in the narrow track the label gets squeezed to one character per line). The observables of the two states: at a narrow viewport (the media query is
> `max-width: 899px`, the test takes 820×900; **for the 900–1024 range the sidebar is still the base 210px**, do not treat the two states as "everything ≤1024")
> **any group expanded or filtering in progress ⇒ a 210px readable wide track, labels single-line** (single-line = take the **text** via `Range`, merge row boxes by top, and there is only one tier; calling `getClientRects()` directly on `nav-label` gets the element box, and a flex item
> after being blockified reports two lines as one); **all collapsed and not filtering ⇒ a 44px icon track**, at which point the child `li` is hidden by CSS `display:none`
> (not `v-if`, the entry count in the DOM is unchanged), and hover or `:focus-visible` reveals a **single-line** label and the overlay must not widen the track. **The definition of "visible" is part of the verdict**: neither the element itself nor its entire ancestor chain is hidden by `display:none` / `opacity:0`, and the element **itself**'s computed `visibility` value is `visible`.
> These two halves cannot be merged into one chained check: `display` and `opacity` cannot be overridden by descendants (you must check the chain), whereas `visibility` **can** be explicitly overridden by a descendant (an ancestor `hidden`, a descendant `visible` really does display); checking it via the chain would produce false red. Looking only at `getClientRects()` would let through "has a box but not visible" — two isolation mutations [measured]: ① adding only `visibility:hidden` to the `:focus-visible` overlay, the old verdict 3/0/0 all green, the current verdict red on "S3 keyboard :focus-visible overlay's label must be truly visible"; ② hiding only the labels of the **child links** in the wide track (the group titles and the bottom `关于` (About) unaffected), the old verdict still 3/0/0 all green, the current verdict red on "the matched link's own .nav-label must be visible". The overlay itself has no `transition`/`opacity`, so this criterion does not false-red due to transition sampling.
> Two conventions decide that "expanded" and "width" must use the same convention: `isExpanded()` forces a return of true in the filtering state, so `is-wide`
> must also count the filtering state; **the combined state is filtering taking priority over manual folding** — while filtering, clicking the fold button still keeps the sidebar as a readable wide track (otherwise the filtered results vanish on the spot), the `rail` preference is not cleared, and clearing the filter restores it; when the filter has **no match** it still goes to the wide track, because
> the cell needs to show the message `没有匹配项` (no matches), which must be legible.
> Known inconsistency: during filtering, the fold button's `aria-pressed`, `aria-label`/`title` and icon all speak of the **preference** rather than
> the current width (the same family as the folded-state group-title caret). S5 pins this down (in the combined state `aria-pressed` is still true, and after clearing it is still
> true) — changing the interaction means changing the verdict and this note together.
> **CSS behavior cannot be judged by jsdom** (jsdom does not run media queries, `matchMedia` is a stub that is always false), the same mutation (removing
> `white-space: nowrap`) was judged red by the live-stack leg while all 23 jsdom cases were green — overlay-class verdicts can only live in the live-stack leg.
> **The accessibility cost (read before changing the interaction)**: in the folded state the child `li` is hidden by `display:none`, which drops it out of both the Tab order and the
> accessibility tree — there are always 15 links in the DOM (`aria-current` too), but the **focusable** count differs greatly: wide-track default [measured]
> **3** (the two items of the current group + `关于` (About); only manually expanding all groups reaches 15), folded state [measured] **1** (only `关于` (About) left,
> plus 6 group-title buttons that are focusable).

> **Live-stack UI-leg soft degradation and host-map coordinates (consolidated into one by #932)**: the **single source** of the verdict and resolution is
> `portal/integration/lib/e2e-ui-soft.mjs` —— `shouldSoftSkip({ soft, phase, message })` / `uiSoft()` /
> `hostResolverRules()`. Three conventions: ① `E2E_UI_SOFT=1` only redeems the **environment-probe phase** (`phase: 'probe'`: password reading,
> docker availability, whether the playwright container and module are present, whether the resolver rules take effect — all before a real browser starts up),
> **and the reason is environment-level** (the `message` is recognized as environment-level by `isEnvironmentLevelReason` in the same file). The **purpose** of soft is
> "we know for certain this machine cannot run the live stack today ⇒ degrade with `E2E_UI_SOFT=1`", so environment-level splits into **two families** (#938 round three, one classifier,
> no second set): **① the connectivity family** — Node connection-layer markers `ECONNREFUSED` / `ENOTFOUND` / `EADDRNOTAVAIL` /
> `EHOSTUNREACH` and `ETIMEDOUT…（连接未建立）` (ETIMEDOUT… (connection not established)), **plus chromium's connectivity error names** (`net::ERR_CONNECTION_REFUSED` /
> `ERR_CONNECTION_TIMED_OUT` / `ERR_CONNECTION_RESET` / `ERR_EMPTY_RESPONSE` / `ERR_NAME_NOT_RESOLVED` /
> `ERR_ADDRESS_UNREACHABLE` / `ERR_TIMED_OUT` / `ERR_INTERNET_DISCONNECTED` / `ERR_NETWORK_CHANGED`, **listed one by one,
> the bare `net::` prefix does not count as evidence** — same discipline see `portal/integration/user-usage-e2e.mjs:806`); **② the local-tool-missing family** —
> `docker 不可用` (docker unavailable), the playwright container `不在跑` (not running), and "mentions `playwright` while also showing `里没有` (not in) / `缺失` (missing) / `ENOENT`".
> **Priority unchanged**: first recognize that the server already answered (`\bHTTP [45]\d\d\b` / `invalid_credentials` / `rate_limited` /
> `email_send_failed`) ⇒ directly judged not environment-level. **Not redeemed (red even under soft)**: server responses like `HTTP 401` (wrong credentials) / `HTTP 429`
> (rate-limited) / `HTTP 503` (server failure), `ETIMEDOUT…（已连接后无响应）` (ETIMEDOUT… (no response after connection established)), `socket hang up`
> (cut off after the connection is established), and **missing password** (password present but content wrong is a product/config shape); `net::ERR_BLOCKED_BY_RESPONSE` /
> `net::ERR_ABORTED` (app-side/browser-policy abort) and `… ⇒ 容器腿没有对账基准` (... ⇒ the container leg has no reconciliation baseline), i.e. true defects, are also not on the list. Unrecognized
> reasons are **judged red uniformly** (conservative, must not quietly redeem). This is the **tightening** of #938 round two item A: the old convention (≤#937) only gated the phase and not the reason ⇒
> `E2E_UI=1 E2E_UI_SOFT=1` + a wrong password made the UI leg skip silently ⇒ rc=0 is the same color as a real run; the "classify first, then degrade" rule set up by #933/#936
> is not overturned, this round adds the "reason" gate on top of it.
> **The run phase** (browser open, already navigating/clicking/asserting) always fails red — at that step `message` does not participate in the verdict (the phase is the only gate).
> **The exception list (legitimate observed skips with diagnostics, not a degradation, do not change this rule)**: the `oldImage` branch of `admin-nav-cols` (the live stack runs the pre-feature image, both the sidebar and the user table absent) first does `t.diagnostic(...)` naming the observation then `t.skip()` — that is a "image generation" shape, not a runtime fault, kept; it is not covered by the run-phase red judgment, nor redeemed by `assertNamedLegsRan` (see the "registry ≠ actually ran" boundary below); `user-usage-e2e.mjs:818-820` (at runtime `!rep.featurePresent` ⇒ this stack/account has no active binding, belongs to the **registered TAP≠registry boundary**: the result-level verdict reads the `probe.reasons` registry, it cannot see this runtime skip)
> Putting `if (soft)` **before** the classification would silently swallow run-phase faults — this is exactly the origin of why #878/#884 set up this rule,
> #933 caught another case in `admin-nav-cols` and it has been fixed. ② the host-map variable name is `E2E_RESOLVE` (`host=ip,host=ip`);
> the old name `E2E_HOST_MAP` **is retired** (#932 slice 3, user ruling (c)): as long as it is **non-empty** (an empty string is treated as not provided) it **is judged red** — the retirement message is literally `E2E_HOST_MAP 已停用：改用 E2E_RESOLVE（旧名不再生效）` (E2E_HOST_MAP retired: use E2E_RESOLVE (old name no longer in effect)), the 7 scripts that **always run** each check once via `assert.fail`, unaffected by `E2E_UI` / `E2E_UI_SOFT` (the message contains no environment-level phrase ⇒ the classifier judges red, soft cannot eat it).
> 解析出的多条映射必须用**逗号**拼进 chromium 的 `--host-resolver-rules`——空格分隔会让浏览器
> `ERR_NAME_NOT_RESOLVED`（[measured]，别再试第二种写法）。③ 旧名已**停用**（#932 切片 3，用户裁决 (c)）：只要 `E2E_HOST_MAP` 非空（空串按未提供）就判红，**不区分是否同时设了 `E2E_RESOLVE`、也不区分值是否相同**，旧名的值一律不再进映射；连「停用检测」一起删的判据见下方「旧名移除条件现验」一段——**条件本身可核对**，不按版本或「世代」计时。
> 接线时注意各脚本**缺省映射的条目数本来就不同**（有的只映管理台子域），别被统一缺省值改掉行为。
>
> **切片 2 落地状态（#932）**：调用方共 **6 支**，现已**全部**走 lib——`admin-locale` / `admin-nav-cols`（#933）
> 与 `seat-content` / `llm-usage` / `user-usage` / `version-surface`（本切片；`admin-locale`
> 的自解析在本切片收尾时才迁入 lib，**此句在此前是假的、现与代码同步**）。⚠ **调用方式并不全同**：
> `admin-nav-cols`（连 env 参都省略、走 lib 默认的 `process.env`）与 `version-surface` **不传** `fallback`（前者有自己的
> 默认来源、后者此前没有自有规则，二者都吃 lib 内那两条 host 的缺省串）；其余 **4 支**（`admin-locale` / `seat-content` /
> `llm-usage` / `user-usage`）各把**自己的原缺省串**作 `hostResolverRules(env, { fallback })` 第二参传入。三点补充：
> ① `fallback` 只在 `E2E_RESOLVE` **未非空提供**时取代 lib 内的缺省串（切片 3 起旧名一律不参与取值，与 `fallback` 无关）；`E2E_RESOLVE` 被**非空提供**
> ⇒ `fallback` 不参与（实现里**空串按未提供处理**，见 lib 里 `hasResolve`/`hasLegacy` 的判定；单测钉着这几件事）。
> ② 这 7 支现在各有一条**总是跑**的诊断腿（`{ timeout: 60_000 }`，函数体第一件事先报本次生效的映射、随后做旧名停用检查：非空 ⇒ 判红），所以旧名
> 提示**与是否点名 `E2E_UI` 无关**都看得见（放进 UI 腿会被那条腿的早退吞掉）。③ UI 腿改成「**先分类再
> 降级**」后，运行阶段的 `net::` 不再算环境形状——现验：把坐标指到真不通的 `192.0.2.1`，`version-surface`
> 判红 `# fail 1 / # skipped 0`、RC=1（旧写法在这里会 skip 并拿 RC=0，就是 #878/#884 那个假通过）。⚠ 拿
> `127.0.0.2` 当坏坐标**不成立**：Traefik 绑 `0.0.0.0` 且按 SNI 路由，它照样能命中。
>
> **旧名移除条件现验（#932 切片 3 已落地）**：本切片已删掉「旧名生效」——lib 的 `hostResolverRules` 不再让 `E2E_HOST_MAP`
> 参与取值，只保留**停用检测**这一处 `env.E2E_HOST_MAP` 读取（非空即 `retired` 判红，七支**总是跑**的用例据此 `assert.fail`）。判据**不是**
> 「裸 `grep -rn E2E_HOST_MAP portal/ scripts/ docs/` 只剩一行」——裸 grep 会命中注释、单测里的 `{ E2E_HOST_MAP: ... }` 字面量与本文，多行属正常。
> 真正的判据走 `grep -rn "env\.E2E_HOST_MAP" portal/ scripts/`（单测里的旧名是 `{ E2E_HOST_MAP: ... }` 字面量、不以 `env.` 前缀出现，故不被
> 命中）：**现在还命中 lib 的检测读取一处**（`const legacy = env.E2E_HOST_MAP`，行号随文件漂移、不钉死）⇒「7 支全改完」与「调用点之外无人可执行
> 解析」两半都已成立，本切片把「旧名生效」也一并收成了判红。将来若要**连停用检测一起删**（彻底不认旧名），判据就是这条 grep **命中为零**
> ⇒ 按 §1.2.2 的规矩，在同一个变更里删掉 lib 的停用检测、`HOST_MAP_RETIRED_MESSAGE`、七支**总是跑**用例里的 `assert.fail(HOST_MAP_RETIRED)`
> 与相应单测——**不是**删 `{ fallback }` 这个 API（调用方靠它保留各自原缺省语义），**不按版本或世代计时**。

##### 点名口径与「点名却整腿静默 skip」假通过（#937，活栈 e2e 结果级判据）

> **点名口径**（哪支信号点哪条腿）：`E2E_UI=1` 点 **UI 腿**（真浏览器，走 `probeUi` + `shouldSoftSkip` 的
> probe/run 分类）；`E2E_HTTP=1` 点 **HTTP 腿**（依赖登录的只读/往返端点）。未点名都允许 skip——本地
> 没有活栈也得能跑 `npm test`，别把本地闸搞挂。
>
> **哨兵核不出「口令文件在但内容错」**：四支（`seat-content` / `llm-usage` / `user-usage` / `version-surface`）
> 原有的「哨兵」用例只断言 `CRED_PASSWORD !== null`（文件**在不在**）。`ADMIN_PASSWORD_FILE` 指到一个存在
> 但内容错的口令文件时，哨兵过了，可登录返回 `HTTP 401 invalid_credentials` ⇒ 全部依赖登录的 HTTP 用例按
> `probe.reasons[leg]` **静默 skip** ⇒ `# fail 0 / rc=0`，与真跑同色 = 假通过（#937 现验：`ADMIN_PASSWORD_FILE=/tmp/wrongpw
> E2E_HTTP=1 node --test portal/integration/seat-content-e2e.mjs` 修前 `# pass 2 / # fail 0 / # skipped 10 / RC=0`）。
>
> **修法＝一条可复用结果级判据**（四支共用，别再抄四份）：`lib/e2e-ui-soft.mjs` 的
> `assertNamedLegsRan({ requested, phase, legs:[{name,skipped,reason}], soft })`，四支各在末尾加一条**总是跑**
> 的检查用例（不受 `E2E_UI`/`E2E_HTTP` 早退影响，照 §1.2.3 那条 H0 诊断腿的写法），把该支各 HTTP 腿的
> `{name, skipped: !!probe.reasons[key], reason: probe.reasons[key]}` 汇总传入；腿名点名到具体端点（别只报「HTTP 腿」）。
> 语义（与 #933/#936 同形：**先分类再决定降级**，`if (soft)` 不写在分类之前）：
> ① `!requested` ⇒ 什么都不做；但 `requested` 却**登记表为空**（`legs` 省略或 `[]`）⇒ **判红**（#938 办①：
> 那时 `ranLegs=[]` 且 `failures=[]` ⇒ `ok` 恒真 = 判据空转、等于没写）；② 点名且整腿一条没跑 ⇒ 判红，逐条列 `name`+`reason`（看得见 `HTTP 401` /
> `429 rate_limited` / `503 email_send_failed`）并说明「整腿静默 skip ⇒ rc=0 与真跑同色 = 假通过」；③ 点名且部分
> skip ⇒ 每条 skip 先判原因是否环境级、再叠加 `E2E_UI_SOFT`——**只有**「`E2E_UI_SOFT=1` 且原因环境级」才放行并
> `diagnostic` 点名放行了哪条；**401（凭据不对）/ 429（限流）/ 503 一律红，不降级**。这是加在 `shouldSoftSkip`
> 之上的结果级检查；#938 二轮办 A 后 `shouldSoftSkip` 自己也看原因，两处共用**同一个** `isEnvironmentLevelReason`
> （回归单测钉着：probe+soft+`HTTP 401`⇒false / probe+soft+`ECONNREFUSED`⇒true /
> probe+soft+超时（已连接后无响应）⇒false / run+soft+`ECONNREFUSED`⇒false）。
>
> **合法软降级的环境级边界**：`ECONNREFUSED` / `ENOTFOUND` / `EADDRNOTAVAIL` / `EHOSTUNREACH`，
> 加上**只限「连接未建立」的** `ETIMEDOUT`（#938 收窄，见下两段）。`socket hang up` 在 #938 二轮办 B **移出集合**：
> 它表达的是连接**建立之后**对端断开（服务活着却被掐），soft 放行会把真回归洗绿；连接未建立的断连本来就叫
> `ECONNREFUSED` / `EHOSTUNREACH` / `ETIMEDOUT…（连接未建立）`（两面反向单测钉住）。`ETIMEDOUT` 是 #937 实机补进来的：把坐标指到真不通的
> `192.0.2.1`（TEST-NET，无路由），HTTP 腿报的是 `… 连不上：ETIMEDOUT 20000ms`（connect 到超时；**旧版形态**，
> 当时还没后缀，#938 办②起带后缀、见下两段），与 `EHOSTUNREACH`
> 同族属「连不上」，不是服务端应答——现验 `E2E_HTTP=1 E2E_UI_SOFT=1 E2E_RESOLVE=admin.fde.erix.vip=192.0.2.1 …seat` ⇒ `RC=0`、
> 诊断逐条点名「已软降级」；同一坐标不给 soft ⇒ `RC=1`（`ETIMEDOUT` 也判红，只有显式 soft 才降级）。
> #938 三轮把「环境级」**补全为两族**（完整口径见本节开头「环境级分**两族**」段，此处不重复定义）：
> 上面这两段是**连通性族**里的 Node 标记与 `ETIMEDOUT` 收窄；连通性族**另含** chromium 连通性错误名
> （`net::ERR_CONNECTION_REFUSED` / `ERR_CONNECTION_TIMED_OUT` / `ERR_CONNECTION_RESET` / `ERR_EMPTY_RESPONSE` /
> `ERR_NAME_NOT_RESOLVED` / `ERR_ADDRESS_UNREACHABLE` / `ERR_TIMED_OUT` / `ERR_INTERNET_DISCONNECTED` /
> `ERR_NETWORK_CHANGED`，逐个列名、裸 `net::` 前缀不算证据；`net::ERR_BLOCKED_BY_RESPONSE` / `net::ERR_ABORTED`
> 不算）。并**新增本机工具缺失族**：`docker 不可用`、playwright 容器 `不在跑`、「`playwright` 且出现 `里没有`/
> `缺失`/`ENOENT`」——这正是 `E2E_UI_SOFT=1` 文案在教用户降级的那类（「这台机器今天跑不了活栈 ⇒ 带 soft 降级」）；
> 旧版把 docker/容器缺项当判红，等于把这条退路废掉。未识别原因仍**一律判红**。
>
> **`ETIMEDOUT` 拆连接前/连接后（#938 办②；二轮把口径改成以 [measured] 为准，不再断言 Node 语义）**：[measured] 现象是
> 超时在**连接还没建立**（坏坐标/无路由，socket 静默到超时）与**已连接但对端不回数据**（服务活着却不响应）
> 两种情形下长得一样 ⇒ soft 会把后者当环境级放行掉。三支
> `httpRequest` 封装（`portal/integration/seat-content-e2e.mjs:157`+`:180`、`llm-usage-e2e.mjs:181`+`:204`、
> `user-usage-e2e.mjs:200`+`:223`）因此记一个 `connected` 标志（`socket` 上
> `once('connect')`，再用 `s.connecting === false` 覆盖复用连接不再触发 `connect` 的情形），把超时写成两种**可 grep 的形态**：
>
> - `ETIMEDOUT 20000ms（连接未建立）` ⇒ **环境级**（只有带 soft 才降级）；
> - `ETIMEDOUT 20000ms（已连接后无响应）` ⇒ **一律判红**，与 `E2E_UI_SOFT` 无关；
> - 没带后缀的裸 `ETIMEDOUT` 分不清是哪一种 ⇒ 保守当**不是**环境级（分不清就不放行）。
>
> **以 [measured] 形态为准（评审说「连接前超时不走 `req.setTimeout` 回调 ⇒（连接未建立）分支不可达」，[measured] 否掉）**：
> 坐标指 `192.0.2.1`（blackhole）时，`E2E_HTTP=1` **不给** soft 的红点里出现 **19 次 `ETIMEDOUT 20000ms（连接未建立）`、
> 0 次「已连接后无响应」**（#938 二轮复测：seat 19× / llm 10× / user 14×，均 RC=1）；给 soft 则 **9 条「已软降级」全带
> `连接未建立`**、RC=0（复测：seat 9× / llm 3× / user 5×）⇒ 回调确实在连接前触发。另：分类器单测只把两种后缀**当字符串**喂；
> 封装真实产形（`httpRequest` 是模块私有函数，脚本一加载就带活栈副作用）**由真机格覆盖**，单测不假装覆盖。
>
> **服务端已应答的信号优先拒绝（#938 办④；办 C 二轮加词边界）**：lib 的 `isServerAnsweredReason` **先**判 reason 里有没有
> **精确三位状态码** `\bHTTP [45]\d\d\b` / `invalid_credentials` / `rate_limited` / `email_send_failed`，命中就直接认定**不是**环境级——
> 无论同一条 reason 里有没有网络标记。原因是那组环境标记是**子串**匹配：封装把状态码与网络错拼进同一句时环境标记会胜出
> ⇒ soft 把服务端应答放行掉。办 C：旧形态 `HTTP 4\d\d|HTTP 5\d\d` 没边界，`HTTP 401ms` / `HTTP 4000` 这类非精确串也命中
> （偏保守误拒，不洗绿，但把真环境级原因打成红），现加词边界；`HTTP 200` / `HTTP 302` 本就不在集合内，2xx/3xx 不触发拒绝
> （新单测各钉）。
>
> **现验两面**（只认退出码）：错口令 `seat` ⇒ `RC=1`（全 skip「假通过」分支）；错口令 `version-surface` ⇒ `RC=1`
> （部分 skip 分支：`A1 /api/health` 不依赖口令仍跑，红点走「不能用 skip 冒充通过」而非「假通过」）；正常栈
> 四支 `E2E_HTTP=1` 各 `RC=0`、依赖登录的 HTTP 腿全真跑。**「每支仍剩 1 条 skip＝未点名的 UI 腿」是那次带夹具验收
> （同一台活栈、栈上有会话/目录/第二台 FDE 等样本）的 [measured] 结果，不是所有栈况的保证**：腿跑不跑取决于样本，缺样本时
> 还会有**额外的显式 `t.skip()`**——例如 `portal/integration/seat-content-e2e.mjs:352`（没有会话可点开）/ `:393`
> （找不到第二台有会话的 FDE）、`portal/integration/version-surface-e2e.mjs:379`-`:380`（`fdes=[]` ⇒ A3 那句「每行都带标注」
> 没有对象）。所以判「是不是假通过」只认 `assertNamedLegsRan` 的结果级判据与退出码，**别拿「skip 条数＝1」当口径**；
> **已知边界（#938 四轮，本 PR 不实现，另在 issue #937 留跟进项）**：`assertNamedLegsRan` 读的是 `probe.reasons` 与腿内显式登记的降级/失败表，**不是 TAP 的实际结果** ⇒ 「登记表说跑过」不等于「真跑过」；运行期条件里的 `t.skip()`（非上述登记型）不由它兜。
> 未点名、无坐标 ⇒ `RC=0` 且允许 skip。单测 `test/integration-e2e-ui-soft.test.js` + `portal/test/e2e-ui-soft.test.js` 钉语义
> （未点名放行 / 点名却没登记 ⇒ 判红 /
> 全 skip 判红 / 部分 skip 只放行环境级 / 401·429·503 不放行 / 超时的连接前-连接后归类 /
> 服务端应答优先拒绝与词边界（HTTP 200/302 不触发、`HTTP 401ms`/`HTTP 4000` 不再命中）/ `socket hang up` 非环境级（两面各钉）/
> `shouldSoftSkip` 的 probe 也要看原因、空与未知文案不放行）+ `uiSoft` 回归，跑在根 `npm test`。
> **#938 三轮补验（本机工具缺失族用 env 模拟，不改代码）**：`PLAYWRIGHT_CONTAINER=does-not-exist-xyz E2E_UI=1
> E2E_UI_SOFT=1 …llm-usage` ⇒ `RC=0` 且诊断点名「`不在跑`…按环境形状 skip」被兑；同格**不给** soft ⇒ `RC=1`；
> `E2E_UI=1 E2E_UI_SOFT=1` + 错口令 `seat` ⇒ `RC=1`（401 仍不兑，未破坏）；`+ 坏坐标 192.0.2.1` ⇒ `RC=0`（带
> `连接未建立`）；`E2E_UI=1` 无 soft + 错口令 ⇒ `RC=1`。两族单测在 `test/integration-e2e-ui-soft.test.js` 逐条钉
> 上表字面串（`docker 不可用` / `不在跑` / `playwright … 里没有` / `net::ERR_CONNECTION_REFUSED` ⇒ 兑；
> `net::ERR_BLOCKED_BY_RESPONSE` / `net::ERR_ABORTED` / `… ⇒ 容器腿没有对账基准` / `/api/admin/version 抛错` ⇒ 判红）。

#### 1.2.4 Security regression

Security-regression cases (§3.1/§3.2) **cannot be unit tests alone** — they verify the real behavior of "container network / host firewall / edge authorization", so they must run on a real docker network and a real Traefik/portal stack. The parts runnable on this machine are verified with real containers (this machine's docker-group quirk and its bypass command are in the cold tier); the target-environment-fact parts (e.g. whether the host really runs `gitea:3000`/`mssql:1433`/`portainer:9000`) must be **[measured] on the target environment** (topology §6.1「验收矩阵（目标环境实测，逐项打勾）」 (acceptance matrix — target-environment measured, ticked item by item)).

### 1.3 Local machine coordinates & dev-probe policy (values live outside this repo)

> Local / reference-instance runtime coordinates (Node/.NET/Docker versions, pulled images, host port usage, dev entry URL, password-file path, docker-group quirk) are machine facts and are not in this repo ⇒ see `~/projects/docs/station-dev-machine.md` (source pi-tools, self-hosted, not on the public net).
> Commands in this document all write `docker <cmd>` directly; if this machine's session is not in the docker group you must wrap a group switch around it — that quirk and its bypass command are machine facts (see the cold tier) and are not needed off-machine.
> This section keeps only portable policy:
>
> 1. The dev-stack login body field is `login`, not `username`.
> 2. **A script/agent that needs to call the API ⇒ log in with the dev-only script account** (referred to below as the "script account": `role=fde`, email code and TOTP both off ⇒
>    password passes straight through, zero email, not blocked by a second factor; ⚠ **the account name itself is a dev coordinate** (AGENTS §6) ⇒ the name, the password-file path and the dev entry
>    all come from the cold tier `~/projects/docs/station-dev-machine.md`). **Do not log in with a human account**: an account with email-verification-code on
>    sends a real email on every login, yet the script cannot read that code ⇒ one wasted email + no session + another email on retry (cause ⇒ §8.187).
> 3. For the admin surface, log in as `admin` (the password passes straight through today); to test the second factor, create your own seed account with TOTP: step1 gets
>    `pending_token` (it is not a session, only used to submit the second factor) → compute the code locally → step2 exchanges it for a cookie.
> 4. **A script sending a write method (POST/PATCH/DELETE) must carry `Origin: <dev entry>`**, otherwise the CSRF gate rejects it; `GET` is unaffected.
> 5. The API-token endpoints (issue / list / revoke) are **currently disabled** (`TOKEN_ROUTES_ENABLED=false` in `portal/src/http.js` ⇒ all three endpoints `404`)
>    ⇒ scripts always use the script account's session (see item 2); **do not write a Bearer recipe into new scripts**; the contract once enabled ⇒ `docs/api/portal.md` §2.13.
> 6. Dev entry URL, password-file path and host port usage always come from the cold tier — do not write them into this document.
> 7. Two pitfalls when creating a dev account via the API ([measured] 261211): `llm.main_model_id` must pick a **conversational** model that supports `tool_calling` —
>    the main-model slot accepts the `text` / `vision` types (`vision` is a chat model that can see images; the same-named vision slot in the catalog is a separate thing), and non-conversational
>    types like `embedding` are still rejected by `validation_failed`「模型类型不匹配」 (model type does not match); `must_change_password` is hardcoded `true` on both the create-account and admin-reset
>    paths (a restricted session blocks business endpoints), clear it directly in the dev DB.
> 8. **For a script account to run a run, first confirm it has an active LLM binding** (#802; people who copy the recipe and see a fake 404 get stopped here):
>    the execution layer's endpoint / apiKey **always read the placeholder config**, the `models` in the heartbeat downstream only determines the model name ⇒ with no binding a
>    run is **created and run as normal**, then `failed` a few seconds later, and `error` is a bare upstream `404 page not found` — **that is not the gateway being broken**,
>    it is that this account has no binding. Two ways to probe: query the DB
>    `SELECT state, main_model_name FROM fde_llm_bindings WHERE fde_id = <that account's id>` (only counts when `state='active'`
>    and `api_key` is non-empty), or check whether `models` in the FDE heartbeat response is `null`. **You can tell without querying the DB**:
>    the run's terminal `termination.detail === 'no_llm_binding'`, or that `no_llm_binding:` warn in the execution-layer log (both have the same literal).
> 9. Out-of-the-box state may be `fde_onboarding` stuck at `provision: failed` with `llm-binding` still `pending` (the common provision
>    cause = gitea side unreachable). The dev fix method (**not a contract**): manually mark the failed
>    `provision` / `materialize` steps in `fde_onboarding.steps` as `done`, and **only** re-run `llm-binding` — `retryOnboarding` in
>    `portal/src/onboarding.js` resets only the **first** failed step; if you do not mark it manually first, it hits the same step again.
> 10. **Reinstalling dependencies does not clear a "nested install", and the nested one is resolved with priority** ([measured] 261129): `runner/node_modules/erix-agent`
>     keeps the old version from **before** the engine upgrade, cases under `runner/test/` resolve the engine to that old version ⇒ 5 assertions go red in the root `npm test`,
>     yet in a worktree with its own clean `node_modules` the same batch is all green — **this red is not a code regression**. Probe before running a baseline:
>     `find . -maxdepth 3 -type d -name node_modules -not -path "./node_modules/*"`; apart from `portal/frontend/node_modules` there should be nothing else,
>     and if there is, move it away first then re-run (the root `npm ci` only reinstalls the root `node_modules`, it does not clear nested installs).
> 11. **Counting "how many messages the human sent" must filter `role` and `synthetic`** ([measured] 261214): `messages` stores both roles (`role` is constrained to
>     `('user','assistant')` at `docs/data/schema.sql:233`) and the platform writes user-role rows on the human's behalf (`synthetic = true`,
>     `docs/data/schema.sql:235`; the insert is `portal/src/sessions.js:1096-1097`), so `count(*) FROM messages` is not "how often a person spoke". The acceptance
>     form of a "one message, zero rework" run is `count(*) … WHERE role = 'user' AND synthetic = false` = 1 plus a new `runs` row (the product itself uses the same
>     filter: `portal/src/session-title.js:216`). Counting all rows was the original mis-count of the 2026-10-12 night-shift drill, corrected that same evening.
> 12. **A container-side HTTP probe must use `node:http`, not `fetch`** ([measured] 261214, node v22.23.2): undici owns the `Host` header, so
>     `fetch(url, { headers: { Host: 'manual.example:9999' } })` still arrives with the real target as `Host` (measured: the server saw
>     `127.0.0.1:<port>`), while `node:http` given `headers: { Host: … }` arrives with exactly the value written. In front of an edge that routes by
>     hostname, a probe that silently loses its `Host` sees **404 everywhere** and reads like a routing bug ([measured] 261014).
> 13. **Smoke / acceptance probes must be started from inside a container, not from the host** ([measured] 2026-10-13): a transparent
>     proxy on the host (iptables OUTPUT owner/cgroup matching + a Host-based router) hijacks requests that **host processes** send to the
>     station ports and delivers them to a stale instance ⇒ a freshly set password answers `401` and it reads like a platform failure,
>     while the same request started inside the container's netns is clean (`200`). Recipe: `docker exec station-portal node …`, or a
>     `--net host` container. **Never read a host `curl` `401` as a platform defect.** Which proxy runs on this machine is a machine fact
>     ⇒ cold tier `~/projects/docs/station-dev-machine.md`, not this document.

### 1.4 Current acceptance checklist (P1 / P2 / P3)

> Phasing = spec §15 + deploy §7 (P1 scope declaration). P1 items already carried by the permanent test catalog (§1.2 / §2.2 / §3) are folded to a pointer below (`see §x`) and **not restated here**; only still-open items are kept as executable actions. P2 / P3 are the not-yet-delivered phases and stay as executable acceptance rows. Command literals list only acceptance actions; contract details reference the corresponding §3 subsection and are **not redefined here**.

**P1 (login → create project → chat → tool card → stop; single FDE; no preview/LLM/SSO/approval)**

Folded — P1 acceptance is carried by the permanent catalog, follow the pointer:

- P1-1 syntax + unit tests → see §1.2.1 / §1.2.2
- P1-2 schema.sql executable on an empty DB → see §2.2.2
- P1-3 ephemeral-stack integration + cleanup → see §2.2
- P1-4 internal-token reject paths → see §3.2 (C group)
- P1-5 idempotency / crash core (R4/R7/R10/R11; **R6 retired with #640**) → see §3.4
- P1-6 network isolation (runnable locally; N4 moved to P2) → see §3.1 (N1–N3/N6)
- P1-7 real-machine main chain → see §3.7.1
- P1-8 contract-tests integration → see §3.6.3

Still open (executable):

- **P1-8 (remainder)**: of the contract-tests suites, `store` / `file-tools` / `tool-result` are integrated and are in the `npm test` surface; the **config-provider one is not yet integrated** → see §3.6.3 (integration landing point).

**P2 (multi-FDE, run-level port allocation + preview, event replay, tool approval, account lifecycle)**

> Port phasing (spec §8.2/§7.1): **project-level ports (1 per project) belong to P1**; **run-level ports (7 per run within a block) + preview belong to P2** — P1 acceptance already covers project-level port allocation.

| # | acceptance item | command | expected output | criterion |
|---|---|---|---|---|
| P2-1 | preview ticket/cookie all branches | §3.2 B1–B9 | 401/403/404 each branch + portal cookie not leaked | match each item (§3.2 B) |
| P2-2 | FDE A cannot access FDE B | §3.1 N4 (multi-FDE real machine) | rejected | topology §7 |
| P2-3 | reconnect after disconnect misses no events | §3.7.2 | `Last-Event-ID` resend, seq **monotonically increasing** (⚠ **#502 onward gaps are allowed**; do not treat a gap as a lost event) | §3.7.2 |
| P2-4 | route publish end-to-end | §3.5 T1–T3 | generate router+service, atomic replace, keep the previous version on failure | §3.5 |
| P2-5 | tool approval + timeout `expired` | §3.6.2 U10/U11 | approval decision / 10min timeout / late decision `409` | §3.6.2 |
| P2-6 | account lifecycle workflow | onboarding/offboarding scripts (spec §7.2/§7.3) | create subnet / start container / allocate port / materialize + stop container / revoke | script runs through |

**P3 (LLM gateway + usage metering + audit)**

| # | acceptance item | command | expected output | criterion |
|---|---|---|---|---|
| P3-1 | LLM injection (source subnet → identity) | topology §4-L7 [measured] (§10 evidence 8) | A subnet gets the alice key, a forged Authorization is overwritten, no match → 404 | topology §10 evidence 8 |
| P3-2 | cost aggregated per customer project | pull gateway usage → `usage_ledger` | `source='gateway'` rows, aggregated by `key_alias`/`project_id` | model §5 |
| P3-3 | changing the endpoint has no effect | [measured] after the egress policy is enforced | external LLM domains unreachable, only `llm.<base>` reachable | spec §11 (security-team policy dependency, issue #3) |
| P3-4 | audit | `audit_log` query (key actions: login / port allocation / preview grant / LLM call) | key actions land in the audit log and are searchable | spec §14 |

---

## 2. Isolation conventions

### 2.1 Unit-test isolation (hard rules)

Unit tests must satisfy:

1. **Path-parameter injection**: for any code involving user configuration, container networks, bind mounts, or host paths (`/docker`), the path must be injected via constructor/factory (the default values exist for production only); unit tests inject a temp directory (`fs.mkdtempSync` / `os.tmpdir()`) and **do not touch the real `/docker`**.
2. **Do not touch the real docker**: tests for container lifecycle, network, and socket logic all use an **interface-injected fake** (an in-memory/HTTP stub of the `DockerApi` interface) — no `docker.sock`, no `docker run`.
3. **Do not touch the real DB**: unit tests for DB logic use a SQL-semantics-layer fake or an in-memory DB like `pg-mem`; verification that truly needs Postgres constraints (unique indexes, CAS, `FOR UPDATE SKIP LOCKED`, `NOTIFY`) goes to the integration tier (§2.2), because an in-memory DB cannot simulate these semantics.
4. **Time is injectable**: the time for leases/heartbeats/TTL/retry-backoff is always clock-injected; unit tests use a fake clock; no `sleep`.
5. **Random is reproducible**: anything involving `crypto.randomBytes` (token, run_id, claim_token) is injected via seed/stub; assertions use invariants (length, character set, uniqueness, hash stores only the hash), not the specific random value.

> Verdict: if `/docker`, `/var/run/docker.sock`, a real `docker ps`, or a real DB connection appears inside a unit-test process → isolation is considered broken and the test does not pass. Counterexample (allowed): the `psql -f schema.sql` empty-DB executability check is an **integration-tier** acceptance command (§2.2.2), not a unit test.

### 2.2 Temporary stack for integration tests

#### 2.2.1 Temporary Postgres (isolated, disposable, random name)

```bash
DB_NAME="station-test-$RANDOM"
NET_NAME="station-test-net-$RANDOM"

# Start a temporary network + temporary postgres:16 (--rm, deleted on exit)
docker network create $NET_NAME
docker run -d --rm --name $DB_NAME --network $NET_NAME \
  -e POSTGRES_USER=station -e POSTGRES_PASSWORD=test -e POSTGRES_DB=station_test \
  postgres:16

# Wait for it to be ready (pg_isready is built into the container)
docker exec $DB_NAME pg_isready -U station -d station_test -t 15
# Expect: output "<host>:<port> - accepting connections"
```

Verdict: `pg_isready` returns `accepting connections` within 15s, otherwise the integration tests do not start.

##### The two calibers for real-DB cases (`TEST_DATABASE_URL` and fixture serialization) — read these two before running the full suite

- **`TEST_DATABASE_URL` is the master switch for "real-DB cases"**: it points at a **one-time** postgres:16 (the one from §2.2.1 above,
  never at the real DB `station-db`). **Unset ⇒ the whole real-DB file `skip`s, and a skip is not a "fake pass"**: the entry text is
  held at a single point by `SKIP_WITHOUT_PG` in `portal/test/pg-fixture.js` ("TEST_DATABASE_URL 未设置：真库用例需一次性
  postgres:16（docs/testing.md §2.2.1），无 PG 时整体跳过"), **every real-DB file shares this exact sentence** — **do not introduce a third wording**.
  (**This page does not list the real-DB files** — the list keeps growing, and hardcoding it always drifts (it drifted once on 261127: it once said "two" here, and grep now already finds over a dozen).
  To get the list, fetch it live: `grep -rl SKIP_WITHOUT_PG portal/test test` (in the results, `portal/test/pg-fixture.js` is **the definition itself**,
  not a case file). There is also **one leg that does not go through this entry**: `portal/test/migrate-fresh-db.test.js` predates the `SKIP_WITHOUT_PG` export,
  and inside it is a **literally-duplicated copy of the same text** ⇒ the grep above does not catch it.
  ⇒ **Changing that skip text requires changing both places at once**: the export in `pg-fixture.js` + the literal in `migrate-fresh-db.test.js`;
  every new real-DB file always does `import { SKIP_WITHOUT_PG } from './pg-fixture.js'` — do not start a separate sentence.)
  ⇒ When reading the gate report, **"N skipped" is neither a failure nor a green**: to actually verify the migration/fixture chain, you must run the full suite with `TEST_DATABASE_URL` set
  (`npm test` itself already includes them automatically; CI without PG just skips). **You don't have to hand-roll a full PG run**: `scripts/real-db-legs.sh`.)
- **The fixture serializes itself — do not serialize by hand, and do not delete the lock by hand**: `portal/test/pg-fixture.js` uses a **cross-process file lock**
  (by default `station-test-bootstrap.lock` under `os.tmpdir()`, i.e. `/tmp/station-test-bootstrap.lock`) that covers the whole span of **create-DB → baseline/bootstrap/incremental migration → test body → drop-DB**.
  Why a lock (checked, not guessed): **every** real-DB file (currently three, see the bullet above) runs `bootstrap.sql`'s **cluster-level** role DDL on the injected instance
  (`ALTER ROLE … LOGIN/PASSWORD`, `CREATE ROLE`), writing the same row of `pg_authid` ⇒ two connections changing it at once in two **different** fresh databases
  ⇒ `tuple concurrently updated` (XX000); and `migrate.js`'s `pg_advisory_lock` **cannot block** it
  (an advisory lock's scope carries the database OID, and the two lock holders are in two fresh databases ⇒ invisible to each other) ⇒ the lock must live **outside the database**.
  Node has no `flock(2)` binding, so an atomic `open(…,'wx')` creation + **pid liveness probe + mtime fallback** provide equivalent semantics
  (a crashed holder won't wedge the rest of the suite); **release only accepts its own token** (never delete someone else's lock once the timeout leg has let go).
  ⇒ Running the full `npm test` with PG **does not** require splitting files by hand, and don't `rm` the lock as leftover (`STATION_TEST_LOCK_TIMEOUT_MS`
  defaults to 900s; if the lock can't be acquired it would rather mark one test red than hang the whole `npm test`).

##### One command to run all real-DB legs: `scripts/real-db-legs.sh` (a tool, not a gate)

The other face of the master switch above: **when `TEST_DATABASE_URL` is unset these files skip entirely, and a skip is neither red nor green**
⇒ the verdicts inside the real-DB legs can drift for a long time with no one seeing it (a verdict existing ≠ a verdict taking effect). `scripts/real-db-legs.sh` collapses
"start a one-time PG per this section → **fetch the** real-DB file list live → run with `TEST_DATABASE_URL` → drop the container"
into one command you can run on a whim, so that the situation of "all real-DB files always skip by default" has at least one command that flips the page on the spot:

```bash
./scripts/real-db-legs.sh          # start a one-time PG → fetch the list live → run → drop the container; exit code passed through verbatim
./scripts/real-db-legs.sh --keep   # don't drop the container after running; print its name and connection string, handy for repeatedly driving the same instance
```

- **The list is fetched live** (`grep -rl SKIP_WITHOUT_PG portal/test test`); the script hardcodes neither file names nor counts
  (consistent with this section's caliber): any new real-DB file, as long as it hooks into the `SKIP_WITHOUT_PG` entry, is automatically covered by this command.
- **The verdict trusts only the exit code** (AGENTS.md §4): the `rc` in the last line `real-db-legs: rc=<n> files=<n>` is `node --test`'s
  exit code passed through verbatim; the script also surfaces the three lines `# pass` / `# fail` / `# skipped` verbatim, but those are only for humans to read.
  `skipped` not being 0 = these files never actually connected to PG, which means this leg didn't run.
- **It is not a gate**: CI has no PG ⇒ these files **still skip** in CI, and this script won't turn them green for CI;
  whether to add a PG service to CI is awaiting a decision in issue #873.
- What it starts per this section's caliber is a **one-time** instance (never pointed at the real DB `station-db`); the host port and image can be
  overridden with `--port` / `--image` (the host-port usage is a local coordinate ⇒ cold tier, see AGENTS.md §5).

#### 2.2.2 schema.sql empty-DB executability (D3 acceptance anchor, integration tier)

```bash
docker exec -i $DB_NAME psql -U station -d station_test -v ON_ERROR_STOP=1 \
  < docs/data/schema.sql
# Expect: output CREATE TABLE / CREATE INDEX / COMMIT; exit code 0
# Failure (any statement errors) → full rollback (schema.sql is a single transaction BEGIN;…COMMIT;), non-zero exit code
```

Verdict: exit code 0 under `ON_ERROR_STOP=1`, and no `ERROR`. This is the reproducible form, on a temporary stack, of D3 ("`psql -f schema.sql` is executable on an empty DB").

#### 2.2.3 Fake FDE container (whoami dummy container + hand-written port_allocations)

> Integration tests don't actually run the FDE image (that belongs to e2e/real-machine). Use a `traefik/whoami -port <p>` dummy container to stand in as the "dev server", then **hand-write `fde_networks` / `port_allocations` / `route_outbox` rows into the temporary DB**, so the reconciler can publish routes and the forwardAuth/isolation tests can hit them. `traefik/whoami` supports `-port` to set the listening port ([measured] on this machine via `--help`), and can listen directly on 4000 to align with the grammar port.
>
> **This section starts two `/29` + two whoami (`-a`/`-b`)**: they serve both N1–N3/N6 (single FDE) and P2's N4 (FDE A → FDE B cross-bridge reject). All the variables below are reused in §3.1.

```bash
# Image pin: pull first, then record the resolved digest (for §3.1 network-connectivity/DNS assertions)
CURL_IMAGE="curlimages/curl:8.9.1"
ALPINE_IMAGE="alpine:3.20"
docker pull $CURL_IMAGE $ALPINE_IMAGE

# Two /29s (sample of the default pool, prefix 10.200.x.0/29)
FA_NET="fde-testfake-a"; FA_SUBNET="10.200.9.0/29";  FA_GW="10.200.9.1";  FA_IP="10.200.9.2"
FB_NET="fde-testfake-b"; FB_SUBNET="10.200.10.0/29"; FB_GW="10.200.10.1"; FB_IP="10.200.10.2"

docker network create --subnet $FA_SUBNET $FA_NET
docker network create --subnet $FB_SUBNET $FB_NET
# Start the fake dev servers: each at .2, listening on 4000 (whoami echoes the request headers, handy for asserting injected/not-injected)
docker run -d --rm --name ${FA_NET}-svc --network $FA_NET --ip $FA_IP traefik/whoami -port 4000
docker run -d --rm --name ${FB_NET}-svc --network $FB_NET --ip $FB_IP traefik/whoami -port 4000

# Hand-write DB rows (for reproducing the reverse assertion "not in the route table = unreachable") — executed via the temporary DB:
docker exec -i $DB_NAME psql -U station -d station_test -v ON_ERROR_STOP=1 <<'SQL'
INSERT INTO users (id, login, fde_name) VALUES
  ('00000000-0000-0000-0000-0000000000a1', 'alice', 'alice'),
  ('00000000-0000-0000-0000-0000000000a2', 'bob',   'bob');
INSERT INTO projects (id, user_id, name, repo_url, root_path, slot) VALUES
  ('00000000-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-0000000000a1',
   'proj1', 'https://git.example/alice/proj1.git', '~/projects/proj1', 2),
  ('00000000-0000-0000-0000-0000000000c2', '00000000-0000-0000-0000-0000000000a2',
   'proj1', 'https://git.example/bob/proj1.git',   '~/projects/proj1', 2);
INSERT INTO fde_networks (fde_id, network_name, subnet, prefix_len, gateway, pool, state) VALUES
  ('00000000-0000-0000-0000-0000000000a1', 'fde-testfake-a', '10.200.9.0/29',  29, '10.200.9.1',  'default', 'allocated'),
  ('00000000-0000-0000-0000-0000000000a2', 'fde-testfake-b', '10.200.10.0/29', 29, '10.200.10.1', 'default', 'allocated');
-- ⚠ After migration 0019 (#246): ports of **non-released** port_allocations rows must fall within the global pool 22000–29999 and **must not repeat across FDEs** (`port_allocations_live_global_port_key`), otherwise 23514/23505 on the spot; only rows with `state='released'` may keep historical numbers in the 4000 range.
INSERT INTO port_allocations (id, fde_id, scope, project_id, run_id, port, role, hostname, url, exposure, state) VALUES
  ('00000000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-0000000000a1',
   'project', '00000000-0000-0000-0000-0000000000c1', NULL,
   22000, 'frontend', 'alice-p-22000.fde.test', 'https://alice-p-22000.fde.test', 'private', 'allocated'),
  ('00000000-0000-0000-0000-0000000000b2', '00000000-0000-0000-0000-0000000000a2',
   'project', '00000000-0000-0000-0000-0000000000c2', NULL,
   22010, 'frontend', 'bob-p-22010.fde.test',   'https://bob-p-22010.fde.test',   'private', 'allocated');
SQL
```

> Note: the minimal seed above satisfies the foreign keys and CHECKs of `users`/`projects`/`fde_networks`/`port_allocations` (schema.sql §2/§4/§9); the two `fde_networks` CHECKs `pool='default' ∧ prefix_len=29 ∧ subnet << 10.200.0.0/16` and `gateway = host(subnet)+1` both hold, and the active `hostname`s of the two `port_allocations` are globally unique (`port_allocations_live_hostname_key`) without conflict. **Triggering route publishing** additionally needs `route_outbox` + `route_revisions` rows (see §3.5; not repeated here), and this section's seed only proves the prerequisite path of the "dummy container + hand-written port_allocations" isolation/auth test.

Verdict: the dummy containers are reachable from the host (`docker run --rm --network host $CURL_IMAGE -s http://$FA_IP:4000` and `... http://$FB_IP:4000` both return the whoami echo), and the reconciler can use these rows to create/delete the corresponding Traefik routes (§3.5).

#### 2.2.4 Test-data cleanup conventions (hard rules)

- **Disposable containers/networks**: always `--rm` + `docker rm -f`/`docker network rm`, with a `-test`/`-$RANDOM` prefix in the name, and **never** colliding with the production stack's names (`station-db`, `fde-<name>`, `backend`).
- **Temporary DB**: after use, `docker rm -f` (`--rm` already guarantees it), **no host volume** (don't mount `/docker/fde-station/db`); the data disappears with the container.
- **Host bind mounts**: if an integration test needs materialization, write into a `$(mktemp -d)` temp directory injected (§2.1), **do not write `/docker`**; `rm -rf` at the end of the test.
- **Failure fallback**: test scripts use `trap '... cleanup ...' EXIT` so that even an assertion failure cleans up the temp containers/networks/directories; both CI and local keep a `docker ps -a` assertion of "no `station-test-*` leftover".
- **Cleanup assertion**: the last assertion of an integration test = the leftover check (`docker ps -a --filter name=station-test-` is empty, `docker network ls --filter name=station-test-net-` is empty).

#### 2.2.5 The semantic boundary of pre-flight `present` (#575)

The integration pre-flight's `observeHostPath()` / `waitForHostFile()` (`portal/integration/lib/e2e-preflight.mjs`) classifies a host path as
`present` / `missing` / `unreadable` (probe errors not in the table go through the `unknown` exit, which is not this section's topic). The reach of the `present` statement must be pinned down, otherwise later people use it as "everything is ready":

- **`present` commits to only two things**: the current host user can **traverse** every ancestor directory along the path (segment-by-segment `X_OK`), and can **read** this
  **known file name** (leaf `R_OK`). The verdict looks only at these two; it says nothing about anything else.
- **It does not commit to "enumerable"**: an ancestor needs only `X_OK`, not `R_OK`. "Can't list the directory" and "can't read a known path" are two different facts;
  using whether `readdir` runs as the pre-flight basis mistakes an otherwise-normal path into a blockage.
- **It also does not commit to "writable"**: pre-flight never probes `W_OK`. Whether it can be written into is a separate matter, and the pre-flight observer and the real writer are often not the same identity.

**Why ancestors don't include `R_OK` (don't include enumerability)**: a bind source directory is allowed to be exactly the `0o111` form (giving traversal, not enumeration), while the pre-flight ancestor
mask was historically written as "`R_OK` is required too", so such sources were misjudged as "unreadable" — the integration test reported a **false red** within 12–53ms saying "permission blocked"
(not a real blockage: the same known path was still readable at that moment). The one that relaxed the mask (ancestors require only `X_OK`, `R_OK` is required only for the leaf) was PR #567.
⚠ "Tightening it back while you're at it" looks more like defense, but in fact it puts that false red back into the repo: the cases pinning it are
`test/integration-e2e-preflight.test.js`'s `#575① A1` (ancestor `0o111`) / `A2` (ancestor `0o311`); both cells carry a real `chmod` fixture and an
`fsImpl`-injected twin (on a root machine, when the real-`chmod` half of a cell is unreachable the twin takes over; whether it skips is decided by a [measured] result, same caliber as the #570 writing in §2.2).

**Host all-green ≠ the container can write in**: pre-flight is an observation from the **host user**'s perspective, while the container-side materializer uses **a different UID/GID** (the in-container user
and the host user have different ids; [measured], a mixed scene appears in the same directory — "the directory is owned by the container user, the file is owned by root") ⇒ a host-side `present`
all-green cannot imply "that user inside the container can write into that directory". This one must not rely on inference — it needs a real-machine verdict:
`portal/integration/fde-userspace-write.mjs` (uses `docker exec --user <real in-container uid:gid>` to write a probe into that user's own directory,
reads it back with the same uid and compares, then takes a **uid that is not the owner of the directory** to run a reverse leg confirming "when it can't be written, it really does fail"), and the test face
`test/integration-fde-userspace-write.test.js` (first [measured] whether docker/the container exists, then decides to run or skip; you may not pass an injected version off as the real-machine version).

#### 2.2.6 Phase sub-test granularity for isolation e2e (#227.4)

The five isolation wp suites (`wp2a/wp3a/wp3b/wp5/wp6-llm-e2e.mjs`) used to be monoliths in which "each had only 1 top-level `test()`":
when they went red TAP always reported `# tests 1`, and you couldn't locate which phase blew up. The convention now: wrap the **phase blocks** inside the monolithic `test()` body into
`t.test('phase: <phase name>', async (t2) => { … })` sub-tests, **at least 3 per suite**, carved naturally along the section comments already present in the scripts
(e.g. build / up+migration / assertion groups). Effect: TAP reports `# tests N` (N = 1 top-level + each phase), and a red can be mapped directly
to a phase name.

- **The granularity serves localization, it does not judge semantics**: assertion content and order, `safe()`/`teardown()` semantics, isolation-env derivation, and the shared dev-stack red lines
  all stay **unchanged**; only the "shape" changes (one more sub-test layer), not the verdicts.
- **Teardown must stay at the outermost layer** (`t.after`): sub-tests won't run if an earlier phase fails, so wrapping teardown into a sub-test would leak the cleanup.
- **Don't wrap phase blocks that contain an outer `t.skip()`**: an outer `t.skip()` skips the whole suite, while a skip inside a sub-test only skips that sub-test — wrapping it changes behavior;
  such phases stay at the outer layer verbatim.
- **Keep cross-phase shared variables in the outer scope** (cookies / run id / paths / container names / binding, etc.): moving them into a sub-test makes later phases unable to reach them
  ⇒ behavior changes; when needed, promote a `const` to an outer `let` and assign it inside the phase.
- **Fail-fast guard** (aligned with wp2a's existing `step` caliber): an outer `let fatal = null`, the first line of each block `if (fatal) { t2.skip(…); return; }`,
  the body uses `try/catch` to store the first failure then `throw`; after the first phase fails, later phases **skip entirely** (don't keep running on a broken precondition). At the end `if (fatal)
  throw fatal` re-throws the failure to the original `catch` (the suites with a log dump rely on it to preserve the original behavior).
- **Structural gate (judges only shape, not semantics)**: `portal/integration/isolation-negative.mjs` reads the five sources and asserts
  that the number of occurrences of `t.test(` + `phase:` is **≥3** (first drop whole lines starting with `//`, `*`, `/*`; template strings and multi-line calls both count),
  the top-level test count is **exactly 1**, covering `test`/`it` ([measured] `it === test`) × bare call / `.only|skip|todo(` /
  `['only'|'skip'|'todo'](` — six forms (R3 adds computed properties, R4 adds `it` and `todo`; capped here; any later registration form is
  handled as "recorded on file", and the gate is no longer widened). **This gate deliberately does text-shape only**: it guarantees that "someone merging phases back into one monolithic `test()` will
  be caught"; it does not guarantee AST-level rigor (inline comments, block comments not laid out with `*`, and code-like text inside template strings may all be miscounted);
  upgrading to parse level would require a JS parser dependency, not worth it for a single shape gate — whoever changes it must state the reason clearly in #227.
- **This gate is run by `npm test`** (#227.4, verified now: previously neither `package.json` nor CI **referenced** `isolation-negative.mjs`,
  it was only mentioned in the docs ⇒ equivalent to no gate). The current chain: `node --test && check-integration-syntax && isolation-negative --strict`.
- **Changing the shape is not a substitute for actually running it**: passing the structural gate ≠ having actually run it; after a change, actually run at least one suite and keep the `phase:` names and `# tests N` from the TAP output verbatim as evidence.


---

## 3. Must-test checklist (mapped item by item to contract document sections)

> Each item gives: **contract basis (document section) → test action → command → expected output → pass criteria**. The network-isolation and authentication cases are **security regressions** (require real machines, see §4.2).

### 3.1 Network isolation (guards invariants 1/2; contract = topology §5.1/§6.1/§7 + env §5.3)

**Contract basis**: topology §6.1「分层防火墙模型」(layered firewall model) +「验收矩阵」(acceptance matrix), §7「连通矩阵」(connectivity matrix), §5.1「来源规则派生（唯一口径）」(source-rule derivation, the single source of truth); env §5.3's rule semantics share the same origin. The acceptance matrix (topology §6.1) has 6 rows in total and must be matched row by row, **no row may be skipped**:

> The commands below reuse the variables from §2.2.3 (`$FA_NET`/`$FA_GW`/`$FA_IP`/`$FB_IP`/`$CURL_IMAGE`/`$ALPINE_IMAGE`); run §2.2.3 first to complete image pull + network/fake-container/seed; to switch to another FDE network, just change `FA_SUBNET`/`FB_SUBNET` in §2.2.3.

| # | Case (maps to topology §6.1 acceptance matrix) | Command (runnable locally) | Expected output | Pass criteria |
|---|---|---|---|---|
| N1 | FDE → host `:443` (Traefik) reachable | Initiated from within the FDE network: `docker run --rm --network $FA_NET $CURL_IMAGE -sk -m 5 https://$FA_GW:443/` | TLS handshake succeeds (`-k` for self-signed), Traefik responds (404/routing response both acceptable, the point is **connection established**) | reachable (exit 0 or an HTTP response received) |
| N2 | FDE → host `:8080`/`:4000` (portal / LLM data-plane loopback) rejected | `docker run --rm --network $FA_NET $CURL_IMAGE -s -m 3 http://$FA_GW:8080/` | connection timeout/refused (no HTTP response) | rejected (curl non-0, `Connection refused` or timeout) |
| N3 | FDE → host publish `gitea:3000`/`mssql:1433`/`portainer:9000` rejected | `docker run --rm --network $FA_NET $CURL_IMAGE -s -m 3 http://$FA_GW:3000/` (1433/9000 same method) | timeout/refused | **all three ports rejected** (any reachable port = firewall rule not in effect, blocking failure) |
| N4 | FDE A → FDE B any port rejected (direct cross-bridge; **P2 multi-FDE acceptance**) | `docker run --rm --network $FA_NET $CURL_IMAGE -s -m 3 http://$FB_IP:4000/` | timeout/blocked (DOCKER-ISOLATION) | rejected (maps to topology §7「FDE A → FDE B 禁止」 (forbidden)) |
| N5 | FDE → internet HTTPS per egress policy | [measured] on the target environment (the egress policy is not implemented on this dev machine → not tested locally, see §5) | per the security team's policy (issue #3) | [measured] on the target environment |
| N6 | FDE → DNS reachable (netns `127.0.0.11`) | `docker run --rm --network $FA_NET $ALPINE_IMAGE nslookup github.com 127.0.0.11` or `getent hosts` | resolution succeeds | reachable (default embedded DNS) |

> Key implementation constraints (encoded as assertions, not just manual verification):
> - **N3 must cover all three host services** (`gitea:3000`/`mssql:1433`/`portainer:9000`) — this is a [measured] counter-example to topology §6.1「所有方案共同缺口」(a gap common to all designs); missing any one is a false pass.
> - **Source-rule derivation is the single source of truth** (topology §5.1): assert 「allow/deny rules come from the **exact `subnet`** values (`/29`/`/28`) of entries in `fde_networks` with `state ∈ {allocated,active}`, not from the `/16` aggregate pool」. Test: when `fde_networks` contains only `10.200.1.0/29`, `10.200.1.8` (same /16, different /29) accessing the internal API must be rejected by `ipAllowList` (Traefik 403).
> - **N2's `:8080` is a "loopback publish"**: portal publishes only `127.0.0.1:8080`, and an FDE reaching the gateway IP hits the host's non-loopback address, so it should never match the publish anyway; the firewall's fallback DROP catches the residual paths. Both layers together make this hold (topology §6.1 layering).
> - **Firewall fail-closed** (deploy §4.4 ④): when rules are missing or validation fails, append a fallback DROP (`10.200.0.0/16`, `10.201.0.0/16` tightened to host-local ports and DNAT, except 443); assert 「after clearing `STATION-INPUT`/`STATION-DOCKER-USER`, N2/N3 are still rejected」.

**Fake-container / fake-network preparation** (reuses §2.2.3): N1–N3/N6 need one `/29` + one whoami fake container; **N4 needs two `/29` + two whoami** (P2 multi-FDE acceptance; §2.2.3 already creates `-a`/`-b` together); N3's host services really exist on this dev machine (§1.3), but **[measured] on the target environment** still requires re-running on the target machine per topology §6.1.

### 3.2 Authentication and edge authorization (guards invariant 2; contract = portal §2.5/§2.7/§2.8 + topology §5.2)

> ⚠️ **P1 scope**: preview routing (`*.fde.<base>` forwardAuth + preview ticket/cookie) belongs to **P2** (deploy §7.2 — P1 does not deploy preview routing at all). Therefore §3.2's preview-ticket cases are **P2 acceptance**; P1's authentication acceptance covers only "portal's own session cookie" + "internal API token" + "the structural assertion that forwardAuth does not leak the cookie (if P1 wrote the fde-auth middleware but has no preview routing, then the P1 assertion is 'preview routing not deployed = fail-closed')".

**A. portal session cookie (P1)**

| Case | Command | Expected | Pass criteria |
|---|---|---|---|
| A1 unauthenticated access to the portal API → 401 | `curl -s -o /dev/null -w '%{http_code}' https://station.<base>/api/me` (or dev `http://station.localhost:8090/api/me`) | `401` + `{"error":{"code":"unauthorized"}}` | HTTP 401, code=`unauthorized` |
| A2 session cookie host-only (no `Domain`, `__Host-` prefix) | after login check `Set-Cookie`: `curl -sv -X POST .../login/totp ... 2>&1 | grep -i set-cookie` | production `__Host-fde_session=...; Secure; HttpOnly; SameSite=Lax; Path=/`, **no `Domain=`**; `HttpOnly` guards against XSS | cookie attributes match item by item (portal §2.5) |
| A3 the preview domain cannot receive the portal cookie | assert `Set-Cookie` has no `Domain` (A2 already covers it); requests to `*.fde.<base>` carry no `__Host-fde_session` | when the browser requests the preview domain, the `Cookie` header does not contain `__Host-fde_session` | packet capture / playwright network assertion (P2) |

**B. forwardAuth / preview ticket (P2 acceptance; contract = portal §2.7/§2.8)**

> Each case must answer "what code is returned" + "**does not leak the portal session cookie**". Use a whoami fake container as the upstream (echoing request headers), and assert the upstream receives **no** cookie.

| Case | Action | Expected return code + code | Pass criteria |
|---|---|---|---|
| B1 unauthenticated access to any `*.fde.<base>` | `curl -s -o /dev/null -w '%{http_code}' https://alice-p-4000.fde.<base>/` | `403` (`preview_ticket_required`; no ticket, no preview cookie) | 403, and **the response/upstream does not contain `__Host-fde_session`** |
| B2 hostname has no matching allocation | access `https://nope-p-4000.fde.<base>/` | `404` (`not_found`) | 404 (no entry in the route table = unreachable; on a real dev machine, a body carrying a #57 actionable hint) |
| B3 ticket expired / not found / malformed | `?preview_ticket=<expired/fake>` | `401` (`preview_ticket_expired`/`preview_ticket_invalid`) | 401 |
| B4 ticket already used (replay) | same ticket a second time | `403` (`preview_ticket_used`) | 403, replay protection |
| B5 ticket revoked | reuse after `revoked_at` is set | `403` (`preview_ticket_revoked`) | 403 |
| B6 ticket allocation mismatch | use A's ticket to access B's hostname | `403` (`preview_ticket_mismatch`) | 403 |
| B7 allocation released | access after releasing the allocation | `403` (`allocation_released`, portal §2.7 step 2) | 403 |
| B7b a same-name released history row shadows the live row (#275) | in the admin console move the preview block out and then **move it back to a previously-used range** (e.g. `22000→22030→22000`, leaving a live row + a released row for the same hostname coexisting), then click "Open preview" | **allowed** (`403 preview_ticket_required` without credentials; with a ticket `302`/`200`) — **not** `allocation_released` | issuing the ticket is still 201; the audit `grant_kind` is not `NULL` (the ticket branch really was exercised); `SELECT state,count(*) FROM port_allocations WHERE hostname='<preview host>' GROUP BY 1` shows both the live row and the released row |
| B8 forwardAuth failure → deny-all | access the preview after stopping portal (or pointing the forwardAuth address somewhere unreachable) | Traefik **rejects** (typically 503), **the request never reaches the upstream** | the upstream whoami has no access record (access log does not grow) + the client gets non-200-from-upstream |
| B9 does not leak the portal session cookie (across B1–B8) | inspect the preview response and the upstream | `__Host-fde_session` appears **nowhere** in the preview path; the upstream dev server never receives the portal cookie | portal §2.7 (forwardAuth always ignores the portal session cookie) |

**C. internal API token (P1; contract = portal §9.1/§9.2 + topology §5.2 chain ③)**

| Case | Command | Expected | Pass criteria |
|---|---|---|---|
| C1 no token | `curl -s -o /dev/null -w '%{http_code}' -X POST https://station.<base>/api/internal/claim` | `401` (`token_invalid`) | 401 |
| C2 wrong token | `-H 'Authorization: Bearer WRONG'` | `401` (`token_invalid`) | 401 |
| C3 revoked token | use a revoked / already-replaced `api_tokens` container token | `401` (`token_revoked`) | 401 |
| C4 source not in `ipAllowList` | access the internal API from a **non-FDE exact subnet** (e.g. the host's external network / another bridge, or a container in the same /16 but a different /29) | Traefik `403` (blocked by ipAllowList, **does not reach portal**) | 403, and nothing lands in `audit_log` (portal did not receive it) |
| C5 spoofed/duplicated `X-Forwarded-For` does not affect source determination | `-H 'X-Forwarded-For: 10.200.1.2'` accessing the internal API from outside the allowlist | still 403 (source is judged by remote address, topology §5 common conventions) | 403 (XFF does not change the determination) |
| C6 out-of-scope run (correct token, but the run is not this FDE's) | use alice's token to write bob's run | `403` (`run_ownership_mismatch`) or `404` (does not leak existence) | 403/404 (portal §9.13) |
| C7 a session cookie cannot call the internal API / a token cannot call the public API | cross-call | the two auth schemes are not interchangeable (portal §9) | 401/403 respectively |

### 3.3 File materialization (guards invariant 3; contract = user-space §4/§5/§6/§7/§8)

> Contract basis: user-space §5.1 (atomic write), §5.3 (manifest commit point), §5.5 (idempotent serialization), §6.1/§6.2 (UID/permissions), §7.3 (disk full / permission errors), §8 (rebuild idempotency). Tests use **temp-directory injection** (§2.1), never touching the real `/docker`.

| Case | Action | Expected | Pass criteria |
|---|---|---|---|
| M1 atomic write (no half-written file visible) | concurrently read the target file during materialization (the temp phase) | the reader sees either the **old complete file** or the **new complete file**, never a half-written/empty file (same-directory tmp+rename, user-space §5.1) | many concurrent reads, sha256 always equals the old or the new, no intermediate state |
| M2 cross-file consistency (manifest commit point) | one materialization batch changes `ports.json`+`manifest.json` at once, and the reader reads between the two renames | the reader detects a sha256 mismatch → re-reads and converges to the same generation (user-space §5.3) | the finally-read `ports.json.generation == manifest.generation` |
| M3 manifest generation is monotonic + does not increment when content is unchanged | re-materialize the same DB snapshot | generation unchanged, files byte-for-byte identical (user-space §5.5/§8.2) | the two outputs' sha256 are equal |
| M4 permissions/owner | `stat` after materialization | platform files root:root `0644`/`0444` (manifest `0444`); workspace directory `erix`(1000) `0770` (user-space §6.2, **no setgid**; the code passes `2770` but it lands on disk as `0770` — for the cause and 「为什么不是缺陷」 (why it is not a defect), see that section's 「为什么是 `0770` 而不是 `2770`」 (why `0770` rather than `2770`), issue #273) | match item by item |
| M5 re-materialization is idempotent after container rebuild | trigger a full re-materialization (user-space §8.1) | no content change → no rewrite, generation unchanged (§8.2) | file mtime unchanged + sha256 unchanged |
| M6 disk full (ENOSPC) | inject ENOSPC into the temp write | does not write a half file, keeps the previous version, marks `failed` + code=`disk_full` + writes the alert state to the database (user-space §7.3) | the previous version's file is intact + the failure state is queryable |
| M7 permission error (EACCES/EPERM) | the directory owner is set wrong / mount is read-only | alert immediately with code=`permission_denied`, retry via low-frequency reconciliation, no high-frequency blind retries (user-space §7.3) | the alert state is queryable |
| M8 path tampered (symlink) | replace the `.erix` directory with a symlink | refuse to write + alert `materialize_path_tampered` (user-space §6.3/§7.3) | does not follow, does not write, alerts |
| M9 the reader goes through the manifest (hard rule) | worker/agentd raw read vs verified read | raw reads are forbidden (user-space §5.4); the implementation must "manifest first → verify sha256 → then use" | code-review assertion (no raw-read path) |

> M6/M7/M8's "alert state": the alert **notification channel** is a P2+ deferred item (user-space §7.3), but `failed` + code are facts the materializer writes to the database, queryable already in P1. Assert "the state is persisted to the database"; do not require "an email/IM was received".

### 3.4 Crash recovery / idempotency (guards invariant 3; contract = runner §6/§7/§9 + schema.sql + model §2.8)

> Contract basis: runner §6.4/§6.5 (crash paths), §7.3/§7.5/§7.6 (event idempotency / spool / run_end), ~~§9.5 (revision CAS)~~ — retired (issue #640); schema.sql §5 (`run_events.client_event_id` unique), §8 (`run_queue` lease fields); ~~§5 (snapshot table single row, table name see the frozen baseline)~~ (removed by migration `0041`, issue #640 ⇒ the recovery surface is only `transcript_rounds` + `transcript_recovery_rows`); model §2.8 (Plan B recovery flow).

| Case | Action | Expected | Pass criteria |
|---|---|---|---|
| R1 kill agentd | `docker kill fde-alice` (agentd = the container's main process) | Docker `unless-stopped` brings it up; heartbeat lost 3 times (45s) → the 90s lease expires → re-claim (`resume:true`) → ~~resume from checkpoint~~ **resume from the ledger** (`transcript_rounds` + recovery rows; the snapshot path is gone with #640) (runner §6.4) | re-claimed under the same run_id before the run reaches a terminal state; `run_queue.attempts` +1; `resume=true` |
| R2 kill worker | kill only the worker process (agentd stays alive) | agentd `release` (`worker_crashed`) → immediate re-claim (`attempts++`, `resume:true`) (runner §6.4) | same as above, but the release is initiated by agentd |
| R3 container restart (whole container) | `docker restart fde-alice` | the new agentd scans the spool → retransmits un-acked events → re-claims and resumes (runner §7.5/§6.4) | the spool is not lost (on the HOME bind-mount persistent volume) + events are neither duplicated nor dropped |
| R4 duplicate batch (same `client_event_id`) | resend the same U3 batch | `INSERT ... ON CONFLICT (run_id, client_event_id) DO NOTHING`, the response is `stored < requested count`, `200`, no duplicate events are produced (schema.sql §5 + portal §9.4) | exactly one row for that `client_event_id` in `run_events` |
| R5 out-of-order batch | resend the batches for attempt N and N+1 out of order | per-event idempotent dedup; `seq` is assigned in arrival order and is **monotonically increasing** (since #502 **gaps are allowed**: stream-tier records do not consume a number + duplicate deliveries burn numbers); the logical order within a run is encoded by `client_event_id`'s `(attempt,count)` (runner §7.3) | no duplicate rows + `seq` monotonically increasing (**continuity is not required**) |
| ~~R6 a checkpoint with an old revision is rejected (CAS)~~ | **retired (issue #640)**: the U8/U9 endpoints are deleted ⇒ hitting them returns `404 not_found` (the regression assertion lives in `portal/test/http-runstate.test.js`) | ~~`409 checkpoint_stale`~~ | — |
| ~~U-旧 `saveRunState`/`loadRunState` + S-旧 `saveSessionRunState`/`loadSessionRunState`（`/runstate*`）~~ | **retired (issue #1347 slice B)**: the six `/runstate*` endpoints, hit with valid internal authentication, must return `404 not_found` (**not 500/405**); the criterion lives in `portal/test/http-runstate.test.js`; the four store methods `markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` are gone from the runner contract surface, and the `chat_sessions.engine_run_state` / `engine_run_state_status` columns were dropped by migration `0077` | ~~`204` / `409 lease_lost` / `run_state_status_corrupt`~~ | — |
| R7 expired-lease reclaim + `claim_token` fencing | let the lease expire (no renewal) → another agentd re-claims → the old agentd writes | the reaper reclaims the lease; any write with the old `claim_token` → `409 lease_lost` / heartbeat `lease_lost` (runner §4.2/§6.4) | the old write is rejected and does not pollute the DB |
| R8 spool full | fill the spool quota (256MB per run / 1GB per container ⚠️) and also fill the in-memory queue | events are not silently dropped, the run becomes explicitly `spool_full` (retryable) (runner §7.5 + portal §6.4) | the run failure code = `spool_full` |
| R9 spool corrupted (torn write) | make the last line incomplete | the scan truncates to the last complete newline, discards the incomplete trailing line, and alerts (runner §7.5) | does not crash, does not retransmit the partial line, logs an alert |
| R10 the sole producer of `run_end` | finish a run | the `run_end` event is **synthesized only by portal in the U2 terminal transaction** (the worker does not send run_end via U3, runner §7.6); that event's seq is the run's maximum | exactly one `type='run_end'` row for the run in `run_events`, and its source is the U2 terminal transaction |
| R11 terminal barrier | write to U3/run-state after the terminal state | `409 run_terminal` (portal §9.6/§9.13) | no further writes after the terminal state |

### 3.5 Route publication (guards invariant 2; contract = topology §5/§8 + schema.sql `route_outbox`/`route_revisions` + model §2.5)

> Contract basis: topology §8 「路由发布预算与收敛机制」 (Route publication budget and convergence mechanism) (debounce / atomic replacement / keep the previous version on failure / reload SLO), §5 (one router+service per allocation); schema.sql §9 (`route_outbox` state machine + `route_revisions` head); model §2.5.

| Case | Action | Expected | Pass criteria |
|---|---|---|---|
| T1 `route_outbox` → Traefik dynamic config end-to-end | write an outbox row → the reconciler consumes it → inspect the file provider file | generates a `fde-<name>-<port>` router+service (backend = container IP:port), file provider reload (topology §5/§8) | the config file contains the expected router/service, and Traefik takes effect (`curl` reaches the fake container through Traefik) |
| T2 debounce / batch coalescing | write multiple outbox rows continuously within a 200ms window | aggregate the same-batch revisions and generate the whole config in one pass, not a per-row reload (topology §8) | reload count < outbox row count (log/counter assertion) |
| T3 atomic replacement + keep the previous version on failure | generate to a temp file → schema validation → `mv`; inject a validation failure | on failure keep the previous-version file (do not roll back to empty/half-written); `attempts < max` returns to `pending` and retries with backoff (topology §8 / model §2.5) | after failure the old config still takes effect + the outbox row returns to `pending` |
| T4 stale revision discarded (latest-wins) | a late-arriving old revision row for the same aggregate | `revision < head` is discarded, not published (schema.sql §9 comment + model §2.5) | no stale-version route is produced |
| T5 stale tombstone discarded | an old `op='delete'` tombstone for the same aggregate arrives late | discarded (latest-wins) | an already-upserted active route is not mistakenly deleted by the stale tombstone |
| T6 orphan processing reclaim | create `state='processing' AND lease_until < now()` | the reaper reclaims it to `pending` (attempts+1) (schema.sql §9 comment) | does not deadlock, returns to publishable |
| T7 the `active` trigger does not republish routes | forward-auth allowing triggers `allocated→active` (spec §8.6) | the upgrade does not write outbox and does not republish routes (spec §8.6 「不触发路由重发布」 (does not trigger route republication)) | no extra outbox row / no reload |

### 3.6 API contract (internal U1–U12; contract = portal §9 + runner §4/§5 + schema.sql)

> **This document does not redefine the contract**: the request/response/error codes of U1–U12 take portal §9.2–§9.13 as the single source of truth (runner §4.2 is the same source). What this gives is only "how to hook up the contract tests, and which codes each endpoint must test".

#### 3.6.1 Error-code unification (the 400 vs 422 conclusion)

The `validation_failed` of the internal channel and the public endpoints is **unified to `400`** (end of portal §9.13 「✅ 已统一」 (already unified) + §1.2). The contract tests must explicitly assert:

| Assertion | Expected |
|---|---|
| invalid payload → | `400 validation_failed` (**never 422**) |
| resource not owned → | `403 run_ownership_mismatch` or `404` (does not leak existence, portal §1.2/§9.13) |
| token wrong/revoked → | `401 token_invalid` / `401 token_revoked` |
| lease mismatch → | `409 lease_lost` |
| write after terminal state → | `409 run_terminal` (an idempotent hit counts as success, portal §9.13) |
| ~~checkpoint with an old revision → `409 checkpoint_stale`~~ | **retired (#640)**: `checkpoint_stale` is no longer produced by any path on this site (both the table and the endpoint are gone); an old agentd hitting it gets `404 not_found` |
| 5xx / network → | unbounded exponential-backoff retry (on the agentd side, portal §9.13/§4.5) |

#### 3.6.2 U1–U12 contract-test matrix (minimum must-test set)

> Take the 「错误」 (Errors) table of each endpoint in portal §9 as authoritative; the table below is the **minimum set of idempotency/error branches each endpoint must cover**, implemented one row at a time as `node --test` cases (against real HTTP or an in-process stub, see §2.1/§2.2).

| Endpoint | Must-test idempotency / error branches |
|---|---|
| U1 claim | `400` (capacity/hold_ms out of range), `200`/`204` (long polling), re-claim conditions (lease expired / attempts<max / user_id routing, portal §9.3) |
| U2 state | the legal-transition table row by row + `409 invalid_transition` + a repeated terminal state with the same payload `200` (`idempotent:true`) / a different payload `409 run_terminal` (portal §9.6) |
| U3 events | an empty batch `200 {stored:0,seq_first:null,seq_last:null}`, a duplicate batch `stored < requested count`, `400` (over the limit / non-object payload / malformed format), terminal state `409 run_terminal` (portal §9.4) |
| U4 heartbeat | per-run lease renewal `renewed` / `lease_lost` (the reason value), revocation via `401 token_revoked` (not 200 `revoked:true`, audit #34 F-C), `stop_run_ids` fallback (portal §9.5) |
| U5 transcript | same round same body `200 {inserted:false}` / different body `409 round_conflict` / different dedupKey `409 round_conflict` (portal §9.7) |
| U6/U7 load/recall | pagination `next_cursor` (the U6 run scope = the round number; the S1 session scope = an opaque string `<round>:<append_seq>`, portal §9.8b), the U7 `501 not_implemented` degradation (P1 may return 501, portal §9.7). ⚠ the `400 response_too_large` listed in older text **does not exist** (`grep -rn response_too_large portal/src` has zero hits; there is no size gate on the read side, see the portal §9.7 correction) |
| ~~U8/U9 checkpoint~~ | **retired (#640)**: the four `/checkpoint*` endpoints, hit with valid internal authentication, must return `404 not_found` (**not 500/405**); the criterion is in `portal/test/http-runstate.test.js`; the table was removed by migration `0041`, and the real-DB case is in `portal/test/migrate-fresh-db.test.js` |
| ~~U8′/U9′ `/runs/:runId/runstate*` + S5/S6 `/transcript/:key/runstate*`~~ | **retired (issue #1347 slice B)**: erix-agent ≥ 0.42 no longer reads/writes run-state ⇒ the endpoints are deleted and return `404 not_found`; **U2 `PUT /runs/:id/state` (`setRunState`) stays** — it is the only authoritative writer of `runs.status`, and `runs.run_state` keeps carrying the host knobs `host_max_rounds` / `host_review_only` / `host_coach` | ~~`204` / `400 validation_failed`~~ | — |
| U10/U11 approvals | a duplicate creation returns the original ticket `200`, `409 approval_expired` for a late decision, U11 polling (portal §9.10) |
| U12 release | the `requeued`/`failed_max_attempts`/`cancelled` three branches + duplicate-release idempotency + `409 lease_lost` (portal §9.11) |

#### 3.6.3 Integration with `erix-agent`'s `contract-tests`

> Contract anchor: runner §1.3 "contract tests | `erix-agent/contract-tests` | `package.json:23-27` exports; `test/contract/index.js` exports `transcriptStoreContract` / `modelConfigProviderContract`". **This package only exports `.` / `./tools` / `./contract-tests`**, and a deep-path import is rejected with `ERR_PACKAGE_PATH_NOT_EXPORTED`.

Integration steps (**the earlier "current `erix-agent` is not yet installed" in this document is stale**; verified on 261128: both the root `package.json` and `runner/package.json` pin `erix-agent` `0.34.0` (bumped the same day, #895; it was 0.33.0 when this was written), and three contract suites are already running ⇒ row 4 of the §5 table is corrected in sync; the commands below are kept as a reproducible recipe for "re-verifying the export surface after an upgrade"):

```bash
# 1) install and pin (**the version pin defers to reading the `erix-agent` field of `package.json` / `runner/package.json` now**; this document does not hardcode a version number; spec §14/§13.2)
ERIX_AGENT_VERSION="$(node -p "require('./package.json').dependencies['erix-agent']")"
npm install "erix-agent@$ERIX_AGENT_VERSION"

# 2) verify the export surface (only these three entrypoints are allowed)
node --input-type=module -e \
  "import('erix-agent/contract-tests').then(m => { console.log(Object.keys(m).sort().join(',')); })"
# the expected output contains: transcriptStoreContract,modelConfigProviderContract (read now on 261128 at **0.34.0**: this subpath exports 12 contracts in total, both names are among them ⇒ the expectation holds; 0.33.0 measured the same way is also 12 and the list is unchanged word for word; `erix-agent/tools/jail` still reports `ERR_PACKAGE_PATH_NOT_EXPORTED`)

# 3) a deep-path import must be rejected (negative assertion)
node --input-type=module -e \
  "import('erix-agent/tools/jail').then(() => process.exit(1), e => { console.log(e.code); process.exit(e.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED' ? 0 : 1); })"
# expected output: ERR_PACKAGE_PATH_NOT_EXPORTED (exit code 0)
```

Integration landing points (**mark each item "integrated / not integrated", the criterion is the import points read from within the repo, not the intent of this document**):

- **store adapter contract test** (✅ **integrated**: `runner/test/store-contract.test.js` and `portal/test/transcript-store.test.js` both `import { transcriptStoreContract } from 'erix-agent/contract-tests'`): use `transcriptStoreContract` to run **this platform's HTTP store adapter** (implementing the current methods of `TranscriptStore`, mapped to portal internal U5–U7 and the run-state endpoints; **U8/U9 (run snapshot) was retired with #640**, runner §9.1). How to run: start an in-process stub implementing these endpoints (§2.1 fake), point the adapter at the stub, and have the contract test assert method by method. **This verifies that "our adapter satisfies the upstream store interface semantics", not the portal's business logic**.
- **config provider contract test** (❌ **not integrated ⇒ a real gap**: `grep -rnw modelConfigProviderContract` has **0 hits** across all `*.js`/`*.mjs`/`*.ts`/`*.vue` files in `portal/`, `runner/`, `test/`; it is named only in this document and in the table of [`design/runner-integration.md`](design/runner-integration.md) §1.3 (the number of mentions in a document changes as this document itself is edited, so do not copy the number — the criterion is that `grep -rnw` above) ⇒ what those places state is an **expectation**, not the current state; ⚠ the engine side **does have** this export, on 261128 the `erix-agent/contract-tests` export surface read at 0.34.0 contains `modelConfigProviderContract` (this subpath has 12 contracts, the list is unchanged word for word from 0.33.0→0.34.0) ⇒ what is missing is **this site not running it**, not the upstream lacking it). What to fill in: use `modelConfigProviderContract` to run the result of parsing **this platform's materialized `config.json`** (top-level key `slots` + placeholder key + `endpoint=https://llm.<base>/v1` + the `default/audit/fold` three slots, user-space §4.3.2) through `createJsonFileModelConfigProvider` — assert that the three slots parse, the placeholder key is readable (the real key is injected by Traefik, zero credentials inside the container, runner §11.1). This site **already uses** that provider (`runner/worker.js` imports `createJsonFileModelConfigProvider`); it just has not run the upstream contract suite ⇒ the gap is "the assembly is not pinned by the upstream semantics", not "the feature is not done".
- **other already-integrated suites** (not registered in this document before): `runner/test/file-tools-contract.test.js` runs `fileToolsContract` (issue #228), and `runner/test/tool-result-envelope-contract.test.js` runs `toolResultEnvelopeContract` ⇒ the criterion is the `import ... from 'erix-agent/contract-tests'` in these two files. A counterexample: `engineApiContract` is no longer integrated by this site (after `portal/src/display-projection.js`, see the note in `portal/test/engine-upgrade-299.test.js`).
- **CI integration**: spec §13.2-6 "`erix-agent/contract-tests` should be integrated into CI (required for a long-running host)" — the landing point is a subset of `npm test` (the `contract-tests` directory), executed together with the all-green gate. ✅ already satisfied: the three suites named above are all within `node --test`'s root discovery surface (`runner/test/*.js` and `portal/test/*.js`), run with `npm test` (`ci.yml` step ②).

### 3.7 Browser verification flow (playwright MCP → screenshot → vision MCP; guards invariant 2, the P1 acceptance main path)

> Global §2.2/§2.3: Playwright MCP screenshot → vision MCP reads the image to confirm. Tool names carry the `playwright_` / `vision_` prefixes; screenshots land in `/docker/playwright-mcp/` (the default instance, a host path). The acceptance steps for SSE `Last-Event-ID` disconnect resumption are in §3.7.2.

#### 3.7.1 The standard three-step browser verification

```text
① navigate: playwright_browser_navigate { url: "http://station.localhost:8090" (dev) or https://station.<base> }
② snapshot / interaction: browser_snapshot to confirm elements → browser_click/browser_type/browser_fill_form to walk the flow
③ screenshot + read the image: browser_take_screenshot { filename: "p1-login.png" }
   → vision_playwright_screenshot { path: "/home/node/.playwright-mcp/p1-login.png", question: "Does the page show the login form?" }
   (or read the host path directly /docker/playwright-mcp/p1-login.png: vision_analyze_image)
```

Pass criteria: vision returns confirmation that "the expected UI elements/copy/state appear"; the console has no fatal errors (`browser_console_messages` filtered by `error`); the key requests succeed (`browser_network_requests` filtered by 5xx).

**A project's own Playwright instance is not the default instance — the parameter names differ** ([measured] 261012; on 261214 `docker ps` re-confirmed that the container is still there, the MCP calls themselves were not re-run that day): clicking / typing take **`target`** (not `ref`), `browser_console_messages` **requires** `level`, `browser_network_requests` **requires** `static`, `browser_take_screenshot` **requires** `scale` (only `css` / `device`). Writing the default instance's parameter names against a project instance (`<project>_playwright`; the station one on this machine is `erix_station_playwright`) errors out on every call.

**The P1 acceptance main path (corresponding to the §15 P1 row of the spec)**, one screenshot + one vision confirmation per step:

| Step | Assertion (vision reads the image to confirm) |
|---|---|
| Login (local account + TOTP) | login form → two steps → enter the project list |
| Create a project | form → a project card appears (including the allocated port/URL, taken from `PortAllocation.url`, the frontend does not concatenate) |
| Conversation | send a message → SSE word-by-word / tool-card animation (`assistant_delta` → `tool_use`/`tool_result` cards) |
| Stop | after stop the run converges to `termination.reason="aborted"`, the UI shows it as stopped |

#### 3.7.2 SSE `Last-Event-ID` disconnect-resumption acceptance steps

> Contract: portal §5.2 (the `id` field is always equal to `seq`; on reconnect, carry `Last-Event-ID` to re-emit the events with a seq greater than it; with no `Last-Event-ID`, the first connection does not re-emit). Acceptance is split into two layers:

**API layer (curl, fast, scriptable)**:

> The cookie name switches with `COOKIE_PROFILE` (env §10 / portal §2.5): `prod` → `__Host-fde_session` (`Secure`), `dev-http` → `fde_session_dev` (`Secure=false`). The commands below use `prod` as the example; during development-period http joint-debugging, switch to `fde_session_dev` and change the protocol to http.

```bash
# 1) open SSE, record the event seq (use curl -N to grab the first few lines)
curl -sN -H 'Cookie: __Host-fde_session=<token>' \
  'https://station.<base>/api/sessions/<sid>/events' | head -5
# expected: the data lines contain increasing seq, id: <seq>

# 2) after disconnect, reconnect with Last-Event-ID and verify the re-emission
curl -sN -H 'Last-Event-ID: 128' -H 'Cookie: ...' \
  'https://station.<base>/api/sessions/<sid>/events'
# expected: first re-emit all historical events with seq>128, then switch to the live stream (portal §5.2 第 2 步)

# 3) boundary: Last-Event-ID > last_seq → 404; less than the archive retention → 410 replay_unavailable (currently not triggered, see portal §5.2 注)
curl -s -o /dev/null -w '%{http_code}' -H 'Last-Event-ID: 999999999' .../events
# expected: 404
```

**Browser layer (playwright + vision, simulating EventSource auto-reconnect)**:

```text
① playwright opens the conversation page, using browser_evaluate to create an EventSource('/api/sessions/<sid>/events'),
   collect the received seq into window.__seqs
② use browser_evaluate to disconnect the EventSource (close()), wait 1s then rebuild (EventSource automatically carries Last-Event-ID)
③ browser_evaluate returns window.__seqs, assert: no duplicates, **after the rebuild no already-confirmed seq is lost** (the seq received after reconnect
   are all > the maximum before disconnect). ⚠ **you must not assert "no gaps / seq is continuous"** — since #502 gaps are legal (the stream tier does not consume a number +
   duplicate deliveries burn a number), taking continuity as the criterion is a false red (for the wording see `docs/data/model.md` §1.12 and portal.md §5.1).
④ screenshot + vision confirms "the conversation bubbles are complete, with no missing segments"
```

Pass criteria: `seq` is **monotonically increasing with `UNIQUE(session_id, seq)` as the backstop** (**continuity without holes is not required**, a gap is not a lost event), the re-emission loses nothing
(after reconnect it continues from after the break point, and does not drop events already persisted to the DB), no duplicates. **The client must not use gaps as the reconnect trigger** (the
#25 ruling in portal.md §5.1; after #502 it is an even harder fact: otherwise every run with streaming output would be misjudged as losing events → a reconnect storm).

---

### 3.8 Container process-model smoke test (guards invariant 1; contract = deploy §6.2 + runner §2.4/§11.3)

> Corresponds to B7 (agentd killing a worker across UID requires `CAP_KILL`), B12 (a single init, not double init) and #1290 (the worker must run with an **empty capability set**). Run after the real-machine stack (bring up one FDE container); locally a fake FDE image (containing the `station-agentd` binary) can pre-verify.

| Case | Command (real-machine FDE container `fde-alice`) | Expected | Pass criteria |
|---|---|---|---|
| S1 single init | `docker inspect fde-alice --format '{{.HostConfig.Init}} {{.Path}}'` | `Init=true` and `Path` is `station-agentd` (**not** `tini`) | no double init (deploy §6.2/§1) |
| S2 zombie reaping | after starting a background process inside the container and letting it exit: `docker exec fde-alice ps -ef` | no `<defunct>` / `Z` state residue | tini reap (deploy §6.2 note) |
| S3 cross-UID kill (B7) | claim a run; agentd (UID 1001) sends `SIGTERM`→`SIGKILL` to the worker (UID 1002) on stop/lease_lost; `docker exec fde-alice ps -o uid,pid,cmd` confirms the worker has exited | the worker process is terminated, exit code reasonable, no `EPERM` log | agentd holds `CAP_KILL` as an **ambient** capability (deploy §6.2 note: `entrypoint.sh` execs `setpriv --ambient-caps=+setuid,+setgid,+kill` -- there is no `prctl(PR_SET_KEEPCAPS)`/`capset()` step in the implementation; failure means `EPERM`, needing a switch to same-UID/supervisor model) |
| S4 worker capability set is empty (#1290) | while a run is in flight: `docker exec fde-alice sh -c 'p=$(pgrep -f -n "erix/worker.js"); grep -E "^Uid\|^Cap" /proc/$p/status'` | the `Uid` line shows 1002 and `CapPrm`/`CapEff`/`CapAmb` are all-zero; `CapBnd` stays at whatever Docker handed in (`0xe0` in practice) | `spawnWorker` execs through `setpriv --inh-caps=-all --ambient-caps=-all --no-new-privs` (deploy §6.2 note / runner §11.3). A non-zero `CapEff`/`CapAmb` means the worker can `setpriv --reuid=0 id` back to container root -- that was the measured symptom #1290 fixes, and shell children inherit it. Do **not** require `CapBnd=0`: narrowing the bounding set needs `CAP_SETPCAP`, which the container does not grant |

### 3.9 LLM mock gateway for P1 conversation acceptance (deploy §7.3)

> Integration conversations verify the real product path via LiteLLM's native `mock_response`, without accessing a real upstream LLM.

| Case | Action | Expected | Pass criteria |
|---|---|---|---|
| L1 request sent | via the admin-console API create a LiteLLM credential/mock model and bind it to the FDE; the worker sends `/v1/chat/completions` through Traefik | LiteLLM's native mock response returns the assistant message, run `finished` | the request passes through the real routing and key-injection chain |
| L2 model allowlist | using the FDE virtual key, request a selected model, an unselected model, and `/v1/models` | selected model 200; unselected model 403; the list contains only allowed models | WP6 e2e |
| L3 zero real credentials | inspect the runner config, the container environment, and the LiteLLM test credential | the FDE holds no real upstream credential; the test credential contains no real key | deploy §7.3 red line |

---

## 4. Acceptance verdicts and gates

### 4.1 Conditions for "P1 delivery complete"

P1 delivery complete = all of the following hold simultaneously (for the historical context of P1 see §1.4):

1. **Syntax/unit tests all green**: `node --check` 0 errors + `npm test` all green (§1.2.1/§1.2.2).
2. **Temporary-stack integration passes**: §2.2's `psql -f schema.sql` runs on an empty DB + integration tests (DB constraints/routing/materialization/lease CAS) pass, and the temporary-resource cleanup assertion passes (§2.2.4).
3. **P1 real-machine main path works**: spec §15 P1 row "login→create project→conversation→tool card→stop" works via playwright + vision (§3.7.1), screenshots are readable, no fatal console errors.
4. **P1-scope security regression passes**: the locally-runnable N1–N3/N6 from §3.1 + §3.2 C (internal token) + §3.4 R4/R7/R10/R11 pass on a real machine (R6 has retired with #640 ⇒ no longer a pending item, see the criteria in that §3.4 row; the items §4.2 deems "must be on a real machine"; N4 belongs to P2).
5. **Contract tests wired in**: §3.6.3's `erix-agent/contract-tests` runs through (store adapter ✅ wired in; config provider ❌ **not wired in ⇒ this item is only half satisfied today**, the criteria and what to add are in §3.6.3's "wiring landing point"), and the negative assertion that deep-path imports are rejected passes (✅ currently reproducible: `node --input-type=module -e "import('erix-agent/tools/jail').then(()=>process.exit(1),e=>console.log(e.code))"` ⇒ `ERR_PACKAGE_PATH_NOT_EXPORTED`).

> ⚠️ **Whether P1 includes preview/real LLM (pending decision-maker confirmation)**: per deploy §7.2 it is settled that **P1 excludes** the preview iframe, multi-FDE, and the **real LLM gateway** (belonging to P2/P3); **P1 conversation acceptance uses a mock gateway with no real credentials (deploy §7.3 + §3.9)**. Therefore:
> - **If following "P1 excludes preview/real LLM"** (the current doc's finalized stance): §3.2 B (preview ticket), the full "multi-FDE" version of §3.1 N4, and real LLM injection (topology §4-L7) **are not part of P1 acceptance**, belonging to P2/P3; P1 only needs to guarantee the single point "undeployed preview route = fail-closed" (`*.fde.<base>` with no route → 404/unreachable), and the conversation path uses §3.9's mock assertions.
> - **If the decision-maker re-judges "P1 includes preview"**: promote §3.2 B and §3.5 T1 (preview route end-to-end) into P1 acceptance, and require first signing off the preview ticket TTL (60s ⚠️) and the preview-session (server-side `expires_at`) TTL (15min ⚠️) (portal §2.8 ⚠️). **If "P1 includes real LLM"**: promote topology §4-L7's real-LLM-injection acceptance (A subnet gets the alice key / B subnet gets the bob key / a forged Authorization header is overwritten / no matching source 404, topology §10 evidence 8) into P1, and a real LLM gateway (LiteLLM) is needed — this introduces a "real LLM quota" dependency (§5), which the decision-maker must explicitly accept.

### 4.2 Which tests must run on a real machine (unit tests alone are not enough)

| Category | Why it must run on a real machine | Landing point |
|---|---|---|
| §3.1 network isolation (N1–N3/N6) | verify the real behavior of docker networks / host firewall, which unit tests cannot simulate | N1–N3/N6 can run in local development; N4 belongs to P2; N5 [measured] on the target environment |
| §3.2 authentication (B/C) | Traefik forwardAuth/ipAllowList/XFF is real middleware behavior | real Traefik + portal stack |
| §3.5 route publication (T1–T3) | file provider + reload is real Traefik behavior | real Traefik |
| §3.7 browser verification | rendering / SSE disconnect resumption is real browser behavior | Playwright MCP + vision MCP |
| the full topology §6.1 acceptance matrix | the target environment's host-service facts (gitea/mssql/portainer) | **[measured] on the target environment, ticked item by item** (topology §6.1) |

**Unit tests alone suffice for**: pure logic (§1.2.2) — pure functions other than the SQL semantics of seq allocation, idempotency-key format, hostname grammar, revision CAS, manifest validation, exposure-matrix verdict, error-code mapping.

### 4.3 Handling on failure (block the merge vs. file an issue)

| Failure type | Handling |
|---|---|
| **Syntax / unit-test failure** | **block the merge** (global §3.2 hard gate) |
| **Integration-test failure** (DB constraints / CAS / idempotency / cleanup residue) | **block the merge** (breaks invariant 3) |
| **Security-regression failure** (§3.1 N1–N4, §3.2 B/C, §3.5 T1–T3) | **block the merge** (breaks invariant 1/2, a security red line) |
| **Contract-test failure** (erix-agent contract-tests) | **block the merge** (store/config incompatible with upstream = the engine cannot run) |
| known missing external dependency (LLM quota, target-environment egress policy, DNS-01) | **file an issue + explicitly mark [unverified]**, no false pass (§5) |
| `⚠️ pending decision-maker confirmation` parameters not signed off (TTL/capacity/spool quota, etc.) | accept against the doc's current intended values + **file an issue for the decision-maker**, do not block the merge (parameters are intended values, not correctness gaps) |
| non-critical UI blemish (a minor layout issue read by vision) | **file an issue**, do not block (but "the main path does not work" still blocks) |

---

## 5. Known untestable / not-yet-tested (avoid false pass)

| # | Item | Why not tested yet | Disposition |
|---|---|---|---|
| 1 | **Real LLM quota / invocation** (P3) | needs a real LLM gateway + upstream quota; the P1 conversation uses a **mock/test gateway with no real credentials** (deploy §7.3, the container still holds only a placeholder key + `endpoint`, no `LLM_DEV_*` variable) | P1 uses mock/placeholder to assert "the request is sent, error-code mapping (`rate_limited`→429, `checkpoint_failed`) is correct" (§3.9); the real quota is accepted in P3 |
| 2 | **Target-environment network policy (egress control)** | external dependency (security team, issue #3), not implemented on the local dev machine | N5 (FDE→internet) [measured] on the target environment; "changing the endpoint has no effect" (P3 acceptance) depends on the security team's policy, and degrades to audit + alert when not implemented (spec §11.4) |
| 3 | **a real virtual key injected by the LLM overwrites the forged header** (topology §4-L7/§10 evidence 8) | only in P3 are `llm-gateway` + the LLM-injection route deployed (deploy §7.2) | belongs to P3 acceptance; not tested in P1 (no false pass) |
| 4 | **config provider contract not run** (`modelConfigProviderContract` has 0 users on this site) | the export **does exist** on the engine side (as of 261128, reading 0.34.0's `erix-agent/contract-tests` export surface includes it; 0.33.0 also includes it), but no test on this site uses it ⇒ what this doc previously wrote ("`erix-agent` dependency not installed") is outdated (both the root and `runner/package.json` pin `0.33.0`; the three suites `transcriptStoreContract` / `fileToolsContract` / `toolResultEnvelopeContract` already run within the `npm test` surface) | explicitly marked **[unverified]**: it can turn "tested" only after adding "run the config provider contract that materializes `config.json`" (landing point and criteria ⇒ §3.6.3); do not let "other suites are green" masquerade as this one being green |
| 5 | **server-side TTL [measured] for the preview ticket / session grant** (60s/15min ⚠️) | parameters pending decision-maker confirmation (portal §2.8) | measure by value after sign-off; before sign-off only test the directional assertion "rejected once expired", not specific seconds (PR #998's real-machine leg [measured] both directions over a 60s stress window: idle reaching TTL → `401 preview_session_expired`; meanwhile each pass-through refreshed `expires_at` to now+TTL) |
| 6 | **full multi-FDE isolation** (30-FDE scale) | P2 (deploy §7.2 "multi-FDE"); P1 is single-FDE | P1 only tests the topology isolation of "single FDE + fake container"; the 30-FDE scale / batch offboarding belongs to P2 |
| 7 | **DNS-01 / real certificate / VPN-only / public-internet reachability** (env §1/§2/§3 🕓 deployment phase) | deployment-phase matters, not needed for P1 development | during development use hosts/localhost workarounds + self-signed/http; during deployment, probe per env §9 then [measured] |
| 8 | **alert notification channel** (email/IM) | deferred to P2+ (user-space §7.3 / spec §14) | only assert "the alert **status** is queryable in the DB", not "the notification is received" |

> Principle (writing discipline): **all the above items are explicitly marked [unverified] / deferred, never written as "passed"** — especially cases like §3.1 N5 and §5-3 (LLM injection) that require the target environment / a real gateway.

---

## 6. ⚠️ Pending decision-maker confirmation

### 6.1 Items in this doc pending decision-maker confirmation (written per the doc's current intent, no new values invented)

| # | Item | Current intent (quoted) | Impact |
|---|---|---|---|
| 1 | whether P1 includes preview/real LLM | excludes preview/real LLM; the conversation acceptance uses a mock gateway (deploy §7.3) | §4.1 branch |
| 2 | preview ticket TTL / preview-session (server-side grant) TTL | 60s / 15min (`expires_at` idle-rolling; since #997 the cookie carries no `Max-Age`) (portal §2.8 ⚠️) | §3.2 B, §5-5 |
| 3 | lease / heartbeat / event batching / backpressure / spool quota / capacity | 90s/15s/250ms·2KB/10000·4MB/256MB·1GB/4 (env §11.1 + runner §15 ⚠️) | §3.4 R7/R8 |
| 4 | whether the materializer outbox reuses `route_outbox` or adds a new table | ✅ finalized: add `materialize_outbox` + `materialize_revisions` (A7, does not reuse `route_outbox`, schema.sql §9 / model §1.22) | landing point of §3.3 materialization tests' outbox |
| 5 | argon2id parameters / password length / TOTP enforcement | `m=19MiB,t=2,p=1` / ≥12 / enforced (portal §2.9.4 ⚠️) | §3.2 A |

---

## 7. Cross-references

| Topic | Location |
|---|---|
| global testing / browser conventions | [`~/projects/AGENTS.md`](../../../projects/AGENTS.md) §2.2/§2.3/§3.2 |
| main spec (phasing / invariants) | [`fde-platform.md`](design/fde-platform.md) §15 / §8 |
| network isolation and the acceptance matrix | [`topology.md`](design/topology.md) §5.1/§6.1/§7/§8/§10 |
| authentication and preview ticket/cookie | [`portal.md`](api/portal.md) §2.5/§2.7/§2.8/§5 |
| internal endpoints U1–U12 | [`portal.md`](api/portal.md) §9; [`runner-integration.md`](design/runner-integration.md) §4 |
| file-materialization contract | [`user-space.md`](design/user-space.md) §4/§5/§6/§7/§8 |
| crash recovery / idempotency (~~/checkpoint~~ retired with #640) | [`runner-integration.md`](design/runner-integration.md) §6/§7/§9; [`model.md`](data/model.md) §2.8 (§1.11/§2.9 are the historical wording) |
| route publication / reconciler | [`topology.md`](design/topology.md) §5/§8; [`schema.sql`](data/schema.sql) §9; [`model.md`](data/model.md) §2.5 |
| P1 deployment scope / firewall / migration | [`deploy-contract.md`](design/deploy-contract.md) §3/§4.4/§7/§8 |
| deployment variables / runtime parameters | [`env.md`](env.md) §0/§5/§10/§11 |
| upstream contract tests | [`runner-integration.md`](design/runner-integration.md) §1.3/§16 |
