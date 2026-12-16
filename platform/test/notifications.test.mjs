import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { formatMoney, formatVolume, parseTransportConfig, renderNotification,
  runNotificationWorker, startNotificationLoop } from '../dist/notifications.js';
import { sealCode } from '../dist/collection-fields.js';

const job = (overrides = {}) => ({
  delivery_id: '1', intent_id: '1', event: 'ticket.booked', entity_id: '00000000-0000-0000-0000-000000000001',
  org_id: '00000000-0000-0000-0000-000000000002', station_id: '00000000-0000-0000-0000-000000000003',
  audience: 'organisation', channel: 'email', recipient: 'ops@example.test', recipient_name: 'Ops',
  org_name: 'Example Fuels', station_name: 'Lusaka Depot', attempts: 1,
  detail: { volumeMl: 40_000, grossCents: 1_120_000, invoiceNo: 'INV-1' },
  ...overrides,
});

test('money and volume render in USD and litres', () => {
  assert.equal(formatMoney(123_456), 'USD 1,234.56');
  assert.equal(formatMoney(0), 'USD 0.00');
  assert.equal(formatVolume(1_000), '1 L');
  assert.equal(formatVolume(1_234_567), '1,234.567 L');
  assert.equal(formatVolume(0), '0 L');
});

test('every notification event renders a subject and a body', () => {
  for (const event of ['ticket.booked', 'ticket.cancelled', 'station.gate_checked', 'station.otp_verified',
    'station.collection_posted', 'payment.submitted', 'payment.verified', 'station.otp_locked',
    'station.reconciliation_variance']) {
    for (const audience of ['organisation', 'operators']) {
      const rendered = renderNotification(job({ event, audience }));
      assert.ok(rendered.subject.length > 0, `${event}/${audience} subject`);
      assert.ok(rendered.body.length > 0, `${event}/${audience} body`);
    }
  }
});

test('notifications never leak codes or tokens', () => {
  for (const event of ['station.otp_verified', 'station.otp_locked', 'ticket.booked']) {
    const rendered = renderNotification(job({ event }));
    assert.doesNotMatch(rendered.subject + rendered.body, /\b\d{6}\b/);
    assert.doesNotMatch(rendered.subject + rendered.body, /token/i);
  }
});

test('operator copy names the customer while customer copy does not', () => {
  const operators = renderNotification(job({ audience: 'operators', event: 'payment.submitted' }));
  const customer = renderNotification(job({ audience: 'organisation', event: 'payment.verified' }));
  assert.match(operators.body, /Example Fuels/);
  assert.doesNotMatch(customer.body, /Example Fuels/);
});

test('transport config defaults to disabled and requires credentials when enabled', () => {
  assert.deepEqual(parseTransportConfig({}), {
    email: { kind: 'disabled' }, whatsapp: { kind: 'disabled' }, sms: { kind: 'disabled' },
  });
  assert.deepEqual(parseTransportConfig({ MOIL_EMAIL_TRANSPORT: 'dry-run' }).email, { kind: 'dry-run' });
  assert.throws(() => parseTransportConfig({ MOIL_EMAIL_TRANSPORT: 'graph' }), /MOIL_GRAPH_TENANT_ID/);
  assert.throws(() => parseTransportConfig({ MOIL_WHATSAPP_TRANSPORT: 'cloud' }), /MOIL_WHATSAPP_TOKEN/);
  assert.throws(() => parseTransportConfig({ MOIL_EMAIL_TRANSPORT: 'nonsense' }), /MOIL_EMAIL_TRANSPORT/);
  assert.throws(() => parseTransportConfig({ MOIL_EMAIL_TRANSPORT: 'sendgrid' }), /MOIL_SENDGRID_API_KEY/);
  assert.throws(() => parseTransportConfig({ MOIL_SMS_TRANSPORT: 'twilio' }), /MOIL_TWILIO_ACCOUNT_SID/);
  assert.throws(() => parseTransportConfig({ MOIL_SMS_TRANSPORT: 'cloud' }), /MOIL_SMS_TRANSPORT/);
});

