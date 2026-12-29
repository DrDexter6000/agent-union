#!/usr/bin/env bash
# install.sh — Agent Union（WAO）一条命令安装（Linux/macOS 薄壳安装器，与 install.ps1 同定位）
#
# 定位（Owner 硬约束，与 install.ps1 相同）：本脚本是 AGENT_ONBOARDING.md §4a 手动步骤的
# 机械执行薄壳，不发明第二套流程：
#   - 默认不改 PATH，不写任何 shell rc 文件
#   - 不提权，绝不自动安装 Node 或 git（前置检查只检测、只给指引）
#   - 不执行 npm link（保持文档"可选、每机一次"定位，仅在结尾提示）
#   - 不写仓外文件（例外都属卸载语义本身：--uninstall 的备份目录在 <dest> 同级，
#     属用户显式安装区；--uninstall 先跑 skill unlink --all --apply，删除用户主目录
#     下指向本检出的技能链接——只删链接本身，目标检出由后续删仓步骤处理）
#
# 用法：
#   bash install.sh                                          # 默认装到 $HOME/wao
#   bash install.sh --dest <DIR> --ref <REF>
#   bash install.sh --dry-run                                # 预检照跑，落盘动作只打印
#   bash install.sh --uninstall                              # 备份 runs/ .wao/ agents.json 后删仓
#   bash install.sh --uninstall --purge                      # 跳过备份直接删（危险）
#
# 安全：全程不打印任何环境变量值或凭据（只打印解析出的可执行文件路径与版本）。

set -euo pipefail

WAO_REPO_URL="https://github.com/DrDexter6000/agent-union.git"
WAO_DOC_ONBOARDING="AGENT_ONBOARDING.md"

# ── 输出/失败小工具 ───────────────────────────────────────────────────────────
step() { printf '\n==> %s\n' "$*"; }
info() { printf '    %s\n' "$*"; }
warn() { printf '[warn] %s\n' "$*" >&2; }
# 致命失败：[fail] 前缀 + 多行文案（第一行之后按原文缩进），exit 1。
die() { printf '[fail] install.sh: %s\n' "$*" >&2; exit 1; }

usage() {
    cat <<'EOF'
install.sh — Agent Union（WAO）一条命令安装（Linux/macOS 薄壳安装器，与 install.ps1 同定位）

用法:
  bash install.sh [--dest <目录>] [--ref <ref>] [--dry-run]
  bash install.sh --uninstall [--purge]
  bash install.sh --help

参数:
  --dest <目录>   安装/卸载目标（默认 $HOME/wao；拒绝 / 与 $HOME）
  --ref <ref>     首次 clone 的检出对象；省略时经 git ls-remote 取远端最新 stable
                  tag（形如 vX.Y.Z），无则回退 main。只在目标目录不存在（首次
                  clone）时生效；已存在的干净检出只做 git pull --ff-only，从不
                  checkout 到 --ref
  --dry-run       预检照跑（只读）；clone/pull/npm ci/迁移/卸载/删除只打印
                  [dry-run] 不落盘。此模式下不联网：显式 --ref 照用，否则回退 main
  --uninstall     备份 runs/ .wao/ config/agents.json 到同级目录后删仓
  --purge         仅配合 --uninstall：跳过备份直接删（危险）；单独传入报错退出

安全边界（Owner 硬约束）:
  - 不改 PATH、不写任何 shell rc 文件；
  - 不提权，绝不自动安装 Node 或 git（前置检查只检测、只给指引）;
  - 不执行 npm link（结尾仅提示可选命令；npm link 会同时暴露全局 au 与 wao）;
  - --uninstall 删仓前先在目标仓运行 skill unlink --all --apply，失败即中止绝不删仓;
  - 已有目录升级时只认本仓 origin（新旧仓名都认），拒绝脏工作树，不给未知仓库强行 pull;
  - 全程不打印任何环境变量值或凭据。
EOF
}

