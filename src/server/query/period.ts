import type { Period, Resolved } from './types.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_PERIOD: Period = { last: 30, unit: 'day' };

const formats = new Map<string, Intl.DateTimeFormat>();

/** Насколько местное время пояса впереди UTC в этот момент. */
function offsetMs(instant: number, tz: string): number {
  let format = formats.get(tz);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formats.set(tz, format);
  }
  const part = Object.fromEntries(format.formatToParts(instant).map((p) => [p.type, Number(p.value)]));
  const local = Date.UTC(part.year!, part.month! - 1, part.day, part.hour, part.minute, part.second);
  return local - Math.floor(instant / 1000) * 1000;
}

// календарный день здесь это число: полночь этой даты по UTC
const dayOf = (instant: number, tz: string) =>
  Math.floor((instant + offsetMs(instant, tz)) / DAY_MS) * DAY_MS;

/** Первый момент местных суток. Если полночь пропущена переводом часов, это следующий час. */
function startOfDay(day: number, tz: string): number {
  // по смещению до и после возможного перевода часов
  const candidates = [day - offsetMs(day - DAY_MS, tz), day - offsetMs(day + DAY_MS, tz)];
  return Math.min(...candidates.filter((instant) => dayOf(instant, tz) >= day));
}

/** Начало местных суток, отстоящих на days календарных дней от даты этого момента. */
export const startOfDayAfter = (instant: number, days: number, tz: string): number =>
  startOfDay(dayOf(instant, tz) + days * DAY_MS, tz);

export const resolved = (from: number, to: number, tz: string): Resolved => ({
  from: new Date(from).toISOString(),
  to: new Date(to).toISOString(),
  tz,
});

/** Даты периода включительно, в поясе проекта. last отсчитывается назад вместе с сегодняшним днём. */
export function resolvePeriod(period: Period | undefined, tz: string, now: Date): Resolved {
  const wanted = period ?? DEFAULT_PERIOD;
  let first: number;
  let end: number;
  if ('last' in wanted) {
    end = dayOf(now.getTime(), tz) + DAY_MS;
    first = end - wanted.last * (wanted.unit === 'week' ? 7 : 1) * DAY_MS;
  } else {
    first = Date.parse(wanted.from);
    end = Date.parse(wanted.to) + DAY_MS;
  }
  return resolved(startOfDay(first, tz), startOfDay(end, tz), tz);
}

/** Столько же календарных дней прямо перед периодом из целых суток. */
export function previousPeriod(r: Resolved): Resolved {
  const first = dayOf(Date.parse(r.from), r.tz);
  const days = dayOf(Date.parse(r.to), r.tz) - first;
  return resolved(startOfDay(first - days, r.tz), Date.parse(r.from), r.tz);
}

/** Начала отрезков по stepDays календарных дней и конец периода; последний отрезок обрезан. */
export function boundaries(r: Resolved, stepDays: number): Date[] {
  const to = Date.parse(r.to);
  const result: Date[] = [];
  let day = dayOf(Date.parse(r.from), r.tz);
  for (let at = Date.parse(r.from); at < to; at = startOfDay(day, r.tz)) {
    result.push(new Date(at));
    day += stepDays * DAY_MS;
  }
  result.push(new Date(to));
  return result;
}

/** То же, но отрезки по stepDays × 24 часа от начала: так считается время после релиза. */
export function boundariesByHours(r: Resolved, stepDays: number): Date[] {
  const to = Date.parse(r.to);
  const result: Date[] = [];
  for (let at = Date.parse(r.from); at < to; at += stepDays * DAY_MS) result.push(new Date(at));
  result.push(new Date(to));
  return result;
}

/**
 * Равные отрезки по days × 24 часа до релиза и после. Пока после релиза прошло меньше,
 * оба укорочены до прошедшего времени.
 */
export function aroundRelease(
  at: Date,
  days: number,
  tz: string,
  now: Date,
): { period: Resolved; previous: Resolved; incomplete: boolean } {
  const start = at.getTime();
  const length = Math.max(0, Math.min(days * DAY_MS, now.getTime() - start));
  return {
    period: resolved(start, start + length, tz),
    previous: resolved(start - length, start, tz),
    incomplete: length < days * DAY_MS,
  };
}
