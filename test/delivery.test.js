import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, tomorrow, veh, proofForm, makePng } from './helpers.js';

let S, admin, inara, kabwe, stnNdl, stnNdlEmployee, stnLsk;
before(async () => {
  S = await startTestServer();
  const { DEMO } = S;
  admin = S.client(); await admin.login(DEMO.admin.email, DEMO.admin.password);
  const sign = async (email, pw) => { const c = S.client(); const r = await c.login(email, pw); assert.equal(r.data.step, 'done', email); return c; };
  inara = await sign('accounts@inarainvestment.co.zm', DEMO.customerPassword);
  kabwe = await sign('mwansa.kabaso@kabwefuels.co.zm', DEMO.customerPassword);
  stnNdl = await sign('peter.mwale@moilzambia.com', DEMO.stationPassword);
  stnLsk = await sign('grace.banda@moilzambia.com', DEMO.stationPassword);
  stnNdlEmployee = await sign('mweene@moilzambia.com', DEMO.stationPassword); // employee at Livingstone, used for role checks
});
after(() => S.close());

async function newVerified(qty = 1000) {
  const r = await inara.post('/orders', { plant: 'NDL-01', product: 'Diesel', qty, date: tomorrow(), vehicles: veh('MOZ 2210') });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const v = await stnNdl.post('/station/verify', { orderNo: r.data.order.id, otp: r.data.otp });
  assert.equal(v.status, 200, JSON.stringify(v.data));
  return { id: r.data.order.id, token: v.data.confirmToken };
}
const post = (c, form) => c.post('/station/proof', undefined, { form });

// ---------------------------------------------------------------------------------------------
test('delivery proof: needs both images, a real signature, meter readings and a note when dispensed differs from ordered', async () => {
  const { id, token } = await newVerified(1000);
  assert.equal((await post(stnNdl, proofForm({ orderNo: id, token, omit: ['sig'] }))).status, 400, 'signature is required');
  assert.equal((await post(stnNdl, proofForm({ orderNo: id, token, omit: ['pump'] }))).status, 400, 'pump photo is required');
  assert.equal((await post(stnNdl, proofForm({ orderNo: id, token, sig: makePng(8, 4, 1) }))).status, 400, 'a blank or tiny signature is refused');
  assert.equal((await post(stnNdl, proofForm({ orderNo: id, token, meterClose: 900 }))).status, 400, 'closing reading must exceed opening');
  assert.equal((await post(stnNdl, proofForm({ orderNo: id, token, pump: Buffer.from('not an image at all, just text') }))).status, 400, 'files are judged by content, not name');
  assert.equal((await post(stnNdl, proofForm({ orderNo: id, token: token.slice(0, -2) + 'xx' }))).status, 400, 'a tampered token is refused');
  const noNote = await post(stnNdl, proofForm({ orderNo: id, token, meterClose: 2040 }));
  assert.equal(noNote.status, 400, 'a 4% variance needs an explanation');
  assert.match(noNote.data.error, /note|explain|variance/i);
  const alertsBefore = (await admin.get('/admin/alerts')).data.length;
  const ok = await post(stnNdl, proofForm({ orderNo: id, token, meterClose: 2040, note: 'Meter drift on pump 2, driver agreed' }));
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.dispensed, 1040);
  assert.ok((await admin.get('/admin/alerts')).data.length > alertsBefore, 'variance raises an Admin alert');
  // a re-submission before confirmation replaces the earlier one
  const again = await post(stnNdl, proofForm({ orderNo: id, token, meterClose: 2000 }));
  assert.equal(again.status, 200);
  assert.equal(again.data.dispensed, 1000);
});

