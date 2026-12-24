import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { addRelease } from '../../src/server/catalog/releases.js';
import type { Project } from '../../src/server/catalog/projects.js';
import type { Db } from '../../src/server/db.js';
import { runQuery } from '../../src/server/query/run.js';
import type { FunnelResult, Query, QueryResult } from '../../src/server/query/types.js';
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

const run = (query: Query, opts: { now?: string } = {}) =>
  runQuery({ db, project, now: new Date(opts.now ?? clock) }, query) as Promise<FunnelResult>;
/** Для запросов, которые не проходят по типам: так приходит ввод агента. */
const runRaw = (query: unknown) => run(query as Query);
const codes = (result: QueryResult) => result.warnings.map((w) => w.code);
const message = (result: QueryResult, code: string) =>
  result.warnings.find((w) => w.code === code)?.message;
const counts = (result: FunnelResult) => result.steps.map((s) => s.count);

const week = { from: '2026-12-01', to: '2026-12-07' };
const funnel = {
  kind: 'funnel',
  steps: [{ event: 'page_view' }, { event: 'lesson_done' }, { event: 'registration' }],
  period: week,
} satisfies Query;
const two = { ...funnel, steps: funnel.steps.slice(0, 2) };

describe('ответ, посчитанный вручную', () => {
  // период 1–7 декабря, окно 7 дней
  const data: SeedRow[] = [
    // g1 связан с u1: 3 шага
    ['g1', 'page_view', '12-01 10:00'],
    ['g1', 'lesson_done', '12-01 10:20'],
    ['u1', 'registration', '12-02 09:00', { user: 'u1' }],
    // 2 шага
    ['g2', 'page_view', '12-02 10:00'],
    ['g2', 'lesson_done', '12-02 10:20'],
    // порядок нарушен: 2 шага
    ['g3', 'page_view', '12-03 10:00'],
    ['g3', 'registration', '12-03 11:00'],
    ['g3', 'lesson_done', '12-04 10:00'],
    // вне окна: 1 шаг
    ['g4', 'page_view', '12-03 10:00'],
    ['g4', 'lesson_done', '12-12 10:00'],
    // вошёл до периода: не считается
    ['g5', 'page_view', '11-30 23:59'],
    ['g5', 'lesson_done', '12-01 00:10'],
    // 2 шага
    ['g6', 'page_view', '12-07 23:59'],
    ['g6', 'lesson_done', '12-08 00:10'],
    // люди, не события: 2 шага
    ['g7', 'page_view', '12-05 10:00'],
    ['g7', 'page_view', '12-05 11:00'],
    ['g7', 'lesson_done', '12-05 12:00'],
    ['g7', 'lesson_done', '12-05 13:00'],
  ];
  beforeEach(async () => {
    await seed(data);
    await link('g1', 'u1');
  });

  test('воронка', async () => {
    const r = await run(funnel);
    expect(counts(r)).toEqual([6, 5, 1]);
    expect(r.steps[0]!.rate).toEqual({ value: 1, num: 6, den: 6 });
    expect(r.steps[2]!.rate).toEqual({ value: 0.2, num: 1, den: 5 });
    expect(r.steps[2]!.fromStart).toMatchObject({ num: 1, den: 6 });
    expect([r.kind, r.windowDays]).toEqual(['funnel', 7]);
    expect(r.steps.map((s) => [s.event, s.label])).toEqual([
      ['page_view', 'page_view'],
      ['lesson_done', 'lesson_done'],
      ['registration', 'registration'],
    ]);
    expect(r).not.toHaveProperty('points');
    expect(r).not.toHaveProperty('groups');
    expect(r).not.toHaveProperty('diff');
    expect(r).not.toHaveProperty('previousSteps');
    // lesson_done и registration впервые пришли уже внутри периода
    expect(codes(r)).toEqual(['small_sample', 'tracking_started_late', 'tracking_started_late']);
  });

  test('разбивка по источнику складывается в целое', async () => {
    const r = await run({ ...funnel, breakdown: 'source' });
    expect(r.groups!.reduce((n, g) => n + g.steps[0]!.count, 0)).toBe(6);
  });

  test('по дням: доля дошедших по дате входа', async () => {
    const r = await run({ ...two, interval: 'day' });
    expect(r.points).toHaveLength(7);
    expect(r.points![2]!.rate).toMatchObject({ num: 1, den: 2 }); // 3 декабря: g3 дошёл, g4 нет
    expect(r.points![3]).toEqual({
      at: '2026-12-03T21:00:00.000Z',
      rate: { value: null, num: 0, den: 0 },
    });
  });

  test('сравнение даёт интервал разницы', async () => {
    const r = await run({ ...funnel, compare: { type: 'previous' } });
    expect(r.diff).toHaveLength(3);
    // в прошлом периоде никого, кроме g5: у первого шага разницы нет никогда
    expect(r.diff![0]).toBeNull();
    expect(r.previousSteps!.map((s) => s.count)).toEqual([1, 1, 0]);
    expect(r.diff![1]!.value).toBeCloseTo(5 / 6 - 1);
    expect(r.diff![1]!.low).toBeLessThan(r.diff![1]!.value);
    expect(r.diff![1]!.high).toBeGreaterThan(r.diff![1]!.value);
    expect(r.previous).toMatchObject({ to: r.period.from });
  });

  test('открытое окно помечено', async () => {
    const open = await run(funnel, { now: '2026-12-10T12:00:00Z' });
    expect(codes(open)).toContain('window_open');
    expect(message(open, 'window_open')).not.toContain('Сравнение');
    const compared = await run(
      { ...funnel, compare: { type: 'previous' } },
      { now: '2026-12-10T12:00:00Z' },
    );
    expect(message(compared, 'window_open')).toContain('Сравнение с прошлым периодом ненадёжно');
    // конец периода 7 декабря 21:00 UTC, плюс 7 суток
    expect(codes(await run(funnel, { now: '2026-12-14T21:00:00Z' }))).not.toContain('window_open');
    expect(codes(await run(funnel, { now: '2026-12-14T20:59:59Z' }))).toContain('window_open');
  });
});

