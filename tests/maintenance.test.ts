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

test('startMaintenance запускает раз в сутки, пока не остановлен', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'], now });
  try {
    await addProject();
    await addMark('old', ago(90), ago(31));
    const stop = startMaintenance(db);
    vi.advanceTimersByTime(24 * 60 * 60 * 1000);
    await vi.waitFor(async () => expect((await db.query('select 1 from deleted_visitors')).rowCount).toBe(0));
    stop();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
