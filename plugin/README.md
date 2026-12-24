# Agent plugin

**English** · [Русский](README.ru.md)

Connects Claude Code, Codex, Antigravity or OpenCode to your Kumekai server.

1. Open Settings in the web interface and create a token. Give each agent its own: reports show who wrote them.
2. Run this in the Kumekai folder and enter the token when asked:

   ```
   node plugin/setup.mjs install --url https://your-server --agent claude-code
   ```

   `claude-code` can also be `codex`, `antigravity` or `opencode`.
3. Restart the agent and ask: "Where do we lose people between the first visit and sign-up?"

If Claude Code has several profiles (`~/.claude`, `~/.claude-work`), all of them are connected. To pick one, add `--claude-dir ~/.claude-work`.

`--dry-run` shows the changes without writing them. To disconnect, run `uninstall --agent …`. Before the first change, a copy of the settings file is saved next to it as `*.kumekai.bak`.
