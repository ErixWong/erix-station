# Admin console screenshot assets (`docs/assets/admin-console/`)

> **Language:** English · [简体中文](README.zh.md)

This directory holds **evidence screenshots**: whenever an issue / PR references them it must use **the address on `main`**, never reference them from a feature branch or a temporary branch
(branches get deleted, branches get force pushed, and the image breaks — measured once on 2026-11-28: the images were parked on an `assets-*` branch,
and later we ourselves saw that it was not dependable).

## Rules

- **Redacted images only**: login names, display names, FDE, amounts and last-active times are all blurred out.
  The repository rule is "evidence states the shape, never the value": the dev account name and the amounts inside the screenshots are coordinates too, so they do not go into the public repository.
- **Naming**: `<issue number>-<what it shows>.png` (example: `817-actions-icon-wide.png`).
- **One image, one thing**: it is evidence for some criterion, not a product promo shot; do not use it as a UI reference baseline (the UI changes, the image does not).
- **Do not put screenshots in as test fixtures**: e2e screenshots still land in a temporary directory and are not committed (in the terms of `docs/testing.md` §1.2).

- **Reference format**: point at the file on `main` — `https://github.com/ErixWong/erix-station/raw/main/docs/assets/admin-console/<file>.png`.
  When an issue reply needs the evidence frozen (so a later rename cannot change what it shows), use the **commit-pinned** form instead: `.../raw/<full-sha>/docs/assets/...`.
- **Before deleting an image, check that no issue reply still points at it**: `gh api "search/issues?q=repo:ErixWong/erix-station+<file name without extension>" --jq .total_count`.
  Measured 2026-12-14: #817 carries 4 comment references and #818 carries 4 into this directory, so **these six images are in use** — deleting them breaks evidence that is still being cited.
## The current inventory

| File | Source | What it shows |
|---|---|---|
| `817-818-wide-left.png` | #817 / #818 | wide viewport 1600: 6 sidebar groups on the left (only the current group expanded) + the left end of the table (the work-item column's four states in one row, the status shapes) |
| `817-818-wide-actions.png` | #817 | table scrolled to the far right: the actions column (the "icon + text" shape at the time) |
| `817-818-narrow-rail.png` | #818 | narrow viewport 820: the sidebar collapses into a 44px icon rail, the table container scrolls horizontally on its own |
| `817-actions-icon-wide.png` | #817 (#928) | after the actions column became **pure icons**: 📁 / ⏸ (red, disabled) / ✎ |
| `817-actions-icon-narrow.png` | #817 (#928) | on a narrow screen the actions column no longer stacks into 2–3 rows of text buttons |
| `818-rail-vertical-text.png` | #929 | the labels of the narrow-screen icon rail render **one character per line vertically** (evidence of an existing defect) |
