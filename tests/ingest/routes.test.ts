import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { createProject, type Project } from '../../src/server/catalog/projects.js';
import type { Db } from '../../src/server/db.js';
import {
  browserAgent,
  countEvents,
  dumpDb,
  issues,
  lastEvent,
  now,
  pageView,
  send,
  sendServer,
  siteOrigin,
  testIngest,
  track,
  yearAgo,
} from '../helpers.js';

let app: FastifyInstance;
let db: Db;
let project: Project;
let secretKey: string;
let close: () => Promise<void>;
beforeAll(async () => ({ app, db, project, secretKey, close } = await testIngest()));
afterAll(() => close?.());
beforeEach(async () => {
  await db.query('truncate events, event_ids, event_defs, visitors, ingest_issues');
});

const day = 24 * 60 * 60 * 1000;
const rows = async (sql: string) => (await db.query(sql)).rows;

describe('приём', () => {
  test('событие браузера записывается целиком', async () => {
    const e = pageView({ userId: 'u7', props: { plan: 'free', step: 2, ok: true } });
    const r = await send([e]);
    expect(r.statusCode).toBe(202);
    expect(r.json()).toEqual({ accepted: 1, duplicates: 0, rejected: [] });
    expect(await lastEvent()).toMatchObject({
      project_id: project.id,
      id: e.id,
      name: 'page_view',
      ts: new Date(now),
      received_at: new Date(now),
      visitor_id: e.visitorId,
      session_id: e.sessionId,
      user_id: 'u7',
      path: '/today',
      device: 'desktop',
      browser: 'chrome',
      props: { plan: 'free', step: 2, ok: true },
    });
  });

  test('text/plain принимается так же: так шлёт sendBeacon', async () => {
    const r = await send([pageView()], { contentType: 'text/plain;charset=UTF-8' });
    expect(r.json()).toMatchObject({ accepted: 1 });
  });

  test('повтор пачки не создаёт дублей, даже если часы сдвинулись', async () => {
    const e = pageView({ ts: now - 1000 });
    await send([e], { sentAt: now });
    const again = await send([e], { sentAt: now + 5000 });
    expect(again.json()).toMatchObject({ accepted: 0, duplicates: 1 });
    expect(await countEvents()).toBe(1);
  });

  test('повтор внутри одной пачки и ID в другом регистре тоже дубли', async () => {
    const e = pageView();
    const r = await send([e, { ...e, id: e.id.toUpperCase() }]);
    expect(r.json()).toMatchObject({ accepted: 1, duplicates: 1 });
    expect(await countEvents()).toBe(1);
  });

  test('одновременные одинаковые пачки записываются один раз', async () => {
    const batch = Array.from({ length: 20 }, () => pageView());
    const results = await Promise.all([send(batch), send([...batch].reverse()), send(batch)]);
    expect(results.map((r) => r.statusCode)).toEqual([202, 202, 202]);
    expect(results.reduce((n, r) => n + r.json().accepted, 0)).toBe(20);
    expect(await countEvents()).toBe(20);
  });

  test('ошибка в одном событии не мешает остальным', async () => {
    const r = await send([track('Bad Name'), track('good')]);
    expect(r.json()).toMatchObject({ accepted: 1, rejected: [{ index: 0, reason: 'bad_name' }] });
    expect(await issues()).toEqual([{ reason: 'bad_name', event_name: '', prop_name: '', count: 1 }]);
  });

  test('причины отказа', async () => {
    const batch = [
      null,
      { ...track('a'), id: 'not-a-uuid' },
      track('a', {}, { ts: 'вчера' as unknown as number }),
      track('a', { nested: { deep: 1 } }),
      track('a', {}, { visitorId: undefined }),
      track('a', {}, { sessionId: undefined }),
      track('a', {}, { userId: 'ivan@mail.ru' }),
      track('a', {}, { userId: 'u'.repeat(201) }),
      track('a', { text: 'я'.repeat(20_000) }),
      track(`a${'b'.repeat(64)}`),
      track('good'),
    ];
    const r = await send(batch);
    expect(r.statusCode).toBe(202);
    expect(r.json().accepted).toBe(1);
    expect(r.json().rejected).toEqual(
      [
        'invalid_event', 'invalid_event', 'invalid_event', 'invalid_event', 'no_visitor',
        'no_visitor', 'bad_user_id', 'bad_user_id', 'too_large', 'bad_name',
      ].map((reason, index) => ({ index, reason })),
    );
    expect(await issues()).toContainEqual({ reason: 'no_visitor', event_name: 'a', prop_name: '', count: 2 });
    expect(await dumpDb()).not.toContain('ivan@mail.ru');
  });

  test('глубоко вложенное событие не роняет пачку', async () => {
    const deep = '['.repeat(100_000) + ']'.repeat(100_000);
    const r = await app.inject({
      method: 'POST',
      url: '/api/events',
      headers: { 'content-type': 'application/json', origin: siteOrigin, 'user-agent': browserAgent },
      payload: `{"key":"${project.publicKey}","sentAt":${now},"events":[${deep},${JSON.stringify(track('good'))}]}`,
    });
    expect(r.json()).toEqual({ accepted: 1, duplicates: 0, rejected: [{ index: 0, reason: 'too_large' }] });
  });

  test('знаки, которые не принимает база, не роняют пачку', async () => {
    const r = await send([
      track('a', { 'k\u0000': 'v\u0000\ud800' }, { path: '/p\u0000', userId: 'u\u00001' }),
    ]);
    expect([r.statusCode, r.json().accepted]).toEqual([202, 1]);
    expect(await lastEvent()).toMatchObject({ path: '/p', user_id: 'u1', props: { k: 'v\ufffd' } });
  });

  test('строки обрезаются, лишние свойства отбрасываются', async () => {
    const props = Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`p${i}`, 'x'.repeat(600)]));
    await send([track('big', props)]);
    const stored = (await lastEvent()).props;
    expect(Object.keys(stored)).toHaveLength(30);
    expect(stored.p0).toHaveLength(500);
    expect(await issues()).toEqual([
      { reason: 'too_many_props', event_name: 'big', prop_name: '', count: 1 },
    ]);
  });

  test('слишком длинное имя свойства отбрасывается', async () => {
    await send([track('a', { ['k'.repeat(65)]: 1, ok: 2 })]);
    expect((await lastEvent()).props).toEqual({ ok: 2 });
    expect(await issues()).toEqual([
      { reason: 'bad_prop_name', event_name: 'a', prop_name: '', count: 1 },
    ]);
  });
});

