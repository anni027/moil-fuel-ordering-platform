import assert from 'node:assert/strict';
import test from 'node:test';
import { toMillilitres } from '../src/staging/credit-values.js';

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
