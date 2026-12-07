import React, { useState } from 'react';
import { api, post, put, patch } from './api.js';
import { Bar, Card, Chip, Delta, Empty, Err, Field, Kpi, KpiCell, KpiStrip, Loading, Modal, Rail, RailCard, Spark, Table, Tabs, Trend, day, dt, go, litres, num, useAction, useConfirm, useLoad, useToast, zmk } from './ui.jsx';
import { InvoiceView, ReceiptView } from './Docs.jsx';
import { Ledger, TempPassword } from './Customer.jsx';
import Security from './AdminSecurity.jsx';
import { ProofPanel } from './Capture.jsx';
import { useLiveReload } from './live.js';
import { TanksDips, EmailLog } from './AdminDips.jsx';

export default function Admin({ user, path }) {
  const nav = [
    { to: '/', label: 'Overview' }, { to: '/orders', label: 'Orders' }, { to: '/customers', label: 'Customers' }, { to: '/stations', label: 'Stations & Stock' }, { to: '/dips', label: 'Tanks & Dips' },
    { section: 'Accounting' }, { to: '/accounting', label: 'Accounting' }, { to: '/ledger', label: 'Ledger' },
    { section: 'Administration' }, { to: '/emails', label: 'Notifications' }, { to: '/users', label: 'Users & Roles' }, { to: '/security', label: 'Security & Backup' }, { to: '/audit', label: 'Audit log' },
  ];
  let m; let view = <Overview />; let title = 'Overview';
  if (path === '/orders') { view = <Orders />; title = 'All Orders'; }
  else if (path === '/customers') { view = <Customers />; title = 'Customers'; }
  else if (path === '/stations') { view = <Stations />; title = 'Stations & Stock'; }
  else if (path === '/dips') { view = <TanksDips />; title = 'Tanks, Dip Charts & Schedules'; }
  else if (path === '/emails') { view = <EmailLog />; title = 'Notifications (Email & WhatsApp)'; }
  else if (path === '/ledger') { view = <Ledger admin />; title = 'Ledger'; }
  else if (path === '/users') { view = <Users user={user} />; title = 'Users & Roles'; }
  else if (path === '/security') { view = <Security />; title = 'Security & Backup Centre'; }
  else if (path === '/audit') { view = <Audit />; title = 'Audit log'; }
  else if ((m = path.match(/^\/accounting\/invoice\/(.+)$/))) { view = <InvoiceView id={decodeURIComponent(m[1])} back="/accounting" />; title = 'Invoice'; }
  else if ((m = path.match(/^\/accounting\/receipt\/(.+)$/))) { view = <ReceiptView id={decodeURIComponent(m[1])} back="/accounting" />; title = 'Receipt'; }
  else if (path.startsWith('/accounting')) { view = <Accounting />; title = 'Accounting'; }
  return { nav, view, title };
}