describe('порядок и окно', () => {
  test('край окна включается, минутой позже уже нет; окно задаётся', async () => {
    await seed([
      ['in', 'page_view', '12-02 10:00'],
      ['in', 'lesson_done', '12-03 10:00'],
      ['out', 'page_view', '12-02 10:00'],
      ['out', 'lesson_done', '12-03 10:01'],
    ]);
    const r = await run({ ...two, windowDays: 1 });
    expect([r.windowDays, ...counts(r)]).toEqual([1, 2, 1]);
  });

  test('окно считается от входа, а не от прошлого шага', async () => {
    await seed([
      ['a', 'page_view', '12-02 10:00'],
      ['a', 'lesson_done', '12-03 09:00'],
      ['a', 'registration', '12-03 11:00'],
    ]);
    expect(counts(await run({ ...funnel, windowDays: 1 }))).toEqual([1, 1, 0]);
  });

  test('вход это самое раннее событие в периоде: поздний повтор окно не продлевает', async () => {
    await seed([
      ['a', 'page_view', '12-02 10:00'],
      ['a', 'page_view', '12-05 10:00'],
      ['a', 'lesson_done', '12-05 11:00'],
    ]);
    expect(counts(await run({ ...two, windowDays: 1 }))).toEqual([1, 0]);
  });

  test('шаги после конца периода внутри окна учитываются, но не позже now', async () => {
    await seed([
      ['a', 'page_view', '12-07 10:00'],
      ['a', 'lesson_done', '12-13 10:00'],
    ]);
    expect(counts(await run(two))).toEqual([1, 1]);
    expect(counts(await run(two, { now: '2026-12-12T00:00:00Z' }))).toEqual([1, 0]);
  });

  const same = {
    ...funnel,
    steps: [
      { event: 'page_view' },
      { event: 'page_view', label: 'Цены', where: [{ field: 'path', op: 'eq', value: '/pricing' }] },
    ],
  } satisfies Query;

  test('одно событие не закрывает два шага подряд, а такое же в то же время закрывает', async () => {
    await seed([
      ['one', 'page_view', '12-02 10:00', { path: '/pricing' }],
      ['two', 'page_view', '12-02 10:00', { path: '/pricing' }],
      ['two', 'page_view', '12-02 10:00', { path: '/pricing' }],
    ]);
    const r = await run(same);
    expect(counts(r)).toEqual([2, 1]);
    expect(r.steps[1]!.label).toBe('Цены');
  });

  test('из событий одного времени первому шагу достаётся то, что не нужно второму', async () => {
    // разные имена людей: порядок строк в базе не должен решать
    await seed([
      ['a', 'page_view', '12-02 10:00', { path: '/pricing' }],
      ['a', 'page_view', '12-02 10:00', { path: '/today' }],
      ['b', 'page_view', '12-02 10:00', { path: '/today' }],
      ['b', 'page_view', '12-02 10:00', { path: '/pricing' }],
    ]);
    expect(counts(await run(same))).toEqual([2, 2]);
    // третьему шагу нужно событие, отличное от занятого вторым
    const three: Query = { ...same, steps: [...same.steps, same.steps[1]!] };
    expect(counts(await run(three))).toEqual([2, 2, 0]);
  });

  test('повтор одного имени требует столько же событий', async () => {
    await seed([
      ['a', 'page_view', '12-02 10:00'],
      ['b', 'page_view', '12-02 10:00'],
      ['b', 'page_view', '12-02 10:05'],
    ]);
    const steps = [{ event: 'page_view' }, { event: 'page_view' }];
    expect(counts(await run({ ...funnel, steps }))).toEqual([2, 1]);
  });

  test('серверное и браузерное события одного времени идут по порядку шагов', async () => {
    await seed([
      ['g', 'page_view', '12-02 10:00'],
      ['u', 'lesson_done', '12-02 10:00', { user: 'u' }],
      ['g', 'registration', '12-02 10:00'],
    ]);
    await link('g', 'u');
    expect(counts(await run(funnel))).toEqual([1, 1, 1]);
  });
});

