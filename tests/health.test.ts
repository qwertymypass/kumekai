import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { buildApp } from '../src/server/app.js';
import { loadConfig } from '../src/server/config.js';
import type { Db } from '../src/server/db.js';
import { testApp, testEnv as env } from './helpers.js';

let app: FastifyInstance;
let db: Db;
let close: () => Promise<void>;
beforeAll(async () => ({ app, db, close } = await testApp()));
afterAll(() => close?.());

test('health видит базу', async () => {
  const r = await app.inject('/api/health');
  expect([r.statusCode, r.json()]).toEqual([200, { ok: true }]);
});

test('в журнале нет IP и параметров адреса', async () => {
  const lines: string[] = [];
  const logged = await buildApp({
    db,
    config: loadConfig({ ...env, TRUST_PROXY: 'true' }),
    logger: { stream: { write: (line: string) => void lines.push(line) } },
  });
  const headers = { 'x-forwarded-for': '203.0.113.7' };
  await logged.inject({ url: '/api/health?token=SECRET1', headers, remoteAddress: '198.51.100.9' });
  await logged.inject({ url: '/missing?token=SECRET2', headers, remoteAddress: '198.51.100.9' });
  await logged.close();
  const log = lines.join('');
  expect(log).toContain('"req":{"method":"GET","path":"/api/health"}');
  // у неизвестного адреса нет шаблона, а сам он может содержать что угодно
  expect(log).toContain('"req":{"method":"GET"}');
  expect(log).not.toContain('/missing');
  for (const secret of ['SECRET1', 'SECRET2', '203.0.113.7', '198.51.100.9']) {
    expect(log).not.toContain(secret);
  }
});

test('в журнале шаблон маршрута, а не адрес, и нет текста ошибок разбора и базы', async () => {
  const lines: string[] = [];
  const logged = await buildApp({
    db,
    config: loadConfig(env),
    logger: { stream: { write: (line: string) => void lines.push(line) } },
  });
  logged.get('/api/users/:userId', async () => ({ ok: true }));
  // JSON.parse и DuckDB цитируют присланное в тексте ошибки
  logged.post('/parse', async (request) => JSON.parse(request.body as string));
  logged.post('/query', async (request) => db.query('select $1::int', [request.body]));
  const headers = { 'content-type': 'text/plain' };
  await logged.inject('/api/users/ivan-777');
  await logged.inject({ method: 'POST', url: '/parse', headers, payload: 'SECRET3' });
  await logged.inject({ method: 'POST', url: '/query', headers, payload: 'SECRET4' });
  await logged.close();
  const log = lines.join('');
  expect(log).toContain('"path":"/api/users/:userId"');
  expect(log).toContain('"type":"SyntaxError"');
  expect(log).toContain('"code":"Conversion"');
  for (const secret of ['ivan-777', 'SECRET3', 'SECRET4']) expect(log).not.toContain(secret);
});

test('health отвечает 503 без базы', async () => {
  await db.end();
  expect((await app.inject('/api/health')).statusCode).toBe(503);
});

test('настройки читаются из переменных окружения', () => {
  expect(loadConfig(env)).toEqual({
    port: 4400,
    databasePath: ':memory:',
    databaseMemory: '256MB',
    publicUrl: 'http://localhost:4400',
    ownerPassword: env.OWNER_PASSWORD,
    trustProxy: false,
  });
  expect(
    loadConfig({ ...env, PORT: '8080', PUBLIC_URL: 'https://a.example/', TRUST_PROXY: 'true' }),
  ).toMatchObject({ port: 8080, publicUrl: 'https://a.example', trustProxy: true });
});

test('короткий пароль владельца не принимается', () => {
  expect(() => loadConfig({ ...env, OWNER_PASSWORD: 'short' })).toThrow(/OWNER_PASSWORD/);
});

test.each([
  ['DATABASE_PATH', undefined],
  ['DATABASE_MEMORY', 'много'],
  ['PUBLIC_URL', undefined],
  ['PUBLIC_URL', 'localhost:4400'],
  ['OWNER_PASSWORD', undefined],
  ['PORT', 'abc'],
  ['PORT', '70000'],
  ['TRUST_PROXY', 'yes please'],
])('неверное значение %s=%s не принимается', (name, value) => {
  expect(() => loadConfig({ ...env, [name]: value })).toThrow(new RegExp(name));
});
