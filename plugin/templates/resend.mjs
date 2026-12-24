/**
 * Досылка событий из базы сайта: node --env-file=.env resend.mjs
 * Восстанавливает потерянное и загружает то, что было до подключения аналитики.
 * ID строятся из номеров записей, поэтому запускать можно сколько угодно раз.
 */
import { createHash } from 'node:crypto';

// Заполните под свой сайт: записи из базы → события. Запрос к базе только на чтение.
async function* events() {
  // for (const user of await db.query('select id, created_at from users')) {
  //   yield { id: eventId('registration', user.id), name: 'registration', userId: user.id, ts: user.created_at };
  // }
}

const NAMESPACE = Buffer.from('6f1c1f0e6a0b4c579a553d1f6d0b7a10', 'hex');
/** То же, что eventId в server.ts: иначе вместо повторов появятся дубли. */
export function eventId(kind, key) {
  const hash = createHash('sha1').update(NAMESPACE).update(`${kind}:${key}`).digest().subarray(0, 16);
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  return hash.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

const { ANALYTICS_URL, ANALYTICS_SECRET_KEY } = process.env;
if (!ANALYTICS_URL || !ANALYTICS_SECRET_KEY) throw new Error('Нужны ANALYTICS_URL и ANALYTICS_SECRET_KEY');

const total = { accepted: 0, duplicates: 0, rejected: 0 };
async function send(batch) {
  const response = await fetch(new URL('/api/events', ANALYTICS_URL), {
    method: 'POST',
    headers: { authorization: `Bearer ${ANALYTICS_SECRET_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ sentAt: Date.now(), events: batch }),
  });
  if (response.status === 429) {
    // предел 600 запросов в минуту
    await new Promise((done) => setTimeout(done, 15_000));
    return send(batch);
  }
  if (!response.ok) throw new Error(`Аналитика ответила ${response.status}, запустите досылку ещё раз`);
  const { accepted, duplicates, rejected } = await response.json();
  total.accepted += accepted;
  total.duplicates += duplicates;
  total.rejected += rejected.length;
}

let batch = [];
for await (const event of events()) {
  batch.push({ ...event, userId: String(event.userId), ts: new Date(event.ts).getTime() });
  if (batch.length === 50) {
    await send(batch);
    batch = [];
  }
}
if (batch.length > 0) await send(batch);
console.log(`Записано ${total.accepted}, уже было ${total.duplicates}, отклонено ${total.rejected}`);
