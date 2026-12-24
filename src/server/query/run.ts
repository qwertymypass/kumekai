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
import { trend } from './trend.js';
import { parseQuery, QueryError, type Query, type QueryResult, type Scope } from './types.js';
import { periodIncomplete, previousCut, releaseCut } from './warnings.js';

const TIMEOUT_MS = 10_000;
// код PostgreSQL query_canceled: сработал statement_timeout
const CANCELED = '57014';

export type QueryContext = {
  db: Db;
  project: Project;
  now: Date;
  /** Предел одного SQL-запроса. Меняется только в тестах. */
  timeoutMs?: number;
};

/** Отрезки запроса и предупреждения о них. Общее для всех видов запросов. */
async function scopeOf(
  client: pg.PoolClient,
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
      period,
      previous,
      boundaries: (interval) => boundariesByHours(period, stepDays(interval)),
      warnings: incomplete ? [releaseCut(compare.days)] : [],
    };
  }

  const period = resolvePeriod(query.period, tz, now);
  const scope: Scope = {
    client,
    project,
    period,
    boundaries: (interval) => boundaries(period, stepDays(interval)),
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

/** Единственный вход для чисел о событиях: проверяет запрос и считает его на одном снимке базы. */
export async function runQuery(ctx: QueryContext, input: Query): Promise<QueryResult> {
  const query = parseQuery(input);
  try {
    return await tx(ctx.db, async (client) => {
      await client.query('set transaction isolation level repeatable read, read only');
      await client.query(`set local statement_timeout = ${Math.trunc(ctx.timeoutMs ?? TIMEOUT_MS)}`);
      const scope = await scopeOf(client, ctx, query);
      const body = await trend(scope, query);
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
      throw new QueryError('Запрос дольше 10 секунд, сократите период');
    }
    throw error;
  }
}