function fakeDb(rows) {
  const finished = [];
  return {
    finished,
    query: async (sql, values) => {
      if (sql.includes('claim_notification_jobs')) return { rows };
      if (sql.includes('finish_notification_job')) {
        finished.push({ id: values[0], status: values[1], error: values[2], providerId: values[3] });
        return { rows: [] };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
  };
}

test('a disabled transport skips delivery without losing the job', async () => {
  const db = fakeDb([job({ delivery_id: '1' }), job({ delivery_id: '2', channel: 'whatsapp' })]);
  const summary = await runNotificationWorker({ db, config: parseTransportConfig({}) });
  assert.deepEqual(summary, { claimed: 2, sent: 0, simulated: 0, skipped: 2, failed: 0 });
  assert.deepEqual(db.finished.map((row) => row.status), ['skipped', 'skipped']);
  assert.deepEqual(db.finished.map((row) => row.error), ['transport_disabled', 'transport_disabled']);
});

test('dry-run simulates every delivery', async () => {
  const db = fakeDb([job({ delivery_id: '1' })]);
  const summary = await runNotificationWorker({ db, config: parseTransportConfig({}), dryRun: true });
  assert.deepEqual(summary, { claimed: 1, sent: 0, simulated: 1, skipped: 0, failed: 0 });
  assert.equal(db.finished[0].providerId, 'dry-run');
});

test('the loop starts immediately, forwards dry-run and drains an in-flight batch', async () => {
  const db = fakeDb([job()]);
  const query = db.query;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let claims = 0;
  db.query = async (sql, values) => {
    if (sql.includes('claim_notification_jobs')) {
      claims += 1;
      await gate;
    }
    return query(sql, values);
  };
  const loop = startNotificationLoop({ db, config: parseTransportConfig({}), intervalMs: 5, dryRun: true });
  assert.equal(claims, 1);
  assert.equal(loop.paused, false);
  const stopped = loop.stop();
  assert.equal(db.finished.length, 0);
  release();
  await stopped;
  assert.equal(db.finished[0].status, 'simulated');
  assert.equal(claims, 1);
});

test('the loop with both transports disabled leaves the queue untouched', async () => {
  let queries = 0;
  const loop = startNotificationLoop({
    db: { query: async () => { queries += 1; return { rows: [] }; } },
    config: parseTransportConfig({}),
  });
  await loop.stop();
  assert.equal(loop.paused, true);
  assert.equal(queries, 0);
});

test('the standalone paused loop keeps the worker process alive', { timeout: 5_000 }, async () => {
  const script = fileURLToPath(new URL('../dist/notification-worker.js', import.meta.url));
  const child = spawn(process.execPath, [script, '--loop'], {
    env: { ...process.env, MOIL_EMAIL_TRANSPORT: 'disabled', MOIL_WHATSAPP_TRANSPORT: 'disabled',
      MOIL_NOTIFICATION_INTERVAL_MS: '30000', MOIL_NOTIFICATION_BATCH: '20',
      MOIL_NOTIFICATION_REDIS_URL: '',
      MOIL_DATABASE_URL: 'postgresql://unused@127.0.0.1:1/unused' },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const exited = once(child, 'exit');
  try {
    const line = await Promise.race([
      once(child.stdout, 'data').then(([data]) => String(data)),
      exited.then(() => { throw new Error('Worker exited before startup.'); }),
    ]);
    assert.match(line, /"paused":true/);
    // A ref'ed timer (not the database pool) must keep the paused process alive.
    const alive = await Promise.race([exited.then(() => false),
      new Promise((resolve) => setTimeout(resolve, 100, true))]);
    assert.equal(alive, true);
  } finally {
    child.kill();
    await exited;
  }
});

test('one failed delivery does not stop the rest of the batch', async () => {  const original = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 503, headers: new Map() });
  try {
    const db = fakeDb([job({ delivery_id: '1' }), job({ delivery_id: '2', recipient: '' })]);
    const config = { email: { kind: 'graph', tenantId: 't', clientId: 'c', clientSecret: 's', sender: 's@example.test' },
      whatsapp: { kind: 'disabled' }, sms: { kind: 'disabled' } };
    const summary = await runNotificationWorker({ db, config, log: { error: () => {} } });
    assert.deepEqual(summary, { claimed: 2, sent: 0, simulated: 0, skipped: 1, failed: 1 });
    assert.deepEqual(db.finished.map((row) => row.status), ['failed', 'skipped']);
    assert.equal(db.finished[0].error, 'Graph token request failed with status 503.');
  } finally {
    globalThis.fetch = original;
  }
});

test('sms deliveries go out through Twilio', async () => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return { ok: true, status: 201, headers: new Map(), json: async () => ({ sid: 'SM123' }) };
  };
  try {
    const db = fakeDb([job({ delivery_id: '7', channel: 'sms', recipient: '+260970000000' })]);
    const config = parseTransportConfig({ MOIL_SMS_TRANSPORT: 'twilio', MOIL_TWILIO_ACCOUNT_SID: 'AC1',
      MOIL_TWILIO_AUTH_TOKEN: 'tok', MOIL_TWILIO_SMS_FROM: '+260211111111' });
    const summary = await runNotificationWorker({ db, config });
    assert.deepEqual(summary, { claimed: 1, sent: 1, simulated: 0, skipped: 0, failed: 0 });
    assert.match(calls[0].url, /Accounts\/AC1\/Messages\.json/);
    assert.match(calls[0].init.body, /To=%2B260970000000/);
    assert.equal(db.finished[0].providerId, 'SM123');
  } finally {
    globalThis.fetch = original;
  }
});