describe('время', () => {
  test('время браузера исправляется на разницу часов и не бывает позже текущего', async () => {
    await send([pageView({ ts: now - day - 1000 })], { sentAt: now - day });
    expect((await lastEvent()).ts).toEqual(new Date(now - 1000));
    await db.query('truncate events');
    await send([pageView({ ts: now + 60_000 })]);
    expect((await lastEvent()).ts).toEqual(new Date(now));
  });

  test('старше 7 дней отклоняется, ровно 7 дней принимается', async () => {
    const r = await send([pageView({ ts: now - 7 * day }), pageView({ ts: now - 7 * day - 1 })]);
    expect(r.json()).toMatchObject({ accepted: 1, rejected: [{ index: 1, reason: 'too_old' }] });
  });

  test('сервер может прислать событие годовой давности, браузер нет', async () => {
    expect(
      (await sendServer([track('registration', {}, { userId: 'u1', ts: yearAgo })])).json().accepted,
    ).toBe(1);
    expect((await lastEvent()).ts).toEqual(new Date(yearAgo));
    expect((await send([track('x', {}, { ts: yearAgo })])).json().rejected[0].reason).toBe('too_old');
  });

  test('будущее время сервера заменяется временем приёма, прошлое остаётся', async () => {
    await sendServer([track('a', {}, { userId: 'u1', ts: now + day })]);
    expect((await lastEvent()).ts).toEqual(new Date(now));
    expect(await rows('select last_seen from event_defs')).toEqual([{ last_seen: new Date(now) }]);
    await db.query('truncate events');
    await sendServer([track('a', {}, { userId: 'u1', ts: now - 1 })]);
    expect((await lastEvent()).ts).toEqual(new Date(now - 1));
  });

  test('невозможное время отклоняется', async () => {
    const r = await sendServer([
      track('a', {}, { userId: 'u1', ts: 1e20 }),
      track('a', {}, { userId: 'u1', ts: -1e15 }),
    ]);
    expect(r.json().rejected.map((x: { reason: string }) => x.reason)).toEqual([
      'invalid_event', 'invalid_event',
    ]);
  });
});

