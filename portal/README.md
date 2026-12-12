# portal/ — the management platform service (zero-framework node:http)

> **Language:** English · [简体中文](README.zh.md)

P1 walking skeleton: auth skeleton + migration runner + minimal native pages. The only runtime dependency is `pg`.

**The user-facing frontend (issue #61)**: `portal/frontend/` is a Vue 3 SPA (Vite 8 + TS + vue-router 4 hash mode +
pinia + Tailwind v4 + vitest), the `npm run build` output is injected into `static/app/` by the Docker multi-stage build,
serveStatic in `portal/src/http.js` maps `/` and `/assets/*` to that injected directory (in development `vite dev` runs on
`:5173`, proxying to portal `:8080`). The old full-page HTML (`static/index.html` / `static/admin.html`) and
`static/vendor/` were retired and deleted in P4; `GET /admin` is 302-redirected by the backend to the SPA hash route `/#/admin` (authentication and
role checks are left to the frontend router guard). Frontend unit tests: `cd portal/frontend && npm test` (typecheck: `npm run typecheck`).

## Contents

```
portal/
  Dockerfile            # node:22-slim, non-root node user
  src/
    config.js           # reads configuration from environment variables (including the COOKIE_PROFILE dev/prod difference)
    db.js               # pg connection pool
    migrate.js          # applies docs/data/schema.sql + bootstrap.sql in order (idempotent)
    auth.js             # session stores only token_hash / timingSafeEqual / expiry revocation
    http.js             # route dispatch (healthz / login / logout / me + static pages)
    cli.js              # serve / migrate / bootstrap-admin / healthcheck
  static/              # static root (the Vue SPA build output is injected into static/app/ by the Docker build)
  test/                 # node --test unit tests
```

## Run locally without docker (requires an existing Postgres)

```bash
# start a temporary Postgres, or point at an existing database
export DATABASE_URL='postgres://station:station@127.0.0.1:5432/station'
export COOKIE_PROFILE=dev-http
npm run db:migrate                 # create the tables + bootstrap
npm start                          # start portal (default :8080)
# in another terminal, create the admin
node portal/src/cli.js bootstrap-admin --login admin --password <temporary passphrase>
```

## Run via compose

See [`deploy/README.md`](../deploy/README.md).

## Tests

```bash
npm test          # node --test (portal/test/*.test.js, injects a fake pool, does not touch the real environment)
```
