import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { Project } from '../../src/server/catalog/projects.js';
import { addRelease } from '../../src/server/catalog/releases.js';
import type { Db } from '../../src/server/db.js';
import { resolvePeriod } from '../../src/server/query/period.js';
import { runQuery } from '../../src/server/query/run.js';
import { diffOfRates, rate } from '../../src/server/query/stats.js';
import type { Query, QueryResult, RetentionResult } from '../../src/server/query/types.js';
import { link, now as clock, seed, testIngest } from '../helpers.js';

let ctx: Awaited<ReturnType<typeof testIngest>>;
let db: Db;
let project: Project;
beforeEach(async () => {
  ctx = await testIngest();
  db = ctx.db;
  project = ctx.project;
});
afterEach(() => ctx?.close());

const run = (query: Query, opts: { now?: string } = {}) =>
  runQuery({ db, project, now: new Date(opts.now ?? clock) }, query) as Promise<RetentionResult>;
const codes = (result: QueryResult) => result.warnings.map((w) => w.code);
const message = (result: QueryResult, code: string) =>
  result.warnings.find((w) => w.code === code)?.message;
const nums = (cells: RetentionResult['overall']) => cells.map((c) => c && c.num);

const week = { from: '2026-12-01', to: '2026-12-07' };
const view = { event: 'page_view' };
const weekly = { kind: 'retention', start: view, back: view, unit: 'week', period: week } satisfies Query;
const daily = { ...weekly, unit: 'day' } satisfies Query;
const later = { now: '2026-12-29T12:00:00Z' };

test('удержание по неделям', async () => {
  await seed([
    ['a', 'page_view', '12-01 10:00'], ['a', 'page_view', '12-08 00:05'], // 7 дней: неделя 1
    ['b', 'page_view', '12-02 10:00'], ['b', 'page_view', '12-08 23:00'], // 6 дней: неделя 0
    ['c', 'page_view', '12-01 10:00'], ['c', 'page_view', '12-15 10:00'], // 14 дней: неделя 2
    ['old', 'page_view', '11-20 10:00'], ['old', 'page_view', '12-03 10:00'], // пришёл раньше
  ]);
  const r = await run(weekly, later);
  expect(r.cohorts[0]!.size).toBe(3);
  expect(r.cohorts[0]!.cells.slice(0, 4).map((c) => c && c.num)).toEqual([3, 1, 1, null]);
  expect([r.kind, r.unit]).toEqual(['retention', 'week']);
  expect(r.cohorts.map((c) => [c.from, c.size])).toEqual([['2026-11-30T21:00:00.000Z', 3]]);
  // по умолчанию 5 недель после нулевой
  expect(r.cohorts[0]!.cells).toHaveLength(6);
  expect(r.cohorts[0]!.cells[0]).toEqual(rate(3, 3));
  expect(r.overall).toEqual([rate(3, 3), rate(1, 3), rate(1, 3), null, null, null]);
  expect(r).not.toHaveProperty('groups');
  expect(r).not.toHaveProperty('diff');
  expect(r).not.toHaveProperty('previousOverall');
});

test('по дням: даты по поясу проекта, по умолчанию 8 дней, возврат считается один раз', async () => {
  await seed([
    ['a', 'page_view', '12-01 23:50'],
    ['a', 'page_view', '12-02 00:10'], // через 20 минут, но уже следующая дата
    ['a', 'page_view', '12-02 12:00'],
    ['b', 'page_view', '12-02 01:00'],
  ]);
  const r = await run(daily);
  expect(r.cohorts.map((c) => c.size)).toEqual([1, 1, 0, 0, 0, 0, 0]);
  expect(r.cohorts[0]!.cells).toHaveLength(9);
  expect(nums(r.cohorts[0]!.cells)).toEqual([1, 1, 0, 0, 0, 0, 0, 0, 0]);
  // пустая группа: доля без значения, а не null
  expect(r.cohorts[2]!.cells[0]).toEqual({ value: null, num: 0, den: 0 });
});