describe('сервер сайта', () => {
  test('обязателен userId, посетитель и сессия не нужны', async () => {
    const bare = { visitorId: undefined, sessionId: undefined };
    const r = await sendServer([track('payment', {}, bare), track('payment', {}, { ...bare, userId: 'u1' })]);
    expect(r.json()).toMatchObject({ accepted: 1, rejected: [{ index: 0, reason: 'no_user' }] });
    expect(await lastEvent()).toMatchObject({ visitor_id: null, device: null, browser: null });
    expect((await rows('select from_server from event_ids'))).toEqual([{ from_server: true }]);
  });

  test('посетителя и его источник сервер не создаёт', async () => {
    await sendServer([track('payment', {}, { userId: 'u1' })]);
    expect(await rows('select * from visitors')).toEqual([]);
  });

  test('неизвестный ключ получает 401', async () => {
    expect((await sendServer([], { authorization: 'Bearer sk_wrong' })).statusCode).toBe(401);
    expect((await sendServer([], { authorization: `Basic ${secretKey}` })).statusCode).toBe(401);
    expect((await send([], { key: 'pk_wrong' })).statusCode).toBe(401);
    // секретный ключ в теле не подходит
    expect((await send([], { key: secretKey })).statusCode).toBe(401);
  });
});

describe('личные данные', () => {
  test('почта в свойстве не попадает в базу', async () => {
    await send([track('feedback', { contact: 'ivan@mail.ru', topic: 'урок' })]);
    expect((await lastEvent()).props).toEqual({ topic: 'урок' });
    expect(await issues()).toEqual([
      expect.objectContaining({ reason: 'email', prop_name: 'contact' }),
    ]);
    const dump = await dumpDb();
    expect(dump).toContain('урок');
    expect(dump).not.toContain('ivan@mail.ru');
  });

  test('почта и телефон в имени свойства не попадают в базу', async () => {
    await send([track('a', { 'ivan@mail.ru': 1, '+79161234567': 2, tel: '+7 (916) 123-45-67' })]);
    expect((await lastEvent()).props).toEqual({});
    const dump = await dumpDb();
    for (const secret of ['ivan@mail.ru', '79161234567', '123-45-67']) expect(dump).not.toContain(secret);
  });

  test('токен из ссылки не попадает в базу', async () => {
    await send([
      pageView({
        path: '/reset-password?token=SECRET123',
        referrer: 'https://mail.example.com/open?session=SECRET456#SECRET789',
      }),
    ]);
    const dump = await dumpDb();
    expect(dump).toContain('/reset-password');
    for (const secret of ['SECRET123', 'SECRET456', 'SECRET789']) expect(dump).not.toContain(secret);
  });

  test('из адреса в свойстве уходят параметры, телефон числом не пишется', async () => {
    await send([
      track('share', {
        href: 'https://krugozor.tech/reset?token=SECRET123#SECRET456',
        tel: 79161234567,
        at: now,
      }),
    ]);
    expect((await lastEvent()).props).toEqual({ href: 'https://krugozor.tech/reset', at: now });
    expect(await issues()).toEqual([
      { reason: 'phone', event_name: 'share', prop_name: 'tel', count: 1 },
    ]);
    const dump = await dumpDb();
    for (const secret of ['SECRET123', 'SECRET456', '79161234567']) expect(dump).not.toContain(secret);
  });

  test('личные данные в utm не попадают в базу', async () => {
    await send([pageView({ utm: { source: 'mail', campaign: 'ivan@mail.ru' } })]);
    expect(await issues()).toEqual([
      { reason: 'email', event_name: 'page_view', prop_name: 'utm_campaign', count: 1 },
    ]);
    expect(await dumpDb()).not.toContain('ivan@mail.ru');
  });

  test('отклонённое событие не оставляет своих значений в базе', async () => {
    await send([track('SECRETNAME', { a: 'SECRETPROP' }), track('a', {}, { userId: 'SECRET@mail.ru' })]);
    expect(await dumpDb()).not.toContain('SECRET');
  });
});