test('whatsapp and email can also be sent through Twilio and SendGrid', async () => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).includes('sendgrid')) {
      return { ok: true, status: 202, headers: new Map([['x-message-id', 'SG1']]) };
    }
    return { ok: true, status: 201, headers: new Map(), json: async () => ({ sid: 'SM456' }) };
  };
  try {
    const config = parseTransportConfig({
      MOIL_EMAIL_TRANSPORT: 'sendgrid', MOIL_SENDGRID_API_KEY: 'key', MOIL_SENDGRID_FROM: 'ops@example.test',
      MOIL_WHATSAPP_TRANSPORT: 'twilio', MOIL_TWILIO_ACCOUNT_SID: 'AC1', MOIL_TWILIO_AUTH_TOKEN: 'tok',
      MOIL_TWILIO_WHATSAPP_FROM: 'whatsapp:+14155238886',
    });
    const db = fakeDb([job({ delivery_id: '8', channel: 'whatsapp', recipient: '+260970000000' }),
      job({ delivery_id: '9', channel: 'email' })]);
    const summary = await runNotificationWorker({ db, config });
    assert.deepEqual(summary, { claimed: 2, sent: 2, simulated: 0, skipped: 0, failed: 0 });
    assert.match(calls[0].init.body, /From=whatsapp%3A%2B14155238886/);
    assert.match(calls[0].init.body, /To=whatsapp%3A%2B260970000000/);
    assert.equal(db.finished[1].providerId, 'SG1');
  } finally {
    globalThis.fetch = original;
  }
});

test('ticket.code_issued rendering includes the OTP only when detail.otp is present', () => {
  const withOtp = renderNotification(job({
    event: 'ticket.code_issued',
    detail: { volumeMl: 40_000, grossCents: 1_120_000, otp: '123456' },
  }));
  assert.ok(withOtp.body.includes('123456'));
  assert.ok(withOtp.body.includes('Lusaka Depot'));

  const withoutOtp = renderNotification(job({ event: 'ticket.code_issued' }));
  assert.match(withoutOtp.body, /portal/i);
  assert.doesNotMatch(withoutOtp.body, /\b\d{6}\b/);
  assert.doesNotMatch(withoutOtp.subject + withoutOtp.body, /\b\d{6}\b/);
});

