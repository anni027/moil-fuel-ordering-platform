import crypto from 'node:crypto';
import { config } from '../config.js';
import { hmac, safeEqual } from '../crypto.js';
import { audit, actorOf } from '../audit.js';
import { raiseAlert } from '../alerts.js';
import {
  HttpError, bad, conflict, notFound, forbidden, nowIso, nextSeq, todayLusaka, addDays, endOfDayLusaka, num, str, oneOf, round2,
} from '../lib.js';
import { ratesFor, priceLine, PRODUCTS } from './pricing.js';
import { creditPosition, creditShortfall } from './credit.js';
import { issueInvoice } from './finance.js';
import { events } from '../events.js';
import { storeImage } from '../files.js';

const otpHash = (orderId, otp) => hmac(config.otpPepper, `${orderId}:${otp}`);
const newOtp = () => String(crypto.randomInt(100000, 1000000));
const otpExpiry = (collectionDate, settings) => new Date(endOfDayLusaka(collectionDate).getTime() + settings.otp_grace_hours * 3600000).toISOString();

export const orderToApi = (o) => ({
  id: o.id, customerId: o.customer_id, company: o.company, plantCode: o.plant_code, plantName: o.plant_name, product: o.product, qty: o.qty,
  bulkRate: o.bulk_rate, pumpRate: o.pump_rate, amount: o.amount, reference: o.reference, stationName: o.station_name, location: o.location,
  collectionDate: o.collection_date, vehicles: JSON.parse(o.vehicles), status: o.status, approved: !!o.approved, otpUsed: !!o.otp_used,
  otpExpiresAt: o.otp_expires_at, otpLocked: !!(o.otp_locked_until && Date.parse(o.otp_locked_until) > Date.now()),
  createdAt: o.created_at, collectedAt: o.collected_at, cancelledAt: o.cancelled_at, cancelReason: o.cancel_reason, invoiceId: o.invoice_id,
});
const orderSelect = `SELECT o.*, c.company, s.name AS plant_name FROM orders o JOIN customers c ON c.id = o.customer_id LEFT JOIN stations s ON s.id = o.plant_code`;
const isOpen = (o) => o.status.includes('Awaiting');

// Scope is applied in SQL: a customer can only ever reach rows with their own customer_id, a station user only their plant.
function scopeWhere(user, extra = {}) {
  const where = [];
  const args = [];
  if (user.role === 'customer') { where.push('o.customer_id = ?'); args.push(user.customer_id); }
  if (user.role === 'station') { where.push('o.plant_code = ?'); args.push(user.station_code); }
  if (user.role === 'admin' && extra.customerId) { where.push('o.customer_id = ?'); args.push(extra.customerId); }
  if (user.role !== 'station' && extra.plant) { where.push('o.plant_code = ?'); args.push(extra.plant); }
  if (extra.status && extra.status !== 'All') { where.push('o.status = ?'); args.push(extra.status); }
  if (extra.open) where.push("o.status LIKE '%Awaiting%'");
  if (extra.product && extra.product !== 'All') { where.push('o.product = ?'); args.push(extra.product); }
  if (extra.date) { where.push('o.collection_date = ?'); args.push(extra.date); }
  if (extra.q) { where.push("(o.id LIKE ? OR o.reference LIKE ? OR o.station_name LIKE ? OR c.company LIKE ?)"); const l = `%${extra.q}%`; args.push(l, l, l, l); }
  return { sql: where.length ? 'WHERE ' + where.join(' AND ') : '', args };
}

export function listOrders(db, user, filters = {}) {
  const w = scopeWhere(user, filters);
  return db.prepare(`${orderSelect} ${w.sql} ORDER BY o.created_at DESC, o.id DESC LIMIT 500`).all(...w.args).map(orderToApi);
}
export function getOrder(db, user, id) {
  const w = scopeWhere(user);
  const o = db.prepare(`${orderSelect} ${w.sql ? w.sql + ' AND' : 'WHERE'} o.id = ?`).get(...w.args, id);
  if (!o) throw notFound('Order not found');
  return orderToApi(o);
}