describe('источник и описания событий', () => {
  test('источник пишется только при первом появлении посетителя', async () => {
    const visitorId = randomUUID();
    await send([
      pageView({ visitorId, ts: now - 1000 }),
      pageView({ visitorId, ts: now - 2000, referrer: 'https://t.me/x' }),
    ]);
    await send([pageView({ visitorId, utm: { source: 'vk' } })]);
    expect(await rows('select visitor_id, source, source_detail, first_seen from visitors')).toEqual([
      {
        visitor_id: visitorId,
        source: 'Telegram',
        source_detail: { referrer: 't.me/x' },
        first_seen: new Date(now - 2000),
      },
    ]);
  });

  test('даты события берутся из ts и расширяются в обе стороны', async () => {
    const at = (ts: number) => sendServer([track('registration', {}, { userId: 'u1', ts })]);
    await at(now - day);
    await at(yearAgo);
    await at(now);
    await at(now - 2 * day);
    expect(await rows('select name, first_seen, last_seen from event_defs')).toEqual([
      { name: 'registration', first_seen: new Date(yearAgo), last_seen: new Date(now) },
    ]);
  });

  test('описание, записанное заранее, получает даты', async () => {
    await db.query(`insert into event_defs (project_id, name, description) values ($1, 'a', 'зачем')`, [
      project.id,
    ]);
    await send([track('a')]);
    expect(await rows('select description, first_seen, last_seen from event_defs')).toEqual([
      { description: 'зачем', first_seen: new Date(now), last_seen: new Date(now) },
    ]);
  });

  test('не больше 500 имён на проект', async () => {
    await db.query(
      `insert into event_defs (project_id, name) select $1, 'n' || g from generate_series(1, 499) g`,
      [project.id],
    );
    const extra = track('extra');
    const r = await send([track('last'), extra, track('n1')]);
    expect(r.json()).toEqual({
      accepted: 2,
      duplicates: 0,
      rejected: [{ index: 1, reason: 'too_many_names' }],
    });
    expect(await issues()).toEqual([
      { reason: 'too_many_names', event_name: 'extra', prop_name: '', count: 1 },
    ]);
    // отклонённое не считается принятым: повтор не станет дублем
    expect((await send([extra])).json()).toMatchObject({ accepted: 0, duplicates: 0 });
  });

  test('серверные имена не занимают места и не отклоняются пределом', async () => {
    await db.query(
      `insert into event_defs (project_id, name, from_server)
       select $1, 's' || g, true from generate_series(1, 500) g`,
      [project.id],
    );
    await db.query(
      `insert into event_defs (project_id, name) select $1, 'n' || g from generate_series(1, 499) g`,
      [project.id],
    );
    expect((await send([track('last')])).json().accepted).toBe(1);
    expect((await send([track('extra')])).json().rejected[0].reason).toBe('too_many_names');
    const r = await sendServer([track('paid', {}, { userId: 'u1' })]);
    expect(r.json()).toMatchObject({ accepted: 1, rejected: [] });
  });

  test('одновременные пачки не превышают предел имён', async () => {
    await db.query(
      `insert into event_defs (project_id, name) select $1, 'n' || g from generate_series(1, 498) g`,
      [project.id],
    );
    await Promise.all(
      [1, 2, 3, 4].map((i) => send([track(`new_${i}_a`), track(`new_${i}_b`)])),
    );
    expect(await rows('select count(*)::int as n from event_defs')).toEqual([{ n: 500 }]);
    expect(await countEvents()).toBe(2);
  });

  test('предел имён у каждого проекта свой', async () => {
    const other = await createProject(db, {
      name: 'Другой',
      slug: `other-${randomUUID().slice(0, 8)}`,
      origins: ['https://other.example'],
    });
    await db.query(
      `insert into event_defs (project_id, name) select $1, 'n' || g from generate_series(1, 500) g`,
      [other.project.id],
    );
    expect((await send([track('fresh')])).json().accepted).toBe(1);
  });
});

