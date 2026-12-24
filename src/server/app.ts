import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import type { Config } from './config.js';
import type { Db } from './db.js';

export type Deps = {
  db: Db;
  config: Config;
  now?: () => Date;
  /** false выключает журнал, stream перенаправляет его. Нужно тестам. */
  logger?: false | { stream: { write(line: string): void } };
};

// IP и параметры адреса в журнал не пишутся
const serializers = {
  req: (request: FastifyRequest) => ({
    method: request.method,
    path: request.url.split('?', 1)[0],
  }),
};

export async function buildApp({ db, config, logger }: Deps): Promise<FastifyInstance> {
  const app = Fastify({
    trustProxy: config.trustProxy,
    logger: logger === false ? false : { ...logger, serializers },
  });

  // стандартный обработчик пишет в журнал адрес целиком, вместе с параметрами
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: 'not_found' }));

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
