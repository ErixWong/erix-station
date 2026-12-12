# FDE Station (`erix-station`)

> **Language:** English · [简体中文](README.zh.md)

FDE Station is a work-station platform (a host platform) for FDEs — Forward Deployed Engineers,
the platform's users. It gives every FDE one isolated container as their working environment, and
runs erix-agent inside that container; the chat surface, the port previews and the admin entry are
all served through the platform edge (Traefik).

**Where responsibilities sit**: `erix-agent` is the execution engine (a headless agent runtime);
`erix-station` is the host platform — identity and work-station orchestration, run scheduling,
access control, state persistence, usage metering. Terms (**run** = one agent task,
**preview** = a dev server inside the FDE's container exposed to their browser) are defined once
in [`docs/charts.en.md`](docs/charts.en.md) and reused everywhere else.

## Project status

- **Release version: `package.json`'s `version` is the source of truth** — do not hand-copy it into
  documents (it drifts every release). Read it live: `node -p "require('./package.json').version"`.
  Container images are built by GitHub Actions and published to GHCR
  (`.github/workflows/release.yml`).
- **Capability status: GitHub issues and pull requests are the only source of truth** for what is
  actually delivered in this repo. Delivery phasing: [`docs/design/fde-platform.md`](docs/design/fde-platform.md) §15.
- Test baseline: [`docs/ops/ci-release.md`](docs/ops/ci-release.md). Case counts drift with
  development, so acceptance reads exit codes and failure counts — never a number of cases.

## Repository layout

The top level is exactly `.github/ deploy/ docs/ portal/ runner/ scripts/ test/` plus the root
files (`README.md`, `README.zh.md`, `AGENTS.md`, `package.json`, `package-lock.json`, `.dockerignore`,
`.gitignore`, `.mcp.json`).

| Path | Contents |
|---|---|
| `docs/` | The document map ([`docs/README.md`](docs/README.md)): design specs, API / data contracts, ops handbooks |
| `portal/` | The platform service: user-facing API, internal API, the thin proxy in front of the LLM gateway; `portal/frontend/` is the Vue 3 SPA |
| `runner/` | The in-container agent worker (agentd + worker), executing tasks through erix-agent's `runToolLoop` |
| `deploy/` | Compose orchestration, Traefik static/dynamic config, the FDE container template, DB migrations (`deploy/migrations/`) |
| `deploy/db-init/` | First-boot database scripts: `00-init.sh` (platform role and database), `01-litellm.sh` (the dedicated LiteLLM role and database) |
| `scripts/` | Consistency gates over docs and config (hot-layer budget, public-repo scrubbing, docs↔implementation comparison, document-map registration, language pairing, audit coverage, …) |
| `test/` | Repository-level gate tests (document gates, deployment defaults, repo hygiene); **product e2e lives in `portal/integration/`** |
| `.github/` | CI and release workflows (`.github/workflows/release.yml`) |

## Three invariants

1. **The container is the trust boundary**: an FDE container publishes no ports, does not mount
   `docker.sock`, and holds no platform secrets.
2. **The ingress is the only path**: every external request goes through Traefik, authentication
   happens at the edge, and the applications themselves stay unaware of it. Any design that stays
   reachable "even if Traefik is bypassed" is a bug.
3. **The database is the source of truth for state**: sessions, transcripts, port allocations and
   usage all land in the central database. Containers are cattle — after a rebuild, state is
   restored from the database plus the volumes.

## Architecture highlights

The capability list below is facade-level only: one line each, plus a pointer. The pointer is where
the spec lives — this file deliberately does not restate it.

- **Ingress**: a single Traefik entry point with wildcard domains; the user surface and the admin
  console live on different hosts and different entry points.
- **portal**: Node.js (>= 22, framework-less `node:http`) + PostgreSQL; it serves the user-facing
  API, the internal API and the thin proxy over the LLM gateway.
- **Frontend**: Vue 3 + TypeScript + Vite + Pinia; the build output is hosted by portal.
- **runner**: agentd and the worker inside the FDE container execute tasks via erix-agent's
  `runToolLoop`, exchanging leases, heartbeats and events with portal over the internal API.
- **LLM**: all egress goes through the self-hosted LiteLLM gateway; the model catalogue and the
  upstream credentials live in the LiteLLM database
  ([`deploy/litellm/README.md`](deploy/litellm/README.md)).
- **Deployment**: Docker Compose + Traefik; platform and work-station containers get fixed networks
  and mount surfaces per [`docs/design/deploy-contract.md`](docs/design/deploy-contract.md).
- **Capabilities** (each pointer owns its own spec):
  - event platform and macros — [`docs/design/event-platform/`](docs/design/event-platform/README.md)
  - progress coach — [`docs/design/coach.md`](docs/design/coach.md)
  - capability market and skill authoring — [`docs/design/capability-market.md`](docs/design/capability-market.md), [`docs/design/skill-authoring.md`](docs/design/skill-authoring.md)
  - the MCP channel — [`docs/design/mcp-integration.md`](docs/design/mcp-integration.md)
  - admin-console audit — [`docs/design/admin-audit.md`](docs/design/admin-audit.md)
  - host resource monitoring — [`docs/ops/system-metrics.md`](docs/ops/system-metrics.md)
  - the session ledger and context folding — [`docs/design/conversation-state.md`](docs/design/conversation-state.md)
  - TLS assets, port allocation and the preview reverse proxy — [`docs/design/topology.md`](docs/design/topology.md), [`docs/deploy/edge-routing.md`](docs/deploy/edge-routing.md)
  - git credential minting — [`docs/design/user-space.md`](docs/design/user-space.md)
  - the LLM gateway thin proxy — see the portal row above and [`docs/api/portal.md`](docs/api/portal.md)

## Development and verification

| Command | Purpose |
|---|---|
| `npm test` | The root gate. Composition is spelled out below |
| `npm run check:frontend` | The whole frontend gate in one command: typecheck + vitest |
| `npm run check:doc-impl` | Docs ↔ implementation comparison (ports, routes, enums, migrations) |
| `npm run check:doc-portable` | Public-repo scrubbing: no machine or intranet coordinates left in the repo |
| `npm run check:doc-map` | Every tracked `*.md` must be registered in [`docs/README.md`](docs/README.md) |
| `npm run check:doc-lang-pairs` | Each whitelisted English document must have its `*.zh.md` mirror, and the language switch lines must name each other |
| `npm run check:agents-hotlayer` | `AGENTS.md` hot-layer byte budget |
| `npm run check:audit-coverage` | Admin-console mutation / audit coverage |
| `npm run check:integration-syntax` | Syntax check for the e2e scripts (no dependencies needed) |
| `npm run check:ci-legs` | The legs that must really run. Needs `TEST_DATABASE_URL`; without it the gate prints `SKIP-GATE …` and exits non-zero — **that is "did not run", not a pass** |
| `npm run check:tmp-hygiene` | Repo hygiene for scratch files |
| `node --check <file>` | Syntax check of one file (no dependencies needed) |
| `docker compose -f deploy/docker-compose.yml up -d` | Bring up the platform stack locally (see the note below) |

**What `npm test` actually runs** (all local, no stack required):

```
node --test                                   # recurses into test/, portal/test/, runner/test/
node scripts/check-integration-syntax.mjs
node scripts/check-audit-coverage.mjs
node scripts/check-doc-map.mjs
node scripts/check-doc-lang-pairs.mjs
node portal/integration/isolation-negative.mjs --strict
```

The last one is the isolation leg driven against a **fake docker** — pure local, it does not need a
running stack. Test layering, isolation rules and the acceptance wording live in
[`docs/testing.md`](docs/testing.md).

**Real-machine e2e lives in `portal/integration/`**, and the entry points are the
`npm run test:integration:*` scripts: `test:integration:pure` (no credentials needed),
`test:integration` (WP2a), `test:integration:wp3a`, `test:integration:wp3b`,
`test:integration:wp4` (the pure-docker acceptance leg), `test:integration:wp5`,
`test:integration:wp6`, `test:integration:version`, `test:integration:seat`,
`test:integration:llm-usage`, `test:integration:user-usage`, `test:integration:locale`,
`test:integration:login-case`, `test:integration:admin-ui`, `test:integration:db`,
`test:integration:prompts`, `test:integration:prompts-ui`. Which of them need a database and which
need the full stack: [`docs/ops/ci-release.md`](docs/ops/ci-release.md) and
[`docs/testing.md`](docs/testing.md).

**Compose needs three variables that have no default** — `deploy/docker-compose.yml` spells them as
`${VAR:?}`, so a missing value fails fast instead of quietly starting something wrong:
`FDE_IMAGE`, `STATION_PORTAL_IMAGE`, `STATION_DOCKER_PROXY_IMAGE`. The LLM gateway is opt-in and
only starts with `--profile litellm` ([`deploy/litellm/README.md`](deploy/litellm/README.md)).
The full variable inventory: [`docs/env.md`](docs/env.md).

## Related documents

- Document map (the implementer's entry point): [`docs/README.md`](docs/README.md)
- Main specification: [`docs/design/fde-platform.md`](docs/design/fde-platform.md)
- Design rationale and rejected options: [`docs/design/principles.md`](docs/design/principles.md)
- Deployment contract: [`docs/design/deploy-contract.md`](docs/design/deploy-contract.md)
- Deployment parameter inventory: [`docs/env.md`](docs/env.md)
- Project development rules: [`AGENTS.md`](AGENTS.md)
- How to contribute (setup, gates, the branch/PR loop): [`CONTRIBUTING.md`](CONTRIBUTING.md)
- Security policy and how to report privately: [`SECURITY.md`](SECURITY.md)
- Upstream engine: [erix-agent](https://github.com/ErixWong/erix-agent)

## License

Released under the **Apache License 2.0**; the full text is in [`LICENSE`](LICENSE) and the
`license` field of `package.json` says the same. Copyright 2026 Eric Wang.

Found something that crosses a trust boundary? Report it privately — the channel and the scope
rules are in [`SECURITY.md`](SECURITY.md).
