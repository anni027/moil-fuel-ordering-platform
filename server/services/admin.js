import { audit, actorOf } from '../audit.js';
import { createUserRecord } from '../auth.js';
import { hashPassword } from '../crypto.js';
import { randomPassword } from '../crypto.js';
import { bad, conflict, forbidden, notFound, nowIso, nextSeq, num, str, email as vEmail, oneOf, round2, uid } from '../lib.js';
import { CUSTOMER_SUB_ROLES, STATION_SUB_ROLES, isSuperAdmin } from '../perm.js';
import { getSettings, setSetting, validateSetting, DEFAULTS } from '../settings.js';
import { creditPosition } from './credit.js';
import { customerFinanceSummary } from './finance.js';
import { PRODUCTS } from './pricing.js';

const custToApi = (c) => ({
  id: c.id, company: c.company, stationName: c.station_name, location: c.location, contact: c.contact, email: c.email, phone: c.phone,
  creditZmk: c.credit_zmk, creditLitres: c.credit_litres, status: c.status, depot: c.depot_code, products: c.products, paymentTermsDays: c.payment_terms_days, createdAt: c.created_at,
});

export function listCustomers(db) {
  return db.prepare('SELECT * FROM customers ORDER BY created_at DESC, id').all().map((c) => ({
    ...custToApi(c),
    finance: customerFinanceSummary(db, c.id),
    prices: db.prepare('SELECT product, bulk_rate AS bulkRate FROM customer_prices WHERE customer_id = ?').all(c.id),
    users: db.prepare('SELECT COUNT(*) n FROM users WHERE customer_id = ?').get(c.id).n,
  }));
}

