// Regression tests for the authenticator (TOTP) flow:
// - mfa/setup must reuse a pending secret so reloading the screen never invalidates a scanned QR
// - a correct-but-reused code must be reported as replay, not counted as a failed attempt
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moil-totp-test-'));
Object.assign(process.env, {
  NODE_ENV: 'test',
  DATA_DIR: path.join(root, 'data'),
  BACKUP_DIR: path.join(root, 'backup'),
  DEV_KEY_DIR: path.join(root, 'keys'),
});

const { initDb } = await import('../server/bootstrap.js');
const { mfaSetup, mfaEnable, mfaVerify } = await import('../server/auth.js');
const { totpAt } = await import('../server/crypto.js');
const { seedDemo } = await import('../server/seed.js');

const stepNow = () => Math.floor(Date.now() / 30000);

async function fixture() {
  const { db, raw } = initDb();
  await seedDemo(db, raw);
  db.prepare("UPDATE users SET totp_enabled = 0, totp_secret_enc = NULL, totp_last_step = 0 WHERE id = 'USR-ADMIN01'").run();
  db.prepare("INSERT OR REPLACE INTO sessions(id,user_id,created_at,last_seen_at,mfa_ok,mfa_fails) VALUES('SES-TEST','USR-ADMIN01',datetime('now'),datetime('now'),0,0)").run();
  const fails = () => db.prepare("SELECT mfa_fails FROM sessions WHERE id = 'SES-TEST'").get().mfa_fails;
  const req = {
    user: db.prepare("SELECT * FROM users WHERE id = 'USR-ADMIN01'").get(),
    session: { id: 'SES-TEST', mfa_fails: 0 }, body: {}, get: () => '', ip: '127.0.0.1', socket: {},
  };
  return { db, raw, req, fails, reload: () => { req.user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id); } };
}

test.after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

test('reloading the setup screen keeps the same secret and QR', async (t) => {
  const { db, raw, req, reload } = await fixture();
  t.after(() => raw.close());
  const first = await mfaSetup(db, req);
  reload(); // a page reload is a new HTTP request, which reloads the user row
  const second = await mfaSetup(db, req);
  assert.equal(second.secret, first.secret);
  assert.equal(second.qr, first.qr);
});

test('a reused code is reported as replay and does not count toward lockout', async (t) => {
  const { db, raw, req, fails, reload } = await fixture();
  t.after(() => raw.close());
  const { secret } = await mfaSetup(db, req);
  reload();
  req.body = { code: totpAt(secret, stepNow()) };
  mfaEnable(db, req);
  reload();

  // Same window: the app still shows the code we just used.
  const before = fails();
  assert.throws(() => mfaVerify(db, req), (e) => e.extra?.code === 'MFA_REPLAYED');
  assert.equal(fails(), before);

  // A wrong code still counts as a failure.
  req.body = { code: '000000' };
  assert.throws(() => mfaVerify(db, req), (e) => e.status === 401);
  assert.equal(fails(), before + 1);
});

test('a code accepted from the skew window cannot be used a second time', async (t) => {
  const { db, raw, req, reload } = await fixture();
  t.after(() => raw.close());
  const { secret } = await mfaSetup(db, req);
  reload();
  // Pretend the app clock runs one window ahead: a step+1 code is accepted by the ±1 window.
  const early = totpAt(secret, stepNow() + 1);
  req.body = { code: early };
  mfaEnable(db, req);
  reload();
  // Once the window advances, the same code must still be rejected as a replay.
  req.body = { code: early };
  assert.throws(() => mfaVerify(db, req), (e) => e.extra?.code === 'MFA_REPLAYED');
});
