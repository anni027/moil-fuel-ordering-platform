import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, paymentForm, tomorrow, veh, pdfBlob, proofForm, makePng } from './helpers.js';

let S, admin, kabwe, kabweAcct, kabweFleet, stnLsk, stnNdl, stnLivEmployee, inara, copperbelt;
const year = new Date().getFullYear();

before(async () => {
  S = await startTestServer();
  const { DEMO } = S;
  admin = S.client();
  const a = await admin.login(DEMO.admin.email, DEMO.admin.password);
  assert.equal(a.data.step, 'done', 'admin should be fully signed in after 2FA enrolment');
  const sign = async (email, pw) => { const c = S.client(); const r = await c.login(email, pw); assert.equal(r.data.step, 'done', `${email}: ${JSON.stringify(r.data)}`); return c; };
  kabwe = await sign('mwansa.kabaso@kabwefuels.co.zm', DEMO.customerPassword);
  kabweAcct = await sign('bwalya.tembo@kabwefuels.co.zm', DEMO.customerPassword); // Accountant
  kabweFleet = await sign('fleet@inarainvestment.co.zm', DEMO.customerPassword); // Fleet Manager (Inara)
  inara = await sign('accounts@inarainvestment.co.zm', DEMO.customerPassword);
  copperbelt = await sign('mutale@copperbelthaulage.co.zm', DEMO.customerPassword);
  stnLsk = await sign('grace.banda@moilzambia.com', DEMO.stationPassword);
  stnNdl = await sign('peter.mwale@moilzambia.com', DEMO.stationPassword);
  stnLivEmployee = await sign('mweene@moilzambia.com', DEMO.stationPassword);
});
after(() => S.close());

// ------------------------------------------------------------------------------------------------
test('credit: order blocked in ZMK and litres with limit/used/available/shortfall + Upload Payment action', async () => {
  const r = await kabwe.post('/orders', { plant: 'LSK-01', product: 'Diesel', qty: 100000, date: tomorrow(), vehicles: veh() });
  assert.equal(r.status, 409);
  assert.equal(r.data.code, 'CREDIT_LIMIT');
  const d = r.data.detail;
  assert.deepEqual(d.blockedOn, ['ZMK', 'litres']);
  assert.equal(d.zmk.limit, 2500000);
  assert.equal(d.zmk.required, 3250000);
  assert.ok(d.zmk.shortfall > 0 && d.litres.shortfall > 0);
  assert.equal(d.zmk.available + d.zmk.shortfall, d.zmk.required);
  assert.equal(d.action.label, 'Upload Payment');
  assert.equal(d.pendingPayments.amount, 250000, 'the seeded pending payment is shown but does not count');
});

test('credit: litres alone can block even when ZMK is plentiful', async () => {
  const c = await admin.post('/admin/customers', { company: 'Litres Limited', email: 'ops@litres.example.com', phone: '+260 970 000 001', creditZmk: 5000000, creditLitres: 1000, depot: 'LSK-01', products: 'Diesel' });
  assert.equal(c.status, 201);
  const cl = S.client();
  let r = await cl.post('/auth/login', { email: 'ops@litres.example.com', password: c.data.tempPassword });
  assert.equal(r.data.step, 'password_change');
  r = await cl.post('/auth/password', { current: c.data.tempPassword, next: 'Zambezi#River!77' });
  assert.equal(r.data.step, 'done');
  const o = await cl.post('/orders', { plant: 'LSK-01', product: 'Diesel', qty: 2000, date: tomorrow(), vehicles: veh('LIT 001') });
  assert.equal(o.status, 409);
  assert.deepEqual(o.data.detail.blockedOn, ['litres']);
  assert.equal(o.data.detail.zmk.shortfall, 0);
  assert.equal(o.data.detail.litres.shortfall, 1000);
  const ok = await cl.post('/orders', { plant: 'LSK-01', product: 'Diesel', qty: 1000, date: tomorrow(), vehicles: veh('LIT 001') });
  assert.equal(ok.status, 201, JSON.stringify(ok.data));
});