describe('имена и ID сервера', () => {
  const server = (name: string, id?: string) => track(name, {}, { userId: 'u1', ...(id && { id }) });
  const owner = () => rows('select name, from_server from event_defs order by name');

  test('сервер забирает ID, занятый браузером', async () => {
    const id = randomUUID();
    expect((await send([track('junk', {}, { id })])).json().accepted).toBe(1);
    expect((await sendServer([server('registration', id)])).json()).toMatchObject({
      accepted: 1,
      duplicates: 0,
    });
    for (const again of [await sendServer([server('registration', id)]), await send([track('junk', {}, { id })])]) {
      expect(again.json()).toMatchObject({ accepted: 0, duplicates: 1 });
    }
    expect(await rows(`select from_server from event_ids`)).toEqual([{ from_server: true }]);
    expect(await rows(`select count(*)::int as n from events where name = 'registration'`)).toEqual([{ n: 1 }]);
  });

  test('имя, пришедшее с сервера, браузеру закрыто', async () => {
    await sendServer([server('payment')]);
    const fake = track('payment');
    const r = await send([fake, track('good')]);
    expect(r.json()).toEqual({ accepted: 1, duplicates: 0, rejected: [{ index: 0, reason: 'server_only' }] });
    expect(await issues()).toEqual([
      { reason: 'server_only', event_name: 'payment', prop_name: '', count: 1 },
    ]);
    // отклонённое не занимает ID
    expect(await rows('select 1 from event_ids where id = $$' + fake.id + '$$')).toEqual([]);
  });

  test('имя, которое раньше слал браузер, после сервера тоже его', async () => {
    await send([track('payment'), track('view')]);
    await db.query(`insert into event_defs (project_id, name, description) values ($1, 'signup', 'x')`, [
      project.id,
    ]);
    await sendServer([server('payment'), server('signup')]);
    expect(await owner()).toEqual([
      { name: 'payment', from_server: true },
      { name: 'signup', from_server: true },
      { name: 'view', from_server: false },
    ]);
    expect((await send([track('payment')])).json().rejected[0].reason).toBe('server_only');
  });

  test('повтор серверного события тоже закрепляет имя', async () => {
    const e = server('payment');
    await sendServer([e]);
    await db.query('update event_defs set from_server = false');
    expect((await sendServer([e])).json().duplicates).toBe(1);
    expect(await owner()).toEqual([{ name: 'payment', from_server: true }]);
  });

  test('после ответа серверу браузер это имя не запишет, как бы пачки ни пересеклись', async () => {
    for (let i = 0; i < 25; i++) {
      const name = `race_${i}`;
      // чётные имена новые, нечётные браузер уже слал
      if (i % 2) await send([track(name)]);
      const results = await Promise.all([
        send([track('page_view'), track(name)]),
        sendServer([server(name), server(`other_${i}`)]),
        send([track(name), track(`zz_${i}`), track('page_view')]),
      ]);
      expect(results.map((r) => r.statusCode)).toEqual([202, 202, 202]);
      expect(results[1]!.json()).toMatchObject({ accepted: 2, rejected: [] });
      expect((await send([track(name)])).json().rejected[0].reason).toBe('server_only');
    }
    expect(await rows(`select 1 from event_defs where name like 'race%' and not from_server`)).toEqual([]);
  });

  test('пачка браузера ждёт незавершённую серверную запись имени', async () => {
    await send([track('payment')]);
    const client = await db.connect();
    try {
      await client.query('begin');
      await client.query('update event_defs set from_server = true');
      const pending = send([track('payment')]).then((r) => r.json());
      await new Promise((resolve) => setTimeout(resolve, 200));
      await client.query('commit');
      expect((await pending).rejected).toEqual([{ index: 0, reason: 'server_only' }]);
    } finally {
      client.release();
    }
  });
});

describe('номер пользователя', () => {
  test.each([
    'ivan@mail.ru',
    'ivan%40mail.ru',
    'ivan@localhost',
    'ivan@mail.\u0000ru',
    '+79161234567',
    '+7 (916) 123-45-67',
    '79161234567',
    '89161234567',
    '7916\u00001234567',
  ])('личное %j отклоняется', async (userId) => {
    for (const r of [await send([track('a', {}, { userId })]), await sendServer([track('b', {}, { userId })])]) {
      expect(r.json()).toMatchObject({ accepted: 0, rejected: [{ index: 0, reason: 'bad_user_id' }] });
    }
  });

  test.each(['u1', '12345678901', '7916123456', '791612345678', '1798113600000', '550e8400-e29b-41d4-a716-446655440000'])(
    'номер %s принимается',
    async (userId) => {
      expect((await sendServer([track('b', {}, { userId })])).json().accepted).toBe(1);
    },
  );
});

