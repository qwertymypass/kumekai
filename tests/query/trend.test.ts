import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { addRelease, listReleases } from '../../src/server/catalog/releases.js';
import { createProject, type Project } from '../../src/server/catalog/projects.js';
import type { Db } from '../../src/server/db.js';
import { runQuery } from '../../src/server/query/run.js';
import { eventCoverage } from '../../src/server/query/warnings.js';
import type { Query, QueryResult, TrendResult } from '../../src/server/query/types.js';
import { link, now as clock, seed, siteOrigin, testIngest, type SeedRow } from '../helpers.js';

let ctx: Awaited<ReturnType<typeof testIngest>>;
let db: Db;
let project: Project;
beforeEach(async () => {
  ctx = await testIngest();
  db = ctx.db;
  project = ctx.project;
});
afterEach(() => ctx?.close());

const run = (query: Query, opts: { now?: string; timeoutMs?: number; project?: Project } = {}) =>
  runQuery(
    {
      db,
      project: opts.project ?? project,
      now: new Date(opts.now ?? clock),
      timeoutMs: opts.timeoutMs,
    },
    query,
  ) as Promise<TrendResult>;
/** Для запросов, которые не проходят по типам: так приходит ввод агента. */
const runRaw = (query: unknown) => run(query as Query);
const codes = (result: QueryResult) => result.warnings.map((w) => w.code);
const message = (result: QueryResult, code: string) =>
  result.warnings.find((w) => w.code === code)?.message;

const firstDays = { from: '2026-12-01', to: '2026-12-03' };
const base = { kind: 'trend', event: 'page_view', measure: 'people', period: firstDays } as const;
const values = (result: TrendResult) => result.points.map((p) => p.value);
const release = (at: string) =>
  addRelease(db, project.id, { at: new Date(at), name: 'Новый экран', author: 'test' });
/** n разных людей в один момент */
const crowd = (n: number, at: string, prefix = 'p'): SeedRow[] =>
  Array.from({ length: n }, (_, i) => [`${prefix}${i}`, 'page_view', at]);

describe('счёт', () => {
  test('trend считает людей, а не события', async () => {
    await seed([
      ['a', 'page_view', '12-01 10:00'],
      ['a', 'page_view', '12-01 11:00'],
      ['b', 'page_view', '12-02 00:30'],
    ]);
    const q = { ...base, interval: 'day' } as const;
    const people = await run(q);
    expect([people.total, values(people)]).toEqual([2, [1, 1, 0]]);
    const events = await run({ ...q, measure: 'events' });
    expect([events.total, values(events)]).toEqual([3, [2, 1, 0]]);
  });

  test('итог по людям не сумма точек', async () => {
    await seed([
      ['a', 'page_view', '12-01 10:00'],
      ['a', 'page_view', '12-02 10:00'],
    ]);
    const r = await run(base);
    expect([r.total, values(r)]).toEqual([1, [1, 1, 0]]);
    expect(r.points.map((p) => p.at)).toEqual([
      '2026-11-30T21:00:00.000Z',
      '2026-12-01T21:00:00.000Z',
      '2026-12-02T21:00:00.000Z',
    ]);
    expect(r.computedAt).toBe(new Date(clock).toISOString());
    expect(r.previous).toBeUndefined();
    expect(r.previousTotal).toBeUndefined();
    expect(r.diff).toBeUndefined();
    expect(r.groups).toBeUndefined();
  });

  test('гость после связи и серверное событие это один человек', async () => {
    await seed([
      ['g1', 'page_view', '12-01 10:00'],
      ['u1', 'page_view', '12-02 10:00', { user: 'u1' }],
    ]);
    await link('g1', 'u1');
    expect((await run(base)).total).toBe(1);
  });

  test('чужой проект и чужое имя события не считаются', async () => {
    await seed([
      ['a', 'page_view', '12-01 10:00'],
      ['b', 'lesson_done', '12-01 10:00'],
    ]);
    expect((await run(base)).total).toBe(1);
    const other = await createProject(db, { name: 'Другой', slug: 'other', origins: [siteOrigin] });
    expect((await run(base, { project: other.project })).total).toBe(0);
  });

  test('конец периода не включается, начало включается', async () => {
    await seed([
      ['before', 'page_view', '11-30 23:59'],
      ['first', 'page_view', '12-01 00:00'],
      ['last', 'page_view', '12-03 23:59'],
      ['after', 'page_view', '12-04 00:00'],
    ]);
    expect((await run(base)).total).toBe(2);
  });

  test('недели это отрезки от начала периода', async () => {
    await seed([
      ['a', 'page_view', '12-07 23:00'],
      ['a', 'page_view', '12-08 01:00'],
      ['b', 'page_view', '12-02 01:00'],
    ]);
    const r = await run({ ...base, period: { from: '2026-12-01', to: '2026-12-10' }, interval: 'week' });
    expect([r.total, values(r)]).toEqual([2, [2, 1]]);
  });

  test('дни по Берлину через перевод часов', async () => {
    await seed([
      ['a', 'page_view', '10-25 00:59'], // 24 октября 23:59 в Берлине
      ['b', 'page_view', '10-25 01:00'], // 25 октября 00:00
      ['c', 'page_view', '10-26 01:59'], // 25 октября 23:59
      ['d', 'page_view', '10-26 02:00'], // 26 октября 00:00
    ]);
    const r = await run(
      { ...base, period: { from: '2026-10-24', to: '2026-10-26' } },
      { project: { ...project, timezone: 'Europe/Berlin' } },
    );
    expect(values(r)).toEqual([1, 2, 1]);
    expect(r.period.tz).toBe('Europe/Berlin');
  });
});

