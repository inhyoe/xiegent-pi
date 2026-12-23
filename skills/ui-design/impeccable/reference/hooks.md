# /impeccable hooks

Manage the **design detector hook** for the current project.

The hook runs the impeccable design detector on direct edits to design-relevant files (`.tsx`, `.jsx`, `.html`, `.vue`, `.svelte`, `.astro`, `.css`, `.scss`, `.sass`, `.less`, `.ts`, `.js`).

- **Claude Code, Codex, GitHub Copilot:** a post-tool-use hook pushes a short system reminder into context after the edit. Findings get a correction prompt, pending issues a re-nudge, clean UI-ish files a short ack unless quiet mode is on (`hook.quiet`). Plain `.ts`/`.js` are scanned but stay quiet unless something is found.
- **Cursor:** `preToolUse` checks proposed Write/Edit/Shell write content and denies only when the real detector finds an issue; the denial is visible to the agent as the tool error. Silent on clean writes.
- **Grok Build:** the same PostToolUse scan marks touched files, then findings surface on Stop `additionalContext`. Grok discards per-edit stdout, so expect no per-edit reminder. It also fires an observe-only Stop with `reason: "shutdown"` after `end_turn`; skip it and scan only `end_turn`.
- **Gemini:** installs session and completion hooks in `.gemini/settings.json`, merged into existing settings (comments tolerated; a commented file is backed up to `settings.json.bak` before rewrite; a file that is not valid JSON is left alone). No per-edit detector hook. `BeforeTool` only rewrites shell commands that run `build-phase`, and only on macOS and Linux; on Windows (PowerShell) no session id reaches the shell, so a comp build is not tied to the session and the completion reminder stays silent.

Two rule tiers: the per-edit hook surfaces only the immediate tier (mechanical, unambiguous: broken images, overflowing content, contrast and legibility failures, gradient text, glow shadows, design-system drift). Everything else (copy cadence, palette and typography taste, layout rhythm) waits for a deep pass on the `Stop` event, which runs the full rule set over every UI file touched in the session and reports remaining findings once, deduplicated against the per-edit pass; nothing left means a silent stop. `hook.perEditRules: "all"` in `.impeccable/config.json` restores the full set on every edit. The Stop deep pass is wired for Claude Code, Codex, and Grok Build. Cursor gets none (the pre-write gate covers it); GitHub Copilot's stop-style events do not feed context back, so it keeps the full detector per edit.

Hooks are mechanical. Reflexes no scanner catches live in [craft-floor.md](craft-floor.md), loaded before UI edits whether or not a hook is wired. A session with no automatic hook gets one `MANUAL_DETECTOR_REQUIRED` directive from `impeccable context` asking for a single detector run at the end.

## Config

This command toggles the hook **per project** by editing `.impeccable/config.json` (hook settings under `hook`, shared detector ignores under `detector`). Per-developer overrides, including install consent (`hook.consent`), live in the gitignored `.impeccable/config.local.json`. `hook.enabled: false` turns the hook off, `hook.quiet: true` silences clean/pending acks, `hook.auditLog` sets an NDJSON log path. Legacy env vars `IMPECCABLE_HOOK_DISABLED`, `IMPECCABLE_HOOK_QUIET`, `IMPECCABLE_HOOK_LOG` still work and override config.

`detector.extensions` declares server-side template files (Blade, Twig, ERB, Handlebars) the hook otherwise skips: one entry per extension, `{ "ext": ".blade.php", "engine": "html" }`. `engine` is `html` (markup templates, default) or `text` (JS/TS/CSS-like). Matching is against the end of the filename, so `.blade.php` and `.html.erb` work. Config only adds; the built-in list always applies.

Manual `sh "<skill-base-dir>/scripts/impeccable" detect` uses the same filters by default (`detector.ignoreRules`, `detector.ignoreFiles`, `detector.ignoreValues`, `detector.designSystem.enabled`); `hook.enabled` only controls automatic hooks. `sh "<skill-base-dir>/scripts/impeccable" detect --no-config ...` gives a raw run. `sh "<skill-base-dir>/scripts/impeccable" ignores ...` is direct CLI CRUD on the same ignores.

Supported harnesses and manifests: Claude Code (`.claude/settings.local.json`, gitignored so the hook stays machine-local; a hook moved into shared `settings.json` is honored in place), Codex (`.codex/hooks.json`), Cursor (`.cursor/hooks.json`), Grok Build (`.grok/hooks/impeccable.json`; requires `/hooks-trust` or `--trust`), GitHub Copilot (`.github/hooks/impeccable.json`, a team-shared committed file read by the Copilot CLI and the cloud agent), Gemini (`.gemini/settings.json`).

## Routing

The first argument is the action; default `status`.

| Action | What it does |
|---|---|
| `status` | Print current state, shared/local config paths, ignored rules / files / values, env override. |
| `on` | Set `enabled: true` in `.impeccable/config.json`, record local hook consent as accepted, and install/repair provider hook manifests when the skill is installed. |
| `off` | Set `enabled: false` in `.impeccable/config.json`. |
| `ignore-rule <id>` | Append `<id>` to `detector.ignoreRules`; for `overused-font`, requires `--all-values`. Suppresses the rule across the whole project. |
| `ignore-file <glob>` | Append `<glob>` to `detector.ignoreFiles`. Suppresses **every** rule for matching files. |
| `ignore-value <id> <value> [--shared] [--reason "..."]` | Append a rule/value suppression to shared `.impeccable/config.json`. |
| `ignore-value <id> <value> --local [--reason "..."]` | Append a private rule/value suppression to `.impeccable/config.local.json`. |
| `ignore-value <id> "*" --file <glob> [--file <glob>...]` | Turn one rule off in matching files only. Repeat `--file`, or use `--file=<glob>` / `--files=<glob>`. A bare `"*"` with no `--file` is refused: use `ignore-rule <id>` for project-wide. |
| `reset` | Delete the project config, dedup cache, and Cursor pending queue, and remove the hook's entries from every provider manifest `on` installs, the committed Copilot file included (a team-shared `settings.json` that `on` never writes is never touched). |

