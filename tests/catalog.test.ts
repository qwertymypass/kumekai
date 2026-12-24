import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  createProject,
  listProjects,
  projectByPublicKey,
  projectBySecretKey,
  projectBySlug,
  rotateSecretKey,
} from '../src/server/catalog/projects.js';
import { agentByToken, createToken, listTokens, revokeToken } from '../src/server/catalog/tokens.js';
import type { Db } from '../src/server/db.js';
import { testDb } from './helpers.js';

let db: Db;
let close: () => Promise<void>;
beforeAll(async () => ({ db, close } = await testDb()));
afterAll(() => close?.());

const origins = ['https://a.ru'];
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const dump = async (table: 'projects' | 'agent_tokens') =>
  JSON.stringify((await db.query(`select * from ${table}`)).rows);

describe('проекты', () => {
  test('секретный ключ виден один раз и находится по хешу', async () => {
    const { project, secretKey } = await createProject(db, {
      name: 'Кругозор',
      slug: 'krugozor',
      origins: ['https://krugozor.tech'],
    });
    expect(project.timezone).toBe('Europe/Moscow');
    expect(secretKey).toMatch(/^sk_[\w-]{43}$/);
    expect((await projectBySecretKey(db, secretKey))?.id).toBe(project.id);
    expect(await dump('projects')).not.toContain(secretKey);
    expect(await dump('projects')).toContain(sha256(secretKey));
  });

  test('проект находится по слагу и публичному ключу, чужие ключи не подходят', async () => {
    const { project, secretKey } = await createProject(db, {
      name: 'Поиск',
      slug: 'lookup',
      origins,
      timezone: 'Asia/Yekaterinburg',
    });
    expect(project).toEqual({
      id: expect.any(String),
      slug: 'lookup',
      name: 'Поиск',
      timezone: 'Asia/Yekaterinburg',
      origins,
      publicKey: expect.stringMatching(/^pk_[\w-]{43}$/),
    });
    expect(await projectBySlug(db, 'lookup')).toEqual(project);
    expect(await projectByPublicKey(db, project.publicKey)).toEqual(project);
    expect(await projectBySecretKey(db, secretKey)).toEqual(project);
    expect(await listProjects(db)).toContainEqual(project);

    expect(await projectBySlug(db, 'missing')).toBeNull();
    expect(await projectByPublicKey(db, secretKey)).toBeNull();
    expect(await projectBySecretKey(db, project.publicKey)).toBeNull();
  });

  test('после замены секретного ключа старый не работает', async () => {
    const { project, secretKey } = await createProject(db, { name: 'x', slug: 'rotate', origins });
    const next = await rotateSecretKey(db, project.id);
    expect(next).toMatch(/^sk_[\w-]{43}$/);
    expect(next).not.toBe(secretKey);
    expect(await projectBySecretKey(db, secretKey)).toBeNull();
    expect((await projectBySecretKey(db, next))?.id).toBe(project.id);
    expect(await dump('projects')).not.toContain(next);
  });

  test('замена ключа у несуществующего проекта это ошибка', async () => {
    await expect(rotateSecretKey(db, '00000000-0000-0000-0000-000000000000')).rejects.toThrow(
      'Проект не найден',
    );
  });

  test('занятый слаг даёт понятную ошибку', async () => {
    await createProject(db, { name: 'x', slug: 'twice', origins });
    await expect(createProject(db, { name: 'y', slug: 'twice', origins })).rejects.toThrow(
      'Проект со слагом «twice» уже есть',
    );
  });

  test.each(['', '-a', 'A', 'a_b', 'a b', 'я', 'a\n', 'a'.repeat(41)])(
    'слаг %j не принимается',
    async (slug) => {
      await expect(createProject(db, { name: 'x', slug, origins })).rejects.toThrow(/Слаг/);
    },
  );

  test('слаг из 40 знаков принимается', async () => {
    const slug = `0-${'a'.repeat(38)}`;
    const { project } = await createProject(db, { name: 'x', slug, origins });
    expect(project.slug).toBe(slug);
  });

  test.each([
    'login', 'logout', 'projects', 'tokens', 'reports', 'settings', 'r', 'api', 'ui', 'mcp',
  ])('слаг %s занят сервисом', async (slug) => {
    await expect(createProject(db, { name: 'x', slug, origins })).rejects.toThrow(/занят/);
    expect(await projectBySlug(db, slug)).toBeNull();
  });

  test('пустое название не принимается', async () => {
    await expect(createProject(db, { name: '  ', slug: 'noname', origins })).rejects.toThrow(
      /Название/,
    );
  });

  test('адрес сайта должен быть origin без пути', async () => {
    await expect(
      createProject(db, { name: 'x', slug: 'x', origins: ['https://a.ru/path'] }),
    ).rejects.toThrow(/origin/);
  });

  test.each([
    'a.ru',
    'ftp://a.ru',
    'file:///tmp',
    'https://a.ru//',
    'https://a.ru/?q=1',
    'https://a.ru#top',
    'https://user@a.ru',
    'https://A.ru',
    'https://a.ru:443',
    'https://пример.рф',
    ' https://a.ru',
    '*',
    'null',
  ])('адрес %j не принимается', async (origin) => {
    await expect(
      createProject(db, { name: 'x', slug: 'bad-origin', origins: [...origins, origin] }),
    ).rejects.toThrow(/origin/);
  });

  test('нужен хотя бы один адрес', async () => {
    await expect(createProject(db, { name: 'x', slug: 'empty', origins: [] })).rejects.toThrow(
      /origin/,
    );
  });

  test('косая черта в конце адреса убирается', async () => {
    const { project } = await createProject(db, {
      name: 'x',
      slug: 'slash',
      origins: ['https://a.ru/', 'http://localhost:3000', 'https://xn--e1afmkfd.xn--p1ai'],
    });
    expect(project.origins).toEqual([
      'https://a.ru',
      'http://localhost:3000',
      'https://xn--e1afmkfd.xn--p1ai',
    ]);
  });

  // смещения вроде +03:00 PostgreSQL понимает с обратным знаком, поэтому нужно только имя
  test.each(['', 'Moscow', 'Europe/Nowhere', '+03:00', 'europe/moscow', 'posixrules'])(
    'часовой пояс %j не принимается',
    async (timezone) => {
      await expect(
        createProject(db, { name: 'x', slug: 'bad-zone', origins, timezone }),
      ).rejects.toThrow(/часовой пояс/i);
    },
  );

  test('UTC принимается', async () => {
    const { project } = await createProject(db, {
      name: 'x',
      slug: 'utc',
      origins,
      timezone: 'UTC',
    });
    expect(project.timezone).toBe('UTC');
  });
});

