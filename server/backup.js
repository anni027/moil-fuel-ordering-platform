import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { config } from './config.js';
import { sha256, aesEncrypt, aesDecrypt } from './crypto.js';
import { openRaw, dropTriggers, installTriggers, TRACKED } from './db.js';
import { events } from './events.js';
import { raiseAlert } from './alerts.js';
import { getSettings } from './settings.js';
import { verifyChain } from './audit.js';
import { nowIso } from './lib.js';

// =============================================================================================
// Backup design
//   1. Continuous: every INSERT/UPDATE/DELETE on a business table lands in change_log (database
//      triggers). A flusher ships new rows within ~2 s, as AES-256-GCM encrypted journal segments,
//      to a backup store that is separate from the live database (different directory/volume,
//      or an S3 bucket). Nothing waits for a nightly job.
//   2. Snapshots: an encrypted full copy every SNAPSHOT_EVERY_MIN (default 60 min).
//   3. Point-in-time restore = newest snapshot <= target time + replay of journal entries <= target.
//   4. Retention: >= 30 days. We always keep one snapshot older than the cutoff so any moment
//      inside the window stays restorable.
//   5. Restore test: restore the latest state into a staging file, verify integrity and counts.
//      Runs monthly (and on demand). A failure raises an alert.
// =============================================================================================

const pad = (n) => String(n).padStart(12, '0');

class LocalStore {
  constructor(dir) { this.dir = dir; this.kind = 'local'; fs.mkdirSync(dir, { recursive: true }); }
  describe() { return `local:${this.dir}`; }
  async put(key, buf) {
    const f = path.join(this.dir, key);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const tmp = `${f}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, buf, { mode: 0o600 });
    fs.renameSync(tmp, f);
  }
  async get(key) { return fs.readFileSync(path.join(this.dir, key)); }
  async exists(key) { return fs.existsSync(path.join(this.dir, key)); }
  async del(key) { fs.rmSync(path.join(this.dir, key), { force: true }); }
  async list(prefix) {
    const d = path.join(this.dir, prefix);
    if (!fs.existsSync(d)) return [];
    return fs.readdirSync(d).filter((n) => !n.includes('.tmp-')).sort().map((n) => ({ key: `${prefix}${n}`, size: fs.statSync(path.join(d, n)).size }));
  }
}

// S3-compatible (AWS S3 af-south-1 / Johannesburg, Backblaze, Wasabi, MinIO...). Needs `npm i @aws-sdk/client-s3`
// and credentials in the standard AWS_* environment variables. NOT exercised by the automated tests.
class S3Store {
  constructor(cfg) { this.cfg = cfg; this.kind = 's3'; this.sdk = null; this.client = null; }
  describe() { return `s3://${this.cfg.bucket}/${this.cfg.prefix}`; }
  async init() {
    if (this.client) return;
    this.sdk = await import('@aws-sdk/client-s3');
    this.client = new this.sdk.S3Client({ region: this.cfg.region, endpoint: this.cfg.endpoint, forcePathStyle: !!this.cfg.endpoint });
  }
  k(key) { return `${this.cfg.prefix}${key}`; }
  async put(key, buf) { await this.init(); await this.client.send(new this.sdk.PutObjectCommand({ Bucket: this.cfg.bucket, Key: this.k(key), Body: buf, ServerSideEncryption: 'AES256' })); }
  async get(key) {
    await this.init();
    const r = await this.client.send(new this.sdk.GetObjectCommand({ Bucket: this.cfg.bucket, Key: this.k(key) }));
    return Buffer.from(await r.Body.transformToByteArray());
  }
  async exists(key) {
    await this.init();
    try { await this.client.send(new this.sdk.HeadObjectCommand({ Bucket: this.cfg.bucket, Key: this.k(key) })); return true; } catch { return false; }
  }
  async del(key) { await this.init(); await this.client.send(new this.sdk.DeleteObjectCommand({ Bucket: this.cfg.bucket, Key: this.k(key) })); }
  async list(prefix) {
    await this.init();
    const out = [];
    let token;
    do {
      const r = await this.client.send(new this.sdk.ListObjectsV2Command({ Bucket: this.cfg.bucket, Prefix: this.k(prefix), ContinuationToken: token }));
      for (const o of r.Contents || []) out.push({ key: o.Key.slice(this.cfg.prefix.length), size: o.Size });
      token = r.IsTruncated ? r.NextContinuationToken : undefined;
    } while (token);
    return out.sort((a, b) => a.key.localeCompare(b.key));
  }
}

export function makeStore() {
  if (config.s3) return new S3Store(config.s3);
  const live = path.resolve(config.dataDir);
  const b = path.resolve(config.backupDir);
  if (b === live || b.startsWith(live + path.sep) || live.startsWith(b + path.sep))
    throw new Error('BACKUP_DIR must be separate from DATA_DIR (use a different disk/volume, or S3), otherwise one failure takes out both');
  return new LocalStore(b);
}

const COUNT_TABLES = TRACKED.filter((t) => t !== 'alerts'); // alerts can be raised by the restore test itself

export class BackupService {
  constructor(raw, store = makeStore()) {
    this.raw = raw;
    this.store = store;
    this.key = config.backupKey;
    this.chain = Promise.resolve();
    this.timers = [];
    this.flushTimer = null;
    this.lastError = null;
    this.state = (k, d = null) => { const r = raw.prepare('SELECT value FROM backup_state WHERE id = ?').get(k); return r ? JSON.parse(r.value) : d; };
    this.setState = (k, v) => raw.prepare('INSERT INTO backup_state(id,value) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET value = excluded.value').run(k, JSON.stringify(v));
  }

