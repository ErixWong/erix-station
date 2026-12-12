# Contributing

Read these three before touching anything — they are short and they answer "why is it built this
way", which the code cannot answer:

1. [`docs/README.md`](docs/README.md) — the document map, the implementer's entry point;
2. [`docs/design/fde-platform.md`](docs/design/fde-platform.md) — the main specification;
3. [`docs/design/principles.md`](docs/design/principles.md) — the reasoning and the options we
   rejected.

If what you want to change contradicts the specification, **open an issue instead of quietly
redesigning it.** That is the project's documented habit, not a courtesy.

## Set up

```bash
npm ci                                  # root: node --test suites and the shape gates
npm --prefix portal/frontend ci         # only if you touch the web UI
```

Every `git worktree` brings its own `node_modules`; a worktree without them fails the frontend
gate with a "command not found" that looks like a regression and is not one.

## Verify

| Command | What it proves |
|---|---|
| `npm test` | syntax of every `.js`/`.mjs`, root unit suites, and the documentation shape gates |
| `npm run check:frontend` | UI typecheck plus component tests |
| `npm run check:ci-legs` | the legs that **must actually run**: a skipped leg is not green |
| `npm run db:migrate` | schema forward-roll against the database you point at |

Read the gate scripts in `scripts/` before trusting any list of gate names copied into prose —
including the table above. Gates here check **shape** (does the file exist, does the command
exit zero, does the contract field have the right shape). Judgements about meaning — is this
translation right, is this sentence clear — are handled by tests that pin a specific expected
string, by looking at the running system, and by a human reader. **We do not add `if/else`
scripts that pretend to review prose.**

## The loop

1. **Branch off `main`. Never commit directly on `main`** — not even for a one-line document fix.
   Naming: `feat-YYMMDD-NN-<slug>` or `fix-YYMMDD-NN-<slug>`, where `NN` counts attempts that day.
2. One writer per working tree. If you run agents or background jobs against the same checkout,
   they clobber each other's edits; give each its own tree.
3. Push the branch and open a pull request. Larger changes go through a PR review; code PRs are
   reviewed by someone other than the author **before merge** — reviewing after merge only ever
   produces a follow-up fix PR, which is a weaker gate.
4. Merge as a merge commit, then delete the branch.
5. Commit messages: conventional commits (`feat:` / `fix:` / `docs:` / `chore:` …), the task
   code from the issue when there is one, and a summary of what actually changed.

## Documentation rules

Documentation in this repository is **English by default and authoritative in English**; a
Chinese mirror sits next to it as `X.zh.md`.

- A mirror is aligned with its English file line for line, and the two files name each other in
  a language-switch line placed before the first `##` heading.
- Do not translate identifiers: file paths, `npm run check:*`, SQL table/column names,
  `METHOD /path` lines, environment variables, issue numbers, `file:line` anchors, section
  numbers, migration file names, commands, ports, CIDRs, digests, SHAs — and **string literals a
  program emits**, which stay verbatim with an English gloss added outside them.
- **Every tracked `*.md` must be registered in the document map.** A gate enforces it, and the
  registration form is narrow: a markdown link, or a backticked `path/to/file.md` literal.
- **Repository documentation carries no machine-specific coordinates** (private addresses, host
  names, local credential paths, host port reservations). They belong in the operator's private
  notes; the repo keeps the pointer and the check-you-can-run-right-now.
- When a test asserts on a sentence in a document and that sentence gets translated, move the
  primary assertion to the English wording and keep the Chinese wording asserted in the mirror.
  Never just delete the assertion.

## Migrations

`deploy/migrations/` is **append-only**. A migration that already ran on some database must keep
its exact bytes — including comments — because the checksum ledger refuses to start the platform
when a recorded file changed. Need to alter something? Add the next file.

## Releases

Version numbers are aligned live at release time (tag ↔ `package.json`), and release notes live
in GitHub Releases with the image digest manifest attached. We deliberately keep **no
`CHANGELOG.md`**: two places writing the same history drift apart. `package.json` stays
`"private": true` on purpose — this repository ships applications and container images, not an
npm package.

## License

Apache License 2.0. By contributing, you grant your contribution under the same terms; there is
no CLA and no DCO to sign.
