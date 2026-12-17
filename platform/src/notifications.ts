import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { isOperator } from './access.js';
import { asUser } from './auth.js';
import { collectionDocument, collectionMedia, type CollectionDocumentDetails,
  type CollectionMedia } from './collection-documents.js';
import { openCollectionEvidence } from './collection-evidence.js';
import { openCode } from './collection-fields.js';
import { objectSchema, Problem } from './http.js';

type Site = { db: Pool; authKey: Buffer };

export type ClaimedJob = {
  delivery_id: string | number;
  intent_id: string | number;
  event: string;
  entity_id: string;
  org_id: string | null;
  station_id: string | null;
  audience: 'organisation' | 'operators' | 'booker';
  channel: 'email' | 'whatsapp' | 'sms';
  recipient: string;
  recipient_name: string;
  org_name: string;
  station_name: string;
  detail: Record<string, unknown>;
  attempts: number;
  code_seal?: Buffer | Uint8Array | null;
  code_generation?: number | null;
};

type Queryable = { query: (text: string, values?: unknown[]) => Promise<{ rows: unknown[] }> };

export type EmailTransport =
  | { kind: 'disabled' }
  | { kind: 'dry-run' }
  | { kind: 'graph'; tenantId: string; clientId: string; clientSecret: string; sender: string }
  | { kind: 'sendgrid'; apiKey: string; sender: string }
  | { kind: 'brevo'; apiKey: string; sender: string };
export type WhatsAppTransport =
  | { kind: 'disabled' }
  | { kind: 'dry-run' }
  | { kind: 'cloud'; token: string; phoneNumberId: string }
  | { kind: 'twilio'; accountSid: string; authToken: string; from: string };
export type SmsTransport =
  | { kind: 'disabled' }
  | { kind: 'dry-run' }
  | { kind: 'twilio'; accountSid: string; authToken: string; from: string; orderTemplate?: string; inviteTemplate?: string };
export type TransportConfig = { email: EmailTransport; whatsapp: WhatsAppTransport; sms: SmsTransport };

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

// Plain-text, channel-neutral copy. Codes and tokens never appear here except
// in ticket.code_issued, which is addressed to the booker alone and decrypted
// by the worker at send time; driver references and evidence stay in the portal.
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
    case 'ticket.code_issued': {
      const otp = typeof detail.otp === 'string' && /^\d{6}$/.test(detail.otp) ? detail.otp : null;
      return { subject: `Collection code for ${station}`, body:
        `Your booking at ${station} is confirmed: ${volume} of fuel (${money}).` +
        (otp ? ` Your collection code is ${otp}.` : ' Open the MOIL portal to view your collection code.') +
        ' The driver shows this code at the gate; do not share it.' };
    }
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
      return { subject: `Fuel collected at ${station}`, body:
        `Fuel was collected at ${station}: ${volume} for ${money}.` +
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
  if (!['disabled', 'dry-run', 'graph', 'cloud', 'twilio', 'sendgrid', 'brevo'].includes(value)) {
    throw new Error(`${key} must be one of disabled, dry-run, graph, cloud, twilio, sendgrid or brevo.`);
  }
  return value;
}