describe('фильтры, разбивки, сравнение', () => {
  const rows: SeedRow[] = [
    ['a', 'page_view', '12-02 10:00', { device: 'mobile', source: 'Поиск', props: { plan: 'pro' } }],
    ['a', 'lesson_done', '12-02 11:00', { device: 'desktop', props: { plan: 'pro' } }],
    ['b', 'page_view', '12-02 10:00', { device: 'desktop', source: 'Telegram' }],
    ['b', 'lesson_done', '12-02 11:00', { device: 'desktop' }],
  ];

  test('filters действуют на все шаги, where только на свой', async () => {
    await seed(rows);
    const mobile = [{ field: 'device', op: 'eq', value: 'mobile' }] as const;
    expect(counts(await run({ ...two, filters: [...mobile] }))).toEqual([1, 0]);
    const steps = [{ event: 'page_view', where: [...mobile] }, { event: 'lesson_done' }];
    expect(counts(await run({ ...two, steps }))).toEqual([1, 1]);
  });

  test('значение разбивки берётся из события входа', async () => {
    await seed(rows);
    const r = await run({ ...two, breakdown: 'device' });
    expect(r.groups!.map((g) => [g.key, g.steps.map((s) => s.count)])).toEqual([
      ['desktop', [1, 1]],
      ['mobile', [1, 1]],
    ]);
    const plan = await run({ ...two, breakdown: 'props.plan' });
    expect(plan.groups!.map((g) => [g.key, g.steps[1]!.rate.den])).toEqual([
      ['pro', 1],
      ['Не указано', 1],
    ]);
    expect(message(r, 'small_sample')).toBeDefined();
    expect(r.warnings.filter((w) => w.code === 'small_sample')).toHaveLength(2);
  });

  test('10 самых больших по первому шагу, остальные в «Другое» в конце', async () => {
    const many: SeedRow[] = [];
    for (let i = 0; i < 13; i++) {
      for (let n = 0; n <= (i < 2 ? 1 : 0); n++) {
        const who = `p${i}-${n}`;
        many.push([who, 'page_view', '12-02 10:00', { props: { k: `k${String(i).padStart(2, '0')}` } }]);
        if (i >= 9) many.push([who, 'lesson_done', '12-02 11:00']);
      }
    }
    await seed(many);
    const r = await run({ ...two, breakdown: 'props.k' });
    expect(r.groups).toHaveLength(11);
    expect(r.groups!.map((g) => g.key).slice(0, 3)).toEqual(['k00', 'k01', 'k02']);
    expect(r.groups![10]).toMatchObject({ key: 'Другое', steps: [{ count: 3 }, { count: 3 }] });
    expect(codes(r)).toContain('groups_truncated');
  });

  test('мелкий знаменатель позднего шага в группе отмечен', async () => {
    const rows: SeedRow[] = [];
    // в обеих группах по 150 вошедших; в small до второго шага доходят 5, до третьего 4
    for (const [k, second, third] of [['big', 150, 120], ['small', 5, 4]] as const) {
      for (let i = 0; i < 150; i++) {
        const who = `${k}${i}`;
        rows.push([who, 'page_view', '12-02 10:00', { props: { k } }]);
        if (i < second) rows.push([who, 'lesson_done', '12-02 11:00']);
        if (i < third) rows.push([who, 'registration', '12-02 12:00']);
      }
    }
    await seed(rows);
    const r = await run({ ...funnel, breakdown: 'props.k' });
    expect(r.groups!.map((g) => g.steps[2]!.rate.value)).toEqual([0.8, 0.8]);
    const small = r.warnings.filter((w) => w.code === 'small_sample').map((w) => w.message);
    expect(small).toEqual([
      'Выборка меньше 100 людей в 1 из 2 показанных групп: по ним выводы ненадёжны.',
    ]);
    // двум шагам хватает: знаменатель у них только вход
    expect(codes(await run({ ...two, breakdown: 'props.k' }))).not.toContain('small_sample');
  });

  test('прошлый период считается со своим окном', async () => {
    await seed([
      ['old', 'page_view', '11-30 10:00'],
      ['old', 'lesson_done', '12-05 10:00'], // в окне прошлого периода, хотя уже в этом
      ['new', 'page_view', '12-02 10:00'],
    ]);
    const r = await run({ ...two, compare: { type: 'previous' } });
    expect(counts(r)).toEqual([1, 0]);
    expect(r.previousSteps!.map((s) => s.count)).toEqual([1, 1]);
    expect(r.diff![1]!.value).toBe(-1);
  });

  test('сравнение вокруг релиза', async () => {
    await seed([
      ['before', 'page_view', '12-08 10:00'],
      ['after', 'page_view', '12-11 10:00'],
      ['after', 'lesson_done', '12-11 11:00'],
    ]);
    const { id } = await addRelease(db, project.id, {
      at: new Date('2026-12-10T12:00:00Z'),
      name: 'Новый экран',
      author: 'test',
    });
    const r = await run({
      kind: 'funnel',
      steps: two.steps,
      interval: 'day',
      compare: { type: 'release', releaseId: id, days: 7 },
    });
    expect(counts(r)).toEqual([1, 1]);
    expect(r.previousSteps!.map((s) => s.count)).toEqual([1, 0]);
    expect(r.points).toHaveLength(7);
    expect(r.points![0]!.rate).toMatchObject({ num: 1, den: 1 });
  });
});

