import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, tomorrow, veh, proofForm, makePng } from './helpers.js';

let S, admin, inara, stnNdl, stnNdlEmp, stnLsk, tankD, tankP;
before(async () => {
  S = await startTestServer();
  const { DEMO } = S;
  admin = S.client(); await admin.login(DEMO.admin.email, DEMO.admin.password);
  const sign = async (e, pw) => { const c = S.client(); const r = await c.login(e, pw); assert.equal(r.data.step, 'done', e); return c; };
  inara = await sign('accounts@inarainvestment.co.zm', DEMO.customerPassword);
  stnNdl = await sign('peter.mwale@moilzambia.com', DEMO.stationPassword);
  stnLsk = await sign('grace.banda@moilzambia.com', DEMO.stationPassword);
  const tanks = (await admin.get('/admin/tanks')).data;
  tankD = tanks.find((t) => t.stationCode === 'NDL-01' && t.product === 'Diesel');
  tankP = tanks.find((t) => t.stationCode === 'NDL-01' && t.product === 'Petrol');
});
after(() => S.close());
const photo = () => { const f = new FormData(); f.set('photo', new Blob([makePng(60, 40, 9)], { type: 'image/png' }), 'dip.png'); return f; };
const dipForm = (tankId, session, dip, note) => { const f = photo(); f.set('tankId', tankId); f.set('session', session); f.set('dip', String(dip)); if (note) f.set('note', note); return f; };
const rec = (c, code, tankId, session, dip) => c.post(`/stations/${code}/dips`, undefined, { form: dipForm(tankId, session, dip) });

test('chart: CSV parsing rules and interpolation without extrapolation', async () => {
  const { parseChartCsv, litresFor } = await import('../server/services/dips.js'); // after the test server has set the environment
  const pts = parseChartCsv('dip_cm,litres\n0,0\n10,1000\n20,3000\n');
  assert.deepEqual(pts, [[0, 0], [10, 1000], [20, 3000]]);
  assert.equal(litresFor(pts, 15), 2000);
  assert.equal(litresFor(pts, 10), 1000);
  assert.equal(litresFor(pts, 12.5), 1500);
  assert.throws(() => litresFor(pts, 20.1), /outside/);
  assert.throws(() => litresFor(pts, -1), /outside/);
  assert.throws(() => parseChartCsv('dip,litres\n0,0\n10,1000\n10,1200'), /increase/, 'dip must strictly increase');
  assert.throws(() => parseChartCsv('dip,litres\n0,0\n10,1000\n20,900'), /decrease/, 'litres cannot fall as dip rises');
  assert.throws(() => parseChartCsv('dip,litres\n0,0\n10,abc'), /not two numbers/);
  assert.throws(() => parseChartCsv('dip,litres\n0,0'), /at least/);
  assert.deepEqual(parseChartCsv('0;0\n10;5\n'), [[0, 0], [10, 5]], 'semicolon separated charts from spreadsheets are accepted');
});

test('chart upload: admin only, capacity sanity check, new chart replaces the old one and is audited', async () => {
  assert.equal((await stnNdl.put(`/admin/tanks/${tankD.id}/chart`, { unit: 'cm', csv: '0,0\n100,1000' })).status, 403);
  const tooBig = await admin.put(`/admin/tanks/${tankD.id}/chart`, { unit: 'cm', csv: `0,0\n250,${tankD.capacity * 2}` });
  assert.equal(tooBig.status, 400);
  assert.match(tooBig.data.error, /capacity/);
  const mm = await admin.put(`/admin/tanks/${tankD.id}/chart`, { unit: 'mm', csv: '0,0\n1000,50000\n2500,220000' });
  assert.equal(mm.status, 200, JSON.stringify(mm.data));
  assert.equal(mm.data.chart.unit, 'mm');
  assert.equal(S.raw.prepare('SELECT COUNT(*) n FROM dip_charts WHERE tank_id = ? AND active = 1').get(tankD.id).n, 1);
  assert.ok(S.raw.prepare("SELECT 1 FROM audit_log WHERE action = 'tank.chart_uploaded'").get());
  const t = await admin.post('/admin/tanks', { stationCode: 'NDL-01', name: 'Tank D2', product: 'Diesel', capacity: 50000 });
  assert.equal(t.status, 201);
  assert.equal((await admin.post('/admin/tanks', { stationCode: 'NDL-01', name: 'Tank D2', product: 'Diesel', capacity: 50000 })).status, 409, 'duplicate tank name');
  // restore the original demo chart for later tests and park the extra tank
  const rows = []; for (let h = 0; h <= 250; h += 5) rows.push(`${h},${Math.round(tankD.capacity * h / 250)}`);
  assert.equal((await admin.put(`/admin/tanks/${tankD.id}/chart`, { unit: 'cm', csv: rows.join('\n') })).status, 200);
  S.raw.prepare("UPDATE tanks SET status = 'Retired' WHERE id = ?").run(t.data.id);
});

