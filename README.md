[English](README.md) | [한국어](README.ko.md) | [日本語](README.ja.md) | [简体中文](README.zh-cn.md)

<h1 align="center"><img src="docs/images/hero.png" alt="Xiegent" width="900"></h1>

<p align="center">An extension bundle for pi. Ask for what you want and the agent plans, delegates, reviews and commits on its own. There are no commands to memorize.</p>

<p align="center">
<a href="https://github.com/inhyoe/xiegent-pi/actions/workflows/test.yml"><img src="https://github.com/inhyoe/xiegent-pi/actions/workflows/test.yml/badge.svg" alt="Tests"></a>
<a href="https://github.com/inhyoe/xiegent-pi/actions/workflows/codeql.yml"><img src="https://github.com/inhyoe/xiegent-pi/actions/workflows/codeql.yml/badge.svg" alt="CodeQL"></a>
<a href="NOTICE.md"><img src="https://img.shields.io/badge/license-Apache--2.0_%2B_SUL--1.0_parts-blue" alt="License: Apache-2.0 + SUL-1.0 parts"></a>
<a href="package.json"><img src="https://img.shields.io/badge/node-%3E%3D22.19-brightgreen" alt="Node.js 22.19 or later"></a>
</p>

<p align="center"><a href="#install-new-machine">Install</a> · <a href="#benchmarks">Benchmarks</a> · <a href="docs/features.md">Docs</a></p>

## Benchmarks

### Terminal-Bench 4.0 shadow-relay

<!-- headline:start -->
| shadow-relay | pi + xiegent | Claude Code + ECC |
|---|---|---|
| Result | pass | pass |
| Output tokens, lead + sub-agents | **81,463** <sub>4.7× fewer</sub> | 381,635 |
| Lead-session input tokens (cache included) | **1,490,609** <sub>2.7× fewer</sub> | 4,061,450 |
| Agent time | 1,644 s | 1,475 s |
| Models that responded | Claude Opus 5.5, Claude Sonnet 5.5, Muse, GPT-6.1 Sol | Claude Opus 5.5, Claude Sonnet 5.5 |
<!-- headline:end -->