function Overview() {
  const { data, error, reload } = useLoad(() => api('/admin/overview'));
  const [seg, setSeg] = useState('all');
  if (error) return <Err error={error} retry={reload} />; if (!data) return <Loading />;
  const k = data.accounting.kpis;
  const series = data.accounting.series.map((s) => ({ ...s, label: s.month.slice(2) }));
  const last = series.at(-1) || { revenue: 0, collected: 0 };
  const prev = series.at(-2) || { revenue: 0, collected: 0 };
  const revDelta = prev.revenue ? ((last.revenue - prev.revenue) / prev.revenue) * 100 : 0;
  const colDelta = prev.collected ? ((last.collected - prev.collected) / prev.collected) * 100 : 0;
  const stations = [...data.stations].sort((x, y) => (y.diesel + y.petrol) - (x.diesel + x.petrol));
  const clients = [...(data.customers || [])].sort((x, y) => y.finance.credit.zmk.available - x.finance.credit.zmk.available);
  const rows = clients.filter((c) => seg === 'all' ? true : seg === 'overdue' ? c.finance.overdue > 0 : c.finance.credit.zmk.available <= 0);
  const tankLitres = stations.reduce((a, s) => a + s.diesel + s.petrol, 0);
  const tankCap = stations.reduce((a, s) => a + s.dieselCap + s.petrolCap, 0);
  return (
    <>
      {data.alerts.length > 0 && <div className="alert warn"><b className="i">{data.alerts.length} open alert(s). </b>{data.alerts.slice(0, 2).map((a) => a.message).join(' ')} <a href="#/security">Review in Security &amp; Backup</a></div>}
      {k.pendingPayments.count > 0 && <div className="alert info"><b className="i">{k.pendingPayments.count} payment(s) awaiting approval ({zmk(k.pendingPayments.amount, 0)}). </b><a href="#/accounting">Open Payments Approval</a></div>}

      <KpiStrip>
        <KpiCell icon="wallet" label="Revenue MTD" value={zmk(k.revenueMtdGross, 0)} delta={revDelta} />
        <KpiCell icon="bars" label="Collected MTD" value={zmk(last.collected, 0)} delta={colDelta} />
        <KpiCell icon="book" label="Receivables" value={zmk(k.receivables, 0)} sub={` ${k.openCount} open`} />
        <KpiCell icon="clock" label="Overdue" value={zmk(k.overdue, 0)} sub={` ${k.overdueCount}`} />
        <KpiCell icon="box" label="Open orders" value={data.orders.open} sub={` ${data.orders.today} today`} />
        <KpiCell icon="drops" label="Litres sold MTD" value={num(k.litresMtd)} />
      </KpiStrip>

      <div className="with-rail">
        <div className="grid" style={{ gap: 14 }}>
          <Card>
            <div className="head">
              <h2>Revenue vs collected · 12 months</h2>
              <div className="legend">
                <span><i style={{ background: 'var(--flame)' }} />Revenue</span>
                <span><i style={{ background: 'var(--blue)' }} />Collected</span>
              </div>
            </div>
            <Trend data={series} a="revenue" b="collected" la="Revenue" lb="Collected" formatAxis={(v) => (v >= 1000 ? `${Math.round(v / 1000)}k` : Math.round(v))} />
          </Card>
          <Card flush>
            <div className="head">
              <h2>Client credit &amp; payment demographics</h2>
              <div className="seg">
                {[['all', 'All clients'], ['overdue', 'Overdue'], ['risk', 'No credit']].map(([v, l]) => <button key={v} className={seg === v ? 'on' : ''} onClick={() => setSeg(v)}>{l}</button>)}
              </div>
            </div>
            <Table onRow={() => go('/customers')} cols={[
              { h: 'Organisation', f: (c) => <div className="row gap-s"><span className="avatar" style={{ background: 'linear-gradient(150deg,#ff7a3c,#e0470f)' }}>{c.company.slice(0, 1)}</span><span><b>{c.company}</b><div className="muted" style={{ fontSize: 11.5 }}>{c.contact}</div></span></div> },
              { h: 'Status', f: (c) => <Chip>{c.status}</Chip> },
              { h: 'Credit available', num: 1, f: (c) => <b style={{ color: c.finance.credit.zmk.available > 0 ? 'var(--green)' : 'var(--red)' }}>{num(c.finance.credit.zmk.available)}</b> },
              { h: 'Litres available', num: 1, f: (c) => num(c.finance.credit.litres.available) },
              { h: 'Paid to date', num: 1, f: (c) => zmk(c.finance.credit.zmk.approvedPayments, 0) },
              { h: 'Outstanding', num: 1, f: (c) => zmk(c.finance.receivables, 0) },
              { h: 'Overdue', num: 1, f: (c) => c.finance.overdue > 0 ? <b style={{ color: 'var(--red)' }}>{zmk(c.finance.overdue, 0)}</b> : <span className="muted">-</span> },
            ]} rows={rows.map((c) => ({ ...c, id: c.id }))} empty="No clients in this view." />
          </Card>
        </div>

        <Rail>
          <RailCard title="Collected this month" action={<Delta value={colDelta} solid />}>
            <div className="rc-big">{zmk(last.collected, 0)}</div>
            <div className="muted" style={{ fontSize: 11.5, marginTop: 2 }}>{litres(k.litresMtd)} of fuel released</div>
            <div style={{ marginTop: 12 }}><Spark data={series.map((s) => s.collected)} tone="amber" /></div>
            <div className="rail-rows" style={{ marginTop: 10 }}>
              <div className="rail-row"><span className="k">Orders today</span><span className="val">{data.orders.today}</span></div>
              <div className="rail-row"><span className="k">Open orders</span><span className="val">{data.orders.open}</span></div>
              <div className="rail-row"><span className="k">Pending payments</span><span className="val">{zmk(k.pendingPayments.amount, 0)}</span></div>
            </div>
          </RailCard>

          <RailCard title="Tank inventory" action={<span className="muted mono" style={{ fontSize: 11.5 }}>{Math.round((tankLitres / (tankCap || 1)) * 100)}%</span>}>
            <Bar value={tankLitres} max={tankCap} tone={tankLitres / (tankCap || 1) < 0.15 ? 'bad' : ''} />
            <div className="rail-rows" style={{ marginTop: 10 }}>
              {stations.map((s) => <div key={s.code} className="rail-row"><span className="k">{s.name}</span><span className="val">{num(s.diesel + s.petrol)} L</span></div>)}
            </div>
          </RailCard>

          <RailCard title="Top credit available">
            <div className="rail-rows">
              {clients.slice(0, 5).map((c) => <div key={c.id} className="rail-row"><span className="k">{c.company}</span><span className="val">{num(c.finance.credit.zmk.available)}</span></div>)}
              {!clients.length && <div className="muted" style={{ padding: '6px 0' }}>No clients yet.</div>}
            </div>
          </RailCard>
        </Rail>
      </div>
    </>
  );
}

