import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/server/app.js';
import { loadConfig } from '../src/server/config.js';
import { createDb, type Db } from '../src/server/db.js';
import { migrate } from '../src/server/migrate.js';

const adminUrl =
  process.env.TEST_DATABASE_URL ?? 'postgres://analytics:analytics@127.0.0.1:54329/analytics';

export const testEnv = {
  DATABASE_URL: adminUrl,
  PUBLIC_URL: 'http://localhost:4400',
  OWNER_PASSWORD: 'correct horse battery',
};

async function admin(sql: string): Promise<void> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

/** Отдельная база на каждый вызов: файлы тестов идут параллельно. */
export async function testDb(): Promise<{ db: Db; close(): Promise<void> }> {
  const name = `aa_test_${randomBytes(8).toString('hex')}`;
  await admin(`create database ${name}`);
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const db = createDb(url.toString());
  const close = async () => {
    // тест мог сам закрыть пул
    if (!db.ended) await db.end();
    await admin(`drop database ${name} with (force)`);
  };
  try {
    await migrate(db);
  } catch (error) {
    await close();
    throw error;
  }
  return { db, close };
}

export async function testApp(opts: { now?: Date } = {}) {
  const { db, close: closeDb } = await testDb();
  const { now } = opts;
  const app = await buildApp({
    db,
    config: loadConfig(testEnv),
    now: now && (() => now),
    logger: false,
  });
  const close = async () => {
    await app.close();
    await closeDb();
  };
  return { app, db, close };
}