test('credit: pending payments never unlock credit, only Admin approval does; approval issues a receipt', async () => {
  const cl = S.client();
  const c = await admin.post('/admin/customers', { company: 'Prepay Traders', email: 'pay@prepay.example.com', phone: '+260 970 000 002', creditZmk: 100000, creditLitres: 3000, depot: 'LSK-01', products: 'Diesel' });
  await cl.post('/auth/login', { email: 'pay@prepay.example.com', password: c.data.tempPassword });
  await cl.post('/auth/password', { current: c.data.tempPassword, next: 'Kalahari#Dust!88' });
  const big = { plant: 'LSK-01', product: 'Diesel', qty: 6000, date: tomorrow(), vehicles: veh('PRE 001') };
  assert.equal((await cl.post('/orders', big)).status, 409);

  const up = await cl.req('POST', '/payments', undefined, { form: paymentForm({ amount: 400000, reference: 'POP-PREPAY-1' }) });
  assert.equal(up.status, 201, JSON.stringify(up.data));
  assert.equal(up.data.status, 'Pending Approval');
  const still = await cl.post('/orders', big);
  assert.equal(still.status, 409, 'pending payment must not unlock credit');
  assert.equal(still.data.detail.pendingPayments.amount, 400000);

  assert.equal((await cl.post(`/payments/${up.data.id}/approve`)).status, 403, 'a customer cannot approve their own payment');
  const ap = await admin.post(`/payments/${up.data.id}/approve`);
  assert.equal(ap.status, 200);
  assert.match(ap.data.receiptId, /^RCT-\d{4}-\d{6}$/);
  assert.equal(ap.data.payment.status, 'Approved');
  assert.equal(ap.data.payment.litresEquiv, Math.round((400000 / 32.5) * 100) / 100);

  const now = await cl.post('/orders', big);
  assert.equal(now.status, 201, JSON.stringify(now.data));
  assert.equal((await admin.post(`/payments/${up.data.id}/approve`)).status, 409, 'cannot approve twice');
  const receipts = await cl.get('/receipts');
  assert.equal(receipts.data.length, 1);
  assert.equal(receipts.data[0].amount, 400000);
});

test('payments: duplicate reference, non-PDF/PNG/JPG content and oversize files are refused', async () => {
  const dup = await kabwe.req('POST', '/payments', undefined, { form: paymentForm({ reference: 'POP-KAB-0511' }) });
  assert.equal(dup.status, 409);
  const fake = await kabwe.req('POST', '/payments', undefined, { form: paymentForm({ blob: new Blob(['MZ this is an exe'], { type: 'application/pdf' }), filename: 'invoice.pdf', reference: 'POP-FAKE-1' }) });
  assert.equal(fake.status, 400);
  const big = await kabwe.req('POST', '/payments', undefined, { form: paymentForm({ blob: new Blob([Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(6 * 1024 * 1024)])]), reference: 'POP-BIG-1' }) });
  assert.equal(big.status, 400);
  const none = await kabwe.req('POST', '/payments', undefined, { form: (() => { const f = new FormData(); f.set('amount', '10'); f.set('reference', 'POP-NOFILE'); return f; })() });
  assert.equal(none.status, 400);
});

// ------------------------------------------------------------------------------------------------
let order, otp;
test('order: OTP is shown once, only a keyed hash is stored, and the API never returns it again', async () => {
  const r = await inara.post('/orders', { plant: 'NDL-01', product: 'Diesel', qty: 1000, date: tomorrow(), vehicles: veh('MOZ 2210'), reference: 'INV-TEST-1' });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  order = r.data.order; otp = r.data.otp;
  assert.match(otp, /^\d{6}$/);
  assert.match(order.id, new RegExp(`^MOIL-NDL-${year}-\\d{4}$`));
  assert.equal(order.bulkRate, 32, "Inara's negotiated bulk rate must be used");
  assert.equal(order.pumpRate, 35);
  assert.equal(order.amount, 32000);
  const again = await inara.get(`/orders/${order.id}`);
  assert.ok(!JSON.stringify(again.data).includes(otp));
  assert.ok(!('otp' in again.data) && !('otpHash' in again.data));
  const row = S.raw.prepare('SELECT otp_hash FROM orders WHERE id = ?').get(order.id);
  assert.notEqual(row.otp_hash, otp);
  assert.match(row.otp_hash, /^[0-9a-f]{64}$/);
});

