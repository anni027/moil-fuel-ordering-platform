import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startTestServer, paymentForm, tomorrow, veh } from './helpers.js';

let S, admin, cust;
before(async () => {
  S = await startTestServer();
  admin = S.client();
  await admin.login(S.DEMO.admin.email, S.DEMO.admin.password);
  cust = S.client();
  await cust.login('mwansa.kabaso@kabwefuels.co.zm', S.DEMO.customerPassword);
});
after(() => S.close());

const openRestored = async (file) => (await import('better-sqlite3')).default(file, { readonly: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const files = (dir) => fs.readdirSync(dir, { recursive: true }).filter((f) => fs.statSync(path.join(dir, f)).isFile());

test('continuous backup: every write is shipped as an encrypted journal segment within seconds', async () => {
  const before = (await S.backup.status()).journalLastId;
  const o = await cust.post('/orders', { plant: 'LSK-01', product: 'Diesel', qty: 500, date: tomorrow(), vehicles: veh(), reference: 'BACKUP-SECRET-REF' });
  assert.equal(o.status, 201);
  await sleep(900); // the write hook ships on its own, without anyone calling flush
  const st = await S.backup.status();
  assert.ok(st.journalLastId > before, 'journal advanced by itself');
  assert.equal(st.pendingEntries, 0);
  assert.ok(st.lagSeconds < 5);
  const segs = fs.readdirSync(path.join(S.root, 'backup', 'journal'));
  assert.ok(segs.length >= 1 && segs.every((s) => s.endsWith('.enc')));
  // ciphertext only: no business data readable in the backup store
  const blob = files(path.join(S.root, 'backup')).map((f) => fs.readFileSync(path.join(S.root, 'backup', f))).filter((b, i) => !files(path.join(S.root, 'backup'))[i].endsWith('.json'));
  for (const b of blob) {
    const text = b.toString('latin1');
    assert.ok(!text.includes('BACKUP-SECRET-REF') && !text.includes('Kabwe Fuels') && !text.includes('SQLite format'), 'backup objects must be encrypted');
  }
  assert.equal(st.storeKind, 'local');
  assert.match(st.encryption, /AES-256-GCM/);
});

test('backup store is separate from the live database and refuses to share its directory', async () => {
  const { makeStore } = await import('../server/backup.js');
  const { config } = await import('../server/config.js');
  assert.ok(!path.resolve(config.backupDir).startsWith(path.resolve(config.dataDir)));
  const orig = config.backupDir;
  config.backupDir = path.join(config.dataDir, 'inside');
  assert.throws(() => makeStore(), /must be separate/);
  config.backupDir = orig;
});

test('point-in-time restore: "yesterday 09:00" style restore returns the database exactly as it was at that moment', async () => {
  await S.backup.snapshot();
  const A = await cust.post('/vehicles', { vehicleNo: 'AAA 111', driverName: 'Before Moment', driverNo: 'D-A' });
  assert.equal(A.status, 201);
  await S.backup.flushJournal();
  await sleep(30);
  const T1 = new Date().toISOString();
  await sleep(30);
  const B = await cust.post('/vehicles', { vehicleNo: 'BBB 222', driverName: 'After Moment', driverNo: 'D-B' });
  assert.equal(B.status, 201);
  const gone = await cust.del(`/vehicles/${A.data.id}`);
  assert.equal(gone.status, 200);
  await S.backup.flushJournal();

  const atT1 = path.join(S.root, 'pitr-t1.db');
  const r1 = await S.backup.restoreTo({ target: T1, dest: atT1 });
  assert.equal(r1.integrity, 'ok');
  assert.ok(r1.auditChain.ok);
  assert.ok(r1.journalEntriesApplied > 0, 'journal replay was needed on top of the snapshot');
  let db = await openRestored(atT1);
  assert.ok(db.prepare("SELECT 1 FROM vehicles WHERE vehicle_no = 'AAA 111'").get(), 'A existed at T1');
  assert.ok(!db.prepare("SELECT 1 FROM vehicles WHERE vehicle_no = 'BBB 222'").get(), 'B did not exist yet at T1');
  db.close();

  const latest = path.join(S.root, 'pitr-now.db');
  const r2 = await S.backup.restoreTo({ target: null, dest: latest });
  db = await openRestored(latest);
  assert.ok(!db.prepare("SELECT 1 FROM vehicles WHERE vehicle_no = 'AAA 111'").get(), 'deletion replayed');
  assert.ok(db.prepare("SELECT 1 FROM vehicles WHERE vehicle_no = 'BBB 222'").get());
  assert.ok(db.prepare("SELECT COUNT(*) n FROM orders").get().n >= 8);
  db.close();
  assert.ok(r2.journalEntriesApplied >= r1.journalEntriesApplied);

  // restored copy is a real working database: triggers (journal + append-only) are back in place
  const { openRaw } = await import('../server/db.js');
  const w = openRaw(latest);
  assert.throws(() => w.prepare('UPDATE audit_log SET action = 1 WHERE id = 1').run(), /append-only/);
  w.close();

  // nothing before the oldest restore point
  await assert.rejects(S.backup.restoreTo({ target: '2001-01-01T00:00:00Z', dest: path.join(S.root, 'x.db') }), /no restore point/i);
});

test('restore is exposed to Admin as restore-to-staging; production data is never touched', async () => {
  const liveBefore = S.raw.prepare('SELECT COUNT(*) n FROM vehicles').get().n;
  const r = await admin.post('/admin/backup/restore', { target: new Date().toISOString() });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(r.data.stagingFile.endsWith('.db'));
  assert.equal(r.data.integrity, 'ok');
  assert.equal(S.raw.prepare('SELECT COUNT(*) n FROM vehicles').get().n, liveBefore);
  assert.equal((await admin.post('/admin/backup/restore', { target: 'not a date' })).status, 400);
  assert.equal((await cust.post('/admin/backup/restore', {})).status, 403);
});

test('restore test: restores the latest state to a staging copy and checks integrity, row counts and the audit chain', async () => {
  const t = await S.backup.restoreTest({ trigger: 'test' });
  assert.equal(t.ok, true, JSON.stringify(t));
  assert.equal(t.integrity, 'ok');
  assert.equal(t.auditChainOk, true);
  assert.deepEqual(t.rowCountDiffs, []);
  const st = await S.backup.status();
  assert.equal(st.lastRestoreTest.ok, true);
  assert.ok(Date.parse(st.nextRestoreTestDue) > Date.now() + 29 * 86400000, 'next test due in ~30 days');
  const viaApi = await admin.post('/admin/backup/restore-test');
  assert.equal(viaApi.data.ok, true);
});

test('uploads (proof of payment files) are replicated to the backup store encrypted, and come back on restore', async () => {
  const up = await cust.req('POST', '/payments', undefined, { form: paymentForm({ reference: 'POP-BK-1' }) });
  assert.equal(up.status, 201);
  await sleep(300);
  const list = fs.readdirSync(path.join(S.root, 'backup', 'uploads'));
  assert.ok(list.length >= 1);
  const raw = fs.readFileSync(path.join(S.root, 'backup', 'uploads', list[0]));
  assert.ok(!raw.toString('latin1').includes('%PDF'), 'encrypted');
  await S.backup.flushJournal();
  const dest = path.join(S.root, 'with-uploads', 'r.db');
  const r = await S.backup.restoreTo({ dest, withUploads: true });
  assert.ok(r.uploads >= 1);
  const sha = S.raw.prepare("SELECT proof_sha256 s FROM payments WHERE reference = 'POP-BK-1'").get().s;
  assert.ok(fs.readFileSync(path.join(S.root, 'with-uploads', 'uploads', 'proofs', sha)).toString().startsWith('%PDF'));
});

test('retention: >= 30 days kept, with a base snapshot retained so every moment in the window stays restorable', async () => {
  const store = S.backup.store;
  const mkOld = async (daysAgo, lastChangeId) => {
    const name = `old-${daysAgo}`;
    const ts = new Date(Date.now() - daysAgo * 86400000).toISOString();
    await store.put(`snapshots/${name}.db.enc`, Buffer.from('x'));
    await store.put(`snapshots/${name}.meta.json`, Buffer.from(JSON.stringify({ ts, lastChangeId, sha256: 'x', bytes: 1, counts: {} })));
    return name;
  };
  await mkOld(80, 1); await mkOld(50, 2); const base = await mkOld(35, 3); const inWindow = await mkOld(10, 4);
  const res = await S.backup.prune(30);
  assert.equal(res.removedSnapshots, 2, 'only snapshots older than the newest pre-window snapshot are removed');
  const names = (await S.backup.listSnapshots()).map((s) => s.name);
  assert.ok(names.includes(base) && names.includes(inWindow));
  assert.ok(!names.includes('old-80') && !names.includes('old-50'));
  // retention below 30 days is not honoured even if asked
  const r2 = await S.backup.prune(1);
  assert.equal(r2.removedSnapshots, 0);
  await store.del(`snapshots/${base}.db.enc`); await store.del(`snapshots/${base}.meta.json`);
  await store.del(`snapshots/${inWindow}.db.enc`); await store.del(`snapshots/${inWindow}.meta.json`);
});

test('a corrupted or tampered backup is detected, never silently restored', async () => {
  const snap = (await S.backup.listSnapshots()).at(-1);
  const f = path.join(S.root, 'backup', 'snapshots', `${snap.name}.db.enc`);
  const orig = fs.readFileSync(f);
  const bad = Buffer.from(orig); bad[bad.length - 40] ^= 0xff;
  fs.writeFileSync(f, bad);
  await assert.rejects(S.backup.restoreTo({ dest: path.join(S.root, 'tamper.db') }), /auth|Unsupported state|corrupt/i);
  fs.writeFileSync(f, orig);
  const ok = await S.backup.restoreTo({ dest: path.join(S.root, 'tamper-ok.db') });
  assert.equal(ok.integrity, 'ok');
});

test('monitoring: a failing backup store turns health red, raises a critical alert within a minute check, and recovers', async () => {
  const store = S.backup.store;
  const realPut = store.put.bind(store);
  store.put = async () => { throw new Error('disk full (simulated)'); };
  await cust.post('/vehicles', { vehicleNo: 'FAIL 001', driverName: 'Fail Test', driverNo: 'D-F' });
  await assert.rejects(S.backup.flushJournal(), /disk full/);
  const st = await S.backup.monitor();
  assert.equal(st.health, 'failing');
  assert.ok(st.issues.some((i) => /Journal shipping is failing/.test(i)));
  assert.ok(S.raw.prepare("SELECT 1 FROM alerts WHERE type = 'backup_health' AND level = 'critical' AND acknowledged = 0").get());
  const live = (await admin.get('/admin/backup/status')).data;
  assert.equal(live.health, 'failing');
  store.put = realPut;
  await S.backup.flushJournal();
  const after = await S.backup.status();
  assert.equal(after.pendingEntries, 0);
  assert.ok(!after.issues.some((i) => /failing/.test(i)));
});

test('status API exposes what the Security & Backup centre shows', async () => {
  const s = (await admin.get('/admin/backup/status')).data;
  for (const k of ['health', 'mode', 'encryption', 'store', 'lastJournalShipAt', 'lagSeconds', 'lastSnapshot', 'restorePoints', 'retentionDays', 'lastRestoreTest', 'nextRestoreTestDue', 'restorableFrom'])
    assert.ok(k in s, `status.${k}`);
  assert.ok(s.retentionDays >= 30);
  assert.ok(s.restorePoints.length >= 1);
  assert.equal((await cust.get('/admin/backup/status')).status, 403);
  const snap = await admin.post('/admin/backup/snapshot');
  assert.equal(snap.status, 200);
});
