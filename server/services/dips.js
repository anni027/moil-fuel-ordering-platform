import { audit, actorOf } from '../audit.js';
import { raiseAlert } from '../alerts.js';
import { events } from '../events.js';
import { storeImage } from '../files.js';
import { bad, conflict, forbidden, notFound, nowIso, num, oneOf, round2, str, todayLusaka, uid, addDays } from '../lib.js';
import { PRODUCTS } from './pricing.js';

// ---------- dip charts (the calibration table of a tank: dip height -> litres) ----------
export function parseChartCsv(text) {
  const lines = String(text || '').replace(/^﻿/, '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) throw bad('The chart needs at least 2 data rows (dip, litres).');
  if (lines.length > 3001) throw bad('The chart is too long (max 3000 rows).');
  const pts = [];
  for (const [i, l] of lines.entries()) {
    const cells = l.split(/[,;\t]/).map((c) => c.trim().replace(/^"|"$/g, ''));
    const a = Number(cells[0]); const b = Number(cells[1]);
    if (i === 0 && (Number.isNaN(a) || Number.isNaN(b))) continue; // header
    if (cells.length < 2 || !Number.isFinite(a) || !Number.isFinite(b) || cells[0] === '' || cells[1] === '') throw bad(`Row ${i + 1} is not two numbers: "${l.slice(0, 40)}"`);
    if (a < 0 || b < 0) throw bad(`Row ${i + 1}: values cannot be negative.`);
    pts.push([a, b]);
  }
  if (pts.length < 2) throw bad('The chart needs at least 2 data rows.');
  for (let i = 1; i < pts.length; i++) {
    if (pts[i][0] <= pts[i - 1][0]) throw bad(`Dip values must increase on every row (problem near dip ${pts[i][0]}).`);
    if (pts[i][1] < pts[i - 1][1]) throw bad(`Litres cannot decrease as the dip goes up (problem near dip ${pts[i][0]}).`);
  }
  return pts;
}

// Linear interpolation between the two nearest chart rows. Outside the chart range is refused, never extrapolated.
export function litresFor(points, dip) {
  const first = points[0]; const last = points[points.length - 1];
  if (dip < first[0] || dip > last[0]) throw bad(`A dip of ${dip} is outside this tank's chart (${first[0]} to ${last[0]}). Check the reading, or ask Admin to correct the chart.`);
  let lo = 0; let hi = points.length - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (points[mid][0] <= dip) lo = mid; else hi = mid; }
  const [d0, l0] = points[lo]; const [d1, l1] = points[hi];
  return round2(d1 === d0 ? l0 : l0 + ((dip - d0) / (d1 - d0)) * (l1 - l0));
}

const tankToApi = (t, chart) => ({ id: t.id, stationCode: t.station_code, name: t.name, product: t.product, capacity: t.capacity, status: t.status, chart: chart ? { id: chart.id, unit: chart.unit, rows: JSON.parse(chart.points).length, min: JSON.parse(chart.points)[0][0], max: JSON.parse(chart.points).at(-1)[0], maxLitres: JSON.parse(chart.points).at(-1)[1], uploadedAt: chart.uploaded_at } : null });
const activeChart = (db, tankId) => db.prepare('SELECT * FROM dip_charts WHERE tank_id = ? AND active = 1 ORDER BY uploaded_at DESC LIMIT 1').get(tankId);

