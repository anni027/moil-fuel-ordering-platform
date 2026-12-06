import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { isOperator } from './access.js';
import { asUser } from './auth.js';
import { objectSchema, Problem } from './http.js';

type Site = { db: Pool; authKey: Buffer };

export type ClaimedJob = {
  delivery_id: string | number;
  intent_id: string | number;
  event: string;
  entity_id: string;
  org_id: string | null;
  station_id: string | null;
  audience: 'organisation' | 'operators';
  channel: 'email' | 'whatsapp';
  recipient: string;
  recipient_name: string;
  org_name: string;
  station_name: string;
  detail: Record<string, unknown>;
  attempts: number;
};

type Queryable = { query: (text: string, values?: unknown[]) => Promise<{ rows: unknown[] }> };

export type EmailTransport =
  | { kind: 'disabled' }
  | { kind: 'dry-run' }
  | { kind: 'graph'; tenantId: string; clientId: string; clientSecret: string; sender: string };
export type WhatsAppTransport =
  | { kind: 'disabled' }
  | { kind: 'dry-run' }
  | { kind: 'cloud'; token: string; phoneNumberId: string };
export type TransportConfig = { email: EmailTransport; whatsapp: WhatsAppTransport };

const number = (value: unknown) => {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
};

export function formatMoney(cents: unknown) {
  const fixed = (number(cents) / 100).toFixed(2);
  return 'USD ' + fixed.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

export function formatVolume(ml: unknown) {
  const fixed = (number(ml) / 1000).toFixed(3).replace(/\.?0+$/, '');
  const [whole, fraction] = fixed.split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${grouped}${fraction ? `.${fraction}` : ''} L`;
}

const label = (value: unknown, fallback = 'the station') =>
  typeof value === 'string' && value.trim() ? value.trim() : fallback;

// Plain-text, channel-neutral copy. Never includes codes, tokens, full driver
// references or evidence; those stay inside the authenticated portal.
export function renderNotification(job: ClaimedJob) {
  const detail = job.detail ?? {};
  const station = label(job.station_name, 'the station');
  const org = label(job.org_name, 'the organisation');
  const volume = formatVolume(detail.actualMl ?? detail.volumeMl);
  const money = formatMoney(detail.grossCents ?? detail.amountCents);
  const operators = job.audience === 'operators';

  switch (job.event) {
    case 'ticket.booked':
      return operators
        ? { subject: `New booking at ${station}`, body:
            `${org} has booked ${volume} of fuel (${money}) at ${station}.` }
        : { subject: `Booking confirmed at ${station}`, body:
            `Your booking for ${volume} of fuel (${money}) at ${station} is confirmed. ` +
            'Open the MOIL portal for the collection window and driver instructions.' };
    case 'ticket.cancelled':
      return { subject: `Booking cancelled at ${station}`, body:
        `A booking at ${station} has been cancelled. The reserved credit has been released.` };
    case 'station.gate_checked':
      return { subject: `Driver checked in at ${station}`, body:
        `The driver and vehicle for your booking have checked in at ${station}.` };
    case 'station.otp_verified':
      return { subject: `Collection code verified at ${station}`, body:
        `The collection code for your booking was verified at ${station}. ` +
        'Collection is recorded only when the station posts the final collection.' };
    case 'station.collection_posted':
      return { subject: `Collection completed at ${station}`, body:
        `Collection completed at ${station}: ${volume} of fuel for ${money}.` +
        (detail.invoiceNo ? ` Invoice ${label(detail.invoiceNo)}.` : '') };
    case 'payment.submitted':
      return { subject: 'Payment awaiting verification', body:
        `${org} submitted a payment of ${money} for verification.` };
    case 'payment.verified':
      return { subject: 'Payment verified', body:
        detail.manualCredit === true
          ? `A payment of ${money} has been recorded and added to your organisation's fuel credit.`
          : `A payment of ${money} has been verified and applied to outstanding invoices.` };
    case 'payment.rejected':
      return { subject: 'Payment could not be verified', body:
        `A submitted payment of ${money} was not verified. Open the portal to review the reason.` };
    case 'station.otp_locked':
      return { subject: `Collection code locked at ${station}`, body:
        `Repeated invalid collection codes were entered at ${station}. The booking is locked for 15 minutes.` };
    case 'station.reconciliation_variance':
      return { subject: `Reconciliation variance at ${station}`, body:
        `The end-of-day reconciliation at ${station} recorded a stock variance and needs review.` };
    default:
      return { subject: `MOIL update: ${job.event}`, body:
        `An update (${job.event}) was recorded${job.station_name ? ` at ${station}` : ''}.` };
  }
}

