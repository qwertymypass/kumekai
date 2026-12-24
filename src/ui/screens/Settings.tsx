import { useState, type FormEvent } from 'react';
import type { AgentKind } from '../../server/catalog/tokens.js';
import { api, useGet, type Agent, type ProjectView, type Token } from '../api.js';
import { ago } from '../format.js';
import { AgentBadge, Copy, Header, Load } from '../parts.js';
import { t } from '../strings.js';
import { setTheme, theme } from '../theme.js';

const KINDS: [AgentKind, string][] = [
  ['claude-code', 'Claude Code'],
  ['codex', 'Codex'],
  ['antigravity', 'Antigravity'],
  ['opencode', 'OpenCode'],
  ['other', 'Другая'],
];
const s = t.settings;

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
      <Load from={tokens}>
        {(list) => (
          <ul className="rows">
            {list.map((token) => (
              <li key={token.id} className={token.revokedAt ? 'mut' : undefined}>
                <AgentBadge name={token.name} />
                <span>{token.name}</span>
                <span className="mut">{token.scope === 'write' ? s.write : s.read}</span>
                <span className="mut">{token.revokedAt ? s.revoked : token.lastUsedAt ? s.used(ago(token.lastUsedAt)) : s.unused}</span>
                {!token.revokedAt && (
                  <button
                    className="btn"
                    onClick={() => {
                      if (!confirm(s.revokeSure(token.name))) return;
                      api(`/tokens/${token.id}`, 'DELETE').then(tokens.reload, (e: Error) => setFailed(e.message));
                    }}
                  >
                    {s.revoke}
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </Load>
      {failed && <p role="alert">{failed}</p>}
      {created && (
        <div className="once">
          <p>{s.tokenOnce}</p>
          <Copy text={created.token} />
          {created.agent.kind === 'other' ? (
            <>
              <p>{s.manual}</p>
              <Copy text={`${mcp}\nAuthorization: Bearer <token>`} />
            </>
          ) : (
            <>
              <p>{s.install}</p>
              <Copy text={`node plugin/setup.mjs install --url ${location.origin} --agent ${created.agent.kind}`} />
            </>
          )}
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
    </section>
  );
}

function Projects({ projects, reload }: { projects: ProjectView[]; reload(): void }) {
  const [secret, setSecret] = useState<{ slug: string; key: string } | null>(null);
  const [failed, setFailed] = useState('');
  const form = useForm(async (data) => {
    const text = (name: string) => String(data.get(name)).trim();
    const { project, secretKey } = await api<{ project: ProjectView; secretKey: string }>('/projects', 'POST', {
      name: text('name'),
      slug: text('slug'),
      origins: text('origins').split(/\s+/),
    });
    setSecret({ slug: project.slug, key: secretKey });
    reload();
  });
  return (
    <section>
      <h2>{s.projects}</h2>
      {projects.map((project) => (
        <details key={project.id} className="project" open={secret?.slug === project.slug || undefined}>
          <summary>
            {project.name} <span className="mut">{project.origins.join(', ')}</span>
          </summary>
          <p>{s.snippet}</p>
          <Copy text={project.snippet} />
          {secret?.slug === project.slug && (
            <>
              <p>{s.secretOnce}</p>
              <Copy text={secret.key} />
            </>
          )}
          <button
            className="btn"
            onClick={() => {
              if (!confirm(s.secretSure)) return;
              api<{ secretKey: string }>(`/${project.slug}/secret`, 'POST').then(
                ({ secretKey }) => setSecret({ slug: project.slug, key: secretKey }),
                (e: Error) => setFailed(e.message),
              );
            }}
          >
            {s.newSecret}
          </button>
        </details>
      ))}
      {failed && <p role="alert">{failed}</p>}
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

export function Settings({ projects, reload, onLogout }: { projects: ProjectView[]; reload(): void; onLogout(): void }) {
  const [current, setCurrent] = useState(theme());
  return (
    <>
      <Header trail={[t.nav.settings]} />
      <div className="scr">
        <div className="set">
          <Agents />
          <Projects projects={projects} reload={reload} />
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
