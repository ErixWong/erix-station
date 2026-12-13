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

## 3. 市场改向（`portal/src/market.js`）

- `materializeSkillsSnapshotForFde`：把某 FDE 当前**已启用**的技能（`inst.enabled = true`）从库里读出来，拼 `<slug>/`
  前缀成一份 bundle，`writeSnapshotBundle` + `activateSnapshot`。**按整个技能集重建一份快照**，不是按单技能写目录。
- **快照 = 已启用集合**（评审 #947②）：停用的技能**根本不入快照**。旧口径是「全量已装（含停用）都进去，
  靠 `capabilities.json` 的 `enabled` → worker `excludeSkillIds` 拦装配」，但那是 **fail-open**：
  `runner/lib/capability-index.js` 在清单缺失/坏形时只会产生**空排除表**，停用技能照样能被装配。
  不在盘上 ⇒ 这条 fail-open 面消失；`excludeSkillIds` **保留作第二层**（盖「已停用但快照尚未重建」那个窗口）。
- `installCapability` / `uninstallCapability`：先落账（DB 是唯一真相），事务提交后**重建快照**；
  同集 ⇒ 同哈希 ⇒ 幂等；集变 ⇒ 新哈希就位 + active 切过去，**旧快照保留 ⇒ 可回滚**。
- 重建失败 ⇒ **fail-closed**（评审 #947③）：`deactivateSnapshot` 删掉 `active.json` 指针 ⇒ 该 FDE 这一轮是
  「零技能」，下一次任何变更追平。旧行为是只 `log.warn` 留着旧指针 ⇒ 刚卸载的技能仍在旧 active 快照里、
  照样可调（越权且静默）。零技能响亮地失败，比越权静默错好。
- **并发：per-FDE advisory lock**（评审 #947⑤）：物化的「查库 → 写快照 → 切指针」整段包在一个事务里，
  开头 `SELECT pg_advisory_xact_lock(hashtext('skills-snapshot:' || fdeId))`（写法沿用 `portal/src/sessions.js`
  的 `llm-binding:` 先例，key 带前缀以免共用 hashtext 空间相顶）。`activateSnapshot` 是无条件覆盖写，
  不锁就会「A 查库 → B 查库 → B 切 → A 切」⇒ 先起跑的旧集合把新指针盖回去（静默的「装了但看不见」）。
  锁随 COMMIT/ROLLBACK 释放；提交前失败 ⇒ 指针未切（残留的 `<hash>/` 目录是无害孤儿，同 hash 幂等不 rename）。
- 启停只改库一行（`enabled`），**不动快照**（重新启用不必重下：内容在库里，下一次重建自然从库取）；
  停用项在该 FDE 下一次快照重建前仍靠 `capabilities.json` 的 `enabled` → worker 的 `excludeSkillIds`
  拦装配（纵深防御，第二层）。
- 旧的 `~/.erix/skills/<slug>/` 写侧函数（`writeSkillDir` / `skillsRootDir`）仅留**读兼容**，
  但 loader 因 `skillsDir` 已覆盖而**不再看见它**——**旧装的东西现在不可见**（阶段1–3 的已知后果，见 §5）。

## 4. 版本切换与回滚（C3）

切一个 FDE 的技能版本 = 把 `active.json` 指向另一个已存在的 `<hash>` 目录：

```
node scripts/seed-platform-skills.mjs --src <dir> --root <userSpaceRoot>/<fde>/platform/skills [--no-activate]
```

- 种子里的 `--no-activate` 只灌新快照不切；随后手工改 `active.json` 或再跑一次不带 `--no-activate` 即切。
- 因为 bind 的是 `<root>`（整目录），**指针在盘上**，`active.json` 一改 ⇒ **下一次 run 生效、容器不用重建**
  （`docker inspect` 的 `State.StartedAt` 不变）。这是回滚的核心：新旧快照同在 `<root>/snapshots/` 下，
  切 `active.json` 即可来回。

## 5. 已知后果与运维注意

- **现有容器需要重建一次才挂上新 bind**：docker 的 bind mount **只在创建容器时生效**
  （`portal/src/provisioner.js` 的 create body）。已存在的 FDE 容器没有 `/run/erix/skills` 这条挂载 ⇒
  worker 读不到快照 ⇒ 零技能。要拿到技能必须**重建一次容器**（reconcile/recreate）。这不是 #946 要自动解决的，
  但升级时**必须**排一次全量重建。
- **旧 `~/.erix/skills` 内容不再被装配**：老 FDE 里此前用户自装 / 市场旧装的 `~/.erix/skills/<slug>` 现在
  被 loader 忽略（`skillsDir` 覆盖）。要让某技能重新可见，须经市场重新安装（→ 物化进平台快照）。
- 镜像不再有 `/opt/erix/skills`（#946 删了 `COPY skills ./skills`）；初始平台技能作为种子放在
  `deploy/platform-skills/`（目前 `github`），由 `scripts/seed-platform-skills.mjs` 灌成快照。

## 6. 判据映射

- **C1**（用户/项目通道关闭）：`runner/test/skills-channel.test.js`「用户/项目通道关闭」+「反证」两格
  （单元级）；真机版从 run 的工具清单/日志断言。
- **C2**（平台快照里的技能可见）：`skill-snapshot.test.js` 装配 + `skills-channel.test.js` github 种子。
- **C3**（切 active 下次 run 生效、容器不重建）：`skill-snapshot.test.js`「切 active ⇒ activeSnapshotDir 跟变」
  + 真机 `docker inspect` `State.StartedAt` 不变。
- **C4**（变异自证）：去掉 worker 的 `skillsDir` 行 ⇒ `skills-channel.test.js`「源契约」格红 + 真机 C1 红。
