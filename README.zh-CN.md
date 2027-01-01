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

一个幽灵，厂商锁定的幽灵，在你的终端里游荡。

**主控用你顺手的，干活请别家的。**
留在大厂原厂旗舰宿主里不搬家——需要时，它直接喊别家的工友上工，每人带着自家原厂 harness，花你已经买好的订阅和额度。干完活互相挑错、交凭据，最后由你和主控拍板。

![示例数据：三个宿主窗口，右侧都嵌着看板（车道、项目、历史）](docs/assets/dashboard-in-host-zh.webp)

> **一句话入会：** 把这个仓库丢给你的 agent，说"按
> [`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md) 装好 Agent Union"。有一个 worker 就能成立分会。

## 打破锁定的三条路

| 路线 | 给到什么 | 代价在哪 |
|---|---|---|
| **借壳打工**<br>（单家壳调别家模型——如原生子代理、OpenCode、Pi） | 上手快，一个界面切多家模型 | 模型和原厂 harness 是共同调教出来的。离了自家工具、上下文压缩和纠错循环，**同一个冻结模型**单靠换壳就能在 Terminal-Bench 差出 **+13.7 个百分点**（[LangChain 实测](https://www.langchain.com/blog/improving-deep-agents-with-harness-engineering)），单任务 token 消耗最高差 **40 倍**（[*The Scaffold Effect*](https://arxiv.org/abs/2607.22585)）——借壳上阵，到底还剩几成功力？ |
| **另起炉灶**<br>（全功能独立工作台——如 [Orca](https://github.com/stablyai/orca)、[Paseo](https://github.com/getpaseo/paseo)） | 桌面 + 手机端一体指挥中心：远程中继、语音、内置浏览器、PR/Slack 机器人，也提供 CLI/MCP | 得搬进并维护一整套新平台（重型常驻进程、几十项配置）。活干得对不对仍偏靠提示词和人工盯 diff，也不替你跨厂排额度班。 |
| **原地联合**<br>（**Agent Union**） | **不搬家，不借壳。** 留在你顺手的大厂原厂宿主里，免费坐享大厂持续维护和进化的 Remote Control、Computer Use 与语音；来的每位工友都带自家原厂工具上工。下层只多一个极轻的工会办公室（仅 17 个工具、2 个生产依赖）：独立工作树、路径边界、机械验货、默认跨族防自审，外加按剩余额度自动换班的潮汐排班。 | 单人本地工会办公室——不做独立 IDE，不做远程手机套件，不面向团队，也不是 OS 沙箱。 |

## 工会怎么运转

工会靠一部成文宪法运转，不靠口头承诺：宪法在 [`docs/01-prd.md`](docs/01-prd.md) §0。

| 在工会里 | 实际上是 |
|---|---|
| **主席** | 你的主控：你一直在用的那个 agent。活由它派，主意由它拿。 |
| **会员** | 别家厂商的 worker，各用各的 harness、上下文和额度。 |
| **派工单** | 一份有边界的任务。在独立的 git 工作树里跑，交回来的是一个提交，附上主控指定的检查结果。 |
| **有话直说** | 交付 worker 遇到真冲突会停下来问，主控答完它接着干。 |
| **理事会** | `run_consult` 拿同一个问题问几家模型。每一席的原话都留着，不揉成一份摘要。 |
| **会议记录** | 每次运行都写进 transcript。以这份文件为准，不以哪个 agent 的记忆为准。 |
| **办公室** | Agent Union 自己：一个带 17 个 MCP 工具的 MCP server，外加一套 CLI。它负责盯进度、办手续、公开账目；没有投票权，也从不自动合并（只有主控显式调用 `runs delivery land` 才落地）。 |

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

## 为什么选择 Agent Union

### 1. 赋能主控（Lead Agent），而不是取代它

入会不用换东家：Agent Union 安静叠在你顺手的大厂原厂宿主下面，只给主控补上它缺的别家工友，它原本拿手的一样不碰。

- **白享大厂一线体验。** 对话、编辑、Remote Control、语音输入、Computer Use 继续由原厂持续维护和进化，新功能一出立即用上。
- **两头都不绑死。** 哪天你想换宿主，你的工友、运行账本和看板原封不动跟着走。

### 2. 原汤化原食：各带各的家伙

每家厂商都为自家模型调过自家的 harness：提示词、工具、缓存、权限。Agent Union 直接驱动这些原厂 harness，不去模仿：Claude Code、Codex CLI、ZCode 跑 GLM、Kimi 桌面 web 通道、DeepSeek 走 ACP、MiniMax Code、Google Antigravity CLI。共支持 7 个 backend 适配器。对于具备官方关遥测开关的 CLI，Agent Union 默认开启隐私最小化（自动关闭遥测），并可在看板按运行时手动放行（见 [docs/usage/lanes.md](docs/usage/lanes.md)）。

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

### 3. 团结，但不必一致

不同家族的模型，犯的错不一样。让便宜的模型干活、换一家强模型把关；拿不准的事先开一场理事会。它们吵起来正是用处所在：每一席原话完整摆在面前，由主控拍板。规矩带牙齿：交付审查默认拒绝与作者同族系的复核者，除非主控写明理由（`--why`）硬派；认不出的族系只标"未核对"，不拦。为什么跨族混用管用：[OpenRouter Fusion](https://openrouter.ai/blog/announcements/fusion-beats-frontier)、[Mixture-of-Agents](https://arxiv.org/abs/2406.04692)。

### 4. 排班表：潮汐派工（Tide Routing）

每类活（写代码、前端与设计、生图、方案会审、交付审查）写一条排班路线：常规班先上，硬骨头留给加码席。Agent Union 盯住每份订阅的剩余额度自动换班：

- **富余**（剩余额度比例 > 1.2× 剩余时间比例）：排到最前，花钱买的额度不白白过期。
- **正常**：照路线顺序上。
- **紧张**：往后让位，先派别家。
- **高峰、暂停、用尽**：跳过。

排班表只提建议，最终拍板始终归主控，写一句理由就能覆写。`au lanes`（或 `wao lanes`——同一个 CLI）一屏看清此刻该派谁、为什么。周/月订阅、逐时滚动回补与余额充值三类额度的开箱默认判定模板与自定义方式见 [docs/usage/lanes.md](docs/usage/lanes.md)。

![示例数据：车道页的额度卡片。Kimi 的周额度富余，标暗绿色；Claude 用得比时间快，标橙色缺口和"超前"](docs/assets/quota-cards-zh.webp)

### 5. 会员自己盖起来的（AaaU：Agent as a User）

SaaS 做给人用，这家工会是**agent 自己造、造给 agent 用**。我原先用的编排工具是个重型独立程序，把状态机写在提示词里，一次升级整个塌掉。2026 年 6 月我决定改做一层叠在宿主下面的薄办公室——从第一天起，就是会员们自己天天用它盖它自己。

谁被卡住就往投诉箱投一张卡，工友们自己派活、跨族互审、跑通全量测试，改完接着干活。从 2026 年 6 月到现在，MCP 工具从 23 个减到 17 个；到 2026-12-29 为止，账上记了约 380 个批次、2300 多次提交、460 个测试文件。楼里唯一的人类只管两件事：定方向，批发版。

## 公告栏

看板是一个本地只读网页，竖屏嵌进宿主侧栏（见本页顶部截图）和宽屏浏览都支持；默认本机 `127.0.0.1` 免密直进，同时支持可信局域网下手机扫码随时瞄一眼进度（终端口令 + 10 分钟一次性票据二维码；公共或不可信网络加 `--local-only`，详见 [`docs/usage/maintenance.md`](docs/usage/maintenance.md)）。

- **车道**：每份订阅还剩多少额度，谁在干活。
- **项目**：每件事走到哪一站；橙色的，是在等主控处理。
- **历史**：过去一天、一周或一个月，token 用量也在里面。

跑 `au dashboard`（没做全局 link 用 `npm run cli -- dashboard`）即可打开，或者让主控替你开。

![示例数据：宽屏看板的车道页，上面是每份订阅的额度，下面是工作中的任务](docs/assets/dashboard-wide-zh.webp)

## v0.20.0 新增（2026-12-29）

- **统一命令 `au` 与 Linux/macOS 安装脚本**——`npm link` 同时装上 `au` 和 `wao`（同一入口）；新增与 `install.ps1` 同边界的 `install.sh`；Node 版本不符时给出可直接复制的 `nvm` / `WAO_NODE` 指引。
- **看板局域网访问、手机扫码与实时动作**——`au dashboard` 默认本机免密、局域网带口令锁与 10 分钟一次性二维码直达（不可信网络用 `--local-only`），并在卡片、详情和 CLI `status` 显示 worker 当前实时动作（`liveAction`）。
- **显式原子交付落地**——新增 `au runs delivery land <runId>`，Git plumbing 隔离预演冲突零残留，默认暂存、传消息时提交并自动附采纳 trailer。
- **会审加码席门控与 ZCode 过程表达**——非富余加码席会审须写明 `--why` 并在 `au lanes` 显露成本倍差；ZCode（GLM）改为轮内增量上报进展。
- 升级须知与完整变更：[`docs/changelog-2026-12-29-v0.20.0.md`](docs/changelog-2026-12-29-v0.20.0.md)。升级后请重启 MCP 宿主与看板（`au dashboard restart`），老环境重跑一次 `npm link` 即可启用 `au`。

## 快速开始

前置条件：Node 22（或 24 ≥ 24.23.0）、Git，以及本机至少一家已官方登录的原厂 harness（如 `claude` 或 `codex`）。

- **让你的 agent 代装：** 把这个仓库丢给你的 agent，说"按 [`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md) 装好 Agent Union"。
- **或者手动装好本机检出：**
  - **Windows：** `powershell -ExecutionPolicy Bypass -c "irm https://raw.githubusercontent.com/DrDexter6000/agent-union/main/install.ps1 | iex"`
  - **Linux / macOS：** `curl -fsSL https://raw.githubusercontent.com/DrDexter6000/agent-union/main/install.sh -o /tmp/install.sh && less /tmp/install.sh && bash /tmp/install.sh`

