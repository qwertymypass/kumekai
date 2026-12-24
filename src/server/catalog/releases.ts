import type { Db } from '../db.js';
import type { Reader } from '../query/types.js';
import { UserError } from '../errors.js';

export type Release = { id: string; at: Date; name: string; url: string | null; author: string };

const COLUMNS = 'id, "at", name, url, author';

export async function addRelease(
  db: Db,
  projectId: string,
  input: { at: Date; name: string; url?: string; author: string },
): Promise<Release> {
  const { at, name, url, author } = input;
  if (!name.trim()) throw new UserError('Название релиза не может быть пустым');
  const { rows } = await db.query<Release>(
    `insert into releases (project_id, "at", name, url, author) values ($1, $2, $3, $4, $5)
     returning ${COLUMNS}`,
    [projectId, at, name, url ?? null, author],
  );
  return rows[0]!;
}

/** Релизы проекта, новые первыми. */
export async function listReleases(db: Db, projectId: string): Promise<Release[]> {
  const { rows } = await db.query<Release>(
    `select ${COLUMNS} from releases where project_id = $1 order by "at" desc, id`,
    [projectId],
  );
  return rows;
}

/** Релиз этого проекта; чужой не находится. id должен быть UUID. */
export async function findRelease(
  db: Reader,
  projectId: string,
  id: string,
): Promise<Release | null> {
  const { rows } = await db.query<Release>(
    `select ${COLUMNS} from releases where project_id = $1 and id = $2`,
    [projectId, id],
  );
  return rows[0] ?? null;
}
