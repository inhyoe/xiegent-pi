[English](README.md) | [한국어](README.ko.md) | [日本語](README.ja.md) | [简体中文](README.zh-cn.md)

<h1 align="center"><img src="docs/images/hero.png" alt="Xiegent" width="900"></h1>

<p align="center">pi 的扩展包。只要说出你想要的，智能体就会自己完成计划、委派、审查和提交。没有需要背的命令。</p>

<p align="center">
<a href="https://github.com/inhyoe/xiegent-pi/actions/workflows/test.yml"><img src="https://github.com/inhyoe/xiegent-pi/actions/workflows/test.yml/badge.svg" alt="测试"></a>
<a href="https://github.com/inhyoe/xiegent-pi/actions/workflows/codeql.yml"><img src="https://github.com/inhyoe/xiegent-pi/actions/workflows/codeql.yml/badge.svg" alt="CodeQL"></a>
<a href="NOTICE.md"><img src="https://img.shields.io/badge/license-Apache--2.0_%2B_SUL--1.0_parts-blue" alt="许可证：Apache-2.0 + 部分 SUL-1.0"></a>
<a href="package.json"><img src="https://img.shields.io/badge/node-%3E%3D22.19-brightgreen" alt="Node.js 22.19 或更高版本"></a>
</p>

<p align="center"><a href="#install-new-machine">安装</a> · <a href="#benchmarks">基准测试</a> · <a href="docs/features.md">文档</a></p>

<a id="benchmarks"></a>
## 基准测试

### Terminal-Bench 4.0 shadow-relay

<!-- headline:start -->
| shadow-relay | pi + xiegent | Claude Code + ECC |
|---|---|---|
| 结果 | 通过 | 通过 |
| 输出 token（主智能体 + 子智能体） | **81,463** <sub>4.7倍更少</sub> | 381,635 |
| 主会话输入 token（含缓存） | **1,490,609** <sub>2.7倍更少</sub> | 4,061,450 |
| 智能体用时 | 1,644秒 | 1,475秒 |
| 作出响应的模型 | Claude Opus 5.5、Claude Sonnet 5.5、Muse、GPT-6.1 Sol | Claude Opus 5.5、Claude Sonnet 5.5 |
<!-- headline:end -->