describe('предел ingest_issues', () => {
  const fill = (n: number, projectId = project.id) =>
    db.query(
      `insert into ingest_issues (project_id, reason, event_name, prop_name)
       select $1, 'email', 'e', 'p' || g from generate_series(1, $2::int) g`,
      [projectId, n],
    );
  const total = async () =>
    (await rows(`select count(*)::int as n from ingest_issues where project_id = '${project.id}'`))[0].n;
  const counted = async (where: string) =>
    rows(
      `select reason, event_name, prop_name, count::int as count from ingest_issues
       where ${where} order by reason, event_name, prop_name`,
    );

  test('сверх 1000 строк новые сочетания складываются в общую строку причины', async () => {
    await fill(999);
    const mail = 'ivan@mail.ru';
    await send([track('a', { first: mail })]);
    expect(await total()).toBe(1000);
    // p1 уже есть и продолжает считаться, остальные новые
    await send([track('e', { p1: mail }), track('a', { second: mail, third: mail }), track('Bad Name')]);
    await send([track('b', { fourth: mail })]);
    expect(await counted(`prop_name in ('', 'first', 'p1') or event_name <> 'e'`)).toEqual([
      // строки без имён создаются и сверх предела, по одной на причину
      { reason: 'bad_name', event_name: '', prop_name: '', count: 1 },
      { reason: 'email', event_name: '', prop_name: '', count: 3 },
      { reason: 'email', event_name: 'a', prop_name: 'first', count: 1 },
      { reason: 'email', event_name: 'e', prop_name: 'p1', count: 2 },
    ]);
    expect(await total()).toBe(1002);
  });

  test('одна пачка заполняет только свободные места', async () => {
    await fill(998);
    const props = Object.fromEntries(['a', 'b', 'c', 'd'].map((k) => [k, 'ivan@mail.ru']));
    await send([track('x', props)]);
    expect(await total()).toBe(1001);
    expect(await counted(`event_name <> 'e'`)).toEqual([
      { reason: 'email', event_name: '', prop_name: '', count: 2 },
      { reason: 'email', event_name: 'x', prop_name: 'a', count: 1 },
      { reason: 'email', event_name: 'x', prop_name: 'b', count: 1 },
    ]);
  });

  test('одновременные пачки не превышают предел', async () => {
    await fill(999);
    await Promise.all(
      [1, 2, 3, 4, 5, 6].map((i) => send([track('x', { [`k${i}`]: 'ivan@mail.ru' })])),
    );
    // 1000 обычных и одна общая
    expect(await total()).toBe(1001);
    expect(await counted(`event_name = ''`)).toEqual([
      { reason: 'email', event_name: '', prop_name: '', count: 5 },
    ]);
  });

  test('предел у каждого проекта свой', async () => {
    const other = await createProject(db, {
      name: 'Третий',
      slug: `issues-${randomUUID().slice(0, 8)}`,
      origins: ['https://third.example'],
    });
    await fill(1000, other.project.id);
    await send([track('a', { k: 'ivan@mail.ru' })]);
    expect(await counted(`project_id = '${project.id}'`)).toEqual([
      { reason: 'email', event_name: 'a', prop_name: 'k', count: 1 },
    ]);
  });
});

