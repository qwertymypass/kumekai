import { adder, bucketSql, eventsCte, fieldSql, filterSql, MAX_GROUPS, MISSING_KEY, topGroups } from './sql.js';
import { diffOfRates, rate } from './stats.js';
import type { Base, FunnelQuery, FunnelResult, FunnelStep, Resolved, Scope } from './types.js';
import {
  eventCoverage,
  filterDropsServerEvents,
  groupsTruncated,
  releaseWindowOverlap,
  smallGroups,
  smallSample,
  windowOpen,
} from './warnings.js';

const DEFAULT_WINDOW_DAYS = 7;
const HOUR_MS = 60 * 60 * 1000;
type Row = {
  step: number;
  /** null в строках итогов и групп */
  bucket: number | null;
  /** null в строках итогов и точек */
  key: string | null;
  people: number;
  /** При cut: сколько из них прошли этот шаг первым после cut, начав до него. */
  crossed: number;
  truncated: boolean;
};

/**
 * Одним запросом считает, сколько людей из вошедших за range дошло до каждого шага: всего,
 * по отрезкам даты входа (bounds) и по группам breakdown.
 *
 * filters запроса действуют на события всех шагов, where шага только на свои. Поэтому фильтр по
 * device или browser (кроме neq) отсекает серверный шаг целиком: у следующего шага с сервера нет
 * этих полей, даже если вход с телефона. То же с path, если сервер его не прислал.
 */
async function progress(
  scope: Scope,
  query: FunnelQuery,
  range: Resolved,
  opts: { bounds?: Date[]; breakdown?: FunnelQuery['breakdown']; cut?: string },
): Promise<Row[]> {
  const hours = (query.windowDays ?? DEFAULT_WINDOW_DAYS) * 24;
  // шаги идут и после конца отрезка, пока открыто окно последнего вошедшего
  const until = Math.min(Date.parse(range.to) + hours * HOUR_MS, scope.now.getTime());
  const events = eventsCte(
    scope.project,
    { ...range, to: new Date(until).toISOString() },
    query.filters,
  );
  const { params } = events;
  const add = adder(params);

  const names = add([...new Set(query.steps.map((step) => step.event))]);
  const matches = query.steps.map(({ event, where = [] }, i) => {
    const conditions = [`name = ${add(event)}`, ...where.map((f) => filterSql(f, add))];
    // where может дать null: тогда событие просто не подходит
    return `${conditions.join(' and ')} as is${i + 1}`;
  });
  const key = opts.breakdown
    ? `coalesce(${fieldSql(opts.breakdown, add)}, ${add(MISSING_KEY)}::text)`
    : 'null::text';

  // passed не убывает по шагам, поэтому переход через cut у человека случается не больше одного раза
  const cut = opts.cut && `${add(opts.cut)}::timestamptz`;
  const crossed = cut ? `passed >= ${cut} and prior < ${cut}` : 'false';

  // hits: события шагов, nr различает строки. Каждый следующий CTE это люди, дошедшие до шага:
  // passed это самое раннее время, когда он пройден, used это строка, занятая этим шагом, если другой
  // на это время нет. Следующему шагу годится любая строка не раньше passed, кроме used, поэтому
  // одно событие не закрывает два шага подряд, а выбор среди одновременных не зависит от порядка
  const steps = query.steps.slice(1).map((_, i) => {
    const n = i + 2;
    return `s${n} as materialized (
      select distinct on (person) person, t1, key, passed, ${crossed} as crossed,
             case when same = 1 then only_row end as used
      from (
        select p.person, p.t1, p.key, p.passed as prior, h.ts as passed, count(*) as same, min(h.nr) as only_row
        from s${n - 1} p
        join hits h on h.person = p.person and h.is${n} and h.ts >= p.passed
          and h.ts <= p.t1 + ${add(hours)}::int * interval '1 hour'
          and h.nr is distinct from p.used
        group by p.person, p.t1, p.key, p.passed, h.ts
      ) as reached
      order by person, passed
    )`;
  });
  const ctes = [
    `ev as (${events.sql})`,
    `hits as materialized (
       select person, ts, row_number() over () as nr, ${key} as key, ${matches.join(', ')}
       from ev where name = any(${names}::text[])
     )`,
    // вход: самое раннее событие первого шага внутри отрезка, из него же значение разбивки
    `s1 as materialized (
       select distinct on (person) person, ts as t1, key, ts as passed, false as crossed,
              case when count(*) over (partition by person, ts) = 1 then nr end as used
       from hits where is1 and ts < ${add(range.to)}::timestamptz
       order by person, ts, key
     )`,
    ...steps,
    `reached as (${query.steps
      .map((_, i) => `select ${i + 1} as step, t1, key, crossed from s${i + 1}`)
      .join(' union all ')})`,
  ];

  const bucket = opts.bounds
    ? bucketSql('t1', opts.bounds, add)
    : 'null::int';
  // наборы группировки есть только у заданных разрезов, остальные столбцы это null
  const sets = ['(step)', opts.bounds && '(step, bucket)', opts.breakdown && '(step, key)'];
  const top = opts.breakdown ? topGroups(add, 's1', 'count(*)::int') : undefined;
  if (top) ctes.push(top.ctes);
  ctes.push(
    `labelled as (
       select step, ${bucket} as bucket, ${top ? top.groupKey : 'null::text'} as key, crossed
       from reached
     )`,
    `counted as (
       select step, ${opts.bounds ? 'bucket' : 'null::int as bucket'},
              ${top ? 'key' : 'null::text as key'}, count(*)::int as people,
              count(*) filter (where crossed)::int as crossed
       from labelled group by grouping sets (${sets.filter(Boolean).join(', ')})
     )`,
  );

  // порядок строк задаёт порядок групп: по людям на первом шаге
  const ordered = top
    ? `select step, bucket, key, people, crossed, ${top.truncated} as truncated
       from (
         select *, max(people) filter (where step = 1 and bucket is null) over (partition by key) as total
         from counted
       ) as sized
       order by ${top.order}`
    : 'select step, bucket, key, people, crossed, false as truncated from counted';
  const { rows } = await scope.client.query<Row>(`with ${ctes.join(', ')} ${ordered}`, params);
  return rows;
}

