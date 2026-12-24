import { useMemo, useSyncExternalStore } from 'react';
import type { Filter, Period, Query } from '../server/query/types.js';

const CHANGE = 'aa:navigate';
const subscribe = (notify: () => void) => {
  addEventListener('popstate', notify);
  addEventListener(CHANGE, notify);
  return () => {
    removeEventListener('popstate', notify);
    removeEventListener(CHANGE, notify);
  };
};

export function navigate(to: string, replace = false) {
  history[replace ? 'replaceState' : 'pushState']({}, '', to);
  dispatchEvent(new Event(CHANGE));
}

export const usePath = () => useSyncExternalStore(subscribe, () => location.pathname);
export const useSearch = () => useSyncExternalStore(subscribe, () => location.search);

export const PERIODS = [7, 30, 90];
export type Filters = { days: number; group: string; period: Period; filters: Filter[] };

/** Период и группа из адреса страницы: ссылкой можно поделиться, обновление ничего не сбрасывает. */
export function useFilters(): Filters & { set(change: { days?: number; group?: string }): void } {
  const search = useSearch();
  return useMemo(() => {
    const params = new URLSearchParams(search);
    const asked = Number(params.get('days'));
    const days = PERIODS.includes(asked) ? asked : 30;
    const group = params.get('group') ?? '';
    const filters: Filter[] =
      group === 'account' || group === 'guests'
        ? [{ field: 'account', op: 'eq', value: group === 'account' ? 'yes' : 'no' }]
        : group.startsWith('source:')
          ? [{ field: 'source', op: 'eq', value: group.slice('source:'.length) }]
          : [];
    return {
      days,
      group,
      period: { last: days, unit: 'day' },
      filters,
      set(change) {
        const next = { days, group, ...change };
        const query = new URLSearchParams();
        if (next.days !== 30) query.set('days', String(next.days));
        if (next.group) query.set('group', next.group);
        navigate(`${location.pathname}${query.size > 0 ? `?${query}` : ''}`, true);
      },
    };
  }, [search]);
}

/** Период заменяется, фильтры группы добавляются. Сравнение вокруг релиза задаёт период само. */
export function withFilters<Q extends Query>(query: Q, { period, filters }: Filters): Q {
  return {
    ...query,
    ...(query.compare?.type !== 'release' && { period }),
    ...(filters.length > 0 && { filters: [...(query.filters ?? []), ...filters] }),
  };
}
