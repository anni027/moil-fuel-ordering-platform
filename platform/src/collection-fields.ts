import { createHmac } from 'node:crypto';

export const syntheticDriverRef = { type: 'string', pattern: '^SYN-[A-Z0-9-]{3,32}$' };

export function canonicalVehicle(value: string) {
  if (/[\p{Cc}\p{Cf}]/u.test(value)) return null;
  const registration = value.trim().replace(/ +/g, ' ');
  return /^[A-Za-z0-9][A-Za-z0-9 -]{1,23}$/.test(registration) ? registration.toUpperCase() : null;
}

export function canonicalName(value: string, max: number) {
  if (/[\p{Cc}\p{Cf}]/u.test(value)) return null;
  const name = value.normalize('NFC').trim().replace(/ +/g, ' ');
  return Array.from(name).length >= 2 && Array.from(name).length <= max ? name : null;
}

export type CollectionIdentity = {
  vehicleRef: string;
  driverName: string;
  driverIdRef: string;
  driverLicenceRef: string;
  companyName: string;
};

export function macIdentity(key: Buffer, ticketId: string, f: CollectionIdentity) {
  return createHmac('sha256', key).update(`collection-identity/v1:${ticketId}:`)
    .update(JSON.stringify([f.vehicleRef, f.driverName, f.driverIdRef, f.driverLicenceRef, f.companyName])).digest('hex');
}

export function macCode(key: Buffer, ticketId: string, generation: number, code: string) {
  return createHmac('sha256', key).update(`collection-otp/v1:${ticketId}:${generation}:${code}`).digest('hex');
}

// Collection cadence and the reservation expiry are separate. The existing
// booking holds credit for 4h past window end; gate and OTP do not use that grace.
export function collectionWindowOpen(now: Date, start: Date, end: Date, expires: Date) {
  const at = now.getTime();
  return at >= start.getTime() - 30 * 60_000 && at < end.getTime() + 2 * 60 * 60_000 && at < expires.getTime();
}
