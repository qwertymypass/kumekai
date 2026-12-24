import { z } from 'zod';

export const MAX_BODY_BYTES = 256 * 1024;
export const MAX_EVENT_BYTES = 32 * 1024;
export const MAX_BATCH = 50;
export const EVENT_NAME = /^[a-z][a-z0-9_]{0,63}$/;
export const MAX_USER_ID = 200;
/** Служебное имя: создаёт связь посетителя с аккаунтом и не хранится. */
export const IDENTIFY = 'identify';

// конец 9999 года: дальше время не записать ни строкой ISO, ни в базу без сюрпризов
const MAX_TS = 253_402_300_799_999;

export const envelopeSchema = z.object({
  key: z.string().optional(),
  sentAt: z.number(),
  events: z.array(z.unknown()).max(MAX_BATCH),
});

// события разбираются по одному: ошибка в одном не должна ронять пачку
export const eventSchema = z.object({
  // не z.uuid(): досылка строит ID из номеров, биты версии в них любые
  id: z.guid(),
  name: z.string(),
  ts: z.number().min(0).max(MAX_TS),
  visitorId: z.guid().optional(),
  sessionId: z.guid().optional(),
  userId: z.string().optional(),
  path: z.string().optional(),
  referrer: z.string().optional(),
  utm: z
    .object({
      source: z.string().optional(),
      medium: z.string().optional(),
      campaign: z.string().optional(),
    })
    .optional(),
  props: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
});

export type IncomingEvent = z.infer<typeof eventSchema>;
