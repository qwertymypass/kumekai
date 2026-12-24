import type { FastifyError, FastifyPluginAsync, FastifyRequest } from 'fastify';
import { isbot } from 'isbot';
import {
  listProjects,
  projectByPublicKey,
  projectBySecretKey,
  type Project,
} from '../catalog/projects.js';
import { tx, type Db } from '../db.js';
import { rateLimiter, REQUESTS_PER_MINUTE } from './limits.js';
import { cleanPath, cleanProps, cleanText, findPii, isPersonalUserId } from './sanitize.js';
import {
  envelopeSchema,
  EVENT_NAME,
  eventSchema,
  IDENTIFY,
  MAX_BODY_BYTES,
  MAX_EVENT_BYTES,
  MAX_USER_ID,
} from './schema.js';
import { sourceOf } from './source.js';
import { recordIssues, storeEvents, type Issue, type StoredEvent } from './store.js';

const PATH = '/api/events';
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

type Rejected = { index: number; reason: string };

function deviceOf(agent: string): string {
  if (/iPad|Tablet|Silk/.test(agent) || (/Android/.test(agent) && !/Mobile/.test(agent))) {
    return 'tablet';
  }
  return /Mobi|iPhone|iPod/.test(agent) ? 'mobile' : 'desktop';
}