function transportName(env: NodeJS.ProcessEnv, key: string) {
  const value = (env[key] ?? 'disabled').trim().toLowerCase();
  if (!['disabled', 'dry-run', 'graph', 'cloud'].includes(value)) {
    throw new Error(`${key} must be one of disabled, dry-run, graph or cloud.`);
  }
  return value;
}

function required(env: NodeJS.ProcessEnv, name: string) {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} is required for the selected notification transport.`);
  return value;
}

export function parseTransportConfig(env: NodeJS.ProcessEnv): TransportConfig {
  const email = transportName(env, 'MOIL_EMAIL_TRANSPORT');
  const whatsapp = transportName(env, 'MOIL_WHATSAPP_TRANSPORT');
  if (email === 'cloud') throw new Error('MOIL_EMAIL_TRANSPORT does not support cloud; use graph, dry-run or disabled.');
  if (whatsapp === 'graph') throw new Error('MOIL_WHATSAPP_TRANSPORT does not support graph; use cloud, dry-run or disabled.');
  return {
    email: email === 'graph'
      ? { kind: 'graph', tenantId: required(env, 'MOIL_GRAPH_TENANT_ID'),
          clientId: required(env, 'MOIL_GRAPH_CLIENT_ID'),
          clientSecret: required(env, 'MOIL_GRAPH_CLIENT_SECRET'),
          sender: required(env, 'MOIL_GRAPH_SENDER') }
      : { kind: email as 'disabled' | 'dry-run' },
    whatsapp: whatsapp === 'cloud'
      ? { kind: 'cloud', token: required(env, 'MOIL_WHATSAPP_TOKEN'),
          phoneNumberId: required(env, 'MOIL_WHATSAPP_PHONE_NUMBER_ID') }
      : { kind: whatsapp as 'disabled' | 'dry-run' },
  };
}

type FetchLike = typeof fetch;
let tokenCache: { key: string; token: string; expiresAt: number } | null = null;

async function graphToken(config: Extract<EmailTransport, { kind: 'graph' }>, fetchImpl: FetchLike) {
  const key = `${config.tenantId}:${config.clientId}:${config.sender}`;
  if (tokenCache && tokenCache.key === key && tokenCache.expiresAt > Date.now() + 60_000) {
    return tokenCache.token;
  }
  const response = await fetchImpl(`https://login.microsoftonline.com/${encodeURIComponent(config.tenantId)}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials', client_id: config.clientId,
      client_secret: config.clientSecret, scope: 'https://graph.microsoft.com/.default',
    }).toString(),
  });
  if (!response.ok) throw new Error(`Graph token request failed with status ${response.status}.`);
  const payload = await response.json() as { access_token?: string; expires_in?: number };
  if (!payload.access_token) throw new Error('Graph token response did not include an access token.');
  tokenCache = { key, token: payload.access_token, expiresAt: Date.now() + (payload.expires_in ?? 3600) * 1000 };
  return payload.access_token;
}

export async function sendEmail(config: TransportConfig, message: { to: string; subject: string; text: string },
    fetchImpl: FetchLike = fetch) {
  if (config.email.kind !== 'graph') throw new Error('Email transport is not configured for sending.');
  const token = await graphToken(config.email, fetchImpl);
  const response = await fetchImpl(
    `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(config.email.sender)}/sendMail`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: { subject: message.subject, body: { contentType: 'Text', content: message.text },
          toRecipients: [{ emailAddress: { address: message.to } }] },
        saveToSentItems: false,
      }),
    });
  if (!response.ok) throw new Error(`Graph send failed with status ${response.status}.`);
  return { id: response.headers.get('request-id') ?? `graph-${Date.now()}` };
}