function Orders() {
  const [status, setStatus] = useState('');
  const { data, error, reload } = useLoad(() => api('/orders' + (status ? `?status=${encodeURIComponent(status)}` : '')), [status]);
  useLiveReload(reload, ['order']);
  const [sel, setSel] = useState(null); const [busy, run] = useAction();
  const [ask, confirmModal] = useConfirm();
  const o = sel && data?.find((x) => x.id === sel);
  const cancel = async (order) => { const reason = await ask({ title: `Cancel ${order.id}`, body: 'This releases the reserved credit and invalidates the OTP. The customer is notified.', input: { label: 'Reason for cancelling', placeholder: 'e.g. Customer request' }, confirmLabel: 'Cancel order', danger: true }); if (reason) run(async () => { await post(`/orders/${order.id}/cancel`, { reason }); setSel(null); reload(); }, 'Cancelled'); };
  return (
    <>
      <div className="row mb"><select value={status} onChange={(e) => setStatus(e.target.value)} style={{ maxWidth: 260 }}><option value="">All statuses</option>{['Created - Awaiting Collection', 'Approved - Awaiting Collection', 'Collected', 'Cancelled'].map((s) => <option key={s}>{s}</option>)}</select></div>
      <Err error={error} retry={reload} />{!data ? <Loading /> : <Card flush><Table onRow={(x) => setSel(x.id)} cols={[{ h: 'Order No.', f: (x) => <span className="mono">{x.id}</span> }, { h: 'Customer', f: (x) => x.company }, { h: 'Plant', f: (x) => x.plantName }, { h: 'Product', f: (x) => x.product }, { h: 'Litres', num: 1, f: (x) => num(x.qty) }, { h: 'Amount', num: 1, f: (x) => zmk(x.amount) }, { h: 'Collect on', f: (x) => day(x.collectionDate) }, { h: 'Status', f: (x) => <Chip>{x.status}</Chip> }]} rows={data} empty="No orders." /></Card>}
      {o && <Modal title={o.id} onClose={() => setSel(null)}>
        <dl className="kv"><dt>Customer</dt><dd>{o.company}</dd><dt>Status</dt><dd><Chip>{o.status}</Chip></dd><dt>Plant</dt><dd>{o.plantName}</dd><dt>Product</dt><dd>{o.product}, {litres(o.qty)}</dd><dt>Bulk / pump</dt><dd>{zmk(o.bulkRate)} / {zmk(o.pumpRate)}</dd><dt>Amount</dt><dd>{zmk(o.amount)}</dd><dt>Vehicles</dt><dd>{o.vehicles.map((v) => `${v.vehicleNo} (${v.driverName})`).join('; ')}</dd><dt>OTP</dt><dd>{o.otpUsed ? 'Used' : o.otpLocked ? 'Locked' : 'Active'}</dd>{o.invoiceId && <><dt>Invoice</dt><dd><a href={'#/accounting/invoice/' + o.invoiceId}>{o.invoiceId}</a></dd></>}</dl>
        {o.status === 'Collected' && <ProofPanel orderId={o.id} />}
        <div className="row mt wrap">
          {!o.approved && o.status.includes('Awaiting') && <button className="btn" disabled={busy} onClick={() => run(async () => { await post(`/orders/${o.id}/approve`); reload(); }, 'Order approved')}>Approve order</button>}
          {o.otpLocked && <button className="btn ghost" disabled={busy} onClick={() => run(async () => { await post(`/orders/${o.id}/unlock-otp`); reload(); }, 'OTP unlocked')}>Unlock OTP</button>}
          {o.status.includes('Awaiting') && <button className="btn danger" disabled={busy} onClick={() => cancel(o)}>Cancel order</button>}
        </div>
      </Modal>}
      {confirmModal}
    </>
  );
}

function Customers() {
  const { data, error, reload } = useLoad(() => api('/admin/customers'));
  const [edit, setEdit] = useState(null); const [add, setAdd] = useState(null); const [temp, setTemp] = useState(null); const [busy, run] = useAction();
  const { data: plants } = useLoad(() => api('/plants'));
  if (error) return <Err error={error} retry={reload} />; if (!data) return <Loading />;
  const k = (s, set) => (n) => (e) => set({ ...s, [n]: e.target.value });
  const create = (e) => { e.preventDefault(); run(async () => { const r = await post('/admin/customers', { ...add, creditZmk: Number(add.creditZmk || 0), creditLitres: Number(add.creditLitres || 0), paymentTermsDays: Number(add.paymentTermsDays || 30) }); setAdd(null); setTemp({ ...r, email: add.email }); reload(); }); };
  const saveEdit = (e) => { e.preventDefault(); run(async () => { await patch('/admin/customers/' + edit.id, { creditZmk: Number(edit.creditZmk), creditLitres: Number(edit.creditLitres), paymentTermsDays: Number(edit.paymentTermsDays), status: edit.status, blacklistReason: edit.blacklistReason || '', phone: edit.phone, contact: edit.contact, location: edit.location, products: edit.products }); setEdit(null); reload(); }, 'Customer updated'); };
  const a = k(add, setAdd); const ed = k(edit, setEdit);
  return (
    <>
      <Card title="B2B customers" actions={<button className="btn" onClick={() => setAdd({ products: 'Diesel, Petrol', paymentTermsDays: 30 })}>Create B2B account</button>} flush>
        <Table onRow={(c) => setEdit({ ...c })} cols={[{ h: 'Company', f: (c) => <><b>{c.company}</b><div className="muted">{c.contact}</div></> }, { h: 'Status', f: (c) => <Chip>{c.status}</Chip> }, { h: 'Credit ZMK (avail / limit)', num: 1, f: (c) => `${num(c.finance.credit.zmk.available)} / ${num(c.finance.credit.zmk.limit)}` }, { h: 'Litres (avail / limit)', num: 1, f: (c) => `${num(c.finance.credit.litres.available)} / ${num(c.finance.credit.litres.limit)}` }, { h: 'Receivable', num: 1, f: (c) => zmk(c.finance.receivables, 0) }, { h: 'Overdue', num: 1, f: (c) => c.finance.overdue > 0 ? <b style={{ color: '#b3261e' }}>{zmk(c.finance.overdue, 0)}</b> : '-' }, { h: 'Terms', f: (c) => `${c.paymentTermsDays}d` }]} rows={data} />
      </Card>
      {add && <Modal title="Create B2B customer account" onClose={() => setAdd(null)} wide>
        <p className="muted">Customers cannot self-register. A temporary password is generated and shown once; the customer must change it on first sign-in.</p>
        <form onSubmit={create} className="grid g2">
          <Field label="Company name"><input value={add.company || ''} onChange={a('company')} required /></Field><Field label="Station name"><input value={add.stationName || ''} onChange={a('stationName')} /></Field>
          <Field label="Primary contact"><input value={add.contact || ''} onChange={a('contact')} required /></Field><Field label="Login email"><input type="email" value={add.email || ''} onChange={a('email')} required /></Field>
          <Field label="Phone"><input value={add.phone || ''} onChange={a('phone')} required /></Field><Field label="Location"><input value={add.location || ''} onChange={a('location')} /></Field>
          <Field label="Credit limit (ZMK)"><input type="number" min="0" value={add.creditZmk || ''} onChange={a('creditZmk')} /></Field><Field label="Credit limit (litres)"><input type="number" min="0" value={add.creditLitres || ''} onChange={a('creditLitres')} /></Field>
          <Field label="Products"><select value={add.products} onChange={a('products')}><option>Diesel, Petrol</option><option>Diesel</option><option>Petrol</option></select></Field><Field label="Payment terms (days)"><input type="number" min="0" max="180" value={add.paymentTermsDays} onChange={a('paymentTermsDays')} /></Field>
          <Field label="Home depot"><select value={add.depot || ''} onChange={a('depot')}><option value="">None</option>{plants?.map((p) => <option key={p.code} value={p.code}>{p.name}</option>)}</select></Field>
          <div className="row" style={{ alignItems: 'end' }}><button className="btn" disabled={busy}>Create account</button></div>
        </form></Modal>}
      {edit && <Modal title={edit.company} onClose={() => setEdit(null)} wide>
        <div className="grid g2 mb"><div><h3>Live credit position</h3><dl className="kv"><dt>ZMK used</dt><dd>{zmk(edit.finance.credit.zmk.used)}</dd><dt>Open orders</dt><dd>{zmk(edit.finance.credit.zmk.reserved)}</dd><dt>Approved payments</dt><dd>{zmk(edit.finance.credit.zmk.approvedPayments)}</dd><dt>Pending (not counted)</dt><dd>{zmk(edit.finance.credit.pendingPayments.amount)}</dd></dl></div><div><h3>Rates</h3>{edit.prices.length ? edit.prices.map((p) => <div key={p.product}>{p.product}: <b>{zmk(p.bulkRate)}</b> (negotiated)</div>) : <span className="muted">Standard bulk rates. Set overrides in Accounting, Pricing.</span>}</div></div>
        <form onSubmit={saveEdit} className="grid g2">
          <Field label="Credit limit (ZMK)"><input type="number" min="0" value={edit.creditZmk} onChange={ed('creditZmk')} /></Field><Field label="Credit limit (litres)"><input type="number" min="0" value={edit.creditLitres} onChange={ed('creditLitres')} /></Field>
          <Field label="Payment terms (days)"><input type="number" min="0" max="180" value={edit.paymentTermsDays} onChange={ed('paymentTermsDays')} /></Field><Field label="Account status"><select value={edit.status} onChange={ed('status')}>{['Active', 'Suspended', 'Blacklisted', 'Pending First Login'].map((s) => <option key={s}>{s}</option>)}</select></Field>
          <Field label="Products enabled"><select value={edit.products} onChange={ed('products')}><option>Diesel, Petrol</option><option>Diesel</option><option>Petrol</option><option>Petrol, Diesel</option></select></Field><Field label="Phone"><input value={edit.phone} onChange={ed('phone')} /></Field>
          {edit.status === 'Blacklisted' && <div style={{ gridColumn: '1 / -1' }}><div className="alert bad"><b>Blacklisting blocks this organisation</b>They cannot sign in, book fuel, or collect at any station. Existing signed-in users are signed out. A reason is required and audited.</div><Field label="Blacklist reason (required)"><input value={edit.blacklistReason || ''} onChange={ed('blacklistReason')} maxLength={300} placeholder="e.g. Repeated failed payments / fraud investigation" /></Field></div>}
          <div className="row"><button className="btn" disabled={busy || (edit.status === 'Blacklisted' && !(edit.blacklistReason || '').trim())}>Save changes</button></div>
        </form></Modal>}
      {temp && <TempPassword r={temp} onClose={() => setTemp(null)} />}
    </>
  );
}

