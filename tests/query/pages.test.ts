import { afterEach, beforeEach, expect, test } from 'vitest';
import type { Project } from '../../src/server/catalog/projects.js';
import type { Db } from '../../src/server/db.js';
import { runQuery } from '../../src/server/query/run.js';
import { diffOfCounts, rate } from '../../src/server/query/stats.js';
import type { PagesResult, Query, QueryResult } from '../../src/server/query/types.js';
import { link, now as clock, seed, testIngest, type SeedRow } from '../helpers.js';

let ctx: Awaited<ReturnType<typeof testIngest>>;
let db: Db;
let project: Project;
beforeEach(async () => {
  ctx = await testIngest();
  db = ctx.db;
  project = ctx.project;
});
afterEach(() => ctx?.close());

const run = (query: Query) =>
  runQuery({ db, project, now: new Date(clock) }, query) as Promise<PagesResult>;
const codes = (result: QueryResult) => result.warnings.map((w) => w.code);
const messages = (result: QueryResult, code: string) =>
  result.warnings.filter((w) => w.code === code).map((w) => w.message);

const pages = { kind: 'pages', period: { from: '2026-12-01', to: '2026-12-07' } } satisfies Query;

const view = (person: string, v: string, path = '/pricing', at = '12-01 10:00'): SeedRow => [
  person, 'page_view', at, { path, props: { view: v } },
];
const leave = (
  person: string,
  v: string,
  props: Record<string, string | number | boolean>,
  path = '/pricing',
  at = '12-01 10:01',
): SeedRow => [person, 'page_leave', at, { path, props: { view: v, ...props } }];

test('страница учитывает последний замер просмотра', async () => {
  await seed([
    ['a', 'page_view', '12-01 10:00', { path: '/pricing', props: { view: 'v1' } }],
    ['a', 'page_leave', '12-01 10:01', { path: '/pricing', props: { view: 'v1', scroll: 40, seconds: 20 } }],
    ['a', 'page_leave', '12-01 10:02', { path: '/pricing', props: { view: 'v1', scroll: 95, seconds: 50 } }],
  ]);
  expect((await run(pages)).rows[0]).toEqual({
    path: '/pricing', people: 1, reachedEnd: { value: 1, num: 1, den: 1 }, medianSeconds: 50,
  });
});

test('люди, доля дошедших среди измеренных и медиана по просмотрам', async () => {
  await seed([
    view('a', 'a1'), leave('a', 'a1', { scroll: 30, seconds: 10 }),
    view('a', 'a2'), leave('a', 'a2', { scroll: 90, seconds: 20 }), // хоть один просмотр до конца
    view('b', 'b1'), leave('b', 'b1', { scroll: 89, seconds: 60 }),
    view('c', 'c1'), // без замера
    view('d', 'd1', '/about'),
  ]);
  const r = await run(pages);
  expect(r.rows).toEqual([
    { path: '/pricing', people: 3, reachedEnd: rate(1, 2), medianSeconds: 20 },
    { path: '/about', people: 1, reachedEnd: rate(0, 0), medianSeconds: null },
  ]);
});

test('мусорные значения не ломают запрос и не используются', async () => {
  const bad: [number | string | boolean, number | string | boolean][] = [
    ['95', '10'], [-1, -5], [101, 86_401], [true, false], [1e308, 1e308],
  ];
  await seed([
    view('a', 'a1'),
    ...bad.map(([scroll, seconds]) => leave('a', 'a1', { scroll, seconds })),
    view('b', 'b1'), leave('b', 'b1', { scroll: 0, seconds: 0 }), leave('b', 'b1', { scroll: 'x', seconds: 1e9 }),
    view('c', 'c1'), leave('c', 'c1', { scroll: 100, seconds: 86_400 }),
  ]);
  expect((await run(pages)).rows[0]).toEqual({
    path: '/pricing', people: 3, reachedEnd: rate(1, 2), medianSeconds: 43_200,
  });
});