# ── 参数解析（未知参数一律报错退出 1）────────────────────────────────────────
DEST=""
REF=""
DRY_RUN=0
UNINSTALL=0
PURGE=0

while [ $# -gt 0 ]; do
    case "$1" in
        --dest)
            [ $# -ge 2 ] || die "--dest 需要一个目录值（用法见 --help）。"
            DEST="$2"
            shift 2
            ;;
        --ref)
            [ $# -ge 2 ] || die "--ref 需要一个 ref 值（用法见 --help）。"
            REF="$2"
            shift 2
            ;;
        --dry-run)
            DRY_RUN=1
            shift
            ;;
        --uninstall)
            UNINSTALL=1
            shift
            ;;
        --purge)
            PURGE=1
            shift
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            die "未知参数：${1}（用法见 --help）。"
            ;;
    esac
done

if [ "$PURGE" -eq 1 ] && [ "$UNINSTALL" -ne 1 ]; then
    die "--purge 仅在与 --uninstall 配合时有效。"
fi

# ── 目标目录定版（安装与卸载共用同一套护栏）──────────────────────────────────
if [ -z "${HOME:-}" ]; then
    die "未设置 HOME，无法确定默认安装目录（用 --dest 显式指定）。"
fi
DEST="${DEST:-$HOME/wao}"
# 去尾部斜杠（保留根 "/" 本身），便于与 "/"、$HOME 精确比较。
while [ "${#DEST}" -gt 1 ] && [ "$DEST" != "${DEST%/}" ]; do
    DEST="${DEST%/}"
done
if [ -z "$DEST" ]; then
    die "--dest 不能为空。"
fi
if [ "$DEST" = "/" ]; then
    die "拒绝把 / 作为安装/卸载目标（--dest）。"
fi
HOME_TRIMMED="$HOME"
while [ "${#HOME_TRIMMED}" -gt 1 ] && [ "$HOME_TRIMMED" != "${HOME_TRIMMED%/}" ]; do
    HOME_TRIMMED="${HOME_TRIMMED%/}"
done
if [ "$DEST" = "$HOME_TRIMMED" ]; then
    die "拒绝把用户主目录（\$HOME）作为安装/卸载目标（--dest）。"
fi

# ── 前置检查（只检测不安装；失败 = 发生了什么 / 手动怎么做 / 文档小节）────────

require_git() {
    if command -v git >/dev/null 2>&1; then
        info "git 已就绪：$(command -v git)"
        return 0
    fi
    die "未在 PATH 上找到 git（WAO 以 git clone 分发，worktree 隔离/交付封装都依赖 git）。
       怎么做：用发行版包管理器安装（Debian/Ubuntu: apt install git；RHEL: dnf install git；
               macOS: xcode-select --install 或 brew install git），装完后新开终端重跑本脚本。
               本脚本不自动安装 git。
       文档：$WAO_DOC_ONBOARDING §3（前置条件）/ §4a（安装）。"
}

# 受支持区间判定 —— 与 src/nodeVersionGuard.js / scripts/wao-node.cjs 完全一致
# （Node 22 全部小版本，或 Node 24 >= 24.23.0）。本脚本在 clone 之前就要判（拿不到
# 那份代码），故这是必须与守卫同步的第二份实现（同 install.ps1 的
# Test-WaoSupportedNodeVersion）——改区间时守卫、package.json engines 与本函数一起改。
# "$1" 形如 v22.13.1 / 22.13.1（解析失败一律拒绝）。
node_version_supported() {
    printf '%s' "$1" | grep -Eq '^v?[0-9]+\.[0-9]+\.[0-9]+' || return 1
    local rest="${1#v}"
    rest="${rest%%[!0-9.]*}"
    local major="${rest%%.*}"
    local minor="${rest#*.}"
    minor="${minor%%.*}"
    if [ "$major" -eq 22 ]; then
        return 0
    fi
    if [ "$major" -eq 24 ] && [ "$minor" -ge 23 ]; then
        return 0
    fi
    return 1
}

