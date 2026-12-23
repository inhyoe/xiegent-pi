Report and repair drift between this project's Impeccable artifacts and what the installed version reads: PRODUCT.md, DESIGN.md and its `.impeccable/design.json` sidecar, `.impeccable/config.json`, persisted surface briefs, and the design hook.

Maintenance, not design: redesign nothing, open no files outside those the report names, run no other command as a side effect.

## Three kinds of drift

- **Tool version**: installed skill older than published. `impeccable context` reports `UPDATE_AVAILABLE` at boot; the xiegent package pins the skill files, so tell the user; never update. Not this command's job.
- **Schema drift**: an artifact written by an older Impeccable (fields nothing reads, newly expected fields, files in retired locations). Mechanical; this command repairs most of it.
- **Truth drift**: code moved on, the document no longer describes it. No file comparison settles it. `document` owns DESIGN.md, `init` owns PRODUCT.md; hand them a specific gap, not a vague suspicion.

## Step 1: Run the pass

```
sh "<skill-base-dir>/scripts/impeccable" doctor --json
```

Add `--target <path>` when the user named a workspace, file or route in a monorepo (otherwise the report covers the repo root, often the wrong project).

Output: `findings` (each with `id`, `artifact`, `path`, `severity`, `summary`, `fix`) and, in a monorepo, `workspaces` with each app's product and design resolution. `ruleRegistryAvailable: false` means ignored rule ids couldn't be validated; say so rather than implying the list is clean. An empty `findings` array is the good outcome: say so in one line and stop.

## Step 2: Act by severity

Severity says what should happen, not how bad it is. Report all three groups in one pass; findings are not errors and the command doesn't fail on them.
- **`auto`**: no decision needed. Run `sh "<skill-base-dir>/scripts/impeccable" doctor --fix` once, report what it moved in one line. Don't ask permission before or after.
- **`mention`**: the user should know, nothing to decide now. One sentence per finding with its offered fix.
- **`route`**: needs a specific command. Name it and the gap it closes; run it only if the user asks in this turn (`init` and `document` are conversations, not unattended repairs).

## Step 3: Deprecated fields are binding

A deprecated-field finding (`## Register` is the current one) is not a style note. Treat the field as absent for every decision from here on, whatever its value, and offer to delete the section. Keeping it "just in case" lets a retired axis keep steering output.

## Step 4: Don't overclaim on truth drift

- `design-md-drift` counts commits to the visual source directories since DESIGN.md was last edited; a count is not a contradiction. Report the number and what it measures; if the user wants to know whether the document is wrong, read DESIGN.md against current tokens and components and answer from that. Never call it stale because the number is large.
- `workspace-context-inherited`: inheritance is designed behavior. Whether one product record truthfully describes several apps is for the user to say, not a defect.

## Monorepo notes

- `workspace-platform-native-evidence` matters most: a workspace with native build files inheriting a root record that resolves to web gets web guidance for good and never loads [ios.md](ios.md) or [android.md](android.md). Repair: a child PRODUCT.md in that workspace (one inherited record can't hold two platforms).
- `config-project-roots-match-nothing`: every `projectRoots` glob missed, so the repo root silently stands in as the active project (usually a renamed workspace directory). Report the patterns and ask which directories they should name.
- `config-invalid-build-path` / `config-build-path-unset`: both concern `buildPath` in `.impeccable/config.json` (or the gitignored `.impeccable/config.local.json`, which wins for that developer). It holds `comp` or `code` and sets whether new Persuade and Experience surfaces are built from a generated comp or straight in code; Operate and Read surfaces are code-led regardless. An unread value doesn't fall back to the opposite path, so a project meaning `code` has been building comp-led: report the exact value. The unset finding fires only where a project has done direction work and never recorded a preference; make the offer only when image generation exists in your tool surface, otherwise there is nothing to choose or say.
- Use the `workspaces` table to show which apps carry their own context, which inherit, and which have none before proposing any change.

## Opting out of the boot check

`impeccable context` reports the cheap subset of these findings at session start, throttled to once a week per project. Silence it with `"stalenessCheck": false` in `.impeccable/config.json`, or `IMPECCABLE_NO_STALENESS_CHECK=1` for one session. This command still works with the check disabled; suggest that combination to users who want the report only on request.

<!-- Condensed by Xiegent. -->
