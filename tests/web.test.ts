import { afterEach, beforeEach, expect, test } from 'vitest';
import { testEnv, testIngest } from './helpers.js';

let site: Awaited<ReturnType<typeof testIngest>>;
beforeEach(async () => {
  site = await testIngest();
});
afterEach(() => site?.close());

const origin = testEnv.PUBLIC_URL;
const post = (url: string, payload: object, headers: Record<string, string> = {}) =>
  site.app.inject({ method: 'POST', url, payload, headers: { origin, ...headers } });
const login = async () => {
  const response = await post('/ui/login', { password: testEnv.OWNER_PASSWORD });
  return String(response.headers['set-cookie']).split(';')[0]!;
};

test('без входа данных нет', async () => {
  for (const url of ['/ui/projects', '/ui/tokens', '/ui/krugozor/reports', '/ui/krugozor/queries']) {
    expect((await site.app.inject(url)).statusCode, url).toBe(401);
  }
  expect((await post('/ui/tokens', { name: 'x', kind: 'codex', scope: 'write' })).statusCode).toBe(401);
});

test('вход, чужой Origin и выход', async () => {
  const cookie = await login();
  const projects = await site.app.inject({ url: '/ui/projects', headers: { cookie } });
  expect(projects.json()).toMatchObject([{ slug: 'krugozor', lastEventAt: null }]);
  const token = { name: 'Claude', kind: 'claude-code', scope: 'write' };
  expect((await post('/ui/tokens', token, { cookie, origin: 'https://evil.example' })).statusCode).toBe(403);
  const created = (await post('/ui/tokens', token, { cookie })).json();
  const list = await site.app.inject({ url: '/ui/tokens', headers: { cookie } });
  expect(list.json()).toHaveLength(1);
  expect(list.body).not.toContain(created.token);
  await post('/ui/logout', {}, { cookie });
  expect((await site.app.inject({ url: '/ui/projects', headers: { cookie } })).statusCode).toBe(401);
});

test('одиннадцатая попытка подбора отклоняется, даже с верным паролем', async () => {
  for (let i = 0; i < 10; i++) {
    expect((await post('/ui/login', { password: `wrong ${i}` })).statusCode).toBe(401);
  }
  expect((await post('/ui/login', { password: testEnv.OWNER_PASSWORD })).statusCode).toBe(429);
});