probe_node_version() {
    "$1" --version 2>/dev/null | head -n 1 || true
}

# 探测顺序（Linux/macOS 无约定目录，与 scripts/wao-node.cjs 在无 LOCALAPPDATA 时同构）：
#   1. env WAO_NODE（文件存在且版本在支持区间才命中；存在但不合格 = 显式报错不回退）
#   2. PATH 上 node 的版本落在支持区间
require_node() {
    local ver=""
    if [ -n "${WAO_NODE:-}" ]; then
        if [ -e "$WAO_NODE" ]; then
            ver="$(probe_node_version "$WAO_NODE")"
            if node_version_supported "$ver"; then
                NODE_EXE="$WAO_NODE"
                NODE_SOURCE="env WAO_NODE"
                info "Node $ver @ ${NODE_EXE}（${NODE_SOURCE} 命中）"
                return 0
            fi
            die "env WAO_NODE 指向的 node 不可用（版本不在支持区间或无法探测）。
       $WAO_NODE → ${ver:-（无法探测版本）}
       支持区间：Node 22 任意小版本，或 Node 24 >= 24.23.0（与 src/nodeVersionGuard.js 同一区间）。
       怎么做：nvm install 22 && nvm use 22 后把 WAO_NODE 改指向它，或清掉 WAO_NODE 改用 PATH。
               显式覆盖不静默回退——与 scripts/wao-node.cjs 一致。
       文档：$WAO_DOC_ONBOARDING §3（前置条件）/ §4a（安装）。"
        fi
        # WAO_NODE 已设置但文件不存在：与 shim 一致——如实说明后只看 PATH。
        info "env WAO_NODE 已设置但文件不存在——只看 PATH。"
    fi
    if command -v node >/dev/null 2>&1; then
        ver="$(probe_node_version "$(command -v node)")"
        if node_version_supported "$ver"; then
            NODE_EXE="$(command -v node)"
            NODE_SOURCE="PATH"
            info "Node $ver @ ${NODE_EXE}（PATH 命中；可用 env WAO_NODE 固定该路径）"
            return 0
        fi
        die "PATH 上的 node 是 ${ver:-（无法探测版本）} @ $(command -v node)——不在支持区间，被拒绝。
       支持区间：Node 22 任意小版本，或 Node 24 >= 24.23.0（与 src/nodeVersionGuard.js 同一区间）。
       怎么做：nvm install 22 && nvm use 22（推荐，装完新开终端重跑本脚本）；
               或安装 Node 24 的 24.23.0 及以上；或设 WAO_NODE=/path/to/node22 指向受支持的 node。
               本脚本不自动安装 Node。v23、v24 < 24.23.0、v25 及以后都不被支持。
       文档：$WAO_DOC_ONBOARDING §3（前置条件）/ §4a（安装）。"
    fi
    die "未找到可用的 Node（WAO 支持 Node 22 或 Node 24 >= 24.23.0，见 package.json 的 engines.node）。
       怎么做：nvm install 22 && nvm use 22（推荐，装完新开终端重跑本脚本）；
               或安装 Node 24 的 24.23.0 及以上；或设 WAO_NODE=/path/to/node22 指向受支持的 node。
               本脚本不自动安装 Node。
       文档：$WAO_DOC_ONBOARDING §3（前置条件）/ §4a（安装）。"
}

# ── --ref 解析（默认最新 stable tag，无 tag 回退 main 并明示）────────────────
RESOLVED_REF=""

