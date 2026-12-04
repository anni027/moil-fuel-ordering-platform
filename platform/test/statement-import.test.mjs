import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeStatementLines } from '../dist/statement-import.js';

const line = (overrides = {}) => ({
  reference: 'SYN-ABC123', amountCents: 1_000, paidAt: '2026-01-01T00:00:00.000Z', ...overrides,
});

test('valid statement lines normalize references and dates', () => {
  const [parsed] = normalizeStatementLines([line({ reference: ' syn-abc123 ' })]);
  assert.equal(parsed.reference, 'SYN-ABC123');
  assert.equal(parsed.amountCents, 1_000);
  assert.ok(parsed.paidAt instanceof Date);
});

test('duplicate references are rejected', () => {
  assert.throws(() => normalizeStatementLines([line(), line({ amountCents: 2_000 })]),
    (error) => error.code === 'STATEMENT_REFERENCE_DUPLICATE');
});

test('invalid paid dates are rejected', () => {
  assert.throws(() => normalizeStatementLines([line({ paidAt: 'not-a-date' })]),
    (error) => error.code === 'STATEMENT_DATE_INVALID');
});

test('paid dates more than a day in the future are rejected', () => {
  const future = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString();
  assert.throws(() => normalizeStatementLines([line({ paidAt: future })]),
    (error) => error.code === 'STATEMENT_DATE_INVALID');
});

test('amounts must be positive whole cents within the payment ceiling', () => {
  for (const amountCents of [0, -1, 1.5, 10_000_000_001]) {
    assert.throws(() => normalizeStatementLines([line({ amountCents })]),
      (error) => error.code === 'STATEMENT_AMOUNT_INVALID', `amount ${amountCents}`);
  }
});

test('references must be synthetic SYN- references', () => {
  for (const reference of ['ABC123', 'SYN-', 'SYN-ABC 123', 'bank-ref-1']) {
    assert.throws(() => normalizeStatementLines([line({ reference })]),
      (error) => error.code === 'STATEMENT_REFERENCE_INVALID', `reference ${reference}`);
  }
});

test('a statement import is bounded to 200 lines', () => {
  assert.throws(() => normalizeStatementLines(Array.from({ length: 201 },
    (_, index) => line({ reference: `SYN-REF${index}` }))), (error) => error.code === 'STATEMENT_LINES_INVALID');
  assert.throws(() => normalizeStatementLines([]), (error) => error.code === 'STATEMENT_LINES_INVALID');
});
