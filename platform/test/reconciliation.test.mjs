import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { setActor } from '../dist/access.js';
import { cookie as sessionCookie } from '../dist/auth.js';
import { newToken, tokenHash } from '../dist/credentials.js';
import { checkRuntime, migrate, pool, transaction, verifyAudit } from '../dist/db.js';
import { Problem } from '../dist/http.js';
import { registerReconciliation } from '../dist/reconciliation.js';
import { reconcileTank, stockInteger } from '../dist/stock-math.js';

test('reconciliation uses opening plus receipts, not expected closing, as the denominator', () => {
  assert.deepEqual(reconcileTank(50_000, 50_000, 80_000, 19_500), {
    expectedMl: 20_000, observedMl: 19_500, varianceMl: -500, variancePct: 0.5, outsideTolerance: false,
  });
  assert.equal(reconcileTank(50_000, 50_000, 80_000, 20_500).outsideTolerance, false);
  assert.equal(reconcileTank(50_000, 50_000, 80_000, 19_499).outsideTolerance, true);
  assert.equal(reconcileTank(50_000, 50_000, 80_000, 20_501).outsideTolerance, true);
});

test('volume comparisons use an exact one-litre floor and never round the policy boundary', () => {
  assert.equal(reconcileTank(0, 0, 0, 5).outsideTolerance, false);
  assert.equal(reconcileTank(0, 0, 0, 6).outsideTolerance, true);
  assert.equal(reconcileTank(1_199, 0, 0, 1_205).outsideTolerance, true);
  assert.equal(reconcileTank(1_200, 0, 0, 1_206).outsideTolerance, false);
  assert.deepEqual(reconcileTank(100, 10, 20, null), {
    expectedMl: 90, observedMl: null, varianceMl: null, variancePct: null, outsideTolerance: null,
  });
  assert.equal(stockInteger('9007199254740991'), Number.MAX_SAFE_INTEGER);
  assert.throws(() => stockInteger('9007199254740992'), RangeError);
});

const ownerEnv = 'MOIL_STOCK_TEST_OWNER_URL';
const runtimeEnv = 'MOIL_STOCK_TEST_RUNTIME_URL';
function localUrl(name) {
  const url = new URL(process.env[name]);
  assert.equal(url.protocol, 'postgresql:');
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));
  assert.equal(url.pathname, '/moil_stock_test');
  assert.equal(url.search, '');
  return url;
}