describe('предупреждения', () => {
  test('по всем шагам: не приходило и начали собирать поздно', async () => {
    await seed([['a', 'page_view', '12-03 10:00']]);
    const r = await run(funnel);
    expect(codes(r).filter((c) => c === 'event_never_seen')).toHaveLength(2);
    expect(message(r, 'tracking_started_late')).toContain('page_view');
  });

  test('малая выборка по знаменателям долей: последний шаг не в счёт', async () => {
    const crowd: SeedRow[] = Array.from({ length: 100 }, (_, i) => [`p${i}`, 'page_view', '12-02 10:00']);
    await seed([...crowd, ['p0', 'lesson_done', '12-02 11:00']]);
    expect(codes(await run(two))).not.toContain('small_sample');
    expect(codes(await run(funnel))).toContain('small_sample');
  });

  test.each([
    [{ field: 'device', op: 'eq', value: 'desktop' }, true],
    [{ field: 'browser', op: 'in', value: ['chrome'] }, true],
    [{ field: 'path', op: 'contains', value: '/' }, true],
    [{ field: 'device', op: 'neq', value: 'mobile' }, false], // такой фильтр события без поля оставляет
    [{ field: 'source', op: 'eq', value: 'Прямые заходы' }, false],
    [{ field: 'account', op: 'eq', value: 'yes' }, false],
  ])('фильтр %j и серверный шаг', async (filter, warned) => {
    await seed([
      ['g', 'page_view', '12-02 10:00', { path: '/' }],
      ['u', 'registration', '12-02 11:00', { user: 'u' }],
    ]);
    const steps = [{ event: 'page_view' }, { event: 'registration' }];
    const r = await runRaw({ ...funnel, steps, filters: [filter] });
    expect(codes(r).includes('filter_drops_server_events')).toBe(warned);
    if (warned) {
      expect(message(r, 'filter_drops_server_events')).toContain('«registration»');
      expect(message(r, 'filter_drops_server_events')).not.toContain('page_view');
    }
  });
});