/** Шаги ответа по числу людей на каждом. */
const toSteps = (query: FunnelQuery, counts: number[]): FunnelStep[] =>
  query.steps.map(({ event, label = event }, i) => ({
    event,
    label,
    count: counts[i] ?? 0,
    rate: rate(counts[i] ?? 0, counts[Math.max(i - 1, 0)] ?? 0),
    fromStart: rate(counts[i] ?? 0, counts[0] ?? 0),
  }));

/** Люди по шагам среди строк, отобранных match. */
function countsOf(rows: Row[], match: (row: Row) => boolean): number[] {
  const counts: number[] = [];
  for (const row of rows) if (match(row)) counts[row.step - 1] = row.people;
  return counts;
}

const isTotal = (row: Row) => row.bucket === null && row.key === null;

export async function funnel(
  scope: Scope,
  query: FunnelQuery,
): Promise<Omit<FunnelResult, keyof Base>> {
  const { period, previous, warnings } = scope;
  const windowDays = query.windowDays ?? DEFAULT_WINDOW_DAYS;
  const bounds = query.interval && scope.boundaries(query.interval);
  const rows = await progress(scope, query, period, { bounds, breakdown: query.breakdown });
  const counts = countsOf(rows, isTotal);
  const result: Omit<FunnelResult, keyof Base> = {
    kind: 'funnel',
    windowDays,
    steps: toSteps(query, counts),
  };
  // знаменатели долей шагов
  const denominators = result.steps.slice(1).map((step) => step.rate.den);

  if (bounds) {
    const last = query.steps.length;
    result.points = bounds.slice(0, -1).map((at, i) => {
      const entered = countsOf(rows, (row) => row.bucket === i + 1);
      return { at: at.toISOString(), rate: rate(entered[last - 1] ?? 0, entered[0] ?? 0) };
    });
  }

  if (previous) {
    // при сравнении вокруг релиза прошлый отрезок кончается моментом релиза
    const release = query.compare?.type === 'release' ? previous.to : undefined;
    const earlier = await progress(scope, query, previous, { cut: release });
    const before = countsOf(earlier, isTotal);
    const steps = toSteps(query, before);
    result.previousSteps = steps;
    result.diff = result.steps.map(({ rate: now }, i) => {
      const then = steps[i]!.rate;
      return i === 0 ? null : diffOfRates(now.num, now.den, then.num, then.den);
    });
    denominators.push(...steps.slice(1).map((step) => step.rate.den));

    // окно прошлого отрезка не обрезается: пришедшие до релиза могут дойти уже после него
    if (release && previous.from !== previous.to) {
      const crossed = earlier.filter(isTotal).reduce((sum, row) => sum + row.crossed, 0);
      const open = Date.parse(release) + windowDays * 24 * HOUR_MS > scope.now.getTime();
      if (crossed > 0 || open) warnings.push(releaseWindowOverlap(crossed, open));
    }
  }

  if (query.breakdown) {
    const keys = [...new Set(rows.flatMap((row) => (row.key === null ? [] : [row.key])))];
    result.groups = keys.map((key) => ({
      key,
      steps: toSteps(query, countsOf(rows, (row) => row.key === key)),
    }));
  }

  if (Date.parse(period.to) + windowDays * 24 * HOUR_MS > scope.now.getTime()) {
    warnings.push(windowOpen(previous !== undefined));
  }
  warnings.push(...smallSample(...denominators));
  if (result.groups) {
    // у группы судим по самой ненадёжной доле: знаменатель позднего шага бывает крошечным
    const smallest = result.groups.map((g) => Math.min(...g.steps.slice(1).map((s) => s.rate.den)));
    warnings.push(...smallGroups(smallest, 'people'));
    if (rows[0]?.truncated) warnings.push(groupsTruncated(MAX_GROUPS));
  }
  const events = query.steps.map((step) => step.event);
  warnings.push(
    ...(await eventCoverage(scope.client, scope.project.id, events, (previous ?? period).from)),
    ...(await filterDropsServerEvents(
      scope.client,
      scope.project.id,
      query.filters,
      query.steps,
    )),
  );
  return result;
}
