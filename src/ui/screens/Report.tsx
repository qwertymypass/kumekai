import { gfmTableFromMarkdown } from 'mdast-util-gfm-table';
import { gfmTable } from 'micromark-extension-gfm-table';
import type { ReactNode } from 'react';
import Markdown, { type Components } from 'react-markdown';
import { useGet, type ReleaseItem, type Report } from '../api.js';
import { QueryChart, QueryDetails } from '../charts/QueryChart.js';
import { moment } from '../format.js';
import { AgentBadge, Header, Link, Load } from '../parts.js';
import { t } from '../strings.js';

// из расширений GFM нужны только таблицы: автоссылки сделали бы нажимаемым текст посетителей
function tables(this: unknown) {
  const data = (this as { data(): Record<string, unknown[] | undefined> }).data();
  (data.micromarkExtensions ??= []).push(gfmTable());
  (data.fromMarkdownExtensions ??= []).push(gfmTableFromMarkdown());
}

type CodeNode = { properties?: { className?: unknown }; data?: { meta?: string | null } };

export function ReportText({ report, releases }: { report: Report; releases?: ReleaseItem[] }) {
  const components: Components = {
    pre({ node, children }): ReactNode {
      const code = node?.children[0] as CodeNode | undefined;
      const [name = '', flag] = (code?.data?.meta ?? '').split(/\s+/);
      if (!String(code?.properties?.className ?? '').includes('language-query')) return <pre>{children}</pre>;
      if (flag === 'hidden') return null;
      const block = Object.hasOwn(report.results, name) ? report.results[name] : undefined;
      if (!block) return <p className="none">{t.report.broken}</p>;
      return (
        <figure className="fig">
          <div className="in">
            <QueryChart query={block.query} result={block.result} releases={releases} />
          </div>
          <QueryDetails query={block.query} result={block.result} />
        </figure>
      );
    },
    a: ({ href, children }) =>
      href && /^https?:/.test(href) ? (
        <a className="lnk" href={href} target="_blank" rel="noreferrer">
          {children}
        </a>
      ) : (
        <>{children}</>
      ),
    // картинка с чужого адреса сообщила бы, кто и когда читает отчёт
    img: ({ alt }) => <>{alt}</>,
    table: ({ children }) => (
      <div className="wide">
        <table>{children}</table>
      </div>
    ),
  };
  return (
    <article className="doc">
      <h1>{report.title}</h1>
      <div className="meta">
        <span>
          <AgentBadge name={report.author.name} />
          {report.author.name}
        </span>
        <span>{moment(report.createdAt)}</span>
        {report.versions > 1 && <span>{t.report.version(report.version, report.versions)}</span>}
        {report.archivedAt && <span>{t.report.archived}</span>}
      </div>
      {report.looseNumbers.length > 0 && <p className="loose">{t.report.loose(report.looseNumbers.join(', '))}</p>}
      <p className="sum">{report.summary}</p>
      <Markdown remarkPlugins={[tables]} components={components}>
        {report.body}
      </Markdown>
    </article>
  );
}

/** Отчёт на весь экран по короткой ссылке. */
export function ReportPage({ id }: { id: string }) {
  const loaded = useGet<{ slug: string; report: Report }>(`/reports/${encodeURIComponent(id)}`);
  const slug = loaded.data?.slug;
  const releases = useGet<ReleaseItem[]>(slug ? `/${slug}/releases` : null);
  return (
    <main className="win alone">
      <Header trail={[loaded.data?.report.title ?? t.app]}>
        {slug && (
          <Link className="pill" href={`/${slug}/findings/${id}`}>
            {t.report.back}
          </Link>
        )}
      </Header>
      <div className="scr">
        <Load from={loaded}>{({ report }) => <ReportText report={report} releases={releases.data} />}</Load>
      </div>
    </main>
  );
}
