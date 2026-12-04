import pg from 'pg';
import { parseTransportConfig, runNotificationWorker, startNotificationLoop } from './notifications.js';

const url = process.env.MOIL_DATABASE_URL;
if (!url) {
  console.error('MOIL_DATABASE_URL is required to run the notification worker.');
  process.exit(1);
}

const args = new Set(process.argv.slice(2));
const dryRun = args.has('--dry-run');
const loop = args.has('--loop');
const intervalMs = Number(process.env.MOIL_NOTIFICATION_INTERVAL_MS ?? 30_000);
const limit = Number(process.env.MOIL_NOTIFICATION_BATCH ?? 20);

let config;
try {
  config = parseTransportConfig(process.env);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: url, max: 2, connectionTimeoutMillis: 5_000 });
const log = {
  error: (message: string) => console.error(JSON.stringify({ level: 'error', message })),
  warn: (message: string) => console.error(JSON.stringify({ level: 'warn', message })),
};

if (loop) {
  const running = startNotificationLoop({ db: pool, config, intervalMs, limit, log });
  console.log(JSON.stringify({ event: 'notification_worker_started', intervalMs, limit, dryRun,
    email: config.email.kind, whatsapp: config.whatsapp.kind }));
  const shutdown = async () => {
    running.stop();
    await pool.end();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
} else {
  try {
    const summary = await runNotificationWorker({ db: pool, config, limit, dryRun, log });
    console.log(JSON.stringify({ event: 'notification_worker_run', dryRun,
      email: config.email.kind, whatsapp: config.whatsapp.kind, ...summary }));
    await pool.end();
  } catch (error) {
    console.error(JSON.stringify({ event: 'notification_worker_failed',
      message: error instanceof Error ? error.message : String(error) }));
    await pool.end();
    process.exit(1);
  }
}
