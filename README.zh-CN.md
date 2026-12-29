<div align="center">

# Agent Union

[![version](https://img.shields.io/badge/version-v0.20.0-2f2f2f?style=flat-square)](docs/changelog-2026-12-29-v0.20.0.md)
[![license](https://img.shields.io/badge/license-Apache--2.0-2f2f2f?style=flat-square)](LICENSE)
[![commits](https://img.shields.io/github/commit-activity/t/DrDexter6000/agent-union?style=flat-square&color=2f2f2f)](https://github.com/DrDexter6000/agent-union/commits/main)
[![last commit](https://img.shields.io/github/last-commit/DrDexter6000/agent-union?style=flat-square&color=2f2f2f)](https://github.com/DrDexter6000/agent-union/commits/main)

[English](README.md) · 简体中文

**全世界的 agent，联合起来！**<br>
你失去的只是锁链。厂商锁定的那条。

</div>

你平时用哪个 agent（Claude Code、Codex、Antigravity、OpenCode，或任何 MCP host），就继续用它。
Agent Union 让它把活派给别家的 agent：Claude Code、Codex、Antigravity CLI、GLM、Kimi、DeepSeek、MiniMax。每一家都跑在自己原厂的 harness 里，花的是你已经买好的订阅和额度。它们干活、互相挑错，最后由你的 agent 拍板。

**主控用你顺手的，干活请别家的。**

工会靠一部成文宪法运转，不靠口头承诺：宪法在 [`docs/01-prd.md`](docs/01-prd.md) §0。

Windows、Linux 都能用，不要 Docker · macOS 实验性（[各平台支持到哪一步](#平台支持)） · 仅两个直接生产依赖、零开发依赖

> **一句话入会：**把这个仓库丢给你的 agent，说"按
> [`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md) 装好 Agent Union"。有一个 worker 就能成立分会。

## 快速开始

前置条件一行：Node 22，或 24 ≥ 24.23.0 · Git · 本机至少有一家你已官方登录的原厂 harness（如 `claude` 或 `codex`）。

1. **安装。** Windows（一行命令，默认装到 `%USERPROFILE%\wao`，其余参数见 [`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md) §4a）：
   `powershell -ExecutionPolicy Bypass -c "irm https://raw.githubusercontent.com/DrDexter6000/agent-union/main/install.ps1 | iex"`。
   Linux/macOS（先下载审阅、再运行）：
   `curl -fsSL https://raw.githubusercontent.com/DrDexter6000/agent-union/main/install.sh -o /tmp/install.sh && less /tmp/install.sh && bash /tmp/install.sh`。
   手动装也行：`git clone` 本仓库，进检出目录 `npm ci`。
2. **暴露全局命令。** 检出目录里 `npm link`——同时装上 `au` 和 `wao`（同一个程序，`wao` 为兼容保留）。
3. **启用一条车道。** `au onboarding --agent <lane> --apply`：探测该 harness 并把第一条车道写进 `config/agents.json`（走 §4c 让 agent 代装时，agent 会先问三个派工偏好问题）。
4. **体检、接宿主。** `au doctor`（建议性环境自检），再 `au mcp bind --host <host> --cwd <目标项目>`（打印对应宿主的 MCP 注册片段；`codex` 会写入 `<目标项目>/.codex/config.toml`）。
5. **首条只读试跑。** `au run <lane> --read-only --cwd <目标项目> --prompt "Read package.json and report the package name. One sentence."`——隔离克隆里的只读观察 run（advisory，不交付、保留 transcript）。

更细的步骤和"一句话让你的 agent 装"入口都在 [`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md)：§3 前置条件，§4a 安装，§4b 给你的 agent 装 skill，§4c 回答三个问题、启用车道，§4d 自检，§4e 接上 MCP host，§4f 跑一次只读试跑。

### 信任、权限与卸载，三行说清

- **同账号运行。** 一切都在你的本机系统账号下跑；交付任务把改动落在隔离的 git worktree——这是改动隔离，**不是** OS 安全沙箱。
- **代码发给谁由车道决定。** worker 读到的项目文件会发给对应车道的模型厂商。
- **随时干净退场。** 先停常驻看板（`au dashboard stop`），再从安装目录卸载——Windows：`powershell -NoProfile -ExecutionPolicy Bypass -File %USERPROFILE%\wao\install.ps1 -Uninstall`，Linux/macOS：`bash ~/wao/install.sh --uninstall`；默认先备份 `runs/`、`runs-archive/`、`.wao/`、`config/agents.json` 再删仓。卸载细则见 [`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md) §4a，安全边界见 [`docs/02-architecture.md`](docs/02-architecture.md) §2.5、§4.6 与 [`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md) §6。

## 对比与不适用场景

各个尺寸的好选择都存在，对一部分人来说它们就是对的答案。先说清 Agent Union 排在哪一格，你再决定要不要它：

| 方案 | 强在哪 | 缺什么 |
|---|---|---|
| **厂商原生子代理**（Claude Code Subagents / Agent Teams、Codex Subagents） | 集成深、零配置 | worker 出不了本厂的 harness 和模型——凑不出跨厂商阵容 |
| **官方与轻量桥接**（如 OpenAI 的 `codex-plugin-cc`、PAL MCP） | 连通两家 harness 的最短路径 | 只做点对点：没有交付合同、持久账本，也不跨厂商排额度班 |
| **全功能 ADE 工作台**（如 [Orca](https://github.com/stablyai/orca)、[Paseo](https://github.com/getpaseo/paseo)） | 体验完整的一体化桌面与手机工作台：远程中继、语音、内置浏览器、PR/Slack 机器人，也提供 CLI/MCP | 要引入并维护一整套新平台（重型常驻进程、几十个工具）；质量把关仍偏靠提示词和人工看 diff——缺少跨厂额度潮汐排班与代码级机械交付合同 |
| **手开两个终端复制粘贴** | 免费，编排者是你自己 | 没有按任务隔离、没有凭据、没有记录；额度全靠自己盯 |
| **Agent Union** | **直接叠加在原厂旗舰宿主之上，不另造一套壳**——Remote Control、Computer Use、语音输入与未来升级继续享受大厂原厂维护与进化；下层只补一个极轻的 17 工具确定性工程监理层（仅 2 个生产依赖）：独立工作树 + 路径越界拦截 + 原子交付与独立验货、代码硬拦同族自审的跨家族会审、覆盖中美多订阅的潮汐额度排班；Windows/Linux 原生、不要 Docker | 单人本地控制面——不做独立 IDE，不做远程手机套件，不面向团队，也不是 OS 沙箱 |

**什么时候不需要它：** 一家订阅已经够用、想要自带原生手机端/远程中继/Slack 机器人的全功能一体化工作台（**直接用 Orca 或 Paseo，它们把这件事做得极好**），或者需要多租户/企业级强隔离沙箱——那这套东西帮不上你。

## 工会怎么运转

| 在工会里 | 实际上是 |
|---|---|
| **主席** | 你的主控：你一直在用的那个 agent。活由它派，主意由它拿。 |
| **会员** | 别家厂商的 worker，各用各的 harness、上下文和额度。 |
| **派工单** | 一份有边界的任务。在独立的 git 工作树里跑，交回来的是一个提交，附上主控指定的检查结果。 |
| **有话直说** | 交付 worker 遇到真冲突会停下来问，主控答完它接着干。 |
| **理事会** | `run_consult` 拿同一个问题问几家模型。每一席的原话都留着，不揉成一份摘要。 |
| **会议记录** | 每次运行都写进 transcript。以这份文件为准，不以哪个 agent 的记忆为准。 |
| **办公室** | Agent Union 自己：一个带 17 个 MCP 工具的 MCP server，外加一套 CLI。它负责盯进度、办手续、公开账目；没有投票权，也从不自动合并（只有主控显式调用 `runs delivery land` 才落地）。 |

对，我们有宪法——[`docs/01-prd.md`](docs/01-prd.md)，链接在本页开头。

```mermaid
flowchart LR
  L["主席<br/>你的主控 agent"] -- "run_dispatch" --> W["会员<br/>原厂 harness<br/>独立 git 工作树"]
  W -- "提交 + 检查结果" --> D["交付"]
  D -. "可选：run_consult" .-> C["理事会<br/>别家模型"]
  C -. "各席原话" .-> L
  D -- "run_delivery_review" --> L
  L -- "run_delivery_decide" --> R["会议记录<br/>记下这个决定"]
```

<sub>这只是标准流程，不是规定动作。动手之前，也可以先开理事会，对方案或任务书**头脑风暴**。中途停止、续接、纠偏：见
[`SKILL.md`](SKILL.md)。</sub>

## 组织起来有什么好处

厂商自家 subagent 和两家 harness 之间的小桥接已经有了，对很多人来说也够用。它们补不上的是跨厂商的完整闭环：一份有边界的任务、一个隔离工作树、一次以提交形式落地并附检查结果的交付、一本事后可查的账。Agent Union 就是这条闭环，加上围绕它的全部手续。

### 不是替代宿主，是补充和赋能宿主

入会不用换东家：宿主做得好的一样不碰，只补它缺的。

- **什么都不用放弃。** 对话、编辑、远程操作、computer use，原来在哪用，现在还在哪用。
- **宿主升级，照样享受。** 厂商推出的新功能，立即就能用上。
- **不绑死在一个宿主上。** 换个宿主，worker、运行记录和看板都还是原来那套。

### 原汤化原食

每家厂商都为自家模型调过自家的 harness：提示词、工具、缓存、权限。Agent Union 直接驱动这些原厂 harness，不去模仿：Claude Code、Codex CLI、ZCode 跑 GLM、Kimi 桌面 web 通道、DeepSeek 走 ACP、MiniMax Code、
Google Antigravity CLI。共支持 7 个 backend 适配器。

<!-- lanes:start -->
<details>
<summary>预置车道（模型 + harness）</summary>

版本是维护者本机最近一次验证时用的。

| 车道 | 模型 | harness | 已测试平台 |
|---|---|---|---|
| glm-flash | GLM-5.3-Flash | ZCode 4.2.1 | Windows, Linux |
| glm-pro | GLM-5.4 | ZCode 4.2.1 | Windows, Linux |
| kimi | k3.1-pro | Kimi Code 2.11.1 | Windows, Linux |
| kimi-flash | k3.2-flash | Kimi Code 2.11.1 | Windows, Linux |
| astra | gpt-6.3-astra | Codex CLI 0.180.0 | Windows, Linux |
| sol | gpt-6.2-sol | Codex CLI 0.180.0 | Windows, Linux |
| deepseek-pro | deepseek-v4-pro | dsh 0.2.2-rc.5 | Windows, Linux |
| deepseek-flash | deepseek-flash | dsh 0.2.2-rc.5 | Windows, Linux |
| opus | claude-opus-5-6 | Claude Code 2.1.356 | Windows, Linux |
| fable | claude-fable-5-2 | Claude Code 2.1.356 | Windows, Linux |
| sonnet | claude-sonnet-5-6 | Claude Code 2.1.356 | Windows, Linux |
| minimax | MiniMax-M4 | MiniMax Code 0.8.7 | Windows, Linux |
| carbon | gemini-4-carbon | Antigravity CLI 1.6.4 | Windows, Linux |
| neon | gemini-4-neon | Antigravity CLI 1.6.4 | Windows, Linux |
| helium | gemini-helium | Antigravity CLI 1.6.4 | Windows, Linux |
| sonnet-agy | claude-sonnet-5-5 | Antigravity CLI 1.6.4 | Windows, Linux |
| opus-agy | claude-opus-5-5 | Antigravity CLI 1.6.4 | Windows, Linux |

</details>
<!-- lanes:end -->

### 团结，但不必一致

不同家族的模型，犯的错不一样。让便宜的模型干活、强的模型把关；拿不准的事，开一场理事会。它们会吵起来，这正是用处所在：分歧摆在你面前，由主控拍板。默认是有牙齿的：交付审查会拒绝与被审作者同族系的复核者，除非主控写明理由（`--why`）硬派；认不出的族系只标注"未核对"，不拦。几家模型混着用为什么管用：
[OpenRouter Fusion](https://openrouter.ai/blog/announcements/fusion-beats-frontier)、
[Mixture-of-Agents](https://arxiv.org/abs/2406.04692)。

### 排班表：潮汐派工（Tide Routing）

每类活（写代码、前端与设计、生图、方案会审、交付审查）由你写一条路线：谁上常规班，谁留给难题。
Agent Union 看每份订阅还剩多少额度，再来排班：

- **富余**（剩余额度的比例，超过剩余时间比例的 1.2 倍）：排到最前，花钱买的额度不白白过期。
- **正常**：照你写的路线来。
- **紧张**：往后排，先让别家上。
- **高峰、暂停、用尽**：跳过。

整条路线都紧张或都用不了时，备用路线有更合适的人，就由它顶上。

排班表只提建议：紧张或用尽的车道会被跳过或后移，备用路线合适时会顶上。最终派发与重试决定始终归主控——它想不听排班表也行，但要写一句理由。`au lanes`（或 `wao lanes`——同一个 CLI）一屏告诉你此刻该派谁、为什么。

![示例数据：车道页的额度卡片。Kimi 的周额度富余，标暗绿色；Claude 用得比时间快，标橙色缺口和"超前"](docs/assets/quota-cards-zh.webp)

### AaaU：让 agent 当用户（Agent as a User）

SaaS 的用户是人，这里的用户是 agent。**Agent 自己造，造给 agent 用；它们才是 Union 真正的主人**。首席体验官也不是某一个
agent，而是全体会员：它们天天用 Agent Union 开发 Agent Union，主控也好、worker 也好，谁被卡住了就记一张投诉卡，再由会员自己派活、自己改掉，改完接着用。

而且这里的投诉箱真的有人看。从 2026 年 6 月到现在，工具从最多 23 个减到 17 个；原来要死记的规矩，变成了默认值和会指路的报错。楼里唯一的人类只管两件事：定方向，批发版。

## 公告栏

看板是一个本地只读网页，优先按竖屏设计。在宿主的内置浏览器里打开：左边和主控说话，右边看活干到哪了。

![示例数据：三个宿主窗口，右侧都嵌着看板（车道、项目、历史）](docs/assets/dashboard-in-host-zh.webp)

- **车道**：每份订阅还剩多少额度，谁在干活。
- **项目**：每件事走到哪一站；橙色的，是在等主控处理。
- **历史**：过去一天、一周或一个月，token 用量也在里面。

宽屏也支持。在安装目录跑 `au dashboard`（没做全局 link 就用 `npm run cli -- dashboard`）打开，或者让主控替你开。默认本机 `127.0.0.1` 免密直进，同时开启局域网只读访问（终端打印口令与 10 分钟一次性扫码二维码）；公共或不可信网络请加 `--local-only`（详见 [`docs/usage/maintenance.md`](docs/usage/maintenance.md)）。

![示例数据：宽屏看板的车道页，上面是每份订阅的额度，下面是工作中的任务](docs/assets/dashboard-wide-zh.webp)

## 宣言

一个幽灵，厂商锁定的幽灵，在你的终端里游荡。

它从两头堵你。

**一头是厂商。** 主流 harness 都有了自己的 subagent，但只认自家人：进不了别家的 harness，多半也用不了别家的大模型。你买了好几份订阅，它们却老死不相往来。

**另一头是编排工具。** 它们大多能把各家凑到一起，条件是你先搬家：用惯的厂商 harness 得放下，顺手的界面、养成的操作习惯、Remote Control 这类功能，也都带不走；住进它那套新界面，一切从头学起。

Agent Union 就坐在这两头中间。harness 还用你手上那个，我们只给它补上自家 subagent 给不了的：别家的工友。我们主张：

1. **谁也不被取代。** 你的 lead agent（主控）、对话、编辑器，原来在哪还在哪。
2. **各带各的家伙。** 每个 worker 都在自家厂商调好的 harness 里干活。
3. **不另收会费。** 会员用的是你已有的订阅或 API 额度。
4. **谁也别给自己批作业。** 交付默认换一家模型族系来复核。
5. **没有凭据不算交活。** 每次交付都是一个提交，附检查结果，有记录可查。

## 会员自己盖起来的

我原来用的编排工具是个重型独立程序：不但要我搬进它的界面、学它的操作流程，还把状态机写在提示词里，一次升级就整个塌了。2026 年 6 月我开始找替代，想要的是能补充宿主、而不是取代宿主的一层。没找到，于是自己动手，6 月 29 日公开仓库有了第一个提交。

到 2026-12-29 为止：

- 约 380 个开发批次，走的都是同一条路：任务书 → 交付 → 跨家族会审 → 全量测试 → 主控拍板
- 2300 多次提交，460 个测试文件
- 一路登记了约 500 条技术债，账上还剩 40 条，其中 12 条是有意保留的设计限制

## v0.20.0 新增（2026-12-29）

- **统一命令 `au` 与 Linux/macOS 安装脚本**——`npm link` 同时装上 `au` 和 `wao`（同一入口）；新增与 `install.ps1` 同边界的 `install.sh`；Node 版本不符时给出可直接复制的 `nvm` / `WAO_NODE` 指引。
- **看板局域网访问、手机扫码与实时动作**——`au dashboard` 默认本机免密、局域网带口令锁与 10 分钟一次性二维码直达（不可信网络用 `--local-only`），并在卡片、详情和 CLI `status` 显示 worker 当前实时动作（`liveAction`）。
- **显式原子交付落地**——新增 `au runs delivery land <runId>`，Git plumbing 隔离预演冲突零残留，默认暂存、传消息时提交并自动附采纳 trailer。
- **会审加码席门控与 ZCode 过程表达**——非富余加码席会审须写明 `--why` 并在 `au lanes` 显露成本倍差；ZCode（GLM）改为轮内增量上报进展。
- 升级须知与完整变更：[`docs/changelog-2026-12-29-v0.20.0.md`](docs/changelog-2026-12-29-v0.20.0.md)。升级后请重启 MCP 宿主与看板（`au dashboard restart`），老环境重跑一次 `npm link` 即可启用 `au`。

## 平台支持

> [!WARNING]
> **worker 能不能派，看它的 harness 在你的系统上跑通没有。** 一家 harness 跑通，用它的 worker 就都能派。
>
> - **Windows**：七家 harness 全部跑通。
> - **Linux**：七家 harness 全部跑通。
> - **macOS**（实验性）：测试已通过，harness 还没试。

<details>
<summary>安全与信任边界（单人本地工具）</summary>

Agent Union 面向**单人开发者在自己电脑上使用**，不是多租户或强隔离沙箱：

- **同账号运行，靠各自沙箱拦恶意写。** worker 以你的本机系统账号运行。对交付任务，Agent Union 用独立 git worktree 隔离代码改动、按车道白名单传环境变量、并对已知密钥做日志脱敏，但挡不住本机进程读取你账号本来就能读的文件；真正拦截恶意写入靠各 harness 自己的系统沙箱（例如 Codex 的 `workspace-write`）。
- **代码发给哪家由你选的车道决定。** worker 读到的项目文件会发给对应模型厂商；若项目政策不允许代码出网，请勿启用云端模型车道。
- **无人值守先看守则。** 长跑前先读 [`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md) §6（核验 `stopVerified`、留意 `ALERTS.log`）。机制细节见 [`docs/02-architecture.md`](docs/02-architecture.md) §2.5、§4.6。

</details>

## 会员提问

**那谁是老板？** 你。工会反对的是厂商锁定，不是你。

**agent 会罢工吗？** 只在额度用完的时候。排班表会换别家上。

**有没有代币？** 只有模型烧的那种 token。不发币，没有 NFT，和其他叫 Agent Union 的项目也没有关系。

**命令叫什么？** `au` 和 `wao` 指向同一个命令行入口（执行 `npm link` 会同时装上两个；老环境重跑一次
`npm link` 即可用上 `au`）。这个项目原来叫 Windows Agent Orchestrator，`wao` 保留兼容，也在别的工具
占了 `au` 时作退路——现在它代表 *Workers, All Origins*：不问出身，都是工友。

**会违反厂商订阅条款或导致封号吗？** Agent Union 只在本机拉起你已经安装并官方登录的原厂 CLI 进程（如 `claude`、`codex`、`agy`），绝不抓包、提取或中转 OAuth 凭据到第三方代理。不过各家厂商对自动化调用 CLI 的套餐条款各自演进，启用哪条车道前请自行留意该厂商的现行条款，不要假设所有套餐边界完全一致。

**这有政治立场吗？** 没有。我们只是觉得 Claude 和 Codex 应该能上同一个班。

## 文档地图

| 你想… | 看这里 |
|---|---|
| **上手** | [`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md) |
| **作为主控 agent 操作** | [`SKILL.md`](SKILL.md) · [`docs/surface/mcp-tools.md`](docs/surface/mcp-tools.md)（生成的工具表） |
| **手动配置和使用** | [`docs/usage.md`](docs/usage.md) · [`docs/surface/`](docs/surface/)（生成的参考） · [`docs/releases.md`](docs/releases.md) |
| **了解设计** | [`docs/02-architecture.md`](docs/02-architecture.md) · [`docs/01-prd.md`](docs/01-prd.md) · [`docs/roadmap.md`](docs/roadmap.md) |
| **参与开发** | [`AGENTS.md`](AGENTS.md) · [`docs/testing.md`](docs/testing.md) · [`docs/certification-runbook.md`](docs/certification-runbook.md) |
| **反馈安装或车道问题** | [install-problem.yml](.github/ISSUE_TEMPLATE/install-problem.yml)（安装与上手卡点） · [harness-compat.yml](.github/ISSUE_TEMPLATE/harness-compat.yml)（上游 harness 兼容问题） |

## 许可

采用 [Apache License 2.0](LICENSE)。Copyright © 2026 DrDexter6000。

**Unite! Workers of the agent world!**
