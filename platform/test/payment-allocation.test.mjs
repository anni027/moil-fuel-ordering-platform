import assert from 'node:assert/strict';
import test from 'node:test';
import { planPayment, syntheticPaymentRef } from '../dist/payment-allocation.js';

const bill = (collectionId, grossCents, actualMl, paidCents = 0n) =>
  ({ collectionId, grossCents, actualMl, paidCents });

test('bank and proof references are bounded synthetic ASCII and normalize case and outside spaces', () => {
  assert.equal(syntheticPaymentRef('  sYn-Bank-009 '), 'SYN-BANK-009');
  assert.equal(syntheticPaymentRef('SYN-1'), 'SYN-1');
  assert.equal(syntheticPaymentRef('SYN-' + 'a'.repeat(60)), 'SYN-' + 'A'.repeat(60));
  for (const invalid of ['12345', 'SYN-', 'SYN-pay receipt', 'SYN-PATH/FILE', 'SYN-<pdf>', 'SYN-9\n',
    'ſYN-99', 'SYN-Ã1', 'SYN-0-', 'SYN-' + 'a'.repeat(61)]) {
    assert.equal(syntheticPaymentRef(invalid), null, invalid);
  }
});

test('FIFO consumes only remaining bill balances and keeps an exact outstanding snapshot', () => {
  assert.deepEqual(planPayment(5n, [bill('paid', 21n, 100n, 21n), bill('old', 6n, 100n, 3n),
    bill('middle', 7n, 30n), bill('new', 12n, 20n)]), {
    unappliedCents: 0n, outstandingCents: 17n,
    allocations: [
      { collectionId: 'old', amountCents: 3n, volumeMl: 50n },
      { collectionId: 'middle', amountCents: 2n, volumeMl: 8n },
    ],
  });
});

test('one-cent installments release exactly the original billed volume, including zero-volume offsets', () => {
  for (const [gross, totalMl] of [[3n, 100n], [11n, 5n], [17n, 147n]]) {
    let released = 0n;
    for (let paidCents = 0n; paidCents < gross; paidCents++) {
      const plan = planPayment(1n, [bill('invoice', gross, totalMl, paidCents)]);
      const [offset] = plan.allocations;
      assert.ok(offset.volumeMl >= 0n);
      assert.equal(offset.amountCents, 1n);
      assert.equal(plan.outstandingCents, gross - paidCents - 1n);
      assert.equal(plan.unappliedCents, 0n);
      released += offset.volumeMl;
      assert.equal(released, ((paidCents + 1n) * totalMl) / gross);
    }
    assert.equal(released, totalMl);
  }
});

test('oversized payments expose an unapplied balance and plans reject impossible billed balances', () => {
  const plan = planPayment(7n, [bill('invoice', 4n, 10n, 2n)]);
  assert.equal(plan.unappliedCents, 5n);
  assert.equal(plan.outstandingCents, 0n);
  assert.equal(plan.allocations[0].amountCents, 2n);
  assert.deepEqual(planPayment(7n, []), { allocations: [], unappliedCents: 7n, outstandingCents: 0n });
  assert.throws(() => planPayment(0n, []), RangeError);
  assert.throws(() => planPayment(1n, [bill('broken', 3n, 12n, 4n)]), RangeError);
});
