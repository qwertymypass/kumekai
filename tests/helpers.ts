import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { buildApp } from '../src/server/app.js';
import { createProject, type Project } from '../src/server/catalog/projects.js';
import { loadConfig } from '../src/server/config.js';
import { createDb, tx, type Db } from '../src/server/db.js';
import type { IncomingEvent } from '../src/server/ingest/schema.js';
import { storeEvents, type StoredEvent } from '../src/server/ingest/store.js';
import { migrate } from '../src/server/migrate.js';
import { linkVisitor, personSql } from '../src/server/people/store.js';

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

/** Часы тестов приёма. */
export const now = Date.parse('2026-12-24T12:00:00Z');
export const yearAgo = Date.parse('2025-12-24T12:00:00Z');
export const siteOrigin = 'https://krugozor.tech';
export const browserAgent =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36';

type Ingest = { app: FastifyInstance; db: Db; project: Project; secretKey: string };
let current: Ingest | undefined;

function ingest(): Ingest {
  if (!current) throw new Error('Сначала вызовите testIngest');
  return current;
}

/** Приложение с одним проектом. Помощники ниже работают с последним созданным. */
export async function testIngest() {
  const { app, db, close } = await testApp({ now: new Date(now) });
  const { project, secretKey } = await createProject(db, {
    name: 'Кругозор',
    slug: 'krugozor',
    origins: [siteOrigin],
  });
  current = { app, db, project, secretKey };
  return { ...current, close };
}

// один посетитель на файл тестов, чтобы события складывались в одну историю
const visitorId = randomUUID();
const sessionId = randomUUID();

export function track(
  name: string,
  props: Record<string, unknown> = {},
  overrides: Partial<IncomingEvent> = {},
): IncomingEvent {
  return {
    id: randomUUID(),
    name,
    ts: now,
    visitorId,
    sessionId,
    props: props as IncomingEvent['props'],
    ...overrides,
  };
}

export const pageView = (overrides: Partial<IncomingEvent> = {}) =>
  track('page_view', {}, { path: '/today', ...overrides });

type SendOptions = {
  sentAt?: number;
  /** null убирает заголовок */
  origin?: string | null;
  userAgent?: string;
  key?: string | null;
  contentType?: string;
  authorization?: string;
  ip?: string;
};

export function send(events: unknown[], opts: SendOptions = {}) {
  const { app, project } = ingest();
  const {
    sentAt = now,
    origin = siteOrigin,
    userAgent = browserAgent,
    key = project.publicKey,
    contentType = 'application/json',
    authorization,
    ip,
  } = opts;
  return app.inject({
    method: 'POST',
    url: '/api/events',
    headers: {
      'content-type': contentType,
      'user-agent': userAgent,
      ...(origin === null ? {} : { origin }),
      ...(authorization === undefined ? {} : { authorization }),
    },
    ...(ip === undefined ? {} : { remoteAddress: ip }),
    payload: JSON.stringify({ ...(key === null ? {} : { key }), sentAt, events }),
  });
}

/** Пачка от сервера сайта: секретный ключ, без Origin и без key. */
export const sendServer = (events: unknown[], opts: SendOptions = {}) =>
  send(events, {
    origin: null,
    key: null,
    userAgent: 'node',
    authorization: `Bearer ${ingest().secretKey}`,
    ...opts,
  });

export async function countEvents(): Promise<number> {
  const { rows } = await ingest().db.query('select count(*)::int as n from events');
  return rows[0].n;
}

/** Последнее записанное событие. */
export async function lastEvent() {
  const { rows } = await ingest().db.query('select * from events order by received_at desc, ctid desc limit 1');
  return rows[0];
}

export async function issues(): Promise<
  { reason: string; event_name: string; prop_name: string; count: number }[]
> {
  const { rows } = await ingest().db.query(
    `select reason, event_name, prop_name, count::int as count from ingest_issues
     order by reason, event_name, prop_name`,
  );
  return rows;
}

