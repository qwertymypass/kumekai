import pg from 'pg';
import type { Project } from '../catalog/projects.js';
import { findRelease } from '../catalog/releases.js';
import { tx, type Db } from '../db.js';
import {
  aroundRelease,
  boundaries,
  boundariesByHours,
  previousPeriod,
  resolved,
  resolvePeriod,
} from './period.js';
import { funnel } from './funnel.js';
import { pages } from './pages.js';
import { retention } from './retention.js';
import { trend } from './trend.js';
import {
  parseQuery,
  QueryError,
  type Query,
  type QueryResult,
  type Reader,
  type Scope,
} from './types.js';
import { periodIncomplete, previousCut, releaseCut } from './warnings.js';

const TIMEOUT_MS = 10_000;
// код PostgreSQL query_canceled: сработал statement_timeout
const CANCELED = '57014';
const TOO_SLOW = 'Запрос дольше 10 секунд, сократите период';

export type QueryContext = {
  db: Db;
  project: Project;
  now: Date;
  /** Предел всего запроса. Меняется только в тестах. */
  timeoutMs?: number;
};

/**
 * Общий предел на все обращения к базе: перед каждым statement_timeout равен остатку,
 * а без остатка обращение не отправляется.
 */
function withDeadline(client: pg.PoolClient, deadline: number): Reader {
  return {
    async query<R extends pg.QueryResultRow>(text: string, params?: unknown[]) {
      // целые миллисекунды: 0 отключил бы предел
      const left = Math.floor(deadline - performance.now());
      if (left <= 0) throw new QueryError(TOO_SLOW);
      await client.query(`set local statement_timeout = ${left}`);
      return client.query<R>(text, params);
    },
  };
}

/** Отрезки запроса и предупреждения о них. Общее для всех видов запросов. */
async function scopeOf(
  client: Reader,
  { project, now }: QueryContext,
  query: Query,
): Promise<Scope> {
  const { compare } = query;
  const tz = project.timezone;
  const stepDays = (interval: 'day' | 'week') => (interval === 'week' ? 7 : 1);

  if (compare?.type === 'release') {
    const release = await findRelease(client, project.id, compare.releaseId);
    if (!release) throw new QueryError('Неверный запрос. compare.releaseId: релиз не найден');
    const { period, previous, incomplete } = aroundRelease(release.at, compare.days, tz, now);
    return {
      client,
      project,
      now,
      period,
      previous,
      boundaries: (interval, range = period) => boundariesByHours(range, stepDays(interval)),
      warnings: incomplete ? [releaseCut(compare.days)] : [],
    };
  }

  const period = resolvePeriod(query.period, tz, now);
  const scope: Scope = {
    client,
    project,
    now,
    period,
    boundaries: (interval, range = period) => boundaries(range, stepDays(interval)),
    warnings: [],
  };
  const unfinished = Date.parse(period.to) > now.getTime();
  if (compare) {
    scope.previous = previousPeriod(period);
    if (unfinished) {
      // сравниваются равные куски: от прошлого берётся столько, сколько прошло от этого
      const from = Date.parse(scope.previous.from);
      const elapsed = Math.max(0, now.getTime() - Date.parse(period.from));
      scope.previous = resolved(from, Math.min(from + elapsed, Date.parse(scope.previous.to)), tz);
    }
  }
  if (unfinished) scope.warnings.push(compare ? previousCut : periodIncomplete);
  return scope;
}

/** Расчёт вида запроса: всё, кроме общих полей ответа. */
function compute(scope: Scope, query: Query) {
  switch (query.kind) {
    case 'trend':
      return trend(scope, query);
    case 'funnel':
      return funnel(scope, query);
    case 'retention':
      return retention(scope, query);
    case 'pages':
      return pages(scope, query);
  }
}

/** Единственный вход для чисел о событиях: проверяет запрос и считает его на одном снимке базы. */
export async function runQuery(ctx: QueryContext, input: Query): Promise<QueryResult> {
  const deadline = performance.now() + (ctx.timeoutMs ?? TIMEOUT_MS);
  const query = parseQuery(input);
  try {
    return await tx(ctx.db, async (client) => {
      await client.query('set transaction isolation level repeatable read, read only');
      // Без свежей статистики (новая установка, загрузка до autoanalyze) оценки строк падают до
      // единиц, и соединения по человеку и источнику идут вложенным циклом по всем парам строк.
      // Запрет действует на все запросы этой транзакции; соединять в них надо по равенству
      await client.query('set local enable_nestloop = off');
      const scope = await scopeOf(withDeadline(client, deadline), ctx, query);
      const body = await compute(scope, query);
      return {
        ...body,
        computedAt: ctx.now.toISOString(),
        period: scope.period,
        ...(scope.previous && { previous: scope.previous }),
        warnings: scope.warnings,
      };
    });
  } catch (error) {
    if (error instanceof pg.DatabaseError && error.code === CANCELED) {
      throw new QueryError(TOO_SLOW);
    }
    throw error;
  }
}
