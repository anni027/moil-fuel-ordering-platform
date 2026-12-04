export const products = ['DIESEL', 'PETROL'] as const;
export type Product = (typeof products)[number];
export const vatModes = ['inclusive', 'exclusive'] as const;
export type VatMode = (typeof vatModes)[number];

function roundHalfUp(numerator: bigint, denominator: bigint) {
  return (numerator + denominator / 2n) / denominator;
}

// Inputs are bounded nonnegative integers. Price amounts are in USD cents.
export function priceBooking(volumeMl: number, unitPriceCents: number, vatBp: number, vatMode: VatMode) {
  const quantityTimesPrice = BigInt(volumeMl) * BigInt(unitPriceCents);
  const base = roundHalfUp(quantityTimesPrice, 1000n);
  const bp = BigInt(vatBp);
  if (vatMode === 'inclusive') {
    const net = roundHalfUp(base * 10000n, 10000n + bp);
    return { netCents: Number(net), taxCents: Number(base - net), grossCents: Number(base) };
  }
  const tax = roundHalfUp(base * bp, 10000n);
  return { netCents: Number(base), taxCents: Number(tax), grossCents: Number(base + tax) };
}
