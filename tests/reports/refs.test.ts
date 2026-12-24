import { expect, test } from 'vitest';
import { isVisitorRef, refsOf } from '../../src/server/query/refs.js';
import type { QueryResult, Rate } from '../../src/server/query/types.js';

const base = {
  computedAt: '2026-12-24T12:00:00.000Z',
  period: { from: '2026-12-01T00:00:00.000Z', to: '2026-12-08T00:00:00.000Z', tz: 'Europe/Moscow' },
  warnings: [],
};
const rate = (num: number, den: number): Rate => ({ value: den ? num / den : null, num, den });
const diff = (value: number) => ({ value, low: value - 0.1, high: value + 0.1 });
const step = (count: number, before: number, first: number) => ({
  event: 'e',
  label: 'e',
  count,
  rate: rate(count, before),
  fromStart: rate(count, first),
});

test('график', () => {
  const result: QueryResult = {
    ...base,
    kind: 'trend',
    total: 1_234_567,
    points: [],
    previousTotal: 1446,
    diff: { value: -1446, low: -2000, high: -1000 },
    groups: [{ key: 'Поиск', total: 7 }],
  };
  expect(refsOf(result)).toEqual({
    total: '1\u00a0234\u00a0567',
    total_diff: '−1\u00a0446',
    'previous.total': '1\u00a0446',
    'group1.key': 'Поиск',
    'group1.total': '7',
  });
});

test('воронка', () => {
  const steps = [step(1000, 1000, 1000), step(500, 1000, 1000), step(27, 500, 1000)];
  const refs = refsOf({
    ...base,
    kind: 'funnel',
    windowDays: 7,
    steps,
    previousSteps: [step(10, 10, 10), step(0, 10, 10), step(0, 0, 10)],
    diff: [null, diff(0.09), diff(-0.004)],
    groups: [{ key: 'google', steps }],
  });
  expect(refs).toMatchObject({
    'step1.count': '1\u00a0000',
    'step2.rate': '50%',
    'step2.diff': '+9\u00a0п.п.',
    'step3.rate': '5,4%',
    'step3.from_start': '2,7%',
    'step3.lost': '473',
    'step3.diff': '−0,4\u00a0п.п.',
    'previous.step2.rate': '0%',
    'group1.key': 'google',
    'group1.step3.rate': '5,4%',
  });
  // у первого шага нет доли, без знаменателя нет числа
  for (const key of ['step1.rate', 'step1.lost', 'step1.diff', 'previous.step3.rate']) {
    expect(refs).not.toHaveProperty([key]);
  }
});

test('удержание: cellN это cells[N], незавершённых ячеек нет', () => {
  const refs = refsOf({
    ...base,
    kind: 'retention',
    unit: 'week',
    cohorts: [{ from: base.period.from, size: 40, cells: [rate(40, 40), rate(10, 40), null] }],
    overall: [rate(40, 40), rate(10, 40), null],
    previousOverall: [rate(1, 1), rate(1, 2), null],
    diff: [diff(0), diff(-0.25), null],
  });
  expect(refs).toEqual({
    'cohort1.size': '40',
    'cohort1.cell0': '100%',
    'cohort1.cell1': '25%',
    'overall.cell0': '100%',
    'overall.cell1': '25%',
    'overall.cell0.diff': '0\u00a0п.п.',
    'overall.cell1.diff': '−25\u00a0п.п.',
    'previous.overall.cell0': '100%',
    'previous.overall.cell1': '50%',
  });
});

test('страницы', () => {
  const refs = refsOf({
    ...base,
    kind: 'pages',
    rows: [
      {
        path: '/today',
        people: 12,
        reachedEnd: rate(9, 10),
        medianSeconds: 41,
        previousPeople: 10,
        diff: { value: 2, low: -5, high: 9 },
        groups: [{ key: 'mobile', people: 3 }],
      },
      { path: '/b', people: 1, reachedEnd: rate(0, 0), medianSeconds: null },
    ],
  });
  expect(refs).toEqual({
    'page1.path': '/today',
    'page1.people': '12',
    'page1.reached_end': '90%',
    'page1.seconds': '41',
    'page1.people_diff': '+2',
    'previous.page1.people': '10',
    'page1.group1.key': 'mobile',
    'page1.group1.people': '3',
    'page2.path': '/b',
    'page2.people': '1',
  });
  expect(Object.keys(refs).filter(isVisitorRef)).toEqual(['page1.path', 'page1.group1.key', 'page2.path']);
});
