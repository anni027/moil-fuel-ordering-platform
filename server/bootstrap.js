import fs from 'node:fs';
import { config } from './config.js';
import { openRaw, migrate, appFacade } from './db.js';
import { BackupService } from './backup.js';
import { createApp } from './app.js';
import { nowIso } from './lib.js';
import { startJobs } from './jobs.js';

const BASE_PRICES = [
  // placeholders: Admin sets the real rates in Accounting > Pricing
  { product: 'Diesel', pump: 35.0, bulk: 32.5 },
  { product: 'Petrol', pump: 36.9, bulk: 34.2 },
];

export function initDb() {
  const raw = openRaw(config.dbPath);
  migrate(raw);
  const t = nowIso();
  for (const p of BASE_PRICES)
    raw.prepare('INSERT OR IGNORE INTO price_list(id,product,pump_rate,bulk_rate,updated_at) VALUES (?,?,?,?,?)').run(p.product, p.product, p.pump, p.bulk, t);
  try { fs.chmodSync(config.dbPath, 0o600); } catch { /* best effort */ }
  return { raw, db: appFacade(raw) };
}

export async function buildServer({ withBackup = true } = {}) {
  const { raw, db } = initDb();
  const backup = new BackupService(raw);
  const app = createApp({ db, backup });
  if (withBackup) await backup.start();
  const jobs = startJobs(db);
  const origStop = backup.stop.bind(backup);
  backup.stop = () => { jobs.stop(); origStop(); };
  return { app, db, raw, backup, jobs };
}