function Stations() {
  const { data, error, reload } = useLoad(() => api('/stations'));
  const [sel, setSel] = useState(null);
  if (error) return <Err error={error} retry={reload} />; if (!data) return <Loading />;
  return (
    <>
      <Card flush><Table onRow={(s) => setSel(s.code)} cols={[{ h: 'Code', f: (s) => <span className="mono">{s.code}</span> }, { h: 'Station', f: (s) => <b>{s.name}</b> }, { h: 'Manager', f: (s) => s.manager }, { h: 'Diesel', num: 1, f: (s) => `${num(s.diesel)} / ${num(s.dieselCap)}` }, { h: 'Petrol', num: 1, f: (s) => `${num(s.petrol)} / ${num(s.petrolCap)}` }, { h: 'Updated', f: (s) => dt(s.lastUpdated) }]} rows={data.map((s) => ({ ...s, id: s.code }))} /></Card>
      {sel && <StationEvents code={sel} onClose={() => setSel(null)} />}
    </>
  );
}
function StationEvents({ code, onClose }) {
  const { data } = useLoad(() => api(`/stations/${code}/events`), [code]);
  return <Modal title={`Stock log ${code}`} onClose={onClose} wide>{!data ? <Loading /> : <Table cols={[{ h: 'Date', f: (e) => day(e.date) }, { h: 'Product', f: (e) => e.product }, { h: 'Type', f: (e) => e.type }, { h: 'Litres', num: 1, f: (e) => num(e.litres) }, { h: 'Note', f: (e) => e.note }, { h: 'By', f: (e) => e.by }]} rows={data} />}</Modal>;
}

