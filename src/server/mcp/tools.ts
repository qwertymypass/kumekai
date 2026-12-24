import { z } from 'zod';
import { checkInstall, describeEvent, listEvents, listSources } from '../catalog/events.js';
import { createProject, listProjects, projectBySlug, type Project } from '../catalog/projects.js';
import { archiveQuery, listQueries, saveQuery } from '../catalog/queries.js';
import { addRelease, listReleases } from '../catalog/releases.js';
import type { Agent } from '../catalog/tokens.js';
import type { Db } from '../db.js';
import { UserError } from '../errors.js';
import { refsOf } from '../query/refs.js';
import { runQuery } from '../query/run.js';
import { fieldPath, querySchema, russian } from '../query/types.js';
import { archiveReport, getReport, listReports, saveReport } from '../reports/store.js';
import { siteSnippet } from '../../tracker/stub.js';
import { maskResult, splitRefs, untrusted, visitorFields } from './untrusted.js';

export type ToolContext = { db: Db; agent: Agent; now: Date; publicUrl: string };

type Tool = {
  name: string;
  description: string;
  scope: Agent['scope'];
  schema: z.ZodType;
  run(ctx: ToolContext, input: never): Promise<unknown>;
};

const tool = <S extends z.ZodType>(
  name: string,
  scope: Agent['scope'],
  description: string,
  schema: S,
  run: (ctx: ToolContext, input: z.infer<S>) => Promise<unknown>,
): Tool => ({ name, scope, description, schema, run });

const project = z.string().describe('Project slug from list_projects');
const id = z.string();
const line = (max: number) =>
  z.string().trim().min(1).max(max).regex(/^[^\u0000]*$/, 'нулевой символ недопустим');

async function findProject(db: Db, slug: string): Promise<Project> {
  const found = await projectBySlug(db, slug);
  if (found) return found;
  const slugs = (await listProjects(db)).map((p) => p.slug).join(', ');
  throw new UserError(`project: нет проекта «${slug}». Есть: ${slugs || 'ни одного, создайте create_project'}`);
}

const reportUrl = (publicUrl: string, reportId: string) => `${publicUrl}/r/${reportId}`;
// ссылки на текст посетителей остаются ссылками, сами значения лежат в visitor_data
const KEEP = { keepVisitorText: true };

const QUERY_HELP = `Every number about site visitors comes from here. Counts are people unless measure is "events".
Fields for filters and breakdown: source, device, browser, path, account ("yes"/"no"), props.<name>. Filter ops: eq, neq, in, contains.
period: {"last": 7, "unit": "day"} (includes the unfinished current day) or {"from": "2026-12-01", "to": "2026-12-07"} (inclusive, project time zone).
compare: {"type": "previous"} or {"type": "release", "releaseId": "...", "days": 7} (omit period). Differences come with a 95% interval: if it contains 0, do not claim a change.
Read "warnings" before drawing conclusions. "refs" are ready-made texts to use in reports as {{block.key}}.
Examples:
{"kind":"trend","event":"page_view","measure":"people","interval":"day","period":{"last":30,"unit":"day"}}
{"kind":"funnel","steps":[{"event":"page_view"},{"event":"registration"},{"event":"payment"}],"windowDays":7,"breakdown":"source"}
{"kind":"retention","start":{"event":"page_view"},"back":{"event":"page_view"},"unit":"week","count":5}
{"kind":"pages","limit":20,"compare":{"type":"previous"}}`;

