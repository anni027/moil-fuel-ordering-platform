import { config } from './config.js';

// Drivers behind one function:
//  graph    : Microsoft 365 via the Microsoft Graph sendMail API (app-only, client credentials).
//  brevo    : Brevo transactional email API (API key + verified sender).
//  sendgrid : SendGrid v3 Mail Send API (API key + verified sender).
//  outbox   : test driver. Nothing leaves the server; messages stay in the outbox where Admin can preview them.
let tokenCache = { token: '', exp: 0 };
async function graphToken() {
  if (tokenCache.token && tokenCache.exp > Date.now() + 60000) return tokenCache.token;
  const m = config.mail;
  const res = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(m.tenant)}/oauth2/v2.0/token`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: m.clientId, client_secret: m.clientSecret, scope: 'https://graph.microsoft.com/.default', grant_type: 'client_credentials' }),
    signal: AbortSignal.timeout(15000),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(`Microsoft sign-in failed: ${j.error_description?.split('\r')[0] || res.status}`), { permanent: res.status === 400 || res.status === 401 });
  tokenCache = { token: j.access_token, exp: Date.now() + (j.expires_in || 3000) * 1000 };
  return tokenCache.token;
}

async function sendBrevo(msg) {
  const m = config.mail;
  if (!m.brevoKey || !m.sender) throw Object.assign(new Error('Brevo mail configuration is incomplete (BREVO_API_KEY and MAIL_SENDER required)'), { permanent: true });
  const body = {
    sender: { email: m.sender },
    to: msg.to.map((email) => ({ email })),
    ...(msg.cc?.length ? { cc: msg.cc.map((email) => ({ email })) } : {}),
    subject: msg.subject,
    htmlContent: msg.html,
    ...(msg.attachments?.length ? {
      attachment: msg.attachments.map((a) => ({ name: a.name, content: a.bytes.toString('base64') })),
    } : {}),
  };
  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': m.brevoKey, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(`Brevo ${res.status}: ${j.message || res.statusText}`), { permanent: [400, 401, 403, 404].includes(res.status) });
  return { provider: 'brevo', delivered: true, messageId: j.messageId };
}

async function sendSendGrid(msg) {
  const m = config.mail;
  if (!m.sendgridKey || !m.sender) throw Object.assign(new Error('SendGrid mail configuration is incomplete (SENDGRID_API_KEY and MAIL_SENDER required)'), { permanent: true });
  const body = {
    personalizations: [{
      to: msg.to.map((email) => ({ email })),
      ...(msg.cc?.length ? { cc: msg.cc.map((email) => ({ email })) } : {}),
    }],
    from: { email: m.sender },
    subject: msg.subject,
    content: [{ type: 'text/html', value: msg.html }],
    ...(msg.attachments?.length ? {
      attachments: msg.attachments.map((a) => ({
        content: a.bytes.toString('base64'),
        filename: a.name,
        type: a.mime,
        disposition: a.cid ? 'inline' : 'attachment',
        ...(a.cid ? { content_id: a.cid } : {}),
      })),
    } : {}),
  };
  const res = await fetch('https://api.sendgrid.com/v3/mail/send', {
    method: 'POST',
    headers: { authorization: `Bearer ${m.sendgridKey}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    throw Object.assign(new Error(`SendGrid ${res.status}: ${j.errors?.[0]?.message || res.statusText}`), { permanent: [400, 401, 403, 404, 413].includes(res.status) });
  }
  return { provider: 'sendgrid', delivered: true, messageId: res.headers.get('x-message-id') || undefined };
}

// msg: { to: string[], cc?: string[], subject, html, attachments?: [{ name, mime, bytes: Buffer, cid?: string }] }
export async function sendMail(msg) {
  if (config.mail.driver === 'brevo') return sendBrevo(msg);
  if (config.mail.driver === 'sendgrid') return sendSendGrid(msg);
  if (config.mail.driver !== 'graph') return { provider: 'test-outbox', delivered: false };
  const token = await graphToken();
  const body = {
    message: {
      subject: msg.subject,
      body: { contentType: 'HTML', content: msg.html },
      toRecipients: msg.to.map((a) => ({ emailAddress: { address: a } })),
      ccRecipients: (msg.cc || []).map((a) => ({ emailAddress: { address: a } })),
      attachments: (msg.attachments || []).map((a) => ({
        '@odata.type': '#microsoft.graph.fileAttachment', name: a.name, contentType: a.mime, contentBytes: a.bytes.toString('base64'),
        ...(a.cid ? { isInline: true, contentId: a.cid } : {}),
      })),
    },
    saveToSentItems: true,
  };
  const res = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(config.mail.sender)}/sendMail`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30000),
  });
  if (res.status === 401) tokenCache = { token: '', exp: 0 };
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    throw Object.assign(new Error(`Microsoft Graph ${res.status}: ${j.error?.message || res.statusText}`), { permanent: [400, 403, 404, 413].includes(res.status) });
  }
  return { provider: 'microsoft-graph', delivered: true };
}
export const mailDriver = () => config.mail.driver;

// WhatsApp Business Cloud API. 'outbox' driver records the message without delivering (demo / not configured).
export async function sendWhatsApp({ to, text }) {
  if (config.whatsapp.driver !== 'cloud') return { provider: 'demo-whatsapp', delivered: false };
  const phone = String(to || '').replace(/[^\d]/g, '');
  if (!phone) throw Object.assign(new Error('No WhatsApp number on file'), { permanent: true });
  const res = await fetch(`https://graph.facebook.com/${config.whatsapp.apiVersion}/${encodeURIComponent(config.whatsapp.phoneId)}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${config.whatsapp.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to: phone, type: 'text', text: { preview_url: false, body: text } }),
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    throw Object.assign(new Error(`WhatsApp ${res.status}: ${j.error?.message || res.statusText}`), { permanent: [400, 401, 403, 404].includes(res.status) });
  }
  return { provider: 'whatsapp-cloud', delivered: true };
}
export const whatsappDriver = () => config.whatsapp.driver;
