---
name: xiegent-setup
description: Install xiegent, diagnose or repair an installation, and guide first use. Not project conventions or features.
---

# Xiegent setup
## Start with diagnostics
`REPO` means this checkout, usually `~/xiegent-pi`. Start at step 1 and skip completed steps. The interactive command `/xiegent-setup` (also `/skill:xiegent-setup`) owns the questions. If this skill reaches the model directly, explain how to run the command and **only run step 1**. Use the session language for explanations.

After diagnostics, the command asks the user in this order:
1. Only if `~/.xiegent/memory` is absent, ask whether they have a private repository. With consent, request only the GitHub owner/repo and use the existing gh login to clone it. Never ask for a token.
2. After sign-in (step 4), show role recommendations and save only approved differences.
3. Show the optional skills checklist (nine skills and a Telegram bundle) once. Disclose the engine download and usage ping before installing impeccable.

## 1. Preflight
Run `node REPO/skills/xiegent-setup/check.mjs --json`. If any check reports FAIL (exit 1), stop until its `fix` instructions are resolved in order. Address warnings later.

## 2. Check Pi
Look for the `PI` override, then `pi`, then `pi-bolt`. If absent, wait for the user to install Pi using the official instructions. For Pi-Bolt use `PI=pi-bolt`.

## 3. Install
First install only, with the user's confirmation (gh is needed to clone):
```bash
gh repo clone inhyoe/xiegent-pi ~/xiegent-pi && ~/xiegent-pi/install.sh
```
- On a new interactive install, let the user choose English or Korean. For a requested noninteractive language use `XIEGENT_LANGUAGE=en` or `XIEGENT_LANGUAGE=ko`. To change it later, use `/xiegent-language en` or `/xiegent-language ko` and start a new session.
- `install.sh` links xiegent-task.json, APPEND_SYSTEM.md, xiegent-memory.json and xiegent-clarify.json under the Pi agent directory (default `~/.pi/agent`). A differing local copy is kept unless `XIEGENT_FORCE_LINK=1` moves it to `<name>.bak.<timestamp>` and links the repo file. Copy config/models.example.json only if models.json is absent.
- `scripts/public-defaults-apply.mjs` fills only missing defaults: home CLAUDE.md, context-mode in mcp.json, defaultThinkingLevel and compaction.thresholdPercent in settings.json.
- Register this checkout with Pi, sync the companion packages in config/packages.json and the context-mode options, and warn if Pi is below minPiVersion.

## 4. Sign in
The user runs `/login` personally (ChatGPT subscription: `/login openai-codex`). Never sign in for them. Installation does not require sign-in.
The providers used by `config/xiegent-task.json` are: `anthropic`, `commandcode`. See the README provider table for role requirements and config/role-model-table.json for Codex candidates. Where available, use fallback models; 429 and 404 advance immediately.

## 5. Personal settings
Inspect, then let the user choose.
- With `scripts/get.sh`, `XIEGENT_PRIVATE_REPO=<owner>/<repo>` clones a private repository into `~/.xiegent/memory` when that folder is missing. Compare the existing agent models.json with the example and check for mode 600.
- After login changes, rerun `/xiegent-recommend-models`. Store only candidate differences in the private role-model-table.json and role differences in xiegent-task.json. Each `agents.<role>` replaces the whole entry. An empty model inherits the parent model and thinking.
- Editing shipped config/*.json prevents get.sh updates. Never write through a user settings symlink. With consent, unlink only the symlink and write a regular file with changed keys only. The user runs `/reload` after configuration changes.

## 6. Verify installation
Repeat step 1 and check for PASS. After `/reload`, have the user inspect `/memory`, try a short delegated task and verify the `/clarify` question.

## 7. First use
- `/skill:dev-team <request>` covers planning through review and delivery. Roles: designer for design, frontend for UI, backend for implementation, reviewer for review, devops for delivery, qa for verification, explore and librarian for research.
- `/remember <text>` saves a note, `/memory` reads notes, `/reflect` reviews the conversation, and `/clarify` refines a request.
- For package drift at startup, use `/xiegent-sync` to reconcile missing packages, pins and options (`--check` diagnoses, `--export` lists candidates). Keep device-local packages.
- Update with `git -C ~/xiegent-pi pull`, then `/reload`. To uninstall with approval, remove only package registration and the step 3 links, and restore needed backups. Decide on `~/.xiegent` separately.

## 8. Troubleshoot
For duplicate warnings compare extensions and skills and activate one copy. On 404 revisit step 5 or use a fallback. Remove a memory lock only if unowned, using the suggested command. For models.json warnings verify mode 600.