test('delivery proof: wrong station and customers cannot submit; owners can view, others cannot; images served with safe headers', async () => {
  const { id, token } = await newVerified(1000);
  assert.ok([400, 403].includes((await post(stnLsk, proofForm({ orderNo: id, token }))).status), "another station cannot attach proof (the token is bound to the verifying station)");
  assert.equal((await inara.post('/station/proof', undefined, { form: proofForm({ orderNo: id, token }) })).status, 403, 'customers cannot submit proof');
  assert.equal((await post(stnNdl, proofForm({ orderNo: id, token }))).status, 200);
  const c = await stnNdl.post('/station/confirm', { orderNo: id, token });
  assert.equal(c.status, 200, JSON.stringify(c.data));
  assert.equal(c.data.proof.dispensed, 1000);
  const mine = await inara.get(`/orders/${id}/proof`);
  assert.equal(mine.status, 200);
  assert.equal(mine.data.signerName, 'J. Banda');
  assert.ok(!JSON.stringify(mine.data).includes('sha'), 'internal storage hashes are not exposed');
  const img = await inara.get(`/orders/${id}/proof/pump`);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('content-type'), 'image/png');
  assert.equal(img.headers.get('x-content-type-options'), 'nosniff');
  assert.match(img.headers.get('content-security-policy'), /sandbox/);
  assert.equal((await kabwe.get(`/orders/${id}/proof`)).status, 404, "another customer cannot see this customer's proof");
  assert.equal((await kabwe.get(`/orders/${id}/proof/signature`)).status, 404);
  assert.equal((await admin.get(`/orders/${id}/proof/signature`)).status, 200);
  // locked once collected: not even a direct write can change it, and it cannot be deleted
  assert.throws(() => S.raw.prepare('UPDATE delivery_proofs SET meter_close = 1 WHERE order_id = ?').run(id), /locked|collected/i);
  assert.throws(() => S.raw.prepare('DELETE FROM delivery_proofs WHERE order_id = ?').run(id), /delet|locked|permanent/i);
});

test('completion email: queued once on confirm, to the customer and the order creator, with pump photo, signature and PDF', async () => {
  const { id, token } = await newVerified(1000);
  await post(stnNdl, proofForm({ orderNo: id, token }));
  await stnNdl.post('/station/confirm', { orderNo: id, token });
  const { enqueueCompletion, processOutbox } = await import('../server/services/outbox.js');
  enqueueCompletion(S.db, id); enqueueCompletion(S.db, id); // idempotent
  const rows = S.raw.prepare("SELECT * FROM email_outbox WHERE kind = 'order_completed' AND channel = 'email' AND ref = ?").all(id);
  assert.equal(rows.length, 1, 'exactly one completion email per order');
  assert.equal(rows[0].status, 'pending');
  assert.ok(rows[0].to_addr.includes('inarainvestment.co.zm'));
  const atts = JSON.parse(rows[0].attachments);
  assert.ok(atts.some((a) => a.type === 'pdf' && /\.pdf$/i.test(a.name)), 'delivery receipt PDF attached');
  assert.equal(atts.filter((a) => a.type === 'image').length, 2, 'pump photo and signature');
  assert.ok(rows[0].html.includes(id) && rows[0].html.includes('J. Banda'));
  assert.match(rows[0].html, /cid:/, 'pump photo and signature are inlined');
  await processOutbox(S.db, new Date());
  const sent = S.raw.prepare('SELECT * FROM email_outbox WHERE id = ?').get(rows[0].id);
  assert.equal(sent.status, 'sent');
  assert.equal(sent.provider, 'test-outbox');
  const list = await admin.get('/admin/emails');
  assert.equal(list.status, 200);
  assert.equal(list.data.driver, 'outbox');
  assert.ok(list.data.items.some((e) => e.ref === id));
  const prev = await admin.get(`/admin/emails/${rows[0].id}/preview`);
  assert.equal(prev.status, 200);
  assert.equal((await inara.get('/admin/emails')).status, 403, 'customers cannot read the email log');
});

