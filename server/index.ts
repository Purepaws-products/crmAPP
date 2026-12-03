import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.ts';
import { DEFAULT_DB_PATH, openDb } from './db.ts';
import { isEmpty, seedDatabase } from './seed.ts';
import { authConfigFromEnv } from './auth.ts';
import { scheduleSync, wooConfigFromEnv } from './woocommerce.ts';
import { emailConfigFromEnv, resendSender } from './email.ts';
import { ensureDefaultWorkflows, scheduleWorkflows } from './workflows.ts';

const port = Number(process.env.PORT ?? 3001);
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const db = openDb();

// First run: load mock data so the app has something to show. Set SEED_ON_EMPTY=false to start blank.
if (process.env.SEED_ON_EMPTY !== 'false' && isEmpty(db)) {
  seedDatabase(db);
  console.log('Empty database: loaded mock data.');
}

// Ready-made email sequences, added once and paused until the team switches them on.
ensureDefaultWorkflows(db);

const auth = authConfigFromEnv();
const woo = wooConfigFromEnv();
const app = createApp(db, { staticDir: path.join(rootDir, 'dist'), auth, woo });

// Pull new store customers and orders automatically (hourly by default) once the app is protected.
if (woo && (auth.password || process.env.ALLOW_SYNC_WITHOUT_PASSWORD === 'true')) {
  scheduleSync(db, woo, Math.max(5, Number(process.env.WOO_SYNC_MINUTES) || 60));
  console.log('Online store sync enabled.');
}
// Workflow emails: enrol and send every 15 minutes once Resend is set up and the app is protected.
const email = emailConfigFromEnv();
if (email && auth.password) {
  scheduleWorkflows(db, email, resendSender(email), auth.secret, Math.max(5, Number(process.env.WORKFLOW_RUN_MINUTES) || 15));
  console.log(`Workflow emails enabled (sending as ${email.from}).`);
}
if (!auth.password) console.warn('APP_PASSWORD is not set: anyone who can reach this server can use the CRM.');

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
