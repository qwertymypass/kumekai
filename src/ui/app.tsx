import { useEffect, useState } from 'react';
import { SIGN_IN, useGet, type ProjectView, type Saved } from './api.js';
import { TipLayer } from './charts/Tip.js';
import { ago } from './format.js';
import { Header, Icon, Link, Load, NotConnected, setupPath, type IconName } from './parts.js';
import { navigate, usePath } from './route.js';
import { Funnels, Overview, Pages, Retention } from './screens/Data.js';
import { Findings } from './screens/Findings.js';
import { Login } from './screens/Login.js';
import { ReportPage } from './screens/Report.js';
import { Settings } from './screens/Settings.js';
import { t } from './strings.js';

const SECTIONS = [
  ['findings', 'inbox'],
  ['overview', 'grid'],
  ['funnels', 'funnel'],
  ['retention', 'back'],
  ['pages', 'page'],
] as const;
type Section = (typeof SECTIONS)[number][0];
const isSection = (value: string | undefined): value is Section => SECTIONS.some(([name]) => name === value);

const SAVED: Record<Saved['query']['kind'], [Section, IconName]> = {
  trend: ['overview', 'line'],
  funnel: ['funnels', 'funnel'],
  retention: ['retention', 'back'],
  pages: ['pages', 'page'],
};
const STALE_MS = 24 * 60 * 60 * 1000;

function Nav({ projects, project, section, saved }: { projects: ProjectView[]; project?: ProjectView; section?: Section; saved: Saved[] }) {
  const last = project?.lastEventAt;
  const fresh = !!last && Date.now() - Date.parse(last) < STALE_MS;
  return (
    <nav className="nav" aria-label={t.app}>
      {project && (
        <label className="proj">
          <span className="sq">{[...project.name][0]}</span>
          <select aria-label={t.nav.project} value={project.slug} onChange={(e) => navigate(`/${e.target.value}/${section ?? 'findings'}`)}>
            {projects.map((p) => (
              <option key={p.id} value={p.slug}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {project &&
        SECTIONS.map(([name, icon]) => (
          <Link key={name} href={`/${project.slug}/${name}`} aria-current={name === section ? 'page' : undefined}>
            <Icon name={icon} />
            {t.nav[name]}
          </Link>
        ))}
      <Link href="/settings" aria-current={section ? undefined : 'page'}>
        <Icon name="key" />
        {t.nav.settings}
      </Link>
      {project && saved.some((item) => item.pinned) && (
        <div className="sec">
          <h3>{t.nav.saved}</h3>
          {saved
            .filter((item) => item.pinned)
            .map((item) => {
              const [to, icon] = SAVED[item.query.kind];
              return (
                <Link key={item.id} href={`/${project.slug}/${to}/${item.id}`}>
                  <Icon name={icon} />
                  <span className="cut">{item.name}</span>
                </Link>
              );
            })}
        </div>
      )}
      {project && (
        <p className="end">
          <span className={fresh ? 'dot' : 'dot old'} />
          {last ? (fresh ? t.status.last(ago(last)) : t.status.stale(ago(last))) : <Link href={setupPath(project)}>{t.status.none}</Link>}
        </p>
      )}
    </nav>
  );
}

function Shell({ projects, reload, onLogout }: { projects: ProjectView[]; reload(): void; onLogout(): void }) {
  const [first, second, id] = usePath().split('/').filter(Boolean).map(decodeSafe);
  const settings = first === 'settings';
  const known = projects.find((p) => p.slug === (settings ? second : first));
  const [lastSlug, setLastSlug] = useState(known?.slug);
  useEffect(() => {
    if (known) setLastSlug(known.slug);
  }, [known]);
  const project = known ?? projects.find((p) => p.slug === lastSlug) ?? projects[0];
  const section = !settings && known && isSection(second) ? second : undefined;
  const saved = useGet<Saved[]>(project ? `/${project.slug}/queries` : null);

  const lost = !settings && !section;
  useEffect(() => {
    if (lost) navigate(project ? `/${project.slug}/findings` : '/settings', true);
  }, [lost, project]);
  useEffect(() => {
    // сколько назад пришло событие, должно быть видно без обновления страницы
    const timer = setInterval(reload, 30_000);
    return () => clearInterval(timer);
  }, [reload]);

  const props = { project: project!, saved: saved.data ?? [], id };
  return (
    <div className="app">
      <Nav projects={projects} project={project} section={section} saved={saved.data ?? []} />
      <main className="win">
        {!section && <Settings projects={projects} slug={second} reload={reload} onLogout={onLogout} />}
        {section === 'findings' && <Findings key={project!.id} project={project!} id={id} />}
        {section && section !== 'findings' && !project!.lastEventAt && (
          <>
            <Header trail={[project!.name, t.nav[section]]} />
            <NotConnected project={project!} />
          </>
        )}
        {section && section !== 'findings' && project!.lastEventAt && (
          <Load from={saved}>
            {() => (
              <div className="full" key={project!.id}>
                {section === 'overview' && <Overview {...props} />}
                {section === 'funnels' && <Funnels {...props} />}
                {section === 'retention' && <Retention {...props} />}
                {section === 'pages' && <Pages {...props} />}
              </div>
            )}
          </Load>
        )}
      </main>
    </div>
  );
}

function decodeSafe(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

export function App() {
  const projects = useGet<ProjectView[]>('/projects');
  const [signedOut, setSignedOut] = useState(false);
  const report = /^\/r\/([^/]+)\/?$/.exec(usePath())?.[1];
  useEffect(() => {
    const show = () => setSignedOut(true);
    addEventListener(SIGN_IN, show);
    return () => removeEventListener(SIGN_IN, show);
  }, []);
  if (signedOut) {
    return (
      <Login
        onDone={() => {
          setSignedOut(false);
          projects.reload();
        }}
      />
    );
  }
  return (
    <>
      {report ? (
        <ReportPage id={decodeSafe(report)} />
      ) : (
        <Load from={projects}>{(list) => <Shell projects={list} reload={projects.reload} onLogout={() => setSignedOut(true)} />}</Load>
      )}
      <TipLayer />
    </>
  );
}