test('count задаёт число ячеек после нулевой и ограничен', async () => {
  expect((await run({ ...weekly, count: 1 })).overall).toHaveLength(2);
  expect((await run({ ...daily, count: 90 })).overall).toHaveLength(91);
  await expect(run({ ...weekly, count: 53 })).rejects.toThrow('count');
  await expect(run({ ...daily, count: 91 })).rejects.toThrow('count');
  await expect(run({ ...daily, count: 0 })).rejects.toThrow('count');
});

test('ячейка null, пока срок не вышел у последнего возможного пришедшего', async () => {
  await seed([['a', 'page_view', '12-01 10:00']]);
  // последняя дата прихода 7 декабря, её неделя 0 кончается с концом 13 декабря по Москве
  const before = await run(weekly, { now: '2026-12-13T20:59:00Z' });
  expect(before.cohorts[0]!.cells[0]).toBeNull();
  expect(before.overall[0]).toBeNull();
  const after = await run(weekly, { now: '2026-12-13T21:00:00Z' });
  expect(after.cohorts[0]!.cells.slice(0, 2)).toEqual([rate(1, 1), null]);
});

test('последняя неполная неделя периода готова раньше', async () => {
  await seed([['a', 'page_view', '12-08 10:00']]);
  const r = await run(
    { ...weekly, period: { from: '2026-12-01', to: '2026-12-09' } },
    { now: '2026-12-16T12:00:00Z' }, // даты прихода 8–9, неделя 0 второй группы до конца 15
  );
  expect(r.cohorts.map((c) => [c.size, c.cells[0]?.num ?? null])).toEqual([[0, 0], [1, 1]]);
  // общая строка берёт только группы, где ячейка готова
  expect(r.overall[0]).toEqual(rate(1, 1));
  expect(r.overall[1]).toBeNull();
});

test('первый приход ищется без фильтров запроса', async () => {
  await seed([
    ['a', 'page_view', '11-01 10:00', { device: 'desktop' }],
    ['a', 'page_view', '12-01 10:00', { device: 'mobile' }], // старый человек на новом устройстве
    ['b', 'page_view', '12-01 10:00', { device: 'mobile' }],
    ['b', 'page_view', '12-09 10:00', { device: 'desktop' }], // возврат не проходит фильтр
    ['c', 'page_view', '12-01 10:00', { device: 'desktop' }], // приход не проходит фильтр
    ['c', 'page_view', '12-02 10:00', { device: 'mobile' }],
    ['d', 'page_view', '12-02 10:00', { device: 'mobile' }],
    ['d', 'page_view', '12-09 10:00', { device: 'mobile' }],
  ]);
  const r = await run(
    { ...weekly, filters: [{ field: 'device', op: 'eq', value: 'mobile' }] },
    later,
  );
  expect(r.cohorts[0]!.size).toBe(2);
  expect(nums(r.cohorts[0]!.cells).slice(0, 2)).toEqual([2, 1]);
});

test('where начального шага определяет приход', async () => {
  await seed([
    ['a', 'page_view', '11-01 10:00', { path: '/' }],
    ['a', 'page_view', '12-01 10:00', { path: '/pricing' }],
  ]);
  const start = { event: 'page_view', where: [{ field: 'path', op: 'eq', value: '/pricing' }] } as const;
  expect((await run({ ...weekly, start: { ...start, where: [...start.where] } }, later)).cohorts[0]!.size).toBe(1);
});