function Users({ user }) {
  const superAdmin = !!user?.superAdmin;
  const { data, error, reload } = useLoad(() => api('/admin/users'));
  const { data: plants } = useLoad(() => api('/plants'));
  const [add, setAdd] = useState(null); const [temp, setTemp] = useState(null); const [busy, run] = useAction(); const [role, setRole] = useState('');
  const [ask, confirmModal] = useConfirm();
  if (error) return <Err error={error} retry={reload} />; if (!data) return <Loading />;
  const rows = role ? data.filter((u) => u.role === role) : data;
  const act = (u, path, msg, body) => run(async () => { const r = await post(`/admin/users/${u.id}/${path}`, body); if (r?.tempPassword) setTemp({ ...r, email: u.email }); reload(); }, msg);
  const confirmAct = async (u, path, msg, title, body) => { const ok = await ask({ title, body, confirmLabel: 'Confirm' }); if (ok) act(u, path, msg); };
  const canManage = (u) => u.role !== 'admin' || superAdmin;
  const roleLabel = (u) => u.role === 'admin' ? (u.subRole === 'Super Admin' ? <><span className="badge-super">Super Admin</span></> : 'Admin') : `${u.role}${u.subRole ? ' | ' + u.subRole : ''}`;
  return (
    <>
      {!superAdmin && <div className="alert info"><b>You are an Admin.</b> You manage station staff and customer accounts. Only a Super Admin can create or manage other Admins.</div>}
      <div className="row between mb wrap">
        <select value={role} onChange={(e) => setRole(e.target.value)} style={{ maxWidth: 220 }}><option value="">All roles</option><option value="admin">Admin</option><option value="customer">Customer</option><option value="station">Station</option></select>
        <div className="row gap-s wrap">{superAdmin && <button className="btn navy" onClick={() => setAdd({ kind: 'admin' })}>Add admin</button>}<button className="btn" onClick={() => setAdd({ kind: 'station', role: 'Station Manager', station: plants?.[0]?.code })}>Add station user</button></div>
      </div>
      <Card flush><Table cols={[{ h: 'Name', f: (u) => <><b>{u.name}</b><div className="muted">{u.email}</div></> }, { h: 'Role', f: roleLabel }, { h: 'Where', f: (u) => u.stationCode || u.customerId || '' }, { h: '2FA', f: (u) => u.totpEnabled ? <Chip tone="ok">On</Chip> : <Chip tone="warn">Off</Chip> }, { h: 'Status', f: (u) => u.locked ? <Chip tone="bad">Locked</Chip> : <Chip tone={u.status === 'active' ? 'ok' : 'bad'}>{u.status}</Chip> }, { h: 'Last login', f: (u) => dt(u.lastLoginAt) },
        { h: 'Actions', f: (u) => canManage(u) ? <div className="row gap-s wrap">{u.locked && <button className="btn sm ghost" onClick={() => act(u, 'unlock', 'Unlocked')}>Unlock</button>}<button className="btn sm ghost" onClick={() => confirmAct(u, 'reset-password', undefined, 'Reset password', `Issue a new temporary password for ${u.email}? They will be signed out.`)}>Reset password</button>{u.totpEnabled && <button className="btn sm ghost" onClick={() => confirmAct(u, 'reset-mfa', '2FA reset', 'Reset two-factor', `Reset 2FA for ${u.email}? They will enrol again at next sign-in.`)}>Reset 2FA</button>}{u.role !== 'admin' && <button className="btn sm danger" onClick={() => act(u, 'status', 'Updated', { status: u.status === 'active' ? 'suspended' : 'active' })}>{u.status === 'active' ? 'Suspend' : 'Reactivate'}</button>}</div> : <span className="muted">Super Admin only</span> }]} rows={rows} /></Card>
      {add && <Modal title={add.kind === 'admin' ? 'Add an Admin' : 'Add station user'} onClose={() => setAdd(null)}>
        <form className="grid" onSubmit={(e) => { e.preventDefault(); run(async () => { const r = await post(add.kind === 'admin' ? '/admin/users/admin' : '/admin/users/station', add); setAdd(null); setTemp({ ...r, email: add.email }); reload(); }); }}>
          {add.kind === 'admin' && <div className="alert info">Admins manage stations, customers, pricing and payments. They cannot create other Admins — only a Super Admin can.</div>}
          <Field label="Full name"><input value={add.name || ''} onChange={(e) => setAdd({ ...add, name: e.target.value })} required /></Field><Field label="Login email"><input type="email" value={add.email || ''} onChange={(e) => setAdd({ ...add, email: e.target.value })} required /></Field>
          <Field label="Phone (also a login ID)"><input value={add.phone || ''} onChange={(e) => setAdd({ ...add, phone: e.target.value })} /></Field>
          {add.kind === 'station' && <div className="grid g2"><Field label="Station"><select value={add.station} onChange={(e) => setAdd({ ...add, station: e.target.value })}>{plants?.map((p) => <option key={p.code} value={p.code}>{p.name}</option>)}</select></Field><Field label="Role"><select value={add.role} onChange={(e) => setAdd({ ...add, role: e.target.value })}><option>Station Manager</option><option>Employee</option></select></Field></div>}
          <button className="btn" disabled={busy}>Create {add.kind === 'admin' ? 'admin' : 'user'}</button></form></Modal>}
      {temp && <TempPassword r={temp} onClose={() => setTemp(null)} />}
      {confirmModal}
    </>
  );
}

function Audit() {
  const [q, setQ] = useState({ action: '', user: '' });
  const [applied, setApplied] = useState(q);
  const { data, error, reload } = useLoad(() => api(`/admin/audit?limit=300&action=${encodeURIComponent(applied.action)}&user=${encodeURIComponent(applied.user)}`), [applied]);
  const v = useLoad(() => api('/admin/audit/verify'));
  const [open, setOpen] = useState(null);
  return (
    <>
      <div className={`alert ${v.data?.ok ? 'ok' : 'bad'}`}><b>{v.data ? (v.data.ok ? 'Audit chain verified' : 'AUDIT CHAIN BROKEN: possible tampering') : 'Verifying...'}</b>{v.data && `${v.data.checked} entries are hash-chained. The log is append-only: updates and deletes are blocked at the database.`}</div>
      <form className="row mb wrap" onSubmit={(e) => { e.preventDefault(); setApplied(q); }}><input placeholder="Action starts with (e.g. login, order, payment)" value={q.action} onChange={(e) => setQ({ ...q, action: e.target.value })} style={{ maxWidth: 320 }} /><input placeholder="User email contains" value={q.user} onChange={(e) => setQ({ ...q, user: e.target.value })} style={{ maxWidth: 260 }} /><button className="btn">Filter</button></form>
      <Err error={error} retry={reload} />{!data ? <Loading /> : <Card flush><Table onRow={(r) => setOpen(open === r.id ? null : r.id)} cols={[{ h: '#', f: (r) => r.id }, { h: 'Time', f: (r) => dt(r.ts) }, { h: 'User', f: (r) => r.user_email || 'system' }, { h: 'Action', f: (r) => <><b>{r.action}</b>{open === r.id && <pre className="json">{JSON.stringify(r.detail, null, 2)}{'\n'}ip {r.ip}</pre>}</> }, { h: 'Entity', f: (r) => `${r.entity} ${r.entity_id || ''}` }, { h: 'IP', f: (r) => r.ip }]} rows={data} empty="No matching entries." /></Card>}
    </>
  );
}

