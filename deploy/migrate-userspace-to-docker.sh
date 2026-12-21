#!/usr/bin/env bash
#
# migrate-userspace-to-docker.sh —— 把旧的用户空间/artifacts 迁到新形态 `/docker/fde-station`（issue #1197 / #1216）。
#
# 迁移源有**两个**，并列处理（都要迁）：
#   A) /srv/erix 布局（pre-#1197）
#      /srv/erix/users/<fde>            ->  /docker/fde-station/users/<fde>
#      /srv/erix/artifacts/<x>          ->  /docker/fde-station/portal/artifacts/<x>
#   B) #1197 布局（main c156d067 的缺省，已经上过 /docker/station-* 的站）
#      /docker/fde-<fde>                ->  /docker/fde-station/users/<fde>   （剥掉 `fde-` 前缀）
#      /docker/station-portal/artifacts/<x> -> /docker/fde-station/portal/artifacts/<x>
#      ⚠ 源 B 只认「看起来像工位」的 `fde-<name>` 目录：目录下至少有 home / projects / cache 之一
#        （见 looks_like_workstation_dir）。`fde-` 是约定保留给工位的前缀；名字对但缺工位结构的
#        只列进「跳过（不像工位）」清单，绝不搬。
#   注：`/docker/station-db`、`/docker/station-edge/{dynamic,firewall}` **不由本脚本搬**（要停栈，
#       且是宿主基础设施目录）——步骤见 deploy/README.md/deploy/README.zh.md 的
#       「Upgrade from the #1197 layout」一节。
#
# 映射（唯一真值口径来自 portal/shared/user-space-dir.js：#1216 起宿主目录名 = `<fde_name>`，不再带 `fde-` 前缀）：
# 两阶段：阶段一只读地扫完两个源（userspace + artifacts）、生成计划并登记撞名；阶段二只有 --execute
# 且闸门通过后才按计划落盘。**任何 exit 3 都发生在任何写入之前**。
# 撞名两种，处置不同：
#   - 跨源撞名（两个不同的源 -> 同一目标，如 /srv/erix/users/alice 与 /docker/fde-alice 同时存在）：
#     **永远拒绝，exit 3，`--allow-existing` 不能放行**（脚本不猜哪份对，人工先挪开一份再跑）。
#   - 目标已存在：未给 `--allow-existing` ⇒ exit 3（dry-run 与 --execute 同，写入之前退出）；
#     给了 `--allow-existing` ⇒ 这些项从计划里剔除（跳过），其余照跑。
#
# 用法：
#   deploy/migrate-userspace-to-docker.sh                      # 默认 = DRY-RUN，不落任何写操作
#   deploy/migrate-userspace-to-docker.sh --dry-run            # 同上，显式
#   deploy/migrate-userspace-to-docker.sh --execute            # 真正落盘（宿主侧需 root：保属主/0770）
#   deploy/migrate-userspace-to-docker.sh --execute --allow-existing   # 目标已存在的项跳过而非拒绝（跨源撞名仍 exit 3）
#   deploy/migrate-userspace-to-docker.sh --map-name alice     # 纯函数：打印 /docker/fde-station/users/alice（不碰文件系统）
#   deploy/migrate-userspace-to-docker.sh --map-legacy-name fde-alice  # 纯函数：#1197 布局目录名 -> /docker/fde-station/users/alice
#   deploy/migrate-userspace-to-docker.sh --self-test          # 在 mktemp 目录里自测映射与撞名判定（不碰 /docker、/srv）
#
# 安全语义（每条都在下面实现）：
#   1. 两阶段：阶段一只读地扫完两个源、生成计划数组（PLAN_SRC/PLAN_DST/PLAN_LABEL）并登记撞名，
#      不改动源/目标数据（只在 /tmp 建一个枚举用临时文件、随即删掉）；阶段二只有 --execute 且闸门通过后
#      才按计划落盘。默认 DRY-RUN：只打印计划 + 撞名清单，
#      绝不 mv/cp/chmod/mkdir；**有撞名且未给 --allow-existing 时 dry-run 也 exit 3**（脚本可据此当闸）。
#   2. 跨文件系统不许 mv：先用 `stat -c %d` 比设备号；跨设备走 `cp -a` + 逐文件 cmp + 符号链接指向
#      校验 + 条目计数（见 verify_copy）后才删源。
#   3. 撞名：跨源撞名**永远** exit 3（--allow-existing 不放行）；目标已存在未给 --allow-existing 也 exit 3；
#      给了才把该项从计划里剔除（跳过）。任何 exit 3 都在**任何写入之前**退出。
#      ⚠ #1197 硬需求：旧布局残留的 D8 期目录（内含 work/）会被 workspaceExists() 当成真实工位。
#      脚本把这类"目标已存在"单独成清单报出，非零退出，除非 --allow-existing；绝不静默跳过。
#   4. 保属主与权限：mv 天然保；cp -a 保 mode/owner/时间戳；用户空间目录口径 0770（落盘值，见 materializer），
#      脚本不顺手 chmod -R，也不改属主（要 root 才保得住原 uid/gid）。
#   5. 源 B 再叠一层判据：目录还要「看起来像工位」（至少含 home/projects/cache 之一，**且必须是目录**，
#      见 looks_like_workstation_dir）；只有名字像 fde-* 但没工位结构的只跳过、绝不搬。
#
# 本脚本不在切片 CI 里执行（宿主迁移需 root）；CI 只做 bash -n + --self-test + --map-name。

set -euo pipefail