describe('фильтры и поля', () => {
  const rows: SeedRow[] = [
    ['a', 'page_view', '12-01 10:00', { path: '/pricing', source: 'Telegram', device: 'mobile', browser: 'safari', props: { paid: true, plan: 'pro', n: 5 } }],
    ['b', 'page_view', '12-01 11:00', { path: '/today', source: 'Поиск', props: { paid: 'false', plan: 'free', n: '5' } }],
    ['c', 'page_view', '12-01 12:00', { user: 'u3' }],
  ];
  const total = async (filters: unknown[]) => (await runRaw({ ...base, filters })).total;

  test.each([
    [{ field: 'props.paid', op: 'eq', value: true }, 1],
    [{ field: 'props.paid', op: 'eq', value: 'true' }, 1],
    [{ field: 'props.n', op: 'eq', value: 5 }, 2],
    [{ field: 'props.n', op: 'eq', value: '5' }, 2],
    [{ field: 'props.plan', op: 'neq', value: 'pro' }, 2], // вместе с тем, у кого поля нет
    [{ field: 'path', op: 'neq', value: '/today' }, 2],
    [{ field: 'props.plan', op: 'in', value: ['pro', 'free'] }, 2],
    [{ field: 'path', op: 'contains', value: 'ric' }, 1],
    [{ field: 'path', op: 'contains', value: '%' }, 0],
    [{ field: 'device', op: 'eq', value: 'mobile' }, 1],
    [{ field: 'browser', op: 'eq', value: 'safari' }, 1],
    [{ field: 'source', op: 'eq', value: 'Telegram' }, 1],
    [{ field: 'source', op: 'eq', value: 'Неизвестно' }, 1],
    [{ field: 'account', op: 'eq', value: 'yes' }, 1],
    [{ field: 'account', op: 'eq', value: 'no' }, 2],
  ])('%o даёт %i', async (filter, expected) => {
    await seed(rows);
    expect(await total([filter])).toBe(expected);
  });

  test('фильтры и where действуют вместе', async () => {
    await seed(rows);
    const r = await run({
      ...base,
      filters: [{ field: 'props.n', op: 'eq', value: 5 }],
      where: [{ field: 'device', op: 'eq', value: 'desktop' }],
    });
    expect([r.total, values(r)]).toEqual([1, [1, 0, 0]]);
  });

  test('источник у человека один: от самого раннего из всех его посетителей', async () => {
    await seed([
      ['late', 'page_view', '12-02 10:00', { source: 'Поиск' }],
      ['early', 'lesson_done', '11-01 10:00', { source: 'Telegram' }],
      ['server', 'page_view', '12-03 10:00', { user: 'u1' }],
    ]);
    await link('late', 'u1');
    await link('early', 'u1');
    const r = await run({ ...base, breakdown: 'source' });
    expect(r.groups).toEqual([{ key: 'Telegram', total: 1 }]);
  });

  test('account различает гостей и аккаунты', async () => {
    await seed([
      ['g1', 'page_view', '12-01 10:00'],
      ['g2', 'page_view', '12-01 10:00'],
      ['u', 'page_view', '12-01 10:00', { user: 'u1' }],
    ]);
    const r = await run({ ...base, breakdown: 'account' });
    expect(r.groups).toEqual([
      { key: 'no', total: 2 },
      { key: 'yes', total: 1 },
    ]);
  });
});