<sub>Terminal-Bench 4.0 shadow-relay，相同任务、相同主模型（Claude Opus 5.5）、相同的任务指令原文。[测量方法](#how-this-was-measured)</sub>

<p align="center"><img src="docs/images/bench-shadow-relay.png" alt="Terminal-Bench 4.0 shadow-relay 的输出 token 与主会话输入 token：pi + xiegent 81,463 和 1,490,609，Claude Code + ECC 381,635 和 4,061,450。智能体用时 1,644秒和 1,475秒，均通过" width="900"></p>

<a id="how-this-was-measured"></a>
<details>
<summary>测量方法</summary>

**上方的 shadow-relay 运行。** Terminal-Bench 4.0 `shadow-relay`，两列都通过。它就是下文官方对比中的 shadow-relay 行。

两次运行中相同的条件（7项）：
- 任务：Terminal-Bench 4.0 `shadow-relay`
- 主模型：Claude Opus 5.5
- 思考级别：`reasoning_effort` xhigh
- 测评框架：harbor `feea734`
- 时间限制：7,200秒
- 任务指令文本和容器资源
- 运行日期：2026-11-13

不同的条件（2项）：
- 指令前缀：指令前缀的句式相同，但角色名称不同。它是放在任务指令之前的一句话，要求主智能体使用计划、测试优先实现和评审角色。两句前缀的原文在数据文件的 `prefixes` 字段中。
- 模型：各工具按自己的设置选择模型。作出响应的模型：xiegent 为 Claude Opus 5.5、Claude Sonnet 5.5、Muse、GPT-6.1 Sol；ECC 为 Claude Opus 5.5、Claude Sonnet 5.5。

版本：xiegent `b1776e1`，pi 1.5.2，Claude Code 2.1.323。

token 统计：输出 token 是主智能体与子智能体会话相加的值（xiegent 27,177 + 54,286，ECC 130,106 + 251,529）。输入 token 在两次运行中都是 harbor `AgentContext` 的主会话值，含缓存。

首屏表格不含费用的原因：这次运行 xiegent 的 `cost_usd` 是 harbor 只从主 pi 会话中读取的值，不含子智能体调用，而 ECC 的数字是总额，两者口径不同。

原始数据：[`docs/benchmarks/terminal-bench-2026-11-13.json`](docs/benchmarks/terminal-bench-2026-11-13.json) 里 `pi-xiegent` 和 `claude-ecc` 的 shadow-relay 条目。

**官方对比：六个任务。** 主模型相同（Claude Opus 5.5），六个 Terminal-Bench 4.0 任务，每个任务每列各运行1次。

<p align="center"><img src="docs/images/bench-six-tasks.png" alt="Terminal-Bench 4.0 六个任务的通过与未通过情况，并标出每组的时间上限。pi + xiegent 3/6，Claude Code + ECC 2/6" width="900"></p>

<!-- bench:start -->
| 任务 | pi + xiegent | Claude Code + ECC |
|---|---|---|
| heat-pump-warranty | 未通过 · 18分钟 | 未通过 · 24分钟 |
| biped-contact-dynamics | **通过 · 60分钟** | 未通过（超时） · 60分钟 |
| freecad-impeller | 未通过 · 10分钟 | 未通过 · 30分钟 |
| shadow-relay | 通过 · 27分钟 | 通过 · 25分钟 |
| intrastat-meldung | 通过 · 30分钟 | 通过 · 37分钟 |
| atrx-vep-crispr | 未通过 · 17分钟 | 未通过 · 19分钟 |
| **通过数** | **3/6** | **2/6** |
<!-- bench:end -->

局限与阅读方式：
- 只有六个任务，每个只运行1次，所以这不是统计结果。
- 前三个（试运行）的时间限制是 3,600秒，后三个是 7,200秒。因安装或登录问题被标为无效或搁置的记录，不计入统计。
- 六个任务中作出响应的模型：xiegent 为 Claude Opus 5.5、DeepSeek V4.1 Flash Fast、Claude Sonnet 5.5、Muse、GPT-6.1 Sol；ECC 为 Claude Opus 5.5、Claude Sonnet 5.5。
- 本表不比较费用：xiegent 的 `cost_usd` 由 harbor 只从主 pi 会话中读取，而 ECC 的数字是 Claude Code 的总额，两者口径不同。
- 两列都用 Claude Opus 5.5 作主模型，xiegent 提交 `b1776e1`，运行日期 2026-11-13。原始数据见 [`docs/benchmarks/terminal-bench-2026-11-13.json`](docs/benchmarks/terminal-bench-2026-11-13.json)。

</details>

## 为什么选择 xiegent

- **需要时先写计划。** 你要求计划时，会先给出计划再修改；较大的设计由 `planner` 角色负责。
- **按角色委派。** 把工作分给负责设计、实现、审查和调研的子智能体，每个子智能体使用分配给该角色的模型；某个模型失败时，换另一个模型重试。
- **审查后才提交。** 在审查者检查变更之前，commit、merge 和 cherry-pick 都会被阻止；审查还可以来自不同的模型家族（`impl_model`）。
- **拦截高风险命令。** force push 和直接编辑已安装的副本都会被阻止。
- **记住你的纠正。** 它学到的内容和你的纠正会写入记忆，遇到类似情况时再调出来。
- **用 `/clarify` 先问清楚，隐藏密钥。** `/clarify <请求>` 会先读仓库，只询问难以撤销或会改变结果的选择。工具输出中的密钥会被遮蔽。

## 环境要求

- 官方 pi（默认）。只有在安装时加上 `PI=pi-bolt`，才会使用 Pi-Bolt。
- Node.js 22.19.0 或更高版本、git
- Windows：Git for Windows（包含 Git Bash）。配置文件是通过符号链接放置的，所以请打开开发者模式（设置 > 系统 > 开发者选项），或以管理员身份打开 PowerShell。
- 至少有一个模型订阅。不需要下表中的每个提供商都有（见“订阅较少时”）。

<a id="install-new-machine"></a>
## 安装（新机器）

首次安装时，在终端中从 **English / 한국어** 中选一个。如果已经安装过，或没有交互式终端，就使用已保存的语言；没有保存值时以韩语开始。更新时不会再问。

- 要预先指定安装语言，在 macOS 和 Linux 上把下面命令中的 `| bash` 换成 `| XIEGENT_LANGUAGE=ko bash`。在 Windows 上，先在该 PowerShell 窗口中运行 `$env:XIEGENT_LANGUAGE = 'ko'`。英语是 `en`。设置了这个变量再重新安装时，它优先于已保存的语言。
- 安装之后，在 pi 中运行 `/xiegent-language en` 或 `/xiegent-language ko`，然后打开**新会话**。正在进行的会话语言不会改变。只让某个回答或文档使用另一种语言，不会改变默认值。
- 个人设置保存在 `PI_CODING_AGENT_DIR`（默认 `~/.pi/agent`）下的 `xiegent-ui.json` 中。格式损坏或是链接的文件不会被覆盖。请保留原文件，检查路径和文件格式后再试。要改回之前的语言，用同一命令指定之前的值。
- 选择的只是面向用户的画面和回答的语言。智能体之间的指令保持英文，命令、路径、工具输出和引用原文不翻译。如果已有的个人指令与语言冲突，请自己检查该指令。

### 1. macOS 和 Linux

```bash
curl -fsSL https://raw.githubusercontent.com/inhyoe/xiegent-pi/main/scripts/get.sh | bash
```

### 2. Windows（PowerShell）

```powershell
irm https://raw.githubusercontent.com/inhyoe/xiegent-pi/main/scripts/get.ps1 | iex
```

### 3. 交给 AI 来装

把下面这句话粘贴给你正在用的 AI 智能体。

```text
Install xiegent-pi by following https://raw.githubusercontent.com/inhyoe/xiegent-pi/main/docs/install-for-agents.md
```

### 4. 更新

再运行一遍同一行命令。如果安装文件夹里有未提交的改动，或者无法 fast-forward，不会删除任何东西：脚本会说明原因并停止。

上面的命令会把仓库克隆到 `~/xiegent-pi` 并运行 `install.sh`。如果缺少 `pi`，即使本机有 Pi-Bolt，脚本也不会安装 Pi-Bolt；它会指引你去安装官方 pi，然后停止。

<details>
<summary>环境变量与 install.sh 的作用</summary>

以下都是可选项。
- `XIEGENT_DIR`：安装文件夹（默认 `~/xiegent-pi`）
- `XIEGENT_REF`：要获取的分支或标签（默认 `main`）
- `PI`：要使用的可执行文件（默认 `pi`；使用 Pi-Bolt 时设为 `PI=pi-bolt`）
- `XIEGENT_PRIVATE_REPO`：你的私有仓库（`account/repo` 或 URL）。只有在 `~/.xiegent/memory` 不存在时才会获取，并带来记忆和个人设置（写作风格、模型分配、个人包、外部技能、MCP）。安装后 `/xiegent-setup` 会询问并做同样的事，所以这个变量是为兼容而保留的手动途径。

在 macOS 和 Linux 上，把它放在 `bash` 前面，例如 `curl -fsSL <url> | XIEGENT_PRIVATE_REPO=<account>/<repo> bash`。在 Windows 上，先运行 `$env:XIEGENT_PRIVATE_REPO = '<account>/<repo>'`。

`install.sh` 会做这些事。
- 把 `config/xiegent-task.json`（角色到模型的映射）、`config/xiegent-memory.json`、`config/xiegent-clarify.json` 和 `config/APPEND_SYSTEM.md` 链接到 `~/.pi/agent`。
- 仅在不存在时才复制示例 `models.json`。
- 安装 `config/packages.json` 中列出的 pi 包（如 `npm:pi-ask-user`）。
- 把本仓库注册为 pi 包。
- 如果存在 `~/.xiegent/memory/overlay`，就把你的个人设置叠加到公开设置之上。

CI 会在 Linux、macOS 和 Windows 上运行隔离的安装冒烟检查。

</details>

### 安装之后

1. 按下表登录你拥有的订阅。ChatGPT 订阅（Codex）请在 pi 中运行 `/login openai-codex`。
2. 重启 pi 或运行 `/reload`，然后运行 `/xiegent-setup`（输入 `/skill:xiegent-setup` 也是同样的流程）。它按以下顺序提问：
   1. 诊断：检查安装状态。
   2. 私有仓库：只有在 `~/.xiegent/memory` 不存在时才会问 `Do you have a private repository?`。如果有，只需提供 GitHub 的 `account/repo`，它用你的 gh 登录获取。它从不索要令牌。
   3. 模型推荐：针对你已登录的订阅，显示角色到模型的对照表；经你同意后，只把差异部分保存到 `~/.pi/agent/role-model-table.json`。
   4. 额外技能：只安装你在 `Install extra skills?` 清单（9 个技能和一个 Telegram 套件）中勾选的内容。`impeccable` 会下载外部引擎并发送使用情况的 ping，所以会在你选择之前先说明。

| 提供商 | 用途 | 设置 |
|---|---|---|
| `anthropic` | planner·backend·reviewer·debugger·security-reviewer·frontend·designer，以及除 frontend·designer 以外九个角色的后备（Sonnet 5.6·Opus 5.6） | 在 pi 中运行 `/login` |
| `commandcode` | explore·librarian·devops·qa（DeepSeek V4.1 Flash Fast）、记忆的反思与整理、Jev 分类（任务难度和轻量请求检测） | 在 pi 中运行 `/login`。没有它时，各角色使用 `fallback`（Sonnet 5.6），Jev 改用 OpenCode Zen 免费模型，再之后是 Vercel AI Gateway |

表中的角色是 `config/xiegent-task.json` 的默认值。按你已登录的订阅，各角色实际使用的模型见“按角色分配的模型”。

订阅较少时有两种做法。
- 保持原样。如果某个你没有登录的提供商的模型失败了，该角色 `fallback` 列表中的下一个模型会接手。
- 让角色匹配你已登录的提供商。`/xiegent-setup` 的模型推荐步骤（或更改登录后运行 `/xiegent-recommend-models`）会挑选已登录的模型。要手动设置，只需把差异部分写入 `~/.pi/agent/role-model-table.json`（需要时还有 `~/.pi/agent/xiegent-task.json`）。安装时会把 `xiegent-task.json` 链接到随附的文件，所以通过链接编辑 `config/xiegent-task.json` 会导致更新停止。请删除该链接，换成只包含你要修改的键的新文件，然后再编辑（[详情](skills/xiegent-setup/SKILL.md)）。`model` 为空时，继承当前会话的模型和思考设置。

<details>
<summary>Google AI Ultra（Gemini 4）</summary>

要用个人 Google AI Ultra 订阅使用 Gemini 4（Hydrogen、Neon、Carbon），请在官方 pi 1.9.0 或更高版本中运行 `/login google-ai-ultra`。Google 的允许应用名单里有 pi，没有 Pi-Bolt（[名单](https://aistudio.google.com/docs/google-ai-plan-in-other-apps)，试行期到 2027-01-09）。在 Google 允许的 Pi-Bolt 专用 OAuth 客户端出现之前，Pi-Bolt 无法使用这个登录（[issue #381](https://github.com/opensec-git/Pi-Bolt/issues/381)，截至 2026-12-16 仍处于打开状态）。此前想把这个登录移到 Pi-Bolt 的 [PR #380](https://github.com/opensec-git/Pi-Bolt/pull/380) 已于 2026-12-10 未合并即被关闭。在此之前建议使用官方 pi。在 Pi-Bolt 中使用 pi 的登录，按照 Google 的政策，可能导致这项功能的访问被永久封锁。

</details>

## 第一个请求

像平时一样和 pi 对话。例如：`Summarize this repository's structure in one paragraph`

- 想先把问题定下来，就在请求前加上 `/clarify`。它只询问难以撤销或会改变结果的选择。
- 想在修改之前看到计划，就先要求一份计划。
- 子智能体运行期间，输入框下方会为每个子智能体显示一行进度。在空的输入框中按 `↓` 可打开智能体列表。
- 工作完成时，你会收到系统通知。

## 开关

<details>
<summary>用来关闭功能的环境变量</summary>

| 要关闭的内容 | 环境变量 |
|---|---|
| 工作完成或提出问题时的系统通知 | `XIEGENT_NOTIFY=off` |
| 开启纠正之后强制保存复盘（默认关闭） | `XIEGENT_RETRO=on`，或在 `~/.pi/agent/xiegent-retro.json` 中设置 `"enabled": true`（非空的 `XIEGENT_RETRO` 优先） |
| 开启每个任务的自动审查（默认关闭） | `XIEGENT_AUTO_REVIEW=on` |
| 没有审查就阻止 commit、merge、cherry-pick 和 devops 委派的收尾审查关卡 | `XIEGENT_END_REVIEW=off` |
| 对回复语言和连续权限提问的纠正 | `XIEGENT_REPLYCHECK=off` |
| 3 层规则，只有 Orca 窗口的 lead（模式 B）会收到：Orca `claude` 和 `antigravity` 工作者的分配，`config/three-tier.md`。T2 `claude` 工作者所遵循的角色文件（`~/.claude/agents/<role>.md`）由 Xiegent-Agy 插件生成，Xiegent-Pi 只读取它们。如果你只安装了 Xiegent-Pi，这些文件不存在，所有角色都按 T1（`task`）运行 | `XIEGENT_THREE_TIER=off` |
| agy（`antigravity`）工作者任务简报的长度检查（超过 800 个 UTF-16 单位的 `--spec-file` 会被替换为简短简报加全文文件，过长的内联 `--spec` 会被阻止） | `XIEGENT_AGY_SPEC=off` |
| 根据会话对话和资料自动更新 wiki（ai-docs） | `XIEGENT_WIKI=off` |

请在启动 pi 之前设置环境变量。在 macOS 和 Linux 上，把 `export XIEGENT_NOTIFY=off` 写进 shell 配置文件；在 Windows 上运行 `setx XIEGENT_NOTIFY off`，然后重启 pi。其他功能的关闭方法见 [docs/features.md](docs/features.md)。

</details>

## 自动完成的事

- 把工作拆分后交给子智能体（设计、实现、审查、调研），某个模型失败时换另一个模型重试。
- 给实现任务附上检查命令（`checks`）后，子智能体结束时由 harness 自己运行白名单内的命令，并把 `checks: PASS/FAIL` 写进完成通知。
- 只有在 `XIEGENT_AUTO_REVIEW=on`（默认关闭）时，`backend`/`frontend` 的工作（在确定性的 `checks` 通过之后）和 `planner` 的工作（设计文档）才会由来自不同公司的两名审查者（A 和 B）并行审查，审查者不修改文件（默认表里的审查者是 Opus、Astra 和 Neon，完成实现的模型除外，B 也不能与该模型同属一家公司；没有 B 时由 A 单独审查，一名都不剩时会告知主智能体没有进行审查）。`[Nit]` 发现（轻微，不阻塞）只保留在完成通知里。只有合并后的 `[막음]` 发现（阻塞性发现的标记；标签保持韩文）会由 A 修复，然后经过 `checks` 和 B 对相关发现及改动行的复查，最多两轮，主智能体会收到 `PASS` 或剩余的阻塞原因（以 `BLOCKED` 开头的第一行会立即转达；中途报告不会）。默认关闭，此时全部实现完成后由一名审查者审查整个变更。没有审查就 commit、merge、cherry-pick 和 devops 委派会被阻止；用 `XIEGENT_END_REVIEW=off` 可以关闭。想要来自不同模型家族的审查，请使用 reviewer 任务的 `impl_model` 参数。
- 阻止高风险命令（force push、直接编辑已安装的副本等）。
- 把学到的内容和你的纠正存入记忆，遇到类似情况时调出。
- 如果记忆库有私有远程仓库，会在会话开始时拉取，与你其他电脑同步 Pi-Bolt 和包的版本，并在保存记忆后推送。它绝不会推送到公开仓库或未确认为私有的远程仓库，凭据需要你在每台电脑上运行 `/login`。
- 遮蔽工具输出中的密钥。
- 如果主智能体的提问（`ask_user`）没有时间限制，会加上10分钟。没有回答时，只按推荐选项推进可以撤销的工作；部署、删除、合并这类难以撤销的工作，则保留为待决策的请求。
- 备份每一轮改动的文件，工作完成时发送系统通知。
- 搜索文档和代码（context7、grep.app）。查询内容、你的 IP 地址以及客户端名称和版本会发送到这些外部服务。
- 子智能体超过5分钟没有任何输出时，会通知主智能体一次。
- 如果 `PATH` 中装有 `codegraph`，会在后台为 git 仓库准备本地图索引（关闭遥测）；`explore`、`debugger`、`planner` 和 `reviewer` 先用它追踪调用流程，不够用时再继续用 `grep`/`read`。
- 子智能体 `librarian` 使用网页搜索 `keenable_search`（Keenable）。设置了 `KEENABLE_API_KEY`（环境变量或 `~/.xiegent/secrets/web-search.env`）时用密钥调用（每月 100,000 次免费搜索），没有时使用无需密钥的端点（每个 IP 每小时 1,000 次），查询内容会发送给 Keenable。
- 在反思（Reflection）之后，自动把会话对话和你添加的资料（`raw/`）整理成记忆库的 `wiki/` 页面，并通过回忆（Recall）和 `memory` 工具再次找到它们（用 `XIEGENT_WIKI=off` 关闭）。

各项功能的行为、设置和关闭方法见 [docs/features.md](docs/features.md)。

## 按角色分配的模型

各角色的模型由 `config/role-model-table.json` 从你已登录的模型中选出。

- planner·backend·debugger·devops：GPT-6.2 Sol 和 Gemini 4 Neon 轮流担任，两者都不可用时使用 Claude Sonnet 5.6
- frontend·designer：Claude Sonnet 5.6（后备为 Gemini 4 Neon）
- reviewer：Claude Opus 5.6、GPT-6.3 Astra 和 Gemini 4 Neon 轮流担任，优先选择与实现模型不同公司的模型
- security-reviewer：Claude Fable 5.2（后备为 Claude Opus 5.6）
- explore·librarian·qa：DeepSeek V4.1 Flash Fast（困难任务使用 GPT-6.1 Terra）

在 `~/.pi/agent/xiegent-task.json` 中指定了其他模型的角色，以你的设置为准。Orca worker、机器人，以及表里无法决定的角色，使用下面的默认值（`config/xiegent-task.json`）。分数说明了为什么选这些默认值；每一列都是一家发布方给出的数字（2026-11-12 核对）。Vals 列用同一个 harness 测量所有模型，而 AA 列中每个模型使用的智能体和 effort 各不相同。

| 模型 | 角色 | Terminal-Bench 4.0（Vals） | Coding Agent Index（AA） |
|---|---|---|---|
| Claude Opus 5.6 | lead·planner·backend·reviewer·debugger（security-reviewer 的后备） | — | — |
| Claude Opus 5.5 | （旧版本，分数仅供参考） | 65.2 | 61.7 |
| Claude Fable 5.2 | security-reviewer | 65.2 | — |
| Claude Sonnet 5.6 | frontend·designer（planner·backend·reviewer·debugger·explore·librarian·devops·qa 的后备） | — | — |
| Claude Sonnet 5.5 | （旧版本，分数仅供参考） | 64.1 | 59.3 |
| DeepSeek V4.1 Flash (1017 build) | explore·librarian·devops·qa | 31.8 | 46.3 |

分数的来源、为什么不能只看分数，以及每个模型的设置和后备顺序见 [docs/models.md](docs/models.md)。

主会话和子会话会收到一份提示备忘，列出该会话所用模型常犯的错误（退到另一个模型的子智能体，会收到那个模型的备忘）。备忘内容在 [config/model-prompts.md](config/model-prompts.md)，每一行的依据（至少两个独立来源）在 [docs/model-prompts-evidence.md](docs/model-prompts-evidence.md)，用 `XIEGENT_MODEL_NOTES=off` 可以关闭。

## 需要你自己做的事

这里只列出智能体无法代你完成的事。需要时智能体会告诉你。

- 设计审批：智能体询问时回答。
- `/skill-drafts approve <name>`：安装智能体写好的技能草稿。
- `/xiegent-recommend-models`：更改登录后，重新查看角色到模型的推荐，只保存你同意的差异部分。
- `/rewind`：列出最近的几轮。`/rewind <number>` 会还原智能体在那一轮之后用 `edit`/`write` 改动的文件（确认后执行；通过 bash 改动的文件不包含在内）。

## 更新

再次运行上面安装部分中对应你操作系统的那一行命令，然后在 pi 中运行 `/reload`。

## 目录结构

<details>
<summary>文件夹和技能</summary>

| 路径 | 内容 |
|---|---|
| `extensions/` | 六个主要的扩展包（`package.json` 中的 `pi.extensions` 还注册了三个 Orca 辅助扩展和角色模型推荐）：`xiegent-task`、`xiegent-review`（redact·jev·warden·replycheck·continue）、`xiegent-memory`（memory·retro·skilldraft）、`xiegent-ux`（visual·clarify·notify·handoff）、`xiegent-guard`（longcall·gate·reads·design-gate·guardrails）、`xiegent-checkpoint`。角色提示词在 `extensions/xiegent-task/agents/` 中。`xiegent-guardrails` 会阻止在正在使用的检出目录（live checkout）中编辑，提供 `/readonly`，并在 push 之前做验证；`xiegent-replycheck` 会检查所选的回复语言和连续的权限提问。韩语模式下，会在以英文为主的工具结果末尾追加用韩语回复的提醒，每个模型请求最多一次。上面列表之外还有子模块：`xiegent-ux` 中的 bg（`bg_run`、`bg_stop`）和 git-lifecycle，`xiegent-guard` 中的 noninteractive 和 write-guard |
| `xiegent-agy` | Antigravity CLI（agy）的插件已拆分到单独的私有仓库 |
| `skills/accessibility/` | WCAG 2.2 无障碍审查与规范（addyosmani/web-quality-skills） |
| `skills/caveman-explore/` | 只读的代码定位：第一轮广泛搜索，只引用你实际读过的行（JuliusBrussee/caveman） |
| `skills/clarify/` | `/clarify`：只询问难以撤回的选择，然后执行 |
| `skills/delegation-brief/` | 子任务简报的简短格式（缺少的字段只会提示，不会被拒绝） |
| `skills/dev-team/` | 团队模式的流程 |
| `skills/diagnosing-bugs/` | 诊断缺陷和性能回退：先建立复现循环（测试、curl、CLI），再提出假设（mattpocock/skills） |
| `skills/device-qa/` | 用 adb 在真机和模拟器上运行 QA 检查清单；真实 iPhone 和 Android 的 Maestro 流程在 `flow.md` 中 |
| `skills/domain-modeling/` | 核对领域术语，并记录到术语表和设计决策（ADR）中（mattpocock/skills） |
| `skills/doubt-driven-development/` | 在重要决策定稿之前，用一个全新上下文的审查者尝试反驳它（addyosmani/agent-skills） |
| `skills/focus-lens/` | 对于东拉西扯的请求，先确定上层目标并收窄到一个关键变量，再执行 |
| `skills/guard-runtime-input-review/` | 审查因 shell 防护看到的原始文本与运行时参数不一致而造成的绕过（自研） |
| `skills/pr/` | PR 正文模板，包含图片、改动前后的证据以及能否撤销（mattpocock/skills） |
| `skills/prototype/` | 用完即弃的原型（逻辑或 UI），用来回答一个设计问题（mattpocock/skills） |
| `skills/retro/` | 用户纠正之后、动手修复之前，把复盘写入记忆（设置 `XIEGENT_RETRO=on` 时强制执行） |
| `skills/source-driven-development/` | 官方文档优先的来源顺序、引用规则，以及把获取到的内容当作数据对待（addyosmani/agent-skills） |
| `skills/tdd/` | 只在约定好的公开边界上测试的 TDD，每次循环一个测试、一次实现（mattpocock/skills） |
| `skills/visualize/` | 把数字对比、趋势和结构图呈现为独立的 HTML 页面 |
| `skills/wayfinder/` | 把一次会话装不下的大计划，变成一张地图和局部决策工单（mattpocock/skills） |
| `skills/writing-for-agents/` | 编写供智能体阅读的技能和指令文档的原则（mattpocock/skills） |
| `skills/xiegent-setup/` | 新安装的诊断、安装和首次使用指南（`/xiegent-setup` 命令负责私有仓库、模型推荐和额外技能的提问），带有 check.mjs 检查 |
| `config/` | 模型映射、始终生效的输出规则（i-have-adhd）、models.json 示例 |
| `docs/` | 提示词标准、评估、设计记录 |

共附带 33 个技能。`package.json` 的 `pi.skills` 默认注册了 24 个技能，其中只有 5 个（`code-review`、`pr`、`worklog`、`writing-for-agents`、`xiegent-setup`）出现在模型的技能说明列表里，其余 19 个技能用 `/<名称>` 直接调用，或在角色需要时读取。另外 9 个技能由 `/xiegent-setup` 选择性注册。默认列表之外的技能，当角色指令直接指向其文件时，仍然可以被读取。

子智能体启动时没有技能列表。取而代之的是，角色提示词用绝对路径指向对应的技能（debugger→diagnosing-bugs，backend·frontend→tdd，devops→pr，planner·reviewer→writing-for-agents，qa→device-qa，explore→caveman-explore，librarian→source-driven-development，designer→accessibility，security-reviewer→guard-runtime-input-review）。其他技能由主智能体按路径写进简报。

已归档的技能：review-page、check-my-project、visual-my-project 和 setup-project 很少被使用，已于 2026-11-17 移除；flow-device-qa 已并入 `skills/device-qa/flow.md`。要恢复其中一个，使用 `git checkout 9ff58c0 -- skills/<name>`，并从同一个提交中取回该技能自己的测试。

外部技能只取自可信来源（例如 `anthropics/skills`），固定到某个具体提交而不是远程引用，并复制到 `skills/<name>/`。在技能文件夹内（必要时也在 `NOTICE.md` 中）记录原仓库 URL、固定的提交 SHA 和许可证；如果有 `scripts/` 文件夹，导入前要自己通读完整的脚本。导入的技能还必须通过 `tests/skills-spec.test.mjs` 的规范检查。

</details>

第三方来源列在 `NOTICE.md` 中。

## 许可证

本仓库以 [Apache License 2.0](LICENSE) 发布（SPDX：`Apache-2.0`）。版权声明是 [LICENSE](LICENSE) 中的 `Copyright (c) 2026 inhyoe (https://github.com/inhyoe)`。通俗地说：

- **允许**：使用、修改和分发，包括个人、组织和公司的商业使用。
- **要求**：任何副本都要附带 [LICENSE](LICENSE)。如果你修改了某个文件，要注明；并保留现有的版权、专利、商标和署名声明（包括 [NOTICE.md](NOTICE.md)）。
- **商标**：除了说明作品出处之外，不得使用版权持有者（[inhyoe](https://github.com/inhyoe)）的名称或标志来背书或宣传。
- 这段说明只是摘要；确切条款以 [LICENSE](LICENSE) 的文本为准。

### 第三方材料

取自其他项目的材料保留其原有许可证，没有改为本仓库的 Apache-2.0。逐文件的清单在 [NOTICE.md](NOTICE.md) 中。完整的 MIT 文本在 NOTICE.md 中（ponytail、mattpocock/skills）以及部分技能文件夹的 `LICENSE.md` 里；其余的遵循各原仓库的许可证。

- **SUL-1.0**：取自 [code-yeongyu/oh-my-openagent](https://github.com/code-yeongyu/oh-my-openagent) 的智能体提示词（`explore`、`librarian`），以及 `xiegent-task` 和 `visualize` 的设计。SUL-1.0 把再分发限制在免费、非商业的使用范围内。
- **Apache-2.0**：[anthropics/skills](https://github.com/anthropics/skills)、[google/elephant-goldfish-model](https://github.com/google/elephant-goldfish-model)、[JuliusBrussee/caveman](https://github.com/JuliusBrussee/caveman)
- **MIT**：pi `examples/extensions/subagent`、[NousResearch/hermes-agent](https://github.com/NousResearch/hermes-agent)（worktree 隔离）、pi-warden（Ryan Gapac）、[ayghri/i-have-adhd](https://github.com/ayghri/i-have-adhd)、[obra/superpowers](https://github.com/obra/superpowers)、[github/spec-kit](https://github.com/github/spec-kit)、[Fission-AI/OpenSpec](https://github.com/Fission-AI/OpenSpec)、[DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail)、[addyosmani/agent-skills](https://github.com/addyosmani/agent-skills)、[addyosmani/web-quality-skills](https://github.com/addyosmani/web-quality-skills)、[mattpocock/skills](https://github.com/mattpocock/skills)
