import assert from 'node:assert/strict';
import test from 'node:test';
import { estimateGrossCents } from '../src/staging/booking-values.js';

test('inclusive VAT is already in the price, so the estimate is volume times unit price', () => {
  assert.equal(estimateGrossCents('500', { unitPriceCents: 150, vatBp: 0, vatMode: 'inclusive' }), 75_000);
  assert.equal(estimateGrossCents('500', { unitPriceCents: 150, vatBp: 1600, vatMode: 'inclusive' }), 75_000);
});

test('exclusive VAT adds a rounded tax amount on top of the base', () => {
  assert.equal(estimateGrossCents('500', { unitPriceCents: 150, vatBp: 1600, vatMode: 'exclusive' }), 87_000);
});

test('amounts round half up to the nearest cent', () => {
  // 0.01 L at $1.50/L is 1.5 cents before rounding.
  assert.equal(estimateGrossCents('0.01', { unitPriceCents: 150, vatBp: 0, vatMode: 'inclusive' }), 2);
  // Base 4.5 cents rounds to 5, then 10% VAT of 0.5 cents rounds to 1.
  assert.equal(estimateGrossCents('0.03', { unitPriceCents: 150, vatBp: 1000, vatMode: 'exclusive' }), 6);
});

test('vat fields default to zero and inclusive when omitted', () => {
  assert.equal(estimateGrossCents('500', { unitPriceCents: 150 }), 75_000);
});

test('invalid litres or a missing or incomplete rate give no estimate', () => {
  const rate = { unitPriceCents: 150, vatBp: 0, vatMode: 'inclusive' };
  assert.equal(estimateGrossCents('', rate), null);
  assert.equal(estimateGrossCents('abc', rate), null);
  assert.equal(estimateGrossCents('1.234', rate), null);
  assert.equal(estimateGrossCents('500', undefined), null);
  assert.equal(estimateGrossCents('500', null), null);
  assert.equal(estimateGrossCents('500', {}), null);
  assert.equal(estimateGrossCents('500', { vatBp: 0, vatMode: 'inclusive' }), null);
});
