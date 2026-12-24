# Installing Kumekai with Coolify

**English** · [Русский](deploy-coolify.ru.md)

1. Create a subdomain, for example `analytics.example.com`, and point it to your Coolify server.
2. In your Coolify project, create an **Application** from the repository: build pack **Dockerfile**, port `4400`, domain `https://analytics.example.com`. A separate database is not needed.
3. Under **Persistent Storage**, add a volume with the path `/data`. **Do this before the first deploy:** without it the database is lost on every update.
4. Add the variables:
   - `PUBLIC_URL`: `https://analytics.example.com`
   - `OWNER_PASSWORD`: a new password, at least 12 characters
   - `TRUST_PROXY`: `true`, because Traefik is in front of the service
5. Health check path: `/api/health`. Memory limit: 768 MB. Turn off rolling updates (in Coolify, a fixed container name does this): two containers cannot use one database file, and the new one waits only 30 seconds for the old one to stop.
6. After the deploy, open the site, sign in, then create a project and connect your agents in Settings.

Check right away that `https://analytics.example.com/a.js` opens and that the site snippet in Settings contains your domain. If it says `localhost`, `PUBLIC_URL` is wrong.

Backups are saved daily to `/data/backups`. Copy them off the server on a schedule.