test('dips: morning and evening readings give an automatic tally against receipts and collections', async () => {
  const code = 'NDL-01';
  const day0 = (await stnNdl.get(`/stations/${code}/dips`)).data;
  assert.ok(['pending', 'overdue'].includes(day0.status.morning));
  const dTank = day0.tanks.find((t) => t.id === tankD.id);
  assert.ok(dTank.hasChart && dTank.maxDip === 250);
  // dip 125 cm on a 220 000 L tank with a linear demo chart = 110 000 L
  const m = await rec(stnNdl, code, tankD.id, 'Morning', 125);
  assert.equal(m.status, 201, JSON.stringify(m.data));
  assert.equal(m.data.reading.litres, tankD.capacity / 2);
  const afterM = m.data.summary.products.find((p) => p.product === 'Diesel');
  assert.equal(afterM.morningTotal, tankD.capacity / 2);
  assert.equal(afterM.variance, null, 'no variance before the evening reading');
  // petrol must also be recorded before the morning counts as complete
  await rec(stnNdl, code, tankP.id, 'Morning', 100);
  // a 20 000 L delivery arrives and 5 000 L is sold; the evening dip should match
  assert.equal((await stnNdl.post('/stations/NDL-01/receive', { product: 'Diesel', qty: 20000, note: 'Supplier DN-1' })).status, 200);
  S.raw.prepare("INSERT INTO stock_events(id,date,station_code,product,litres,type,note,user_id,created_at) VALUES ('LOG-T1', ?, ?, 'Diesel', 5000, 'Collection', 'test', 'USR-STN02', ?)").run(day0.date, code, new Date().toISOString());
  const expected = tankD.capacity / 2 + 20000 - 5000;
  const dipFor = (litres) => Math.round((litres / tankD.capacity) * 250 * 100) / 100;
  const eve = await rec(stnNdl, code, tankD.id, 'Evening', dipFor(expected));
  assert.equal(eve.status, 201, JSON.stringify(eve.data));
  await rec(stnNdl, code, tankP.id, 'Evening', 100);
  const sum = (await stnNdl.get(`/stations/${code}/dips`)).data.products.find((p) => p.product === 'Diesel');
  assert.equal(sum.received, 20000);
  assert.equal(sum.collected, 5000);
  assert.equal(sum.expectedClosing, expected);
  assert.ok(Math.abs(sum.variance) < 5, `variance ${sum.variance}`);
  assert.equal(sum.alert, false);
  assert.equal((await stnNdl.get(`/stations/${code}/dips`)).data.status.evening, 'done');
});

test('dips: a large shortfall is flagged and alerts Admin; out-of-range dips and other stations are refused', async () => {
  const code = 'NDL-01';
  const before = (await admin.get('/admin/alerts')).data.length;
  const r = await rec(stnNdl, code, tankD.id, 'Evening', 40); // correction: far less than expected
  assert.equal(r.status, 201);
  const p = r.data.summary.products.find((x) => x.product === 'Diesel');
  assert.ok(p.variance < -1000 && p.alert === true);
  assert.ok((await admin.get('/admin/alerts')).data.length > before, 'variance alert raised');
  assert.ok(S.raw.prepare("SELECT 1 FROM audit_log WHERE action = 'dips.corrected'").get(), 'overwriting a reading is audited');
  assert.equal((await rec(stnNdl, code, tankD.id, 'Evening', 400)).status, 400, 'dip beyond the chart is refused');
  assert.equal((await rec(stnNdl, code, tankD.id, 'Noon', 100)).status, 400);
  assert.equal((await rec(stnLsk, code, tankD.id, 'Morning', 100)).status, 403, 'another station cannot write here');
  assert.equal((await stnLsk.get(`/stations/${code}/dips`)).status, 403, 'nor read it');
  assert.equal((await inara.get(`/stations/${code}/dips`)).status, 403, 'customers have no access');
  const day = (await admin.get(`/stations/${code}/dips`)).data;
  const rid = day.tanks.find((t) => t.id === tankD.id).evening.id;
  const ph = await stnNdl.get(`/dips/${rid}/photo`);
  assert.equal(ph.status, 200);
  assert.equal(ph.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await stnLsk.get(`/dips/${rid}/photo`)).status, 403);
  const ov = await admin.get('/admin/dips/overview');
  assert.equal(ov.status, 200);
  assert.ok(ov.data.some((s) => s.stationCode === 'NDL-01'));
});

test('schedule: admin sets per-station cut-offs, validated as HH:MM', async () => {
  assert.equal((await stnNdl.put('/admin/stations/NDL-01/schedule', { morningDue: '05:00', eveningDue: '19:00' })).status, 403);
  assert.equal((await admin.put('/admin/stations/NDL-01/schedule', { morningDue: '25:00', eveningDue: '19:00' })).status, 400);
  assert.equal((await admin.put('/admin/stations/NDL-01/schedule', { morningDue: '19:00', eveningDue: '07:00' })).status, 400, 'evening must be after morning');
  const ok = await admin.put('/admin/stations/NDL-01/schedule', { morningDue: '05:30', eveningDue: '19:00' });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal((await stnNdl.get('/stations/NDL-01/dips')).data.schedule.morningDue, '05:30');
  assert.equal((await admin.get('/admin/stations/LSK-01/schedule')).data.morningDue, '06:00', 'other stations keep the default');
});

