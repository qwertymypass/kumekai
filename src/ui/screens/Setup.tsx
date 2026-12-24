import { useEffect, useRef, useState, type PropsWithChildren } from 'react';
import { api, useGet, type Install, type ProjectView, type Token } from '../api.js';
import { ago, formatCount } from '../format.js';
import { Copy, Header, Link, Load } from '../parts.js';
import { t } from '../strings.js';
import { Connect } from './Connect.js';

const s = t.setup;
const POLL_MS = 3000;
const LOCAL = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);

const Step = ({ title, children }: PropsWithChildren<{ title: string }>) => (
  <li>
    <h2>{title}</h2>
    {children}
  </li>
);

function ServerKey({ project, secret, onSecret, byHand }: { project: ProjectView; secret?: string; onSecret(key: string): void; byHand: boolean }) {
  const [failed, setFailed] = useState('');
  return (
    <Step title={s.server}>
      <p>{s.serverHelp}</p>
      <Copy text={`ANALYTICS_URL=${location.origin}\nANALYTICS_SECRET_KEY=${secret ?? 'sk_…'}`} />
      <p className="mut">{secret ? s.once : s.hidden}</p>
      {byHand && <p className="mut">{s.serverHand}</p>}
      {!secret && (
        <button
          className="btn"
          onClick={() => {
            if (!confirm(s.secretSure)) return;
            api<{ secretKey: string }>(`/${project.slug}/secret`, 'POST').then(
              ({ secretKey }) => onSecret(secretKey),
              (e: Error) => setFailed(e.message),
            );
          }}
        >
          {s.newSecret}
        </button>
      )}
      {failed && <p role="alert">{failed}</p>}
    </Step>
  );
}

function Check({ project, reload }: { project: ProjectView; reload(): void }) {
  const install = useGet<Install>(`/${project.slug}/install`);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const origins = useRef<HTMLTextAreaElement>(null);
  const works = Boolean(install.data?.lastEvent);
  const again = install.reload;
  useEffect(() => {
    // скрытая вкладка сервис не опрашивает
    const timer = setInterval(() => document.hidden || again(), POLL_MS);
    return () => clearInterval(timer);
  }, [again]);
  useEffect(() => {
    // меню и пустые разделы узнают о первом событии сразу
    if (works) reload();
  }, [works, reload]);

  const save = (list: string[]) =>
    api<ProjectView>(`/${project.slug}/origins`, 'POST', { origins: list }).then(
      (saved) => {
        if (origins.current) origins.current.value = saved.origins.join('\n');
        setNote({ ok: true, text: s.saved });
        reload();
      },
      (e: Error) => setNote({ ok: false, text: e.message }),
    );

  return (
    <Step title={s.check}>
      <Load from={install}>
        {({ lastEvent, issues }) => {
          const foreign = issues.filter((i) => i.reason === 'origin_not_allowed' && i.prop && !project.origins.includes(i.prop)).slice(0, 5);
          const other = issues.filter((i) => i.reason !== 'origin_not_allowed');
          return (
            <div className="checks" aria-live="polite">
              {lastEvent ? (
                <div className="state ok">
                  <span className="dot" />
                  <div>
                    <strong>{s.works}</strong>
                    <p>{s.last(lastEvent.name, ago(lastEvent.at))}</p>
                  </div>
                  <Link className="btn main" href={`/${project.slug}/overview`}>
                    {s.toOverview}
                  </Link>
                </div>
              ) : (
                <div className="state">
                  <span className="dot wait-dot" />
                  <div>
                    <p>{s.waiting}</p>
                    {LOCAL && <p className="mut">{s.local}</p>}
                  </div>
                </div>
              )}
              {foreign.map((issue) => (
                <div className="state bad" key={issue.prop}>
                  <div>{s.foreign(issue.prop)}</div>
                  <button className="btn" onClick={() => save([...project.origins, issue.prop])}>
                    {s.allow}
                  </button>
                </div>
              ))}
              {other.length > 0 && (
                <details>
                  <summary>{s.rejected}</summary>
                  <ul className="rows">
                    {other.map((issue, i) => (
                      <li key={i}>
                        <span>{issue.meaning}</span>
                        <span className="mut">
                          {[issue.event, issue.prop, s.times(formatCount(issue.count))].filter(Boolean).join(' · ')}
                        </span>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
          );
        }}
      </Load>
      <details>
        <summary>{s.origins}</summary>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void save(origins.current!.value.split(/\s+/).filter(Boolean));
          }}
        >
          <label>
            {s.originsHelp}
            <textarea ref={origins} rows={3} required defaultValue={project.origins.join('\n')} />
          </label>
          <button className="btn">{s.save}</button>
        </form>
      </details>
      {note && <p role={note.ok ? 'status' : 'alert'}>{note.text}</p>}
    </Step>
  );
}

type Props = { project: ProjectView; secret?: string; onSecret(key: string): void; reload(): void };

/** Что сделать после создания проекта, чтобы от сайта пошли события. */
export function Setup({ project, secret, onSecret, reload }: Props) {
  const [byHand, setByHand] = useState(false);
  const tokens = useGet<Token[]>('/tokens');
  const noAgent = useRef(false);
  // шаг остаётся на месте и после подключения: в нём видно, что получилось
  if (tokens.data?.every((token) => token.revokedAt)) noAgent.current = true;
  return (
    <>
      <Header trail={[t.nav.settings, project.name]}>
        <Link className="pill" href="/settings">
          {t.nav.settings}
        </Link>
      </Header>
      <div className="scr">
        <div className="set">
          <section>
            <h1>{s.title(project.name)}</h1>
            <div className="acts">
              <button className="btn" aria-pressed={!byHand} onClick={() => setByHand(false)}>
                {s.byAgent}
              </button>
              <button className="btn" aria-pressed={byHand} onClick={() => setByHand(true)}>
                {s.byHand}
              </button>
            </div>
          </section>
          <ol className="guide">
            {byHand ? (
              <>
                <Step title={s.paste}>
                  <p>{s.pasteHelp}</p>
                  <Copy text={project.snippet} />
                </Step>
                <Step title={s.events}>
                  <p>{s.eventsHelp}</p>
                  <Copy text={s.eventsCode} />
                </Step>
              </>
            ) : (
              <>
                {noAgent.current && (
                  <Step title={s.noAgent}>
                    <Connect tokens={tokens} />
                  </Step>
                )}
                <Step title={s.ask}>
                  <p>{s.askHelp}</p>
                  <Copy text={s.phrase(project.slug)} />
                </Step>
              </>
            )}
            <ServerKey project={project} secret={secret} onSecret={onSecret} byHand={byHand} />
            <Check project={project} reload={reload} />
          </ol>
        </div>
      </div>
    </>
  );
}
