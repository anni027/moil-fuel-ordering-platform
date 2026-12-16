import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { canonicalName, canonicalVehicle, collectionWindowOpen, macCode, macIdentity, openCode, sealCode } from '../dist/collection-fields.js';

test('canonical gate fields do not accept substitutions or confusables', () => {
  assert.equal(canonicalVehicle(' abc  123 '), 'ABC 123');
  assert.notEqual(canonicalVehicle('ABC-123'), canonicalVehicle('ABC 123'));
  assert.equal(canonicalVehicle('\u017fBC 123'), null);
  assert.equal(canonicalVehicle('ABC\t123'), null);
  assert.equal(canonicalName(' Rene\u0301e  Driver ', 120), 'Renée Driver');
  assert.notEqual(canonicalName('RENÉE DRIVER', 120), canonicalName('Renée Driver', 120));
  assert.equal(canonicalName('Example\u200b Company', 160), null);
});

test('station collection opens from booking time and keeps the late grace, without extending an expired ticket', () => {
  const booked = new Date('2026-08-01T06:00:00+02:00');
  const end = new Date('2026-08-01T09:00:00+02:00');
  const expires = new Date('2026-08-01T13:00:00+02:00');
  const at = (time, stop = expires) =>
    collectionWindowOpen(new Date(`2026-08-01T${time}+02:00`), booked, end, stop);
  assert.equal(at('05:59:59.999'), false);
  assert.equal(at('06:00:00.000'), true);
  assert.equal(at('07:00:00.000'), true);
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

test('sealed booking code round-trips for the same key, ticket and generation', () => {
  const key = Buffer.alloc(32, 42);
  const ticket = 'e1b92a43-451a-472d-9c11-cc258684c75a';
  const sealed = sealCode(key, ticket, 3, '483920');
  assert.ok(Buffer.isBuffer(sealed));
  assert.equal(openCode(key, ticket, 3, sealed), '483920');
});

test('sealed booking code is bound to the ticket, generation and every sealed byte', () => {
  const key = Buffer.alloc(32, 42);
  const ticket = 'e1b92a43-451a-472d-9c11-cc258684c75a';
  const sealed = sealCode(key, ticket, 3, '483920');
  assert.throws(() => openCode(key, 'other-ticket', 3, sealed));
  assert.throws(() => openCode(key, ticket, 4, sealed));
  const badCiphertext = Buffer.from(sealed);
  badCiphertext[badCiphertext.length - 1] ^= 0xff;
  assert.throws(() => openCode(key, ticket, 3, badCiphertext));
  const badTag = Buffer.from(sealed);
  badTag[12] ^= 0xff;
  assert.throws(() => openCode(key, ticket, 3, badTag));
  const badIv = Buffer.from(sealed);
  badIv[0] ^= 0xff;
  assert.throws(() => openCode(key, ticket, 3, badIv));
});

test('sealed booking code rejects a wrong key', () => {
  const sealed = sealCode(Buffer.alloc(32, 42), 'ticket', 1, '123456');
  assert.throws(() => openCode(Buffer.alloc(32, 43), 'ticket', 1, sealed));
});

test('sealed booking code uses a fresh IV so seals differ but open alike', () => {
  const key = Buffer.alloc(32, 42);
  const ticket = 'e1b92a43-451a-472d-9c11-cc258684c75a';
  const first = sealCode(key, ticket, 1, '654321');
  const second = sealCode(key, ticket, 1, '654321');
  assert.ok(!first.subarray(0, 12).equals(second.subarray(0, 12)));
  assert.ok(!first.equals(second));
  assert.equal(openCode(key, ticket, 1, first), '654321');
  assert.equal(openCode(key, ticket, 1, second), '654321');
});

test('sealed booking code rejects short or truncated input', () => {
  const key = Buffer.alloc(32, 42);
  const ticket = 'e1b92a43-451a-472d-9c11-cc258684c75a';
  const sealed = sealCode(key, ticket, 1, '123456');
  for (const short of [Buffer.alloc(0), Buffer.alloc(12), Buffer.alloc(28), sealed.subarray(0, 28)]) {
    assert.throws(() => openCode(key, ticket, 1, short), /Invalid sealed code\./);
  }
});
