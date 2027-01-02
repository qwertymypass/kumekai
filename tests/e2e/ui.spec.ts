import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from '@playwright/test';
import { loadConfig } from '../../src/server/config.js';
import { buildApp } from '../../src/server/app.js';
import { createProject } from '../../src/server/catalog/projects.js';
import { saveReport } from '../../src/server/reports/store.js';
import { testDb, testEnv } from '../helpers.js';

test('отчёт с чужой разметкой безопасен, токен показан один раз', async ({ page }) => {
  const { db, close } = await testDb();
  // адрес сервиса известен заранее: с ним сверяется Origin
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const url = `http://127.0.0.1:${port}`;
  const app = await buildApp({ db, config: { ...loadConfig(testEnv), publicUrl: url }, logger: false });
  await app.listen({ port, host: '127.0.0.1' });
  try {
    const { project } = await createProject(db, { name: 'Сайт', slug: 'site', origins: ['https://a.ru'] });
    await saveReport({ db, project, now: new Date() }, { name: 'Codex', kind: 'codex' }, {
      title: 'Рост 37%',
      summary: 'Суть',
      body: '<img src=x onerror=alert(1)> [нажми](javascript:alert(1)) www.evil.com ![k](https://evil.example/p.png)',
    });
    let dialogs = 0;
    page.on('dialog', (d) => (dialogs++, d.dismiss()));
    await page.goto(url);
    await page.getByLabel('Пароль').fill(testEnv.OWNER_PASSWORD);
    await page.getByRole('button', { name: 'Войти' }).click();
    const doc = page.locator('.doc');
    await expect(doc.getByRole('heading', { level: 1 })).toHaveText('Рост 37%');
    await expect(doc).toContainText('Есть числа без источника: 37%');
    await expect(doc).toContainText('<img src=x onerror=alert(1)>');
    expect(await doc.locator('a, img').count()).toBe(0);
    expect(dialogs).toBe(0);

    await page.getByRole('link', { name: 'Настройки' }).click();
    await page.getByText('Создать токен вручную').click();
    await page.getByRole('button', { name: 'Создать токен' }).click();
    const token = await page.locator('.once pre').first().innerText();
    expect(token).toMatch(/^aa_/);
    await page.reload();
    await expect(page.getByRole('button', { name: 'Отозвать' })).toBeVisible();
    expect(await page.content()).not.toContain(token);
  } finally {
    await app.close();
    await close();
  }
});

