import React, { useEffect, useMemo, useState } from 'react';
import { api, post, put, del } from './api.js';
import { ProofPanel } from './Capture.jsx';
import { useLiveReload } from './live.js';
import { Bar, Card, Chip, Delta, Empty, Err, Field, Kpi, KpiCell, KpiStrip, Loading, Modal, Rail, RailCard, Spark, Table, downloadBlob, day, dt, go, litres, num, todayStr, useAction, useConfirm, useLoad, useToast, zmk } from './ui.jsx';
import { InvoiceView, ReceiptView } from './Docs.jsx';

export default function Customer({ user, path }) {
  const can = (p) => user.perms.includes(p) || user.perms.includes('*');
  const nav = [
    { to: '/', label: 'Dashboard' },
    ...(can('orders.create') ? [{ to: '/orders/new', label: 'New Order' }] : []),
    ...(can('orders.view') ? [{ to: '/orders', label: 'My Orders' }] : []),
    ...(can('payments.view') ? [{ to: '/payments', label: 'Payments' }] : []),
    ...(can('invoices.view') ? [{ to: '/invoices', label: 'Invoices' }, { to: '/receipts', label: 'Receipts' }] : []),
    ...(can('ledger.view') ? [{ to: '/ledger', label: 'Ledger' }] : []),
    ...(can('vehicles.view') ? [{ to: '/vehicles', label: 'Vehicles' }] : []),
    ...(can('users.manage') ? [{ to: '/team', label: 'Team' }] : []),
  ];
  let m;
  let view = <Dashboard user={user} />; let title = 'Dashboard';
  if (path === '/orders/new') { view = <NewOrder user={user} />; title = 'Create Order'; }
  else if (path === '/orders') { view = <Orders />; title = 'My Orders'; }
  else if (path === '/payments/new') { view = <Payments startOpen />; title = 'Payments'; }
  else if (path === '/payments') { view = <Payments />; title = 'Payments'; }
  else if (path === '/invoices') { view = <InvoiceList />; title = 'Invoices'; }
  else if ((m = path.match(/^\/invoices\/(.+)$/))) { view = <InvoiceView id={decodeURIComponent(m[1])} back="/invoices" />; title = 'Invoice'; }
  else if (path === '/receipts') { view = <ReceiptList />; title = 'Receipts'; }
  else if ((m = path.match(/^\/receipts\/(.+)$/))) { view = <ReceiptView id={decodeURIComponent(m[1])} back="/receipts" />; title = 'Receipt'; }
  else if (path === '/ledger') { view = <Ledger />; title = 'Ledger'; }
  else if (path === '/vehicles') { view = <Vehicles canEdit={can('vehicles.manage')} />; title = 'Vehicles & Drivers'; }
  else if (path === '/team') { view = <Team />; title = 'Team'; }
  return { nav, view, title };
}

export function CreditGauges({ position, compact }) {
  if (!position) return null;
  const { zmk: z, litres: l } = position;
  return (
    <div className={compact ? 'grid g2' : 'grid g2'}>
      {[['Credit (ZMK)', z, zmk], ['Credit (litres)', l, litres]].map(([t, x, f]) => (
        <div key={t}>
          <div className="row between"><b>{t}</b><span className="muted">Available <b style={{ color: x.available > 0 ? '#137a3f' : '#b3261e' }}>{f(x.available)}</b></span></div>
          <Bar value={x.used} max={x.limit + x.approvedPayments} tone={x.available <= 0 ? 'bad' : ''} />
          <div className="muted" style={{ fontSize: 12 }}>Limit {f(x.limit)} + approved payments {f(x.approvedPayments)} | Used {f(x.used)}{x.reserved !== undefined ? ` (open orders ${f(x.reserved)}, collected ${f(x.collected)})` : ''}</div>
        </div>
      ))}
    </div>
  );
}

