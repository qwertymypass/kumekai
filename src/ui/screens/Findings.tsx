import { useGet, type ProjectView, type ReleaseItem, type Report, type ReportItem } from '../api.js';
import { isToday, shortDay, time } from '../format.js';
import { AgentBadge, Empty, Header, Link, Load, NotConnected } from '../parts.js';
import { t } from '../strings.js';
import { ReportText } from './Report.js';

const NARROW = 860;

export function Findings({ project, id }: { project: ProjectView; id?: string }) {
  const list = useGet<ReportItem[]>(`/${project.slug}/reports`);
  const open = id ?? list.data?.[0]?.id;
  const report = useGet<Report>(open ? `/${project.slug}/reports/${encodeURIComponent(open)}` : null);
  const releases = useGet<ReleaseItem[]>(`/${project.slug}/releases`);
  const row = (item: ReportItem) => (
    <Link
      key={item.id}
      className="row"
      href={`/${project.slug}/findings/${item.id}`}
      aria-current={item.id === open ? 'true' : undefined}
      onClick={(event) => {
        // на телефоне отчёт под списком не виден: открывается отдельной страницей
        if (innerWidth <= NARROW && !event.metaKey && !event.ctrlKey) {
          event.currentTarget.href = `/r/${item.id}`;
          event.preventDefault();
          location.assign(`/r/${item.id}`);
        }
      }}
    >
      <AgentBadge name={item.author.name} />
      <strong>{item.title}</strong>
      <time dateTime={item.createdAt}>{isToday(item.createdAt) ? time(item.createdAt) : shortDay(item.createdAt)}</time>
      <small>{item.summary}</small>
    </Link>
  );
  return (
    <>
      <Header trail={[project.name, t.nav.findings]}>
        {open && (
          <Link className="pill" href={`/r/${open}`}>
            {t.findings.full}
          </Link>
        )}
      </Header>
      <Load from={list}>
        {(items) => {
          if (items.length === 0 && !id && !project.lastEventAt) return <NotConnected project={project} />;
          if (items.length === 0 && !id) {
            return (
              <Empty title={t.findings.emptyTitle} text={t.findings.empty} example={t.findings.example}>
                <Link className="btn" href="/settings">
                  {t.findings.toSettings}
                </Link>
              </Empty>
            );
          }
          const today = items.filter((item) => isToday(item.createdAt));
          const earlier = items.filter((item) => !isToday(item.createdAt));
          return (
            <div className="split">
              <nav className="list" aria-label={t.nav.findings}>
                {today.length > 0 && <h3>{t.findings.today}</h3>}
                {today.map(row)}
                {earlier.length > 0 && <h3>{t.findings.earlier}</h3>}
                {earlier.map(row)}
              </nav>
              <div className="scr">
                <Load from={report}>{(data) => <ReportText report={data} releases={releases.data} />}</Load>
              </div>
            </div>
          );
        }}
      </Load>
    </>
  );
}
