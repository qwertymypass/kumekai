import path from 'node:path';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createDb } from './db.js';
import { runMaintenance, startMaintenance } from './maintenance.js';
import { migrate } from './migrate.js';

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const db = await createDb(config.databasePath, { memory: config.databaseMemory });
  // испорченное состояние лечит только повторное открытие файла: процесс поднимет Docker
  db.onFatal = () => {
    console.error('База остановлена из-за внутренней ошибки, перезапуск');
    process.exit(1);
  };
  // базу в памяти копировать незачем
  const backups =
    config.databasePath === ':memory:'
      ? undefined
      : path.join(path.dirname(path.resolve(config.databasePath)), 'backups');
  const applied = await migrate(db);
  await runMaintenance(db, new Date(), backups);
  const app = await buildApp({ db, config });
  if (applied.length > 0) app.log.info({ applied }, 'применены миграции');
  await app.listen({ port: config.port, host: '0.0.0.0' });
  const stopMaintenance = startMaintenance(db, backups);

  let stopping = false;
  const stop = async (signal: NodeJS.Signals) => {
    if (stopping) return;
    stopping = true;
    app.log.info({ signal }, 'остановка');
    stopMaintenance();
    try {
      // сначала дорабатывают запросы, потом закрывается база
      await app.close();
      await db.end();
    } catch (error) {
      app.log.error({ err: error }, 'ошибка при остановке');
      process.exit(1);
    }
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
