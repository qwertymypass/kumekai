import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { buildApp } from '../src/server/app.js';
import { createProject } from '../src/server/catalog/projects.js';
import { loadConfig } from '../src/server/config.js';
import type { Db } from '../src/server/db.js';
import { storeEvents, type StoredEvent } from '../src/server/ingest/store.js';
import { runMaintenance } from '../src/server/maintenance.js';
import { deleteUser, personSql } from '../src/server/people/store.js';
import {
  countEvents,
  del,
  distinctPeople,
  dumpDb,
  eventsOf,
  identify,
  issues,
  link,
  now,
  pageView,
  send,
  sendServer,
  testEnv,
  testIngest,
  track,
  yearAgo,
} from './helpers.js';

let ctx: Awaited<ReturnType<typeof testIngest>>;
let db: Db;
let publicKey: string;
beforeEach(async () => {
  ctx = await testIngest();
  db = ctx.db;
  publicKey = ctx.project.publicKey;
});
afterEach(() => ctx?.close());

const v1 = randomUUID();
const v2 = randomUUID();

const count = async (table: string): Promise<number> =>
  (await db.query(`select count(*)::int as n from ${table}`)).rows[0].n;
const links = async () =>
  (await db.query('select visitor_id, user_id from visitor_users order by user_id')).rows;

describe('связь гостя с аккаунтом', () => {
  test('визит до входа принадлежит аккаунту', async () => {
    await send([pageView({ visitorId: v1 })]);
    await send([identify(v1, 'u1')]);
    await sendServer([track('registration', {}, { userId: 'u1' })]);
    expect(await distinctPeople()).toEqual(['u:u1']);
  });

  test('второй аккаунт на том же устройстве не забирает чужие визиты', async () => {
    await send([
      pageView({ visitorId: v1 }),
      identify(v1, 'u1'),
      identify(v1, 'u2'),
      pageView({ visitorId: v1, userId: 'u2' }),
    ]);
    expect(await eventsOf('u:u1')).toBe(1);
    expect(await eventsOf('u:u2')).toBe(1);
    await send([identify(v1, 'u2')]);
    expect(await links()).toEqual([{ visitor_id: v1, user_id: 'u1' }]);
  });

  test('связь создаёт любое событие браузера с userId, серверное не создаёт', async () => {
    await sendServer([track('payment', {}, { userId: 'u9', visitorId: v2 })]);
    expect(await links()).toEqual([]);
    await send([pageView({ visitorId: v1, userId: 'u1' })]);
    expect(await links()).toEqual([{ visitor_id: v1, user_id: 'u1' }]);
  });

  test('отклонённое по имени событие не связывает', async () => {
    await sendServer([track('payment', {}, { userId: 'u9' })]);
    const r = await send([track('payment', {}, { visitorId: v1, userId: 'u1' })]);
    expect(r.json().rejected[0].reason).toBe('server_only');
    expect(await links()).toEqual([]);
  });

  test('identify принят, но не сохранён; посетитель заведён', async () => {
    const r = await send([identify(v1, 'u1')]);
    expect(r.json()).toEqual({ accepted: 1, duplicates: 0, rejected: [] });
    expect(await countEvents()).toBe(0);
    expect(await count('event_defs')).toBe(0);
    expect(await count('event_ids')).toBe(0);
    expect(await count('visitors')).toBe(1);
  });

  test('источник берётся из события, а не из identify той же пачки', async () => {
    await send([
      { ...identify(v1, 'u1'), ts: now - 1000 },
      pageView({ visitorId: v1, utm: { source: 'vk' } }),
    ]);
    const { rows } = await db.query('select source from visitors');
    expect(rows).toEqual([{ source: 'ВКонтакте' }]);
  });

  test('identify без userId или посетителя отклоняется, с сервера имя занято', async () => {
    const browser = await send([
      track('identify', {}, { visitorId: v1 }),
      track('identify', {}, { visitorId: undefined, userId: 'u1' }),
    ]);
    expect(browser.json()).toMatchObject({
      accepted: 0,
      rejected: [{ reason: 'bad_user_id' }, { reason: 'no_visitor' }],
    });
    const server = await sendServer([identify(v1, 'u1'), track('identify')]);
    expect(server.json().rejected.map((r: { reason: string }) => r.reason)).toEqual([
      'reserved_name',
      'reserved_name',
    ]);
    expect(await links()).toEqual([]);
    expect(await count('visitors')).toBe(0);
  });

  test('link: первая связь остаётся навсегда', async () => {
    await link(v1, 'u1');
    await link(v1, 'u2');
    expect(await links()).toEqual([{ visitor_id: v1, user_id: 'u1' }]);
  });

  test('personSql принимает другой алиас', () => {
    expect(personSql('x')).toBe(
      "coalesce('u:' || x.user_id, 'u:' || vu.user_id, 'v:' || x.visitor_id::text)",
    );
  });
});