function Dashboard({ user }) {
  const { data, error, reload } = useLoad(() => api('/me/dashboard'));
  if (error) return <Err error={error} retry={reload} />;
  if (!data) return <Loading />;
  const f = data.finance;
  const zmkAvail = f.credit.zmk.available, litAvail = f.credit.litres.available;
  const blind = zmkAvail <= 0 || litAvail <= 0;
  const usedPct = f.credit.zmk.limit ? Math.round((f.credit.zmk.used / (f.credit.zmk.limit + f.credit.zmk.approvedPayments || 1)) * 100) : 0;
  return (
    <>
      <KpiStrip>
        <KpiCell icon="wallet" label="Credit available (ZMK)" value={num(zmkAvail)} sub={blind ? ' ' : ''} />
        <KpiCell icon="drops" label="Credit available (litres)" value={num(litAvail)} />
        <KpiCell icon="box" label="Open orders" value={data.counts.open} sub={` ${data.counts.collected} collected`} />
        <KpiCell icon="book" label="Outstanding invoices" value={zmk(f.receivables, 0)} sub={f.overdue > 0 ? ` ${zmk(f.overdue, 0)} overdue` : ''} />
        <KpiCell icon="clock" label="Payments pending" value={zmk(f.credit.pendingPayments.amount, 0)} sub={` ${f.credit.pendingPayments.count} awaiting`} />
      </KpiStrip>

      <div className="with-rail">
        <div className="grid" style={{ gap: 14 }}>
          <Card>
            <div className="head">
              <h2>Credit position</h2>
              <div className="row gap-s"><a className="btn sm ghost" href="#/payments/new">Upload payment</a><a className="btn sm primary" href="#/orders/new">New order</a></div>
            </div>
            {blind && <div className="alert bad"><b className="i">Ordering blocked. </b>{[zmkAvail <= 0 && 'ZMK credit', litAvail <= 0 && 'litre credit'].filter(Boolean).join(' and ')} is exhausted until an approved payment tops it up.</div>}
            <CreditGauges position={f.credit} />
            <p className="muted mt-s" style={{ fontSize: 11.5 }}>Orders are blocked when either ZMK or litres is short. Only payments approved by MOIL Admin add to your credit — pending payments do not count.</p>
          </Card>
          <Card flush>
            <div className="head"><h2>Your rates</h2><span className="panel-sub">Zambian Kwacha per litre</span></div>
            <Table cols={[
              { h: 'Product', f: (r) => <b>{r.product}</b> },
              { h: 'Pump', num: 1, f: (r) => zmk(r.pumpRate) },
              { h: 'Your bulk rate', num: 1, f: (r) => <b>{zmk(r.bulkRate)}</b> },
              { h: 'Terms', f: (r) => r.negotiated ? <Chip tone="info">Negotiated</Chip> : <span className="muted">Standard</span> },
            ]} rows={data.rates.map((r) => ({ ...r, id: r.product }))} />
          </Card>
        </div>

        <Rail>
          <RailCard title="Credit used" action={<span className="muted mono" style={{ fontSize: 11.5 }}>{usedPct}%</span>}>
            <div className="rc-big">{num(f.credit.zmk.used)}</div>
            <div className="muted" style={{ fontSize: 11.5, marginTop: 2 }}>of {num(f.credit.zmk.limit)} limit{f.credit.zmk.approvedPayments ? ` + ${num(f.credit.zmk.approvedPayments)} top-ups` : ''}</div>
            <div style={{ marginTop: 12 }}><Spark data={[f.credit.zmk.used, f.credit.zmk.reserved, f.credit.zmk.available]} tone={blind ? 'amber' : 'green'} /></div>
            <div className="rail-rows" style={{ marginTop: 10 }}>
              <div className="rail-row"><span className="k">Collected</span><span className="val">{num(f.credit.zmk.collected)}</span></div>
              <div className="rail-row"><span className="k">Open orders</span><span className="val">{num(f.credit.zmk.reserved)}</span></div>
              <div className="rail-row"><span className="k">Available</span><span className="val" style={{ color: zmkAvail > 0 ? 'var(--green)' : 'var(--red)' }}>{num(zmkAvail)}</span></div>
            </div>
          </RailCard>
          <RailCard title="Account">
            <div className="rail-rows">
              <div className="rail-row"><span className="k">Company</span><span className="val">{data.customer.company}</span></div>
              <div className="rail-row"><span className="k">Station</span><span className="val">{data.customer.stationName}</span></div>
              <div className="rail-row"><span className="k">Location</span><span className="val">{data.customer.location}</span></div>
              <div className="rail-row"><span className="k">Products</span><span className="val">{data.customer.products}</span></div>
              <div className="rail-row"><span className="k">Payment terms</span><span className="val">{data.customer.paymentTermsDays} days</span></div>
            </div>
          </RailCard>
        </Rail>
      </div>
    </>
  );
}