// ---------- Accounting ----------
function Accounting() {
  const [tab, setTab] = useState('overview');
  return <>
    <Tabs value={tab} onChange={setTab} tabs={[['overview', 'Overview'], ['invoices', 'Invoices'], ['payments', 'Payments Approval'], ['receipts', 'Receipts'], ['pricing', 'Pricing']]} />
    {tab === 'overview' && <AcctOverview />}{tab === 'invoices' && <AcctInvoices />}{tab === 'payments' && <AcctPayments />}{tab === 'receipts' && <AcctReceipts />}{tab === 'pricing' && <AcctPricing />}
  </>;
}
function AcctOverview() {
  const { data, error, reload } = useLoad(() => api('/admin/accounting/overview'));
  if (error) return <Err error={error} retry={reload} />; if (!data) return <Loading />;
  const k = data.kpis; const maxA = Math.max(1, ...data.aging.map((a) => a.amount));
  return (
    <>
      <div className="grid g4 mb">
        <Kpi label="Revenue MTD (gross)" value={zmk(k.revenueMtdGross, 0)} sub={`Net ${zmk(k.revenueMtdNet, 0)} + VAT ${zmk(k.vatMtd, 0)}`} /><Kpi label="Revenue YTD (gross)" value={zmk(k.revenueYtdGross, 0)} sub={`Bulk discounts given ${zmk(k.discountYtd, 0)}`} />
        <Kpi label="Receivables" value={zmk(k.receivables, 0)} sub={`${k.openCount} open invoices`} /><Kpi label="Overdue" value={zmk(k.overdue, 0)} sub={`${k.overdueCount} invoices`} tone={k.overdue > 0 ? 'bad' : 'ok'} />
        <Kpi label="Collected this month" value={zmk(k.collectedMtd, 0)} tone="ok" /><Kpi label="Pending approval" value={zmk(k.pendingPayments.amount, 0)} sub={`${k.pendingPayments.count} payment(s)`} tone={k.pendingPayments.count ? 'warn' : ''} /><Kpi label="Unapplied customer credit" value={zmk(k.customerCredit, 0)} /><Kpi label="VAT YTD" value={zmk(k.vatYtd, 0)} />
      </div>
      <div className="grid g2">
        <Card title="Revenue vs collected · 12 months"><Trend data={data.series.map((s) => ({ ...s, label: s.month.slice(2) }))} a="revenue" b="collected" la="Revenue" lb="Collected" formatAxis={(v) => (v >= 1000 ? `${Math.round(v / 1000)}k` : Math.round(v))} /></Card>
        <Card title="Receivables aging">{data.aging.map((a) => <div key={a.bucket} className="mb"><div className="row between"><span>{a.bucket === 'Current' ? 'Current (not yet due)' : a.bucket + ' days overdue'}</span><b>{zmk(a.amount, 0)} <span className="muted">({a.count})</span></b></div><div className={`bar ${a.bucket !== 'Current' && a.amount ? 'bad' : ''}`}><i style={{ width: (a.amount / maxA) * 100 + '%' }} /></div></div>)}</Card>
      </div>
      <div className="grid g2 mt">
        <Card title="Top customers by revenue and by outstanding" flush>
          <Table cols={[{ h: 'Customer', f: (c) => c.company }, { h: 'Invoiced', num: 1, f: (c) => zmk(c.invoiced, 0) }, { h: 'Outstanding', num: 1, f: (c) => zmk(c.outstanding, 0) }, { h: 'Overdue', num: 1, f: (c) => c.overdue ? <b style={{ color: '#b3261e' }}>{zmk(c.overdue, 0)}</b> : '-' }]} rows={(data.topByRevenue || []).map((c) => ({ ...c, id: c.customerId }))} empty="No invoices yet." />
        </Card>
        <Card title="Overdue invoices" flush><Table onRow={(i) => go('/accounting/invoice/' + i.id)} cols={[{ h: 'Invoice', f: (i) => <span className="mono">{i.id}</span> }, { h: 'Customer', f: (i) => i.company }, { h: 'Days', num: 1, f: (i) => i.overdueDays }, { h: 'Balance', num: 1, f: (i) => zmk(i.balance, 0) }]} rows={data.overdueInvoices} empty="No overdue invoices." /></Card>
      </div>
    </>
  );
}
function AcctInvoices() {
  const [status, setStatus] = useState('');
  const { data, error, reload } = useLoad(() => api('/invoices' + (status ? `?status=${status}` : '')), [status]);
  return <>
    <div className="row mb"><select value={status} onChange={(e) => setStatus(e.target.value)} style={{ maxWidth: 220 }}><option value="">All invoices</option><option>Unpaid</option><option>Partially Paid</option><option>Paid</option><option>Overdue</option></select></div>
    <Err error={error} retry={reload} />{!data ? <Loading /> : <Card flush><Table onRow={(i) => go('/accounting/invoice/' + i.id)} cols={[{ h: 'Invoice No.', f: (i) => <span className="mono">{i.id}</span> }, { h: 'Customer', f: (i) => i.company }, { h: 'Station', f: (i) => i.plantName }, { h: 'Order', f: (i) => <span className="mono">{i.orderId}</span> }, { h: 'Issued', f: (i) => day(i.issuedAt) }, { h: 'Bulk / pump', num: 1, f: (i) => `${num(i.bulkRate, 2)} / ${num(i.pumpRate, 2)}` }, { h: 'Saved', num: 1, f: (i) => zmk(i.discountSaved, 0) }, { h: 'VAT', num: 1, f: (i) => zmk(i.vat, 0) }, { h: 'Total', num: 1, f: (i) => zmk(i.gross, 0) }, { h: 'Balance', num: 1, f: (i) => zmk(i.balance, 0) }, { h: 'Status', f: (i) => <Chip>{i.status}</Chip> }]} rows={data} empty="No invoices." /></Card>}
  </>;
}
function AcctPayments() {
  const [status, setStatus] = useState('Pending Approval');
  const { data, error, reload } = useLoad(() => api('/payments' + (status ? `?status=${encodeURIComponent(status)}` : '')), [status]);
  const [busy, run] = useAction();
  const [ask, confirmModal] = useConfirm();
  const approve = async (p) => { const ok = await ask({ title: 'Approve payment', body: `Approve ${zmk(p.amount)} from ${p.company}? This increases their credit and issues a receipt. Only approve after checking the proof against the bank statement.`, confirmLabel: 'Approve & issue receipt' }); if (ok) run(async () => { await post(`/payments/${p.id}/approve`); reload(); }, 'Approved. Receipt issued and credit updated.'); };
  const reject = async (p) => { const reason = await ask({ title: 'Reject payment', body: `Reject ${zmk(p.amount)} from ${p.company}? The customer will see your reason.`, input: { label: 'Reason for rejecting', placeholder: 'e.g. Amount does not match the bank statement' }, confirmLabel: 'Reject payment', danger: true }); if (reason) run(async () => { await post(`/payments/${p.id}/reject`, { reason }); reload(); }, 'Rejected'); };
  return <>
    <div className="row mb"><select value={status} onChange={(e) => setStatus(e.target.value)} style={{ maxWidth: 240 }}><option value="Pending Approval">Pending approval</option><option value="">All payments</option><option>Approved</option><option>Rejected</option></select></div>
    <Err error={error} retry={reload} />{!data ? <Loading /> : <Card flush><Table cols={[{ h: 'Date', f: (p) => day(p.date) }, { h: 'Customer', f: (p) => p.company }, { h: 'Reference', f: (p) => p.reference }, { h: 'Amount', num: 1, f: (p) => <b>{zmk(p.amount)}</b> }, { h: 'Proof', f: (p) => p.hasProof ? <a href={`/api/payments/${p.id}/proof`} target="_blank" rel="noreferrer">{p.proofName || 'View'}</a> : <span className="muted">none</span> }, { h: 'Status', f: (p) => <Chip>{p.status}</Chip> }, { h: '', f: (p) => p.status === 'Pending Approval' ? <div className="row gap-s"><button className="btn sm ok" disabled={busy} onClick={() => approve(p)}>Approve</button><button className="btn sm danger" disabled={busy} onClick={() => reject(p)}>Reject</button></div> : p.receiptId ? <a href={'#/accounting/receipt/' + p.receiptId}>{p.receiptId}</a> : <span className="muted">{p.rejectReason}</span> }]} rows={data} empty="Nothing waiting." /></Card>}
    {confirmModal}
  </>;
}
function AcctReceipts() {
  const { data, error, reload } = useLoad(() => api('/receipts'));
  if (error) return <Err error={error} retry={reload} />; if (!data) return <Loading />;
  return <Card flush><Table onRow={(r) => go('/accounting/receipt/' + r.id)} cols={[{ h: 'Receipt No.', f: (r) => <span className="mono">{r.id}</span> }, { h: 'Customer', f: (r) => r.company }, { h: 'Issued', f: (r) => day(r.issuedAt) }, { h: 'Reference', f: (r) => r.reference }, { h: 'Amount', num: 1, f: (r) => zmk(r.amount) }, { h: 'Applied to', f: (r) => r.allocations.map((a) => a.invoice).join(', ') || 'On account' }, { h: 'Approved by', f: (r) => r.approvedBy }]} rows={data} empty="No receipts." /></Card>;
}
function AcctPricing() {
  const { data, error, reload } = useLoad(() => api('/admin/pricing'));
  const { data: custs } = useLoad(() => api('/admin/customers'));
  const [busy, run] = useAction(); const [edit, setEdit] = useState({}); const [ov, setOv] = useState({ customerId: '', product: 'Diesel', bulkRate: '' });
  const [ask, confirmModal] = useConfirm();
  if (error) return <Err error={error} retry={reload} />; if (!data) return <Loading />;
  const val = (p, k) => edit[p.product]?.[k] ?? p[k];
  const setP = (p, k, v) => setEdit({ ...edit, [p.product]: { ...edit[p.product], [k]: v } });
  const removeOverride = async (o) => { const ok = await ask({ title: 'Remove rate override', body: `Return ${o.company} to the standard ${o.product} bulk rate?`, confirmLabel: 'Remove override', danger: true }); if (ok) run(async () => { await put(`/admin/pricing/customers/${o.customerId}/${o.product}`, { bulkRate: null }); reload(); }, 'Override removed'); };
  return (
    <>
      <div className="alert info"><b>Rates are locked per order.</b>Changing a rate affects new orders only. Bulk rate must not exceed the pump rate. Rates are treated as {'VAT-inclusive'} unless the setting is changed in Security.</div>
      <Card title="Standard rates (ZMK per litre)" flush>
        <Table cols={[{ h: 'Product', f: (p) => <b>{p.product}</b> }, { h: 'Pump rate', f: (p) => <input type="number" step="0.01" min="0.01" value={val(p, 'pumpRate')} onChange={(e) => setP(p, 'pumpRate', e.target.value)} style={{ width: 120 }} /> }, { h: 'Standard bulk rate', f: (p) => <input type="number" step="0.01" min="0.01" value={val(p, 'bulkRate')} onChange={(e) => setP(p, 'bulkRate', e.target.value)} style={{ width: 120 }} /> }, { h: 'Updated', f: (p) => dt(p.updatedAt) }, { h: '', f: (p) => <button className="btn sm" disabled={busy || !edit[p.product]} onClick={() => run(async () => { await put('/admin/pricing/' + p.product, { pumpRate: Number(val(p, 'pumpRate')), bulkRate: Number(val(p, 'bulkRate')) }); setEdit({ ...edit, [p.product]: undefined }); reload(); }, 'Rates saved') }>Save</button> }]} rows={data.list.map((p) => ({ ...p, id: p.product }))} />
      </Card>
      <Card title="Per-customer bulk-rate overrides" className="mt" flush>
        <div className="row wrap" style={{ padding: 14 }}>
          <select value={ov.customerId} onChange={(e) => setOv({ ...ov, customerId: e.target.value })} style={{ maxWidth: 260 }}><option value="">Select customer</option>{custs?.map((c) => <option key={c.id} value={c.id}>{c.company}</option>)}</select>
          <select value={ov.product} onChange={(e) => setOv({ ...ov, product: e.target.value })} style={{ maxWidth: 120 }}><option>Diesel</option><option>Petrol</option></select>
          <input type="number" step="0.01" placeholder="Bulk rate" value={ov.bulkRate} onChange={(e) => setOv({ ...ov, bulkRate: e.target.value })} style={{ maxWidth: 140 }} />
          <button className="btn" disabled={busy || !ov.customerId || !ov.bulkRate} onClick={() => run(async () => { await put(`/admin/pricing/customers/${ov.customerId}/${ov.product}`, { bulkRate: Number(ov.bulkRate) }); setOv({ ...ov, bulkRate: '' }); reload(); }, 'Override saved')}>Set override</button>
        </div>
        <Table cols={[{ h: 'Customer', f: (o) => o.company }, { h: 'Product', f: (o) => o.product }, { h: 'Negotiated bulk rate', num: 1, f: (o) => zmk(o.bulkRate) }, { h: 'Updated', f: (o) => dt(o.updatedAt) }, { h: '', f: (o) => <button className="btn sm danger" onClick={() => removeOverride(o)}>Remove</button> }]} rows={data.overrides.map((o) => ({ ...o, id: o.customerId + o.product }))} empty="No overrides. Everyone is on the standard bulk rate." />
      </Card>
      <StationRatesAdmin />
      {confirmModal}
    </>
  );
}