export const TOOLS: Tool[] = [
  tool('list_projects', 'read', 'List the sites tracked by this analytics service.', z.strictObject({}), async ({ db }) => ({
    projects: (await listProjects(db)).map(({ slug, name, timezone, origins, publicKey }) => ({
      slug,
      name,
      timezone,
      origins,
      public_key: publicKey,
    })),
  })),

  tool(
    'create_project',
    'write',
    'Create a project for a site. Returns the public key, the snippet for the site <head>, and the secret key for server-side events. The secret key is shown only once: put it into the site server environment, never into browser code or a repository.',
    z.strictObject({
      name: line(100),
      slug: z.string().describe('Lowercase latin letters, digits and hyphens'),
      origins: z.array(z.string()).min(1).max(20).describe('Exact browser origins, e.g. https://example.com'),
      timezone: z.string().optional().describe('IANA name, default Europe/Moscow'),
    }),
    async ({ db, publicUrl }, input) => {
      const { project: created, secretKey } = await createProject(db, input);
      return {
        slug: created.slug,
        public_key: created.publicKey,
        secret_key: secretKey,
        snippet: siteSnippet(publicUrl, created.publicKey),
        events_url: `${publicUrl}/api/events`,
      };
    },
  ),

  tool(
    'get_schema',
    'read',
    'What can be queried: events with descriptions, people and counts for the last 30 days, last time seen, property names with example values, traffic sources, releases. Call it before writing queries.',
    z.strictObject({ project }),
    async ({ db, now }, input) => {
      const { id: projectId, timezone } = await findProject(db, input.project);
      const events = await listEvents(db, projectId, now);
      const sources = await listSources(db, projectId, now);
      const releases = await listReleases(db, projectId);
      const props = Object.fromEntries(
        events
          .filter((event) => Object.keys(event.props).length > 0)
          .map((event) => [
            event.name,
            Object.fromEntries(
              Object.entries(event.props).map(([name, values]) => [untrusted(name), values.map(untrusted)]),
            ),
          ]),
      );
      return {
        timezone,
        events: events.map((event) => ({
          name: event.name,
          description: event.description,
          sent_by: event.fromServer ? 'server' : 'browser',
          people_30d: event.people,
          events_30d: event.events,
          first_seen: event.firstSeen,
          last_seen: event.lastSeen,
        })),
        releases: releases.slice(0, 50).map(({ id, at, name, url }) => ({ id, at, name, url })),
        ...visitorFields({
          ...(Object.keys(props).length > 0 && { event_props: props }),
          ...(sources.length > 0 && {
            new_visitor_sources_30d: sources.map((s) => ({ ...s, source: untrusted(s.source) })),
          }),
        }),
      };
    },
  ),

  tool(
    'describe_event',
    'write',
    'Write down what an event means and when it is sent, so that other agents and people understand it. Works before the first event arrives.',
    z.strictObject({ project, event: z.string(), description: line(1000) }),
    async ({ db }, { project: slug, event, description }) => {
      await describeEvent(db, (await findProject(db, slug)).id, event, description);
      return { event, description };
    },
  ),

  tool(
    'check_install',
    'read',
    'Check that events arrive: last event, counts for the last hour and day, and what was rejected and why.',
    z.strictObject({ project }),
    async ({ db, now }, input) => {
      const { id: projectId } = await findProject(db, input.project);
      const { lastEvent, lastHour, lastDay, issues } = await checkInstall(db, projectId, now);
      const props: Record<string, string> = {};
      const shown = issues.map(({ reason, event, prop, count, lastAt }) => {
        const key = prop && `prop${Object.keys(props).length + 1}`;
        if (key) props[key] = untrusted(prop);
        return {
          reason,
          meaning: ISSUES[reason] ?? null,
          ...(event && { event }),
          ...(key && { prop: key }),
          count,
          last_at: lastAt,
        };
      });
      return {
        last_event: lastEvent,
        events_last_hour: lastHour,
        events_last_day: lastDay,
        issues: shown,
        ...visitorFields(props),
      };
    },
  ),

  tool(
    'run_query',
    'read',
    QUERY_HELP,
    z.strictObject({ project, query: querySchema }),
    async ({ db, now }, input) => {
      const found = await findProject(db, input.project);
      const result = await runQuery({ db, now, project: found }, input.query);
      const { refs, visitor } = splitRefs(refsOf(result));
      return { result: maskResult(result), refs, ...visitorFields(visitor) };
    },
  ),

  tool(
    'save_query',
    'write',
    'Save a query under a name, or edit it by id. pinned: true shows it on the owner’s overview page together with comment (your one-line conclusion). To archive: pass project, id and archive: true.',
    z.strictObject({
      project,
      id: id.optional(),
      name: line(200).optional(),
      query: querySchema.optional(),
      comment: z.string().max(1000).regex(/^[^\u0000]*$/, 'нулевой символ недопустим').optional(),
      pinned: z.boolean().optional(),
      archive: z.literal(true).optional(),
    }),
    async ({ db, agent }, { project: slug, archive, id, name, query, ...rest }) => {
      const { id: projectId } = await findProject(db, slug);
      if (archive) {
        if (!id) throw new UserError('id: нужен, чтобы убрать запрос в архив');
        await archiveQuery(db, projectId, id);
        return { id, archived: true };
      }
      if (!name || !query) throw new UserError(`${name ? 'query' : 'name'}: обязательное поле`);
      return saveQuery(db, projectId, agent, { id, name, query, ...rest });
    },
  ),

  tool('list_queries', 'read', 'List saved queries, pinned first.', z.strictObject({ project }), async ({ db }, input) => ({
    queries: await listQueries(db, (await findProject(db, input.project)).id),
  })),

  tool(
    'save_report',
    'write',
    `Save a report for the owner, in the owner's language. title is the conclusion itself, summary is one line explaining it, body is Markdown.
Queries go into fenced blocks: \`\`\`query name with the run_query JSON inside; "\`\`\`query name hidden" computes without drawing a chart. The server runs them and freezes the results.
Do not type numbers by hand: write {{name.key}} with keys from "refs" of run_query, e.g. {{signup.step3.rate}}. It works in title and summary too. If the answer contains loose_numbers, those numbers have no source: replace them with references and save again with report_id.
End the body with what remains unknown. With report_id a new version is saved, old ones stay. To archive: pass project, report_id and archive: true.`,
    z.strictObject({
      project,
      report_id: id.optional(),
      title: z.string().optional(),
      summary: z.string().optional(),
      body: z.string().optional(),
      archive: z.literal(true).optional(),
    }),
    async ({ db, agent, now, publicUrl }, input) => {
      const found = await findProject(db, input.project);
      const { report_id: reportId, archive, title, summary, body } = input;
      if (archive) {
        if (!reportId) throw new UserError('report_id: нужен, чтобы убрать отчёт в архив');
        await archiveReport(db, found.id, reportId);
        return { id: reportId, archived: true };
      }
      for (const [name, value] of Object.entries({ title, summary, body })) {
        if (value === undefined) throw new UserError(`${name}: обязательное поле`);
      }
      const saved = await saveReport({ db, now, project: found }, agent, {
        reportId,
        title: title!,
        summary: summary!,
        body: body!,
      });
      return {
        id: saved.id,
        version: saved.version,
        url: reportUrl(publicUrl, saved.id),
        loose_numbers: saved.looseNumbers,
      };
    },
  ),

  tool(
    'get_report',
    'read',
    'Read a report: text with numbers filled in, its queries with frozen refs and warnings, and source (the original text with {{references}}, use it to edit). References to visitor text stay unfilled, their values are in visitor_data.',
    z.strictObject({ project, id, version: z.number().int().min(1).max(1_000_000).optional() }),
    async ({ db, publicUrl }, input) => {
      const found = await findProject(db, input.project);
      const report = await getReport(db, found.id, input.id, input.version, KEEP);
      const visitors: Record<string, Record<string, string>> = {};
      const queries = Object.entries(report.results).map(([name, { query, result, refs }]) => {
        const split = splitRefs(refs);
        if (Object.keys(split.visitor).length > 0) visitors[name] = split.visitor;
        const { period, previous, computedAt, warnings } = result;
        return [name, { query, period, previous, computed_at: computedAt, warnings, refs: split.refs }];
      });
      return {
        id: report.id,
        version: report.version,
        versions: report.versions,
        url: reportUrl(publicUrl, report.id),
        author: report.author,
        created_at: report.createdAt,
        archived: report.archivedAt !== null,
        title: report.title,
        summary: report.summary,
        body: report.body,
        source: report.source,
        loose_numbers: report.looseNumbers,
        queries: Object.fromEntries(queries),
        ...visitorFields(visitors),
      };
    },
  ),

  tool(
    'list_reports',
    'read',
    'List reports, newest first. Check it before starting an analysis: the answer may already exist.',
    z.strictObject({ project }),
    async ({ db, publicUrl }, input) => {
      const reports = await listReports(db, (await findProject(db, input.project)).id, KEEP);
      return {
        reports: reports.map(({ looseNumbers, createdAt, ...report }) => ({
          ...report,
          created_at: createdAt,
          loose_numbers: looseNumbers,
          url: reportUrl(publicUrl, report.id),
        })),
      };
    },
  ),

  tool(
    'add_release',
    'write',
    'Mark a site release so that metrics before and after it can be compared. Returns the id for compare.releaseId.',
    z.strictObject({
      project,
      name: line(200),
      at: z.iso.datetime({ offset: true }).optional().describe('ISO time with offset, default now'),
      url: z.url({ protocol: /^https?$/ }).max(500).optional(),
    }),
    async ({ db, agent, now }, { project: slug, at, name, url }) =>
      addRelease(db, (await findProject(db, slug)).id, {
        at: at ? new Date(at) : now,
        name,
        url,
        author: agent.name,
      }),
  ),
];

