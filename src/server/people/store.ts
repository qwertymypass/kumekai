import { createHash } from 'node:crypto';
import type pg from 'pg';
import { tx, type Db } from '../db.js';
import { cleanText } from '../ingest/sanitize.js';

// пространства advisory-блокировок людей и посетителей, второй ключ это хеш отпечатка
const USERS_LOCK = 4_400_005;
const VISITORS_LOCK = 4_400_006;

/** От удалённых людей и их посетителей остаются только такие отпечатки. */
const fingerprint = (projectId: string, id: string) =>
  createHash('sha256').update(`${projectId}:${id}`).digest('hex');

const fingerprints = (projectId: string, ids: Iterable<string>) =>
  new Map([...new Set(ids)].map((id) => [fingerprint(projectId, id), id]));

/**
 * Блокировки до конца транзакции: приём берёт общие, удаление исключительные. Порядок по ключу
 * обязателен, иначе очередь из двух пачек и двух удалений замкнулась бы в круг.
 */
async function lock(
  client: pg.PoolClient,
  space: number,
  hashes: string[],
  mode: 'shared' | 'exclusive',
): Promise<void> {
  if (hashes.length === 0) return;
  const take = mode === 'shared' ? 'pg_advisory_xact_lock_shared' : 'pg_advisory_xact_lock';
  await client.query(
    `select ${take}($1, key)
     from (select distinct hashtext(h) as key from unnest($2::text[]) as h order by key) as keys`,
    [space, hashes],
  );
}

/** Отметки посетителей удалённых людей. Повторная отметка только отодвигает оба времени. */
async function markVisitors(
  client: pg.PoolClient,
  projectId: string,
  marks: { visitorId: string; deletedAt: Date }[],
  markedAt: Date,
): Promise<void> {
  if (marks.length === 0) return;
  await client.query(
    `insert into deleted_visitors (project_id, visitor_hash, deleted_at, marked_at)
     select $1, hash, at, $4 from unnest($2::text[], $3::timestamptz[]) as m(hash, at) order by hash
     on conflict (project_id, visitor_hash) do update
       set deleted_at = greatest(deleted_visitors.deleted_at, excluded.deleted_at),
           marked_at = greatest(deleted_visitors.marked_at, excluded.marked_at)`,
    [
      projectId,
      marks.map((mark) => fingerprint(projectId, mark.visitorId)),
      marks.map((mark) => mark.deletedAt),
      markedAt,
    ],
  );
}

type Incoming = {
  userId: string | null;
  visitorId: string | null;
  ts: Date;
  receivedAt: Date;
};

/**
 * Говорит, какие события пачки принадлежат удалённым людям, и не даёт удалить людей этой пачки
 * до конца транзакции. Это события с userId удалённого, безымянные события его посетителей не
 * новее удаления, а если связи ещё не было, то безымянные события посетителя не позже того, где
 * он назвался удалённым.
 *
 * Приём вызывает это раньше всех своих блокировок: тогда ждущий здесь не держит ничего,
 * что нужно удалению.
 */
