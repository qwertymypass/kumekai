import { useCallback, useEffect, useState } from 'react';
import type { InstallCheck } from '../server/catalog/events.js';
import type { Project } from '../server/catalog/projects.js';
import type { SavedQuery } from '../server/catalog/queries.js';
import type { Release } from '../server/catalog/releases.js';
import type { Agent, TokenInfo } from '../server/catalog/tokens.js';
import type { Query, QueryResult } from '../server/query/types.js';
import type { ReportSummary, ReportView } from '../server/reports/store.js';
import { t } from './strings.js';

/** Как тип выглядит после JSON: даты становятся строками. */
type Json<T> = T extends Date ? string : T extends object ? { [K in keyof T]: Json<T[K]> } : T;

export type ProjectView = Project & { snippet: string; lastEventAt: string | null };
export type Report = Json<ReportView>;
export type ReportItem = Json<ReportSummary>;
export type Saved = Json<SavedQuery>;
export type ReleaseItem = Json<Release>;
export type Token = Json<TokenInfo>;
export type Install = Omit<Json<InstallCheck>, 'issues'> & {
  issues: (Json<InstallCheck['issues'][number]> & { meaning: string })[];
};
export type { Agent, Query, QueryResult };

export const SIGN_IN = 'aa:sign-in';

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/ui${path}`, {
      method,
      ...(body !== undefined && {
        body: JSON.stringify(body),
        headers: { 'content-type': 'application/json' },
      }),
    });
  } catch {
    throw new ApiError(t.offline, 0);
  }
  const data = await response.json().catch(() => ({}));
  if (response.ok) return data as T;
  if (response.status === 401 && path !== '/login') dispatchEvent(new Event(SIGN_IN));
  throw new ApiError((data as { error?: string }).error ?? t.offline, response.status);
}

// «Обзор» запрашивает всё сразу: база не должна считать десять графиков одновременно
let running = 0;
const waiting: (() => void)[] = [];
export async function runQuery(slug: string, query: Query): Promise<QueryResult> {
  if (running >= 3) await new Promise<void>((next) => waiting.push(next));
  running++;
  try {
    return await api<QueryResult>(`/${slug}/query`, 'POST', query);
  } finally {
    running--;
    waiting.shift()?.();
  }
}

export type Loaded<T> = { data?: T; error?: string; loading: boolean; reload(): void };

/** Загружает данные заново при смене key. Прежние остаются на экране, пока идёт загрузка. */
export function useLoad<T>(key: string | null, load: () => Promise<T>): Loaded<T> {
  const [state, setState] = useState<{ key: string | null; data?: T; error?: string }>({ key: null });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (key === null) return;
    let stale = false;
    load().then(
      (data) => stale || setState({ key, data }),
      // сбой повторной загрузки не убирает то, что уже на экране
      (error: Error) =>
        stale || setState((old) => ({ key, error: error.message, data: old.key === key ? old.data : undefined })),
    );
    return () => {
      stale = true;
    };
    // load меняется при каждой отрисовке, а его смысл целиком задаёт key
  }, [key, attempt]);
  const reload = useCallback(() => setAttempt((n) => n + 1), []);
  return { data: state.data, error: state.error, loading: key !== null && state.key !== key, reload };
}

export const useGet = <T,>(path: string | null) => useLoad<T>(path, () => api<T>(path!));
export const useQuery = (slug: string, query: Query | null) =>
  useLoad(query && `${slug} ${JSON.stringify(query)}`, () => runQuery(slug, query!));
