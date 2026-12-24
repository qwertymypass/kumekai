import { useEffect, useRef, useState, type AnchorHTMLAttributes, type PropsWithChildren, type ReactNode } from 'react';
import type { Warning } from '../server/query/types.js';
import type { Loaded } from './api.js';
import { initials } from './format.js';
import { navigate, PERIODS, useFilters } from './route.js';
import { t } from './strings.js';

const ICONS = {
  inbox: 'M2 9l2-6h8l2 6v4H2zM2 9h3.5l1 2h3l1-2H14',
  funnel: 'M2 3h12L9.5 8.5V13l-3-1.5v-3z',
  back: 'M3 8a5 5 0 1 1 1.6 3.7M3 12V8.6h3.4',
  page: 'M4 2h5l3 3v9H4zM9 2v3h3',
  grid: 'M2.5 2.5h4.5v4.5H2.5zM9 2.5h4.5v4.5H9zM2.5 9h4.5v4.5H2.5zM9 9h4.5v4.5H9z',
  line: 'M2 12l4-5 3 3 5-7',
  key: 'M10 2.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7zM7.4 8.6L2.5 13.5M4.5 11.5L6 13',
};
export type IconName = keyof typeof ICONS;
export const Icon = ({ name }: { name: IconName }) => (
  <svg className="i" viewBox="0 0 16 16" aria-hidden="true">
    <path d={ICONS[name]} />
  </svg>
);

/** Ссылка внутри интерфейса: без перезагрузки, но открывается и в новой вкладке. */
export function Link({ href, onClick, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
  return (
    <a
      href={href}
      onClick={(event) => {
        onClick?.(event);
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) return;
        event.preventDefault();
        navigate(href);
      }}
      {...rest}
    />
  );
}

export const AgentBadge = ({ name }: { name: string }) => (
  <span className="ag" title={name}>
    {initials(name)}
  </span>
);

export function Empty({ title, text, example, children }: PropsWithChildren<{ title: string; text: string; example?: string }>) {
  return (
    <div className="empty">
      <h2>{title}</h2>
      <p>{text}</p>
      {example && <blockquote>«{example}»</blockquote>}
      {children}
    </div>
  );
}

export const setupPath = (project: { slug: string }) => `/settings/${project.slug}`;

/** Вместо любого пустого раздела, пока от сайта не пришло ни одного события. */
export const NotConnected = ({ project }: { project: { slug: string } }) => (
  <Empty title={t.setup.noneTitle} text={t.setup.none}>
    <Link className="btn main" href={setupPath(project)}>
      {t.setup.connect}
    </Link>
  </Empty>
);

/** Данные, ошибка с повтором или загрузка. */
export function Load<T>({ from, children }: { from: Loaded<T>; children: (data: T) => ReactNode }) {
  if (from.error && !from.loading && from.data === undefined) {
    return (
      <div className="failed" role="alert">
        <p>{from.error}</p>
        <button className="btn" onClick={from.reload}>
          {t.retry}
        </button>
      </div>
    );
  }
  if (from.data === undefined) return <p className="wait">{t.loading}</p>;
  return <div className={from.loading ? 'stale' : undefined}>{children(from.data)}</div>;
}

export const Warnings = ({ list }: { list: Warning[] }) =>
  list.length > 0 && (
    <ul className="warns">
      {list.map((warning, i) => (
        <li key={i}>{warning.message}</li>
      ))}
    </ul>
  );

export function Header({ trail, filters, sources = [], children }: PropsWithChildren<{ trail: string[]; filters?: boolean; sources?: string[] }>) {
  const { days, group, set } = useFilters();
  // источник из ссылки остаётся в списке, даже если за месяц по нему никто не пришёл
  const asked = group.startsWith('source:') ? group.slice('source:'.length) : null;
  const shown = asked !== null && !sources.includes(asked) ? [asked, ...sources] : sources;
  return (
    <header className="hd">
      {trail.map((part, i) =>
        i < trail.length - 1 ? (
          <span className="mut" key={i}>
            {part} <span aria-hidden="true">/</span>
          </span>
        ) : (
          <b key={i}>{part}</b>
        ),
      )}
      <span className="sp" />
      {children}
      {filters && (
        <>
          <select className="pill" aria-label={t.filters.period} value={days} onChange={(e) => set({ days: Number(e.target.value) })}>
            {PERIODS.map((n) => (
              <option key={n} value={n}>
                {t.filters.days(n)}
              </option>
            ))}
          </select>
          <select className="pill" aria-label={t.filters.group} value={group} onChange={(e) => set({ group: e.target.value })}>
            <option value="">{t.filters.all}</option>
            <option value="account">{t.filters.account}</option>
            <option value="guests">{t.filters.guests}</option>
            {shown.length > 0 && (
              <optgroup label={t.filters.sources}>
                {shown.map((source) => (
                  <option key={source} value={`source:${source}`}>
                    {source}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
        </>
      )}
    </header>
  );
}

export function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new ResizeObserver(() => setWidth(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

export function Copy({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <div className="copy">
      <pre>{text}</pre>
      <button
        type="button"
        className="btn"
        onClick={() =>
          navigator.clipboard?.writeText(text).then(() => {
            setDone(true);
            setTimeout(() => setDone(false), 2000);
          })
        }
      >
        {done ? t.settings.copied : t.settings.copy}
      </button>
    </div>
  );
}
