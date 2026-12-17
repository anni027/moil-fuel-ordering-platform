import assert from 'node:assert/strict';
import test from 'node:test';
import { latestReferenceRate, litresToMoneyText, moneyToLitresText, referencePriceCents,
  toMillilitres } from '../src/staging/credit-values.js';

test('the latest priced diesel or petrol rate is the shared conversion reference', () => {
  const older = { product: 'DIESEL', unitPriceCents: 150, publishedAt: '2026-01-01T00:00:00Z' };
  const newer = { product: 'PETROL', unitPriceCents: 175, publishedAt: '2026-02-01T00:00:00Z' };
  assert.equal(latestReferenceRate([]), null);
  assert.equal(latestReferenceRate([older, newer]).unitPriceCents, 175);
  assert.equal(latestReferenceRate([older, { ...newer, unitPriceCents: 0 }]).unitPriceCents, 150);
  assert.equal(latestReferenceRate([{ ...older, product: 'KEROSENE' }]), null);
  assert.equal(referencePriceCents([older, newer]), 175);
  assert.equal(referencePriceCents(undefined), null);
});

test('credit volume input converts litres to exact millilitres', () => {
  assert.equal(toMillilitres('0'), 0);
  assert.equal(toMillilitres('1'), 1_000);
  assert.equal(toMillilitres('12.345'), 12_345);
  assert.equal(toMillilitres(' 100000 '), 100_000_000);
  for (const invalid of ['', '-1', '1.2345', '1,000', 'abc', '4e2']) {
    assert.equal(toMillilitres(invalid), null, invalid);
  }
  assert.equal(toMillilitres('100000001'), null);
});

test('litres convert to money with exactly two decimals at the reference price', () => {
  assert.equal(litresToMoneyText('250', 150), '375.00');
  assert.equal(litresToMoneyText('250.5', 150), '375.75');
  assert.equal(litresToMoneyText('10000', 125), '12500.00');
  assert.equal(litresToMoneyText('0', 150), '0.00');
});

test('money converts to litres at the reference price', () => {
  assert.equal(moneyToLitresText('375.00', 150), '250');
  assert.equal(moneyToLitresText('375.75', 150), '250.5');
  assert.equal(moneyToLitresText('12500.00', 125), '10000');
  assert.equal(moneyToLitresText('0.00', 150), '0');
});

test('an exact conversion round-trips back to the starting amount', () => {
  assert.equal(moneyToLitresText(litresToMoneyText('250', 150), 150), '250');
  assert.equal(litresToMoneyText(moneyToLitresText('375.00', 150), 150), '375.00');
});

test('half a cent or half a millilitre rounds up', () => {
  // 0.01 L at $1.50/L is exactly 1.5 cents.
  assert.equal(litresToMoneyText('0.01', 150), '0.02');
  // 0.003 L at $1.50/L is 0.45 cents, below the half-cent threshold.
  assert.equal(litresToMoneyText('0.003', 150), '0.00');
  // $0.01 at $4.00/L is exactly 2.5 ml.
  assert.equal(moneyToLitresText('0.01', 400), '0.003');
  // $0.01 at $1.50/L is 6.66... ml.
  assert.equal(moneyToLitresText('0.01', 150), '0.007');
});

test('invalid litres and money amounts convert to null', () => {
  for (const bad of ['', 'abc', '-1', '1,000', '1.2345', null, undefined]) {
    assert.equal(litresToMoneyText(bad, 150), null, `litres: ${bad}`);
  }
  for (const bad of ['', 'abc', '-5.00', '12.345', '1,000.00', null, undefined]) {
    assert.equal(moneyToLitresText(bad, 150), null, `money: ${bad}`);
  }
});

test('a missing, zero, negative or fractional price converts to null', () => {
  for (const bad of [0, -150, 150.5, Number.NaN, null, undefined, 'abc', '']) {
    assert.equal(litresToMoneyText('250', bad), null, `litres price: ${bad}`);
    assert.equal(moneyToLitresText('375.00', bad), null, `money price: ${bad}`);
  }
});

test('trailing zeros and a trailing dot are trimmed from litres', () => {
  assert.equal(moneyToLitresText('250.50', 100), '250.5');
  assert.equal(moneyToLitresText('250.05', 100), '250.05');
  assert.equal(moneyToLitresText('250.00', 100), '250');
  assert.equal(moneyToLitresText('251.00', 100), '251');
});
