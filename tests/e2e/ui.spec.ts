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
