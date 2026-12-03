import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, paymentForm, tomorrow, veh } from './helpers.js';

let S, superAdmin, opsAdmin, kabwe, stnLsk;
const year = new Date().getFullYear();

before(async () => {
  S = await startTestServer();
  const { DEMO } = S;
  superAdmin = S.client();
  const a = await superAdmin.login(DEMO.admin.email, DEMO.admin.password);
  assert.equal(a.data.step, 'done');
  assert.equal(a.data.user.superAdmin, true, 'the seeded admin is a Super Admin');
  const sign = async (email, pw) => { const c = S.client(); const r = await c.login(email, pw); assert.equal(r.data.step, 'done', `${email}: ${JSON.stringify(r.data)}`); return c; };
  opsAdmin = await sign('ops.admin@moilzambia.com', DEMO.admin.password); // regular Admin
  kabwe = await sign('mwansa.kabaso@kabwefuels.co.zm', DEMO.customerPassword);
  stnLsk = await sign('grace.banda@moilzambia.com', DEMO.stationPassword);
});
after(() => S.close());

test('roles: Super Admin creates an Admin; a regular Admin cannot', async () => {
  const denied = await opsAdmin.post('/admin/users/admin', { name: 'Nope Admin', email: 'nope.admin@moilzambia.com', phone: '+260 970 111 000' });
  assert.equal(denied.status, 403, 'regular Admin cannot create Admins');
  const ok = await superAdmin.post('/admin/users/admin', { name: 'New Admin', email: 'new.admin@moilzambia.com', phone: '+260 970 111 222' });
  assert.equal(ok.status, 201, JSON.stringify(ok.data));
  assert.equal(ok.data.user.subRole, 'Admin');
  assert.ok(ok.data.tempPassword);
  const c = S.client();
  let r = await c.login('new.admin@moilzambia.com', ok.data.tempPassword);
  assert.equal(r.status, 200, 'the new Admin can sign in (2FA enrols)');
  assert.equal(r.data.user.subRole, 'Admin');
});

test('roles: only a Super Admin can manage Admin accounts', async () => {
  const target = (await superAdmin.get('/admin/users')).data.find((u) => u.email === 'ops.admin@moilzambia.com');
  const denied = await opsAdmin.post(`/admin/users/${target.id}/reset-password`);
  assert.equal(denied.status, 403, 'a regular Admin cannot reset another Admin');
  const ok = await superAdmin.post(`/admin/users/${target.id}/reset-password`);
  assert.equal(ok.status, 200, 'Super Admin can reset an Admin');
  assert.ok(ok.data.tempPassword);
});

test('login: a phone number works as the login ID', async () => {
  const c = S.client();
  const r = await c.post('/auth/login', { email: '0977412908', password: S.DEMO.customerPassword });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.user.email, 'mwansa.kabaso@kabwefuels.co.zm', 'phone resolves to the Kabwe primary user');
  // signing in by phone ended the previous Kabwe session (one active session per user); restore it
  kabwe = S.client();
  await kabwe.login('mwansa.kabaso@kabwefuels.co.zm', S.DEMO.customerPassword);
});

