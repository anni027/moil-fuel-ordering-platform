import { syntheticRefPattern } from './booking-values.js';

const syntheticRef = new RegExp(`^${syntheticRefPattern}$`, 'u');
export const MAX_METER_ML = 999_999_999_999;
export const MAX_PHOTO_BYTES = 192 * 1024;
export const MAX_SIGNATURE_STROKES = 24;
export const MAX_STROKE_POINTS = 100;

// Parse only decimal digits and use integer arithmetic after the unit split.
export function scaledInteger(value, digits, min, max, label) {
  const match = new RegExp(`^(\\d+)(?:\\.(\\d{1,${digits}}))?$`).exec(value);
  const result = match && Number(match[1]) * 10 ** digits + Number((match[2] ?? '').padEnd(digits, '0'));
  if (!match || !Number.isSafeInteger(result) || result < min || result > max) {
    throw new Error(`${label}: enter a number in range with up to ${digits} decimal place${digits === 1 ? '' : 's'}.`);
  }
  return result;
}

export const tankReadings = (tanks, fields) => tanks.map(({ id, code, capacityMl }) => ({
  tankId: id,
  observedMl: scaledInteger(fields.get(id), 3, 0, capacityMl, `Tank ${code}`),
}));

export function gatePayload(stationId, fields) {
  const values = Object.fromEntries(['ticketRef', 'vehicleRef', 'driverName', 'companyName', 'driverIdRef', 'driverLicenceRef']
    .map((key) => [key, String(fields.get(key) ?? '').trim()]));
  if (!syntheticRef.test(values.driverIdRef) || !syntheticRef.test(values.driverLicenceRef)) {
    throw new Error('Enter synthetic ID and licence references: SYN- followed by 3–32 uppercase letters, digits or hyphens.');
  }
  return { stationId, ...values };
}

export function normalisedPoint(x, y, rect) {
  const scale = (pixel, start, size) => Math.max(0, Math.min(1000, Math.round((pixel - start) * 1000 / size)));
  return [scale(x, rect.left, rect.width), scale(y, rect.top, rect.height)];
}

// Local review gate. The manager must confirm every captured item before the
// submission is even attempted. Returns an empty string when the evidence is
// complete, otherwise a message safe to show on the tablet.
export function collectionEvidenceProblem({
  tankId, meterPhoto, driverPhoto, signature, detailsVerified, declaration,
}) {
  if (!tankId) return 'Choose the tank for this collection.';
  if (!meterPhoto) return 'Take the meter photo before reviewing the collection.';
  if (!driverPhoto) return 'Take the driver photo before reviewing the collection.';
  if (!signature.some((stroke) => stroke.length >= 2)) return 'Ask the driver to sign before reviewing the collection.';
  if (!detailsVerified) return 'Confirm that you have checked the booking details against the driver and vehicle.';
  if (!declaration) return 'Confirm the staging evidence declaration.';
  return '';
}

export function collectionPayload(stationId, ticketId, fields, meterPhoto, driverPhoto, signature) {
  const tankId = fields.get('tankId');
  if (!tankId) throw new Error('Choose the tank for this collection.');
  if (!meterPhoto) throw new Error('Select a meter photo.');
  if (!driverPhoto) throw new Error('Select a driver photo.');
  if (!signature.some((stroke) => stroke.length >= 2)) throw new Error('Draw the driver signature before submitting.');
  if (fields.get('declaration') !== 'on') throw new Error('Confirm the staging evidence declaration.');
  return {
    stationId, ticketId, tankId, photoBase64: meterPhoto, driverPhotoBase64: driverPhoto,
    signature: signature.filter((stroke) => stroke.length >= 2), declaration: true,
  };
}

export async function compressPhoto(file) {
  if (!file || !['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size > 15 * 1024 * 1024) {
    throw new Error('Choose a JPEG, PNG or WebP image no larger than 15 MB.');
  }
  const img = await createImageBitmap(file).catch(() => { throw new Error('The image could not be read. Choose another file.'); });
  const canvas = document.createElement('canvas');
  try {
    for (const [max, quality] of [[1280, 0.8], [960, 0.72], [720, 0.62], [480, 0.58]]) {
      const scale = Math.min(1, max / Math.max(img.width, img.height));
      canvas.width = Math.max(1, Math.round(img.width * scale));
      canvas.height = Math.max(1, Math.round(img.height * scale));
      const ctx = canvas.getContext('2d', { alpha: false });
      if (!ctx) throw new Error('This browser could not prepare the image.');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const data = canvas.toDataURL('image/jpeg', quality);
      const prefix = 'data:image/jpeg;base64,';
      if (data.startsWith(prefix) && data.length > prefix.length) {
        const base64 = data.slice(prefix.length);
        if (base64.length * 3 / 4 <= MAX_PHOTO_BYTES) return base64;
      }
    }
    throw new Error('The photo is too large after compression. Choose a smaller image.');
  } finally {
    img.close();
    canvas.width = 0;
    canvas.height = 0;
  }
}
