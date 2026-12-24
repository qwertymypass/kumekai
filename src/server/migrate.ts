import { readdir, readFile } from 'node:fs/promises';
import type { Db } from './db.js';

// путь одинаков из src/server и из dist/server
const directory = new URL('../../migrations/', import.meta.url);

/** Применяет новые файлы из migrations по порядку имён одной транзакцией и возвращает их имена. */
export async function migrate(db: Db): Promise<string[]> {
  const files = (await readdir(directory)).filter((file) => file.endsWith('.sql')).sort();
  return db.write(async (client) => {
    await client.query(`
      create table if not exists schema_migrations (
        name text primary key,
        applied_at timestamptz not null default now()
      )`);
    const { rows } = await client.query<{ name: string }>('select name from schema_migrations');
    const done = new Set(rows.map((row) => row.name));
    const applied = files.filter((name) => !done.has(name));
    for (const name of applied) {
      await db.script(client, await readFile(new URL(name, directory), 'utf8'));
      await client.query('insert into schema_migrations (name) values ($1)', [name]);
    }
    return applied;
  });
}