describe('проверка запроса', () => {
  const step = { event: 'page_view' };
  test.each([
    [{ steps: [step] }, 'steps'],
    [{ steps: Array(9).fill(step) }, 'steps'],
    [{ windowDays: 0 }, 'windowDays'],
    [{ windowDays: 91 }, 'windowDays'],
    [{ windowDays: 1.5 }, 'windowDays'],
    [{ interval: 'month' }, 'interval'],
    [{ measure: 'events' }, 'measure'],
  ])('%j отклоняется', async (change, path) => {
    await expect(runRaw({ ...funnel, ...change })).rejects.toThrow(
      new RegExp(`Неверный запрос.*${path}`),
    );
  });

  test('8 шагов и окно 90 дней проходят', async () => {
    const r = await run({ ...funnel, steps: Array(8).fill(step), windowDays: 90 });
    expect(counts(r)).toEqual(Array(8).fill(0));
  });
});

describe('пересечение окна с релизом', () => {
  const releaseAt = () =>
    addRelease(db, project.id, {
      at: new Date('2026-12-10T09:00:00Z'), // 12:00 по Москве
      name: 'Новый экран',
      author: 'test',
    });
  const around = (releaseId: string, change: object = {}) =>
    ({
      kind: 'funnel',
      steps: funnel.steps,
      compare: { type: 'release', releaseId, days: 7 },
      ...change,
    }) as Query;
  const code = 'release_window_overlap';

  test('пришедшие до релиза и прошедшие шаги после него посчитаны по людям', async () => {
    await seed([
      // два шага после релиза, человек один
      ['a', 'page_view', '12-09 10:00'],
      ['a', 'lesson_done', '12-10 13:00'],
      ['a', 'registration', '12-10 14:00'],
      // шаг до релиза, следующий ровно в его момент
      ['b', 'page_view', '12-09 10:00'],
      ['b', 'lesson_done', '12-09 11:00'],
      ['b', 'registration', '12-10 12:00'],
      // всё до релиза
      ['c', 'page_view', '12-09 10:00'],
      ['c', 'lesson_done', '12-09 11:00'],
      // пришёл после релиза
      ['d', 'page_view', '12-11 10:00'],
      ['d', 'lesson_done', '12-11 11:00'],
    ]);
    const { id } = await releaseAt();
    const r = await run(around(id));
    // окно не обрезается: прошлый период считается целиком
    expect(r.previousSteps!.map((s) => s.count)).toEqual([3, 3, 2]);
    expect(message(r, code)).toContain('после него: 2.');
    expect(message(r, code)).toContain('занижен');
    expect(message(r, code)).toContain('windowDays');
    expect(r.warnings.filter((w) => w.code === code)).toHaveLength(1);
  });

  test('пока окно открыто, число пришедших до релиза не окончательное', async () => {
    await seed([
      ['a', 'page_view', '12-09 10:00'],
      ['a', 'lesson_done', '12-10 13:00'],
    ]);
    const { id } = await releaseAt();
    const open = await run(around(id), { now: '2026-12-12T00:00:00Z' });
    expect(message(open, code)).toContain('после него пока: 1.');
    const closed = await run(around(id));
    expect(message(closed, code)).toContain('после него: 1.');
    expect(message(closed, code)).not.toContain('пока');
  });

  test('пока окно открыто, предупреждение есть и без таких людей; после закрытия нет', async () => {
    await seed([['c', 'page_view', '12-09 10:00']]);
    const { id } = await releaseAt();
    const open = await run(around(id), { now: '2026-12-12T00:00:00Z' });
    expect(message(open, code)).toContain('могут');
    expect(message(open, code)).not.toMatch(/\d\./);
    expect(codes(await run(around(id)))).not.toContain(code);
  });

  test('без людей до релиза и без релиза предупреждения нет', async () => {
    await seed([['c', 'page_view', '12-09 10:00']]);
    const { id } = await releaseAt();
    // релиз ещё не наступил: отрезки пустые
    expect(codes(await run(around(id), { now: '2026-12-10T00:00:00Z' }))).not.toContain(code);
    const previous = await run(
      { ...funnel, compare: { type: 'previous' } },
      { now: '2026-12-10T00:00:00Z' },
    );
    expect(codes(previous)).not.toContain(code);
  });
});

