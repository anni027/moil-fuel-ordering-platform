import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { Secret, TOTP } from 'otpauth';

const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const commonPasswords = new Set(['password1234', 'password12345', 'password123456', '123456789012', 'qwerty123456', 'changeme1234']);

export function normalizeIdentifier(value: string) {
  const identifier = value.trim().toLowerCase();
  if (/^\+[0-9 ().-]+$/.test(identifier)) {
    const phone = identifier.replace(/[ ().-]/g, '');
    return /^\+[1-9]\d{7,14}$/.test(phone) ? phone : null;
  }
  return identifier.length <= 254 && /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(identifier)
    ? identifier : null;
}

export function passwordAllowed(password: string) {
  return [...password].length >= 12 && [...password].length <= 128
    && !commonPasswords.has(password.toLowerCase());
}

export function newToken() { return randomBytes(32).toString('base64url'); }
export function tokenHash(token: string) {
  return tokenPattern.test(token) ? createHash('sha256').update(token).digest('hex') : null;
}

export function privateHash(key: Buffer, value: string) {
  return createHmac('sha256', key).update('rate/v1:').update(value).digest('hex');
}

async function derive(password: string, salt: Buffer) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, 64, { N: 65_536, r: 8, p: 2, maxmem: 96 * 1024 * 1024 }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

export async function hashPassword(password: string) {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await derive(password, salt)).toString('hex')}`;
}

const dummyHash = `${randomBytes(16).toString('hex')}:${randomBytes(64).toString('hex')}`;
let runningHashes = 0;

// Cap memory spent in the KDF independently of per-client throttling.
export async function withPasswordBudget<T>(fn: () => Promise<T>) {
  if (runningHashes >= 4) return null;
  runningHashes++;
  try { return await fn(); } finally { runningHashes--; }
}

export async function comparePassword(password: string, stored: string | null) {
  const [salt, expected] = (stored ?? dummyHash).split(':');
  const equal = timingSafeEqual(Buffer.from(expected, 'hex'), await derive(password, Buffer.from(salt, 'hex')));
  return stored !== null && equal;
}

export function createMfaSecret() { return new Secret({ size: 20 }).base32; }

export function encryptMfa(key: Buffer, userId: string, secret: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`totp/v1:${userId}`));
  const encrypted = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url');
}

export function decryptMfa(key: Buffer, userId: string, value: string) {
  const bytes = Buffer.from(value, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
  decipher.setAAD(Buffer.from(`totp/v1:${userId}`));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
}

function authenticator(secret: string, label: string) {
  return new TOTP({ issuer: 'MOIL Platform', label, secret: Secret.fromBase32(secret), period: 30 });
}

export function mfaUri(secret: string, label: string) { return authenticator(secret, label).toString(); }

export function mfaStep(secret: string, token: string, timestamp = Date.now()) {
  if (!/^\d{6}$/.test(token)) return null;
  const delta = authenticator(secret, '').validate({ token, timestamp, window: 1 });
  return delta === null ? null : Math.floor(timestamp / 30_000) + delta;
}
