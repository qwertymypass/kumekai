import { useMemo, useState } from 'react';
import type { FunnelQuery, FunnelResult, PagesResult, RetentionQuery } from '../../server/query/types.js';
import { useGet, useQuery, type ProjectView, type Query, type ReleaseItem, type Saved } from '../api.js';
import { Bars } from '../charts/Bars.js';
import { Line } from '../charts/Line.js';
import { Path } from '../charts/Path.js';
import { PagesTable, QueryChart } from '../charts/QueryChart.js';
import { day, formatCount, formatRate, rateText } from '../format.js';
import { AgentBadge, Empty, Header, Link, Load, Warnings } from '../parts.js';
import { useFilters, withFilters } from '../route.js';
import { t } from '../strings.js';

type Props = { project: ProjectView; saved: Saved[]; id?: string };

function Top({ project, title }: { project: ProjectView; title: string }) {
  const sources = useGet<{ source: string }[]>(`/${project.slug}/sources`);
  return <Header trail={[project.name, title]} filters sources={sources.data?.map((s) => s.source)} />;
}

function Cell({ project, item, releases }: { project: ProjectView; item: Saved; releases?: ReleaseItem[] }) {
  const filters = useFilters();
  const query = withFilters(item.query as Query, filters);
  const loaded = useQuery(project.slug, query);
  return (
    <section className={query.kind === 'trend' ? 'cell' : query.kind === 'pages' ? 'cell w12' : 'cell w6'}>
      <h2>{item.name}</h2>
      <Load from={loaded}>
        {(result) => (
          <>
            <QueryChart query={query} result={result} releases={releases} compact />
            {/* что период не закончен, видно по пунктиру, и на «Обзоре» это повторялось бы в каждой клетке */}
            <Warnings list={result.warnings.filter((w) => w.code !== 'period_incomplete')} />
          </>
        )}
      </Load>
      {item.comment && (
        <p className="say">
          <AgentBadge name={item.author} />
          <span>{item.comment}</span>
        </p>
      )}
    </section>
  );
}

export function Overview({ project, saved }: Props) {
  const pinned = saved.filter((item) => item.pinned);
  const releases = useGet<ReleaseItem[]>(`/${project.slug}/releases`);
  return (
    <>
      <Top project={project} title={t.nav.overview} />
      <div className="scr">
        {pinned.length === 0 ? (
          <Empty title={t.overview.emptyTitle} text={t.overview.empty} example={t.overview.example} />
        ) : (
          <div className="grid">
            {pinned.map((item) => (
              <Cell key={item.id} project={project} item={item} releases={releases.data} />
            ))}
          </div>
        )}
      </div>
    </>
  );
}

/** Самая большая потеря открывается первой. */
function worstStep(steps: FunnelResult['steps']): number {
  const lost = steps.slice(0, -1).map((step, i) => step.count - steps[i + 1]!.count);
  return Math.max(0, lost.indexOf(Math.max(...lost)));
}

function Way({ result }: { result: FunnelResult }) {
  const { steps } = result;
  const [picked, setPicked] = useState<number | null>(null);
  if (steps[0]!.count === 0) return <p className="none">{t.funnels.noPeople}</p>;
  const selected = Math.min(picked ?? worstStep(steps), steps.length - 2);
  const step = steps[selected]!;
  const next = steps[selected + 1]!;
  const lost = step.count - next.count;
  const points = (result.points ?? [])
    .filter((p) => p.at <= result.computedAt)
    .map((p) => ({ at: p.at, label: day(p.at, result.period.tz), value: p.rate.value }));
  return (
    <>
      <h1>{lost > 0 ? t.funnels.lost(formatCount(lost), step.label) : t.funnels.noLoss(step.label)}</h1>
      <p className="sub">
        {step.count > 0 && t.funnels.passed(formatCount(next.count), formatCount(step.count), rateText(next.rate), next.label)}{' '}
        <span className="mut">{t.funnels.window(result.windowDays)}</span>
      </p>
      <div className="steps" style={{ gridTemplateColumns: `repeat(${steps.length}, minmax(0, 1fr))` }}>
        {steps.map((s, i) => (
          <button key={i} aria-pressed={i === selected} onClick={() => setPicked(Math.min(i, steps.length - 2))}>
            <strong>{formatCount(s.count)}</strong>
            <span>{s.label}</span>
          </button>
        ))}
      </div>
      <Path steps={steps} selected={selected} onSelect={setPicked} />
      <Warnings list={result.warnings} />
      <div className="under">
        <div>
          <h2>{t.funnels.sources}</h2>
          <Bars
            rows={(result.groups ?? []).map((g) => {
              const rate = g.steps.at(-1)!.fromStart;
              return { name: g.key, value: rate.value ?? 0, text: rateText(rate), note: `${g.key}: ${formatCount(rate.num)} из ${formatCount(rate.den)}` };
            })}
          />
        </div>
        <div>
          <h2>{t.funnels.daily}</h2>
          {points.length > 1 && <Line points={points} format={formatRate} label={t.funnels.daily} unfinished />}
        </div>
      </div>
    </>
  );
}

