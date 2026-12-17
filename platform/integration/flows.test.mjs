import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { URI } from 'otpauth';
import { createApp } from '../dist/app.js';
import { issueInvitation } from '../dist/accounts.js';
import { checkRuntime, migrate, pool, transaction, verifyAudit } from '../dist/db.js';
import { photoBase64 } from './synthetic-photo.mjs';

const origin = 'http://127.0.0.1:8081';
const password = 'Example test passphrase only!';

function disposableUrl(envName) {
  if (!process.env[envName]) throw new Error(`Set ${envName} to a disposable local moil_test database URL.`);
  const url = new URL(process.env[envName]);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.pathname !== '/moil_test' || url.search) {
    throw new Error(`${envName} must point to a local database named moil_test and have no query parameters.`);
  }
  return url;
}

test('foundation flows against PostgreSQL', async (t) => {
  const ownerUrl = disposableUrl('MOIL_TEST_OWNER_URL');
  const runtimeUrl = disposableUrl('MOIL_TEST_RUNTIME_URL');
  assert.equal(ownerUrl.host, runtimeUrl.host);
  assert.notEqual(ownerUrl.username, runtimeUrl.username);
  const owner = pool(ownerUrl.href);
  const db = pool(runtimeUrl.href);
  const guard = await owner.connect();
  let canClean = false;
  let app;
  t.after(async () => {
    try {
      if (app) await app.close();
      await db.end();
      if (canClean) await guard.query('DROP SCHEMA IF EXISTS moil CASCADE');
    } finally {
      guard.release(true);
      await owner.end();
    }
  });
  const { rows: [lock] } = await guard.query('SELECT pg_try_advisory_lock(3445721, 4) AS ok');
  assert.equal(lock.ok, true, 'test database is already in use');
  const { rows: [schema] } = await guard.query(`SELECT to_regnamespace('moil') AS value`);
  assert.equal(schema.value, null, 'test database must start without a moil schema');
  canClean = true;

  await migrate(owner);
  await migrate(owner);
  await checkRuntime(db);
  await assert.rejects(() => checkRuntime(owner));
  const authKey = randomBytes(32);
  app = await createApp({ db, origin, authKey, dualCreditApproval: true, legacyPaymentTests: true });

  async function request(method, path, { payload, cookie, expected = 200, headers = {}, remoteAddress, target = app } = {}) {
    const result = await target.inject({ method, url: `/api/v1${path}`, payload, remoteAddress, headers: {
      origin, 'x-requested-with': 'moil', ...headers, ...(cookie ? { cookie } : {}),
    } });
    assert.equal(result.statusCode, expected, `${method} ${path}: ${result.body.slice(0, 400)}`);
    assert.equal(result.headers['cache-control'], 'no-store');
    return result;
  }
  const data = (response) => response.json().data;
  const cookie = (response) => response.headers['set-cookie'].split(';', 1)[0];
  const verifiedCodes = new WeakMap();

  async function activate(invite) {
    const payload = { token: invite.activationToken };
    const prepared = data(await request('POST', '/auth/invitations/prepare', { payload }));
    const totp = prepared.mfaRequired ? URI.parse(prepared.otpAuthUri) : null;
    // Enroll with the preceding TOTP step so a fresh code is available for sign-in.
    const code = totp?.generate({ timestamp: Date.now() - 30_000 });
    await request('POST', '/auth/invitations/accept', { payload: { ...payload, password, ...(code ? { code } : {}) }, expected: 204 });
    await request('POST', '/auth/invitations/prepare', { payload, expected: 410 });
    return totp;
  }

  async function login(identifier, totp, verify = true) {
    const signIn = await request('POST', '/auth/login', { payload: { identifier, password } });
    assert.equal(data(signIn).step, totp ? 'mfa_verify' : 'done');
    assert.match(signIn.headers['set-cookie'], /HttpOnly/i);
    assert.match(signIn.headers['set-cookie'], /SameSite=Strict/i);
    const pending = cookie(signIn);
    if (!totp || !verify) return pending;
    await request('GET', '/auth/me', { cookie: pending, expected: 401 });
    const code = totp.generate();
    const verified = cookie(await request('POST', '/auth/mfa/verify', { cookie: pending, payload: { code } }));
    verifiedCodes.set(totp, code);
    assert.notEqual(verified, pending);
    await request('POST', '/auth/mfa/verify', { cookie: pending, payload: { code: totp.generate() }, expected: 401 });
    return verified;
  }
  const invite = async (cookie, payload, expected = 201) => data(await request('POST', '/users', { cookie, payload, expected }));

  await request('GET', '/health');
  await request('POST', '/auth/login', { headers: { origin: 'https://other.example' },
    payload: { identifier: 'owner@example.test', password }, expected: 403 });
  await request('POST', '/auth/login', { payload: { identifier: 'owner@example.test', password, role: 'admin' }, expected: 422 });
  const root = await transaction(owner, (client) => issueInvitation(client, {}, {
    identifier: 'owner@example.test', name: 'Owner', role: 'super_admin', orgId: null,
  }));
  const rootTotp = await activate(root);
  const superSession = await login('OWNER@example.test', rootTotp);
  const replay = await login(root.identifier, rootTotp, false);
  await request('POST', '/auth/mfa/verify', { cookie: replay, payload: { code: verifiedCodes.get(rootTotp) }, expected: 401 });
  await invite(superSession, { identifier: 'root2@example.test', name: 'Root 2', role: 'super_admin' }, 403);

  const admin = await invite(superSession, { identifier: 'admin@example.test', name: 'Admin', role: 'admin' });
  const adminSession = await login(admin.identifier, await activate(admin));
  await invite(adminSession, { identifier: 'admin2@example.test', name: 'Other Admin', role: 'admin' }, 403);

  async function station(code) {
    return data(await request('POST', '/stations', { cookie: adminSession,
      payload: { code, name: `${code} Station`, province: 'Example Province' }, expected: 201 }));
  }
  const lsk = await station('LSK');
  const ndl = await station('NDL');
  const manager = await invite(adminSession, { identifier: '+260 (97) 111-2222', name: 'Station Manager',
    role: 'station_manager', stationIds: [lsk.id] });
  assert.equal(manager.identifier, '+260971112222');
  const managerSession = await login('+260 97 111 2222', await activate(manager));
  assert.deepEqual(data(await request('GET', '/stations', { cookie: managerSession })).map((s) => s.id), [lsk.id]);
  await request('GET', `/stations/${ndl.id}/tanks`, { cookie: managerSession, expected: 404 });

  async function org(tpin) {
    return data(await request('POST', '/organisations', { cookie: adminSession,
      payload: { legalName: `Example ${tpin}`, tpin, sector: 'Logistics', province: 'Lusaka',
        email: `ops-${tpin}@example.test`, phone: '+260971234567' }, expected: 201 }));
  }
  const fleetA = await org('1234567890');
  const fleetB = await org('1234567891');
  // Organisation email and phone are mandatory; phone is normalised server-side.
  await request('POST', '/organisations', { cookie: adminSession, expected: 422,
    payload: { legalName: 'Example 1234567892', tpin: '1234567892', sector: 'Logistics', province: 'Lusaka',
      phone: '+260971234567' } });
  await request('POST', '/organisations', { cookie: adminSession, expected: 422,
    payload: { legalName: 'Example 1234567893', tpin: '1234567893', sector: 'Logistics', province: 'Lusaka',
      email: 'ops-1234567893@example.test' } });
  await request('POST', '/organisations', { cookie: adminSession, expected: 422,
    payload: { legalName: 'Example 1234567894', tpin: '1234567894', sector: 'Logistics', province: 'Lusaka',
      email: 'ops-1234567894@example.test', phone: '0971234567' } });
  const fleetC = data(await request('POST', '/organisations', { cookie: adminSession, expected: 201,
    payload: { legalName: 'Example 1234567895', tpin: '1234567895', sector: 'Logistics', province: 'Lusaka',
      email: 'OPS-1234567895@EXAMPLE.TEST', phone: '+260 971 234 567' } }));
  assert.equal(fleetC.phone, '+260971234567');
  assert.equal(fleetC.email, 'ops-1234567895@example.test');
  const patchedFleetC = data(await request('PATCH', `/organisations/${fleetC.id}`, { cookie: adminSession,
    expected: 200, payload: { phone: '+260 972 555 444' } }));
  assert.equal(patchedFleetC.phone, '+260972555444');
  await request('PATCH', `/organisations/${fleetC.id}`, { cookie: adminSession, expected: 422, payload: {} });
  const orgAdmin = await invite(adminSession, { identifier: 'fleet-admin@example.test', name: 'Fleet Admin', role: 'org_admin', orgId: fleetA.id });
  await invite(adminSession, { identifier: 'second-fleet-admin@example.test', name: 'Other Fleet Admin', role: 'org_admin', orgId: fleetA.id }, 409);
  const orgSession = await login(orgAdmin.identifier, await activate(orgAdmin));
  assert.deepEqual(data(await request('GET', '/organisations', { cookie: orgSession })).map((o) => o.id), [fleetA.id]);
  await request('GET', `/organisations/${fleetB.id}`, { cookie: orgSession, expected: 404 });
  await request('GET', `/organisations/${fleetB.id}/users`, { cookie: orgSession, expected: 404 });
  await invite(orgSession, { identifier: 'booker@example.test', name: 'Booker', role: 'org_booker', orgId: fleetB.id }, 404);
  const booker = await invite(orgSession, { identifier: 'booker@example.test', name: 'Booker', role: 'org_booker', orgId: fleetA.id });
  const reissued = data(await request('POST', `/users/${booker.id}/invitations`, { cookie: orgSession }));
  await request('POST', '/auth/invitations/prepare', { payload: { token: booker.activationToken }, expected: 410 });
  const bookerSession = await login(booker.identifier, await activate(reissued));
  await request('GET', `/organisations/${fleetA.id}/users`, { cookie: bookerSession, expected: 403 });
  await request('POST', '/auth/logout', { cookie: bookerSession, expected: 204 });
  await request('GET', '/auth/me', { cookie: bookerSession, expected: 401 });
  const sessionA = await login(booker.identifier, null);
  const sessionB = await login(booker.identifier, null);
  const sessions = data(await request('GET', '/auth/sessions', { cookie: sessionB }));
  assert.equal(sessions.length, 2);
  assert.equal(sessions[0].current, true);
  assert.equal(sessions[1].current, false);
  assert.ok(sessions.every((session) => !('token_hash' in session)));
  await request('DELETE', `/auth/sessions/${sessions[1].id}`, { cookie: orgSession, expected: 404 });
  await request('DELETE', `/auth/sessions/${sessions[1].id}`, { cookie: sessionB, expected: 204 });
  await request('GET', '/auth/me', { cookie: sessionA, expected: 401 });
  const sessionC = await login(booker.identifier, null);
  await request('POST', '/auth/logout-all', { cookie: sessionB, expected: 204 });
  await request('GET', '/auth/me', { cookie: sessionB, expected: 401 });
  await request('GET', '/auth/me', { cookie: sessionC, expected: 401 });

  // Suspension blocks sign-in and revokes sessions; reactivation restores both.
  // An org_admin manages users in their own organisation, so the fleetA booker
  // is suspended and reactivated with the org session: the admin role may only
  // invite and suspend station managers and org admins.
  const statusTarget = await invite(orgSession, { identifier: 'status-booker@example.test',
    name: 'Status Booker', role: 'org_booker', orgId: fleetA.id });
  const statusTargetTotp = await activate(statusTarget);
  const statusTargetSession = await login(statusTarget.identifier, statusTargetTotp);
  assert.equal(data(await request('GET', '/auth/me', { cookie: statusTargetSession })).id, statusTarget.id);
  const suspendedTarget = data(await request('PATCH', `/users/${statusTarget.id}/status`,
    { cookie: orgSession, payload: { status: 'suspended' } }));
  assert.equal(suspendedTarget.id, statusTarget.id);
  assert.equal(suspendedTarget.status, 'suspended');
  await request('GET', '/auth/me', { cookie: statusTargetSession, expected: 401 });
  await request('POST', '/auth/login', { payload: { identifier: statusTarget.identifier, password }, expected: 401 });
  const reactivatedTarget = data(await request('PATCH', `/users/${statusTarget.id}/status`,
    { cookie: orgSession, payload: { status: 'active' } }));
  assert.equal(reactivatedTarget.status, 'active');
  const restoredSession = await login(statusTarget.identifier, statusTargetTotp);
  assert.equal(data(await request('GET', '/auth/me', { cookie: restoredSession })).id, statusTarget.id);
  await request('PATCH', `/users/${admin.id}/status`,
    { cookie: adminSession, payload: { status: 'suspended' }, expected: 404 });
  const pendingStatusTarget = await invite(adminSession, { identifier: 'status-pending@example.test',
    name: 'Status Pending', role: 'station_manager', stationIds: [lsk.id] });
  const suspendedPending = data(await request('PATCH', `/users/${pendingStatusTarget.id}/status`,
    { cookie: adminSession, payload: { status: 'suspended' } }));
  assert.equal(suspendedPending.status, 'suspended');
  await request('POST', '/auth/invitations/prepare',
    { payload: { token: pendingStatusTarget.activationToken }, expected: 410 });

  async function tank(stationId, code) {
    return data(await request('POST', `/stations/${stationId}/tanks`, { cookie: adminSession,
      payload: { code, product: 'DIESEL', capacityMl: 70_000_000 }, expected: 201 }));
  }
  const t1 = await tank(lsk.id, 'T1');
  const t2 = await tank(lsk.id, 'T2');
  const t3 = await tank(ndl.id, 'T1');
  const today = data(await request('GET', `/station/day/today?stationId=${lsk.id}`, { cookie: managerSession }));
  assert.equal(today.requiresOpening, true);
  assert.equal(today.day, null);
  assert.equal(today.tanks.length, 2);
  const opening = { stationId: lsk.id, businessDate: today.businessDate,
    readings: [{ tankId: t1.id, observedMl: 10_000_000 }, { tankId: t2.id, observedMl: 20_000_000 }] };
  for (const readings of [[opening.readings[0]], [opening.readings[0], opening.readings[0]],
    [opening.readings[0], { tankId: t3.id, observedMl: 20_000_000 }],
    [opening.readings[0], { tankId: t2.id, observedMl: 70_000_001 }]]) {
    await request('POST', '/station/day/open', { cookie: managerSession, payload: { ...opening, readings }, expected: 422 });
  }
  await request('POST', '/station/day/open', { cookie: managerSession, payload: { ...opening, businessDate: '2000-01-01' }, expected: 409 });
  await request('POST', '/station/day/open', { cookie: managerSession, payload: { ...opening, stationId: ndl.id }, expected: 404 });
  await request('POST', '/station/day/open', { cookie: orgSession, payload: opening, expected: 403 });
  const opened = await Promise.all([200, 201].map(() => app.inject({
    method: 'POST', url: '/api/v1/station/day/open', payload: opening,
    headers: { origin, 'x-requested-with': 'moil', cookie: managerSession },
  })));
  assert.deepEqual(opened.map((r) => r.statusCode).sort(), [200, 201], opened.map((r) => r.body).join('\n'));
  assert.equal(data(opened[0]).id, data(opened[1]).id);
  assert.equal(data(await request('GET', `/station/day/today?stationId=${lsk.id}`, { cookie: managerSession })).requiresOpening, false);
  const history = data(await request('GET', `/station/day/history?stationId=${lsk.id}`, { cookie: managerSession }));
  assert.equal(history.length, 1);
  assert.equal(history[0].readings.length, 2);
  await request('POST', '/station/day/open', { cookie: managerSession, payload: { ...opening,
    readings: [{ tankId: t1.id, observedMl: 5 }, opening.readings[1]] }, expected: 409 });

  const rateInput = { stationId: lsk.id, product: 'DIESEL', unitPriceCents: 3200, vatBp: 0, vatMode: 'exclusive' };
  await request('POST', '/rates', { cookie: managerSession, payload: rateInput, expected: 403 });
  await request('POST', '/rates', { cookie: adminSession, payload: { ...rateInput, vatBp: 1600 }, expected: 422 });
  const rate = data(await request('POST', '/rates', { cookie: adminSession, payload: rateInput, expected: 201 }));
  await request('POST', '/rates', {
    cookie: managerSession, payload: { ...rateInput, unitPriceCents: 3300 }, expected: 403,
  });
  const booking = {
    stationId: lsk.id, product: 'DIESEL', volumeMl: 1_000_000, vehicleRef: 'ABC 123', driverName: 'Example Driver',
    windowStart: new Date(Date.now() + 3_600_000).toISOString(), windowEnd: new Date(Date.now() + 7_200_000).toISOString(),
  };
  const preview = async () => data(await request('POST', '/tickets/preview', { cookie: orgSession, payload: booking }));
  assert.equal((await preview()).eligible, false);
  const limit = data(await request('POST', `/credit/${fleetA.id}/limit`, {
    cookie: adminSession, expected: 201, payload: { moneyCents: 3_300_000, volumeMl: 1_500_000, reason: 'Initial test limit' },
  }));
  await request('POST', `/credit/limit-requests/${limit.id}/approve`, { cookie: adminSession, expected: 403 });
  assert.equal((await preview()).eligible, false, 'pending limits must not be spendable');
  const pending = data(await request('GET', `/credit/${fleetA.id}/limit-requests`, { cookie: superSession }));
  assert.deepEqual(pending.map((r) => r.id), [limit.id]);
  assert.equal(pending[0].approvedBy, null);
  await request('GET', `/credit/${fleetA.id}/limit-requests`, { cookie: orgSession, expected: 403 });
  await request('POST', `/credit/limit-requests/${limit.id}/approve`, { cookie: superSession });
  assert.equal((await preview()).eligible, true);

  const updatedRate = data(await request('POST', '/rates', {
    cookie: adminSession, payload: { ...rateInput, unitPriceCents: 3250 }, expected: 201,
  }));
  const driverRefs = { driverIdRef: 'SYN-ID-TEST-001', driverLicenceRef: 'SYN-LIC-TEST-001' };
  await request('POST', '/tickets', { cookie: orgSession, payload: { ...booking, ...driverRefs, rateId: rate.id },
    headers: { 'idempotency-key': 'ticket-test-stale-rate' }, expected: 409 });
  const payload = { ...booking, ...driverRefs, rateId: updatedRate.id };
  const races = await Promise.all(['ticket-test-credit-1', 'ticket-test-credit-2'].map((key) =>
    app.inject({ method: 'POST', url: '/api/v1/tickets', payload,
      headers: { origin, 'x-requested-with': 'moil', 'idempotency-key': key, cookie: orgSession } })));
  assert.deepEqual(races.map((r) => r.statusCode).sort(), [201, 409], races.map((r) => r.body).join('\n'));
  const winner = races.findIndex((r) => r.statusCode === 201);
  const booked = data(races[winner]);
  const winningKey = `ticket-test-credit-${winner + 1}`;
  assert.equal(booked.grossCents, 3_250_000);
  assert.equal(booked.currency, 'USD');
  assert.match(booked.otp, /^\d{6}$/);
  const shortfall = races[1 - winner].json();
  assert.equal(shortfall.code, 'CREDIT_INSUFFICIENT');
  assert.equal(shortfall.meta.shortfallCents, 3_200_000);
  assert.equal(shortfall.meta.shortfallMl, 500_000);
  const retry = data(await request('POST', '/tickets', {
    cookie: orgSession, payload, headers: { 'idempotency-key': winningKey },
  }));
  assert.equal(retry.id, booked.id);
  assert.equal(retry.otp, undefined);
  await request('POST', '/tickets', { cookie: orgSession, payload: { ...payload, vehicleRef: 'DEF 999' },
    headers: { 'idempotency-key': winningKey }, expected: 409 });
  const details = data(await request('GET', `/tickets/${booked.id}`, { cookie: orgSession }));
  assert.equal(details.otp, undefined);
  const queue = data(await request('GET', `/station/queue?stationId=${lsk.id}`, { cookie: managerSession }));
  assert.equal(queue[0].id, booked.id);
  assert.equal(queue[0].otp, undefined);
  assert.equal(queue[0].grossCents, undefined);
  assert.equal(queue[0].driverName, undefined);
  assert.equal(queue[0].vehicleRef, undefined);
  await request('GET', `/station/queue?stationId=${ndl.id}`, { cookie: managerSession, expected: 404 });
  const secondOrg = await invite(adminSession, {
    identifier: 'fleet-b-admin@example.test', name: 'Fleet B Admin', role: 'org_admin', orgId: fleetB.id,
  });
  const secondSession = await login(secondOrg.identifier, await activate(secondOrg));
  await request('GET', `/tickets/${booked.id}`, { cookie: secondSession, expected: 404 });
  const print = await request('GET', `/tickets/${booked.id}/print`, { cookie: orgSession });
  assert.match(print.headers['content-type'], /^application\/pdf/);
  assert.match(print.body, /MediaBox \[0 0 420 595\]/);
  assert.ok(!print.body.includes(`(${booked.otp})`));
  await request('GET', `/tickets/${booked.id}/print`, { cookie: secondSession, expected: 404 });
  await request('POST', `/tickets/${booked.id}/cancel`, { cookie: secondSession, expected: 404 });
  const rotation = { cookie: orgSession, headers: { 'idempotency-key': 'otp-test-rotation-1' } };
  const newCode = data(await request('POST', `/tickets/${booked.id}/otp/regenerate`, rotation)).otp;
  assert.match(newCode, /^\d{6}$/);
  assert.notEqual(newCode, booked.otp);
  assert.equal(data(await request('POST', `/tickets/${booked.id}/otp/regenerate`, rotation)).otp, undefined);
  await assert.rejects(db.query('SELECT mac FROM moil.booking_codes'), { code: '42501' });
  await request('POST', `/tickets/${booked.id}/cancel`, { cookie: orgSession });
  await request('POST', `/tickets/${booked.id}/cancel`, { cookie: orgSession });
  await request('POST', `/tickets/${booked.id}/otp/regenerate`, { ...rotation, expected: 409 });
  assert.equal((await preview()).credit.reservedCents, 0);
  assert.equal((await preview()).eligible, true);

  const expiredId = randomUUID();
  // Store a historical booking without waiting for the collection window to elapse.
  await transaction(db, async (client) => {
    await client.query(`SELECT set_config('moil.actor_role', 'org_admin', true),
      set_config('moil.actor_org', $1, true), set_config('moil.actor_id', $2, true)`, [fleetA.id, orgAdmin.id]);
    await client.query(`INSERT INTO moil.booking_tickets (
      id,org_id,station_id,rate_id,product,volume_ml,net_cents,tax_cents,gross_cents,local_date,
      window_start,window_end,expires_at,vehicle_ref,driver_name,created_by,request_key,request_hash)
      VALUES ($1,$2,$3,$4,'DIESEL',1000000,3250000,0,3250000,'2025-01-01',
        '2025-01-01T08:00:00+02:00','2025-01-01T10:00:00+02:00','2025-01-01T14:00:00+02:00',
        'HIST 123','Example Driver',$5,'test-history-key','test-history-hash')`,
    [expiredId, fleetA.id, lsk.id, updatedRate.id, orgAdmin.id]);
  });
  const expired = data(await request('GET', `/tickets/${expiredId}`, { cookie: orgSession }));
  assert.equal(expired.status, 'expired');
  const orders = (query = '') => request('GET', `/admin/orders${query}`, { cookie: superSession });
  const orderPath = `/admin/orders/${booked.id}`;
  assert.deepEqual(data(await orders()).map((row) => row.id), [expiredId, booked.id]);
  assert.deepEqual(data(await orders(`?after=${expiredId}`)).map((row) => row.id), [booked.id]);
  assert.deepEqual(data(await orders('?search=historical%20not%20found')), []);
  assert.deepEqual(data(await orders('?search=hist%20123&status=expired')).map((row) => row.id), [expiredId]);
  assert.deepEqual(data(await orders(`?search=${booked.ticketNo}&status=cancelled`)).map((row) => row.id), [booked.id]);
  const order = data(await request('GET', orderPath, { cookie: superSession }));
  assert.equal(order.companyName, 'Example 1234567890');
  assert.equal(order.stationName, lsk.name);
  assert.equal(order.bookerName, orgAdmin.name);
  assert.equal(order.driverName, booked.driverName);
  assert.equal(order.vehicleRef, booked.vehicleRef);
  assert.ok(order.cancelledAt);
  assert.equal(order.collection, null);
  assert.equal(order.otp, undefined);
  await request('GET', `/admin/orders/${booked.id}/evidence`, { cookie: superSession, expected: 404 });
  for (const session of [adminSession, orgSession, managerSession]) {
    await request('GET', '/admin/orders', { cookie: session, expected: 403 });
    await request('GET', orderPath, { cookie: session, expected: 403 });
  }
  await request('GET', `/admin/orders/${randomUUID()}`, { cookie: superSession, expected: 404 });
  assert.equal((await preview()).credit.reservedMl, 0);
  assert.deepEqual(data(await request('GET', `/station/queue?stationId=${lsk.id}`, { cookie: managerSession })), []);

  await t.test('assigned station gate and single-use OTP verification', async () => {
    const stationActor = (client, id = manager.id) => client.query(`SELECT
       set_config('moil.actor_role', 'station_manager', true), set_config('moil.actor_id', $1, true)`, [id]);
    const asStation = (run, id) => transaction(db, async (client) => {
      await stationActor(client, id);
      return run(client);
    });
    const secondManager = await invite(adminSession, { identifier: 'station-two@example.test', name: 'Second Manager',
      role: 'station_manager', stationIds: [lsk.id] });
    const secondManagerSession = await login(secondManager.identifier, await activate(secondManager));
    const ndlManager = await invite(adminSession, { identifier: 'station-ndl@example.test', name: 'NDL Manager',
      role: 'station_manager', stationIds: [ndl.id] });
    const ndlManagerSession = await login(ndlManager.identifier, await activate(ndlManager));
    const makeTicket = async (suffix, overrides = {}) => data(await request('POST', '/tickets', {
      cookie: orgSession, headers: { 'idempotency-key': `collection-ticket-${suffix}` }, expected: 201,
      payload: { ...payload, volumeMl: 10_000, windowStart: new Date(Date.now() + 10 * 60_000).toISOString(),
        windowEnd: new Date(Date.now() + 60 * 60_000).toISOString(), ...overrides },
    }));
    const currentTicket = await makeTicket('main', { windowStart: booking.windowStart, windowEnd: booking.windowEnd });
    assert.equal(currentTicket.driverIdRef, undefined);
    assert.equal(currentTicket.driverLicenceRef, undefined);
    const gatePayload = { stationId: lsk.id, ticketRef: currentTicket.ticketNo, vehicleRef: 'abc  123',
      driverName: 'Example Driver', companyName: 'Example 1234567890', ...driverRefs };
    const gate = (fields = {}, expected = 409, session = managerSession) => request('POST', '/station/gate-check', {
      cookie: session, expected, payload: { ...gatePayload, ...fields },
    });
    const verify = (fields = {}, expected = 409, session = managerSession) => request('POST', '/station/otp/verify', {
      cookie: session, expected, payload: { stationId: lsk.id, ticketId: currentTicket.id, code: currentTicket.otp, ...fields },
    });
    const responseCode = (response) => response.json().code;
    const ticketStatus = async (id = currentTicket.id) =>
      data(await request('GET', `/tickets/${id}`, { cookie: orgSession })).status;
    const rotate = async (suffix, id = currentTicket.id) => data(await request('POST', `/tickets/${id}/otp/regenerate`, {
      cookie: orgSession, headers: { 'idempotency-key': `station-rotate-test-${suffix}` },
    })).otp;
    const cancel = (id, expected = 200) => request('POST', `/tickets/${id}/cancel`, { cookie: orgSession, expected });
    const verifyRaw = (ticketId, code, session = managerSession) => app.inject({
      method: 'POST', url: '/api/v1/station/otp/verify', headers: { origin, 'x-requested-with': 'moil', cookie: session },
      payload: { stationId: lsk.id, ticketId, code },
    });

    await gate({}, 403, adminSession);
    await gate({}, 403, orgSession);
    await verify({}, 403, adminSession);
    await verify({}, 403, orgSession);
    assert.equal(responseCode(await gate({ stationId: ndl.id }, 404, secondManagerSession)), 'TICKET_NOT_FOUND');
    assert.equal(responseCode(await verify({ stationId: ndl.id }, 422, secondManagerSession)), 'OTP_INVALID');
    assert.equal(responseCode(await verify({ ticketId: randomUUID() }, 422)), 'OTP_INVALID');
    assert.equal(responseCode(await verify()), 'GATE_CHECK_REQUIRED');
    assert.equal(responseCode(await verify({ code: `${currentTicket.otp}\n` }, 422)), 'VALIDATION_FAILED');

    const ndlRate = data(await request('POST', '/rates', { cookie: adminSession, expected: 201,
      payload: { ...rateInput, stationId: ndl.id } }));
    const noDay = await makeTicket('no-day', { stationId: ndl.id, rateId: ndlRate.id });
    assert.equal(responseCode(await gate({ ticketRef: noDay.id, stationId: ndl.id }, 404)), 'TICKET_NOT_FOUND');
    assert.equal(responseCode(await verify({ ticketId: noDay.id, stationId: ndl.id }, 422)), 'OTP_INVALID');
    assert.equal(responseCode(await gate({ ticketRef: noDay.id, stationId: ndl.id }, 409, ndlManagerSession)), 'DAY_NOT_OPEN');
    assert.equal(responseCode(await verify({ ticketId: noDay.id, stationId: ndl.id }, 409, ndlManagerSession)), 'DAY_NOT_OPEN');
    const petrolRate = data(await request('POST', '/rates', { cookie: adminSession, expected: 201,
      payload: { ...rateInput, product: 'PETROL' } }));
    const noProduct = await makeTicket('no-product', { rateId: petrolRate.id, product: 'PETROL' });
    assert.equal(responseCode(await gate({ ticketRef: noProduct.id })), 'PRODUCT_TANK_UNAVAILABLE');
    // Collection is open from booking time, even when the requested window starts later.
    const early = await makeTicket('early-allowed', { windowStart: booking.windowStart, windowEnd: booking.windowEnd });
    await gate({ ticketRef: early.id }, 201);
    await cancel(early.id);
    const legacyId = randomUUID();
    const lateId = randomUUID();
    await transaction(db, async (client) => {
      await client.query(`SELECT set_config('moil.actor_role', 'org_admin', true),
        set_config('moil.actor_org', $1, true), set_config('moil.actor_id', $2, true)`, [fleetA.id, orgAdmin.id]);
      await client.query(`INSERT INTO moil.booking_tickets (
          id,org_id,station_id,rate_id,product,volume_ml,net_cents,tax_cents,gross_cents,local_date,
          window_start,window_end,expires_at,vehicle_ref,driver_name,created_by,request_key,request_hash
         ) SELECT sample.id,$3,$4,$5,'DIESEL',10000,32500,0,32500,
          (sample.starts AT TIME ZONE 'Africa/Lusaka')::date,
          sample.starts,sample.ends,sample.ends + interval '4 hours','ABC 123','Example Driver',$6,sample.key,'test-hash'
          FROM (VALUES
            ($1::uuid, now(), now() + interval '1 hour', 'test-legacy-identity'),
            ($2::uuid, now() - interval '5 hours', now() - interval '3 hours', 'test-late-window')
          ) AS sample(id, starts, ends, key)`,
      [legacyId, lateId, fleetA.id, lsk.id, updatedRate.id, orgAdmin.id]);
    });
    assert.equal(await ticketStatus(lateId), 'booked', 'booking still reserves credit but station grace has ended');
    assert.equal(responseCode(await gate({ ticketRef: lateId })), 'OUTSIDE_COLLECTION_WINDOW');
    assert.equal(responseCode(await verify({ ticketId: lateId })), 'OUTSIDE_COLLECTION_WINDOW');
    assert.equal(responseCode(await gate({ ticketRef: legacyId })), 'GATE_IDENTITY_MISMATCH');
    for (const fields of [{ vehicleRef: 'ABC-123' }, { driverName: 'Other Driver' }, { companyName: 'Example 1234567891' },
      { driverIdRef: 'SYN-ID-TEST-002' }, { driverLicenceRef: 'SYN-LIC-TEST-002' }]) {
      assert.equal(responseCode(await gate(fields)), 'GATE_IDENTITY_MISMATCH');
    }
    assert.equal(await ticketStatus(), 'booked');
    const gates = await Promise.all([managerSession, secondManagerSession].map((session) => app.inject({
      method: 'POST', url: '/api/v1/station/gate-check', headers: { origin, 'x-requested-with': 'moil', cookie: session },
      payload: gatePayload,
    })));
    assert.deepEqual(gates.map((r) => r.statusCode).sort(), [200, 201], gates.map((r) => r.body).join('\n'));
    assert.deepEqual(data(gates[0]), { ticketId: currentTicket.id, status: 'checked_in', dispensingAuthorized: false });
    assert.equal(await ticketStatus(), 'checked_in');
    assert.equal(responseCode(await gate({ companyName: 'Substitute Company' })), 'GATE_IDENTITY_MISMATCH');

    // Simulate a newly present tank via the restricted SQL login, not the
    // application API (which already prevents adding tanks after day opening).
    const extraTank = randomUUID();
    await transaction(db, async (client) => {
      await client.query(`SELECT set_config('moil.actor_role', 'admin', true), set_config('moil.actor_id', $1, true)`, [admin.id]);
      await client.query(`INSERT INTO moil.tanks (id, station_id, code, product, capacity_ml)
        VALUES ($1,$2,'NEW','DIESEL',10000000)`, [extraTank, lsk.id]);
    });
    assert.equal(responseCode(await gate()), 'DAY_NOT_OPEN');
    assert.equal(responseCode(await verify()), 'DAY_NOT_OPEN');
    assert.equal(data(await request('GET', `/station/day/today?stationId=${lsk.id}`, { cookie: managerSession })).requiresOpening, true);
    await asStation((client) => client.query(`INSERT INTO moil.opening_readings (station_id,station_day_id,tank_id,observed_ml)
      VALUES ($1,$2,$3,0)`, [lsk.id, data(opened[0]).id, extraTank]));

    await assert.rejects(asStation((client) => client.query('SELECT mac FROM moil.booking_codes')), { code: '42501' });
    await assert.rejects(asStation((client) => client.query('SELECT mac FROM moil.booking_collection_identities')), { code: '42501' });
    assert.equal((await asStation((client) => client.query(
      'SELECT generation FROM moil.collection_latest_code($1,NULL,NULL)', [noDay.id]))).rowCount, 0);
    const { rows: [foreignMatch] } = await asStation((client) => client.query(
      'SELECT moil.collection_identity_matches($1,$2) AS allowed', [noDay.id, 'f'.repeat(64)]));
    assert.equal(foreignMatch.allowed, false);
    await assert.rejects(asStation((client) => client.query(
      'UPDATE moil.booking_gate_checks SET checked_at = statement_timestamp()')), { code: '42501' });
    await assert.rejects(asStation((client) => client.query(
      'DELETE FROM moil.booking_otp_verifications')), { code: '42501' });

    const generation2 = await rotate('after-gate');
    assert.notEqual(generation2, currentTicket.otp);
    assert.equal(responseCode(await verify({}, 422)), 'OTP_INVALID');
    const failedAfterFirst = await asStation((client) => client.query(
      'SELECT failures FROM moil.booking_otp_limits WHERE ticket_id = $1', [currentTicket.id]));
    assert.equal(failedAfterFirst.rows[0].failures, 1);
    const failures = await Promise.all([managerSession, secondManagerSession, managerSession, secondManagerSession].map(
      (session) => verifyRaw(currentTicket.id, currentTicket.otp, session)));
    assert.deepEqual(failures.map((r) => r.statusCode).sort(), [422, 422, 422, 429]);
    const generation3 = await rotate('during-lock');
    const lockResponse = await verify({ code: generation3 }, 429, secondManagerSession);
    assert.equal(responseCode(lockResponse), 'OTP_LOCKED');
    assert.equal(Number(lockResponse.headers['retry-after']) > 0, true);
    const lockState = await asStation((client) => client.query(
      'SELECT failures, locked_until FROM moil.booking_otp_limits WHERE ticket_id = $1', [currentTicket.id]));
    assert.equal(lockState.rows[0].failures, 5);
    assert.equal(lockState.rows[0].locked_until > new Date(), true);

    // Simulate the cooldown without sleeping for fifteen minutes.
    await asStation((client) => client.query(`UPDATE moil.booking_otp_limits
      SET locked_until = statement_timestamp() - interval '1 second' WHERE ticket_id = $1`, [currentTicket.id]));
    assert.equal(responseCode(await verify({ code: generation2 }, 422)), 'OTP_INVALID');
    const reset = await asStation((client) => client.query(
      'SELECT failures, locked_until FROM moil.booking_otp_limits WHERE ticket_id = $1', [currentTicket.id]));
    assert.deepEqual(reset.rows, [{ failures: 1, locked_until: null }]);
    const verificationRace = await Promise.all([managerSession, secondManagerSession].map(
      (session) => verifyRaw(currentTicket.id, generation3, session)));
    assert.deepEqual(verificationRace.map((r) => r.statusCode).sort(), [200, 409], verificationRace.map((r) => r.body).join('\n'));
    assert.equal(responseCode(verificationRace.find((r) => r.statusCode === 409)), 'OTP_ALREADY_USED');
    assert.deepEqual(data(verificationRace.find((r) => r.statusCode === 200)),
      { ticketId: currentTicket.id, status: 'otp_verified', dispensingAuthorized: false });
    assert.equal(await ticketStatus(), 'otp_verified');
    assert.equal(responseCode(await cancel(currentTicket.id, 409)), 'TICKET_ALREADY_VERIFIED');

    const generation4 = await rotate('after-success');
    assert.equal(await ticketStatus(), 'checked_in');
    assert.equal(responseCode(await cancel(currentTicket.id, 409)), 'TICKET_ALREADY_VERIFIED');
    assert.equal(responseCode(await verify({ code: generation3 }, 422)), 'OTP_INVALID');
    await verify({ code: generation4 }, 200);
    assert.equal(await ticketStatus(), 'otp_verified');
    const verified = await asStation((client) => client.query(
      'SELECT generation FROM moil.booking_otp_verifications WHERE ticket_id = $1 ORDER BY generation', [currentTicket.id]));
    assert.deepEqual(verified.rows.map((r) => r.generation), [3, 4]);

    const cancellationTicket = await makeTicket('cancel-race');
    await gate({ ticketRef: cancellationTicket.id }, 201);
    const [attempted, cancelled] = await Promise.all([verifyRaw(cancellationTicket.id, cancellationTicket.otp), app.inject({
      method: 'POST', url: `/api/v1/tickets/${cancellationTicket.id}/cancel`,
      headers: { origin, 'x-requested-with': 'moil', cookie: orgSession },
    })]);
    assert.deepEqual([attempted.statusCode, cancelled.statusCode].sort(), [200, 409], attempted.body + cancelled.body);
    assert.equal(await ticketStatus(cancellationTicket.id), attempted.statusCode === 200 ? 'otp_verified' : 'cancelled');
    const uncheckedOtp = await makeTicket('cancel-checked-in');
    await gate({ ticketRef: uncheckedOtp.id }, 201);
    await cancel(uncheckedOtp.id);
    assert.equal(responseCode(await verify({ ticketId: uncheckedOtp.id, code: uncheckedOtp.otp })), 'TICKET_NOT_OPEN');

    const rotatedTicket = await makeTicket('rotate-race');
    await gate({ ticketRef: rotatedTicket.id }, 201);
    const [oldAttempt, latest] = await Promise.all([verifyRaw(rotatedTicket.id, rotatedTicket.otp),
      rotate('race', rotatedTicket.id)]);
    assert.ok([200, 422].includes(oldAttempt.statusCode), oldAttempt.body);
    assert.equal(await ticketStatus(rotatedTicket.id), 'checked_in');
    await verify({ ticketId: rotatedTicket.id, code: latest }, 200);

    await request('POST', '/station/collections', { cookie: managerSession, payload: {}, expected: 422 });
    await request('POST', `/collections/${currentTicket.id}/confirm`, { cookie: managerSession, payload: {}, expected: 404 });
    const { rows: events } = await owner.query(`SELECT payload FROM moil.audit_log
      WHERE payload->>'entityId' = $1 AND payload->>'action' LIKE 'station.%' ORDER BY id`, [currentTicket.id]);
    assert.equal(events.filter((r) => r.payload.action === 'station.gate_checked').length, 1);
    assert.equal(events.filter((r) => r.payload.action === 'station.otp_locked').length, 1);
    assert.equal(events.filter((r) => r.payload.action === 'station.otp_verified').length, 2);
    for (const { payload: entry } of events) {
      assert.equal(entry.detail.stationId, lsk.id);
      assert.ok([manager.id, secondManager.id].includes(entry.actorId));
      assert.ok(Object.keys(entry.detail).every((key) => ['stationId', 'dayId', 'generation', 'failures'].includes(key)));
    }

    // Discarding the draft after an OTP-first redeem must let the manager
    // re-enter the same still-valid code; the verification is refreshed
    // instead of failing with OTP_ALREADY_USED.
    const redeem = (fields = {}, expected = 200, session = managerSession) => request('POST', '/station/otp/redeem', {
      cookie: session, expected, payload: { stationId: lsk.id, ticketId: currentTicket.id, code: generation4, ...fields },
    });
    const generation5 = await rotate('redeem-reverify');
    assert.notEqual(generation5, generation4);
    const wrongCode = generation5 === '000000' ? '000001' : '000000';
    assert.equal(responseCode(await redeem({ code: wrongCode }, 422)), 'OTP_INVALID');
    const redeemed = data(await redeem({ code: generation5 }));
    assert.deepEqual({ ticketId: redeemed.ticketId, status: redeemed.status,
      dispensingAuthorized: redeemed.dispensingAuthorized },
    { ticketId: currentTicket.id, status: 'otp_verified', dispensingAuthorized: false });
    assert.equal(redeemed.details.ticketId, currentTicket.id);
    assert.equal(redeemed.details.vehicleRef, booking.vehicleRef);
    assert.equal(redeemed.details.driverName, booking.driverName);
    assert.equal(redeemed.details.orgName, 'Example 1234567890');
    assert.ok(new Date(redeemed.expiresAt) > new Date());
    const reentered = data(await redeem({ code: generation5 }));
    assert.deepEqual(reentered.details, redeemed.details);
    const scanned = data(await request('POST', '/station/otp/redeem', {
      cookie: managerSession, payload: { stationId: lsk.id, code: generation5 },
    }));
    assert.deepEqual(scanned.details, redeemed.details);
    const latestGeneration = (await asStation((client) => client.query(
      'SELECT generation FROM moil.booking_otp_verifications WHERE ticket_id = $1 ORDER BY generation DESC LIMIT 1',
      [currentTicket.id]))).rows[0].generation;
    const stale = await asStation((client) => client.query(`UPDATE moil.booking_otp_verifications
      SET verified_at = statement_timestamp() - interval '31 minutes'
      WHERE ticket_id = $1 AND generation = $2`, [currentTicket.id, latestGeneration]));
    assert.equal(stale.rowCount, 1);
    const refreshedBefore = Date.now();
    const refreshed = data(await redeem({ code: generation5 }));
    assert.deepEqual(refreshed.details, redeemed.details);
    const verification = (await asStation((client) => client.query(`SELECT verified_by, verified_at
      FROM moil.booking_otp_verifications WHERE ticket_id = $1 AND generation = $2`,
    [currentTicket.id, latestGeneration]))).rows[0];
    assert.equal(verification.verified_by, manager.id);
    assert.ok(new Date(verification.verified_at).getTime() > refreshedBefore - 5000);

    // Kept inline: nested subtests are not scheduled reliably by the test runner
    // used for this repository.
    {
      const holdPath = `/organisations/${fleetA.id}/hold`;
      await request('POST', holdPath, { cookie: orgSession, payload: { active: true, reason: 'Test placement' }, expected: 403 });
      assert.equal(data(await request('POST', holdPath, { cookie: adminSession,
        payload: { active: true, reason: 'Test placement' } })).active, true);
      assert.deepEqual(data(await request('GET', holdPath, { cookie: orgSession })), { active: true });
      assert.equal(responseCode(await request('POST', '/tickets/preview',
        { cookie: orgSession, payload: booking, expected: 409 })), 'ORGANISATION_ON_HOLD');
      assert.equal(data(await gate({}, 200)).status, 'checked_in');
      assert.equal(data(await request('POST', holdPath, { cookie: adminSession,
        payload: { active: false, reason: 'Test release' } })).active, false);

      const collection = {
        stationId: lsk.id, ticketId: currentTicket.id, tankId: t1.id,
        photoBase64, driverPhotoBase64: photoBase64,
        signature: [[[12, 20], [150, 300], [430, 400], [600, 245]]], declaration: true,
      };
       const key = { 'idempotency-key': 'test-exact-posting-0001' };
      await request('POST', '/station/collections', { cookie: orgSession, headers: key,
        payload: collection, expected: 403 });
       await request('POST', '/station/collections', { cookie: secondManagerSession, headers: key,
         payload: collection, expected: 409 });
       assert.equal(responseCode(await request('POST', '/station/collections', { cookie: managerSession, headers: key,
          payload: { ...collection, openingMeterMl: 400_000, closingMeterMl: 408_000, varianceReason: 'Does not allow a short fill' },
         expected: 422 })), 'EXACT_VOLUME_REQUIRED');
       assert.equal(responseCode(await request('POST', '/station/collections', {
         cookie: managerSession, headers: key, payload: { ...collection, driverPhotoBase64: 'invalid' }, expected: 422,
       })), 'DRIVER_PHOTO_INVALID');
       assert.equal(await ticketStatus(), 'otp_verified');
       const before = data(await request('GET', '/credit/me', { cookie: orgSession }));
      const posted = await Promise.all([1, 2].map(() => app.inject({
        method: 'POST', url: '/api/v1/station/collections', payload: collection,
        headers: { origin, 'x-requested-with': 'moil', cookie: managerSession, ...key },
      })));
      assert.deepEqual(posted.map((r) => r.statusCode).sort(), [200, 201], posted.map((r) => r.body).join('\n'));
      const result = data(posted[0]);
      assert.equal(result.id, data(posted[1]).id);
       assert.equal(result.actualMl, 10000);
       assert.equal(result.grossCents, 32500);
       assert.equal(result.status, 'collected');
       assert.equal(result.driverPhotoSha256, result.photoSha256);
       assert.equal(result.certificate.evidence.signatureBy, 'driver');
       const { rows: [stored] } = await owner.query(`SELECT opening_meter_ml, closing_meter_ml,
           get_byte(e.sealed_evidence, 0) AS evidence_version
         FROM moil.fuel_collections f JOIN moil.fuel_collection_evidence e ON e.collection_id = f.id
         WHERE f.id = $1`, [result.id]);
       assert.deepEqual(stored, { opening_meter_ml: null, closing_meter_ml: null, evidence_version: 2 });
       assert.ok(result.certificateNo && result.invoiceNo);
       assert.equal(await ticketStatus(), 'collected');
       const collectedOrder = data(await request('GET', `/admin/orders/${currentTicket.id}`, { cookie: superSession }));
       assert.equal(collectedOrder.status, 'collected');
       assert.equal(collectedOrder.collection.confirmedBy, manager.name);
       assert.equal(collectedOrder.collection.actualMl, 10000);
       assert.equal(collectedOrder.collection.certificateNo, result.certificateNo);
       assert.equal(collectedOrder.collection.statementNo, result.invoiceNo);
       await request('GET', `/tickets/${currentTicket.id}/collection/documents/invoice`, { cookie: superSession });
       const evidencePath = `/admin/orders/${currentTicket.id}/evidence`;
       const evidence = data(await request('GET', evidencePath, { cookie: superSession }));
       assert.equal(evidence.collectionId, result.id);
       assert.equal(evidence.meterPhotoBase64, photoBase64);
       assert.equal(evidence.driverPhotoBase64, photoBase64);
       assert.deepEqual(evidence.signature, collection.signature);
       for (const session of [adminSession, orgSession, secondSession, managerSession]) {
         await request('GET', evidencePath, { cookie: session, expected: 403 });
       }
       assert.equal(responseCode(await redeem({ code: generation5 }, 409)), 'TICKET_NOT_OPEN');
      const after = data(await request('GET', '/credit/me', { cookie: orgSession }));
      assert.equal(after.reservedMl, before.reservedMl - 10000);
       assert.equal(after.availableCents, before.availableCents);
       const certificate = await request('GET', `/tickets/${currentTicket.id}/collection/documents/certificate`, { cookie: orgSession });
       assert.match(certificate.body, /Collection certificate/);
       assert.match(certificate.body, /Snapshot SHA-256/);
       assert.match(certificate.body, /re f/);
       assert.match(certificate.body, /\/Subtype \/Image/);
       assert.match(certificate.body, /\/Filter \/DCTDecode/);
       assert.match(certificate.body, /\/Im1/);
       assert.match(certificate.body, /\/Im2/);
       assert.match(certificate.body, /\(Meter photo\) Tj/);
       assert.match(certificate.body, /\(Driver photo\) Tj/);
       assert.match(certificate.body, /\(Driver signature\) Tj/);
       await request('GET', `/tickets/${currentTicket.id}/collection/documents/certificate`, { cookie: secondSession, expected: 404 });
       const invoice = await request('GET', `/station/collections/${result.id}/documents/invoice`, { cookie: managerSession });
       assert.match(invoice.body, /Amount: USD \$325\.00/);
       assert.doesNotMatch(invoice.body, /VAT/);
        assert.doesNotMatch(invoice.body, /\/Subtype \/Image/);
      await request('POST', `/tickets/${currentTicket.id}/cancel`, { cookie: orgSession, expected: 409 });

       const paymentBody = { reference: 'SYN-PAY-TEST-0001', amountCents: 32500, proofRef: 'SYN-PROOF-TEST-0001' };
      const paymentKey = { 'idempotency-key': 'test-payment-0001' };
      const payment = data(await request('POST', '/payments', { cookie: orgSession, headers: paymentKey,
        payload: paymentBody, expected: 201 }));
      assert.equal(payment.status, 'pending');
      const paymentReplay = data(await request('POST', '/payments', { cookie: orgSession, headers: paymentKey,
        payload: paymentBody, expected: 200 }));
      assert.equal(paymentReplay.id, payment.id);
      await request('POST', '/payments', { cookie: orgSession,
        headers: { 'idempotency-key': 'test-payment-duplicate' }, payload: paymentBody, expected: 409 });
      await request('POST', `/payments/${payment.id}/verify`, { cookie: orgSession, expected: 403 });
      await request('POST', `/payments/${payment.id}/verify`, { cookie: adminSession, expected: 200 });
      const paid = data(await request('GET', `/payments/${payment.id}`, { cookie: orgSession }));
      assert.equal(paid.status, 'posted');
      assert.equal(paid.receipt.allocations.length, 1);
      assert.equal(paid.receipt.allocations[0].collectionId, result.id);
       assert.equal(paid.receipt.allocations[0].amountCents, 32500);
       assert.equal(paid.receipt.allocations[0].volumeMl, 10000);
      const settled = data(await request('GET', '/credit/me', { cookie: orgSession }));
      assert.equal(settled.outstandingCents, 0);
       assert.equal(settled.availableCents, after.availableCents + 32500);

      const extraPayment = data(await request('POST', '/payments', { cookie: orgSession,
        headers: { 'idempotency-key': 'test-payment-0002' },
        payload: { reference: 'SYN-PAY-TEST-0002', amountCents: 1000 }, expected: 201 }));
      assert.equal(responseCode(await request('POST', `/payments/${extraPayment.id}/verify`,
        { cookie: adminSession, expected: 409 })), 'PAYMENT_EXCEEDS_OUTSTANDING');
      const rejected = data(await request('POST', `/payments/${extraPayment.id}/reject`, { cookie: adminSession,
        payload: { reason: 'amount_mismatch' }, expected: 200 }));
      assert.equal(rejected.status, 'rejected');
      assert.equal(rejected.receipt, null);
      await request('GET', '/payments', { cookie: managerSession, expected: 403 });

      const receipt = { stationId: lsk.id, tankId: t1.id, volumeMl: 5000, reference: 'SYN-RECEIPT-1' };
      const receiptHeaders = { 'idempotency-key': 'test-stock-receipt-0001' };
      await request('POST', '/station/receipts', { cookie: managerSession, headers: receiptHeaders,
        payload: receipt, expected: 201 });
      await request('POST', '/station/receipts', { cookie: managerSession, headers: receiptHeaders, payload: receipt });
      const dayId = data(opened[0]).id;
      const closePath = `/station/day/${dayId}/close`;
      const readings = [{ tankId: t1.id, observedMl: 9_797_000 }, { tankId: t2.id, observedMl: 20_000_000 },
        { tankId: extraTank, observedMl: 0 }];
      const close = { stationId: lsk.id, readings, note: 'Synthetic variance for reconciliation test' };
      await request('POST', closePath, { cookie: managerSession, payload: close, expected: 201 });
      const rec = await request('GET', `/station/day/${dayId}/reconciliation?stationId=${lsk.id}`, { cookie: managerSession });
       assert.match(rec.body, /9995000/);
      await request('GET', `/station/day/${dayId}/reconciliation?stationId=${lsk.id}`, { cookie: orgSession, expected: 403 });
      await request('POST', '/station/receipts', { cookie: managerSession,
        headers: { 'idempotency-key': 'test-stock-receipt-0002' }, payload: receipt, expected: 409 });

      const overview = data(await request('GET', '/admin/overview', { cookie: adminSession }));
       assert.equal(overview.sales.volumeMl, '10000');
       assert.equal(overview.sales.grossCents, '32500');
      await request('GET', '/admin/overview', { cookie: orgSession, expected: 403 });
      const notices = data(await request('GET', '/admin/notification-intents', { cookie: adminSession }));
      assert.ok(notices.some((row) => row.event === 'station.reconciliation_variance' && row.channel === 'whatsapp'));
       assert.deepEqual(notices.filter((row) => row.event === 'station.collection_posted' && row.channel === 'email')
         .map((row) => row.audience).sort(), ['operators', 'organisation']);
      assert.ok(notices.some((row) => row.event === 'payment.submitted'
        && row.audience === 'operators' && row.channel === 'email'));
      assert.ok(notices.some((row) => row.event === 'payment.verified'
        && row.audience === 'organisation' && row.channel === 'email'));
      assert.ok(notices.every((row) => row.status === 'awaiting_configuration'));
      await request('GET', '/admin/notification-intents', { cookie: orgSession, expected: 403 });
      const audits = data(await request('GET', '/admin/audit', { cookie: adminSession }));
      assert.ok(audits.some((row) => row.action === 'organisation.held' && row.entityId === fleetA.id));
      assert.ok(audits.some((row) => row.action === 'payment.verified' && row.entityId === payment.id));

      // Reports and exports read the same aggregates the portal renders.
      const demographics = data(await request('GET', '/admin/reports/demographics', { cookie: adminSession }));
      assert.ok(demographics.bySector.length > 0);
      await request('GET', '/admin/reports/demographics', { cookie: orgSession, expected: 403 });
      const ageing = data(await request('GET', '/admin/reports/ageing', { cookie: adminSession }));
      assert.ok(Array.isArray(ageing.buckets));
      const stationPerformance = data(await request('GET', '/admin/reports/station-performance?days=30', { cookie: adminSession }));
      assert.ok(stationPerformance.some((row) => row.stationId === lsk.id));
      const exported = await request('GET', '/admin/exports/overview.csv?days=30', { cookie: adminSession });
      assert.match(exported.headers['content-type'], /^text\/csv/);
      assert.match(exported.body, /^stationCode,stationName/);
      await request('GET', '/admin/exports/overview.csv?days=30', { cookie: orgSession, expected: 403 });
      await request('GET', '/admin/exports/unknown.csv', { cookie: adminSession, expected: 404 });

      // Driver and vehicle blacklisting blocks new bookings until cleared.
      const blacklistPath = `/organisations/${fleetA.id}/blacklist`;
      const block = (payload) => request('POST', blacklistPath, { cookie: adminSession, payload, expected: 201 });
      await request('POST', blacklistPath, { cookie: orgSession, expected: 403,
        payload: { scope: 'driver', reference: 'Example Driver', active: true, reason: 'Organisation cannot blacklist' } });
      const driverBlock = data(await block({ scope: 'driver', reference: 'Example Driver', active: true,
        reason: 'Synthetic driver block' }));
      assert.equal(driverBlock.effective, true);
      assert.equal(responseCode(await request('POST', '/tickets/preview',
        { cookie: orgSession, payload: booking, expected: 409 })), 'DRIVER_BLACKLISTED');
      assert.equal(responseCode(await request('POST', '/tickets', { cookie: orgSession, expected: 409,
        headers: { 'idempotency-key': 'test-blacklist-driver' },
        payload: { ...booking, ...driverRefs, rateId: updatedRate.id } })), 'DRIVER_BLACKLISTED');
      await block({ scope: 'driver', reference: 'Example Driver', active: false, reason: 'Synthetic driver cleared' });
      await block({ scope: 'vehicle', reference: 'ABC 123', active: true, reason: 'Synthetic vehicle block' });
      assert.equal(responseCode(await request('POST', '/tickets/preview',
        { cookie: orgSession, payload: booking, expected: 409 })), 'VEHICLE_BLACKLISTED');
      await block({ scope: 'vehicle', reference: 'ABC 123', active: false, reason: 'Synthetic vehicle cleared' });
      await request('POST', '/tickets/preview', { cookie: orgSession, payload: booking });
      const entries = data(await request('GET', blacklistPath, { cookie: orgSession }));
      assert.ok(entries.some((row) => row.scope === 'vehicle' && row.effective === false));

      // Statement import matches pending synthetic payments but never releases credit.
      const statementPayment = data(await request('POST', '/payments', { cookie: orgSession,
        headers: { 'idempotency-key': 'test-statement-payment-0001' },
        payload: { reference: 'SYN-STMT-TEST-0001', amountCents: 5000 }, expected: 201 }));
      const statementPath = '/payments/statement';
      const statementBody = { orgId: fleetA.id, importKey: 'test-statement-import-0001', lines: [
        { reference: 'SYN-STMT-TEST-0001', amountCents: 5000, paidAt: new Date().toISOString() },
        { reference: 'SYN-STMT-TEST-0002', amountCents: 7000, paidAt: new Date().toISOString() },
      ] };
      const imported = data(await request('POST', statementPath, { cookie: adminSession, payload: statementBody, expected: 201 }));
      assert.equal(imported.imported, 2);
      assert.equal(imported.matched, 1);
      assert.equal(imported.unmatched, 1);
      assert.equal(imported.lines.find((row) => row.reference === 'SYN-STMT-TEST-0001').paymentId, statementPayment.id);
      const replay = data(await request('POST', statementPath, { cookie: adminSession, payload: statementBody }));
      assert.equal(replay.imported, 2);
      await request('POST', statementPath, { cookie: adminSession, expected: 409, payload: { ...statementBody,
        lines: [{ reference: 'SYN-STMT-TEST-0001', amountCents: 9000, paidAt: statementBody.lines[0].paidAt }] } });
      const statementLines = data(await request('GET', `${statementPath}?orgId=${fleetA.id}&status=unmatched`,
        { cookie: orgSession }));
      assert.deepEqual(statementLines.map((row) => row.reference), ['SYN-STMT-TEST-0002']);
      await request('GET', statementPath, { cookie: managerSession, expected: 403 });
      await request('POST', statementPath, { cookie: orgSession, expected: 403, payload: statementBody });

       // The outbox worker claims delivery jobs and operators can inspect attempts.
       const claimed = [];
       let collectionEmails = 0;
      for (;;) {
        const batch = await transaction(db, async (client) => (await client.query(
          'SELECT * FROM moil.claim_notification_jobs(100)')).rows);
        if (!batch.length) break;
        claimed.push(...batch);
        await transaction(db, async (client) => {
           for (const row of batch) {
             const documents = await client.query('SELECT * FROM moil.collection_email_document_details($1)', [row.delivery_id]);
             if (row.event === 'station.collection_posted' && row.channel === 'email' && row.recipient) {
               collectionEmails++;
               assert.equal(documents.rowCount, 1);
               assert.equal(documents.rows[0].certificateNo, result.certificateNo);
               assert.equal(documents.rows[0].invoiceNo, result.invoiceNo);
               assert.equal(documents.rows[0].grossCents, '32500');
               assert.equal(documents.rows[0].collectionId, result.id);
               assert.ok(Buffer.isBuffer(documents.rows[0].sealed) && documents.rows[0].sealed.length > 0);
             } else {
               assert.equal(documents.rowCount, 0);
             }
             await client.query('SELECT moil.finish_notification_job($1, $2, $3, $4)',
               [row.delivery_id, 'skipped', 'integration_test', null]);
          }
        });
      }

       assert.ok(claimed.length > 0, 'expected queued notification deliveries');
       assert.ok(collectionEmails > 0, 'expected collection emails with access to their documents');
       const sentCollectionEmail = claimed.find((row) => row.event === 'station.collection_posted'
         && row.channel === 'email' && row.recipient);
       assert.equal((await db.query('SELECT * FROM moil.collection_email_document_details($1)',
         [sentCollectionEmail.delivery_id])).rowCount, 0);
      assert.ok(claimed.some((row) => row.event === 'payment.verified' && row.recipient), 'non-ticket org notice claimed');
      assert.ok(claimed.some((row) => row.event === 'station.reconciliation_variance' && row.recipient), 'non-ticket operator notice claimed');



      const deliveries = data(await request('GET', '/admin/notification-deliveries', { cookie: adminSession }));
      assert.ok(deliveries.some((row) => row.id === Number(claimed.at(-1).delivery_id)));
      await request('GET', '/admin/notification-deliveries', { cookie: orgSession, expected: 403 });
    }
  });

  await transaction(db, async (client) => {
    await client.query(`SELECT set_config('moil.actor_role', 'station_manager', true),
      set_config('moil.actor_id', $1, true)`, [manager.id]);
    const { rows } = await client.query('SELECT id FROM moil.tanks');
    assert.equal(rows.length, 3);
    assert.ok(rows.some((r) => r.id === t1.id) && rows.some((r) => r.id === t2.id));
    assert.ok(!rows.some((r) => r.id === t3.id));
  });
  await transaction(db, async (client) => {
    await client.query(`SELECT set_config('moil.actor_role', 'org_admin', true),
      set_config('moil.actor_org', $1, true)`, [fleetA.id]);
    const { rows } = await client.query('SELECT id FROM moil.organisations');
    assert.deepEqual(rows.map((r) => r.id), [fleetA.id]);
  });
  await transaction(db, async (client) => {
    await client.query(`SELECT set_config('moil.actor_role', 'org_admin', true),
      set_config('moil.actor_org', $1, true)`, [fleetB.id]);
    assert.equal((await client.query('SELECT id FROM moil.booking_tickets')).rowCount, 0);
  });
  assert.equal((await db.query('SELECT id FROM moil.organisations')).rowCount, 0);
  await assert.rejects(db.query('UPDATE moil.opening_readings SET observed_ml = 1'), { code: '42501' });
  await assert.rejects(db.query('DELETE FROM moil.audit_log'), { code: '42501' });

  const prototype = await createApp({ db, origin, authKey });
  try {
    const send = (method, path, options) => request(method, path, { ...options, target: prototype });
    const setLimit = data(await send('POST', `/credit/${fleetB.id}/limit`, { cookie: adminSession, expected: 201,
      payload: { moneyCents: 1000, volumeMl: 10_000, reason: 'Prototype direct approval' } }));
    assert.equal(setLimit.status, 'approved');
    const ledger = `/organisations/${fleetB.id}/payments`;
    const payload = { amountCents: 2000, reference: 'syn-admin-record-1' };
    const headers = { 'idempotency-key': 'manual-payment-replay-1' };
    await send('GET', '/payments', { cookie: secondSession, expected: 404 });
    await send('POST', ledger, { cookie: secondSession, headers, payload, expected: 403 });
    await send('GET', ledger, { cookie: orgSession, expected: 404 });
    const manual = data(await send('POST', ledger, { cookie: adminSession, headers, payload, expected: 201 }));
    assert.equal(manual.amountCents, 2000);
    assert.equal(manual.currency, 'USD');
    assert.deepEqual(data(await send('POST', ledger, { cookie: adminSession, headers, payload })), manual);
    await send('POST', ledger, { cookie: adminSession, headers, payload: { ...payload, amountCents: 3 }, expected: 409 });
    await send('POST', ledger, { cookie: adminSession, headers: { 'idempotency-key': 'manual-payment-duplicate' },
      payload, expected: 409 });
    assert.deepEqual(data(await send('GET', ledger, { cookie: secondSession })), [manual]);
    const position = data(await send('GET', '/credit/me', { cookie: secondSession }));
    assert.equal(position.prepaidCents, 2000);
    assert.equal(position.availableCents, 3000);
    assert.equal(position.availableMl, 10000);
    const overview = data(await send('GET', '/admin/overview', { cookie: adminSession }));
    assert.equal(overview.organisations.find((o) => o.id === fleetB.id).availableCents, '3000');
    const notices = data(await send('GET', '/admin/notification-intents', { cookie: adminSession }));
    assert.ok(notices.some((n) => n.entityId === manual.id && n.channel === 'email'));
    assert.ok(!notices.some((n) => n.entityId === manual.id && n.channel === 'whatsapp'));
  } finally { await prototype.close(); }

  const resetPath = `/users/${booker.id}/password-reset`;
  const priorSession = await login(booker.identifier, null);
  await request('POST', resetPath, { cookie: secondSession, expected: 404 });
  await request('POST', resetPath, { cookie: priorSession, expected: 403 });
  const expiredReset = data(await request('POST', resetPath, { cookie: orgSession }));
  const reset = data(await request('POST', resetPath, { cookie: orgSession }));
  const replacement = 'New test password only 123!';
  const complete = (token, expected) => request('POST', '/auth/password-reset/complete', {
    payload: { token, password: replacement }, expected,
  });
  await complete(expiredReset.resetToken, 410);
  await complete(reset.resetToken, 204);
  await complete(reset.resetToken, 410);
  await request('GET', '/auth/me', { cookie: priorSession, expected: 401 });
  await request('POST', '/auth/login', { payload: { identifier: booker.identifier, password }, expected: 401 });
  await request('POST', '/auth/login', { payload: { identifier: booker.identifier, password: replacement } });
  const managerReset = data(await request('POST', `/users/${manager.id}/password-reset`, { cookie: adminSession }));
  await complete(managerReset.resetToken, 401);

  const reassign = `/users/${manager.id}/station`;
  await request('PATCH', reassign, { cookie: orgSession, payload: { stationId: ndl.id }, expected: 403 });
  await request('PATCH', reassign, { cookie: adminSession, payload: { stationId: ndl.id } });
  await request('GET', '/stations', { cookie: managerSession, expected: 401 });
  assert.deepEqual((await owner.query('SELECT station_id FROM moil.station_assignments WHERE user_id = $1', [manager.id]))
    .rows, [{ station_id: ndl.id }]);

  const hardBlockTicket = data(await request('POST', '/tickets', {
    cookie: orgSession, payload: { ...payload, volumeMl: 10000 }, headers: { 'idempotency-key': 'test-ticket-hard-block' }, expected: 201,
  }));
  const holdPath = `/organisations/${fleetA.id}/hold`;
  const hard = { active: true, hardBlock: true, reason: 'Security hold test' };
  await request('POST', holdPath, { cookie: adminSession, payload: hard, expected: 403 });
  await request('POST', holdPath, { cookie: superSession, payload: hard });
  assert.equal(data(await request('GET', `/tickets/${hardBlockTicket.id}`, { cookie: orgSession })).status, 'cancelled');
  assert.equal(data(await request('GET', '/credit/me', { cookie: orgSession })).reservedCents, 0);
  const release = { active: false, reason: 'Release security hold test' };
  await request('POST', holdPath, { cookie: adminSession, payload: release, expected: 403 });
  await request('POST', holdPath, { cookie: superSession, payload: release });
  assert.equal(data(await request('GET', `/tickets/${hardBlockTicket.id}`, { cookie: orgSession })).status, 'cancelled');

  const attempt = { payload: { identifier: 'missing@example.test', password: 'not valid' }, remoteAddress: '192.0.2.12' };
  for (let i = 0; i < 8; i++) await request('POST', '/auth/login', { ...attempt, expected: 401 });
  const limited = await request('POST', '/auth/login', { ...attempt, expected: 429 });
  assert.ok(Number(limited.headers['retry-after']) > 0);
  assert.equal(await verifyAudit(owner), null);
  await owner.query(`UPDATE moil.audit_log SET payload = payload || '{"actorRole": "changed"}'::jsonb WHERE id = 1`);
  assert.equal(await verifyAudit(owner), '1');
});
