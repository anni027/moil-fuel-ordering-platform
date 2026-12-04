import assert from 'node:assert/strict';
import test from 'node:test';
import { formatMoney, formatVolume, parseTransportConfig, renderNotification,
  runNotificationWorker } from '../dist/notifications.js';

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
  assert.deepEqual(parseTransportConfig({}), { email: { kind: 'disabled' }, whatsapp: { kind: 'disabled' } });
  assert.deepEqual(parseTransportConfig({ MOIL_EMAIL_TRANSPORT: 'dry-run' }).email, { kind: 'dry-run' });
  assert.throws(() => parseTransportConfig({ MOIL_EMAIL_TRANSPORT: 'graph' }), /MOIL_GRAPH_TENANT_ID/);
  assert.throws(() => parseTransportConfig({ MOIL_WHATSAPP_TRANSPORT: 'cloud' }), /MOIL_WHATSAPP_TOKEN/);
  assert.throws(() => parseTransportConfig({ MOIL_EMAIL_TRANSPORT: 'nonsense' }), /MOIL_EMAIL_TRANSPORT/);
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

test('one failed delivery does not stop the rest of the batch', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 503, headers: new Map() });
  try {
    const db = fakeDb([job({ delivery_id: '1' }), job({ delivery_id: '2', recipient: '' })]);
    const config = { email: { kind: 'graph', tenantId: 't', clientId: 'c', clientSecret: 's', sender: 's@example.test' },
      whatsapp: { kind: 'disabled' } };
    const summary = await runNotificationWorker({ db, config, log: { error: () => {} } });
    assert.deepEqual(summary, { claimed: 2, sent: 0, simulated: 0, skipped: 1, failed: 1 });
    assert.deepEqual(db.finished.map((row) => row.status), ['failed', 'skipped']);
    assert.equal(db.finished[0].error, 'Graph token request failed with status 503.');
  } finally {
    globalThis.fetch = original;
  }
});
