import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { events } from './events.js';
import { bad, notFound } from './lib.js';

// Photos and signatures are stored by content hash outside the web root, judged by their bytes (never the filename),
// and replicated (encrypted) to the backup store through the 'upload' event.
export const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
export function sniffImage(buf) {
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  return null;
}
export function storeImage(buf, label = 'Image') {
  if (!buf || !buf.length) throw bad(`${label} is required`);
  if (buf.length > MAX_IMAGE_BYTES) throw bad(`${label} is too large (max 6 MB)`);
  const mime = sniffImage(buf);
  if (!mime) throw bad(`${label} must be a JPG or PNG image`);
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  const dir = path.join(config.uploadsDir, 'proofs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, sha);
  if (!fs.existsSync(file)) fs.writeFileSync(file, buf, { mode: 0o600 });
  events.emit('upload', sha);
  return { sha, mime, size: buf.length };
}
export function readStored(sha) {
  if (!/^[a-f0-9]{64}$/.test(String(sha || ''))) throw notFound();
  const file = path.join(config.uploadsDir, 'proofs', sha);
  if (!fs.existsSync(file)) throw notFound('File not found');
  return fs.readFileSync(file);
}
