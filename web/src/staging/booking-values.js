const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const volume = new Intl.NumberFormat('en-ZM', { maximumFractionDigits: 3 });

export const money = (cents) => dollars.format(cents / 100);
export const litres = (ml) => `${volume.format(ml / 1000)} L`;
export const fuel = (product) => ({ DIESEL: 'Diesel', PETROL: 'Petrol' }[product] ?? product);
export const newKey = () => crypto.randomUUID();

export function millilitres(value) {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(value);
  const ml = match && Number(match[1]) * 1000 + Number((match[2] ?? '').padEnd(3, '0'));
  if (!ml || ml > 100_000_000) throw new Error('Enter 0.01–100,000 litres, with no more than two decimal places.');
  return ml;
}

// Lusaka is UTC+02:00 year-round. Don't interpret datetime-local in the browser's timezone.
export const zambiaTimestamp = (value) => `${value}:00+02:00`;

// Matches platform/src/collection-fields.ts. Escape the literal hyphen for HTML's pattern syntax.
export const syntheticRefPattern = String.raw`SYN-[A-Z0-9\-]{3,32}`;
const syntheticRef = new RegExp(`^${syntheticRefPattern}$`, 'u');

export function bookingPreviewPayload(draft, rate) {
  return {
    stationId: rate.stationId,
    product: rate.product,
    volumeMl: millilitres(draft.litres),
    windowStart: zambiaTimestamp(draft.start),
    windowEnd: zambiaTimestamp(draft.end),
    vehicleRef: draft.vehicleRef.trim(),
    driverName: draft.driverName.trim(),
  };
}

export function bookingCreatePayload(previewPayload, rateId, { driverIdRef, driverLicenceRef }) {
  for (const [label, value] of [['ID', driverIdRef], ['licence', driverLicenceRef]]) {
    if (typeof value !== 'string' || !syntheticRef.test(value)) {
      throw new Error(`Enter a synthetic driver ${label} reference: SYN- followed by 3–32 uppercase letters, digits or hyphens.`);
    }
  }
  return { ...previewPayload, rateId, driverIdRef, driverLicenceRef };
}
