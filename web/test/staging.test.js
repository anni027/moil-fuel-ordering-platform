import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError, post, request } from '../src/staging/api.js';
import { bookingCreatePayload, bookingPreviewPayload, millilitres, zambiaTimestamp } from '../src/staging/booking-values.js';
import { MAX_PHOTO_BYTES, collectionPayload, compressPhoto } from '../src/staging/station-values.js';

test('booking values convert litres to exact integer millilitres', () => {
  assert.equal(millilitres('0.01'), 10);
  assert.equal(millilitres('12.34'), 12_340);
  assert.equal(millilitres('100000'), 100_000_000);
  for (const invalid of ['0', '0.001', '4e2', '100000.01', '-5']) {
    assert.throws(() => millilitres(invalid), /Enter 0\.01/);
  }
});

test('collection input is interpreted in Zambia time regardless of user timezone', () => {
  assert.equal(new Date(zambiaTimestamp('2027-07-10T08:31')).toISOString(), '2027-07-10T06:31:00.000Z');
});

test('booking preview omits synthetic references; create includes both with the confirmed rate', () => {
  const draft = {
    driverIdRef: 'SYN-ID-123', driverLicenceRef: 'SYN-LIC-123',
    driverName: 'Test Driver', vehicleRef: 'TEST 1', litres: '12.50',
    start: '2027-07-10T08:31', end: '2027-07-10T09:31',
  };
  const preview = bookingPreviewPayload(draft, { stationId: 'station-id', product: 'DIESEL' });
  assert.deepEqual(preview, {
    stationId: 'station-id', product: 'DIESEL', volumeMl: 12500, driverName: 'Test Driver', vehicleRef: 'TEST 1',
    windowStart: '2027-07-10T08:31:00+02:00', windowEnd: '2027-07-10T09:31:00+02:00',
  });
  assert.deepEqual(bookingCreatePayload(preview, 'confirmed-rate', draft), {
    ...preview, rateId: 'confirmed-rate', driverIdRef: draft.driverIdRef, driverLicenceRef: draft.driverLicenceRef,
  });
});

test('both create references must meet the exact synthetic-only rules', () => {
  const valid = { driverIdRef: 'SYN-A-9', driverLicenceRef: `SYN-${'A'.repeat(32)}` };
  assert.doesNotThrow(() => bookingCreatePayload({}, 'rate', valid));
  for (const field of Object.keys(valid)) {
    for (const value of [undefined, '', '123456', 'SYN-AB', 'SYN-abc', ' SYN-ABC', 'SYN-A_C', `SYN-${'A'.repeat(33)}`]) {
      assert.throws(() => bookingCreatePayload({}, 'rate', { ...valid, [field]: value }), /Enter a synthetic driver/);
    }
  }
});

test('staging writes use same-origin v1 requests, CSRF and idempotency headers', async (t) => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => Response.json({ data: { eligible: true } }));
  const body = { volumeMl: 12500 };
  const key = 'test-booking-attempt-key';
  assert.deepEqual(await post('/tickets', body, key), { data: { eligible: true } });
  const [url, init] = fetchMock.mock.calls[0].arguments;
  assert.equal(url, '/api/v1/tickets');
  assert.deepEqual(init.headers, {
    Accept: 'application/json',
    'X-Requested-With': 'moil',
    'Content-Type': 'application/json',
    'Idempotency-Key': key,
  });
  assert.equal(init.method, 'POST');
  assert.equal(init.body, JSON.stringify(body));
  assert.equal(init.credentials, 'same-origin');
  assert.equal(init.mode, 'same-origin');
  assert.equal(init.redirect, 'error');
  assert.equal(init.cache, 'no-store');
});

test('staging auth distinguishes a revoked session, network failure and logout', async (t) => {
  const answer = [
    new Response(null, { status: 204 }),
    Response.json({ code: 'AUTH_REQUIRED', detail: 'Sign in to continue.' }, { status: 401 }),
    new Response('<html/>', { status: 200 }),
  ];
  t.mock.method(globalThis, 'fetch', async () => {
    if (!answer.length) throw new TypeError('Network error');
    return answer.shift();
  });
  assert.equal(await post('/auth/logout'), null);
  await assert.rejects(request('/auth/me'), { name: 'Error', status: 401, code: 'AUTH_REQUIRED' });
  await assert.rejects(request('/auth/me'), (error) => error instanceof ApiError && error.status === 0);
  await assert.rejects(request('/auth/me'), /Cannot reach the staging API/);
});

test('collection payload sends both photos and the driver signature with no meter readings', () => {
  const fields = new Map([
    ['tankId', 'tank-1'],
    ['declaration', 'on'],
    // Legacy fields must be ignored even if a stale draft renders them.
    ['opening', 'not-a-number'],
    ['closing', '-5'],
  ]);
  const signature = [[[0, 0]], [[1, 1], [2, 2], [3, 3]]];
  const payload = collectionPayload('station-1', 'ticket-1', fields, 'meter-b64', 'driver-b64', signature, 12_500);
  assert.deepEqual(payload, {
    stationId: 'station-1',
    ticketId: 'ticket-1',
    tankId: 'tank-1',
    photoBase64: 'meter-b64',
    driverPhotoBase64: 'driver-b64',
    signature: [[[1, 1], [2, 2], [3, 3]]],
    declaration: true,
  });
  assert.deepEqual(Object.keys(payload).sort(), [
    'declaration', 'driverPhotoBase64', 'photoBase64', 'signature', 'stationId', 'tankId', 'ticketId',
  ]);
});

test('collection payload requires tank, meter photo, driver photo, signature and declaration', () => {
  const validFields = new Map([['tankId', 'tank-1'], ['declaration', 'on']]);
  const validSignature = [[[0, 0], [10, 10]]];
  const call = (overrides = {}) => collectionPayload(
    'station-1', 'ticket-1', overrides.fields ?? validFields,
    overrides.meterPhoto === undefined ? 'meter-b64' : overrides.meterPhoto,
    overrides.driverPhoto === undefined ? 'driver-b64' : overrides.driverPhoto,
    overrides.signature ?? validSignature,
  );
  assert.throws(() => call({ fields: new Map([['declaration', 'on']]) }), /Choose the tank/);
  assert.throws(() => call({ meterPhoto: null }), /meter photo/i);
  assert.throws(() => call({ meterPhoto: '' }), /meter photo/i);
  assert.throws(() => call({ driverPhoto: null }), /driver photo/i);
  assert.throws(() => call({ driverPhoto: '' }), /driver photo/i);
  assert.throws(() => call({ signature: [] }), /driver signature/i);
  assert.throws(() => call({ signature: [[[0, 0]]] }), /driver signature/i);
  assert.throws(() => call({ fields: new Map([['tankId', 'tank-1']]) }), /declaration/i);
  assert.doesNotThrow(() => call());
});

test('photo compression rejects unsupported or oversized files before decoding', async () => {
  assert.equal(MAX_PHOTO_BYTES, 192 * 1024);
  await assert.rejects(compressPhoto({ type: 'image/gif', size: 1024 }), /JPEG, PNG or WebP/);
  await assert.rejects(compressPhoto({ type: 'image/jpeg', size: 15 * 1024 * 1024 + 1 }), /no larger than 15 MB/);
});