describe('фильтры, отсекающие серверные события', () => {
  const code = 'filter_drops_server_events';
  const mobile = { field: 'device', op: 'eq', value: 'mobile' } as const;
  const steps = [{ event: 'page_view' }, { event: 'registration' }];
  beforeEach(() =>
    seed([
      ['g', 'page_view', '12-02 10:00', { path: '/' }],
      ['u', 'registration', '12-02 11:00', { user: 'u' }],
    ]),
  );
  const warnings = async (query: unknown) =>
    (await runRaw(query)).warnings.filter((w) => w.code === code).map((w) => w.message);

  test.each(['device', 'browser', 'path'])('where шага по %s на серверном событии', async (field) => {
    const where = [{ field, op: 'eq', value: 'x' }];
    const found = await warnings({ ...funnel, steps: [steps[0], { ...steps[1], where }] });
    expect(found).toHaveLength(1);
    expect(found[0]).toContain('«registration»');
    expect(found[0]).toContain(`по ${field} может`);
  });

  test('where браузерного шага, neq и source не в счёт', async () => {
    const browser = [{ ...steps[0], where: [mobile] }, steps[1]];
    expect(await warnings({ ...funnel, steps: browser })).toEqual([]);
    for (const filter of [
      { ...mobile, op: 'neq' },
      { field: 'source', op: 'eq', value: 'x' },
    ]) {
      const where = [steps[0], { ...steps[1], where: [filter] }];
      expect(await warnings({ ...funnel, steps: where })).toEqual([]);
    }
  });

  test('фильтр запроса и where одного события дают одно предупреждение со всеми полями', async () => {
    const path = { field: 'path', op: 'contains', value: '/' };
    const found = await warnings({
      ...funnel,
      filters: [mobile],
      steps: [steps[0], { ...steps[1], where: [path, mobile] }],
    });
    expect(found).toHaveLength(1);
    expect(found[0]).toContain('по device, path может');
  });

  const trend = { kind: 'trend', event: 'registration', measure: 'people', period: week };

  test.each([{ filters: [mobile] }, { where: [mobile] }])('trend: %j', async (change) => {
    const found = await warnings({ ...trend, ...change });
    expect(found).toHaveLength(1);
    expect(found[0]).toContain('«registration»');
  });

  test('trend по браузерному событию, с neq и без фильтров молчит', async () => {
    expect(await warnings({ ...trend, event: 'page_view', filters: [mobile] })).toEqual([]);
    expect(await warnings({ ...trend, where: [{ ...mobile, op: 'neq' }] })).toEqual([]);
    expect(await warnings(trend)).toEqual([]);
  });
});
