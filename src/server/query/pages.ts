import { adder, eventsCte, fieldSql, filterSql, MAX_GROUPS, MISSING_KEY, topGroups } from './sql.js';
import { diffOfCounts, rate } from './stats.js';
import type { Base, Field, PagesQuery, PagesResult, Resolved, Scope } from './types.js';
import {
  eventCoverage,
  filterDropsServerEvents,
  groupsTruncated,
  pagesTruncated,
  smallPages,
} from './warnings.js';

const DEFAULT_LIMIT = 50;
const DAY_MS = 24 * 60 * 60 * 1000;
const VIEW = 'page_view';
const LEAVE = 'page_leave';
/** «Дошли до конца»: прокрутка не меньше этой. */
const END = 90;

/**
 * Свойство page_leave как число от 0 до max, иначе null. Значения приходят из браузера, поэтому
 * приведение спрятано за проверкой типа, а число за проверкой границ: порядок задаёт case.
 */
const measure = (name: 'scroll' | 'seconds', max: number) =>
  `case when jsonb_typeof(props -> '${name}') = 'number' then
     case when (props ->> '${name}')::numeric between 0 and ${max}
          then (props ->> '${name}')::numeric end
   end`;

type Row = {
  path: string;
  people: number;
  num: number;
  den: number;
  median: number | null;
  /** Всего страниц, вместе с не показанными. */
  total: number;
};

/**
 * Самые посещаемые страницы периода. Замер (page_leave) принадлежит просмотру с тем же человеком,
 * путём и props.view; просмотр относится к периоду по своему page_view, поэтому замеры читаются
 * и за сутки после конца. filters действуют на просмотры, замеры берутся их.
 */
async function top(scope: Scope, query: PagesQuery): Promise<Row[]> {
  const { period } = scope;
  const until = new Date(Date.parse(period.to) + DAY_MS).toISOString();
  const events = eventsCte(scope.project, { ...period, to: until });
  const { params } = events;
  const add = adder(params);
  const view = `${add(VIEW)}::text`;
  const leave = `${add(LEAVE)}::text`;
  const conditions = [
    `name = ${view}`,
    `ts < ${add(period.to)}::timestamptz`,
    ...(query.filters ?? []).map((f) => filterSql(f, add)),
  ];

  const { rows } = await scope.client.query<Row>(
    `with ev as (${events.sql}),
     src as (
       select person, path, props ->> 'view' as view,
              (${conditions.join(' and ')}) is true as viewed,
              case when name = ${leave} then ${measure('scroll', 100)} end as scroll,
              case when name = ${leave} then ${measure('seconds', 86_400)} end as seconds
       from ev
       where path is not null
         and (name = ${view} or (name = ${leave} and props ->> 'view' is not null))
     ),
     views as materialized (
       select path, person, max(scroll) as scroll, max(seconds) as seconds
       from src group by path, person, view having bool_or(viewed)
     ),
     visitors_of as (
       select path, person, bool_or(scroll is not null) as measured,
              bool_or(scroll >= ${add(END)}::int) as reached
       from views group by path, person
     ),
     counted as (
       select path, count(*)::int as people, count(*) filter (where measured)::int as den,
              count(*) filter (where reached)::int as num
       from visitors_of group by path
     ),
     shown as materialized (
       select *, count(*) over ()::int as total from counted
       order by people desc, path collate "C" limit ${add(query.limit ?? DEFAULT_LIMIT)}::int
     ),
     medians as (
       select path, percentile_cont(0.5) within group (order by seconds::float8) as median
       from views where seconds is not null and path in (select path from shown)
       group by path
     )
     select shown.*, medians.median
     from shown left join medians using (path)
     order by people desc, path collate "C"`,
    params,
  );
  return rows;
}

/** Просмотры отрезка, отобранные фильтрами: начало запроса и его параметры. */
function viewed(scope: Scope, query: PagesQuery, range: Resolved) {
  const { sql, params } = eventsCte(scope.project, range, query.filters);
  const add = adder(params);
  const from = `with ev as (${sql}),
    matched as (select * from ev where name = ${add(VIEW)} and path is not null)`;
  return { from, params, add };
}

/** Люди на показанных страницах за прошлый отрезок. */
async function before(scope: Scope, query: PagesQuery, range: Resolved, paths: string[]) {
  const { from, params, add } = viewed(scope, query, range);
  const { rows } = await scope.client.query<{ path: string; people: number }>(
    `${from}
     select path, count(distinct person)::int as people
     from matched where path = any(${add(paths)}::text[]) group by path`,
    params,
  );
  return new Map(rows.map((row) => [row.path, row.people]));
}

/** Группы показанных страниц. Ключи общие на проект: самые большие по людям и «Другое». */
async function groups(scope: Scope, query: PagesQuery, field: Field, paths: string[]) {
  const { from, params, add } = viewed(scope, query, scope.period);
  const column = fieldSql(field, add);
  const top = topGroups(add, 'pairs', 'count(*)::int');
  const { rows } = await scope.client.query<{
    path: string;
    key: string;
    people: number;
    truncated: boolean;
  }>(
    `${from},
     keyed as materialized (
       select coalesce(${column}, ${add(MISSING_KEY)}) as key, path, person from matched
     ),
     pairs as materialized (select distinct key, person from keyed),
     ${top.ctes},
     grouped as (
       select path, ${top.groupKey} as key, count(distinct person)::int as people
       from keyed where path = any(${add(paths)}::text[]) group by 1, 2
     )
     select path, key, people, ${top.truncated} as truncated
     from grouped
     -- порядок ключей общий для всех страниц; у «Другого» после обрезки места нет, оно последнее
     order by array_position(
       (select array_agg(key order by size desc, key collate "C")
        from sizes where key in (select key from top)),
       key
     ) nulls last`,
    params,
  );
  const byPath = new Map<string, { key: string; people: number }[]>();
  for (const { path, key, people } of rows) {
    const list = byPath.get(path) ?? [];
    byPath.set(path, list);
    list.push({ key, people });
  }
  return { byPath, truncated: rows[0]?.truncated ?? false };
}

export async function pages(
  scope: Scope,
  query: PagesQuery,
): Promise<Omit<PagesResult, keyof Base>> {
  const { period, previous, warnings, project, client } = scope;
  const found = await top(scope, query);
  const paths = found.map((row) => row.path);
  const rows: PagesResult['rows'] = found.map(({ path, people, num, den, median }) => ({
    path,
    people,
    reachedEnd: rate(num, den),
    medianSeconds: median,
  }));

  if (previous) {
    const earlier = await before(scope, query, previous, paths);
    for (const row of rows) {
      row.previousPeople = earlier.get(row.path) ?? 0;
      row.diff = diffOfCounts(row.people, row.previousPeople);
    }
  }

  warnings.push(...smallPages(rows.map((row) => row.reachedEnd.den)));
  const total = found[0]?.total ?? 0;
  if (total > rows.length) warnings.push(pagesTruncated(rows.length, total));

  if (query.breakdown) {
    const { byPath, truncated } = await groups(scope, query, query.breakdown, paths);
    for (const row of rows) row.groups = byPath.get(row.path) ?? [];
    if (truncated) warnings.push(groupsTruncated(MAX_GROUPS));
  }

  warnings.push(
    ...(await eventCoverage(client, project.id, [VIEW], (previous ?? period).from)),
    ...(await filterDropsServerEvents(client, project.id, query.filters, [{ event: VIEW }])),
  );
  return { kind: 'pages', rows };
}
