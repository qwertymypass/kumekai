import type { Agent, AgentKind } from '../catalog/tokens.js';
import { tx, type Db } from '../db.js';
import { refsOf } from '../query/refs.js';
import { runQuery, type QueryContext } from '../query/run.js';
import { NotFoundError, QueryError, type Query, type QueryResult } from '../query/types.js';
import { isUuid } from '../uuid.js';
import {
  looseNumbersIn,
  parseReport,
  refsIn,
  renderBody,
  renderLine,
  type Ref,
  type RefTexts,
  type RenderOptions,
} from './parse.js';

export type ReportResults = Record<
  string,
  { query: Query; result: QueryResult; refs: Record<string, string> }
>;
export type Author = { name: string; kind: AgentKind };
export type ReportText = { title: string; summary: string; body: string };
export type ReportView = ReportText & {
  id: string;
  version: number;
  versions: number;
  /** Текст, как его написал агент: со ссылками вместо чисел. */
  source: ReportText;
  results: ReportResults;
  looseNumbers: string[];
  author: Author;
  createdAt: Date;
  archivedAt: Date | null;
};
export type ReportSummary = Pick<
  ReportView,
  'id' | 'version' | 'title' | 'summary' | 'looseNumbers' | 'author' | 'createdAt'
>;

const MAX = { title: 200, summary: 500, body: 100_000, blocks: 20 };
const MAX_KEYS_SHOWN = 80;
const NOT_FOUND = 'Отчёт не найден';

function checkText(name: string, text: string, max: number, oneLine: boolean) {
  if (!text.trim()) throw new QueryError(`${name}: не может быть пустым`);
  if (text.length > max) throw new QueryError(`${name}: не длиннее ${max} знаков`);
  if (oneLine && /[\r\n]/.test(text)) throw new QueryError(`${name}: нужна одна строка`);
  if (text.includes('\0')) throw new QueryError(`${name}: недопустимый символ`);
}

function checkRefs(refs: Ref[], texts: RefTexts) {
  for (const { block, key } of refs) {
    const found = Object.hasOwn(texts, block) ? texts[block] : undefined;
    if (found && Object.hasOwn(found, key)) continue;
    const names = Object.keys(found ?? texts);
    const shown = names.slice(0, MAX_KEYS_SHOWN).join(', ') || 'ничего нет';
    const more = names.length > MAX_KEYS_SHOWN ? ` и ещё ${names.length - MAX_KEYS_SHOWN}` : '';
    throw new QueryError(
      found
        ? `Неизвестная ссылка {{${block}.${key}}}. В блоке «${block}» есть: ${shown}${more}`
        : `Неизвестная ссылка {{${block}.${key}}}: блока «${block}» нет. Есть блоки: ${shown}${more}`,
    );
  }
}

/** Считает все запросы отчёта и сохраняет его вместе с результатами. С reportId это новая версия. */
export async function saveReport(
  ctx: QueryContext,
  agent: Pick<Agent, 'name' | 'kind'>,
  input: ReportText & { reportId?: string },
): Promise<{ id: string; version: number; looseNumbers: string[] }> {
  const { db, project } = ctx;
  const { reportId, title, summary, body } = input;
  checkText('title', title, MAX.title, true);
  checkText('summary', summary, MAX.summary, true);
  checkText('body', body, MAX.body, false);
  const parsed = parseReport(body);
  if (parsed.blocks.length > MAX.blocks) {
    throw new QueryError(`body: не больше ${MAX.blocks} блоков query`);
  }
  const refs = [...refsIn(title, () => 'title'), ...refsIn(summary, () => 'summary'), ...parsed.refs];
  // отказ до расчётов: иначе ошибка пришла бы после долгих запросов
  if (reportId !== undefined) await activeReport(db, project.id, reportId);

  const results: ReportResults = {};
  for (const { name, query } of parsed.blocks) {
    try {
      const result = await runQuery(ctx, query);
      results[name] = { query, result, refs: refsOf(result) };
    } catch (error) {
      if (!(error instanceof QueryError)) throw error;
      throw new QueryError(`Блок «${name}». ${error.message}`);
    }
  }
  checkRefs(refs, refTexts(results));
  const looseNumbers = [
    ...new Set([...looseNumbersIn(title), ...looseNumbersIn(summary), ...parsed.looseNumbers]),
  ];

  return tx(db, async (client) => {
    let id = reportId;
    if (id === undefined) {
      const { rows } = await client.query<{ id: string }>(
        'insert into reports (project_id) values ($1) returning id',
        [project.id],
      );
      id = rows[0]!.id;
    } else {
      // две правки сразу получают разные номера версий
      const { rowCount } = await client.query(
        'select 1 from reports where id = $1 and archived_at is null for update',
        [id],
      );
      if (!rowCount) throw new NotFoundError(NOT_FOUND);
    }
    const { rows } = await client.query<{ version: number }>(
      `insert into report_versions
         (report_id, version, title, summary, body, results, loose_numbers, author, author_kind)
       select $1, coalesce(max(version), 0) + 1, $2, $3, $4, $5, $6, $7, $8
       from report_versions where report_id = $1
       returning version`,
      [id, title, summary, body, JSON.stringify(results), looseNumbers, agent.name, agent.kind],
    );
    return { id, version: rows[0]!.version, looseNumbers };
  });
}