// ---------- Create order with live hard-block panel ----------
export function BlockPanel({ s, onUpload }) {
  const Row = ({ k, v, bad }) => <div className="stat-row"><span>{k}</span><span className={bad ? 'bad' : ''}>{v}</span></div>;
  return (
    <div className="alert bad" role="alert">
      <b>Order blocked: insufficient credit ({s.blockedOn.join(' and ')})</b>
      The order cannot be created until this is fixed. Pending payments do not unlock credit; only Admin-approved payments do.
      <div className="grid g2 mt-s">
        {s.blockedOn.includes('ZMK') && <div><h3>Kwacha</h3><Row k="Credit limit" v={zmk(s.zmk.limit)} /><Row k="Used" v={zmk(s.zmk.used)} /><Row k="Available" v={zmk(s.zmk.available)} /><Row k="This order needs" v={zmk(s.zmk.required)} /><Row k="Shortfall" v={zmk(s.zmk.shortfall)} bad /></div>}
        {s.blockedOn.includes('litres') && <div><h3>Litres</h3><Row k="Litre limit" v={litres(s.litres.limit)} /><Row k="Used" v={litres(s.litres.used)} /><Row k="Available" v={litres(s.litres.available)} /><Row k="This order needs" v={litres(s.litres.required)} /><Row k="Shortfall" v={litres(s.litres.shortfall)} bad /></div>}
      </div>
      {s.pendingPayments?.count > 0 && <p style={{ margin: '8px 0 0' }}>You have {zmk(s.pendingPayments.amount)} awaiting approval. It will count once Admin approves it.</p>}
      <div className="mt-s"><button className="btn" onClick={onUpload}>{s.action?.label || 'Upload Payment'}</button></div>
    </div>
  );
}

