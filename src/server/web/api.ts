import type { FastifyError, FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { siteSnippet } from '../../tracker/stub.js';
import { checkInstall, ISSUES, listSources } from '../catalog/events.js';
import {
  createProject,
  listProjects,
  projectById,
  projectBySlug, setOrigins,
  rotateSecretKey,
  type Project,
} from '../catalog/projects.js';
import { listQueries } from '../catalog/queries.js';
import { listReleases } from '../catalog/releases.js';
import { createToken, listTokens, revokeToken } from '../catalog/tokens.js';
import type { Config } from '../config.js';
import { connectCommands, type ConnectCodes } from '../connect.js';
import type { Db } from '../db.js';
import { UserError } from '../errors.js';
import { runQuery } from '../query/run.js';
import { fieldPath, NotFoundError, parseQuery, russian } from '../query/types.js';
import { getReport, listReports, reportProjectId } from '../reports/store.js';
import { isUuid } from '../uuid.js';
import { ownerAuth } from './auth.js';

function parse<S extends z.ZodType>(schema: S, input: unknown): z.infer<S> {
  const parsed = schema.safeParse(input, { error: russian });
  if (parsed.success) return parsed.data;
  throw new UserError(
    parsed.error.issues.map((i) => [fieldPath(i.path), i.message].filter(Boolean).join(': ')).join('; '),
  );
}

const newToken = z.strictObject({
  name: z.string().trim().min(1).max(60),
  kind: z.enum(['claude-code', 'codex', 'antigravity', 'opencode', 'other']),
  scope: z.enum(['read', 'write']),
});
const newProject = z.strictObject({
  name: z.string().trim().min(1).max(100),
  slug: z.string(),
  origins: z.array(z.string()).min(1).max(20),
  timezone: z.string().optional(),
});

type BySlug = { Params: { slug: string } };
type Report = { Params: { slug: string; id: string }; Querystring: { version?: string } };

/** Данные для веб-интерфейса. Всё, кроме входа, требует сессии владельца. */
export const webApi: FastifyPluginAsync<{ db: Db; config: Config; codes: ConnectCodes; now: () => Date }> = async (
  app,
  { db, config, codes, now },
) => {
  const { publicUrl } = config;
  const auth = ownerAuth({ db, password: config.ownerPassword, publicUrl, now });

  app.setErrorHandler<FastifyError>((error, request, reply) => {
    if (error instanceof UserError) {
      return reply.code(error instanceof NotFoundError ? 404 : 400).send({ error: error.message });
    }
    const status = error.statusCode && error.statusCode < 500 ? error.statusCode : 500;
    if (status === 500) request.log.error({ err: error }, 'запрос интерфейса не выполнен');
    return reply.code(status).send({ error: status === 500 ? 'Ошибка сервиса' : 'Неверный запрос' });
  });

  app.addHook('onRequest', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    if (request.method !== 'GET' && request.method !== 'HEAD' && !auth.sameOrigin(request)) {
      return reply.code(403).send({ error: 'Запрос с чужого сайта' });
    }
    if (request.routeOptions.url === '/ui/login') return;
    if (!(await auth.signedIn(request))) return reply.code(401).send({ error: 'Нужен вход' });
  });

  const find = async (slug: string): Promise<Project> => {
    const project = await projectBySlug(db, slug);
    if (!project) throw new NotFoundError('Проект не найден');
    return project;
  };
  const view = (project: Project) => ({ ...project, snippet: siteSnippet(publicUrl, project.publicKey) });
  const versionOf = (raw: string | undefined) => {
    if (raw === undefined) return undefined;
    if (!/^[1-9]\d{0,5}$/.test(raw)) throw new NotFoundError('Нет такой версии отчёта');
    return Number(raw);
  };

  app.post<{ Body: { password?: unknown } | null }>('/ui/login', (request, reply) =>
    auth.login(request, reply, request.body?.password),
  );
  app.post('/ui/logout', (request, reply) => auth.logout(request, reply));

  app.get('/ui/projects', async () => {
    const { rows } = await db.query<{ id: string; at: Date | null }>(
      'select project_id as id, max(last_seen) as "at" from event_defs group by project_id',
    );
    const last = new Map(rows.map((row) => [row.id, row.at]));
    return (await listProjects(db)).map((p) => ({ ...view(p), lastEventAt: last.get(p.id) ?? null }));
  });
  app.post('/ui/projects', async (request) => {
    const { project, secretKey } = await createProject(db, parse(newProject, request.body));
    return { project: view(project), secretKey };
  });
  app.get<BySlug>('/ui/:slug/install', async ({ params }) => {
    const { issues, ...rest } = await checkInstall(db, (await find(params.slug)).id, now());
    return { ...rest, issues: issues.map((issue) => ({ ...issue, meaning: ISSUES[issue.reason] ?? issue.reason })) };
  });
  app.post<BySlug>('/ui/:slug/origins', async ({ params, body }) => {
    const project = await find(params.slug);
    await setOrigins(db, project.id, parse(newProject.pick({ origins: true }), body).origins);
    return view((await projectBySlug(db, project.slug))!);
  });
  app.post<BySlug>('/ui/:slug/secret', async ({ params }) => ({
    secretKey: await rotateSecretKey(db, (await find(params.slug)).id),
  }));

  app.get<BySlug>('/ui/:slug/reports', async ({ params }) => listReports(db, (await find(params.slug)).id));
  app.get<Report>('/ui/:slug/reports/:id', async ({ params, query }) =>
    getReport(db, (await find(params.slug)).id, params.id, versionOf(query.version)),
  );
  app.get<Report>('/ui/reports/:id', async ({ params, query }) => {
    const projectId = await reportProjectId(db, params.id);
    const project = await projectById(db, projectId);
    return { slug: project!.slug, report: await getReport(db, projectId, params.id, versionOf(query.version)) };
  });

  app.get<BySlug>('/ui/:slug/queries', async ({ params }) => listQueries(db, (await find(params.slug)).id));
  app.get<BySlug>('/ui/:slug/releases', async ({ params }) => listReleases(db, (await find(params.slug)).id));
  app.get<BySlug>('/ui/:slug/sources', async ({ params }) => listSources(db, (await find(params.slug)).id, now()));
  app.post<BySlug>('/ui/:slug/query', async ({ params, body }) =>
    runQuery({ db, project: await find(params.slug), now: now() }, parseQuery(body)),
  );

  app.post('/ui/connect', async () => connectCommands(publicUrl, codes.create()));
  app.get('/ui/tokens', () => listTokens(db));
  app.post('/ui/tokens', async (request) => createToken(db, parse(newToken, request.body)));
  app.delete<{ Params: { id: string } }>('/ui/tokens/:id', async ({ params }) => {
    if (!isUuid(params.id)) throw new NotFoundError('Токен не найден');
    await revokeToken(db, params.id);
    return { ok: true };
  });
};