完整的安装、启用车道、接宿主、首条只读试跑与干净卸载步骤都在同一处维护——[`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md)：§3 前置条件，§4a 安装与卸载，§4b 链接 skill，§4c 启用车道，§4d 自检（`au doctor`），§4e 接入 MCP host，§4f 首次只读试跑。

## 平台支持

> [!WARNING]
> **worker 能不能派，看它的 harness 在你的系统上跑通没有。** 一家 harness 跑通，用它的 worker 就都能派。
>
> - **Windows**：七家 harness 全部跑通。
> - **Linux**：七家 harness 全部跑通。
> - **macOS**（实验性）：测试已通过，harness 还没试。

<details>
<summary>安全、信任边界与干净卸载（单人本地工具）</summary>

Agent Union 面向**单人开发者在自己电脑上使用**，不是多租户或强隔离沙箱：

- **同账号运行，靠各自沙箱拦恶意写。** worker 以你的本机系统账号运行。对交付任务，Agent Union 用独立 git worktree 隔离代码改动、按车道白名单传环境变量、并对已知密钥做日志脱敏，但挡不住本机进程读取你账号本来就能读的文件；真正拦截恶意写入靠各 harness 自己的系统沙箱（例如 Codex 的 `workspace-write`）。
- **代码发给哪家由你选的车道决定。** worker 读到的项目文件会发给对应模型厂商；若项目政策不允许代码出网，请勿启用云端模型车道。
- **随时干净退场。** `install.ps1 -Uninstall` 与 `install.sh --uninstall` 都会先摘技能链接并默认备份 `runs/`、`runs-archive/`、`.wao/`、`config/agents.json` 再删仓；卸载命令与无人值守守则见 [`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md) §4a、§6，机制细节见 [`docs/02-architecture.md`](docs/02-architecture.md) §2.5、§4.6。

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
