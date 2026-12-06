import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { mayInvite, requiresMfa } from '../dist/access.js';
import { config } from '../dist/config.js';
import { createMfaSecret, decryptMfa, encryptMfa, normalizeIdentifier, newToken, passwordAllowed, tokenHash } from '../dist/credentials.js';
import { lusakaDate } from '../dist/station-days.js';

test('email and international phone identifiers map to canonical account keys', () => {
  assert.equal(normalizeIdentifier(' NAME@EXAMPLE.TEST '), 'name@example.test');
  assert.equal(normalizeIdentifier('+260 (97) 123-4567'), '+260971234567');
  assert.equal(normalizeIdentifier('0971234567'), null);
  assert.equal(normalizeIdentifier('invalid@@example.test'), null);
  assert.equal(normalizeIdentifier('+0000000000'), null);
  assert.equal(passwordAllowed('password1234'), false);
  assert.equal(passwordAllowed('a long example passphrase'), true);
});

test('operator and customer invite hierarchies cannot create a second Super Admin', () => {
  const actor = (role, orgId = null) => ({ id: randomUUID(), name: 'Example', role, orgId });
  assert.equal(mayInvite(actor('super_admin'), 'admin', null), true);
  assert.equal(mayInvite(actor('super_admin'), 'super_admin', null), false);
  assert.equal(mayInvite(actor('admin'), 'admin', null), false);
  assert.equal(mayInvite(actor('admin'), 'station_manager', null), true);
  assert.equal(mayInvite(actor('admin'), 'org_admin', 'a'), true);
  assert.equal(mayInvite(actor('org_admin', 'a'), 'org_booker', 'a'), true);
  assert.equal(mayInvite(actor('org_admin', 'a'), 'org_booker', 'b'), false);
  assert.equal(mayInvite(actor('org_admin', 'a'), 'station_manager', null), false);
  assert.equal(mayInvite(actor('org_booker', 'a'), 'org_viewer', 'a'), false);
  assert.equal(requiresMfa('station_manager'), true);
  assert.equal(requiresMfa('org_booker'), false);
});

test('credentials are opaque and encrypted authenticator secrets bind to the user', () => {
  const token = newToken();
  assert.equal(token.length, 43);
  assert.notEqual(tokenHash(token), token);
  assert.equal(tokenHash('invalid'), null);
  const key = randomBytes(32);
  const userId = randomUUID();
  const secret = createMfaSecret();
  const ciphertext = encryptMfa(key, userId, secret);
  assert.notEqual(ciphertext, secret);
  assert.equal(decryptMfa(key, userId, ciphertext), secret);
  assert.throws(() => decryptMfa(key, randomUUID(), ciphertext));
});

test('the Zambia business day changes at midnight CAT, not midnight UTC', () => {
  assert.equal(lusakaDate(new Date('2026-12-02T21:59:59Z')), '2026-12-02');
  assert.equal(lusakaDate(new Date('2026-12-02T22:00:00Z')), '2026-12-03');
});

test('development configuration will not start in production', () => {
  assert.throws(() => config({ NODE_ENV: 'production' }), /not ready for production/);
});

const databaseUrl = 'postgresql://moil_app:example-only@postgres.railway.internal:5432/moil_staging';
const staging = { NODE_ENV: 'staging', MOIL_RUN_MODE: 'railway-staging',
  RAILWAY_PROJECT_ID: 'example', RAILWAY_ENVIRONMENT_NAME: 'staging',
  MOIL_DATABASE_URL: databaseUrl, MOIL_AUTH_KEY: randomBytes(32).toString('base64url') };

test('Railway defaults to loopback and requires the dedicated staging runtime database', () => {
  assert.equal(config(staging).origin, 'http://127.0.0.1:8081');
  assert.equal(config(staging).host, '127.0.0.1');

  const cases = [
    ['NODE_ENV', 'production', /not ready for production/],
    ['MOIL_RUN_MODE', 'other', /limited to staging/],
    ['RAILWAY_PROJECT_ID', '', /limited to staging/],
    ['RAILWAY_ENVIRONMENT_NAME', 'invalid-env', /limited to staging/],
    ['RAILWAY_PUBLIC_DOMAIN', 'example.up.railway.app', /requires MOIL_RAILWAY_DEMO=1/],
    ['MOIL_OWNER_DATABASE_URL', databaseUrl, /limited to staging/],
    ['MOIL_ORIGIN', 'https://example.invalid', /HTTP loopback origin/],
    ['MOIL_DATABASE_URL', databaseUrl.replace('moil_app', 'moil_owner'), /restricted moil_app/],
    ['MOIL_DATABASE_URL', databaseUrl.replace('postgres.railway.internal', 'example.invalid'), /private staging/],
    ['MOIL_DATABASE_URL', `${databaseUrl}?user=postgres`, /restricted moil_app/],
    ['MOIL_DATABASE_URL', 'invalid secret not for logs', { message: 'Invalid Railway staging database configuration.' }],
  ];
  for (const [key, value, error] of cases) {
    assert.throws(() => config({ ...staging, [key]: value }), error, key);
  }
});

test('network demo mode needs an explicit opt-in and the Railway HTTPS hostname', () => {
  const domain = 'example.up.railway.app';
  const demo = { ...staging, RAILWAY_PUBLIC_DOMAIN: domain, MOIL_RAILWAY_DEMO: '1' };
  const runtime = config(demo);
  assert.equal(runtime.host, '0.0.0.0');
  assert.equal(runtime.port, 8081);
  assert.equal(runtime.origin, `https://${domain}`);
  assert.throws(() => config({ ...demo, MOIL_ORIGIN: `http://${domain}` }), /match the Railway HTTPS domain/);
  assert.throws(() => config({ ...demo, RAILWAY_PUBLIC_DOMAIN: 'example.invalid' }), /public Railway HTTPS domain/);
  assert.throws(() => config({ ...demo, MOIL_RAILWAY_DEMO: '0' }), /requires MOIL_RAILWAY_DEMO=1/);
  assert.throws(() => config({ ...demo, RAILWAY_PUBLIC_DOMAIN: undefined }), /public Railway HTTPS domain/);
  assert.throws(() => config({ ...demo, MOIL_RUN_MODE: undefined, RAILWAY_PROJECT_ID: undefined }), /public Railway HTTPS domain/);
});

test('the three-service demo uses a private API and the separate HTTPS portal origin', () => {
  const env = { ...staging, RAILWAY_ENVIRONMENT_NAME: 'production', MOIL_RAILWAY_PRIVATE_API: '1',
    MOIL_ORIGIN: 'https://frontend-example.up.railway.app' };
  assert.equal(config(env).host, '0.0.0.0');
  assert.equal(config(env).origin, env.MOIL_ORIGIN);
  assert.throws(() => config({ ...env, NODE_ENV: 'production' }), /not ready for production/);
  assert.throws(() => config({ ...env, MOIL_RAILWAY_PRIVATE_API: undefined }), /limited to staging/);
  assert.doesNotThrow(() => config({ ...env, RAILWAY_PUBLIC_DOMAIN: 'api-example.up.railway.app' }));
  assert.throws(() => config({ ...env, MOIL_ORIGIN: 'http://frontend-example.up.railway.app' }), /HTTPS frontend origin/);
});