describe('разбивка', () => {
  test('поле события делит человека между группами, отсутствие это «Не указано»', async () => {
    await seed([
      ['a', 'page_view', '12-01 10:00', { path: '/a' }],
      ['a', 'page_view', '12-01 11:00', { path: '/b' }],
      ['a', 'page_view', '12-01 12:00', { path: '/b' }],
      ['b', 'page_view', '12-01 10:00', { path: '/b' }],
      ['c', 'page_view', '12-01 10:00'],
    ]);
    const r = await run({ ...base, breakdown: 'path' });
    expect(r.total).toBe(3);
    expect(r.groups).toEqual([
      { key: '/b', total: 2 },
      { key: '/a', total: 1 },
      { key: 'Не указано', total: 1 },
    ]);
    expect(codes(r)).not.toContain('groups_truncated');
    const events = await run({ ...base, measure: 'events', breakdown: 'path' });
    expect(events.groups![0]).toEqual({ key: '/b', total: 3 });
  });

  test('10 самых больших, остальные в «Другое», люди в нём считаются по строкам', async () => {
    const rows: SeedRow[] = [];
    // k00..k09 по два человека, k10..k12 по одному и тот же самый
    for (let i = 0; i < 10; i++) {
      const k = `k0${i}`;
      rows.push([`${k}a`, 'page_view', '12-01 10:00', { props: { k } }]);
      rows.push([`${k}b`, 'page_view', '12-01 10:00', { props: { k } }]);
    }
    for (const k of ['k10', 'k11', 'k12']) rows.push(['same', 'page_view', '12-01 10:00', { props: { k } }]);
    await seed(rows);
    const r = await run({ ...base, breakdown: 'props.k' });
    expect(r.groups!.map((g) => g.key)).toEqual(
      ['k00', 'k01', 'k02', 'k03', 'k04', 'k05', 'k06', 'k07', 'k08', 'k09', 'Другое'],
    );
    expect(r.groups!.at(-1)).toEqual({ key: 'Другое', total: 1 });
    expect(codes(r)).toContain('groups_truncated');
  });

  test('значение «Другое» из данных не даёт второй такой группы', async () => {
    const rows: SeedRow[] = Array.from({ length: 11 }, (_, i) => [`p${i}`, 'page_view', '12-01 10:00', { props: { k: `k${i}` } }]);
    rows.push(...['x', 'y', 'z'].map((p): SeedRow => [p, 'page_view', '12-01 10:00', { props: { k: 'Другое' } }]));
    await seed(rows);
    const r = await run({ ...base, breakdown: 'props.k' });
    expect(r.groups!.filter((g) => g.key === 'Другое')).toEqual([{ key: 'Другое', total: 4 }]);
    expect(r.groups).toHaveLength(11);
  });

  test('пока групп не больше 10, значение «Другое» стоит по своему размеру', async () => {
    await seed([
      ['a', 'page_view', '12-01 10:00', { props: { k: 'Другое' } }],
      ['b', 'page_view', '12-01 10:00', { props: { k: 'Другое' } }],
      ['c', 'page_view', '12-01 10:00', { props: { k: 'x' } }],
    ]);
    for (const measure of ['people', 'events'] as const) {
      const r = await run({ ...base, measure, breakdown: 'props.k' });
      expect(r.groups).toEqual([
        { key: 'Другое', total: 2 },
        { key: 'x', total: 1 },
      ]);
    }
  });

  test('человек из нескольких мелких групп в «Другом» один, а его события все', async () => {
    const rows: SeedRow[] = [];
    // k0..k9 по три человека и попадают в первые 10
    for (let i = 0; i < 10; i++) {
      for (const p of ['a', 'b', 'c']) rows.push([`k${i}${p}`, 'page_view', '12-01 10:00', { props: { k: `k${i}` } }]);
    }
    // x и y есть сразу в двух мелких группах, x ещё и в большой
    for (const k of ['m1', 'm2']) {
      rows.push(['x', 'page_view', '12-01 10:00', { props: { k } }]);
      rows.push(['y', 'page_view', '12-01 11:00', { props: { k } }]);
    }
    rows.push(['x', 'page_view', '12-01 12:00', { props: { k: 'k0' } }]);
    await seed(rows);
    const people = await run({ ...base, breakdown: 'props.k' });
    expect(people.groups).toHaveLength(11);
    expect(people.groups![0]).toEqual({ key: 'k0', total: 4 });
    expect(people.groups!.at(-1)).toEqual({ key: 'Другое', total: 2 });
    const events = await run({ ...base, measure: 'events', breakdown: 'props.k' });
    expect(events.groups!.at(-1)).toEqual({ key: 'Другое', total: 4 });
  });

  test('имя свойства не ломает SQL', async () => {
    const r = await run({ kind: 'trend', event: 'x', measure: 'people', breakdown: "props.a' or 1=1 --" });
    expect(r.total).toBe(0);
    await seed([['a', 'x', '12-01 10:00']]);
    const found = await run({ ...base, event: 'x', breakdown: "props.a' or 1=1 --" });
    expect(found.groups).toEqual([{ key: 'Не указано', total: 1 }]);
    const filtered = await run({ ...base, event: "x' or '1'='1", filters: [{ field: 'path', op: 'eq', value: "' or 1=1 --" }] });
    expect(filtered.total).toBe(0);
  });
});

