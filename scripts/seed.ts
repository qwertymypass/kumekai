/**
 * Демо-проект с вымышленными посетителями за 60 дней: npm run seed.
 * Работает с базой из DATABASE_PATH, сервис на это время нужно остановить. Существующий проект demo не меняет.
 */
import { randomUUID } from 'node:crypto';
import { describeEvent } from '../src/server/catalog/events.js';
import { createProject, projectBySlug } from '../src/server/catalog/projects.js';
import { saveQuery } from '../src/server/catalog/queries.js';
import { addRelease } from '../src/server/catalog/releases.js';
import { createDb, tx } from '../src/server/db.js';
import { storeEvents, type StoredEvent } from '../src/server/ingest/store.js';
import { runMaintenance } from '../src/server/maintenance.js';
import { migrate } from '../src/server/migrate.js';
import { linkVisitor } from '../src/server/people/store.js';
import { saveReport } from '../src/server/reports/store.js';

const DAYS = 60;
const RELEASE_DAYS_AGO = 14;
const DAY = 86_400_000;

// одинаковые данные при каждом запуске
let state = 20261224;
const random = () => {
  state = (state * 1103515245 + 12345) % 2147483648;
  return state / 2147483648;
};
const chance = (p: number) => random() < p;
const pick = <T>(items: [T, number][]): T => {
  let left = random() * items.reduce((sum, [, weight]) => sum + weight, 0);
  return items.find(([, weight]) => (left -= weight) < 0)?.[0] ?? items[0]![0];
};

const file = process.env.DATABASE_PATH;
if (!file) throw new Error('Не задана переменная DATABASE_PATH');
const db = await createDb(file, { waitMs: 0 });
await migrate(db);
await runMaintenance(db, new Date());
if (await projectBySlug(db, 'demo')) {
  console.log('Проект demo уже есть, ничего не изменено');
  await db.end();
  process.exit(0);
}
const { project } = await createProject(db, {
  name: 'Демо',
  slug: 'demo',
  origins: ['http://localhost:3000'],
});

const now = Date.now();
const browser: StoredEvent[] = [];
const server: StoredEvent[] = [];
const links: [string, string][] = [];
let users = 0;

for (let ago = DAYS; ago >= 0; ago--) {
  const visitors = 45 + Math.round(random() * 25) + (DAYS - ago) / 3;
  for (let i = 0; i < visitors; i++) {
    const visitorId = randomUUID();
    const source = pick([['Поиск', 40], ['Прямые заходы', 25], ['Telegram', 20], ['ВКонтакте', 15]]);
    const device = pick([['mobile', 60], ['desktop', 35], ['tablet', 5]]);
    const base = {
      visitorId,
      userId: null,
      device,
      browser: device === 'desktop' ? pick([['chrome', 60], ['yandex', 30], ['firefox', 10]]) : pick([['chrome', 55], ['safari', 45]]),
      firstSource: { source, detail: {} },
    };
    const visit = (start: number) => {
      const sessionId = randomUUID();
      let at = start;
      const add = (name: string, path: string, props = {}) => {
        const ts = new Date(at);
        if (at < now) browser.push({ ...base, id: randomUUID(), name, ts, receivedAt: ts, sessionId, path, props });
      };
      const page = (path: string, deep: number) => {
        const view = randomUUID();
        const seconds = 5 + Math.round(random() * 120);
        add('page_view', path, { view });
        at += seconds * 1000;
        add('page_leave', path, { view, scroll: chance(deep) ? 100 : Math.round(random() * 85), seconds });
      };
      page(pick([['/today', 70], ['/', 20], ['/pricing', 10]]), 0.6);
      if (chance(0.5)) {
        const lesson = pick([['Горы', 3], ['Океан', 2], ['Космос', 2]]);
        add('lesson_open', '/lesson', { lesson });
        at += 240_000;
        if (chance(0.6)) {
          add('lesson_done', '/lesson', { lesson });
          return at;
        }
      }
      return null;
    };

    const start = now - ago * DAY - random() * DAY;
    const done = visit(start);
    const newForm = start > now - RELEASE_DAYS_AGO * DAY;
    if (done && done < now && chance((source === 'Telegram' ? 0.38 : 0.22) + (newForm ? 0.12 : 0))) {
      const userId = `demo-${++users}`;
      links.push([visitorId, userId]);
      const event = (name: string, at: number) => {
        const ts = new Date(at);
        if (at < now) {
          server.push({ id: randomUUID(), name, ts, receivedAt: ts, visitorId: null, sessionId: null, userId, path: null, device: null, browser: null, props: {} });
        }
      };
      event('registration', done + 60_000);
      if (chance(0.12)) event('payment', done + DAY * random() * 3);
    }
    for (let week = 1; week <= 6; week++) if (chance(0.24 / week)) visit(start + week * 7 * DAY - random() * 2 * DAY);
  }
}