test('другое событие возврата: ячейка 0 это доля сделавших в первый срок, до прихода не считается', async () => {
  await seed([
    ['a', 'lesson_done', '12-01 09:00'], // раньше прихода
    ['a', 'page_view', '12-01 10:00'],
    ['b', 'page_view', '12-01 10:00'],
    ['b', 'lesson_done', '12-01 10:00'], // в тот же момент считается
    ['c', 'page_view', '12-01 10:00'],
    ['c', 'lesson_done', '12-09 10:00'],
  ]);
  const r = await run({ ...weekly, back: { event: 'lesson_done' } }, later);
  expect(nums(r.cohorts[0]!.cells).slice(0, 2)).toEqual([1, 1]);
  expect(r.cohorts[0]!.size).toBe(3);
});

test('даты смещений те же, что у границ групп, даже если tzdata у PostgreSQL другая', async () => {
  // для Гаваны в декабре 2026 Node и PostgreSQL в контейнере называют разные смещения
  project = { ...project, timezone: 'America/Havana' };
  const period = { from: '2026-12-01', to: '2026-12-04' };
  const { from, to } = resolvePeriod(period, project.timezone, new Date(clock));
  // то же время в записи seed: по Москве
  const at = (instant: number) => new Date(instant + 3 * 3_600_000).toISOString().slice(5, 16).replace('T', ' ');
  await seed([
    ['a', 'page_view', at(Date.parse(from) + 3_600_000)],
    ['a', 'page_view', at(Date.parse(to) - 30 * 60_000)], // ещё 4 декабря: день 3
  ]);
  const r = await run({ ...daily, count: 4, period }, later);
  expect(nums(r.cohorts[0]!.cells)).toEqual([1, 0, 0, 1, 0]);
});

test('связанный гость и аккаунт это один человек', async () => {
  await seed([
    ['g', 'page_view', '11-01 10:00'],
    ['u1', 'page_view', '12-01 10:00', { user: 'u1' }],
    ['h', 'page_view', '12-01 10:00'],
    ['u2', 'page_view', '12-09 10:00', { user: 'u2' }],
  ]);
  await link('g', 'u1');
  await link('h', 'u2');
  const r = await run(weekly, later);
  expect(r.cohorts[0]!.size).toBe(1);
  expect(nums(r.cohorts[0]!.cells).slice(0, 2)).toEqual([1, 1]);
});

test('сравнение с прошлым периодом и разница по готовым ячейкам', async () => {
  await seed([
    ['p1', 'page_view', '11-24 10:00'], ['p1', 'page_view', '12-02 10:00'],
    ['p2', 'page_view', '11-25 10:00'],
    ['a', 'page_view', '12-01 10:00'],
  ]);
  const r = await run({ ...weekly, compare: { type: 'previous' } }, later);
  expect(r.overall.slice(0, 2)).toEqual([rate(1, 1), rate(0, 1)]);
  expect(r.previousOverall!.slice(0, 2)).toEqual([rate(2, 2), rate(1, 2)]);
  // у прошлого периода неделя 3 уже готова, у этого нет
  expect(r.previousOverall![3]).toEqual(rate(0, 2));
  expect(r.diff![1]).toEqual(diffOfRates(0, 1, 1, 2));
  expect(r.diff![3]).toBeNull();
  expect(r.diff).toHaveLength(6);
});

test('вокруг релиза группы идут сутками от момента релиза, смещения по датам', async () => {
  const { id } = await addRelease(db, project.id, {
    at: new Date('2026-12-10T12:00:00Z'), // 15:00 по Москве
    name: 'r',
    author: 'test',
  });
  await seed([
    ['old', 'page_view', '12-09 14:00'],
    ['a', 'page_view', '12-10 16:00'],
    ['a', 'page_view', '12-11 00:30'], // те же сутки после релиза, но следующая дата
    ['b', 'page_view', '12-11 14:00'], // ещё первые сутки после релиза
  ]);
  const r = await run({
    kind: 'retention', start: view, back: view, unit: 'day', count: 2,
    compare: { type: 'release', releaseId: id, days: 3 },
  });
  expect(r.cohorts.map((c) => [c.from, c.size])).toEqual([
    ['2026-12-10T12:00:00.000Z', 2],
    ['2026-12-11T12:00:00.000Z', 0],
    ['2026-12-12T12:00:00.000Z', 0],
  ]);
  expect(nums(r.cohorts[0]!.cells)).toEqual([2, 1, 0]);
  expect(r.previousOverall![0]).toEqual(rate(1, 1));
});

