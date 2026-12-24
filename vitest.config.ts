import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // Браузерные тесты запускает Playwright, не vitest
    exclude: [...configDefaults.exclude, 'tests/e2e/**'],
  },
});
