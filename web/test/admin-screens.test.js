import assert from 'node:assert/strict';
import test from 'node:test';
import { parseStatementCsv, toCents } from '../src/staging/payment-values.js';

test('statement CSV accepts a header, blank lines and valid rows', () => {
  const { lines, errors } = parseStatementCsv(
    'reference,amount,paidAt\n\nSYN-ACME-001,125000,2026-01-02T09:00:00Z\nSYN-ACME-002,5000,2026-01-03\n');
  assert.deepEqual(errors, []);
  assert.equal(lines.length, 2);
  assert.deepEqual(lines[0], { reference: 'SYN-ACME-001', amountCents: 125_000, paidAt: '2026-01-02T09:00:00Z' });
});

test('statement CSV rejects malformed rows', () => {
  assert.equal(parseStatementCsv('SYN-ACME-001,100\n').errors.length, 1);
  assert.equal(parseStatementCsv('acme-001,100,2026-01-02\n').errors.length, 1);
  assert.equal(parseStatementCsv('SYN-ACME-001,10.50,2026-01-02\n').errors.length, 1);
  assert.equal(parseStatementCsv('SYN-ACME-001,100,not-a-date\n').errors.length, 1);
  assert.equal(parseStatementCsv('').errors.length, 1);
});

test('statement CSV rejects duplicate references', () => {
  const { lines, errors } = parseStatementCsv(
    'SYN-ACME-001,100,2026-01-02\nSYN-ACME-001,200,2026-01-03\n');
  assert.equal(lines.length, 1);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /appears more than once/);
});

test('USD text converts to exact integer cents', () => {
  assert.equal(toCents('1'), 100);
  assert.equal(toCents('12.34'), 1_234);
  assert.equal(toCents('0.01'), 1);
  assert.equal(toCents(' 29.5 '), 2_950);
  for (const invalid of ['', '-1', '1.234', '1,000', 'abc', '4e2']) {
    assert.equal(toCents(invalid), null, invalid);
  }
});
