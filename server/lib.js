import crypto from 'node:crypto';
import { config } from './config.js';

export class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}
export const bad = (m, x) => new HttpError(400, m, x);
export const forbidden = (m = 'You do not have permission to do that') => new HttpError(403, m);
export const notFound = (m = 'Not found') => new HttpError(404, m);
export const conflict = (m, x) => new HttpError(409, m, x);

export const nowIso = () => new Date().toISOString();
export const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

const fmtDay = new Intl.DateTimeFormat('en-CA', { timeZone: config.tz, year: 'numeric', month: '2-digit', day: '2-digit' });
export const todayLusaka = (d = new Date()) => fmtDay.format(d); // YYYY-MM-DD
export const addDays = (ymd, n) => {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
export const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
// End of a Lusaka calendar day (UTC+2, no DST) as an instant.
export const endOfDayLusaka = (ymd) => new Date(`${ymd}T23:59:59+02:00`);

export function nextSeq(db, key) {
  const row = db.prepare('SELECT value FROM counters WHERE id = ?').get(key);
  const v = (row ? row.value : 0) + 1;
  db.prepare('INSERT INTO counters(id,value) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET value = excluded.value').run(key, v);
  return v;
}
export const bumpCounter = (db, key, atLeast) => {
  const row = db.prepare('SELECT value FROM counters WHERE id = ?').get(key);
  if (!row || row.value < atLeast)
    db.prepare('INSERT INTO counters(id,value) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET value = excluded.value').run(key, atLeast);
};

export const uid = (prefix) => `${prefix}-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;

// --- input helpers -------------------------------------------------------------------------
export function str(v, { max = 200, min = 0, label = 'Field', pattern } = {}) {
  const s = typeof v === 'string' ? v.trim().replace(/[\u0000-\u001f\u007f]/g, '') : '';
  if (s.length < min) throw bad(`${label} is required`);
  if (s.length > max) throw bad(`${label} is too long (max ${max})`);
  if (pattern && s && !pattern.test(s)) throw bad(`${label} has an invalid format`);
  return s;
}
export function num(v, { min = -Infinity, max = Infinity, label = 'Value', int = false } = {}) {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n)) throw bad(`${label} must be a number`);
  if (n < min) throw bad(`${label} must be at least ${min}`);
  if (n > max) throw bad(`${label} must be at most ${max}`);
  if (int && !Number.isInteger(n)) throw bad(`${label} must be a whole number`);
  return n;
}
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
export const email = (v) => str(v, { max: 160, min: 3, label: 'Email', pattern: EMAIL_RE }).toLowerCase();
export const normPhone = (v) => String(v || '').replace(/[^\d]/g, '');
export const oneOf = (v, list, label = 'Value') => {
  if (!list.includes(v)) throw bad(`${label} must be one of: ${list.join(', ')}`);
  return v;
};

export const clientIp = (req) => (req.ip || req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
export const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

export function toCsv(rows, columns) {
  const esc = (v) => {
    let s = v == null ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // neutralise spreadsheet formula injection
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const head = columns.map((c) => esc(c.label ?? c.key)).join(',');
  const body = rows.map((r) => columns.map((c) => esc(typeof c.get === 'function' ? c.get(r) : r[c.key])).join(','));
  return [head, ...body].join('\n');
}
