import Database from 'better-sqlite3';

// Tables whose every INSERT/UPDATE/DELETE is captured by trigger into change_log.
// change_log is what makes continuous backup and point-in-time restore possible:
// nothing the app writes can bypass it, whichever code path wrote it.
export const TRACKED = [
  'users', 'customers', 'customer_prices', 'price_list', 'station_rates', 'stations', 'orders', 'invoices', 'payments',
  'receipts', 'stock_events', 'vehicles', 'settings', 'counters', 'audit_log', 'alerts',
  'delivery_proofs', 'email_outbox', 'tanks', 'dip_charts', 'dip_readings', 'station_schedule', 'notifications', 'reminder_log',
];

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL, phone TEXT DEFAULT '',
  role TEXT NOT NULL CHECK (role IN ('admin','customer','station')),
  sub_role TEXT DEFAULT '', customer_id TEXT, station_code TEXT,
  password_hash TEXT NOT NULL, must_change_password INTEGER NOT NULL DEFAULT 0, password_changed_at TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
  totp_secret_enc TEXT, totp_enabled INTEGER NOT NULL DEFAULT 0, totp_last_step INTEGER DEFAULT 0,
  failed_logins INTEGER NOT NULL DEFAULT 0, locked_until TEXT, last_login_at TEXT, last_login_ip TEXT,
  created_by TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
  ip TEXT, user_agent TEXT, mfa_ok INTEGER NOT NULL DEFAULT 0, mfa_fails INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS customers (
  id TEXT PRIMARY KEY, company TEXT NOT NULL, station_name TEXT, location TEXT, contact TEXT, email TEXT, phone TEXT,
  credit_zmk REAL NOT NULL DEFAULT 0, credit_litres REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'Active', depot_code TEXT, products TEXT DEFAULT 'Diesel, Petrol',
  payment_terms_days INTEGER NOT NULL DEFAULT 30, created_at TEXT NOT NULL,
  blacklist_reason TEXT, blacklisted_at TEXT
);
CREATE TABLE IF NOT EXISTS price_list (
  id TEXT PRIMARY KEY, product TEXT NOT NULL UNIQUE, pump_rate REAL NOT NULL, bulk_rate REAL NOT NULL,
  updated_at TEXT, updated_by TEXT
);
-- Station-published rates: a Station Manager (or Admin) sets the pump/bulk rate for their own station.
-- Orders use the station rate when present, otherwise the global price_list. Customer overrides still win on bulk.
CREATE TABLE IF NOT EXISTS station_rates (
  id TEXT PRIMARY KEY, station_code TEXT NOT NULL, product TEXT NOT NULL, pump_rate REAL NOT NULL, bulk_rate REAL NOT NULL,
  updated_at TEXT, updated_by TEXT, UNIQUE (station_code, product)
);
CREATE TABLE IF NOT EXISTS customer_prices (
  id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, product TEXT NOT NULL, bulk_rate REAL NOT NULL,
  updated_at TEXT, updated_by TEXT, UNIQUE (customer_id, product)
);
CREATE TABLE IF NOT EXISTS stations (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, location TEXT, manager_name TEXT,
  diesel REAL NOT NULL DEFAULT 0, diesel_cap REAL NOT NULL DEFAULT 0,
  petrol REAL NOT NULL DEFAULT 0, petrol_cap REAL NOT NULL DEFAULT 0, updated_at TEXT
);
CREATE TABLE IF NOT EXISTS vehicles (
  id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, vehicle_no TEXT NOT NULL, driver_name TEXT NOT NULL,
  driver_no TEXT NOT NULL, driver_phone TEXT DEFAULT '', vehicle_type TEXT DEFAULT 'Truck', capacity REAL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'Active'
);
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, plant_code TEXT NOT NULL, product TEXT NOT NULL,
  qty REAL NOT NULL, bulk_rate REAL NOT NULL, pump_rate REAL NOT NULL, amount REAL NOT NULL,
  vat_rate REAL NOT NULL, vat_inclusive INTEGER NOT NULL,
  reference TEXT, station_name TEXT, location TEXT, collection_date TEXT NOT NULL, vehicles TEXT NOT NULL,
  status TEXT NOT NULL, approved INTEGER NOT NULL DEFAULT 0,
  otp_hash TEXT NOT NULL, otp_expires_at TEXT NOT NULL, otp_used INTEGER NOT NULL DEFAULT 0,
  otp_failed INTEGER NOT NULL DEFAULT 0, otp_locked_until TEXT,
  created_by TEXT, created_at TEXT NOT NULL, collected_at TEXT, collected_by TEXT,
  cancelled_at TEXT, cancel_reason TEXT, invoice_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id);