test('worker sends ticket.code_issued with the decrypted code in the request body', async () => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return { ok: true, status: 202, headers: new Map([['x-message-id', 'SG9']]) };
  };
  try {
    const key = Buffer.alloc(32, 7);
    const codeJob = job({ event: 'ticket.code_issued', channel: 'email' });
    const sealedJob = {
      ...codeJob,
      code_seal: sealCode(key, codeJob.entity_id, 1, '654321'),
      code_generation: 1,
    };
    const config = parseTransportConfig({
      MOIL_EMAIL_TRANSPORT: 'sendgrid', MOIL_SENDGRID_API_KEY: 'key', MOIL_SENDGRID_FROM: 'ops@example.test',
    });
    const db = fakeDb([sealedJob]);
    const summary = await runNotificationWorker({ db, config, codeKey: key });
    assert.equal(summary.sent, 1);
    assert.deepEqual(summary, { claimed: 1, sent: 1, simulated: 0, skipped: 0, failed: 0 });
    assert.equal(db.finished[0].status, 'sent');
    assert.equal(db.finished[0].providerId, 'SG9');
    assert.equal(calls.length, 1);
    assert.ok(calls[0].init.body.includes('654321'));
  } finally {
    globalThis.fetch = original;
  }
});

test('ticket.code_issued without a codeKey is skipped as code_unavailable without sending', async () => {
  const original = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return { ok: true, status: 202, headers: new Map([['x-message-id', 'SG9']]) };
  };
  try {
    const key = Buffer.alloc(32, 7);
    const codeJob = job({ event: 'ticket.code_issued', channel: 'email' });
    const sealedJob = {
      ...codeJob,
      code_seal: sealCode(key, codeJob.entity_id, 1, '654321'),
      code_generation: 1,
    };
    const config = parseTransportConfig({
      MOIL_EMAIL_TRANSPORT: 'sendgrid', MOIL_SENDGRID_API_KEY: 'key', MOIL_SENDGRID_FROM: 'ops@example.test',
    });
    const db = fakeDb([sealedJob]);
    const summary = await runNotificationWorker({ db, config });
    assert.equal(summary.skipped, 1);
    assert.deepEqual(summary, { claimed: 1, sent: 0, simulated: 0, skipped: 1, failed: 0 });
    assert.equal(db.finished[0].status, 'skipped');
    assert.equal(db.finished[0].error, 'code_unavailable');
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = original;
  }
});

test('ticket.code_issued with a tampered seal is skipped as code_unavailable without sending', async () => {
  const original = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return { ok: true, status: 202, headers: new Map([['x-message-id', 'SG9']]) };
  };
  try {
    const key = Buffer.alloc(32, 7);
    const codeJob = job({ event: 'ticket.code_issued', channel: 'email' });
    const tampered = Buffer.from(sealCode(key, codeJob.entity_id, 1, '654321'));
    tampered[tampered.length - 1] ^= 0xff;
    const sealedJob = { ...codeJob, code_seal: tampered, code_generation: 1 };
    const config = parseTransportConfig({
      MOIL_EMAIL_TRANSPORT: 'sendgrid', MOIL_SENDGRID_API_KEY: 'key', MOIL_SENDGRID_FROM: 'ops@example.test',
    });
    const db = fakeDb([sealedJob]);
    const summary = await runNotificationWorker({ db, config, codeKey: key });
    assert.equal(summary.skipped, 1);
    assert.deepEqual(summary, { claimed: 1, sent: 0, simulated: 0, skipped: 1, failed: 0 });
    assert.equal(db.finished[0].status, 'skipped');
    assert.equal(db.finished[0].error, 'code_unavailable');
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = original;
  }
});

