import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  root: 'src/ui',
  plugins: [react()],
  // встроенных скриптов на странице нет: их запрещает политика содержимого
  build: { outDir: '../../dist/ui', emptyOutDir: true, modulePreload: { polyfill: false } },
});