  run(kind, status, detail = {}, bytes = 0) {
    this.raw.prepare('INSERT INTO backup_runs(ts,kind,status,detail,bytes) VALUES (?,?,?,?,?)').run(nowIso(), kind, status, JSON.stringify(detail), bytes);
  }
  serial(fn) { const p = this.chain.then(fn, fn); this.chain = p.catch(() => {}); return p; }

  // ---------------- journal ----------------
  flushJournal() {
    return this.serial(async () => {
      const last = this.state('journal_last_id', 0);
      const rows = this.raw.prepare('SELECT * FROM change_log WHERE id > ? ORDER BY id LIMIT 5000').all(last);
      if (!rows.length) { this.setState('last_flush_ok_at', nowIso()); return { shipped: 0 }; }
      try {
        const body = Buffer.from(rows.map((r) => JSON.stringify(r)).join('\n'), 'utf8');
        const key = `journal/${pad(rows[0].id)}-${pad(rows.at(-1).id)}.jsonl.enc`;
        await this.store.put(key, aesEncrypt(this.key, body));
        this.setState('journal_last_id', rows.at(-1).id);
        this.setState('last_flush_ok_at', nowIso());
        this.lastError = null;
        return { shipped: rows.length };
      } catch (e) {
        this.lastError = e.message;
        this.setState('last_flush_error', { at: nowIso(), message: e.message });
        this.run('journal', 'failed', { error: e.message });
        throw e;
      }
    });
  }
  scheduleFlush() {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => { this.flushTimer = null; this.flushJournal().catch(() => {}); }, 250);
    this.flushTimer.unref?.();
  }

  // ---------------- uploads ----------------
  async syncUpload(sha) {
    const key = `uploads/${sha}.enc`;
    if (await this.store.exists(key)) return false;
    const f = path.join(config.uploadsDir, 'proofs', sha);
    if (!fs.existsSync(f)) return false;
    await this.store.put(key, aesEncrypt(this.key, fs.readFileSync(f)));
    return true;
  }
  async syncAllUploads() {
    let n = 0;
    for (const r of this.raw.prepare("SELECT DISTINCT proof_sha256 s FROM payments WHERE proof_sha256 IS NOT NULL AND proof_sha256 <> ''").all()) if (await this.syncUpload(r.s)) n++;
    return n;
  }