describe('удаление человека', () => {
  test('удаление стирает человека вместе с визитами до входа', async () => {
    await send([pageView({ visitorId: v1 }), identify(v1, 'u1'), pageView({ visitorId: v2 })]);
    await sendServer([track('payment', {}, { userId: 'u1' })]);
    expect((await del('u1')).json()).toEqual({ events: 2 });
    expect(await countEvents()).toBe(1);
    expect(await count('event_ids')).toBe(1);
    expect(await count('visitors')).toBe(1);
    expect(await links()).toEqual([]);
    expect(await dumpDb()).not.toContain('"u1"');
    expect(await dumpDb()).not.toMatch(/[(,]u1[,)]/);
  });

  test('повторное удаление ничего не находит и отвечает так же, как для незнакомца', async () => {
    await send([pageView({ visitorId: v1, userId: 'u1' })]);
    expect((await del('u1')).json()).toEqual({ events: 1 });
    const again = await del('u1');
    const stranger = await del('nobody');
    expect([again.statusCode, again.json()]).toEqual([200, { events: 0 }]);
    expect([stranger.statusCode, stranger.json()]).toEqual([200, { events: 0 }]);
  });

  test('общий посетитель: события второго аккаунта остаются, связь заводится заново', async () => {
    await send([
      pageView({ visitorId: v1 }),
      identify(v1, 'u1'),
      pageView({ visitorId: v1, userId: 'u2' }),
    ]);
    expect((await del('u1')).json()).toEqual({ events: 1 });
    expect(await distinctPeople()).toEqual(['u:u2']);
    expect(await count('visitors')).toBe(1);
    expect(await links()).toEqual([]);
    await send([identify(v1, 'u3')]);
    expect(await links()).toEqual([{ visitor_id: v1, user_id: 'u3' }]);
  });

  test('удаление второго аккаунта не трогает безымянные визиты первого', async () => {
    await send([
      pageView({ visitorId: v1 }),
      identify(v1, 'u1'),
      pageView({ visitorId: v1, userId: 'u2' }),
    ]);
    expect((await del('u2')).json()).toEqual({ events: 1 });
    expect(await distinctPeople()).toEqual(['u:u1']);
    expect(await count('visitors')).toBe(1);
  });

  test('чужой проект не задет', async () => {
    const other = await createProject(db, { name: 'Б', slug: 'b', origins: ['https://b.example'] });
    const authorization = `Bearer ${other.secretKey}`;
    await sendServer([track('payment', {}, { userId: 'u1' })], { authorization });
    expect((await del('u1')).json()).toEqual({ events: 0 });
    expect(await countEvents()).toBe(1);
    const r = await sendServer([track('payment', {}, { userId: 'u1' })], { authorization });
    expect(r.json().accepted).toBe(1);
  });

  test('стирает и из месячных секций, и из events_default', async () => {
    await runMaintenance(db, new Date(now));
    await sendServer([
      track('payment', {}, { userId: 'u1' }),
      track('payment', {}, { userId: 'u1', ts: yearAgo }),
    ]);
    expect(await count('events_default')).toBe(1);
    expect((await del('u1')).json()).toEqual({ events: 2 });
    expect(await countEvents()).toBe(0);
  });

  test('старая вкладка не воскрешает удалённого', async () => {
    await del('u1');
    const r = await send([pageView({ visitorId: v1, userId: 'u1' })]);
    expect(r.json().rejected[0].reason).toBe('deleted_user');
  });

  test('отклоняются и identify, и события сервера, а замечания не называют человека', async () => {
    await del('u1');
    const browser = await send([identify(v1, 'u1'), pageView({ visitorId: v2 })]);
    expect(browser.json()).toEqual({
      accepted: 1,
      duplicates: 0,
      rejected: [{ index: 0, reason: 'deleted_user' }],
    });
    const server = await sendServer([track('payment', {}, { userId: 'u1' })]);
    expect(server.json().rejected).toEqual([{ index: 0, reason: 'deleted_user' }]);
    expect(await links()).toEqual([]);
    // имя отклонённого события не заводится
    expect((await db.query('select name from event_defs')).rows).toEqual([{ name: 'page_view' }]);
    expect(await issues()).toEqual([
      { reason: 'deleted_user', event_name: 'identify', prop_name: '', count: 1 },
      { reason: 'deleted_user', event_name: 'payment', prop_name: '', count: 1 },
    ]);
  });

  test('в базе остаётся только SHA-256 от проекта и номера', async () => {
    await del('u1');
    const { rows } = await db.query(
      `select user_hash = encode(sha256(convert_to(project_id::text || ':u1', 'utf8')), 'hex') as ok
       from deleted_users`,
    );
    expect(rows).toEqual([{ ok: true }]);
  });

  test.each([
    ['со знаками адреса', 'org/7 a?b#c%d;e'],
    ['длиной в 200 знаков', 'ю'.repeat(200)],
    ['длиной в 200 служебных знаков', '/'.repeat(200)],
  ])('номер %s удаляется', async (_title, userId) => {
    expect((await sendServer([track('payment', {}, { userId })])).json().accepted).toBe(1);
    const r = await del(userId);
    expect([r.statusCode, r.json()]).toEqual([200, { events: 1 }]);
  });

  test('публичным ключом удалить нельзя', async () =>
    expect((await del('u1', { key: publicKey })).statusCode).toBe(401));

  test('без ключа и с неизвестным ключом удалить нельзя', async () => {
    await sendServer([track('payment', {}, { userId: 'u1' })]);
    expect((await del('u1', { key: null })).statusCode).toBe(401);
    expect((await del('u1', { key: 'sk_unknown' })).statusCode).toBe(401);
    expect(await countEvents()).toBe(1);
    expect(await count('deleted_users')).toBe(0);
  });

  test('частые запросы получают 429', async () => {
    for (let i = 0; i < 600; i++) await del('u1', { ip: '203.0.113.5' });
    expect((await del('u1', { ip: '203.0.113.5' })).statusCode).toBe(429);
    expect((await del('u1', { ip: '203.0.113.6' })).statusCode).toBe(200);
  });

  test('номер человека не попадает в журнал', async () => {
    const lines: string[] = [];
    const logged = await buildApp({
      db,
      config: loadConfig(testEnv),
      logger: { stream: { write: (line: string) => void lines.push(line) } },
    });
    const url = '/api/users/person-8841';
    await logged.inject({ method: 'DELETE', url });
    const authorization = `Bearer ${ctx.secretKey}`;
    await logged.inject({ method: 'DELETE', url, headers: { authorization } });
    await db.query('drop table deleted_users');
    const failed = await logged.inject({ method: 'DELETE', url, headers: { authorization } });
    await logged.close();
    expect(failed.statusCode).toBe(500);
    const log = lines.join('');
    expect(log).toContain('"path":"/api/users/:userId"');
    expect(log).not.toContain('person-8841');
  });
});

