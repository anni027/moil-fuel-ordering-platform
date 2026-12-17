import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { maxPhotoBase64, readCollectionPhoto } from './collection-jpeg.js';
import { Problem, text } from './http.js';

const maxStrokes = 32;
const maxStrokePoints = 256;
const maxSignaturePoints = 2048;
const pointCoordinate = { type: 'integer', minimum: 0, maximum: 1000 };
const meter = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };

// Two 512 KiB baseline JPEGs as canonical base64 (4*ceil(512 KiB / 3) chars
// each), plus the bounded vector signature and JSON envelope.
export const collectionBodyLimit = 2 * 1024 * 1024;
export const evidenceFields = {
  openingMeterMl: meter, closingMeterMl: meter, varianceReason: text(300), photoBase64: text(maxPhotoBase64),
  driverPhotoBase64: text(maxPhotoBase64),
  signature: { type: 'array', minItems: 1, maxItems: maxStrokes,
    items: { type: 'array', minItems: 1, maxItems: maxStrokePoints,
      items: { type: 'array', minItems: 2, maxItems: 2, items: pointCoordinate } } },
  declaration: { type: 'boolean', const: true },
};

export type EvidenceInput = {
  openingMeterMl?: number; closingMeterMl?: number; varianceReason?: string;
  photoBase64: string; driverPhotoBase64: string; signature: unknown; declaration: true;
};

export const sha256 = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
const validCoordinate = (value: unknown) => Number.isInteger(value) && Number(value) >= 0 && Number(value) <= 1000;

export function readSignature(signature: unknown) {
  if (!Array.isArray(signature) || signature.length < 1 || signature.length > maxStrokes) return null;
  let total = 0;
  let moved = false;
  for (const stroke of signature) {
    if (!Array.isArray(stroke) || stroke.length < 1 || stroke.length > maxStrokePoints) return null;
    total += stroke.length;
    if (total > maxSignaturePoints) return null;
    for (const point of stroke) {
      if (!Array.isArray(point) || point.length !== 2 || !validCoordinate(point[0]) || !validCoordinate(point[1])) return null;
      moved ||= point[0] !== stroke[0][0] || point[1] !== stroke[0][1];
    }
  }
  return moved ? JSON.stringify(signature) : null;
}

export function readEvidence(input: EvidenceInput) {
  const { openingMeterMl, closingMeterMl, varianceReason: reason, declaration,
    photoBase64, driverPhotoBase64, signature } = input;
  let meters = null;
  if (openingMeterMl !== undefined || closingMeterMl !== undefined) {
    if (openingMeterMl === undefined || closingMeterMl === undefined) {
      throw new Problem(422, 'METER_INVALID', 'Provide both the opening and closing meter readings, or neither.');
    }
    if (!Number.isSafeInteger(openingMeterMl) || openingMeterMl < 0 ||
        !Number.isSafeInteger(closingMeterMl) || closingMeterMl <= openingMeterMl) {
      throw new Problem(422, 'METER_INVALID', 'The closing meter must be greater than the opening meter.');
    }
    meters = { openingMeterMl, closingMeterMl, actualMl: closingMeterMl - openingMeterMl };
  }
  if (declaration !== true) throw new Problem(422, 'DECLARATION_REQUIRED', 'Accept the collection declaration.');
  const varianceReason = reason === undefined ? null : reason.normalize('NFC').trim();
  if (reason !== undefined && (!varianceReason || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(reason) || Array.from(varianceReason).length > 300)) {
    throw new Problem(422, 'VARIANCE_REASON_INVALID', 'Enter a valid reason for the volume variance.');
  }
  const signatureJson = readSignature(signature);
  if (!signatureJson) throw new Problem(422, 'SIGNATURE_INVALID', 'Provide a bounded vector signature with at least one drawn line.');
  const photo = readCollectionPhoto(photoBase64);
  if (!photo) throw new Problem(422, 'PHOTO_INVALID', 'The meter photo must be a complete baseline JPEG of at most 512 KiB.');
  const driverPhoto = readCollectionPhoto(driverPhotoBase64);
  if (!driverPhoto) {
    throw new Problem(422, 'DRIVER_PHOTO_INVALID', 'Provide a complete baseline JPEG of at most 512 KiB for the driver photo.');
  }
  return { openingMeterMl: meters?.openingMeterMl ?? null, closingMeterMl: meters?.closingMeterMl ?? null,
    varianceReason, actualMl: meters?.actualMl ?? null, photo, driverPhoto, signatureJson,
    photoSha256: sha256(photo.bytes), driverPhotoSha256: sha256(driverPhoto.bytes),
    signatureSha256: sha256(signatureJson) };
}

export function sealCollectionEvidence(authKey: Buffer, collectionId: string, evidence: ReturnType<typeof readEvidence>) {
  const key = createHmac('sha256', authKey).update('collection-evidence-key/v1').digest();
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(`collection-evidence/v1:${collectionId}`));
  // Version 2 payload: uint32 meter photo length, meter JPEG bytes, uint32
  // driver photo length, driver JPEG bytes, then the canonical signature JSON.
  // Version 1 rows held only the meter photo and signature; nothing reads
  // sealed rows back through the API, so the distinct version byte is enough.
  const meterLength = Buffer.alloc(4);
  meterLength.writeUInt32BE(evidence.photo.bytes.length);
  const driverLength = Buffer.alloc(4);
  driverLength.writeUInt32BE(evidence.driverPhoto.bytes.length);
  const chunks = [cipher.update(meterLength), cipher.update(evidence.photo.bytes),
    cipher.update(driverLength), cipher.update(evidence.driverPhoto.bytes),
    cipher.update(evidence.signatureJson), cipher.final()];
  return Buffer.concat([Buffer.from([2]), nonce, cipher.getAuthTag(), ...chunks]);
}

export type OpenedCollectionEvidence = {
  version: 1 | 2;
  meterPhotoBase64: string;
  driverPhotoBase64: string | null;
  signature: number[][][];
};

/** Opens a sealed evidence row. Callers must already have authorised the read. */
export function openCollectionEvidence(authKey: Buffer, collectionId: string,
    sealed: Buffer): OpenedCollectionEvidence {
  if (sealed.length < 30 || (sealed[0] !== 1 && sealed[0] !== 2)) {
    throw new Error('Sealed collection evidence is not a supported payload.');
  }
  const version = sealed[0] as 1 | 2;
  const key = createHmac('sha256', authKey).update('collection-evidence-key/v1').digest();
  const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(1, 13));
  decipher.setAAD(Buffer.from(`collection-evidence/v1:${collectionId}`));
  decipher.setAuthTag(sealed.subarray(13, 29));
  const plain = Buffer.concat([decipher.update(sealed.subarray(29)), decipher.final()]);
  let offset = 0;
  const part = () => {
    if (offset + 4 > plain.length) throw new Error('Sealed collection evidence is truncated.');
    const length = plain.readUInt32BE(offset);
    offset += 4;
    if (!length || offset + length > plain.length) throw new Error('Sealed collection evidence is truncated.');
    const bytes = plain.subarray(offset, offset + length);
    offset += length;
    return bytes;
  };
  const meter = part();
  const driver = version === 2 ? part() : null;
  if (offset >= plain.length) throw new Error('Sealed collection evidence has no signature.');
  const signature: unknown = JSON.parse(plain.subarray(offset).toString());
  if (!readSignature(signature)) throw new Error('Sealed collection evidence has an invalid signature.');
  return { version, meterPhotoBase64: meter.toString('base64'),
    driverPhotoBase64: driver?.toString('base64') ?? null, signature: signature as number[][][] };
}
