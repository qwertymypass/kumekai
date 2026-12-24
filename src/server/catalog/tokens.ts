import { createHash, randomBytes } from 'node:crypto';
import type { Db } from '../db.js';
import { UserError } from '../errors.js';

export type AgentKind = 'claude-code' | 'codex' | 'antigravity' | 'opencode' | 'other';
export type Agent = { id: string; name: string; kind: AgentKind; scope: 'read' | 'write' };
export type TokenInfo = Agent & {
  createdAt: Date;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
};

/** Новый ключ или токен: приставка и 32 случайных байта. */
export function newKey(prefix: 'pk' | 'sk' | 'aa'): string {
  return `${prefix}_${randomBytes(32).toString('base64url')}`;
}

// ключи случайные и длинные, поэтому соль и медленный хеш не нужны
export function hashKey(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

export async function createToken(
  db: Db,
  { name, kind, scope }: Omit<Agent, 'id'>,
): Promise<{ agent: Agent; token: string }> {
  if (!name.trim()) throw new UserError('Имя агента не может быть пустым');
  const token = newKey('aa');
  const { rows } = await db.query<Agent>(
    `insert into agent_tokens (name, kind, scope, token_hash) values ($1, $2, $3, $4)
     returning id, name, kind, scope`,
    [name, kind, scope, hashKey(token)],
  );
  return { agent: rows[0]!, token };
}

/** Агент по действующему токену. Отмечает использование не чаще раза в минуту. */
export async function agentByToken(db: Db, token: string): Promise<Agent | null> {
  const { rows } = await db.query<Agent & { stale: boolean }>(
    `select id, name, kind, scope,
            coalesce(last_used_at < now() - interval '1 minute', true) as stale
     from agent_tokens where token_hash = $1 and revoked_at is null`,
    [hashKey(token)],
  );
  if (!rows[0]) return null;
  const { stale, ...agent } = rows[0];
  if (stale) await db.query('update agent_tokens set last_used_at = now() where id = $1', [agent.id]);
  return agent;
}

export async function listTokens(db: Db): Promise<TokenInfo[]> {
  const { rows } = await db.query<TokenInfo>(
    `select id, name, kind, scope, created_at as "createdAt",
            last_used_at as "lastUsedAt", revoked_at as "revokedAt"
     from agent_tokens order by created_at, id`,
  );
  return rows;
}

export async function revokeToken(db: Db, id: string): Promise<void> {
  await db.query('update agent_tokens set revoked_at = now() where id = $1 and revoked_at is null', [
    id,
  ]);
}

export async function revokeByToken(db: Db, token: string): Promise<void> {
  await db.query('update agent_tokens set revoked_at = now() where token_hash = $1 and revoked_at is null', [
    hashKey(token),
  ]);
}