test('dry-run ticket.code_issued simulates without a codeKey and without sending', async () => {
  const original = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return { ok: true, status: 202, headers: new Map([['x-message-id', 'SG9']]) };
  };
  try {
    const key = Buffer.alloc(32, 7);
    const codeJob = job({ event: 'ticket.code_issued', channel: 'email' });
    const sealedJob = {
      ...codeJob,
      code_seal: sealCode(key, codeJob.entity_id, 1, '654321'),
      code_generation: 1,
    };
    const config = parseTransportConfig({
      MOIL_EMAIL_TRANSPORT: 'sendgrid', MOIL_SENDGRID_API_KEY: 'key', MOIL_SENDGRID_FROM: 'ops@example.test',
    });
    const db = fakeDb([sealedJob]);
    const summary = await runNotificationWorker({ db, config, dryRun: true });
    assert.equal(summary.simulated, 1);
    assert.deepEqual(summary, { claimed: 1, sent: 0, simulated: 1, skipped: 0, failed: 0 });
    assert.equal(db.finished[0].status, 'simulated');
    assert.equal(db.finished[0].providerId, 'dry-run');
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = original;
  }
});

test('brevo transport config requires its credentials', () => {
  assert.throws(() => parseTransportConfig({ MOIL_EMAIL_TRANSPORT: 'brevo' }), /MOIL_BREVO_API_KEY/);
  const config = parseTransportConfig({ MOIL_EMAIL_TRANSPORT: 'brevo', MOIL_BREVO_API_KEY: 'xkeysib-test',
    MOIL_BREVO_FROM: 'ops@example.test' });
  assert.deepEqual(config.email, { kind: 'brevo', apiKey: 'xkeysib-test', sender: 'ops@example.test' });
});

test('email is sent through Brevo with the api key and recorded by message id', async () => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return { ok: true, status: 201, headers: new Map(), json: async () => ({ messageId: '<brevo-1@smtp>' }) };
  };
  try {
    const config = parseTransportConfig({ MOIL_EMAIL_TRANSPORT: 'brevo', MOIL_BREVO_API_KEY: 'xkeysib-test',
      MOIL_BREVO_FROM: 'ops@example.test' });
    const db = fakeDb([job({ delivery_id: '10', channel: 'email' })]);
    const summary = await runNotificationWorker({ db, config });
    assert.deepEqual(summary, { claimed: 1, sent: 1, simulated: 0, skipped: 0, failed: 0 });
    assert.equal(calls[0].url, 'https://api.brevo.com/v3/smtp/email');
    assert.equal(calls[0].init.headers['api-key'], 'xkeysib-test');
    assert.match(calls[0].init.body, /ops@example\.test/);
    assert.equal(db.finished[0].providerId, '<brevo-1@smtp>');
  } finally {
    globalThis.fetch = original;
  }
});

