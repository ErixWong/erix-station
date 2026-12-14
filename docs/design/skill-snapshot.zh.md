# 平台技能快照与回滚（issue #946 阶段1–3）

> **语言：** [English](skill-snapshot.md) · 简体中文

> **Living reference · Chinese only.** The model, the user ruling and the migration rules on this page are current — this is the owning page for platform skill snapshots and rollback (#946). What is dated: versions, image digests, container/counts and the "what was verified that day" statements — those are values of the day they were measured (the first landing was measured on 2026-11-29; re-verify a number before you act on it). The packaging surface is described in [`capability-market.md`](capability-market.md).

> 定位：把「技能」从**镜像里的一份 + 用户空间可写**改成**平台持有、按 FDE 授权物化的只读快照**。
> 用户裁决：**只允许平台审核发布的技能**——关掉 `~/.erix/skills` 与项目 `<cwd>/.erix/skills` 两条
> 用户可写通道。本文是该模型的单一说明；`capability-market.md` 讲市场契约，本文讲**落点与版本**。

## 1. 为什么改（旧模型的三宗问题）

旧模型（#363）：技能 `COPY` 进 FDE 镜像的 `/opt/erix/skills`（bundled 通道），worker 只传 `bundledDir`。
- **用户能塞自己的技能**：loader 原生优先级 `project > ~/.erix/skills > bundled`，把同名技能丢进
  `~/.erix/skills` 即秒级覆盖镜像版——这是「免重建镜像的迭代通道」，但也是**平台管不到的旁路**。
- **技能版本 = 镜像版本**：改一个技能要重建整个 FDE 镜像（dotnet 分层，分钟级），无法细粒度回滚。
- **平台审核形同虚设**：只要用户空间可写，"平台审核发布"这条约束就不成立。

## 2. 新模型：只读快照挂载 + 内容哈希指针

### 2.1 挂载（jail 单一真值）

新增一条**语义独立于用户空间**的平台 ro 挂载（照 `platform/git` 的样子）：

```
宿主 <userSpaceRoot>/<fde>/platform/skills   →   容器 /run/erix/skills   （ro）
```

- 定义在 `portal/shared/jail-mounts.js` 的 `JAIL_MOUNTS`（key=`skills`，`runCwdAllowed:false`，`readOnly:true`）。
- provisioner 的 `ensureUserSpaceMountDirs` 为每个 FDE 建宿主目录（root:root 0755，portal 独占写，FDE 只读穿越）。
- `deploy/fde-proxy/server.js` 的字段级 allowlist 显式放行这条 ro bind（deny-by-default 下不列它 create 会被拒）。
  源的判据是**全等**而不是后缀（评审 #947④）：必须等于 `<fdeRootHost>/platform/skills`（`path.resolve` 后逐字相等）。
  旧的 `src.endsWith('/platform/skills')` 会让**同一 FDE 内**任何以该后缀结尾的路径（`<fde>/projects/x/platform/skills`、
  `<fde>/home/.../platform/skills`）蒙混过关，把只读快照挂载点指到 FDE 自己写得动的目录。

### 2.2 快照与指针（`skill-snapshot.js`）

挂载根下**不是**平铺技能，而是「内容哈希快照 + active 指针」（否则没法回滚）：

```
<root>/active.json                ← {"active":"<hash>"}（原子切：tmp + rename）
<root>/snapshots/<hash>/…         ← 内容哈希命名的不可变快照（一份 hash = 一份全量技能集）
<root>/snapshots/<hash>/<slug>/…  ← 快照内每个技能一个 slug 目录（loader 扫的就是这一层）
```

- 权威模块：`portal/shared/skill-snapshot.js`（portal 写侧：`computeBundleHash` / `writeSnapshotBundle` / `activateSnapshot` / `deactivateSnapshot` / `readActiveHash` / `activeSnapshotDir`）。
  读侧 `readActiveHash` **只接受 64 位小写 hex**（`/^[0-9a-f]{64}$/`）：`active.json` 是盘上普通文件，
  里面是什么就被原样拼进 `skillsDir`，一个 `../../../../home/erix/.erix/skills` 就能把刚关掉的用户/项目
  通道又打开（评审 #947①）；形状不对一律当「没有 active」⇒ worker 拿占位路径、仍是零技能。
- 只读镜像：`runner/lib/skill-snapshot.js`（runner 读侧；跨镜像构建上下文不通，逐字镜像 + 测试钉同步，沿用 #586 `build-info.js` 先例）。
- `writeSnapshotBundle`：tmp 目录 + rename 原子就位；同 hash 已存在 ⇒ 幂等不重写。
- `activateSnapshot`：只认已存在的快照目录；tmp + rename 原子切 `active.json`。

### 2.3 worker 关通道（`runner/worker.js`）

loader 语义：`skillsDir` **一旦被传就只认那一个目录**（忽略 home / project / bundled）。所以 worker：

- 传 `skillsDir = <挂载根>/snapshots/<active>`（`platformSkillsDir()` 从 `active.json` 解析），
- **不传 `bundledDir`**。

于是 `~/.erix/skills` 与 `<cwd>/.erix/skills` 两条用户通道**关闭**（C1 判据）。没有 active 快照时
`platformSkillsDir()` 返回一个**不存在的路径** ⇒ loader 扫到零技能、通道仍是关的（绝不能传 `undefined`，
否则 loader 回默认三目录、通道又开）。`STATION_SKILLS_DIR` 语义从「镜像内置目录」改为「平台技能挂载根」
（默认容器 `/run/erix/skills`）。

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
- **C2**（平台快照里的技能可见）：`portal/test/skill-snapshot.test.js` 装配 + `skills-channel.test.js` github 种子。
- **C3**（切 active 下次 run 生效、容器不重建）：`portal/test/skill-snapshot.test.js`「切 active ⇒ activeSnapshotDir 跟变」
  + 真机 `docker inspect` `State.StartedAt` 不变。
- **C4**（变异自证）：去掉 worker 的 `skillsDir` 行 ⇒ `skills-channel.test.js`「源契约」格红 + 真机 C1 红。
