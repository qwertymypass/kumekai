import { describe, expect, test } from 'vitest';
import { boundaries, previousPeriod, resolvePeriod } from '../../src/server/query/period.js';

const now = new Date('2026-12-24T12:00:00Z');
const hours = (dates: Date[]) =>
  dates.slice(1).map((date, i) => (date.getTime() - dates[i]!.getTime()) / 3_600_000);

test('сутки считаются по Москве', () => {
  const r = resolvePeriod({ from: '2026-12-01', to: '2026-12-07' }, 'Europe/Moscow', now);
  expect([r.from, r.to]).toEqual(['2026-11-30T21:00:00.000Z', '2026-12-07T21:00:00.000Z']);
  expect(r.tz).toBe('Europe/Moscow');
});

test('без периода берутся 30 дней вместе с сегодняшним', () => {
  const r = resolvePeriod(undefined, 'Europe/Moscow', now);
  expect([r.from, r.to]).toEqual(['2026-11-24T21:00:00.000Z', '2026-12-24T21:00:00.000Z']);
});

test('сегодня определяется по поясу проекта, а не по UTC', () => {
  // в Москве уже 25 декабря
  const r = resolvePeriod({ last: 1, unit: 'day' }, 'Europe/Moscow', new Date('2026-12-24T22:00:00Z'));
  expect([r.from, r.to]).toEqual(['2026-12-24T21:00:00.000Z', '2026-12-25T21:00:00.000Z']);
});

test('неделя это 7 календарных дней', () => {
  const r = resolvePeriod({ last: 2, unit: 'week' }, 'Europe/Moscow', now);
  expect([r.from, r.to]).toEqual(['2026-12-10T21:00:00.000Z', '2026-12-24T21:00:00.000Z']);
});

describe('перевод часов', () => {
  const period = () => resolvePeriod({ from: '2026-10-24', to: '2026-10-26' }, 'Europe/Berlin', now);

  test('в сутках 25 октября в Берлине 25 часов', () => {
    const r = period();
    expect([r.from, r.to]).toEqual(['2026-10-23T22:00:00.000Z', '2026-10-26T23:00:00.000Z']);
    expect(hours(boundaries(r, 1))).toEqual([24, 25, 24]);
  });

  test('прошлый период это столько же календарных дней, а не столько же часов', () => {
    const p = previousPeriod(period());
    expect([p.from, p.to]).toEqual(['2026-10-20T22:00:00.000Z', '2026-10-23T22:00:00.000Z']);
  });

  test('если полуночи нет, сутки начинаются с первого существующего часа', () => {
    // на Кубе 8 марта 2026 за 23:59 идёт 01:00
    const r = resolvePeriod({ from: '2026-03-07', to: '2026-03-08' }, 'America/Havana', now);
    expect(r.from).toBe('2026-03-07T05:00:00.000Z');
    expect(hours(boundaries(r, 1))).toEqual([24, 23]);
  });
});

test('недели это отрезки по 7 дней от начала периода, последний обрезан', () => {
  const r = resolvePeriod({ from: '2026-12-01', to: '2026-12-10' }, 'Europe/Moscow', now);
  expect(boundaries(r, 7).map((d) => d.toISOString())).toEqual([
    '2026-11-30T21:00:00.000Z',
    '2026-12-07T21:00:00.000Z',
    '2026-12-10T21:00:00.000Z',
  ]);
});
