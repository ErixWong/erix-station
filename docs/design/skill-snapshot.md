# Platform Skill Snapshots and Rollback (issue #946 phases 1–3)

> **Language:** English · [简体中文](skill-snapshot.zh.md)

> **Living reference · English (authoritative).** The model, the user ruling and the migration rules on this page are current — this is the owning page for platform skill snapshots and rollback (#946). What is dated: versions, image digests, container/counts and the "what was verified that day" statements — those are values of the day they were measured (the first landing was measured on 2026-11-29; re-verify a number before you act on it). The packaging surface is described in [`capability-market.md`](capability-market.md).

> Positioning: change "skills" from **a copy baked into the image + writable in user space** to **a read-only snapshot held by the platform, materialized per FDE authorization**.
> User ruling: **only skills reviewed and published by the platform are allowed** — closing the two user-writable channels `~/.erix/skills` and the project's `<cwd>/.erix/skills`.
> This document is the single statement of that model; `capability-market.md` covers the market contract, this one covers **the landing point and the versioning**.

## 1. Why change (the three sins of the old model)

Old model (#363): skills were `COPY`-d into the FDE image's `/opt/erix/skills` (the bundled channel), and the worker passed only `bundledDir`.
- **Users could slip in their own skills**: the loader's native precedence `project > ~/.erix/skills > bundled` — dropping a same-named skill into `~/.erix/skills` overrode the image version in seconds. This was an "iteration channel that needs no image rebuild," but also **a side path the platform cannot govern**.
- **Skill version = image version**: changing one skill meant rebuilding the whole FDE image (dotnet layering, on the order of minutes), with no fine-grained rollback.
- **Platform review was a formality**: as long as user space was writable, the constraint "reviewed and published by the platform" did not hold.

## 2. The new model: read-only snapshot mount + content-hash pointer

### 2.1 The mount (the single source of truth in the jail)

Add a platform ro mount whose **semantics are independent of user space** (modeled after `platform/git`):

```
host <userSpaceRoot>/<fde>/platform/skills   →   container /run/erix/skills   (ro)
```

- Defined in `JAIL_MOUNTS` in `portal/shared/jail-mounts.js` (key=`skills`, `runCwdAllowed:false`, `readOnly:true`).
- The provisioner's `ensureUserSpaceMountDirs` creates the host directory for each FDE (root:root 0755, portal writes exclusively, FDE traverses read-only).
- The field-level allowlist in `deploy/fde-proxy/server.js` explicitly permits this ro bind (under deny-by-default, a create is rejected if it is not listed).
  The criterion for the source is **exact equality**, not a suffix (review #947④): it must equal `<fdeRootHost>/platform/skills` (byte-for-byte equal after `path.resolve`).
  The old `src.endsWith('/platform/skills')` let **any path within the same FDE** ending in that suffix (`<fde>/projects/x/platform/skills`,
  `<fde>/home/.../platform/skills`) slip through, pointing the read-only snapshot mount at a directory the FDE itself can write.

### 2.2 Snapshot and pointer (`skill-snapshot.js`)

Under the mount root there are **not** flat skills, but "a content-hash snapshot + an active pointer" (otherwise there is no way to roll back):

```
<root>/active.json                ← {"active":"<hash>"} (atomic swap: tmp + rename)
<root>/snapshots/<hash>/…         ← an immutable snapshot named by content hash (one hash = one full skill set)
<root>/snapshots/<hash>/<slug>/…  ← within the snapshot, one slug directory per skill (this is the layer the loader scans)
```

- Authoritative module: `portal/shared/skill-snapshot.js` (the portal write side: `computeBundleHash` / `writeSnapshotBundle` / `activateSnapshot` / `deactivateSnapshot` / `readActiveHash` / `activeSnapshotDir`).
  The read side `readActiveHash` **accepts only 64 lowercase hex characters** (`/^[0-9a-f]{64}$/`): `active.json` is an ordinary file on disk,
  and whatever is inside it is concatenated straight into `skillsDir`, so a single `../../../../home/erix/.erix/skills` would reopen the user/project
  channel we just closed (review #947①); any wrong shape is treated uniformly as "no active" ⇒ the worker gets a placeholder path and there are still zero skills.
- Read-only mirror: `runner/lib/skill-snapshot.js` (the runner read side; the build context does not span images, so it is a verbatim mirror + tests pin the sync, following the #586 `build-info.js` precedent).
- `writeSnapshotBundle`: a tmp directory + rename, placed atomically; if the same hash already exists ⇒ idempotent, no rewrite.
- `activateSnapshot`: accepts only an existing snapshot directory; tmp + rename switches `active.json` atomically.

### 2.3 The worker closes the channels (`runner/worker.js`)

Loader semantics: `skillsDir` **once passed, only that one directory is honored** (home / project / bundled are ignored). So the worker:

- passes `skillsDir = <mountRoot>/snapshots/<active>` (`platformSkillsDir()` resolves it from `active.json`),
- **does not pass `bundledDir`**.

The two user channels `~/.erix/skills` and `<cwd>/.erix/skills` are thus **closed** (the C1 criterion). When there is no active snapshot,
`platformSkillsDir()` returns a **nonexistent path** ⇒ the loader scans zero skills and the channels are still closed (never pass `undefined`,
otherwise the loader falls back to the default three directories and the channels reopen). The semantics of `STATION_SKILLS_DIR` change from "a directory baked into the image" to "the platform skills mount root"
(default container path `/run/erix/skills`).

## 3. Redirecting the market (`portal/src/market.js`)

- `materializeSkillsSnapshotForFde`: reads a given FDE's currently **enabled** skills (`inst.enabled = true`) out of the database, prefixes each with `<slug>/` into one bundle, then `writeSnapshotBundle` + `activateSnapshot`. **It rebuilds one snapshot from the whole skill set**, not by writing a directory per single skill.
- **Snapshot = the enabled set** (review #947②): a disabled skill **does not enter the snapshot at all**. The old criterion was "everything installed (including disabled) goes in, relying on `capabilities.json`'s `enabled` → the worker's `excludeSkillIds` to block assembly," but that was **fail-open**: `runner/lib/capability-index.js` produces only an **empty exclusion list** when the manifest is missing or malformed, so a disabled skill could still be assembled.
  Not on disk ⇒ this fail-open surface disappears; `excludeSkillIds` **is kept as a second layer** (covering the window of "already disabled but the snapshot not yet rebuilt").
- `installCapability` / `uninstallCapability`: write the ledger first (the DB is the single source of truth), and **rebuild the snapshot** after the transaction commits; same set ⇒ same hash ⇒ idempotent; a changed set ⇒ the new hash is placed + active switches to it, **the old snapshot is kept ⇒ rollback is possible**.
- Rebuild failure ⇒ **fail-closed** (review #947③): `deactivateSnapshot` deletes the `active.json` pointer ⇒ this FDE is "zero skills" for this round, and any later change catches up. The old behavior was only `log.warn` and kept the old pointer ⇒ the just-uninstalled skill was still in the old active snapshot, still callable (over-privileged and silent). Failing loudly with zero skills is better than a silent over-privilege error.
- **Concurrency: a per-FDE advisory lock** (review #947⑤): the whole materialization span "query the DB → write the snapshot → switch the pointer" is wrapped in one transaction,
  opening with `SELECT pg_advisory_xact_lock(hashtext('skills-snapshot:' || fdeId))` (the pattern follows the `llm-binding:` precedent in `portal/src/sessions.js`; the key carries a prefix so as not to collide within the shared hashtext space). `activateSnapshot` is an unconditional overwrite;
  without the lock it becomes "A queries → B queries → B switches → A switches" ⇒ the earlier-starting old set overwrites the new pointer back (a silent "installed but invisible").
  The lock is released on COMMIT/ROLLBACK; a failure before commit ⇒ the pointer was not switched (the leftover `<hash>/` directory is a harmless orphan, and the same hash is idempotent, no rename).
- Enable/disable changes only one row in the DB (`enabled`), **touching no snapshot** (re-enabling needs no re-download: the content is in the DB, and the next rebuild naturally pulls it from the DB);
  a disabled item is still blocked from assembly via `capabilities.json`'s `enabled` → the worker's `excludeSkillIds` until that FDE's next snapshot rebuild (defense in depth, the second layer).
- The old `~/.erix/skills/<slug>/` write-side functions (`writeSkillDir` / `skillsRootDir`) remain only for **read compatibility**,
  but the loader **no longer sees them** because `skillsDir` already overrides ⇒ **what was installed the old way is now invisible** (a known consequence of phases 1–3, see §5).

## 4. Version switching and rollback (C3)

Switching an FDE's skill version = pointing `active.json` at another existing `<hash>` directory:

```
node scripts/seed-platform-skills.mjs --src <dir> --root <userSpaceRoot>/<fde>/platform/skills [--no-activate]
```

- In the seed, `--no-activate` only loads a new snapshot without switching; afterward, edit `active.json` by hand or run it once more without `--no-activate` to switch.
- Because what is bound is `<root>` (the whole directory), **the pointer is on disk**: once `active.json` changes ⇒ **it takes effect on the next run, no container rebuild needed**
  (`State.StartedAt` from `docker inspect` is unchanged). This is the core of rollback: the old and new snapshots both sit under `<root>/snapshots/`,
  and switching `active.json` goes back and forth.

## 5. Known consequences and operational notes

- **Existing containers need one rebuild before they get the new bind**: a docker bind mount **takes effect only when the container is created**
  (the create body in `portal/src/provisioner.js`). An already-existing FDE container has no `/run/erix/skills` mount ⇒
  the worker cannot read the snapshot ⇒ zero skills. To get skills you **must rebuild the container once** (reconcile/recreate). This is not something #946 automates,
  but an upgrade **must** schedule one full rebuild.
- **The old `~/.erix/skills` content is no longer assembled**: in an old FDE, a `~/.erix/skills/<slug>` that the user installed themselves or the market installed the old way is now
  ignored by the loader (`skillsDir` overrides). To make a skill visible again, it must be reinstalled through the market (→ materialized into the platform snapshot).
- The image no longer has `/opt/erix/skills` (#946 removed `COPY skills ./skills`); the initial platform skills sit as a seed in
  `deploy/platform-skills/` (currently `github`), loaded into a snapshot by `scripts/seed-platform-skills.mjs`.

## 6. Criterion mapping

- **C1** (the user/project channels are closed): `runner/test/skills-channel.test.js`, the two cases 「用户/项目通道关闭」 + 「反证」 (the verbatim Chinese test names: "user/project channels closed" + "counter-evidence", unit level); the on-machine version asserts from the run's tool inventory / logs.
- **C2** (skills in the platform snapshot are visible): `portal/test/skill-snapshot.test.js` assembly + the `skills-channel.test.js` github seed (verbatim Chinese test name 「github 种子」).
- **C3** (switching active takes effect on the next run, container not rebuilt): `portal/test/skill-snapshot.test.js` 「切 active ⇒ activeSnapshotDir 跟变」 (a citation of the test "switch active.json ⇒ activeSnapshotDir follows", verbatim Chinese)
  + the on-machine `docker inspect` `State.StartedAt` unchanged.
- **C4** (mutation self-proof): remove the worker's `skillsDir` line ⇒ the 「源契约」 case (verbatim Chinese test name, "source contract") in `skills-channel.test.js` goes red + the on-machine C1 goes red.
