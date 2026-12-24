import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Db } from '../src/server/db.js';
import { runMaintenance, startMaintenance } from '../src/server/maintenance.js';
import { testDb } from './helpers.js';

let db: Db;
let close: () => Promise<void>;
beforeEach(async () => ({ db, close } = await testDb()));
afterEach(() => close?.());

const project = randomUUID();
const now = new Date('2026-11-30T23:30:00Z');
const names = ['events_2026_11', 'events_2026_12', 'events_2027_01', 'events_2027_02'];

const partitions = async () =>
  (
    await db.query(
      `select inhrelid::regclass::text as name from pg_inherits where inhparent = 'events'::regclass
       order by 1`,
    )
  ).rows.map((r) => r.name);

const insert = (ts: string) =>
  db.query(`insert into events (project_id, id, name, ts, props) values ($1, $2, 'a', $3, '{"k":1}')`, [
    project,
    randomUUID(),
    ts,
  ]);

const where = async () =>
  (
    await db.query(
      `select tableoid::regclass::text as partition, to_char(ts at time zone 'UTC', 'YYYY-MM-DD HH24:MI') as ts
       from events order by events.ts`,
    )
  ).rows.map((r) => `${r.partition} ${r.ts}`);

test('создаёт секции на текущий месяц и три вперёд', async () => {
  await runMaintenance(db, now);
  expect(await partitions()).toEqual([...names, 'events_default']);
  await insert('2027-02-28T23:59:59Z');
  await insert('2027-03-01T00:00:00Z');
  expect(await where()).toEqual(['events_2027_02 2027-02-28 23:59', 'events_default 2027-03-01 00:00']);
});

test('переносит события из events_default в новую секцию', async () => {
  for (const ts of [
    '2025-05-05T00:00:00Z',
    '2026-11-01T00:00:00Z',
    '2026-12-31T23:59:00Z',
    '2027-05-05T00:00:00Z',
  ]) {
    await insert(ts);
  }
  await runMaintenance(db, now);
  expect(await where()).toEqual([
    'events_default 2025-05-05 00:00',
    'events_2026_11 2026-11-01 00:00',
    'events_2026_12 2026-12-31 23:59',
    'events_default 2027-05-05 00:00',
  ]);
  const { rows } = await db.query('select props, project_id from events_2026_11');
  expect(rows).toEqual([{ props: { k: 1 }, project_id: project }]);
  const { rows: indexes } = await db.query(`select 1 from pg_indexes where tablename = 'events_2026_11'`);
  expect(indexes).toHaveLength(3);
});

test('одновременные и повторные запуски безопасны, записи во время них не теряются', async () => {
  await insert('2026-12-01T00:00:00Z');
  await Promise.all([
    runMaintenance(db, now),
    runMaintenance(db, now),
    insert('2026-12-02T00:00:00Z'),
    runMaintenance(db, now),
  ]);
  await runMaintenance(db, now);
  expect(await partitions()).toEqual([...names, 'events_default']);
  expect(await where()).toEqual(['events_2026_12 2026-12-01 00:00', 'events_2026_12 2026-12-02 00:00']);
});

test('чистит ID браузера старше 30 дней, серверные оставляет', async () => {
  const day = 24 * 60 * 60 * 1000;
  const add = (from_server: boolean, age: number) =>
    db.query('insert into event_ids (project_id, id, from_server, seen_at) values ($1, $2, $3, $4)', [
      project,
      randomUUID(),
      from_server,
      new Date(now.getTime() - age * day),
    ]);
  await add(false, 31);
  await add(false, 29);
  await add(true, 400);
  await runMaintenance(db, now);
  const { rows } = await db.query('select from_server from event_ids order by from_server');
  expect(rows).toEqual([{ from_server: false }, { from_server: true }]);
});

const DAY = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(now.getTime() - days * DAY);

const addProject = () =>
  db.query(
    `insert into projects (id, slug, name, public_key, secret_key_hash)
     values ($1, 'p', 'П', 'pk', 'hash')`,
    [project],
  );

const addMark = (hash: string, deletedAt: Date, markedAt: Date) =>
  db.query(
    `insert into deleted_visitors (project_id, visitor_hash, deleted_at, marked_at)
     values ($1, $2, $3, $4)`,
    [project, hash, deletedAt, markedAt],
  );

test('чистит отметки, сделанные больше 30 дней назад, как бы стар ни был их срез', async () => {
  await addProject();
  await addMark('fresh', ago(90), ago(29));
  await addMark('old', ago(90), ago(31));
  await runMaintenance(db, now);
  const { rows } = await db.query('select visitor_hash from deleted_visitors');
  expect(rows).toEqual([{ visitor_hash: 'fresh' }]);
});

/**
 * Пачка занимает две устаревшие строки в порядке ключа, а чистка идёт между ними. Строки лежат
 * в таблице в обратном порядке, поэтому чистка без сортировки замкнула бы круг.
 */
async function purgeDuringBatch(touch: (key: string) => [string, unknown[]], keys: [string, string]) {
  const batch = await db.connect();
  try {
    await batch.query('begin');
    await batch.query(...touch(keys[0]));
    const purge = runMaintenance(db, now);
    // ошибку заберёт await ниже
    purge.catch(() => {});
    await vi.waitFor(async () => {
      const { rows } = await db.query(
        `select 1 from pg_stat_activity where datname = current_database()
           and wait_event_type = 'Lock' and query like '%delete from%'`,
      );
      expect(rows).toHaveLength(1);
    });
    await batch.query(...touch(keys[1]));
    await batch.query('commit');
    await purge;
  } finally {
    batch.release(true);
  }
}

test('чистка отметок не замыкается в круг с пачкой', async () => {
  await addProject();
  await addMark('b', ago(90), ago(31));
  await addMark('a', ago(90), ago(31));
  await purgeDuringBatch(
    (hash) => ['update deleted_visitors set marked_at = $2 where visitor_hash = $1', [hash, now]],
    ['a', 'b'],
  );
  expect((await db.query('select 1 from deleted_visitors')).rowCount).toBe(2);
});

test('чистка ID не замыкается в круг с пачкой сервера, забирающей их', async () => {
  const keys: [string, string] = [
    '00000000-0000-4000-8000-000000000001',
    '00000000-0000-4000-8000-000000000002',
  ];
  for (const id of [...keys].reverse()) {
    await db.query(
      'insert into event_ids (project_id, id, from_server, seen_at) values ($1, $2, false, $3)',
      [project, id, ago(31)],
    );
  }
  await purgeDuringBatch(
    (id) => ['update event_ids set from_server = true, seen_at = $2 where id = $1', [id, now]],
    keys,
  );
  expect((await db.query('select 1 from event_ids where from_server')).rowCount).toBe(2);
});

test('startMaintenance запускает раз в сутки, пока не остановлен', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'], now });
  try {
    const stop = startMaintenance(db);
    expect(await partitions()).toEqual(['events_default']);
    vi.advanceTimersByTime(24 * 60 * 60 * 1000);
    await vi.waitFor(async () => expect(await partitions()).toContain('events_2027_03'));
    stop();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
