import assert from 'node:assert/strict';
import test from 'node:test';
import { priceBooking } from '../dist/booking-money.js';

test('prices in integer USD cents include or add the explicit tax rate', () => {
  assert.deepEqual(priceBooking(10_000, 3200, 1600, 'inclusive'), {
    netCents: 27586, taxCents: 4414, grossCents: 32000,
  });
  assert.deepEqual(priceBooking(10_000, 3200, 1600, 'exclusive'), {
    netCents: 32000, taxCents: 5120, grossCents: 37120,
  });
});

test('half-cent values round up and tiny prices can round to zero', () => {
  assert.equal(priceBooking(10, 150, 0, 'inclusive').grossCents, 2);
  assert.equal(priceBooking(10, 1, 0, 'exclusive').grossCents, 0);
  assert.equal(priceBooking(100_000_000, 100_000, 10_000, 'exclusive').grossCents, 20_000_000_000);
});
