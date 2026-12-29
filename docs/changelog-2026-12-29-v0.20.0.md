# Changelog 2026-12-29 — v0.20.0 发版快照（v0.19.0 → v0.20.0）

> 本文件是发版时点的冻结快照，不是现行契约源；版本号规则见 `docs/milestone-discipline.md` §9，现行契约见各文档的家（`docs/ssot.md`）。

## 主题分组（按用户可感知的能力）

### 统一入口 `au` 与更顺手的首次安装

- 新增 `au` 全局命令别名，与 `wao` 指向同一个 CLI 入口（`npm link` 同时安装两个；`wao` 保持兼容，遇到系统已有其他 `au` 时可继续用 `wao`）。`au doctor` 增加全局 shim 归属探测，只校验指向本检出的入口，不执行外部同名程序。
- 新增 Linux / macOS 薄壳安装与卸载脚本 `install.sh`（与 Windows `install.ps1` 同一零静默副作用边界：不提权、不写 shell rc、不改 PATH、不自动 `npm link`，卸载前先摘技能链接并默认备份 `runs/`、`runs-archive/`、`.wao/` 与 `config/agents.json`）。`install.ps1` 同步把 `runs-archive/` 纳入默认卸载备份。
- Node 版本不匹配时，版本守卫与启动器输出可直接执行的英文 `nvm` / `WAO_NODE` 指引。
- 双语 README 首页前置 5 步快速开始、三行信任/权限/卸载说明、同类方案对比与不适用场景、厂商订阅条款 FAQ，并新增安装与上游 harness 兼容问题反馈表单（`.github/ISSUE_TEMPLATE/`）。
- 全子命令拦截 `--help` / `-h` 且不产生写入或副作用（`--` 之后参数原样透传给宿主命令）。

### Owner 看板：局域网访问、手机扫码与实时动作

- `au dashboard` 默认同时打开本机免密访问（`http://127.0.0.1:<port>/v2/`）与局域网只读访问（监听 `0.0.0.0`，通过终端口令或 10 分钟一次性票据二维码经 `POST /api/auth` 解锁）；公共或不可信网络可传 `--local-only` 退回仅本机，多网卡可用 `--lan-host <IP>` 选定展示与扫码地址。
- 看板顶栏新增「连接」弹窗：同时展示本机地址、局域网免密快链（一键复制）、带内网/外网/虚拟分类标签的网卡切换下拉、备用口令与刷新二维码；900–1200px 视口下详情栏保留 360px 最小宽度。
- 看板卡片、详情侧栏、CLI `status` 与 `runs wait` 新增基于持久化事件的实时动作投影（`liveAction`），直观看到 worker 当下在思考、调工具还是跑命令。

### 原子交付落地、隔离加固与清退改进

- 新增显式落地命令 `au runs delivery land <runId>`：以 Git plumbing 在结果树无副作用预演，冲突、空改动、脏树或续修父子序不符时拒绝且目标分支零残留；默认只暂存，传 `-m` 或 `--message-file` 提交并自动追加 `WAO-Adopted-From` / `WAO-Original-Delivery` trailer，已落地幂等返回 `already_landed`。
- 统一交付临时区（scratch）生命周期并加固写入隔离边界：含 `..` 路径做词法与逐段展开物理双检；写后目标 `ENOENT` 的放行严格区分有/无 `toolCallId`；验证失败输出截断时，前置保留最多 8 KiB 的 TAP 失败摘要。
- `worktree reclaim` 计划阶段即分类目录链接，执行时复核并安全摘除符合条件的 Git 忽略未受控目录链接（不删目标目录），全部动作被跳过时以退出码 1 提示，并有界化读取缓存与流式计算 bundle SHA-256。

### 会审成本透明、路线门控与 Harness 适配

- 会审加码席（`escalate`）在非富余状态下强制要求写明 `--why`（MCP `why`），并在 `au lanes` 与详情中把高耗加码席与常规席分列展示（标出相对额度倍率），防止无感动用高成本席位。
- ZCode 后端（GLM 车道）改为轮内增量上报 assistant 文本与思考片段，主控与看板无需等到整轮结束就能看到进展。
- 刷新本机验证基线至 `Codex CLI 0.180.0`、`Kimi Code 2.11.1`、`Antigravity CLI 1.6.4`、`ZCode 4.2.1`。
- Windows PowerShell 辅助脚本统一补齐系统模块前缀，并支持发现非默认 npm 全局目录下的 Codex 安装；GitHub 发版检查在干净环境跑通 Windows、Linux、macOS 三平台全量测试，不再仅依赖本机 Windows。

### 1.0 契约范围

- 在 `docs/milestone-discipline.md` §9 明确 `1.0.0` 起的稳定契约面范围（MCP 工具与资源、核心 CLI 与 JSON 字段、用户配置与 `.wao/` 布局、transcript 外框、`DeliveryRef v1`）以及非承诺面与三平台干净环境首过门槛。

## 升级须知

- **行为变化（MINOR）**：
  - `au consult run` / `run_consult` 选用非富余的加码席（`escalate`）时，未传 `--why` / `why` 现在会被路线门控拒绝；补写一句理由或改用常规候选席即可。
  - `au dashboard` 默认同时开启局域网访问（带口令锁与一次性扫码票据）；仅需本机访问或在公共网络下请改用 `au dashboard --local-only`（切换监听模式需先 `au dashboard restart`）。
- **要动手**：升级后重启所有 MCP 宿主与看板（`au dashboard restart`）；需要全局 `au` 命令的老环境在安装目录重跑一次 `npm link`。

## 本次发版自带的变化

- 版本号 `0.19.0` → `0.20.0`；刷新双语 README 徽章、预置车道已验证版本列与「What's new in v0.20.0」；新增本快照与 `docs/releases.md` 索引行；同步 `docs/surface/cli.md` 与 `docs/surface/transcript-events.md`。
