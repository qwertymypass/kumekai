import type { Db } from '../db.js';
import { NotFoundError, parseQuery, QueryError, type Query } from '../query/types.js';
import { isUuid } from '../uuid.js';
import type { Agent } from './tokens.js';

export type SavedQuery = {
  id: string;
  name: string;
  query: Query;
  comment: string | null;
  pinned: boolean;
  author: string;
  updatedAt: Date;
};

const COLUMNS = 'id, name, query, comment, pinned, author, updated_at as "updatedAt"';
const NOT_FOUND = 'Сохранённый запрос не найден';

/** Сохраняет запрос или правит его по id. При правке comment и pinned без значения не меняются. */
export async function saveQuery(
  db: Db,
  projectId: string,
  agent: Pick<Agent, 'name'>,
  input: { id?: string; name: string; query: unknown; comment?: string; pinned?: boolean },
): Promise<SavedQuery> {
  const { id, name, comment = null, pinned = null } = input;
  if (!name.trim()) throw new QueryError('name: не может быть пустым');
  const query = JSON.stringify(parseQuery(input.query));
  if (id === undefined) {
    const { rows } = await db.query<SavedQuery>(
      `insert into saved_queries (project_id, name, query, comment, pinned, author, position)
       select $1, $2, $3, $4, coalesce($5, false), $6, coalesce(max(position), 0) + 1
       from saved_queries where project_id = $1
       returning ${COLUMNS}`,
      [projectId, name, query, comment, pinned, agent.name],
    );
    return rows[0]!;
  }
  if (!isUuid(id)) throw new NotFoundError(NOT_FOUND);
  const { rows } = await db.query<SavedQuery>(
    `update saved_queries
     set name = $3, query = $4, comment = coalesce($5, comment), pinned = coalesce($6, pinned),
         author = $7, updated_at = now()
     where project_id = $1 and id = $2 and archived_at is null
     returning ${COLUMNS}`,
    [projectId, id, name, query, comment, pinned, agent.name],
  );
  if (!rows[0]) throw new NotFoundError(NOT_FOUND);
  return rows[0];
}

/** Запросы вне архива: закреплённые первыми, дальше по порядку создания. */
export async function listQueries(db: Db, projectId: string): Promise<SavedQuery[]> {
  const { rows } = await db.query<SavedQuery>(
    `select ${COLUMNS} from saved_queries
     where project_id = $1 and archived_at is null
     order by pinned desc, position, id`,
    [projectId],
  );
  return rows;
}

export async function archiveQuery(db: Db, projectId: string, id: string): Promise<void> {
  const { rowCount } = isUuid(id)
    ? await db.query(
        `update saved_queries set archived_at = coalesce(archived_at, now())
         where project_id = $1 and id = $2`,
        [projectId, id],
      )
    : { rowCount: 0 };
  if (!rowCount) throw new NotFoundError(NOT_FOUND);
}