## Flow

1. Resolve the action from the user's argument (default `status`).
2. Run the admin script and pass its output through verbatim:

   ```bash
   sh "<skill-base-dir>/scripts/impeccable" hooks <action> [args...]
   ```

3. `off`: follow with "Done. New edits will not trigger the design hook in this project until you run `/impeccable hooks on`."
4. `on`: follow with "Done. The design hook will fire after the next Edit/Write on a UI file."
5. `ignore-value`, `ignore-file`, `ignore-rule`: print the script output only. Default scope is shared `.impeccable/config.json`; add `--local` only when the user explicitly asks for a private exception.
6. `status`: print the output; no commentary unless the user asked a follow-up.

## Triage findings

The hook never writes ignore config; every exception goes through `impeccable hooks`. Triage each finding:

- **Real design problem:** fix it. Never add an ignore to skip a fix or push a blocked write through.
- **Confident false positive or sanctioned exception:** persist the narrowest ignore yourself and disclose it in your reply. The bar is nameable evidence: an intentional demo or fixture, documentation of bad design, literal or domain-appropriate motion (a bouncing ball), or a choice the user confirmed. Put it in `--reason` as `"<who decided: evidence>"`; write "user confirmed" only when the user did.
- **Unsure:** leave the finding standing and ask the user once, in one line.

Self-serve stops at `ignore-value`; `ignore-file` and `ignore-rule` need the user's go-ahead. Prefer the narrowest exception:

- Finding shows an `ignore-value <rule> <value>` pair: pass it to `impeccable hooks ignore-value` with your `--reason` (shared config by default).
- Value-specific findings (`overused-font`, `bounce-easing`): `ignore-value` the specific value, never `ignore-rule overused-font` for one font.
- No value-specific command (e.g. `side-tab`): scope the rule to the file with `ignore-value <id> "*" --file <path>`; run `sh "<skill-base-dir>/scripts/impeccable" detect <path>` first to see what fires.
- `ignore-file <path>` only when the whole file is out of review scope (fixture, generated artifact, deliberate slop demo): it silences every rule, including future ones.
- `ignore-rule <id>` only when the user asks to suppress the whole rule project-wide; broad overused-font suppression is `ignore-rule overused-font --all-values`, only when the user asks to ignore overused fonts generally.
- Prefer config ignores (one reviewable place). Use an inline comment only when the waiver must travel with a single file that leaves the repo (exported standalone document, emailed HTML): `impeccable-disable <rule>` (whole file) or `impeccable-disable-line` / `impeccable-disable-next-line`, in any comment syntax, optional reason after `:` or `--`. The detector honors it by default; `--no-inline-ignores` or `--no-config` bypasses it.

Examples:

```bash
sh "<skill-base-dir>/scripts/impeccable" hooks ignore-value overused-font Inter --shared --reason "User confirmed Inter is intentional"
```

```bash
sh "<skill-base-dir>/scripts/impeccable" hooks ignore-value bounce-easing bounce-ball --shared --reason "Agent: literal ball-bounce animation, bounce easing is the subject"
```

```bash
sh "<skill-base-dir>/scripts/impeccable" hooks ignore-rule overused-font --all-values --reason "User asked to ignore overused fonts generally"
```

One rule in one file, for a file still worth reviewing otherwise:

```bash
sh "<skill-base-dir>/scripts/impeccable" hooks ignore-value design-system-font-size "*" --file "src/overlay/widget.js" --reason "Injected widget builds its own type scale; DESIGN.md's ramp describes the site"
```

A file out of scope entirely:

```bash
sh "<skill-base-dir>/scripts/impeccable" hooks ignore-file "src/legacy/Card.tsx"
```

## Constraints

- Never hand-edit `.impeccable/config.json` or `.impeccable/config.local.json` from this command; go through `impeccable hooks` so writes stay validated. One exception: `detector.extensions` has no admin action, so edit that one field in `.impeccable/config.json` directly when the user asks to cover a template stack, leaving the rest untouched.
- Do not edit the launcher or the binary behind `impeccable hook` and `impeccable hook-before-edit`; that is skill plumbing.
- Disabling stops Cursor's blocking and the other harnesses' reminders.
- The hook ships with the Impeccable skill and installs through the project-local manifests above. Codex: the user approves the hook via `/hooks` the first time. Cursor: confirm hooks are enabled under Settings -> Hooks. GitHub Copilot: the CLI loads `.github/hooks/impeccable.json` once it is committed to the repository's default branch; the cloud agent reads it from the repo directly.

## Failure modes

- Unreadable or malformed `.impeccable/config.json` or `.impeccable/config.local.json`: the hook ignores that file and uses remaining valid config/defaults; `impeccable hooks status` shows it as ignored.
- "Disable the hook" globally: lead with `/impeccable hooks off` (persistent per project; writes `hook.enabled: false`). `IMPECCABLE_HOOK_DISABLED=1` also works as a one-shot override that follows the shell.

<!-- Condensed by Xiegent. -->
