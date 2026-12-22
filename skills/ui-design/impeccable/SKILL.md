---
name: impeccable
description: "Design, redesign, audit or polish web and native UI, from landing pages and dashboards to components and forms. Cover UX, hierarchy, navigation, cognitive load, accessibility, responsive layout, performance, copy, onboarding, empty/error states, i18n, typography, spacing, themes, color, motion, visual effects and design tokens. Adapt, simplify, harden, extract, make bolder or quieter, add delight or iterate live in a browser. Not for non-UI work."
version: 4.5.2
user-invocable: true
argument-hint: "[shape · audit|critique · animate|bolder|colorize|delight|layout|overdrive|quieter|typeset · adapt|clarify|distill · harden|onboard|optimize|polish · init|document|extract|live|generate] [target]"
license: Apache 2.0
---
<!-- Modified for xiegent: condensed instructions and routing. -->

Build distinctive production UI, complete except for user-supplied assets. Bound all screenshots, scans, edits and rebuilds to one inspection (desktop + mobile together or all shipped device classes), one batch of fixes and at most one confirmation pass.

## Setup
1. From the project cwd run `sh "<skill-base-dir>/scripts/impeccable" context` once per session; add `--target <path>` for a named file/route. Replace `<skill-base-dir>` with this skill’s folder. Use the `sh` prefix for the POSIX wrapper even if the archive lost its executable bit; on Windows without sh use `scripts/impeccable.cmd`. The launcher uses a compatible local engine when available; if setup would need a download, get approval first or use step 2. Follow its PRODUCT.md, DESIGN.md, surface and native directives. In the same tool batch, read the command's reference (step 3) and, for a command that edits UI, [craft-floor](reference/craft-floor.md).
2. If refused or unavailable, before another tool call say “Context loading did not run; I’ll read the existing project context directly.” Read available PRODUCT.md and DESIGN.md directly; never invent context. Continue planning or editing with permitted tools.
3. The matching reference is the command's row below, or [new-work](reference/new-work.md) for new surfaces and redesigns; use the `.native.md` variant when context reports ios, android or adaptive. Inspect target and current UI. If unavailable, check committed goldens/fixtures against current tokens, CSS, components and assets; resolve conflicts and compare themes/variants.
4. Have [craft-floor](reference/craft-floor.md) read before any UI edit, even a minor one: in new-work, read it at its build step. Skip for planning only.

## This harness (pi)
References were written for other harnesses; here:
- Users type `/skill:impeccable <command>`; there is no `/impeccable` command, so tell users the `/skill:` form wherever a reference shows `/impeccable ...`. `npx impeccable ...` means `sh "<skill-base-dir>/scripts/impeccable" ...`.
- The structured question tool (`AskUserQuestion`) is `ask_user`; without it, ask in text and stop.
- The shipped `impeccable-*` agents (asset producer, finish reviewer, documenter, manual edit applier) are not installed: wherever a reference spawns one, follow its file in `reference/degraded/` inline. For critique's blind assessments A and B, use the `task` tool when you have it (two children in one call, each prompt naming `reference/critique.md` and its letter); otherwise run inline as the degraded run.
- No browser tool: take each reference's no-browser branch (`--open`). Run long waits such as `live-poll` with `bg_run` (it notifies on exit) or in the foreground with a bash timeout; never poll on a timer.
- Image generation: only when context reports `IMAGE_GEN_AVAILABLE`, or when `codemode` lists an image model and the user agrees to its cost; otherwise build code-led.
- No edit hooks: `hooks on` installs nothing that runs in pi. Follow `MANUAL_DETECTOR_REQUIRED` (one `detect` run at the end).
- The skill files are pinned by the xiegent package: on `UPDATE_AVAILABLE`, tell the user; never run `update`.

## How to design
- Explicit aesthetics (era, materials, fonts, palette) outrank generic pattern warnings. Keep documentary content, but never decorate with military, supremacist or hate emblems or stylizations; choose neutral motifs.
- Refinement preserves identity, behavior, copy and unrelated work. Ask before changing facts or adding claims. Redesign preserves product truth, content, function, constraints and native affordances, but replaces the old visual world and DESIGN.md. Judge visual evidence, not file presence; missing DESIGN.md alone does not mean greenfield.