describe('токены агентов', () => {
  const input = { name: 'Claude Code', kind: 'claude-code', scope: 'write' } as const;
  const lastUsed = async (id: string): Promise<Date | null> =>
    (await db.query('select last_used_at from agent_tokens where id = $1', [id])).rows[0]
      .last_used_at;

  test('токен находит своего агента и хранится только хешем', async () => {
    const { agent, token } = await createToken(db, { ...input, scope: 'read' });
    expect(token).toMatch(/^aa_[\w-]{43}$/);
    expect(agent).toEqual({ id: expect.any(String), ...input, scope: 'read' });
    expect(await agentByToken(db, token)).toEqual(agent);
    expect(await agentByToken(db, 'aa_wrong')).toBeNull();
    expect(await dump('agent_tokens')).not.toContain(token);
    expect(await dump('agent_tokens')).toContain(sha256(token));
  });

  test('пустое имя агента не принимается', async () => {
    await expect(createToken(db, { ...input, name: ' ' })).rejects.toThrow(/Имя/);
  });

  test('отозванный токен не работает', async () => {
    const { agent, token } = await createToken(db, input);
    await revokeToken(db, agent.id);
    expect(await agentByToken(db, token)).toBeNull();
  });

  test('время использования пишется не чаще раза в минуту', async () => {
    const { agent, token } = await createToken(db, input);
    expect(await lastUsed(agent.id)).toBeNull();
    await agentByToken(db, token);
    expect(await lastUsed(agent.id)).toBeInstanceOf(Date);

    const age = (interval: string) =>
      db.query('update agent_tokens set last_used_at = now() - $2::interval where id = $1', [
        agent.id,
        interval,
      ]);
    await age('30 seconds');
    const recent = await lastUsed(agent.id);
    expect(await agentByToken(db, token)).toEqual(agent);
    expect(await lastUsed(agent.id)).toEqual(recent);

    await age('2 minutes');
    const old = await lastUsed(agent.id);
    await agentByToken(db, token);
    expect((await lastUsed(agent.id))!.getTime()).toBeGreaterThan(old!.getTime() + 60_000);
  });

  test('список показывает агентов и времена, но не хеши', async () => {
    const { agent, token } = await createToken(db, { ...input, name: 'Codex', kind: 'codex' });
    const find = async () => (await listTokens(db)).find((t) => t.id === agent.id);
    expect(await find()).toEqual({
      ...agent,
      createdAt: expect.any(Date),
      lastUsedAt: null,
      revokedAt: null,
    });

    await agentByToken(db, token);
    await revokeToken(db, agent.id);
    const revoked = await find();
    expect(revoked).toMatchObject({ lastUsedAt: expect.any(Date), revokedAt: expect.any(Date) });

    // повторный отзыв не переписывает время первого
    await revokeToken(db, agent.id);
    expect(await find()).toEqual(revoked);
    expect(JSON.stringify(await listTokens(db))).not.toContain(sha256(token));
  });
});