export function listTanks(db, stationCode) {
  const rows = stationCode ? db.prepare('SELECT * FROM tanks WHERE station_code = ? ORDER BY name').all(stationCode) : db.prepare('SELECT * FROM tanks ORDER BY station_code, name').all();
  return rows.map((t) => tankToApi(t, activeChart(db, t.id)));
}
export function createTank(db, req, body) {
  const code = str(body.stationCode, { min: 2, max: 20, label: 'Station' });
  if (!db.prepare('SELECT 1 FROM stations WHERE id = ?').get(code)) throw bad('Unknown station');
  const name = str(body.name, { min: 1, max: 30, label: 'Tank name' });
  const product = oneOf(body.product, PRODUCTS, 'Product');
  const capacity = num(body.capacity, { min: 1, max: 5e6, label: 'Capacity (litres)' });
  if (db.prepare('SELECT 1 FROM tanks WHERE station_code = ? AND name = ?').get(code, name)) throw conflict('That station already has a tank with this name');
  const id = uid('TNK');
  db.prepare('INSERT INTO tanks(id,station_code,name,product,capacity) VALUES (?,?,?,?,?)').run(id, code, name, product, capacity);
  audit(db, actorOf(req), 'tank.created', 'tank', id, { code, name, product, capacity });
  return tankToApi(db.prepare('SELECT * FROM tanks WHERE id = ?').get(id), null);
}
export function setChart(db, req, tankId, body) {
  const t = db.prepare('SELECT * FROM tanks WHERE id = ?').get(tankId);
  if (!t) throw notFound('Tank not found');
  const unit = oneOf(body.unit || 'cm', ['cm', 'mm'], 'Unit');
  const pts = parseChartCsv(body.csv);
  const top = pts[pts.length - 1][1];
  if (top > t.capacity * 1.02) throw bad(`The chart reaches ${top} L but this tank's capacity is ${t.capacity} L. Check the chart or the tank capacity.`);
  const id = uid('CHT');
  db.transaction(() => {
    db.prepare('UPDATE dip_charts SET active = 0 WHERE tank_id = ?').run(tankId);
    db.prepare('INSERT INTO dip_charts(id,tank_id,unit,points,active,uploaded_by,uploaded_at,note) VALUES (?,?,?,?,1,?,?,?)').run(id, tankId, unit, JSON.stringify(pts), req.user?.id || null, nowIso(), str(body.note, { max: 200 }));
    audit(db, actorOf(req), 'tank.chart_uploaded', 'tank', tankId, { rows: pts.length, unit, maxLitres: top });
  })();
  return tankToApi(t, activeChart(db, tankId));
}

// ---------- schedule ----------
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
export function getSchedule(db, code, settings) {
  const s = db.prepare('SELECT * FROM station_schedule WHERE station_code = ?').get(code);
  return { morningDue: s?.morning_due || settings.dip_morning_due, eveningDue: s?.evening_due || settings.dip_evening_due, remindMin: s?.remind_min ?? settings.dip_remind_min, custom: !!s };
}
export function setSchedule(db, req, code, body) {
  if (!db.prepare('SELECT 1 FROM stations WHERE id = ?').get(code)) throw notFound('Station not found');
  const m = str(body.morningDue, { max: 5, label: 'Morning cut-off' }); const e = str(body.eveningDue, { max: 5, label: 'Evening cut-off' });
  if (!HHMM.test(m) || !HHMM.test(e)) throw bad('Cut-off times must look like 06:00 and 18:00');
  if (m >= e) throw bad('The morning cut-off must be earlier than the evening cut-off');
  const rm = num(body.remindMin ?? 30, { min: 0, max: 240, int: true, label: 'Reminder lead time' });
  db.prepare('INSERT INTO station_schedule(station_code,morning_due,evening_due,remind_min) VALUES (?,?,?,?) ON CONFLICT(station_code) DO UPDATE SET morning_due=excluded.morning_due, evening_due=excluded.evening_due, remind_min=excluded.remind_min').run(code, m, e, rm);
  audit(db, actorOf(req), 'dips.schedule_set', 'station', code, { m, e, rm });
  return getSchedule(db, code, req.settings);
}

// ---------- readings ----------
function scopedStation(db, user, code) {
  if (user.role === 'station' && user.station_code !== code) throw forbidden('You can only work with your own station');
  const s = db.prepare('SELECT * FROM stations WHERE id = ?').get(code);
  if (!s) throw notFound('Station not found');
  return s;
}
const hhmmNow = (d = new Date()) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Lusaka', hour: '2-digit', minute: '2-digit', hour12: false }).format(d);

