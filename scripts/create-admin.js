#!/usr/bin/env node
// Creates (or re-issues) a MOIL Admin account from the server shell. This is the only way to create the very first admin.
// Usage: node scripts/create-admin.js --email you@moilzambia.com --name "Full Name" [--phone "+260..."]
// Prints a one-time temporary password. The admin must change it and enrol 2FA at first sign-in.
import { initDb } from '../server/bootstrap.js';
import { createUserRecord } from '../server/auth.js';
import { randomPassword } from '../server/crypto.js';
import { audit } from '../server/audit.js';

const arg = (k) => { const i = process.argv.indexOf('--' + k); return i > -1 ? process.argv[i + 1] : ''; };
const email = arg('email'); const name = arg('name'); const phone = arg('phone');
if (!email || !name) { console.error('Usage: node scripts/create-admin.js --email <email> --name "<full name>" [--phone <phone>]'); process.exit(1); }

const { db, raw } = initDb();
const id = `USR-ADM-${Date.now().toString(36).toUpperCase()}`;
const pw = randomPassword(16);
try {
  await createUserRecord(db, null, { id, email, name, phone, role: 'admin', password: pw });
  audit(db, { userId: id, email: 'cli', role: 'system', ip: 'local' }, 'user.created', 'user', id, { role: 'admin', via: 'cli' });
  console.log(`\nAdmin created: ${email}\nTemporary password (shown once): ${pw}\nThey must change it and set up two-factor on first sign-in.\n`);
} catch (e) { console.error('Failed:', e.message); process.exitCode = 1; } finally { raw.close(); }