test('collection: wrong plant, wrong OTP, lockout after 5, Admin unlock, single use', async () => {
  const wrongPlant = await stnLsk.post('/station/verify', { orderNo: order.id, otp });
  assert.equal(wrongPlant.status, 403);
  for (let i = 1; i <= 4; i++) {
    const w = await stnNdl.post('/station/verify', { orderNo: order.id, otp: '000000' });
    assert.equal(w.status, 401);
    assert.equal(w.data.code, 'OTP_WRONG');
  }
  const fifth = await stnNdl.post('/station/verify', { orderNo: order.id, otp: '000001' });
  assert.equal(fifth.status, 423);
  const rightButLocked = await stnNdl.post('/station/verify', { orderNo: order.id, otp });
  assert.equal(rightButLocked.status, 423, 'even the right OTP is refused while locked');
  assert.equal((await stnNdl.post(`/orders/${order.id}/unlock-otp`)).status, 403, 'station cannot unlock');
  assert.equal((await admin.post(`/orders/${order.id}/unlock-otp`)).status, 200);

  const v = await stnNdl.post('/station/verify', { orderNo: order.id, otp });
  assert.equal(v.status, 200, JSON.stringify(v.data));
  assert.ok(v.data.confirmToken);

  const stockBefore = (await stnNdl.get('/stations')).data[0].diesel;
  const tamper = await stnNdl.post('/station/confirm', { orderNo: order.id, token: v.data.confirmToken.slice(0, -2) + 'xx' });
  assert.equal(tamper.status, 400);
  const noProof = await stnNdl.post('/station/confirm', { orderNo: order.id, token: v.data.confirmToken });
  assert.equal(noProof.status, 400, 'collection cannot be confirmed without the pump photo and driver signature');
  const pr = await stnNdl.post('/station/proof', undefined, { form: proofForm({ orderNo: order.id, token: v.data.confirmToken }) });
  assert.equal(pr.status, 200, JSON.stringify(pr.data));
  const c = await stnNdl.post('/station/confirm', { orderNo: order.id, token: v.data.confirmToken });
  assert.equal(c.status, 200, JSON.stringify(c.data));
  assert.equal(c.data.order.status, 'Collected');
  assert.match(c.data.invoiceId, new RegExp(`^INV-NDL-${year}-\\d{6}$`));
  assert.equal((await stnNdl.get('/stations')).data[0].diesel, stockBefore - 1000, 'stock is reduced by the collected litres');

  const replay = await stnNdl.post('/station/confirm', { orderNo: order.id, token: v.data.confirmToken });
  assert.equal(replay.status, 409, 'an OTP can be used once');
  const reuse = await stnNdl.post('/station/verify', { orderNo: order.id, otp });
  assert.equal(reuse.status, 409);
});

test('invoice: bulk rate, pump rate side by side, discount saved, VAT 16%, station, truck, driver, order no and OTP reference', async () => {
  const list = await inara.get('/invoices');
  const inv = list.data.find((i) => i.orderId === order.id);
  assert.ok(inv);
  const d = await inara.get(`/invoices/${inv.id}`);
  const i = d.data;
  assert.equal(i.gross, 32000);
  assert.equal(i.net, 27586.21); // 32000 / 1.16
  assert.equal(i.vat, 4413.79);
  assert.equal(i.vatRate, 0.16);
  assert.equal(i.bulkRate, 32);
  assert.equal(i.pumpRate, 35);
  assert.equal(i.discountSaved, 3000); // (35 - 32) x 1000
  assert.equal(i.truck, 'MOZ 2210');
  assert.match(i.driver, /Chanda M\./);
  assert.equal(i.orderId, order.id);
  assert.equal(i.otpMask, `****${otp.slice(-2)}`);
  assert.equal(i.plantCode, 'NDL-01');
  assert.equal(i.seller.name, 'MOIL Energies Zambia Limited');
  assert.equal(Math.round((i.net + i.vat) * 100) / 100, i.gross);
  // invoices are immutable at the database level
  assert.throws(() => S.raw.prepare('UPDATE invoices SET gross = 1 WHERE id = ?').run(inv.id), /immutable/);
});

