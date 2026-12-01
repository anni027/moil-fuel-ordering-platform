import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Boots a complete server (real SQLite file, real backup store) in a throwaway directory.
export async function startTestServer({ seed = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moil-test-'));
  Object.assign(process.env, {
    NODE_ENV: 'test', DATA_DIR: path.join(root, 'data'), BACKUP_DIR: path.join(root, 'backup'), DEV_KEY_DIR: path.join(root, 'keys'),
    DISABLE_SCHEDULER: 'true', SEED_DEMO: seed ? 'true' : 'false',
  });
  const { buildServer } = await import('../server/bootstrap.js');
  const { seedDemo, DEMO } = await import('../server/seed.js');
  const crypto = await import('../server/crypto.js');
  const srv = await buildServer();
  if (seed) await seedDemo(srv.db, srv.raw);
  const listener = await new Promise((res) => { const l = srv.app.listen(0, '127.0.0.1', () => res(l)); });
  const base = `http://127.0.0.1:${listener.address().port}`;
  return {
    ...srv, base, root, DEMO, crypto,
    client: () => new Client(base, crypto, () => srv.raw.prepare('UPDATE users SET totp_last_step = 0').run()),
    async close() { srv.backup.stop(); await new Promise((r) => listener.close(r)); srv.raw.close(); fs.rmSync(root, { recursive: true, force: true }); },
  };
}

export class Client {
  constructor(base, crypto, beforeMfa = () => {}) { this.base = base; this.crypto = crypto; this.cookie = ''; this.totp = null; this.beforeMfa = beforeMfa; }
  async req(method, url, body, { form, noHeader, headers = {} } = {}) {
    const h = { ...headers };
    if (!noHeader) h['x-requested-with'] = 'moil';
    if (this.cookie) h.cookie = this.cookie;
    let payload;
    if (form) payload = form;
    else if (body !== undefined) { h['content-type'] = 'application/json'; payload = JSON.stringify(body); }
    const res = await fetch(this.base + '/api' + url, { method, headers: h, body: payload });
    for (const sc of res.headers.getSetCookie()) { // browsers apply Set-Cookie headers in order; the last one wins
      const m = /^moil_sid=([^;]*)/.exec(sc);
      if (m) this.cookie = m[1] ? `moil_sid=${m[1]}` : '';
    }
    const ct = res.headers.get('content-type') || '';
    const data = ct.includes('json') ? await res.json() : ct.startsWith('text/') ? await res.text() : Buffer.from(await res.arrayBuffer());
    return { status: res.status, data, headers: res.headers };
  }
  get(u, o) { return this.req('GET', u, undefined, o); }
  post(u, b, o) { return this.req('POST', u, b ?? {}, o); }
  put(u, b, o) { return this.req('PUT', u, b ?? {}, o); }
  patch(u, b, o) { return this.req('PATCH', u, b ?? {}, o); }
  del(u, o) { return this.req('DELETE', u, undefined, o); }

  // Full sign-in including 2FA when the account needs it. Returns the final whoami.
  async login(email, password, { totpSecret } = {}) {
    let r = await this.post('/auth/login', { email, password });
    if (r.status !== 200) return r;
    let step = r.data.step;
    if (step === 'mfa_setup') {
      const s = await this.post('/auth/mfa/setup');
      this.totp = s.data.secret;
      const code = this.crypto.totpAt(this.totp, Math.floor(Date.now() / 30000));
      r = await this.post('/auth/mfa/enable', { code });
      step = r.data.step;
    } else if (step === 'mfa') {
      this.totp = totpSecret || this.totp;
      this.beforeMfa(); // tests run faster than TOTP's 30 s window; replay protection has its own explicit test
      r = await this.post('/auth/mfa/verify', { code: this.crypto.totpAt(this.totp, Math.floor(Date.now() / 30000)) });
      step = r.data.step;
    }
    return { status: r.status, data: { ...r.data, step } };
  }
}

// Smallest valid PDF-ish file (the server judges by magic bytes, not by extension).
export const pdfBlob = (text = 'proof') => new Blob([Buffer.from(`%PDF-1.4\n% ${text}\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF`)], { type: 'application/pdf' });
export function paymentForm({ amount = 100000, reference = `POP-${Math.random().toString(36).slice(2, 8)}`, description = 'test', blob = pdfBlob(reference), filename = 'proof.pdf' } = {}) {
  const f = new FormData();
  f.set('amount', String(amount)); f.set('reference', reference); f.set('description', description);
  f.set('proof', blob, filename);
  return f;
}
export const tomorrow = () => {
  const d = new Date(Date.now() + 86400000 + 2 * 3600000);
  return d.toISOString().slice(0, 10);
};
export const veh = (n = 'BAJ 4821') => [{ vehicleNo: n, driverName: 'Chanda M.', driverNo: 'LIC-ZM-884120' }];

// ---- delivery proof helpers ----
import zlib from 'node:zlib';
const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, crc]); };
// A real, decodable PNG filled with pseudo-random noise (so it is big enough to pass the "not a blank signature" size rule).
export function makePng(w = 60, h = 40, seed = 7) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  let x = seed;
  for (let y = 0; y < h; y++) { raw[y * (w * 3 + 1)] = 0; for (let i = 0; i < w * 3; i++) { x = (x * 1103515245 + 12345) & 0x7fffffff; raw[y * (w * 3 + 1) + 1 + i] = x >> 16 & 255; } }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
export function proofForm({ orderNo, token, meterOpen = 1000, meterClose = 2000, note, signerName = 'J. Banda', pump = makePng(80, 50, 3), sig = makePng(90, 40, 5), omit = [] }) {
  const f = new FormData();
  f.set('orderNo', orderNo); f.set('token', token); f.set('meterOpen', String(meterOpen)); f.set('meterClose', String(meterClose)); f.set('signerName', signerName);
  if (note) f.set('note', note);
  if (!omit.includes('pump')) f.set('pumpPhoto', new Blob([pump], { type: 'image/png' }), 'pump.png');
  if (!omit.includes('sig')) f.set('signature', new Blob([sig], { type: 'image/png' }), 'sig.png');
  return f;
}
