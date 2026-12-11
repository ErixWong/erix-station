# CI and GHCR Release Runbook (issue #235)

> **Language:** English · [简体中文](ci-release.zh.md)

> Audience: main agent / ops. Covers `.github/workflows/ci.yml` (quality gates + image build verification) and
> `.github/workflows/release.yml` (tag → three GHCR images + digest manifest).
> Does not replace: `docs/design/deploy-contract.md` (what it should be), `docs/env.md` (parameter semantics),
> `docs/ops/deployment-2026-10-10.md` (what the actual deployment became).
>
> Three hard rules: **① use only the single `ubuntu-latest` runner (matrix is forbidden); ② image names are all lowercase;
> ③ disable provenance/sbom when pushing, so the digest can be matched against the deploy host's `docker image inspect .Id`.**

---

## 1. Trigger Scope Table

| Trigger | What it runs | Expected minutes order of magnitude (Linux `$0.006/min`) |
|---|---|---|
| ~~`pull_request`~~ | **Removed (261125)**: a PR no longer triggers any CI (§1.1); the gates rely on local `npm test` | 0 |
| ~~`push` (main)~~ | **Removed (#783)**: the same content tree was already verified on the PR (PR checks run on the merge ref), so running again after merging into main is pure duplication | gates burned 3–5 min for nothing / images 3–15 min (this column is the pre-removal scope) |
| `push` (tag `v*`) | `release.yml`: version check + build the three images and push to GHCR + digest manifest | 15–25 min (the FDE image is large and the push dominates; GHCR bandwidth is currently free) |
| `workflow_dispatch` (ci.yml) | the gates; when `build_images=all`, the three-image build verification is added | same as above |
| `workflow_dispatch` (release.yml) | `tag` is filled in by hand, running exactly the same release flow as a tag push | same as above |

### 1.1 CI No Longer Triggers Automatically (261125 user ruling)

**CI runs only on manual `workflow_dispatch`**: ① `node --check` + ② `npm ci` + `npm test`
(the root discovery rules already include `runner/test/*.test.js`), about 40–60 seconds. **Which commands `npm test`
actually runs is defined by `scripts.test` in `package.json`** (this document does not copy the list; a copied list
always drifts); since #1025 the chain adds two documentation gates: `check:doc-map`
(every tracked `*.md` must be registered in `docs/README.md`, and the repository root `README.md` must not reference
snapshots whose status column is marked 📌) and
`check:doc-lang-pairs` (an English document inside the whitelist must have a same-named `.zh.md` mirror, and the two
language-switch lines at the top must name each other).
**Neither a PR nor a push triggers it anymore** ——
in a single-person repository the same set of commands takes 20 seconds locally, so there is no need to occupy a round
of runner minutes on every push.
The gates rely on a local `npm test` before committing; CI is a re-check tool that runs only when you want it.

It does **not** run the real database tests, the frontend typecheck+vitest, or the image build —— they became manual,
locally or before a release:

- Real database tests: `npm run check:ci-legs` (requires `TEST_DATABASE_URL`, see §4.1)
- Frontend: `cd portal/frontend && npm run typecheck && npm test`
- Images: `workflow_dispatch` with `build_images=all` (§4)

**Why it was cut**: on 261125 a single day measured 60 rounds / **342 minutes** (a private repository counts against the
free quota, and going over stops the runs outright); 24 of those rounds were "running the same tree again after merging
into main" (removed in #783); within the remaining 5–8 minutes per round,
only the root unit tests ever actually caught a defect. Red appearing so often that nobody takes it seriously anymore
is a cost dearer than slowness.

**Two rules that must still be kept** (regardless of speed): if main has advanced before merging, merge main into this
branch first and let CI go green once; **a red PR is not merged**.

1. (Step ①) `node --check` scans every git-tracked `*.js` / `*.mjs` (currently **252** files, measured 2026-11-10;
   counted with `git ls-files -- '*.js' '*.mjs'`;
   the repository is `type: module`, `node --check` resolves according to the type in `package.json`, and ESM files
   measured rc=0).
2. (Step ①′) **Run-identity diagnostics**: `id -u` / `id -g` / `id` / `uname -a` (no `continue-on-error`, no `if: always()`).
   Why this step exists: the outcome of ownership-class assertions depends entirely on the uid/gid of the runner process
   (see §8 item 1);
   with these four lines you no longer have to guess "who the runner is today".
3. (Step ②) root `npm ci` + `npm test` → **2001 items / 1997 pass / 0 fail / 4 skipped** (rc=0; measured 2026-11-09 on `main@91e748a`) 〔#462 certificate-chain integrity +27: `tls-cert.test.js` 23→38 / `tls-api.test.js` 16→26 / `tls-assets.test.js` 8→10; the C1–C7 decision table / `selectLeaf`+`describeChain`+`parseCertificateChain` / M2 chain depth / S4 stat + copyFile only / same-name different-key pseudo-chain; 6 mutations all red on the named cases. Original accounting 1905/1901〕 (**`#456` M2 +4** (root **1901 → 1905**, all of it `tls-api.test.js` ⑪~⑭ for `POST /api/admin/tls/inspect`: valid ⇒ 200 + a six-key whitelist for `cert` and the response contains no PEM / omitting `keyPem` ⇒ `keyMatches:null` / not a pair ⇒ **200 and `keyMatches:false`** (not 400) 
   / **zero side effects** (on-disk snapshot, ledger, audit, `tlsLive`, and the write statements all unchanged)); **the main agent ran 7 mutations, all red on the named cases** (clear the textarea / `coverage` does not participate in disabling / the DTO passes through `keyPem` / the expiry check hardcoded / inspect returns `publicKeyPem` / the inspect handler writes to disk on the side / the adminHost row highlighting breaks);**`#456` admin console certificate lifecycle M1 (backend) +37** (root **1864 → 1901**, runner 473 and frontend 1106 unchanged): new `portal/test/tls-cert.test.js` 23 (PEM/private-key parsing, public-key pairing, **a wildcard matches only one level**, CN ignored when a SAN is present, rejects expired, rejects when it does not cover `adminHost` and the details name the missing domain, `confirmDomains` must not exceed what the certificate covers, fingerprint shape, `/proc/net/route` gateway parsing, the three verify states live/mismatch/unreachable)
   + new `portal/test/tls-api.test.js` 12 (the HTTP layer: GET with no certificate ⇒ `configured:false` and no throw / PUT valid ⇒ both files land on disk with **key mode 0600** + `tls.yml` rewritten + ledger + audit **containing no PEM** / does not cover the domain ⇒ 400 and **zero byte change on disk** / private key does not pair / expired / backup into `certs/prev/` (meta contains no PEM) / rollback and 404 `tls_no_previous` / the three verify states injected / **the response key set is exactly the whitelist** / rejects above 64 KiB)
   + `migrations.test.js` +1 (the 0027 table and columns); **the main agent ran 6 mutations, all red on the named cases** (drop the coverage check / key written 0644 / do not materialize `tls.yml` after upload / wildcard relaxed to multiple levels / DTO puts `keyPem` back / PEM stuffed into the audit), and additionally ran verify end to end with **a real certificate and real network** (the `live` fingerprint identical character by character, a wrong fingerprint ⇒ `mismatch`, a dead port ⇒ `unreachable`);
   **`#450` A2 host gate +5** (root **1859 → 1864**, runner **473 unchanged**, frontend **1072 → 1106**): `portal/test/http.test.js` 4 cases (`GET /api/site` yields the two base URLs including the 443-without-port form / **public** (200 with no cookie) / **zero secrets** (exactly two response key sets) / non-GET ⇒ 405) + `portal/test/routes.test.js` 1 case (the **rule evaluator**: on the admin console entrypoint `/api/site` hits `admin-auth` rather than `admin-deny-api` — the invariant that the allow surface and the exclusion list are **complementary item by item**)
   + the allowlist assertion in `must-change-password.test.js` synced. **The main agent ran 5 mutations, all red** (removing the loop guard from `hostGate` ⇒ 6 red / turning fail-open into always-skip ⇒ 1 red / widening the `isAdminPath` boundary ⇒ 1 red / `parseSiteInfo` allowing a missing `adminBaseUrl` ⇒ 1 red / removing `/api/site` from the deny exclusion list ⇒ 4 red); **`#450` standalone admin console entrypoint A1 +26** (base point `41e76b0` measured **1833 / 1829 / 0 / 4** ⇒ **1859 / 1855 / 0 / 4**, net +26 = the 26 new `test()` added across four test files: `tls-assets` 8 + `routes` 9 + `config` 7 + `deploy-env-defaults` 2;
   runner 473 unchanged, frontend 1072 unchanged (this ticket touches zero bytes of frontend) (root **1811 → 1859**, runner **473 unchanged**, frontend **1072 unchanged** (this ticket touches zero bytes of frontend); new `portal/test/tls-assets.test.js` 8 cases (generated only when both files are present / removing the stale `tls.yml` whenever either is missing / an empty file counts as missing / a read failure does not throw / the generated artifact **contains no private key body**, only the path / swapping the certificate ⇒ the fingerprint changes (the reload handle)
   / YAML quote escaping) + `portal/test/routes.test.js` +7 (the three admin console routes `adminsecure`+`admin.<host>`+`tls:{}`+priority, the two deny rules with `noop@internal`, the `admin-deny` 404 and the always-refused RFC 5737 netblocks, an empty allowlist ⇒ the middleware is neither generated nor attached, non-empty ⇒ item-by-item equality, **`adminsecure` is absent from the preview routes' entryPoints** (converse: only those four exist on the admin console entrypoint) + the admin console section may be omitted / invalid values fail-closed, `rebuildRoutes` with both certificates present ⇒ materialized in the same round and the two route sets never mix + a broken certificate surface ⇒ routes are published as usual and only TLS degrades)
   + `portal/test/config.test.js` +7 (adminHost default / explicit override / blank / 6 invalid shapes all fall back and warn, adminPublicBaseUrl's 443 without a port) and `portal/test/deploy-env-defaults.test.js` +2 (**one source of truth for the port in three places**: the static file's `adminsecure.address` literal / the compose interpolation default / the code default — changing any single one alone turns it red, because `${VAR}` **is not interpolated** under `--configFile` and `station-edge` is `network_mode: host` with no ports that could follow the env). **The main agent ran 6 mutations, all red on the named cases** (`admin-api` removes `tls:{}` / deny priority 300→150 / an empty allowlist still generates the middleware / the fingerprint hardcoded / a missing certificate does not remove the stale file / an invalid adminHost does not fall back);
   the worker ran 3 more (a preview route attached to the admin console entrypoint / deny does not block `/api/admin` / a single file still generates `tls.yml`). On real hardware (a throwaway `traefik:v3.7.13` + the real generated artifacts + an nginx backend logging every request to the access log): the isolation matrix 13 cases, deny **0 rows hitting the backend**, certificate swap without a restart (`CN=admin…` ↔ `TRAEFIK DEFAULT CERT`), `ADMIN_IP_ALLOWLIST` 403/200 two states, broken down); **`#451` host-injected AGENTS.md hierarchy chain +22** (root **1767 → 1789**, runner **451 → 473**, zero bytes in the frontend and `portal/**`): new `runner/test/agents-md.test.js` **20 cells** (chain order from outside in / the three scope tiers / a missing file produces no empty section / sha256 de-duplication / single-file and whole-chain truncation / symlink escaping / EACCES / non-regular file / whitespace / the subdirectory index ≤5 and carries no body / **determinism (timestamps forbidden)** / the semantics of the four header lines / cwd not under home / no blocks ⇒ empty string / **an unusable argument must never throw** / wiring lock ③)
   + the two wiring locks in `runner/test/system-prompt.test.js` and the pointer case **turned at equal strength** ("read it before starting work" → "already injected with this run"; **the 8 rule words, the forbidden words and the `0.0.0.0` assertion not changed by a single character**). The main agent ran 10 mutations, all red on the named cases; **`#341` the read-side fold resolves the `partOf` chain +5 (1 line of product code, the rest is tests)**: `transcript-fold.test.js` +4 (a chained three-fragment fold folds back into 1 aggregate / a chain of length 3 with four fragments resolves back at every hop / character-by-character comparison against upstream + a byte snapshot with no chain / **a source-level sentinel** — once the fragmenting branch of upstream `message-rows.js` adds `parts.set` it turns red, **and red there is a prompt to remove the gate, not a regression**), `session-view-fold.test.js` +1 (the projection surface is threaded through;
   ⚠ it asserts both "the card carries `resultPreview`" and "folds back into 1 aggregate", and **the gate-removal mutation is triggered only by the latter** — do not use the former as evidence that the chain was resolved); **`#339` characterization corrected + a fixture sentinel +10 (test-only, zero product code)** (root **1378 → 1388**, runner 323 unchanged, zero bytes in the frontend): new `portal/test/session-view-resume-carrier.test.js` 10 cases —— turning "two carriers in the same round ⇒ two tool cards" into the opposite verdict, pushed to its end: **the mechanism holds, reachability does not** (on the dev real database the two carrier rows with `HAVING count(*)>1` = 0 rows;
   62 sessions of production projection with 0 duplicates; the 0.22 `resume-manager.js` same-round mutual-exclusion guard; the 0.23 `orchestrator.js` writes `:resume` with `messages: cloneState(resumeEngineText)`, collecting only direction hints/achieved advisories and no `tool_use`) ⇒ reclassified from "a defect to fix" to "a pinned sentinel", **not fixed** (adding read-side drop logic for a zero-reachability surface only introduces the risk of "silently dropping content"). Pinned positively that "the real 0.23 shape yields exactly 1 card" (the comment names which upstream file to check first when it turns red);
   the degenerate surface pinned to shape A as measured (2 cards, same `call_id`, **the view key collides too** ⇒ `toolCalls[].key` is a positional key and must not serve as the dedup criterion), carrier selection on both sides, the ordinary crash case where only the `:resume` carrier exists, the bottom line that no content is dropped when a carrier is missing, **the grouping key is `round`, not `run_id`** (every fixture has `run_id: null`), the secondary key for row order. The carrier rule was filed into `docs/design/conversation-state.md` §6: **each round takes the first candidate in row order**, ⚠ the secondary key is **`created_at`, not `append_seq`** (`compareTranscriptRows` reorders stably;
   on a clock rollback the carrier follows `created_at`), and **this is a choice introduced here for the per-row projection — upstream `foldLedgerMessages` does not recognize carriers** ⇒ the next slice (engine read-path fold) must reuse `planFold`. Also fixed one self-contradiction in the docs: `portal.md` §9.8b row order previously said `round ASC, created_at ASC` (conflicting with the S1 paragraph of #338, and identical `created_at` values on rows cannot be deterministically recovered) ⇒ corrected to `round ASC, append_seq ASC`. **The main agent ran 3 mutations, all red on the named cases**: reversing the secondary key of `compareTranscriptRows` ⇒ 3 red (including "the row-order secondary key");
   changing the no-carrier branch of `planFold` to drop rows ⇒ 2 red (this file's bottom-line case + the field-by-field equality case against #337 and upstream); a fixture mutation (deleting the `tool_result` row in `shapeB`) ⇒ 3 red. ⚠ The first fixture mutation **did not match the text ⇒ zero file change, 33/33 all green**; per §8.24 it had to first prove `git diff` actually changed, then re-run to get the red. The worker ran 5 more, one of which was a mutation of **the criterion itself** (changing the duplicate criterion to `(run_id, round, call_id)` ⇒ not turning red = false green ⇒ the criterion is dead;
   the hard criterion must be `(round, call_id)`).; **`#338` session transcript paging no longer drops rows +9** (root **1369 → 1378**, runner **321 → 323**, frontend 640 unchanged): the old cursor carried only round and used `round > cursor` strictly greater ⇒ when a page boundary cut inside a round, that round's remaining rows were **permanently skipped** (with 0.23 multiple rows per round turned "same round across pages" from an extreme case into the norm); the consequence is not "a few rows missing" but that `tool_use` in the sequence built by the engine's `foldLedgerMessages` is never settled ⇒ `validate_messages` throws `invalid_messages` (a stable cut point, retries useless)
   ⇒ **the session turns into a brick**. The cursor became an opaque string `<round>:<append_seq>` (`http.js` passes the string through verbatim + shape validation `^[0-9]+:[0-9]+$`, invalid ⇒ `400 validation_failed` + `details.field=cursor`, **zero new error codes, deliberately no compatibility with the plain-number legacy cursor**: the only consumer, agentd, only returns the string portal handed it); `append_seq` is a bigint ⇒ kept a string throughout on the JS side, cast `::bigint` only on the SQL side;
   `append_seq` **does not enter the returned record** (zero change to the engine-visible shape); **zero DDL** (`EXPLAIN` measured: the row-value comparison is absorbed as an Index Cond by the existing `transcript_rounds_session_append_idx`); on the agentd side `encodeURIComponent(cursor)` + one warn when `pages > 1` (pure observability, does not enter `run_events`). Tests: the P1 criterion = **full equality of the ordered sequence** (the union of multiple pages with `limit=3` vs. a single full page compared item by item by `[round, dedupKey]`, **not comparing counts/sets**)
   + P2 a half round across pages + negative cases with invalid shapes (including an empty string ⇒ **deliberately tightened** to 400) + P3/P3b the agentd three-page stub and "a single page issues no extra request" + the new `portal/test/transcript-keyset-wiring.test.js` source-level guardrail in three directions (the SQL predicate / the http passthrough / the agentd return); `fake-internal-pool` **adjudicates by SQL text** (the keyset predicate goes the keyset path, the legacy predicate goes the legacy semantics)
   — keeping only the keyset branch would let the mutation "change back to `AND round > $2`" be papered over by the fake into a **no-op**, and the row-dropping bug could never be reproduced in unit tests. The run-scoped legacy `getTranscript` was **deliberately left unchanged** (`UNIQUE (run_id, round)` ⇒ a round is always one row, structurally no paging across it; and it is reachable only on a version mismatch). Along the way two **nonexistent** claims in the docs were deleted ("a single response has an 8MB cap / `400 response_too_large`" — `grep -rn response_too_large portal/src` yields zero hits;
   the size gate exists only on the write side at 1.5MB ⇒ `413 payload_too_large`). **The main agent ran 3 mutations, all red on the named cases** (each first proved to change exactly 1 line and to genuinely change behaviour): dropping `append_seq` from `ORDER BY` ⇒ exactly 1 case red on the re-anchored order-preserving guardrail; `append_seq` leaking into the returned record ⇒ exactly 1 case red on P1; relaxing the cursor shape to accept plain numbers ⇒ exactly 1 case red on the negative case. **Real-hardware A/B (the same real database, the same session, 7 rows over 3 rounds)**: before the fix (the deployed v0.1.24)
   the union of three pages with `limit=3` was **5 ≠ the single page's 7**, and what got permanently skipped was `:msg:1:2` and `:engine:round:1`; after the fix (a locally built image temporarily replacing the digest pin) the cursor shape was `2:1074`, the union of four pages **7 = 7 ordered full equality**; a mixed-version smoke test (new portal + the old v0.1.24 FDE container) with one real run ⇒ `finished / judge_done` ⇒ the opaque cursor is naturally compatible with the old agentd's "return it verbatim". **Known cost**: the last page must also return a cursor even when non-empty ⇒ every `load` to the end costs one extra empty-page round trip (under keyset, `rows.length < limit` is a reliable end-of-data signal and it could be omitted;
   left for a later ticket); **`#337` engine upgrade erix-agent 0.22.0→0.23.0 + read-side fold +28** (the upgrade part: the pin + three version tripwires (including the third one, `terminationReasons.spec.ts`, not named by the task ticket), zero change to product behaviour, `src/providers/**` and `src/loop/termination.js` byte-identical under `diff -r`, the nine values of `termination.reason` unchanged character by character ⇒ only the version number chased; the fold part: the new `portal/src/transcript-fold.js` (a single source of truth, `foldLedgerRecords` and `foldTranscriptRows` sharing the same `planFold`)
   + wired in at the **choke point** of `projectSessionMessages` (the site's only consumption point, pinned by a source-level guardrail); the new `portal/test/transcript-fold.test.js` **+20** (the 15→16 branch is compared **field by field by file path** against the real upstream artifact `node_modules/erix-agent/src/store/message-rows.js`'s `foldMessageRows` (the deep-path import is itself the tripwire) + 4 behaviour pins: no message rows ⇒ **returns the input itself (the `===` same reference)** / a non-array returned as is / a pure function (the input is never rewritten, the carrier is a new object)
   / the default semantics of `keyOf`); the new `portal/test/transcript-fold-wiring.test.js` **+5** (both directions: the choke point that should fold must fold, and the pre-write surface — `transcript-store.js`'s `load`, the two point-lookup probes, plus the single-row point lookup `session-text.js#fetchInputTextByMessageId` — **must not fold**, and the fold module has exactly one consumption point); the new `portal/test/session-view-fold.test.js` **+3** (**test-first**: real 0.23 `runToolLoop` output → rows assembled in the production column shape (`run_id: null`)
   → `projectSessionMessages`; before the fix `resultPreview`/`isError` were both absent ⇒ the card degraded to `…`; after the fix they come back and `toolCalls.length` **adds no duplicates**; the old 0.22 ledger output byte-for-byte unchanged). **The main agent ran 4 mutations**: ① removing the choke-point wiring ⇒ **exactly 1 named red** (the real-0.23-ledger case, `resultPreview` back to `undefined`); ② flattening the round number (`round → 0`) ⇒ **6 red** (grouping and carrier recognition fail together);
   ③ folding before sorting ⇒ **8 all green** ⇒ so it first proved itself not a no-op (under two-carrier input, the carrier attribution of both this site and upstream varies with input order) ⇒ characterized as "sort before folding" currently not load-bearing; the comment is a statement of intent, not a contract; ④ removing the `messages.length === 1` guard from the `partOf` merge ⇒ **19 all green = a real coverage gap** (upstream `message-rows.js:137` has the same guard but no fixture reaches that branch)
   ⇒ **the main agent added a fixture itself** (a fragment row carrying two messages ⇒ not treated as a fragment, the body is still laid out), and replaying the same mutation after adding the test ⇒ **exactly 1 red on the new case**. Zero bytes in `runner/` and the frontend ⇒ runner 321, frontend 36 files/640 unchanged.; **`#333` engine upgrade erix-agent 0.20.0→0.22.0 +49** (root **1292 → 1341**, runner **311 → 321**, frontend **35 files / 601** unchanged (the baseline was pushed up from 33/585 by #334, this ticket changes nothing in the frontend);
   the new helper `portal/test/fake-transcript-rounds.js` (**+1**: `**/test/**/*.js` counts a helper as one item, an existing rule of §8.14) = a real-database behaviour simulation of `transcript_rounds` (a partial unique index + `ON CONFLICT DO NOTHING` ⇒ zero rows and `rowCount 0`; missing `ON CONFLICT` ⇒ throws the real database's 23505 verbatim; a key collision reads back **the record actually stored** rather than empty; `MAX(round)` on an empty table ⇒ null), wired into four fakes (`llm` / `message-precheck` / `message-model-precheck` / `session-stop-queued`)
   — the old rule made INSERT always "yield a row" and reads always return empty ⇒ **the first pre-write falsely reported a conflict** (`existingFingerprint=sha256:0000…`), and 10 root tests were red at the time of the upgrade; the new `portal/test/transcript-round-dedup-conflict.test.js` **+6**: **behaviour-level** idempotence/conflict adjudication for the two internal round write endpoints (U5 `putRound` and the engine round record's real path `putSessionRound`) (drifting only the top-level `ts`/`round` ⇒ idempotent, no new row, no overwrite;
   genuinely changing the body / reordering arrays ⇒ `409 round_conflict` + two fingerprints + `differingFields`) — ⚠ **neither direction was red before** (making `samePayload(...)` always true or always false left `internal.test.js`+`transcript-store.test.js` at 98 pass 0 fail) = a real coverage gap; only after adding tests did the mutations each turn red: **always-true ⇒ 3 "should be 409" cases red, always-false ⇒ 3 "should be idempotent" cases red**; the new `portal/test/transcript-payload.test.js` **+15**: this site's fingerprint implementation compared **character by character** against the **real upstream artifact** `erix-agent/src/store/transcript-dedup.js` (not in the package's exports surface, imported by file path as a tripwire): 11 payload pairs + circular references + non-object leaves + differing field names + the three fallbacks of `recordKey`;
   mutation: stuffing one more field into the exclusion table ⇒ **3 red**; the new `portal/test/session-view-judge-control.test.js` **+6**: the 0.22 engine control text (`meta.source === 'judge-control'`) stays out of the transcript surface + two upstream behaviours pinned as-is (a projected control message with the **user** role is **also marked `synthetic:true`** ⇒ the body never leaks into the UI anyway; the `meta.source` of the **assistant** role **is wiped** by projection ⇒ the host side deliberately adds no guard it cannot catch);
   mutations: removing the host guard ⇒ **exactly 1 red** (an honest conclusion: it is a redundant guard, load-bearing only when a turn is fed directly); switching to **whole-row judging** ⇒ **2 red** (including the forced-final one, proving "judge per message" is pinned); the new `runner/test/judge-done-advisory.test.js` **+4**: a **real `runToolLoop`** exercising `judgeDoneAdvisory` (including the `false` control and the "not passed = upstream default false" control + the precondition "judge is genuinely invoked";
   ⚠ it must go through **2** tool calls — the interception threshold is `count >= judgeIntervalRound` and the counter **starts at 0, and is only +1'd when it actually audits**, so a single call degrades into the end_turn judge branch ⇒ the false-green shape where the advisory is always 0); the remainder is the M2 pre-write idempotence cases plus the growth of the bundled contract suite itself.; `#114` deployment-surface default alignment **+2** (new file `portal/test/deploy-env-defaults.test.js`: the interpolation default of `ERIX_SESSION_AUTO_TITLE` in the compose must be `0` + **two-way consistency** (feeding the compose default into `loadConfig` must equal the code default with no env fed ⇒ a fork of the kind "the docs say default off, the deployment surface defaults on" now has a machine criterion;
   that `-1` line originated in the #88 revision `125eae9`, and when #114 changed the code default it missed this line ⇒ on any compose deployment "default off" had never actually taken effect). **The main agent ran the mutation: setting the compose default back to 1 ⇒ 2 cases all red** (both criterion directions are correct))); (`#322` the auto-rename **wiring** fix **+3** (new file `portal/test/session-auto-title-wiring.test.js`: a source-level lock on the two-hop wiring (`http.js` ⇒ `setRunState` must carry `config: ctx.config`;
   `finishRun` ⇒ `scheduleAutoTitle` must carry `config`) + pinning the consequence of the real-hardware A/B itself (a config missing the network key ⇒ the request goes to `http://127.0.0.1:4100/…` = the address that gives ECONNREFUSED inside the container; with `llmGatewayAdminUrl` ⇒ it goes there). **The main agent ran 2 mutations each exactly 1 case red on the corresponding one**: removing the `config` of `scheduleAutoTitle` (= the v0.1.20 defect recurring verbatim) ⇒ red at hop ②, `http.js` failing to pass it ⇒ red at hop ①;
   real-hardware evidence: on v0.1.20 the auto-rename never actually called the model, the A/B run inside the portal container = `null`/79ms vs `助手能力与交付说明`/1472ms)); (the baseline, on 2026-10-20 locally on the `fix-261020-06-322` branch (base point `59172a1`) **re-run by the main agent**; `#322` **+1 net** (portal `session-title.test.js` **+10**: auto generation goes through `title-llm.js`, the input collapses whitespace and truncates to 500 characters, degradation ① no live binding ⇒ not a single request sent, degradation ② gateway 5xx / network error / timeout all degrade silently and are never rethrown, the cleaning rule shares its source with manual renaming, an empty text from upstream does not write an empty title, the compatibility surface of the `title` field (passed by the container it is still ignored), two structural locks (you must not hand-roll fetch/timeout/`max_tokens`/URL inside `session-title.js`;
   on the portal side there is exactly one construction point for "sending one conversation"); runner `session-title.test.js` **deleted −9** (that duplicate implementation removed wholesale) ⇒ root net +1, runner 320→311; **the main agent ran 3 mutations, all red on the named cases**: changing `return null` inside `catch` to `throw err` ⇒ exactly 1 named red (degradation ②); adding a separate `max_tokens: 512` + `new AbortController()` inside `session-title.js` (behaviour unchanged, purely structural)
   ⇒ exactly 1 red (the structural lock); reviving `runner/lib/session-title.js` ⇒ exactly 1 red (my rewritten "single source of truth" lock, asserting the file must not exist). ⚠ **One mutation I got wrong was redone**: the first attempt used "hand-rolled fetch" as the mutation and produced a syntax error ⇒ a file-level failure (`pass 0`), which is not a behaviour mutation (the converse of "before a non-red you must prove the mutation is not a no-op": **before a red you must also prove the red comes from behaviour/structure, not from the file failing to run**);
   also the cross-path lock from `#315` was **rewritten** accordingly (not deleted): the value still pinned 512 + manual and auto sharing the same constant + `runner/lib/session-title.js` must not exist; on 2026-10-20 `fix-261020-04-314-318-325` (base point `63420f9`) the accounting: `#318`+`#325` **+5** (`portal/test/llm.test.js` 73→78: the write-side `CONTEXT_WINDOW_MIN = 65_536` boundary trio (`65536` accepted / `65535` and `2048` refused, pinned for both POST and PATCH, `details={field,reason,min,value}` and the message field by field)
   + the **ordering criterion** ("window 1000 + cap 500" must report `context_window/too_small` rather than the 1/4 cap error of `max_output_tokens`, at both entrypoints) + **#325 normalization** (what reaches the gateway is a number, not the caller's original value: `"262144"` ⇒ `262144`, including the mirror's `metadata.context_window` and the double-write bound to it, `max_output_tokens`; genuine decimals / 0 / negatives / non-numeric strings refused; **fields not present in the PATCH are not normalized back**)
   + not one of the existing 1/4 cap and `TOKEN_FIXTURES` cases loosened (only the window values that were "merely the denominator" were moved to ≥ the lower bound, and the one cell whose reason #318 changed was synced); **the main agent ran 2 mutations, all red on the named cases**: removing `window < CONTEXT_WINDOW_MIN` ⇒ 2 named reds, writing the caller's original value back into `model_info.context_window` ⇒ exactly 1 red (the #325 one); **one narrowing of the ticket (approved)**: `context_window: null` is not a lower-bound criterion — it is the existing spelling of "leave blank" in the create form, and refusing it would block "creating a model with no window configured";
   the copilot audit's claim that "null is an invalid value" examined the shape surface of `positiveIntOrNull()`, which does not conflict with "this field is allowed to express being unconfigured"); #315 appended **+19** (new file `portal/test/llm-chat.test.js`, an injected fake fetch, offline and never hitting a real model: the two URL forms / **the request body must carry `max_tokens` with a default of 512** / a timeout must yield 502 and never hang / 409 when unconfigured / upstream 5xx ⇒ 502 / the return value and error text contain no plaintext key / and the convergence invariant that inside `portal/src` only `llm-chat.js` constructs `chat/completions`;
   **the main agent ran 3 mutations**: removing only the request-body field ⇒ 19 red, removing the field together with the pre-send assertion (= the very root of the #315 defect) ⇒ 3 red, a timeout that yields no final state ⇒ 1 red); `#315` **+1** (`portal/test/session-ai-title.test.js`: the request body must carry `max_tokens` + **a cross-path lock** (reading `runner/lib/session-title.js` and comparing `maxTokens: 512`, changing one side turns it red); the main agent ran 2 mutations, all red on the named cases: deleting the `max_tokens` line ⇒ exactly 1 red (the request-shape one), changing only the portal's number ⇒ exactly 1 red (the cross-path one);
   this ticket touched only comments in `runner/` ⇒ the frontend and runner counts unchanged), `#316`+`#317` unifying the metadata shape semantics **+10** (the same `TOKEN_FIXTURES` table mirrored on both sides: runner `llm-models.test.js` +6 (entry normalization in `parseHeartbeatModels`: numeric strings / integral floats ⇒ positive integers, genuine decimals / `≤0` / `NaN` / `Infinity` / non-numeric strings ⇒ **the whole key is not written**, including a threading case with a **real `runToolLoop` + real `computeBudget` gate**: `context_window` stored as a numeric string ⇒ the request body carries `max_tokens` and does not emit `model_metadata_missing`)
   + portal `llm.test.js` +3 / `llm-reconcile.test.js` +1 (the effective value on the read side and **the value downlinked by the heartbeat** pass the same `positiveIntOrNull()`); also **one existing rule tightened**: `floor(a positive ctx/4)` ⇒ `floor(a positive integer ctx/4)`, a genuine decimal window no longer yields a fallback value (aligned with the runner; the write-side 1/4 cap itself not changed by a single character, it merely reads the window through exactly this criterion ⇒ a genuine decimal is refused on the write side as "no window", reusing the existing code `reason:'context_window_missing'`, **zero new error codes**);
   **the main agent ran 4 mutations, all red on the named cases** (first proving each mutation changes exactly 1 line and genuinely changes behaviour): reverting the runner normalization to "drop all strings" ⇒ 3 red, flooring the genuine decimal on each side ⇒ 4/2 red each, not normalizing the heartbeat downlink ⇒ exactly 1 red; additionally the main agent **disproved one piece of the worker's evidence** ("values historically stored as numeric strings are compatible ⇒ the legacy data really exists" — that comment came from this very batch `42cb24c`;
   the `context_window` of all 6 deployments in the dev production set are integers, zero instances ⇒ the comment rewritten to "the write side does not validate the type ⇒ it can structurally be stored"; this one is closing a latent hazard, not an active defect)); `#309` slices 2+2b **+28** (`runner/test/llm-models.test.js` 6→18: `parseHeartbeatModels`: the two keys **accept positive integers only**, an invalid shape means **the whole key is not written** (not set to `undefined`), and with neither key present `JSON.stringify` is **byte-identical** to before the change (the backward-compatibility surface);
   the 1/4 clamp in `resolveModelMetadata` and its boundaries (exactly equal to `floor(ctx/4)` **does not count as clamped**); **the 2b upstream-gate injection** 3 cases (the stubbed gate throws ⇒ the whole pair is not sent / no probe sent ⇒ byte-compatible / **the gate takes precedence over the "it was clamped" conclusion**); newly created `runner/test/model-metadata.test.js` 10: running a **real `runToolLoop` + an in-memory store + a stub provider**, the criterion = **`max_tokens` in the request body received by the stub equals the effective value** (the only decidable evidence of "sent explicitly" that the decision-maker asked for)
   + the appearance/absence of `model_metadata_missing` deciding the compression switch + `ctx=1001/2000/2666` going through the real gate ⇒ no `max_tokens` key and **the run does not fail** (counter-proof: forcing in 250 ⇒ `invalid_budget` and zero requests) + two source-level locks (the three camelCase keys appear in exactly one place, `#309:engine-model-params`; `llm-models.js` must not contain the engine formula constants `2000`/`0.1` ⇒ zero copying of the formula, and the worker must inject the second argument);
   **the main agent ran 5 mutations, all red on the named cases**: deleting the `maxTokens` argument ⇒ 5 red, turning the clamp into a plain passthrough ⇒ 5 red (the log genuinely shows `invalid_budget`), forcing 0 into the missing-ctx branch ⇒ 4 red, `parseHeartbeatModels` not accepting it ⇒ 4 red, the worker not injecting the gate ⇒ exactly 1 red on the source-level case; ⚠ **a hole I found in the review**: the 1/4 clamp cannot protect small windows (`ctx=2000⇒−500`, `2666⇒0`, only `2667` survives);
   the fix is to call the **package-root export** `computeBudget({contextWindowTokens, maxOutputTokens})` (**not** two positional arguments, and **without copying the formula**); it throws ⇒ the whole pair is not sent = compression is off but the run keeps living); `#309` slice 1.5 **+7** (`portal/test/llm.test.js` +5, `portal/test/llm-reconcile.test.js` +2: each branch of the four-level fallback chain pinned (`model_info` / `litellm_params.max_tokens` / `floor(ctx/4)` / `null`), the `floor` boundaries (262144→65536, 512111→128027, rounding of non-multiples of 4, numeric strings), a window of `0` / negative / non-numeric ⇒ **must not compute `0`/`NaN` and send it down**, **consistency** (re-submitting the value computed by the fallback is still legal ⇒ the 1/4 is both a cap and a fallback, the platform does not punch itself), the fallback value **is not persisted** (computed at read time, never tampering with the stored face value), the behaviour change (existing models with nothing configured now start carrying the two keys), `context_window` unconfigured ⇒ **neither key appears** (not `key: null`), and the existing "no gateway injected ⇒ the downlinked bytes are byte-identical" compatibility surface was not loosened;
   **the main agent ran 3 mutations, all red**: reverting the fallback to `null` ⇒ 5 red, deleting the 1/4 cap keeping only the fallback ⇒ 3 red (including the new consistency case), always sending the keys in the heartbeat ⇒ 4 red (including 3 existing reconcile `deepEqual` cases)); `#309` slice 1 **+12** (`portal/test/llm.test.js` 55→63 + `portal/test/llm-reconcile.test.js` 25→29: the three branches of the **read-side fallback chain** for the new model field `max_output_tokens` (only `model_info` / only `litellm_params.max_tokens` / neither ⇒ `null`, not 0), the **bound double-write** (the same value in both places, `null` cleared together, and when the legacy `max_tokens` is also sent the bound field wins)
   with the boundary trio of the **hard cap `floor(context_window/4)`** (`floor(ctx/4)` accepted / `+1` refused / far above refused, `details.max_allowed` field by field) and refusal when `context_window` is missing (`reason:'context_window_missing'`, never letting a "half change" through), the heartbeat's `models.main` **carries the key only when non-null** (no value ⇒ the key is absent entirely, the downlinked bytes byte-identical to pre-#309) + looking up the same deployment by the **new post-reconciliation name** + **reusing that same `GET /model/info` call from the reconciliation** (no extra gateway call added);
   **the main agent ran 4 mutations, all red on the named cases**: changing `floor(window/4)` to the engine's critical value ⇒ 2 red, removing the `params.max_tokens` follow-write ⇒ 4 red, changing `!= null` to `!== undefined` (letting `null` also be written as a key) ⇒ 4 red (including 3 existing `deepEqual` cases), switching to lookup by the existing old name ⇒ exactly 1 red; additionally the main agent **disproved and rewrote the cause the worker wrote** (it blamed "LiteLLM building ChatOpenAI choking on `output_config.budget_tokens`" — grepping inside the container showed LiteLLM v1.103.2 has `budget_tokens` only in the Anthropic/Bedrock `thinking` branch;
   the real mechanism is the engine's `computeBudget()` throwing `invalid_budget`, the measured message `Computed context budget must be positive (got -71)`, `budget.js:23-25` + `orchestrator.js:1141-1148` with no try/catch); `#300` partial body for aborted/failed runs **+17** (new file `portal/test/session-partial-output.test.js`, carrying its own `PartialOutputPool` that adjudicates by SQL text: three criteria each pinned (terminal `finished`/`failed` × one per non-terminal state / with an anchor — including `synthetic=true` — not a single one appears / empty text is not synthesized), the body concatenated in ascending delta `seq` order (the fixture's insertion order is deliberately reversed relative to the seq order, and the fake **sorts only when the SQL really wrote `ORDER BY run_id, seq`**, otherwise it is "the fake kindly tidies up", §8.14), the 2000 cap + `truncated` with no "truncated" text stuffed into the payload, the whole-run aggregation unaffected by the `before` window, **synthesized items do not consume `limit` and `next_cursor`/`hasOlder` are character-identical to the case with no synthesized items**, **two literal criteria for the cost red line** (a window with no run ⇒ none of the three extra queries is sent / runs present but all anchored ⇒ not a single aggregation query is sent, pinned by counting the fake's `sqlLog`), dirty fragments never brought in via `String()`, no cross-run bleeding;
   **the main agent ran the mutation**: moving the cost red-line early exit to after the candidate query ⇒ exactly 1 named red; changing the synthesized item to be appended at the end (no seq merge) ⇒ **17 all green ⇒ characterized as "not part of the contract surface"**: the frontend's `openSession` re-sorts by `seq`, so the backend merge order is not load-bearing (the merge-position criterion lives in the frontend case, see step ④); `#296` admin-console managed rename **+10**: `portal/test/llm-reconcile.test.js` —— `call_name` writes only the top-level `model_name` and never touches `model_info`, `call_name`/`name` written to their own places by the same PATCH, a same-name collision 409 `model_name_conflict` (**measured: LiteLLM itself does not stop duplicate names**, both deployments return 200, so the check lives in the portal), **end to end**: PATCH `call_name` ⇒ the top-level name lands at the gateway + the **union of the old and new names** is applied immediately and written back into bindings (this is the immediate-trigger variant of the §8.25 heartbeat reconciliation, reusing the same function and passing the `ctx.llmGateway` singleton);
   `#299` engine upgrade 0.18.0→0.19.0→0.20.0 **+39**`#299` engine upgrade 0.18.0→0.19.0→0.20.0 **+39**: `portal/test/engine-error-code-contract.test.js` +4 (really calling `classifyHttpError` from the package ⇒ feeding `buildFailureEnvelope` ⇒ pinning that "the new 4xx codes of 0.19 `invalid_request`/`not_found`/`conflict` **all stay out of the retryable set**, and our `error.retryable` is unchanged case by case), `runner/test/tool-result-envelope-contract.test.js` +34 (**newly onboarding the bundled `toolResultEnvelopeContract` 27 cases** + our 7: anti-reinstallation at source level and behaviour level, retired top-level keys must not appear, a wall-clock rollback must not fabricate negative durations), `portal/test/engine-upgrade-299.test.js` +3 (three executable criteria: the frontend does not import the package / the four-shape table is on file / **the four contract suites' onboarding surface is on file** — tearing out any one suite turns it red, measured personally by the main agent), `portal/test/session-view.test.js` +4 (the three branches of the duration priority projection>host>no key + the legacy-record branch);
   additionally **the upstream suite's own bundled growth** is counted (`fileToolsContract` 28→31) and **the deleted `runner/test/tool-duration.test.js` −9** (the temporary #283 timing gate was withdrawn); `#289` slice B2 **+11**`#289` slice B2 **+11** (new file `portal/test/message-model-precheck.test.js`: the send-message path fails fast by `model_info.id` ⇒ `409 llm_model_not_found` + `details {slot, model_id}` + `retryable:true`; **a clean failure surface** — no transcript write, no run enqueued, no idempotency slot taken, and after reconfiguration the same key retries with 202;
   three passes = no live binding / all configured ids hit / **gateway unreachable fails open + one warn**; **read-only** assertions with zero INSERT/UPDATE and zero `updateKey` throughout; **it must reuse the `ctx.llmGateway` singleton** (the same client hitting `/model/info` only once across two sends); the main agent ran 2 mutations, all red on the named cases: not propagating `retryable` ⇒ exactly 1 red / passing a non-singleton gateway object ⇒ 5 red (fail-open swallowed the 409); the worker ran 3 more: deleting the whole precheck 6 red / turning gateway-unreachable into fail-closed 2 red / moving the precheck after the transcript write 1 red);
   `#289` slices A+B1 **+15** (`portal/test/llm-reconcile.test.js``#289` heartbeat model-name reconciliation **+15** (new file `portal/test/llm-reconcile.test.js`: slice A 10 + slice B1 5 — the ordering red line "**first `/key/update` to widen the whitelist so the old and new names coexist, then write back `fde_llm_bindings`**" / both directions of the TTL(60s) hit and expiry / no drift means zero writes / `updateKey` throws ⇒ the whole transaction is skipped / an unknown id only warns / gateway unreachable passes conservatively / **the `binding_update_failed` branch** (the main agent's mutation found slice A had left it unpinned: changing `return effective` to `throw` was once all green)
   / the compatibility surface "no gateway passed ⇒ reconciliation skipped entirely" (the 5 old call sites in `llm.test.js` stay green with zero changes) / **the end-to-end anti-dormancy wiring case**: a real `createServer` + `POST /api/internal/heartbeat` ⇒ asserting the two hops call `listModels` exactly once (= what is passed is the `ctx.llmGateway` singleton, the cache being slotted by client identity) + the downlink uses the new name; the main agent ran 3 mutations, all red on the named cases: `http.js` passing `llmGateway` as `null` ⇒ exactly 1 red (the end-to-end one, i.e. "if someone later tears it back into dormancy they get caught")
   / renaming the reason literal in the code ⇒ exactly 1 red (the reason verbatim-listed in docs §9.5 is pinned indirectly) / turning slice A's `binding_update_failed` into a rethrow ⇒ exactly 1 red after the added test; the worker ran 6 more (reversing the order, the whitelist sending only the new name 3 red, the TTL both directions hardcoded 1 red each, deleting the wiring 1 red, `Object.assign({},gw)` creating a new object identity ⇒ red on the "the two hops hit the gateway only once" counter); `#292` the reaper synthesizing `attempt_killed` **+9** (all merged into the existing file `portal/test/internal-attempt-killed.test.js` 12→21, no new test file: exactly one + payload deepEqual field by field and **asserting the `silent_ms` key does not exist** / `allocSeq` is load-bearing / the INSERT must land inside the `BEGIN…COMMIT` window / a repeated round still yields exactly one and **does not re-push SSE** / the idempotency key must carry `:<attempt>` (a second attempt dying must produce another one)
   / cancelling and "the lease has not expired" emit zero events / the exhausted branch's `error.code` unchanged character by character + an additive `last_reason` and **no** `last_silent_ms` / under `failCommitOnce` the event and seq are invalidated together with the queue rewrite; ⚠ the transaction-undo surface of `portal/test/fake-internal-pool.js` was **tightened** from "only `run_events` + `allocSeq`" to include the literal state rewrites on `run_queue`/`runs` (the same transaction semantics as the real database, and the direction is tightening, not loosening);
   the main agent ran 3 mutations, all red on the named cases: changing `killed_by` to `watchdog` ⇒ exactly 1 red, removing `last_reason` ⇒ exactly 1 red, **moving the SSE push before `COMMIT` ⇒ 2 red** (the "persist first, push later" order is pinned); the worker ran 6 more: removing `ON CONFLICT` ⇒ throws the real database's 23505 verbatim, removing `:<attempt>` from the idempotency key ⇒ 2 red, moving the INSERT after COMMIT (coarse-grained 3 red / the precise variant exactly 1 red), forcing `silent_ms:0` ⇒ 2 red, removing the SSE gate ⇒ exactly 1 red, changing `error.code` ⇒ exactly 1 red);
   `#288` the four defects A/B/C/D of watchdog mis-kill, silent reordering and blind replay **+45**: runner **+28** (new `runner/test/shell-liveness.test.js` 21: the heartbeat and **the tool's returned body character-for-character unchanged**, pgid registration and settlement, the real order of "**kill `-workerPid` first, then each registered `-pgid`**", the **real-process** premise that "under SIGKILL the worker cannot run an `exit` handler", the startup invariant and the fallback for invalid env values;
   new `runner/test/replay-policy.test.js` 7: running a real `runToolLoop`, the criterion = "did the executor receive that suspended `call_id` during resume" — ⚠ **you cannot use call counts**, because without replay the model asks again itself and the count matches; it also contains the `always-replay` counter-control and the zero prompt drift of "`replay` does not leak into the model-visible definitions") + portal **+17** (new `portal/test/internal-attempt-killed.test.js` 12: same-transaction sequencing, `allocSeq` load-bearing, idempotence exactly one, "no extra SSE push unless a row was really inserted", no orphans left when COMMIT fails, `silent_ms` must not fake it with 0, the terminal additive `last_reason`/`last_silent_ms`, the cancelling branch unaffected;
   new `internal-replay-decision.test.js` 3 (including a cross-layer pin "the three sets and the documentation share one source"); `session-events-history.test.js` +2 (the two new events are replayable with the payload verbatim) — ⚠ `fake-internal-pool.js` was made real-database-like again: the `run_events` `UNIQUE(run_id,client_event_id)`/`UNIQUE(session_id,seq)`/`payload NOT NULL` decided by SQL text (no `ON CONFLICT` written ⇒ throws the real 23505/23502), and **a transaction-undo log is kept only for run_events** (persisted only at `COMMIT`, `ROLLBACK` rolls back `allocSeq` too)
   ⇒ "same transaction" assertable for the first time; **the main agent ran the mutations**: removing `:<attempt>` from the idempotency key ⇒ exactly 1 red, changing the `silent_ms` guard to `?? 0` ⇒ exactly 1 red, removing the frontend replay set alone ⇒ exactly 1 red, turning `replayPolicy` into `always-replay` ⇒ 2 named reds, deleting the new `loopEventPayload` case ⇒ 1 red; and personally verified that the real database really has the plain constraint `UNIQUE (run_id, client_event_id)` ⇒ the `ON CONFLICT` target holds on real PG, it is not merely fooling the fake);
   `#283` tool duration **+22**: runner **+9** (new file `runner/test/tool-duration.test.js`: the assembly-layer adapter "an unstructured return ⇒ the engine writes the duration" + **the body the model sees byte-identical** before and after wrapping (using a real `runToolLoop` + a stub provider, pinning each shape string/number/0/boolean/bare object/array/null/undefined) + `loopEventPayload`'s `duration_ms`: with a duration ⇒ a finite number, without ⇒ `null`, never disguised as 0 + **the upstream-gap sentinel** "without wrapping ⇒ the engine cannot produce a duration";
   after erix-agent #285 lands and the version is raised, this file and the adapter are deleted together) + portal **+13** (`portal/test/internal.test.js` +8: same-batch writes / the ordering trap / across batches / duplicate delivery / an empty value does not erase / a missing row yields 0 rows / the digest verbatim equal / NULL and a missing key skipped; `portal/test/session-view.test.js` +5: `durationMs` appears only when there is a value, NULL and a missing row ⇒ the DTO is **character-identical** to the old shape, the join happens **after** projection (asking the engine for the shape directly as a counter-proof), `(run_id, call_id)` never bleeds across, end to end through `getSession` and `includeMessages=false` does not query one extra time);
   ⚠ this ticket **changed the behaviour strength of two fakes**: the `tool_calls` branch of `fake-internal-pool.js` genuinely simulates `UNIQUE(run_id,call_id)`+`ON CONFLICT DO NOTHING`+`call_id NOT NULL`+**parsing the `IS NULL` predicate from the SQL text**, and the `FROM tool_calls` branch of `SessionViewPool` filters genuinely by SQL text ⇒ mutation evidence (run personally by the main agent, not reusing the worker's): moving the `tool_result` segment before the `tool_use` segment ⇒ `internal.test.js` rc=1, **5 red** (including the named ordering-trap case);
   the DTO writing `durationMs: 0` for a missing value ⇒ rc=1, **exactly 1 red**; the frontend overwriting the live `dur` unconditionally after projection ⇒ rc=1, **exactly 1 red**; `#285` the 8th preview notice item **+0**: the anchor assertion for item 8 was **merged into the existing case** `portal/test/materializer.test.js` "the preview access section spells out each of the 8 requirements item by item" (following the #262 precedent), and the two-way forbidden-word set 6→8 was extended within the same case of `runner/test/system-prompt.test.js` ⇒ **neither count changed** (root 1036 / runner 221), with mutation evidence measured: deleting item 8 ⇒ 2 named cases red (materializer's item-count assertion + the anti-drift reverse assertion), copying item 8 into the prompt ⇒ 1 red (anti-drift), deleting "referring back to item 6" ⇒ 1 red (the anchor of ⑧);
   `#255` finishing `confirm_password` **+5** (`portal/test/must-change-password.test.js` 28→33: present and equal still 200, present and unequal 400+`details.field`, **not present at all still 200 (must not become mandatory)**, the wrong-old-password response byte-identical, does not participate in rate-limit counting); `#280` migration identity **+9**: `portal/test/migrate-role.test.js` 6 cases (the `SET ROLE` landing point is after bootstrap / already that role ⇒ not a single role statement sent / both the success and the exception path `RESET ROLE` and do so before unlock and release / fail-fast, no silent skip)
   + the new file `portal/test/migrate-fresh-db.test.js` with 3 **real-database** cases (an empty database → baseline → bootstrap → all increments run through to head as a superuser, the compose form is idempotent with zero role statements, an under-privileged role fails fast) — ⚠ **these 3 skip wholesale without `TEST_DATABASE_URL`, so the skip count went from 1 to 4; a real local run (a throwaway postgres:16) was 3/3 green**; `#277-A`+`#277-A2` a stopped queued run goes directly terminal **+17**, all in the new file `portal/test/session-stop-queued.test.js`: step one queued→finished/aborted + dequeue + session unlock, 9 items, A2's "already claimed but running not yet written lands in cancelling" guard, 4 items, and "the synthesized `run_end` in the same transaction", 4 items (including a duplicate stop yielding only one, and a source-level assertion that it shares the transaction with the runs terminal state);
   `#255` the forced first-login password change backend slice **+29**: the new file `portal/test/must-change-password.test.js` 28 items (migration semantics / an admin-set password raising the flag / `POST /api/me/password` / the restricted-session gate and the 9-item allowlist / the login response's `password_change_required` / documentation anti-drift) + 1 item of the 0021 assertion in `portal/test/migrations.test.js`; `#275` a released preview row shadowing the live row **+7**, all in `portal/test/preview.test.js`: the same-hostname shadowing regression, 2 + the contract locks, 3 (only released rows still 403 / with equal `released_at` the `id` completes the total order / not found yields 404)
   + 1 self-proving the fake's partial unique index + 1 source-level guardrail;
      On top of the old 945/944 baseline, `#234` (ticket `feat-261013-01`, the cross-site write-request defence line: Origin / `Sec-Fetch-Site` same-origin validation) added **24 items** (rework on the same branch +2, see below):
   all in the new file `portal/test/csrf-origin.test.js` (13 pure criteria: `checkSameOrigin` / the four branches a/b/c/d of `csrfGateFor` +
   **the rework regression gate: `same-site` must not be let through directly, it must fall into the Origin comparison** +
   default-port/non-default-port normalization + IPv6 + `X-Forwarded-Host` precedence + a malformed Origin + exempt endpoints;
   11 HTTP-layer items: the "a cross-site POST carrying a cookie ⇒ 403 `cross_origin_forbidden`" written explicitly in the issue, and it asserts **the refusal happens before the side effect**,
   same-origin 200, no Origin ⇒ let through, `cross-site` with no Origin ⇒ refused, `same-origin` with no Origin ⇒ let through,
   **a preview host carrying `same-site` writing the portal API ⇒ 403 (the rework regression gate, with two let-through controls: Origin equal / Origin missing)**,
   GET/SSE/HEAD/OPTIONS unaffected,
   `/api/internal/*` and `/api/forward-auth` exempt, the dev `:8090` form's port matching and refusal of a different port, a malformed Origin refused already at the HTTP layer,
   the refusal response carries ACAO/ACAC/Vary and the status code is still 403, the details/target of the audit `auth.csrf_denied` / a failure does not block).
   Mutation self-proof (each turning only the relevant places red): deleting the `cross-site` branch ⇒ 4 red; Origin "parse failure ⇒ let through" ⇒ 3 red; always dropping the port ⇒ 5 red;
   **the two more after the rework (this ticket): deleting `same-origin` from criterion b ⇒ 1 red (proving b did not become an empty shell); short-circuiting `same-site` back to letting it through directly
   ⇒ only the two newly added regression gates turn red (pure criteria + HTTP layer), the other 22 all green —— pinning the defect itself: "the same registered domain but a different origin getting laundered".**
   (Before the rework this line read **967/966 (22 items = 12 pure + 10 HTTP)**: after the defect of letting `same-site` through directly was fixed, the item "criterion b: `same-site` let
   through" was rewritten under the new rule as "the three outcomes after falling into the Origin comparison" (not deleted), and one regression gate each was added at the pure-criterion and HTTP layers ⇒ +2.)
   On top of the old 926/925 baseline, `#261` (runner explicit LLM three-phase timeouts) added **19 items**:
   `runner/test/llm-timeouts.test.js` +19 (helper env parsing / **regression gate: `explicitPhase=true` and `legacyTimeoutMs=undefined`**
   —— pinning the mechanism itself of "turning off the engine's legacy 120s master switch", with the control group pinning that "the intuitive fix `timeoutMs:900000` does not turn the switch off at all" /
   the virtual-clock behaviour gate (legacy is still killed with chunk backflow vs all four phases alive) / the three instant-death traps `0`·`false`·`Infinity` pinned by measurement /
   a worker source-level pin + a docs/env.md documentation pin);
   on top of the old 920/919 baseline, `#257 + #258` (ticket `feat-261012-01`, the notification surface's single source of truth landing in `~/AGENTS.md`) added **6 items**:
   `portal/test/materializer.test.js` +4 (per-item anchors for the 6 preview-access rules / wrong-shape controls / red line: zero port numbers and ranges,
   zero umbrella-domain literals / `isPlatformManagedPath` recognizing the home-level `AGENTS.md` as a platform file),
   `runner/test/system-prompt.test.js` +2 (the mandatory pointer: the wording must be "read it first" and the same paragraph must carry the shell way to read it /
   single-source anti-drift: the prompt must not contain the three concrete rule words `allowedHosts`·`credentials`·`CORS`, with a reverse assertion that they must be
   in the single source of truth); the same file also **extended the existing assertions additively only, never subtractively** (the port red line went from "number+range" to banning any multi-segment domain literal by shape).
   Further back: on top of the old 910/909 baseline, `#252` (ticket `fix-261011-B`) revoking preview grants only for `active` ones added **10 items**:
   `portal/test/preview-ports.test.js` +3 (revokes only active / a source assertion on the predicate / the fake really blocks 23514),
   `portal/test/offboarding.test.js` +5 (revokes only active / **the retry path** / revokes 0 rows / the legacy predicate 23514 / the whole transaction rolls back),
   `portal/test/migrations.test.js` +1 (the 0020 static assertion), `portal/test/preview-grant-checks.js` +1
   (**this is the CHECK rule file shared by the fakes and has no test case of its own** —— see the discovery rule below: every `.js` under `test/` occupies 1 item,
   the same holds for those three helpers in `fake-pool.js`, do not count it as a real test case);
   further back are the 21 items of `#246 delivery ②` (the preview port-column endpoint and the admin block edit, `portal/test/preview-ports.test.js`),
   the 15 items of `#246` delivery ① (the pre-allocated port pool block, `portal/test/portalloc.test.js` and `portal/test/{migrations,materializer}.test.js`)
   and the 7 items of `#241` (preview pre-checks and deny CORS).
   ⚠️ The root `node --test` discovery rule also pulls in `runner/test/*.test.js` ⇒ **the current 2120 already includes runner's 505 items** (measured 2026-11-10; ⚠ the figures in the parentheses below — 1460 / 334 / 1493 / 1710 / 1656 etc. — are all **historical evolution**, do not treat them as the current price) (**#351 baseline refresh: 1448 → 1460 / 1444 → 1456 / 0 fail / 4 skipped** (**#359 P0b refreshed again: root 1493 / 1489 / 0 fail / 4 skipped** —— including the +32 of #359 P0a/P0c and the net gain after this branch merged main) (**v0.1.44 refresh: root 1710 / 1705 / 0 fail / 5 skipped**, runner **430 / 429 / 0**, frontend **53 files / 982**) (**v0.1.43 handover refresh: root 1656 / 1652 / 0 fail / 4 skipped**, re-run personally on the merge tree `fafe4a7`; the same tree runner 399/399, frontend 50 files / 925. ⚠ on a machine with uid=1000 the cross-UID case of `runner/test/listeners.test.js` was **bound to be red** before `53191cd` —— the fixture hardcoded owner uid=1000 while the implementation deliberately says "if the owner == one's own uid, do not switch", and CI is 1001 so it was never exposed), +12 = the new `runner/test/store-load-fold.test.js` 11 + `portal/test/transcript-fold-wiring.test.js` +1. The old figures 1426/323 come from the #236/#333 era, and a measured run on the same tree already includes the net gain of several later tickets) (`#236` net +15 = `session-events-history.test.js` +9 / `session-http.test.js` +3) (`#247` batch ticket issuing **+8**: all in the existing `portal/test/preview-ports.test.js` —— the cap comes from `PREVIEW_PORT_COUNT`, never hardcoded / three out-of-range forms return the same single 404 / an empty set yields 201 with an empty list / the failure compensation reclaims the leftover tickets / rate limiting counts per ticket / the audit is per ticket and contains no plaintext ticket; the main agent ran 2 mutations each with exactly 1 red, and additionally **disproved the ticket empirically** on "copy the ticket endpoint's audit rule verbatim" —— that endpoint writes zero audit rows, so this audit is newly added by this ticket) (`from **311→321** in `#333` = the 4 of `judge-done-advisory` + the rewrite of the existing case where the IPC peer reuses the upstream fingerprint plus the growth of the bundled suite; `#316` **+6** (entry normalization + the real loop threaded through); `#309` slices 2+2b **+28**: `llm-models.test.js` 6→18 + newly created `model-metadata.test.js` 10, item by item above; `#299`: +28 = the newly onboarded bundled envelope contract 27 + anti-reinstall/retired-keys/wall-clock etc. 7 − the deleted `tool-duration` 9 + the upstream fileTools +2 etc., item by item above).
   ⚠️ The same discovery rule (`**/test/**/*.js`) also counts a **non-case helper** under `portal/test/` as 1 item ⇒ the net
   increase in test cases must be checked against the breakdown above; do not look only at the total (measured: drop an empty `x.js` into `portal/test/` and the total jumps +1 immediately).
4. (Step ③) `cd runner && npm ci && node --test` → **505/505**〔measured locally 2026-11-09 (`main@91e748a`); the 221/221 line below is earlier accounting, do not treat it as the current price〕(**the real value in the v0.1.43 era = 399/399**) (#261 added 19 items in `runner/test/llm-timeouts.test.js`;
   before that #257+#258 added 2 items in `runner/test/system-prompt.test.js`, and before that it was 200/200). The rule is in `AGENTS.md` §4:
   **`node --test runner/test/` (the directory as an argument) is broken on local Node 22/24** (it loads the directory as a module → `Cannot find module`); do not use it.
5. （步骤 ④）`cd portal/frontend && NODE_ENV=development npm ci && npm run typecheck && npm test` → typecheck 干净 + **61 文件 / 1249 通过**（rc=0；2026-11-10 本机实测 `main@13be2ce`，`typecheck` 亦 rc=0；#462 前端 +3：链告警三条文案 / `chain_incomplete` 带链深 / `fingerprint_mismatch` 与无 reason 的旧措辞〕（**`#456` M2 证书页 +3 文件 / +40**：新 `views/AdminTlsView.spec.ts` 31（状态卡两态 / 到期三档 / 真机校验三态 + `unknown` 措辞 / 两步上传与域名预填 / 删掉 adminHost 行不前端拦、按后端 400 文案 / `keyMatches:false` 禁用 / 安装成功清空两格 / 429 秒数 / 回滚确认前零请求 / 私钥不进 store 的源码级断言）、`stores/admin.spec.ts` +8、`AdminLayout.spec.ts` +1（新 tab 位置）
   ；**主 agent 亲跑 7 条变异全红**）（更早的基线：**56 文件 / 1106 通过**（**`#450` A2 +34**：新 `lib/hostGate.spec.ts` 16（六行矩阵 + 防环 + fail-open + 深链保真 + 脏输入）、`stores/site.spec.ts` 9（单飞 / 失败 30s 冷却 / 缺字段视为不可用）、`router.spec.ts` 3（两条跨 host 跳转 + site 不可用时不跳）、`AdminLayout`/`WorkbenchView`/`SidebarPanel` 的硬链接改绝对地址各 +N；**主 agent 亲跑 5 条变异全红在具名用例**）（更早的基线：**43 文件 / 782 通过**（**#359 P0b 再刷新：47 文件 / 857 通过**（**v0.1.43 接班刷新：50 文件 / 925 通过**，`typecheck` rc=0），+3 文件 +75：`lib/gitLight.spec.ts` 27 / `composables/useGitLight.spec.ts` 10 / `components/GitLightBadge.spec.ts` 33 减重叠… 逐项见 ；
   typecheck 干净）（`#350` 管理台号池占用总览页 **+27 条 / +1 文件**：新 `views/PreviewPoolUsageView.spec.ts` 26（懒挂载「进管理台 0 次 / 进 tab 恰好 1 次 / 深链也 1 次」三条、请求**不带 query**（前端不复制服务端默认 limit）、零号池字面量按**数值**扫且**扫描器自测**能抓 `22_000`/`0x55f0`/`2.2e4`/`800`（`?raw` 读源码，**不用 `node:fs`** = #349 的坑）、脏值显示 `—` 绝不显示 `0`、`has_more` 必须点名截断并显示 limit、`partial>0` 独立警报、自洽关系违例点名、改块提示三态「被谁占 / 整段空闲 / **不知道**」+ 红线「绝不自动改值/自动提交」）+ 主 agent 补 1 条（见下））（`#236` 终态分隔条从 run 终态字段投影（`run_termination`）+ 终止文案母语标签 **+9**（`workbench.spec` +6 / `useEventStream.spec` +2 / `terminationReasons.spec` +1，逐项与变异清单见 ；
   同一单第 2 条「空 body 的 POST 不再强制 `Content-Type`」是**纯后端** +3，不进前端计数）；`#282` 消息时刻 + 会话页动量状态条 **+53 条 / +5 文件**：`lib/messageTime.spec.ts` 5（只认非空字符串 ⇒ 永不出 `undefined`/`Invalid Date`/`NaN`，数字时间戳那条是空值守卫的变异哨兵）、`lib/runMomentum.spec.ts` 17（滑窗速率 + 样本不足给 null、冻结**恰好阈值不冻**、usage 真值 vs null、格式化）、`composables/useRunMomentum.spec.ts` 15（**history 帧一律短路**、别的 run 迟到帧不串台、`send()` 登记起跑时刻）、`components/RunStatusBar.spec.ts` 9（1s 时钟递增、`~` + tooltip、冻结跨阈值那一刻标黄、**终态不带 usage 不显示 token 数字**、**卸载清定时器**、双语）、`components/StreamPanelMessageTime.spec.ts` 7（`<time>` 用户与助手都算、流式气泡「已运行 Xs」+ 心跳）
   ；**主 agent 亲跑变异 4 条各恰 1-2 条红**（空值守卫退化 / 非运行态也算 TPS / `frozen` 写死 false / 注释 `clearInterval`）；`#247` 前端 **+17 条 / +0 文件**：`usePreviewPorts.spec.ts`（批量签发 + 弹窗拦截兜底 `batchBlockedUrls`）、`PreviewPortsPanel.spec.ts`、`WorkbenchPreviewPorts.spec.ts` +4（**挂载与展开请求数 = 0** ⇒ #246「ticket 绝不预取」语义保持；点击 = 一次 POST + N 标签）、`lib/previewPorts.spec.ts`、`#286` 告知在侧栏可）（`#284` 目录名允许下划线 **+6 / +1 文件**（PR #345，merge `eb079c8`）—— 新 `src/lib/dirNameRule.spec.ts`（`// @vitest-environment node`：需要 `node:fs` 读后端源码，jsdom 下 vite 会把 node 内建模块 externalize 成浏览器桩）
   5 条：通过/拒绝表（含真库存量 `demo_app` 与 63/64 字符边界）+ **跨文件防漂移锁**（从 `portal/src/sessions.js` 源码文本抠 `CWD_RE` 字面量并用它重建正则，**不 import** 以避开副作用；同时钉住后端 `validateSessionCwd` 函数体里 `.test(name)` **恰好一条**、无 `.length`、控制字符那条仍在 ⇒ 后端将来一收紧就红）+ 文案红线（**任何「域名 / DNS / hostname」说法都算假话**，P5 迁移 0008 起目录名不进 hostname；双语都必须点名下划线、都必须写「已存在的目录可在下拉里直接选中」）；`workbench.spec.ts` 补 `createDir（#284）` 全链路 1 条；3 处旧文案逐字断言随之同步。**主 agent 亲跑变异 3 条**（每条先自证不是空操作 —— 第一次 sed 没匹配上导致文件零改动、87 全绿差点当证据）：删掉 `DIR_NAME_RE` 里的 `_` ⇒ **3 条具名红**；给后端 `validateSessionCwd` 加一条字符集白名单 ⇒ **防漂移锁红**且消息逐字为「后端对目录名新增了字符集校验」（反向的牙）
   ；把「会用作预览域名 DNS label」塞回中文 label ⇒ **文案断言红**。根与 runner 计数不变：`portal/src/projects.js` **只有注释变动**；`#342` 打字机效果丢失 **+2**（PR #343，merge `06bbaa2`）—— 病根：`addDeltaEntry` 返回**裸对象**，裸对象 `push` 进 `entries.value` 之后闭包里继续改那个裸引用，`entry.text +=` 命不中响应式依赖（读走 proxy、写打裸对象）⇒ Vue 不重渲染 ⇒ 整段答案到 `run_end` 换成终稿锚点时才**一次**出现（结构变更才触发渲染）。修法 = 流式那行改取 `entries.value[entries.value.length - 1]` 拿 proxy 再改；`useEventStream.toolCard()` 同根同因（`Map` 存裸引用）。测试①「delta 必须持 proxy」是**新代码红、旧代码绿**的真回归；测试②「run_end 冲刷后不留空 delta 气泡」**旧代码下也绿**（防御性）
   。**主 agent 亲跑变异**：撤掉 proxy 取回那两行 ⇒ **恰好 1 条具名红**；`toolCard()` 退回 `return card` ⇒ **全绿 ⇒ 该处无红变异**（核了两个调用点：`card` 只在 handler 局部、无跨事件缓存裸引用，丢触发那一帧发生在任何人能订阅之前 ⇒ 现有调用图观察不到差异 ⇒ 定性**加固**，#342 正文那句「同类隐患」按此收口）。**真机 A/B（同一会话、同一 prompt 形态 120 行编号要点、只换 portal 镜像）**：修复前（部署中的 v0.1.25）93s / 466 采样 ⇒ 画面增长 **3 次**、其中一跳 **+4283 字符**（整段一次出现，平均每次 1439 字符）；PR 构建 ⇒ **24 次**、平均 175 字符、节奏 ~200ms 一次 60–130 字符 = 打字机回来了；总字数 4317 vs 4206（内容量相同，只差画法）。残渣与脏值：`.msg.assistant.md` 空节点 **0**（防御分支没留孤儿空气泡）、整页无 `NaN`/`[object Object]`/`undefined`、console error 0。
   ⚠ **前端 A/B 必须先断言浏览器实际加载的 bundle 文件名** —— 第一次「修复后」只测到 2 次增长，原因是浏览器在跑**缓存里的旧 bundle**（加载 `index-BSvpdxB0.js`，新镜像给的是 `index-CZEDYy1L.js`），加 `?nocache=` 重载并核 bundle 名后才拿到真数据；#340 预览端口段搬进左栏（issue #308）**+13**（两个独立折叠区 / 三个几何钩子 / `variant='list'` 窄栏形态 / 「滚动预算只留一层」的可判断言，其中 `aside` 不再承重那条由主 agent 变异取证后补上）；`feat-261021-03` 前端三修 **#279 + #306 + #281 共 +39**（文件 35→36；零后端、零 runner、零 DDL）：**#279 +22** —— 新 `lib/toolCardKey.ts` 当**卡片身份的唯一构造点**（身份 = `<run_id>:<round>:<call_id>`；缺轮次用 `?`，**不伪装成第 0 轮**；投影侧轮次从上游 `key` 首段 `<round>#…` 取 ⇒ 与实时同源；
   关联索引 `callId → 最近一张卡` 只用于投递 `tool_result`、**不参与身份**），`useEventStream` 的 `ensureCard` 加 round 参数并从带轮次的事件（`round_start`/`tool_start`/`tool_input_delta`/`judge`/`final_guard`/`forced_final`/`extend`）观察轮次，`workbench.ts` 的 DTO 投影两处改走该函数（`turnKeys` 按索引取、越界 `?`）并把 `attempt`/`replayPending`/`intercepted` 三处改成**按身份精确匹配** + **跨 run 守卫**（实时 `runId` 与载荷 `run_id` 都在且不等 ⇒ 不跨 run 打标），`openSession` 把 `item.run_id` 透进 `replayEvent`（此前历史重放只给 `liveRunId ?? item.run_id` 而 `liveRunId` 恒 `''` ⇒ 归属信息在入口就丢了）；**#306 +10** —— `handleRunEnd` 在 `termination.reason ∈ RUN_FAIL_REASONS`（`aborted` 也在集合内）
   时**补拉一次 history**（`limit=500`），只喂 `partial_output` 进既有的幂等 `addPartialOutput`（id `partial:<run_id>`），**不重放 `judge`/`round_start`/`attempt_killed` 等非幂等事件**；三重竞态守卫（`sessionReqSeq`/`ctxSeq`/`sessionId`）；补拉失败静默（不能把终态处理弄失败）；**成功终态一个额外请求都不发**（成本红线）；**#281 +6**（另 2 个 locale 键）—— `WorkbenchView.onMounted` 两个 await 自己收尾：`openSession` 失败 ⇒ `addSyserr` 双语新键 `errors.workspaceLoadFailed`（服务端 message 过 `toDisplayText`，不 `[object Object]`）+ 回 `loadSessions()` 不白屏；`resolveRouteSession` 失败 ⇒ 清锚点 + 回工作台；两条路都不再产生未捕获拒绝、`onMounted` 永不抛；
   顺带修一处静默失败（切换项目时 `selectCwd` 失败原先只 console 一下、界面还显示**旧项目**的会话 ⇒ 现在也报一行）。**主 agent 亲跑变异 3 条全红在具名用例**：身份退回裸 `callId` ⇒ 一批具名红（跳轮复用 / 跳 run / 结果关联 / 实时-投影同一身份）；补拉改成无条件 ⇒ 具名成本红线红（成功终态零补拉那条）；投影轮次恒 `?` ⇒ 「实时与投影产出同一身份」那条红。**真机**（本地构建 portal 镜像顶掉 digest pin 实跑，验完还原）：#306 点「■ Stop」后 **1 秒内**部分正文就出现、**全程未刷新**，稳定 1 条，硬刷新后仍**恰好 1 条**（不重复）；#279 现跑一条三工具任务，实时卡片名字与时长各自正确（`🔧 writeFile p279.txt ✓ 2ms`、`🔧 readFile p279.txt ✓ 3ms`）且**硬刷新前后逐字一致**（36 张卡、`byName` 完全相同）、无 `undefined`/`[object Object]`/`NaN`；#281 深链一个不存在的会话 ⇒ 重定向回 `#/`、**零未捕获拒绝**、不白屏）
   ；`#334` **+16**（前端准入闸：新增 `lib/workbenchGate.spec.ts`（三类人真值表 + 空串 `fde_name`）与 `views/SeatlessAdminGate.spec.ts`（零请求 + 反向对）、`router.spec.ts` +4 守卫接线；**删 2 条变不可达的用例**（无工位管理员已进不到工作台 ⇒ 「灰条 + 禁用钮 + 按钮切换」与「disabled ⇒ 不给点」两条不再可达）⇒ 文件 33→35、净 +16；**主 agent 亲跑变异 2 条全红在具名用例**：注释掉 `router.ts` 守卫那两行 ⇒ 4 红（含深链那条与两条零请求）、判据删掉 `!fde_name` ⇒ 6 红（含「第②类人（admin + 有工位）→ 照常放行」）；⚠ 执行体**抱出上一手虚报的测试**：`router.spec.ts` 当时未改 ⇒ 摘掉守卫一条不红、注释引用的 `SeatlessAdminGate.spec.ts` 当时不存在 ⇒ 均已补；**本单 `portal/src/` 与 `runner/` 零文件 ⇒ 根 1292 / runner 311 计数不变**）
   ；`#314` **+3**（`AdminView.spec.ts`：「按当前窗口 1/4 重设」**只填值不提交**（点它之后 PATCH 数为 0，点保存才发且 PATCH 形状对）、没填窗口 ⇒ 按钮禁用（不拿 null 算出一个数）、编辑态「留空 = 不修改」的口径文案落到位；**前端不复制服务端的数字校验**（65536 与 1/4 只有 `portal/src/llm.js` 一处真相源）；**主 agent 亲跑变异**：把重设按钮改成顺手提交 ⇒ 恰 1 条红（「PATCH 数为 0」那条））；`#321` **+10**（`useEventStream.spec` +6 / `StreamPanel.spec` +3 / `localeParity.spec` +1：judge 事件四轴独立呈现、`executed` 不再暗示任务完成；主 agent 在合并树 `cc8db70` 复跑 582/582，本单前端零改动 ⇒ 计数不变）；`#309` 切片 1.5 **+1**（`AdminView.spec.ts`：**显示的就是生效值**——夹具故意只给 `context_window` 不给输出上限，断言渲染出 `65536` 且**前端不出现自己的 `/ 4` 表达式** ⇒ 只有一个计算点；
   其余改动是标识符/文案层（拆掉 `Budget` 拼写、legacy 字段回到 `colMaxTokens`/`editMaxTokensHint`，两份 locale 同步）；主 agent 亲跑变异「回退改回 null」⇒ 该用例红）；`#309` 切片 1 **+2**（`AdminView.spec.ts`：列表渲染输出预算上限（没配则占位符）、新增表单带 1/4 提示且**照发越界值**（前端不做本地数字校验，服务端是唯一判据）、编辑回填现值含 `??` 回退、PATCH 带 `model_info` 全量字段、服务端超限文案**原样显示在页面上**）；`#300` **+17**：`stores/workbench.spec.ts` +10（**归并落点**：合成项排在 seq 归并位上 / **绝不喂 `es.replayEvent`** / `truncated` 透传不由 store 拼文案 / 同 run 有锚点不重复 / 脏载荷 4 例 / `renderedIds` 幂等 / `run_id` 缺失退化）、`components/StreamPanel.spec.ts` +4（zh 与 en 各一条：标签 + 正文走助手 markdown 且**类名不含 `syserr`**、截断提示双语成对、标签不得混进正文）
   、`composables/useEventStream.spec.ts` +2（`partial_output` **不在 `EVENT_TYPES`** ⇒ EventSource 没挂监听；`replayEvent` 收到它零副作用）、`i18n/localeParity.spec.ts` +1（钉**语义**：不得说「完成/错误」）；**主 agent 亲跑变异**：store 分流条件改永假 ⇒ **5 条具名红**；`truncated` 判定由 `=== true` 改 `!= null` ⇒ 恰 1 条红。⚠ 已知**不承重**的一处：把 `partial_output` 加进 `HISTORY_REPLAY_TYPES` 无测试会红（`replayEvent` 无该分支 ⇒ 落 `default` 中性忽略，「加了也看不见」），真正的防线是 store 侧不喂（上面那条变异）；`#296` **+6**：`AdminView.spec.ts` —— 改调用名先出确认且**确认前一个 PATCH 都不发**、确认后 PATCH 同时带 `call_name` 与 `name`、取消则零请求、列表两列都在（调用名是操作面）
   、留空不回退成旧名、i18n 双语成对；**主 agent 亲跑变异**：把确认门改成直接提交 ⇒ 恰 2 条红。`#299` **+6**：`useEventStream.spec` +4（`erix.executionStatus` 只在 `intercepted`/`interrupted` 存在 ⇒ 非特殊值不得仅凭「字段在」判成有结果、普通块不写伪键）、`StreamPanel.spec` +2（**主 agent 亲跑变异发现的缺口**：把存在性判据塞回 `cardOut()` 曾 29 条全绿 ⇒ 补「六支非特殊值夹具（含空串与上游未来可能多写的未知取值）不进展开区、不留空 ` · `」+「`interrupted`/`intercepted` 必须渲染」，补测后同一变异恰 1 红））；`#289` 切片 B2 **+7**：`forcePasswordErrors.spec` +4（新错误码 `llm_model_not_found` 进映射表、双语成对且不同串、param-free 无占位符残渣、脏 `details`/`message` 不退化成 `[object Object]`）
   、`workbench.spec` +3（发送失败专用文案带**槽位与模型 id**、脏 `details` 以 JSON 文本原样带出、切 English 后是英文且不含汉字））；`#285` 收尾 **+19**：`lib/markdown.ts` 加**裸 URL 自动链接**（GFM autolink 子集，只认 `http(s)`）。顺序是安全前提：整体转义 → 代码占位 → 粗斜体 → **markdown 链接产出先入 `links[]` 占位（`U+E001`，与代码占位符不同字符）** → 裸 URL 自动链接 → 还原文本占位 → 最后统一还原链接（少一步就 `<a>` 套 `<a>` 或把代码里的 URL 链掉）；URL 字符集 `[^^\s<>"'` + 控制字符 + 非 ASCII**只收 ASCII**（⇒ 未编码中文路径截断、与 cmark-gfm/linkify-it 同口径；**裸 `<` 被排除是刻意**——转义后正文里的 `<` 必然以 `&lt;` 存在）；`javascript:`/`data:`/`file:`/`mailto:`/`ftp:`/裸 `www.`/邮箱**不成链**（协议白名单钉住）
   ；尾部标点按「**整只实体当一个字符**」剥离且 `&amp;` **不剥**；19 条用例含**真机标本** `- **http://…`、断实体全局面正则，另 **15 条 golden 是 `git show e61a035:…/markdown.ts` 实跑出来的旧输出**（无 URL 输入逐字不变，含 `[点我](javascript:…)` ⇒ `<p>点我)</p>` 这种旧怪形状都钉住）+ 156 条新旧差分（差分=0，脚本不入库）；主 agent 亲跑变异：去掉 `BARE_URL_RE` 的 `g` 标志 ⇒ 3 红；把 `&` 加进 `TRAILING_PUNCT` ⇒ 恰 1 红（「`&amp;` 实体完整留在 href 与文本里」）；⚠ 另有一条**变异自身是空操作**（往 `ESC_ENTITY` 加已存在的 `&amp;→&` 映射 ⇒ rc=0）⇒ 已定性为**变异写错**而非覆盖缺口，纪律：**「没红」必须先证明变异真的改变了行为**；`#288` 前端 **+13**：M2 +6（`attempt_killed` 渲染「第 N/M 次尝试被终止…已重排等待重试」、双语键集逐字一致、脏值退化不出 `[object Object]`、缺 `silent_ms` 不留空括号、**实时与回放两条通路逐字一致**；
   localeParity +1）+ M3 +7（`tool_replay_decision_required` 中性分隔行、双语、脏值、载荷全缺；localeParity +1）；变异：`EVENT_TYPES` 与 `HISTORY_REPLAY_TYPES` **分别单独摘**分别红（前者 = 实时一条都收不到，后者 = 刷新后消失，两者症状可区分）；`#283` 前端 **+13**：M1 +8（`useEventStream.spec` 缺 `duration_ms` ⇒ `card.dur` 保持 `undefined`、文案不出现 `0ms`/`undefined`/空括号；`toolSummary.spec` 的 `formatDuration` 三档 `Nms`/`X.Ys`/`Xm Ys`；双语键 `stream.event.toolResultNoDur` 进 localeParity）、M3 +5（`useEventStream.spec` 投影带值/不带值 ⇒ `dur` 键存在性 + **实时值不被投影覆盖**、`StreamPanel.spec` 刷新路径渲染 `✓ 4.3s` 且旧数据不出现 `0ms`）
   ；主 agent 亲跑变异：把 `?? 0` 加回 ⇒ 2 条红；改成投影无条件覆盖实时 ⇒ 恰好 1 条红。#255 前端②③④ 起 431→488：**新增 3 个 spec 文件 +57** —— `lib/forcePasswordGuard.spec.ts` 15（受限态守卫判据的函数级单测 11 + 熔断预算 3 + 「超预算后 `used` 不再增长」1，后两条是主 agent 亲跑变异「先加后判」当时全绿暴露的缺口）、`lib/forcePasswordErrors.spec.ts` 16（错误码 → 键的映射表表级断言 + 双语取真文案）、`views/ForcePasswordErrors.spec.ts` 24（渲染侧 / `[object Object]` 五形态 / 全局 403 兜底）；`router.spec.ts` 11→13（熔断接线：连续 16 次真落地导航不消耗预算 + `vi.mock` 造两态判据复现死环证明熔断不是装饰）；`views/ForcePasswordChangeView.spec.ts` 21 条一字未改。主 agent 独立复跑变异取证：`reset()` 空实现 / 默认预算 12→2 / 先加后判 / 注释 `router.afterEach` 归零（(a)(b)
   双红）全部**秒级红在具名用例上、零挂死**。#255 前端①「强制首登改密屏」起 410→431：新文件 `views/ForcePasswordChangeView.spec.ts` 21 条 —— 闸门渲染、「关不掉」（无 dialog/遮罩/关闭按钮且改 URL 也进不去）、深链刷新重建、`/login` 不是绕过口、成功链路必须重新 `GET /api/me`（禁止本地清旗标）、**false 一切照旧**、双语键集逐字一致、`toDisplayText` 的 `[object Object]` 反证；旧 29 文件一字未改仍全绿。#261B「重试上一条」起 391→410（`workbench.spec` +8 状态机/守卫、`ComposerBar.spec` +7 三态渲染与转发、`useEventStream.spec` +4 横幅 errorCode 两态与 i18n 同形）；后端与 runner 基线不变（**1187 / 286**，2026-10-15 本机复现）。
   `NODE_ENV=development` 是**必需**的：devDependencies（vite/tailwind/vitest）在 `NODE_ENV=production` 下会被 `npm ci` 跳过。
   基线拆解：**23 文件 / 329 通过**（#246 交付② 单 A 与 #252 时的基线）+ `#246 交付② 单 B`（工单 `feat-261011-B2`，纯前端）净增 **6 文件 / 62 项**：
   预览端口面板的端点与票 URL 拼装 15（`src/lib/previewPorts.spec.ts`）、数据层（签票时机 / 新标签地址 / 改块 body）12
   （`src/composables/usePreviewPorts.spec.ts`）、列表四态与 `state` 口径 13（`src/components/PreviewPortsPanel.spec.ts`）、
   工作台区块（进视图拉列表 + **未点击不得签票**）6（`src/views/WorkbenchPreviewPorts.spec.ts`）、
   管理台改块（**未确认不得发 POST** / 409 全文 / 400 指 `block_start`）10（`src/views/AdminPreviewPorts.spec.ts`）、
   i18n 双语键集对齐 6（`src/i18n/localeParity.spec.ts`）。既有 329 项一条没改、一条没红。

**镜像构建校验（261125 起只在 `workflow_dispatch` + `build_images=all` 时跑，三镜像全建）**

| 镜像 | 构建上下文 / Dockerfile | 触发路径 |
|---|---|---|
| portal | context `.`（仓库根）+ `portal/Dockerfile`（= `deploy/docker-compose.yml:111-113` service `station-portal`） | `portal/**`、`package.json`、`package-lock.json`、**`docs/data/**`、`deploy/migrations/**`、`.dockerignore`** |
| FDE | context `runner/`（= `portal/integration/lib/fde-image.mjs:36` 的 `build -t <img> runner/`） | `runner/**` |
| fde-proxy | context `deploy/fde-proxy`（= `deploy/docker-compose.yml:63-65` service `station-docker-proxy`） | `deploy/fde-proxy/**` |

- 后三类是**按仓库实际补的**：`portal/Dockerfile:31` COPY 了 `docs/data/`、`:34` COPY 了 `deploy/migrations/`、
  根 `.dockerignore` 参与 context `.` 的上下文计算 ⇒ 它们变了镜像内容就变，不构建校验就是假绿。
  （工单原表只列了 `portal/**` + 根 `package*.json`。）
- CI **不传** `HTTP_PROXY/HTTPS_PROXY/NO_PROXY` build args，也不加 `--network=host`：
  `runner/Dockerfile:55-74` 那层从 github.com / dl.gitea.io / gitlab.com 直连下 gh/tea/glab，
  本开发机在墙内必须走代理（`fde-image.mjs:26-40`），GitHub runner 直连可达；
  而 **build args 参与 Docker 缓存键** ⇒ CI 恒不传，缓存键保持稳定。

---

## 2. Release → deploy (digest pin)

**Flow overview**

```
① Align the version numbers (§7) → ② git tag vX.Y.Z && git push --follow-tags (in this sandbox = the main agent cherry-picks, then pushes)
→ ③ release.yml pushes the three images; the job summary / artifact `images-digest` provides the digest list
→ ④ On the deploy machine, change the three IMAGE variables in deploy/.env to immutable pins → ⑤ docker compose up -d
→ ⑥ If the FDE image changed, the FDE container must also be rebuilt (see item 5 below)
```

⚠️ **If this release includes changes to `deploy/litellm/config.yaml`** (e.g. `litellm_settings`): `up -d` does **not** restart
`station-litellm` (it is a bind mount; when the file content changes the container does not rebuild or restart on its own) ⇒ you must
explicitly run `docker compose --profile litellm restart station-litellm`, otherwise the configuration **takes no effect and raises no
error at all**. Measured on 2026-11-24 (#719's `timezone` + `budget_reset_time`): before the restart, `budget_reset_at` returned by
`/key/info` was still UTC midnight, and only after the restart did it become local midnight — looking only at "container Up" would make
you believe it had taken effect.

**Prerequisite (deploy machine): GHCR pulls now work without credentials**

The repo `ErixWong/erix-station` **is now public** (originally private; visibility confirmed by measurement on 2026-10-19, the exact date it was turned public was not verified),
and the three GHCR packages (`erix-station-portal` / `erix-station-fde` / `erix-station-fde-proxy`) all report REST `visibility` = `public`
⇒ **the deploy machine can `docker pull` anonymously, without running `docker login ghcr.io` first** (measured: an anonymous token fetched the `latest` manifest with `200`).

```bash
docker pull ghcr.io/erixwong/erix-station-fde-proxy:latest   # no credentials needed
```

The historical procedure (only needed on machines whose packages are still private, or if the packages are made private again in the future):

```bash
# username = your GitHub username; password = a PAT (classic: tick `read:packages`;
# fine-grained: grant `Package: Read` + `Contents: Read` on the target repository)
printf '%s' "$GHCR_PAT" | docker login ghcr.io -u ErixWong --password-stdin
docker pull ghcr.io/erixwong/erix-station-fde-proxy:latest   # if the pull goes through = the login is in place
```

Credentials land in `~/.docker/config.json`; after rotating the PAT you must log in again. CI **pushing** images still uses the built-in `GITHUB_TOKEN` (`packages: write`), which is unrelated to this section.

⚠️ **Do not confuse the two kinds of pull failure** (both look like "the image was never pushed"):
- `denied: requested access to the resource is denied` = **permissions** (package is private / not logged in / token lacks `read:packages`) — first check whether the Actions run is green;
- `MANIFEST_UNKNOWN … OCI manifest found, but Accept header does not support OCI manifests` = **not permissions**: it is the probe command's
  `Accept` header is missing `application/vnd.oci.image.manifest.v1+json` (easiest to trip on when hand-rolling the registry API with `curl`; add it and you get 200).
  ⇒ when probing visibility with `curl`, **404 does not mean private**; the authoritative criterion is the `visibility` field of REST `GET /users/<user>/packages/container/<pkg>`.

1. **Release**: `git tag v0.2.0 && git push --follow-tags`. `release.yml` verifies that the
   `tag` with the leading `v` stripped must equal the `version` in `package.json`; if they differ it **fails explicitly and prints both current values**.
2. **Get the digest**: pick any of the three sources (their content is identical) —
   - the **job summary** of `release.yml` (contains the three lines you can paste straight into `deploy/.env`);
   - `images-digest.json` inside the artifact **`images-digest`**;
   - if a GitHub Release has been created for that tag, the same-named file is attached to the Release (a tag push does **not** create a Release automatically;
     to attach it, run `gh release create vX.Y.Z --notes '...'` first, then re-run `release.yml` via `workflow_dispatch`).
3. **Update `deploy/.env` on the deploy machine** (permission 600, never committed):

   ```bash
   STATION_PORTAL_IMAGE=ghcr.io/erixwong/erix-station-portal@sha256:<digest>
   FDE_IMAGE=ghcr.io/erixwong/erix-station-fde@sha256:<digest>
   STATION_DOCKER_PROXY_IMAGE=ghcr.io/erixwong/erix-station-fde-proxy@sha256:<digest>
   ```

    ⚠️ **prod mode (`FDE_DEV_MODE=0`) accepts only two shapes**, otherwise portal refuses to start (the two-shape gate now sits at `portal/src/config.js:160-194`;
    the old coordinate `:121-123` is stale — checked on 2026-11-14, `imageIdRef`/`repoDigestRef` and that `throw` are both inside this range now):
    - shape ① `image@sha256:<64hex>` (manifest digest, the `digest` field of `images-digest.json`);
    - shape ② `sha256:<imageId>` (config digest, = `docker image inspect --format '{{.Id}}'` on the deploy machine; the `imageId` in the list).
    The list provides both shapes; pick either one — mixing them will not match up (§3).
4. **Start the stack**: `docker compose -f deploy/docker-compose.yml up -d` (these three image references are
    `${VAR:?}` with **no default value**: if unset (an empty value counts as unset) it **errors out immediately and names the variable**, and never silently falls back to the
    `:local` local image (#643) — so a digest pin that is not written into `deploy/.env` means the stack does not come up, rather than quietly running the wrong object;
    CI/CD does not change the deployment shape on its own; `FDE_IMAGE` is also the proxy's `IMAGE_ALLOWLIST`,
    `deploy/docker-compose.yml:93` — when you change the FDE pin the two places share one source, so you do not have to change the proxy allowlist separately).
5. **Changing the FDE image requires rebuilding the container explicitly**: `ensureFdeContainer` (`portal/src/provisioner.js`; the function body now starts
    at `:353` and ends at `:413`; the old coordinate `:305-322` is stale — checked on 2026-11-14 with `grep -n 'function ensureFdeContainer'`)
    **creates the container only when it does not exist**; it does not rebuild because the image changed.

   ```bash
   docker rm -f fde-<name>
   docker compose -f deploy/docker-compose.yml exec -T station-portal \
     node portal/src/cli.js provision-fde --fde-name <name>
    docker inspect -f '{{.Image}}' fde-<name>   # must equal the new imageId (sha256:<...>)
   ```
6. **Verify**: `docker image inspect --format '{{.Id}}' <the image that was pulled>` == the `imageId` in the list;
    `docker inspect -f '{{index .RepoDigests 0}}' <image>` retrieves the repo digest used by shape ①.

---

## 3. digest semantics: why `--provenance=false --sbom=false` is mandatory

- When attestations are enabled (`docker/build-push-action@v6` has **provenance on by default**), the digest that gets pushed points at
  the **attestation index** (besides the image, its child manifests also carry provenance/sbom), and it is **not equal** to what the deploy machine's
  `docker image inspect --format '{{.Id}}'` reports (that one is the **digest of the config blob**) ⇒ since we use `.Id` / `@sha256:` as the deploy pin
  (the two-shape gate at `portal/src/config.js:160-194`; the old coordinate `:119-123` is stale), a manual comparison never lines up.
- Once they are off, what gets pushed is a **single image manifest**, whose `config.digest` is exactly the `.Id` the deploy machine sees. Equivalence measured on this machine:
  in the `blobs/sha256/<Id>.json` produced by `docker save`, **the file name is the `.Id` itself**, and the sha256 of that file's content again equals that file name
  (content addressing) ⇒ `manifest.config.digest == docker image inspect .Id`.
- Step ⑦ of `release.yml` therefore records two things: `digest` (manifest, shape ①) + `imageId` (config, shape ②),
  and it reads the registry manifest on the spot with `docker buildx imagetools inspect --raw`; if an attestation child manifest is still hanging off the
  manifest, it warns explicitly in the log (provenance/sbom were not turned off).
- The reason step ③ uses `docker/setup-buildx-action` (docker-container driver): the **default `docker` driver rejects attestation outright**
  (measured on this machine: `--provenance=true` → `Attestation is not supported for the docker driver`),
   under that driver the `provenance/sbom` switches are moot, so "they are off" cannot be guaranteed.
- The build check in `ci.yml` uses `docker buildx build --load` (the default docker driver); the artifact exists only locally and is never pushed, so no digest problem arises.
- Single architecture `linux/amd64`, tags `<version>` + `latest`; **does not push `:local`**, and does not change the compose default tag.

---

## 4. Account budget semantics (going over means **usage stops**, not billing)

- GitHub Free; Linux `$0.006/min`, Windows `$0.01/min`, **macOS 3-core `$0.062/min` (≈10×)**
  ⇒ that is why the workflows contain **no matrix and no macos/windows runner**; this is a red line.
- **Both the Actions and the Packages budget are `$0` with `Stop usage = Yes`** ⇒ going over **stops usage instead of charging**.
  Consequence: **CI can be stopped silently mid-month, with no red light in the UI** (it does not fail, it simply does not run).
   Investigation habit: after committing to main, **confirm that a CI run really exists**; if there is no run, use the fallback manual re-run below.
- Actions storage (artifacts + cache) and the Packages general quota **share 500MB** ⇒
   the `release.yml` artifact carries only a single `images-digest.json` (<2KB, retained 14 days);
   `ci.yml` uploads no artifact, does not enable `setup-node`'s npm cache, and does not enable buildx `type=gha` caching
   (the three `npm ci` runs on a warm cache cost ~3s in total; those seconds are not worth the quota risk; if you really add caching, first confirm it will not eat through the 500MB).
- **Fallback = rerun the same set of gates locally by hand** (maps one-to-one to steps ①–④ of `ci.yml`, run from the repository root):

  ```bash
  # ① syntax floor
  git ls-files -z -- '*.js' '*.mjs' | xargs -0 -n1 node --check
  # ①′ runtime identity diagnostics (report this first for ownership-type failures)
  id -u; id -g; id; uname -a
  # ② root unit tests
  npm ci && npm test
  # ③ runner unit tests (do not use `node --test runner/test/`)
  ( cd runner && npm ci && node --test )
  # ④ frontend (NODE_ENV must not be production)
  ( cd portal/frontend && NODE_ENV=development npm ci && npm run typecheck && npm test )
  ```

   Local fallback for the image build checks: `docker buildx build --load -t x .` (portal, `-f portal/Dockerfile`),
   `docker buildx build --load runner/` (FDE; on this machine you must first pass the proxy and `--network=host` following the recipe in `fde-image.mjs`),
   `docker buildx build --load deploy/fde-proxy`.

### 4.1 Real-database tests: run by hand locally / before a release (since #665 no longer silently skipped, since 261125 not in CI)

The root gate only looks at `# fail`; a real-database leg that is silently skipped is the same colour as a passing job — that rule is unchanged,
but **where it runs changed**: since 261125 CI no longer starts a `postgres` service and no longer runs step ②′,
instead run `npm run check:ci-legs` by hand locally or before a release (requires `TEST_DATABASE_URL`).
It still really runs every entry of the "must really run" list and asserts `# skipped == 0` and that `pass` reaches the expected count;
when `TEST_DATABASE_URL` is absent it names explicitly "these legs did not run this time" and exits rc=1 (never silently).

The **three** currently wired in (only add a service; no new job, no matrix, no Playwright):

- `portal/test/migrate-fresh-db.test.js` — empty database → baseline → bootstrap → all incremental migrations, 5 cases;
  bootstrap performs a `CREATE ROLE` and pg-fixture performs a `CREATE DATABASE` ⇒ the service account must be a superuser.
- `npm run test:integration:prompts` (`portal/integration/platform-prompts-db.mjs`) — the write side really executes
  the SQL and seeds rows (`FOR UPDATE` can only lock rows that already exist), 7 cases; runs `CREATE SCHEMA` inside the injected database.
- `portal/test/api-tokens-db.test.js` — #736's real-database leg for API tokens (the `revoked` predicate, the `last_used_at` window,
  `ON CONFLICT`). This document previously listed only two legs ⇒ the third was caught by `check:doc-impl`'s leg-name comparison (the exemption ledger entry was cancelled accordingly).

**The fourth one that used to be here and is not anymore (#777 A6 deregistration / retirement note)**: `prune-checkpoints-db` — the real-database leg
 originally configured for `0034-prune-stale-run-checkpoints.sql`. Its **judgement target is gone as a whole**: the `run_checkpoints` table was dropped by migration
 `0041-retire-run-checkpoints.sql:49` with a single `DROP TABLE IF EXISTS public.run_checkpoints` (the run snapshot vertical slice retired along with erix-agent 0.33.0, issue #640),
 and the matching test file was deleted in full during #640's M4 cleanup. Criterion checked now: `ls portal/test | grep -c prune` ⇒ **`0`**
 (this document deliberately does not spell out the full path: the leg-name comparison above treats every `portal/test/*.test.js` appearing in the text as "that file must exist",
 so writing a deleted file name back in would create one red on the spot). ⚠ **Do not copy it back**: the `0034` migration file is still in the chain and **must not be changed by a single byte**
 (changing one byte of an already-applied migration = every existing database refuses to start, see the header comment of `0041`), but the table it pruned is gone ⇒ that leg has nothing left to prune.

The standing "**a skip does not count as green**" gate: `scripts/check-required-legs.mjs` (root script `npm run check:ci-legs`,
 runnable locally too). For its "must really run" list: with `TEST_DATABASE_URL` it really runs each entry and asserts `# skipped
 == 0` and that it really produces passes (skip>0, or pass below the expected count ⇒ red); without `TEST_DATABASE_URL` it names explicitly
 "these legs did not run this time" and exits rc=1 (never silently). To wire in the remaining `test:integration:*` legs later, you only
 add one entry to the script's `REQUIRED_LEGS`.

**Debt with a criterion: `REQUIRED_LEGS` is a hand-copied array and does not parse `.github/workflows/ci.yml`** (#777 batch D4; the tool is not built, this is **not** "already done")

- **What is the risk**: the gate is accountable only for its own list. How many entries the list holds and which ones they are,
  versus whether those steps **really exist** in `ci.yml`, are currently two unrelated sources of truth: adding an entry to `REQUIRED_LEGS` while forgetting to wire it up in the workflow (or the reverse: deleting a step in the workflow while the list stays put),
  turns nothing red — the sentence above in §4.1, "this document previously listed only two legs", surfaced only thanks to `check:doc-impl`'s **document ↔ list** comparison,
  while the "list ↔ workflow" leg has no machine comparison to this day.
- **The criterion (if you build it, build it this way; **what this section writes is a tool proposal — today it must not be switched on as a gate**)**: parse from `.github/workflows/ci.yml` the set of **direct commands** appearing in all `run:` steps (recognise at least three shapes: `npm run test:integration:*`, `node --test <path>`, `npm run check:ci-legs`), normalise them against the `id`/`argv` of `REQUIRED_LEGS`, then compare; **if any single "direct command" of a target leg is missing, rc=1**, naming which entry is missing and on which side.
  - **Two things must be nailed down first, otherwise it is all false red the moment it ships**: ① **does indirect execution count** — `npm test` transitively runs many tests, but those do **not** count as a target leg's direct command; ② **where the "legitimately absent list" lives** — it must be a **named list carrying reasons, inside the same file** (for example add `absentInCi: <one-sentence reason>` on `REQUIRED_LEGS`); wording like "somewhere the document says it is not in CI", which needs human alignment, is not allowed.
- **What running this criterion today would give** (do not misread a red as a regression): `REQUIRED_LEGS` has 3 entries, and the `run:` steps of `ci.yml` contain **none of them**
  (verified right now via two routes: `grep -n 'npm run\|node --test' .github/workflows/ci.yml` ⇒ only comment lines and `npm test`; **an independent YAML parse as the second route** ⇒ the workflow has **7 `run:` steps**, `REQUIRED_LEGS` has **3 entries**, and the three target legs' **direct commands hit 0** (the missing ones are exactly `migrate-fresh-db`, `test:integration:prompts`, `api-tokens-db`); the gate itself has been out of CI since 261125)
  ⇒ **a non-empty difference is expected**, which is why the parser must ship with a "legitimately absent list" (every leg that §4.1 of this document already declares as "not in CI" must be written into that list),
  otherwise it is all false red the moment it ships. This is also why it is a **tool** rather than a gate that can simply be switched on today.
- **This ticket deliberately left it alone**: that thing is a parser (it must read YAML and settle the normalisation rules), not the gate itself; mixing it into this ticket would make a chunk of tool code jump out of a diff whose job is document correction.
  Do it in a separate ticket (the entry point is in this very section: `scripts/check-required-legs.mjs` + `.github/workflows/ci.yml`).

**Newly added minutes (measured locally, not estimated)**: the wall clock of the **first two** legs is `migrate-fresh-db` **17.8s** +
`test:integration:prompts` **1.6s** ≈ **19s** (the sum of the **first two**; the wall clock of the third leg, `api-tokens-db`, was not measured by this document,
 so do not read this sentence as the sum of all three; it includes node/npm startup; the 5 `pg-fixture` database creations are all counted inside
 those 17.8s of the migrate leg; the prompts leg creates 0 databases and only creates a schema). On top of that comes starting the `postgres:16` service container
 + the `pg_isready` health wait (that image is small on an Actions runner, on the order of a few seconds to a dozen seconds). In total **about 0.5–1 minute added**,
 stacked on top of the current volume of 2m6s–2m34s (see the current-price block in §1) that is about 3 minutes, still inside `timeout-minutes:
 20` and the 3–5 minute rule. If the service starts more slowly or the legs multiply and approach the ceiling, handle it with the §4 habit "stopping has no red light".

---

## 5. Why GHCR is free, and the fallback path

- Basis in the source: what GitHub Docs write about storage and bandwidth for **container packages** is "currently free of charge"
  (a policy change comes with **≥1 month** notice); what is billed is the general Packages quota (Actions cache/artifacts + non-container packages),
  i.e. the 500MB from §4. All three kinds we push are **container images** ⇒ they land on the free side.
- **Fallback**: once billing starts, push instead to a self-hosted **`registry:2`** on this machine (data directory placed at `/docker/registry` per the global convention),
  and change compose's `FDE_IMAGE` / `STATION_PORTAL_IMAGE` / `STATION_DOCKER_PROXY_IMAGE` to
  `127.0.0.1:<port>/...@sha256:<digest>` (or `registry:5000/...`; the registry host detection at `portal/src/config.js:176-191`
  accepts a host that carries a port; the old coordinate `:104-114` is stale — that block is now entirely cookie attributes).
  **The cost**: GitHub Actions **cannot push into a NAT-ed local machine** (there is no inbound channel to this machine) ⇒ at that point **the build moves back to this machine as well**,
  CI falls back to "run only the gates", and image build/push becomes a local script + the very same digest-list format.

---

## 6. e2e 为什么不进 CI

`portal/integration/wp*-e2e.mjs` 不进 CI，理由都是硬依赖：

❗ **例外（#665）**：本节排除的是需要 docker daemon/IPAM/Tailscale 的 **e2e 栈**。只依赖裸
`postgres` service（无 docker daemon / 无 IPAM / 无 Tailscale）的真库腿（`migrate-fresh-db` 与
`test:integration:prompts`）**不属本节排除面**，已于 #665 接进质量门禁（见 §4.1）。

1. 需要 **docker daemon + 起整栈**（postgres / traefik / litellm / portal / proxy / 真 FDE 容器）。
2. **按栈派生的 IPAM 池（两腿同源）**（#227.3 立题，#270 才真的能分开）：
   `assertIsolatedEnvironment()`（`lib/isolated-env.mjs`）硬断言两腿——
   · 放行面 `FDE_IPAM_POOLS`（= proxy `IPAM_POOLS`）：每段必须在隔离族 `10.201.0.0/16–10.299.0.0/16`
     内，共享段 `10.200.0.0/16` 一律拒；
   · 分配段 `FDE_IPAM_POOL_LARGE`（→ portal `IPAM_POOL_LARGE`，#270 的旋钮）：必须被 portal 自己的
     `resolveIpamPools()` 接受（= 落在 DDL 保留段 `10.201.0.0/16` 内）、必须是保留段的**真子段**
     （整段 = 并行必撞的旧口径）、且必须被放行面覆盖（不覆盖 ⇒ provision 建 `fde-*` 网络被 proxy 拒）。
   两腿的正规值由 `deriveStackIpamPoolEnv(STATION_STACK_ID)`（= `deriveFdeIpamPools`）**一次派生**：
   栈 id 数字 mod 99 ⇒ `10.201.(1 + n%99).0/24`。⚠️ 旧口径「新的 /16 族 + 缺省再兜一段 `10.201.0.0/16`」
   已废：baseline 的 `fde_networks` CHECK 把 `pool='large'` 钉在 `10.201.0.0/16` 里，新 /16 分出来
   就是 INSERT 23514，那支派生段从来没能真的被分配（#270 正文）。护栏还断言一堆隔离栈专属 env
   （容器名、端口、`FDE_DEV_MODE=1`（tag 形态 FDE 镜像必需，#227.1）、`STATION_DB_DIR` 必须在临时目录且
   **不存在**）；GitHub runner 上没有这套网络前提。
3. 需要**泛域名解析 + Tailscale**（`*.fde.erix.vip` → 宿主 tailnet IP，取值见冷层 `~/projects/docs/station-dev-machine.md`）与宿主 Traefik host 网络。
4. 分钟成本：一条 e2e 链路跑下来在 CI 里要占十几分钟，Free 额度撑不住（§4）。

**口径**：e2e 由**主 agent 在部署机上、本机隔离栈**跑（`wp2a` / `wp3a` / `wp3b` / `wp5` / `wp6`），**部署前**执行；
CI 只保证「语法 + 单测 + 类型 + 镜像能构建出来」。其中 `wp2a` 已按 #268 决策第 2 条重建为「FDE 开户 →
userspace/端口下发对账 → 预览签票链路 → 去置备 + offboarding 收敛」的小包（工单 F，旧形态里「POST
/api/projects → 项目级 ports.json → 删项目回收端口」的断言对象已从产品里消失），与其余几支共用
`lib/isolated-env.mjs` 的隔离护栏 / Traefik 静态配置 / edge watch 桩，另加 `lib/ports-reconcile.mjs`
（`~/.erix/ports.json` ↔ `port_allocations` 逐条对账件）；静态口径由 `portal/integration/isolation-negative.mjs`
钉住（它不在 `node --test` 发现面里，缺省 rc=1 是负例证据本体，进 CI 用 `--strict`）。

---

## 7. 发布前置：版本对齐（**每次发布现验，别抄本文写过的数**）

- **先现验再下结论**（261110 实测：`package.json` 与最新 tag 都是 **0.1.66**，本节曾写的「`0.1.0` vs
  `v0.1.1`」已不成立）：`git tag --sort=-creatordate | head -1` 与
  `node -p "require('./package.json').version"`。两者不等 ⇒ 拿该 tag 跑 `release.yml` 会在步骤 ①
  **失败**（同时打印两者当前值）。
- 发布前动作（一次改齐，别只改一个）：
  1. `package.json` 的 `version` = 目标版本（**这是硬门**）；
  2. `runner/package.json`（FDE 镜像与宿主引擎同源，`release.yml` 只警告不阻断）；
  3. `portal/frontend/package.json`（纯展示，建议一并对齐）。
  然后 `git commit` → `git tag vX.Y.Z` → 推 tag。
- **打 tag 前必须现查这个 tag 是否已经存在**：`git ls-remote --tags origin | grep "vX.Y.Z"`。
  261117 实测的现场：并行 session 在我执行 `git tag` 之前 8 分钟就打了 `v0.1.70` 并跑完 release
  （`43910657016` success），我的 `git tag -a` 直接 `fatal: tag already exists`——**这是运气好**；
  若对方打的号与我打算的号不同（例如他打 0.1.70、我打 0.1.71），我会在**别人的发布之上**再叠一版，
  两边的 tag 指向两棵不同的树，谁都不知道 0.1.70 里到底有什么。
  现查两件：① 目标 tag 是否已存在；② 它指向的 commit 是不是我准备打的那个（`git rev-parse --short vX.Y.Z^{commit}`）。
- **tag 必须指向「我们验过的那份树」**：261117 实测的第二个坑——`v0.1.70` 指向 `a5deeb7`（版本号那单的合并），
  而该单的**交付物（e2e 脚本）合并在它之后** ⇒ tag 的树 ≠ main，差的正是交付物本身。处置口径：
  **不动已发布的 tag**（镜像不可变，移动 tag = 造假），从 main 重切下一版（0.1.70 → 0.1.71）并记账。
  ⇒ 顺序永远是「**要交付的东西全部合进 main** → 版本号 PR 合并 → 打 tag」，别在还有 PR 在飞时打 tag。
- 依赖 `erix-agent` 是公开包（三份 lockfile 的 `resolved` 全指 `registry.npmjs.org`）⇒ **CI 不需要 NPM_TOKEN**，
  也不需要任何新 secret（GHCR 登录用内置 `GITHUB_TOKEN`）。

---

## 8. 已知坑（本工单验证时实测）

- **runner 的 uid/gid 与开发机不同 ⇒ 属主类断言直接 EPERM**（工单 C2，Actions 首跑
  run 38041183692 / 38041175079：`npm test` 16 项红，错误全部是 `EPERM: operation not permitted, fchown`）。
  - 根因：非特权进程只能把属主改成**自己的 euid**、把属组改成**自己所属的组**（`chown(2)`/`fchown(2)` 硬约束）。
    开发机恰好是 `1000:1000`，与产品默认 `FDE_USER_UID/GID=1000`（`portal/src/config.js:211-212`）撞车 ⇒ 问题被掩盖；
    GitHub runner 的用户不是 `1000:1000` ⇒ `fchown(fd, 1000, 1000)` 当场 EPERM。
    本机实测复现：`docker run --rm -u 1001:1001 … node --test portal/test/git-credential.test.js portal/test/git-cli-config.test.js`
    在 `main` 代码上恰好复现出 CI 里那 16 条（名字逐一对得上）。
  - **口径：测试不得硬编码 uid/gid。**「宿主侧属主」一律取进程自身
    （`const SELF_UID = process.getuid?.() ?? 1000; const SELF_GID = process.getgid?.() ?? 1000;`，
    同时注入 `config.fdeUid/fdeGid` 并用作断言期望值）；只取自身并不是放水——断言仍然是
    「落盘属主 == 配置里给的 fde 属主」，只是那个属主在非特权环境**只能**是自身。
    确实需要「能 chown 到任意属主」才有意义的断言走 `process.getuid() === 0` 的 **root-only 分支**，
    跳过时显式打印原因，**不许用 try/catch 把 EPERM 静默吞掉**。
    语义钉桩见 `portal/test/fsutil-chown.test.js`（自身属主必成功 / 外部 uid 非 root 必 EPERM 且 fail-closed /
    组侧同受限 / root 分支断言真能 chown 到任意外部属主）。
  - **这不是产品缺陷**：生产 portal 以 root 运行（`portal/Dockerfile:37` ⇒ 持 `CAP_CHOWN`），
    `setGitCredential` / `git-cli-config` 里的 `uid: config.fdeUid ?? 1000` 在生产下成立；本轮产品代码零改动。
    （若将来 portal 改成非 root 跑，`setGitCredential` 会真的 EPERM——那是产品口径变更，需单开工单。）
  - **可移植性复跑口径**（不需要真 runner）：
    `docker run --rm -u 1001:1001 -v "$PWD":/work -w /work <node 镜像> npm test`（非 root 分支）
    与 `-u 0:0`（root 分支）各跑一遍，两次都必须 0 失败。
    本开发机上 `unshare -r` / `setpriv --reuid` 都不可用（`kernel.apparmor_restrict_unprivileged_userns=1`
    且没装 `newuidmap`/`newgidmap`）⇒ 用 docker 的 `-u` 代替。
  - ⚠️ 以 root 跑全量单测另有 4 条**既有**用例会红（`offboarding.test.js` 的 F3/D3、`routes.test.js` 的 F3-5/N5）：
    它们靠权限位模拟 EACCES，而 root 无视 0000 权限——与本轮属主口径无关（`main` 基线同样红），
    CI 跑在 uid 1001 上不受影响。
- **同机并发跑测试会假失败**：`runner/test/shell-tools.test.js` 的两条 abort 用例扫 `/proc` 找残留
  `sleep 30.211 / 30.212`（`runner/test/shell-tools.test.js:145-207`）。若同时有另一份测试在跑
  （例：根 `npm test` 与 `cd runner && node --test` 并行），会看到对方的进程 ⇒ 报「abort 后仍有残留命令」。
  CI 里各步是**顺序**执行的，不受影响；本机手工复跑时**别并行**。
- `docs/data/schema.sql` 是**冻结 baseline**：`portal/src/migrate.js:137-138` 对整个文件文本（含注释）算
  sha256 做启动校验 ⇒ 一个字节都别改（改了会让已应用 baseline 的库拒绝启动）。
- `portal/Dockerfile:2` 与本仓 §1 的前端那一步（步骤 ④）同理：镜像构建阶段也**不能**在 builder 里设 `NODE_ENV=production`。
- workflow 里嵌 JS 时**不要**用单引号包裹的多行 `node -e '...'`：JS 里的 `''` 会关掉 shell 引号
  （actionlint/shellcheck SC1078 抓到过），一律走 `cat > "$RUNNER_TEMP/x.mjs" <<'MJS'` 再 `node` 执行。
