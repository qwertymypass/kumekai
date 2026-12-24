# Installing Kumekai with Coolify

**English** · [Русский](deploy-coolify.ru.md)

1. Create a subdomain, for example `analytics.example.com`, and point it to your Coolify server.
2. In your Coolify project, create **PostgreSQL 16** with a database named `analytics`. Turn on scheduled backups. Copy the internal database URL.
3. Create an **Application** from the repository: build pack **Dockerfile**, port `4400`, domain `https://analytics.example.com`.
4. Add the variables:
   - `DATABASE_URL`: the internal database URL
   - `PUBLIC_URL`: `https://analytics.example.com`
   - `OWNER_PASSWORD`: a new password, at least 12 characters
   - `TRUST_PROXY`: `true`, because Traefik is in front of the service
5. Health check path: `/api/health`. Memory limit: 512 MB.
6. After the deploy, open the site, sign in, then create a project and an agent token.

Check right away that `https://analytics.example.com/a.js` opens and that the site snippet in Settings contains your domain. If it says `localhost`, `PUBLIC_URL` is wrong.
