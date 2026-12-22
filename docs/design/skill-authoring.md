# Skill authoring guide

> **Language:** English · [简体中文](skill-authoring.zh.md)

> For **people who publish skills** (admins) and **people who write skill code** (agents included). Contract sources:
> [`capability-market.md`](capability-market.md) §3 (package spec / validation), portal.md §4.18-2 (config slots, write-only).
> ⚠ The legacy MCP channel (market `kind='mcp'` entries, `transport`/`reason`/`exposure` fields, `secret` slots) was retired in issue #1237 slice 5 — since then a skill slot may only `inject:'context'`; see [`mcp-platform.md`](mcp-platform.md).
> This doc covers only "how to write a package that the market accepts and the model calls correctly"; the publish / install product surface lives in those two docs.

---

## 0. Decide first: skill or MCP?

**Default to skill.** Make it MCP only when any one of the conditions below holds (a reason must be chosen at publish time, or the market rejects):

| Reason | Criterion |
|---|---|
| `stateful` | Must keep something across calls / across runs: connections, sessions, PTY, background tasks, cursors |
| `tool_surface_gt_12` | Tool count > 12 (the skill cap is 12, and every tool pays context every turn) |
| `shared_quota` | Several FDEs must share the same quota / rate limit |
| `credential_boundary` | Credentials must stay on the platform side, and the platform side must hold the connection |

**A skill's boundary = one function call.** Anything that has to outlive this call (a process, connection, session, cache file, background task)
 does not belong in the package - `erix-ssh` is the cautionary tale: it wanted to be a server, ended up as an MCP, and finally froze as a draft
 (`touwaka/data/skills/erix-ssh/SKILL.md`).

---

## 1. Package structure

```
<slug>/
├── skill.mjs            # required: the single entrypoint (declares tools + exports the same-named executor function)
├── SKILL.md             # optional but strongly recommended: the manual the model reads on demand
└── scripts/             # optional: a set of scripts (any language, see §3)
    ├── extract.mjs
    └── ocr.py
    references/ assets/  # optional: non-executable files such as docs / templates
```

Hard validation constraints (checked by the machine at publish time; a miss returns 400):

