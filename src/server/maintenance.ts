import type pg from 'pg';
import { tx, type Db } from './db.js';

// произвольное постоянное число, общее для всех экземпляров сервиса
const LOCK_KEY = 4_400_002;
const DAY_MS = 24 * 60 * 60 * 1000;
const MONTHS_AHEAD = 3;
const BROWSER_IDS_DAYS = 30;
// события браузера старше 7 дней не принимаются и без отметки
const DELETED_VISITORS_DAYS = 30;

function months(now: Date) {
  return Array.from({ length: MONTHS_AHEAD + 1 }, (_, i) => {
    const start = (shift: number) =>
      new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + shift, 1)).toISOString();
    const from = start(i);
    return { name: `events_${from.slice(0, 7).replace('-', '_')}`, from, to: start(i + 1) };
  });
}

async function createPartitions(client: pg.PoolClient, now: Date): Promise<void> {
  await client.query('select pg_advisory_xact_lock($1)', [LOCK_KEY]);
  const wanted = months(now);
  const { rows } = await client.query<{ name: string }>(
    'select name from unnest($1::text[]) as name where to_regclass(name) is null',
    [wanted.map((month) => month.name)],
  );
  if (rows.length === 0) return;
  const missing = new Set(rows.map((row) => row.name));

  // запись событий ждёт конца переноса: иначе новая строка этого месяца успела бы
  // попасть в events_default и помешала бы присоединить секцию
  await client.query('lock table events in access exclusive mode');
  for (const { name, from, to } of wanted.filter((month) => missing.has(month.name))) {
    // PostgreSQL не создаст секцию, пока её строки лежат в events_default,
    // поэтому таблица сначала наполняется отдельно и присоединяется после
    await client.query(`create table ${name} (like events including defaults including constraints)`);
    await client.query(
      `with moved as (delete from events_default where ts >= $1 and ts < $2 returning *)
       insert into ${name} select * from moved`,
      [from, to],
    );
    await client.query(
      `alter table events attach partition ${name} for values from ('${from}') to ('${to}')`,
    );
  }
}

/** Секции на текущий месяц и три вперёд, чистка старых ID браузера и отметок удаления. */
export async function runMaintenance(db: Db, now: Date): Promise<void> {
  await tx(db, (client) => createPartitions(client, now));
  // ID серверных событий остаются: досылку можно запускать когда угодно
  const daysAgo = (days: number) => new Date(now.getTime() - days * DAY_MS);
  // строки блокируются в порядке ключа, как у приёма и удаления: в порядке их расположения
  // в таблице чистка и встречная пачка ждали бы друг друга по кругу
  await db.query(
    `with old as (
       select project_id, id from event_ids where not from_server and seen_at < $1
       order by project_id, id for update
     )
     delete from event_ids t using old where t.project_id = old.project_id and t.id = old.id`,
    [daysAgo(BROWSER_IDS_DAYS)],
  );
  await db.query(
    `with old as (
       select project_id, visitor_hash from deleted_visitors where marked_at < $1
       order by project_id, visitor_hash for update
     )
     delete from deleted_visitors t using old
     where t.project_id = old.project_id and t.visitor_hash = old.visitor_hash`,
    [daysAgo(DELETED_VISITORS_DAYS)],
  );
}

/** Повторяет обслуживание раз в сутки. Первый запуск делает вызывающий. Возвращает остановку. */
export function startMaintenance(db: Db): () => void {
  const timer = setInterval(() => {
    runMaintenance(db, new Date()).catch((error: unknown) => {
      console.error(`Обслуживание базы не прошло: ${error instanceof Error ? error.message : error}`);
    });
  }, DAY_MS);
  timer.unref();
  return () => clearInterval(timer);
}
