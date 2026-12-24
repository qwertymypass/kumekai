import type { FastifyPluginAsync } from 'fastify';
import { projectBySecretKey } from '../catalog/projects.js';
import type { Db } from '../db.js';
import { rateLimiter, REQUESTS_PER_MINUTE } from '../ingest/limits.js';
import { cleanText } from '../ingest/sanitize.js';
import { deleteUser } from './store.js';

export const peopleRoutes: FastifyPluginAsync<{ db: Db; now: () => Date }> = async (
  app,
  { db, now },
) => {
  const allow = rateLimiter(REQUESTS_PER_MINUTE);

  app.delete<{ Params: { userId: string } }>('/api/users/:userId', async (request, reply) => {
    const secretKey = /^Bearer (\S+)$/.exec(request.headers.authorization ?? '')?.[1];
    const project = secretKey && (await projectBySecretKey(db, secretKey));
    if (!project) return reply.code(401).send({ error: 'unknown_key' });
    if (!allow(`${project.id} ${request.ip}`, now().getTime())) {
      return reply.code(429).send({ error: 'rate_limited' });
    }
    const { userId } = request.params;
    if (!cleanText(userId, Infinity)) return reply.code(400).send({ error: 'bad_request' });
    // ответ одинаков по форме, был такой человек или нет
    return deleteUser(db, project.id, userId, now());
  });
};