  // ---------------- snapshots ----------------
  snapshot() {
    return this.serial(async () => {
      const t0 = Date.now();
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const tmp = path.join(os.tmpdir(), `moil-snap-${process.pid}-${t0}.db`);
      try {
        const lastChangeId = this.raw.prepare('SELECT COALESCE(MAX(id),0) m FROM change_log').get().m;
        this.raw.prepare('VACUUM INTO ?').run(tmp);
        const buf = fs.readFileSync(tmp);
        const counts = {};
        const snapDb = openRaw(tmp);
        for (const t of COUNT_TABLES) counts[t] = snapDb.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n;
        snapDb.close();
        const meta = { ts: nowIso(), lastChangeId, sha256: sha256(buf), bytes: buf.length, counts };
        await this.store.put(`snapshots/${stamp}.db.enc`, aesEncrypt(this.key, buf));
        await this.store.put(`snapshots/${stamp}.meta.json`, Buffer.from(JSON.stringify(meta)));
        this.setState('last_snapshot', { ...meta, name: stamp });
        this.run('snapshot', 'ok', { name: stamp, ms: Date.now() - t0 }, buf.length);
        await this.syncAllUploads();
        return { name: stamp, ...meta };
      } catch (e) {
        this.run('snapshot', 'failed', { error: e.message });
        this.setState('last_snapshot_error', { at: nowIso(), message: e.message });
        throw e;
      } finally {
        fs.rmSync(tmp, { force: true });
      }
    });
  }

  async listSnapshots() {
    const items = (await this.store.list('snapshots/')).filter((o) => o.key.endsWith('.meta.json'));
    const out = [];
    for (const o of items) {
      try { out.push({ name: path.basename(o.key, '.meta.json'), ...JSON.parse((await this.store.get(o.key)).toString()) }); } catch { /* skip unreadable meta */ }
    }
    return out.sort((a, b) => a.ts.localeCompare(b.ts));
  }

  // ---------------- retention ----------------
  prune(retentionDays) {
    return this.serial(async () => {
      const days = Math.max(30, Number(retentionDays) || 30);
      const cutoff = new Date(Date.now() - days * 86400000).toISOString();
      const snaps = await this.listSnapshots();
      const older = snaps.filter((s) => s.ts < cutoff);
      if (!older.length) return { removedSnapshots: 0, removedSegments: 0 };
      const base = older.at(-1); // newest snapshot older than the window stays as the base of the window
      let removedSnapshots = 0;
      for (const s of older.slice(0, -1)) {
        await this.store.del(`snapshots/${s.name}.db.enc`);
        await this.store.del(`snapshots/${s.name}.meta.json`);
        removedSnapshots++;
      }
      let removedSegments = 0;
      for (const seg of await this.store.list('journal/')) {
        const m = /(\d{12})-(\d{12})\.jsonl\.enc$/.exec(seg.key);
        if (m && Number(m[2]) <= base.lastChangeId) { await this.store.del(seg.key); removedSegments++; }
      }
      // live change_log rows already shipped and covered by the base snapshot are no longer needed locally
      const shipped = this.state('journal_last_id', 0);
      this.raw.prepare('DELETE FROM change_log WHERE id <= ?').run(Math.min(shipped, base.lastChangeId));
      this.run('prune', 'ok', { removedSnapshots, removedSegments, cutoff });
      return { removedSnapshots, removedSegments };
    });
  }

