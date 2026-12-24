import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createProject } from '../../src/server/catalog/projects.js';
import type { Db } from '../../src/server/db.js';
import { runQuery } from '../../src/server/query/run.js';
import type { Query } from '../../src/server/query/types.js';
import { now, siteOrigin, testIngest } from '../helpers.js';

// Планы без свежей статистики: свежая установка или массовая загрузка до autoanalyze. Оценки
// строк занижены до единиц, и планировщик берёт вложенный цикл с условием на каждую пару строк.
// Время не меряется, только форма плана. Перед каждым чтением снимается его план; запрос
// с перебором пар не выполняется вовсе.

let ctx: Awaited<ReturnType<typeof testIngest>>;
let db: Db;
beforeEach(async () => {
  ctx = await testIngest();
  db = ctx.db;
  for (const table of ['events_default', 'visitors', 'visitor_users']) {
    await db.query(`alter table ${table} set (autovacuum_enabled = false)`);
  }
});

/** 20000 событий и посетителей за сегодня и links связей: на 5000 строк план ещё хороший. */
async function fill(projectId: string, links: number) {
  const rows = 'from generate_series(1, 20000) i';
  await db.query(
    `insert into events (project_id, id, name, ts, visitor_id, path)
     select $1, gen_random_uuid(), 'page_view', timestamptz '2026-12-23T22:00Z' + i * interval '1 second',
            md5(i::text)::uuid, '/p' || (i % 50) ${rows}`,
    [projectId],
  );
  await db.query(
    `insert into visitors (project_id, visitor_id, first_seen, source)
     select $1, md5(i::text)::uuid, now(), 's' || (i % 20) ${rows}`,
    [projectId],
  );
  await db.query(
    `insert into visitor_users (project_id, visitor_id, user_id)
     select $1, md5(i::text)::uuid, 'u' || i ${rows} where i <= $2`,
    [projectId, links],
  );
}
afterEach(() => ctx?.close());

type Node = { 'Node Type': string; 'Join Filter'?: string; Plans?: Node[] };

const nodes = (node: Node): Node[] => [node, ...(node.Plans ?? []).flatMap(nodes)];

/** Вложенные циклы с условием соединения: они проверяют каждую пару строк. */
const quadratic = (plan: Node) =>
  nodes(plan)
    .filter((n) => n['Node Type'] === 'Nested Loop' && n['Join Filter'] !== undefined)
    .map((n) => n['Join Filter']!);

/** Выполняет запрос, проверяя план каждого чтения в той же транзакции с её настройками. */
async function checked(query: Query): Promise<{ reads: number; bad: string[] }> {
  let reads = 0;
  const bad: string[] = [];
  const connect = db.connect.bind(db);
  const spy = vi.spyOn(db, 'connect').mockImplementation((async () => {
    const client = await connect();
    const original = client.query;
    const release = client.release.bind(client);
    client.query = (async (text: string, params?: unknown[]) => {
      if (/^\s*(select|with)/.test(text)) {
        const { rows } = await Reflect.apply(original, client, [`explain (format json) ${text}`, params]);
        reads++;
        bad.push(...quadratic(rows[0]['QUERY PLAN'][0].Plan));
        if (bad.length > 0) throw new Error('перебор пар');
      }
      return Reflect.apply(original, client, [text, params]);
    }) as typeof client.query;
    client.release = (broken) => {
      client.query = original;
      client.release = release;
      release(broken);
    };
    return client;
  }) as typeof db.connect);
  try {
    await runQuery({ db, project: ctx.project, now: new Date(now) }, query);
  } catch (error) {
    if (bad.length === 0) throw error;
  } finally {
    spy.mockRestore();
  }
  return { reads, bad };
}

const base = { kind: 'trend', event: 'page_view', measure: 'people', period: { last: 1, unit: 'day' } } as const;
const source = { field: 'source', op: 'eq', value: 's1' } as const;

const funnel = {
  kind: 'funnel',
  steps: [{ event: 'page_view' }, { event: 'page_view' }, { event: 'page_view', where: [{ field: 'path', op: 'neq', value: '/p1' }] }],
  period: { last: 1, unit: 'day' },
} satisfies Query;

const retention = {
  kind: 'retention',
  start: { event: 'page_view' },
  back: { event: 'page_view', where: [{ field: 'path', op: 'neq', value: '/p1' }] },
  unit: 'day',
  period: { last: 1, unit: 'day' },
} satisfies Query;

const pages = { kind: 'pages', period: { last: 1, unit: 'day' } } satisfies Query;

const queries: [string, Query][] = [
  ['без разбивки', base],
  ['разбивка по path', { ...base, breakdown: 'path' }],
  ['разбивка по source', { ...base, breakdown: 'source' }],
  ['разбивка по source, события', { ...base, measure: 'events', breakdown: 'source' }],
  ['фильтр source', { ...base, filters: [source] }],
  ['where по source', { ...base, where: [source] }],
  ['фильтр и разбивка по source со сравнением', { ...base, filters: [source], breakdown: 'source', compare: { type: 'previous' } }],
  ['воронка', funnel],
  ['воронка по source', { ...funnel, breakdown: 'source' }],
  ['воронка с фильтром source, по дням, path и сравнением', { ...funnel, filters: [source], interval: 'day', breakdown: 'path', compare: { type: 'previous' } }],
  ['удержание', retention],
  ['удержание по source', { ...retention, breakdown: 'source' }],
  ['удержание с фильтром source, по path и сравнением', { ...retention, unit: 'week', filters: [source], breakdown: 'path', compare: { type: 'previous' } }],
  ['страницы', pages],
  ['страницы по source', { ...pages, breakdown: 'source' }],
  ['страницы с фильтром source, по path и сравнением', { ...pages, filters: [source], breakdown: 'path', compare: { type: 'previous' } }],
];

async function expectNoPairs(query: Query) {
  const { reads, bad } = await checked(query);
  expect(bad).toEqual([]);
  expect(reads).toBeGreaterThan(1);
}

describe('таблицы ни разу не анализировались', () => {
  beforeEach(() => fill(ctx.project.id, 2000));
  test.each(queries)('%s: нет соединений перебором пар', (_, query) => expectNoPairs(query));
});

describe('статистика отстала: проект и его связи появились после analyze', () => {
  beforeEach(async () => {
    const other = await createProject(db, { name: 'Старый', slug: 'old', origins: [siteOrigin] });
    await fill(other.project.id, 100);
    await db.query('analyze');
    await fill(ctx.project.id, 20000);
  });
  test.each(queries)('%s: нет соединений перебором пар', (_, query) => expectNoPairs(query));
});
