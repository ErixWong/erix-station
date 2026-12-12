# Security policy

Short version: **report privately** (link below), tell us which surface and which trust boundary
you crossed, and we will fix it in the latest release line.

## What this platform assumes

Reading these three assumptions first saves everyone time — most "security bugs" in this
project are either a violation of one of them, or something they explicitly do not promise.

- **The container is the trust boundary.** Each user of the platform runs their work inside a
  dedicated container that publishes no ports, gets no `docker.sock`, and holds no platform
  secrets.
- **Ingress is the only path.** Every request must reach the application through the edge proxy
  with authentication applied at the edge; the application does not know about users until the
  edge tells it. Anything reachable *without* going through the edge is a defect by definition.
- **The agent engine ships no security of its own.** The engine upstream is deliberately
  unsandboxed; the jail is provided by this host platform (the file-tool working-directory
  boundary, the Docker API proxy instead of the raw socket, one egress gateway for model calls).
- **Data is the source of truth, containers are disposable.** A rebuilt container must recover
  from the database plus its volume.

The invariants in one line each, plus the reasoning behind them:
[`README.md`](README.md) and [`docs/design/principles.md`](docs/design/principles.md).

## Supported versions

| Line | Supported |
|---|---|
| the latest release tag (see Releases on the repository) | ✅ |
| `main`, unreleased | ⚠ best effort — fix lands in the next release |
| any older release | ❌ pre-1.0, we do not backport |

We are pre-1.0: no LTS promise, no backport promise. Say which release tag you ran when you
report, because the fix is verified against the newest one.

## Reporting a vulnerability

**Open a private security advisory, not a public issue:**
<https://github.com/ErixWong/erix-station/security/advisories/new>

Please include:

1. the release tag or the commit you tested;
2. which surface — end-user UI, admin UI, the internal endpoints a container calls back into,
   or the edge entry;
3. how to reproduce it, with the account/role you used;
4. **which boundary it crosses**: one user's work reaching another user's, container reaching the
   host, unauthenticated reaching authenticated, or a user reading a resource they were never
   granted.

Response expectations: we read advisories as they arrive and answer with a verdict (accepted /
needs more info / out of scope). We do not promise an hour count — this is a pre-1.0 project
and an invented SLA would be worse than none.

## In scope

- escaping the working-directory boundary of the file tools, or reaching the host through the
  Docker API proxy;
- authentication, session handling, the second factor, and the break-glass admin path;
- authorization on per-resource reads/writes (a session, a run, a project, a file listing);
- bypassing the model gateway: a container reaching a model it was not allowed, or reaching the
  upstream key directly;
- secrets reaching a place a reader should not see: logs, transcripts, notifications, repository
  files;
- injection through anything we build SQL from;
- reaching a protected route while skipping edge authentication;
- running migrations with a role that cannot own the schema (the platform role and the
  application role are separate on purpose).

## Out of scope

- resource exhaustion *inside your own container* (your container, your limits);
- prompt injection steering what the agent decides to do — a documented property of the engine,
  mitigated by the boundary above, not solved by it;
- vulnerabilities in pinned upstream images that are not reachable through a surface we expose
  (dependency scanning runs on our side; see the CI and release runbook in `docs/ops/`);
- network-level denial of service in front of the edge.

## The rules we hold ourselves to

- **No secret literal ever lands in the repository.** Values arrive through environment
  variables with defaults; credential files live outside the repo with owner-only permissions.
- **Repository documentation carries no machine-specific coordinates** (host names, private
  addresses, local paths to credential files). A shape gate enforces this; look the script names
  up live in `package.json` rather than trusting any list copied into prose.
- **Migrations are append-only.** Nobody edits the bytes of a migration that already ran: the
  checksum ledger would refuse to start the platform on the next boot.
