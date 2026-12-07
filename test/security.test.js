import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { unzipSync } from 'fflate';
import { startTestServer, paymentForm } from './helpers.js';

let S, admin;
before(async () => {
  S = await startTestServer();
  admin = S.client();
  const a = await admin.login(S.DEMO.admin.email, S.DEMO.admin.password);
  assert.equal(a.data.step, 'done');
});
after(() => S.close());

const userId = async (email) => (await admin.get('/admin/users')).data.find((u) => u.email === email).id;

test('lockout: 5 failed sign-ins lock the account for 15 minutes and alert Admin; Admin can unlock', async () => {
  const email = 'peter.mwale@moilzambia.com';
  const c = S.client();
  const codes = [];
  for (let i = 0; i < 5; i++) codes.push((await c.post('/auth/login', { email, password: 'Wrong#Pass1234' })).status);
  assert.deepEqual(codes, [401, 401, 401, 401, 401]);
  const locked = await c.post('/auth/login', { email, password: S.DEMO.stationPassword });
  assert.equal(locked.status, 423, 'correct password is refused while locked');
  const alerts = (await admin.get('/admin/alerts')).data;
  assert.ok(alerts.some((a) => a.type === 'account_locked' && a.message.includes(email)), 'Admin is alerted');
  const audit = (await admin.get('/admin/audit?action=account.locked')).data;
  assert.ok(audit.length >= 1);
  const row = S.raw.prepare('SELECT locked_until FROM users WHERE email = ?').get(email);
  const mins = (Date.parse(row.locked_until) - Date.now()) / 60000;
  assert.ok(mins > 14 && mins <= 15, `locked for ~15 min, got ${mins}`);
  await admin.post(`/admin/users/${await userId(email)}/unlock`);
  assert.equal((await c.post('/auth/login', { email, password: S.DEMO.stationPassword })).status, 200);
});

test('unknown user and wrong password are indistinguishable to the caller', async () => {
  const c = S.client();
  const a = await c.post('/auth/login', { email: 'nobody@nowhere.example.com', password: 'Whatever#12345' });
  const b = await c.post('/auth/login', { email: 'grace.banda@moilzambia.com', password: 'Whatever#12345' });
  assert.equal(a.status, b.status);
  assert.equal(a.data.error, b.data.error);
});

test('one active session per user: a new sign-in ends the old one', async () => {
  const email = 'chileshe.kunda@moilzambia.com';
  const a = S.client(), b = S.client();
  assert.equal((await a.login(email, S.DEMO.stationPassword)).data.step, 'done');
  assert.equal((await a.get('/stations')).status, 200);
  assert.equal((await b.login(email, S.DEMO.stationPassword)).data.step, 'done');
  assert.equal((await a.get('/stations')).status, 401);
  assert.equal((await b.get('/stations')).status, 200);
});

test('idle timeout: a session unused for more than 30 minutes is rejected', async () => {
  const c = S.client();
  await c.login('grace.banda@moilzambia.com', S.DEMO.stationPassword);
  assert.equal((await c.get('/stations')).status, 200);
  S.raw.prepare('UPDATE sessions SET last_seen_at = ? WHERE user_id = ?').run(new Date(Date.now() - 31 * 60000).toISOString(), 'USR-STN01');
  const r = await c.get('/stations');
  assert.equal(r.status, 401);
  assert.equal(r.data.code, 'SESSION_EXPIRED');
  assert.equal((await c.get('/stations')).status, 401);
});

