import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.ts';
import { DEFAULT_DB_PATH, openDb } from './db.ts';
import { isEmpty, seedDatabase } from './seed.ts';

const port = Number(process.env.PORT ?? 3001);
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const db = openDb();

// First run: load mock data so the app has something to show. Set SEED_ON_EMPTY=false to start blank.
if (process.env.SEED_ON_EMPTY !== 'false' && isEmpty(db)) {
  seedDatabase(db);
  console.log('Empty database: loaded mock data.');
}

const app = createApp(db, { staticDir: path.join(rootDir, 'dist') });

const server = app.listen(port, () => {
  console.log(`CRM API listening on http://localhost:${port}  (db: ${DEFAULT_DB_PATH})`);
});

const shutdown = () => {
  server.close(() => {
    db.close();
    process.exit(0);
  });
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
