import { round2 } from '../lib.js';

// Credit model (same as the prototype, now enforced on the server):
//   available = credit limit + APPROVED payments - (reserved orders + collected orders)
// Pending payments are ignored here on purpose: only an Admin approval unlocks credit.
// It is checked in BOTH currency (ZMK) and volume (litres). Either one short blocks the order.
export function creditPosition(db, customerId) {
  const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(customerId);
  if (!c) return null;
  const o = db.prepare(
    `SELECT
       COALESCE(SUM(CASE WHEN status LIKE '%Awaiting%' THEN amount END),0) AS reservedZmk,
       COALESCE(SUM(CASE WHEN status LIKE '%Awaiting%' THEN qty END),0) AS reservedLitres,
       COALESCE(SUM(CASE WHEN status = 'Collected' THEN amount END),0) AS collectedZmk,
       COALESCE(SUM(CASE WHEN status = 'Collected' THEN qty END),0) AS collectedLitres
     FROM orders WHERE customer_id = ? AND status <> 'Cancelled'`,
  ).get(customerId);
  const p = db.prepare(
    `SELECT COALESCE(SUM(amount),0) AS amt, COALESCE(SUM(litres_equiv),0) AS lit FROM payments WHERE customer_id = ? AND status = 'Approved'`,
  ).get(customerId);
  const pend = db.prepare(
    `SELECT COALESCE(SUM(amount),0) AS amt, COUNT(*) AS n FROM payments WHERE customer_id = ? AND status = 'Pending Approval'`,
  ).get(customerId);

  const usedZmk = round2(o.reservedZmk + o.collectedZmk);
  const usedLitres = round2(o.reservedLitres + o.collectedLitres);
  const rawZmk = round2(c.credit_zmk + p.amt - usedZmk);
  const rawLitres = round2(c.credit_litres + p.lit - usedLitres);
  return {
    customerId,
    zmk: { limit: c.credit_zmk, approvedPayments: round2(p.amt), used: usedZmk, reserved: round2(o.reservedZmk), collected: round2(o.collectedZmk), available: Math.max(0, rawZmk) },
    litres: { limit: c.credit_litres, approvedPayments: round2(p.lit), used: usedLitres, reserved: round2(o.reservedLitres), collected: round2(o.collectedLitres), available: Math.max(0, rawLitres) },
    pendingPayments: { amount: round2(pend.amt), count: pend.n },
  };
}

// Returns null when the order fits, otherwise the full breakdown shown to the user.
export function creditShortfall(pos, requiredZmk, requiredLitres) {
  const zShort = round2(Math.max(0, requiredZmk - pos.zmk.available));
  const lShort = round2(Math.max(0, requiredLitres - pos.litres.available));
  if (zShort <= 0 && lShort <= 0) return null;
  return {
    blockedOn: [zShort > 0 ? 'ZMK' : null, lShort > 0 ? 'litres' : null].filter(Boolean),
    zmk: { limit: pos.zmk.limit, approvedPayments: pos.zmk.approvedPayments, used: pos.zmk.used, available: pos.zmk.available, required: requiredZmk, shortfall: zShort },
    litres: { limit: pos.litres.limit, approvedPayments: pos.litres.approvedPayments, used: pos.litres.used, available: pos.litres.available, required: requiredLitres, shortfall: lShort },
    pendingPayments: pos.pendingPayments,
    action: { label: 'Upload Payment', path: '/payments/new' },
  };
}