// Admin-only. There is no self-registration endpoint anywhere in the API.
export async function createCustomer(db, req, body) {
  const company = str(body.company, { min: 2, max: 120, label: 'Company name' });
  const em = vEmail(body.email);
  const phone = str(body.phone, { min: 5, max: 40, label: 'Phone' });
  const creditZmk = num(body.creditZmk ?? 0, { min: 0, max: 1e10, label: 'Credit limit (ZMK)' });
  const creditLitres = num(body.creditLitres ?? 0, { min: 0, max: 1e9, label: 'Credit limit (litres)' });
  const products = (Array.isArray(body.products) ? body.products : String(body.products || 'Diesel, Petrol').split(',')).map((s) => s.trim()).filter(Boolean);
  for (const p of products) oneOf(p, PRODUCTS, 'Product');
  const depot = str(body.depot, { max: 20 });
  if (depot && !db.prepare('SELECT 1 FROM stations WHERE id = ?').get(depot)) throw bad('Unknown depot');
  const terms = num(body.paymentTermsDays ?? 30, { min: 0, max: 180, int: true, label: 'Payment terms (days)' });
  const tempPassword = randomPassword();
  const cid = `CUST-${String(nextSeq(db, 'customer') + 500).padStart(4, '0')}`;
  const uidv = uid('USR');
  await createUserRecord(db, req, { id: uidv, email: em, name: str(body.contact, { max: 120 }) || company, phone, role: 'customer', subRole: 'Primary', customerId: null, password: tempPassword });
  db.transaction(() => {
    db.prepare(
      `INSERT INTO customers(id,company,station_name,location,contact,email,phone,credit_zmk,credit_litres,status,depot_code,products,payment_terms_days,created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(cid, company, str(body.stationName, { max: 120 }) || company, str(body.location, { max: 160 }), str(body.contact, { max: 120 }) || company, em, phone, creditZmk, creditLitres, 'Pending First Login', depot, products.join(', '), terms, nowIso());
    db.prepare('UPDATE users SET customer_id = ? WHERE id = ?').run(cid, uidv);
    audit(db, actorOf(req), 'customer.created', 'customer', cid, { company, creditZmk, creditLitres, terms });
  })();
  return { customer: custToApi(db.prepare('SELECT * FROM customers WHERE id = ?').get(cid)), tempPassword, loginEmail: em };
}

export function updateCustomer(db, req, id, body) {
  const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(id);
  if (!c) throw notFound('Customer not found');
  const next = { ...c };
  if (body.creditZmk !== undefined) next.credit_zmk = num(body.creditZmk, { min: 0, max: 1e10, label: 'Credit limit (ZMK)' });
  if (body.creditLitres !== undefined) next.credit_litres = num(body.creditLitres, { min: 0, max: 1e9, label: 'Credit limit (litres)' });
  if (body.status !== undefined) next.status = oneOf(body.status, ['Active', 'Suspended', 'Blacklisted', 'Pending First Login'], 'Status');
  if (body.blacklistReason !== undefined) next.blacklist_reason = str(body.blacklistReason, { max: 300 });
  if (next.status === 'Blacklisted' && !str(next.blacklist_reason, { max: 300 })) throw bad('A blacklist reason is required');
  if (next.status !== 'Blacklisted') { next.blacklist_reason = null; next.blacklisted_at = null; }
  else if (c.status !== 'Blacklisted') next.blacklisted_at = nowIso();
  if (body.paymentTermsDays !== undefined) next.payment_terms_days = num(body.paymentTermsDays, { min: 0, max: 180, int: true, label: 'Payment terms' });
  if (body.products !== undefined) {
    const list = (Array.isArray(body.products) ? body.products : String(body.products).split(',')).map((s) => s.trim()).filter(Boolean);
    for (const p of list) oneOf(p, PRODUCTS, 'Product');
    next.products = list.join(', ');
  }
  for (const [k, col] of [['contact', 'contact'], ['phone', 'phone'], ['location', 'location'], ['stationName', 'station_name']]) if (body[k] !== undefined) next[col] = str(body[k], { max: 160 });
  db.transaction(() => {
    db.prepare('UPDATE customers SET credit_zmk=?, credit_litres=?, status=?, payment_terms_days=?, products=?, contact=?, phone=?, location=?, station_name=?, blacklist_reason=?, blacklisted_at=? WHERE id=?')
      .run(next.credit_zmk, next.credit_litres, next.status, next.payment_terms_days, next.products, next.contact, next.phone, next.location, next.station_name, next.blacklist_reason ?? null, next.blacklisted_at ?? null, id);
    if (next.credit_zmk !== c.credit_zmk || next.credit_litres !== c.credit_litres)
      audit(db, actorOf(req), 'credit.limit_changed', 'customer', id, { zmk: [c.credit_zmk, next.credit_zmk], litres: [c.credit_litres, next.credit_litres] });
    if (next.status !== c.status) {
      const action = next.status === 'Blacklisted' ? 'customer.blacklisted' : next.status === 'Suspended' ? 'customer.suspended' : c.status === 'Blacklisted' ? 'customer.unblacklisted' : 'customer.status_changed';
      audit(db, actorOf(req), action, 'customer', id, { from: c.status, to: next.status, reason: next.blacklist_reason || undefined });
      if (next.status === 'Suspended' || next.status === 'Blacklisted') db.prepare('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE customer_id = ?)').run(id);
    }
    if (next.payment_terms_days !== c.payment_terms_days) audit(db, actorOf(req), 'customer.terms_changed', 'customer', id, { from: c.payment_terms_days, to: next.payment_terms_days });
  })();
  return custToApi(db.prepare('SELECT * FROM customers WHERE id = ?').get(id));
}

// --- pricing ---------------------------------------------------------------------------------
export const getPricing = (db) => ({
  list: db.prepare('SELECT product, pump_rate AS pumpRate, bulk_rate AS bulkRate, updated_at AS updatedAt FROM price_list ORDER BY product').all(),
  overrides: db.prepare(
    `SELECT cp.customer_id AS customerId, c.company, cp.product, cp.bulk_rate AS bulkRate, cp.updated_at AS updatedAt
       FROM customer_prices cp JOIN customers c ON c.id = cp.customer_id ORDER BY c.company, cp.product`,
  ).all(),
});

export function setPriceList(db, req, product, body) {
  oneOf(product, PRODUCTS, 'Product');
  const pump = num(body.pumpRate, { min: 0.01, max: 10000, label: 'Pump rate' });
  const bulk = num(body.bulkRate, { min: 0.01, max: 10000, label: 'Bulk rate' });
  if (bulk > pump) throw bad('The bulk rate cannot be higher than the pump rate');
  const over = db.prepare('SELECT customer_id, bulk_rate FROM customer_prices WHERE product = ? AND bulk_rate > ?').all(product, pump);
  if (over.length) throw conflict(`New pump rate is below the negotiated bulk rate of ${over.length} customer(s). Update those overrides first.`);
  const old = db.prepare('SELECT * FROM price_list WHERE product = ?').get(product);
  db.transaction(() => {
    db.prepare('UPDATE price_list SET pump_rate = ?, bulk_rate = ?, updated_at = ?, updated_by = ? WHERE product = ?').run(pump, bulk, nowIso(), req.user.id, product);
    audit(db, actorOf(req), 'price.list_changed', 'price_list', product, { pump: [old?.pump_rate, pump], bulk: [old?.bulk_rate, bulk] });
  })();
  return getPricing(db);
}

export function setCustomerPrice(db, req, customerId, product, bulkRate) {
  oneOf(product, PRODUCTS, 'Product');
  if (!db.prepare('SELECT 1 FROM customers WHERE id = ?').get(customerId)) throw notFound('Customer not found');
  const list = db.prepare('SELECT * FROM price_list WHERE product = ?').get(product);
  db.transaction(() => {
    const old = db.prepare('SELECT bulk_rate FROM customer_prices WHERE customer_id = ? AND product = ?').get(customerId, product);
    if (bulkRate === null || bulkRate === '' || bulkRate === undefined) {
      db.prepare('DELETE FROM customer_prices WHERE customer_id = ? AND product = ?').run(customerId, product);
      audit(db, actorOf(req), 'price.override_removed', 'customer', customerId, { product, was: old?.bulk_rate });
    } else {
      const rate = num(bulkRate, { min: 0.01, max: 10000, label: 'Bulk rate' });
      if (rate > list.pump_rate) throw bad(`A customer's bulk rate cannot exceed the pump rate (${list.pump_rate})`);
      db.prepare(
        `INSERT INTO customer_prices(id,customer_id,product,bulk_rate,updated_at,updated_by) VALUES (?,?,?,?,?,?)
         ON CONFLICT(customer_id, product) DO UPDATE SET bulk_rate = excluded.bulk_rate, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      ).run(`${customerId}:${product}`, customerId, product, rate, nowIso(), req.user.id);
      audit(db, actorOf(req), 'price.override_set', 'customer', customerId, { product, from: old?.bulk_rate ?? list.bulk_rate, to: rate });
    }
  })();
  return getPricing(db);
}

// --- station-published rates -----------------------------------------------------------------
// A Station Manager publishes the pump/bulk rate for their own station; Admin/Super Admin can set any.
export function getStationRates(db, stationCode) {
  return db.prepare('SELECT product, pump_rate AS pumpRate, bulk_rate AS bulkRate, updated_at AS updatedAt, updated_by AS updatedBy FROM station_rates WHERE station_code = ? ORDER BY product').all(stationCode);
}
export function setStationRate(db, req, stationCode, product, body) {
  oneOf(product, PRODUCTS, 'Product');
  if (!db.prepare('SELECT 1 FROM stations WHERE id = ?').get(stationCode)) throw notFound('Station not found');
  const u = req.user;
  const isMgr = u.role === 'station' && u.station_code === stationCode && u.sub_role === 'Station Manager';
  if (!(u.role === 'admin' || isMgr)) throw forbidden('Only this station’s Station Manager or an Admin can set its rates');
  const pump = num(body.pumpRate, { min: 0.01, max: 10000, label: 'Pump rate' });
  const bulk = num(body.bulkRate, { min: 0.01, max: 10000, label: 'Bulk rate' });
  if (bulk > pump) throw bad('The bulk rate cannot be higher than the pump rate');
  db.transaction(() => {
    const old = db.prepare('SELECT * FROM station_rates WHERE station_code = ? AND product = ?').get(stationCode, product);
    db.prepare(
      `INSERT INTO station_rates(id,station_code,product,pump_rate,bulk_rate,updated_at,updated_by) VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(station_code, product) DO UPDATE SET pump_rate = excluded.pump_rate, bulk_rate = excluded.bulk_rate, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
    ).run(`${stationCode}:${product}`, stationCode, product, pump, bulk, nowIso(), u.id);
    audit(db, actorOf(req), 'price.station_changed', 'station', stationCode, { product, pump: [old?.pump_rate, pump], bulk: [old?.bulk_rate, bulk] });
  })();
  return getStationRates(db, stationCode);
}
export function clearStationRate(db, req, stationCode, product) {
  const u = req.user;
  const isMgr = u.role === 'station' && u.station_code === stationCode && u.sub_role === 'Station Manager';
  if (!(u.role === 'admin' || isMgr)) throw forbidden('Only this station’s Station Manager or an Admin can change its rates');
  db.prepare('DELETE FROM station_rates WHERE station_code = ? AND product = ?').run(stationCode, product);
  audit(db, actorOf(req), 'price.station_reset', 'station', stationCode, { product });
  return getStationRates(db, stationCode);
}

// --- users -----------------------------------------------------------------------------------
const userToApi = (u) => ({
  id: u.id, name: u.name, email: u.email, phone: u.phone, role: u.role, subRole: u.sub_role, customerId: u.customer_id, stationCode: u.station_code,
  status: u.status, totpEnabled: !!u.totp_enabled, locked: !!(u.locked_until && Date.parse(u.locked_until) > Date.now()), lastLoginAt: u.last_login_at, mustChangePassword: !!u.must_change_password,
});
export function listUsers(db, { role } = {}) {
  return db.prepare(`SELECT * FROM users ${role ? 'WHERE role = ?' : ''} ORDER BY role, name`).all(...(role ? [role] : [])).map(userToApi);
}

export async function createStationUser(db, req, body) {
  const code = str(body.station, { min: 2, max: 20, label: 'Station' });
  if (!db.prepare('SELECT 1 FROM stations WHERE id = ?').get(code)) throw bad('Unknown station');
  const subRole = oneOf(body.role, STATION_SUB_ROLES, 'Role');
  const tempPassword = randomPassword();
  const id = uid('USR');
  await createUserRecord(db, req, { id, email: body.email, name: body.name, phone: body.phone, role: 'station', subRole, stationCode: code, password: tempPassword });
  audit(db, actorOf(req), 'user.created', 'user', id, { role: 'station', subRole, station: code });
  return { user: userToApi(db.prepare('SELECT * FROM users WHERE id = ?').get(id)), tempPassword };
}

// A customer's Primary user manages their own team (Authorised Person / Accountant / Fleet Manager).
export async function createCustomerUser(db, req, body) {
  const subRole = oneOf(body.role, CUSTOMER_SUB_ROLES.filter((r) => r !== 'Primary'), 'Role');
  const tempPassword = randomPassword();
  const id = uid('USR');
  await createUserRecord(db, req, { id, email: body.email, name: body.name, phone: body.mobile || body.phone, role: 'customer', subRole, customerId: req.user.customer_id, password: tempPassword });
  audit(db, actorOf(req), 'user.created', 'user', id, { role: 'customer', subRole, customer: req.user.customer_id });
  return { user: userToApi(db.prepare('SELECT * FROM users WHERE id = ?').get(id)), tempPassword };
}
export const listCustomerUsers = (db, customerId) => db.prepare('SELECT * FROM users WHERE customer_id = ? ORDER BY created_at').all(customerId).map(userToApi);

// Only a Super Admin may create or manage other Admin accounts. Admins manage station and customer users.
function assertCanManageUser(actor, target) {
  if (target.role === 'admin' && !isSuperAdmin(actor)) throw forbidden('Only a Super Admin can manage Admin accounts');
}

export async function createAdminUser(db, req, body) {
  if (!isSuperAdmin(req.user)) throw forbidden('Only a Super Admin can create Admin accounts');
  const tempPassword = randomPassword();
  const id = uid('USR');
  await createUserRecord(db, req, { id, email: body.email, name: body.name, phone: body.phone, role: 'admin', subRole: 'Admin', password: tempPassword });
  audit(db, actorOf(req), 'user.created', 'user', id, { role: 'admin', subRole: 'Admin' });
  return { user: userToApi(db.prepare('SELECT * FROM users WHERE id = ?').get(id)), tempPassword };
}

export function setUserStatus(db, req, id, status, { customerScope = null } = {}) {
  oneOf(status, ['active', 'suspended'], 'Status');
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!u || (customerScope && u.customer_id !== customerScope)) throw notFound('User not found');
  assertCanManageUser(req.user, u);
  if (u.id === req.user.id) throw forbidden('You cannot change your own status');
  if (customerScope && u.sub_role === 'Primary') throw forbidden('The primary account cannot be changed here');
  db.transaction(() => {
    db.prepare('UPDATE users SET status = ? WHERE id = ?').run(status, id);
    if (status === 'suspended') db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
    audit(db, actorOf(req), status === 'suspended' ? 'user.suspended' : 'user.reactivated', 'user', id, {});
  })();
  return userToApi(db.prepare('SELECT * FROM users WHERE id = ?').get(id));
}