describe('защита приёма', () => {
  test('чужой сайт получает 403', async () => {
    expect((await send([pageView()], { origin: 'https://evil.ru' })).statusCode).toBe(403);
    expect((await send([pageView()], { origin: null })).statusCode).toBe(403);
    expect(await countEvents()).toBe(0);
  });

  test('неверная обёртка пачки получает 400', async () => {
    const post = (payload: string) =>
      app.inject({
        method: 'POST',
        url: '/api/events',
        headers: { 'content-type': 'application/json', origin: siteOrigin, 'user-agent': browserAgent },
        payload,
      });
    for (const payload of [
      '{not json',
      '',
      'null',
      '[]',
      JSON.stringify({ key: project.publicKey, sentAt: now }),
      JSON.stringify({ key: project.publicKey, events: [] }),
      JSON.stringify({ sentAt: now, events: [] }),
    ]) {
      const r = await post(payload);
      expect([payload, r.statusCode]).toEqual([payload, 400]);
      expect(r.headers['access-control-allow-origin']).toBe(siteOrigin);
    }
    expect((await send(Array.from({ length: 51 }, () => pageView()))).statusCode).toBe(400);
    expect((await send(Array.from({ length: 50 }, () => pageView()))).json().accepted).toBe(50);
  });

  test('тело больше 256 КБ получает 413', async () => {
    const r = await send([track('a', { x: 'x'.repeat(256 * 1024) })]);
    expect(r.statusCode).toBe(413);
    expect(r.headers['access-control-allow-origin']).toBe(siteOrigin);
  });

  test('CORS есть на успехе, на ошибках и в предварительном запросе', async () => {
    for (const r of [await send([pageView()]), await send([], { key: 'pk_wrong' })]) {
      expect(r.headers['access-control-allow-origin']).toBe(siteOrigin);
      expect(r.headers.vary).toBe('Origin');
    }
    const preflight = await app.inject({
      method: 'OPTIONS',
      url: '/api/events',
      headers: { origin: siteOrigin, 'access-control-request-method': 'POST' },
    });
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers).toMatchObject({
      'access-control-allow-origin': siteOrigin,
      'access-control-allow-methods': 'POST',
      'access-control-allow-headers': 'content-type',
    });
    const foreign = await app.inject({
      method: 'OPTIONS',
      url: '/api/events',
      headers: { origin: 'https://evil.ru', 'access-control-request-method': 'POST' },
    });
    expect(foreign.headers['access-control-allow-origin']).toBeUndefined();
    expect((await send([], { origin: 'https://evil.ru' })).headers['access-control-allow-origin']).toBeUndefined();
  });

  test('бот получает 202, но ничего не пишется', async () => {
    const r = await send([pageView()], { userAgent: 'Mozilla/5.0 (compatible; Googlebot/2.1)' });
    expect(r.statusCode).toBe(202);
    expect(await countEvents()).toBe(0);
  });

  test.each([
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1', 'mobile', 'safari'],
    ['Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/141.0 Mobile/15E148 Safari/604.1', 'tablet', 'chrome'],
    ['Mozilla/5.0 (Linux; Android 15; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36', 'tablet', 'chrome'],
    ['Mozilla/5.0 (Android 15; Mobile; rv:143.0) Gecko/143.0 Firefox/143.0', 'mobile', 'firefox'],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36 Edg/141.0', 'desktop', 'edge'],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 YaBrowser/25.10 Safari/537.36', 'desktop', 'yandex'],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36 OPR/120.0', 'desktop', 'other'],
  ])('устройство и браузер из %s', async (userAgent, device, browser) => {
    await send([pageView()], { userAgent });
    expect(await lastEvent()).toMatchObject({ device, browser });
  });

  test('600 запросов в минуту с одного адреса на проект', async () => {
    const limited = { ip: '198.51.100.20' };
    for (let i = 0; i < 600; i++) expect((await send([], limited)).statusCode).toBe(202);
    const r = await send([pageView()], limited);
    expect(r.statusCode).toBe(429);
    expect(r.headers['access-control-allow-origin']).toBe(siteOrigin);
    expect((await send([], { ip: '198.51.100.21' })).statusCode).toBe(202);
    expect(await countEvents()).toBe(0);
  });

  test('IP не попадает в базу', async () => {
    await send([pageView()], { ip: '203.0.113.99' });
    expect(await dumpDb()).not.toContain('203.0.113.99');
  });
});

// последним: закрывает пул
test('без базы 503', async () => {
  await db.end();
  const r = await send([pageView()]);
  expect([r.statusCode, r.json()]).toEqual([503, { error: 'unavailable' }]);
  // браузерный скрипт должен прочитать статус и без базы
  expect(r.headers['access-control-allow-origin']).toBe(siteOrigin);
});