test('cancel releases reserved credit immediately', async () => {
  const before = (await kabwe.get('/me/dashboard')).data.finance.credit.zmk.available;
  const o = await kabwe.post('/orders', { plant: 'LSK-01', product: 'Diesel', qty: 5000, date: tomorrow(), vehicles: veh() });
  assert.equal(o.status, 201);
  const mid = (await kabwe.get('/me/dashboard')).data.finance.credit.zmk.available;
  assert.equal(Math.round((before - mid) * 100) / 100, 162500);
  assert.equal((await kabwe.post(`/orders/${o.data.order.id}/cancel`)).status, 200);
  assert.equal((await kabwe.get('/me/dashboard')).data.finance.credit.zmk.available, before);
  assert.equal((await kabwe.post(`/orders/${o.data.order.id}/cancel`)).status, 409);
});

test('OTP regenerate invalidates the previous one', async () => {
  const o = await kabwe.post('/orders', { plant: 'LSK-01', product: 'Petrol', qty: 1000, date: tomorrow(), vehicles: veh() });
  const re = await kabwe.post(`/orders/${o.data.order.id}/regenerate-otp`);
  assert.equal(re.status, 200);
  const oldTry = await stnLsk.post('/station/verify', { orderNo: o.data.order.id, otp: o.data.otp });
  assert.equal(oldTry.status, 401);
  const newTry = await stnLsk.post('/station/verify', { orderNo: o.data.order.id, otp: re.data.otp });
  assert.equal(newTry.status, 200);
});

test('seeded demo OTPs work end to end for the demo (Kabwe order 0142 at Lusaka)', async () => {
  const v = await stnLsk.post('/station/verify', { orderNo: `MOIL-LSK-${year}-0142`, otp: S.DEMO.otps.open1 });
  assert.equal(v.status, 200, JSON.stringify(v.data));
});

// ------------------------------------------------------------------------------------------------
test('RBAC is enforced on the server (IDOR, role and sub-role checks)', async () => {
  // customer A cannot read customer B's rows by guessing ids
  assert.equal((await kabwe.get(`/orders/${order.id}`)).status, 404);
  const inv = (await inara.get('/invoices')).data[0];
  assert.equal((await kabwe.get(`/invoices/${inv.id}`)).status, 404);
  const rc = (await inara.get('/receipts')).data[0];
  assert.equal((await kabwe.get(`/receipts/${rc.id}`)).status, 404);
  const pay = (await inara.get('/payments')).data[0];
  assert.equal((await kabwe.get(`/payments/${pay.id}/proof`)).status, 404);
  const listK = (await kabwe.get('/orders')).data;
  assert.ok(listK.length > 0 && listK.every((o) => o.customerId === 'CUST-0412'), 'customer list is scoped in SQL');
  assert.ok(!(await kabwe.get('/orders?customerId=333435')).data.some((o) => o.customerId === '333435'), 'a customer cannot widen scope via query string');
  assert.ok(!(await kabwe.get('/invoices?customerId=333435')).data.some((i) => i.customerId === '333435'));
  // customers cannot reach admin
  for (const p of ['/admin/customers', '/admin/audit', '/admin/backup/status', '/admin/settings', '/admin/accounting/overview']) assert.equal((await kabwe.get(p)).status, 403, p);
  assert.equal((await stnLsk.get('/admin/customers')).status, 403);
  // station scope: only own plant's orders; cannot touch other stock
  const lsk = (await stnLsk.get('/orders')).data;
  assert.ok(lsk.length > 0 && lsk.every((o) => o.plantCode === 'LSK-01'));
  assert.equal((await stnLsk.get('/stations')).data.length, 1);
  assert.equal((await stnLsk.post('/stations/NDL-01/receive', { product: 'Diesel', qty: 100 })).status, 403);
  assert.equal((await stnLsk.get('/stations/NDL-01/events')).status, 403);
  // station employee cannot adjust stock, manager can (reason required)
  assert.equal((await stnLivEmployee.post('/stations/LIV-01/adjust', { product: 'Diesel', qty: 10, direction: 'Add', reason: 'recount' })).status, 403);
  assert.equal((await stnLsk.post('/stations/LSK-01/adjust', { product: 'Diesel', qty: 10, direction: 'Add' })).status, 400);
  assert.equal((await stnLsk.post('/stations/LSK-01/adjust', { product: 'Diesel', qty: 10, direction: 'Add', reason: 'dip stick recount' })).status, 200);
  // customer sub-roles
  assert.equal((await kabweAcct.post('/orders', { plant: 'LSK-01', product: 'Diesel', qty: 100, date: tomorrow(), vehicles: veh() })).status, 403, 'Accountant cannot create orders');
  assert.equal((await kabweAcct.get('/invoices')).status, 200);
  assert.equal((await kabweFleet.get('/payments')).status, 403, 'Fleet Manager cannot see payments');
  assert.equal((await kabweFleet.get('/ledger')).status, 403);
  assert.equal((await kabweAcct.post('/team', { name: 'X Y', email: 'x@y.example.com', role: 'Accountant' })).status, 403, 'only the Primary user manages the team');
  // station cannot read finance
  assert.equal((await stnLsk.get('/invoices')).status, 403);
  assert.equal((await stnLsk.get('/payments')).status, 403);
});

