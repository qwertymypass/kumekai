# Kumekai

**English** · [Русский](README.ru.md)

Self-hosted product analytics for AI agents. Your site sends events; your agent (Claude Code, Codex, Antigravity, OpenCode) reads them over MCP, answers questions and saves reports. You read the reports in a web interface.

The name comes from the Russian «кумекай»: "use your head".

![Overview screen with demo data](docs/images/overview.png)

## Why

- **Ask instead of clicking.** "Where do we lose people between the first visit and sign-up?" The agent picks the query, checks the breakdowns and writes down the conclusion.
- **Numbers come from the server, not the model.** Reports refer to query results, and the server fills in the values. Numbers typed by hand are flagged.
- **Honest answers.** Small samples, unfinished periods and differences that may be random are marked next to the result.
- **Small.** One Node.js process with the DuckDB database inside: no separate database server. Reports over a million events take a fraction of a second. The site script is under 2 KB gzipped.

It answers four kinds of question: trends, funnels, retention and pages, with breakdowns and comparison to a previous period or a release.

> The interface, agent skills and tool messages are currently in Russian only.

## Try it locally

You need Node.js 22.

```
npm install
npm run seed        # demo project with made-up visitors
npm run build
npm run dev         # http://localhost:4400, password: local-development-only
```

## Configuration

| Variable | Meaning |
|---|---|
| `PUBLIC_URL` | Public address, for example `https://analytics.example.com` |
| `OWNER_PASSWORD` | Sign-in password, at least 12 characters |
| `TRUST_PROXY` | `true` if exactly one proxy (Traefik, Nginx, Coolify) is in front. Otherwise all visitors share one rate limit |
| `DATABASE_PATH` | Database file. `/data/kumekai.duckdb` in the container |
| `DATABASE_MEMORY` | Database memory limit, `256MB` by default. Give the container about 512 MB more than this |
| `PORT` | 4400 by default |

Migrations run on start. In a container, mount a persistent volume at `/data`, otherwise the data is lost on every update. Only one process can use the database file, so run a single instance.

To install on a server, use `docker compose up -d --build` or [Coolify](docs/deploy-coolify.md).

## Connect an agent

In Settings, click «Подключить агентов» (Connect agents) and run the command it shows:

```
curl -fsSL https://your-server/install | sh -s -- --code ONE_TIME_CODE
```

It finds Claude Code, Codex, Antigravity and OpenCode on your computer and gives each one the MCP server, the skills and its own token. The same command updates them later. Windows, choosing agents and disconnecting: [plugin/README.md](plugin/README.md).

## Connect a site

Create a project in Settings. The next screen has a ready-made message for your agent, the snippet for `<head>`, the server key and a live status of the first event. Available in the browser:

```js
aa.track('lesson_done', { lesson: 'Mountains' });
aa.identify('123');   // internal id, not an email
aa.reset();           // on sign-out
```

Send sign-ups and payments from your server, using the `plugin/templates/server.ts` template.

## Privacy

IP addresses are not stored. Only the path and UTM tags are kept from page addresses. Values that look like emails or phone numbers are not recorded. `DELETE /api/users/{id}` with the secret key erases all of a person's events, including visits before sign-in.

## Backup

Once a day the service saves a copy of the database to `/data/backups` and keeps the last seven. Copy that folder to another machine: it is on the same disk as the database.

```
docker compose cp app:/data/backups ./backups
```

To restore, stop the service and replace `kumekai.duckdb` with a copy (delete `kumekai.duckdb.wal` if it is there). Do not copy the live database file itself: the copy may be broken. People erased on request stay in older copies for up to seven days.

## Development

`npm test`, `npm run typecheck`, `npm run test:e2e` (install the browser with `npx playwright install chromium`).

## License

The server and web interface are under [FSL-1.1-ALv2](LICENSE.md): you may use, change and self-host them, but not offer them as a competing commercial product. Each version becomes Apache 2.0 two years after its release.

The site script (`src/tracker`) and the agent plugin (`plugin`) are under [MIT](plugin/LICENSE).