describe('стёртый визит не возвращается', () => {
  const rejectedIndexes = (r: { json(): { rejected: { index: number; reason: string }[] } }) => {
    const { rejected } = r.json();
    expect(rejected.every((one) => one.reason === 'deleted_user')).toBe(true);
    return rejected.map((one) => one.index);
  };

  /** Удаление минуту назад: чтобы события «после него» были раньше часов приёма. */
  const deletedMinuteAgo = () => deleteUser(db, ctx.project.id, 'u1', new Date(now - 60_000));

  test('безымянный визит связанного посетителя отклоняется вместе с identify', async () => {
    await send([identify(v1, 'u1')]);
    await del('u1');
    const r = await send([pageView({ visitorId: v1 }), identify(v1, 'u1')]);
    expect(rejectedIndexes(r)).toEqual([0, 1]);
    expect(await countEvents()).toBe(0);
    expect(await count('visitors')).toBe(0);
  });

  test('повтор той же пачки после удаления ничего не восстанавливает', async () => {
    const batch = [pageView({ visitorId: v1 }), identify(v1, 'u1')];
    await send(batch);
    expect((await del('u1')).json()).toEqual({ events: 1 });
    expect(rejectedIndexes(await send(batch))).toEqual([0, 1]);
    expect(await countEvents()).toBe(0);
    expect(await count('visitors')).toBe(0);
  });

  test('повтор чисто безымянной пачки ничего не восстанавливает', async () => {
    const batch = [pageView({ visitorId: v1 })];
    await send(batch);
    await send([identify(v1, 'u1')]);
    await del('u1');
    expect(rejectedIndexes(await send(batch))).toEqual([0]);
    expect(await countEvents()).toBe(0);
  });

  test('новый визит после удаления принимается как новый гость, старый нет', async () => {
    await send([identify(v1, 'u1')]);
    await deletedMinuteAgo();
    const r = await send([
      pageView({ visitorId: v1, ts: now - 120_000 }),
      pageView({ visitorId: v1, ts: now - 60_000 }),
      pageView({ visitorId: v1 }),
    ]);
    expect(rejectedIndexes(r)).toEqual([0, 1]);
    expect(await distinctPeople()).toEqual([`v:${v1}`]);
    expect(await count('visitors')).toBe(1);
  });

  test('события другого живого аккаунта с того же посетителя принимаются', async () => {
    await send([identify(v1, 'u1')]);
    await del('u1');
    const r = await send([pageView({ visitorId: v1, userId: 'u2' })]);
    expect(r.json()).toMatchObject({ accepted: 1, rejected: [] });
    expect(await links()).toEqual([{ visitor_id: v1, user_id: 'u2' }]);
  });

  test('связи ещё не было: пачка с удалённым userId не оставляет визит', async () => {
    await del('u1');
    const batch = [pageView({ visitorId: v1 }), identify(v1, 'u1')];
    expect(rejectedIndexes(await send(batch))).toEqual([0, 1]);
    expect(rejectedIndexes(await send(batch))).toEqual([0, 1]);
    expect(await countEvents()).toBe(0);
    expect(await count('visitors')).toBe(0);
  });

  test('визит удалённого не достаётся следующему аккаунту, и при повторе тоже', async () => {
    await del('u1');
    const batch = [pageView({ visitorId: v1 }), identify(v1, 'u1'), identify(v1, 'u3')];
    const first = await send(batch);
    expect(first.json().accepted).toBe(1);
    expect(rejectedIndexes(first)).toEqual([0, 1]);
    expect(await links()).toEqual([{ visitor_id: v1, user_id: 'u3' }]);
    expect(rejectedIndexes(await send(batch))).toEqual([0, 1]);
    expect(await countEvents()).toBe(0);
  });

  test('связи не было: отклоняется только то, что не позже входа удалённого', async () => {
    await deletedMinuteAgo();
    const r = await send([
      pageView({ visitorId: v1, ts: now - 120_000 }),
      { ...identify(v1, 'u1'), ts: now - 90_000 },
      pageView({ visitorId: v1 }),
    ]);
    expect(rejectedIndexes(r)).toEqual([0, 1]);
    expect(await countEvents()).toBe(1);
  });

  // здесь время событий и время удаления расходятся: отметка обязана держаться за событие
  const deletedAgo = (ms: number) => deleteUser(db, ctx.project.id, 'u1', new Date(now - ms));
  const at = (ago: number) => ({ ...pageView({ visitorId: v1 }), ts: now - ago });
  const named = (userId: string, ago: number) => ({ ...identify(v1, userId), ts: now - ago });

  test('отметка без связи не отклоняет визиты позже того, где назвались удалённым', async () => {
    await del('u1');
    expect(rejectedIndexes(await send([at(120_000), named('u1', 90_000)]))).toEqual([0, 1]);
    const r = await send([at(30_000)]);
    expect(r.json()).toEqual({ accepted: 1, duplicates: 0, rejected: [] });
  });

  test('визит позже удаления не достаётся следующему аккаунту и при повторе', async () => {
    await deletedAgo(60_000);
    const batch = [at(20_000), named('u1', 10_000), named('u3', 5_000)];
    expect(rejectedIndexes(await send(batch))).toEqual([0, 1]);
    expect(rejectedIndexes(await send(batch))).toEqual([0, 1]);
    expect(await countEvents()).toBe(0);
  });

  test('отметка по давно удалённому переживает обслуживание', async () => {
    const day = 24 * 60 * 60 * 1000;
    await deletedAgo(60 * day);
    const batch = [at(20_000), named('u1', 10_000), named('u3', 5_000)];
    await send(batch);
    await runMaintenance(db, new Date(now));
    expect(await count('deleted_visitors')).toBe(1);
    expect(rejectedIndexes(await send(batch))).toEqual([0, 1]);
    expect(await countEvents()).toBe(0);
    await runMaintenance(db, new Date(now + 31 * day));
    expect(await count('deleted_visitors')).toBe(0);
  });

  test('из двух отметок остаётся поздняя', async () => {
    await del('u1');
    await send([named('u1', 10_000)]);
    await send([named('u1', 50_000)]);
    expect(rejectedIndexes(await send([at(30_000)]))).toEqual([0]);
  });

  test('посетитель другого аккаунта сохраняет свои безымянные визиты', async () => {
    await send([identify(v1, 'u2')]);
    await del('u1');
    const r = await send([pageView({ visitorId: v1 }), identify(v1, 'u1')]);
    expect(rejectedIndexes(r)).toEqual([1]);
    expect(await eventsOf('u:u2')).toBe(1);
  });

  test('в отметке только хеш посетителя', async () => {
    await send([identify(v1, 'u1')]);
    await del('u1');
    const { rows } = await db.query(
      `select visitor_hash = encode(sha256(convert_to(project_id::text || ':' || $1, 'utf8')), 'hex') as ok
       from deleted_visitors`,
      [v1],
    );
    expect(rows).toEqual([{ ok: true }]);
    expect(await dumpDb()).not.toContain(v1);
  });
});

