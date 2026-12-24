import { boundaries, resolved, startOfDayAfter } from './period.js';
import { adder, eventsCte, fieldSql, filterSql, MAX_GROUPS, MISSING_KEY, topGroups } from './sql.js';
import { diffOfRates, rate } from './stats.js';
import {
  RETENTION_COUNT,
  type Base,
  type Rate,
  type Resolved,
  type RetentionQuery,
  type RetentionResult,
  type Scope,
  type Step,
} from './types.js';
import {
  arrivalsUnreliable,
  eventCoverage,
  filterDropsServerEvents,
  groupsTruncated,
  safariGuests,
  smallGroups,
  smallSample,
} from './warnings.js';

type Row = {
  /** Номер группы с 1. */
  cohort: number;
  /** null без разбивки */
  key: string | null;
  /** Номер ячейки; -1 это размер группы. */
  cell: number;
  people: number;
  /** В строке размера: есть гости, пришедшие с Safari. */
  safari: boolean;
  truncated: boolean;
};

/**
 * Одним запросом: размеры групп пришедших за range и число вернувшихся по ячейкам, всё вместе
 * со значением breakdown.
 *
 * Приход это самое раннее событие start за всю историю. filters запроса на поиск этого события
 * не действуют, иначе давний посетитель с нового устройства выглядел бы новым. Они решают,
 * считать ли приход (по самому событию прихода) и какие возвраты брать.
 */
async function arrivals(
  scope: Scope,
  query: RetentionQuery,
  range: Resolved,
  bounds: Date[],
  count: number,
): Promise<Row[]> {
  const step = query.unit === 'week' ? 7 : 1;
  const tz = scope.project.timezone;
  // Начала местных суток от первой даты прихода до конца последней ячейки. Даты считаются по ним,
  // а не поясом PostgreSQL: версии tzdata у него и у Node расходятся, и смещения разошлись бы
  // с границами групп. Дальше этого конца события не нужны
  const until = startOfDayAfter(Date.parse(range.to), (count + 1) * step + 1, tz);
  const first = startOfDayAfter(Date.parse(range.from), 0, tz);
  const days = boundaries(resolved(first, until, tz), 1);
  const events = eventsCte(scope.project, {
    ...range,
    from: '-infinity',
    to: new Date(until).toISOString(),
  });
  const { params } = events;
  const add = adder(params);

  const is = ({ event, where = [] }: Step) =>
    `(${[`name = ${add(event)}`, ...where.map((f) => filterSql(f, add))].join(' and ')}) is true`;
  const names = add([...new Set([query.start.event, query.back.event])]);
  const passes = (query.filters ?? []).map((f) => filterSql(f, add));
  const key = query.breakdown
    ? `coalesce(${fieldSql(query.breakdown, add)}, ${add(MISSING_KEY)}::text)`
    : 'null::text';
  const starts = `${add(days)}::timestamptz[]`;
  const top = query.breakdown ? topGroups(add, 'arrived', 'count(*)::int') : undefined;

  const ctes = [
    `ev as (${events.sql})`,
    `hits as materialized (
       select person collate "C" as person, ts, ${key} as key,
              ${passes.length ? `(${passes.join(' and ')}) is true` : 'true'} as passes,
              ${is(query.start)} as is_start,
              ${is(query.back)} as is_back,
              (browser = 'safari' and account = 'no') is true as safari
       from ev where name = any(${names}::text[])
     )`,
    // из одновременных первых событий берётся прошедшее фильтры
    `arrived as materialized (
       select person, ts as t0, key, safari, width_bucket(ts, ${starts}) as day,
              width_bucket(ts, ${add(bounds)}::timestamptz[]) as cohort
       from (
         select distinct on (person) person, ts, key, safari, passes
         from hits where is_start
         order by person, ts, passes desc, key collate "C", safari desc
       ) as first
       where passes and ts >= ${add(range.from)}::timestamptz and ts < ${add(range.to)}::timestamptz
     )`,
    ...(top ? [top.ctes] : []),
    `labelled as materialized (
       select person, t0, day, cohort, safari, ${top ? top.groupKey : 'null::text'} as key
       from arrived
     )`,
    // разница календарных дат
    `returned as (
       select distinct a.person, a.cohort, a.key,
              (width_bucket(h.ts, ${starts}) - a.day) / ${add(step)}::int as cell
       from labelled a
       join hits h on h.person = a.person and h.is_back and h.passes and h.ts >= a.t0
     )`,
    `counted as (
       select cohort, key, -1 as cell, count(*)::int as people, bool_or(safari) as safari
       from labelled group by cohort, key
       union all
       select cohort, key, cell, count(*)::int, false
       from returned where cell <= ${add(count)}::int group by cohort, key, cell
     )`,
  ];
  // порядок строк задаёт порядок групп: по числу пришедших
  const ordered = top
    ? `select *, ${top.truncated} as truncated
       from (
         select *, sum(people) filter (where cell = -1) over (partition by key) as total
         from counted
       ) as sized
       order by ${top.order}`
    : 'select *, false as truncated from counted';
  const { rows } = await scope.client.query<Row>(`with ${ctes.join(', ')} ${ordered}`, params);
  return rows;
}

