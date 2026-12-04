import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { canonicalName, canonicalVehicle, collectionWindowOpen, macCode, macIdentity } from '../dist/collection-fields.js';

test('canonical gate fields do not accept substitutions or confusables', () => {
  assert.equal(canonicalVehicle(' abc  123 '), 'ABC 123');
  assert.notEqual(canonicalVehicle('ABC-123'), canonicalVehicle('ABC 123'));
  assert.equal(canonicalVehicle('\u017fBC 123'), null);
  assert.equal(canonicalVehicle('ABC\t123'), null);
  assert.equal(canonicalName(' Rene\u0301e  Driver ', 120), 'Renée Driver');
  assert.notEqual(canonicalName('RENÉE DRIVER', 120), canonicalName('Renée Driver', 120));
  assert.equal(canonicalName('Example\u200b Company', 160), null);
});

test('station window uses its own early/late grace, without extending an expired ticket', () => {
  const start = new Date('2026-08-01T08:00:00+02:00');
  const end = new Date('2026-08-01T09:00:00+02:00');
  const expires = new Date('2026-08-01T13:00:00+02:00');
  const at = (time, stop = expires) =>
    collectionWindowOpen(new Date(`2026-08-01T${time}+02:00`), start, end, stop);
  assert.equal(at('07:29:59.999'), false);
  assert.equal(at('07:30:00.000'), true);
  assert.equal(at('10:59:59.999'), true);
  assert.equal(at('11:00:00.000'), false);
  assert.equal(at('09:30:00.000', new Date('2026-08-01T09:30:00+02:00')), false);
});

test('MACs bind all gate fields and keep the booking OTP wire format compatible', () => {
  const key = Buffer.alloc(32, 42);
  const ticket = 'e1b92a43-451a-472d-9c11-cc258684c75a';
  const fields = {
    vehicleRef: 'ABC 123', driverName: 'Example Driver', driverIdRef: 'SYN-ID-001',
    driverLicenceRef: 'SYN-LIC-001', companyName: 'Example Company',
  };
  const identity = macIdentity(key, ticket, fields);
  for (const field of Object.keys(fields)) {
    assert.notEqual(macIdentity(key, ticket, { ...fields, [field]: 'other' }), identity);
  }
  assert.notEqual(macIdentity(key, 'other-ticket', fields), identity);
  assert.equal(macCode(key, ticket, 1, '000000'),
    createHmac('sha256', key).update(`collection-otp/v1:${ticket}:1:000000`).digest('hex'));
  assert.notEqual(macCode(key, ticket, 1, '000000'), macCode(key, ticket, 2, '000000'));
});
