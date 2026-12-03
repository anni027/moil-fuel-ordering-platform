import express from 'express';
import multer from 'multer';
import rateLimit from 'express-rate-limit';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { zipSync, strToU8 } from 'fflate';
import { config, isTest } from './config.js';
import {
  requireAuth, requireSession, login, logout, whoami, mfaSetup, mfaEnable, mfaVerify, mfaDisable, changePassword,
} from './auth.js';
import { requirePerm, requireRole, can } from './perm.js';
import { audit, actorOf, verifyChain } from './audit.js';
import { getSettings } from './settings.js';
import { HttpError, wrap, bad, forbidden, notFound, toCsv, clientIp, str, todayLusaka, nowIso } from './lib.js';
import * as orders from './services/orders.js';
import * as fin from './services/finance.js';
import * as stock from './services/stock.js';
import * as admin from './services/admin.js';
import * as dips from './services/dips.js';
import * as outbox from './services/outbox.js';
import * as reminders from './services/reminders.js';
import { readStored, MAX_IMAGE_BYTES } from './files.js';
import { events } from './events.js';
import { mailDriver, whatsappDriver } from './mail.js';
import { captchaMode, newChallenge, requireHuman } from './captcha.js';
import { creditPosition } from './services/credit.js';
import { ratesFor } from './services/pricing.js';