// Admin/Super Admin can publish a rate for any station (Station Managers do this from their own portal).
function StationRatesAdmin() {
  const { data: plants } = useLoad(() => api('/plants'));
  const [code, setCode] = useState('');
  const sc = code || plants?.[0]?.code;
  const { data, reload } = useLoad(() => (sc ? api(`/stations/${sc}/rates`) : Promise.resolve([])), [sc]);
  const [f, setF] = useState({}); const [busy, run] = useAction();
  if (!plants) return null;
  const row = (p) => (data || []).find((x) => x.product === p);
  const val = (p, k) => f[p]?.[k] ?? row(p)?.[k] ?? '';
  const set = (p, k, v) => setF({ ...f, [p]: { ...f[p], [k]: v } });
  const save = (p) => run(async () => { await put(`/stations/${sc}/rates/${p}`, { pumpRate: Number(val(p, 'pumpRate')), bulkRate: Number(val(p, 'bulkRate')) }); setF({ ...f, [p]: undefined }); reload(); }, `${p} rate published for ${sc}`);
  return (
    <Card title="Station-published rates" className="mt" actions={<select value={sc} onChange={(e) => { setCode(e.target.value); setF({}); }} style={{ maxWidth: 240 }}>{plants.map((p) => <option key={p.code} value={p.code}>{p.name}</option>)}</select>}>
      <p className="muted" style={{ fontSize: 12, marginTop: 0 }}>A station rate overrides the standard rate for new orders at that station. Station Managers can also set this from their portal.</p>
      <div className="grid g2">
        {['Diesel', 'Petrol'].map((p) => (
          <div key={p} className="card" style={{ boxShadow: 'none', background: 'var(--surface-2)' }}>
            <div className="row between mb"><b>{p}</b>{row(p) ? <Chip tone="info">Station rate</Chip> : <Chip>Standard</Chip>}</div>
            <div className="grid g2">
              <Field label="Pump"><input type="number" step="0.01" value={val(p, 'pumpRate')} onChange={(e) => set(p, 'pumpRate', e.target.value)} placeholder="35.00" /></Field>
              <Field label="Bulk"><input type="number" step="0.01" value={val(p, 'bulkRate')} onChange={(e) => set(p, 'bulkRate', e.target.value)} placeholder="32.50" /></Field>
            </div>
            <div className="row mt-s"><button className="btn sm" disabled={busy || !val(p, 'pumpRate') || !val(p, 'bulkRate')} onClick={() => save(p)}>Publish</button>{row(p) && <button className="btn sm ghost" disabled={busy} onClick={() => run(async () => { await api(`/stations/${sc}/rates/${p}`, { method: 'DELETE' }); reload(); }, 'Reset to standard')}>Reset</button>}</div>
          </div>
        ))}
      </div>
    </Card>
  );
}
