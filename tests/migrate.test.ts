import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createDb, tx, type Db } from '../src/server/db.js';
import { runMaintenance } from '../src/server/maintenance.js';
import { migrate } from '../src/server/migrate.js';
import { testDb } from './helpers.js';

let db: Db;
let close: () => Promise<void>;
beforeAll(async () => ({ db, close } = await testDb()));
afterAll(() => close?.());

test('одновременный запуск применяет каждый файл один раз', async () => {
  const empty = await createDb(':memory:');
  const runs = await Promise.all([migrate(empty), migrate(empty), migrate(empty)]);
  expect(runs.flat()).toEqual(['001_init.sql']);
  expect((await empty.query('select name from schema_migrations')).rows).toEqual([{ name: '001_init.sql' }]);
  await empty.end();
});

test('все таблицы на месте', async () => {
  const { rows } = await db.query('select table_name as name from duckdb_tables() order by 1');
  expect(rows.map((r) => r.name)).toEqual([
    'agent_tokens', 'deleted_users', 'deleted_visitors', 'event_defs', 'event_ids', 'events',
    'ingest_issues', 'projects', 'releases', 'report_versions', 'reports', 'saved_queries',
    'schema_migrations', 'visitor_users', 'visitors', 'web_sessions',
  ]);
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

test('параметры и ответы сохраняют тип', async () => {
  const at = new Date('2026-12-24T10:00:00.123Z');
  const { rows } = await db.query(
    `select $1::text as t, $2::int as i, $3::double as d, $4::boolean as b, $5::timestamptz as at, $6::text[] as l,
            $7::json as j, $8::int as n, count(*) as c, gen_random_uuid() as u, $9::text[] as e, $10::bigint as big`,
    ['текст', 5, 1.5, true, at, ['а', null], '{"k":[1]}', null, [], 2 ** 40],
  );
  expect(rows).toEqual([{
    t: 'текст', i: 5, d: 1.5, b: true, at, l: ['а', null], j: { k: [1] }, n: null, c: 1,
    u: expect.stringMatching(/^[0-9a-f-]{36}$/), e: [], big: 2 ** 40,
  }]);
});

test('расчёт видит снимок и не ждёт запись, а записи идут по очереди', async () => {
  const count = 'select count(*) as n from web_sessions';
  const before = (await db.query(count)).rows[0]!.n;
  const add = (hash: string) => (c: { query: Db['query'] }) =>
    c.query('insert into web_sessions (token_hash, expires_at) values ($1, now())', [hash]);
  await db.read(async (snapshot) => {
    expect((await snapshot.query(count)).rows[0]!.n).toBe(before);
    await Promise.all(Array.from({ length: 20 }, (_, i) => db.write(add(`many-${i}`))));
    expect((await snapshot.query(count)).rows[0]!.n).toBe(before);
  });
  expect((await db.query(count)).rows[0]!.n).toBe(before + 20);
});

describe('файл', () => {
  let folder: string;
  beforeAll(async () => (folder = await mkdtemp(join(tmpdir(), 'aa-db-'))));
  afterAll(() => rm(folder, { recursive: true }));

  test('данные переживают перезапуск, копия открывается, лишние копии уходят', async () => {
    const file = join(folder, 'new', 'data.duckdb');
    const backups = join(folder, 'back\'ups');
    let live = await createDb(file);
    await migrate(live);
    await live.query(`insert into web_sessions (token_hash, expires_at) values ('жив', now())`);
    await live.end();
    live = await createDb(file);
    expect(await migrate(live)).toEqual([]);
    for (let day = 1; day <= 9; day++) await runMaintenance(live, new Date(Date.UTC(2026, 11, day)), backups);
    // второй раз за день копия не делается
    await runMaintenance(live, new Date(Date.UTC(2026, 11, 9)), backups);
    await live.end();

    const names = await readdir(backups);
    expect(names.sort()).toEqual([3, 4, 5, 6, 7, 8, 9].map((day) => `kumekai-2026-12-0${day}.duckdb`));
    const copy = await createDb(join(backups, names[0]!));
    expect(await migrate(copy)).toEqual([]);
    const { rows } = await copy.query('select token_hash from web_sessions');
    expect(rows).toEqual([{ token_hash: 'жив' }]);
    // ключи скопированы вместе с данными
    await expect(copy.query(`insert into web_sessions (token_hash, expires_at) values ('жив', now())`)).rejects.toThrow(/duplicate/i);
    await copy.end();
    expect(existsSync(join(backups, 'unfinished.tmp'))).toBe(false);
  });
});
