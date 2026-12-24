import { defineConfig } from '@playwright/test';

// headless Chrome сервис считает ботом. Имя задаётся при запуске: на запросы закрывающейся
// страницы настройка userAgent не действует
const userAgent =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36';

export default defineConfig({
  testDir: 'tests/e2e',
  fullyParallel: true,
  use: { launchOptions: { args: [`--user-agent=${userAgent}`] } },
});
