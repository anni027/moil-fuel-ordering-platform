import { toCents } from './report-values.js';

export function toMillilitres(text) {
  const value = String(text ?? '').trim();
  if (!/^\d+(\.\d{1,3})?$/.test(value)) return null;
  const ml = Math.round(Number(value) * 1000);
  return Number.isSafeInteger(ml) && ml <= 100_000_000_000 ? ml : null;
}

const roundHalfUp = (numerator, denominator) => (numerator + denominator / 2n) / denominator;

const positiveIntegerPrice = (value) => {
  if (typeof value === 'number') return Number.isInteger(value) && value > 0 ? value : null;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const price = Number(value.trim());
    return Number.isSafeInteger(price) && price > 0 ? price : null;
  }
  return null;
};

// One shared reference price for every USD/litre pair in the portal: the
// latest published diesel or petrol rate with a usable price.
export function latestReferenceRate(rates) {
  let best = null;
  let bestTime = -Infinity;
  for (const rate of Array.isArray(rates) ? rates : []) {
    if (!['DIESEL', 'PETROL'].includes(rate?.product) || positiveIntegerPrice(rate?.unitPriceCents) === null) continue;
    const time = Date.parse(rate.publishedAt ?? '');
    const comparable = Number.isNaN(time) ? -Infinity : time;
    if (!best || comparable > bestTime) {
      best = rate;
      bestTime = comparable;
    }
  }
  return best;
}

export function referencePriceCents(rates) {
  return positiveIntegerPrice(latestReferenceRate(rates)?.unitPriceCents);
}

export function litresToMoneyText(litresText, unitPriceCents) {
  const volumeMl = toMillilitres(litresText);
  const price = positiveIntegerPrice(unitPriceCents);
  if (volumeMl === null || price === null) return null;
  const cents = roundHalfUp(BigInt(volumeMl) * BigInt(price), 1000n);
  return `${cents / 100n}.${String(cents % 100n).padStart(2, '0')}`;
}

export function moneyToLitresText(moneyText, unitPriceCents) {
  const cents = toCents(moneyText);
  const price = positiveIntegerPrice(unitPriceCents);
  if (cents === null || price === null) return null;
  const volumeMl = roundHalfUp(BigInt(cents) * 1000n, BigInt(price));
  const fraction = String(volumeMl % 1000n).padStart(3, '0').replace(/0+$/, '');
  return fraction ? `${volumeMl / 1000n}.${fraction}` : `${volumeMl / 1000n}`;
}