test('completion email: Microsoft Graph request shape, inline images, retry then permanent failure raises an alert', async () => {
  const { config } = await import('../server/config.js');
  const { processOutbox, enqueueCompletion } = await import('../server/services/outbox.js');
  const saved = { ...config.mail }; const realFetch = globalThis.fetch;
  const calls = [];
  Object.assign(config.mail, { driver: 'graph', tenant: 't-1', clientId: 'c-1', clientSecret: 's-1', sender: 'orders@moil.test' });
  globalThis.fetch = async (url, init) => {
    if (!String(url).includes('login.microsoftonline.com') && !String(url).includes('graph.microsoft.com')) return realFetch(url, init);
    calls.push({ url: String(url), init });
    if (String(url).includes('login.microsoftonline.com')) return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(null, { status: 202 });
  };
  try {
    const { id, token } = await newVerified(1000);
    await post(stnNdl, proofForm({ orderNo: id, token }));
    await stnNdl.post('/station/confirm', { orderNo: id, token });
    enqueueCompletion(S.db, id);
    await processOutbox(S.db, new Date());
    const send = calls.find((c) => c.url.includes('/sendMail') && /completed/i.test(JSON.parse(c.init.body).message.subject));
    assert.ok(send, 'Graph sendMail was called');
    assert.match(send.url, /\/users\/orders%40moil\.test\/sendMail$/);
    assert.equal(send.init.headers.authorization, 'Bearer tok');
    const body = JSON.parse(send.init.body);
    assert.equal(body.message.body.contentType, 'HTML');
    assert.ok(body.message.toRecipients.length >= 1);
    assert.ok(body.message.attachments.some((a) => a.isInline && a.contentId), 'inline images carry a content id');
    const pdf = body.message.attachments.find((a) => /\.pdf$/.test(a.name) && !a.isInline);
    assert.ok(pdf, 'PDF is a normal attachment');
    const bytes = Buffer.from(pdf.contentBytes, 'base64');
    assert.equal(bytes.subarray(0, 5).toString(), '%PDF-', 'the attachment is a real PDF');
    assert.ok(bytes.length > 3000);
    assert.equal(S.raw.prepare("SELECT status, provider FROM email_outbox WHERE ref = ? AND kind = 'order_completed' AND channel = 'email'").get(id).status, 'sent');
    assert.equal(S.raw.prepare("SELECT provider FROM email_outbox WHERE ref = ? AND kind = 'order_completed' AND channel = 'email'").get(id).provider, 'microsoft-graph');

    // permanent failure (403: mailbox not permitted) fails at once and tells Admin
    globalThis.fetch = async (url, init) => String(url).includes('graph.microsoft.com')
      ? new Response(JSON.stringify({ error: { message: 'Access is denied' } }), { status: 403, headers: { 'content-type': 'application/json' } })
      : String(url).includes('login.microsoftonline.com') ? new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200, headers: { 'content-type': 'application/json' } }) : realFetch(url, init);
    const o2 = await newVerified(1000);
    await post(stnNdl, proofForm({ orderNo: o2.id, token: o2.token }));
    await stnNdl.post('/station/confirm', { orderNo: o2.id, token: o2.token });
    enqueueCompletion(S.db, o2.id);
    await processOutbox(S.db, new Date());
    const failed = S.raw.prepare("SELECT status, last_error FROM email_outbox WHERE ref = ? AND kind = 'order_completed' AND channel = 'email'").get(o2.id);
    assert.equal(failed.status, 'failed');
    assert.match(failed.last_error, /403/);
    assert.ok((await admin.get('/admin/alerts')).data.some((a) => /email/i.test(a.message || a.title || JSON.stringify(a))), 'Admin is alerted to the failed email');
  } finally { Object.assign(config.mail, saved); globalThis.fetch = realFetch; }
});

// ---------------------------------------------------------------------------------------------
test('live stream: requires sign-in', async () => {
  const anon = await fetch(`${S.base}/api/stream`, { headers: { 'x-requested-with': 'moil' } });
  assert.equal(anon.status, 401);
  await anon.body?.cancel();
});

