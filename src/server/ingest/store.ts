import type pg from 'pg';
import { lockUsers, linkVisitor } from '../people/store.js';
import type { Props } from './sanitize.js';
import { IDENTIFY } from './schema.js';
import type { Source } from './source.js';

const MAX_EVENT_NAMES = 500;
const MAX_ISSUE_ROWS = 1000;

// пространство advisory-блокировок для имён событий, второй ключ это проект
const NAMES_LOCK = 4_400_003;
const ISSUES_LOCK = 4_400_004;

export type StoredEvent = {
  id: string;
  name: string;
  ts: Date;
  receivedAt: Date;
  visitorId: string | null;
  sessionId: string | null;
  userId: string | null;
  path: string | null;
  device: string | null;
  browser: string | null;
  props: Props;
  /** Источник на случай, если посетитель появился впервые. Пишется в visitors. */
  firstSource?: Source;
};

/** Отказ или выброшенное свойство. Значений из событий здесь не бывает. */
export type Issue = { reason: string; eventName: string; propName: string };

export type NameRejection = 'server_only' | 'too_many_names';
export type StoreRejection = NameRejection | 'deleted_user';

/**
 * Занимает имена событий до конца транзакции и говорит, какие из них браузеру нельзя.
 * Строки имён заблокированы, поэтому сервер не заберёт имя, пока пишется пачка браузера,
 * а пачка браузера после серверной увидит from_server.
 */
async function claimNames(
  client: pg.PoolClient,
  projectId: string,
  names: string[],
  fromServer: boolean,
): Promise<Map<string, NameRejection>> {
  // Новые имена заводятся только под общей блокировкой проекта: так не превышается предел,
  // а две транзакции не ждут друг друга. Берётся она раньше блокировок строк
  const { rowCount } = await client.query(
    'select 1 from event_defs where project_id = $1 and name = any($2)',
    [projectId, names],
  );
  if (rowCount !== names.length) {
    await client.query('select pg_advisory_xact_lock($1, hashtext($2))', [NAMES_LOCK, projectId]);
  }

  if (fromServer) {
    // серверу отказа по именам не бывает; повторная отправка тоже закрепляет имя
    await client.query(
      `insert into event_defs (project_id, name, from_server)
       select $1, name, true from unnest($2::text[]) as n(name) order by name
       on conflict (project_id, name) do update set from_server = true
       where not event_defs.from_server`,
      [projectId, names],
    );
    return new Map();
  }

  // порядок по имени: встречные пачки не заблокируют друг друга
  const { rows } = await client.query<{ name: string; from_server: boolean }>(
    `select name, from_server from event_defs where project_id = $1 and name = any($2)
     order by name for no key update`,
    [projectId, names],
  );
  const rejected = new Map<string, NameRejection>(
    rows.filter((row) => row.from_server).map((row) => [row.name, 'server_only']),
  );
  const known = new Set(rows.map((row) => row.name));
  const fresh = names.filter((name) => !known.has(name));
  if (fresh.length === 0) return rejected;

  const { rows: used } = await client.query<{ n: number }>(
    'select count(*)::int as n from event_defs where project_id = $1 and not from_server',
    [projectId],
  );
  const free = Math.max(MAX_EVENT_NAMES - used[0]!.n, 0);
  await client.query('insert into event_defs (project_id, name) select $1, unnest($2::text[])', [
    projectId,
    fresh.slice(0, free),
  ]);
  for (const name of fresh.slice(free)) rejected.set(name, 'too_many_names');
  return rejected;
}

/** Записывает ID и возвращает только те события, которых раньше не было. */
async function onlyNew(
  client: pg.PoolClient,
  projectId: string,
  events: StoredEvent[],
  fromServer: boolean,
): Promise<StoredEvent[]> {
  const byId = new Map<string, StoredEvent>();
  for (const event of events) if (!byId.has(event.id)) byId.set(event.id, event);
  // одинаковый порядок вставки: иначе встречные повторы зашли бы во взаимную блокировку
  const ids = [...byId.keys()].sort();
  // ID серверных событий предсказуемы, и браузер мог занять их заранее: сервер забирает своё
  const onConflict = fromServer
    ? `on conflict (project_id, id) do update set from_server = true, seen_at = excluded.seen_at
       where not event_ids.from_server`
    : 'on conflict do nothing';
  const { rows } = await client.query<{ id: string }>(
    `insert into event_ids (project_id, id, from_server, seen_at)
     select $1, unnest($2::uuid[]), $3, $4 ${onConflict} returning id`,
    [projectId, ids, fromServer, events[0]!.receivedAt],
  );
  const inserted = new Set(rows.map((row) => row.id));
  return [...byId.values()].filter((event) => inserted.has(event.id));
}