/** Текст всех строк всех таблиц: чтобы убедиться, что секрета в базе нет нигде. */
export async function dumpDb(db: Db = ingest().db): Promise<string> {
  const { rows: tables } = await db.query<{ tablename: string }>(
    `select tablename from pg_tables where schemaname = 'public' order by tablename`,
  );
  const lines: string[] = [];
  for (const { tablename } of tables) {
    const { rows } = await db.query<{ line: string }>(`select t::text as line from "${tablename}" t`);
    lines.push(...rows.map((row) => `${tablename} ${row.line}`));
  }
  return lines.join('\n');
}

export const identify = (visitorId: string, userId: string) =>
  track('identify', {}, { visitorId, userId });

/** Удаление человека. По умолчанию с секретным ключом проекта, null убирает заголовок. */
export function del(userId: string, opts: { key?: string | null; ip?: string } = {}) {
  const { app, secretKey } = ingest();
  const { key = secretKey, ip } = opts;
  return app.inject({
    method: 'DELETE',
    url: `/api/users/${encodeURIComponent(userId)}`,
    headers: key === null ? {} : { authorization: `Bearer ${key}` },
    ...(ip === undefined ? {} : { remoteAddress: ip }),
  });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Постоянный посетитель человека из seed: одно и то же имя даёт один и тот же UUID. */
export function visitorOf(person: string): string {
  const hex = createHash('sha256').update(person).digest('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join('-');
}

/** Связывает посетителя с аккаунтом напрямую, без приёма событий. Принимает UUID или имя из seed. */
export function link(visitor: string, userId: string): Promise<void> {
  const { db, project } = ingest();
  const visitorId = UUID.test(visitor) ? visitor : visitorOf(visitor);
  return tx(db, (client) => linkVisitor(client, project.id, visitorId, userId));
}

export type SeedRow = [
  person: string,
  name: string,
  /** 'ММ-ДД ЧЧ:ММ' по Москве, год 2026 */
  at: string,
  opts?: {
    props?: Record<string, string | number | boolean>;
    path?: string;
    source?: string;
    user?: string;
    device?: string;
    browser?: string;
  },
];

/**
 * Пишет события тем же путём, что приём. С user событие серверное: с user_id и без посетителя.
 * Без user это событие браузера от посетителя человека.
 */
export async function seed(rows: SeedRow[]): Promise<void> {
  const { db, project } = ingest();
  const events = rows.map(([person, name, at, opts = {}]) => {
    const ts = new Date(`2026-${at.replace(' ', 'T')}:00+03:00`);
    const event: StoredEvent = {
      id: randomUUID(),
      name,
      ts,
      receivedAt: ts,
      visitorId: opts.user ? null : visitorOf(person),
      sessionId: null,
      userId: opts.user ?? null,
      path: opts.path ?? null,
      device: opts.user ? null : (opts.device ?? 'desktop'),
      browser: opts.user ? null : (opts.browser ?? 'chrome'),
      props: opts.props ?? {},
      ...(!opts.user && { firstSource: { source: opts.source ?? 'Прямые заходы', detail: {} } }),
    };
    return event;
  });
  for (const fromServer of [false, true]) {
    const batch = events.filter((e) => (e.userId !== null) === fromServer);
    if (batch.length === 0) continue;
    const { rejected } = await tx(db, (client) => storeEvents(client, project, batch, { fromServer }));
    if (rejected.length > 0) throw new Error(`seed: событие отклонено (${rejected[0]!.reason})`);
  }
}

const PEOPLE = `select ${personSql()} as person from events e
  left join visitor_users vu on vu.project_id = e.project_id and vu.visitor_id = e.visitor_id`;

export async function distinctPeople(): Promise<string[]> {
  const { rows } = await ingest().db.query<{ person: string }>(
    `select distinct person from (${PEOPLE}) p order by person`,
  );
  return rows.map((row) => row.person);
}

/** Сколько событий у человека, например 'u:u1'. */
export async function eventsOf(person: string): Promise<number> {
  const { rows } = await ingest().db.query(
    `select count(*)::int as n from (${PEOPLE}) p where person = $1`,
    [person],
  );
  return rows[0].n;
}