function cleanVehicles(v) {
  if (!Array.isArray(v) || v.length < 1) throw bad('Add at least 1 vehicle to this order');
  if (v.length > 10) throw bad('An order can have at most 10 vehicles');
  return v.map((x) => ({
    vehicleNo: str(x?.vehicleNo, { min: 2, max: 20, label: 'Vehicle No' }).toUpperCase(),
    driverName: str(x?.driverName, { min: 2, max: 80, label: 'Driver name' }),
    driverNo: str(x?.driverNo, { min: 2, max: 40, label: 'Driver No' }),
  }));
}

// ---------------------------------------------------------------------------------------------
// Create order: HARD credit-limit block in ZMK and litres. Runs in one transaction so two
// simultaneous orders can never both squeeze through the same remaining credit.
// ---------------------------------------------------------------------------------------------
export function createOrder(db, req, body) {
  const u = req.user;
  const settings = req.settings;
  const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(u.customer_id);
  if (!customer) throw forbidden();
  if (customer.status === 'Blacklisted') throw forbidden('Your company account has been blacklisted. Contact MOIL Energies.');
  if (customer.status === 'Suspended') throw forbidden('Your company account is suspended');
  const plantCode = str(body.plant, { min: 2, max: 20, label: 'Plant' });
  const plant = db.prepare('SELECT * FROM stations WHERE id = ?').get(plantCode);
  if (!plant) throw bad('Select a valid Plant Code');
  const product = oneOf(body.product, PRODUCTS, 'Product');
  if (!customer.products.split(',').map((s) => s.trim()).includes(product)) throw forbidden(`${product} is not enabled for your account`);
  const qty = num(body.qty, { min: 1, max: 200000, label: 'Quantity (litres)' });
  const collectionDate = str(body.date, { label: 'Date to be collected', pattern: /^\d{4}-\d{2}-\d{2}$/, min: 10 });
  const today = todayLusaka();
  if (collectionDate < today) throw bad('Collection date cannot be in the past');
  if (collectionDate > addDays(today, 90)) throw bad('Collection date is too far ahead (max 90 days)');
  const vehicles = cleanVehicles(body.vehicles);
  const reference = str(body.reference, { max: 60 }) || `REF-${Date.now().toString().slice(-6)}`;
  const stationName = str(body.stationName || customer.station_name, { max: 120 });
  const location = str(body.location || customer.location, { max: 160 });

  const out = db.transaction(() => {
    const rates = ratesFor(db, customer.id, product, plantCode);
    const price = priceLine(qty, rates.bulk, rates.pump, settings);
    const pos = creditPosition(db, customer.id);
    const short = creditShortfall(pos, price.gross, qty);
    if (short) {
      audit(db, actorOf(req), 'order.blocked_credit', 'customer', customer.id, { product, qty, requiredZmk: price.gross, blockedOn: short.blockedOn, shortfallZmk: short.zmk.shortfall, shortfallLitres: short.litres.shortfall });
      return { blocked: short };
    }
    const year = today.slice(0, 4);
    const prefix = plantCode.split('-')[0];
    const id = `MOIL-${prefix}-${year}-${String(nextSeq(db, `order:${prefix}:${year}`)).padStart(4, '0')}`;
    const otp = newOtp();
    db.prepare(
      `INSERT INTO orders(id,customer_id,plant_code,product,qty,bulk_rate,pump_rate,amount,vat_rate,vat_inclusive,reference,station_name,location,collection_date,vehicles,status,approved,otp_hash,otp_expires_at,created_by,created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(id, customer.id, plantCode, product, qty, rates.bulk, rates.pump, price.gross, price.vatRate, price.vatInclusive ? 1 : 0, reference, stationName, location,
      collectionDate, JSON.stringify(vehicles), 'Created - Awaiting Collection', 0, otpHash(id, otp), otpExpiry(collectionDate, settings), u.id, nowIso());
    audit(db, actorOf(req), 'order.created', 'order', id, { product, qty, amount: price.gross, plant: plantCode, bulkRate: rates.bulk });
    return { id, otp };
  })();

  if (out.blocked) throw new HttpError(409, 'Order blocked: insufficient credit', { code: 'CREDIT_LIMIT', detail: out.blocked });
  { const created = db.prepare('SELECT * FROM orders WHERE id = ?').get(out.id); live(created); }
  // The OTP is returned exactly once. Only a keyed hash is stored, so it cannot be shown again.
  return { order: getOrder(db, u, out.id), otp: out.otp };
}

// Preview the credit check without creating anything (drives the live "will this be blocked?" panel).
export function previewOrder(db, req, body) {
  const u = req.user;
  const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(u.customer_id);
  const product = oneOf(body.product, PRODUCTS, 'Product');
  const qty = num(body.qty, { min: 1, max: 200000, label: 'Quantity (litres)' });
  const plant = body.plant ? str(body.plant, { max: 20 }) : null;
  const rates = ratesFor(db, customer.id, product, plant);
  const price = priceLine(qty, rates.bulk, rates.pump, req.settings);
  const pos = creditPosition(db, customer.id);
  return { rates, price, position: pos, shortfall: creditShortfall(pos, price.gross, qty) };
}

export function cancelOrder(db, req, id, reason = '') {
  const u = req.user;
  db.transaction(() => {
    const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
    if (!o || (u.role === 'customer' && o.customer_id !== u.customer_id)) throw notFound('Order not found');
    if (!isOpen(o)) throw conflict(`A ${o.status.toLowerCase()} order cannot be cancelled`);
    db.prepare("UPDATE orders SET status = 'Cancelled', cancelled_at = ?, cancel_reason = ?, otp_used = 1 WHERE id = ?").run(nowIso(), str(reason, { max: 200 }), id);
    db.prepare('INSERT INTO stock_events(id,date,station_code,product,litres,type,note,user_id,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(`LOG-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`, todayLusaka(), o.plant_code, o.product, o.qty, 'Cancelled', `${o.id} cancelled`, u.id, nowIso());
    audit(db, actorOf(req), 'order.cancelled', 'order', id, { amount: o.amount, creditReleased: true });
  })();
  return getOrder(db, u, id);
}

export function approveOrder(db, req, id) {
  db.transaction(() => {
    const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
    if (!o) throw notFound('Order not found');
    if (!isOpen(o)) throw conflict('Only orders awaiting collection can be approved');
    db.prepare("UPDATE orders SET approved = 1, status = 'Approved - Awaiting Collection' WHERE id = ?").run(id);
    audit(db, actorOf(req), 'order.approved', 'order', id, {});
  })();
  return getOrder(db, req.user, id);
}

export function regenerateOtp(db, req, id) {
  const u = req.user;
  const otp = newOtp();
  db.transaction(() => {
    const o = db.prepare('SELECT * FROM orders WHERE id = ? AND customer_id = ?').get(id, u.customer_id);
    if (!o) throw notFound('Order not found');
    if (!isOpen(o)) throw conflict('OTP can only be regenerated for orders awaiting collection');
    db.prepare('UPDATE orders SET otp_hash = ?, otp_expires_at = ?, otp_failed = 0, otp_locked_until = NULL WHERE id = ?')
      .run(otpHash(id, otp), otpExpiry(o.collection_date < todayLusaka() ? todayLusaka() : o.collection_date, req.settings), id);
    audit(db, actorOf(req), 'order.otp_regenerated', 'order', id, {});
  })();
  return { order: getOrder(db, u, id), otp };
}

export function unlockOtp(db, req, id) {
  db.transaction(() => {
    const o = db.prepare('SELECT id FROM orders WHERE id = ?').get(id);
    if (!o) throw notFound('Order not found');
    db.prepare('UPDATE orders SET otp_failed = 0, otp_locked_until = NULL WHERE id = ?').run(id);
    audit(db, actorOf(req), 'order.otp_unlocked', 'order', id, {});
  })();
  return getOrder(db, req.user, id);
}

// ---------------------------------------------------------------------------------------------
// Collection: step 1 verifies Order No + OTP, step 2 confirms (after the station checks truck and driver).
// ---------------------------------------------------------------------------------------------
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const live = (o, type = 'order') => events.emit('live', { type, orderId: o.id, customerId: o.customer_id ?? o.customerId, plantCode: o.plant_code ?? o.plantCode, status: o.status });
const signToken = (payload) => { const p = b64(payload); return `${p}.${hmac(config.tokenKey, p)}`; };
function readToken(token) {
  const [p, sig] = String(token || '').split('.');
  if (!p || !sig || !safeEqual(hmac(config.tokenKey, p), sig)) throw bad('Invalid or tampered confirmation. Verify the OTP again.');
  const o = JSON.parse(Buffer.from(p, 'base64url').toString());
  if (o.exp < Date.now()) throw bad('Verification expired. Verify the OTP again.');
  return o;
}

function loadForCollection(db, user, orderNo) {
  const id = str(orderNo, { min: 3, max: 40, label: 'Order No' }).toUpperCase();
  const o = db.prepare(`${orderSelect} WHERE o.id = ?`).get(id);
  if (!o) throw notFound('Order No not found. Check the Order No and try again.');
  if (user.role === 'station' && o.plant_code !== user.station_code) {
    const mine = db.prepare('SELECT name FROM stations WHERE id = ?').get(user.station_code)?.name;
    throw forbidden(`This order is for ${o.plant_name}, not ${mine}. Ask the customer to collect at the correct plant.`);
  }
  return o;
}

export function verifyCollection(db, req, { orderNo, otp }) {
  const o = loadForCollection(db, req.user, orderNo);
  const custStatus = db.prepare('SELECT status FROM customers WHERE id = ?').get(o.customer_id)?.status;
  if (custStatus === 'Blacklisted') throw forbidden('This customer is blacklisted. Fuel cannot be released to them.');
  const settings = req.settings;
  const code = String(otp || '').trim();
  if (o.status === 'Collected') throw conflict('This order has already been collected. The OTP is marked Used.');
  if (o.status === 'Cancelled') throw conflict('This order was cancelled. It cannot be collected.');
  if (settings.require_order_approval && !o.approved) throw conflict('This order has not been approved by Admin yet.');
  if (o.otp_locked_until && Date.parse(o.otp_locked_until) > Date.now()) {
    throw new HttpError(423, 'Too many wrong OTP attempts on this order. It is locked; ask the customer to regenerate the OTP or contact Admin.', { code: 'OTP_LOCKED' });
  }
  if (Date.parse(o.otp_expires_at) < Date.now()) throw new HttpError(410, 'This OTP has expired. The customer must regenerate it from their account.', { code: 'OTP_EXPIRED' });

  const good = /^\d{6}$/.test(code) && safeEqual(otpHash(o.id, code), o.otp_hash);
  if (!good) {
    const res = db.transaction(() => {
      const fails = o.otp_failed + 1;
      let locked = false;
      if (fails >= settings.otp_max_attempts) {
        db.prepare('UPDATE orders SET otp_failed = 0, otp_locked_until = ? WHERE id = ?').run(new Date(Date.now() + settings.otp_lock_minutes * 60000).toISOString(), o.id);
        raiseAlert(db, 'warning', 'otp_bruteforce', `Order ${o.id} OTP locked after ${fails} wrong attempts at ${o.plant_name}`);
        locked = true;
      } else db.prepare('UPDATE orders SET otp_failed = ? WHERE id = ?').run(fails, o.id);
      audit(db, actorOf(req), 'collection.otp_failed', 'order', o.id, { attempt: fails, locked });
      return { fails, locked };
    })();
    if (res.locked) throw new HttpError(423, 'Too many wrong OTP attempts. This order is now locked.', { code: 'OTP_LOCKED' });
    throw new HttpError(401, `Wrong OTP. ${settings.otp_max_attempts - res.fails} attempt(s) left.`, { code: 'OTP_WRONG' });
  }
  db.prepare('UPDATE orders SET otp_failed = 0 WHERE id = ?').run(o.id);
  audit(db, actorOf(req), 'collection.otp_verified', 'order', o.id, {});
  const token = signToken({ o: o.id, u: req.user.id, om: `****${code.slice(-2)}`, exp: Date.now() + 30 * 60000 });
  return { order: orderToApi(o), confirmToken: token };
}

export function confirmCollection(db, req, { orderNo, token }) {
  const t = readToken(token);
  const u = req.user;
  const id = str(orderNo, { min: 3, max: 40 }).toUpperCase();
  if (t.o !== id || t.u !== u.id) throw bad('This confirmation does not belong to this order or user. Verify the OTP again.');
  const result = db.transaction(() => {
    const o = loadForCollection(db, u, id);
    if (req.settings.require_delivery_proof && !db.prepare('SELECT 1 FROM delivery_proofs WHERE order_id = ?').get(id))
      throw bad('Capture the pump reading photo and the driver signature before confirming the collection.');
    // Single use: the guarded UPDATE only succeeds while the order is still open and the OTP unused.
    const upd = db.prepare("UPDATE orders SET status = 'Collected', otp_used = 1, collected_at = ?, collected_by = ? WHERE id = ? AND otp_used = 0 AND status LIKE '%Awaiting%'")
      .run(nowIso(), u.id, id);
    if (upd.changes !== 1) throw conflict('This order has already been collected or cancelled.');
    // stock
    const col = o.product === 'Diesel' ? 'diesel' : 'petrol';
    const st = db.prepare('SELECT * FROM stations WHERE id = ?').get(o.plant_code);
    const have = st[col];
    const short = Math.max(0, o.qty - have);
    db.prepare(`UPDATE stations SET ${col} = ?, updated_at = ? WHERE id = ?`).run(Math.max(0, round2(have - o.qty)), nowIso(), o.plant_code);
    db.prepare('INSERT INTO stock_events(id,date,station_code,product,litres,type,note,user_id,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(`LOG-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`, todayLusaka(), o.plant_code, o.product, o.qty, 'Collection',
        `${o.id} - ${o.company}${short > 0 ? ` (recorded stock was ${short} L short)` : ''}`, u.id, nowIso());
    const fresh = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
    const invoice = issueInvoice(db, fresh, { actor: actorOf(req), otpMask: t.om, actorUserId: u.id });
    db.prepare('UPDATE orders SET invoice_id = ? WHERE id = ?').run(invoice.id, id);
    audit(db, actorOf(req), 'collection.confirmed', 'order', id, { qty: o.qty, plant: o.plant_code, invoice: invoice.id });
    return { invoiceId: invoice.id, shortfallLitres: short };
  })();
  live(db.prepare('SELECT * FROM orders WHERE id = ?').get(id));
  return { order: getOrder(db, u, id), invoiceId: result.invoiceId, stockShortfallLitres: result.shortfallLitres };
}


// ---------------------------------------------------------------------------------------------
// Delivery proof: pump reading photo + meter figures + driver signature, captured between OTP verification and confirmation.
// ---------------------------------------------------------------------------------------------
const MAX_PUMP_PHOTO = 3 * 1024 * 1024;
export function saveDeliveryProof(db, req, body, files = {}) {
  const t = readToken(body.token);
  const u = req.user;
  const id = str(body.orderNo, { min: 3, max: 40 }).toUpperCase();
  if (t.o !== id || t.u !== u.id) throw bad('This step does not belong to this order or user. Verify the OTP again.');
  const o = loadForCollection(db, u, id);
  if (!o.status.includes('Awaiting')) throw conflict('This order is no longer open for collection.');
  const meterOpen = num(body.meterOpen, { min: 0, max: 1e12, label: 'Meter opening reading' });
  const meterClose = num(body.meterClose, { min: 0, max: 1e12, label: 'Meter closing reading' });
  const dispensed = round2(meterClose - meterOpen);
  if (!(dispensed > 0)) throw bad('The closing meter reading must be higher than the opening reading.');
  const diffPct = (Math.abs(dispensed - o.qty) / o.qty) * 100;
  const discrepancy = diffPct > req.settings.delivery_variance_pct;
  const note = str(body.note, { max: 300 });
  if (discrepancy && note.length < 4) throw bad(`Metered ${dispensed} L differs from the ordered ${o.qty} L by ${round2(diffPct)}%. Add a note explaining the difference.`);
  const signer = str(body.signerName, { min: 2, max: 80, label: 'Name of the person signing' });
  const pumpBuf = files.pumpPhoto?.[0]?.buffer; const signBuf = files.signature?.[0]?.buffer;
  if (pumpBuf && pumpBuf.length > MAX_PUMP_PHOTO) throw bad('The pump photo is too large. Take it with the in-app camera, which compresses it automatically.');
  const pump = storeImage(pumpBuf, 'Pump reading photo');
  const sign = storeImage(signBuf, 'Driver signature');
  if (sign.mime !== 'image/png' || sign.size < 1500) throw bad('The signature looks empty. Ask the driver to sign in the box.');
  const now = nowIso();
  db.transaction(() => {
    db.prepare(`INSERT INTO delivery_proofs(order_id,meter_open,meter_close,dispensed,expected,discrepancy,discrepancy_note,pump_sha,pump_mime,sign_sha,signer_name,signed_at,captured_by,device,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(order_id) DO UPDATE SET meter_open=excluded.meter_open, meter_close=excluded.meter_close, dispensed=excluded.dispensed, expected=excluded.expected, discrepancy=excluded.discrepancy,
        discrepancy_note=excluded.discrepancy_note, pump_sha=excluded.pump_sha, pump_mime=excluded.pump_mime, sign_sha=excluded.sign_sha, signer_name=excluded.signer_name, signed_at=excluded.signed_at,
        captured_by=excluded.captured_by, device=excluded.device, updated_at=excluded.created_at`)
      .run(id, meterOpen, meterClose, dispensed, o.qty, discrepancy ? 1 : 0, note, pump.sha, pump.mime, sign.sha, signer, now, u.id, str(req.get('user-agent') || '', { max: 160 }), now);
    audit(db, actorOf(req), 'collection.proof_captured', 'order', id, { dispensed, ordered: o.qty, discrepancy, pump: pump.sha.slice(0, 12), signature: sign.sha.slice(0, 12) });
  })();
  if (discrepancy) raiseAlert(db, 'warning', 'delivery_variance', `Order ${id}: metered ${dispensed} L vs ordered ${o.qty} L at ${o.plant_name} (${round2(diffPct)}%). Note: ${note}`);
  live(o);
  return getDeliveryProof(db, { role: 'admin' }, id);
}

export function getDeliveryProof(db, user, orderId) {
  getOrder(db, user, orderId); // enforces who may see this order
  const p = db.prepare('SELECT p.*, u.name AS by_name FROM delivery_proofs p LEFT JOIN users u ON u.id = p.captured_by WHERE p.order_id = ?').get(orderId);
  if (!p) return null;
  return { orderId, meterOpen: p.meter_open, meterClose: p.meter_close, dispensed: p.dispensed, expected: p.expected, discrepancy: !!p.discrepancy, discrepancyNote: p.discrepancy_note, signerName: p.signer_name, signedAt: p.signed_at, capturedBy: p.by_name, hasPump: true, hasSignature: true };
}
export function proofFileSha(db, user, orderId, which) {
  getOrder(db, user, orderId);
  const p = db.prepare('SELECT pump_sha, pump_mime, sign_sha FROM delivery_proofs WHERE order_id = ?').get(orderId);
  if (!p) throw notFound('No delivery proof for this order');
  return which === 'signature' ? { sha: p.sign_sha, mime: 'image/png' } : { sha: p.pump_sha, mime: p.pump_mime };
}

export function emitOrderLive(db, id) {
  const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
  if (o) live(o);
}