async function insertEvents(client: pg.PoolClient, projectId: string, events: StoredEvent[]) {
  const rows = events.map((e) => ({
    id: e.id,
    name: e.name,
    ts: e.ts,
    received_at: e.receivedAt,
    visitor_id: e.visitorId,
    session_id: e.sessionId,
    user_id: e.userId,
    path: e.path,
    device: e.device,
    browser: e.browser,
    props: e.props,
  }));
  await client.query(
    `insert into events (project_id, id, name, ts, received_at, visitor_id, session_id,
                         user_id, path, device, browser, props)
     select $1, r.* from jsonb_to_recordset($2::jsonb) as r(
       id uuid, name text, ts timestamptz, received_at timestamptz, visitor_id uuid,
       session_id uuid, user_id text, path text, device text, browser text, props jsonb)`,
    [projectId, JSON.stringify(rows)],
  );
}

async function upsertDefs(client: pg.PoolClient, projectId: string, events: StoredEvent[]) {
  await client.query(
    `insert into event_defs (project_id, name, first_seen, last_seen)
     select $1, name, min(ts), max(ts)
     from unnest($2::text[], $3::timestamptz[]) as e(name, ts)
     group by name order by name
     on conflict (project_id, name) do update set
       first_seen = least(event_defs.first_seen, excluded.first_seen),
       last_seen = greatest(event_defs.last_seen, excluded.last_seen)`,
    [projectId, events.map((e) => e.name), events.map((e) => e.ts)],
  );
}

/**
 * Заводит посетителей и занимает их строки до конца транзакции, по порядку ID.
 * Источник берётся из самого раннего события и больше не меняется;
 * identify той же пачки уступает событиям: перехода и меток в нём обычно нет.
 */
async function insertVisitors(client: pg.PoolClient, projectId: string, events: StoredEvent[]) {
  const rows = events
    .filter((e) => e.visitorId && e.firstSource)
    .map((e) => ({
      visitor_id: e.visitorId,
      identify: e.name === IDENTIFY,
      first_seen: e.ts,
      source: e.firstSource!.source,
      source_detail: e.firstSource!.detail,
    }));
  if (rows.length === 0) return;
  await client.query(
    `insert into visitors (project_id, visitor_id, first_seen, source, source_detail)
     select distinct on (visitor_id) $1, visitor_id, first_seen, source, source_detail
     from jsonb_to_recordset($2::jsonb)
       as r(visitor_id uuid, identify boolean, first_seen timestamptz, source text,
            source_detail jsonb)
     order by visitor_id, identify, first_seen
     -- ничего не меняет, но блокирует строку: удаление не сотрёт посетителя под пишущейся
     -- пачкой, а стёртый им заведётся заново
     on conflict (project_id, visitor_id) do update set source = excluded.source where false`,
    [projectId, JSON.stringify(rows)],
  );
}

/** Связи по первому в пачке userId каждого посетителя, в порядке ID посетителей. */
async function linkVisitors(client: pg.PoolClient, projectId: string, events: StoredEvent[]) {
  const first = new Map<string, string>();
  for (const { visitorId, userId } of events) {
    if (visitorId && userId && !first.has(visitorId)) first.set(visitorId, userId);
  }
  for (const [visitorId, userId] of [...first].sort(([a], [b]) => (a < b ? -1 : 1))) {
    await linkVisitor(client, projectId, visitorId, userId);
  }
}

/**
 * Записывает события одной транзакцией вызывающего. Повторы по ID не пишутся.
 * События удалённых людей и те, чьи имена браузеру нельзя, возвращаются в rejected.
 * identify не хранится, но считается принятым.
 */