describe('сравнение', () => {
  test('прошлый период это столько же дней прямо перед этим', async () => {
    await seed([
      ['old', 'page_view', '11-27 23:59'],
      ['a', 'page_view', '11-28 00:00'],
      ['b', 'page_view', '11-30 23:59'],
      ['b', 'page_view', '11-30 23:00'],
      ['c', 'page_view', '12-01 10:00'],
    ]);
    const r = await run({ ...base, compare: { type: 'previous' } });
    expect(r.previous).toEqual({ from: '2026-11-27T21:00:00.000Z', to: '2026-11-30T21:00:00.000Z', tz: 'Europe/Moscow' });
    expect([r.total, r.previousTotal]).toEqual([1, 2]);
    expect(r.diff!.value).toBe(-1);
    expect(r.diff!.low).toBeCloseTo(-1 - 1.96 * Math.sqrt(3), 10);
    expect(values(r)).toEqual([1, 0, 0]);
    expect(codes(r)).not.toContain('period_incomplete');
  });

  test('незаконченный период сравнивается с таким же по длине куском прошлого', async () => {
    await seed([
      ['in', 'page_view', '12-15 14:00'],
      ['late', 'page_view', '12-15 16:00'],
    ]);
    // сейчас 24 декабря 15:00 по Москве, период начался 18-го
    const r = await run({ ...base, period: { last: 7, unit: 'day' }, compare: { type: 'previous' } });
    expect(r.previous).toMatchObject({ from: '2026-12-10T21:00:00.000Z', to: '2026-12-17T12:00:00.000Z' });
    expect(r.previousTotal).toBe(2);
    const cut = await run(
      { ...base, period: { last: 7, unit: 'day' }, compare: { type: 'previous' } },
      { now: '2026-12-22T12:00:00Z' },
    );
    expect(cut.previous).toMatchObject({ from: '2026-12-08T21:00:00.000Z', to: '2026-12-15T12:00:00.000Z' });
    expect(cut.previousTotal).toBe(1);
    expect(message(cut, 'period_incomplete')).toContain('прошлый обрезан до той же длины');
  });

  test('сравнение вокруг релиза берёт равные отрезки', async () => {
    const releaseId = (await release('2026-12-10T12:00:00Z')).id;
    await seed([
      ['before', 'page_view', '12-10 14:59'],
      ['after', 'page_view', '12-10 15:00'],
      ['after2', 'page_view', '12-11 15:00'],
    ]);
    const r = await run({ kind: 'trend', event: 'page_view', measure: 'people', compare: { type: 'release', releaseId, days: 7 } });
    expect(r.previous).toMatchObject({ from: '2026-12-03T12:00:00.000Z', to: '2026-12-10T12:00:00.000Z' });
    expect(r.period).toMatchObject({ from: '2026-12-10T12:00:00.000Z', to: '2026-12-17T12:00:00.000Z' });
    expect([r.total, r.previousTotal]).toEqual([2, 1]);
    // точки только после релиза, по 24 часа от него
    expect(values(r)).toEqual([1, 1, 0, 0, 0, 0, 0]);
    expect(r.points[1]!.at).toBe('2026-12-11T12:00:00.000Z');
    expect(codes(r)).not.toContain('period_incomplete');
  });

  test('после свежего релиза оба отрезка укорочены до прошедшего времени', async () => {
    const releaseId = (await release('2026-12-22T00:00:00Z')).id;
    const r = await run({ kind: 'trend', event: 'page_view', measure: 'people', compare: { type: 'release', releaseId, days: 7 } });
    expect(r.previous).toMatchObject({ from: '2026-12-19T12:00:00.000Z', to: '2026-12-22T00:00:00.000Z' });
    expect(r.period).toMatchObject({ from: '2026-12-22T00:00:00.000Z', to: '2026-12-24T12:00:00.000Z' });
    expect(r.points).toHaveLength(3);
    expect(codes(r)).toContain('period_incomplete');
  });

  test('ещё не наступивший релиз даёт пустые отрезки', async () => {
    const releaseId = (await release('2026-12-30T00:00:00Z')).id;
    const r = await run({ kind: 'trend', event: 'page_view', measure: 'people', compare: { type: 'release', releaseId, days: 7 } });
    expect([r.total, r.previousTotal, r.points]).toEqual([0, 0, []]);
    expect(codes(r)).toContain('period_incomplete');
  });

  test('для событий интервала нет', async () => {
    await seed([['a', 'page_view', '12-01 10:00']]);
    const r = await run({ ...base, measure: 'events', compare: { type: 'previous' } });
    expect([r.total, r.previousTotal, r.diff]).toEqual([1, 0, null]);
    expect(codes(r)).toContain('no_interval');
  });

  test('неизвестный или чужой релиз это ошибка', async () => {
    const other = await createProject(db, { name: 'Другой', slug: 'other', origins: [siteOrigin] });
    const alien = await addRelease(db, other.project.id, { at: new Date(clock), name: 'x', author: 'test' });
    for (const releaseId of [alien.id, '00000000-0000-0000-0000-000000000000']) {
      await expect(run({ ...base, period: undefined, compare: { type: 'release', releaseId, days: 7 } })).rejects.toThrow(
        'compare.releaseId: релиз не найден',
      );
    }
  });
});