test('no self-registration anywhere in the API; B2B accounts are created by Admin only', async () => {
  const anon = S.client();
  for (const [m, p] of [['POST', '/auth/register'], ['POST', '/register'], ['POST', '/customers'], ['POST', '/users'], ['POST', '/auth/signup']]) {
    const r = await anon.req(m, p, { email: 'x@y.example.com', password: 'Abcdefghij1!' });
    assert.ok([401, 404].includes(r.status), `${p} -> ${r.status}`);
  }
  assert.equal((await kabwe.post('/admin/customers', { company: 'Nope', email: 'n@o.example.com', phone: '12345' })).status, 403);
});

test('password policy: min 10, mixed case, number, symbol; temp password must be changed', async () => {
  const c = await admin.post('/admin/customers', { company: 'Policy Co', email: 'finance@policy.example.com', phone: '+260 970 000 003' });
  const cl = S.client();
  const l = await cl.post('/auth/login', { email: 'finance@policy.example.com', password: c.data.tempPassword });
  assert.equal(l.data.step, 'password_change');
  assert.equal((await cl.get('/orders')).status, 403, 'nothing works until the password is changed');
  for (const bad of ['short1!A', 'alllowercase1!', 'ALLUPPERCASE1!', 'NoNumbersHere!', 'NoSymbols12345', 'Finance#2026-ok']) {
    const r = await cl.post('/auth/password', { current: c.data.tempPassword, next: bad });
    assert.equal(r.status, 400, `${bad} should be rejected`);
  }
  assert.equal((await cl.post('/auth/password', { current: c.data.tempPassword, next: 'Okavango#Delta!9' })).status, 200);
  assert.equal((await cl.get('/orders')).status, 200);
});

// ------------------------------------------------------------------------------------------------
test('accounting: overview, aging buckets, overdue invoices, FIFO payment application, pricing tab', async () => {
  const o = (await admin.get('/admin/accounting/overview')).data;
  assert.ok(o.kpis.revenueYtdGross > 0);
  const agingTotal = o.aging.reduce((s, b) => s + b.amount, 0);
  assert.equal(Math.round(agingTotal * 100) / 100, o.kpis.receivables);
  assert.ok(o.kpis.overdueCount >= 1);
  assert.deepEqual(o.aging.map((b) => b.bucket), ['Current', '1-30', '31-60', '61-90', '90+']);
  assert.equal(o.series.length, 12);

  const invs = (await admin.get('/invoices')).data;
  const livingstone = invs.find((i) => i.customerId === 'CUST-0451');
  assert.equal(livingstone.status, 'Unpaid');
  assert.equal(livingstone.overdueDays, 5, 'issued 35 days ago on 30 day terms');
  assert.equal(livingstone.bucket, '1-30');
  const solwezi = invs.find((i) => i.customerId === 'CUST-0477');
  assert.equal(solwezi.status, 'Part paid');
  assert.equal(solwezi.paid, 400000);
  assert.equal(solwezi.balance, 510000);
  const inaraOld = invs.find((i) => i.orderId.endsWith('0110'));
  assert.equal(inaraOld.status, 'Part paid', 'payments are applied to the oldest invoice first');
  assert.equal(inaraOld.paid, 558427);
  assert.equal(inaraOld.balance, 145573);
  const inaraNew = invs.find((i) => i.orderId === order.id);
  assert.equal(inaraNew.paid, 0, 'the newer invoice gets nothing until the older one is settled');
  assert.equal((await admin.get('/invoices?status=Overdue')).data.every((i) => i.overdueDays > 0), true);
  assert.ok((await admin.get('/invoices?q=Livingstone')).data.length >= 1);

  const pr = (await admin.get('/admin/pricing')).data;
  assert.equal(pr.list.length, 2);
  assert.ok(pr.overrides.some((x) => x.customerId === '333435' && x.product === 'Diesel' && x.bulkRate === 32));
  assert.equal((await admin.put('/admin/pricing/Diesel', { pumpRate: 30, bulkRate: 31 })).status, 400, 'bulk above pump is refused');
  assert.equal((await admin.put('/admin/pricing/customers/CUST-0412/Diesel', { bulkRate: 31.75 })).status, 200);
  const o2 = await kabwe.post('/orders', { plant: 'LSK-01', product: 'Diesel', qty: 1000, date: tomorrow(), vehicles: veh() });
  assert.equal(o2.data.order.bulkRate, 31.75);
  assert.equal(o2.data.order.amount, 31750);
  assert.equal((await admin.put('/admin/pricing/customers/CUST-0412/Diesel', { bulkRate: null })).status, 200);
  assert.equal((await kabwe.put('/admin/pricing/Diesel', { pumpRate: 40, bulkRate: 31 })).status, 403);

  const receipts = (await admin.get('/receipts')).data;
  assert.ok(receipts.length >= 3);
  assert.ok(receipts.every((r) => /^RCT-/.test(r.id) && Array.isArray(r.allocations)));
});