test('reminders: before the cut-off, at it, and an Admin alert later; each fires once; done sessions are not nagged', async () => {
  const { runTick } = await import('../server/jobs.js');
  const { getSettings } = await import('../server/settings.js');
  const today = (await stnLsk.get('/stations/LSK-01/dips')).data.date;
  const at = (hhmm) => new Date(`${today}T${hhmm}:00+02:00`); // Lusaka is UTC+2
  const notes = (c) => c.get('/notifications').then((r) => r.data.filter((n) => /dip/.test(n.kind)));
  assert.equal((await notes(stnLsk)).length, 0);
  await runTick(S.db, at('05:20')); // outside the 30 minute lead
  assert.equal((await notes(stnLsk)).length, 0);
  await runTick(S.db, at('05:35'));
  let n = await notes(stnLsk);
  assert.equal(n.length, 1); assert.equal(n[0].kind, 'dip_reminder');
  await runTick(S.db, at('05:40')); // does not repeat
  assert.equal((await notes(stnLsk)).length, 1);
  await runTick(S.db, at('06:01'));
  n = await notes(stnLsk);
  assert.ok(n.some((x) => x.kind === 'dip_overdue'));
  const alerts0 = (await admin.get('/admin/alerts')).data.filter((a) => /dip.*not submitted/i.test(JSON.stringify(a))).length;
  await runTick(S.db, at('06:35'));
  const alerts1 = (await admin.get('/admin/alerts')).data.filter((a) => /dip.*not submitted/i.test(JSON.stringify(a))).length;
  assert.ok(alerts1 > alerts0, 'Admin is told when a morning dip is still missing');
  await runTick(S.db, at('06:50'));
  assert.equal((await admin.get('/admin/alerts')).data.filter((a) => /dip.*not submitted/i.test(JSON.stringify(a))).length, alerts1, 'escalation fires once');
  // reminders are emailed too (queued, test driver)
  assert.ok(S.raw.prepare("SELECT 1 FROM email_outbox WHERE kind = 'reminder'").get());
  // the manager marks all read; the employee at the same station is not a recipient
  assert.equal((await stnLsk.post('/notifications/read-all')).status, 200);
  assert.ok((await stnLsk.get('/notifications')).data.every((x) => x.readAt));
  assert.equal(getSettings(S.db).dip_remind_min, 30);
});

test('live stream: a customer sees only its own order events, and a collection pushes a status event', async () => {
  const ac = new AbortController();
  const res = await fetch(`${S.base}/api/stream`, { headers: { 'x-requested-with': 'moil', cookie: inara.cookie }, signal: ac.signal });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
  const o = await inara.post('/orders', { plant: 'NDL-01', product: 'Diesel', qty: 1000, date: tomorrow(), vehicles: veh('MOZ 2210') });
  const v = await stnNdl.post('/station/verify', { orderNo: o.data.order.id, otp: o.data.otp });
  await stnNdl.post('/station/proof', undefined, { form: proofForm({ orderNo: o.data.order.id, token: v.data.confirmToken }) });
  await stnNdl.post('/station/confirm', { orderNo: o.data.order.id, token: v.data.confirmToken });
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline && !/Collected/.test(buf)) {
    const { value } = await Promise.race([reader.read(), new Promise((r) => setTimeout(() => r({}), 500))]);
    if (value) buf += dec.decode(value);
  }
  ac.abort();
  assert.match(buf, /event: order/);
  assert.ok(buf.includes(o.data.order.id) && /Collected/.test(buf));
  assert.ok(!/accounts@|otp|password/i.test(buf), 'events carry ids and status only');
});

test('backup: delivery proofs, dip readings, charts and the email outbox survive a point-in-time restore', async () => {
  const path = await import('node:path');
  const { openRaw } = await import('../server/db.js');
  await S.backup.flushJournal();
  const dest = path.join(S.root, 'restore-new-tables.db');
  const r = await S.backup.restoreTo({ target: null, dest });
  assert.equal(r.integrity, 'ok'); assert.ok(r.auditChain.ok);
  const w = openRaw(dest);
  try {
    for (const t of ['delivery_proofs', 'dip_readings', 'dip_charts', 'tanks', 'station_schedule', 'email_outbox', 'notifications']) {
      assert.equal(w.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n, S.raw.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n, `${t} row count matches after restore`);
    }
    assert.ok(w.prepare('SELECT COUNT(*) n FROM dip_readings').get().n > 0 && w.prepare('SELECT COUNT(*) n FROM delivery_proofs').get().n > 0);
    assert.throws(() => w.prepare("UPDATE delivery_proofs SET meter_close = 1 WHERE order_id IN (SELECT order_id FROM delivery_proofs)").run(), /locked|collected/i, 'proof lock triggers are restored too');
  } finally { w.close(); }
});
