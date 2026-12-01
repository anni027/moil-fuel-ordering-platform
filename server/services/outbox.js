import { config } from '../config.js';
import { events } from '../events.js';
import { readStored } from '../files.js';
import { sendMail } from '../mail.js';
import { uid, nowIso } from '../lib.js';
import { buildDeliveryPdf } from './deliveryPdf.js';
import { getOrder } from './orders.js';
import { getInvoice } from './finance.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n) => 'ZMK ' + Number(n || 0).toLocaleString('en-ZM', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const when = (s) => new Date(s).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Africa/Lusaka' });
const BACKOFF_MIN = [1, 5, 15, 60, 240, 720];
const MAX_ATTEMPTS = BACKOFF_MIN.length;
const INLINE_LIMIT = 1.2 * 1024 * 1024;
const ADMIN = { role: 'admin' };

export function queueEmail(db, { kind, ref = null, to, cc = [], subject, html, attachments = [] }) {
  const id = uid('EML');
  db.prepare('INSERT INTO email_outbox(id,kind,ref,to_addr,cc_addr,subject,html,attachments,status,next_attempt_at,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, kind, ref, [].concat(to).join(','), [].concat(cc).filter(Boolean).join(','), subject, html, JSON.stringify(attachments), 'pending', nowIso(), nowIso());
  events.emit('mail');
  return id;
}

const frame = (title, inner) => `<div style="font-family:Segoe UI,Arial,sans-serif;max-width:640px;margin:auto;color:#1b1b2f"><div style="background:#12104a;color:#fff;padding:16px 20px;border-bottom:4px solid #ff4f00"><b style="font-size:16px">MOIL Energies Zambia</b><div style="font-size:12px;opacity:.8">${esc(title)}</div></div><div style="padding:20px;border:1px solid #e4e4ee;border-top:0">${inner}</div><div style="font-size:11px;color:#777;padding:10px 4px">${esc(config.company.name)} | ${esc(config.company.address)} | ${esc(config.company.email)}<br>This is an automated message. Please do not reply with payment details.</div></div>`;
const kv = (rows) => `<table style="border-collapse:collapse;width:100%;font-size:14px">${rows.map(([k, v]) => `<tr><td style="padding:5px 8px;color:#666;width:38%;border-bottom:1px solid #f0f0f7">${esc(k)}</td><td style="padding:5px 8px;border-bottom:1px solid #f0f0f7"><b>${esc(v)}</b></td></tr>`).join('')}</table>`;

// Completion email: order details, pump reading photo, driver signature, and the delivery receipt + invoice PDF.
export function enqueueCompletion(db, orderId) {
  if (db.prepare("SELECT 1 FROM email_outbox WHERE kind = 'order_completed' AND ref = ?").get(orderId)) return null;
  const order = getOrder(db, ADMIN, orderId);
  if (order.status !== 'Collected') return null;
  const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(order.customerId);
  const proof = db.prepare('SELECT * FROM delivery_proofs WHERE order_id = ?').get(orderId);
  const inv = order.invoiceId ? getInvoice(db, order.invoiceId) : null;
  const creator = db.prepare('SELECT email FROM users WHERE id = (SELECT created_by FROM orders WHERE id = ?)').get(orderId);
  const to = [...new Set([customer?.email, creator?.email].filter(Boolean).map((e) => e.toLowerCase()))];
  if (!to.length) return null;
  const attachments = [{ type: 'pdf', name: `Delivery-receipt-${orderId}.pdf` }];
  let imgs = '';
  if (proof) {
    const sizes = [proof.pump_sha, proof.sign_sha].reduce((a, s) => { try { return a + readStored(s).length; } catch { return a; } }, 0);
    if (sizes <= INLINE_LIMIT) {
      attachments.push({ type: 'image', sha: proof.pump_sha, mime: proof.pump_mime, name: 'pump-reading.jpg', cid: 'pump' }, { type: 'image', sha: proof.sign_sha, mime: 'image/png', name: 'driver-signature.png', cid: 'sign' });
      imgs = `<h3 style="margin:18px 0 6px">Pump reading</h3><img src="cid:pump" alt="Pump reading" style="max-width:100%;border:1px solid #ddd;border-radius:6px"><h3 style="margin:18px 0 6px">Driver signature</h3><div style="background:#fff"><img src="cid:sign" alt="Driver signature" style="max-width:320px;border:1px solid #ddd;border-radius:6px"></div><div style="font-size:12px;color:#666">Signed by ${esc(proof.signer_name)} on ${esc(when(proof.signed_at))}</div>`;
    } else imgs = '<p style="color:#666">The pump reading photo and signature are included in the attached PDF.</p>';
  }
  const rows = [['Order No.', order.id], ['Collected at', `${order.plantName} on ${when(order.collectedAt)}`], ['Product', `${order.product}, ${Number(order.qty).toLocaleString('en-ZM')} L`], ['Vehicle', order.vehicles.map((v) => `${v.vehicleNo} (${v.driverName})`).join('; ')]];
  if (proof) rows.push(['Metered litres', `${Number(proof.dispensed).toLocaleString('en-ZM')} L (meter ${proof.meter_open} to ${proof.meter_close})`]);
  if (inv) rows.push(['Invoice no.', inv.id], ['Amount (incl. VAT)', money(inv.gross)], ['Due date', inv.dueDate]);
  const note = proof?.discrepancy ? `<p style="background:#fff3d6;padding:8px 10px;border-radius:6px">Variance noted at the station: ${esc(proof.discrepancy_note)}</p>` : '';
  const link = config.publicUrl ? `<p><a href="${esc(config.publicUrl)}/#/invoices">Open your account</a></p>` : '';
  const html = frame(`Order ${order.id} completed`, `<h2 style="margin:0 0 4px">Your fuel has been collected</h2><p style="margin:0 0 14px;color:#555">${esc(customer?.company)}: the order below was released after OTP verification and the driver signed for it.</p>${kv(rows)}${note}${imgs}<p style="margin-top:16px">The delivery receipt and tax invoice are attached as a PDF for your records.</p>${link}`);
  return queueEmail(db, { kind: 'order_completed', ref: orderId, to, cc: config.mail.adminCopy ? [config.mail.adminCopy] : [], subject: `Order ${order.id} completed: ${Number(order.qty).toLocaleString('en-ZM')} L ${order.product} collected`, html, attachments });
}

async function resolveAttachments(db, row) {
  const out = [];
  for (const a of JSON.parse(row.attachments || '[]')) {
    if (a.type === 'image') out.push({ name: a.name, mime: a.mime, bytes: readStored(a.sha), cid: a.cid });
    else if (a.type === 'pdf') {
      const order = getOrder(db, ADMIN, row.ref);
      const proofRow = db.prepare('SELECT * FROM delivery_proofs WHERE order_id = ?').get(row.ref);
      const proof = proofRow && { meterOpen: proofRow.meter_open, meterClose: proofRow.meter_close, dispensed: proofRow.dispensed, expected: proofRow.expected, discrepancy: proofRow.discrepancy, discrepancyNote: proofRow.discrepancy_note, signerName: proofRow.signer_name, signedAt: proofRow.signed_at, pumpSha: proofRow.pump_sha, signSha: proofRow.sign_sha };
      const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(order.customerId);
      out.push({ name: a.name, mime: 'application/pdf', bytes: await buildDeliveryPdf({ order, invoice: order.invoiceId ? getInvoice(db, order.invoiceId) : null, proof, customer }) });
    }
  }
  return out;
}

export async function processOutbox(db, now = new Date()) {
  const rows = db.prepare("SELECT * FROM email_outbox WHERE status = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= ?) ORDER BY created_at LIMIT 10").all(now.toISOString());
  let sent = 0;
  for (const r of rows) {
    try {
      const r2 = await sendMail({ to: r.to_addr.split(','), cc: r.cc_addr ? r.cc_addr.split(',') : [], subject: r.subject, html: r.html, attachments: await resolveAttachments(db, r) });
      db.prepare("UPDATE email_outbox SET status = 'sent', sent_at = ?, provider = ?, attempts = attempts + 1, last_error = NULL WHERE id = ?").run(nowIso(), r2.provider, r.id);
      sent++;
    } catch (e) {
      const attempts = r.attempts + 1;
      const dead = e.permanent || attempts >= MAX_ATTEMPTS;
      db.prepare('UPDATE email_outbox SET status = ?, attempts = ?, last_error = ?, next_attempt_at = ? WHERE id = ?')
        .run(dead ? 'failed' : 'pending', attempts, String(e.message).slice(0, 400), new Date(now.getTime() + BACKOFF_MIN[Math.min(attempts - 1, MAX_ATTEMPTS - 1)] * 60000).toISOString(), r.id);
      if (dead) { const { raiseAlert } = await import('../alerts.js'); raiseAlert(db, 'critical', 'email_failed', `Email "${r.subject}" to ${r.to_addr} could not be sent: ${e.message}`); }
    }
  }
  return sent;
}

export const listOutbox = (db, { status } = {}) =>
  db.prepare(`SELECT id,kind,ref,to_addr,cc_addr,subject,status,attempts,last_error,sent_at,provider,created_at,next_attempt_at FROM email_outbox ${status ? 'WHERE status = ?' : ''} ORDER BY created_at DESC LIMIT 200`).all(...(status ? [status] : []))
    .map((r) => ({ id: r.id, kind: r.kind, ref: r.ref, to: r.to_addr, cc: r.cc_addr, subject: r.subject, status: r.status, attempts: r.attempts, lastError: r.last_error, sentAt: r.sent_at, provider: r.provider, createdAt: r.created_at, nextAttemptAt: r.next_attempt_at }));
// For the Admin preview only: inline images (cid:) are swapped for data URLs so the preview shows what the customer sees. The stored email is untouched.
export function getOutboxHtml(db, id) {
  const r = db.prepare('SELECT html, subject, to_addr, attachments FROM email_outbox WHERE id = ?').get(id);
  if (!r) return r;
  let html = r.html;
  for (const a of JSON.parse(r.attachments || '[]')) {
    if (a.type !== 'image' || !a.cid) continue;
    try { html = html.split(`cid:${a.cid}`).join(`data:${a.mime};base64,${readStored(a.sha).toString('base64')}`); } catch { /* image missing: leave the placeholder */ }
  }
  return { html, subject: r.subject, to_addr: r.to_addr };
}
export function retryEmail(db, id) {
  const x = db.prepare("UPDATE email_outbox SET status = 'pending', next_attempt_at = ?, attempts = 0 WHERE id = ? AND status IN ('failed','pending')").run(nowIso(), id);
  events.emit('mail');
  return x.changes === 1;
}
// Safety net: any collected order that has no completion email yet (for example the app restarted mid-request) gets one.
export function sweepCompletions(db) {
  const since = new Date(Date.now() - 3 * 86400000).toISOString();
  let n = 0;
  for (const o of db.prepare("SELECT id FROM orders WHERE status = 'Collected' AND collected_at > ? AND EXISTS (SELECT 1 FROM delivery_proofs WHERE order_id = orders.id) AND NOT EXISTS (SELECT 1 FROM email_outbox WHERE kind = 'order_completed' AND ref = orders.id)").all(since)) if (enqueueCompletion(db, o.id)) n++;
  return n;
}