/**
 * Для отрезка с этими границами: по строкам запроса (всем или одной группы breakdown) даёт
 * размер и ячейки каждой группы по датам прихода и общую строку.
 */
function tabulator(scope: Scope, query: RetentionQuery, bounds: Date[], count: number) {
  const step = query.unit === 'week' ? 7 : 1;
  const tz = scope.project.timezone;
  const starts = bounds.slice(0, -1);
  // ready[i][k]: срок ячейки k вышел даже у пришедшего в последнюю возможную дату группы i
  const ready = starts.map((_, i) => {
    const last = bounds[i + 1]!.getTime() - 1;
    return Array.from(
      { length: count + 1 },
      (_, k) => startOfDayAfter(last, (k + 1) * step, tz) <= scope.now.getTime(),
    );
  });

  return (rows: Row[]) => {
    const sizes = starts.map(() => 0);
    const returned = starts.map(() => Array<number>(count + 1).fill(0));
    for (const { cohort, cell, people } of rows) {
      if (cell < 0) sizes[cohort - 1]! += people;
      else returned[cohort - 1]![cell]! += people;
    }
    const overall = Array.from({ length: count + 1 }, (_, k): Rate | null => {
      const done = starts.flatMap((_, i) => (ready[i]![k] ? [i] : []));
      if (done.length === 0) return null;
      const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
      return rate(sum(done.map((i) => returned[i]![k]!)), sum(done.map((i) => sizes[i]!)));
    });
    const cohorts = starts.map((from, i) => ({
      from: from.toISOString(),
      size: sizes[i]!,
      cells: returned[i]!.map((num, k) => (ready[i]![k] ? rate(num, sizes[i]!) : null)),
    }));
    const size = sizes.reduce((a, b) => a + b, 0);
    // самый мелкий из показанных знаменателей общей строки, без неё число пришедших
    const dens = overall.flatMap((cell) => (cell ? [cell.den] : []));
    return { cohorts, overall, smallest: dens.length ? Math.min(...dens) : size };
  };
}

export async function retention(
  scope: Scope,
  query: RetentionQuery,
): Promise<Omit<RetentionResult, keyof Base>> {
  const { period, previous, warnings, project, client } = scope;
  const count = query.count ?? RETENTION_COUNT[query.unit].byDefault;

  const bounds = scope.boundaries(query.unit);
  const rows = await arrivals(scope, query, period, bounds, count);
  const table = tabulator(scope, query, bounds, count);
  const { cohorts, overall, smallest } = table(rows);
  const result: Omit<RetentionResult, keyof Base> = {
    kind: 'retention',
    unit: query.unit,
    cohorts,
    overall,
  };
  const denominators = [smallest];
  let safari = rows.some((row) => row.safari);

  if (previous) {
    const earlierBounds = scope.boundaries(query.unit, previous);
    const earlier = await arrivals(scope, query, previous, earlierBounds, count);
    const before = tabulator(scope, query, earlierBounds, count)(earlier);
    result.previousOverall = before.overall;
    result.diff = overall.map((now, k) => {
      const then = before.overall[k];
      return now && then ? diffOfRates(now.num, now.den, then.num, then.den) : null;
    });
    denominators.push(before.smallest);
    safari ||= earlier.some((row) => row.safari);
  }

  if (query.breakdown) {
    const keys = [...new Set(rows.map((row) => row.key!))];
    const groups = keys.map((key) => ({ key, ...table(rows.filter((row) => row.key === key)) }));
    result.groups = groups.map(({ key, overall }) => ({ key, overall }));
    warnings.push(...smallGroups(groups.map((g) => g.smallest), 'people'));
    if (rows[0]?.truncated) warnings.push(groupsTruncated(MAX_GROUPS));
  }

  if (safari) warnings.push(safariGuests);
  const since = (previous ?? period).from;
  const steps = [query.start, query.back];
  const names = steps.map((s) => s.event);
  warnings.push(
    ...smallSample(...denominators),
    ...(await eventCoverage(client, project.id, names, since)),
    ...(await arrivalsUnreliable(client, project.id, query.start.event, since)),
    ...(await filterDropsServerEvents(client, project.id, query.filters, steps)),
  );
  return result;
}
