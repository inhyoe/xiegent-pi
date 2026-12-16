# Installing Xiegent for a user

Use this procedure for a requested installation or update. For instructions to show the user, see the [English](../README.md) and [Korean](../README.ko.md) guides.

## 1. Protect the user's files and credentials

- Never read, print or paste tokens, API keys, passwords, `~/.pi/agent/auth.json` or files under `~/.xiegent/secrets/`. Installation does not need those values.
- The user signs in to subscriptions in Pi with `/login`. Do not ask for account details, sign in on their behalf or answer setup prompts for them.
- Do not delete or overwrite the user's work to make installation succeed. Stop and explain a conflict. Run the same installer for updates.

## 2. Check prerequisites and choices

```bash
git --version
node --version
pi --version        # For an explicit Pi-Bolt installation: pi-bolt --version
```

Require Git, Node.js 22.19.0 or newer and official Pi by default. Ask the user to install missing prerequisites. Windows also requires Git for Windows with Git Bash. The installer does not switch automatically to Pi-Bolt. Set `PI=pi-bolt` only when the user chose it.

- Use an explicit choice of `XIEGENT_LANGUAGE=en` or `ko` for that invocation only. Otherwise let the installer use a saved preference, keep Korean for a legacy installation or prompt on a fresh interactive terminal. A fresh noninteractive install defaults to Korean. If a choice is needed and the user cannot reach the console, ask beforehand. Do not infer the language from a project, OS locale or log.
- Use `~/xiegent-pi` unless the user wants another destination (`XIEGENT_DIR`). Use `XIEGENT_REF` only for a requested branch or tag.
- Leave the private repository for `/xiegent-setup` unless the user explicitly requests it during installation. For the compatibility path, set `XIEGENT_PRIVATE_REPO` to a credential-free `owner/repository` or URL. This brings in personal memory and settings. Never replace an existing `~/.xiegent/memory`.

## 3. Run the installer

macOS and Linux:

```bash
curl -fsSL https://raw.githubusercontent.com/inhyoe/xiegent-pi/main/scripts/get.sh | bash
```

Windows PowerShell:

```powershell
irm https://raw.githubusercontent.com/inhyoe/xiegent-pi/main/scripts/get.ps1 | iex
```

Pass shell overrides to the receiving command, for example `… | XIEGENT_LANGUAGE=en bash`, not to curl. In PowerShell set the corresponding process environment variable before invoking the installer, and restore its previous value in `finally`. Do not pipe a selection into script input. If the user cancels or a language is invalid, stop.

## 4. Verify the result

Check the exit status and the selected language's completion line (English begins with `done.`; Korean has its own completion line). Do not require both. In the reported install directory, run these commands in the same shell:

```text
git log -1 --oneline
node ./skills/xiegent-setup/check.mjs --json
```

On Windows, if `HOME` and `USERPROFILE` differ and the user did not override `PI_CODING_AGENT_DIR`, set it **for the diagnostic only** to the reported agent directory (normally `%USERPROFILE%\.pi\agent`).

Record the installed commit. The diagnostic must exit zero and return a JSON array without any `"status": "fail"` item. Report warnings separately. For a failure, inspect that item's `fix`. Do not claim success based on a completion line alone.

## 5. Recover safely

| Symptom | Action |
|---|---|
| Missing dependency or unsupported Node.js | Have the user install the prerequisite, reopen the shell and retry. For Windows, use [Git for Windows](https://git-scm.com/download/win). |
| Different remote or directory that is not a Git checkout | Leave it intact. Confirm another `XIEGENT_DIR` with the user. |
| Uncommitted changes or a non-fast-forward update | Report the conflict and let the user decide how to reconcile it. Never reset, force or discard work. |
| Download, clone or fetch failed | Check connectivity, proxy configuration and GitHub access before retrying. |
| Windows symlink failure | Ask the user to enable Developer Mode in Settings > System > For developers, or use an elevated PowerShell window if appropriate. |
| Invalid, linked or changed UI settings | Preserve `xiegent-ui.json`. Check the reported agent path and ask the user to review the file before retrying. |
| Private clone failed | Ask the user to verify `gh auth login` and repository access. Do not collect tokens. The user can install without the private repository and connect it later via `/xiegent-setup`. |
| Other error | Report the error with secrets redacted and stop. |

## 6. Hand off to the user

Use the selected language. Ask the user to:

1. Open the selected runtime and sign in to available subscriptions with `/login` (`/login openai-codex` for ChatGPT). Not every provider is required.
2. Restart Pi or run `/reload`. Run `/xiegent-setup` (or interactive `/skill:xiegent-setup`) for diagnostics, an optional private repository when memory is absent, login guidance, role recommendations with explicit save confirmation, and optional skills.
3. Run `/xiegent-recommend-models` after changing logins. Save only overrides in the agent directory's `role-model-table.json`. Editing the checkout's `config/*.json` blocks future updates.
4. To switch languages, use `/xiegent-language en` or `/xiegent-language ko` and start a new session. The current session keeps its language. A one-off translation request does not change the saved preference.