function NewOrder({ user }) {
  const toast = useToast();
  const { data: plants } = useLoad(() => api('/plants'));
  const { data: dash } = useLoad(() => api('/me/dashboard'));
  const { data: vehicles } = useLoad(() => api('/vehicles'));
  const [f, setF] = useState({ plant: '', product: '', qty: '', date: todayStr(), reference: '' });
  const [picked, setPicked] = useState([]);
  const [manual, setManual] = useState([]);
  const [prev, setPrev] = useState(null);
  const [blocked, setBlocked] = useState(null);
  const [busy, run] = useAction();
  const [done, setDone] = useState(null);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const products = (dash?.customer.products || '').split(',').map((s) => s.trim()).filter(Boolean);
  useEffect(() => { if (!f.product && products.length) setF((x) => ({ ...x, product: products[0] })); }, [dash]); // eslint-disable-line
  const veh = useMemo(() => [...(vehicles || []).filter((v) => picked.includes(v.id) && v.status === 'Active').map((v) => ({ vehicleNo: v.vehicleNo, driverName: v.driverName, driverNo: v.driverNo })), ...manual.filter((m) => m.vehicleNo)], [vehicles, picked, manual]);
  const qty = Number(f.qty);

  useEffect(() => {
    setBlocked(null);
    if (!f.product || !(qty > 0)) { setPrev(null); return; }
    const t = setTimeout(() => post('/orders/preview', { product: f.product, qty, plant: f.plant }).then(setPrev).catch(() => setPrev(null)), 250);
    return () => clearTimeout(t);
  }, [f.product, f.qty, f.plant]); // eslint-disable-line

  const submit = async (e) => {
    e.preventDefault(); setBlocked(null);
    await run(async () => {
      try { setDone(await post('/orders', { ...f, qty, vehicles: veh })); }
      catch (x) { if (x.data?.code === 'CREDIT_LIMIT') setBlocked(x.data.detail); else throw x; }
    });
  };
  if (done) return <OtpShown order={done.order} otp={done.otp} onClose={() => go('/orders')} />;
  const short = blocked || prev?.shortfall;
  return (
    <form onSubmit={submit} className="grid g2" style={{ alignItems: 'start' }}>
      <Card title="Order details">
        <div className="grid">
          <Field label="Plant Code"><select value={f.plant} onChange={set('plant')} required><option value="">Select plant</option>{plants?.map((p) => <option key={p.code} value={p.code}>{p.code} | {p.name}</option>)}</select></Field>
          <div className="grid g2"><Field label="Product"><select value={f.product} onChange={set('product')} required>{products.map((p) => <option key={p}>{p}</option>)}</select></Field>
            <Field label="Quantity (litres)"><input type="number" min="1" step="1" value={f.qty} onChange={set('qty')} required /></Field></div>
          <div className="grid g2"><Field label="Date to be collected"><input type="date" min={todayStr()} value={f.date} onChange={set('date')} required /></Field>
            <Field label="Your reference (optional)"><input value={f.reference} onChange={set('reference')} maxLength={60} /></Field></div>
          <div>
            <label className="f">Vehicles and drivers (at least one)</label>
            {vehicles?.filter((v) => v.status === 'Active').map((v) => <label key={v.id} className="row" style={{ padding: '4px 0' }}><input type="checkbox" checked={picked.includes(v.id)} onChange={(e) => setPicked(e.target.checked ? [...picked, v.id] : picked.filter((x) => x !== v.id))} /> <span><b>{v.vehicleNo}</b> | {v.driverName} | {v.driverNo}</span></label>)}
            {manual.map((m, i) => <div key={i} className="grid g3 mt-s"><input placeholder="Vehicle No" value={m.vehicleNo} onChange={(e) => setManual(manual.map((x, j) => j === i ? { ...x, vehicleNo: e.target.value } : x))} /><input placeholder="Driver name" value={m.driverName} onChange={(e) => setManual(manual.map((x, j) => j === i ? { ...x, driverName: e.target.value } : x))} /><div className="row"><input placeholder="Driver licence / No" value={m.driverNo} onChange={(e) => setManual(manual.map((x, j) => j === i ? { ...x, driverNo: e.target.value } : x))} /><button type="button" className="btn ghost sm" onClick={() => setManual(manual.filter((_, j) => j !== i))}>x</button></div></div>)}
            <button type="button" className="btn ghost sm mt-s" onClick={() => setManual([...manual, { vehicleNo: '', driverName: '', driverNo: '' }])}>Add another vehicle</button>
          </div>
        </div>
      </Card>
      <div className="grid">
        <Card title="Price and credit check">
          {!prev ? <Empty>Enter a product and quantity to see the price and your credit check.</Empty> : (
            <>
              <div className="stat-row"><span>Your bulk rate{prev.rates.override ? ' (negotiated)' : ''}</span><b>{zmk(prev.rates.bulk)} /L</b></div>
              <div className="stat-row"><span>Pump rate (for reference)</span><span>{zmk(prev.rates.pump)} /L</span></div>
              <div className="stat-row"><span>{prev.price.vatInclusive ? 'Net excl. VAT' : 'Subtotal'}</span><span>{zmk(prev.price.net)}</span></div>
              <div className="stat-row"><span>VAT {Math.round(prev.price.vatRate * 100)}%</span><span>{zmk(prev.price.vat)}</span></div>
              <div className="stat-row total"><span>Order total</span><span>{zmk(prev.price.gross)}</span></div>
              <div className="alert ok mt-s" style={{ marginBottom: 0 }}>You save {zmk(prev.price.discountSaved)} versus the pump price.</div>
              <h3 className="mt">Credit after this order</h3>
              <CreditGauges position={prev.position} />
            </>
          )}
        </Card>
        {short && <BlockPanel s={short} onUpload={() => go('/payments/new')} />}
        <button className="btn" disabled={busy || !!short || !veh.length}>Create order and generate OTP</button>
        {!veh.length && <div className="muted">Select or add at least one vehicle.</div>}
      </div>
    </form>
  );
}

function OtpShown({ order, otp, onClose }) {
  return (
    <Modal title="Order created" onClose={onClose}>
      <p>Order <b className="mono">{order.id}</b> for {litres(order.qty)} of {order.product} at {order.plantName}, collection on {day(order.collectionDate)}.</p>
      <div className="otp">{otp}</div>
      <div className="alert warn mt"><b>Save this OTP now.</b>It is shown only once and is stored only as a one-way hash. Give it to the driver together with the Order No. If it is lost, use "Regenerate OTP" on the order.</div>
      <div className="row between"><button className="btn ghost" onClick={() => navigator.clipboard?.writeText(`Order ${order.id} OTP ${otp}`)}>Copy</button><button className="btn" onClick={onClose}>I have saved it</button></div>
    </Modal>
  );
}

