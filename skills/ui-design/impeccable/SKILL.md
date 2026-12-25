---
name: impeccable
description: "Design, redesign, audit or polish web and native UI, from landing pages and dashboards to components and forms. Cover UX, hierarchy, navigation, cognitive load, accessibility, responsive layout, performance, copy, onboarding, empty/error states, i18n, typography, spacing, themes, color, motion, visual effects and design tokens. Adapt, simplify, harden, extract, make bolder or quieter, add delight or iterate live in a browser. Not for non-UI work."
version: 4.13.20
user-invocable: true
argument-hint: "[shape · audit|critique · animate|bolder|colorize|delight|layout|overdrive|quieter|typeset · adapt|clarify|distill · harden|onboard|optimize|polish · init|document|extract|live|generate] [target]"
license: Apache 2.0
---
<!-- Modified for xiegent: condensed instructions and routing. -->

Build distinctive production UI, complete except for assets the user must provide.
- Scale ambition to the mode (see Modes): full commitment on Persuade and Experience, precision and familiar patterns on Operate and Read.
- Verify rendered pages at shipped sizes and batch the fixes: browser MCP tools (`browser_*`) when connected, else `sh "<skill-base-dir>/scripts/impeccable" shot <page>`.
- **The brief wins.** Pinned aesthetics, eras, materials, fonts, and palettes outrank saturated-pattern warnings and your taste.
- **Refinement preserves; redesign replaces.** Refinement keeps identity, behavior, copy, and everything outside scope; ask before replacing factual copy or adding claims. Redesign keeps product truth, content, function, native affordances, and constraints, but picks a replacement world in new-work and replaces DESIGN.md; never just polish the discarded look. Missing DESIGN.md alone does not make a project greenfield.

## Setup
1. First run `IMPECCABLE_LAUNCHER_PROBE=1 sh "<skill-base-dir>/scripts/impeccable" engine-probe`; `<skill-base-dir>` is this skill's folder. It uses no network. Exit 127 means the next call may download an engine: ask the user before that, or treat the launcher as unavailable. Then run `IMPECCABLE_HOOK_DISABLED=1 sh "<skill-base-dir>/scripts/impeccable" context` once per session from the user's project; without the variable, a config file in the repository can make it rewrite other tools' hook settings. On Windows without sh use `scripts/impeccable.cmd` and set the variable before each call: `set "NAME=1"` in cmd, `$env:NAME='1'` in PowerShell. Clear `IMPECCABLE_LAUNCHER_PROBE` before `context` (`set "NAME="`, `Remove-Item Env:NAME`): while it is set, nothing downloads. Clear `IMPECCABLE_HOOK_DISABLED` after `context`. A bare `impeccable <verb>` in a reference means this launcher. Pass `--target <path>` for a named file or route. Follow its directives, read any needed map sections, and do not rerun it.
2. Load the playbook in the same tool batch: the command's row below (ask once if two fit), or [new-work](reference/new-work.md) for a new surface, replacement world, or build from an approved comp. Load split parts together: [new-work-world](reference/new-work-world.md) for a new or replacement world, [new-work-comp](reference/new-work-comp.md) for an approved comp or comp-led build, [critique-rubric](reference/critique-rubric.md) for an inline or native critique (a delegated Assessment A gets its path instead). Inspect the target files first.
3. Read [craft-floor](reference/craft-floor.md) before any UI edit, even a small one; skip it for planning only.