test('completion email: Brevo and SendGrid drivers send HTML and attachments and handle permanent errors', async () => {
  const { config } = await import('../server/config.js');
  const { processOutbox, enqueueCompletion } = await import('../server/services/outbox.js');
  const saved = { ...config.mail }; const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    if (!String(url).includes('api.brevo.com') && !String(url).includes('api.sendgrid.com')) return realFetch(url, init);
    calls.push({ url: String(url), init });
    if (String(url).includes('api.brevo.com')) return new Response(JSON.stringify({ messageId: '<brevo-proto@moil>' }), { status: 201, headers: { 'content-type': 'application/json' } });
    return new Response(null, { status: 202, headers: { 'x-message-id': 'sg-proto-1' } });
  };
  try {
    Object.assign(config.mail, { driver: 'brevo', brevoKey: 'xkeysib-proto', sender: 'orders@moil.test' });
    const o1 = await newVerified(1000);
    await post(stnNdl, proofForm({ orderNo: o1.id, token: o1.token }));
    await stnNdl.post('/station/confirm', { orderNo: o1.id, token: o1.token });
    enqueueCompletion(S.db, o1.id);
    await processOutbox(S.db, new Date());
    const brevoCall = calls.find((c) => c.url.includes('api.brevo.com') && /completed/i.test(JSON.parse(c.init.body).subject));
    assert.ok(brevoCall, 'Brevo API called');
    assert.equal(brevoCall.init.headers['api-key'], 'xkeysib-proto');
    const brevoBody = JSON.parse(brevoCall.init.body);
    assert.equal(brevoBody.sender.email, 'orders@moil.test');
    assert.ok(brevoBody.attachment.some((a) => /\.pdf$/i.test(a.name)));
    assert.equal(S.raw.prepare("SELECT status, provider FROM email_outbox WHERE ref = ? AND kind = 'order_completed' AND channel = 'email'").get(o1.id).provider, 'brevo');

    Object.assign(config.mail, { driver: 'sendgrid', sendgridKey: 'SG.proto', sender: 'orders@moil.test' });
    const o2 = await newVerified(1000);
    await post(stnNdl, proofForm({ orderNo: o2.id, token: o2.token }));
    await stnNdl.post('/station/confirm', { orderNo: o2.id, token: o2.token });
    enqueueCompletion(S.db, o2.id);
    await processOutbox(S.db, new Date());
    const sgCall = calls.find((c) => c.url.includes('api.sendgrid.com') && /completed/i.test(JSON.parse(c.init.body).subject));
    assert.ok(sgCall, 'SendGrid API called');
    assert.equal(sgCall.init.headers.authorization, 'Bearer SG.proto');
    const sgBody = JSON.parse(sgCall.init.body);
    assert.equal(sgBody.from.email, 'orders@moil.test');
    assert.ok(sgBody.attachments.some((a) => a.disposition === 'inline' && a.content_id));
    assert.equal(S.raw.prepare("SELECT status, provider FROM email_outbox WHERE ref = ? AND kind = 'order_completed' AND channel = 'email'").get(o2.id).provider, 'sendgrid');

    Object.assign(config.mail, { driver: 'brevo', brevoKey: 'bad-key', sender: 'orders@moil.test' });
    globalThis.fetch = async (url, init) => String(url).includes('api.brevo.com')
      ? new Response(JSON.stringify({ message: 'Key not found' }), { status: 401, headers: { 'content-type': 'application/json' } })
      : realFetch(url, init);
    const o3 = await newVerified(1000);
    await post(stnNdl, proofForm({ orderNo: o3.id, token: o3.token }));
    await stnNdl.post('/station/confirm', { orderNo: o3.id, token: o3.token });
    enqueueCompletion(S.db, o3.id);
    await processOutbox(S.db, new Date());
    const failed = S.raw.prepare("SELECT status, last_error FROM email_outbox WHERE ref = ? AND kind = 'order_completed' AND channel = 'email'").get(o3.id);
    assert.equal(failed.status, 'failed');
    assert.match(failed.last_error, /401/);
  } finally { Object.assign(config.mail, saved); globalThis.fetch = realFetch; }
});
