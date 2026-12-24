import { createHash } from 'node:crypto';
import { tx, type Client, type Db } from '../db.js';
import { cleanText } from '../ingest/sanitize.js';

/** От удалённых людей и их посетителей остаются только такие отпечатки. */
const fingerprint = (projectId: string, id: string) =>
  createHash('sha256').update(`${projectId}:${id}`).digest('hex');

const fingerprints = (projectId: string, ids: Iterable<string>) =>
  new Map([...new Set(ids)].map((id) => [fingerprint(projectId, id), id]));

/** Отметки посетителей удалённых людей. Повторная отметка только отодвигает оба времени. */
async function markVisitors(
  client: Client,
  projectId: string,
  marks: { visitorId: string; deletedAt: Date }[],
  markedAt: Date,
): Promise<void> {
  if (marks.length === 0) return;
  await client.query(
    `insert into deleted_visitors (project_id, visitor_hash, deleted_at, marked_at)
     select $1, unnest($2::text[]), unnest($3::timestamptz[]), $4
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
 * Говорит, какие события пачки принадлежат удалённым людям. Это события с userId удалённого,
 * безымянные события его посетителей не новее удаления, а если связи ещё не было, то безымянные
 * события посетителя не позже того, где он назвался удалённым.
 */
export async function refuseDeleted<E extends Incoming>(
  client: Client,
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
  client: Client,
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
    const { rows: linked } = await client.query<{ visitor_id: string }>(
      'select visitor_id from visitor_users where project_id = $1 and user_id = $2',
      [projectId, userId],
    );
    const linkedIds = linked.map((row) => row.visitor_id);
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
    const { rows: erased } = await client.query<{ id: string; from_server: boolean }>(
      `delete from events where project_id = $1
         and (user_id = $2 or (user_id is null and visitor_id = any($3::uuid[])))
       returning id, from_server`,
      [projectId, userId, linkedIds],
    );
    // ID мог перейти от браузера к серверу: он защищает уже не стёртое событие и остаётся
    await client.query(
      `delete from event_ids where project_id = $1
         and (id, from_server) in (select unnest($2::uuid[]), unnest($3::boolean[]))`,
      [projectId, erased.map((e) => e.id), erased.map((e) => e.from_server)],
    );

    await client.query('delete from visitor_users where project_id = $1 and user_id = $2', [
      projectId,
      userId,
    ]);
    await client.query(
      `delete from visitors where project_id = $1 and visitor_id = any($2::uuid[])
         and not exists (select 1 from events e
                         where e.project_id = visitors.project_id and e.visitor_id = visitors.visitor_id)
         and not exists (select 1 from visitor_users u
                         where u.project_id = visitors.project_id and u.visitor_id = visitors.visitor_id)`,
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
