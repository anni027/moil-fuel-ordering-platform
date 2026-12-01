import fs from 'node:fs';
import https from 'node:https';
import { config, isProd } from './config.js';
import { buildServer } from './bootstrap.js';
import { seedDemo } from './seed.js';

const { app, db, raw, backup } = await buildServer();

if (config.seedDemo) {
  if (isProd && process.env.ALLOW_DEMO_IN_PROD !== 'true') {
    console.error('SEED_DEMO is set in production. Refusing: demo accounts have well-known passwords. (Set ALLOW_DEMO_IN_PROD=true only for a throwaway staging demo.)');
    process.exit(1);
  }
  const r = await seedDemo(db, raw);
  if (r.seeded) console.log('Demo data loaded. Demo password for all demo users: see README (Demo accounts).');
}

let server;
if (config.tlsCert && config.tlsKey) {
  server = https.createServer({ cert: fs.readFileSync(config.tlsCert), key: fs.readFileSync(config.tlsKey), minVersion: 'TLSv1.3' }, app);
} else {
  server = app;
}
const listener = server.listen(config.port, () => {
  console.log(`MOIL Fuel Ordering listening on ${config.tlsCert ? 'https' : 'http'}://0.0.0.0:${config.port}  (${isProd ? 'production' : 'development'})`);
  console.log(`  backup store: ${backup.store.describe()}`);
  if (!config.tlsCert && isProd) console.log('  TLS is expected to be terminated by the reverse proxy in front of this process (TLS 1.3 only, see deploy/Caddyfile).');
});

async function shutdown(sig) {
  console.log(`${sig} received, flushing backup journal and shutting down...`);
  backup.stop();
  try { await backup.flushJournal(); } catch (e) { console.error('final journal flush failed:', e.message); }
  listener.close(() => { raw.close(); process.exit(0); });
  setTimeout(() => process.exit(1), 8000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