describe('предупреждения', () => {
  test('незакончившийся период помечен', async () =>
    expect(codes(await run({ ...base, period: { last: 7, unit: 'day' } }))).toContain('period_incomplete'));

  test('меньше 100 людей это мало данных', async () => {
    await seed(crowd(99, '12-01 10:00'));
    expect(codes(await run(base))).toContain('small_sample');
    await seed(crowd(1, '12-01 10:00', 'more'));
    expect(codes(await run(base))).not.toContain('small_sample');
    // событий может быть и больше, людей всё равно считаем
    expect(codes(await run({ ...base, measure: 'events' }))).not.toContain('small_sample');
    // в прошлом периоде пусто
    expect(codes(await run({ ...base, compare: { type: 'previous' } }))).toContain('small_sample');
  });

  test('мелкие группы посчитаны одним предупреждением без их названий', async () => {
    const group = (k: string, n: number): SeedRow[] =>
      crowd(n, '12-01 10:00', k).map(([person, name, at]) => [person, name, at, { props: { k } }]);
    await seed([...group('большая', 100), ...group('малая', 99), ...group('крохотная', 1)]);
    const small = (r: QueryResult) => r.warnings.filter((w) => w.code === 'small_sample').map((w) => w.message);
    expect(small(await run({ ...base, breakdown: 'props.k' }))).toEqual([
      'Выборка меньше 100 людей в 2 из 3 показанных групп: по ним выводы ненадёжны.',
    ]);
    // событий у малой группы после второго захода уже 198
    await seed(group('малая', 99));
    expect(small(await run({ ...base, measure: 'events', breakdown: 'props.k' }))).toEqual([
      'Выборка меньше 100 событий в 1 из 3 показанных групп: по ним выводы ненадёжны.',
    ]);
    // все группы крупные
    expect(small(await run({ ...base, measure: 'events', breakdown: 'device' }))).toEqual([]);
  });

  test('событие начали собирать позже начала периода', async () => {
    await seed([['a', 'page_view', '12-02 10:00']]);
    expect(codes(await run(base))).toContain('tracking_started_late');
    expect(codes(await run({ ...base, period: { from: '2026-12-03', to: '2026-12-04' } }))).not.toContain('tracking_started_late');
    // сам период покрыт, а прошлый нет
    const r = await run({ ...base, period: { from: '2026-12-03', to: '2026-12-04' }, compare: { type: 'previous' } });
    expect(codes(r)).toContain('tracking_started_late');
  });

  test('событие, которое ни разу не приходило, названо, а не выдано за честный ноль', async () => {
    await seed([['a', 'page_view', '12-02 10:00']]);
    const r = await run({ ...base, event: 'page_veiw' });
    expect(r.total).toBe(0);
    expect(message(r, 'event_never_seen')).toBe('Событие «page_veiw» ни разу не приходило: проверьте название.');
    expect(codes(r)).not.toContain('tracking_started_late');
    expect(codes(await run(base))).not.toContain('event_never_seen');
  });

  test('описание без событий и событие другого проекта не в счёт', async () => {
    await db.query(`insert into event_defs (project_id, name, description) values ($1, 'planned', 'скоро')`, [project.id]);
    expect(codes(await run({ ...base, event: 'planned' }))).toContain('event_never_seen');
    await seed([['a', 'page_view', '12-01 10:00']]);
    const other = await createProject(db, { name: 'Другой', slug: 'other', origins: [siteOrigin] });
    expect(codes(await run(base, { project: other.project }))).toContain('event_never_seen');
  });

  test('для нескольких событий предупреждение у каждого своё и одно', async () => {
    await seed([['a', 'page_view', '12-02 10:00']]);
    const warnings = await eventCoverage(db, project.id, ['typo', 'page_view', 'typo', 'gone'], '2026-11-30T21:00:00.000Z');
    expect(warnings.map((w) => [w.code, w.message.match(/«(.+?)»/)![1]])).toEqual([
      ['event_never_seen', 'typo'],
      ['tracking_started_late', 'page_view'],
      ['event_never_seen', 'gone'],
    ]);
  });
});