<sub>Terminal-Bench 4.0 shadow-relay, same task, same lead model (Claude Opus 5.5), same task instructions. [How this was measured](#how-this-was-measured)</sub>

<p align="center"><img src="docs/images/bench-shadow-relay.png" alt="Output tokens and lead-session input tokens on Terminal-Bench 4.0 shadow-relay: pi + xiegent 81,463 and 1,490,609, Claude Code + ECC 381,635 and 4,061,450. Agent time 1,644 s and 1,475 s, both passed" width="900"></p>

<a id="how-this-was-measured"></a>
<details>
<summary>How this was measured</summary>

**The shadow-relay run above.** Terminal-Bench 4.0 `shadow-relay`, passed by both columns. It is the shadow-relay row of the official comparison below.

Same in both runs (7):
- Task: Terminal-Bench 4.0 `shadow-relay`
- Lead model: Claude Opus 5.5
- Thinking level: `reasoning_effort` xhigh
- Harness: harbor `feea734`
- Time limit: 7,200 s
- Task instruction text and container resources
- Run date: 2026-11-13

Different (2):
- Instruction prefix: The instruction prefixes had the same structure but used different role names. Each is one sentence placed before the task instruction that tells the lead to use planning, test-first implementation and review roles. The two prefix sentences are in the `prefixes` field of the data file.
- Models: each tool picked its models from its own settings. Models that responded: xiegent — Claude Opus 5.5, Claude Sonnet 5.5, Muse, GPT-6.1 Sol; ECC — Claude Opus 5.5, Claude Sonnet 5.5.

Versions: xiegent `b1776e1`, pi 1.5.2, Claude Code 2.1.323.

Token counts: output tokens add the lead and sub-agent sessions (xiegent 27,177 + 54,286, ECC 130,106 + 251,529). Input tokens are the harbor `AgentContext` value of the lead session in each run, cache included.

Why the headline has no cost: the xiegent `cost_usd` of this run is read by harbor from the lead pi session only and leaves out the sub-agent calls, while the ECC figure is the total, so the two use different bases.

Raw data: [`docs/benchmarks/terminal-bench-2026-11-13.json`](docs/benchmarks/terminal-bench-2026-11-13.json), the `pi-xiegent` and `claude-ecc` shadow-relay entries.

**Official comparison: six tasks.** Same lead model (Claude Opus 5.5), six Terminal-Bench 4.0 tasks, one run per task and column.

<p align="center"><img src="docs/images/bench-six-tasks.png" alt="Pass or fail on six Terminal-Bench 4.0 tasks, with the time limit of each group. pi + xiegent 3/6, Claude Code + ECC 2/6" width="900"></p>

<!-- bench:start -->
| Task | pi + xiegent | Claude Code + ECC |
|---|---|---|
| heat-pump-warranty | fail · 18 min | fail · 24 min |
| biped-contact-dynamics | **pass · 60 min** | fail (timed out) · 60 min |
| freecad-impeller | fail · 10 min | fail · 30 min |
| shadow-relay | pass · 27 min | pass · 25 min |
| intrastat-meldung | pass · 30 min | pass · 37 min |
| atrx-vep-crispr | fail · 17 min | fail · 19 min |
| **Passed** | **3/6** | **2/6** |
<!-- bench:end -->

Limits and how to read this:
- Six tasks, one run each, so this is not a statistical result.
- The first three (pilot) had a 3,600 s limit, the last three 7,200 s. Records marked invalid or held because of install or login problems are left out of the count.
- Models that responded across the six tasks: xiegent — Claude Opus 5.5, DeepSeek V4.1 Flash Fast, Claude Sonnet 5.5, Muse, GPT-6.1 Sol; ECC — Claude Opus 5.5, Claude Sonnet 5.5.
- Costs are not compared in this table: the xiegent `cost_usd` is read by harbor from the lead pi session only, while the ECC figure is the Claude Code total, so the two use different bases.
- Both columns used Claude Opus 5.5 as the lead model, xiegent commit `b1776e1`, run date 2026-11-13. Raw data: [`docs/benchmarks/terminal-bench-2026-11-13.json`](docs/benchmarks/terminal-bench-2026-11-13.json).

</details>

## Why xiegent

- **Plans when you ask.** Ask for a plan and it comes before any edit; larger designs go to the `planner` role.
- **Delegates by role.** It splits the work among sub-agents for design, implementation, review and research, each on the model assigned to its role, and retries with another model if one fails.
- **Reviewed before it commits.** Commit, merge and cherry-pick are blocked until a reviewer has checked the change, and the review can come from a different model family (`impl_model`).
- **Stops risky commands.** Force push and editing the installed copy directly are blocked.
- **Remembers corrections.** What it learned and what you corrected goes into memory, and it recalls that when a similar situation comes up.
- **Settles open questions with `/clarify`, hides secrets.** `/clarify <request>` reads the repository first and asks only about choices that are hard to undo or change the result. Secrets in tool output are masked.

## Requirements

- Official pi (default). Pi-Bolt is used only when you add `PI=pi-bolt` at install time.
- Node.js 22.19.0 or later, git
- Windows: Git for Windows (includes Git Bash). The config files are symlinked, so turn on Developer Mode (Settings > System > For developers) or open PowerShell as administrator.
- At least one model subscription. You do not need every provider in the table below (see 'With fewer subscriptions').

## Install (new machine)

On a first install you pick **English / 한국어** in the terminal. If xiegent is already installed or there is no interactive terminal, the saved language is used, and without a saved language it starts in Korean. Updates do not ask again.

- To set the install language in advance, on macOS and Linux replace `| bash` in the command below with `| XIEGENT_LANGUAGE=ko bash`. On Windows run `$env:XIEGENT_LANGUAGE = 'ko'` first in that PowerShell window. English is `en`. Reinstalling with this variable set overrides the saved language.
- After install, run `/xiegent-language en` or `/xiegent-language ko` in pi and open a **new session**. A running session keeps its language. Asking for another language for one answer or document does not change the default.
- The preference is saved in `xiegent-ui.json` under `PI_CODING_AGENT_DIR` (default `~/.pi/agent`). A malformed or linked file is not overwritten. Keep the original, check the path and file format, then retry. To go back, run the same command with the previous value.
- The choice covers only user-facing text and replies. Instructions between agents stay in English, and commands, paths, tool output and quoted text are not translated. If an existing personal instruction conflicts with the language, check that instruction yourself.

### 1. macOS and Linux

```bash
curl -fsSL https://raw.githubusercontent.com/inhyoe/xiegent-pi/main/scripts/get.sh | bash
```

### 2. Windows (PowerShell)

```powershell
irm https://raw.githubusercontent.com/inhyoe/xiegent-pi/main/scripts/get.ps1 | iex
```

### 3. Let an AI do it

Paste this one sentence to the AI agent you use.

```text
Install xiegent-pi by following https://raw.githubusercontent.com/inhyoe/xiegent-pi/main/docs/install-for-agents.md
```

### 4. Update

Run the same line again. If the install folder has uncommitted changes or cannot fast-forward, nothing is deleted: the script says why and stops.

The commands above clone the repository into `~/xiegent-pi` and run `install.sh`. If `pi` is missing, the script does not install Pi-Bolt even if it is present; it points you to the official pi install and stops.

<details>
<summary>Environment variables and what install.sh does</summary>

All of these are optional.
- `XIEGENT_DIR`: install folder (default `~/xiegent-pi`)
- `XIEGENT_REF`: branch or tag to fetch (default `main`)
- `PI`: executable to use (default `pi`; use `PI=pi-bolt` for Pi-Bolt)
- `XIEGENT_PRIVATE_REPO`: your private repository (`account/repo` or a URL). It is fetched only when `~/.xiegent/memory` does not exist, and brings memory and personal settings (writing style, model placement, personal packages, external skills, MCP). `/xiegent-setup` asks and does the same after install, so this variable is a manual path kept for compatibility.

On macOS and Linux pass it before `bash`, as in `curl -fsSL <url> | XIEGENT_PRIVATE_REPO=<account>/<repo> bash`. On Windows run `$env:XIEGENT_PRIVATE_REPO = '<account>/<repo>'` first.

`install.sh` does the following.
- Links `config/xiegent-task.json` (role-to-model mapping), `config/xiegent-memory.json`, `config/xiegent-clarify.json` and `config/APPEND_SYSTEM.md` into `~/.pi/agent`.
- Copies the example `models.json` only when none exists.
- Installs the pi packages listed in `config/packages.json` (such as `npm:pi-ask-user`).
- Registers this repository as a pi package.
- If `~/.xiegent/memory/overlay` exists, lays your personal settings over the public ones.

CI runs an isolated install smoke check on Linux, macOS and Windows.

</details>

### After install

1. Log in to the subscriptions you have, using the table below. For a ChatGPT subscription (Codex), run `/login openai-codex` in pi.
2. Restart pi or run `/reload`, then run `/xiegent-setup` (typing `/skill:xiegent-setup` gives the same flow). It asks in this order:
   1. Diagnosis: checks the install state.
   2. Private repository: only when `~/.xiegent/memory` does not exist, it asks `Do you have a private repository?`. If you do, it takes just the GitHub `account/repo` and fetches it with your gh login. It never asks for a token.
   3. Model recommendation: shows a role-to-model table for the subscriptions you are logged in to, and on approval saves only the differences to `~/.pi/agent/role-model-table.json`.
   4. Extra skills: installs only what you pick from the `Install extra skills?` checklist (9 skills and a Telegram bundle). `impeccable` downloads an external engine and sends a usage ping, so it is explained before you choose.

| Provider | Used for | Setup |
|---|---|---|
| `anthropic` | planner·backend·reviewer·debugger·security-reviewer·frontend·designer, and fallback for the nine roles other than frontend·designer (Sonnet 5.6·Opus 5.6) | `/login` in pi |
| `commandcode` | explore·librarian·devops·qa (DeepSeek V4.1 Flash Fast), memory reflection and tidying, Jev classification (task difficulty and light-request detection) | `/login` in pi. Without it, roles use `fallback` (Sonnet 5.6) and Jev moves to OpenCode Zen free models, then Vercel AI Gateway |

The roles in this table are the defaults of `config/xiegent-task.json`. Which model each role gets with your logins is under "Models by role".

With fewer subscriptions you have two options.
- Leave it as is. If a model from a provider you are not logged in to fails, the next model in that role's `fallback` list takes over.
- Match the roles to what you are logged in to. The model recommendation step of `/xiegent-setup` (or `/xiegent-recommend-models` after you change logins) picks logged-in models. To set it by hand, put only the differences in `~/.pi/agent/role-model-table.json` (and `~/.pi/agent/xiegent-task.json` if needed). Install links `xiegent-task.json` to the shipped file, so editing `config/xiegent-task.json` through the link stops updates. Remove the link, replace it with a new file holding only the keys you change, then edit ([details](skills/xiegent-setup/SKILL.md)). An empty `model` inherits the current session's model and thinking.

<details>
<summary>Google AI Ultra (Gemini 4)</summary>

To use Gemini 4 (Hydrogen, Neon, Carbon) with a personal Google AI Ultra subscription, run `/login google-ai-ultra` on official pi 1.9.0 or later. Pi is on Google's list of allowed apps and Pi-Bolt is not ([list](https://aistudio.google.com/docs/google-ai-plan-in-other-apps), pilot until 2027-01-09). Pi-Bolt cannot use this login until a Pi-Bolt-specific OAuth client approved by Google exists ([issue #381](https://github.com/opensec-git/Pi-Bolt/issues/381), open as of 2026-12-16). [PR #380](https://github.com/opensec-git/Pi-Bolt/pull/380), which earlier tried to move this login to Pi-Bolt, was closed without being merged on 2026-12-10. Until then official pi is recommended. Using pi's login in Pi-Bolt may get access to this feature blocked permanently under Google's policy.

</details>

## First request

Talk to pi as usual. For example: `Summarize this repository's structure in one paragraph`

- To settle open questions first, put `/clarify` before the request. It asks only about choices that are hard to undo or change the result.
- To see a plan before any edit, ask for the plan first.
- While sub-agents run, one progress line each appears under the input box. Press `↓` on an empty input box to open the agent list.
- When the work finishes, you get an OS notification.

## Switches

<details>
<summary>Environment variables that turn features off</summary>

| To turn off | Environment variable |
|---|---|
| OS notification when work finishes or a question is asked | `XIEGENT_NOTIFY=off` |
| Turn on the forced retrospective save after a correction (off by default) | `XIEGENT_RETRO=on`, or `"enabled": true` in `~/.pi/agent/xiegent-retro.json` (a non-empty `XIEGENT_RETRO` wins) |
| Turn on automatic per-task review (off by default) | `XIEGENT_AUTO_REVIEW=on` |
| The end-review gate that blocks commit, merge, cherry-pick and devops delegation without a review | `XIEGENT_END_REVIEW=off` |
| Correction of the reply language and chained permission questions | `XIEGENT_REPLYCHECK=off` |
| 3-tier rules, received only by the Orca window lead (mode B): Orca `claude` and `antigravity` worker placement, `config/three-tier.md`. The role files the T2 `claude` workers follow (`~/.claude/agents/<role>.md`) are made by the Xiegent-Agy plugin and only read by Xiegent-Pi. If you installed only Xiegent-Pi these files are absent and every role runs as T1 (`task`) | `XIEGENT_THREE_TIER=off` |
| Length check on agy (`antigravity`) worker briefs (a `--spec-file` over 800 UTF-16 units is replaced by a short brief plus a full-text file, and a long inline `--spec` is blocked) | `XIEGENT_AGY_SPEC=off` |
| Automatic wiki (ai-docs) updates from session conversation and material | `XIEGENT_WIKI=off` |

Set environment variables before starting pi. On macOS and Linux put `export XIEGENT_NOTIFY=off` in your shell config file; on Windows run `setx XIEGENT_NOTIFY off`, then restart pi. How to turn off the other features is in [docs/features.md](docs/features.md).

</details>

## What it does automatically

- Splits the work and hands it to sub-agents (design, implementation, review, research), and retries with another model if one fails.
- When you attach a check command (`checks`) to an implementation task, the harness itself runs allow-listed commands when the child finishes and puts `checks: PASS/FAIL` in the completion notice.
- Only when `XIEGENT_AUTO_REVIEW=on` (off by default), `backend`/`frontend` work (after the deterministic `checks` pass) and `planner` work (design documents) is reviewed in parallel, without edits, by two reviewers from different companies, A and B (the default table's reviewers are Opus, Astra and Neon, without the model that did the work, and B is never from that model's company; with no B, A reviews alone, and if none is left the lead is told that no review ran). `[Nit]` findings (minor, not blocking) stay in the completion notice only. Only the merged `[막음]` findings (the marker for a blocking finding; the label stays in Korean) are fixed by A, then go through `checks` and B's re-check of the relevant findings and changed lines at most twice, and the lead gets `PASS` or the remaining blocking reasons (a first line of `BLOCKED` is passed on at once; interim reports are not). By default it is off, and once all implementation is done one reviewer reviews the whole change. Commit, merge, cherry-pick and devops delegation without a review are blocked; turn that off with `XIEGENT_END_REVIEW=off`. For a review from a different model family use the reviewer task's `impl_model` argument.
- Blocks risky commands (force push, editing the installed copy directly, and so on).
- Saves what it learned and what you corrected into memory, and recalls it when a similar situation comes up.
- If the memory store has a private remote, pulls it at session start, syncs Pi-Bolt and package versions with your other PCs, and pushes after saving memory. It never pushes to a public repository or a remote not confirmed private, and you run `/login` on each PC for credentials.
- Masks secrets in tool output.
- If a lead question (`ask_user`) has no time limit, adds 10 minutes. With no answer it proceeds only with what can be undone, using the recommended option; hard-to-undo work such as deploy, delete and merge is left as a decision request.
- Backs up files changed each turn and sends an OS notification when the work finishes.
- Searches docs and code (context7, grep.app). The query, your IP address, and the client name and version go to those external services.
- Notifies the lead once if a sub-agent produces no output for more than 5 minutes.
- If `codegraph` is installed on your `PATH`, prepares a local graph index of the git repository in the background (telemetry off); `explore`, `debugger`, `planner` and `reviewer` use it first to trace call flow, then continue with `grep`/`read` if it falls short.
- The sub-agent `librarian` uses the web search `keenable_search` (Keenable). With `KEENABLE_API_KEY` (environment variable or `~/.xiegent/secrets/web-search.env`) it calls with the key (100,000 free searches a month), without it with the keyless endpoint (1,000 per hour per IP), and the query goes to Keenable.
- Right after Reflection, tidies the session conversation and material you added (`raw/`) into memory-store `wiki/` pages automatically, and finds them again through Recall and the `memory` tool (turn off with `XIEGENT_WIKI=off`).

Per-feature behavior, settings and how to turn each off are in [docs/features.md](docs/features.md).

## Models by role

`config/role-model-table.json` picks the model of each role from the models you are logged in to.

- planner, backend, debugger, devops: GPT-6.2 Sol and Gemini 4 Neon take turns; Claude Sonnet 5.6 when neither can run
- frontend, designer: Claude Sonnet 5.6 (fallback Gemini 4 Neon)
- reviewer: Claude Opus 5.6, GPT-6.3 Astra and Gemini 4 Neon take turns; a company other than the implementation's goes first
- security-reviewer: Claude Fable 5.2 (fallback Claude Opus 5.6)
- explore, librarian, qa: DeepSeek V4.1 Flash Fast (GPT-6.1 Terra for hard tasks)

A role you gave another model in `~/.pi/agent/xiegent-task.json` keeps your setting. Orca workers, bots and roles the table cannot decide use the defaults below (`config/xiegent-task.json`). The scores are why those defaults were chosen; each column is one publisher's figure (checked 2026-11-12). The Vals column measures every model with the same harness, while in the AA column the agent and effort differ per model.

| Model | Roles | Terminal-Bench 4.0 (Vals) | Coding Agent Index (AA) |
|---|---|---|---|
| Claude Opus 5.6 | Lead·planner·backend·reviewer·debugger (fallback for security-reviewer) | — | — |
| Claude Opus 5.5 | (previous version, scores for reference) | 65.2 | 61.7 |
| Claude Fable 5.2 | security-reviewer | 65.2 | — |
| Claude Sonnet 5.6 | frontend·designer (fallback for planner·backend·reviewer·debugger·explore·librarian·devops·qa) | — | — |
| Claude Sonnet 5.5 | (previous version, scores for reference) | 64.1 | 59.3 |
| DeepSeek V4.1 Flash (1017 build) | explore·librarian·devops·qa | 31.8 | 46.3 |

Where the scores come from, why scores alone did not decide, and per-model setup and fallback order are in [docs/models.md](docs/models.md).

The lead and sub-sessions get a caution note listing what that session's model often gets wrong (a sub-agent that falls back to another model gets that model's note). The notes are in [config/model-prompts.md](config/model-prompts.md), the evidence for each line (at least two independent sources) is in [docs/model-prompts-evidence.md](docs/model-prompts-evidence.md), and `XIEGENT_MODEL_NOTES=off` turns them off.

