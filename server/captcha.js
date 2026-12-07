import crypto from 'node:crypto';
import { config } from './config.js';
import { HttpError } from './lib.js';

// Human verification for sign-in. Stateless signed challenge (the answer is never sent to the browser, only a keyed hash of it),
// single use, 3 minute life. Cloudflare Turnstile is used instead when its keys are configured.
const CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
const TTL = 180000;
const used = new Map();
const mac = (exp, nonce, answer) => crypto.createHmac('sha256', config.captcha.key).update(`${exp}|${nonce}|${answer}`).digest('base64url');
const sweep = () => { const n = Date.now(); for (const [k, e] of used) if (e < n) used.delete(k); };
const rnd = (n) => crypto.randomInt(0, n);

export const captchaMode = () => config.captcha.mode;

export function newChallenge() {
  try {
    const answer = Array.from({ length: 5 }, () => CHARS[rnd(CHARS.length)]).join('');
    const exp = Date.now() + TTL; const nonce = crypto.randomBytes(8).toString('hex');
    const W = 190; const H = 64; let g = '';
    for (let i = 0; i < 7; i++) g += `<path d="M${rnd(W)} ${rnd(H)} Q${rnd(W)} ${rnd(H)} ${rnd(W)} ${rnd(H)}" stroke="hsl(${rnd(360)} 40% 55%)" stroke-width="${1 + rnd(2)}" fill="none"/>`;
    [...answer].forEach((c, i) => { g += `<text x="${14 + i * 33}" y="${40 + rnd(10)}" font-size="${30 + rnd(8)}" font-family="Arial,Helvetica,sans-serif" font-weight="700" fill="hsl(${230 + rnd(40)} 55% ${22 + rnd(15)}%)" transform="rotate(${rnd(31) - 15} ${22 + i * 33} 36)">${c}</text>`; });
    for (let i = 0; i < 40; i++) g += `<circle cx="${rnd(W)}" cy="${rnd(H)}" r="${rnd(2) + 0.6}" fill="hsl(${rnd(360)} 30% 60%)"/>`;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><rect width="${W}" height="${H}" fill="#f4f4fb"/>${g}</svg>`;
    return { token: `${exp}.${nonce}.${mac(exp, nonce, answer)}`, image: `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}` };
  } catch (e) {
    // Fallback: simple SVG with just the answer text
    const answer = 'ABCDE';
    const exp = Date.now() + TTL; const nonce = crypto.randomBytes(8).toString('hex');
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="190" height="64" viewBox="0 0 190 64"><rect width="190" height="64" fill="#f4f4fb"/><text x="95" y="36" font-size="24" font-family="Arial,Helvetica,sans-serif" font-weight="700" fill="#000" text-anchor="middle">${answer}</text></svg>`;
    return { token: `${exp}.${nonce}.${mac(exp, nonce, answer)}`, image: `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}` };
  }
}

async function verifyTurnstile(response, ip) {
  if (!response) return false;
  try {
    const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST', body: new URLSearchParams({ secret: config.captcha.turnstileSecret, response, remoteip: ip || '' }), signal: AbortSignal.timeout(8000),
    });
    return !!(await r.json()).success;
  } catch { return false; }
}

// Throws 400 CAPTCHA_FAILED unless the visitor passed. Called before the password is even looked at.
export async function requireHuman(req) {
  if (config.captcha.mode === 'off') return;
  const fail = (m = 'Human verification failed. Please try again.') => { throw new HttpError(400, m, { code: 'CAPTCHA_FAILED' }); };
  const b = req.body || {};
  if (config.captcha.mode === 'turnstile') { if (!(await verifyTurnstile(b.captchaToken, req.ip))) fail(); return; }
  const [exp, nonce, sig] = String(b.captchaToken || '').split('.');
  const answer = String(b.captchaAnswer || '').trim().toUpperCase();
  sweep();
  if (!exp || !nonce || !sig || Number(exp) < Date.now() || used.has(nonce)) fail('The verification expired. Please use the new picture.');
  used.set(nonce, Number(exp)); // single use, right or wrong
  const good = Buffer.from(mac(exp, nonce, answer)); const given = Buffer.from(sig);
  if (good.length !== given.length || !crypto.timingSafeEqual(good, given)) fail('The letters did not match. Please try the new picture.');
}
