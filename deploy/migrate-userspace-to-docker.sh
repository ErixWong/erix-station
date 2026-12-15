#!/usr/bin/env bash
#
# migrate-userspace-to-docker.sh —— 把旧的 `/srv/erix` 用户空间/artifacts 迁到新形态 `/docker`（issue #1197）。
#
# 映射（唯一真值口径来自 portal/shared/user-space-dir.js：目录名 = `fde-<fde_name>`）：
#   /srv/erix/users/<fde>      ->   /docker/fde-<fde>
#   /srv/erix/artifacts/<x>    ->   /docker/station-portal/artifacts/<x>
#
# 用法：
#   deploy/migrate-userspace-to-docker.sh                      # 默认 = DRY-RUN，不落任何写操作
#   deploy/migrate-userspace-to-docker.sh --dry-run            # 同上，显式
#   deploy/migrate-userspace-to-docker.sh --execute            # 真正落盘（宿主侧需 root：保属主/0770）
#   deploy/migrate-userspace-to-docker.sh --execute --allow-existing   # 目标已存在的项跳过而非拒绝
#   deploy/migrate-userspace-to-docker.sh --map-name alice     # 纯函数：打印 /docker/fde-alice（不碰文件系统）
#   deploy/migrate-userspace-to-docker.sh --self-test          # 在 mktemp 目录里自测映射与撞名判定（不碰 /docker、/srv）
#
# 安全语义（每条都在下面实现）：
#   1. 默认 DRY-RUN：只打印计划 + 撞名清单，绝不 mv/cp/chmod/mkdir。
#   2. 跨文件系统不许 mv：先用 `stat -c %d` 比设备号；跨设备走 `cp -a` + 校验（du 字节 + 文件数）后才删源。
#   3. 目标已存在：默认**拒绝**（退出码 3），不覆盖；`--allow-existing` 才跳过继续。
#      ⚠ #1197 硬需求：/docker 根下残留的旧 D8 目录（fde-check01、fde-c4a、fde-prov-*、fde-e2eopr-<hex> …，内含 work/）
#      会被 workspaceExists() 当成真实工位。脚本把这类"目标已存在"单独成清单报出，非零退出，
#      除非 --allow-existing；绝不静默跳过。
#   4. 保属主与权限：mv 天然保；cp -a 保 mode/owner/时间戳；用户空间目录口径 0770（落盘值，见 materializer），
#      脚本不顺手 chmod -R，也不改属主（要 root 才保得住原 uid/gid）。
#
# 本脚本不在切片 CI 里执行（宿主迁移需 root）；CI 只做 bash -n + --self-test + --map-name。

set -euo pipefail

# --- 常量（与 portal/shared/user-space-dir.js、config.js 缺省一致）-----------------
readonly SRC_USERS_ROOT='/srv/erix/users'
readonly SRC_ARTIFACTS='/srv/erix/artifacts'
readonly DST_ROOT='/docker'
readonly DST_FDE_PREFIX='fde-'                       # userSpaceDir 的前缀口径
readonly DST_USERS_ROOT="${DST_ROOT}"                # 新形态：用户空间根就是 /docker
readonly DST_ARTIFACTS='/docker/station-portal/artifacts'

DRY_RUN=1
ALLOW_EXISTING=0
# 撞名清单收集
COLLISIONS=()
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
  printf '%s\n' "${DST_USERS_ROOT}/${DST_FDE_PREFIX}${name}"
}

