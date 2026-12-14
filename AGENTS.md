# erix-station — Project AGENTS.md

> **Language:** English · [简体中文](AGENTS.zh.md)

> Project-specific rules; shared conventions live in `~/projects/AGENTS.md` (global). This file ships with the repo.
> Remote `https://github.com/ErixWong/erix-station.git` (public); **issues / PRs live on GitHub**, not Gitea.
> **This page holds policy only**: a line earns its place only if it can be rewritten as an imperative (do X / don't do X / what to do on conflict);
> "what value X is / what X looks like / what once went wrong" is a fact — write it into `docs/` and leave a pointer here.
> Gate: `npm run check:agents-hotlayer` (see the header of `scripts/agents-hotlayer-budget.mjs` for its scope).

## 1. Project Positioning

**FDE Station** — a development work-station platform (a host platform) for FDEs.

- **One container mini-computer per FDE**, one project at `~/projects/<project>` inside the container, the worker's cwd lands directly in that project dir (§7)
- **erix-agent is the engine**: this project implements no agent logic, only the host side — "who's using it / where it runs / how to access / how much it costs"
- **Single entry point**: Traefik single entry + wildcard domain, auth at the edge, apps unaware
- **Boundary**: the agent has no built-in security (erix ADR-009); **the sandbox is provided by this project**
- **Depend on erix-agent only through its public API** (`runToolLoop` / `TranscriptStore` / `erix-agent/tools`),
  **do not change its behavior**; gaps in upstream capability go to
  [erix-agent](https://github.com/ErixWong/erix-agent) issues, not worked around in this project

## 2. Three Invariants (read before changing code)

1. **The container is the trust boundary**: FDE containers publish no ports, mount no `docker.sock`, hold no platform secrets
2. **Ingress is the only path**: any design where "you can reach it bypassing Traefik too" is a bug
3. **The DB is the source of truth for state**: containers are cattle; after a rebuild they must be recoverable from DB + volumes

## 3. Code & Documentation Structure

```
portal/     # admin-platform service: users/projects/ports/container lifecycle/events/LLM gateway
runner/     # in-container agent worker (wraps erix-agent, runs runToolLoop)
deploy/     # compose, traefik config templates, FDE container templates
docs/       # docs map docs/README.md + design/ + api/ + data/ + ops/ + deploy/ + maintenance/
```

- **Read three docs before starting**: `docs/README.md` (docs map), `docs/design/fde-platform.md` (main spec),
  `docs/design/principles.md` (the why and the rejected options)
- **No script gate for text/semantic changes** (translation, wording, prompts, doc prose all fall here): scripts can only see shape, not meaning;
  `if/else` written to "look reviewed" just trades attention for effort spent editing constants. A gate should manage only **mechanically decidable facts**
  (does a file exist, does a script load, a command exit code, a contract field shape, whether a coordinate leaked into the repo);
  whether text is right is pinned by **unit tests asserting concrete literal expectations** + a real-machine leg rendering + a human reading. Cases and rejected options ⇒ `docs/design/principles.md` §3 (#803).
- **Doc discipline**: when the spec doesn't cover something, derive from principles; if it doesn't conflict with the spec, write it into the docs;
  **if it conflicts, raise an issue — do not change the design unilaterally**
- **No dates in `docs/`**: no date in a doc file name, no date in a doc title. Ask first **"is this temporary or permanent?"** —
  **temporary** ⇒ its place is the **issue and issue replies** (or the PR body), it does **not** land in `docs/`; **permanent** ⇒ strip the date and merge it into the matching topic page.
  **New docs are therefore always named without a date** (user ruling 2026-12-14, bookkeeping issue #1024; the rejected alternative ⇒ `docs/design/principles.md` §3)

## 4. Development Commands

| command | purpose |
|---|---|
| `node --check <file>` | syntax floor (zero-dependency Node ESM) |
| `npm test` | unit tests (`node --test`, repo root); **verdict is the exit code only, don't grep the summary line** |
| `node --test 'runner/test/*.test.js'` | runner-side unit tests (`node --test runner/test/` is rc=1 on this machine — that's the convention, not a regression) |
| `npm run check:frontend` | frontend gate (one root command = `typecheck` + `vitest`; **verdict is the exit code only**, see `docs/testing.md` §1.2.2); **for a single file use `timeout 240 npm test -- src/xxx.spec.ts`** (`npx vitest run <file>` hangs permanently on this machine) |
| `docker compose -f deploy/docker-compose.yml up -d` | start the platform stack locally |

- **Test isolation**: tests touching user config / container networks must inject path parameters and never touch the real environment.
- **Don't set `NODE_ENV=production` when running frontend tests** (it makes `emitted()` permanently empty ⇒ false red); new cases shouldn't use `w.emitted()`,
  assert via DOM / request stubs instead.
- **Before acceptance / release, reinstall dependencies and re-run to get a baseline**; each worktree carries its own `node_modules` (`npm ci --offline`).
  The red line on dispatch is "don't change dependency versions, don't commit lockfile changes", **not** "don't install dependencies".
- Local test-environment pitfalls and dev-stack login facts ⇒ `docs/testing.md` §1.3; local coordinates (versions / port occupancy / credential paths) ⇒ cold layer `~/projects/docs/station-dev-machine.md`.
- **When GitHub is unreachable from this machine, re-verify the proxy config before touching git — don't retry blindly** ⇒ global §3.7; local proxy values / hostnames ⇒ cold layer `~/projects/docs/station-dev-machine.md`.

### 4.1 Dev-stack Access & Probe Conventions (local dev only)

- Entry point, accounts, credential-file location, current second-factor status ⇒ `docs/testing.md` §1.3; **the login body field is `login`, not `username`**
- **A script/agent calling the API ⇒ log in with the dev-only script account**
  (**its name is a dev coordinate → its value and credential path are cold-layer only, see
  `~/projects/docs/station-dev-machine.md`; called "the script account" below**) (password straight-through: no email code and no TOTP ⇒ zero emails,
  no second-factor block; `Origin` requirement ⇒ `docs/testing.md` §1.3).
  **Don't log in with a person's account** — an account with email verification enabled mails a real email on every login, and the script can't read that code
- Want the admin surface? log in as `admin`; want to test the second factor: create your own seed account with TOTP and do step1+step2 (same procedure as §1.3)
- **Don't hit the API with `Authorization: Bearer`** (the token route is currently off; what's off is the route, the capability remains);
  **scripts always log in with the script account over a session**;
  the current state and the enable switch ⇒ `docs/api/portal.md` §2.13

### 4.2 LLM Gateway (LiteLLM)

- **The single source of truth for the model catalog and upstream credentials is LiteLLM's DB**; this project no longer builds its own provider/model table,
  the admin console's LLM tab is just a thin proxy over it (`portal/src/llm-gateway.js`)
- **Starting the stack requires an explicit profile**: `docker compose --profile litellm up -d` (off by default)
- **Changing the FDE model allowlist updates in place via `/key/update`, without re-minting the key** (minting a new key with the same alias hits the uniqueness constraint)
- **A credential has no enable/disable semantics**: model enable/disable can only map to `/model/block|unblock`
- **An upstream model id must carry its provider prefix** (`openai/<model>`); the system won't add it automatically
- **`LITELLM_SALT_KEY` cannot be changed once written** (old ciphertext would become undecryptable)
- **Do not expose LiteLLM's built-in UI** (not part of the acceptance surface)
- Ports / credential variables / routing details / leftovers ⇒ `docs/env.md`, `docs/design/deploy-contract.md`,
  `docs/deploy/edge-routing.md`, `docs/design/fde-platform.md` §11.4–§11.5

## 5. Ports

- **Ports inside an FDE container are allocated by the platform (the DB is the truth), not published to the host** (invariant 1, D4)
- **The container inventory is taken only from the DB** (`containers` table); never batch-operate containers by a `^fde-` prefix
- Live host port occupancy and dev-time values ⇒ cold layer `~/projects/docs/station-dev-machine.md`; platform port invariants ⇒ `docs/env.md` §5;
  the admin entry 9443 ("which two places to change when repointing it") and the origin allowlist ⇒ `docs/deploy/edge-routing.md` §4 / §6

## 6. Git & Workflow

- Big changes go through a branch `feat-YYMMDD-NN-<desc>` / `fix-...` → PR merged to main; small/doc changes may push directly —
  but **no change is ever made directly on main** (global §3.1, there is no small-change exception)
- Commit messages: conventional commits + a Chinese summary; **commit no secrets**, credentials go through env vars / credential files
- **CI & release** (`.github/workflows/ci.yml`, `release.yml`): gate scope, the semantics of the minute budget, digest pin,
  the reason for `--provenance=false`, why e2e isn't in CI, and the **version alignment before release must be re-verified live** — all ⇒ `docs/ops/ci-release.md`
- **"Put the new version into the container" means release, never a local build**: a dependency / engine upgrade is finished
  through the release flow — align versions → merge → tag and push to GitHub → `release.yml` builds and pushes the images →
  update the digest pins in `deploy/.env` from `images-digest.json` → rebuild containers; **do not substitute a local
  `docker build` for that path**
- **No per-ticket ledger**: what a ticket did and how it was verified goes into the **issue and PR body** (GitHub is the single source of truth);
  criteria you'll still need to follow go on this page (**requires a user decision**); environment / parameter / coordinate facts go into the matching `docs/` page.
  **Never create per-ticket narrative files**, and never write per-ticket narrative onto this page (this page is injected in full on every agent run).
- **Repo docs must be publicly shareable**: local/intranet coordinates (intranet IPs, tailnet IPs, intranet hostnames, credential-file paths, host port occupancy) are not written into this repo — they all go to `~/projects/docs/`, and the repo keeps only pointers and re-verify criteria; gate `npm run check:doc-portable` (run via `npm test`). ⚠ **this gate checks coordinates only, not account names** (the original "identity word-list" was removed by a user ruling): coordinates always match as substrings, and it also scans the **comment lines** of `*.js`/`*.mjs`/`*.cjs`/`*.ts`/`*.vue` (measured in 261124: matching only `*.js` can't stop a proxy IP in a `.mjs` comment). **A code line is blocked only in one case**: in `portal/integration/**` a single line containing both credential-path fragments (#897, sole exemption = `portal/integration/lib/dev-creds.mjs`); all other code lines remain legitimate hiding places for coordinates. The dev account name is a cold-layer coordinate and still stays out of the repo (see above), but is no longer enforced by this gate.
- **Evidence and rationale state the shape, not the value**: acceptance bookkeeping writes "sent to the email bound to that account and received", **not** the email address /
  hostname / absolute path / port; a comment writes "the stock has ones with underscores", **not** the real directory name / container name / entry address.
  **Evidence paragraphs are the concentration camp of identity and coordinates.**
- **Handoff notes do not land in `docs/`** — they are temporary by nature, so they live in the **issue (or the PR body)**, not in the doc library; whatever in a handoff is worth keeping permanently goes into the living doc for that topic, without a date (user ruling 2026-12-14, #1024; the dated handoff pages that used to sit in `docs/ops/` are gone).

### 6.1 Code PR Review Requirements (the main agent must finish these personally before merging; doc PRs are not required)

1. **Review the diff personally**: read the changes file by file, don't accept worker / reviewer conclusions wholesale; fix only what holds up, otherwise record the ruling reason
2. **Re-run all verification personally**: unit tests all green + relevant e2e all green + key probes reproduced by hand (someone else having run them doesn't count), and trust only the exit code
3. **Every fix carries verification**; regressions a fix introduces are caught by e2e
4. **Post-merge cleanup**: merge-commit + delete the branch
5. **A stacked PR starts with `--base main` from the start**, or after the lower layer merges **don't delete the branch yet**, then change the upper layer's base
   (deleting the base branch makes GitHub close the upper PR immediately, and neither reopen nor `--base` can save it)

Need a second opinion ⇒ see global `~/projects/AGENTS.md` §3.1: **a code PR must have an independent third-party review before it is merged**
(review conclusions verified item by item: fix only what holds up, otherwise record the ruling reason). **Reviewing only after the merge can only land as a follow-up fix PR, no longer a gate**;
model and permission-tier usage per global §2. **Doc / config PRs may skip it.**

## 7. Settled Architecture Decisions (see docs/design/fde-platform.md Appendix A)

- D1 Traefik as ingress; D2 SSO + local break-glass admin; D3 each FDE gets only its own `/29` isolated network
- D4 don't publish FDE ports; D5 ports are allocated by the platform (DB is the truth); D6 LLM goes through the single egress gateway
  (the "endpoint can't be changed" assumption relies on the security team's network-layer egress policy, not a platform deliverable — issue #3)
- D7 events land in the DB, portal serves SSE; D8 isolation unit = worktree (**revised** ↓);
  D9 directory git status = one red/yellow/green light (issue #359 ↓)

- **D8 revised (Appendix A.1)**: the isolation unit is **the project directory (cwd)**; `prepareWorktree` / `cleanupWorktree` have been removed;
  when an agent dirties a project the user self-governs with git, and if you truly need to run the same project in parallel, add a per-project execution lock then — **don't front-load worktree complexity**
- **D9 (issue #359) wrap-up light**: the light = **wrap-up progress**, a one-line criterion ("each day after being busy you must keep it green");
  🔴 not landed → 🟡 not pushed → 🟢 wrapped up, **⚪ must never be rendered as green**; **untracked and uncommitted are equally guilty — both count as red**; red is progress, not an alarm,
  use state words in wording, give no alarm background color. **portal has zero git writes** (no init / commit / push / checkout / clone-on-behalf),
  all writes go through run, "let the AI wrap up" is **prefilled only, never auto-sent**; the data source is `git status --porcelain -uall`,
  **must not use `-uno`** (measured: it lies). Four-state semantics, measurements and the cost upper bound ⇒ Appendix A.2; **any reference to `D9` must carry the issue number** (reason ⇒ Appendix A.3)
- **D9 scan scope and "not fully scanned" (issue #494)**: the light scans only **within 2 levels of the project directory** (root = depth 0, `root/x` = 1, `root/x/y` = 2; deeper repos don't participate and don't record `partial`); **not finishing the scan only voids the green/yellow promise, not a red already seen** (red is evidence seen with one's own eyes — keep the light and the naming; separately, an unfinished scan is reported via `partial`).

## 8. erix-agent Dependency & Upgrades

- **The pin is read live from the `erix-agent` field in `package.json`; this page does not hard-code a version number**
- **Source repo**: `~/projects/erix-llm-kit` (npm package name `erix-agent`). The basis for upgrades is that repo's `docs/host-consumer-contract.md`, the matching version's host-upgrade-guide, and the actual source.
- **runner and portal (root package.json, runtime dependencies) keep two pins in sync**: since the P3 prerequisite, portal also pins (the write side's pre-write now goes through the engine's `appendUserTurn`). Upgrades still go through branch + PR + §6.1 review.

> **The current contract is not on this page**: it follows `erix-llm-kit`'s `docs/host-consumer-contract.md` and the matching version's
> `host-upgrade-guide-*.md` (the second item of this section's preamble already gives the path above).
