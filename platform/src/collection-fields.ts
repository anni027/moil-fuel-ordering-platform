import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';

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

// The issued code is only shown once by design, but the booker may need to read
// it back. Keep a sealed copy under the platform auth key instead of plaintext.
export function sealCode(key: Buffer, ticketId: string, generation: number, code: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`booking-code/v1:${ticketId}:${generation}`));
  const sealed = Buffer.concat([cipher.update(code, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), sealed]);
}

export function openCode(key: Buffer, ticketId: string, generation: number, value: Buffer) {
  if (value.length < 29) throw new Error('Invalid sealed code.');
  const decipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12));
  decipher.setAAD(Buffer.from(`booking-code/v1:${ticketId}:${generation}`));
  decipher.setAuthTag(value.subarray(12, 28));
  return Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString('utf8');
}

// Collection is open from the moment the booking is made (booking day) until
// the collection window end plus a short station grace, while the ticket has
// not expired. The requested start time is advisory: an early vehicle can
// collect at any time after booking. The existing hold keeps credit for 4h
// past window end; gate and OTP do not use that last grace.
export function collectionWindowOpen(now: Date, bookedAt: Date, end: Date, expires: Date) {
  const at = now.getTime();
  return at >= bookedAt.getTime() && at < end.getTime() + 2 * 60 * 60_000 && at < expires.getTime();
}