for (const [events, fromServer] of [[browser, false], [server, true]] as const) {
  events.sort((a, b) => a.ts.getTime() - b.ts.getTime());
  for (let i = 0; i < events.length; i += 1000) {
    await tx(db, (client) => storeEvents(client, project, events.slice(i, i + 1000), { fromServer }));
  }
}
await tx(db, async (client) => {
  for (const [visitorId, userId] of links) await linkVisitor(client, project.id, visitorId, userId);
});

const release = await addRelease(db, project.id, {
  at: new Date(now - RELEASE_DAYS_AGO * DAY),
  name: 'Новая форма регистрации',
  author: 'Демо',
});
for (const [name, text] of Object.entries({
  page_view: 'Открыта страница',
  lesson_open: 'Урок начат',
  lesson_done: 'Урок пройден до конца',
  registration: 'Создан аккаунт, приходит с сервера',
  payment: 'Оплата подтверждена, приходит с сервера',
})) {
  await describeEvent(db, project.id, name, text);
}

const agent = { name: 'Claude Code', kind: 'claude-code' } as const;
const period = { last: 30, unit: 'day' } as const;
const steps = [
  { event: 'page_view', label: 'Зашли на сайт' },
  { event: 'lesson_open', label: 'Открыли урок' },
  { event: 'lesson_done', label: 'Прошли урок' },
  { event: 'registration', label: 'Регистрация' },
  { event: 'payment', label: 'Оплата' },
];
const previous = { type: 'previous' } as const;
const path = { kind: 'funnel', steps, period };
const signup = { kind: 'funnel', steps: steps.slice(2, 4) };
const pinned: [string, unknown, string?][] = [
  ['Посетители', { kind: 'trend', event: 'page_view', measure: 'people', interval: 'day', period, compare: previous }],
  ['Регистрации', { kind: 'trend', event: 'registration', measure: 'people', interval: 'day', period, compare: previous }],
  ['Оплаты', { kind: 'trend', event: 'payment', measure: 'people', interval: 'day', period, compare: previous }],
  ['Путь до оплаты', path, 'Из прошедших урок регистрируется примерно каждый пятый.'],
  ['Возвращаются по неделям', { kind: 'retention', start: { event: 'page_view' }, back: { event: 'page_view' }, unit: 'week' }],
  ['Популярные страницы', { kind: 'pages', limit: 20 }],
];
for (const [name, query, comment] of pinned) {
  await saveQuery(db, project.id, agent, { name, query, comment, pinned: true });
}

const block = (name: string, query: unknown) => `\`\`\`query ${name}\n${JSON.stringify(query)}\n\`\`\``;
const ctx = { db, project, now: new Date() };
await saveReport(ctx, agent, {
  title: 'Почему гости не регистрируются после урока',
  summary: 'После урока регистрируются {{path.step4.rate}}, остальные {{path.step4.lost}} уходят без аккаунта',
  body: `## Где именно уходят

Из {{path.step3.count}} человек, прошедших урок, зарегистрировались {{path.step4.count}}.

${block('path', path)}

## Кто уходит чаще

${block('sources', { ...signup, period, breakdown: 'source' })}

## Чего мы не знаем

Часть гостей могла вернуться с другого устройства. Такие люди посчитаны как новые.`,
});
await saveReport(ctx, { name: 'Codex', kind: 'codex' }, {
  title: 'После новой формы регистрируются {{form.step2.rate}} против {{form.previous.step2.rate}}',
  summary: 'Сравнение недели до и недели после релиза, вывод предварительный',
  body: `${block('form', { ...signup, compare: { type: 'release', releaseId: release.id, days: 7 }, windowDays: 1 })}

## Чего мы не знаем

В те же дни мог измениться состав посетителей. Чтобы отделить влияние формы, нужен A/B тест.`,
});

console.log(`Готово: проект demo, событий ${browser.length + server.length}, аккаунтов ${users}`);
await db.end();
