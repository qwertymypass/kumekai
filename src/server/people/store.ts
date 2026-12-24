import { createHash } from 'node:crypto';
import type pg from 'pg';
import { tx, type Db } from '../db.js';
import { cleanText } from '../ingest/sanitize.js';

// пространство advisory-блокировок людей, второй ключ это хеш отпечатка
const USERS_LOCK = 4_400_005;

/** От удалённого человека остаётся только этот отпечаток. */
const userHash = (projectId: string, userId: string) =>
  createHash('sha256').update(`${projectId}:${userId}`).digest('hex');

/**
 * Не даёт удалить этих людей до конца транзакции и говорит, кто уже удалён.
 * Приём вызывает это раньше всех своих блокировок: тогда ждущий здесь не держит ничего,
 * что нужно удалению.
 */
export async function lockUsers(
  client: pg.PoolClient,
  projectId: string,
  userIds: string[],
): Promise<Set<string>> {
  if (userIds.length === 0) return new Set();
  const byHash = new Map(userIds.map((userId) => [userHash(projectId, userId), userId]));
  // общая блокировка: пачки одного человека друг друга не ждут. Порядок по ключу обязателен,
  // иначе две пачки и два удаления в очереди замкнулись бы в круг
  await client.query(
    `select pg_advisory_xact_lock_shared($1, key)
     from (select distinct hashtext(h) as key from unnest($2::text[]) as h order by key) as keys`,
    [USERS_LOCK, [...byHash.keys()]],
  );
  // отдельным запросом: его снимок берётся уже после ожидания удаления
  const { rows } = await client.query<{ user_hash: string }>(
    'select user_hash from deleted_users where project_id = $1 and user_hash = any($2)',
    [projectId, [...byHash.keys()]],
  );
  return new Set(rows.map((row) => byHash.get(row.user_hash)!));
}

/** Связывает посетителя с аккаунтом. Первая связь остаётся навсегда. */
export async function linkVisitor(
  client: pg.PoolClient,
  projectId: string,
  visitorId: string,
  userId: string,
): Promise<void> {
  await client.query(
    `insert into visitor_users (project_id, visitor_id, user_id) values ($1, $2, $3)
     on conflict do nothing`,
    [projectId, visitorId, userId],
  );
}

/**
 * Стирает человека: его события, безымянные визиты связанных посетителей, их ID, связи
 * и посетителей без событий. Возвращает число стёртых событий.
 */
export async function deleteUser(
  db: Db,
  projectId: string,
  rawUserId: string,
): Promise<{ events: number }> {
  // в том же виде, в каком приём записал номер
  const userId = cleanText(rawUserId, Infinity);
  const hash = userHash(projectId, userId);
  return tx(db, async (client) => {
    // ждёт пачки этого человека, которые уже пишутся, и задерживает новые
    await client.query('select pg_advisory_xact_lock($1, hashtext($2))', [USERS_LOCK, hash]);
    await client.query(
      'insert into deleted_users (project_id, user_hash) values ($1, $2) on conflict do nothing',
      [projectId, hash],
    );

    const { rows: linked } = await client.query<{ visitor_id: string }>(
      'select visitor_id from visitor_users where project_id = $1 and user_id = $2',
      [projectId, userId],
    );
    const { rows: seen } = await client.query<{ visitor_id: string }>(
      `select distinct visitor_id from events
       where project_id = $1 and user_id = $2 and visitor_id is not null`,
      [projectId, userId],
    );
    const linkedIds = linked.map((row) => row.visitor_id);
    const visitorIds = [...new Set([...linkedIds, ...seen.map((row) => row.visitor_id)])];
    // безымянная пачка посетителя блокировку человека не берёт, поэтому ещё строки посетителей:
    // записанное раньше будет видно следующим запросам, а пришедшее позже заведёт посетителя заново
    await client.query(
      `select 1 from visitors where project_id = $1 and visitor_id = any($2::uuid[])
       order by visitor_id for update`,
      [projectId, visitorIds],
    );

    // delete по родительской таблице проходит по всем секциям, включая events_default
    const { rows } = await client.query<{ n: number }>(
      `with gone as (
         delete from events where project_id = $1
           and (user_id = $2 or (user_id is null and visitor_id = any($3::uuid[])))
         returning id
       ), forgotten as (
         delete from event_ids where project_id = $1 and id in (select id from gone)
       )
       select count(*)::int as n from gone`,
      [projectId, userId, linkedIds],
    );
    await client.query('delete from visitor_users where project_id = $1 and user_id = $2', [
      projectId,
      userId,
    ]);
    await client.query(
      `delete from visitors v where project_id = $1 and visitor_id = any($2::uuid[])
         and not exists (select 1 from events e
                         where e.project_id = v.project_id and e.visitor_id = v.visitor_id)`,
      [projectId, visitorIds],
    );
    return { events: rows[0]!.n };
  });
}

/**
 * SQL-выражение человека для события с алиасом alias. Запрос должен присоединить связи под
 * алиасом vu:
 * `left join visitor_users vu on vu.project_id = e.project_id and vu.visitor_id = e.visitor_id`.
 * alias подставляется в текст запроса, поэтому только из кода, не из входных данных.
 */
export function personSql(alias = 'e'): string {
  return `coalesce('u:' || ${alias}.user_id, 'u:' || vu.user_id, 'v:' || ${alias}.visitor_id::text)`;
}
