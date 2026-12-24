import { readFile } from 'node:fs/promises';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';

// и из src/server, и из dist/server собранные файлы лежат в dist рядом
const DIST = new URL('../../dist/', import.meta.url);

const TYPES: Record<string, string> = {
  js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  woff2: 'font/woff2',
};

const file = (path: string) => readFile(new URL(path, DIST)).catch(() => null);

/** Страница интерфейса: одна на все адреса. */
export async function sendPage(request: FastifyRequest, reply: FastifyReply) {
  const page = await file('ui/index.html');
  if (!page) {
    request.log.warn('интерфейс не собран: выполните npm run build');
    return reply.code(404).send({ error: 'not_found' });
  }
  return reply
    .header('content-type', 'text/html; charset=utf-8')
    .header('cache-control', 'no-cache')
    .header(
      'content-security-policy',
      "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    )
    .header('x-content-type-options', 'nosniff')
    // адрес отчёта не уходит на сайты, на которые ссылается его текст
    .header('referrer-policy', 'same-origin')
    .send(page);
}

/** Скрипт для сайта и файлы интерфейса. Собираются командой npm run build. */
export const webFiles: FastifyPluginAsync = async (app) => {
  app.get('/a.js', async (request, reply) => {
    const script = await file('a.js');
    if (!script) {
      request.log.error('dist/a.js нет: выполните npm run build:tracker');
      return reply.code(404).send({ error: 'not_built' });
    }
    return reply
      .header('content-type', TYPES.js!)
      .header('cache-control', 'public, max-age=3600')
      .header('cross-origin-resource-policy', 'cross-origin')
      .send(script);
  });

  app.get<{ Params: { name: string } }>('/assets/:name', async ({ params }, reply) => {
    // только имя файла: ни папок, ни «..»
    const type = /^[\w-]+(?:\.[\w-]+)*\.(\w+)$/.exec(params.name)?.[1];
    const found = type && TYPES[type] ? await file(`ui/assets/${params.name}`) : null;
    if (!found) return reply.code(404).send({ error: 'not_found' });
    // в имени есть хеш содержимого
    return reply
      .header('content-type', TYPES[type!]!)
      .header('cache-control', 'public, max-age=31536000, immutable')
      .send(found);
  });
};
