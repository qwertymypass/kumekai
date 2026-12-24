import { readFile } from 'node:fs/promises';
import type { FastifyPluginAsync } from 'fastify';

// и из src/server, и из dist/server собранные файлы лежат в dist рядом
const DIST = new URL('../../dist/', import.meta.url);

/** Скрипт для сайта. Собирается командой npm run build:tracker. */
export const trackerRoute: FastifyPluginAsync = async (app) => {
  let script: Buffer | undefined;
  app.get('/a.js', async (request, reply) => {
    try {
      script ??= await readFile(new URL('a.js', DIST));
    } catch {
      request.log.error('dist/a.js нет: выполните npm run build:tracker');
      return reply.code(404).send({ error: 'not_built' });
    }
    return reply
      .header('content-type', 'text/javascript; charset=utf-8')
      .header('cache-control', 'public, max-age=3600')
      .header('cross-origin-resource-policy', 'cross-origin')
      .send(script);
  });
};