resolve_ref() {
    if [ -n "$REF" ]; then
        info "--ref ${REF}（命令行指定）"
        RESOLVED_REF="$REF"
        return 0
    fi
    if [ "$DRY_RUN" -eq 1 ]; then
        info "[dry-run] 跳过: git ls-remote（默认 --ref 解析需要网络）→ 回退 main"
        RESOLVED_REF="main"
        return 0
    fi
    info "未指定 --ref：解析远端最新 stable tag（git ls-remote）..."
    local tags top
    tags="$(git ls-remote --tags "$WAO_REPO_URL" 2>/dev/null || true)"
    if [ -z "$tags" ]; then
        warn "无法访问远端（git ls-remote 失败）——回退 main。"
        RESOLVED_REF="main"
        return 0
    fi
    # stable tag 形如 vX.Y.Z（与 install.ps1 的 Resolve-WaoRef 同一正则与排序口径）。
    # 排序用前置检查确认过的 "$NODE_EXE" 做数值比较，不用外部 sort 的版本排序扩展
    # （macOS 自带 BSD sort 没有 GNU 的 -V，会报错并在这里被 || true 静默回退成 main）。
    top="$("$NODE_EXE" -e '
const fs = require("node:fs");
const out = [];
for (const line of fs.readFileSync(0, "utf8").split("\n")) {
    const ref = /\trefs\/tags\/([^\t^]+)$/.exec(line.trim());
    if (!ref) continue;
    const v = /^v?(\d+)\.(\d+)(?:\.(\d+)){0,2}$/.exec(ref[1]);
    if (!v) continue;
    out.push({ tag: ref[1], key: [Number(v[1]), Number(v[2]), Number(v[3] || 0)] });
}
out.sort((a, b) => a.key[0] - b.key[0] || a.key[1] - b.key[1] || a.key[2] - b.key[2]);
if (out.length) process.stdout.write(out[out.length - 1].tag);
' <<<"$tags" 2>/dev/null || true)"
    if [ -n "$top" ]; then
        info "最新 stable tag：${top}（仓库无 stable tag 时会回退 main）"
        RESOLVED_REF="$top"
        return 0
    fi
    warn "远端没有 stable tag（形如 vX.Y.Z）——回退 main。"
    RESOLVED_REF="main"
}

# ── 已有目录分流 + 全量 clone ────────────────────────────────────────────────

# origin 归一化后必须指向本仓：https / ssh / git@ 形态与可选 .git 后缀都认；
# 认 DrDexter6000/agent-union、改名前旧名 DrDexter6000/windows-agent-orchestrator
# 及历史仓名 DrDexter6000/windows-agent-orchestrator-poc（GitHub 自动跳转，算同一仓库；
# 比较前先去空白/去 .git 后缀并整体小写化）。
origin_is_wao() {
    local u="${1:-}"
    u="$(printf '%s' "$u" | tr -d '[:space:]')"
    u="${u%/}"
    u="${u%.git}"
    u="$(printf '%s' "$u" | tr '[:upper:]' '[:lower:]')"
    case "$u" in
        *drdexter6000/agent-union | *drdexter6000/windows-agent-orchestrator | *drdexter6000/windows-agent-orchestrator-poc)
            return 0
            ;;
        *)
            return 1
            ;;
    esac
}

# 已存在的 $DEST 分流：absent / clean / dirty / not-git / corrupt / remote-mismatch。
classify_dest() {
    DEST_STATE="absent"
    if [ ! -e "$DEST" ]; then
        return 0
    fi
    if [ ! -d "$DEST" ] || [ ! -e "$DEST/.git" ]; then
        DEST_STATE="not-git"
        return 0
    fi
    # .git 存在但损坏（半程 clone 等）：git 元命令直接失败
    if ! git -C "$DEST" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
        DEST_STATE="corrupt"
        return 0
    fi
    local url status
    url="$(git -C "$DEST" remote get-url origin 2>/dev/null | head -n 1 || true)"
    if ! origin_is_wao "$url"; then
        DEST_STATE="remote-mismatch"
        return 0
    fi
    status="$(git -C "$DEST" --no-optional-locks status --porcelain 2>/dev/null || true)"
    if [ -n "$status" ]; then
        DEST_STATE="dirty"
        return 0
    fi
    DEST_STATE="clean"
}

