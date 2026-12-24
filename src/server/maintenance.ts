import { existsSync } from 'node:fs';
import { mkdir, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import type { Db } from './db.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const BROWSER_IDS_DAYS = 30;
// события браузера старше 7 дней не принимаются и без отметки
const DELETED_VISITORS_DAYS = 30;
const KEEP_BACKUPS = 7;
const BACKUP = /^kumekai-\d{4}-\d{2}-\d{2}\.duckdb$/;

/** Копия базы за сегодня, если её ещё нет. Остаются последние KEEP_BACKUPS. */
async function backUp(db: Db, directory: string, now: Date): Promise<void> {
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, `kumekai-${now.toISOString().slice(0, 10)}.duckdb`);
  if (!existsSync(file)) {
    const temporary = path.join(directory, 'unfinished.tmp');
    // остаток прерванной копии
    await rm(temporary, { force: true });
    await rm(`${temporary}.wal`, { force: true });
    await db.backup(temporary);
    await rename(temporary, file);
  }
  const old = (await readdir(directory)).filter((name) => BACKUP.test(name)).sort().slice(0, -KEEP_BACKUPS);
  for (const name of old) await rm(path.join(directory, name));
}

/** Чистка старых ID браузера и отметок удаления, затем копия базы, если задана папка. */
export async function runMaintenance(db: Db, now: Date, backups?: string): Promise<void> {
  const daysAgo = (days: number) => new Date(now.getTime() - days * DAY_MS);
  // ID серверных событий остаются: досылку можно запускать когда угодно
  await db.query('delete from event_ids where not from_server and seen_at < $1', [daysAgo(BROWSER_IDS_DAYS)]);
  await db.query('delete from deleted_visitors where marked_at < $1', [daysAgo(DELETED_VISITORS_DAYS)]);
  if (backups) await backUp(db, backups, now);
}

/** Повторяет обслуживание раз в сутки. Первый запуск делает вызывающий. Возвращает остановку. */
export function startMaintenance(db: Db, backups?: string): () => void {
  const timer = setInterval(() => {
    runMaintenance(db, new Date(), backups).catch((error: unknown) => {
      console.error(`Обслуживание базы не прошло: ${error instanceof Error ? error.message : error}`);
    });
  }, DAY_MS);
  timer.unref();
  return () => clearInterval(timer);
}
