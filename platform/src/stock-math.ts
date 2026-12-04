export const maxTankVolumeMl = 10_000_000_000;
export const stockTolerancePct = 0.5;
export const stockDenominatorFloorMl = 1000;

// pg returns bigint and SUM(bigint) as strings. Do not round a stock or
// monetary amount when converting it to a JSON integer.
export function stockInteger(value: string | bigint) {
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new RangeError('Station stock total is out of range.');
  return number;
}

export function reconcileTank(openingMl: number, receiptsMl: number, dispensedMl: number, observedMl: number | null) {
  const available = BigInt(openingMl) + BigInt(receiptsMl);
  const expected = available - BigInt(dispensedMl);
  const expectedMl = stockInteger(expected);
  if (observedMl === null) {
    return { expectedMl, observedMl, varianceMl: null, variancePct: null, outsideTolerance: null };
  }
  const variance = BigInt(observedMl) - expected;
  const absolute = variance < 0n ? -variance : variance;
  const floor = BigInt(stockDenominatorFloorMl);
  const denominator = available < floor ? floor : available;
  return {
    expectedMl, observedMl, varianceMl: stockInteger(variance),
    variancePct: Number(absolute) / Number(denominator) * 100,
    // Exact, symmetric, and strictly greater than 0.5%. The displayed
    // percentage is informational; no floating-point rounding sets policy.
    outsideTolerance: absolute * 200n > denominator,
  };
}
