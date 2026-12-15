# Xiegent

[한국어](README.md) · **English**

Xiegent extends Pi with planning, delegation, code review and checks. Start by asking Pi to do a task in plain language. You can inspect the role assignments and decide whether to save recommendations.

## Install or update

You need Git, Node.js 22.19.0 or later and the official `pi` executable. To use Pi-Bolt instead, explicitly set `PI=pi-bolt`. You don't need a subscription with every provider. On Windows, install Git for Windows with Git Bash and enable Developer Mode for symbolic links.

The following commands download and run the installer from `main` and select English for this installation. To choose in the terminal on a fresh install, omit the language assignment. Review the [Bash](scripts/get.sh) or [PowerShell](scripts/get.ps1) entry point before running it.

### macOS and Linux

```bash
curl -fsSL https://raw.githubusercontent.com/inhyoe/xiegent-pi/main/scripts/get.sh | XIEGENT_LANGUAGE=en bash
```

### Windows PowerShell

```powershell
$previousLanguage = $env:XIEGENT_LANGUAGE
try {
    $env:XIEGENT_LANGUAGE = 'en'
    irm https://raw.githubusercontent.com/inhyoe/xiegent-pi/main/scripts/get.ps1 | iex
} finally {
    $env:XIEGENT_LANGUAGE = $previousLanguage
}
```

For assisted installation, point your agent at the [installation runbook](docs/install-for-agents.md). Sign in and confirm setup choices yourself.

The installer uses `~/xiegent-pi` by default. Set `XIEGENT_DIR` to choose a different folder or `XIEGENT_REF` to choose another branch or tag. It registers the checkout and declared packages with Pi, links shared configuration files and applies an existing private overlay. To update, run the installer again. It stops on uncommitted changes, the wrong remote or a non-fast-forward update. Keep your changes and resolve the conflict before retrying.

## Choose a language

- `XIEGENT_LANGUAGE=en` or `ko` overrides the saved choice **during installation**. Without it, updates reuse the saved language. Existing installations without a preference and new installs without an interactive terminal default to Korean.
- After installation, use `/xiegent-language en` or `/xiegent-language ko` and **start a new session**. The current session keeps its language. To undo the change, set the previous language and start another session.
- The installer saves your preference in `xiegent-ui.json` under `PI_CODING_AGENT_DIR` (default `~/.pi/agent`). A malformed or linked settings file is not overwritten. Preserve the original, check the path and file format, then retry. If replies still follow another language, check your own instructions for a conflicting rule.
- The choice controls user-facing text and replies. You can request another language for a particular answer or document. Internal agent instructions stay in English. Commands, paths, quotes and tool output keep their original spelling.

## Sign in and set up

1. Open Pi. Use `/login` for the providers you have, or `/login openai-codex` for a ChatGPT subscription. Never paste credentials into a chat.
2. Restart Pi or run `/reload`, then run `/xiegent-setup`. The interactive `/skill:xiegent-setup` command starts the same flow.
3. Check the diagnostics. If a required check fails, follow its fix and rerun setup. If you have no existing `~/.xiegent/memory`, you can link a private GitHub repository containing your memory and personal settings. Sign in through the GitHub CLI and enter only `owner/repository`, or skip this step.
4. Review the model recommendations. Changes are saved only after confirmation. Run `/xiegent-recommend-models` after changing logins, or use `/mapping` to inspect roles and preview edits. Keep overrides in your agent directory's `role-model-table.json`, not the checkout's `config/` files.
5. Choose optional skills and the Telegram bundle. Read each disclosure before enabling an item: for example, `impeccable` downloads and runs an external engine and sends usage pings. Press Space to toggle, Enter to confirm or Esc to cancel.

Try asking: “Summarize this repository's structure in one paragraph.” During delegated work, press ↓ in an empty input field to see the agent list. See the [Korean reference](README.md) for the full feature list and [NOTICE](NOTICE.md) for licenses.