export function recordReading(db, req, code, body, file) {
  scopedStation(db, req.user, code);
  const tank = db.prepare('SELECT * FROM tanks WHERE id = ? AND station_code = ?').get(str(body.tankId, { min: 3, max: 40, label: 'Tank' }), code);
  if (!tank || tank.status !== 'Active') throw notFound('Tank not found at this station');
  const session = oneOf(body.session, ['Morning', 'Evening'], 'Session');
  const chart = activeChart(db, tank.id);
  if (!chart) throw bad(`${tank.name} has no dip chart yet. Ask Admin to upload one.`);
  const date = todayLusaka();
  const dip = num(body.dip, { min: 0, max: 1e6, label: 'Dip reading' });
  const litres = litresFor(JSON.parse(chart.points), dip);
  const photo = file?.buffer ? storeImage(file.buffer, 'Dipstick photo') : null;
  const sched = getSchedule(db, code, req.settings);
  const due = session === 'Morning' ? sched.morningDue : sched.eveningDue;
  const late = hhmmNow() > due ? 1 : 0;
  const existing = db.prepare('SELECT * FROM dip_readings WHERE tank_id = ? AND date = ? AND session = ?').get(tank.id, date, session);
  const id = existing?.id || uid('DIP');
  db.transaction(() => {
    db.prepare(`INSERT INTO dip_readings(id,station_code,tank_id,date,session,dip,unit,litres,chart_id,photo_sha,photo_mime,note,recorded_by,recorded_at,late)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(tank_id,date,session) DO UPDATE SET dip=excluded.dip, unit=excluded.unit, litres=excluded.litres, chart_id=excluded.chart_id, photo_sha=COALESCE(excluded.photo_sha, photo_sha), photo_mime=COALESCE(excluded.photo_mime, photo_mime), note=excluded.note, recorded_by=excluded.recorded_by, recorded_at=excluded.recorded_at, late=MIN(late, excluded.late)`)
      .run(id, code, tank.id, date, session, dip, chart.unit, litres, chart.id, photo?.sha || null, photo?.mime || null, str(body.note, { max: 200 }), req.user.id, nowIso(), late);
    audit(db, actorOf(req), existing ? 'dips.corrected' : 'dips.recorded', 'tank', tank.id, { session, dip, litres, previous: existing ? { dip: existing.dip, litres: existing.litres } : undefined });
  })();
  events.emit('live', { type: 'dips', plantCode: code });
  const sum = stationDay(db, req.user, code, date, req.settings);
  if (sum.status[session.toLowerCase()] === 'done') { // every tank is in: the reminders for this session are no longer needed
    const r = db.prepare(`UPDATE notifications SET read_at = ? WHERE read_at IS NULL AND kind IN ('dip_reminder','dip_overdue') AND title LIKE ? AND user_id IN (SELECT id FROM users WHERE station_code = ?)`).run(nowIso(), `${session} tank dip%`, code);
    if (r.changes) events.emit('live', { type: 'notification', userId: req.user.id });
  }
  const prod = sum.products.find((p) => p.product === tank.product);
  if (session === 'Evening' && prod?.alert) raiseAlert(db, 'warning', 'dip_variance', `${sum.stationName}: ${tank.product} tally variance ${prod.variance} L (${prod.variancePct}%) on ${date}. Expected ${prod.expectedClosing} L, dipped ${prod.eveningTotal} L.`);
  return { reading: { id, tank: tank.name, session, dip, unit: chart.unit, litres, late: !!late }, summary: sum };
}

export function readingPhoto(db, user, id) {
  const r = db.prepare('SELECT station_code, photo_sha, photo_mime FROM dip_readings WHERE id = ?').get(id);
  if (!r || !r.photo_sha) throw notFound('No photo');
  scopedStation(db, user, r.station_code);
  return { sha: r.photo_sha, mime: r.photo_mime };
}