function Orders() {
  const { data, error, reload } = useLoad(() => api('/orders'));
  useLiveReload(reload, ['order']);
  const [sel, setSel] = useState(null);
  const [busy, run] = useAction();
  const [otp, setOtp] = useState(null);
  const [ask, confirmModal] = useConfirm();
  if (error) return <Err error={error} retry={reload} />;
  if (!data) return <Loading />;
  const open = sel && data.find((o) => o.id === sel);
  const isOpen = (o) => o.status.includes('Awaiting');
  const cancel = async (o) => { const reason = await ask({ title: `Cancel ${o.id}`, body: 'This releases your reserved credit and invalidates the OTP.', input: { label: 'Reason for cancelling', placeholder: 'e.g. No longer needed' }, confirmLabel: 'Cancel order', danger: true }); if (reason) run(async () => { await post(`/orders/${o.id}/cancel`, { reason }); setSel(null); reload(); }, 'Order cancelled and credit released'); };
  return (
    <>
      <Card flush><Table onRow={(o) => setSel(o.id)} cols={[
        { h: 'Order No.', f: (o) => <span className="mono">{o.id}</span> }, { h: 'Plant', f: (o) => o.plantName }, { h: 'Product', f: (o) => o.product }, { h: 'Litres', num: 1, f: (o) => num(o.qty) },
        { h: 'Amount', num: 1, f: (o) => zmk(o.amount) }, { h: 'Collect on', f: (o) => day(o.collectionDate) }, { h: 'Status', f: (o) => <Chip>{o.status}</Chip> },
      ]} rows={data} empty="No orders yet." /></Card>
      {open && (
        <Modal title={open.id} onClose={() => setSel(null)}>
          <dl className="kv"><dt>Status</dt><dd><Chip>{open.status}</Chip></dd><dt>Plant</dt><dd>{open.plantName}</dd><dt>Product</dt><dd>{open.product}, {litres(open.qty)}</dd><dt>Bulk / pump rate</dt><dd>{zmk(open.bulkRate)} / {zmk(open.pumpRate)}</dd><dt>Amount</dt><dd>{zmk(open.amount)}</dd><dt>Collect on</dt><dd>{day(open.collectionDate)}</dd><dt>Vehicles</dt><dd>{open.vehicles.map((v) => `${v.vehicleNo} (${v.driverName}, ${v.driverNo})`).join('; ')}</dd><dt>OTP</dt><dd>{open.otpUsed ? 'Used' : open.otpLocked ? 'Locked after wrong attempts' : `Valid until ${dt(open.otpExpiresAt)} (hidden)`}</dd>{open.invoiceId && <><dt>Invoice</dt><dd><a href={'#/invoices/' + open.invoiceId}>{open.invoiceId}</a></dd></>}{open.cancelReason && <><dt>Cancelled</dt><dd>{open.cancelReason}</dd></>}</dl>
          {open.status === 'Collected' && <ProofPanel orderId={open.id} />}
          {isOpen(open) && <div className="row mt wrap">
            <button className="btn ghost" disabled={busy} onClick={() => run(async () => { const r = await post(`/orders/${open.id}/regenerate-otp`); setOtp({ order: open, otp: r.otp }); reload(); })}>Regenerate OTP</button>
            <button className="btn danger" disabled={busy} onClick={() => cancel(open)}>Cancel order</button>
          </div>}
        </Modal>
      )}
      {otp && <OtpShown order={otp.order} otp={otp.otp} onClose={() => setOtp(null)} />}
      {confirmModal}
    </>
  );
}

