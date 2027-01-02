import type { Diff, Field, FunnelResult, PagesResult } from '../../server/query/types.js';
import type { Query, QueryResult, ReleaseItem } from '../api.js';
import { day, formatCount, formatRate, moment, rateText } from '../format.js';
import { Warnings } from '../parts.js';
import { t } from '../strings.js';
import { Bars } from './Bars.js';
import { Heat } from './Heat.js';
import { Line } from './Line.js';

export function groupLabel(field: Field | undefined, key: string): string {
  if (field === 'device') return t.labels.device[key] ?? key;
  if (field === 'browser') return t.labels.browser[key] ?? key;
  if (field === 'account') return t.labels.account[key] ?? key;
  return key;
}

const seconds = (s: number | null) =>
  s === null ? '–' : s < 60 ? `${Math.round(s)} ${t.pages.seconds}` : `${Math.round(s / 60)} ${t.pages.minutes}`;

export function PagesTable({ rows }: { rows: PagesResult['rows'] }) {
  return (
    <div className="wide">
      <table>
        <thead>
          <tr>
            <th>{t.pages.path}</th>
            <th>{t.pages.people}</th>
            <th>{t.pages.end}</th>
            <th>{t.pages.time}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.path}>
              <td className="path">{row.path}</td>
              <td>{formatCount(row.people)}</td>
              <td>{rateText(row.reachedEnd)}</td>
              <td>{seconds(row.medianSeconds)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Изменение к прошлому периоду. Если интервал включает ноль, так и сказано. */
export function Change({ total, previous, diff }: { total: number; previous?: number; diff?: Diff }) {
  if (previous === undefined) return null;
  const change = previous > 0 ? (total - previous) / previous : null;
  const noise = diff ? diff.low <= 0 && diff.high >= 0 : false;
  return (
    <p className="dl">
      {change !== null && !noise && (
        <b className={change < 0 ? 'down' : undefined}>
          {change < 0 ? '−' : '+'}
          {formatRate(Math.abs(change))}{' '}
        </b>
      )}
      {t.chart.before} {formatCount(previous)}
      {noise && `, ${t.chart.noise}`}
    </p>
  );
}

/** Доли шагов против прошлого периода: с интервалом, чтобы случайное не выглядело ростом. */
function Deltas({ result }: { result: FunnelResult }) {
  const { steps, previousSteps, diff } = result;
  if (!previousSteps) return null;
  const points = (v: number) => `${v < 0 ? '−' : '+'}${formatRate(Math.abs(v)).slice(0, -1)}`;
  return (
    <ul className="deltas">
      {steps.slice(1).map((step, n) => {
        const d = diff?.[n + 1];
        return (
          <li key={n}>
            {step.label}: <b>{rateText(step.rate)}</b>, {t.chart.before} {rateText(previousSteps[n + 1]!.rate)}
            {d && (
              <span className="mut">
                {' '}
                ({d.low <= 0 && d.high >= 0 ? t.chart.noise : t.chart.range(points(d.low), points(d.high))})
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

const isEmpty = (result: QueryResult) =>
  result.kind === 'trend'
    ? result.total === 0
    : result.kind === 'funnel'
      ? result.steps[0]!.count === 0
      : result.kind === 'retention'
        ? result.cohorts.every((c) => c.size === 0)
        : result.rows.length === 0;

type Props = {
  query: Query;
  result: QueryResult;
  releases?: ReleaseItem[];
  compact?: boolean;
  hideTotal?: boolean;
  height?: number;
};

/** График любого вида запроса. */
export function QueryChart({ query, result, releases = [], compact, hideTotal, height }: Props) {
  if (isEmpty(result)) return <p className="none">{t.chart.empty}</p>;
  const { tz } = result.period;
  // отрезки, которые ещё не начались, выглядели бы провалом до нуля
  const started = <P extends { at: string }>(points: P[]) => points.filter((p) => p.at <= result.computedAt);
  const unfinished = result.computedAt < result.period.to;
  const marks = releases.map(({ at, name }) => ({ at, name: `${t.chart.release} ${name}` }));

  switch (result.kind) {
    case 'trend': {
      const points = started(result.points).map((p) => ({ ...p, label: day(p.at, tz) }));
      const breakdown = query.kind === 'trend' ? query.breakdown : undefined;
      return (
        <>
          {!hideTotal && (
            <>
              <div className="val">{formatCount(result.total)}</div>
              <Change total={result.total} previous={result.previousTotal} diff={result.diff} />
            </>
          )}
          {result.groups ? (
            <Bars
              rows={result.groups.map((g) => {
                const name = groupLabel(breakdown, g.key);
                const share = result.total > 0 ? ` (${formatRate(g.total / result.total)})` : '';
                return { name, value: g.total, text: formatCount(g.total), note: `${name}: ${formatCount(g.total)}${share}` };
              })}
            />
          ) : (
            points.length > 1 && (
              <Line
                points={points}
                format={formatCount}
                label={`${query.kind === 'trend' ? query.event : ''}: ${formatCount(result.total)}`}
                marks={marks}
                unfinished={unfinished}
                height={height ?? (compact ? 120 : 180)}
              />
            )
          )}
        </>
      );
    }
    case 'funnel': {
      const last = result.steps.length - 1;
      const points = started(result.points ?? []).map((p) => ({ at: p.at, label: day(p.at, tz), value: p.rate.value }));
      const breakdown = query.kind === 'funnel' ? query.breakdown : undefined;
      return (
        <>
          <Bars
            rows={result.steps.map((s, i) => ({
              name: s.label,
              value: s.count,
              text: formatCount(s.count),
              note: i ? `${s.label}: ${rateText(s.rate)} ${t.chart.fromPrevious.toLowerCase()}` : s.label,
            }))}
          />
          <Deltas result={result} />
          {result.groups && (
            <div className="more">
              <Bars
                rows={result.groups.map((g) => {
                  const rate = g.steps[last]!.fromStart;
                  const name = groupLabel(breakdown, g.key);
                  return { name, value: rate.value ?? 0, text: rateText(rate), note: `${name}: ${formatCount(rate.num)} из ${formatCount(rate.den)}` };
                })}
              />
            </div>
          )}
          {points.length > 1 && !compact && (
            <div className="more">
              <Line points={points} format={formatRate} label={t.funnels.daily} marks={marks} unfinished={unfinished} />
            </div>
          )}
        </>
      );
    }
    case 'retention':
      return <Heat result={result} />;
    case 'pages':
      return <PagesTable rows={compact ? result.rows.slice(0, 8) : result.rows} />;
  }
}

function table(result: QueryResult): { head: string[]; rows: string[][] } {
  const { tz } = result.period;
  switch (result.kind) {
    case 'trend':
      return result.groups
        ? { head: [t.chart.group, t.chart.total], rows: result.groups.map((g) => [g.key, formatCount(g.total)]) }
        : { head: [t.chart.date, t.chart.value], rows: result.points.map((p) => [day(p.at, tz), formatCount(p.value)]) };
    case 'funnel': {
      const rows = (steps: typeof result.steps, prefix = '') =>
        steps.map((s) => [prefix + s.label, formatCount(s.count), rateText(s.rate), rateText(s.fromStart)]);
      return {
        head: [t.chart.step, t.chart.total, t.chart.fromPrevious, t.chart.fromStart],
        rows: [
          ...rows(result.steps),
          ...rows(result.previousSteps ?? [], `${t.chart.previous}: `),
          ...(result.groups ?? []).flatMap((g) => rows(g.steps, `${g.key}: `)),
        ],
      };
    }
    // эти два вида уже нарисованы таблицей со всеми числами
    case 'retention':
    case 'pages':
      return { head: [], rows: [] };
  }
}

/** Под графиком отчёта: запрос, числа и предупреждения. */
export function QueryDetails({ query, result }: { query: Query; result: QueryResult }) {
  const { head, rows } = table(result);
  const { from, to, tz } = result.period;
  // конец периода не включается
  const end = new Date(Date.parse(to) - 1).toISOString();
  return (
    <>
      <Warnings list={result.warnings} />
      <details>
        <summary>{t.report.details}</summary>
        <p>
          {day(from, tz)} – {day(end, tz)}. {t.report.computed(moment(result.computedAt))}
        </p>
        <pre>{JSON.stringify(query, null, 2)}</pre>
        {rows.length > 0 && (
          <div className="wide">
            <table>
              <thead>
                <tr>
                  {head.map((name) => (
                    <th key={name}>{name}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((row, i) => (
                  <tr key={i}>
                    {row.map((cell, c) => (
                      <td key={c}>{cell}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </details>
    </>
  );
}