CREATE INDEX IF NOT EXISTS idx_orders_plant ON orders(plant_code);
CREATE TABLE IF NOT EXISTS invoices (
  id TEXT PRIMARY KEY, order_id TEXT NOT NULL UNIQUE, customer_id TEXT NOT NULL, plant_code TEXT NOT NULL,
  station_name TEXT, issued_at TEXT NOT NULL, due_date TEXT NOT NULL, product TEXT NOT NULL, qty REAL NOT NULL,
  bulk_rate REAL NOT NULL, pump_rate REAL NOT NULL, net REAL NOT NULL, vat REAL NOT NULL, gross REAL NOT NULL,
  vat_rate REAL NOT NULL, vat_inclusive INTEGER NOT NULL, discount_saved REAL NOT NULL,
  truck TEXT, driver TEXT, otp_mask TEXT, otp_verified_at TEXT, created_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_invoices_customer ON invoices(customer_id);
CREATE TABLE IF NOT EXISTS payments (
  id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, date TEXT NOT NULL, amount REAL NOT NULL, reference TEXT,
  description TEXT, status TEXT NOT NULL DEFAULT 'Pending Approval', proof_name TEXT, proof_sha256 TEXT,
  proof_mime TEXT, proof_size INTEGER, submitted_by TEXT, approved_by TEXT, approved_at TEXT,
  reject_reason TEXT, litres_equiv REAL DEFAULT 0, receipt_id TEXT, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_payments_customer ON payments(customer_id);
CREATE TABLE IF NOT EXISTS receipts (
  id TEXT PRIMARY KEY, payment_id TEXT NOT NULL UNIQUE, customer_id TEXT NOT NULL, amount REAL NOT NULL,
  issued_at TEXT NOT NULL, approved_by TEXT, reference TEXT, allocations TEXT NOT NULL, balance_after REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS stock_events (
  id TEXT PRIMARY KEY, date TEXT NOT NULL, station_code TEXT NOT NULL, product TEXT NOT NULL, litres REAL NOT NULL,
  type TEXT NOT NULL, note TEXT, user_id TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (id TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS counters (id TEXT PRIMARY KEY, value INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS alerts (
  id TEXT PRIMARY KEY, ts TEXT NOT NULL, level TEXT NOT NULL, type TEXT NOT NULL, message TEXT NOT NULL,
  acknowledged INTEGER NOT NULL DEFAULT 0, ack_by TEXT
);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, user_id TEXT, user_email TEXT, role TEXT,
  action TEXT NOT NULL, entity TEXT, entity_id TEXT, detail TEXT, ip TEXT, user_agent TEXT,
  prev_hash TEXT NOT NULL, hash TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log(ts);
CREATE TABLE IF NOT EXISTS change_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, tbl TEXT NOT NULL, op TEXT NOT NULL, pk TEXT NOT NULL, row TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS backup_state (id TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS backup_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL,
  detail TEXT, bytes INTEGER DEFAULT 0
);

-- Delivery proof captured at the station: pump photo, meter readings, driver signature. Locked once the order is collected.
CREATE TABLE IF NOT EXISTS delivery_proofs (
  order_id TEXT PRIMARY KEY, meter_open REAL, meter_close REAL, dispensed REAL NOT NULL, expected REAL NOT NULL,
  discrepancy INTEGER NOT NULL DEFAULT 0, discrepancy_note TEXT,
  pump_sha TEXT NOT NULL, pump_mime TEXT NOT NULL, sign_sha TEXT NOT NULL, signer_name TEXT NOT NULL, signed_at TEXT NOT NULL,
  captured_by TEXT NOT NULL, device TEXT, created_at TEXT NOT NULL, updated_at TEXT
);
CREATE TABLE IF NOT EXISTS email_outbox (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, ref TEXT, to_addr TEXT NOT NULL, cc_addr TEXT, subject TEXT NOT NULL, html TEXT NOT NULL,
  attachments TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT, last_error TEXT, sent_at TEXT, provider TEXT, created_at TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'email', to_phone TEXT
);
CREATE INDEX IF NOT EXISTS idx_outbox_status ON email_outbox(status, next_attempt_at);
CREATE TABLE IF NOT EXISTS tanks (
  id TEXT PRIMARY KEY, station_code TEXT NOT NULL, name TEXT NOT NULL, product TEXT NOT NULL, capacity REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'Active', UNIQUE (station_code, name)
);
CREATE TABLE IF NOT EXISTS dip_charts (
  id TEXT PRIMARY KEY, tank_id TEXT NOT NULL, unit TEXT NOT NULL, points TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1,
  uploaded_by TEXT, uploaded_at TEXT NOT NULL, note TEXT
);
CREATE INDEX IF NOT EXISTS idx_charts_tank ON dip_charts(tank_id, active);
CREATE TABLE IF NOT EXISTS dip_readings (
  id TEXT PRIMARY KEY, station_code TEXT NOT NULL, tank_id TEXT NOT NULL, date TEXT NOT NULL,
  session TEXT NOT NULL CHECK (session IN ('Morning','Evening')), dip REAL NOT NULL, unit TEXT NOT NULL, litres REAL NOT NULL,
  chart_id TEXT NOT NULL, photo_sha TEXT, photo_mime TEXT, note TEXT, recorded_by TEXT NOT NULL, recorded_at TEXT NOT NULL,
  late INTEGER NOT NULL DEFAULT 0, UNIQUE (tank_id, date, session)
);
CREATE INDEX IF NOT EXISTS idx_dips_station_date ON dip_readings(station_code, date);
CREATE TABLE IF NOT EXISTS station_schedule (station_code TEXT PRIMARY KEY, morning_due TEXT, evening_due TEXT, remind_min INTEGER);
CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT, link TEXT,
  created_at TEXT NOT NULL, read_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, created_at);
CREATE TABLE IF NOT EXISTS reminder_log (id TEXT PRIMARY KEY, ts TEXT NOT NULL);
`;

export function openRaw(file) {
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.pragma('synchronous = FULL');
  return db;
}

export function migrate(db) {
  db.exec(SCHEMA);
  migrateColumns(db);
  // Reinstall change-capture triggers so they include any columns added above (existing DBs).
  dropTriggers(db);
  installTriggers(db);
  bootstrapSuperAdmin(db);
}

// Additive column migrations for databases created before a column existed. Idempotent.
function migrateColumns(db) {
  const add = (table, col, def) => {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all();
    if (!cols.some((c) => c.name === col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
  };
  add('customers', 'blacklist_reason', 'TEXT');
  add('customers', 'blacklisted_at', 'TEXT');
  add('email_outbox', 'channel', "TEXT NOT NULL DEFAULT 'email'");
  add('email_outbox', 'to_phone', 'TEXT');
}

// The first Admin becomes Super Admin (the role that can create and manage other Admins).
// Runs once: only promotes when no Super Admin exists yet.
function bootstrapSuperAdmin(db) {
  const has = db.prepare("SELECT 1 FROM users WHERE role = 'admin' AND sub_role = 'Super Admin' LIMIT 1").get();
  if (has) return;
  const first = db.prepare("SELECT id FROM users WHERE role = 'admin' ORDER BY created_at, id LIMIT 1").get();
  if (first) db.prepare("UPDATE users SET sub_role = 'Super Admin' WHERE id = ?").run(first.id);
}

export function dropTriggers(db) {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all();
  for (const r of rows) db.exec(`DROP TRIGGER IF EXISTS "${r.name}"`);
}

export function installTriggers(db) {
  for (const t of TRACKED) {
    const cols = db.prepare(`PRAGMA table_info(${t})`).all();
    const pk = cols.find((c) => c.pk === 1).name;
    const obj = (ref) => `json_object(${cols.map((c) => `'${c.name}', ${ref}."${c.name}"`).join(', ')})`;
    const ts = `strftime('%Y-%m-%dT%H:%M:%fZ','now')`;
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_chg_${t}_i AFTER INSERT ON ${t} BEGIN
        INSERT INTO change_log(ts,tbl,op,pk,row) VALUES (${ts},'${t}','I',NEW."${pk}",${obj('NEW')}); END;
      CREATE TRIGGER IF NOT EXISTS trg_chg_${t}_u AFTER UPDATE ON ${t} BEGIN
        INSERT INTO change_log(ts,tbl,op,pk,row) VALUES (${ts},'${t}','U',NEW."${pk}",${obj('NEW')}); END;
      CREATE TRIGGER IF NOT EXISTS trg_chg_${t}_d AFTER DELETE ON ${t} BEGIN
        INSERT INTO change_log(ts,tbl,op,pk,row) VALUES (${ts},'${t}','D',OLD."${pk}",${obj('OLD')}); END;`);
  }
  // The audit log is append-only at the database level.
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_audit_no_update BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT,'audit_log is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS trg_audit_no_delete BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT,'audit_log is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS trg_invoice_no_update BEFORE UPDATE ON invoices BEGIN SELECT RAISE(ABORT,'invoices are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS trg_invoice_no_delete BEFORE DELETE ON invoices BEGIN SELECT RAISE(ABORT,'invoices are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS trg_receipt_no_update BEFORE UPDATE ON receipts BEGIN SELECT RAISE(ABORT,'receipts are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS trg_receipt_no_delete BEFORE DELETE ON receipts BEGIN SELECT RAISE(ABORT,'receipts are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS trg_proof_locked BEFORE UPDATE ON delivery_proofs WHEN (SELECT status FROM orders WHERE id = OLD.order_id) = 'Collected' BEGIN SELECT RAISE(ABORT,'delivery proof is locked once the order is collected'); END;
    CREATE TRIGGER IF NOT EXISTS trg_proof_no_delete BEFORE DELETE ON delivery_proofs BEGIN SELECT RAISE(ABORT,'delivery proof cannot be deleted'); END;`);
}

// ---------------------------------------------------------------------------------------------
// Least-privilege facade. The app code only ever sees this object: DML on business tables,
// no DDL, no PRAGMA, no ATTACH, and DELETE only on a short allowlist of tables.
// (SQLite has no database users; on Postgres this is a dedicated role, see docs/SECURITY.md.)
// ---------------------------------------------------------------------------------------------
const DELETABLE = new Set(['sessions', 'vehicles', 'customer_prices', 'station_rates', 'notifications']);
const FORBIDDEN = /^\s*(create|drop|alter|attach|detach|pragma|vacuum|reindex|analyze|replace\s+into\s+sqlite_)/i;

export function appFacade(raw) {
  const cache = new Map();
  return {
    prepare(sql) {
      if (FORBIDDEN.test(sql)) throw new Error('DDL/PRAGMA is not permitted for the application database user');
      const del = /^\s*delete\s+from\s+"?(\w+)"?/i.exec(sql);
      if (del && !DELETABLE.has(del[1])) throw new Error(`DELETE on ${del[1]} is not permitted for the application database user`);
      if (/\bsqlite_master\b|\bchange_log\b|\bbackup_(state|runs)\b/i.test(sql) && !/^\s*select/i.test(sql))
        throw new Error('System table writes are not permitted for the application database user');
      let st = cache.get(sql);
      if (!st) { st = raw.prepare(sql); cache.set(sql, st); }
      return st;
    },
    transaction: (fn) => raw.transaction(fn),
    get raw() { return raw; }, // used only by backup/scheduler modules, never by request handlers
  };
}