test('разбивка берёт значение из прихода, общая строка по группе', async () => {
  await seed([
    ['a', 'page_view', '12-01 10:00', { source: 's1' }],
    ['a', 'page_view', '12-09 10:00'],
    ['b', 'page_view', '12-01 10:00', { device: 'mobile' }],
    ['b', 'page_view', '12-09 10:00', { device: 'desktop' }],
    ['c', 'page_view', '12-02 10:00', { device: 'mobile' }],
  ]);
  const r = await run({ ...weekly, breakdown: 'device' }, later);
  expect(r.groups!.map((g) => [g.key, nums(g.overall).slice(0, 2)])).toEqual([
    ['mobile', [2, 1]],
    ['desktop', [1, 1]],
  ]);
  expect(message(r, 'small_sample')).toContain('100');
});

test('больше 10 групп: остальные в «Другое»', async () => {
  await seed(
    Array.from({ length: 12 }, (_, i) => [`p${i}`, 'page_view', '12-01 10:00', { props: { k: `k${i + 10}` } }] as const).map(
      (row) => [...row] as Parameters<typeof seed>[0][number],
    ),
  );
  const r = await run({ ...weekly, breakdown: 'props.k' }, later);
  expect(r.groups).toHaveLength(11);
  expect(r.groups!.at(-1)).toMatchObject({ key: 'Другое', overall: expect.arrayContaining([rate(2, 2)]) });
  expect(codes(r)).toContain('groups_truncated');
});

describe('предупреждения', () => {
  test('safari_guests: только гости с Safari', async () => {
    await seed([['a', 'page_view', '12-01 10:00', { browser: 'safari' }]]);
    expect(codes(await run(weekly, later))).toContain('safari_guests');
    await link('a', 'u1');
    expect(codes(await run(weekly, later))).not.toContain('safari_guests');
  });

  test('safari_guests не поднимается на людях вне групп', async () => {
    await seed([
      ['old', 'page_view', '11-01 10:00', { browser: 'safari' }],
      ['old', 'page_view', '12-01 10:00', { browser: 'safari' }],
      ['a', 'page_view', '12-01 10:00'],
    ]);
    expect(codes(await run(weekly, later))).not.toContain('safari_guests');
  });

  test('arrivals_unreliable: начальное событие собирают меньше 28 дней до периода', async () => {
    await seed([['x', 'page_view', '11-03 00:00']]); // ровно 28 дней до 1 декабря
    expect(codes(await run(weekly, later))).not.toContain('arrivals_unreliable');
    await db.query(`update event_defs set first_seen = first_seen + interval '1 second'`);
    const r = await run(weekly, later);
    expect(codes(r)).toContain('arrivals_unreliable');
    expect(codes(r)).not.toContain('tracking_started_late');
    expect(message(r, 'arrivals_unreliable')).toContain('page_view');
  });

  test('события ни разу не приходили', async () => {
    const r = await run({ ...weekly, start: { event: 'nope' }, back: { event: 'nada' } }, later);
    expect(codes(r).filter((c) => c === 'event_never_seen')).toHaveLength(2);
    expect(codes(r)).not.toContain('arrivals_unreliable');
  });

  test('фильтр, отсекающий серверное событие возврата', async () => {
    await seed([['u1', 'paid', '12-01 10:00', { user: 'u1' }]]);
    const r = await run(
      { ...weekly, back: { event: 'paid' }, filters: [{ field: 'device', op: 'eq', value: 'desktop' }] },
      later,
    );
    expect(codes(r)).toContain('filter_drops_server_events');
  });
});