// The production migrations and RLS run unchanged. Seed identities and one
// collection directly to keep this rig independent of the ticket/invite flows.
async function fixture(owner) {
  const [station, otherStation, tank, emptyTank, foreignTank, day, yesterday, otherDay, org, manager, admin, orgUser, ticket, rate, collection]
    = Array.from({ length: 15 }, () => randomUUID());
  const actor = { id: manager, role: 'station_manager', name: 'Station Manager', orgId: null };
  return transaction(owner, async (db) => {
    await db.query(`INSERT INTO moil.organisations (id, legal_name, tpin, sector, province, email, phone)
      VALUES ($1, 'Example Org', '0000000001', 'Example', 'Lusaka', 'ops@example.test', '+260971234567')`, [org]);
    await db.query(`INSERT INTO moil.stations (id, code, name, province) VALUES
      ($1,'LSK','Example Lusaka','Lusaka'), ($2,'NDL','Example Ndola','Copperbelt')`, [station, otherStation]);
    await db.query(`INSERT INTO moil.users (id,identifier,name,role,org_id,status,password_hash,verified_at,mfa_secret,mfa_last_step)
      VALUES ($1,'manager@example.test','Station Manager','station_manager',NULL,'active','test',now(),'test',0),
        ($2,'admin@example.test','Admin','admin',NULL,'active','test',now(),'test',0),
        ($3,'viewer@example.test','Org Viewer','org_viewer',$4,'active','test',now(),NULL,NULL)`, [manager, admin, orgUser, org]);
    await db.query('INSERT INTO moil.station_assignments (user_id, station_id) VALUES ($1,$2)', [manager, station]);
    await db.query(`INSERT INTO moil.tanks (id,station_id,code,product,capacity_ml) VALUES
      ($1,$2,'LSK-D','DIESEL',100000), ($3,$2,'LSK-P','PETROL',100000), ($4,$5,'NDL-D','DIESEL',100000)`,
    [tank, station, emptyTank, foreignTank, otherStation]);
    await db.query(`WITH clock AS (SELECT (statement_timestamp() AT TIME ZONE 'Africa/Lusaka')::date AS today)
      INSERT INTO moil.station_days (id,station_id,business_date,opened_by)
      SELECT $1,$2,today,$3 FROM clock UNION ALL SELECT $4,$2,today-1,$3 FROM clock UNION ALL SELECT $5,$6,today,$3 FROM clock`,
    [day, station, manager, yesterday, otherDay, otherStation]);
    await db.query(`INSERT INTO moil.opening_readings (station_id,station_day_id,tank_id,observed_ml)
      VALUES ($1,$2,$3,80000), ($1,$2,$4,0), ($1,$5,$3,50000), ($6,$7,$8,50000)`,
    [station, day, tank, emptyTank, yesterday, otherStation, otherDay, foreignTank]);
    await db.query(`INSERT INTO moil.booking_rates
      (id,station_id,station_code,station_name,product,unit_price_cents,vat_bp,vat_mode,published_by)
      VALUES ($1,$2,'LSK','Example Lusaka','DIESEL',2000,0,'inclusive',$3)`, [rate, station, admin]);
    await db.query(`INSERT INTO moil.booking_tickets
      (id,org_id,station_id,rate_id,product,volume_ml,net_cents,tax_cents,gross_cents,local_date,window_start,window_end,
        expires_at,vehicle_ref,driver_name,created_by,request_key,request_hash)
      SELECT $1,$2,$3,$4,'DIESEL',20000,40000,0,40000,business_date,now()-interval '1 hour',now()+interval '1 hour',
        now()+interval '2 hours','DEMO TRUCK','Test Driver',$5,'test','test' FROM moil.station_days WHERE id = $6`,
    [ticket, org, station, rate, orgUser, day]);
    await db.query(`INSERT INTO moil.booking_codes (org_id,ticket_id,generation,mac,code_fingerprint,issued_by,request_key)
      VALUES ($1,$2,1,repeat('0',64),repeat('1',64),$3,'test')`, [org, ticket, orgUser]);
    await db.query(`INSERT INTO moil.booking_gate_checks (ticket_id,station_id,station_day_id,business_date,checked_by)
      SELECT $1,$2,id,business_date,$3 FROM moil.station_days WHERE id = $4`, [ticket, station, manager, day]);
    await db.query(`INSERT INTO moil.booking_otp_verifications (ticket_id,generation,station_day_id,verified_by)
      VALUES ($1,1,$2,$3)`, [ticket, day, manager]);
    await db.query(`INSERT INTO moil.fuel_collections
      (id,ticket_id,org_id,station_id,station_day_id,tank_id,generation,posted_by,posted_at,opening_meter_ml,closing_meter_ml,
        booked_ml,actual_ml,gross_cents,net_cents,tax_cents,declaration,photo_bytes,photo_width,photo_height,photo_sha256,
        signature_sha256,certificate_no,invoice_no,certificate_snapshot,invoice_snapshot,certificate_sha256,invoice_sha256,
        request_key,request_hash)
      VALUES ($1,$2,$3,$4,$5,$6,1,$7,now(),0,20000,20000,20000,40000,40000,0,true,128,10,10,repeat('1',64),repeat('0',64),
        'STG-CERT-' || upper(replace($1::text,'-','')), 'STG-INV-' || upper(replace($1::text,'-','')), '{}', '{}',
        encode(sha256(convert_to('{}','UTF8')),'hex'), encode(sha256(convert_to('{}','UTF8')),'hex'),
        'stock-fixture-key',repeat('2',64))`, [collection, ticket, org, station, day, tank, manager]);
    await db.query(`INSERT INTO moil.fuel_collection_evidence (collection_id,sealed_evidence)
      VALUES ($1,decode(repeat('00',35),'hex'))`, [collection]);

    async function session(user, age = '0 minutes') {
      const token = newToken();
      await db.query(`INSERT INTO moil.sessions (token_hash,user_id,authenticated,created_at,expires_at)
        VALUES ($1,$2,true,now()-$3::interval,now()+interval '1 hour')`, [tokenHash(token), user, age]);
      return `${sessionCookie}=${token}`;
    }
    return { station, otherStation, tank, emptyTank, foreignTank, day, yesterday, otherDay, actor,
      manager: await session(manager), admin: await session(admin), staleAdmin: await session(admin, '11 minutes'),
      viewer: await session(orgUser), adminId: admin };
  });
}