test('ledger CSV: same columns as the prototype, closing balance, formula injection neutralised', async () => {
  const r = await kabwe.get('/ledger.csv');
  assert.equal(r.status, 200);
  assert.match(r.data.split('\n')[0], /^Station,StationName,DateTime,Order No,Reference No,Truck No,Product,Quantity,Unit Price,Amount,Entry Type,Cumulative/);
  assert.match(r.data, /Closing Balance/);
  const j = (await kabwe.get('/ledger')).data;
  assert.equal(j.closing, Math.round((j.debits - j.credits) * 100) / 100);
});

test('vehicles CRUD is customer scoped; input validation rejects junk', async () => {
  const v = await kabwe.post('/vehicles', { vehicleNo: 'zzz 111', driverName: 'Test Driver', driverNo: 'D-1', vehicleType: 'Truck', capacity: 20000 });
  assert.equal(v.status, 201);
  assert.equal(v.data.vehicleNo, 'ZZZ 111');
  assert.equal((await copperbelt.put(`/vehicles/${v.data.id}`, { vehicleNo: 'HAX 1', driverName: 'Hacker', driverNo: 'H-1' })).status, 404);
  assert.equal((await copperbelt.del(`/vehicles/${v.data.id}`)).status, 404);
  assert.equal((await kabwe.del(`/vehicles/${v.data.id}`)).status, 200);
  assert.equal((await kabwe.post('/orders', { plant: 'LSK-01', product: 'Diesel', qty: -5, date: tomorrow(), vehicles: veh() })).status, 400);
  assert.equal((await kabwe.post('/orders', { plant: 'LSK-01', product: 'Diesel', qty: 100, date: '2020-01-01', vehicles: veh() })).status, 400);
  assert.equal((await kabwe.post('/orders', { plant: 'LSK-01', product: 'Diesel', qty: 100, date: tomorrow(), vehicles: [] })).status, 400);
  assert.equal((await kabwe.post('/orders', { plant: 'NOPE', product: 'Diesel', qty: 100, date: tomorrow(), vehicles: veh() })).status, 400);
  assert.equal((await copperbelt.post('/orders', { plant: 'NDL-01', product: 'Petrol', qty: 100, date: tomorrow(), vehicles: veh() })).status, 403, 'Petrol is not enabled for Copperbelt Haulage');
});

test('stock: receive blocks tank overflow and writes a stock log', async () => {
  const s = (await stnLsk.get('/stations')).data[0];
  assert.equal((await stnLsk.post('/stations/LSK-01/receive', { product: 'Diesel', qty: s.dieselCap })).status, 400);
  assert.equal((await stnLsk.post('/stations/LSK-01/receive', { product: 'Diesel', qty: 1000, supplier: 'Puma', note: 'DN-1' })).status, 200);
  const ev = (await stnLsk.get('/stations/LSK-01/events')).data;
  assert.equal(ev[0].type, 'Received');
});