# --dry-run 只打印不执行（预检照跑）。
run_or_dryrun() {
    local desc="$1"
    shift
    if [ "$DRY_RUN" -eq 1 ]; then
        info "[dry-run] 跳过: $desc"
        return 0
    fi
    "$@"
}

clone_or_update() {
    local branch
    case "$DEST_STATE" in
        absent)
            # 全新 clone：完整 clone（不用 --depth 1）；--ref 只在这里生效。
            step "git clone（--branch ${RESOLVED_REF}，全量 clone）"
            if ! run_or_dryrun "git clone --branch $RESOLVED_REF $WAO_REPO_URL -> $DEST" \
                git clone --branch "$RESOLVED_REF" "$WAO_REPO_URL" "$DEST"; then
                die "git clone 失败。
       怎么做：确认网络与代理后重跑本脚本；目标目录被占用就换一个 --dest。
       文档：$WAO_DOC_ONBOARDING §4a。"
            fi
            ;;
        clean)
            step "$DEST 已是本仓的干净 clone —— git pull --ff-only 后继续"
            info "提示：升级前建议先收尾本检出下仍在运行的 WAO 进程（MCP 服务 / runner）。"
            # tag 检出是 detached HEAD，pull 会失败：机械跳过（处于 tag 快照，无 ff 可拉）。
            branch="$(git -C "$DEST" rev-parse --abbrev-ref HEAD 2>/dev/null | head -n 1 || true)"
            if [ "$branch" = "HEAD" ]; then
                info "当前是 detached HEAD（tag 检出）——跳过 pull。"
                return 0
            fi
            if ! run_or_dryrun "git -C $DEST pull --ff-only" \
                git -C "$DEST" pull --ff-only; then
                die "git pull --ff-only 失败。
       怎么做：进目录手工处理分叉（git status 后自行决定），再重跑本脚本。
       文档：$WAO_DOC_ONBOARDING §4a。"
            fi
            ;;
        dirty)
            die "$DEST 存在未提交改动（dirty）。
       怎么做：进目录自行处理（commit / stash / discard）后重跑本脚本，或换一个 --dest。
       文档：$WAO_DOC_ONBOARDING §4a。"
            ;;
        not-git)
            die "$DEST 已存在且不是 git 仓库（非 WAO 安装目录）。
       怎么做：换一个 --dest，或确认该目录可删后手动删除再重跑。
       文档：$WAO_DOC_ONBOARDING §4a。"
            ;;
        corrupt)
            die "$DEST 的 .git 已损坏（可能是中断的半程 clone）。
       怎么做：关闭占用该目录的程序后删除它再重跑本脚本。
       文档：$WAO_DOC_ONBOARDING §4a。"
            ;;
        remote-mismatch)
            die "$DEST 是 git 仓库但 origin 不指向本仓（${WAO_REPO_URL}，新旧仓名都不匹配）。
       怎么做：确认目录内容；如非本仓请换一个 --dest。
       文档：$WAO_DOC_ONBOARDING §4a。"
            ;;
        *)
            die "classify_dest 返回未知状态：$DEST_STATE"
            ;;
    esac
}