describe('что удаление не должно задевать', () => {
  test('посетитель, связанный с другим аккаунтом, остаётся', async () => {
    await send([identify(v1, 'u1')]);
    await send([pageView({ visitorId: v1, userId: 'u2' })]);
    expect((await del('u2')).json()).toEqual({ events: 1 });
    expect(await count('visitors')).toBe(1);
    expect(await links()).toEqual([{ visitor_id: v1, user_id: 'u1' }]);
  });

  test('ID, занятый сервером после браузера, остаётся защищённым от повтора', async () => {
    const id = randomUUID();
    await send([track('a', {}, { id, visitorId: v1, userId: 'u1' })]);
    const payment = [track('payment', {}, { id, userId: 'u2' })];
    expect((await sendServer(payment)).json().accepted).toBe(1);
    expect((await del('u1')).json()).toEqual({ events: 1 });
    expect((await sendServer(payment)).json()).toMatchObject({ accepted: 0, duplicates: 1 });
    expect(await countEvents()).toBe(1);
    expect((await del('u2')).json()).toEqual({ events: 1 });
    expect(await count('event_ids')).toBe(0);
  });

  test.each(['', '\u0000'])('пустой номер %j не принимается', async (userId) => {
    const r = await del(userId);
    expect([r.statusCode, r.json()]).toEqual([400, { error: 'bad_request' }]);
    expect(await count('deleted_users')).toBe(0);
  });
});

