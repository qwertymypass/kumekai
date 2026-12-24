import {
  adder,
  eventsCte,
  fieldSql,
  filterSql,
  MAX_GROUPS,
  MISSING_KEY,
  topGroups,
} from './sql.js';
import { diffOfCounts } from './stats.js';
import type { Base, Field, Resolved, Scope, TrendQuery, TrendResult } from './types.js';
import {
  eventCoverage,
  filterDropsServerEvents,
  groupsTruncated,
  noInterval,
  smallGroups,
  smallSample,
} from './warnings.js';

/** События отрезка, отобранные по имени и фильтрам: начало запроса и его параметры. */
function matched(scope: Scope, query: TrendQuery, range: Resolved) {
  const { sql, params } = eventsCte(scope.project, range, query.filters);
  const add = adder(params);
  const where = [`name = ${add(query.event)}`, ...(query.where ?? []).map((f) => filterSql(f, add))];
  const from = `with ev as (${sql}), matched as (select * from ev where ${where.join(' and ')})`;
  return { from, params, add };
}

type Count = { people: number; events: number };

/** Итог за отрезок и по каждой его точке. Люди в итоге считаются заново, а не суммой точек. */
async function count(scope: Scope, query: TrendQuery, range: Resolved, bounds: Date[]) {
  const { from, params, add } = matched(scope, query, range);
  const { rows } = await scope.client.query<Count & { bucket: number | null }>(
    `${from}
     select bucket, count(distinct person)::int as people, count(*)::int as events
     from (select width_bucket(ts, ${add(bounds)}::timestamptz[]) as bucket, person from matched) b
     group by grouping sets ((), (bucket))`,
    params,
  );
  return {
    total: rows.find((row) => row.bucket === null)!,
    buckets: new Map(rows.map((row) => [row.bucket, row])),
  };
}

/** Самые большие группы по убыванию, остальные одной строкой «Другое» в конце. */
async function groups(scope: Scope, query: TrendQuery, field: Field) {
  const { from, params, add } = matched(scope, query, scope.period);
  const column = fieldSql(field, add);
  const people = query.measure === 'people';
  // людям хватает различных пар ключ-человек: сырые строки дальше не нужны
  const source = people ? 'pairs' : 'keyed';
  const top = topGroups(add, source, people ? 'count(person)::int' : 'count(*)::int');
  // в «Другом» человек из нескольких групп один, а события просто складываются
  const rest = people
    ? 'count(distinct person)::int from pairs'
    : 'sum(size)::int from sizes';
  const { rows } = await scope.client.query<{ key: string; total: number; truncated: boolean }>(
    `${from},
     keyed as (select coalesce(${column}, ${add(MISSING_KEY)}) as key, person from matched),
     ${people ? 'pairs as materialized (select distinct key, person from keyed),' : ''}
     ${top.ctes},
     grouped as (
       select key, size as total from sizes where key in (select key from top)
       union all
       select ${top.other}, ${rest} where key not in (select key from top) having count(*) > 0
     )
     select key, total, ${top.truncated} as truncated from grouped order by ${top.order}`,
    params,
  );
  return {
    list: rows.map(({ key, total }) => ({ key, total })),
    truncated: rows[0]?.truncated ?? false,
  };
}

export async function trend(
  scope: Scope,
  query: TrendQuery,
): Promise<Omit<TrendResult, keyof Base>> {
  const { period, previous, warnings } = scope;
  const bounds = scope.boundaries(query.interval ?? 'day');
  const current = await count(scope, query, period, bounds);
  const result: Omit<TrendResult, keyof Base> = {
    kind: 'trend',
    total: current.total[query.measure],
    points: bounds.slice(0, -1).map((at, i) => ({
      at: at.toISOString(),
      value: current.buckets.get(i + 1)?.[query.measure] ?? 0,
    })),
  };
  const people = [current.total.people];

  if (previous) {
    const before = await count(scope, query, previous, [new Date(previous.from)]);
    people.push(before.total.people);
    result.previousTotal = before.total[query.measure];
    result.diff = null;
    if (query.measure === 'people') {
      result.diff = diffOfCounts(result.total, result.previousTotal);
    } else {
      warnings.push(noInterval);
    }
  }

  if (query.breakdown) {
    const { list, truncated } = await groups(scope, query, query.breakdown);
    result.groups = list;
    warnings.push(...smallGroups(list.map((g) => g.total), query.measure));
    if (truncated) warnings.push(groupsTruncated(MAX_GROUPS));
  }

  const since = (previous ?? period).from;
  warnings.push(
    ...smallSample(...people),
    ...(await eventCoverage(scope.client, scope.project.id, [query.event], since)),
    ...(await filterDropsServerEvents(scope.client, scope.project.id, query.filters, [query])),
  );
  return result;
}
