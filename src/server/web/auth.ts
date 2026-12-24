import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { hashKey } from '../catalog/tokens.js';
import type { Db } from '../db.js';

const COOKIE = 'aa_session';
const SESSION_DAYS = 30;
const MAX_FAILURES = 10;
const FAILURE_WINDOW_MS = 15 * 60_000;

const sha = (value: string) => createHash('sha256').update(value).digest();

/** Вход владельца: один пароль, сессии в базе в виде хеша. */
export function ownerAuth({ db, password, publicUrl, now }: {
  db: Db;
  password: string;
  publicUrl: string;
  now: () => Date;
}) {
  const secure = publicUrl.startsWith('https:') ? '; Secure' : '';
  const origin = new URL(publicUrl).origin;
  const failures = new Map<string, number[]>();
  // пароль входит в хеш: после его смены прежние сессии не действуют
  const sessionHash = (token: string) => hashKey(`${token}\n${password}`);

  const tokenOf = (request: FastifyRequest) =>
    new RegExp(`(?:^|;\\s*)${COOKIE}=([\\w-]+)`).exec(request.headers.cookie ?? '')?.[1];
  const setCookie = (reply: FastifyReply, value: string, maxAge: number) =>
    reply.header(
      'set-cookie',
      `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`,
    );
  const recent = (ip: string) => {
    const from = now().getTime() - FAILURE_WINDOW_MS;
    const times = (failures.get(ip) ?? []).filter((at) => at > from);
    if (times.length > 0) failures.set(ip, times);
    else failures.delete(ip);
    return times;
  };

  return {
    /** Изменяющий запрос принимается только со страниц самого сервиса. */
    sameOrigin: (request: FastifyRequest) => request.headers.origin === origin,

    async login(request: FastifyRequest, reply: FastifyReply, attempt: unknown) {
      const times = recent(request.ip);
      if (times.length >= MAX_FAILURES) {
        return reply.code(429).send({ error: 'Слишком много попыток, подождите 15 минут' });
      }
      // хеши одной длины: время сравнения не выдаёт, сколько знаков совпало
      if (typeof attempt !== 'string' || !timingSafeEqual(sha(attempt), sha(password))) {
        if (failures.size > 10_000) failures.clear();
        failures.set(request.ip, [...times, now().getTime()]);
        return reply.code(401).send({ error: 'Неверный пароль' });
      }
      failures.delete(request.ip);
      const token = randomBytes(32).toString('base64url');
      await db.query('delete from web_sessions where expires_at < $1', [now()]);
      await db.query(
        `insert into web_sessions (token_hash, expires_at)
         values ($1, $2::timestamptz + interval '${SESSION_DAYS} days')`,
        [sessionHash(token), now()],
      );
      return setCookie(reply, token, SESSION_DAYS * 86_400).send({ ok: true });
    },

    async logout(request: FastifyRequest, reply: FastifyReply) {
      const token = tokenOf(request);
      if (token) await db.query('delete from web_sessions where token_hash = $1', [sessionHash(token)]);
      return setCookie(reply, '', 0).send({ ok: true });
    },

    async signedIn(request: FastifyRequest): Promise<boolean> {
      const token = tokenOf(request);
      if (!token) return false;
      const { rowCount } = await db.query(
        'select 1 from web_sessions where token_hash = $1 and expires_at > $2',
        [sessionHash(token), now()],
      );
      return !!rowCount;
    },
  };
}