// The daily tally: dip -> litres per tank, summed per product, compared with what the system expects.
export function stationDay(db, user, code, date = todayLusaka(), settings) {
  const st = scopedStation(db, user, code);
  const sched = getSchedule(db, code, settings);
  const tanks = db.prepare("SELECT * FROM tanks WHERE station_code = ? AND status = 'Active' ORDER BY name").all(code);
  const reads = db.prepare('SELECT r.*, u.name AS by_name FROM dip_readings r LEFT JOIN users u ON u.id = r.recorded_by WHERE r.station_code = ? AND r.date = ?').all(code, date);
  const prevDate = addDays(date, -1);
  const prevEve = db.prepare("SELECT tank_id, litres FROM dip_readings WHERE station_code = ? AND date = ? AND session = 'Evening'").all(code, prevDate);
  const events_ = db.prepare('SELECT product, type, litres FROM stock_events WHERE station_code = ? AND date = ?').all(code, date);
  const tol = settings.dip_variance_pct;
  const tankRows = tanks.map((t) => {
    const m = reads.find((r) => r.tank_id === t.id && r.session === 'Morning'); const e = reads.find((r) => r.tank_id === t.id && r.session === 'Evening');
    const ch = activeChart(db, t.id);
    const rd = (r) => r && { id: r.id, dip: r.dip, unit: r.unit, litres: r.litres, late: !!r.late, hasPhoto: !!r.photo_sha, by: r.by_name, at: r.recorded_at, note: r.note };
    return { id: t.id, name: t.name, product: t.product, capacity: t.capacity, hasChart: !!ch, unit: ch?.unit || 'cm', maxDip: ch ? JSON.parse(ch.points).at(-1)[0] : null, morning: rd(m) || null, evening: rd(e) || null };
  });
  const products = [...new Set(tanks.map((t) => t.product))].map((product) => {
    const ts = tankRows.filter((t) => t.product === product);
    const mDone = ts.every((t) => t.morning); const eDone = ts.every((t) => t.evening);
    const sum = (k) => round2(ts.reduce((a, t) => a + (t[k]?.litres || 0), 0));
    const ev = events_.filter((e) => e.product === product);
    const received = round2(ev.filter((e) => e.type === 'Received').reduce((a, e) => a + e.litres, 0));
    const collected = round2(ev.filter((e) => e.type === 'Collection').reduce((a, e) => a + e.litres, 0));
    const adjPlus = round2(ev.filter((e) => e.type === 'Adjustment +').reduce((a, e) => a + e.litres, 0));
    const adjMinus = round2(ev.filter((e) => e.type === 'Adjustment -').reduce((a, e) => a + e.litres, 0));
    const morningTotal = mDone ? sum('morning') : null; const eveningTotal = eDone ? sum('evening') : null;
    const expectedClosing = mDone ? round2(morningTotal + received - collected + adjPlus - adjMinus) : null;
    const variance = mDone && eDone ? round2(eveningTotal - expectedClosing) : null;
    const variancePct = variance === null ? null : round2((Math.abs(variance) / Math.max(1, expectedClosing)) * 100);
    const prevTotal = ts.every((t) => prevEve.find((p) => p.tank_id === t.id)) ? round2(ts.reduce((a, t) => a + prevEve.find((p) => p.tank_id === t.id).litres, 0)) : null;
    const overnight = mDone && prevTotal !== null ? round2(morningTotal - prevTotal) : null;
    const latest = eDone ? eveningTotal : mDone ? morningTotal : null;
    const system = st[product === 'Diesel' ? 'diesel' : 'petrol'];
    return { product, tanks: ts.length, morningTotal, eveningTotal, received, collected, adjustments: round2(adjPlus - adjMinus), expectedClosing, variance, variancePct, alert: variancePct !== null && variancePct > tol,
      yesterdayClosing: prevTotal, overnightChange: overnight, overnightAlert: overnight !== null && Math.abs(overnight) / Math.max(1, prevTotal) * 100 > tol,
      latestDip: latest, systemStock: system, systemDelta: latest === null ? null : round2(latest - system), morningDone: mDone, eveningDone: eDone };
  });
  const now = hhmmNow();
  const state = (s, due) => { const all = tankRows.length > 0 && tankRows.every((t) => t[s.toLowerCase()]); return all ? 'done' : now > due ? 'overdue' : 'pending'; };
  return { stationCode: code, stationName: st.name, date, schedule: sched, nowLocal: now, tolerancePct: tol, tanks: tankRows, products,
    status: { morning: tankRows.length ? state('Morning', sched.morningDue) : 'none', evening: tankRows.length ? state('Evening', sched.eveningDue) : 'none' } };
}

export function dipHistory(db, user, code, days = 14) {
  scopedStation(db, user, code);
  const from = addDays(todayLusaka(), -days);
  return db.prepare("SELECT date, session, SUM(litres) AS litres, COUNT(*) AS tanks, MIN(late) AS min_late, MAX(late) AS max_late FROM dip_readings WHERE station_code = ? AND date >= ? GROUP BY date, session ORDER BY date DESC, session").all(code, from)
    .map((r) => ({ date: r.date, session: r.session, litres: round2(r.litres), tanks: r.tanks, late: !!r.max_late }));
}