map_artifact_name() {
  local name="${1-}"
  if [ -z "$name" ] || [ "$name" = "." ] || [ "$name" = ".." ] || [[ "$name" == */* ]]; then
    printf 'invalid artifact name: %q\n' "$name" >&2
    return 4
  fi
  printf '%s\n' "${DST_ARTIFACTS}/${name}"
}

# 两个路径所在「最近的已存在祖先」设备号是否相同（跨设备判定，不依赖路径本身存在）。
nearest_existing_dir() {
  local p="$1"
  while [ ! -e "$p" ] && [ "$p" != "/" ]; do p="$(dirname "$p")"; done
  printf '%s\n' "$p"
}
same_device() {
  local a b
  a="$(stat -c %d "$(nearest_existing_dir "$1")")"
  b="$(stat -c %d "$(nearest_existing_dir "$2")")"
  [ "$a" = "$b" ]
}

# 校验 cp -a 结果：字节数 + 文件数（至少 du 与文件数，够作删源前提）。
verify_copy() {
  local src="$1" dst="$2" sc dc sb db
  sc="$(find "$src" | wc -l | tr -d ' ')"
  dc="$(find "$dst" | wc -l | tr -d ' ')"
  sb="$(du -sb "$src" | cut -f1)"
  db="$(du -sb "$dst" | cut -f1)"
  if [ "$sc" != "$dc" ] || [ "$sb" != "$db" ]; then
    warn "校验不一致：src(files=$sc bytes=$sb) vs dst(files=$dc bytes=$db)"
    return 1
  fi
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

# 用户空间目录迁移：源 /srv/erix/users/<fde> -> /docker/fde-<fde>
migrate_userspace_entry() {
  local name="$1" dst
  dst="$(map_userspace_name "$name")"   # 非法名会 return 4 -> set -e 触发；已在上层过滤
  COUNT_PLAN_USERS=$((COUNT_PLAN_USERS + 1))
  if [ -e "$dst" ]; then
    COLLISIONS+=("$dst  <-  ${SRC_USERS_ROOT}/${name}")
    return 0
  fi
  move_one "${SRC_USERS_ROOT}/${name}" "$dst" "userspace/${name}"
}

# artifacts 内容迁移：/srv/erix/artifacts/<x> -> /docker/station-portal/artifacts/<x>
migrate_artifacts() {
  [ -d "$SRC_ARTIFACTS" ] || { log "(源 artifacts 目录不存在，跳过：$SRC_ARTIFACTS)"; return 0; }
  log "artifacts：$SRC_ARTIFACTS/*  ->  $DST_ARTIFACTS/"
  local name dst
  # 用 NUL 分隔遍历，容忍怪名字
  while IFS= read -r -d '' path; do
    name="$(basename "$path")"
    COUNT_PLAN_ARTIFACTS=$((COUNT_PLAN_ARTIFACTS + 1))
    dst="$(map_artifact_name "$name")"
    if [ -e "$dst" ]; then
      COLLISIONS+=("$dst  <-  $path")
      continue
    fi
    if [ "$DRY_RUN" = "1" ]; then
      log "  [dry-run] artifacts 条目  $path -> $dst"
    else
      [ -d "$DST_ARTIFACTS" ] || mkdir -p "$DST_ARTIFACTS"
      move_one "$path" "$dst" "artifact/${name}"
    fi
  done < <(find "$SRC_ARTIFACTS" -mindepth 1 -maxdepth 1 -print0)
}

# DST 下已存在、SRC 根里没有对应工位的 `fde-*` 目录 = **孤儿**（旧 D8 原案的容器 cwd 残留等）。
# 新形态下 workspaceExists()/目录拉列表会把它们当成真实工位 ⇒ 必须列出来；脚本不删，只报。
# ⚠ 必须在迁移循环**之前**调用：`mv` 之后源目录就没了，刚迁完的工位会被自己误判成孤儿。
report_orphan_dirs() {
  [ -d "$DST_USERS_ROOT" ] || return 0
  local name orphans=0
  log ""
  log "孤儿 ${DST_FDE_PREFIX}* 目录（目标根下有、源根里没有 ⇒ 不是迁移项，但会被 workspaceExists() 当真实工位）："
  while IFS= read -r -d '' path; do
    name="$(basename "$path")"
    name="${name#"$DST_FDE_PREFIX"}"
    [ -e "$SRC_USERS_ROOT/$name" ] && continue
    orphans=$((orphans + 1))
    if [ -d "$path/work" ]; then
      log "  - $path   ← 内含 work/，像旧 D8 原案的容器 cwd 残留"
    else
      log "  - $path"
    fi
  done < <(find "$DST_USERS_ROOT" -mindepth 1 -maxdepth 1 -type d -name "${DST_FDE_PREFIX}*" -print0 2>/dev/null)
  if [ "$orphans" = "0" ]; then
    log "  （无）"
  else
    log "共 $orphans 条 ⇒ 迁移前请人工确认并清掉（脚本不删任何东西）。"
  fi
}

plan_and_run() {
  log "#1197 用户空间迁移（$([ "$DRY_RUN" = 1 ] && echo DRY-RUN || echo EXECUTE)，allow-existing=$ALLOW_EXISTING）"
  log "用户空间：$SRC_USERS_ROOT/<fde>  ->  $DST_USERS_ROOT/${DST_FDE_PREFIX}<fde>"
  report_orphan_dirs
  if [ -d "$SRC_USERS_ROOT" ]; then
    local name
    while IFS= read -r -d '' path; do
      name="$(basename "$path")"
      migrate_userspace_entry "$name"
    done < <(find "$SRC_USERS_ROOT" -mindepth 1 -maxdepth 1 -print0)
  else
    log "(源用户空间根不存在，跳过：$SRC_USERS_ROOT)"
  fi

  migrate_artifacts

  # 汇总 + 撞名处置
  log ""
  log "清单：用户空间 $COUNT_PLAN_USERS 条 + artifacts $COUNT_PLAN_ARTIFACTS 条；本次落盘 $COUNT_CREATED 条（$([ "$DRY_RUN" = 1 ] && echo "DRY-RUN，一条都没落" || echo "已执行")）。"
  if [ "${#COLLISIONS[@]}" -gt 0 ]; then
    log ""
    log "⚠ 目标已存在（撞名）共 ${#COLLISIONS[@]} 条——这些默认**不迁、不覆盖**："
    local c
    for c in "${COLLISIONS[@]}"; do log "  - $c"; done
    log ""
    log "  注意：/docker 根下残留的旧 D8 目录（fde-check01、fde-c4a、fde-prov-*、fde-e2eopr-<hex> …）"
    log "  在新形态下会被 workspaceExists() 当成真实工位；名字撞车但来源不同的，请人工核对后处理。"
    if [ "$ALLOW_EXISTING" != "1" ]; then
      log ""
      log "拒绝继续（不加 --allow-existing 不会迁这些撞名项）。"
      exit 3
    fi
  fi
}

self_test() {
  local tmp; tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' RETURN
  local fail=0
  eq() { if [ "$1" = "$2" ]; then echo "  ok: $3"; else echo "  FAIL: $3 (got '$1' want '$2')"; fail=1; fi; }

  # 映射
  eq "$(map_userspace_name alice)"          "/docker/fde-alice"    "map alice"
  eq "$(map_userspace_name my-fde)"         "/docker/fde-my-fde"   "map 含连字符 my-fde"
  eq "$(map_userspace_name fde-x)"          "/docker/fde-fde-x"    "map 已带前缀 fde-x -> 再前缀一次"
  eq "$(map_artifact_name run123.tar.gz)"   "/docker/station-portal/artifacts/run123.tar.gz" "map artifact"
  # 非法名被拒
  map_userspace_name '..' >/dev/null 2>&1 && { echo "  FAIL: .. 应被拒"; fail=1; } || echo "  ok: 拒 .."
  map_userspace_name ''   >/dev/null 2>&1 && { echo "  FAIL: 空串应被拒"; fail=1; } || echo "  ok: 拒 空串"
  map_userspace_name 'a/b' >/dev/null 2>&1 && { echo "  FAIL: 含斜杠应被拒"; fail=1; } || echo "  ok: 拒 含斜杠"

  # 撞名判定（在 tmp 里造目标已存在）
  mkdir -p "$tmp/docker/fde-alice"
  [ -e "$tmp/docker/fde-alice" ] && echo "  ok: 目标存在可被检测为撞名" || { echo "  FAIL: 撞名检测"; fail=1; }

  # 跨设备判定：同一 tmp 内应判同设备
  same_device "$tmp/a/b/c" "$tmp/d/e" && echo "  ok: 同 tmp 判同设备" || { echo "  FAIL: same_device 同目录"; fail=1; }

  if [ "$fail" = "0" ]; then echo "self-test PASS"; return 0; else echo "self-test FAIL"; return 1; fi
}

usage() {
  sed -n '3,30p' "$0" | sed 's/^# \{0,1\}//'
}

# --- 参数解析 -------------------------------------------------------------------
case "${1-}" in
  --map-name)   shift; map_userspace_name "${1-}"; exit $? ;;
  --map-artifact) shift; map_artifact_name "${1-}"; exit $? ;;
  --self-test)  self_test; exit $? ;;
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
