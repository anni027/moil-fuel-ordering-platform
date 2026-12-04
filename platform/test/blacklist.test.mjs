import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeBlacklistReference } from '../dist/blacklist.js';
import { assertStationManagerRate, rateBand, withinRateBand } from '../dist/rate-policy.js';

test('blacklist references ignore spacing, punctuation and case', () => {
  assert.equal(normalizeBlacklistReference('John  Doe'), 'JOHNDOE');
  assert.equal(normalizeBlacklistReference(' ab-1234 '), 'AB1234');
  assert.equal(normalizeBlacklistReference('GR 1234 / ZM'), 'GR1234ZM');
  assert.equal(normalizeBlacklistReference('Jöhn'), 'JHN');
});

test('blacklist references must be non-empty and at most 120 canonical characters', () => {
  assert.equal(normalizeBlacklistReference(''), null);
  assert.equal(normalizeBlacklistReference('   ---   '), null);
  assert.equal(normalizeBlacklistReference('a'.repeat(120)), 'A'.repeat(120));
  assert.equal(normalizeBlacklistReference('a'.repeat(121)), null);
});

test('the station-manager band is ten percent of the approved rate', () => {
  assert.deepEqual(rateBand(10_000), { minCents: 9_000, maxCents: 11_000 });
  assert.deepEqual(rateBand(10_001), { minCents: 9_001, maxCents: 11_001 });
  assert.deepEqual(rateBand(1), { minCents: 1, maxCents: 1 });
});

test('band membership includes both boundaries', () => {
  assert.equal(withinRateBand(9_000, 10_000), true);
  assert.equal(withinRateBand(11_000, 10_000), true);
  assert.equal(withinRateBand(8_999, 10_000), false);
  assert.equal(withinRateBand(11_001, 10_000), false);
});

test('a manager may move the pump price but not the VAT terms', () => {
  const reference = { unitPriceCents: 28_000, vatBp: 1600, vatMode: 'inclusive' };
  assert.doesNotThrow(() => assertStationManagerRate({
    unitPriceCents: 30_000, vatBp: 1600, vatMode: 'inclusive', reference,
  }));
  assert.throws(() => assertStationManagerRate({
    unitPriceCents: 30_000, vatBp: 0, vatMode: 'exclusive', reference,
  }), (error) => error.code === 'RATE_TERMS_IMMUTABLE');
});

test('an out-of-band manager price is rejected with the allowed range', () => {
  const reference = { unitPriceCents: 28_000, vatBp: 1600, vatMode: 'inclusive' };
  assert.throws(() => assertStationManagerRate({
    unitPriceCents: 31_000, vatBp: 1600, vatMode: 'inclusive', reference,
  }), (error) => error.code === 'RATE_OUTSIDE_BAND'
    && error.meta.minCents === 25_200 && error.meta.maxCents === 30_800);
});