export async function sendWhatsApp(config: TransportConfig, message: { to: string; text: string },
    fetchImpl: FetchLike = fetch) {
  if (config.whatsapp.kind !== 'cloud') throw new Error('WhatsApp transport is not configured for sending.');
  const response = await fetchImpl(
    `https://graph.facebook.com/v21.0/${encodeURIComponent(config.whatsapp.phoneNumberId)}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.whatsapp.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp', to: message.to, type: 'text', text: { body: message.text },
      }),
    });
  if (!response.ok) throw new Error(`WhatsApp send failed with status ${response.status}.`);
  const payload = await response.json() as { messages?: { id?: string }[] };
  const id = payload.messages?.[0]?.id;
  if (!id) throw new Error('WhatsApp response did not include a message id.');
  return { id };
}

export async function runNotificationWorker(input: {
  db: Queryable; config: TransportConfig; limit?: number; dryRun?: boolean; log?: Pick<Console, 'error' | 'warn'>;
}) {
  const { db, config, dryRun = false } = input;
  const log = input.log ?? console;
  const limit = Math.min(100, Math.max(1, input.limit ?? 20));
  const claimed = await db.query('SELECT * FROM moil.claim_notification_jobs($1)', [limit]) as { rows: ClaimedJob[] };
  const result = { claimed: claimed.rows.length, sent: 0, simulated: 0, skipped: 0, failed: 0 };

  const finish = async (job: ClaimedJob, status: string, error?: string, providerId?: string) => {
    await db.query('SELECT moil.finish_notification_job($1,$2,$3,$4)',
      [job.delivery_id, status, error ?? null, providerId ?? null]);
  };

  for (const job of claimed.rows) {
    const message = renderNotification(job);
    const transport = job.channel === 'email' ? config.email : config.whatsapp;
    try {
      if (!job.recipient) {
        await finish(job, 'skipped', 'no_recipient');
        result.skipped += 1;
      } else if (dryRun || transport.kind === 'dry-run') {
        await finish(job, 'simulated', undefined, 'dry-run');
        result.simulated += 1;
      } else if (transport.kind === 'disabled') {
        await finish(job, 'skipped', 'transport_disabled');
        result.skipped += 1;
      } else if (job.channel === 'email') {
        const sent = await sendEmail(config, { to: job.recipient, subject: message.subject, text: message.body });
        await finish(job, 'sent', undefined, sent.id);
        result.sent += 1;
      } else {
        const sent = await sendWhatsApp(config, { to: job.recipient, text: `${message.subject}\n\n${message.body}` });
        await finish(job, 'sent', undefined, sent.id);
        result.sent += 1;
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      log.error?.(`Notification ${job.delivery_id} failed: ${detail}`);
      try {
        await finish(job, 'failed', detail.slice(0, 500));
      } catch (finishError) {
        log.error?.(`Could not record notification failure: ${finishError instanceof Error ? finishError.message : finishError}`);
      }
      result.failed += 1;
    }
  }
  return result;
}

export function startNotificationLoop(input: {
  db: Queryable; config: TransportConfig; intervalMs?: number; limit?: number; dryRun?: boolean;
  log?: Pick<Console, 'error' | 'warn'>;
}) {
  const log = input.log ?? console;
  const intervalMs = input.intervalMs ?? 30_000;
  if (!Number.isInteger(intervalMs) || intervalMs < 1 || intervalMs > 2_147_483_647) {
    throw new Error('Invalid MOIL_NOTIFICATION_INTERVAL_MS.');
  }
  const paused = !input.dryRun && input.config.email.kind === 'disabled' && input.config.whatsapp.kind === 'disabled';
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tick = async () => {
    if (paused) return;
    try {
      await runNotificationWorker({ db: input.db, config: input.config, limit: input.limit, dryRun: input.dryRun, log });
    } catch (error) {
      log.error?.('Notification worker batch failed.');
    }
  };
  let running: Promise<void>;
  const run = () => {
    running = tick().finally(() => {
      if (!stopped) timer = setTimeout(run, intervalMs);
    });
  };
  run();
  return {
    paused,
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await running;
    },
  };
}

export function registerNotifications(api: FastifyInstance, site: Site) {
  api.get<{ Querystring: { before?: string } }>('/admin/notification-deliveries', {
    schema: {
      querystring: objectSchema({
        before: { type: 'string', pattern: '^[0-9]{1,19}$' },
      }, []),
    },
  }, async (req) => asUser(site, req, async (db, actor) => {
    if (!isOperator(actor.role)) throw new Problem(403, 'FORBIDDEN', 'You are not allowed to perform this action.');
    const before = req.query.before ? Number(req.query.before) : null;
    if (before !== null && !Number.isSafeInteger(before)) {
      throw new Problem(422, 'VALIDATION_FAILED', 'The page cursor is invalid.');
    }
    const { rows } = await db.query<{
      id: string; intent_id: string; event: string; channel: string; recipient: string; status: string;
      attempts: number; next_attempt_at: Date; last_error: string | null; created_at: Date;
    }>('SELECT * FROM moil.notification_delivery_page($1)', [before]);
    const page = rows.slice(0, 100);
    return {
      data: page.map((row) => ({
        id: Number(row.id), intentId: Number(row.intent_id), event: row.event, channel: row.channel,
        recipient: row.recipient, status: row.status, attempts: row.attempts,
        nextAttemptAt: row.next_attempt_at, lastError: row.last_error, createdAt: row.created_at,
      })),
      nextBefore: rows.length > 100 ? Number(rows[100].id) : null,
    };
  }));
}
