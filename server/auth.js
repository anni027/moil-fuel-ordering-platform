import QRCode from 'qrcode';
import { config } from './config.js';
import {
  hashPassword, verifyPassword, DUMMY_HASH, sha256, newToken, encField, decField, newTotpSecret, totpVerify, totpUri,
} from './crypto.js';
import { getSettings } from './settings.js';
import { audit, actorOf } from './audit.js';
import { raiseAlert } from './alerts.js';
import { HttpError, bad, forbidden, nowIso, clientIp, email as vEmail, normPhone, str } from './lib.js';
import { permsOf, isSuperAdmin } from './perm.js';

export const COOKIE = 'moil_sid';

export function passwordError(pw, settings, user) {
  const min = settings.password_min_length;
  if (typeof pw !== 'string' || pw.length < min) return `Password must be at least ${min} characters`;
  if (pw.length > 128) return 'Password is too long (max 128)';
  if (!/[a-z]/.test(pw) || !/[A-Z]/.test(pw)) return 'Password needs both upper and lower case letters';
  if (!/\d/.test(pw)) return 'Password needs at least one number';
  if (!/[^A-Za-z0-9]/.test(pw)) return 'Password needs at least one symbol';
  const local = (user?.email || '').split('@')[0];
  if (local.length >= 4 && pw.toLowerCase().includes(local.toLowerCase())) return 'Password must not contain your email name';
  return null;
}

const ipAllowed = (settings, ip) => {
  const list = String(settings.admin_ip_allowlist || '').split(',').map((s) => s.trim()).filter(Boolean);
  return list.length === 0 || list.includes(ip);
};

const requiresMfa = (user, settings) =>
  user.role === 'admin' ||
  (user.role === 'station' && settings.require_2fa_station) ||
  (user.role === 'customer' && settings.require_2fa_customer);

function cookieOpts(maxAgeMs) {
  return { httpOnly: true, secure: config.cookieSecure, sameSite: 'strict', path: '/', ...(maxAgeMs ? { maxAge: maxAgeMs } : {}) };
}

// ---------------------------------------------------------------------------------------------
// Session middleware: loads the session, enforces idle timeout and admin IP allowlist.
// ---------------------------------------------------------------------------------------------
export function sessionMiddleware(db) {
  return (req, res, next) => {
    const token = req.cookies?.[COOKIE];
    if (!token) return next();
    const sid = sha256(token);
    const s = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sid);
    if (!s) { res.clearCookie(COOKIE, cookieOpts()); return next(); }
    const settings = getSettings(db);
    const idleMs = Date.now() - Date.parse(s.last_seen_at);
    if (idleMs > settings.session_timeout_min * 60000) {
      db.prepare('DELETE FROM sessions WHERE id = ?').run(sid);
      res.clearCookie(COOKIE, cookieOpts());
      req.sessionExpired = true;
      return next();
    }
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(s.user_id);
    if (!user || user.status !== 'active') {
      db.prepare('DELETE FROM sessions WHERE id = ?').run(sid);
      return next();
    }
    if (user.role === 'admin' && !ipAllowed(settings, clientIp(req))) {
      return next(new HttpError(403, 'Admin access is not allowed from this network address'));
    }
    if (idleMs > 20000) db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(nowIso(), sid);
    req.user = user;
    req.session = s;
    req.settings = settings;
    next();
  };
}

// Fully authenticated: password step + MFA (when required) + no pending forced password change.
export function requireAuth(db) {
  return (req, _res, next) => {
    if (!req.user) return next(new HttpError(401, req.sessionExpired ? 'Session expired, please sign in again' : 'Please sign in', { code: req.sessionExpired ? 'SESSION_EXPIRED' : 'UNAUTHENTICATED' }));
    const settings = req.settings || getSettings(db);
    if (!req.session.mfa_ok) return next(new HttpError(401, 'Two-factor verification required', { code: 'MFA_REQUIRED' }));
    if (requiresMfa(req.user, settings) && !req.user.totp_enabled)
      return next(new HttpError(403, 'Two-factor authentication must be set up first', { code: 'MFA_SETUP_REQUIRED' }));
    if (req.user.must_change_password) return next(new HttpError(403, 'You must change your password first', { code: 'PASSWORD_CHANGE_REQUIRED' }));
    next();
  };
}
// Lighter gate for the auth endpoints themselves (setup 2FA, change password).
export const requireSession = (req, _res, next) =>
  req.user ? next() : next(new HttpError(401, 'Please sign in', { code: 'UNAUTHENTICATED' }));