# --- 常量（与 portal/shared/user-space-dir.js、config.js 缺省一致）-----------------
readonly SRC_USERS_ROOT='/srv/erix/users'
readonly SRC_ARTIFACTS='/srv/erix/artifacts'
# #1197 布局（main c156d067 的缺省）：/docker/fde-<fde>、/docker/station-portal/artifacts
readonly SRC_LEGACY_DOCKER_ROOT='/docker'
readonly SRC_LEGACY_USERS_PREFIX='fde-'
readonly SRC_LEGACY_USERS_EXCLUDE='fde-station'
readonly SRC_LEGACY_ARTIFACTS='/docker/station-portal/artifacts'
readonly DST_ROOT='/docker/fde-station'
readonly DST_USERS_ROOT="${DST_ROOT}/users"        # #1216：用户空间根 = /docker/fde-station/users
readonly DST_ARTIFACTS='/docker/fde-station/portal/artifacts'

DRY_RUN=1
ALLOW_EXISTING=0
# 计划数组（阶段一填，阶段二用）
PLAN_SRC=()
PLAN_DST=()
PLAN_LABEL=()
# 撞名分类清单（两阶段的闸门就只看这两份）
CROSS_COLLISIONS=()   # 跨源撞名：永远 exit 3，--allow-existing 不放行
EXISTING_COLLISIONS=() # 目标已存在：未给 --allow-existing 则 exit 3；给了则剔除（跳过）
# 源 B 名字像 fde-* 但不像工位的目录（只列出，不搬）
SKIPPED_NOT_WORKSTATION=()
# 本次已计划的目标登记（key = "<类别>|<目标路径>" -> 源路径）：跨源撞名判定用
# （/srv/erix/users/alice 与 /docker/fde-alice 都映射到 /docker/fde-station/users/alice）
declare -A SEEN_TARGET_SRC=()
LAST_CONFLICT_SRC=''
# 计数
COUNT_PLAN_USERS=0
COUNT_PLAN_ARTIFACTS=0
COUNT_CREATED=0

log()  { printf '%s\n' "$*"; }
warn() { printf 'WARN: %s\n' "$*" >&2; }
die()  { printf 'ERROR: %s\n' "$*" >&2; exit "${2:-2}"; }

# --- 纯函数：名字 -> 目标路径（可被 --map-name / --self-test / node 测试钉死）------
# 校验口径对齐 safePathSegment：空串、`.`、`..`、含 `/` 一律拒（别自己放宽）。
map_userspace_name() {
  local name="${1-}"
  if [ -z "$name" ] || [ "$name" = "." ] || [ "$name" = ".." ] || [[ "$name" == */* ]]; then
    printf 'invalid fde name: %q\n' "$name" >&2
    return 4
  fi
  printf '%s\n' "${DST_USERS_ROOT}/${name}"
}

map_artifact_name() {
  local name="${1-}"
  if [ -z "$name" ] || [ "$name" = "." ] || [ "$name" = ".." ] || [[ "$name" == */* ]]; then
    printf 'invalid artifact name: %q\n' "$name" >&2
    return 4
  fi
  printf '%s\n' "${DST_ARTIFACTS}/${name}"
}

