import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { createProject } from '../../src/server/catalog/projects.js';
import { archiveQuery, listQueries, saveQuery } from '../../src/server/catalog/queries.js';
import type { FunnelResult } from '../../src/server/query/types.js';
import { archiveReport, getReport, listReports, saveReport } from '../../src/server/reports/store.js';
import { link, now, seed, testIngest } from '../helpers.js';

const agent = { id: randomUUID(), name: 'Claude', kind: 'claude-code', scope: 'write' } as const;
const funnel = {
  kind: 'funnel',
  steps: [{ event: 'page_view' }, { event: 'lesson_done' }, { event: 'registration' }],
  period: { from: '2026-12-01', to: '2026-12-07' },
};
const block = (name: string, query: unknown) => `\`\`\`query ${name}\n${JSON.stringify(query)}\n\`\`\``;
const report = {
  title: 'После урока уходят {{f.step3.lost}}',
  summary: 'Регистрируются {{f.step3.rate}}',
  body: `Дошли {{f.step2.count}}\n\n${block('f', funnel)}`,
};

let site: Awaited<ReturnType<typeof testIngest>>;
let ctx: Parameters<typeof saveReport>[0];
beforeEach(async () => {
  site = await testIngest();
  ctx = { db: site.db, project: site.project, now: new Date(now) };
  // вошли 6, прошли урок 5, зарегистрировался 1
  await seed([
    ...['a', 'b', 'c', 'd', 'e', 'f'].map((p) => [p, 'page_view', '12-01 10:00'] as [string, string, string]),
    ...['a', 'b', 'c', 'd', 'e'].map((p) => [p, 'lesson_done', '12-02 10:00'] as [string, string, string]),
    ['a', 'registration', '12-03 10:00', { user: 'u1' }],
  ]);
  await link('a', 'u1');
});
afterEach(() => site?.close());

test('ссылки берут числа из результата', async () => {
  const { id, version, looseNumbers } = await saveReport(ctx, agent, report);
  const r = await getReport(site.db, site.project.id, id);
  expect([r.title, r.summary, version, looseNumbers]).toEqual([
    'После урока уходят 4',
    'Регистрируются 20%',
    1,
    [],
  ]);
  expect(r.body.startsWith('Дошли 5\n')).toBe(true);
  expect(r.source).toEqual(report);
  expect(r.author).toEqual({ name: 'Claude', kind: 'claude-code' });
  expect(await listReports(site.db, site.project.id)).toMatchObject([
    { id, version: 1, title: 'После урока уходят 4', summary: 'Регистрируются 20%' },
  ]);
});

test('числа без источника ищутся и в заголовке', async () => {
  const saved = await saveReport(ctx, agent, { ...report, title: 'Рост 37%', body: `${report.body}\n5 раз` });
  expect(saved.looseNumbers).toEqual(['37%', '5']);
});

test('отчёт заморожен', async () => {
  const { id } = await saveReport(ctx, agent, report);
  await seed([['new', 'page_view', '12-01 10:00']]);
  const { results } = await getReport(site.db, site.project.id, id);
  expect((results.f!.result as FunnelResult).steps[0]!.count).toBe(6);
});

test('правка создаёт версию, старая остаётся', async () => {
  const { db, project } = site;
  const a = await saveReport(ctx, agent, report);
  expect((await saveReport(ctx, agent, { ...report, reportId: a.id, title: 'Новый' })).version).toBe(2);
  expect(await getReport(db, project.id, a.id, 1)).toMatchObject({ title: 'После урока уходят 4', versions: 2 });
  expect((await getReport(db, project.id, a.id)).title).toBe('Новый');
  expect(await listReports(db, project.id)).toHaveLength(1);
  await expect(getReport(db, project.id, a.id, 3)).rejects.toThrow('Нет такой версии');
});

test('правки одновременно получают разные версии', async () => {
  const { id } = await saveReport(ctx, agent, report);
  const saved = await Promise.all([1, 2, 3].map(() => saveReport(ctx, agent, { ...report, reportId: id })));
  expect(saved.map((s) => s.version).sort()).toEqual([2, 3, 4]);
});

test('неизвестная ссылка объясняет, что доступно', async () => {
  await expect(saveReport(ctx, agent, { ...report, summary: '{{f.step9.rate}}' })).rejects.toThrow(/step3\.rate/);
  await expect(saveReport(ctx, agent, { ...report, summary: '{{x.total}}' })).rejects.toThrow(/Есть блоки: f/);
  expect(await listReports(site.db, site.project.id)).toEqual([]);
});

test('чужой проект отчёт не видит и не меняет', async () => {
  const { db } = site;
  const { project: other } = await createProject(db, { name: 'Другой', slug: 'other', origins: ['https://other.example'] });
  const { id } = await saveReport(ctx, agent, report);
  await expect(getReport(db, other.id, id)).rejects.toThrow('Отчёт не найден');
  await expect(archiveReport(db, other.id, id)).rejects.toThrow('Отчёт не найден');
  await expect(
    saveReport({ ...ctx, project: other }, agent, { ...report, reportId: id }),
  ).rejects.toThrow('Отчёт не найден');
  await expect(getReport(db, site.project.id, 'не-uuid')).rejects.toThrow('Отчёт не найден');
  expect(await listReports(db, other.id)).toEqual([]);
});

test('архивный отчёт читается, но не правится и пропадает из списка', async () => {
  const { db, project } = site;
  const { id } = await saveReport(ctx, agent, report);
  await archiveReport(db, project.id, id);
  expect(await listReports(db, project.id)).toEqual([]);
  expect((await getReport(db, project.id, id)).archivedAt).toBeInstanceOf(Date);
  await expect(saveReport(ctx, agent, { ...report, reportId: id })).rejects.toThrow('в архиве');
});

test('сохранённые запросы', async () => {
  const { db, project } = site;
  const trend = { kind: 'trend', event: 'page_view', measure: 'people', period: { last: 7, unit: 'day' } };
  const first = await saveQuery(db, project.id, agent, { name: 'Визиты', query: trend, comment: 'Рост' });
  const second = await saveQuery(db, project.id, agent, { name: 'Воронка', query: funnel, pinned: true });
  expect((await listQueries(db, project.id)).map((q) => q.name)).toEqual(['Воронка', 'Визиты']);

  const edited = await saveQuery(db, project.id, agent, { id: first.id, name: 'Гости', query: trend });
  expect(edited).toMatchObject({ id: first.id, name: 'Гости', comment: 'Рост', pinned: false });
  await expect(saveQuery(db, project.id, agent, { name: 'x', query: { kind: 'x' } })).rejects.toThrow('вид запроса');
  await expect(saveQuery(db, randomUUID(), agent, { id: first.id, name: 'x', query: trend })).rejects.toThrow('не найден');

  await archiveQuery(db, project.id, second.id);
  expect((await listQueries(db, project.id)).map((q) => q.name)).toEqual(['Гости']);
});