describe('проверка запроса', () => {
  const uuid = '00000000-0000-0000-0000-000000000000';
  const filter = (value: unknown) => ({ ...base, filters: [value] });

  test.each([
    ['неизвестный вид', { ...base, kind: 'magic' }, 'kind:'],
    ['лишний ключ', { ...base, filter: [] }, 'filter'],
    ['период длиннее 400 дней', { ...base, period: { from: '2025-01-01', to: '2026-12-01' } }, 'period.to: период не длиннее 400 дней'],
    ['last длиннее 400 дней', { ...base, period: { last: 58, unit: 'week' } }, 'period.last: период не длиннее 400 дней'],
    ['from позже to', { ...base, period: { from: '2026-12-02', to: '2026-12-01' } }, 'period.from: начало позже конца'],
    ['дата за пределами', { ...base, period: { from: '9999-12-31', to: '9999-12-31' } }, 'period.from: дата от 1970 до 2999 года'],
    ['несуществующая дата', { ...base, period: { from: '2026-02-30', to: '2026-12-01' } }, 'period'],
    ['пустой in', filter({ field: 'path', op: 'in', value: [] }), 'filters[0].value:'],
    ['51 строка в in', filter({ field: 'path', op: 'in', value: Array(51).fill('a') }), 'filters[0].value:'],
    ['in не массивом', filter({ field: 'path', op: 'in', value: 'a' }), 'filters[0].value:'],
    ['eq массивом', filter({ field: 'path', op: 'eq', value: ['a'] }), 'filters[0].value:'],
    ['contains числом', filter({ field: 'path', op: 'contains', value: 1 }), 'filters[0].value:'],
    ['нулевой символ', filter({ field: 'path', op: 'eq', value: 'a\u0000' }), 'filters[0].value:'],
    ['неизвестное поле', filter({ field: 'ip', op: 'eq', value: 'a' }), 'filters[0].field:'],
    ['пустое имя свойства', { ...base, breakdown: 'props.' }, 'breakdown:'],
    ['имя свойства из 65 знаков', { ...base, breakdown: `props.${'a'.repeat(65)}` }, 'breakdown:'],
    ['плохой where', { ...base, where: [{ field: 'path', op: 'gt', value: 'a' }] }, 'where[0].op:'],
    ['релиз вместе с периодом', { ...base, compare: { type: 'release', releaseId: uuid, days: 7 } }, 'period: при сравнении вокруг релиза период не передаётся'],
    ['ноль дней', { ...base, period: undefined, compare: { type: 'release', releaseId: uuid, days: 0 } }, 'compare.days:'],
    ['account true', filter({ field: 'account', op: 'eq', value: true }), "filters[0].value: для account допустимы только 'yes' и 'no'"],
    ['account другой строкой', filter({ field: 'account', op: 'neq', value: 'Yes' }), "filters[0].value: для account допустимы только 'yes' и 'no'"],
    ['account чужое в in', filter({ field: 'account', op: 'in', value: ['yes', 'maybe'] }), "filters[0].value: для account допустимы только 'yes' и 'no'"],
    ['account contains', filter({ field: 'account', op: 'contains', value: 'yes' }), "filters[0].op: для account есть только eq, neq и in со значениями 'yes' и 'no'"],
    ['account в where', { ...base, where: [{ field: 'account', op: 'eq', value: 1 }] }, "where[0].value: для account допустимы только 'yes' и 'no'"],
  ])('%s', async (_, query, expected) => {
    const error = await runRaw(query).then(() => null, (e: Error) => e);
    expect(error?.message).toContain('Неверный запрос');
    expect(error?.message).toContain(expected);
  });

  test('account принимает yes и no, в том числе списком', async () => {
    await seed([
      ['g', 'page_view', '12-01 10:00'],
      ['u', 'page_view', '12-01 10:00', { user: 'u1' }],
    ]);
    expect((await run(filter({ field: 'account', op: 'in', value: ['yes', 'no'] }) as Query)).total).toBe(2);
    expect((await run(filter({ field: 'account', op: 'neq', value: 'yes' }) as Query)).total).toBe(1);
  });

  test('имя свойства из 64 знаков проходит', async () => {
    expect((await run({ ...base, breakdown: `props.${'a'.repeat(64)}` })).total).toBe(0);
  });
});