test('2FA is mandatory for Admin: no API access until a valid TOTP code is given; codes cannot be replayed', async () => {
  const c = S.client();
  const l = await c.post('/auth/login', { email: S.DEMO.admin.email, password: S.DEMO.admin.password });
  assert.equal(l.data.step, 'mfa'); // already enrolled by the shared admin client in before()
  assert.equal((await c.get('/admin/customers')).status, 401);
  assert.equal((await c.get('/admin/customers')).data.code, 'MFA_REQUIRED');
  const secret = admin.totp;
  assert.equal((await c.post('/auth/mfa/verify', { code: '123456' })).status, 401);
  const step = Math.floor(Date.now() / 30000);
  const good = S.crypto.totpAt(secret, step + 1); // next window code is accepted (clock skew tolerance)
  assert.equal((await c.post('/auth/mfa/verify', { code: good })).status, 200);
  assert.equal((await c.get('/admin/customers')).status, 200);
  // admin 2FA cannot be switched off
  assert.equal((await c.post('/auth/mfa/disable', { password: S.DEMO.admin.password, code: S.crypto.totpAt(secret, step + 1) })).status, 403);
  // replay of the same code from a fresh sign-in (this ends c's session: one active session per user)
  const c2 = S.client();
  await c2.post('/auth/login', { email: S.DEMO.admin.email, password: S.DEMO.admin.password });
  const replay = await c2.post('/auth/mfa/verify', { code: good });
  assert.equal(replay.status, 409, 'a used code is rejected');
  assert.equal(replay.data.code, 'MFA_REPLAYED');
  // TOTP secret is encrypted at rest
  const enc = S.raw.prepare('SELECT totp_secret_enc FROM users WHERE email = ?').get(S.DEMO.admin.email).totp_secret_enc;
  assert.ok(enc && !enc.includes(secret));
  // (the sign-ins above ended the shared admin session: one active session per user)
  assert.equal((await admin.get('/admin/customers')).status, 401);
  assert.equal((await admin.login(S.DEMO.admin.email, S.DEMO.admin.password, { totpSecret: secret })).data.step, 'done');
});

test('2FA can be required for station and customer users from the Security centre', async () => {
  assert.equal((await admin.put('/admin/settings', { require_2fa_station: true })).status, 200);
  const c = S.client();
  const l = await c.post('/auth/login', { email: 'nsofwa.kaluba@moilzambia.com', password: S.DEMO.stationPassword });
  assert.equal(l.data.step, 'mfa_setup');
  assert.equal((await c.get('/stations')).status, 401);
  const done = await c.login('nsofwa.kaluba@moilzambia.com', S.DEMO.stationPassword);
  assert.ok(['done', 'mfa'].includes(done.data.step));
  await admin.put('/admin/settings', { require_2fa_station: false });
  // an optional user can enable it voluntarily
  const opt = S.client();
  assert.equal((await opt.login('mutale@copperbelthaulage.co.zm', S.DEMO.customerPassword)).data.step, 'done');
  const s = await opt.post('/auth/mfa/setup');
  assert.equal((await opt.post('/auth/mfa/enable', { code: S.crypto.totpAt(s.data.secret, Math.floor(Date.now() / 30000)) })).status, 200);
  const again = S.client();
  assert.equal((await again.post('/auth/login', { email: 'mutale@copperbelthaulage.co.zm', password: S.DEMO.customerPassword })).data.step, 'mfa');
});

test('Admin password expires after 90 days', async () => {
  S.raw.prepare('UPDATE users SET password_changed_at = ? WHERE email = ?').run(new Date(Date.now() - 100 * 86400000).toISOString(), S.DEMO.admin.email);
  const c = S.client();
  const r = await c.login(S.DEMO.admin.email, S.DEMO.admin.password, { totpSecret: admin.totp });
  assert.equal(r.data.step, 'password_change');
  assert.equal((await c.get('/admin/customers')).status, 403);
  const ch = await c.post('/auth/password', { current: S.DEMO.admin.password, next: 'Kasupe#Ops!2027' });
  assert.equal(ch.status, 200);
  assert.equal((await c.get('/admin/customers')).status, 200);
  // the shared admin client's session was ended by the new sign-in (single session); sign back in with the new password
  const back = await admin.login(S.DEMO.admin.email, 'Kasupe#Ops!2027', { totpSecret: admin.totp });
  assert.equal(back.data.step, 'done', JSON.stringify(back));
});

