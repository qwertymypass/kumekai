import { useState, type FormEvent } from 'react';
import type { AgentKind } from '../../server/catalog/tokens.js';
import { api, useGet, type Agent, type ProjectView, type Token } from '../api.js';
import { ago } from '../format.js';
import { AgentBadge, Copy, Header, Link, Load, setupPath } from '../parts.js';
import { navigate } from '../route.js';
import { t } from '../strings.js';
import { setTheme, theme } from '../theme.js';
import { Connect } from './Connect.js';
import { Setup } from './Setup.js';

const KINDS: [AgentKind, string][] = [
  ['claude-code', 'Claude Code'],
  ['codex', 'Codex'],
  ['antigravity', 'Antigravity'],
  ['opencode', 'OpenCode'],
  ['other', 'Другая'],
];
const s = t.settings;
type Created = { project: Omit<ProjectView, 'lastEventAt'>; secretKey: string };

/** Отправляет форму и показывает ошибку под ней. */
function useForm(submit: (data: FormData) => Promise<void>) {
  const [error, setError] = useState('');
  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    submit(new FormData(form)).then(
      () => {
        setError('');
        form.reset();
      },
      (e: Error) => setError(e.message),
    );
  };
  return { onSubmit, error: error && <p role="alert">{error}</p> };
}

function Agents() {
  const tokens = useGet<Token[]>('/tokens');
  const [created, setCreated] = useState<{ agent: Agent; token: string } | null>(null);
  const [failed, setFailed] = useState('');
  const form = useForm(async (data) => {
    setCreated(await api('/tokens', 'POST', Object.fromEntries(data)));
    tokens.reload();
  });
  const mcp = `${location.origin}/mcp`;
  return (
    <section>
      <h2>{s.agents}</h2>
      <p className="mut">{s.agentsHelp}</p>
      <Connect tokens={tokens} />
      <Load from={tokens}>
        {(list) => {
          const active = list.filter((token) => !token.revokedAt);
          const revoked = list.length - active.length;
          return (
            <>
              <ul className="rows">
                {active.map((token) => (
                  <li key={token.id}>
                    <AgentBadge name={token.name} />
                    <span>{token.name}</span>
                    <span className="mut">{token.scope === 'write' ? s.write : s.read}</span>
                    <span className="mut">{token.lastUsedAt ? s.used(ago(token.lastUsedAt)) : s.unused}</span>
                    <button
                      className="btn"
                      onClick={() => {
                        if (!confirm(s.revokeSure(token.name))) return;
                        api(`/tokens/${token.id}`, 'DELETE').then(tokens.reload, (e: Error) => setFailed(e.message));
                      }}
                    >
                      {s.revoke}
                    </button>
                  </li>
                ))}
              </ul>
              {revoked > 0 && <p className="mut">{s.revokedList(revoked)}</p>}
            </>
          );
        }}
      </Load>
      {failed && <p role="alert">{failed}</p>}
      <details>
        <summary>{s.byToken}</summary>
        {created && (
          <div className="once">
            <p>{s.tokenOnce}</p>
            <Copy text={created.token} />
            <p>{s.manual}</p>
            <Copy text={`${mcp}\nAuthorization: Bearer <token>`} />
          </div>
        )}
        <form className="form" onSubmit={form.onSubmit}>
          <label>
            {s.agentName}
            <input name="name" required maxLength={60} defaultValue="Claude Code" />
          </label>
          <label>
            {s.agentKind}
            <select name="kind">
              {KINDS.map(([kind, name]) => (
                <option key={kind} value={kind}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <label>
            {s.scope}
            <select name="scope">
              <option value="write">{s.write}</option>
              <option value="read">{s.read}</option>
            </select>
          </label>
          <button className="btn main">{s.createToken}</button>
          {form.error}
        </form>
      </details>
    </section>
  );
}

function Projects({ projects, onCreated }: { projects: ProjectView[]; onCreated(created: Created): void }) {
  const form = useForm(async (data) => {
    const text = (name: string) => String(data.get(name)).trim();
    onCreated(
      await api<Created>('/projects', 'POST', {
        name: text('name'),
        slug: text('slug'),
        origins: text('origins').split(/\s+/),
      }),
    );
  });
  return (
    <section>
      <h2>{s.projects}</h2>
      <ul className="rows">
        {projects.map((project) => (
          <li key={project.id}>
            <span>{project.name}</span>
            <span className="mut">{project.lastEventAt ? t.status.stale(ago(project.lastEventAt)) : t.status.none}</span>
            <Link className="btn" href={setupPath(project)}>
              {t.setup.open}
            </Link>
          </li>
        ))}
      </ul>
      <form className="form" onSubmit={form.onSubmit}>
        <label>
          {s.projectName}
          <input name="name" required maxLength={100} />
        </label>
        <label>
          {s.slug}
          <input name="slug" required pattern="[a-z0-9][a-z0-9\-]*" placeholder="my-site" />
        </label>
        <label className="long">
          {s.origins}
          <textarea name="origins" required rows={2} placeholder="https://example.com" />
        </label>
        <button className="btn main">{s.createProject}</button>
        {form.error}
      </form>
    </section>
  );
}

type Props = { projects: ProjectView[]; slug?: string; reload(): void; onLogout(): void };

export function Settings({ projects, slug, reload, onLogout }: Props) {
  const [current, setCurrent] = useState(theme());
  // ключ живёт, пока открыты настройки: сервер его больше не покажет
  const [created, setCreated] = useState<Created | null>(null);
  const fresh = created?.project.slug === slug ? created : null;
  const project = projects.find((p) => p.slug === slug) ?? (fresh && { ...fresh.project, lastEventAt: null });
  if (project) {
    return (
      <Setup
        key={project.id}
        project={project}
        secret={fresh?.secretKey}
        onSecret={(secretKey) => setCreated({ project, secretKey })}
        reload={reload}
      />
    );
  }
  return (
    <>
      <Header trail={[t.nav.settings]} />
      <div className="scr">
        <div className="set">
          <Agents />
          <Projects
            projects={projects}
            onCreated={(next) => {
              setCreated(next);
              reload();
              navigate(setupPath(next.project));
            }}
          />
          <section>
            <h2>{s.look}</h2>
            <div className="acts">
              {(['dark', 'light'] as const).map((name) => (
                <button
                  key={name}
                  className="btn"
                  aria-pressed={current === name}
                  onClick={() => {
                    setTheme(name);
                    setCurrent(name);
                  }}
                >
                  {s[name]}
                </button>
              ))}
              <button className="btn" onClick={() => api('/logout', 'POST').then(onLogout, onLogout)}>
                {s.logout}
              </button>
            </div>
          </section>
        </div>
      </div>
    </>
  );
}
