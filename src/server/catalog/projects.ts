import pg from 'pg';
import type { Db } from '../db.js';
import { hashKey, newKey } from './tokens.js';
import { UserError } from '../errors.js';

export type Project = {
  id: string;
  slug: string;
  name: string;
  timezone: string;
  origins: string[];
  publicKey: string;
};

const SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;

// эти адреса занимает сам веб-интерфейс и сервер
const RESERVED_SLUGS = new Set([
  'login', 'logout', 'projects', 'tokens', 'reports', 'settings', 'r', 'api', 'ui', 'mcp', 'assets', 'install',
]);

const COLUMNS = 'id, slug, name, timezone, origins, public_key as "publicKey"';

/** Origin ровно в том виде, в каком браузер присылает его в заголовке Origin. */
function normalizeOrigin(value: string): string {
  const origin = value.endsWith('/') ? value.slice(0, -1) : value;
  const url = URL.canParse(origin) ? new URL(origin) : null;
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
    throw new UserError(`Неверный origin «${value}»: нужен адрес вида https://example.com`);
  }
  if (url.origin !== origin) {
    throw new UserError(`Неверный origin «${value}»: браузер присылает «${url.origin}», укажите так`);
  }
  return origin;
}

function checkOrigins(values: string[]): string[] {
  if (!values.length) throw new UserError('Нужен хотя бы один origin сайта');
  return [...new Set(values.map(normalizeOrigin))];
}

function intlKnows(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

async function checkTimezone(db: Db, timezone: string): Promise<void> {
  // пояс нужен и в JavaScript, и в SQL, поэтому его должны знать оба:
  // Intl принимает ещё смещения и любой регистр, PostgreSQL свои служебные имена
  const { rowCount } = await db.query('select 1 from pg_timezone_names where name = $1', [timezone]);
  if (!rowCount || !intlKnows(timezone)) {
    throw new UserError(`Неизвестный часовой пояс «${timezone}»: нужно имя IANA, например Europe/Moscow`);
  }
}

export async function createProject(
  db: Db,
  input: { name: string; slug: string; origins: string[]; timezone?: string },
): Promise<{ project: Project; secretKey: string }> {
  const { name, slug, timezone = 'Europe/Moscow' } = input;
  if (!name.trim()) throw new UserError('Название проекта не может быть пустым');
  if (!SLUG.test(slug)) {
    throw new UserError(
      `Слаг «${slug}» не подходит: нужны строчные латинские буквы, цифры и дефис, не с дефиса, до 40 знаков`,
    );
  }
  if (RESERVED_SLUGS.has(slug)) throw new UserError(`Слаг «${slug}» занят самим сервисом, выберите другой`);
  const origins = checkOrigins(input.origins);
  await checkTimezone(db, timezone);

  const secretKey = newKey('sk');
  try {
    const { rows } = await db.query<Project>(
      `insert into projects (slug, name, timezone, origins, public_key, secret_key_hash)
       values ($1, $2, $3, $4, $5, $6) returning ${COLUMNS}`,
      [slug, name, timezone, origins, newKey('pk'), hashKey(secretKey)],
    );
    return { project: rows[0]!, secretKey };
  } catch (error) {
    if (error instanceof pg.DatabaseError && error.constraint === 'projects_slug_key') {
      throw new UserError(`Проект со слагом «${slug}» уже есть`);
    }
    throw error;
  }
}

export async function setOrigins(db: Db, projectId: string, origins: string[]): Promise<void> {
  await db.query('update projects set origins = $2 where id = $1', [projectId, checkOrigins(origins)]);
}

export async function listProjects(db: Db): Promise<Project[]> {
  const { rows } = await db.query<Project>(`select ${COLUMNS} from projects order by created_at, id`);
  return rows;
}

async function findProject(
  db: Db,
  column: 'id' | 'slug' | 'public_key' | 'secret_key_hash',
  value: string,
): Promise<Project | null> {
  const { rows } = await db.query<Project>(`select ${COLUMNS} from projects where ${column} = $1`, [
    value,
  ]);
  return rows[0] ?? null;
}

export const projectById = (db: Db, id: string) => findProject(db, 'id', id);
export const projectBySlug = (db: Db, slug: string) => findProject(db, 'slug', slug);
export const projectByPublicKey = (db: Db, key: string) => findProject(db, 'public_key', key);
export const projectBySecretKey = (db: Db, key: string) =>
  findProject(db, 'secret_key_hash', hashKey(key));

export async function rotateSecretKey(db: Db, projectId: string): Promise<string> {
  const secretKey = newKey('sk');
  const { rowCount } = await db.query('update projects set secret_key_hash = $2 where id = $1', [
    projectId,
    hashKey(secretKey),
  ]);
  if (!rowCount) throw new UserError('Проект не найден');
  return secretKey;
}
