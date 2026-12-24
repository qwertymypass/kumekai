import { mkdir } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  BIGINT,
  BOOLEAN,
  DOUBLE,
  DuckDBInstance,
  DuckDBTimestampTZValue,
  INTEGER,
  LIST,
  listValue,
  SQLNULL,
  TIMESTAMPTZ,
  VARCHAR,
  type DuckDBConnection,
  type DuckDBType,
  type DuckDBValue,
} from '@duckdb/node-api';

// строки по умолчанию any: форму знает только сам запрос
export type Row = Record<string, any>;
export type Result<R extends Row = any> = { rows: R[]; rowCount: number };
export type Client = {
  query<R extends Row = any>(text: string, params?: unknown[]): Promise<Result<R>>;
};
export type ReadClient = Client & { interrupt(): void };

/** Ошибка базы. Её текст цитирует данные, поэтому в журнал идёт только code. */
export class DbError extends Error {
  readonly code: string;
  constructor(message: string) {
    super(message);
    this.code = /^(?:TransactionContext Error: )?([\w ]+?) Error\b/i.exec(message)?.[1] ?? 'Unknown';
  }
}

const LOCKED = /could not set lock|being used by another process|conflicting lock/i;
const WAIT_MS = 30_000;
// расчёты идут по одному: каждый и так занимает все потоки, а вместе они отняли бы память у приёма
const MAX_READS = 1;
const THREADS = 4;

function bind(value: unknown): [DuckDBValue, DuckDBType] {
  if (value === null || value === undefined) return [null, SQLNULL];
  if (typeof value === 'string') return [value, VARCHAR];
  if (typeof value === 'boolean') return [value, BOOLEAN];
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) return [value, DOUBLE];
    return Math.abs(value) < 2 ** 31 ? [value, INTEGER] : [BigInt(value), BIGINT];
  }
  if (value instanceof Date) return [new DuckDBTimestampTZValue(BigInt(value.getTime()) * 1000n), TIMESTAMPTZ];
  if (Array.isArray(value)) {
    const items = value.map(bind);
    return [listValue(items.map(([item]) => item)), LIST(items.find(([, type]) => type !== SQLNULL)?.[1] ?? VARCHAR)];
  }
  throw new TypeError('Такой параметр запроса не поддерживается');
}

// count и sum приходят как bigint; счётчиков больше 2^53 здесь не бывает
const plain = (value: unknown) => (typeof value === 'bigint' ? Number(value) : value);
const fromJson = (value: unknown) => (typeof value === 'string' ? JSON.parse(value) : value);

/** Выполняет дела по очереди, не больше limit одновременно. */
function lane(limit: number) {
  let free = limit;
  const waiting: (() => void)[] = [];
  return async <T>(run: () => Promise<T>): Promise<T> => {
    if (free > 0) free--;
    else await new Promise<void>((next) => waiting.push(next));
    try {
      return await run();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else free++;
    }
  };
}

/**
 * База в одном файле. Её держит один процесс, поэтому запись идёт строго по очереди: пачки
 * и удаления не пересекаются и блокировки не нужны. Чтение видит снимок и записи не ждёт.
 */
export class Db implements Client {
  ended = false;
  /** Вызывается, когда база больше не может работать без перезапуска. */
  onFatal?: () => void;
  private idle: DuckDBConnection[] = [];
  private writing = lane(1);
  private reading = lane(MAX_READS);

  constructor(private instance: DuckDBInstance) {}

  private async run<R extends Row>(connection: DuckDBConnection, text: string, params: unknown[] = []): Promise<Result<R>> {
    try {
      const bound = params.map(bind);
      const reader = await connection.runAndReadAll(text, bound.map(([value]) => value), bound.map(([, type]) => type));
      const convert = reader.columnTypes().map((type) => (type.alias === 'JSON' ? fromJson : plain));
      const names = reader.columnNames();
      const rows = reader.getRowsJS().map((row) => Object.fromEntries(row.map((value, i) => [names[i], convert[i]!(value)])) as R);
      // без returning изменение отвечает одной строкой с числом затронутых
      const changed = /^\s*(insert|update|delete)\b/i.test(text) && names.length === 1 && names[0] === 'Count';
      return changed ? { rows: [], rowCount: rows[0]!.Count } : { rows, rowCount: rows.length };
    } catch (error) {
      const wrapped = new DbError(error instanceof Error ? error.message : String(error));
      if (/^fatal$/i.test(wrapped.code) || /database has been invalidated/i.test(wrapped.message)) this.onFatal?.();
      throw wrapped;
    }
  }