const uploadProof = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_IMAGE_BYTES, files: 2, fields: 14 } }).fields([{ name: 'pumpPhoto', maxCount: 1 }, { name: 'signature', maxCount: 1 }]);
const uploadPhoto = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_IMAGE_BYTES, files: 1, fields: 8 } }).single('photo');
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: fin.MAX_PROOF_BYTES, files: 1, fields: 12 } });
const lim = (windowMs, limit, extra = {}) => rateLimit({ windowMs, limit: isTest ? 100000 : limit, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many requests. Slow down and try again shortly.' }, ...extra });

export function buildRouter({ db, backup }) {
  const r = express.Router();
  const auth = requireAuth(db);
  const A = requireRole('admin');
  const C = requireRole('customer');
  const cust = (req) => req.user.customer_id;
  const refreshed = (req) => ({ user: db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id), session: db.prepare('SELECT * FROM sessions WHERE id = ?').get(req.session.id), settings: req.settings });

  // ---------------- public / session ----------------
  // Public, non-sensitive: lets the login screen show demo logins only when the demo seed is on.
  r.get('/meta', (_req, res) => res.json({ demo: !!config.seedDemo, company: config.company.name }));
  r.get('/auth/captcha', lim(5 * 60000, 60), (_req, res) => {
    res.set('Cache-Control', 'no-store');
    if (captchaMode() === 'turnstile') return res.json({ mode: 'turnstile', siteKey: config.captcha.turnstileSiteKey });
    if (captchaMode() === 'off') return res.json({ mode: 'off' });
    res.json({ mode: 'builtin', ...newChallenge() });
  });
  r.post('/auth/login', lim(15 * 60000, 40), wrap(async (req, res) => { await requireHuman(req); res.json(await login(db, req, res)); }));
  r.get('/auth/me', (req, res) => res.json(whoami(db, req)));
  r.post('/auth/logout', (req, res) => { if (req.user) logout(db, req, res); res.json({ ok: true }); });
  r.post('/auth/mfa/setup', requireSession, lim(15 * 60000, 20), wrap(async (req, res) => res.json(await mfaSetup(db, req))));
  r.post('/auth/mfa/enable', requireSession, lim(15 * 60000, 20), (req, res) => { mfaEnable(db, req); res.json(whoami(db, refreshed(req))); });
  r.post('/auth/mfa/verify', requireSession, lim(15 * 60000, 30), (req, res) => { mfaVerify(db, req); res.json(whoami(db, refreshed(req))); });
  r.post('/auth/password', requireSession, lim(15 * 60000, 20), wrap(async (req, res) => {
    if (!req.session.mfa_ok) throw forbidden('Complete two-factor verification first');
    await changePassword(db, req);
    res.json(whoami(db, refreshed(req)));
  }));

  // ---------------- everything below needs a fully authenticated session ----------------
  r.use(auth);
  r.post('/auth/mfa/disable', wrap(async (req, res) => res.json(await mfaDisable(db, req))));

  r.get('/plants', (_req, res) => res.json(stock.listPlants(db)));

  // ----- customer dashboard -----
  r.get('/me/dashboard', C, (req, res) => {
    const id = cust(req);
    const mine = orders.listOrders(db, req.user, {});
    res.json({
      customer: db.prepare('SELECT id, company, station_name AS stationName, location, contact, email, phone, status, products, payment_terms_days AS paymentTermsDays FROM customers WHERE id = ?').get(id),
      finance: fin.customerFinanceSummary(db, id),
      counts: { open: mine.filter((o) => o.status.includes('Awaiting')).length, collected: mine.filter((o) => o.status === 'Collected').length, cancelled: mine.filter((o) => o.status === 'Cancelled').length },
      rates: ['Diesel', 'Petrol'].map((p) => { const x = ratesFor(db, id, p); return { product: p, pumpRate: x.pump, bulkRate: x.bulk, negotiated: x.override }; }),
    });
  });

  // ----- orders -----
  r.get('/orders', requirePerm('orders.view'), (req, res) =>
    res.json(orders.listOrders(db, req.user, { status: req.query.status, q: req.query.q, product: req.query.product, date: req.query.date, open: req.query.open === '1', customerId: req.query.customerId, plant: req.query.plant })));
  r.get('/orders/:id', requirePerm('orders.view'), (req, res) => res.json(orders.getOrder(db, req.user, req.params.id)));
  r.post('/orders/preview', C, requirePerm('orders.create'), (req, res) => res.json(orders.previewOrder(db, req, req.body || {})));
  r.post('/orders', C, requirePerm('orders.create'), (req, res) => {
    const out = orders.createOrder(db, req, req.body || {});
    try { outbox.enqueueBooking(db, out.order.id, out.otp); } catch (e) { console.error('booking notification not queued:', e.message); }
    res.status(201).json(out);
  });
  r.post('/orders/:id/cancel', requirePerm('orders.cancel'), (req, res) => { const x = orders.cancelOrder(db, req, req.params.id, req.body?.reason); orders.emitOrderLive(db, req.params.id); res.json(x); });
  r.post('/orders/:id/regenerate-otp', C, requirePerm('orders.create'), (req, res) => res.json(orders.regenerateOtp(db, req, req.params.id)));
  r.post('/orders/:id/approve', A, (req, res) => { const x = orders.approveOrder(db, req, req.params.id); orders.emitOrderLive(db, req.params.id); res.json(x); });
  r.post('/orders/:id/unlock-otp', A, (req, res) => { const x = orders.unlockOtp(db, req, req.params.id); orders.emitOrderLive(db, req.params.id); res.json(x); });

  // ----- collection (station) -----
  const otpLimiter = lim(10 * 60000, 40, { keyGenerator: (req) => `u:${req.user?.id || clientIp(req)}` });
  r.post('/station/verify', requirePerm('collection.verify'), otpLimiter, (req, res) => res.json({ ...orders.verifyCollection(db, req, req.body || {}), proofRequired: !!req.settings.require_delivery_proof, variancePct: req.settings.delivery_variance_pct }));
  r.post('/station/proof', requirePerm('collection.verify'), lim(60000, 30), uploadProof, (req, res) => res.json(orders.saveDeliveryProof(db, req, req.body || {}, req.files || {})));
  r.post('/station/confirm', requirePerm('collection.verify'), (req, res) => {
    const out = orders.confirmCollection(db, req, req.body || {});
    // The completion email is queued right away and sent by the job runner (with retries); a sweeper catches any that slip through.
    try { outbox.enqueueCompletion(db, out.order.id); } catch (e) { console.error('completion email not queued:', e.message); }
    res.json({ ...out, proof: orders.getDeliveryProof(db, req.user, out.order.id) });
  });
  r.get('/orders/:id/proof', requirePerm('orders.view'), (req, res) => res.json(orders.getDeliveryProof(db, req.user, req.params.id)));
  r.get('/orders/:id/proof/:which(pump|signature)', requirePerm('orders.view'), (req, res) => {
    const f = orders.proofFileSha(db, req.user, req.params.id, req.params.which);
    res.set({ 'Content-Type': f.mime, 'Cache-Control': 'private, max-age=300', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" }).send(readStored(f.sha));
  });

  // ----- live updates (Server-Sent Events). Payloads carry ids and status only; the client re-fetches through the normal authorised API. -----
  const streams = new Map();
  r.get('/stream', (req, res) => {
    const uid = req.user.id;
    if ((streams.get(uid) || 0) >= 5) throw new HttpError(429, 'Too many open live connections');
    streams.set(uid, (streams.get(uid) || 0) + 1);
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders?.(); res.write('retry: 4000\n\n: connected\n\n');
    const u = req.user;
    const visible = (e) => {
      if (e.type === 'notification') return e.userId === u.id;
      if (u.role === 'admin') return true;
      if (u.role === 'customer') return e.type === 'order' && e.customerId === u.customer_id && can(u, 'orders.view');
      if (u.role === 'station') return e.plantCode === u.station_code;
      return false;
    };
    const h = (e) => { if (visible(e)) res.write(`event: ${e.type}\ndata: ${JSON.stringify({ orderId: e.orderId, status: e.status, plantCode: e.plantCode })}\n\n`); };
    events.on('live', h);
    const sessionId = req.session?.id;
    const hb = setInterval(() => {
      const s = sessionId && db.prepare('SELECT last_seen_at FROM sessions WHERE id = ?').get(sessionId);
      const idleMs = s ? Date.now() - Date.parse(s.last_seen_at) : Infinity;
      if (!s || idleMs > getSettings(db).session_timeout_min * 60000) { res.write('event: expired\ndata: {}\n\n'); return res.end(); }
      res.write(': hb\n\n');
    }, 25000);
    req.on('close', () => { clearInterval(hb); events.off('live', h); streams.set(uid, Math.max(0, (streams.get(uid) || 1) - 1)); });
  });
  r.get('/notifications', (req, res) => res.json(reminders.listNotifications(db, req.user.id)));
  r.post('/notifications/read-all', (req, res) => { reminders.markAllRead(db, req.user.id); res.json({ ok: true }); });

  // ----- stock -----
  r.get('/stations', requirePerm('stock.view'), (req, res) => res.json(stock.listStations(db, req.user)));
  r.get('/stations/:code/events', requirePerm('stock.view'), (req, res) => res.json(stock.listEvents(db, req.user, req.params.code)));
  r.post('/stations/:code/receive', requirePerm('stock.receive'), (req, res) => res.json(stock.receiveStock(db, req, req.params.code, req.body || {})));
  r.post('/stations/:code/adjust', requirePerm('stock.adjust'), (req, res) => res.json(stock.adjustStock(db, req, req.params.code, req.body || {})));

  // ----- station-published fuel rates (Station Manager for their station, or Admin) -----
  r.get('/stations/:code/rates', requirePerm('stock.view'), (req, res) => {
    if (req.user.role === 'station' && req.user.station_code !== req.params.code) throw forbidden();
    res.json(admin.getStationRates(db, req.params.code));
  });
  r.put('/stations/:code/rates/:product', requirePerm('rates.manage'), (req, res) => res.json(admin.setStationRate(db, req, req.params.code, req.params.product, req.body || {})));
  r.delete('/stations/:code/rates/:product', requirePerm('rates.manage'), (req, res) => res.json(admin.clearStationRate(db, req, req.params.code, req.params.product)));

  // ----- tank dips -----
  r.get('/stations/:code/dips', requirePerm('dips.view'), (req, res) => res.json(dips.stationDay(db, req.user, req.params.code, undefined, req.settings)));
  r.get('/stations/:code/dips/history', requirePerm('dips.view'), (req, res) => res.json(dips.dipHistory(db, req.user, req.params.code)));
  r.post('/stations/:code/dips', requirePerm('dips.record'), lim(60000, 60), uploadPhoto, (req, res) => res.status(201).json(dips.recordReading(db, req, req.params.code, req.body || {}, req.file)));
  r.get('/dips/:id/photo', requirePerm('dips.view'), (req, res) => {
    const f = dips.readingPhoto(db, req.user, req.params.id);
    res.set({ 'Content-Type': f.mime, 'Cache-Control': 'private, max-age=300', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" }).send(readStored(f.sha));
  });

  // ----- vehicles & team (customer) -----
  r.get('/vehicles', C, requirePerm('vehicles.view'), (req, res) => res.json(admin.listVehicles(db, cust(req))));
  r.post('/vehicles', C, requirePerm('vehicles.manage'), (req, res) => res.status(201).json(admin.saveVehicle(db, req, req.body || {})));
  r.put('/vehicles/:id', C, requirePerm('vehicles.manage'), (req, res) => res.json(admin.saveVehicle(db, req, req.body || {}, req.params.id)));
  r.delete('/vehicles/:id', C, requirePerm('vehicles.manage'), (req, res) => { admin.deleteVehicle(db, req, req.params.id); res.json({ ok: true }); });
  r.get('/team', C, requirePerm('users.manage'), (req, res) => res.json(admin.listCustomerUsers(db, cust(req))));
  r.post('/team', C, requirePerm('users.manage'), wrap(async (req, res) => res.status(201).json(await admin.createCustomerUser(db, req, req.body || {}))));
  r.post('/team/:id/status', C, requirePerm('users.manage'), (req, res) => res.json(admin.setUserStatus(db, req, req.params.id, req.body?.status, { customerScope: cust(req) })));

  // ----- payments -----
  r.get('/payments', (req, res, next) => {
    if (req.user.role === 'customer') { if (!req.user || !requirePermSync(req, 'payments.view')) return next(forbidden()); return res.json(fin.listPayments(db, { customerId: cust(req), status: req.query.status })); }
    if (req.user.role === 'admin') return res.json(fin.listPayments(db, { customerId: req.query.customerId || undefined, status: req.query.status }));
    next(forbidden());
  });
  r.post('/payments', C, requirePerm('payments.upload'), lim(60000, 20), upload.single('proof'), (req, res) => res.status(201).json(fin.createPayment(db, req, req.body || {}, req.file)));
  r.get('/payments/:id/proof', (req, res) => {
    if (req.user.role === 'station') throw forbidden();
    if (req.user.role === 'customer' && !requirePermSync(req, 'payments.view')) throw forbidden();
    const p = fin.readProof(db, req.params.id, req.user.role === 'customer' ? cust(req) : null);
    audit(db, actorOf(req), 'payment.proof_viewed', 'payment', req.params.id, {});
    res.set({ 'Content-Type': p.mime, 'Content-Disposition': `inline; filename="${p.name.replace(/"/g, '')}"`, 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" }).send(p.buf);
  });
  r.post('/payments/:id/approve', A, (req, res) => {
    const out = fin.approvePayment(db, req, req.params.id);
    try { outbox.enqueuePaymentApproved(db, req.params.id); } catch (e) { console.error('payment notification not queued:', e.message); }
    res.json(out);
  });
  r.post('/payments/:id/reject', A, (req, res) => res.json(fin.rejectPayment(db, req, req.params.id, req.body?.reason)));

  // ----- invoices, receipts, ledger -----
  const invScope = (req) => {
    if (req.user.role === 'admin') return req.query.customerId || undefined;
    if (req.user.role === 'customer' && requirePermSync(req, 'invoices.view')) return cust(req);
    throw forbidden();
  };
  r.get('/invoices', (req, res) => res.json(fin.listInvoices(db, { customerId: invScope(req), status: req.query.status, from: req.query.from, to: req.query.to, q: req.query.q })));
  r.get('/invoices/:id', (req, res) => { invScope(req); res.json(fin.getInvoice(db, req.params.id, req.user.role === 'customer' ? cust(req) : null)); });
  r.get('/receipts', (req, res) => res.json(fin.listReceipts(db, { customerId: invScope(req) })));
  r.get('/receipts/:id', (req, res) => { invScope(req); res.json(fin.getReceipt(db, req.params.id, req.user.role === 'customer' ? cust(req) : null)); });

  const ledgerCols = [
    { key: 'station', label: 'Station' }, { key: 'stationName', label: 'StationName' }, { key: 'dateTime', label: 'DateTime' }, { key: 'orderNo', label: 'Order No' },
    { key: 'reference', label: 'Reference No' }, { key: 'truckNo', label: 'Truck No' }, { key: 'product', label: 'Product' }, { key: 'quantity', label: 'Quantity' },
    { key: 'unitPrice', label: 'Unit Price' }, { key: 'amount', label: 'Amount' }, { key: 'entryType', label: 'Entry Type' }, { key: 'cumulative', label: 'Cumulative' },
  ];
  const ledgerHandler = (req, res) => {
    let id;
    if (req.user.role === 'customer') { if (!requirePermSync(req, 'ledger.view')) throw forbidden(); id = cust(req); }
    else if (req.user.role === 'admin') id = req.query.customerId || 'ALL';
    else throw forbidden();
    const data = fin.ledger(db, { customerId: id, from: req.query.from, to: req.query.to });
    if (req.path.endsWith('.csv')) {
      audit(db, actorOf(req), 'export.ledger_csv', 'customer', id, { rows: data.rows.length });
      const csv = toCsv(data.rows, ledgerCols) + `\n,,,,,,,,,Total Debits,${data.debits.toFixed(2)},,\n,,,,,,,,,Total Credits,${data.credits.toFixed(2)},,\n,,,,,,,,,Closing Balance,${data.closing.toFixed(2)},,`;
      return res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="customer-ledger.csv"' }).send(csv);
    }
    res.json(data);
  };
  r.get('/ledger', ledgerHandler);
  r.get('/ledger.csv', ledgerHandler);

  // =============================== ADMIN ===============================
  const ad = express.Router();
  ad.use(A);
  ad.get('/overview', (_req, res) => res.json({
    accounting: fin.accountingOverview(db),
    stations: stock.listStations(db, { role: 'admin' }),
    customers: admin.listCustomers(db),
    orders: { open: db.prepare("SELECT COUNT(*) n FROM orders WHERE status LIKE '%Awaiting%'").get().n, today: db.prepare('SELECT COUNT(*) n FROM orders WHERE collection_date = ?').get(todayLusaka()).n },
    alerts: db.prepare('SELECT * FROM alerts WHERE acknowledged = 0 ORDER BY ts DESC LIMIT 10').all(),
  }));
  ad.get('/accounting/overview', (_req, res) => res.json(fin.accountingOverview(db)));
  ad.get('/customers', (_req, res) => res.json(admin.listCustomers(db)));
  ad.post('/customers', wrap(async (req, res) => res.status(201).json(await admin.createCustomer(db, req, req.body || {}))));
  ad.patch('/customers/:id', (req, res) => res.json(admin.updateCustomer(db, req, req.params.id, req.body || {})));
  ad.get('/customers/:id/credit', (req, res) => { const p = creditPosition(db, req.params.id); if (!p) throw notFound(); res.json(p); });
  ad.get('/pricing', (_req, res) => res.json(admin.getPricing(db)));
  ad.put('/pricing/:product', (req, res) => res.json(admin.setPriceList(db, req, req.params.product, req.body || {})));
  ad.put('/pricing/customers/:customerId/:product', (req, res) => res.json(admin.setCustomerPrice(db, req, req.params.customerId, req.params.product, req.body?.bulkRate)));
  ad.get('/users', (req, res) => res.json(admin.listUsers(db, { role: req.query.role })));
  ad.post('/users/station', wrap(async (req, res) => res.status(201).json(await admin.createStationUser(db, req, req.body || {}))));
  ad.post('/users/admin', wrap(async (req, res) => res.status(201).json(await admin.createAdminUser(db, req, req.body || {}))));
  ad.post('/users/:id/status', (req, res) => res.json(admin.setUserStatus(db, req, req.params.id, req.body?.status)));
  ad.post('/users/:id/unlock', (req, res) => res.json(admin.unlockUser(db, req, req.params.id)));
  ad.post('/users/:id/reset-password', wrap(async (req, res) => res.json(await admin.resetPassword(db, req, req.params.id))));
  ad.post('/users/:id/reset-mfa', (req, res) => res.json(admin.resetMfa(db, req, req.params.id)));

  ad.get('/audit', (req, res) => {
    const where = []; const args = [];
    const esc = (v) => String(v).replace(/[\\%_]/g, (m) => `\\${m}`);
    if (req.query.action) { where.push("action LIKE ? ESCAPE '\\'"); args.push(`${esc(req.query.action)}%`); }
    if (req.query.user) { where.push("user_email LIKE ? ESCAPE '\\'"); args.push(`%${esc(req.query.user)}%`); }
    if (req.query.from) { where.push('ts >= ?'); args.push(req.query.from); }
    if (req.query.to) { where.push('ts <= ?'); args.push(req.query.to); }
    const rows = db.prepare(`SELECT id, ts, user_email, role, action, entity, entity_id, detail, ip, user_agent FROM audit_log ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`)
      .all(...args, Math.min(Number(req.query.limit) || 200, 1000));
    res.json(rows.map((x) => ({ ...x, detail: JSON.parse(x.detail || '{}') })));
  });
  ad.get('/audit/verify', (_req, res) => res.json(verifyChain(db)));
  ad.get('/alerts', (_req, res) => res.json(db.prepare('SELECT * FROM alerts ORDER BY ts DESC LIMIT 100').all()));
  ad.post('/alerts/:id/ack', (req, res) => {
    const x = db.prepare('UPDATE alerts SET acknowledged = 1, ack_by = ? WHERE id = ?').run(req.user.id, req.params.id);
    if (!x.changes) throw notFound();
    audit(db, actorOf(req), 'alert.acknowledged', 'alert', req.params.id, {});
    res.json({ ok: true });
  });

  ad.get('/settings', (_req, res) => res.json(getSettings(db)));
  ad.put('/settings', (req, res) => res.json(admin.updateSettings(db, req, req.body || {}, clientIp(req))));
  ad.get('/security/overview', (_req, res) => {
    const users = db.prepare('SELECT role, totp_enabled, status, locked_until FROM users').all();
    const byRole = {};
    for (const u of users) { byRole[u.role] ||= { total: 0, mfa: 0 }; byRole[u.role].total++; if (u.totp_enabled) byRole[u.role].mfa++; }
    res.json({
      users: users.length, locked: users.filter((u) => u.locked_until && Date.parse(u.locked_until) > Date.now()).length, suspended: users.filter((u) => u.status !== 'active').length,
      mfaByRole: byRole,
      activeSessions: db.prepare('SELECT s.user_id AS userId, u.email, u.role, s.ip, s.last_seen_at AS lastSeenAt, s.created_at AS createdAt FROM sessions s JOIN users u ON u.id = s.user_id ORDER BY s.last_seen_at DESC').all(),
      failedLogins24h: db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action = 'login.failed' AND ts > ?").get(new Date(Date.now() - 86400000).toISOString()).n,
      lockouts24h: db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action = 'account.locked' AND ts > ?").get(new Date(Date.now() - 86400000).toISOString()).n,
      auditChain: verifyChain(db),
      tls: { note: 'TLS 1.3 is terminated at the reverse proxy (see deploy/Caddyfile) or by the app when TLS_CERT_FILE/TLS_KEY_FILE are set', appTls: !!(config.tlsCert && config.tlsKey), cookieSecure: config.cookieSecure },
    });
  });
  ad.post('/sessions/:userId/revoke', (req, res) => {
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(req.params.userId);
    audit(db, actorOf(req), 'session.revoked', 'user', req.params.userId, {});
    res.json({ ok: true });
  });

  // backup
  ad.get('/backup/status', wrap(async (_req, res) => res.json(await backup.status())));
  ad.post('/backup/snapshot', wrap(async (req, res) => { const s = await backup.snapshot(); audit(db, actorOf(req), 'backup.snapshot_manual', 'backup', s.name, {}); res.json(s); }));
  ad.post('/backup/restore-test', wrap(async (req, res) => { const t = await backup.restoreTest({ trigger: 'manual' }); audit(db, actorOf(req), 'backup.restore_test', 'backup', '', { ok: t.ok }); res.json(t); }));
  ad.post('/backup/restore', wrap(async (req, res) => {
    if (req.body?.target && Number.isNaN(Date.parse(req.body.target))) throw bad('Enter a valid date and time');
    const target = req.body?.target ? new Date(req.body.target).toISOString() : null;
    await backup.flushJournal();
    const dest = path.join(config.dataDir, 'staging', `restore-${Date.now()}.db`);
    const out = await backup.restoreTo({ target, dest, withUploads: false });
    audit(db, actorOf(req), 'backup.restore_to_staging', 'backup', '', { target, ...out, dest: path.basename(dest) });
    res.json({ ...out, stagingFile: path.basename(dest), note: 'Restored into a staging copy. Production is untouched. To promote it, stop the app and run: npm run restore -- --apply (see README).' });
  }));
  ad.get('/export/full.zip', (req, res) => {
    const secret = new Set(['password_hash', 'totp_secret_enc', 'otp_hash']);
    const tables = ['customers', 'users', 'price_list', 'customer_prices', 'stations', 'vehicles', 'orders', 'invoices', 'payments', 'receipts', 'stock_events', 'audit_log', 'alerts'];
    const files = {};
    for (const t of tables) {
      const rows = db.prepare(`SELECT * FROM ${t}`).all();
      const cols = db.prepare(`SELECT * FROM ${t} LIMIT 0`).columns().map((c) => c.name).filter((c) => !secret.has(c));
      files[`${t}.csv`] = strToU8(toCsv(rows, cols.map((c) => ({ key: c }))));
    }
    files['README.txt'] = strToU8(`MOIL Energies full data export\nGenerated ${nowIso()} by ${req.user.email}\nPassword hashes, 2FA secrets and OTP hashes are excluded by design.\n`);
    audit(db, actorOf(req), 'export.full_data', 'export', '', { tables: tables.length });
    res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="moil-full-export-${todayLusaka()}.zip"` }).send(Buffer.from(zipSync(files)));
  });
  // dip charts, schedules, overview
  ad.get('/tanks', (_req, res) => res.json(dips.listTanks(db)));
  ad.post('/tanks', (req, res) => res.status(201).json(dips.createTank(db, req, req.body || {})));
  ad.put('/tanks/:id/chart', (req, res) => res.json(dips.setChart(db, req, req.params.id, req.body || {})));
  ad.get('/stations/:code/schedule', (req, res) => res.json(dips.getSchedule(db, req.params.code, req.settings)));
  ad.put('/stations/:code/schedule', (req, res) => res.json(dips.setSchedule(db, req, req.params.code, req.body || {})));
  ad.get('/dips/overview', (req, res) => res.json(db.prepare('SELECT id FROM stations ORDER BY id').all().map((s) => { const d = dips.stationDay(db, req.user, s.id, undefined, req.settings); return { stationCode: d.stationCode, stationName: d.stationName, schedule: d.schedule, status: d.status, products: d.products.map((p) => ({ product: p.product, variance: p.variance, variancePct: p.variancePct, alert: p.alert, systemDelta: p.systemDelta })) }; })));
  // notification outbox (email + WhatsApp)
  ad.get('/emails', (req, res) => res.json({ driver: mailDriver(), whatsappDriver: whatsappDriver(), sender: config.mail.sender || null, items: outbox.listOutbox(db, { status: req.query.status, channel: req.query.channel }) }));
  ad.get('/emails/:id/preview', (req, res) => { const e = outbox.getOutboxHtml(db, req.params.id); if (!e) throw notFound(); res.json(e); });
  ad.post('/emails/:id/retry', (req, res) => { audit(db, actorOf(req), 'email.retry', 'email', req.params.id, {}); res.json({ ok: outbox.retryEmail(db, req.params.id) }); });
  r.use('/admin', ad);

  return r;
}

function requirePermSync(req, perm) { return can(req.user, perm); }
