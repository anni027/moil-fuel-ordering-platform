export type OutstandingCollection = { collectionId: string; grossCents: bigint; actualMl: bigint; paidCents: bigint };

export const maxPaymentCents = 10_000_000_000;

export function syntheticPaymentRef(input: string) {
  const trimmed = input.replace(/^ +| +$/g, '');
  if (/[^a-zA-Z0-9-]/.test(trimmed)) return null;
  const reference = trimmed.toUpperCase();
  return /^SYN-[A-Z0-9](?:[A-Z0-9-]{0,58}[A-Z0-9])?$/.test(reference) ? reference : null;
}

// The caller supplies collections in FIFO order. Floor the cumulative volume
// entitlement, not each payment's share, so even a one-cent final payment
// releases exactly the remaining millilitres.
export function planPayment(amountCents: bigint, collections: readonly OutstandingCollection[]) {
  if (amountCents <= 0n) throw new RangeError('Payment amount must be positive.');
  let remaining = amountCents;
  let outstandingCents = 0n;
  const allocations: { collectionId: string; amountCents: bigint; volumeMl: bigint }[] = [];
  for (const { collectionId, grossCents, actualMl, paidCents } of collections) {
    if (grossCents <= 0n || actualMl <= 0n || paidCents < 0n || paidCents > grossCents) {
      throw new RangeError('Invalid collection balance.');
    }
    const balance = grossCents - paidCents;
    const applied = remaining < balance ? remaining : balance;
    outstandingCents += balance - applied;
    if (applied > 0n) {
      const volumeMl = ((paidCents + applied) * actualMl) / grossCents - (paidCents * actualMl) / grossCents;
      allocations.push({ collectionId, amountCents: applied, volumeMl });
      remaining -= applied;
    }
  }
  return { unappliedCents: remaining, outstandingCents, allocations };
}