// порядок важен: почти все браузеры называют себя ещё и Chrome с Safari
const BROWSERS: [RegExp, string][] = [
  [/YaBrowser\//, 'yandex'],
  [/Edg(e|A|iOS)?\//, 'edge'],
  [/OPR\/|SamsungBrowser\//, 'other'],
  [/Firefox\/|FxiOS\//, 'firefox'],
  [/Chrome\/|CriOS\//, 'chrome'],
  [/Version\/\S+ .*Safari\//, 'safari'],
];
const browserOf = (agent: string) => BROWSERS.find(([pattern]) => pattern.test(agent))?.[1] ?? 'other';

type Context = {
  project: Project;
  fromServer: boolean;
  receivedAt: Date;
  sentAt: number;
  agent: string;
};

function tooLarge(raw: unknown): boolean {
  try {
    return Buffer.byteLength(JSON.stringify(raw)) > MAX_EVENT_BYTES;
  } catch {
    // на очень глубокой вложенности JSON.stringify переполняет стек
    return true;
  }
}

/** Проверяет и очищает одно событие. Замечания складывает в issues. */
function prepare(raw: unknown, context: Context, issues: Issue[]): StoredEvent | { reason: string } {
  const { project, fromServer, receivedAt, sentAt, agent } = context;
  const rawName = (raw as { name?: unknown } | null)?.name;
  const validName = typeof rawName === 'string' && EVENT_NAME.test(rawName);
  // неверное имя в ingest_issues не пишется: в нём может быть что угодно
  const eventName = validName ? rawName : '';
  const reject = (reason: string) => {
    issues.push({ reason, eventName, propName: '' });
    return { reason };
  };

  if (tooLarge(raw)) return reject('too_large');
  if (typeof rawName === 'string' && !validName) return reject('bad_name');
  const parsed = eventSchema.safeParse(raw);
  if (!parsed.success) return reject('invalid_event');
  const event = parsed.data;
  if (fromServer && event.name === IDENTIFY) return reject('reserved_name');

  const userId = event.userId === undefined ? null : cleanText(event.userId, Infinity);
  if (userId !== null && (!userId || userId.length > MAX_USER_ID || isPersonalUserId(userId))) {
    return reject('bad_user_id');
  }
  if (fromServer && userId === null) return reject('no_user');
  if (!fromServer && !(event.visitorId && event.sessionId)) return reject('no_visitor');
  if (event.name === IDENTIFY && userId === null) return reject('bad_user_id');

  // часы посетителя могут врать: берётся разница между событием и отправкой
  const skew = fromServer ? 0 : receivedAt.getTime() - sentAt;
  // будущего не бывает ни у кого, прошлое сервера остаётся как прислано
  const ts = Math.min(event.ts + skew, receivedAt.getTime());
  if (!fromServer && receivedAt.getTime() - ts > MAX_AGE_MS) return reject('too_old');

  const { props, dropped } = cleanProps(event.props ?? {});
  for (const { reason, propName } of dropped) issues.push({ reason, eventName, propName });
  for (const [key, value] of Object.entries(event.utm ?? {})) {
    const reason = findPii(value);
    if (reason) issues.push({ reason, eventName, propName: `utm_${key}` });
  }

  return {
    id: event.id.toLowerCase(),
    name: event.name,
    ts: new Date(ts),
    receivedAt,
    visitorId: event.visitorId?.toLowerCase() ?? null,
    sessionId: event.sessionId?.toLowerCase() ?? null,
    userId,
    path: event.path ? cleanPath(event.path) : null,
    device: fromServer ? null : deviceOf(agent),
    browser: fromServer ? null : browserOf(agent),
    props,
    firstSource: fromServer
      ? undefined
      : sourceOf({ utm: event.utm, referrer: event.referrer, origins: project.origins }),
  };
}

function parseEnvelope(body: unknown) {
  try {
    return envelopeSchema.safeParse(JSON.parse(body as string)).data;
  } catch {
    // текст ошибки разбора цитирует присланное, поэтому он никуда не идёт
    return undefined;
  }
}

export const ingestRoutes: FastifyPluginAsync<{ db: Db; now: () => Date }> = async (
  app,
  { db, now },
) => {
  const allow = rateLimiter(REQUESTS_PER_MINUTE);

  // тело разбирается в обработчике; text/plain нужен sendBeacon
  app.removeAllContentTypeParsers();
  app.addContentTypeParser(
    ['application/json', 'text/plain'],
    { parseAs: 'string' },
    (_request, body, done) => done(null, body),
  );

  // origin, уже подтверждённые базой: чтобы и ответ 503 был виден скрипту
  const confirmed = new Set<string>();
  const allowedOrigin = async (request: FastifyRequest): Promise<string | null> => {
    const { origin } = request.headers;
    if (!origin) return null;
    try {
      const projects = await listProjects(db);
      if (!projects.some((project) => project.origins.includes(origin))) return null;
      confirmed.add(origin);
      return origin;
    } catch {
      // сама ошибка базы всплывёт в обработчике запроса
      return confirmed.has(origin) ? origin : null;
    }
  };

  app.addHook('onRequest', async (request, reply) => {
    const origin = await allowedOrigin(request);
    if (origin) reply.header('access-control-allow-origin', origin).header('vary', 'Origin');
  });

  app.setErrorHandler<FastifyError>((error, request, reply) => {
    const status = error.statusCode ?? 500;
    if (status < 500) {
      return reply.code(status).send({ error: status === 413 ? 'too_large' : 'bad_request' });
    }
    // 503: браузер сохранит пачку и повторит
    request.log.error({ err: error }, 'события не приняты');
    return reply.code(503).send({ error: 'unavailable' });
  });

  app.options(PATH, async (_request, reply) => {
    if (reply.hasHeader('access-control-allow-origin')) {
      reply
        .header('access-control-allow-methods', 'POST')
        .header('access-control-allow-headers', 'content-type')
        .header('access-control-max-age', '86400');
    }
    return reply.code(204).send();
  });

  app.post(PATH, { bodyLimit: MAX_BODY_BYTES }, async (request, reply) => {
    const receivedAt = now();
    const envelope = parseEnvelope(request.body);
    const { authorization, origin } = request.headers;
    if (!envelope || (authorization === undefined && envelope.key === undefined)) {
      return reply.code(400).send({ error: 'bad_request' });
    }

    const fromServer = authorization !== undefined;
    const secretKey = /^Bearer (\S+)$/.exec(authorization ?? '')?.[1];
    const project = fromServer
      ? secretKey && (await projectBySecretKey(db, secretKey))
      : await projectByPublicKey(db, envelope.key!);
    if (!project) return reply.code(401).send({ error: 'unknown_key' });
    if (!fromServer && !(origin && project.origins.includes(origin))) {
      // самая частая ошибка подключения: www, порт или http вместо https. Адрес виден владельцу
      const known = origin && origin.length <= 100 && URL.canParse(origin) && new URL(origin).origin === origin;
      if (known && !isbot(request.headers['user-agent'] ?? '') && allow(`${project.id} ${request.ip}`, receivedAt.getTime())) {
        const issue = { reason: 'origin_not_allowed', eventName: '', propName: origin };
        await tx(db, (client) => recordIssues(client, project.id, [issue]));
      }
      return reply.code(403).send({ error: 'origin_not_allowed' });
    }
    if (!allow(`${project.id} ${request.ip}`, receivedAt.getTime())) {
      return reply.code(429).send({ error: 'rate_limited' });
    }

    // только для браузера: HTTP-клиент сервера сайта тоже похож на бота
    const agent = request.headers['user-agent'] ?? '';
    if (!fromServer && isbot(agent)) {
      return reply.code(202).send({ accepted: 0, duplicates: 0, rejected: [] });
    }

    const context = { project, fromServer, receivedAt, sentAt: envelope.sentAt, agent };
    const events: StoredEvent[] = [];
    const indexes = new Map<StoredEvent, number>();
    const rejected: Rejected[] = [];
    const issues: Issue[] = [];
    envelope.events.forEach((raw, index) => {
      const result = prepare(raw, context, issues);
      if ('reason' in result) {
        rejected.push({ index, reason: result.reason });
      } else {
        events.push(result);
        indexes.set(result, index);
      }
    });

    const { accepted, duplicates } = await tx(db, async (client) => {
      const stored = await storeEvents(client, project, events, { fromServer });
      for (const { event, reason } of stored.rejected) {
        rejected.push({ index: indexes.get(event)!, reason });
        issues.push({ reason, eventName: event.name, propName: '' });
      }
      await recordIssues(client, project.id, issues);
      return stored;
    });
    rejected.sort((a, b) => a.index - b.index);
    return reply.code(202).send({ accepted, duplicates, rejected });
  });
};