## What you do yourself

Only what the agent cannot do for you is listed. The agent tells you when it is needed.

- Design approval: answer when the agent asks.
- `/skill-drafts approve <name>`: installs a skill draft the agent wrote.
- `/xiegent-recommend-models`: after changing logins, review the role-to-model recommendation again and save only the differences you approve.
- `/rewind`: lists recent turns. `/rewind <number>` restores the files the agent changed with `edit`/`write` after that turn (runs after confirmation; files changed through bash are not included).

## Update

Run the one-line command for your OS from the install section above again, then run `/reload` in pi.

## Layout

<details>
<summary>Folders and skills</summary>

| Path | Contents |
|---|---|
| `extensions/` | Six main extension bundles (`pi.extensions` in `package.json` also registers three Orca helpers and role-model recommendation): `xiegent-task`, `xiegent-review`(redact·jev·warden·replycheck·continue), `xiegent-memory`(memory·retro·skilldraft), `xiegent-ux`(visual·clarify·notify·handoff), `xiegent-guard`(longcall·gate·reads·design-gate·guardrails), `xiegent-checkpoint`. Role prompts are in `extensions/xiegent-task/agents/`. `xiegent-guardrails` blocks edits in the live checkout, provides `/readonly` and verifies before push; `xiegent-replycheck` checks the selected reply language and chained permission questions. In Korean mode it appends a Korean-reply reminder to the end of mostly-English tool results at most once per model request. There are submodules not in that list: bg (`bg_run`, `bg_stop`) and git-lifecycle in `xiegent-ux`, noninteractive and write-guard in `xiegent-guard` |
| `xiegent-agy` | The plugin for the Antigravity CLI (agy) was split into a separate private repository |
| `skills/accessibility/` | WCAG 2.2 accessibility review and spec (addyosmani/web-quality-skills) |
| `skills/caveman-explore/` | Read-only code location: cast a wide search on the first turn and cite only lines you read (JuliusBrussee/caveman) |
| `skills/clarify/` | `/clarify`: ask only about choices that are hard to reverse, then run |
| `skills/delegation-brief/` | Short form for sub-task briefs (a missing field is noted, never rejected) |
| `skills/dev-team/` | Team-mode procedure |
| `skills/diagnosing-bugs/` | Bug and performance-regression diagnosis that builds a reproduction loop (test, curl, CLI) before hypotheses (mattpocock/skills) |
| `skills/device-qa/` | Runs a QA checklist on real devices and emulators with adb; Maestro flows for real iPhone and Android are in `flow.md` |
| `skills/domain-modeling/` | Validates domain terms and records them in a glossary and design decisions (ADR) (mattpocock/skills) |
| `skills/doubt-driven-development/` | Tries to refute an important decision with a fresh-context reviewer before it is final (addyosmani/agent-skills) |
| `skills/focus-lens/` | For meandering requests, sets the parent goal and narrows to one key variable before running |
| `skills/guard-runtime-input-review/` | Reviews bypasses caused by the difference between a shell guard's raw text and runtime arguments (own) |
| `skills/pr/` | PR body template with pictures, before/after evidence and whether it can be undone (mattpocock/skills) |
| `skills/prototype/` | Throwaway prototype (logic or UI) that answers one design question (mattpocock/skills) |
| `skills/retro/` | After a user correction and before fixing, writes a retrospective into memory (`XIEGENT_RETRO=on` enforces it) |
| `skills/source-driven-development/` | Official-docs-first source order, citation rules, and treating fetched content as data (addyosmani/agent-skills) |
| `skills/tdd/` | TDD that tests only at agreed public boundaries and repeats one test, one implementation (mattpocock/skills) |
| `skills/visualize/` | Shows number comparisons, trends and structure diagrams as standalone HTML pages |
| `skills/wayfinder/` | Turns a plan too large for one session into a map and local decision tickets (mattpocock/skills) |
| `skills/writing-for-agents/` | Principles for writing skills and instruction documents that agents read (mattpocock/skills) |
| `skills/xiegent-setup/` | Diagnosis, install and first-use guide for new installs (the `/xiegent-setup` command handles the private-repository, model-recommendation and extra-skill questions), with a check.mjs check |
| `config/` | Model mapping, always-on output rules (i-have-adhd), models.json example |
| `docs/` | Prompt standards, evaluations, design records |

