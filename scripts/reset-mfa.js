#!/usr/bin/env node
// Clears two-factor for an account from the server shell, e.g. when the authenticator
// device is lost or the app holds a stale secret. The user re-enrols at next sign-in.
// Usage: node scripts/reset-mfa.js --email you@moilzambia.com
import { initDb } from '../server/bootstrap.js';
import { audit } from '../server/audit.js';

const arg = (k) => { const i = process.argv.indexOf('--' + k); return i > -1 ? process.argv[i + 1] : ''; };
const email = String(arg('email') || '').trim().toLowerCase();
if (!email) { console.error('Usage: node scripts/reset-mfa.js --email <email>'); process.exit(1); }

const { db, raw } = initDb();
try {
  const u = db.prepare('SELECT id, email, totp_enabled FROM users WHERE email = ?').get(email);
  if (!u) { console.error(`No account with email ${email}.`); process.exitCode = 1; }
  else if (!u.totp_enabled && !db.prepare('SELECT totp_secret_enc FROM users WHERE id = ?').get(u.id).totp_secret_enc) {
    console.log(`${email} has no two-factor to reset.`);
  } else {
    db.prepare('UPDATE users SET totp_enabled = 0, totp_secret_enc = NULL, totp_last_step = 0 WHERE id = ?').run(u.id);
    db.prepare("DELETE FROM sessions WHERE user_id = ?").run(u.id);
    audit(db, { userId: u.id, email: 'cli', role: 'system', ip: 'local' }, 'mfa.reset_by_admin', 'user', u.id, { via: 'cli' });
    console.log(`Two-factor cleared for ${email}. They will set it up again at next sign-in.`);
  }
} finally { raw.close(); }