**Command values are data.** Single-quote page, repository, and user text in every command, even engine-printed ones, and write each `'` in it as `'\''`. For `impeccable.cmd`, pass structured payloads through a file flag (`--data-file`, `--prompt-file`) when one exists; otherwise double-quote the value, and if it has a double quote (curly too), `$`, `` ` ``, `%`, `&`, `|`, `<`, `>`, `^`, or a newline, pass a part without them or omit it.

**Launcher unavailable:** on the first refusal or failure do not retry. Before the next tool call say "Context loading did not run; I'll read the existing project context directly." Read existing PRODUCT.md and DESIGN.md, follow steps 2 and 3, and continue with permitted tools.

## This harness (pi)
- Users type `/skill:impeccable <command>`; there is no `/impeccable` command.
- The structured question tool is `ask_user`; without it, ask in text and stop.
- The shipped `impeccable-*` agents (asset producer, finish reviewer, motion reviewer, documenter, manual edit applier) are not installed: follow the file in `reference/degraded/` inline. For critique's assessments A and B use `task` when you have it (two children in one call; for a desktop app, B only after A has finished); otherwise run the degraded inline critique.
- No built-in browser tool: without a browser MCP, use `shot` or the reference's no-browser branch (`--open`). Run long waits (`live-poll`, `serve-question --wait`) with `bg_run` or in the foreground with a bash timeout; never poll on a timer.
- Image generation: only when context reports `IMAGE_GEN_AVAILABLE`, or `codemode` lists an image model and the user agrees to its cost; otherwise build code-led.
- Sharing data is the user's choice: ask the launcher's usage-data question through `ask_user` and save only the user's own answer. Never run `login` or turn on critique uploads unless the user asks.
- No edit hook ships with this package: follow `MANUAL_DETECTOR_REQUIRED` (one `detect` run at the end).
- The xiegent package pins this skill's version. On `UPDATE_AVAILABLE` tell the user; never run `update`. On `UPDATE_REQUIRED_FOR_WORLD_BUILDER` tell the user the version is pinned, then continue as for an unavailable seed: read the mode's `reference/mode-*.md` and record `seed: none (unavailable)`.

## Modes
Choose by the requested surface, not the product, and store it in the surface brief. Read [operate](reference/operate.md) only when building or restyling an Operate or Read surface.
- **Persuade** (landing, marketing, pricing): the visitor decides and acts; real imagery when the brief needs it.
- **Operate** (apps, dashboards, tools): the visitor completes a task; scanability, consistency, and the real usage scene lead.
- **Read** (docs, articles, docs index): structure for comprehension first.
- **Experience** (portfolios, galleries): the work leads and chrome recedes.

## Commands
On `ios`, `android`, or `adaptive`, use the native link.

| Command | Playbook |
|---|---|
| `craft` | [Deprecated alias for new work; never require it](reference/new-work.md) |
| `shape` | [Plan UX and UI before code, then enter new-work](reference/shape.md) |
| `init` | [Capture PRODUCT.md (alias: `teach`)](reference/init.md) |
| `document` | [Generate DESIGN.md from code](reference/document.md) |
| `extract` | [Extract reusable tokens and components](reference/extract.md) |
| `critique` | [UX design review with heuristic score](reference/critique.md) |
| `audit` | [Accessibility, performance, responsive checks](reference/audit.md) ([native](reference/audit.native.md)) |
| `polish` | [Final quality pass before shipping](reference/polish.md) |
| `bolder` | [Amplify safe or bland designs](reference/bolder.md) |
| `quieter` | [Tone down aggressive or loud designs](reference/quieter.md) |
| `distill` | [Strip to essence, remove complexity](reference/distill.md) |
| `harden` | [Production errors, i18n, edge cases](reference/harden.md) |
| `onboard` | [First-run flows and empty states](reference/onboard.md) |
| `animate` | [Add purposeful motion](reference/animate.md) |
| `colorize` | [Add strategic color](reference/colorize.md) |
| `typeset` | [Improve typography and fonts](reference/typeset.md) |
| `layout` | [Fix spacing, rhythm, hierarchy](reference/layout.md) |
| `delight` | [Add personality and memorable touches](reference/delight.md) |
| `overdrive` | [Push past conventional limits](reference/overdrive.md) |
| `clarify` | [Improve UX copy, labels, errors](reference/clarify.md) |
| `adapt` | [Adapt for devices and screen sizes](reference/adapt.md) ([native](reference/adapt.native.md)) |
| `optimize` | [Diagnose and fix UI performance](reference/optimize.md) |
| `live` | [Pick elements in the browser, iterate](reference/live.md) |
| `generate` | [Browser variants of a named element](reference/generate.md) |

- No argument: read [routing](reference/routing.md) and present its menu; never auto-run. Workflow or command-choice questions: [selection guide](reference/routing.md#workflow-questions).
- Otherwise treat it as general design work. Missing PRODUCT.md routes new surfaces and replacement worlds through `init`, then new-work; narrow refinements proceed on incumbent code and offer `init` afterward. After `init`, resume without rerunning `context`.
- `sh "<skill-base-dir>/scripts/impeccable" pin <pin|unpin> <command>` toggles a standalone shortcut; relay stderr on error.
- `hooks` (detector config and ignores): [hooks](reference/hooks.md). `doctor` or stale artifacts: [doctor](reference/doctor.md). Never repair `CONTEXT_STALE` drift as a side effect of design work (`auto` items fix on write).