# ── 升级迁移（registry-lane-overrides）：先预览、幂等，不阻塞安装 ────────────
run_upgrade_migration() {
    if [ "$DRY_RUN" -eq 1 ]; then
        info "[dry-run] 跳过: 升级迁移（预览 + --apply）"
        return 0
    fi
    if [ ! -f "$DEST/scripts/migration/registry-lane-overrides.mjs" ]; then
        info "本检出没有迁移脚本（旧版本）——跳过升级迁移。"
        return 0
    fi
    local rc=0 out
    step "升级迁移：config/agents.json 预览（零写入）"
    # 要不要迁移由迁移脚本自己判断（它按 config/default.json 解析默认注册表路径）
    # ——安装器不再只看 config/agents.json 在不在。
    out="$(cd "$DEST" && "$NODE_EXE" scripts/wao-node.cjs scripts/migration/registry-lane-overrides.mjs 2>&1)" || rc=$?
    printf '%s\n' "$out"
    if [ "$rc" -ne 0 ]; then
        warn "迁移预览被拒——config/agents.json 未改动。"
        info "改好后重跑 install.sh。"
        return 0
    fi
    if printf '%s' "$out" | grep -q '"verdict"[[:space:]]*:[[:space:]]*"no-registry"'; then
        info "默认注册表不存在——无需迁移（新装）。"
        return 0
    fi
    if printf '%s' "$out" | grep -q '"verdict"[[:space:]]*:[[:space:]]*"already-migrated"'; then
        info "已经是新格式（含两块）——无需迁移。"
        return 0
    fi
    step "升级迁移：--apply（锁 / 备份 / 复核 / 原子替换）"
    rc=0
    out="$(cd "$DEST" && "$NODE_EXE" scripts/wao-node.cjs scripts/migration/registry-lane-overrides.mjs --apply 2>&1)" || rc=$?
    printf '%s\n' "$out"
    if [ "$rc" -ne 0 ]; then
        warn "迁移未完成（exit ${rc}）——原文件未动（已生成的备份路径见上方输出）。"
        info "处理后重跑 install.sh。"
        return 0
    fi
    info "迁移完成。"
}

# ── npm 解析 ──────────────────────────────────────────────────────────────────
NPM_EXE=""

# 卸载路径的 npm 解析（不走安装前置检查）：优先 WAO_NODE 同目录的 npm，退回
# PATH 上的 npm；都没有则失败（调用方决定报错中止还是容忍跳过）。
find_npm() {
    if [ -n "${WAO_NODE:-}" ] && [ -e "$WAO_NODE" ]; then
        local sibling
        sibling="$(dirname "$WAO_NODE")/npm"
        if [ -e "$sibling" ]; then
            printf '%s' "$sibling"
            return 0
        fi
    fi
    command -v npm
}

resolve_npm() {
    if [ "$NODE_SOURCE" = "env WAO_NODE" ]; then
        # nodejs.org 发行布局：npm 与 node 同目录。
        NPM_EXE="$(dirname "$NODE_EXE")/npm"
        if [ ! -e "$NPM_EXE" ]; then
            die "未找到与 $NODE_EXE 配套的 npm（应在同目录）。
       怎么做：确认该 Node 是完整的 nodejs.org 发行（node 与 npm 同目录），
               或改用 PATH 上的受支持 Node。
       文档：$WAO_DOC_ONBOARDING §4a。"
        fi
        return 0
    fi
    if ! command -v npm >/dev/null 2>&1; then
        die "PATH 上的 node 缺少配套 npm。
       怎么做：重装受支持的 Node（官网安装器同目录布局）：
               https://nodejs.org/dist/latest-v22.x/ 或 https://nodejs.org/dist/latest-v24.x/
       文档：$WAO_DOC_ONBOARDING §4a。"
    fi
    NPM_EXE="$(command -v npm)"
}

run_in_dest() {
    local desc="$1"
    shift
    if [ "$DRY_RUN" -eq 1 ]; then
        info "[dry-run] 跳过: $desc"
        return 0
    fi
    ( cd "$DEST" && "$@" )
}

run_npm_ci() {
    # npm ci 前先打印预期管理（不用 --no-audit，让告警原样呈现）。
    info "npm ci 尾部可能出现 N vulnerabilities 告警（MCP SDK 传递依赖，WAO stdio 运行无暴露面）——预期内，不阻塞。"
    if ! run_in_dest "npm ci （目录 ${DEST}）" "$NPM_EXE" ci; then
        die "npm ci 失败。
       怎么做：删除 $DEST 下的 node_modules 后重跑；网络问题可先检查代理。
       文档：$WAO_DOC_ONBOARDING §4a。"
    fi
}

