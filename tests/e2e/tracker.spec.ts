import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { expect, test } from '@playwright/test';
import { createProject } from '../../src/server/catalog/projects.js';
import { siteSnippet } from '../../src/tracker/stub.js';
import { testApp } from '../helpers.js';

let service: Awaited<ReturnType<typeof testApp>>;
let site: Server;
let origin: string;
let html = '';
test.beforeEach(async () => {
  service = await testApp();
  const host = await service.app.listen({ port: 0, host: '127.0.0.1' });
  site = createServer((_request, response) => {
    response.setHeader('content-type', 'text/html');
    response.end(html);
  });
  await new Promise<void>((done) => site.listen(0, '127.0.0.1', done));
  origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  const { project } = await createProject(service.db, { name: 'Сайт', slug: 'site', origins: [origin] });
  html = `<!doctype html><head>${siteSnippet(host, project.publicKey)}
    <script>aa.track('early', { n: 1 })</script></head><body style="height:4000px">текст</body>`;
});
test.afterEach(async () => {
  site.close();
  await service.close();
});

const events = async () =>
  (await service.db.query('select name, path, props, visitor_id from events order by ts, name')).rows;
const names = async () => (await events()).map((e) => e.name);

test('события до загрузки, переходы, уход и секреты в адресе', async ({ page }) => {
  const bodies: string[] = [];
  page.on('request', (r) => bodies.push(r.postData() ?? ''));
  await page.goto(`${origin}/reset?token=SECRET123&utm_source=vk`);
  await page.evaluate(() => {
    scrollTo(0, 5000);
    history.pushState({}, '', '/b?x=1');
    history.replaceState({}, '', '/b?x=2');
  });
  // уход на другую страницу отправляет всё накопленное
  await page.goto('about:blank');
  await expect.poll(names).toContain('early');
  const all = await events();
  expect(all.filter((e) => e.name === 'page_view').map((e) => e.path)).toEqual(['/reset', '/b']);
  expect(all.find((e) => e.name === 'page_leave' && e.path === '/reset').props).toMatchObject({ seconds: 0 });
  expect(all.some((e) => e.name === 'page_leave' && e.path === '/b')).toBe(true);
  expect(bodies.join('')).not.toContain('SECRET123');
  expect((await service.db.query('select source from visitors')).rows).toEqual([{ source: 'ВКонтакте' }]);
});

test('localStorage запрещён: сайт работает, события идут', async ({ page }) => {
  const errors: Error[] = [];
  page.on('pageerror', (error) => errors.push(error));
  await page.addInitScript(() =>
    Object.defineProperty(window, 'localStorage', { get: () => { throw new Error('запрещено'); } }),
  );
  await page.goto(origin);
  await expect.poll(names, { timeout: 8000 }).toContain('page_view');
  expect(errors).toEqual([]);
});

test('сервис лежал и поднялся: событие одно, после reset другой посетитель', async ({ page }) => {
  let failed = 0;
  await page.route('**/api/events', (route) => (failed++ === 0 ? route.fulfill({ status: 503 }) : route.continue()));
  await page.goto(origin);
  await page.evaluate(() => {
    const { aa } = window as unknown as { aa: { reset(): void; track(name: string): void } };
    aa.reset();
    aa.track('later');
  });
  await expect.poll(names, { timeout: 15_000 }).toContain('later');
  const all = await events();
  expect(all.filter((e) => e.name === 'early')).toHaveLength(1);
  expect(all.find((e) => e.name === 'later').visitor_id).not.toBe(all.find((e) => e.name === 'early').visitor_id);
});

test('содержимое догрузилось позже: без прокрутки страница не прочитана', async ({ page }) => {
  html = html.replace('height:4000px', 'height:100px');
  await page.goto(origin);
  await page.waitForTimeout(700);
  await page.evaluate(() => (document.body.style.height = '10000px'));
  await page.waitForTimeout(100);
  await page.goto('about:blank');
  await expect.poll(names).toContain('page_leave');
  expect((await events()).find((e) => e.name === 'page_leave').props.scroll).toBeLessThan(20);
});

test('data-mask сводит динамические сегменты к шаблону до отправки', async ({ page }) => {
  html = html.replace('data-key=', 'data-mask="/chat/:id,/shared/:id" data-key=');
  const bodies: string[] = [];
  page.on('request', (r) => bodies.push(r.postData() ?? ''));
  await page.goto(`${origin}/chat/secretChatId1`);
  await page.evaluate(() => {
    history.pushState({}, '', '/chat/secretChatId2');
    history.pushState({}, '', '/shared/shareToken99/');
  });
  await page.goto('about:blank');
  await expect.poll(() => events().then((all) => all.filter((e) => e.name === 'page_view').length)).toBe(2);
  const views = (await events()).filter((e) => e.name === 'page_view').map((e) => e.path);
  expect(views).toEqual(['/chat/:id', '/shared/:id']);
  expect(bodies.join('')).not.toContain('secretChatId1');
  expect(bodies.join('')).not.toContain('secretChatId2');
  expect(bodies.join('')).not.toContain('shareToken99');
});

test('размер', () => expect(gzipSync(readFileSync('dist/a.js')).length).toBeLessThanOrEqual(5 * 1024));