describe('гонки удаления и приёма', () => {
  /** Ждёт, пока запрос закончится или в базе станет waiting ждущих блокировку. */
  async function state(pending: PromiseLike<unknown>, waiting: number): Promise<'done' | 'blocked'> {
    let done = false;
    void pending.then(() => (done = true));
    for (let i = 0; i < 500; i++) {
      await sleep(10);
      if (done) return 'done';
      const { rows } = await db.query(
        `select count(*)::int as n from pg_stat_activity
         where datname = current_database() and wait_event_type = 'Lock'`,
      );
      if (rows[0].n >= waiting) return 'blocked';
    }
    throw new Error('запрос не закончился и не встал на блокировке');
  }

  const stored = (over: Partial<StoredEvent>): StoredEvent => ({
    id: randomUUID(),
    name: 'payment',
    ts: new Date(now),
    receivedAt: new Date(now),
    visitorId: null,
    sessionId: null,
    userId: null,
    path: null,
    device: null,
    browser: null,
    props: {},
    ...over,
  });

  /** Пачка записана, но ещё не зафиксирована, а в это время приходит удаление. */
  async function deleteDuring(event: StoredEvent, fromServer: boolean) {
    const client = await db.connect();
    try {
      await client.query('begin');
      await storeEvents(client, ctx.project, [event], { fromServer });
      const deletion = del('u1').then((r) => r);
      expect(await state(deletion, 1)).toBe('blocked');
      await client.query('commit');
      return (await deletion).json();
    } finally {
      client.release(true);
    }
  }

  test('событие человека, записываемое во время удаления, не переживает его', async () => {
    expect(await deleteDuring(stored({ userId: 'u1' }), true)).toEqual({ events: 1 });
    expect(await countEvents()).toBe(0);
  });

  test('безымянное событие связанного посетителя тоже стирается вместе с посетителем', async () => {
    await send([identify(v1, 'u1')]);
    const event = stored({
      name: 'page_view',
      visitorId: v1,
      sessionId: randomUUID(),
      firstSource: { source: 'direct', detail: {} },
    });
    expect(await deleteDuring(event, false)).toEqual({ events: 1 });
    expect(await countEvents()).toBe(0);
    expect(await count('visitors')).toBe(0);
  });

  test('событие, пришедшее посреди удаления, ждёт и отклоняется', async () => {
    await sendServer([track('payment', {}, { userId: 'u1' })]);
    const blocker = await db.connect();
    try {
      await blocker.query('begin');
      // удаление остановится на связях, уже стерев события
      await blocker.query('lock table visitor_users in share mode');
      const deletion = del('u1').then((r) => r);
      expect(await state(deletion, 1)).toBe('blocked');
      const sending = sendServer([track('payment', {}, { userId: 'u1' })]).then((r) => r);
      expect(await state(sending, 2)).toBe('blocked');
      await blocker.query('commit');
      expect((await deletion).json()).toEqual({ events: 1 });
      expect((await sending).json().rejected).toEqual([{ index: 0, reason: 'deleted_user' }]);
      expect(await countEvents()).toBe(0);
    } finally {
      blocker.release(true);
    }
  });

  /** Удаление остановлено на связях, уже стерев события, а в это время приходит пачка. */
  async function sendDuringDeletion(events: unknown[]) {
    const blocker = await db.connect();
    try {
      await blocker.query('begin');
      await blocker.query('lock table visitor_users in share mode');
      const deletion = del('u1').then((r) => r);
      expect(await state(deletion, 1)).toBe('blocked');
      const sending = send(events).then((r) => r);
      expect(await state(sending, 2)).toBe('blocked');
      await blocker.query('commit');
      expect((await deletion).statusCode).toBe(200);
      return (await sending).json();
    } finally {
      blocker.release(true);
    }
  }

  const gone = (...indexes: number[]) =>
    indexes.map((index) => ({ index, reason: 'deleted_user' }));

  test.each([
    ['безымянная', () => [pageView({ visitorId: v1 })], gone(0), 0],
    ['с identify', () => [pageView({ visitorId: v1 }), identify(v1, 'u1')], gone(0, 1), 0],
    [
      'со следующим аккаунтом',
      () => [pageView({ visitorId: v1 }), identify(v1, 'u1'), identify(v1, 'u3')],
      gone(0, 1),
      1,
    ],
  ])('пачка посреди удаления, %s: визит не возвращается', async (_t, batch, rejected, accepted) => {
    await send([pageView({ visitorId: v1 }), identify(v1, 'u1')]);
    expect(await sendDuringDeletion(batch())).toEqual({ accepted, duplicates: 0, rejected });
    expect(await countEvents()).toBe(0);
  });

  test('связи не было: пачка посреди удаления тоже не оставляет визит', async () => {
    await sendServer([track('payment', {}, { userId: 'u1' })]);
    const batch = [pageView({ visitorId: v1 }), identify(v1, 'u1')];
    expect(await sendDuringDeletion(batch)).toEqual({
      accepted: 0,
      duplicates: 0,
      rejected: gone(0, 1),
    });
    expect(await countEvents()).toBe(0);
  });

  test('встречные пачки и удаления не ждут друг друга по кругу', async () => {
    const users = ['u1', 'u2', 'u3', 'u4'];
    const visitors = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    for (let round = 0; round < 5; round++) {
      const batch = (flip: boolean) => {
        const events = visitors.flatMap((visitorId, i) => [
          pageView({ visitorId }),
          identify(visitorId, users[(i + round) % 4]!),
          pageView({ visitorId, userId: users[(i + 1) % 4]! }),
        ]);
        return flip ? events.reverse() : events;
      };
      const server = () => users.map((userId) => track('payment', {}, { userId }));
      const responses = await Promise.all([
        send(batch(false)),
        send(batch(true)),
        del(users[round % 4]!),
        sendServer(server()),
        send(batch(false)),
        del(users[(round + 1) % 4]!),
        sendServer(server().reverse()),
        send(batch(true)),
      ]);
      expect(responses.map((r) => r.statusCode)).toEqual([202, 202, 200, 202, 202, 200, 202, 202]);
    }
    // удалены все четверо: ни их событий, ни связей
    expect((await db.query('select 1 from events where user_id is not null')).rowCount).toBe(0);
    expect(await links()).toEqual([]);
    const orphans = await db.query(
      `select 1 from events e where e.visitor_id is not null and e.user_id is null and not exists
         (select 1 from visitors v where v.visitor_id = e.visitor_id)`,
    );
    expect(orphans.rowCount).toBe(0);
  });
});
