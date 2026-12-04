import { createApp } from './app.js';
import { config } from './config.js';
import { checkRuntime, pool } from './db.js';
import { registerStagingPortal } from './staging-portal.js';

try {
  const { databaseUrl, port, origin, authKey } = config();
  const db = pool(databaseUrl);
  db.on('error', () => process.stderr.write('An idle database connection failed.\n'));
  try {
    await checkRuntime(db);
    const app = await createApp({ db, origin, authKey, logger: true,
      dualCreditApproval: process.env.MOIL_DUAL_CREDIT_APPROVAL === '1' });
    if (process.env.MOIL_RUN_MODE === 'railway-staging') {
      await registerStagingPortal(app, new URL('../portal/', import.meta.url));
    }
    app.addHook('onClose', async () => db.end());
    await app.listen({ host: '127.0.0.1', port });
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      process.once(signal, () => void app.close().catch(() => { process.exitCode = 1; }));
    }
  } catch (error) {
    await db.end();
    throw error;
  }
} catch (error) {
  // Connection details and SQL error messages can contain credentials or PII.
  const err = error as Error & { code?: string };
  console.error(err.code ? `Platform startup failed (${err.code}).` : err.message);
  process.exitCode = 1;
}
