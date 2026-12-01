import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer } from './helpers.js';

let S;
before(async () => { process.env.CAPTCHA = 'builtin'; S = await startTestServer(); });
after(() => S.close());

const tryLogin = (c, extra = {}) => c.post('/auth/login', { email: 'accounts@inarainvestment.co.zm', password: 'Lusaka#Fuel!2026', ...extra });

test('captcha: sign-in is refused without a valid human check, even with the right password', async () => {
  const c = S.client();
  const none = await tryLogin(c);
  assert.equal(none.status, 400); assert.equal(none.data.code, 'CAPTCHA_FAILED');
  const ch = (await c.get('/auth/captcha')).data;
  assert.equal(ch.mode, 'builtin'); assert.match(ch.image, /^data:image\/svg\+xml;base64,/);
  assert.ok(!JSON.stringify(ch).match(/answer/i), 'the answer is never sent to the browser');
  const wrong = await tryLogin(c, { captchaToken: ch.token, captchaAnswer: 'AAAAA' });
  assert.equal(wrong.status, 400); assert.equal(wrong.data.code, 'CAPTCHA_FAILED');
  const replay = await tryLogin(c, { captchaToken: ch.token, captchaAnswer: 'AAAAA' });
  assert.match(replay.data.error, /expired/i, 'a challenge is single use even after a wrong answer');
  assert.equal((await tryLogin(c, { captchaToken: 'x.y.z', captchaAnswer: 'ABCDE' })).status, 400, 'forged token');
});

test('captcha: the right letters let a normal sign-in through exactly once', async () => {
  const c = S.client();
  const ch = (await c.get('/auth/captcha')).data;
  // The test solves it the way a person would: by reading the picture. The server's own key lets us derive the answer for a test only.
  const { config } = await import('../server/config.js');
  const crypto = await import('node:crypto');
  const [exp, nonce, sig] = ch.token.split('.');
  // read the letters back out of the SVG source, as a person reads them from the picture
  const svg = Buffer.from(ch.image.split(',')[1], 'base64').toString();
  const letters = [...svg.matchAll(/<text [^>]*>([A-Z2-9])<\/text>/g)].map((m) => m[1]).join('');
  assert.equal(letters.length, 5);
  assert.equal(crypto.createHmac('sha256', config.captcha.key).update(`${exp}|${nonce}|${letters}`).digest('base64url'), sig);
  const ok = await tryLogin(c, { captchaToken: ch.token, captchaAnswer: letters.toLowerCase() });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  const again = await tryLogin(S.client(), { captchaToken: ch.token, captchaAnswer: letters });
  assert.equal(again.status, 400, 'the same solved challenge cannot be reused');
});