export function unlockUser(db, req, id) {
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!u) throw notFound('User not found');
  assertCanManageUser(req.user, u);
  db.prepare('UPDATE users SET locked_until = NULL, failed_logins = 0 WHERE id = ?').run(id);
  audit(db, actorOf(req), 'user.unlocked', 'user', id, {});
  return userToApi(db.prepare('SELECT * FROM users WHERE id = ?').get(id));
}

export async function resetPassword(db, req, id) {
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!u) throw notFound('User not found');
  assertCanManageUser(req.user, u);
  const tempPassword = randomPassword();
  const hash = await hashPassword(tempPassword);
  db.transaction(() => {
    db.prepare('UPDATE users SET password_hash = ?, must_change_password = 1, password_changed_at = ?, failed_logins = 0, locked_until = NULL WHERE id = ?').run(hash, nowIso(), id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
    audit(db, actorOf(req), 'password.reset_by_admin', 'user', id, {});
  })();
  return { tempPassword };
}

export function resetMfa(db, req, id) {
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!u) throw notFound('User not found');
  assertCanManageUser(req.user, u);
  db.transaction(() => {
    db.prepare('UPDATE users SET totp_enabled = 0, totp_secret_enc = NULL, totp_last_step = 0 WHERE id = ?').run(id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
    audit(db, actorOf(req), 'mfa.reset_by_admin', 'user', id, {});
  })();
  return userToApi(db.prepare('SELECT * FROM users WHERE id = ?').get(id));
}