## Modes
Choose by surface, not product; save only in its brief. **Persuade** (marketing, pricing): earn action with committed direction and real imagery where needed. **Operate** (tools, dashboards): prioritize tasks, scanning, consistency and native conventions. **Read** (docs, including indexes): structure for comprehension. **Experience** (galleries, portfolios): show the work first, recede around it. Read [operate](reference/operate.md) only when building or restyling an Operate or Read surface. The `mode-*.md` files repeat what `concept-seed` prints; read one only when that command could not run.

## Commands
| Command | Use | Reference |
|---|---|---|
| `craft [feature]` | Deprecated alias: an ordinary new-work request, with init first when PRODUCT.md is missing; never require it | [new-work.md](reference/new-work.md) |
| `shape [feature]` | Plan UX/UI before writing code | [shape.md](reference/shape.md) |
| `init` | Capture durable product context in PRODUCT.md | [init.md](reference/init.md) |
| `document` | Generate DESIGN.md from existing project code | [document.md](reference/document.md) |
| `extract [target]` | Pull reusable tokens and components into design system | [extract.md](reference/extract.md) |
| `critique [target]` | UX design review with heuristic scoring | [critique.md](reference/critique.md) |
| `audit [target]` | Accessibility, speed, responsive UI | [audit.md](reference/audit.md) · native: [audit.native.md](reference/audit.native.md) |
| `polish [target]` | Final quality pass before shipping | [polish.md](reference/polish.md) |
| `bolder [target]` | Amplify safe or bland designs | [bolder.md](reference/bolder.md) |
| `quieter [target]` | Tone down aggressive or overstimulating designs | [quieter.md](reference/quieter.md) |
| `distill [target]` | Strip to essence, remove complexity | [distill.md](reference/distill.md) |
| `harden [target]` | Production-ready: errors, i18n, edge cases | [harden.md](reference/harden.md) |
| `onboard [target]` | Design first-run flows, empty states, activation | [onboard.md](reference/onboard.md) |
| `animate [target]` | Add purposeful animations and motion | [animate.md](reference/animate.md) |
| `colorize [target]` | Add strategic color to monochromatic UIs | [colorize.md](reference/colorize.md) |
| `typeset [target]` | Improve typography hierarchy and fonts | [typeset.md](reference/typeset.md) |
| `layout [target]` | Fix spacing, rhythm, and visual hierarchy | [layout.md](reference/layout.md) |
| `delight [target]` | Add personality and memorable touches | [delight.md](reference/delight.md) |
| `overdrive [target]` | Push past conventional limits | [overdrive.md](reference/overdrive.md) |
| `clarify [target]` | Improve UX copy, labels, and error messages | [clarify.md](reference/clarify.md) |
| `adapt [target]` | Adapt for different devices and screen sizes | [adapt.md](reference/adapt.md) · native: [adapt.native.md](reference/adapt.native.md) |
| `optimize [target]` | Diagnose and fix UI performance | [optimize.md](reference/optimize.md) |
| `live` | Visual variant mode: pick elements in the browser, iterate on alternatives | [live.md](reference/live.md) |
| `generate [n] [action] [element]` | Browser variants of a named element, no picking | [generate.md](reference/generate.md) |

- No arguments: present the [routing menu](reference/routing.md); never auto-run. Workflow questions: [selection guide](reference/routing.md#workflow-questions).
- Explicit or clearly implied command: follow its reference (native version where provided); ask once if two fit. `teach` aliases `init`. `shape` owns discovery, using new-work only for visual-world and surface concepts.
- Otherwise use general design guidance. With no PRODUCT.md, initialize before new work or replacement, but refine existing code as context directs and offer init afterward. After init resume without re-running context; init loads native guidance for ios, android or adaptive.
- `sh "<skill-base-dir>/scripts/impeccable" pin <pin|unpin> <command>` toggles standalone shortcuts. Summarize results; relay error stderr verbatim.
- For `hooks <status|off|ignore-rule|ignore-file|ignore-value|reset>` (detector config and ignores) load [hooks](reference/hooks.md).
- For `doctor` or drift questions load [doctor](reference/doctor.md) to check project artifacts. Report `CONTEXT_STALE` as directed; never run doctor or repair without request, except `auto` changes on the next write.