33 skills ship. Of the 24 skills registered by default in `pi.skills` of `package.json`, 5 appear in the model's skill description list (`code-review`, `pr`, `worklog`, `writing-for-agents`, `xiegent-setup`), and the 19 skills left are called directly as `/<name>` or read when a role needs them. The other 9 skills are registered optionally in `/xiegent-setup`. A skill outside the default list can still be read when a role instruction points to its file directly.

Child agents start without a skill list. Instead, the role prompt points to the matching skill by absolute path (debugger→diagnosing-bugs, backend·frontend→tdd, devops→pr, planner·reviewer→writing-for-agents, qa→device-qa, explore→caveman-explore, librarian→source-driven-development, designer→accessibility, security-reviewer→guard-runtime-input-review). The lead puts any other skill into the brief by path.

Archived skills: review-page, check-my-project, visual-my-project and setup-project were rarely used and were removed on 2026-11-17, and flow-device-qa was merged into `skills/device-qa/flow.md`. To bring one back use `git checkout 9ff58c0 -- skills/<name>`, and fetch that skill's own tests from the same commit.

External skills are taken only from trusted sources (for example `anthropics/skills`), pinned to a specific commit instead of a remote reference, and copied into `skills/<name>/`. Record the original repository URL, pinned commit SHA and license inside the skill folder (and in `NOTICE.md` when needed), and if there is a `scripts/` folder, read the full scripts yourself before importing. An imported skill must also pass the `tests/skills-spec.test.mjs` spec check.

