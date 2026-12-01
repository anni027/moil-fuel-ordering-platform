// Runtime-configurable settings (the Security & Backup centre writes these).
export const DEFAULTS = {
  vat_rate: 0.16,
  vat_inclusive: true, // fuel rates are quoted VAT-inclusive; set false to add VAT on top of the rate
  require_order_approval: false, // when true, Admin must approve an order before it can be collected
  session_timeout_min: 30,
  password_min_length: 10,
  password_expiry_days_admin: 90,
  lockout_threshold: 5,
  lockout_minutes: 15,
  otp_grace_hours: 12, // OTP is valid until end of collection day + this grace
  otp_max_attempts: 5,
  otp_lock_minutes: 15,
  require_2fa_station: false,
  require_2fa_customer: false,
  login_alerts: true,
  admin_ip_allowlist: '', // comma separated IPv4/IPv6 addresses; empty = disabled
  backup_retention_days: 30,
  require_delivery_proof: true, // pump photo + driver signature required before a collection can be confirmed
  delivery_variance_pct: 1, // metered litres vs ordered litres: beyond this a note is required and Admin is alerted
  dip_morning_due: '06:00', // default cut-offs (Africa/Lusaka); each station can override
  dip_evening_due: '18:00',
  dip_remind_min: 30, // reminder this many minutes before the cut-off
  dip_escalate_min: 30, // Admin alert if still missing this long after the cut-off
  dip_variance_pct: 0.5, // dip tally tolerance (% of expected litres) before an alert
};

export function getSettings(db) {
  const out = { ...DEFAULTS };
  for (const r of db.prepare('SELECT id, value FROM settings').all()) {
    try { out[r.id] = JSON.parse(r.value); } catch { /* ignore malformed */ }
  }
  return out;
}
export const getSetting = (db, key) => getSettings(db)[key];

export function setSetting(db, key, value) {
  if (!(key in DEFAULTS)) throw new Error(`Unknown setting ${key}`);
  db.prepare('INSERT INTO settings(id,value) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
}

export function validateSetting(key, v) {
  const n = (min, max) => {
    const x = Number(v);
    if (!Number.isFinite(x) || x < min || x > max) throw new Error(`${key} must be between ${min} and ${max}`);
    return x;
  };
  switch (key) {
    case 'vat_rate': return n(0, 0.5);
    case 'session_timeout_min': return n(5, 120);
    case 'password_min_length': return n(10, 64); // floor of 10 is a hard rule
    case 'password_expiry_days_admin': return n(1, 365);
    case 'lockout_threshold': return n(3, 10);
    case 'lockout_minutes': return n(1, 1440);
    case 'otp_grace_hours': return n(0, 72);
    case 'otp_max_attempts': return n(3, 10);
    case 'otp_lock_minutes': return n(1, 1440);
    case 'backup_retention_days': return n(30, 3650); // floor of 30 days is a hard rule
    case 'vat_inclusive': case 'require_order_approval': case 'require_2fa_station': case 'require_2fa_customer': case 'login_alerts':
      return v === true || v === 'true';
    case 'require_delivery_proof': return v === true || v === 'true';
    case 'delivery_variance_pct': return n(0, 20);
    case 'dip_variance_pct': return n(0, 20);
    case 'dip_remind_min': return n(0, 240);
    case 'dip_escalate_min': return n(0, 480);
    case 'dip_morning_due': case 'dip_evening_due': if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(v))) throw new Error(`${key} must be a time like 06:00`); return String(v);
    case 'admin_ip_allowlist': {
      const list = String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
      for (const ip of list) if (!/^[0-9a-fA-F:.]{3,45}$/.test(ip)) throw new Error(`"${ip}" is not a valid IP address`);
      return list.join(', ');
    }
    default: throw new Error(`Setting ${key} cannot be changed`);
  }
}