# 纯函数：#1197 布局下的旧工位目录名 `fde-<fde_name>` -> 目标路径（剥掉 `fde-` 前缀）。
# 只认 `fde-*` 且不是 `fde-station`（后者是 #1216 的新根，不是工位目录）；其余一律拒（rc=4）。
map_legacy_docker_userspace_name() {
  local name="${1-}" bare
  if [ -z "$name" ] || [ "$name" = "." ] || [ "$name" = ".." ] || [[ "$name" == */* ]]; then
    printf 'invalid legacy docker userspace name: %q\n' "$name" >&2
    return 4
  fi
  case "$name" in
    "${SRC_LEGACY_USERS_PREFIX}"*) ;;
    *) printf 'not a #1197 legacy fde dir (want %s<name>): %q\n' "$SRC_LEGACY_USERS_PREFIX" "$name" >&2; return 4 ;;
  esac
  if [ "$name" = "$SRC_LEGACY_USERS_EXCLUDE" ]; then
    printf 'not a #1197 legacy fde dir (reserved name): %q\n' "$name" >&2
    return 4
  fi
  bare="${name#"$SRC_LEGACY_USERS_PREFIX"}"
  map_userspace_name "$bare"
}

# 纯函数：源 B 的目录是否「看起来像工位」。
# 只看目录结构：至少有 home / projects / cache 三者之一（**且必须是目录**）才返回 0。
# 只看名字太宽：/docker 下任何 fde-* （含别的项目的 fde-station-* 之类）都会被当成工位迁走。
# 评审 #1216（第三轮）：判据用 `-d` 而不是 `-e`——工位子项是目录，一个叫 `home` 的普通文件不算工位。
looks_like_workstation_dir() {
  local dir="${1-}"
  [ -d "$dir" ] || return 1
  [ -d "$dir/home" ] || [ -d "$dir/projects" ] || [ -d "$dir/cache" ] || return 1
  return 0
}

# 登记本次已计划/已落盘的目标（跨源撞名判定）：返回 0 = 新目标（已登记），返回 1 = 已被另一个源占用。
# 必须在**两个源都扫一遍之前**对每个目标调用，否则 dry-run 下目标没落盘、第二个源看不出来。
claim_target() {
  local kind="$1" dst="$2" src="$3" key
  key="${kind}|${dst}"
  if [ -n "${SEEN_TARGET_SRC[$key]:-}" ]; then
    LAST_CONFLICT_SRC="${SEEN_TARGET_SRC[$key]}"
    return 1
  fi
  SEEN_TARGET_SRC["$key"]="$src"
  return 0
}

# 枚举一层子项到全局数组 ENTRIES，并**检查 find 的退出码**。
# `while read … < <(find …)` 里 find 的失败传不到外层（实测 `set -euo pipefail` 也照样吞），
# 表现成"没枚举全 / 没迁完，但退出码 0"——比报错更糟。
ENTRIES=()
enum_children() {
  local root="$1"; shift
  local rc=0 f
  f="$(mktemp -t migrate-enum.XXXXXX)"
  find "$root" -mindepth 1 -maxdepth 1 "$@" -print0 > "$f" 2>/dev/null || rc=$?
  ENTRIES=()
  local p
  while IFS= read -r -d '' p; do ENTRIES+=("$p"); done < "$f"
  rm -f -- "$f"
  if [ "$rc" -ne 0 ]; then die "枚举失败（find rc=$rc）：$root" 4; fi
}

# 两个路径所在「最近的已存在祖先」设备号是否相同（跨设备判定，不依赖路径本身存在）。
nearest_existing_dir() {
  local p="$1"
  while [ ! -e "$p" ] && [ "$p" != "/" ]; do p="$(dirname "$p")"; done
  printf '%s\n' "$p"
}
# 设备号读不到就**返回非 0**，绝不返回空串：两个空串相等会被判成"同设备"，
# 于是跨设备的迁移选走 `mv`，把脚本自己声明的"跨设备走 cp -a + verify"这条防线整个绕掉。
device_of() {
  local p d
  p="$(nearest_existing_dir "$1")"
  [ -n "$p" ] || { warn "找不到已存在的祖先目录：$1"; return 1; }
  d="$(stat -c %d "$p" 2>/dev/null)" || { warn "读设备号失败：stat %d $p"; return 1; }
  [ -n "$d" ] || { warn "设备号为空：$p"; return 1; }
  printf '%s\n' "$d"
}

# 判不了就返回非 0 ⇒ 调用方落到 cp -a + verify（保守路径），不退回 mv。
same_device() {
  local a b
  a="$(device_of "$1")" || return 1
  b="$(device_of "$2")" || return 1
  [ "$a" = "$b" ]
}

# 校验 cp -a 结果：**逐条比内容**，不比汇总值。
# 评审 #1199：只比"条目数 + du 字节数"挡不住同名同大小内容不同（实测 src=AAAA / dst=BBBB
# 两个汇总值都相等），而校验一过就 `rm -rf` 源 ⇒ 丢掉迁移前唯一正确的那份。
verify_copy() {
  local src="$1" dst="$2" rel tgt
  # 按**源自身类型**分流：源可以是单个文件 / 符号链接（artifacts 就是文件！），
  # 而下面的遍历只走 `find "$src" -mindepth 1`（源**子项**）——单文件源时循环 0 次，
  # 随后只比 `find|wc -l`（1 = 1）⇒ 内容/指向根本没比过就返回 0、然后 rm -rf 源。
  if [ -L "$src" ]; then
    tgt="$(readlink "$src")"
    [ "$(readlink "$dst" 2>/dev/null)" = "$tgt" ] || { warn "符号链接指向不一致：$src -> $tgt"; return 1; }
    return 0
  fi
  if [ -f "$src" ]; then
    [ -f "$dst" ] || { warn "目标缺文件：$dst"; return 1; }
    cmp -s "$src" "$dst" || { warn "内容不一致：$src"; return 1; }
    return 0
  fi
  if [ ! -d "$src" ]; then
    warn "未覆盖的源条目类型（设备/管道/socket 等）：$src"
    return 1
  fi
  while IFS= read -r -d '' p; do
    rel="${p#"$src"/}"
    if [ -L "$p" ]; then
      tgt="$(readlink "$p")"
      [ "$(readlink "$dst/$rel" 2>/dev/null)" = "$tgt" ] || { warn "符号链接指向不一致：$rel -> $tgt"; return 1; }
    elif [ -d "$p" ]; then
      [ -d "$dst/$rel" ] || { warn "目标缺目录：$rel"; return 1; }
    elif [ -f "$p" ]; then
      [ -f "$dst/$rel" ] || { warn "目标缺文件：$rel"; return 1; }
      cmp -s "$p" "$dst/$rel" || { warn "内容不一致：$rel"; return 1; }
    else
      warn "未覆盖的条目类型（设备/管道/socket 等）：$rel"
      return 1
    fi
  done < <(find "$src" -mindepth 1 -print0)
  # 反向兜住"目标多东西"（上面只走源侧清单）
  local sc dc
  sc="$(find "$src" | wc -l | tr -d ' ')"
  dc="$(find "$dst" | wc -l | tr -d ' ')"
  [ "$sc" = "$dc" ] || { warn "条目数不一致：src=$sc dst=$dc"; return 1; }
  return 0
}

# 迁移单个源目录/文件到目标（DRY-RUN 只打印）。撞名（目标已存在）由调用方先判。
move_one() {
  local src="$1" dst="$2" label="$3"
  if [ "$DRY_RUN" = "1" ]; then
    if same_device "$src" "$dst"; then
      log "  [dry-run] mv   $src -> $dst"
    else
      log "  [dry-run] cp -a + verify + rm（跨设备）  $src -> $dst"
    fi
    return 0
  fi
  # 真正执行
  if same_device "$src" "$dst"; then
    mkdir -p "$(dirname "$dst")"
    mv "$src" "$dst"
    log "  mv   $src -> $dst  ($label)"
  else
    mkdir -p "$(dirname "$dst")"
    cp -a "$src" "$dst"
    if ! verify_copy "$src" "$dst"; then
      die "cp -a 校验失败，保留源不删：$src（$dst 已写入，需人工核对后清理）" 5
    fi
    rm -rf -- "$src"
    log "  cp -a + verify + rm  $src -> $dst  ($label，跨设备)"
  fi
  COUNT_CREATED=$((COUNT_CREATED + 1))
}

# 登记一条计划项（阶段一）：跨源撞名 / 目标已存在 ⇒ 只登记撞名并返回 1（不进计划）。
# 返回 0 = 已进计划（PLAN_SRC/PLAN_DST/PLAN_LABEL 各追加一条）。只读，不写盘。
plan_add() {
  local kind="$1" src="$2" dst="$3" label="$4"
  if ! claim_target "$kind" "$dst" "$src"; then
    CROSS_COLLISIONS+=("$dst  <-  ${src}（跨源撞名：与 ${LAST_CONFLICT_SRC} 映射到同一目标）")
    return 1
  fi
  if [ -e "$dst" ]; then
    EXISTING_COLLISIONS+=("$dst  <-  ${src}")
    return 1
  fi
  PLAN_SRC+=("$src")
  PLAN_DST+=("$dst")
  PLAN_LABEL+=("$label")
  return 0
}

# 用户空间目录入计划：把一个源目录（src）规划到 /docker/fde-station/users/<name>。
# 两个源（/srv/erix 与 /docker/fde-*）都走这里，跨源撞名靠 claim_target 登记。
plan_userspace_entry() {
  local src="$1" name="$2" dst
  dst="$(map_userspace_name "$name")"   # 非法名会 return 4 -> set -e 触发；已在上层过滤
  COUNT_PLAN_USERS=$((COUNT_PLAN_USERS + 1))
  plan_add users "$src" "$dst" "userspace/${name}" || true
}

# artifacts 内容入计划：src_root/* -> /docker/fde-station/portal/artifacts/*
# 两个源都跑（/srv/erix/artifacts 与 /docker/station-portal/artifacts）；跨源撞名同样靠 claim_target。
plan_artifacts_from() {
  local src_root="$1"
  [ -d "$src_root" ] || { log "(源 artifacts 目录不存在，跳过：$src_root)"; return 0; }
  log "artifacts：$src_root/*  ->  $DST_ARTIFACTS/"
  local name dst path
  # 用 NUL 分隔遍历，容忍怪名字
  enum_children "$src_root"
  for path in ${ENTRIES[@]+"${ENTRIES[@]}"}; do
    name="$(basename "$path")"
    COUNT_PLAN_ARTIFACTS=$((COUNT_PLAN_ARTIFACTS + 1))
    dst="$(map_artifact_name "$name")"
    plan_add artifacts "$path" "$dst" "artifact/${name}" || true
  done
}

# 目标根下已有、源根里没有同名项的目录 —— **只提示，不据此删**。
# 可能是（a）已经迁入/新建的合法工位（迁移后重跑 dry-run 时全部落在这条），
# （b）旧布局残留的 D8 期目录（内含 work/ 的会额外标注）。脚本不删任何东西。
# ⚠ 必须在迁移循环**之前**调用：`mv` 之后源目录就没了，刚迁完的工位会被误判。
report_target_only_dirs() {
  local dst_root="$1" src_users="$2" legacy_root="$3"
  [ -d "$dst_root" ] || return 0
  local name found=0 path
  log ""
  log "目标根下已有、源根里没有同名项的目录（可能是已迁入或新建的工位，也可能是旧布局残留；"
  log "脚本不删任何东西，**不要据此清理**）："
  enum_children "$dst_root" -type d
  for path in ${ENTRIES[@]+"${ENTRIES[@]}"}; do
    name="$(basename "$path")"
    [ -e "$src_users/$name" ] && continue
    [ -e "$legacy_root/${SRC_LEGACY_USERS_PREFIX}${name}" ] && continue
    found=$((found + 1))
    if [ -d "$path/work" ]; then
      log "  - $path   ← 内含 work/，像旧 D8 残留"
    else
      log "  - $path"
    fi
  done
  if [ "$found" = "0" ]; then
    log "  （无）"
  else
    log "共 $found 条（仅提示；脚本不删任何东西，不要据此清理；名字撞车但来源不同的请人工核对）。"
  fi
}

# 闸门（纯逻辑，可单测）：0 = 可继续；3 = 应在任何写入之前拒绝。
# 跨源撞名永远拒（--allow-existing 不放行）；目标已存在仅在没给 --allow-existing 时拒。
plan_gate_rc() {
  if [ "${#CROSS_COLLISIONS[@]}" -gt 0 ]; then return 3; fi
  if [ "${#EXISTING_COLLISIONS[@]}" -gt 0 ] && [ "$ALLOW_EXISTING" != "1" ]; then return 3; fi
  return 0
}

# --- 阶段一：全量只读计划（扫完两个源，不写盘）-------------------------------------
build_plan() {
  local name path
  # 源 A：/srv/erix/users/<fde>
  if [ -d "$SRC_USERS_ROOT" ]; then
    enum_children "$SRC_USERS_ROOT"
    for path in ${ENTRIES[@]+"${ENTRIES[@]}"}; do
      name="$(basename "$path")"
      plan_userspace_entry "$path" "$name"
    done
  else
    log "(源 A 用户空间根不存在，跳过：$SRC_USERS_ROOT)"
  fi

  # 源 B：#1197 布局 /docker/fde-<fde>（剥 fde- 前缀）
  # 名字要对（fde-<name>，fde-station 除外）**且**看起来像工位（home/projects/cache 至少一个）；
  # 其余（station-*、fde-station、名字像但没工位结构的）都不搬。
  if [ -d "$SRC_LEGACY_DOCKER_ROOT" ]; then
    enum_children "$SRC_LEGACY_DOCKER_ROOT" -type d
    for path in ${ENTRIES[@]+"${ENTRIES[@]}"}; do
      name="$(basename "$path")"
      if ! map_legacy_docker_userspace_name "$name" >/dev/null 2>&1; then
        continue
      fi
      if ! looks_like_workstation_dir "$path"; then
        SKIPPED_NOT_WORKSTATION+=("$path")
        continue
      fi
      plan_userspace_entry "$path" "${name#"$SRC_LEGACY_USERS_PREFIX"}"
    done
  else
    log "(源 B #1197 布局根不存在，跳过：$SRC_LEGACY_DOCKER_ROOT)"
  fi

  plan_artifacts_from "$SRC_ARTIFACTS"
  plan_artifacts_from "$SRC_LEGACY_ARTIFACTS"
}

# 打印计划：dry-run 下由 move_one 打 [dry-run] 行（不写盘）；execute 下先报计划供审阅。
print_plan() {
  if [ "${#PLAN_SRC[@]}" = "0" ]; then log "  本次无待执行项。"; return 0; fi
  local i
  for ((i = 0; i < ${#PLAN_SRC[@]}; i++)); do
    if [ "$DRY_RUN" = "1" ]; then
      move_one "${PLAN_SRC[$i]}" "${PLAN_DST[$i]}" "${PLAN_LABEL[$i]}"
    else
      log "  [计划] ${PLAN_SRC[$i]} -> ${PLAN_DST[$i]}  (${PLAN_LABEL[$i]})"
    fi
  done
}

# --- 阶段二：只有 --execute 才按计划落盘 -------------------------------------------
run_plan() {
  local i
  for ((i = 0; i < ${#PLAN_SRC[@]}; i++)); do
    move_one "${PLAN_SRC[$i]}" "${PLAN_DST[$i]}" "${PLAN_LABEL[$i]}"
  done
}

plan_and_run() {
  log "#1197 用户空间迁移（$([ "$DRY_RUN" = 1 ] && echo DRY-RUN || echo EXECUTE)，allow-existing=$ALLOW_EXISTING）"
  log "源（两个，并列迁移）："
  log "  A) $SRC_USERS_ROOT/<fde>（/srv 旧布局）  ->  $DST_USERS_ROOT/<fde>"
  log "  B) $SRC_LEGACY_DOCKER_ROOT/${SRC_LEGACY_USERS_PREFIX}<fde>（#1197 布局，且看起来像工位）  ->  $DST_USERS_ROOT/<fde>（剥掉 ${SRC_LEGACY_USERS_PREFIX} 前缀）"
  log "artifacts 源：$SRC_ARTIFACTS/* 与 $SRC_LEGACY_ARTIFACTS/*  ->  $DST_ARTIFACTS/"
  log "（/docker/station-db 与 /docker/station-edge/{dynamic,firewall} 不由本脚本搬：见 deploy/README 的 #1197 升级节）"
  report_target_only_dirs "$DST_USERS_ROOT" "$SRC_USERS_ROOT" "$SRC_LEGACY_DOCKER_ROOT"

  log ""
  log "— 阶段一：全量只读计划（不写盘）—"
  build_plan

  log ""
  log "计划（待执行 ${#PLAN_SRC[@]} 条）："
  print_plan

  if [ "${#SKIPPED_NOT_WORKSTATION[@]}" -gt 0 ]; then
    log ""
    log "跳过（不像工位：缺 home/projects/cache）共 ${#SKIPPED_NOT_WORKSTATION[@]} 条："
    log "  （\`fde-\` 是约定保留给工位的前缀；这些目录不满足工位结构，脚本不搬）"
    local s
    for s in "${SKIPPED_NOT_WORKSTATION[@]}"; do log "  - $s"; done
  fi

  log ""
  log "清单：扫描到用户空间 $COUNT_PLAN_USERS 条 + artifacts $COUNT_PLAN_ARTIFACTS 条；待执行 ${#PLAN_SRC[@]} 条。"

  local c
  if [ "${#CROSS_COLLISIONS[@]}" -gt 0 ]; then
    log ""
    log "⚠ 跨源撞名（两个不同源指向同一目标）共 ${#CROSS_COLLISIONS[@]} 条——**永远拒绝**（--allow-existing 不放行，先人工挪开一份再跑）："
    for c in "${CROSS_COLLISIONS[@]}"; do log "  - $c"; done
  fi
  if [ "${#EXISTING_COLLISIONS[@]}" -gt 0 ]; then
    log ""
    if [ "$ALLOW_EXISTING" = "1" ]; then
      log "⚠ 目标已存在共 ${#EXISTING_COLLISIONS[@]} 条——已按 --allow-existing 从计划里剔除（跳过）："
    else
      log "⚠ 目标已存在共 ${#EXISTING_COLLISIONS[@]} 条——默认不迁、不覆盖（加 --allow-existing 才跳过继续）："
    fi
    for c in "${EXISTING_COLLISIONS[@]}"; do log "  - $c"; done
  fi
  if [ "${#CROSS_COLLISIONS[@]}" -gt 0 ] || [ "${#EXISTING_COLLISIONS[@]}" -gt 0 ]; then
    log ""
    log "  注意：旧布局残留的 D8 期目录（内含 work/）在新形态下会被 workspaceExists() 当成真实工位；"
    log "  名字撞车但来源不同的，请人工核对后处理。"
  fi

  # 闸门：任何 exit 3 都在**任何写入之前**退出（dry-run 与 --execute 同）。
  local gate=0
  plan_gate_rc || gate=$?
  if [ "$gate" != "0" ]; then
    log ""
    log "拒绝继续：任何写入之前退出（exit $gate）。"
    exit "$gate"
  fi

  # --- 阶段二：只有 --execute 才按计划落盘 ---
  if [ "$DRY_RUN" = "1" ]; then
    log ""
    log "DRY-RUN：未写盘（以上为完整计划）。"
    return 0
  fi
  log ""
  log "— 阶段二：按计划落盘 —"
  run_plan
  log ""
  log "完成：本次落盘 $COUNT_CREATED 条。"
}

self_test() {
  local tmp; tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' RETURN
  local fail=0
  eq() { if [ "$1" = "$2" ]; then echo "  ok: $3"; else echo "  FAIL: $3 (got '$1' want '$2')"; fail=1; fi; }

  # 映射
  eq "$(map_userspace_name alice)"          "/docker/fde-station/users/alice"      "map alice"
  eq "$(map_userspace_name my-fde)"         "/docker/fde-station/users/my-fde"     "map 含连字符 my-fde"
  eq "$(map_userspace_name fde-x)"          "/docker/fde-station/users/fde-x"      "map fde-x -> 原名直通"
  eq "$(map_artifact_name run123.tar.gz)"   "/docker/fde-station/portal/artifacts/run123.tar.gz" "map artifact"
  # 非法名被拒
  map_userspace_name '..' >/dev/null 2>&1 && { echo "  FAIL: .. 应被拒"; fail=1; } || echo "  ok: 拒 .."
  map_userspace_name ''   >/dev/null 2>&1 && { echo "  FAIL: 空串应被拒"; fail=1; } || echo "  ok: 拒 空串"
  map_userspace_name 'a/b' >/dev/null 2>&1 && { echo "  FAIL: 含斜杠应被拒"; fail=1; } || echo "  ok: 拒 含斜杠"

  # #1197 布局映射：/docker/fde-<name> -> /docker/fde-station/users/<name>（剥掉 fde- 前缀）
  eq "$(map_legacy_docker_userspace_name fde-alice)"   "/docker/fde-station/users/alice"   "#1197 map fde-alice -> users/alice"
  eq "$(map_legacy_docker_userspace_name fde-my-fde)"  "/docker/fde-station/users/my-fde"  "#1197 map fde-my-fde -> users/my-fde"
  map_legacy_docker_userspace_name fde-station >/dev/null 2>&1 \
    && { echo "  FAIL: fde-station（新根）应被拒"; fail=1; } || echo "  ok: 拒 fde-station"
  map_legacy_docker_userspace_name alice >/dev/null 2>&1 \
    && { echo "  FAIL: 不带 fde- 前缀应被拒"; fail=1; } || echo "  ok: 拒 非 fde- 前缀"
  map_legacy_docker_userspace_name 'fde-a/b' >/dev/null 2>&1 \
    && { echo "  FAIL: 含斜杠应被拒"; fail=1; } || echo "  ok: 拒 #1197 含斜杠"
  map_legacy_docker_userspace_name 'fde-' >/dev/null 2>&1 \
    && { echo "  FAIL: fde- 空名应被拒"; fail=1; } || echo "  ok: 拒 fde-"

  # 跨源撞名：两个源（/srv/erix/users/alice 与 /docker/fde-alice）映射到同一目标 ⇒ claim_target 第二次失败
  local d
  d="$tmp/collide/users/alice"
  claim_target users "$d" "/srv/erix/users/alice" && echo "  ok: 首次占住目标" || { echo "  FAIL: 首次 claim_target 失败"; fail=1; }
  if claim_target users "$d" "/docker/fde-alice"; then
    echo "  FAIL: 两个源映射到同一目标却没被判撞名"; fail=1
  else
    eq "$LAST_CONFLICT_SRC" "/srv/erix/users/alice" "跨源撞名记下首个源"
  fi

  # 撞名判定（在 tmp 里造目标已存在）
  mkdir -p "$tmp/docker/fde-station/users/alice"
  [ -e "$tmp/docker/fde-station/users/alice" ] && echo "  ok: 目标存在可被检测为撞名" || { echo "  FAIL: 撞名检测"; fail=1; }

  # 跨设备判定：同一 tmp 内应判同设备
  same_device "$tmp/a/b/c" "$tmp/d/e" && echo "  ok: 同 tmp 判同设备" || { echo "  FAIL: same_device 同目录"; fail=1; }

  # 内容级校验：同名同大小、内容不同必须判失败（汇总值相等挡不住它；过校验就会 rm -rf 源）
  mkdir -p "$tmp/vc/src" "$tmp/vc/dst"
  printf 'AAAA' > "$tmp/vc/src/f"; printf 'BBBB' > "$tmp/vc/dst/f"
  if verify_copy "$tmp/vc/src" "$tmp/vc/dst" >/dev/null 2>&1; then
    echo "  FAIL: 内容不同却过了删源校验"; fail=1
  else
    echo "  ok: verify_copy 拒\"同名同大小内容不同\""
  fi
  printf 'AAAA' > "$tmp/vc/dst/f"
  verify_copy "$tmp/vc/src" "$tmp/vc/dst" >/dev/null 2>&1 \
    && echo "  ok: verify_copy 收内容相同" || { echo "  FAIL: 内容相同被误拒"; fail=1; }
  # 符号链接指向必须一致（cp -a 若没保住 link 指向，删源后无从恢复）
  ln -s ./f "$tmp/vc/src/l"; ln -s ./nope "$tmp/vc/dst/l"
  if verify_copy "$tmp/vc/src" "$tmp/vc/dst" >/dev/null 2>&1; then
    echo "  FAIL: 符号链接指向不同却过校验"; fail=1
  else
    echo "  ok: verify_copy 拒符号链接指向不同"
  fi

  # 单文件源（artifacts 就是文件！）：旧实现只遍历源的**子项** ⇒ 单文件时循环 0 次，
  # 只剩 `find|wc -l`（1 = 1）就返 0，内容/指向没比过就 rm -rf 源。
  mkdir -p "$tmp/vcs"
  printf 'AAAA' > "$tmp/vcs/src-file"; printf 'AAAA' > "$tmp/vcs/dst-file"
  verify_copy "$tmp/vcs/src-file" "$tmp/vcs/dst-file" >/dev/null 2>&1 \
    && echo "  ok: verify_copy 收单文件同内容" || { echo "  FAIL: 单文件同内容被误拒"; fail=1; }
  printf 'BBBB' > "$tmp/vcs/dst-file"
  if verify_copy "$tmp/vcs/src-file" "$tmp/vcs/dst-file" >/dev/null 2>&1; then
    echo "  FAIL: 单文件同大小内容不同却过校验"; fail=1
  else
    echo "  ok: verify_copy 拒\"单文件同大小内容不同\""
  fi
  ln -s ./target-x "$tmp/vcs/src-link"; ln -s ./target-x "$tmp/vcs/dst-link"
  verify_copy "$tmp/vcs/src-link" "$tmp/vcs/dst-link" >/dev/null 2>&1 \
    && echo "  ok: verify_copy 收单文件符号链接指向一致" || { echo "  FAIL: 单文件符号链接指向一致被误拒"; fail=1; }
  rm -f -- "$tmp/vcs/dst-link"; ln -s ./target-y "$tmp/vcs/dst-link"
  if verify_copy "$tmp/vcs/src-link" "$tmp/vcs/dst-link" >/dev/null 2>&1; then
    echo "  FAIL: 单文件符号链接指向不同却过校验"; fail=1
  else
    echo "  ok: verify_copy 拒单文件符号链接指向不同"
  fi

  # 枚举失败必须报错：`while read < <(find …)` 会吞掉 find 的退出码（实测 set -euo pipefail 也吞），
  # 于是"没枚举全 + 退出码 0"= 迁移没做完却像成功了。enum_children 把 rc 检查接回来。
  if ( enum_children "$tmp/no-such-root-here" ) >/dev/null 2>&1; then
    echo "  FAIL: 枚举不存在的根没报错（退出码被吞）"; fail=1
  else
    echo "  ok: 枚举失败会报错，不静默"
  fi

  # stat 读不到设备号 ⇒ same_device 必须返回非 0（不许把两个空串当"同设备"而改走 mv）
  mkdir -p "$tmp/stubbin"; printf '#!/bin/sh\nexit 1\n' > "$tmp/stubbin/stat"; chmod +x "$tmp/stubbin/stat"
  if PATH="$tmp/stubbin:$PATH" same_device "$tmp/a/b/c" "$tmp/d/e" >/dev/null 2>&1; then
    echo "  FAIL: stat 失败被判成同设备（会走 mv 绕开 cp -a + verify）"; fail=1
  else
    echo "  ok: stat 失败不再判同设备"
  fi

  # 提示口径（返修 #1216-2）：目标有、源无的目录不得再被叫"孤儿/待清掉"——
  # 迁移成功后重跑 dry-run 时，所有已迁入的合法工位都满足这个条件，旧文案会误导人去删真数据。
  mkdir -p "$tmp/rep/dst/alice" "$tmp/rep/dst/residue/work" "$tmp/rep/src"
  local rep_out
  rep_out="$(report_target_only_dirs "$tmp/rep/dst" "$tmp/rep/src" "$tmp/rep/nolegacy")"
  case "$rep_out" in
    *清掉*) echo "  FAIL: 提示里出现\"清掉\"类指令（会误导人删真数据）"; fail=1 ;;
    *) echo "  ok: 提示里无\"清掉\"类指令" ;;
  esac
  case "$rep_out" in
    *孤儿*) echo "  FAIL: 仍把这类目录叫孤儿"; fail=1 ;;
    *) echo "  ok: 不再把它们叫孤儿" ;;
  esac
  case "$rep_out" in
    *"内含 work/"*) echo "  ok: 含 work/ 的目录被额外标注" ;;
    *) echo "  FAIL: 含 work/ 的目录没被标注"; fail=1 ;;
  esac
  case "$rep_out" in
    *"$tmp/rep/dst/alice"*) echo "  ok: 目标有、源无的目录仍会被列出（仅提示）" ;;
    *) echo "  FAIL: 目标有、源无的目录没被列出"; fail=1 ;;
  esac

  # 源 B 判据：看起来像工位（至少含 home / projects / cache 之一）
  mkdir -p "$tmp/ws/home"
  looks_like_workstation_dir "$tmp/ws" && echo "  ok: 含 home 的目录判像工位" || { echo "  FAIL: 含 home 没被判像工位"; fail=1; }
  mkdir -p "$tmp/notws/work"
  looks_like_workstation_dir "$tmp/notws" && { echo "  FAIL: 只有 work/ 却被判像工位"; fail=1; } || echo "  ok: 只有 work/ 的目录判不像工位"
  mkdir -p "$tmp/ws2/projects"
  looks_like_workstation_dir "$tmp/ws2" && echo "  ok: 含 projects 的目录判像工位" || { echo "  FAIL: 含 projects 没被判像工位"; fail=1; }
  mkdir -p "$tmp/ws3/cache"
  looks_like_workstation_dir "$tmp/ws3" && echo "  ok: 含 cache 的目录判像工位" || { echo "  FAIL: 含 cache 没被判像工位"; fail=1; }
  # 工位子项是**目录**：一个叫 home 的普通文件不算工位（`-e` 会把它当成工位迁走）
  mkdir -p "$tmp/wsfile"; printf 'x' > "$tmp/wsfile/home"
  looks_like_workstation_dir "$tmp/wsfile" \
    && { echo "  FAIL: home 是普通文件却被判像工位"; fail=1; } \
    || echo "  ok: home 是普通文件判不像工位"

  # 计划层（两阶段）：撞名不产生待执行项，且闸门在任何写入之前返回非零
  # a) 跨源撞名：永远 exit 3，--allow-existing 也不放行
  mkdir -p "$tmp/plan/srca/users/alice" "$tmp/plan/srcb/users/alice" "$tmp/plan/dst/users"
  PLAN_SRC=(); PLAN_DST=(); PLAN_LABEL=()
  CROSS_COLLISIONS=(); EXISTING_COLLISIONS=(); SEEN_TARGET_SRC=()
  plan_add users "$tmp/plan/srca/users/alice" "$tmp/plan/dst/users/alice" "userspace/alice" \
    && echo "  ok: 计划层收第一条" || { echo "  FAIL: plan_add 第一条就被拒"; fail=1; }
  if plan_add users "$tmp/plan/srcb/users/alice" "$tmp/plan/dst/users/alice" "userspace/alice"; then
    echo "  FAIL: 跨源撞名仍被加进计划"; fail=1
  else
    [ "${#PLAN_SRC[@]}" = "1" ] && echo "  ok: 跨源撞名不进计划（待执行项只有 1 条）" \
      || { echo "  FAIL: 跨源撞名污染了计划数组"; fail=1; }
  fi
  [ "${#CROSS_COLLISIONS[@]}" = "1" ] && echo "  ok: 跨源撞名被登记" || { echo "  FAIL: 跨源撞名没登记"; fail=1; }
  ALLOW_EXISTING=1
  if plan_gate_rc; then
    echo "  FAIL: 有跨源撞名却过了闸门（--allow-existing 不应放行）"; fail=1
  else
    eq "$?" "3" "跨源撞名：闸门 rc=3（--allow-existing=1 也不放行）"
  fi
  ALLOW_EXISTING=0
  if plan_gate_rc; then
    echo "  FAIL: 有跨源撞名却过了闸门"; fail=1
  else
    eq "$?" "3" "跨源撞名：闸门 rc=3（默认）"
  fi

  # b) 目标已存在：未给 --allow-existing ⇒ 闸门 3；给了 ⇒ 该项从计划里剔除，闸门放行
  mkdir -p "$tmp/plan/dst2/users/bob"
  PLAN_SRC=(); PLAN_DST=(); PLAN_LABEL=()
  CROSS_COLLISIONS=(); EXISTING_COLLISIONS=(); SEEN_TARGET_SRC=()
  ALLOW_EXISTING=0
  plan_add users "$tmp/plan/srcb/users/bob" "$tmp/plan/dst2/users/bob" "userspace/bob" || true
  [ "${#EXISTING_COLLISIONS[@]}" = "1" ] && [ "${#PLAN_SRC[@]}" = "0" ] \
    && echo "  ok: 目标已存在不进计划" || { echo "  FAIL: 目标已存在处置不对"; fail=1; }
  if plan_gate_rc; then
    echo "  FAIL: 目标已存在未给 --allow-existing 却过了闸门"; fail=1
  else
    eq "$?" "3" "目标已存在：闸门 rc=3（未给 --allow-existing）"
  fi
  ALLOW_EXISTING=1
  plan_gate_rc && echo "  ok: --allow-existing 下已存在项被剔除后闸门放行" \
    || { echo "  FAIL: --allow-existing 仍被闸门拒"; fail=1; }
  ALLOW_EXISTING=0

  if [ "$fail" = "0" ]; then echo "self-test PASS"; return 0; else echo "self-test FAIL"; return 1; fi
}

usage() {
  # 打印头部注释块（从第 3 行到第一个非注释行），不依赖行号。
  awk 'NR>=3 && /^#/ { sub(/^# ?/, ""); print; next } NR>=3 { exit }' "$0"
}

# --- 参数解析 -------------------------------------------------------------------
case "${1-}" in
  --map-name)        shift; map_userspace_name "${1-}"; exit $? ;;
  --map-legacy-name) shift; map_legacy_docker_userspace_name "${1-}"; exit $? ;;
  --map-artifact)    shift; map_artifact_name "${1-}"; exit $? ;;
  --self-test)       self_test; exit $? ;;
esac

for arg in "$@"; do
  case "$arg" in
    --dry-run)        DRY_RUN=1 ;;
    --execute|--apply) DRY_RUN=0 ;;
    --allow-existing) ALLOW_EXISTING=1 ;;
    -h|--help)        usage; exit 0 ;;
    *) die "未知参数：$arg（见 --help）" 2 ;;
  esac
done

plan_and_run