export async function refuseDeleted<E extends Incoming>(
  client: pg.PoolClient,
  projectId: string,
  events: E[],
  opts: { fromServer: boolean },
): Promise<Set<E>> {
  const users = fingerprints(
    projectId,
    events.flatMap((e) => (e.userId === null ? [] : [e.userId])),
  );
  // у событий сервера всегда есть userId, посетители ему не нужны
  const visitors = fingerprints(
    projectId,
    opts.fromServer ? [] : events.flatMap((e) => (e.visitorId === null ? [] : [e.visitorId])),
  );
  await lock(client, USERS_LOCK, [...users.keys()], 'shared');
  await lock(client, VISITORS_LOCK, [...visitors.keys()], 'shared');

  // читается отдельными запросами: их снимок берётся уже после ожидания удаления
  const { rows: goneRows } = await client.query<{ user_hash: string }>(
    'select user_hash from deleted_users where project_id = $1 and user_hash = any($2)',
    [projectId, [...users.keys()]],
  );
  const gone = new Set(goneRows.map((row) => users.get(row.user_hash)!));
  const { rows: erasedRows } = await client.query<{ visitor_hash: string; deleted_at: Date }>(
    `select visitor_hash, deleted_at from deleted_visitors
     where project_id = $1 and visitor_hash = any($2)`,
    [projectId, [...visitors.keys()]],
  );
  const erased = new Map(
    erasedRows.map((row) => [visitors.get(row.visitor_hash)!, row.deleted_at]),
  );

  const refused = new Set(
    events.filter((e) => {
      if (e.userId !== null) return gone.has(e.userId);
      const until = e.visitorId === null ? undefined : erased.get(e.visitorId);
      return until !== undefined && e.ts <= until;
    }),
  );
  if (opts.fromServer || gone.size === 0) return refused;

  // первый userId каждого посетителя в порядке пачки: по нему же заводится связь
  const first = new Map<string, E>();
  for (const event of events) {
    const { visitorId, userId } = event;
    if (visitorId !== null && userId !== null && !first.has(visitorId)) first.set(visitorId, event);
  }
  const suspects = [...first].filter(([, event]) => gone.has(event.userId!));
  if (suspects.length === 0) return refused;
  const { rows: linked } = await client.query<{ visitor_id: string }>(
    'select visitor_id from visitor_users where project_id = $1 and visitor_id = any($2::uuid[])',
    [projectId, suspects.map(([visitorId]) => visitorId)],
  );
  // безымянные визиты связанного посетителя принадлежат тому, с кем он связан
  const taken = new Set(linked.map((row) => row.visitor_id));
  const unlinked = suspects.filter(([visitorId]) => !taken.has(visitorId));
  for (const [visitorId, named] of unlinked) {
    for (const event of events) {
      if (event.userId === null && event.visitorId === visitorId && event.ts <= named.ts) {
        refused.add(event);
      }
    }
  }
  // отметка, чтобы повтор пачки не отдал эти визиты тому, кто связался с посетителем после
  if (unlinked.length > 0) {
    await markVisitors(
      client,
      projectId,
      unlinked.map(([visitorId, named]) => ({ visitorId, deletedAt: named.ts })),
      events[0]!.receivedAt,
    );
  }
  return refused;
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
 * и посетителей без событий и связей. Возвращает число стёртых событий.
 */
export async function deleteUser(
  db: Db,
  projectId: string,
  rawUserId: string,
  now = new Date(),
): Promise<{ events: number }> {
  // в том же виде, в каком приём записал номер
  const userId = cleanText(rawUserId, Infinity);
  const hash = fingerprint(projectId, userId);
  return tx(db, async (client) => {
    // ждёт пачки этого человека, которые уже пишутся, и задерживает новые
    await lock(client, USERS_LOCK, [hash], 'exclusive');
    // новых связей с ним теперь не появится, поэтому список посетителей окончательный
    const { rows: linked } = await client.query<{ visitor_id: string }>(
      'select visitor_id from visitor_users where project_id = $1 and user_id = $2',
      [projectId, userId],
    );
    const linkedIds = linked.map((row) => row.visitor_id);
    // то же для безымянных пачек этих посетителей: у них userId нет
    await lock(client, VISITORS_LOCK, [...fingerprints(projectId, linkedIds).keys()], 'exclusive');

    await client.query(
      `insert into deleted_users (project_id, user_hash, deleted_at) values ($1, $2, $3)
       on conflict do nothing`,
      [projectId, hash, now],
    );
    await markVisitors(
      client,
      projectId,
      linkedIds.map((visitorId) => ({ visitorId, deletedAt: now })),
      now,
    );

    const { rows: seen } = await client.query<{ visitor_id: string }>(
      `select distinct visitor_id from events
       where project_id = $1 and user_id = $2 and visitor_id is not null`,
      [projectId, userId],
    );
    const visitorIds = [...new Set([...linkedIds, ...seen.map((row) => row.visitor_id)])];
    // посетители из seen могут быть не связаны с ним, их безымянные пачки держат только строки:
    // записанное раньше будет видно следующим запросам, а пришедшее позже заведёт посетителя заново
    await client.query(
      `select 1 from visitors where project_id = $1 and visitor_id = any($2::uuid[])
       order by visitor_id for update`,
      [projectId, visitorIds],
    );

    // delete по родительской таблице проходит по всем секциям, включая events_default
    const { rows: erased } = await client.query<{ id: string; from_server: boolean }>(
      `delete from events where project_id = $1
         and (user_id = $2 or (user_id is null and visitor_id = any($3::uuid[])))
       returning id, from_server`,
      [projectId, userId, linkedIds],
    );
    // ID мог перейти от браузера к серверу: он защищает уже не стёртое событие и остаётся
    const ownIds = `project_id = $1
      and (id, from_server) in (select * from unnest($2::uuid[], $3::boolean[]))`;
    const ids = [projectId, erased.map((e) => e.id), erased.map((e) => e.from_server)];
    // блокировки в порядке ID, как при вставке у приёма
    await client.query(`select 1 from event_ids where ${ownIds} order by id for update`, ids);
    await client.query(`delete from event_ids where ${ownIds}`, ids);

    await client.query('delete from visitor_users where project_id = $1 and user_id = $2', [
      projectId,
      userId,
    ]);
    await client.query(
      `delete from visitors v where project_id = $1 and visitor_id = any($2::uuid[])
         and not exists (select 1 from events e
                         where e.project_id = v.project_id and e.visitor_id = v.visitor_id)
         and not exists (select 1 from visitor_users u
                         where u.project_id = v.project_id and u.visitor_id = v.visitor_id)`,
      [projectId, visitorIds],
    );
    return { events: erased.length };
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