test('collection email attaches the certificate and statement as downloadable PDFs', async (t) => {
  const row = job({ event: 'station.collection_posted' });
  const db = fakeDb([row]);
  const query = db.query;
  db.query = (sql, values) => {
    if (!sql.includes('collection_email_document_details')) return query(sql, values);
    assert.deepEqual(values, [row.delivery_id]);
    return Promise.resolve({ rows: [{
      certificate: { ticketNo: 'TKT-01', stationName: 'Lusaka Depot', product: 'DIESEL', tankCode: 'D1' },
      certificateNo: 'STG-CERT-01', invoiceNo: 'STG-INV-01', certificateSha256: 'c', invoiceSha256: 'i',
      postedAt: new Date('2026-12-16T12:00:00Z'), actualMl: '40000', grossCents: '1120000',
      photoSha256: 'm', driverPhotoSha256: 'd', signatureSha256: 's',
    }] });
  };
  const sent = t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ messageId: 'collection-email' })));
  const config = parseTransportConfig({
    MOIL_EMAIL_TRANSPORT: 'brevo', MOIL_BREVO_API_KEY: 'key', MOIL_BREVO_FROM: 'ops@example.test',
  });
  const summary = await runNotificationWorker({ db, config });
  assert.equal(summary.sent, 1);
  assert.equal(db.finished[0].providerId, 'collection-email');
  assert.equal(sent.mock.callCount(), 1);
  const payload = JSON.parse(sent.mock.calls[0].arguments[1].body);
  assert.deepEqual(payload.to, [{ email: row.recipient }]);
  assert.match(payload.textContent, /certificate and statement are attached/);
  assert.deepEqual(payload.attachment.map(({ name }) => name), ['STG-CERT-01.pdf', 'STG-INV-01.pdf']);
  const [certificate, statement] = payload.attachment.map(({ content }) => Buffer.from(content, 'base64').toString());
  assert.match(certificate, /^%PDF-.*\n[\s\S]*Collection certificate/);
  assert.match(statement, /^%PDF-.*\n[\s\S]*Collection statement/);
  assert.match(statement, /Amount: USD \$11200\.00/);
});

test('the notification loop forwards codeKey so ticket.code_issued is unsealed in local mode', async () => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return { ok: true, status: 201, headers: new Map(), json: async () => ({ messageId: '<brevo-loop@smtp>' }) };
  };
  try {
    const key = Buffer.alloc(32, 9);
    const codeJob = job({ delivery_id: '11', event: 'ticket.code_issued', channel: 'email' });
    const sealedJob = { ...codeJob, code_seal: sealCode(key, codeJob.entity_id, 1, '778899'), code_generation: 1 };
    const db = fakeDb([sealedJob]);
    const config = parseTransportConfig({ MOIL_EMAIL_TRANSPORT: 'brevo', MOIL_BREVO_API_KEY: 'xkeysib-test',
      MOIL_BREVO_FROM: 'ops@example.test' });
    const loop = startNotificationLoop({ db, config, intervalMs: 50, codeKey: key });
    await new Promise((resolve) => setTimeout(resolve, 40));
    await loop.stop();
    assert.equal(db.finished[0].status, 'sent');
    assert.ok(calls[0].init.body.includes('778899'));
  } finally {
    globalThis.fetch = original;
  }
});

test('order SMS uses the configured Twilio template body', async () => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return { ok: true, status: 201, headers: new Map(), json: async () => ({ sid: 'SMT1' }) };
  };
  try {
    const config = parseTransportConfig({ MOIL_SMS_TRANSPORT: 'twilio', MOIL_TWILIO_ACCOUNT_SID: 'AC1',
      MOIL_TWILIO_AUTH_TOKEN: 'tok', MOIL_TWILIO_SMS_FROM: '+17372212163',
      MOIL_TWILIO_SMS_ORDER_TEMPLATE: 'sms_order_confirmation' });
    const db = fakeDb([
      job({ delivery_id: '11', event: 'ticket.booked', channel: 'sms', recipient: '+918454912375' }),
      job({ delivery_id: '12', event: 'ticket.code_issued', channel: 'sms', recipient: '+918454912375',
        code_seal: sealCode(Buffer.alloc(32, 7), '00000000-0000-0000-0000-000000000001', 1, '654321'), code_generation: 1 }),
      job({ delivery_id: '13', event: 'payment.verified', channel: 'sms', recipient: '+918454912375' }),
    ]);
    const summary = await runNotificationWorker({ db, config, codeKey: Buffer.alloc(32, 7) });
    assert.equal(summary.sent, 3);
    assert.match(calls[0].init.body, /Body=sms_order_confirmation/);
    assert.match(calls[1].init.body, /Body=sms_order_confirmation/);
    assert.doesNotMatch(calls[2].init.body, /Body=sms_order_confirmation/);
    assert.match(calls[2].init.body, /Payment\+verified/);
  } finally {
    globalThis.fetch = original;
  }
});