test('замер без своего просмотра не считается, поздний замер считается', async () => {
  await seed([
    view('a', 'a1', '/pricing', '12-07 23:59'),
    leave('a', 'a1', { scroll: 95, seconds: 90 }, '/pricing', '12-08 00:01'),
    view('b', 'b1'),
    leave('b', 'zz', { scroll: 95, seconds: 1 }), // просмотра нет
    leave('z', 'z1', { scroll: 95, seconds: 1 }, '/lost'),
  ]);
  expect((await run(pages)).rows).toEqual([
    { path: '/pricing', people: 2, reachedEnd: rate(1, 1), medianSeconds: 90 },
  ]);
});

test('связанные посетители это один человек; порядок по людям и пути; limit', async () => {
  await seed([
    view('a', '1', '/b'), view('g', '2', '/b'), view('c', '3', '/c'), view('c', '4', '/a'),
  ]);
  await link('a', 'u1');
  await link('g', 'u1');
  const all = await run(pages);
  expect(all.rows.map((row) => [row.path, row.people])).toEqual([['/a', 1], ['/b', 1], ['/c', 1]]);
  expect(codes(all)).not.toContain('groups_truncated');
  const one = await run({ ...pages, limit: 2 });
  expect(one.rows.map((row) => row.path)).toEqual(['/a', '/b']);
  expect(messages(one, 'groups_truncated')).toEqual([
    'Показаны 2 самых посещаемых страниц из 3, остальные не вошли.',
  ]);
  await expect(run({ ...pages, limit: 201 })).rejects.toThrow('limit');
});

test('по умолчанию 50 строк', async () => {
  await seed(Array.from({ length: 51 }, (_, i) => view('a', `v${i}`, `/p${i}`)));
  expect((await run(pages)).rows).toHaveLength(50);
});

test('сравнение', async () => {
  await seed([
    view('a', '1'), view('b', '2'), view('a', '3', '/new'),
    view('c', '4', '/pricing', '11-25 10:00'), view('c', '5', '/gone', '11-25 10:00'),
  ]);
  const r = await run({ ...pages, compare: { type: 'previous' } });
  expect(r.rows.map((row) => [row.path, row.previousPeople, row.diff])).toEqual([
    ['/pricing', 1, diffOfCounts(2, 1)],
    ['/new', 0, diffOfCounts(1, 0)],
  ]);
});

test('разбивка: 10 групп по всему проекту и «Другое», фильтры действуют', async () => {
  const k = (person: string, value: string, path: string): SeedRow => [
    person, 'page_view', '12-01 10:00', { path, props: { k: value } },
  ];
  await seed([
    // k00..k09 по два человека на /a, k10 и k11 по одному: на /b
    ...Array.from({ length: 10 }, (_, i) => [k(`x${i}`, `k0${i}`, '/a'), k(`y${i}`, `k0${i}`, '/a')]).flat(),
    k('z', 'k10', '/b'),
    k('z', 'k11', '/b'),
    k('w', 'k00', '/b'),
  ]);
  const r = await run({ ...pages, breakdown: 'props.k' });
  expect(r.rows[1]).toMatchObject({ path: '/b', people: 2 });
  expect(r.rows[1]!.groups).toEqual([{ key: 'k00', people: 1 }, { key: 'Другое', people: 1 }]);
  expect(r.rows[0]!.groups![0]).toEqual({ key: 'k00', people: 2 });
  expect(messages(r, 'groups_truncated')).toHaveLength(1);
  const filtered = await run({ ...pages, filters: [{ field: 'props.k', op: 'eq', value: 'k11' }] });
  expect(filtered.rows.map((row) => [row.path, row.people])).toEqual([['/b', 1]]);
});

test('предупреждения: мелкие знаменатели одной строкой, события не приходили', async () => {
  const empty = await run(pages);
  expect(empty.rows).toEqual([]);
  expect(codes(empty)).toEqual(['event_never_seen']);
  await seed([view('a', '1'), view('a', '2', '/b')]);
  const r = await run(pages);
  expect(messages(r, 'small_sample')).toEqual([
    'Меньше 100 людей с замером в 2 из 2 показанных страниц: по ним выводы ненадёжны.',
  ]);
});
