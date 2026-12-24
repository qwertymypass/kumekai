import pg from 'pg';

export type Db = pg.Pool;

export function createDb(url: string): Db {
  // без предела ожидания запросы зависали бы вместе с недоступной базой
  const db = new pg.Pool({ connectionString: url, connectionTimeoutMillis: 5000 });
  // без обработчика обрыв простаивающего соединения роняет процесс
  db.on('error', (error) => console.error(`Соединение с базой потеряно: ${error.message}`));
  // у выданного из пула соединения обработчика пула нет, и обрыв внутри транзакции
  // тоже ронял бы процесс; ошибку всё равно получит текущий или следующий запрос
  db.on('connect', (client) => client.on('error', () => {}));
  return db;
}

export async function tx<T>(db: Db, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  let broken = false;
  try {
    await client.query('begin');
    const result = await fn(client);
    await client.query('commit');
    return result;
  } catch (error) {
    // соединение, на котором не прошёл откат, в пул не возвращается
    await client.query('rollback').catch(() => {
      broken = true;
    });
    throw error;
  } finally {
    client.release(broken);
  }
}