</details>

Third-party sources are listed in `NOTICE.md`.

## License

This repository is released under the [Apache License 2.0](LICENSE) (SPDX: `Apache-2.0`). The copyright notice is `Copyright (c) 2026 inhyoe (https://github.com/inhyoe)` in [LICENSE](LICENSE). In plain terms:

- **Allowed**: use, modification and distribution, including commercial use by individuals, organizations and companies.
- **Required**: keep [LICENSE](LICENSE) with any copy. If you changed a file, say so, and keep the existing copyright, patent, trademark and attribution notices (including [NOTICE.md](NOTICE.md)).
- **Trademarks**: do not use the name or marks of the copyright holder ([inhyoe](https://github.com/inhyoe)) for endorsement or promotion beyond describing where the work comes from.
- This explanation is only a summary; the text of [LICENSE](LICENSE) decides the exact terms.

### Third-party material

Material taken from other projects keeps its original license and was not changed to this repository's Apache-2.0. A per-file list is in [NOTICE.md](NOTICE.md). The full MIT text is in NOTICE.md (ponytail, mattpocock/skills) and in the `LICENSE.md` of some skill folders; the rest follows the license of each original repository.

- **SUL-1.0**: the agent prompts taken from [code-yeongyu/oh-my-openagent](https://github.com/code-yeongyu/oh-my-openagent) (`explore`, `librarian`), and the designs of `xiegent-task` and `visualize`. SUL-1.0 limits redistribution to free, non-commercial use.
- **Apache-2.0**: [anthropics/skills](https://github.com/anthropics/skills), [google/elephant-goldfish-model](https://github.com/google/elephant-goldfish-model), [JuliusBrussee/caveman](https://github.com/JuliusBrussee/caveman)
- **MIT**: pi `examples/extensions/subagent`, [NousResearch/hermes-agent](https://github.com/NousResearch/hermes-agent) (worktree isolation), pi-warden (Ryan Gapac), [ayghri/i-have-adhd](https://github.com/ayghri/i-have-adhd), [obra/superpowers](https://github.com/obra/superpowers), [github/spec-kit](https://github.com/github/spec-kit), [Fission-AI/OpenSpec](https://github.com/Fission-AI/OpenSpec), [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail), [addyosmani/agent-skills](https://github.com/addyosmani/agent-skills), [addyosmani/web-quality-skills](https://github.com/addyosmani/web-quality-skills), [mattpocock/skills](https://github.com/mattpocock/skills)
