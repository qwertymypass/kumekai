import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createDb } from './db.js';
import { runMaintenance, startMaintenance } from './maintenance.js';
import { migrate } from './migrate.js';

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const db = createDb(config.databaseUrl);
  const applied = await migrate(db);
  // до приёма запросов: секции на ближайшие месяцы должны быть готовы
  await runMaintenance(db, new Date());
  const app = await buildApp({ db, config });
  if (applied.length > 0) app.log.info({ applied }, 'применены миграции');
  await app.listen({ port: config.port, host: '0.0.0.0' });
  const stopMaintenance = startMaintenance(db);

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