const ISSUES: Record<string, string> = {
  too_large: 'Событие больше 32 КБ',
  bad_name: 'Имя события: нужны строчные латинские буквы, цифры и «_», до 64 знаков',
  invalid_event: 'Событие не по формату: проверьте типы полей',
  reserved_name: 'Имя identify занято самим сервисом',
  bad_user_id: 'userId пуст, слишком длинный или похож на почту или телефон: передавайте внутренний номер',
  no_user: 'Серверное событие без userId',
  no_visitor: 'Событие браузера без посетителя или сессии',
  too_old: 'Событие старше 7 дней',
  email: 'Значение похоже на почту и не сохранено',
  phone: 'Значение похоже на телефон и не сохранено',
  bad_prop_name: 'Имя свойства длиннее 64 знаков',
  too_many_props: 'Больше 30 свойств, лишние не сохранены',
  server_only: 'Это имя присылает сервер сайта, браузеру оно закрыто',
  too_many_names: 'Больше 500 разных имён событий',
  deleted_user: 'Человек удалён, его события не принимаются',
};

/** JSON Schema входа. Шаблоны строк убраны: часть клиентов не принимает \\u0000 и флаги Unicode. */
export const inputSchema = (schema: z.ZodType) =>
  z.toJSONSchema(schema, {
    io: 'input',
    unrepresentable: 'any',
    override: ({ jsonSchema }) => {
      delete jsonSchema.pattern;
    },
  });

/** Проверяет вход и право, затем выполняет инструмент. */
export async function callTool(ctx: ToolContext, name: string, args: unknown): Promise<unknown> {
  const found = TOOLS.find((t) => t.name === name);
  if (!found) throw new UserError(`Нет инструмента «${name}»`);
  if (found.scope === 'write' && ctx.agent.scope !== 'write') {
    throw new UserError(`У токена «${ctx.agent.name}» право только чтение: ${name} недоступен`);
  }
  const parsed = found.schema.safeParse(args ?? {}, { error: russian });
  if (!parsed.success) {
    throw new UserError(
      parsed.error.issues
        .map(({ path, message }) => (path.length > 0 ? `${fieldPath(path)}: ${message}` : message))
        .join('; '),
    );
  }
  return found.run(ctx, parsed.data as never);
}