async function activeReport(db: Db, projectId: string, id: string): Promise<void> {
  const { rows } = isUuid(id)
    ? await db.query<{ archived: boolean }>(
        `select archived_at is not null as archived from reports where project_id = $1 and id = $2`,
        [projectId, id],
      )
    : { rows: [] };
  if (!rows[0]) throw new NotFoundError(NOT_FOUND);
  if (rows[0].archived) throw new QueryError('Отчёт в архиве, сохраните новый');
}

const refTexts = (results: ReportResults): RefTexts =>
  Object.fromEntries(Object.entries(results).map(([name, { refs }]) => [name, refs]));

/** Отчёт с подставленными числами; без version последняя версия. Архивный тоже читается. */
export async function getReport(
  db: Db,
  projectId: string,
  id: string,
  version?: number,
  opts: RenderOptions = {},
): Promise<ReportView> {
  type Row = ReportText & {
    version: number;
    versions: number;
    results: ReportResults;
    looseNumbers: string[];
    author: string;
    kind: AgentKind;
    createdAt: Date;
    archivedAt: Date | null;
  };
  const { rows } = isUuid(id)
    ? await db.query<Row>(
        `select v.version, v.title, v.summary, v.body, v.results, v.author, v.author_kind as kind,
                v.loose_numbers as "looseNumbers", v.created_at as "createdAt",
                r.archived_at as "archivedAt",
                (select max(version) from report_versions where report_id = r.id) as versions
         from reports r join report_versions v on v.report_id = r.id
         where r.project_id = $1 and r.id = $2 and ($3::int is null or v.version = $3)
         order by v.version desc limit 1`,
        [projectId, id, version ?? null],
      )
    : { rows: [] };
  if (!rows[0]) throw new NotFoundError(version === undefined ? NOT_FOUND : 'Нет такой версии отчёта');
  const { title, summary, body, author, kind, ...rest } = rows[0];
  const refs = refTexts(rest.results);
  return {
    id,
    ...rest,
    title: renderLine(title, refs, opts),
    summary: renderLine(summary, refs, opts),
    body: renderBody(body, refs, opts),
    source: { title, summary, body },
    author: { name: author, kind },
  };
}

/** Проект отчёта: короткая ссылка /r/<id> его не называет. */
export async function reportProjectId(db: Db, id: string): Promise<string> {
  const { rows } = isUuid(id)
    ? await db.query<{ id: string }>('select project_id as id from reports where id = $1', [id])
    : { rows: [] };
  if (!rows[0]) throw new NotFoundError(NOT_FOUND);
  return rows[0].id;
}

/** Последние версии отчётов вне архива, свежие первыми. */
export async function listReports(
  db: Db,
  projectId: string,
  opts: RenderOptions = {},
): Promise<ReportSummary[]> {
  type Row = Omit<ReportSummary, 'author'> & { author: string; kind: AgentKind; refs: RefTexts | null };
  const { rows } = await db.query<Row>(
    `select r.id, v.version, v.title, v.summary, v.loose_numbers as "looseNumbers", v.author,
            v.author_kind as kind, v.created_at as "createdAt",
            (select jsonb_object_agg(key, value -> 'refs') from jsonb_each(v.results)) as refs
     from reports r
     cross join lateral (
       select * from report_versions where report_id = r.id order by version desc limit 1
     ) v
     where r.project_id = $1 and r.archived_at is null
     order by v.created_at desc, r.id`,
    [projectId],
  );
  return rows.map(({ refs, author, kind, title, summary, ...rest }) => ({
    ...rest,
    title: renderLine(title, refs ?? {}, opts),
    summary: renderLine(summary, refs ?? {}, opts),
    author: { name: author, kind },
  }));
}

export async function archiveReport(db: Db, projectId: string, id: string): Promise<void> {
  const { rowCount } = isUuid(id)
    ? await db.query(
        `update reports set archived_at = coalesce(archived_at, now())
         where project_id = $1 and id = $2`,
        [projectId, id],
      )
    : { rowCount: 0 };
  if (!rowCount) throw new NotFoundError(NOT_FOUND);
}
