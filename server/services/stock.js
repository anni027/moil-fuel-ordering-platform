import crypto from 'node:crypto';
import { audit, actorOf } from '../audit.js';
import { bad, forbidden, notFound, nowIso, num, oneOf, str, todayLusaka, round2 } from '../lib.js';
import { PRODUCTS } from './pricing.js';

const stationToApi = (s) => ({
  code: s.id, name: s.name, location: s.location, manager: s.manager_name, diesel: s.diesel, dieselCap: s.diesel_cap, petrol: s.petrol,
  petrolCap: s.petrol_cap, lastUpdated: s.updated_at,
});

export function listStations(db, user) {
  if (user.role === 'station') return db.prepare('SELECT * FROM stations WHERE id = ?').all(user.station_code).map(stationToApi);
  if (user.role === 'admin') return db.prepare('SELECT * FROM stations ORDER BY id').all().map(stationToApi);
  throw forbidden();
}
export const listPlants = (db) => db.prepare('SELECT id AS code, name, location FROM stations ORDER BY id').all();

function scopedStation(db, user, code) {
  if (user.role === 'station' && user.station_code !== code) throw forbidden('You can only manage your own station');
  const s = db.prepare('SELECT * FROM stations WHERE id = ?').get(code);
  if (!s) throw notFound('Station not found');
  return s;
}

export function listEvents(db, user, code) {
  scopedStation(db, user, code);
  return db.prepare('SELECT e.*, u.name AS user_name FROM stock_events e LEFT JOIN users u ON u.id = e.user_id WHERE e.station_code = ? ORDER BY e.created_at DESC LIMIT 300').all(code)
    .map((e) => ({ id: e.id, date: e.date, station: e.station_code, product: e.product, litres: e.litres, type: e.type, note: e.note, by: e.user_name, createdAt: e.created_at }));
}

export function receiveStock(db, req, code, body) {
  const s = scopedStation(db, req.user, code);
  const product = oneOf(body.product, PRODUCTS, 'Product');
  const litres = num(body.qty, { min: 1, max: 5_000_000, label: 'Quantity received' });
  const supplier = str(body.supplier, { max: 100 }) || 'Supplier delivery';
  const note = str(body.note, { max: 160 }) || 'Delivery note';
  const tank = str(body.tank, { max: 30 });
  const col = product === 'Diesel' ? 'diesel' : 'petrol';
  const cap = s[`${col}_cap`];
  if (cap > 0 && s[col] + litres > cap)
    throw bad(`That would exceed tank capacity. ${product} at ${s.name}: ${s[col]} L in stock, capacity ${cap} L (room for ${round2(cap - s[col])} L).`);
  db.transaction(() => {
    db.prepare(`UPDATE stations SET ${col} = ?, updated_at = ? WHERE id = ?`).run(round2(s[col] + litres), nowIso(), code);
    db.prepare('INSERT INTO stock_events(id,date,station_code,product,litres,type,note,user_id,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(`LOG-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`, str(body.date, { max: 10 }) || todayLusaka(), code, product, litres, 'Received', `${supplier} - ${note}${tank ? ` - ${tank}` : ''}`, req.user.id, nowIso());
    audit(db, actorOf(req), 'stock.received', 'station', code, { product, litres, supplier });
  })();
  return stationToApi(db.prepare('SELECT * FROM stations WHERE id = ?').get(code));
}

export function adjustStock(db, req, code, body) {
  const s = scopedStation(db, req.user, code);
  const product = oneOf(body.product, PRODUCTS, 'Product');
  const litres = num(body.qty, { min: 1, max: 5_000_000, label: 'Litres' });
  const dir = oneOf(body.direction, ['Add', 'Remove'], 'Direction');
  const reason = str(body.reason, { min: 4, max: 200, label: 'A reason' });
  const col = product === 'Diesel' ? 'diesel' : 'petrol';
  const next = dir === 'Add' ? s[col] + litres : s[col] - litres;
  if (next < 0) throw bad(`Cannot remove ${litres} L: only ${s[col]} L of ${product} on record`);
  const cap = s[`${col}_cap`];
  if (cap > 0 && next > cap) throw bad(`That would exceed tank capacity (${cap} L)`);
  db.transaction(() => {
    db.prepare(`UPDATE stations SET ${col} = ?, updated_at = ? WHERE id = ?`).run(round2(next), nowIso(), code);
    db.prepare('INSERT INTO stock_events(id,date,station_code,product,litres,type,note,user_id,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(`LOG-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`, todayLusaka(), code, product, litres, dir === 'Add' ? 'Adjustment +' : 'Adjustment -', reason, req.user.id, nowIso());
    audit(db, actorOf(req), 'stock.adjusted', 'station', code, { product, litres, direction: dir, reason, before: s[col], after: next });
  })();
  return stationToApi(db.prepare('SELECT * FROM stations WHERE id = ?').get(code));
}
