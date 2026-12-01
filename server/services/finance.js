import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from '../config.js';
import { audit, actorOf } from '../audit.js';
import { events } from '../events.js';
import { bad, conflict, notFound, forbidden, nowIso, round2, nextSeq, todayLusaka, addDays, daysBetween, num, str } from '../lib.js';
import { priceLine, ratesFor } from './pricing.js';
import { creditPosition } from './credit.js';

const yearOf = (iso) => todayLusaka(new Date(iso)).slice(0, 4);
const prefixOf = (plantCode) => String(plantCode).split('-')[0];

// ---------------------------------------------------------------------------------------------
// Invoices (auto-generated when an OTP-verified collection is confirmed)
// ---------------------------------------------------------------------------------------------
export function issueInvoice(db, order, { actor, otpMask = '', issuedAt = nowIso(), actorUserId = null } = {}) {
  const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(order.customer_id);
  // Rates and VAT treatment are locked on the order at creation, so invoice gross == amount reserved.
  const price = priceLine(order.qty, order.bulk_rate, order.pump_rate, { vat_rate: order.vat_rate, vat_inclusive: !!order.vat_inclusive });
  const vehicles = JSON.parse(order.vehicles);
  const year = yearOf(issuedAt);
  const id = `INV-${prefixOf(order.plant_code)}-${year}-${String(nextSeq(db, `invoice:${year}`)).padStart(6, '0')}`;
  const day = todayLusaka(new Date(issuedAt));
  db.prepare(
    `INSERT INTO invoices(id,order_id,customer_id,plant_code,station_name,issued_at,due_date,product,qty,bulk_rate,pump_rate,net,vat,gross,vat_rate,vat_inclusive,discount_saved,truck,driver,otp_mask,otp_verified_at,created_by)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(id, order.id, order.customer_id, order.plant_code, order.station_name, issuedAt, addDays(day, customer.payment_terms_days), order.product, order.qty,
    order.bulk_rate, order.pump_rate, price.net, price.vat, price.gross, price.vatRate, price.vatInclusive ? 1 : 0, price.discountSaved,
    vehicles.map((v) => v.vehicleNo).join(', '), vehicles.map((v) => `${v.driverName} (${v.driverNo})`).join(', '), otpMask, issuedAt, actorUserId);
  if (actor) audit(db, actor, 'invoice.generated', 'invoice', id, { orderId: order.id, gross: price.gross, vat: price.vat });
  return db.prepare('SELECT * FROM invoices WHERE id = ?').get(id);
}

export const invoiceToApi = (i) => ({
  id: i.id, orderId: i.order_id, customerId: i.customer_id, company: i.company, plantCode: i.plant_code,
  plantName: i.plant_name, stationName: i.station_name, issuedAt: i.issued_at, dueDate: i.due_date, product: i.product, qty: i.qty,
  bulkRate: i.bulk_rate, pumpRate: i.pump_rate, net: i.net, vat: i.vat, gross: i.gross, vatRate: i.vat_rate, vatInclusive: !!i.vat_inclusive,
  discountSaved: i.discount_saved, truck: i.truck, driver: i.driver, otpMask: i.otp_mask, otpVerifiedAt: i.otp_verified_at,
  paid: i.paid, balance: i.balance, status: i.status, overdueDays: i.overdueDays, bucket: i.bucket,
});

// ---------------------------------------------------------------------------------------------
// Receivables. Approved payments are applied to the oldest invoices first (FIFO). Any excess stays
// as the customer's unapplied credit. Nothing is stored, so it can never drift from the source rows.
// ---------------------------------------------------------------------------------------------
export const BUCKETS = ['Current', '1-30', '31-60', '61-90', '90+'];
const bucketFor = (balance, due, asOf) => {
  if (balance <= 0.004) return '';
  const d = daysBetween(due, asOf);
  if (d <= 0) return 'Current';
  if (d <= 30) return '1-30';
  if (d <= 60) return '31-60';
  if (d <= 90) return '61-90';
  return '90+';
};

export function arInvoices(db, { customerId = null, asOf = todayLusaka() } = {}) {
  const w = customerId ? 'WHERE i.customer_id = ?' : '';
  const args = customerId ? [customerId] : [];
  const inv = db.prepare(
    `SELECT i.*, c.company, s.name AS plant_name FROM invoices i
       JOIN customers c ON c.id = i.customer_id LEFT JOIN stations s ON s.id = i.plant_code ${w} ORDER BY i.issued_at, i.id`,
  ).all(...args);
  const remaining = {};
  for (const r of db.prepare(`SELECT customer_id, SUM(amount) t FROM payments WHERE status='Approved' ${customerId ? 'AND customer_id = ?' : ''} GROUP BY customer_id`).all(...args))
    remaining[r.customer_id] = r.t;
  const out = inv.map((i) => {
    const avail = remaining[i.customer_id] || 0;
    const paid = round2(Math.min(avail, i.gross));
    remaining[i.customer_id] = round2(avail - paid);
    const balance = round2(i.gross - paid);
    const status = balance <= 0.004 ? 'Paid' : paid > 0 ? 'Part paid' : 'Unpaid';
    const overdueDays = balance > 0.004 && i.due_date < asOf ? daysBetween(i.due_date, asOf) : 0;
    return { ...i, paid, balance, status, overdueDays, bucket: bucketFor(balance, i.due_date, asOf) };
  });
  return { invoices: out, unapplied: remaining };
}

export function listInvoices(db, { customerId, status, from, to, q, limit = 500 } = {}) {
  let { invoices } = arInvoices(db, { customerId });
  if (status === 'Overdue') invoices = invoices.filter((i) => i.overdueDays > 0);
  else if (status && status !== 'All') invoices = invoices.filter((i) => i.status === status);
  if (from) invoices = invoices.filter((i) => todayLusaka(new Date(i.issued_at)) >= from);
  if (to) invoices = invoices.filter((i) => todayLusaka(new Date(i.issued_at)) <= to);
  if (q) {
    const needle = String(q).toLowerCase();
    invoices = invoices.filter((i) => `${i.id} ${i.order_id} ${i.company} ${i.truck}`.toLowerCase().includes(needle));
  }
  return invoices.sort((a, b) => b.issued_at.localeCompare(a.issued_at)).slice(0, limit).map(invoiceToApi);
}

export function getInvoice(db, id, customerId = null) {
  const { invoices } = arInvoices(db, { customerId });
  const i = invoices.find((x) => x.id === id);
  if (!i) throw notFound('Invoice not found');
  const order = db.prepare('SELECT id, reference, collection_date AS collectionDate, location FROM orders WHERE id = ?').get(i.order_id);
  return { ...invoiceToApi(i), order, seller: config.company, customer: db.prepare('SELECT id, company, contact, email, phone, location FROM customers WHERE id = ?').get(i.customer_id) };
}

// ---------------------------------------------------------------------------------------------
// Payments (proof of payment upload -> Admin approval -> receipt -> credit increase)
// ---------------------------------------------------------------------------------------------
function sniff(buf) {
  if (buf.length > 4 && buf.subarray(0, 4).toString('latin1') === '%PDF') return 'application/pdf';
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  return null;
}
export const MAX_PROOF_BYTES = 5 * 1024 * 1024;

export function storeProof(buf) {
  if (!buf || !buf.length) throw bad('Attach the proof of payment (PDF, PNG or JPG)');
  if (buf.length > MAX_PROOF_BYTES) throw bad('Proof of payment is too large (max 5 MB)');
  const mime = sniff(buf); // judge by content, never by the filename or declared type
  if (!mime) throw bad('Proof of payment must be a PDF, PNG or JPG file');
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  const dir = path.join(config.uploadsDir, 'proofs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, sha);
  if (!fs.existsSync(file)) fs.writeFileSync(file, buf, { mode: 0o600 });
  events.emit('upload', sha);
  return { sha, mime, size: buf.length };
}

export function createPayment(db, req, body, file) {
  const u = req.user;
  const amount = round2(num(body.amount, { min: 0.01, max: 1_000_000_000, label: 'Amount' }));
  const reference = str(body.reference, { min: 3, max: 80, label: 'Payment reference' });
  const description = str(body.description, { max: 300 });
  const date = str(body.date || todayLusaka(), { max: 10, label: 'Payment date', pattern: /^\d{4}-\d{2}-\d{2}$/ });
  if (date > todayLusaka()) throw bad('Payment date cannot be in the future');
  const proofName = str(file?.originalname || 'proof', { max: 120 }).replace(/[^\w.\- ]+/g, '_');
  const dup = db.prepare(`SELECT id FROM payments WHERE customer_id = ? AND lower(reference) = lower(?) AND status <> 'Rejected'`).get(u.customer_id, reference);
  if (dup) throw conflict(`A payment with reference "${reference}" already exists (${dup.id})`);
  const proof = storeProof(file?.buffer);
  const id = db.transaction(() => {
    const year = todayLusaka().slice(0, 4);
    const key = `payment:${year}`;
    if (!db.prepare('SELECT 1 FROM counters WHERE id = ?').get(key)) db.prepare('INSERT INTO counters(id,value) VALUES (?,1000)').run(key);
    const pid = `PAY-${year}-${nextSeq(db, key)}`;
    db.prepare(
      `INSERT INTO payments(id,customer_id,date,amount,reference,description,status,proof_name,proof_sha256,proof_mime,proof_size,submitted_by,created_at)
       VALUES (?,?,?,?,?,?,'Pending Approval',?,?,?,?,?,?)`,
    ).run(pid, u.customer_id, date, amount, reference, description, proofName, proof.sha, proof.mime, proof.size, u.id, nowIso());
    audit(db, actorOf(req), 'payment.uploaded', 'payment', pid, { amount, reference, proofSha256: proof.sha });
    return pid;
  })();
  return getPayment(db, id, u.customer_id);
}

const paymentSelect = `SELECT p.*, c.company, su.name AS submitted_by_name, au.name AS approved_by_name
  FROM payments p JOIN customers c ON c.id = p.customer_id
  LEFT JOIN users su ON su.id = p.submitted_by LEFT JOIN users au ON au.id = p.approved_by`;
const paymentToApi = (p) => ({
  id: p.id, customerId: p.customer_id, company: p.company, date: p.date, amount: p.amount, reference: p.reference, description: p.description,
  status: p.status, proofName: p.proof_name, hasProof: !!p.proof_sha256, submittedBy: p.submitted_by_name, approvedBy: p.approved_by_name,
  approvedAt: p.approved_at, rejectReason: p.reject_reason, litresEquiv: p.litres_equiv, receiptId: p.receipt_id, createdAt: p.created_at,
});

export function getPayment(db, id, customerId = null) {
  const p = db.prepare(`${paymentSelect} WHERE p.id = ? ${customerId ? 'AND p.customer_id = ?' : ''}`).get(...(customerId ? [id, customerId] : [id]));
  if (!p) throw notFound('Payment not found');
  return paymentToApi(p);
}
export function listPayments(db, { customerId, status } = {}) {
  const where = [];
  const args = [];
  if (customerId) { where.push('p.customer_id = ?'); args.push(customerId); }
  if (status && status !== 'All') { where.push('p.status = ?'); args.push(status); }
  return db.prepare(`${paymentSelect} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY p.created_at DESC LIMIT 500`).all(...args).map(paymentToApi);
}

export function readProof(db, id, customerId = null) {
  const p = db.prepare(`SELECT * FROM payments WHERE id = ? ${customerId ? 'AND customer_id = ?' : ''}`).get(...(customerId ? [id, customerId] : [id]));
  if (!p || !p.proof_sha256) throw notFound('Proof not found');
  const file = path.join(config.uploadsDir, 'proofs', p.proof_sha256);
  if (!fs.existsSync(file)) throw notFound('Proof file is missing from storage (restore from backup)');
  return { buf: fs.readFileSync(file), mime: p.proof_mime, name: p.proof_name };
}

export function approvePayment(db, req, id) {
  const admin = req.user;
  const result = db.transaction(() => {
    const p = db.prepare('SELECT * FROM payments WHERE id = ?').get(id);
    if (!p) throw notFound('Payment not found');
    if (p.status !== 'Pending Approval') throw conflict(`Payment is already ${p.status}`);
    if (p.submitted_by === admin.id) throw forbidden('You cannot approve a payment you submitted');
    const dieselRate = ratesFor(db, p.customer_id, 'Diesel').bulk;
    const litres = round2(p.amount / dieselRate);
    // Apply to the oldest open invoices first (receipt snapshot)
    const { invoices } = arInvoices(db, { customerId: p.customer_id });
    let rem = p.amount;
    const allocations = [];
    for (const i of invoices) {
      if (rem <= 0.004) break;
      if (i.balance > 0.004) {
        const a = round2(Math.min(rem, i.balance));
        allocations.push({ invoice: i.id, applied: a });
        rem = round2(rem - a);
      }
    }
    if (rem > 0.004) allocations.push({ invoice: null, applied: rem, note: 'Unapplied credit (prepayment)' });
    const invoiced = db.prepare('SELECT COALESCE(SUM(gross),0) t FROM invoices WHERE customer_id = ?').get(p.customer_id).t;
    const paidBefore = db.prepare("SELECT COALESCE(SUM(amount),0) t FROM payments WHERE customer_id = ? AND status = 'Approved'").get(p.customer_id).t;
    const balanceAfter = round2(invoiced - paidBefore - p.amount); // negative = customer is in credit
    const year = yearOf(nowIso());
    const rid = `RCT-${year}-${String(nextSeq(db, `receipt:${year}`)).padStart(6, '0')}`;
    db.prepare('INSERT INTO receipts(id,payment_id,customer_id,amount,issued_at,approved_by,reference,allocations,balance_after) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(rid, p.id, p.customer_id, p.amount, nowIso(), admin.id, p.reference, JSON.stringify(allocations), balanceAfter);
    db.prepare("UPDATE payments SET status = 'Approved', approved_by = ?, approved_at = ?, litres_equiv = ?, receipt_id = ?, reject_reason = '' WHERE id = ?")
      .run(admin.id, nowIso(), litres, rid, p.id);
    audit(db, actorOf(req), 'payment.approved', 'payment', p.id, { amount: p.amount, litresEquiv: litres, receipt: rid, customer: p.customer_id });
    audit(db, actorOf(req), 'credit.increased', 'customer', p.customer_id, { zmk: p.amount, litres, via: p.id });
    return rid;
  })();
  return { payment: getPayment(db, id), receiptId: result };
}

export function rejectPayment(db, req, id, reason) {
  const why = str(reason, { min: 3, max: 300, label: 'Reject reason' });
  db.transaction(() => {
    const p = db.prepare('SELECT * FROM payments WHERE id = ?').get(id);
    if (!p) throw notFound('Payment not found');
    if (p.status !== 'Pending Approval') throw conflict(`Payment is already ${p.status}`);
    db.prepare("UPDATE payments SET status = 'Rejected', approved_by = ?, approved_at = ?, reject_reason = ? WHERE id = ?").run(req.user.id, nowIso(), why, id);
    audit(db, actorOf(req), 'payment.rejected', 'payment', id, { reason: why });
  })();
  return getPayment(db, id);
}

// ---------------------------------------------------------------------------------------------
// Receipts
// ---------------------------------------------------------------------------------------------
const receiptToApi = (r) => ({
  id: r.id, paymentId: r.payment_id, customerId: r.customer_id, company: r.company, amount: r.amount, issuedAt: r.issued_at,
  reference: r.reference, approvedBy: r.approved_by_name, allocations: JSON.parse(r.allocations), balanceAfter: r.balance_after,
});
const receiptSelect = `SELECT r.*, c.company, u.name AS approved_by_name FROM receipts r JOIN customers c ON c.id = r.customer_id LEFT JOIN users u ON u.id = r.approved_by`;
export function listReceipts(db, { customerId } = {}) {
  return db.prepare(`${receiptSelect} ${customerId ? 'WHERE r.customer_id = ?' : ''} ORDER BY r.issued_at DESC LIMIT 500`).all(...(customerId ? [customerId] : [])).map(receiptToApi);
}
export function getReceipt(db, id, customerId = null) {
  const r = db.prepare(`${receiptSelect} WHERE r.id = ? ${customerId ? 'AND r.customer_id = ?' : ''}`).get(...(customerId ? [id, customerId] : [id]));
  if (!r) throw notFound('Receipt not found');
  return { ...receiptToApi(r), seller: config.company, customer: db.prepare('SELECT id, company, contact, email, phone, location FROM customers WHERE id = ?').get(r.customer_id) };
}

// ---------------------------------------------------------------------------------------------
// Accounting overview (Admin)
// ---------------------------------------------------------------------------------------------
export function accountingOverview(db) {
  const today = todayLusaka();
  const month = today.slice(0, 7);
  const year = today.slice(0, 4);
  const { invoices, unapplied } = arInvoices(db, { asOf: today });
  const dayOf = (i) => todayLusaka(new Date(i.issued_at));
  const sum = (arr, k) => round2(arr.reduce((s, x) => s + x[k], 0));
  const mtd = invoices.filter((i) => dayOf(i).startsWith(month));
  const ytd = invoices.filter((i) => dayOf(i).startsWith(year));
  const open = invoices.filter((i) => i.balance > 0.004);
  const overdue = open.filter((i) => i.overdueDays > 0);

  const aging = Object.fromEntries(BUCKETS.map((b) => [b, 0]));
  for (const i of open) aging[i.bucket] = round2(aging[i.bucket] + i.balance);

  // last 12 months revenue and collections
  const months = [];
  const [y0, m0] = today.slice(0, 7).split('-').map(Number);
  for (let k = 11; k >= 0; k--) {
    const d = new Date(Date.UTC(y0, m0 - 1 - k, 1));
    months.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
  }
  const pays = db.prepare("SELECT date, amount FROM payments WHERE status = 'Approved'").all();
  const series = months.map((m) => ({
    month: m,
    revenue: sum(invoices.filter((i) => dayOf(i).startsWith(m)), 'gross'),
    collected: round2(pays.filter((p) => p.date.startsWith(m)).reduce((s, p) => s + p.amount, 0)),
  }));

  const byProduct = {};
  for (const i of ytd) {
    byProduct[i.product] ||= { product: i.product, litres: 0, revenue: 0, discount: 0 };
    byProduct[i.product].litres = round2(byProduct[i.product].litres + i.qty);
    byProduct[i.product].revenue = round2(byProduct[i.product].revenue + i.gross);
    byProduct[i.product].discount = round2(byProduct[i.product].discount + i.discount_saved);
  }

  const byCustomer = {};
  for (const i of invoices) {
    byCustomer[i.customer_id] ||= { customerId: i.customer_id, company: i.company, invoiced: 0, outstanding: 0, overdue: 0 };
    const c = byCustomer[i.customer_id];
    c.invoiced = round2(c.invoiced + i.gross);
    c.outstanding = round2(c.outstanding + i.balance);
    if (i.overdueDays > 0) c.overdue = round2(c.overdue + i.balance);
  }
  const customers = Object.values(byCustomer);

  const pendingP = db.prepare("SELECT COUNT(*) n, COALESCE(SUM(amount),0) t FROM payments WHERE status = 'Pending Approval'").get();
  const collectedMonth = round2(pays.filter((p) => p.date.startsWith(month)).reduce((s, p) => s + p.amount, 0));

  return {
    asOf: today,
    kpis: {
      revenueMtdGross: sum(mtd, 'gross'), revenueMtdNet: sum(mtd, 'net'), vatMtd: sum(mtd, 'vat'), litresMtd: sum(mtd, 'qty'),
      revenueYtdGross: sum(ytd, 'gross'), revenueYtdNet: sum(ytd, 'net'), vatYtd: sum(ytd, 'vat'), discountYtd: sum(ytd, 'discount_saved'),
      receivables: sum(open, 'balance'), overdue: sum(overdue, 'balance'), overdueCount: overdue.length, openCount: open.length,
      collectedMtd: collectedMonth, pendingPayments: { count: pendingP.n, amount: round2(pendingP.t) },
      customerCredit: round2(Object.values(unapplied).reduce((s, v) => s + v, 0)),
    },
    aging: BUCKETS.map((b) => ({ bucket: b, amount: aging[b], count: open.filter((i) => i.bucket === b).length })),
    series,
    byProduct: Object.values(byProduct),
    topByRevenue: [...customers].sort((a, b) => b.invoiced - a.invoiced).slice(0, 5),
    topByOutstanding: [...customers].filter((c) => c.outstanding > 0).sort((a, b) => b.outstanding - a.outstanding).slice(0, 5),
    overdueInvoices: overdue.sort((a, b) => b.overdueDays - a.overdueDays).slice(0, 10).map(invoiceToApi),
  };
}

export function customerFinanceSummary(db, customerId) {
  const { invoices, unapplied } = arInvoices(db, { customerId });
  const open = invoices.filter((i) => i.balance > 0.004);
  return {
    credit: creditPosition(db, customerId),
    receivables: round2(open.reduce((s, i) => s + i.balance, 0)),
    overdue: round2(open.filter((i) => i.overdueDays > 0).reduce((s, i) => s + i.balance, 0)),
    overdueCount: open.filter((i) => i.overdueDays > 0).length,
    unappliedCredit: unapplied[customerId] || 0,
  };
}

// ---------------------------------------------------------------------------------------------
// Customer ledger (same layout as the prototype's CSV)
// ---------------------------------------------------------------------------------------------
export function ledger(db, { customerId, from, to }) {
  const rows = [];
  const orders = db.prepare(
    `SELECT o.*, c.station_name AS cust_station FROM orders o JOIN customers c ON c.id = o.customer_id ${customerId !== 'ALL' ? 'WHERE o.customer_id = ?' : ''}`,
  ).all(...(customerId !== 'ALL' ? [customerId] : []));
  for (const o of orders) {
    const base = { station: o.plant_code, stationName: o.station_name, orderNo: o.id, reference: o.reference, truckNo: JSON.parse(o.vehicles).map((v) => v.vehicleNo).join(', '), product: o.product, quantity: o.qty, unitPrice: o.bulk_rate };
    const created = o.created_at.slice(0, 10);
    if (o.status === 'Cancelled') {
      rows.push({ ...base, dateTime: created, amount: o.amount, entryType: 'Order' });
      rows.push({ ...base, dateTime: (o.cancelled_at || o.created_at).slice(0, 10), amount: -o.amount, entryType: 'Credit Note' });
    } else if (o.status === 'Collected') rows.push({ ...base, dateTime: todayLusaka(new Date(o.collected_at || o.created_at)), amount: o.amount, entryType: 'Collection' });
    else rows.push({ ...base, dateTime: created, amount: o.amount, entryType: 'Order' });
  }
  const pays = db.prepare(
    `SELECT p.*, c.station_name FROM payments p JOIN customers c ON c.id = p.customer_id WHERE p.status = 'Approved' ${customerId !== 'ALL' ? 'AND p.customer_id = ?' : ''}`,
  ).all(...(customerId !== 'ALL' ? [customerId] : []));
  for (const p of pays) rows.push({ station: '', stationName: p.station_name, dateTime: p.date, orderNo: '-', reference: p.reference, truckNo: '-', product: '-', quantity: 0, unitPrice: 0, amount: -p.amount, entryType: 'Payment' });
  rows.sort((a, b) => a.dateTime.localeCompare(b.dateTime) || a.orderNo.localeCompare(b.orderNo));

  let opening = 0;
  if (from) for (const r of rows) if (r.dateTime.slice(0, 10) < from) opening = round2(opening + r.amount);
  const inRange = rows.filter((r) => (!from || r.dateTime.slice(0, 10) >= from) && (!to || r.dateTime.slice(0, 10) <= to));
  let run = opening;
  const out = [];
  if (from && opening !== 0) out.push({ station: '-', stationName: 'Opening Balance', dateTime: from, orderNo: '-', reference: '-', truckNo: '-', product: '-', quantity: 0, unitPrice: 0, amount: opening, entryType: 'Opening Balance', cumulative: opening });
  for (const r of inRange) { run = round2(run + r.amount); out.push({ ...r, cumulative: run }); }
  const debits = round2(inRange.filter((r) => r.amount > 0).reduce((s, r) => s + r.amount, 0));
  const credits = round2(inRange.filter((r) => r.amount < 0).reduce((s, r) => s - r.amount, 0));
  return { rows: out, debits, credits, opening, closing: round2(opening + debits - credits) };
}
