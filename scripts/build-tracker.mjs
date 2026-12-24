import { mkdirSync } from 'node:fs';
import { build } from 'esbuild';

mkdirSync('dist', { recursive: true });
await build({
  entryPoints: ['src/tracker/index.ts'],
  outfile: 'dist/a.js',
  bundle: true,
  minify: true,
  target: 'es2019',
  // ошибка при запуске тоже остаётся внутри
  banner: { js: 'try{' },
  footer: { js: '}catch(e){}' },
});