// ---------- Payments ----------
function Payments({ startOpen }) {
  const { data, error, reload } = useLoad(() => api('/payments'));
  const [open, setOpen] = useState(!!startOpen);
  useEffect(() => { if (startOpen) setOpen(true); }, [startOpen]);
  if (error) return <Err error={error} retry={reload} />;
  if (!data) return <Loading />;
  return (
    <>
      <div className="alert info"><b>How credit works</b>A payment you upload is "Pending Approval" and does not change your credit. When MOIL Admin approves it, your credit increases and a receipt is issued.</div>
      <Card title="Payment history" actions={<button className="btn" onClick={() => setOpen(true)}>Upload Payment</button>} flush>
        <Table cols={[{ h: 'Date', f: (p) => day(p.date) }, { h: 'Reference', f: (p) => p.reference }, { h: 'Amount', num: 1, f: (p) => zmk(p.amount) }, { h: 'Status', f: (p) => <Chip>{p.status}</Chip> },
          { h: 'Proof', f: (p) => p.hasProof ? <a href={`/api/payments/${p.id}/proof`} target="_blank" rel="noreferrer">View</a> : <span className="muted">-</span> },
          { h: 'Receipt', f: (p) => p.receiptId ? <a href={'#/receipts/' + p.receiptId}>{p.receiptId}</a> : p.rejectReason ? <span className="muted">{p.rejectReason}</span> : '-' }]} rows={data} empty="No payments uploaded yet." />
      </Card>
      {open && <UploadPayment onClose={() => { setOpen(false); if (location.hash.includes('payments/new')) go('/payments'); }} onDone={() => { setOpen(false); go('/payments'); reload(); }} />}
    </>
  );
}
function UploadPayment({ onClose, onDone }) {
  const [f, setF] = useState({ amount: '', reference: '', description: '', date: todayStr() });
  const [file, setFile] = useState(null); const [busy, run] = useAction();
  const submit = (e) => {
    e.preventDefault();
    const fd = new FormData(); Object.entries(f).forEach(([k, v]) => fd.set(k, v)); if (file) fd.set('proof', file);
    run(async () => { await api('/payments', { method: 'POST', form: fd }); onDone(); }, 'Payment uploaded. It will count as credit once Admin approves it.');
  };
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  return (
    <Modal title="Upload payment" onClose={onClose}>
      <form onSubmit={submit} className="grid">
        <div className="grid g2"><Field label="Amount paid (ZMK)"><input type="number" min="1" step="0.01" value={f.amount} onChange={set('amount')} required /></Field><Field label="Payment date"><input type="date" max={todayStr()} value={f.date} onChange={set('date')} required /></Field></div>
        <Field label="Bank / mobile money reference"><input value={f.reference} onChange={set('reference')} minLength={3} required /></Field>
        <Field label="Note (optional)"><input value={f.description} onChange={set('description')} maxLength={300} /></Field>
        <Field label="Proof of payment (PDF, PNG or JPG, max 5 MB)" hint="Admin checks this against the bank statement before approving."><input type="file" accept="application/pdf,image/png,image/jpeg" onChange={(e) => setFile(e.target.files[0])} required /></Field>
        <button className="btn" disabled={busy}>Submit for approval</button>
      </form>
    </Modal>
  );
}