# ── 安装后自检（doctor 只打印输出，不以退出码判定成败）───────────────────────
run_doctor_advisory() {
    if [ "$DRY_RUN" -eq 1 ]; then
        info "[dry-run] 跳过: wao doctor（advisory 自检）"
        return 0
    fi
    step "安装自检：wao doctor（advisory——只打印输出，FAIL 项不阻塞安装）"
    # 目标项目用 WAO 仓自身（AGENT_ONBOARDING §4d：新机器无其它项目时可临时用本仓）。
    if ! run_in_dest "wao doctor （目录 ${DEST}）" "$NPM_EXE" run cli --silent -- wao doctor --cwd "$DEST"; then
        warn "wao doctor 未运行成功（不影响安装结果）。"
    fi
}

# ── 下一步文案（逐字引用 AGENT_ONBOARDING.md §4b/§4c/§4d 的命令）──────────────
print_next_steps() {
    printf '\n'
    printf '安装完成。下一步（命令逐字来自 AGENT_ONBOARDING.md §4b/§4c/§4d）：\n'
    printf '  cd %s\n' "$DEST"
    printf '  npm run cli -- skill link --host <host>                              # §4b（装 WAO skill：先预览，再 --apply）\n'
    printf '  npm run cli -- wao onboarding --agent <车道 id> --apply               # 生成/更新 config/agents.json（新格式）\n'
    printf '  npm run cli -- registry list --registry config/agents.json           # §4d\n'
    printf '  npm run cli -- registry validate --registry config/agents.json      # §4d\n'
    printf '  npm run cli -- wao doctor --cwd <目标项目>                            # §4d\n'
    printf '\n'
    printf '可选：cd %s && npm link（每台机器一次，同时暴露全局 au 与 wao 命令）——本脚本不执行它，见 AGENT_ONBOARDING.md §4a。\n' "$DEST"
    printf '首次使用前必读：SKILL.md 与 %s §6（安全边界）。\n' "$WAO_DOC_ONBOARDING"
}

# ── 安装主流程 ────────────────────────────────────────────────────────────────
install_flow() {
    step "前置检查（只检测不安装；WAO -> ${DEST}）"
    require_git
    require_node
    resolve_ref
    classify_dest
    clone_or_update

    # 此处【无任何 PATH / shell rc 修改步骤】，也【不执行 npm link】——保持文档
    # "可选、每机一次"定位（见结尾提示）。

    run_upgrade_migration
    resolve_npm
    run_npm_ci
    run_doctor_advisory
    print_next_steps
}

# ── --uninstall（默认备份后删；--purge 跳过备份）─────────────────────────────
backup_then_delete() {
    # 数据目录备份（transcript 是事实来源，默认绝不删除）：runs/ runs-archive/ .wao/ config/agents.json
    # 移动到 <dest>-backup-<时间戳>/（同级，用户显式安装区内）。--purge 跳过。
    # 用 item_count 计数而非直接展开空数组，兼容 macOS 自带 Bash 3.2 的 set -u。
    local items=()
    local item_count=0
    if [ -e "$DEST/runs" ]; then
        items+=("$DEST/runs")
        item_count=$((item_count + 1))
    fi
    if [ -e "$DEST/runs-archive" ]; then
        items+=("$DEST/runs-archive")
        item_count=$((item_count + 1))
    fi
    if [ -e "$DEST/.wao" ]; then
        items+=("$DEST/.wao")
        item_count=$((item_count + 1))
    fi
    if [ -e "$DEST/config/agents.json" ]; then
        items+=("$DEST/config/agents.json")
        item_count=$((item_count + 1))
    fi
    if [ "$PURGE" -eq 1 ]; then
        warn "--purge：跳过备份，直接删除（runs/.wao/agents.json 将不可恢复）。"
    elif [ "$item_count" -gt 0 ]; then
        local stamp backup it
        stamp="$(date +%Y%m%d%H%M%S)"
        backup="$DEST-backup-$stamp"
        step "备份数据目录 -> $backup"
        if [ "$DRY_RUN" -eq 1 ]; then
            info "[dry-run] 跳过: 备份 ${items[*]}"
        else
            mkdir -p "$backup" || die "备份失败，已中止（$DEST 未被删除，数据未动）。"
            for it in "${items[@]}"; do
                mv -- "$it" "$backup/" || die "备份失败，已中止（$DEST 未被删除，数据未动）。"
            done
            info "已移动（transcript 是事实来源，默认绝不删除）：${items[*]}"
        fi
    else
        info "无 runs/.wao/config/agents.json 需备份。"
    fi

    step "删除仓库目录 $DEST"
    if [ "$DRY_RUN" -eq 1 ]; then
        info "[dry-run] 跳过: rm -rf $DEST"
    else
        rm -rf -- "$DEST" || die "删除失败（备份已保留）。"
    fi
}

