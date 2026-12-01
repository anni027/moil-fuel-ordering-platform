#!/usr/bin/env node
// Disaster recovery from the encrypted backup store.
//   node scripts/restore.js --list
//   node scripts/restore.js --target 2026-11-20T09:00:00Z [--out ./data/staging/restore.db]      (build a restored copy, production untouched)
//   node scripts/restore.js --target <iso|latest> --apply --yes                                   (replace the live database; STOP THE APP FIRST)
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../server/config.js';
import { openRaw, migrate } from '../server/db.js';
import { BackupService } from '../server/backup.js';

const has = (k) => process.argv.includes('--' + k);
const arg = (k) => { const i = process.argv.indexOf('--' + k); return i > -1 ? process.argv[i + 1] : ''; };

const probe = openRaw(':memory:'); migrate(probe); // BackupService needs a handle for its state tables; the store is what we read
const svc = new BackupService(probe);

if (has('list')) {
  const snaps = await svc.listSnapshots();
  console.log(`Store: ${svc.store.describe()}\n${snaps.length} snapshot(s):`);
  for (const s of snaps) console.log(`  ${s.ts}  ${s.name}  ${(s.bytes / 1024).toFixed(0)} KB`);
  process.exit(0);
}
const t = arg('target');
if (!t) { console.error('Give --target <ISO time|latest> (or --list).'); process.exit(1); }
const target = t === 'latest' ? null : new Date(t).toISOString();
const apply = has('apply');
const dest = apply ? path.join(config.dataDir, `restore-candidate-${Date.now()}.db`) : path.resolve(arg('out') || path.join(config.dataDir, 'staging', `restore-${Date.now()}.db`));
const out = await svc.restoreTo({ target, dest, withUploads: apply });
console.log(JSON.stringify(out, null, 2));
if (out.integrity !== 'ok' || !out.auditChain?.ok) { console.error('Restored copy FAILED verification. Not applying.'); process.exit(2); }
if (!apply) { console.log(`\nRestored copy written to ${dest}. Production was not touched.`); process.exit(0); }
if (!has('yes')) { console.error('\n--apply replaces the live database. The app must be stopped. Re-run with --yes to proceed.'); fs.rmSync(dest, { force: true }); process.exit(1); }

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
if (fs.existsSync(config.dbPath)) fs.copyFileSync(config.dbPath, path.join(config.dataDir, `pre-restore-${stamp}.db`));
for (const ext of ['-wal', '-shm']) fs.rmSync(config.dbPath + ext, { force: true });
fs.renameSync(dest, config.dbPath);
const up = path.join(path.dirname(dest), 'uploads', 'proofs');
if (fs.existsSync(up)) { fs.mkdirSync(path.join(config.uploadsDir, 'proofs'), { recursive: true }); for (const f of fs.readdirSync(up)) fs.copyFileSync(path.join(up, f), path.join(config.uploadsDir, 'proofs', f)); }
console.log(`\nLive database replaced. The previous one is kept as pre-restore-${stamp}.db. Start the app again.`);