test('подключение: команда для агентов, новый проект и первое событие', async ({ page, context }) => {
  test.setTimeout(60_000);
  const { db, close } = await testDb();
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const url = `http://127.0.0.1:${port}`;
  const app = await buildApp({ db, config: { ...loadConfig(testEnv), publicUrl: url }, logger: false });
  await app.listen({ port, host: '127.0.0.1' });
  const home = await mkdtemp(join(tmpdir(), 'aa-home-'));
  let html = '';
  const site = createServer((_request, response) => response.setHeader('content-type', 'text/html').end(html));
  await new Promise<void>((done) => site.listen(0, done));
  const sitePort = (site.address() as AddressInfo).port;
  const shot = (name: string) =>
    process.env.SHOTS ? page.screenshot({ path: join(process.env.SHOTS, `${name}.png`), fullPage: true }) : undefined;
  const run = (command: string) =>
    promisify(execFile)('sh', ['-c', command], { env: { PATH: process.env.PATH, HOME: home, npm_config_cache: join(home, 'npm') } });
  const token = async () =>
    JSON.parse(await readFile(join(home, '.claude.json'), 'utf8')).mcpServers.kumekai.headers.Authorization as string;
  const works = async (authorization: string) =>
    (await fetch(`${url}/mcp`, {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })).status;
  try {
    await mkdir(join(home, '.claude'));
    await mkdir(join(home, '.codex'));
    await writeFile(join(home, '.codex/config.toml'), 'model = "x"\n');
    await page.goto(url);
    await page.getByLabel('Пароль').fill(testEnv.OWNER_PASSWORD);
    await page.getByRole('button', { name: 'Войти' }).click();

    await page.getByLabel('Название').fill('Мой сайт');
    await page.getByLabel('Адрес в сервисе').fill('my-site');
    await page.getByLabel('Адреса сайта').fill(`http://127.0.0.1:${sitePort}`);
    await page.getByRole('button', { name: 'Создать проект' }).click();
    await expect(page.getByRole('heading', { name: 'Подключение «Мой сайт»' })).toBeVisible();
    await expect(page.getByText(/ANALYTICS_SECRET_KEY=sk_[\w-]{20,}/)).toBeVisible();
    await expect(page.getByText('Ждём первое событие')).toBeVisible();

    await page.getByRole('button', { name: 'Подключить агентов' }).click();
    const shown = (index: number) => page.locator('.connect pre').nth(index).innerText();
    expect(await shown(0)).toBe(`curl -fsSL '${url}/install' | sh`);
    const code = await shown(1);
    expect(code).toMatch(/^[2-9A-Z]{4}-[2-9A-Z]{4}$/);
    await shot('setup-agent');
    await page.getByText('Windows и запуск без вопросов').click();
    const command = await shown(3);
    const { stdout } = await run(command);
    const first = await token();
    expect(stdout).not.toContain(first.slice('Bearer '.length));
    expect(await works(first)).toBe(200);
    expect(await readFile(join(home, '.codex/config.toml'), 'utf8')).toContain('[mcp_servers.kumekai]');
    expect(existsSync(join(home, '.claude/skills/analytics-setup/templates/server.ts'))).toBe(true);
    expect(existsSync(join(home, '.config/opencode'))).toBe(false);
    await expect(page.getByText('Подключены: Claude Code, Codex')).toBeVisible();
    await shot('setup-joined');
    // код одноразовый, настройки при отказе целы
    await expect(run(command)).rejects.toThrow('Код не подошёл');
    expect(await token()).toBe(first);

    // повтор через npx заменяет токены, а не копит их
    await page.getByRole('button', { name: 'Новый код' }).click();
    await expect(page.locator('.connect pre').nth(1)).not.toHaveText(code);
    // регистр и дефис при вводе кода не важны
    await run(`${await shown(2)} --code ${(await shown(1)).replace('-', '').toLowerCase()}`);
    expect(await token()).not.toBe(first);
    expect(await works(first)).toBe(401);
    expect(await works(await token())).toBe(200);
    await run(`curl -fsSL ${url}/install | sh -s -- uninstall`);
    expect(await readFile(join(home, '.codex/config.toml'), 'utf8')).toBe('model = "x"\n');

    await page.getByRole('button', { name: 'Вручную' }).click();
    html = `<!doctype html><head>${await page.locator('.guide pre').first().innerText()}</head><body>Сайт</body>`;
    await shot('setup-hand');
    const visitor = await context.newPage();
    await visitor.goto(`http://localhost:${sitePort}/`);
    await expect(page.getByText(`Сайт http://localhost:${sitePort} отправляет события`)).toBeVisible({ timeout: 15_000 });
    await shot('setup-foreign');
    await page.getByRole('button', { name: 'Добавить этот адрес' }).click();
    await expect(page.getByText('Сохранено')).toBeVisible();
    await visitor.goto(`http://localhost:${sitePort}/again`);
    await expect(page.getByText('Сайт подключён')).toBeVisible({ timeout: 15_000 });
    await shot('setup-done');
    await page.getByRole('link', { name: 'Открыть обзор' }).click();
    await expect(page.getByRole('heading', { name: 'Посетители' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Источники' })).toBeVisible();
    await page.goto(`${url}/settings`);
    await shot('settings');
  } finally {
    site.close();
    site.closeAllConnections();
    await app.close();
    await close();
    await rm(home, { recursive: true, force: true });
  }
});