uninstall_flow() {
    # 安全护栏（拒绝 / 与 $HOME）已在参数解析后统一执行。
    if [ ! -e "$DEST" ]; then
        warn "$DEST 不存在——无需卸载。"
        return 0
    fi
    local rc=0 out NPM_UNLINKED="" NPM_UNG=""
    # 删仓之前先跑 skill unlink --all --apply——只删目标恰为这份检出的技能链接，别处
    # （指向其它检出）的链接不动。它失败就停止卸载、不删仓（已摘掉的链接不恢复）：
    # 链接还指向一个即将被删除的目录，留下就是断链。
    if [ -f "$DEST/package.json" ]; then
        step "skill unlink --all --apply（只摘目标=本检出的技能链接）"
        if [ "$DRY_RUN" -eq 1 ]; then
            info "[dry-run] 跳过: skill unlink --all --apply （目录 ${DEST}）"
        else
            if ! NPM_UNLINKED="$(find_npm)"; then
                die "PATH 与 WAO_NODE 同目录都没有 npm，无法运行 skill unlink --all ——已中止卸载（未删除任何文件）。
       怎么做：装好受支持的 Node/npm（或用 env WAO_NODE 指向它）后重跑本脚本。"
            fi
            out="$(cd "$DEST" && "$NPM_UNLINKED" run cli --silent -- skill unlink --all --apply 2>&1)" || rc=$?
            printf '%s\n' "$out"
            if [ "$rc" -ne 0 ]; then
                die "skill unlink --all 失败（exit ${rc}）——已中止卸载（仓库未删除；已摘掉的技能链接不会恢复）。
       原因：有技能链接没能安全摘除，先删仓会留下断链；按上方输出人工处理后重跑。"
            fi
        fi
        # npm unlink -g（失败容忍：从未 link 过会失败——预期内，警告后继续）。
        step "npm unlink -g（未 link 过会失败——预期内，继续）"
        if [ "$DRY_RUN" -eq 1 ]; then
            info "[dry-run] 跳过: npm unlink -g （目录 ${DEST}）"
        elif NPM_UNG="$(find_npm)"; then
            ( cd "$DEST" && "$NPM_UNG" unlink -g ) || warn "npm unlink -g 失败（容忍，继续）。"
        else
            warn "PATH 与 WAO_NODE 同目录都没有 npm——跳过 npm unlink -g（容忍，继续）。"
        fi
    else
        # 检出不完整就跑不了 skill unlink，也就无法证明没有指向它的链接：中止，不删仓。
        if [ "$DRY_RUN" -eq 1 ]; then
            info "[dry-run] $DEST 缺 package.json：实际卸载会在这里中止（跑不了 skill unlink --all）"
        else
            die "$DEST 缺 package.json，跑不了 skill unlink --all 来摘技能链接——已中止卸载（仓库未删除）。
       怎么做：手工摘掉指向 $DEST 的技能链接后，再自行删除该目录。"
        fi
    fi
    backup_then_delete
    printf '卸载完成。\n'
}

# ── 入口 ──────────────────────────────────────────────────────────────────────
if [ "$UNINSTALL" -eq 1 ]; then
    uninstall_flow
else
    install_flow
fi
