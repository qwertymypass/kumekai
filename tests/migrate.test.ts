import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { tx, type Db } from '../src/server/db.js';
import { migrate } from '../src/server/migrate.js';
import { testDb } from './helpers.js';

let db: Db;
let close: () => Promise<void>;
beforeAll(async () => ({ db, close } = await testDb()));
afterAll(() => close?.());

test('миграции применяются один раз', async () => {
  expect(await migrate(db)).toEqual([]); // testDb уже применил
  const { rows } = await db.query(`select to_regclass('events') as t`);
  expect(rows[0].t).toBe('events');
});

test('на пустой базе одновременный запуск применяет каждый файл один раз', async () => {
  await db.query('drop schema public cascade; create schema public');
  const runs = await Promise.all([migrate(db), migrate(db), migrate(db)]);
  expect(runs.flat()).toEqual(['001_init.sql', '002_opencode.sql']);
  const { rows } = await db.query('select name from schema_migrations');
  expect(rows).toEqual([{ name: '001_init.sql' }, { name: '002_opencode.sql' }]);
});

describe('схема', () => {
  test('все таблицы на месте', async () => {
    const { rows } = await db.query(
      `select tablename from pg_tables where schemaname = 'public' order by tablename`,
    );
    expect(rows.map((r) => r.tablename)).toEqual([
      'agent_tokens', 'deleted_users', 'deleted_visitors', 'event_defs', 'event_ids', 'events', 'events_default',
      'ingest_issues', 'projects', 'releases', 'report_versions', 'reports', 'saved_queries',
      'schema_migrations', 'visitor_users', 'visitors', 'web_sessions',
    ]);
  });

  test('events разбита по ts и принимает событие без своей секции', async () => {
    const { rows: key } = await db.query(`select pg_get_partkeydef('events'::regclass) as k`);
    expect(key[0].k).toBe('RANGE (ts)');
    await db.query(
      `insert into events (project_id, id, name, ts)
       values (gen_random_uuid(), gen_random_uuid(), 'page_view', '2001-01-01')`,
    );
    const { rows } = await db.query('select count(*)::int as n, min(props::text) as p from events_default');
    expect(rows[0]).toEqual({ n: 1, p: '{}' });
  });

  test('связи ищутся по аккаунту через индекс', async () => {
    const { rows } = await db.query(`select indexdef from pg_indexes where tablename = 'visitor_users'`);
    const columns = rows.map((r) => /\((.*)\)/.exec(r.indexdef)?.[1]).sort();
    expect(columns).toEqual(['project_id, user_id', 'project_id, visitor_id']);
  });

  test('имя события по умолчанию не серверное', async () => {
    const { rows } = await db.query(
      `select data_type, is_nullable, column_default from information_schema.columns
       where table_name = 'event_defs' and column_name = 'from_server'`,
    );
    expect(rows).toEqual([{ data_type: 'boolean', is_nullable: 'NO', column_default: 'false' }]);
  });

  test('индексы events', async () => {
    const { rows } = await db.query(`select indexdef from pg_indexes where tablename = 'events'`);
    const columns = rows.map((r) => /\((.*)\)/.exec(r.indexdef)?.[1]).sort();
    expect(columns).toEqual([
      'project_id, name, ts', 'project_id, user_id, ts', 'project_id, visitor_id, ts',
    ]);
  });
});

test('tx откатывает изменения при ошибке и пробрасывает её', async () => {
  const boom = tx(db, async (c) => {
    await c.query(`insert into web_sessions (token_hash, expires_at) values ('a', now())`);
    throw new Error('boom');
  });
  await expect(boom).rejects.toThrow('boom');
  expect((await db.query('select 1 from web_sessions')).rowCount).toBe(0);
});

test('tx фиксирует изменения и возвращает результат', async () => {
  const result = await tx(db, async (c) => {
    await c.query(`insert into web_sessions (token_hash, expires_at) values ('b', now())`);
    return 42;
  });
  expect(result).toBe(42);
  expect((await db.query('select 1 from web_sessions')).rowCount).toBe(1);
});

test('обрыв соединения внутри tx отклоняет её, а пул продолжает работать', async () => {
  const lost = tx(db, async (c) => {
    const { rows } = await c.query('select pg_backend_pid() as pid');
    // не events.once: он сам подписывается на error и скрыл бы падение
    const closed = new Promise<void>((resolve) => c.once('end', () => resolve()));
    await db.query('select pg_terminate_backend($1)', [rows[0].pid]);
    await closed; // обрыв приходит, пока ни один запрос не выполняется
    await c.query('select 1');
  });
  await expect(lost).rejects.toThrow();
  expect((await db.query('select 1 as n')).rows).toEqual([{ n: 1 }]);
});