// ---------- Invoices / receipts / ledger ----------
function InvoiceList() {
  const { data, error, reload } = useLoad(() => api('/invoices'));
  if (error) return <Err error={error} retry={reload} />; if (!data) return <Loading />;
  return <Card flush><Table onRow={(i) => go('/invoices/' + i.id)} cols={[{ h: 'Invoice No.', f: (i) => <span className="mono">{i.id}</span> }, { h: 'Order', f: (i) => <span className="mono">{i.orderId}</span> }, { h: 'Station', f: (i) => i.plantName }, { h: 'Issued', f: (i) => day(i.issuedAt) }, { h: 'Due', f: (i) => day(i.dueDate) }, { h: 'Total', num: 1, f: (i) => zmk(i.gross) }, { h: 'Balance', num: 1, f: (i) => zmk(i.balance) }, { h: 'Status', f: (i) => <Chip>{i.status}</Chip> }]} rows={data} empty="Invoices appear here when an order is collected." /></Card>;
}
function ReceiptList() {
  const { data, error, reload } = useLoad(() => api('/receipts'));
  if (error) return <Err error={error} retry={reload} />; if (!data) return <Loading />;
  return <Card flush><Table onRow={(r) => go('/receipts/' + r.id)} cols={[{ h: 'Receipt No.', f: (r) => <span className="mono">{r.id}</span> }, { h: 'Issued', f: (r) => day(r.issuedAt) }, { h: 'Reference', f: (r) => r.reference }, { h: 'Amount', num: 1, f: (r) => zmk(r.amount) }, { h: 'Applied to', f: (r) => r.allocations.map((a) => a.invoice).join(', ') || 'On account' }]} rows={data} empty="Receipts are issued when Admin approves a payment." /></Card>;
}
export function Ledger({ admin }) {
  const [cid, setCid] = useState('ALL');
  const { data: custs } = useLoad(() => (admin ? api('/admin/customers') : Promise.resolve([])), [admin]);
  const q = admin ? `?customerId=${cid}` : '';
  const { data, error, reload } = useLoad(() => api('/ledger' + q), [q]);
  const toast = useToast();
  return (
    <>
      <div className="row between mb wrap">
        {admin ? <select value={cid} onChange={(e) => setCid(e.target.value)} style={{ maxWidth: 320 }}><option value="ALL">All customers</option>{custs?.map((c) => <option key={c.id} value={c.id}>{c.company}</option>)}</select> : <span />}
        <button className="btn navy" onClick={() => downloadBlob('/ledger.csv' + q, 'customer-ledger.csv').catch((e) => toast(e.message, true))}>Download CSV</button>
      </div>
      <Err error={error} retry={reload} />
      {!data ? <Loading /> : <>
        <div className="grid g3 mb"><Kpi label="Total debits" value={zmk(data.debits, 0)} /><Kpi label="Total credits" value={zmk(data.credits, 0)} /><Kpi label="Closing balance" value={zmk(data.closing, 0)} tone={data.closing > 0 ? 'warn' : 'ok'} /></div>
        <Card flush><Table cols={[{ h: 'Date', f: (r) => r.dateTime }, ...(admin && cid === 'ALL' ? [{ h: 'Customer', f: (r) => r.stationName }] : []), { h: 'Type', f: (r) => <Chip tone={r.entryType === 'Payment' ? 'ok' : 'info'}>{r.entryType}</Chip> }, { h: 'Order', f: (r) => <span className="mono">{r.orderNo}</span> }, { h: 'Reference', f: (r) => r.reference }, { h: 'Truck', f: (r) => r.truckNo }, { h: 'Product', f: (r) => r.product }, { h: 'Litres', num: 1, f: (r) => r.quantity ? num(r.quantity) : '' }, { h: 'Amount', num: 1, f: (r) => zmk(r.amount) }, { h: 'Balance', num: 1, f: (r) => zmk(r.cumulative) }]} rows={data.rows} empty="No ledger entries yet." /></Card></>}
    </>
  );
}

// ---------- Vehicles / team ----------
function Vehicles({ canEdit }) {
  const { data, error, reload } = useLoad(() => api('/vehicles'));
  const [edit, setEdit] = useState(null); const [busy, run] = useAction();
  const [ask, confirmModal] = useConfirm();
  if (error) return <Err error={error} retry={reload} />; if (!data) return <Loading />;
  const save = (e) => { e.preventDefault(); run(async () => { edit.id ? await put('/vehicles/' + edit.id, edit) : await post('/vehicles', edit); setEdit(null); reload(); }, 'Saved'); };
  const remove = async () => { const ok = await ask({ title: 'Remove vehicle', body: `Remove ${edit.vehicleNo} and its driver from your registered fleet?`, confirmLabel: 'Remove', danger: true }); if (ok) run(async () => { await del('/vehicles/' + edit.id); setEdit(null); reload(); }, 'Removed'); };
  const k = (n) => (e) => setEdit({ ...edit, [n]: e.target.value });
  return (
    <>
      <Card title="Registered vehicles and drivers" actions={canEdit && <button className="btn" onClick={() => setEdit({ vehicleType: 'Truck', status: 'Active' })}>Add vehicle</button>} flush>
        <Table onRow={canEdit ? setEdit : undefined} cols={[{ h: 'Vehicle', f: (v) => <b>{v.vehicleNo}</b> }, { h: 'Type', f: (v) => v.vehicleType }, { h: 'Capacity', num: 1, f: (v) => litres(v.capacity) }, { h: 'Driver', f: (v) => v.driverName }, { h: 'Licence / No', f: (v) => v.driverNo }, { h: 'Phone', f: (v) => v.driverPhone }, { h: 'Status', f: (v) => <Chip>{v.status}</Chip> }]} rows={data} empty="No vehicles yet." />
      </Card>
      {edit && <Modal title={edit.id ? 'Edit vehicle' : 'Add vehicle'} onClose={() => setEdit(null)}>
        <form onSubmit={save} className="grid">
          <div className="grid g2"><Field label="Vehicle No"><input value={edit.vehicleNo || ''} onChange={k('vehicleNo')} required /></Field><Field label="Type"><select value={edit.vehicleType} onChange={k('vehicleType')}>{['Truck', 'Tanker', 'Trailer', 'Pickup', 'Other'].map((t) => <option key={t}>{t}</option>)}</select></Field></div>
          <div className="grid g2"><Field label="Driver name"><input value={edit.driverName || ''} onChange={k('driverName')} required /></Field><Field label="Driver licence / No"><input value={edit.driverNo || ''} onChange={k('driverNo')} required /></Field></div>
          <div className="grid g2"><Field label="Driver phone"><input value={edit.driverPhone || ''} onChange={k('driverPhone')} /></Field><Field label="Capacity (litres)"><input type="number" min="0" value={edit.capacity ?? ''} onChange={k('capacity')} /></Field></div>
          <Field label="Status"><select value={edit.status} onChange={k('status')}><option>Active</option><option>Inactive</option></select></Field>
          <div className="row between"><button className="btn" disabled={busy}>Save</button>{edit.id && <button type="button" className="btn danger" onClick={remove}>Remove</button>}</div>
        </form></Modal>}
      {confirmModal}
    </>
  );
}