function required(env: NodeJS.ProcessEnv, name: string) {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} is required for the selected notification transport.`);
  return value;
}

export function parseEmailTransport(env: NodeJS.ProcessEnv): EmailTransport {
  const email = transportName(env, 'MOIL_EMAIL_TRANSPORT');
  if (!['disabled', 'dry-run', 'graph', 'sendgrid', 'brevo'].includes(email)) {
    throw new Error('MOIL_EMAIL_TRANSPORT must be one of disabled, dry-run, graph, sendgrid or brevo.');
  }
  if (email === 'graph') {
    return { kind: 'graph', tenantId: required(env, 'MOIL_GRAPH_TENANT_ID'),
      clientId: required(env, 'MOIL_GRAPH_CLIENT_ID'),
      clientSecret: required(env, 'MOIL_GRAPH_CLIENT_SECRET'),
      sender: required(env, 'MOIL_GRAPH_SENDER') };
  }
  if (email === 'sendgrid') {
    return { kind: 'sendgrid', apiKey: required(env, 'MOIL_SENDGRID_API_KEY'),
      sender: required(env, 'MOIL_SENDGRID_FROM') };
  }
  if (email === 'brevo') {
    return { kind: 'brevo', apiKey: required(env, 'MOIL_BREVO_API_KEY'),
      sender: required(env, 'MOIL_BREVO_FROM') };
  }
  return { kind: email as 'disabled' | 'dry-run' };
}

export function parseTransportConfig(env: NodeJS.ProcessEnv): TransportConfig {
  const whatsapp = transportName(env, 'MOIL_WHATSAPP_TRANSPORT');
  const sms = transportName(env, 'MOIL_SMS_TRANSPORT');
  if (!['disabled', 'dry-run', 'cloud', 'twilio'].includes(whatsapp)) {
    throw new Error('MOIL_WHATSAPP_TRANSPORT must be one of disabled, dry-run, cloud or twilio.');
  }
  if (!['disabled', 'dry-run', 'twilio'].includes(sms)) {
    throw new Error('MOIL_SMS_TRANSPORT must be one of disabled, dry-run or twilio.');
  }
  const twilio = () => ({
    accountSid: required(env, 'MOIL_TWILIO_ACCOUNT_SID'),
    authToken: required(env, 'MOIL_TWILIO_AUTH_TOKEN'),
  });
  return {
    email: parseEmailTransport(env),
    whatsapp: whatsapp === 'cloud'
      ? { kind: 'cloud', token: required(env, 'MOIL_WHATSAPP_TOKEN'),
          phoneNumberId: required(env, 'MOIL_WHATSAPP_PHONE_NUMBER_ID') }
      : whatsapp === 'twilio'
        ? { kind: 'twilio', ...twilio(), from: required(env, 'MOIL_TWILIO_WHATSAPP_FROM') }
        : { kind: whatsapp as 'disabled' | 'dry-run' },
    sms: sms === 'twilio'
      ? { kind: 'twilio', ...twilio(), from: required(env, 'MOIL_TWILIO_SMS_FROM'),
          ...(env.MOIL_TWILIO_SMS_ORDER_TEMPLATE?.trim()
            ? { orderTemplate: env.MOIL_TWILIO_SMS_ORDER_TEMPLATE.trim() } : {}),
          ...(env.MOIL_TWILIO_SMS_INVITE_TEMPLATE?.trim()
            ? { inviteTemplate: env.MOIL_TWILIO_SMS_INVITE_TEMPLATE.trim() } : {}) }
      : { kind: sms as 'disabled' | 'dry-run' },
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

type EmailAttachment = { name: string; content: string };

export async function sendEmail(config: TransportConfig,
    message: { to: string; subject: string; text: string; attachments?: EmailAttachment[] },
    fetchImpl: FetchLike = fetch) {
  if (config.email.kind === 'brevo') {
    const response = await fetchImpl('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': config.email.apiKey, 'Content-Type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        sender: { email: config.email.sender },
        to: [{ email: message.to }],
        subject: message.subject,
         textContent: message.text,
        attachment: message.attachments,
      }),
    });
    if (!response.ok) throw new Error(`Brevo send failed with status ${response.status}.`);
    const payload = await response.json().catch(() => ({})) as { messageId?: string };
    return { id: payload.messageId ?? `brevo-${Date.now()}` };
  }
  if (config.email.kind === 'sendgrid') {
    const response = await fetchImpl('https://api.sendgrid.com/v3/mail/send', {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.email.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        personalizations: [{ to: [{ email: message.to }] }],
        from: { email: config.email.sender },
        subject: message.subject,
        content: [{ type: 'text/plain', value: message.text }],
        attachments: message.attachments?.map(({ name, content }) => ({
          filename: name, content, type: 'application/pdf', disposition: 'attachment',
        })),
      }),
    });
    if (!response.ok) throw new Error(`SendGrid send failed with status ${response.status}.`);
    return { id: response.headers.get('x-message-id') ?? `sendgrid-${Date.now()}` };
  }
  if (config.email.kind !== 'graph') throw new Error('Email transport is not configured for sending.');
  const token = await graphToken(config.email, fetchImpl);
  const response = await fetchImpl(
    `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(config.email.sender)}/sendMail`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: { subject: message.subject, body: { contentType: 'Text', content: message.text },
           toRecipients: [{ emailAddress: { address: message.to } }],
           attachments: message.attachments?.map(({ name, content }) => ({
             '@odata.type': '#microsoft.graph.fileAttachment', name, contentType: 'application/pdf', contentBytes: content,
           })) },
        saveToSentItems: false,
      }),
    });
  if (!response.ok) throw new Error(`Graph send failed with status ${response.status}.`);
  return { id: response.headers.get('request-id') ?? `graph-${Date.now()}` };
}

// Twilio's Messages endpoint speaks both SMS and WhatsApp; WhatsApp numbers are
// prefixed with whatsapp: and outbound copy outside the 24h window needs an
// approved template on the Twilio side.
async function twilioMessage(config: { accountSid: string; authToken: string },
    message: { to: string; from: string; body: string }, fetchImpl: FetchLike) {
  const response = await fetchImpl(
    `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(config.accountSid)}/Messages.json`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${config.accountSid}:${config.authToken}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ To: message.to, From: message.from, Body: message.body }).toString(),
    });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { code?: number; message?: string };
    const detail = payload.code ? `code ${payload.code}: ${payload.message ?? ''}` : '';
    throw new Error(`Twilio send failed with status ${response.status}${detail ? ` (${detail})` : ''}.`);
  }
  const payload = await response.json() as { sid?: string };
  if (!payload.sid) throw new Error('Twilio response did not include a message sid.');
  return { id: payload.sid };
}

export async function sendWhatsApp(config: TransportConfig, message: { to: string; text: string },
    fetchImpl: FetchLike = fetch) {
  if (config.whatsapp.kind === 'twilio') {
    const to = message.to.startsWith('whatsapp:') ? message.to : `whatsapp:${message.to}`;
    return twilioMessage(config.whatsapp, { to, from: config.whatsapp.from, body: message.text }, fetchImpl);
  }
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

export async function sendSms(config: TransportConfig, message: { to: string; text: string },
    fetchImpl: FetchLike = fetch) {
  if (config.sms.kind !== 'twilio') throw new Error('SMS transport is not configured for sending.');
  return twilioMessage(config.sms, { to: message.to, from: config.sms.from, body: message.text }, fetchImpl);
}

export async function runNotificationWorker(input: {
  db: Queryable; config: TransportConfig; limit?: number; dryRun?: boolean;
  codeKey?: Buffer | null; log?: Pick<Console, 'error' | 'warn'>;
}) {
  const { db, config, dryRun = false, codeKey = null } = input;
  const log = input.log ?? console;
  const limit = Math.min(100, Math.max(1, input.limit ?? 20));
  const claimed = await db.query('SELECT * FROM moil.claim_notification_jobs($1)', [limit]) as { rows: ClaimedJob[] };
  const result = { claimed: claimed.rows.length, sent: 0, simulated: 0, skipped: 0, failed: 0 };

  const finish = async (job: ClaimedJob, status: string, error?: string, providerId?: string) => {
    await db.query('SELECT moil.finish_notification_job($1,$2,$3,$4)',
      [job.delivery_id, status, error ?? null, providerId ?? null]);
  };

  for (const job of claimed.rows) {
    const transport = job.channel === 'email' ? config.email : job.channel === 'sms' ? config.sms : config.whatsapp;
    try {
      if (!job.recipient) {
        await finish(job, 'skipped', 'no_recipient');
        result.skipped += 1;
        continue;
      }
      if (dryRun || transport.kind === 'dry-run') {
        await finish(job, 'simulated', undefined, 'dry-run');
        result.simulated += 1;
        continue;
      }
      if (transport.kind === 'disabled') {
        await finish(job, 'skipped', 'transport_disabled');
        result.skipped += 1;
        continue;
      }
      // A code message is only useful with its code. Unseal it now, at send time:
      // the sealed bytes ride on the delivery, and the plaintext never at rest.
      if (job.event === 'ticket.code_issued') {
        const sealed = job.code_seal ? Buffer.from(job.code_seal as Uint8Array) : null;
        if (!codeKey || !sealed || job.code_generation == null) {
          await finish(job, 'skipped', 'code_unavailable');
          result.skipped += 1;
          continue;
        }
        try {
          job.detail = { ...job.detail, otp: openCode(codeKey, String(job.entity_id), job.code_generation, sealed) };
        } catch {
          await finish(job, 'skipped', 'code_unavailable');
          result.skipped += 1;
          continue;
        }
      }
      const message = renderNotification(job);
      if (job.channel === 'email') {
        let text = message.body;
        let attachments: EmailAttachment[] | undefined;
        if (job.event === 'station.collection_posted') {
          const { rows: [details] } = await db.query('SELECT * FROM moil.collection_email_document_details($1)',
            [job.delivery_id]) as { rows: (CollectionDocumentDetails & { collectionId: string; sealed: Buffer | null })[] };
          if (!details) throw new Error('Collection documents are unavailable for this delivery.');
          let media: CollectionMedia | undefined;
          if (details.sealed && codeKey) {
            try {
              media = collectionMedia(openCollectionEvidence(codeKey, details.collectionId, Buffer.from(details.sealed)));
            } catch {
              // The text certificate still carries the evidence hashes.
            }
          }
          attachments = (['certificate', 'invoice'] as const).map((kind) => {
            const { number, pdf } = collectionDocument(details, kind, undefined, media);
            return { name: `${number}.pdf`, content: pdf.toString('base64') };
          });
          text += '\n\nYour collection certificate and statement are attached as PDFs.';
        }
        const sent = await sendEmail(config, { to: job.recipient, subject: message.subject, text, attachments });
        await finish(job, 'sent', undefined, sent.id);
        result.sent += 1;
      } else if (job.channel === 'sms') {
        // Trial Twilio accounts reject custom bodies (572006) but accept their
        // predefined templates. When an order template is configured, order
        // messages ride it; everything else keeps rendered text (post-upgrade).
        const orderTemplate = config.sms.kind === 'twilio' ? config.sms.orderTemplate : undefined;
        const useOrderTemplate = orderTemplate
          && (job.event === 'ticket.booked' || job.event === 'ticket.code_issued');
        const sent = await sendSms(config, { to: job.recipient,
          text: useOrderTemplate ? orderTemplate : `${message.subject}\n\n${message.body}` });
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
  codeKey?: Buffer | null; log?: Pick<Console, 'error' | 'warn'>;
}) {
  const log = input.log ?? console;
  const intervalMs = input.intervalMs ?? 30_000;
  if (!Number.isInteger(intervalMs) || intervalMs < 1 || intervalMs > 2_147_483_647) {
    throw new Error('Invalid MOIL_NOTIFICATION_INTERVAL_MS.');
  }
  const paused = !input.dryRun && input.config.email.kind === 'disabled'
    && input.config.whatsapp.kind === 'disabled' && input.config.sms.kind === 'disabled';
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tick = async () => {
    if (paused) return;
    try {
      await runNotificationWorker({ db: input.db, config: input.config, limit: input.limit, dryRun: input.dryRun, codeKey: input.codeKey, log });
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