// --- vehicles (customer scoped) --------------------------------------------------------------
const vehToApi = (v) => ({ id: v.id, vehicleNo: v.vehicle_no, driverName: v.driver_name, driverNo: v.driver_no, driverPhone: v.driver_phone, vehicleType: v.vehicle_type, capacity: v.capacity, status: v.status });
export const listVehicles = (db, customerId) => db.prepare('SELECT * FROM vehicles WHERE customer_id = ? ORDER BY vehicle_no').all(customerId).map(vehToApi);
export function saveVehicle(db, req, body, id = null) {
  const cid = req.user.customer_id;
  const rec = {
    vehicle_no: str(body.vehicleNo, { min: 2, max: 20, label: 'Vehicle No' }).toUpperCase(),
    driver_name: str(body.driverName, { min: 2, max: 80, label: 'Driver name' }),
    driver_no: str(body.driverNo, { min: 2, max: 40, label: 'Driver No' }),
    driver_phone: str(body.driverPhone, { max: 40 }),
    vehicle_type: oneOf(body.vehicleType || 'Truck', ['Truck', 'Tanker', 'Trailer', 'Pickup', 'Other'], 'Vehicle type'),
    capacity: num(body.capacity || 0, { min: 0, max: 200000, label: 'Capacity' }),
    status: oneOf(body.status || 'Active', ['Active', 'Inactive'], 'Status'),
  };
  if (id) {
    if (!db.prepare('SELECT 1 FROM vehicles WHERE id = ? AND customer_id = ?').get(id, cid)) throw notFound('Vehicle not found');
    db.prepare('UPDATE vehicles SET vehicle_no=?, driver_name=?, driver_no=?, driver_phone=?, vehicle_type=?, capacity=?, status=? WHERE id = ?')
      .run(rec.vehicle_no, rec.driver_name, rec.driver_no, rec.driver_phone, rec.vehicle_type, rec.capacity, rec.status, id);
    audit(db, actorOf(req), 'vehicle.updated', 'vehicle', id, { vehicleNo: rec.vehicle_no });
  } else {
    id = uid('VEH');
    db.prepare('INSERT INTO vehicles(id,customer_id,vehicle_no,driver_name,driver_no,driver_phone,vehicle_type,capacity,status) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(id, cid, rec.vehicle_no, rec.driver_name, rec.driver_no, rec.driver_phone, rec.vehicle_type, rec.capacity, rec.status);
    audit(db, actorOf(req), 'vehicle.created', 'vehicle', id, { vehicleNo: rec.vehicle_no });
  }
  return vehToApi(db.prepare('SELECT * FROM vehicles WHERE id = ?').get(id));
}
export function deleteVehicle(db, req, id) {
  const r = db.prepare('DELETE FROM vehicles WHERE id = ? AND customer_id = ?').run(id, req.user.customer_id);
  if (!r.changes) throw notFound('Vehicle not found');
  audit(db, actorOf(req), 'vehicle.deleted', 'vehicle', id, {});
}

// --- settings --------------------------------------------------------------------------------
export function updateSettings(db, req, patch, currentIp) {
  const cur = getSettings(db);
  const changes = {};
  db.transaction(() => {
    for (const [k, v] of Object.entries(patch || {})) {
      if (!(k in DEFAULTS)) throw bad(`Unknown setting: ${k}`);
      let val;
      try { val = validateSetting(k, v); } catch (e) { throw bad(e.message); }
      if (k === 'admin_ip_allowlist' && val) {
        const list = val.split(',').map((s) => s.trim());
        if (!list.includes(currentIp)) throw bad(`Your current address (${currentIp}) must be on the allowlist, otherwise you would lock yourself out`);
      }
      if (cur[k] !== val) { setSetting(db, k, val); changes[k] = [cur[k], val]; }
    }
    if (Object.keys(changes).length) audit(db, actorOf(req), 'settings.changed', 'settings', '', changes);
  })();
  return getSettings(db);
}