// ---------------------------------------------------------------------------------------------
function publicUser(db, u, session) {
  const settings = getSettings(db);
  const out = {
    id: u.id, name: u.name, email: u.email, phone: u.phone, role: u.role, subRole: u.sub_role, superAdmin: isSuperAdmin(u), customerId: u.customer_id, stationCode: u.station_code,
    totpEnabled: !!u.totp_enabled, mfaRequired: requiresMfa(u, settings), mustChangePassword: !!u.must_change_password,
    perms: permsOf(u), sessionTimeoutMin: settings.session_timeout_min,
    passwordPolicy: { minLength: settings.password_min_length },
    mfaVerified: !!session?.mfa_ok,
  };
  if (u.customer_id) out.customer = db.prepare('SELECT id, company, station_name AS stationName, status FROM customers WHERE id = ?').get(u.customer_id);
  if (u.station_code) out.station = db.prepare('SELECT id AS code, name FROM stations WHERE id = ?').get(u.station_code);
  return out;
}

// What the front-end needs to decide which screen comes next.
export function whoami(db, req) {
  if (!req.user) return { user: null, step: 'login' };
  const settings = req.settings || getSettings(db);
  const u = req.user;
  let step = 'done';
  if (!req.session.mfa_ok) step = u.totp_enabled ? 'mfa' : 'mfa_setup';
  else if (requiresMfa(u, settings) && !u.totp_enabled) step = 'mfa_setup';
  else if (u.must_change_password) step = 'password_change';
  return { step, user: publicUser(db, u, req.session) };
}

// Sign-in accepts an email address or a phone number (the unique login ID may be either).
function findByIdentifier(db, identifier) {
  const id = String(identifier || '').trim();
  if (!id) return null;
  if (id.includes('@')) return db.prepare('SELECT * FROM users WHERE email = ?').get(id.toLowerCase()) || null;
  const digits = normPhone(id);
  if (digits.length < 9) return null;
  const tail = digits.slice(-9);
  const rows = db.prepare("SELECT * FROM users WHERE phone <> ''").all();
  return rows.find((u) => { const d = normPhone(u.phone); return d.length >= 9 && (d === digits || d.slice(-9) === tail); }) || null;
}

export async function login(db, req, res) {
  const settings = getSettings(db);
  const identifier = String(req.body?.email ?? req.body?.identifier ?? '').trim();
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const ip = clientIp(req);
  const actor = { email: identifier, ip, ua: req.get('user-agent') || '', role: 'anonymous' };
  const generic = () => new HttpError(401, 'Incorrect email/phone or password');

  const user = findByIdentifier(db, identifier);
  if (!user) {
    await verifyPassword(password, DUMMY_HASH);
    audit(db, actor, 'login.failed', 'user', identifier, { reason: 'unknown_user' });
    throw generic();
  }
  actor.email = user.email;
  actor.userId = user.id; actor.role = user.role;
  if (user.role === 'admin' && !ipAllowed(settings, ip)) {
    audit(db, actor, 'login.blocked', 'user', user.id, { reason: 'ip_not_allowlisted' });
    throw new HttpError(403, 'Admin sign-in is not allowed from this network address');
  }
  if (user.locked_until && Date.parse(user.locked_until) > Date.now()) {
    audit(db, actor, 'login.blocked', 'user', user.id, { reason: 'locked' });
    const mins = Math.ceil((Date.parse(user.locked_until) - Date.now()) / 60000);
    throw new HttpError(423, `Account locked after repeated failed sign-ins. Try again in ${mins} minute(s) or contact MOIL.`, { code: 'LOCKED' });
  }
  const ok = await verifyPassword(password, user.password_hash);
  if (!ok) {
    registerFailure(db, user, actor, settings, 'bad_password');
    throw generic();
  }
  if (user.status !== 'active') {
    audit(db, actor, 'login.blocked', 'user', user.id, { reason: 'suspended' });
    throw new HttpError(403, 'This account is suspended. Contact MOIL Energies.');
  }
  if (user.customer_id) {
    const c = db.prepare('SELECT status FROM customers WHERE id = ?').get(user.customer_id);
    if (c?.status === 'Blacklisted') {
      audit(db, actor, 'login.blocked', 'user', user.id, { reason: 'customer_blacklisted' });
      throw new HttpError(403, 'Your company account has been blacklisted. Contact MOIL Energies.');
    }
    if (c?.status === 'Suspended') {
      audit(db, actor, 'login.blocked', 'user', user.id, { reason: 'customer_suspended' });
      throw new HttpError(403, 'Your company account is suspended. Contact MOIL Energies.');
    }
  }

  // Password expiry (Admin, 90 days by default).
  let mustChange = !!user.must_change_password;
  if (user.role === 'admin' && user.password_changed_at) {
    const ageDays = (Date.now() - Date.parse(user.password_changed_at)) / 86400000;
    if (ageDays > settings.password_expiry_days_admin) mustChange = true;
  }

  const token = newToken();
  const needsMfa = requiresMfa(user, settings) || !!user.totp_enabled;
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id); // one active session per user
    db.prepare('INSERT INTO sessions(id,user_id,created_at,last_seen_at,ip,user_agent,mfa_ok) VALUES (?,?,?,?,?,?,?)')
      .run(sha256(token), user.id, nowIso(), nowIso(), ip, (req.get('user-agent') || '').slice(0, 200), needsMfa ? 0 : 1);
    db.prepare('UPDATE users SET failed_logins = 0, locked_until = NULL, must_change_password = ?, last_login_at = ?, last_login_ip = ? WHERE id = ?')
      .run(mustChange ? 1 : 0, nowIso(), ip, user.id);
    audit(db, actor, 'login.success', 'user', user.id, { mfa: needsMfa ? 'pending' : 'not_required' });
    if (settings.login_alerts && user.role === 'admin' && user.last_login_ip && user.last_login_ip !== ip)
      raiseAlert(db, 'info', 'admin_new_ip', `Admin ${user.email} signed in from a new address (${ip})`);
  });
  tx();
  res.cookie(COOKIE, token, cookieOpts());
  const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
  const step = needsMfa ? (fresh.totp_enabled ? 'mfa' : 'mfa_setup') : mustChange ? 'password_change' : 'done';
  return { step, user: publicUser(db, fresh, { mfa_ok: needsMfa ? 0 : 1 }) };
}