| Item | Rule | Reject code |
|---|---|---|
| Root files | **only** `skill.mjs` and `SKILL.md` allowed | `unexpected_root_file` |
| Subdirectories | only `scripts/` `references/` `assets/` allowed (may nest) | `unexpected_dir` |
| `skill.mjs` in a subdirectory | forbidden (no entrypoint would ever read it) | `entrypoint_in_subdir` |
| File count / per file / total | ≤ 50 / ≤ 512 KiB / ≤ 2 MiB | `bytes` / `files` |
| Path | relative, no `..` segment, no backslash, ≤200 chars | `path` |
| `slug` | `^[a-z0-9][a-z0-9-]{0,63}$`, and **must equal** `skill.id` | `skill_id_mismatch` |
| `tools` | 1..12 entries; `name` matches `^[a-z][a-z0-9_]{1,63}$` and is unique; `description` ≥20 chars | `tools_count` / `tool_name_*` / `tool_description_short` |
| `when_to_use` | 8..500 chars, **required** (the model's routing signal) | `when_to_use` |

> Dependencies: do **not** ship `node_modules` in the package. When a dependency is needed the skill installs it itself on first run (the container has network), or write a pure-Node implementation
> into `scripts/` (zero-dependency first - the upstream `bin/mcp.js` is a hand-written client, no SDK).

---

## 2. `skill.mjs` contract

```js
export async function getSkillDefinition() {
  return {
    schema_version: 1,                       // fixed: 1
    skill: { id: 'pdf-tools', entrypoint: 'skill.mjs' },   // id must equal the slug
    tools: [{
      name: 'pdf_extract',
      // ⚠ description is the model's only routing signal: write "what it does + when to use it", not "helps handle PDF"
      description: '抽取 PDF 的文本与表格。当用户要读、转换或检查 PDF 内容时使用。',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string', description: 'PDF 文件路径（相对项目目录）' } },
        required: ['path'],
      },
    }],
  };
}

export async function pdf_extract({ path }) {   // the function name must match tool.name exactly
  return '...';                                  // returning a string is fine; truncate long results yourself
}
```

The three easiest traps:

1. **The executor functions must be exported from the entrypoint module.** The loader checks, one by one, whether each `tools[].name` is an exported function of the entrypoint;
   if even one is missing the **entire package is skipped** (`missingExecutors`). With multiple files you must `export { x } from './scripts/x.mjs'`.
2. **The arguments are filled in by the model**, not configured by the admin. Anything meant for the admin / platform (endpoints, tokens) goes through config slots (§4); don't stuff it into
   `inputSchema` and let the model guess.
3. **Write `inputSchema` clearly**: every property needs a `description` (the model's only usage note). Use `enum` for enumerations.

---

## 3. A set of scripts (multi-file / external scripts)

**① Multi-file modules (recommended)**

```js
// skill.mjs - declarations and re-exports only
export { pdf_extract } from './scripts/extract.mjs';
export { pdf_render } from './scripts/render.mjs';
export async function getSkillDefinition() { /* …declare two tools… */ }
```

**② External scripts (python / bash / node all work)**

```js
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));   // ⚠ the only correct way to self-locate

export async function ocr({ image }) {
  const script = path.join(HERE, 'scripts', 'ocr.py');
  const out = await run('python3', [script, image]);          // explicit interpreter: on-disk files have no exec bit
  return out.stdout;
}
```

**⚠ Three hard facts**:

- **Locate files inside the package with `import.meta.url`.** The loader neither chdirs nor hands you the skill directory; `process.cwd()` is
  **the user's project directory** (`deploy/platform-skills/github/skill.mjs:121` is exactly this shape).
- **On-disk files are 0644 with no exec bit** ⇒ you cannot do `./scripts/x.sh`; use `bash scripts/x.sh` / `python3 …` / `node …`.
- Spawned processes must set their own `timeout` and `kill` on timeout: skills are **in-process**, there is no per-tool timeout, and a hang takes down the whole run.

---

## 4. Config slots and secrets (available from P1)

When you need "platform-configured endpoints / credentials", do **not** let the user fill them on a page, and do **not** hardcode them in the package:

1. Declare the slots at publish time (the admin fills in the values, stored encrypted on the platform):

| Field | Rule |
|---|---|
| `name` | `^[A-Z][A-Z0-9_]{0,63}$` (this is the injection name) |
| `kind` | `config` (URLs and such) \| `secret` (tokens and such) |
| `inject` | skills use `context`; a `secret` must **not** use `context` (it would be handed to the skill code) |
| `required` | if missing, enabling is not allowed |
| `description` | "what this is", for the operators to read |

2. At runtime read it from the **second argument `context`**, and **do not read `process.env`**:

```js
export async function web_search(input, context) {
  const base = context?.secrets?.SEARXNG_URL ?? 'http://localhost:8080';   // keep a default as fallback
  const key  = context?.secrets?.SEARXNG_KEY;                              // may be undefined
  // …
}
```

Why you may not mutate `process.env`: skills run via in-process `import()`, so changing env **pollutes the whole worker** (the other tools in the same run
all see it), it would also be inherited by delegation sub-runs, and it cannot be cleaned between runs.

**Reserved-name blocklist** (not allowed as slot names, to stop "an argument shadowing a security-critical variable"): `PATH` `HOME` `NODE_OPTIONS`
`LD_PRELOAD` `LD_LIBRARY_PATH` `PYTHONPATH` `HTTP(S)_PROXY` `NO_PROXY` `NODE_EXTRA_CA_CERTS`
`SSL_CERT_FILE`, as well as `ERIX_*` / `STATION_*` / `SKILL_*` / `MCP_*`.

---

## 5. Forbidden shapes (hard-rejected at publish: `capability_package_shape`)

| Shape | Why |
|---|---|
| `detached: true` | spawns a resident process yourself ⇒ orphans, no lifecycle management |
| module-level `setInterval(` / `setTimeout(` | top-level residents ⇒ still running after the run ends |
| `listen(` / `createServer(` | listens on a port ⇒ bypasses ingress, and nothing reaps it |
| `node-pty` / `pty.spawn` | a PTY session belongs to form ②③ |
| writing to a persistent dir outside the package (`~/.erix/`, `/var/`, `/docker/` appear in a write-call argument) | state should be held by the platform |
| declares residency (`is_resident` / `resident: true`) | the legacy MCP channel is retired (issue #1237 slice 5) — MCP servers are configured in [`mcp-platform.md`](mcp-platform.md), not published in the market |

Need any of the above ⇒ this capability should be made an **MCP** server of the MCP platform (see [`mcp-platform.md`](mcp-platform.md); the legacy market-coupled `kind='mcp'` channel is retired).

---

## 6. Execution-environment facts (must-know before writing code)

| Fact | Implication |
|---|---|
| skills run via `import()` **inside the worker process** | no sandbox; one uncaught process-level crash kills this run |
| **one worker process per run** | module-level variables are valid only within this run; they are necessarily lost across runs |
| runs as `erix-worker`(1002):`erix`(1000) | home readable, project dir writable; do not count on root |
| `cwd` = the user's project directory | relative-path writes land in the user's project; **use `/tmp/` for intermediate files** |
| no per-tool timeout | set a timeout on your own subprocesses; a long synchronous loop stalls the whole turn |
| every tool's schema is **sent every turn** (≈200 tokens) | fewer tools is better; merge 30 actions into 1 tool + an `action` argument |
| review runs (review-only) and delegation sub-runs **load no skills** | do not make a critical capability "skill-only" |

---

## 7. How to write `SKILL.md`

The model only `readFile`s it when needed (the path is given by the platform in the prompt's index section), so:

- **frontmatter**: `name` (= the slug), `description` (one line, "what it does + when to use it").
- In the body write **how to use it, its boundaries, and its pitfalls**: where the input comes from, what the output looks like, how failure is judged, and what not to do.
- Don't copy the whole API doc in (even on-demand reading pays tokens); don't write things like "this skill is very powerful".
- Division of labor with the tool `description`: **the description decides "whether to call it", SKILL.md decides "how to call it".**

---

## 8. Pre-publish self-test (5 minutes)

Inside the FDE container (or any directory with `erix-agent` installed):

```bash
# 1) structure self-check: the entrypoint loads, the tools are valid
node -e "import('./skill.mjs').then(async m=>{
  const d = await m.getSkillDefinition();
  console.log(d.schema_version, d.skill, d.tools.map(t=>t.name));
  for (const t of d.tools) if (typeof m[t.name] !== 'function') throw new Error('缺执行函数: '+t.name);
})"

# 2) actually run the executor once (use real arguments, don't fake it with dummy data)
node -e "import('./skill.mjs').then(m=>m.pdf_extract({path:'/tmp/sample.pdf'})).then(r=>console.log(r.slice(0,200)))"

# 3) let the loader actually assemble once (production path: after #946 skills come from the platform snapshot, passing skillsDir honors only that one directory)
#   replace <pkg-parent> with the parent directory of your skill packages (one slug per directory inside, matching the <hash>/ layer in the snapshot)
node -e "import('erix-agent/tools').then(async m=>{
  const b = await m.buildSkillTools({home:process.env.HOME, cwd:process.cwd(), skillsDir:'<pkg-parent>', builtinNames:[]});
  console.log('tools:', b.tools.map(t=>t.name), 'errors:', b.errors);
})"
```

Publish checklist:

- [ ] `skill.id` == the slug (directory name)
- [ ] every tool's `description` states "when to use it", ≥20 chars
- [ ] every `inputSchema` property has a `description`
- [ ] scripts locate files with `import.meta.url`; subprocesses set a timeout
- [ ] none of §5's forbidden shapes
- [ ] `when_to_use` states "when it should be used", not "what this is"
- [ ] you actually ran the executor locally once, not just saw it import successfully

---

## 9. Versioning and upgrades

- Package content is stored in the database **immutably**, keyed by `(条目, 版本)` (entry, version); a revision = a new version row + advancing `items.version`.
- An FDE that has an older version installed **is not upgraded automatically**: the new version lands only when the user clicks "reinstall" (the platform does not reconcile against disk, see `capability-market.md` §4).
- Uninstall only deletes the `<slug>/` directory; the package stays archived in the DB, so reinstalling needs no re-upload.

---

## 10. Anti-pattern list (the three most often rejected in review)

1. **Cramming a server into a skill**: starting a resident process yourself, storing session files yourself, maintaining a connection pool yourself ⇒ it should be an MCP (`erix-ssh`).
2. **Tool explosion**: turning one API's 20 endpoints into 20 tools ⇒ merge into 1 tool + `action`/`resource` arguments.
3. **writing "helps handle X" in the description**: the model doesn't know when to call it ⇒ write "use when the user wants A, B, or C".