export async function storeEvents(
  client: pg.PoolClient,
  project: { id: string },
  events: StoredEvent[],
  opts: { fromServer: boolean },
): Promise<{
  accepted: number;
  duplicates: number;
  rejected: { event: StoredEvent; reason: StoreRejection }[];
}> {
  if (events.length === 0) return { accepted: 0, duplicates: 0, rejected: [] };

  const userIds = [...new Set(events.flatMap((e) => (e.userId === null ? [] : [e.userId])))];
  const deleted = await lockUsers(client, project.id, userIds);
  const isDeleted = (e: StoredEvent) => e.userId !== null && deleted.has(e.userId);
  const rejected: { event: StoredEvent; reason: StoreRejection }[] = events
    .filter(isDeleted)
    .map((event) => ({ event, reason: 'deleted_user' }));
  const alive = events.filter((e) => !isDeleted(e));

  const tracked = alive.filter((e) => e.name !== IDENTIFY);
  const names = [...new Set(tracked.map((e) => e.name))];
  const refused = names.length
    ? await claimNames(client, project.id, names, opts.fromServer)
    : new Map<string, NameRejection>();
  for (const event of tracked) {
    const reason = refused.get(event.name);
    if (reason) rejected.push({ event, reason });
  }
  const allowed = tracked.filter((e) => !refused.has(e.name));

  const fresh = allowed.length
    ? await onlyNew(client, project.id, allowed, opts.fromServer)
    : [];
  if (fresh.length > 0) {
    await insertEvents(client, project.id, fresh);
    await upsertDefs(client, project.id, fresh);
  }

  const identifies = alive.filter((e) => e.name === IDENTIFY);
  // у сервера нет ни перехода, ни меток: его события не заводят ни посетителя, ни связь
  if (!opts.fromServer) {
    const written = new Set([...fresh, ...identifies]);
    // в порядке пачки: связь достаётся тому, кто вошёл первым
    const browser = alive.filter((e) => written.has(e));
    await insertVisitors(client, project.id, browser);
    await linkVisitors(client, project.id, browser);
  }
  return {
    accepted: fresh.length + identifies.length,
    duplicates: allowed.length - fresh.length,
    rejected,
  };
}

const issueKey = (i: Issue) => JSON.stringify([i.reason, i.eventName, i.propName]);

const issueColumns = (issues: Issue[]) => [
  issues.map((i) => i.reason),
  issues.map((i) => i.eventName),
  issues.map((i) => i.propName),
];

async function knownIssues(client: pg.PoolClient, projectId: string, issues: Issue[]) {
  const { rows } = await client.query<Issue>(
    `select reason, event_name as "eventName", prop_name as "propName" from ingest_issues
     where project_id = $1 and (reason, event_name, prop_name) in
       (select * from unnest($2::text[], $3::text[], $4::text[]))`,
    [projectId, ...issueColumns(issues)],
  );
  return new Set(rows.map(issueKey));
}

/**
 * Имена свойств и событий придумывает отправитель, поэтому строк на проект не больше предела.
 * Новые сочетания сверх него считаются в строке той же причины без имён.
 */
async function capIssues(
  client: pg.PoolClient,
  projectId: string,
  issues: Issue[],
): Promise<Issue[]> {
  const distinct = [...new Map(issues.map((i) => [issueKey(i), i])).values()];
  let known = await knownIssues(client, projectId, distinct);
  if (known.size === distinct.length) return issues;

  // без блокировки одновременные пачки вместе превысили бы предел
  await client.query('select pg_advisory_xact_lock($1, hashtext($2))', [ISSUES_LOCK, projectId]);
  known = await knownIssues(client, projectId, distinct);
  const { rows } = await client.query<{ n: number }>(
    'select count(*)::int as n from ingest_issues where project_id = $1',
    [projectId],
  );
  const free = Math.max(MAX_ISSUE_ROWS - rows[0]!.n, 0);
  const fresh = distinct.map(issueKey).filter((key) => !known.has(key));
  const over = new Set(fresh.slice(free));
  return issues.map((i) => (over.has(issueKey(i)) ? { ...i, eventName: '', propName: '' } : i));
}

export async function recordIssues(
  client: pg.PoolClient,
  projectId: string,
  issues: Issue[],
): Promise<void> {
  if (issues.length === 0) return;
  const capped = await capIssues(client, projectId, issues);
  await client.query(
    `insert into ingest_issues (project_id, reason, event_name, prop_name, count)
     select $1, reason, event_name, prop_name, count(*)
     from unnest($2::text[], $3::text[], $4::text[]) as i(reason, event_name, prop_name)
     group by reason, event_name, prop_name order by reason, event_name, prop_name
     on conflict (project_id, reason, event_name, prop_name) do update set
       count = ingest_issues.count + excluded.count, last_at = now()`,
    [projectId, ...issueColumns(capped)],
  );
}
