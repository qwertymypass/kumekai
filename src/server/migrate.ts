import { readdir, readFile } from 'node:fs/promises';
import type { Db } from './db.js';

// путь одинаков из src/server и из dist/server
const directory = new URL('../../migrations/', import.meta.url);

// произвольное постоянное число, общее для всех экземпляров сервиса
const LOCK_KEY = 4_400_001;

/** Применяет новые файлы из migrations по порядку имён и возвращает их имена. */
export async function migrate(db: Db): Promise<string[]> {
  const client = await db.connect();
  try {
    await client.query('select pg_advisory_lock($1)', [LOCK_KEY]);
    await client.query(`
      create table if not exists schema_migrations (
        name text primary key,
        applied_at timestamptz not null default now()
      )`);
    const { rows } = await client.query<{ name: string }>('select name from schema_migrations');
    const done = new Set(rows.map((row) => row.name));
    const files = (await readdir(directory)).filter((file) => file.endsWith('.sql')).sort();

    const applied: string[] = [];
    for (const name of files) {
      if (done.has(name)) continue;
      const sql = await readFile(new URL(name, directory), 'utf8');
      await client.query('begin');
      await client.query(sql);
      await client.query('insert into schema_migrations (name) values ($1)', [name]);
      await client.query('commit');
      applied.push(name);
    }
    return applied;
  } finally {
    // соединение закрывается, а не возвращается в пул: это снимает блокировку
    // и откатывает незавершённую транзакцию при любой ошибке
    client.release(true);
  }
}
