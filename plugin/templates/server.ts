/**
 * События с сервера сайта: регистрация, оплата и всё, что нельзя терять из-за блокировщиков.
 * Нужны ANALYTICS_URL и ANALYTICS_SECRET_KEY. Без них функции ничего не делают.
 * Ошибок не бросает: сайт работает так, будто аналитики нет.
 */
import { createHash } from 'node:crypto';

type ServerEvent = {
  /** Постоянный ID из eventId(): повторная отправка не создаст второе событие. */
  id: string;
  name: string;
  /** Внутренний номер пользователя, не почта. */
  userId: string;
  ts?: Date;
  props?: Record<string, string | number | boolean>;
};

const NAMESPACE = Buffer.from('6f1c1f0e6a0b4c579a553d1f6d0b7a10', 'hex');
const TIMEOUT_MS = 3000;
const RETRY_AFTER_MS = [500, 2000];

/** UUID v5 от «вид:ключ», например eventId('payment', payment.id). */
export function eventId(kind: string, key: string): string {
  const hash = createHash('sha1').update(NAMESPACE).update(`${kind}:${key}`).digest().subarray(0, 16);
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  return hash.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

/** false, если запрос так и не прошёл. */
async function call(path: string, method: string, body?: unknown): Promise<boolean> {
  const url = process.env.ANALYTICS_URL;
  const key = process.env.ANALYTICS_SECRET_KEY;
  if (!url || !key) return true;
  let problem = '';
  for (let attempt = 0; attempt <= RETRY_AFTER_MS.length; attempt++) {
    if (attempt > 0) await new Promise((done) => setTimeout(done, RETRY_AFTER_MS[attempt - 1]));
    try {
      const response = await fetch(new URL(path, url), {
        method,
        headers: {
          authorization: `Bearer ${key}`,
          ...(body !== undefined && { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (response.ok) {
        const { rejected } = (await response.json()) as { rejected?: { reason: string }[] };
        if (rejected?.length) console.warn(`Аналитика отклонила событие: ${rejected[0]!.reason}`);
        return true;
      }
      problem = `ответ ${response.status}`;
      // неверный ключ или запрос повтор не исправит
      if (response.status < 500 && response.status !== 429) break;
    } catch (error) {
      problem = error instanceof Error ? error.name : 'ошибка сети';
    }
  }
  console.warn(`Аналитика недоступна: ${problem}`);
  return false;
}

export async function sendServerEvent({ id, name, userId, ts = new Date(), props }: ServerEvent): Promise<void> {
  await call('/api/events', 'POST', {
    sentAt: Date.now(),
    events: [{ id, name, userId, ts: ts.getTime(), ...(props && { props }) }],
  });
}

/** Стирает все события человека. Вызывать при удалении аккаунта. */
export async function deleteAnalyticsUser(userId: string): Promise<void> {
  if (await call(`/api/users/${encodeURIComponent(userId)}`, 'DELETE')) return;
  // удаление нельзя потерять молча: по этой строке его повторяют вручную
  console.error(`Аналитика: события пользователя ${userId} не удалены`);
}