function registerFailure(db, user, actor, settings, reason) {
  const fails = user.failed_logins + 1;
  audit(db, actor, 'login.failed', 'user', user.id, { reason, attempt: fails });
  if (fails >= settings.lockout_threshold) {
    const until = new Date(Date.now() + settings.lockout_minutes * 60000).toISOString();
    db.prepare('UPDATE users SET failed_logins = 0, locked_until = ? WHERE id = ?').run(until, user.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
    audit(db, actor, 'account.locked', 'user', user.id, { until, after: fails });
    raiseAlert(db, 'warning', 'account_locked', `Account ${user.email} locked for ${settings.lockout_minutes} minutes after ${fails} failed sign-ins`);
  } else {
    db.prepare('UPDATE users SET failed_logins = ? WHERE id = ?').run(fails, user.id);
  }
}

export function logout(db, req, res) {
  if (req.session) {
    audit(db, actorOf(req), 'logout', 'user', req.user.id, {});
    db.prepare('DELETE FROM sessions WHERE id = ?').run(req.session.id);
  }
  res.clearCookie(COOKIE, cookieOpts());
}

// --- two-factor ------------------------------------------------------------------------------
export async function mfaSetup(db, req) {
  const u = req.user;
  if (u.totp_enabled) throw bad('Two-factor authentication is already enabled');
  // Reuse a pending secret so a reload of the setup screen never invalidates a QR the user already scanned.
  const secret = u.totp_secret_enc ? decField(config.fieldKey, u.totp_secret_enc) : newTotpSecret();
  if (!u.totp_secret_enc) db.prepare('UPDATE users SET totp_secret_enc = ? WHERE id = ?').run(encField(config.fieldKey, secret), u.id);
  const uri = totpUri(secret, u.email);
  return { secret, uri, qr: await QRCode.toDataURL(uri, { margin: 1, width: 220 }) };
}

function checkTotp(db, user, session, code, actor) {
  const secret = decField(config.fieldKey, user.totp_secret_enc);
  const step = totpVerify(secret, code);
  // A correct but already-used code is not a typo: say so and do not count it toward lockout.
  if (step !== null && step <= (user.totp_last_step || 0)) {
    throw new HttpError(409, 'That code was already used. Wait for your authenticator to show the next code.', { code: 'MFA_REPLAYED' });
  }
  if (step === null) {
    const fails = (session.mfa_fails || 0) + 1;
    db.prepare('UPDATE sessions SET mfa_fails = ? WHERE id = ?').run(fails, session.id);
    audit(db, actor, 'mfa.failed', 'user', user.id, { attempt: fails });
    const settings = getSettings(db);
    if (fails >= settings.lockout_threshold) {
      registerFailure(db, { ...user, failed_logins: settings.lockout_threshold - 1 }, actor, settings, 'mfa_bruteforce');
      throw new HttpError(423, 'Too many wrong codes. Account locked temporarily.', { code: 'LOCKED' });
    }
    throw new HttpError(401, 'That code is not valid. Check your authenticator app and try again.');
  }
  db.prepare('UPDATE users SET totp_last_step = ? WHERE id = ?').run(step, user.id);
}

export function mfaVerify(db, req) {
  const u = req.user;
  if (!u.totp_enabled) throw bad('Two-factor authentication is not set up');
  checkTotp(db, u, req.session, req.body?.code, actorOf(req));
  db.prepare('UPDATE sessions SET mfa_ok = 1, mfa_fails = 0 WHERE id = ?').run(req.session.id);
  audit(db, actorOf(req), 'mfa.verified', 'user', u.id, {});
  return { ok: true };
}

export function mfaEnable(db, req) {
  const u = req.user;
  if (u.totp_enabled) throw bad('Already enabled');
  if (!u.totp_secret_enc) throw bad('Start setup first');
  checkTotp(db, u, req.session, req.body?.code, actorOf(req));
  db.prepare('UPDATE users SET totp_enabled = 1 WHERE id = ?').run(u.id);
  db.prepare('UPDATE sessions SET mfa_ok = 1, mfa_fails = 0 WHERE id = ?').run(req.session.id);
  audit(db, actorOf(req), 'mfa.enabled', 'user', u.id, {});
  return { ok: true };
}

export async function mfaDisable(db, req) {
  const u = req.user;
  const settings = getSettings(db);
  if (requiresMfa(u, settings)) throw forbidden('Two-factor authentication is mandatory for your role');
  if (!(await verifyPassword(String(req.body?.password || ''), u.password_hash))) throw bad('Password is incorrect');
  checkTotp(db, u, req.session, req.body?.code, actorOf(req));
  db.prepare('UPDATE users SET totp_enabled = 0, totp_secret_enc = NULL WHERE id = ?').run(u.id);
  audit(db, actorOf(req), 'mfa.disabled', 'user', u.id, {});
  return { ok: true };
}

// --- password --------------------------------------------------------------------------------
export async function changePassword(db, req) {
  const u = req.user;
  const settings = getSettings(db);
  const current = String(req.body?.current || '');
  const next = String(req.body?.next || '');
  if (!(await verifyPassword(current, u.password_hash))) {
    audit(db, actorOf(req), 'password.change_failed', 'user', u.id, {});
    throw bad('Current password is incorrect');
  }
  const err = passwordError(next, settings, u);
  if (err) throw bad(err);
  if (await verifyPassword(next, u.password_hash)) throw bad('Choose a password you have not used before');
  const hash = await hashPassword(next);
  db.transaction(() => {
    db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0, password_changed_at = ? WHERE id = ?').run(hash, nowIso(), u.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND id <> ?').run(u.id, req.session.id);
    if (u.customer_id) db.prepare("UPDATE customers SET status = 'Active' WHERE id = ? AND status = 'Pending First Login'").run(u.customer_id);
    audit(db, actorOf(req), 'password.changed', 'user', u.id, {});
  })();
  return { ok: true };
}

// --- account creation (used by Admin and by customer Primary users) -------------------------
export async function createUserRecord(db, actorReq, { id, email, name, phone = '', role, subRole = '', customerId = null, stationCode = null, password }) {
  const settings = getSettings(db);
  const e = vEmail(email);
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(e)) throw new HttpError(409, 'A user with that email already exists');
  const err = passwordError(password, settings, { email: e });
  if (err) throw bad(err);
  const hash = await hashPassword(password);
  db.prepare(
    `INSERT INTO users(id,email,name,phone,role,sub_role,customer_id,station_code,password_hash,must_change_password,password_changed_at,created_by,created_at)
     VALUES (?,?,?,?,?,?,?,?,?,1,?,?,?)`,
  ).run(id, e, str(name, { min: 2, max: 120, label: 'Name' }), str(phone, { max: 40 }), role, subRole, customerId, stationCode, hash, nowIso(), actorReq?.user?.id || null, nowIso());
  return id;
}
