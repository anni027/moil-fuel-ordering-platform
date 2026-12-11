import pg from 'pg';
import { startRedisNotificationScheduler } from './notification-scheduler.js';
import { parseTransportConfig, runNotificationWorker, startNotificationLoop } from './notifications.js';
import { authKey } from './config.js';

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
if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
  console.error('MOIL_NOTIFICATION_BATCH must be an integer from 1 to 100.');
  process.exit(1);
}

let config;
try {
  config = parseTransportConfig(process.env);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}

// Code messages decrypt their sealed OTP at send time. Without a valid key
// they are recorded as code_unavailable instead of failing the process.
let codeKey: Buffer | null = null;
try {
  codeKey = authKey(process.env);
} catch {
  codeKey = null;
}

const pool = new pg.Pool({ connectionString: url, max: 2, connectionTimeoutMillis: 5_000 });
pool.on('error', () => console.error('An idle notification database connection failed.'));
const log = {
  error: (message: string) => console.error(JSON.stringify({ level: 'error', message })),
  warn: (message: string) => console.error(JSON.stringify({ level: 'warn', message })),
};

if (loop) {
  const redisUrl = process.env.MOIL_NOTIFICATION_REDIS_URL;
  const paused = !dryRun && config.email.kind === 'disabled' && config.whatsapp.kind === 'disabled'
    && config.sms.kind === 'disabled';
  let running: { ready?: Promise<void>; stop(): Promise<void> };
  try {
    running = redisUrl
      ? startRedisNotificationScheduler({ redisUrl, intervalMs, log, poll: async (signal) => {
          if (!paused && !signal.aborted) await runNotificationWorker({ db: pool, config, limit, dryRun, codeKey, log });
        } })
      : startNotificationLoop({ db: pool, config, intervalMs, limit, dryRun, codeKey, log });
  } catch {
    console.error('Notification worker scheduler configuration is invalid.');
    await pool.end();
    process.exit(1);
  }
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    try {
      await running.stop();
      await pool.end();
    } catch {
      console.error('Notification worker shutdown failed.');
      process.exitCode = 1;
    }
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
  try {
    await running.ready;
    if (!stopping) console.log(JSON.stringify({ event: 'notification_worker_started',
      scheduler: redisUrl ? 'redis' : 'local', intervalMs, limit, dryRun, paused,
      email: config.email.kind, whatsapp: config.whatsapp.kind, sms: config.sms.kind }));
  } catch {
    if (!stopping) {
      console.error('Notification worker scheduler could not start.');
      process.exitCode = 1;
      await shutdown();
    }
  }
} else {
  try {
    const summary = await runNotificationWorker({ db: pool, config, limit, dryRun, codeKey, log });
    console.log(JSON.stringify({ event: 'notification_worker_run', dryRun,
      email: config.email.kind, whatsapp: config.whatsapp.kind, sms: config.sms.kind, ...summary }));
    await pool.end();
  } catch (error) {
    console.error(JSON.stringify({ event: 'notification_worker_failed',
      message: error instanceof Error ? error.message : String(error) }));
    await pool.end();
    process.exit(1);
  }
}
