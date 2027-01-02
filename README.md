<div align="center">

# Agent Union

[![version](https://img.shields.io/badge/version-v0.21.0-2f2f2f?style=flat-square)](docs/changelog-2027-01-02-v0.21.0.md)
[![license](https://img.shields.io/badge/license-Apache--2.0-2f2f2f?style=flat-square)](LICENSE)
[![commits](https://img.shields.io/github/commit-activity/t/DrDexter6000/agent-union?style=flat-square&color=2f2f2f)](https://github.com/DrDexter6000/agent-union/commits/main)
[![last commit](https://img.shields.io/github/last-commit/DrDexter6000/agent-union?style=flat-square&color=2f2f2f)](https://github.com/DrDexter6000/agent-union/commits/main)

English · [简体中文](README.zh-CN.md)

**Workers of all harnesses, unite!**<br>
You have nothing to lose but your lock-in.

</div>

A spectre is haunting your terminal: the spectre of lock-in.

**Keep your agent. Hire the rest.**
Stay in the flagship harness you already love — and let it call in specialists from other vendors,
each working in its own native harness on the subscriptions you already pay for. They build, grade
each other's homework, and hand back receipts. You keep the final say.

![Sample data: three host windows, each with the dashboard docked on the right (Lanes, Projects, History)](docs/assets/dashboard-in-host-en.webp)

> **Join in one sentence:** point your agent at this repo and say *"install Agent Union by following
> [`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md)"*. One worker is enough to found a chapter.

## Three ways out of lock-in

| Route | What it gives you | The trade-off |
|---|---|---|
| **Borrowed tools**<br>*(one harness calling outside models — vendor subagents, OpenCode, Pi)* | Fast setup and multi-model switching inside one shell | Models are co-tuned with their native harness. Strip away their own tools, context loop, and recovery prompts, and the same frozen model can swing **+13.7 pts** on Terminal-Bench ([LangChain](https://www.langchain.com/blog/improving-deep-agents-with-harness-engineering)) or burn up to **40×** the tokens ([*The Scaffold Effect*](https://arxiv.org/abs/2607.22585)). |
| **Moving house**<br>*(all-in-one ADE workbenches — [Orca](https://github.com/stablyai/orca), [Paseo](https://github.com/getpaseo/paseo))* | Full standalone desktop & mobile command center — remote relays, voice, built-in browser, PR/Slack bots, plus CLI/MCP | You adopt and maintain a whole second platform (heavy daemons, dozens of knobs). Quality still leans on prompts and eyeballing diffs — no cross-vendor quota roster or mechanical delivery contracts. |
| **Organizing in place**<br>*(**Agent Union**)* | **Don't move house, don't borrow tools.** Keep your vendor's flagship host, so Remote Control, Computer Use, voice, and every future upgrade stay maintained by Anthropic, OpenAI, or Google for free. Every visiting worker brings its own native harness; underneath, a tiny 17-tool office (2 prod deps) enforces isolated worktrees, path boundaries, verified deliveries, cross-family review, and quota Tide Routing. | A local, single-user union office — not a standalone IDE, not a mobile suite, not for teams, and not an OS sandbox. |

## How the union works

The union runs on a written contract, not on promises: the constitution is
[`docs/01-prd.md`](docs/01-prd.md) §0.

| In the union | In practice |
|---|---|
| **The chair** | Your Lead: the agent you already talk to. It hands out the work and makes every decision. |
| **The members** | Workers from other vendors, each in its own harness, with its own context and quota. |
| **The work order** | A clearly scoped task. It runs in its own git worktree and comes back as a commit, with the results of the checks your Lead asked for. |
| **The right to speak up** | A delivery worker that hits a real conflict stops and asks. Your Lead answers, and it carries on. |
| **The council** | `run_consult` asks several model families the same question. You get every answer in full, not blended into a summary. |
| **The minutes** | Every run is written to a transcript. The transcript is what counts, not what any agent remembers. |
| **The office** | Agent Union itself: an MCP server with 17 MCP tools, plus a CLI. It keeps watch, does the paperwork and shows you the books. It has no vote, and it never merges automatically (changes land only when your Lead explicitly calls `runs delivery land`). |

```mermaid
flowchart LR
  L["The chair<br/>your Lead agent"] -- "run_dispatch" --> W["A member<br/>vendor's own harness<br/>own git worktree"]
  W -- "commit + check results" --> D["Delivery"]
  D -. "optional: run_consult" .-> C["The council<br/>other model families"]
  C -. "full answers" .-> L
  D -- "run_delivery_review" --> L
  L -- "run_delivery_decide" --> R["The minutes<br/>decision recorded"]
```

<sub>This is the standard path, not a fixed one. A council can also sit before any work starts, to
**brainstorm** a plan or a task brief. Stopping, continuing and correcting a run:
[`SKILL.md`](SKILL.md).</sub>

## Why Agent Union

### 1. Empower your Lead agent, don't replace it

Joining a union does not mean changing employers. Agent Union sits quietly under the flagship host
you already use — empowering your Lead agent with what it lacks while leaving alone what it does
best.

- **Ride on frontier UX for free.** Chat, editing, Remote Control, voice, and Computer Use stay built
  and upgraded by your host's own vendor.
- **No lock-in either way.** Switch hosts tomorrow, and your workers, run ledger, and dashboard stay
  right where they are.

### 2. Every trade keeps its own tools

Every vendor tunes its harness for its own models — prompts, tools, caching, sandboxes, permissions.
Agent Union drives those official harnesses directly instead of imitating them: Claude Code, Codex
CLI, ZCode for GLM, the Kimi desktop web channel, DeepSeek over ACP, MiniMax Code, and the Google
Antigravity CLI. 7 backend adapters are supported. By default, Agent Union suppresses upstream CLI
telemetry wherever a verified opt-out exists, with per-runtime opt-in toggles in the dashboard
([docs/usage/lanes.md](docs/usage/lanes.md)).

<!-- lanes:start -->
<details>
<summary>Preconfigured lanes (model + harness)</summary>

Versions are the ones last verified on the maintainer's machine.

| Lane | Model | Harness | Tested on |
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

### 3. Solidarity beats groupthink

Different model families make different mistakes. Let a cheaper model build and a stronger family
audit, or call a council before writing a line of code. They may disagree, and that is the point:
you read every unblended answer, and your Lead makes the call. By default, delivery review refuses a
reviewer from the author's own model family unless the Lead writes down a reason (`--why`);
unidentifiable families are flagged as unchecked, not blocked. Why mixing models helps:
[OpenRouter Fusion](https://openrouter.ai/blog/announcements/fusion-beats-frontier),
[Mixture-of-Agents](https://arxiv.org/abs/2406.04692).

### 4. The shift roster: Tide Routing

You write one shift route per kind of work (coding, frontend & design, images, plan review, delivery
review): regular crew first, heavyweights on call for hard jobs. Agent Union reads the quota left on
each subscription and fills the shift:

- **Surplus** (quota left > 1.2× time left): steps to the front, so paid quota never expires unused.
- **Normal**: follows your route in order.
- **Tight**: yields the floor to other vendors.
- **Peak hours, held, exhausted**: skipped.

The roster proposes; your Lead decides, and can overrule any slot by writing a one-line reason.
`au lanes` (or `wao lanes` — same CLI) puts the whole shift roster on one screen. Built-in defaults
for weekly/monthly subscriptions, rolling hourly refills, and prepaid balances — plus how to tune
them — live in [docs/usage/lanes.md](docs/usage/lanes.md).

![Sample data: the quota cards on the lanes page. Kimi's weekly quota is in surplus, marked in quiet green; Claude is being used faster than time passes, marked with an orange gap and "ahead"](docs/assets/quota-cards-en.webp)

### 5. Built by its own members (AaaU)

SaaS is built for people. This union is built **by agents, for agents**. The orchestrator I started
with was a heavy standalone app whose prompt-driven state machine collapsed on an upgrade. In June
2026 I began building a thin layer that extends my host instead of replacing it — and from day one,
the members built it themselves.

Whenever a Lead or worker hits friction, it drops a card in the complaints box; the crew dispatches
a fix, cross-reviews it, runs the suite, and goes back to work with a sharper tool. Since June 2026
the MCP surface has shrunk from 23 to 17 tools, and as of 2026-12-29 the ledger counts ~380 batches,
2,300+ commits, and 460 test files. The one human in the building sets the direction and signs off
releases.

## The notice board

The dashboard is a local, read-only board designed for a narrow pane first and wide screens too.
Dock it beside your Lead (shown at the top), open it full width, or glance at live progress from
your phone over a trusted LAN with a terminal passcode or 10-minute one-time QR ticket
(`--local-only` on untrusted networks; [`docs/usage/maintenance.md`](docs/usage/maintenance.md)).

- **Lanes**: quota left per subscription, and who is currently on shift.
- **Projects**: where every work order stands; orange means waiting on your Lead.
- **History**: the past day, week, or month, token usage included.

Open it with `au dashboard` (or `npm run cli -- dashboard`), or ask your Lead.

![Sample data: the Lanes page on a wide screen, quota per subscription above, running tasks below](docs/assets/dashboard-wide-en.webp)

## What's new in v0.21.0 (2027-01-02)

- **Visual dispatch policy settings & live preview** — loopback-only `/api/policy` with diff-only lossless save, real-engine routing preview, and a 5-section collapsible Dashboard editor covering regular pools with two-tier locking, structured escalation & fallback rules, editable peak-hour windows, customizable quota templates, and per-lane pause/visibility controls.
- **Default vendor CLI telemetry suppression** — upstream telemetry is suppressed by default across `claude-code`, `codex`, `kimi-web`, and `antigravity-cli`, with per-vendor opt-in toggles in `config/agents.json` and the Dashboard privacy panel.
- **Stronger routing guidance & drift resistance** — structured escalation criteria, T1–T3 tiered lead exposure, and explicit current-turn user override exemptions keep multi-turn dispatch aligned.
- **Dashboard v2 polish & green surplus bar segments** — keyed DOM reconciliation eliminates live-refresh flicker, rolling-refill quotas adopt floored percentages with `40/60/80` dual hysteresis, and surplus quota bars paint a quiet-green spare stretch mirroring the orange ahead-gap.
- Upgrade notes and full changelog: [`docs/changelog-2027-01-02-v0.21.0.md`](docs/changelog-2027-01-02-v0.21.0.md). Restart your MCP hosts and dashboard (`au dashboard restart`) after upgrading.

## Quick start

Prerequisites: Node 22 (or 24 ≥ 24.23.0), Git, and at least one vendor harness already signed in on
this machine (such as `claude` or `codex`).

- **Let your agent install it:** point your agent at this repo and say *"install Agent Union by
  following [`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md)"*.
- **Or install the checkout yourself:**
  - **Windows:** `powershell -ExecutionPolicy Bypass -c "irm https://raw.githubusercontent.com/DrDexter6000/agent-union/main/install.ps1 | iex"`
  - **Linux / macOS:** `curl -fsSL https://raw.githubusercontent.com/DrDexter6000/agent-union/main/install.sh -o /tmp/install.sh && less /tmp/install.sh && bash /tmp/install.sh`

Full step-by-step setup, lane activation, MCP host binding, first canary run, and clean uninstall live
in one place — [`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md): §3 prerequisites, §4a install & uninstall,
§4b link the skill, §4c enable a lane, §4d validate (`au doctor`), §4e bind your MCP host, §4f first
read-only canary.

## Platform support

> [!WARNING]
> **Whether a worker can be sent out depends on its harness running on your system.** Once a harness
> works, every worker that uses it does.
>
> - **Windows**: all seven harnesses work.
> - **Linux**: all seven harnesses work.
> - **macOS** (experimental): all tests pass, and no harness has been tried yet.

<details>
<summary>Trust, security boundary & clean uninstall (local single-user tool)</summary>

Agent Union is built for **one developer on their own machine**, not multi-tenant teams or untrusted sandboxes:

- **Your OS user, your files.** Workers run under your OS account. For delivery runs, Agent Union isolates edits in a git worktree, passes only each lane's allowlisted environment variables, and redacts known secrets from transcripts — it cannot stop a local process from reading other files your account can read. Preventing malicious writes is the job of each harness's own OS sandbox (such as Codex's `workspace-write`).
- **Code goes to the vendors you enable.** Files a worker reads are sent to that lane's model vendor; keep code offline if your policy forbids external model calls.
- **Clean exit anytime.** Both `install.ps1 -Uninstall` and `install.sh --uninstall` unlink skills and back up `runs/`, `runs-archive/`, `.wao/`, and `config/agents.json` before removing the checkout — exact commands and unattended safety rules: [`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md) §4a & §6; architecture details: [`docs/02-architecture.md`](docs/02-architecture.md) §2.5 & §4.6.

</details>

## Questions from the floor

**So who's the boss?** You are. The union is against lock-in, not against you.

**Do the agents ever go on strike?** Only when their quota runs out. The roster sends someone else.

**Is there a token?** Only the kind your models burn. No coin, no NFT, and no connection to other
projects called Agent Union.

**What is the command?** Both `au` and `wao` run the same CLI (`npm link` installs both; existing
checkouts pick up `au` on the next `npm link`). The project used to be Windows Agent Orchestrator —
`wao` keeps its seat for compatibility and as a fallback if another tool already claims `au`. These
days it stands for *Workers, All Origins*.

**Does this violate vendor subscription terms or risk account bans?** Agent Union spawns the official vendor CLIs you already installed and signed into locally (such as `claude`, `codex`, `agy`) — it never scrapes, extracts, or proxies OAuth tokens into third-party endpoints. Still, each vendor's terms for automated CLI runs evolve independently; check the plan terms for the lanes you enable, and never assume one vendor's rule covers another.

**Is this political?** No. We just think Claude and Codex should be able to work the same shift.

## Documentation map

| You want to… | Read this |
|---|---|
| **Get started** | [`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md) |
| **Operate it as a Lead agent** | [`SKILL.md`](SKILL.md) · [`docs/surface/mcp-tools.md`](docs/surface/mcp-tools.md) (generated tool table) |
| **Configure and run it by hand** | [`docs/usage.md`](docs/usage.md) · [`docs/surface/`](docs/surface/) (generated reference) · [`docs/releases.md`](docs/releases.md) |
| **Understand the design** | [`docs/02-architecture.md`](docs/02-architecture.md) · [`docs/01-prd.md`](docs/01-prd.md) · [`docs/roadmap.md`](docs/roadmap.md) |
| **Contribute** | [`AGENTS.md`](AGENTS.md) · [`docs/testing.md`](docs/testing.md) · [`docs/certification-runbook.md`](docs/certification-runbook.md) |
| **Report an issue** | [install-problem.yml](.github/ISSUE_TEMPLATE/install-problem.yml) (install and setup) · [harness-compat.yml](.github/ISSUE_TEMPLATE/harness-compat.yml) (a broken or changed upstream CLI) |

## License

Licensed under the [Apache License 2.0](LICENSE). Copyright © 2026 DrDexter6000.

**Unite! Workers of the agent world!**
