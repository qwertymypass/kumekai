# Agent plugin

**English** · [Русский](README.ru.md)

Connects Claude Code, Codex, Antigravity or OpenCode to your Kumekai server.

1. In Settings, click «Подключить агентов» (Connect agents) and run the command on the computer where the agents work. Node.js 20 or newer is required.

   ```
   curl -fsSL https://your-server/install | sh -s -- --code ONE_TIME_CODE
   ```

   On Windows, or without curl:

   ```
   npx -y --allow-remote=all https://your-server/kumekai.tgz --code ONE_TIME_CODE
   ```

2. Restart the agents and ask: "Where do we lose people between the first visit and sign-up?"

The code works once, for 10 minutes. Every agent gets its own token, so reports show who wrote them. To update the skills, run a new command from Settings: it replaces the previous tokens.

Everything found is connected, including all Claude Code profiles (`~/.claude`, `~/.claude-work`). To choose, add `--agent claude-code` or `--claude-dir ~/.claude-work` to the end. Both can be repeated.

To disconnect, replace `--code …` with `uninstall`. `--dry-run` shows the changes without writing them. Before the first change, a copy of the settings file is saved next to it as `*.kumekai.bak`.