describe('предел времени', () => {
  /** Всё, что запрос шлёт в базу; delayMs задерживает отправку каждого SELECT. */
  async function sent<T>(delayMs: number, action: () => Promise<T>) {
    const statements: string[] = [];
    const connect = db.connect.bind(db);
    const spy = vi.spyOn(db, 'connect').mockImplementation((async () => {
      const client = await connect();
      const original = client.query;
      const release = client.release.bind(client);
      client.query = (async (text: string, params?: unknown[]) => {
        statements.push(text);
        if (/^\s*(select|with)/.test(text)) await sleep(delayMs);
        return Reflect.apply(original, client, [text, params]);
      }) as typeof client.query;
      // соединение возвращается в пул таким же, каким было
      client.release = (broken) => {
        client.query = original;
        client.release = release;
        release(broken);
      };
      return client;
    }) as typeof db.connect);
    try {
      const error = await action().then(() => null, (e: Error) => e);
      return { statements, error };
    } finally {
      spy.mockRestore();
    }
  }
  const limits = (statements: string[]) =>
    statements.flatMap((s) => s.match(/^set local statement_timeout = (\d+)$/)?.slice(1).map(Number) ?? []);
  const selects = (statements: string[]) => statements.filter((s) => /^\s*(select|with)/.test(s));
  const TOO_SLOW = 'Запрос дольше 10 секунд, сократите период';
  const several = { ...base, breakdown: 'path', compare: { type: 'previous' } } as const;

  test('по умолчанию 10 секунд на весь запрос, транзакция только для чтения', async () => {
    const { statements, error } = await sent(20, () => run(several));
    expect(error).toBeNull();
    expect(statements.slice(0, 2)).toEqual([
      'begin',
      'set transaction isolation level repeatable read, read only',
    ]);
    // перед каждым SELECT свой остаток, и он только убывает
    const set = limits(statements);
    expect(set).toHaveLength(selects(statements).length);
    expect(set.length).toBeGreaterThan(1);
    expect(set[0]).toBeLessThanOrEqual(10_000);
    expect(set[0]).toBeGreaterThan(9000);
    for (let i = 1; i < set.length; i++) expect(set[i]).toBeLessThan(set[i - 1]!);
  });

  test('каждый запрос укладывается, а все вместе нет: следующий не отправляется', async () => {
    const all = (await sent(0, () => run(several))).statements;
    const { statements, error } = await sent(150, () => run(several, { timeoutMs: 250 }));
    expect(error?.message).toBe(TOO_SLOW);
    expect(selects(statements)).toHaveLength(2);
    expect(selects(all).length).toBeGreaterThan(2);
  });

  test('без остатка времени не отправляется ничего', async () => {
    const { statements, error } = await sent(0, () => run(base, { timeoutMs: 0 }));
    expect(error?.message).toBe(TOO_SLOW);
    expect(selects(statements)).toEqual([]);
    expect(limits(statements)).toEqual([]);
  });

  test('не первый запрос прерывается базой по остатку времени', async () => {
    const blocker = await db.connect();
    try {
      await blocker.query('begin');
      // event_defs читается после подсчётов
      await blocker.query('lock table event_defs in access exclusive mode');
      const { statements, error } = await sent(30, () => run(base, { timeoutMs: 500 }));
      expect(error?.message).toBe(TOO_SLOW);
      expect(selects(statements)).toHaveLength(2);
      expect(limits(statements)[1]).toBeLessThan(500);
    } finally {
      await blocker.query('rollback');
      blocker.release();
    }
    // соединение после отказа годно
    expect((await run(base)).total).toBe(0);
  });
});

test('релизы добавляются и читаются от новых к старым', async () => {
  const first = await release('2026-12-01T00:00:00Z');
  const second = await addRelease(db, project.id, { at: new Date('2026-12-05T00:00:00Z'), name: 'Второй', url: 'https://example.com/pr/1', author: 'claude-code' });
  expect(await listReleases(db, project.id)).toEqual([second, first]);
  expect(second).toMatchObject({ name: 'Второй', url: 'https://example.com/pr/1', author: 'claude-code', at: new Date('2026-12-05T00:00:00Z') });
  expect(first.url).toBeNull();
});