  private async using<T>(fn: (connection: DuckDBConnection) => Promise<T>): Promise<T> {
    if (this.ended) throw new DbError('Connection Error: база закрыта');
    const connection = this.idle.pop() ?? (await this.instance.connect());
    try {
      return await fn(connection);
    } finally {
      if (this.ended) connection.closeSync();
      else this.idle.push(connection);
    }
  }

  private transaction<T>(begin: string, fn: (client: ReadClient) => Promise<T>): Promise<T> {
    return this.using(async (connection) => {
      const client: ReadClient = {
        query: (text, params) => this.run(connection, text, params),
        interrupt: () => connection.interrupt(),
      };
      await client.query(begin);
      try {
        const result = await fn(client);
        await client.query('commit');
        return result;
      } catch (error) {
        await client.query('rollback').catch(() => {});
        throw error;
      }
    });
  }

  /** Одиночный запрос. Чтение начинается с select или with, всё остальное встаёт в очередь записи. */
  query<R extends Row = any>(text: string, params?: unknown[]): Promise<Result<R>> {
    const run = () => this.using((connection) => this.run<R>(connection, text, params));
    return /^\s*(select|with|explain)\b/i.test(text) ? run() : this.writing(run);
  }

  /** Транзакция записи. Внутри пользуйтесь только client: db.query с записью ждал бы сам себя. */
  write<T>(fn: (client: Client) => Promise<T>): Promise<T> {
    return this.writing(() => this.transaction('begin transaction', fn));
  }

  /** Расчёт на одном снимке базы. */
  read<T>(fn: (client: ReadClient) => Promise<T>): Promise<T> {
    return this.reading(() => this.transaction('begin transaction read only', fn));
  }

  /** Несколько команд подряд, для миграций. */
  async script(client: Client, sql: string): Promise<void> {
    const statements = sql.replace(/--.*$/gm, '').split(';');
    for (const statement of statements) if (statement.trim()) await client.query(statement);
  }

  /** Согласованная копия базы в отдельный файл. Запись на это время ждёт. */
  backup(file: string): Promise<void> {
    return this.writing(() =>
      this.using(async (connection) => {
        const run = (text: string) => this.run(connection, text);
        const { rows } = await run('select current_database() as name');
        await run(`attach '${file.replaceAll("'", "''")}' as backup_copy`);
        try {
          await run(`copy from database "${rows[0]!.name}" to backup_copy`);
          await run('checkpoint backup_copy');
        } finally {
          await run('detach backup_copy');
        }
      }),
    );
  }

  /** Ждёт начатую запись и закрывает файл. */
  end(): Promise<void> {
    return this.writing(async () => {
      if (this.ended) return;
      this.ended = true;
      for (const connection of this.idle) connection.closeSync();
      this.instance.closeSync();
    });
  }
}

/** Открывает файл базы, создавая его и папку. ':memory:' это база в памяти. */
export async function createDb(file: string, { memory = '256MB', waitMs = WAIT_MS } = {}): Promise<Db> {
  if (file !== ':memory:') await mkdir(path.dirname(path.resolve(file)), { recursive: true });
  const options = {
    memory_limit: memory,
    threads: String(Math.min(THREADS, availableParallelism())),
    // расширения уже внутри: в сеть база не ходит
    autoinstall_known_extensions: 'false',
    autoload_known_extensions: 'false',
  };
  const deadline = Date.now() + waitMs;
  for (let told = false; ; told = true) {
    try {
      const db = new Db(await DuckDBInstance.create(file, options));
      await db.query(`set global timezone = 'UTC'`);
      return db;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!LOCKED.test(message)) throw new DbError(message);
      // при обновлении прежний экземпляр ещё дорабатывает последние запросы
      if (Date.now() >= deadline) throw new Error(`Файл базы ${file} занят другим процессом. Остановите его и повторите.`);
      if (!told) console.error('Файл базы занят другим процессом, жду…');
      await sleep(500);
    }
  }
}

export const tx = <T>(db: Db, fn: (client: Client) => Promise<T>): Promise<T> => db.write(fn);