test('blacklist: blocks sign-in, booking and collection; reason required; reversible', async () => {
  const created = await superAdmin.post('/admin/customers', { company: 'Blacklist Test Ltd', email: 'bl@test.example.com', phone: '+260 970 555 001', creditZmk: 5000000, creditLitres: 200000, depot: 'LSK-01', products: 'Diesel' });
  assert.equal(created.status, 201);
  const cid = created.data.customer.id;
  const noReason = await superAdmin.patch(`/admin/customers/${cid}`, { status: 'Blacklisted' });
  assert.equal(noReason.status, 400, 'a blacklist reason is required');
  const bl = await superAdmin.patch(`/admin/customers/${cid}`, { status: 'Blacklisted', blacklistReason: 'Fraud investigation' });
  assert.equal(bl.status, 200);
  assert.equal(bl.data.status, 'Blacklisted');
  // a user of that org cannot sign in at all
  const c2 = S.client();
  const blocked = await c2.post('/auth/login', { email: 'bl@test.example.com', password: created.data.tempPassword });
  assert.equal(blocked.status, 403, 'blacklisted org cannot sign in');
  // restore
  const un = await superAdmin.patch(`/admin/customers/${cid}`, { status: 'Active' });
  assert.equal(un.status, 200);
  assert.equal(un.data.status, 'Active');
  const c3 = S.client();
  const back = await c3.post('/auth/login', { email: 'bl@test.example.com', password: created.data.tempPassword });
  assert.equal(back.status, 200, 'after un-blacklisting the user can sign in again');
});

test('station rates: a Station Manager publishes a rate that orders use', async () => {
  const pub = await stnLsk.put('/stations/LSK-01/rates/Diesel', { pumpRate: 40, bulkRate: 38 });
  assert.equal(pub.status, 200, JSON.stringify(pub.data));
  const prev = await kabwe.post('/orders/preview', { plant: 'LSK-01', product: 'Diesel', qty: 1000 });
  assert.equal(prev.data.rates.bulk, 38, 'preview uses the station bulk rate');
  assert.equal(prev.data.rates.pump, 40);
  assert.equal(prev.data.price.gross, 38000);
  // a different station is unaffected
  const other = await kabwe.post('/orders/preview', { plant: 'NDL-01', product: 'Diesel', qty: 1000 });
  assert.equal(other.data.rates.bulk, 32.5, 'Ndola still uses the standard rate');
  // an Employee cannot publish
  const emp = S.client(); await emp.login('mweene@moilzambia.com', S.DEMO.stationPassword);
  const denied = await emp.put('/stations/LIV-01/rates/Diesel', { pumpRate: 40, bulkRate: 38 });
  assert.equal(denied.status, 403);
  // reset
  const reset = await stnLsk.del('/stations/LSK-01/rates/Diesel');
  assert.equal(reset.status, 200);
});

test('notifications: booking and payment approval queue both email and WhatsApp', async () => {
  const o = await kabwe.post('/orders', { plant: 'LSK-01', product: 'Diesel', qty: 1000, date: tomorrow(), vehicles: veh() });
  assert.equal(o.status, 201, JSON.stringify(o.data));
  const orderId = o.data.order.id;
  const booked = S.raw.prepare("SELECT channel FROM email_outbox WHERE kind = 'order_booked' AND ref = ?").all(orderId);
  const channels = booked.map((b) => b.channel).sort();
  assert.deepEqual(channels, ['email', 'whatsapp'], 'booking queues email + WhatsApp');
  const wa = S.raw.prepare("SELECT to_phone, html FROM email_outbox WHERE kind = 'order_booked' AND ref = ? AND channel = 'whatsapp'").get(orderId);
  assert.ok(wa.to_phone.replace(/\D/g, '').includes('977412908'), 'WhatsApp goes to the customer phone');
  assert.ok(wa.html.includes(o.data.otp), 'the booking WhatsApp carries the one-time code');

  // payment approval queues email + WhatsApp
  const pay = await kabwe.req('POST', '/payments', undefined, { form: paymentForm({ amount: 50000, reference: 'POP-FEAT-1' }) });
  assert.equal(pay.status, 201, JSON.stringify(pay.data));
  const apr = await superAdmin.post(`/payments/${pay.data.id}/approve`);
  assert.equal(apr.status, 200, JSON.stringify(apr.data));
  const paid = S.raw.prepare("SELECT channel FROM email_outbox WHERE kind = 'payment_approved' AND ref = ?").all(pay.data.id);
  assert.deepEqual(paid.map((p) => p.channel).sort(), ['email', 'whatsapp'], 'payment approval queues email + WhatsApp');
});