function Team() {
  const { data, error, reload } = useLoad(() => api('/team'));
  const [add, setAdd] = useState(null); const [temp, setTemp] = useState(null); const [busy, run] = useAction();
  if (error) return <Err error={error} retry={reload} />; if (!data) return <Loading />;
  return (
    <>
      <Card title="Your team" actions={<button className="btn" onClick={() => setAdd({ role: 'Authorised Person' })}>Add team member</button>} flush>
        <Table cols={[{ h: 'Name', f: (u) => <b>{u.name}</b> }, { h: 'Email', f: (u) => u.email }, { h: 'Role', f: (u) => u.subRole }, { h: 'Status', f: (u) => <Chip tone={u.status === 'active' ? 'ok' : 'bad'}>{u.status}</Chip> }, { h: 'Last login', f: (u) => dt(u.lastLoginAt) },
          { h: '', f: (u) => u.subRole !== 'Primary' && <button className="btn sm ghost" onClick={() => run(async () => { await post(`/team/${u.id}/status`, { status: u.status === 'active' ? 'suspended' : 'active' }); reload(); })}>{u.status === 'active' ? 'Suspend' : 'Reactivate'}</button> }]} rows={data} />
      </Card>
      <p className="muted mt-s">Roles: Authorised Person (orders, vehicles, payments), Accountant (payments, invoices, ledger), Fleet Manager (vehicles, orders).</p>
      {add && <Modal title="Add team member" onClose={() => setAdd(null)}>
        <form className="grid" onSubmit={(e) => { e.preventDefault(); run(async () => { const r = await post('/team', add); setAdd(null); setTemp(r); reload(); }); }}>
          <Field label="Full name"><input value={add.name || ''} onChange={(e) => setAdd({ ...add, name: e.target.value })} required /></Field>
          <Field label="Email"><input type="email" value={add.email || ''} onChange={(e) => setAdd({ ...add, email: e.target.value })} required /></Field>
          <Field label="Mobile"><input value={add.mobile || ''} onChange={(e) => setAdd({ ...add, mobile: e.target.value })} /></Field>
          <Field label="Role"><select value={add.role} onChange={(e) => setAdd({ ...add, role: e.target.value })}>{['Authorised Person', 'Accountant', 'Fleet Manager'].map((r) => <option key={r}>{r}</option>)}</select></Field>
          <button className="btn" disabled={busy}>Create account</button></form></Modal>}
      {temp && <TempPassword r={temp} onClose={() => setTemp(null)} />}
    </>
  );
}
export function TempPassword({ r, onClose }) {
  return <Modal title="Account created" onClose={onClose}><p>Give this temporary password to <b>{r.user?.email || r.email}</b> through a secure channel. It is shown once. They must change it at first sign-in.</p><div className="otp" style={{ fontSize: 22, letterSpacing: '0.04em' }}>{r.tempPassword}</div><div className="mt row between"><button className="btn ghost" onClick={() => navigator.clipboard?.writeText(r.tempPassword)}>Copy</button><button className="btn" onClick={onClose}>Done</button></div></Modal>;
}