export function Funnels({ project, saved, id }: Props) {
  const filters = useFilters();
  const funnels = saved.filter((item) => item.query.kind === 'funnel');
  const current = funnels.find((item) => item.id === id) ?? funnels[0];
  const query = useMemo(
    () =>
      current && {
        ...withFilters(current.query as FunnelQuery, filters),
        breakdown: 'source' as const,
        interval: 'day' as const,
      },
    [current, filters],
  );
  const loaded = useQuery(project.slug, query ?? null);
  return (
    <>
      <Top project={project} title={t.nav.funnels} />
      <div className="scr">
        {!current ? (
          <Empty title={t.funnels.emptyTitle} text={t.funnels.empty} example={t.funnels.example} />
        ) : (
          <div className="way">
            {funnels.length > 1 && (
              <nav className="tabs">
                {funnels.map((item) => (
                  <Link key={item.id} href={`/${project.slug}/funnels/${item.id}${location.search}`} aria-current={item === current ? 'true' : undefined}>
                    {item.name}
                  </Link>
                ))}
              </nav>
            )}
            <Load from={loaded}>{(result) => <Way key={current.id} result={result as FunnelResult} />}</Load>
          </div>
        )}
      </div>
    </>
  );
}

const VISITS: RetentionQuery = { kind: 'retention', start: { event: 'page_view' }, back: { event: 'page_view' }, unit: 'week' };

export function Retention({ project, saved, id }: Props) {
  const filters = useFilters();
  const own = saved.filter((item) => item.query.kind === 'retention');
  const current = own.find((item) => item.id === id) ?? own.find((item) => item.pinned);
  const base = (current?.query as RetentionQuery | undefined) ?? VISITS;
  // за неделю недельных групп не сложить
  const query = withFilters({ ...base, ...(filters.days < 14 && { unit: 'day' as const, count: undefined }) }, filters);
  const loaded = useQuery(project.slug, query);
  return (
    <>
      <Top project={project} title={t.nav.retention} />
      <div className="scr">
        <div className="way">
          <h1>{current?.name ?? t.retention.title}</h1>
          <Load from={loaded}>
            {(result) => (
              <>
                <QueryChart query={query} result={result} />
                <Warnings list={result.warnings} />
              </>
            )}
          </Load>
        </div>
      </div>
    </>
  );
}

export function Pages({ project }: Props) {
  const filters = useFilters();
  const loaded = useQuery(project.slug, withFilters({ kind: 'pages', limit: 200 }, filters));
  return (
    <>
      <Top project={project} title={t.nav.pages} />
      <div className="scr">
        <div className="way">
          <Load from={loaded}>
            {(result) => {
              const { rows } = result as PagesResult;
              return (
                <>
                  {rows.length > 0 ? <PagesTable rows={rows} /> : <p className="none">{t.chart.empty}</p>}
                  <Warnings list={result.warnings} />
                </>
              );
            }}
          </Load>
        </div>
      </div>
    </>
  );
}