test('stock routes, transactional escalation and append-only RLS against disposable PostgreSQL', {
  skip: !process.env[ownerEnv] && !process.env[runtimeEnv], timeout: 45_000,
}, async (t) => {
  const ownerUrl = localUrl(ownerEnv);
  const runtimeUrl = localUrl(runtimeEnv);
  assert.equal(ownerUrl.host, runtimeUrl.host);
  assert.notEqual(ownerUrl.username, runtimeUrl.username);
  const owner = pool(ownerUrl.href);
  const db = pool(runtimeUrl.href);
  assert.equal((await owner.query(`SELECT to_regnamespace('moil') AS schema`)).rows[0].schema, null);
  const app = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false } } });
  t.after(async () => {
    await app.close();
    await db.end();
    await owner.query('DROP SCHEMA IF EXISTS moil CASCADE');
    await owner.end();
  });
  await migrate(owner);
  await checkRuntime(db);
  assert.notEqual(ownerUrl.username, runtimeUrl.username);
  const f = await fixture(owner);
  await app.register(cookie);
  app.setErrorHandler((err, req, reply) => reply.code(err instanceof Problem ? err.status : err.validation ? 422 : 500)
    .send({ code: err.code, message: err.message }));
  registerReconciliation(app, { db, authKey: randomBytes(32) });
  const close = `/station/day/${f.day}/close`;
  const report = `/station/day/${f.day}/reconciliation`;
  const reportAt = (day, station = f.station) => `/station/day/${day}/reconciliation?stationId=${station}`;
  const receipt = { stationId: f.station, tankId: f.tank, volumeMl: 10_000, reference: 'STG-RECEIPT-1' };
  async function request(method, url, status, payload, { session = f.manager, key } = {}) {
    const result = await app.inject({ method, url, payload, headers: { cookie: session, ...(key ? { 'idempotency-key': key } : {}) } });
    assert.ok(Array.isArray(status) ? status.includes(result.statusCode) : result.statusCode === status,
      `${method} ${url}: ${result.statusCode}: ${result.body}`);
    return { status: result.statusCode, ...result.json() };
  }
  const deliver = (status, body = receipt, key = 'valid-receipt-key-1', opts = {}) =>
    request('POST', '/station/receipts', status, body, { ...opts, key });

  assert.equal((await deliver(422, receipt, '')).code, 'IDEMPOTENCY_KEY_REQUIRED');
  assert.equal((await deliver(403, receipt, 'valid-receipt-key-1', { session: f.viewer })).code, 'FORBIDDEN');
  assert.equal((await deliver(404, { ...receipt, tankId: f.foreignTank })).code, 'NOT_FOUND');
  assert.equal((await deliver(404, { ...receipt, stationId: f.otherStation })).code, 'NOT_FOUND');
  const created = (await deliver(201)).data;
  assert.deepEqual((await deliver(200)).data, created);
  assert.equal((await deliver(409, { ...receipt, volumeMl: 11_000 })).code, 'IDEMPOTENCY_CONFLICT');

  const open = (await request('GET', reportAt(f.day), 200)).data;
  assert.equal(open.status, 'open');
  const openTank = open.tanks.find((r) => r.tankId === f.tank);
  assert.deepEqual([openTank.openingMl, openTank.receiptsMl, openTank.dispensedMl, openTank.grossCents, openTank.expectedMl],
    [80_000, 10_000, 20_000, 40_000, 70_000]);
  assert.equal((await request('GET', reportAt(f.yesterday), 200)).data.status, 'unreconciled');
  await request('GET', reportAt(f.otherDay, f.otherStation), 404);
  await request('GET', reportAt(f.day, f.otherStation), 404, undefined, { session: f.admin });

  const inflight = await Promise.all([
    deliver([201, 422], { ...receipt, volumeMl: 20_000 }, 'valid-receipt-key-2'),
    deliver([201, 422], { ...receipt, volumeMl: 20_000 }, 'valid-receipt-key-3'),
  ]);
  assert.deepEqual(inflight.map((r) => r.status).sort(), [201, 422]);
  assert.equal(inflight.find((r) => r.status === 422).code, 'TANK_CAPACITY_EXCEEDED');

  const readings = [{ tankId: f.tank, observedMl: 90_551 }, { tankId: f.emptyTank, observedMl: 5 }];
  const closing = { stationId: f.station, readings };
  assert.equal((await request('POST', `/station/day/${f.yesterday}/close`, 409, closing)).code, 'STATION_DATE_CHANGED');
  assert.equal((await request('POST', close, 422, { ...closing, readings: [readings[0]] })).code, 'TANK_READING_MISSING');
  assert.equal((await request('POST', close, 422, { ...closing, readings: [readings[0], readings[0]] })).code, 'DUPLICATE_TANK_READING');
  assert.equal((await request('POST', close, 422, { ...closing, readings: [readings[0], { ...readings[1], observedMl: 100001 }] })).code,
    'TANK_CAPACITY_EXCEEDED');
  assert.equal((await request('POST', close, 422, { ...closing, note: '  ' })).code, 'VARIANCE_NOTE_REQUIRED');
  const note = 'Synthetic discrepancy for review';
  const closed = (await request('POST', close, 201, { ...closing, note })).data;
  assert.equal(closed.status, 'variance');
  assert.equal(closed.tanks.find((r) => r.tankId === f.tank).varianceMl, 551);
  assert.equal(closed.tanks.find((r) => r.tankId === f.emptyTank).outsideTolerance, false);
  assert.deepEqual((await request('POST', close, 200, { ...closing, note, readings: [...readings].reverse() })).data, closed);
  assert.equal((await request('POST', close, 409, { ...closing, note: 'different' })).code, 'DAY_ALREADY_CLOSED');
  assert.equal((await deliver(409, receipt, 'valid-receipt-key-4')).code, 'DAY_ALREADY_CLOSED');
  assert.deepEqual((await deliver(200)).data, created);

  const balanced = (await request('POST', `/station/day/${f.otherDay}/close`, 201,
    { stationId: f.otherStation, readings: [{ tankId: f.foreignTank, observedMl: 50_250 }] }, { session: f.admin })).data;
  assert.equal(balanced.status, 'balanced');
  const resolution = { stationId: f.station, note: 'Reviewed staging case' };
  assert.equal((await request('POST', `${report}/resolve`, 403, resolution)).code, 'FORBIDDEN');
  assert.equal((await request('POST', `${report}/resolve`, 403, resolution, { session: f.staleAdmin })).code, 'FRESH_LOGIN_REQUIRED');
  assert.equal((await request('POST', `${report}/resolve`, 422, { ...resolution, note: '  ' }, { session: f.admin })).code,
    'RESOLUTION_NOTE_REQUIRED');
  const resolved = (await request('POST', `${report}/resolve`, 201, resolution, { session: f.admin })).data;
  assert.equal(resolved.status, 'resolved');
  assert.equal(resolved.resolution.resolvedBy, f.adminId);
  assert.deepEqual(resolved.closure, closed.closure);
  assert.deepEqual(resolved.tanks, closed.tanks);
  assert.deepEqual((await request('POST', `${report}/resolve`, 200, resolution, { session: f.admin })).data, resolved);
  assert.equal((await request('POST', `${report}/resolve`, 409, { ...resolution, note: 'changed' }, { session: f.admin })).code,
    'RECONCILIATION_ALREADY_RESOLVED');
  assert.deepEqual((await request('GET', reportAt(f.day), 200)).data, resolved);

  const { rows: alerts } = await owner.query(`SELECT payload -> 'detail' AS detail, payload ->> 'entityId' AS "dayId"
    FROM moil.audit_log WHERE payload ->> 'action' = 'station.reconciliation_variance'`);
  assert.deepEqual(alerts, [{ detail: { stationId: f.station }, dayId: f.day }]);
  assert.equal(await verifyAudit(owner), null);
  await transaction(db, async (client) => {
    await setActor(client, f.actor);
    assert.equal((await client.query('SELECT station_day_id FROM moil.station_day_closures ORDER BY station_day_id')).rowCount, 1);
  });
  await assert.rejects(transaction(db, async (client) => {
    await setActor(client, f.actor);
    await client.query('UPDATE moil.station_stock_receipts SET volume_ml = 1 WHERE id = $1', [created.id]);
  }), { code: '42501' });
});
