import Fastify, { type FastifyError, type FastifyInstance, type FastifyRequest } from 'fastify';
import pg from 'pg';
import type { Config } from './config.js';
import { ConnectCodes, connectRoutes } from './connect.js';
import type { Db } from './db.js';
import { ingestRoutes } from './ingest/routes.js';
import { MAX_USER_ID } from './ingest/schema.js';
import { mcpRoutes } from './mcp/routes.js';
import { peopleRoutes } from './people/routes.js';
import { sendPage, webFiles } from './web-files.js';
import { webApi } from './web/api.js';

export type Deps = {
  db: Db;
  config: Config;
  now?: () => Date;
  /** false выключает журнал, stream перенаправляет его. Нужно тестам. */
  logger?: false | { stream: { write(line: string): void } };
};

// Тексты ошибок разбора и базы цитируют присланное, поэтому в журнал идут только их тип и код
function safeError(error: FastifyError) {
  const type = error.constructor.name;
  const { code, statusCode = 500 } = error;
  // pino ждёт message и stack всегда, скрытые остаются пустыми
  const hidden = { type, code, message: '', stack: '' };
  if (error instanceof pg.DatabaseError) {
    const { table, constraint, routine } = error;
    return { ...hidden, table, constraint, routine };
  }
  if (error instanceof SyntaxError || statusCode < 500) return hidden;
  return { ...hidden, message: error.message, stack: error.stack ?? '' };
}

// IP, параметры и сам адрес в журнал не пишутся: в пути бывают номера людей и токены
const serializers = {
  req: (request: FastifyRequest) => ({
    method: request.method,
    // шаблон маршрута; у неизвестного адреса его нет
    path: request.routeOptions?.url,
  }),
  err: safeError,
};

export async function buildApp({
  db,
  config,
  logger,
  now = () => new Date(),
}: Deps): Promise<FastifyInstance> {
  const app = Fastify({
    // один прокси перед сервисом: остальное в X-Forwarded-For мог вписать сам посетитель
    trustProxy: config.trustProxy && ((_address: string, hop: number) => hop === 0),
    // номер человека стоит в адресе удаления; служебный знак там занимает три
    routerOptions: { maxParamLength: MAX_USER_ID * 3 },
    logger: logger === false ? false : { ...logger, serializers },
  });

  // стандартный обработчик пишет в журнал адрес целиком, вместе с параметрами
  app.setNotFoundHandler((request, reply) =>
    // адреса экранов разбирает сам интерфейс
    request.method === 'GET' && !/^\/(api|ui|mcp|assets)(\/|$)/.test(request.url)
      ? sendPage(request, reply)
      : reply.code(404).send({ error: 'not_found' }),
  );

  // стандартный обработчик повторяет текст ошибки в сообщении журнала
  app.setErrorHandler<FastifyError>((error, request, reply) => {
    const status = error.statusCode && error.statusCode >= 400 ? error.statusCode : 500;
    request.log[status < 500 ? 'info' : 'error']({ err: error }, 'запрос не выполнен');
    return reply.code(status).send({ error: status < 500 ? 'bad_request' : 'internal' });
  });

  await app.register(ingestRoutes, { db, now });
  await app.register(peopleRoutes, { db, now });

  await app.register(mcpRoutes, { db, now, publicUrl: config.publicUrl });

  const codes = new ConnectCodes(now);
  await app.register(webFiles);
  await app.register(connectRoutes, { db, codes, publicUrl: config.publicUrl });
  await app.register(webApi, { db, config, codes, now });

  app.get('/api/health', async (request, reply) => {
    try {
      await db.query('select 1');
      return { ok: true };
    } catch (error) {
      request.log.error({ err: error }, 'база недоступна');
      return reply.code(503).send({ ok: false });
    }
  });

  return app;
}
