# Agent plugin

**English** · [Русский](README.ru.md)

Connects Claude Code, Codex, Antigravity or OpenCode to your Kumekai server.

1. Run this on the computer where the agents work. Node.js 20 or newer is required.

   ```
   curl -fsSL https://raw.githubusercontent.com/qwertymypass/kumekai/main/connect.sh | sh
   ```

   On Windows, or without curl:

   ```
   npx -y --allow-remote=all https://your-server/kumekai.tgz
   ```

   The installer asks for the address, the one-time code from Settings («Настройки», «Подключить агентов») and which agents to connect. Settings also shows a command with your address already filled in.

2. Restart the agents and ask: "Where do we lose people between the first visit and sign-up?"

The code works once, for 10 minutes. Every agent gets its own token, so reports show who wrote them. To update the skills, run the command again with a new code: it replaces the previous tokens.

What you pass as an option is not asked. Without any questions, for every agent found:

```
curl -fsSL https://your-server/install | sh -s -- --code ABCD-EFGH --yes
```

To choose, add `--agent claude-code` or `--claude-dir ~/.claude-work`. Both can be repeated.

To disconnect, add `uninstall`: `curl … | sh -s -- uninstall`. `--dry-run` shows the changes without writing them. Before the first change, a copy of the settings file is saved next to it as `*.kumekai.bak`.