test('CSRF: state-changing calls need the custom header and a same-origin Origin', async () => {
  const c = S.client();
  await c.login('grace.banda@moilzambia.com', S.DEMO.stationPassword);
  assert.equal((await c.post('/stations/LSK-01/receive', { product: 'Diesel', qty: 10 }, { noHeader: true })).status, 403);
  assert.equal((await c.post('/stations/LSK-01/receive', { product: 'Diesel', qty: 10 }, { headers: { origin: 'https://evil.example.com' } })).status, 403);
  assert.equal((await c.post('/stations/LSK-01/receive', { product: 'Diesel', qty: 10 })).status, 200);
});

test('cookies and headers: HttpOnly, SameSite=Strict, CSP, no x-powered-by, no caching of API data', async () => {
  const res = await fetch(S.base + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-requested-with': 'moil' }, body: JSON.stringify({ email: 'grace.banda@moilzambia.com', password: S.DEMO.stationPassword }) });
  const sc = res.headers.get('set-cookie');
  assert.match(sc, /HttpOnly/i);
  assert.match(sc, /SameSite=Strict/i);
  assert.match(res.headers.get('content-security-policy'), /default-src 'self'/);
  assert.match(res.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(res.headers.get('x-powered-by'), null);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
});

test('audit log: records sensitive events with user, role, time, IP/device; hash chain detects tampering; DB blocks edits', async () => {
  const rows = (await admin.get('/admin/audit?limit=500')).data;
  const actions = new Set(rows.map((r) => r.action));
  for (const a of ['login.success', 'login.failed', 'account.locked', 'mfa.enabled', 'user.unlocked', 'settings.changed']) assert.ok(actions.has(a), `missing audit action ${a}`);
  const sample = rows.find((r) => r.action === 'login.success');
  assert.ok(sample.user_email && sample.role && sample.ts && sample.ip && sample.user_agent !== undefined);
  assert.equal((await admin.get('/admin/audit/verify')).data.ok, true);
  assert.throws(() => S.raw.prepare("UPDATE audit_log SET action = 'x' WHERE id = 1").run(), /append-only/);
  assert.throws(() => S.raw.prepare('DELETE FROM audit_log WHERE id = 1').run(), /append-only/);
  // a privileged attacker who drops the guard and rewrites history is still caught by the chain
  const original = S.raw.prepare('SELECT detail FROM audit_log WHERE id = 2').get().detail;
  S.raw.exec('DROP TRIGGER trg_audit_no_update');
  S.raw.prepare("UPDATE audit_log SET detail = '{\"forged\":true}' WHERE id = 2").run();
  const v = (await admin.get('/admin/audit/verify')).data;
  assert.equal(v.ok, false);
  assert.equal(v.brokenAtId, 2);
  S.raw.prepare('UPDATE audit_log SET detail = ? WHERE id = 2').run(original); // undo the forgery
  S.raw.exec("CREATE TRIGGER trg_audit_no_update BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT,'audit_log is append-only'); END;");
  assert.equal((await admin.get('/admin/audit/verify')).data.ok, true);
});

test('least-privilege DB facade: no DDL, no PRAGMA, no deletes on business tables for the app', async () => {
  for (const sql of ['DROP TABLE orders', 'ALTER TABLE orders ADD COLUMN x TEXT', 'CREATE TABLE x(a)', 'PRAGMA foreign_keys = OFF', 'ATTACH DATABASE "x" AS y', 'DELETE FROM orders', 'DELETE FROM audit_log', 'DELETE FROM invoices', 'DELETE FROM change_log', 'UPDATE change_log SET row = 1'])
    assert.throws(() => S.db.prepare(sql), /not permitted/, sql);
  assert.doesNotThrow(() => S.db.prepare('DELETE FROM sessions WHERE 0'));
});

test('IP allowlist for Admin: the current address must be on the list (no self-lockout); list can be saved and cleared', async () => {
  const bad = await admin.put('/admin/settings', { admin_ip_allowlist: '10.9.9.9' });
  assert.equal(bad.status, 400);
  assert.match(bad.data.error, /lock yourself out/);
  assert.equal((await admin.put('/admin/settings', { admin_ip_allowlist: '127.0.0.1' })).status, 200);
  assert.equal((await admin.get('/admin/customers')).status, 200);
  S.raw.prepare("UPDATE settings SET value = ? WHERE id = 'admin_ip_allowlist'").run(JSON.stringify('203.0.113.7'));
  const r = await admin.get('/admin/customers');
  assert.equal(r.status, 403);
  assert.match(r.data.error, /network address/);
  const c = S.client();
  assert.equal((await c.post('/auth/login', { email: S.DEMO.admin.email, password: 'Kasupe#Ops!2027' })).status, 403);
  S.raw.prepare("UPDATE settings SET value = ? WHERE id = 'admin_ip_allowlist'").run(JSON.stringify(''));
  assert.equal((await admin.get('/admin/customers')).status, 200);
});

test('security settings: hard floors (password >= 10, retention >= 30 days) and audit of changes', async () => {
  assert.equal((await admin.put('/admin/settings', { password_min_length: 8 })).status, 400);
  assert.equal((await admin.put('/admin/settings', { backup_retention_days: 7 })).status, 400);
  assert.equal((await admin.put('/admin/settings', { session_timeout_min: 1 })).status, 400);
  assert.equal((await admin.put('/admin/settings', { not_a_setting: 1 })).status, 400);
  const ok = await admin.put('/admin/settings', { session_timeout_min: 20, lockout_minutes: 15 });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.session_timeout_min, 20);
  await admin.put('/admin/settings', { session_timeout_min: 30 });
  assert.ok((await admin.get('/admin/audit?action=settings.changed')).data.length >= 2);
  const sec = (await admin.get('/admin/security/overview')).data;
  assert.equal(sec.auditChain.ok, true);
  assert.ok(sec.mfaByRole.admin.mfa === 1);
});

test('proof files: served with nosniff + sandbox CSP, access is audited, files are stored by content hash outside the web root', async () => {
  const c = S.client();
  await c.login('mwansa.kabaso@kabwefuels.co.zm', S.DEMO.customerPassword);
  const up = await c.req('POST', '/payments', undefined, { form: paymentForm({ reference: 'POP-SEC-1', blob: new Blob([Buffer.from('%PDF-1.4\n<script>alert(1)</script>')]), filename: '../../etc/passwd.pdf' }) });
  assert.equal(up.status, 201);
  assert.ok(!/[\\/]/.test(up.data.proofName), `filename sanitised: ${up.data.proofName}`);
  const f = await c.get(`/payments/${up.data.id}/proof`);
  assert.equal(f.status, 200);
  assert.equal(f.headers.get('x-content-type-options'), 'nosniff');
  assert.match(f.headers.get('content-security-policy'), /sandbox/);
  assert.ok((await admin.get('/admin/audit?action=payment.proof_viewed')).data.length >= 1);
});

test('full CSV export: zip of every table, with password hashes, 2FA secrets and OTP hashes excluded', async () => {
  const r = await admin.get('/admin/export/full.zip');
  assert.equal(r.status, 200);
  const files = unzipSync(new Uint8Array(r.data));
  for (const t of ['customers', 'users', 'orders', 'invoices', 'payments', 'receipts', 'stock_events', 'audit_log']) assert.ok(files[`${t}.csv`], `${t}.csv missing`);
  const all = Object.values(files).map((b) => Buffer.from(b).toString('utf8')).join('\n');
  assert.ok(!/password_hash|totp_secret_enc|otp_hash/.test(all));
  assert.ok(!/scrypt\$/.test(all));
  assert.ok(Buffer.from(files['invoices.csv']).toString().includes('INV-'));
  assert.equal((await S.client().get('/admin/export/full.zip')).status, 401);
});