  // ---------------- restore ----------------
  // Builds a restored database file at `dest` as of `target` (ISO time) or the latest state.
  async restoreTo({ target = null, dest, withUploads = false }) {
    const until = target || '9999-12-31T00:00:00.000Z';
    if (Number.isNaN(Date.parse(until))) throw new Error('Invalid restore time');
    const snaps = await this.listSnapshots();
    const base = [...snaps].reverse().find((s) => s.ts <= until);
    if (!base) throw new Error(`There is no restore point at or before ${until}. Oldest restore point: ${snaps[0]?.ts || 'none'}`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.rmSync(dest, { force: true });
    fs.writeFileSync(dest, aesDecrypt(this.key, await this.store.get(`snapshots/${base.name}.db.enc`)));
    if (sha256(fs.readFileSync(dest)) !== base.sha256) throw new Error('Snapshot checksum mismatch: the backup is corrupted');
    const db = openRaw(dest);
    try {
      dropTriggers(db); // replay must not generate new journal rows or trip the append-only guards
      db.pragma('foreign_keys = OFF');
      let applied = 0;
      let lastTs = base.ts;
      const segs = (await this.store.list('journal/')).filter((s) => {
        const m = /(\d{12})-(\d{12})\.jsonl\.enc$/.exec(s.key);
        return m && Number(m[2]) > base.lastChangeId;
      });
      const pkOf = {};
      for (const t of TRACKED) pkOf[t] = db.prepare(`PRAGMA table_info(${t})`).all().find((c) => c.pk === 1).name;
      const apply = db.transaction((entries) => {
        for (const e of entries) {
          const row = JSON.parse(e.row);
          const cols = Object.keys(row);
          if (e.op === 'D') db.prepare(`DELETE FROM ${e.tbl} WHERE "${pkOf[e.tbl]}" = ?`).run(e.pk);
          else db.prepare(`INSERT OR REPLACE INTO ${e.tbl} (${cols.map((c) => `"${c}"`).join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((c) => row[c]));
          applied++;
          lastTs = e.ts;
        }
      });
      for (const seg of segs) {
        const lines = aesDecrypt(this.key, await this.store.get(seg.key)).toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
        const entries = lines.filter((e) => e.id > base.lastChangeId && e.ts <= until);
        if (entries.length) apply(entries);
        if (lines.at(-1) && lines.at(-1).ts > until) break; // past the target, later segments are irrelevant
      }
      installTriggers(db);
      const counts = {};
      for (const t of COUNT_TABLES) counts[t] = db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n;
      const integrity = db.pragma('integrity_check', { simple: true });
      const chain = verifyChain(db);
      let uploads = 0;
      if (withUploads) {
        const dir = path.join(path.dirname(dest), 'uploads', 'proofs');
        fs.mkdirSync(dir, { recursive: true });
        for (const o of await this.store.list('uploads/')) {
          const sha = path.basename(o.key, '.enc');
          fs.writeFileSync(path.join(dir, sha), aesDecrypt(this.key, await this.store.get(o.key)));
          uploads++;
        }
      }
      return { snapshot: base.name, snapshotTs: base.ts, journalEntriesApplied: applied, restoredUpTo: lastTs, integrity, auditChain: chain, counts, uploads };
    } finally {
      db.close();
    }
  }

  // Monthly (and on-demand) restore test against a throwaway staging copy.
  restoreTest({ trigger = 'scheduled' } = {}) {
    return (async () => {
      await this.flushJournal();
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moil-restore-test-'));
      const dest = path.join(dir, 'staging.db');
      const t0 = Date.now();
      try {
        let r, live, diffs;
        // A write may land between "flush" and "count"; one retry separates that race from a real mismatch.
        for (let attempt = 0; attempt < 2; attempt++) {
          if (attempt) await this.flushJournal();
          r = await this.restoreTo({ target: null, dest, withUploads: false });
          live = {};
          for (const t of COUNT_TABLES) live[t] = this.raw.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n;
          diffs = Object.keys(live).filter((t) => live[t] !== r.counts[t]).map((t) => `${t}: live ${live[t]} vs restored ${r.counts[t]}`);
          if (!diffs.length) break;
        }
        const ok = r.integrity === 'ok' && r.auditChain.ok && diffs.length === 0;
        const detail = { trigger, ms: Date.now() - t0, integrity: r.integrity, auditChainOk: r.auditChain.ok, journalEntriesApplied: r.journalEntriesApplied, snapshot: r.snapshot, rowCountDiffs: diffs, tables: Object.keys(live).length };
        this.run('restore_test', ok ? 'ok' : 'failed', detail);
        this.setState('last_restore_test', { at: nowIso(), ok, ...detail });
        if (!ok) raiseAlert(this.raw, 'critical', 'restore_test_failed', `Backup restore test FAILED: ${diffs.join('; ') || r.integrity}`);
        return { ok, ...detail };
      } catch (e) {
        this.run('restore_test', 'failed', { trigger, error: e.message });
        this.setState('last_restore_test', { at: nowIso(), ok: false, trigger, error: e.message });
        raiseAlert(this.raw, 'critical', 'restore_test_failed', `Backup restore test could not complete: ${e.message}`);
        return { ok: false, error: e.message };
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    })();
  }

  // ---------------- status & monitoring ----------------
  async status() {
    const settings = getSettings(this.raw);
    const lastId = this.state('journal_last_id', 0);
    const pending = this.raw.prepare('SELECT COUNT(*) n, MIN(ts) oldest FROM change_log WHERE id > ?').get(lastId);
    const lagSeconds = pending.n ? Math.round((Date.now() - Date.parse(pending.oldest)) / 1000) : 0;
    const snaps = await this.listSnapshots().catch(() => []);
    const lastSnap = snaps.at(-1) || null;
    const lastTest = this.state('last_restore_test', null);
    const nextTestDue = lastTest ? new Date(Date.parse(lastTest.at) + 30 * 86400000).toISOString() : new Date().toISOString();
    const issues = [];
    if (this.lastError) issues.push(`Journal shipping is failing: ${this.lastError}`);
    if (lagSeconds > 120) issues.push(`Backup is ${lagSeconds}s behind the live database`);
    if (!lastSnap) issues.push('No snapshot exists yet');
    else if (Date.now() - Date.parse(lastSnap.ts) > (config.snapshotEveryMin * 2 + 5) * 60000) issues.push('The last snapshot is older than expected');
    if (!lastTest) issues.push('No restore test has been run yet');
    else if (!lastTest.ok) issues.push('The last restore test failed');
    else if (Date.now() > Date.parse(nextTestDue)) issues.push('Monthly restore test is overdue');
    const oldest = snaps[0]?.ts || null;
    return {
      health: issues.some((i) => /failing|behind|failed|No snapshot/.test(i)) ? 'failing' : issues.length ? 'attention' : 'healthy',
      issues,
      mode: 'continuous journal (about 2 s) + hourly encrypted snapshots',
      encryption: 'AES-256-GCM, key held separately from the database',
      store: this.store.describe(),
      storeKind: this.store.kind,
      lastJournalShipAt: this.state('last_flush_ok_at', null),
      pendingEntries: pending.n,
      lagSeconds,
      journalLastId: lastId,
      lastSnapshot: lastSnap && { name: lastSnap.name, ts: lastSnap.ts, bytes: lastSnap.bytes },
      restorePoints: snaps.slice(-48).reverse().map((s) => ({ name: s.name, ts: s.ts, bytes: s.bytes })),
      restorePointCount: snaps.length,
      retentionDays: Math.max(30, settings.backup_retention_days),
      restorableFrom: oldest,
      restorableTo: nowIso(),
      lastRestoreTest: lastTest,
      nextRestoreTestDue: nextTestDue,
      recentRuns: this.raw.prepare('SELECT ts, kind, status, detail, bytes FROM backup_runs ORDER BY id DESC LIMIT 15').all().map((r) => ({ ...r, detail: JSON.parse(r.detail || '{}') })),
    };
  }

  async monitor() {
    const s = await this.status();
    for (const issue of s.issues) {
      if (/failing|behind|failed|No snapshot|older than expected/.test(issue)) raiseAlert(this.raw, 'critical', 'backup_health', issue, { dedupeMinutes: 30 });
      else if (/overdue/.test(issue)) raiseAlert(this.raw, 'warning', 'backup_health', issue, { dedupeMinutes: 720 });
    }
    return s;
  }

  async start() {
    await this.flushJournal().catch(() => {});
    const snaps = await this.listSnapshots().catch(() => []);
    if (!snaps.length) await this.snapshot().catch((e) => console.error('initial snapshot failed:', e.message));
    events.on('write', () => this.scheduleFlush());
    events.on('upload', (sha) => this.syncUpload(sha).catch((e) => { this.run('upload', 'failed', { error: e.message }); }));
    if (config.disableScheduler) return;
    const every = (ms, fn) => { const t = setInterval(() => fn().catch((e) => console.error('backup job:', e.message)), ms); t.unref?.(); this.timers.push(t); };
    every(config.journalFlushMs, () => this.flushJournal());
    every(config.snapshotEveryMin * 60000, () => this.snapshot());
    every(60000, () => this.monitor());
    every(6 * 3600000, async () => {
      await this.prune(getSettings(this.raw).backup_retention_days);
      const t = this.state('last_restore_test', null);
      if (!t || Date.now() - Date.parse(t.at) > 30 * 86400000) await this.restoreTest({ trigger: 'scheduled-monthly' });
    });
    // first restore test shortly after boot so the Security centre is never empty
    const first = setTimeout(() => { if (!this.state('last_restore_test', null)) this.restoreTest({ trigger: 'first-boot' }); }, 5000);
    first.unref?.();
  }
  stop() { for (const t of this.timers) clearInterval(t); this.timers = []; if (this.flushTimer) clearTimeout(this.flushTimer); }
}
