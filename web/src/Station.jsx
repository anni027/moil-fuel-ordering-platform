import React, { useState } from 'react';
import { api, post } from './api.js';
import { PhotoCapture, ProofPanel, SignaturePad } from './Capture.jsx';
import { useLiveReload } from './live.js';
import Dips, { DipStatus } from './Dips.jsx';
import { Bar, Card, Chip, Delta, Err, Field, Gauge, KpiCell, KpiStrip, Loading, Rail, RailCard, Spark, Table, day, dt, litres, num, todayStr, useAction, useLoad, zmk } from './ui.jsx';

export default function Station({ user, path }) {
  const can = (p) => user.perms.includes(p);
  const nav = [
    { to: '/', label: 'Dashboard' },
    ...(can('collection.verify') ? [{ to: '/verify', label: 'Verify Collection' }] : []),
    ...(can('stock.view') ? [{ to: '/stock', label: 'Stock' }] : []),
    ...(can('orders.view') ? [{ to: '/orders', label: 'Expected Orders' }] : []),
    ...(can('dips.view') ? [{ to: '/dips', label: 'Tank Dips' }] : []),
    ...(can('rates.manage') ? [{ to: '/rates', label: 'Fuel Rates' }] : []),
  ];
  let view = <Dashboard user={user} />; let title = user.station?.name || 'Station';
  if (path === '/verify') { view = <Verify />; title = 'Verify Collection'; }
  else if (path === '/stock') { view = <Stock can={can} />; title = 'Stock'; }
  else if (path === '/orders') { view = <Expected />; title = 'Expected Orders'; }
  else if (path === '/dips') { view = <Dips can={can} user={user} />; title = 'Tank Dips'; }
  else if (path === '/rates') { view = <StationRates user={user} />; title = 'Fuel Rates'; }
  return { nav, view, title };
}

// Station Manager publishes the pump and bulk rate for their own station.
function StationRates({ user }) {
  const code = user.stationCode;
  const { data, error, reload } = useLoad(() => api(`/stations/${code}/rates`), [code]);
  const { data: std } = useLoad(() => api('/plants'));
  const [f, setF] = useState({}); const [busy, run] = useAction();
  if (error) return <Err error={error} retry={reload} />; if (!data) return <Loading />;
  const products = ['Diesel', 'Petrol'];
  const row = (p) => data.find((x) => x.product === p);
  const val = (p, k) => f[p]?.[k] ?? row(p)?.[k] ?? '';
  const set = (p, k, v) => setF({ ...f, [p]: { ...f[p], [k]: v } });
  const save = (p) => run(async () => { await api(`/stations/${code}/rates/${p}`, { method: 'PUT', body: { pumpRate: Number(val(p, 'pumpRate')), bulkRate: Number(val(p, 'bulkRate')) } }); setF({ ...f, [p]: undefined }); reload(); }, `${p} rate published`);
  return (
    <>
      <div className="alert info"><b>You are publishing rates for {user.station?.name}.</b> New orders at this station use these rates. A customer's negotiated bulk rate still applies on top. Leave a product unset to use the MOIL standard rate.</div>
      <div className="grid g2">
        {products.map((p) => (
          <Card key={p} title={`${p} rate (ZMK / litre)`} actions={row(p) ? <Chip tone="info">Station rate</Chip> : <Chip>Standard</Chip>}>
            <div className="grid g2">
              <Field label="Pump rate"><input type="number" step="0.01" min="0.01" value={val(p, 'pumpRate')} onChange={(e) => set(p, 'pumpRate', e.target.value)} placeholder="35.00" /></Field>
              <Field label="Bulk rate"><input type="number" step="0.01" min="0.01" value={val(p, 'bulkRate')} onChange={(e) => set(p, 'bulkRate', e.target.value)} placeholder="32.50" /></Field>
            </div>
            <div className="row mt"><button className="btn" disabled={busy || !val(p, 'pumpRate') || !val(p, 'bulkRate')} onClick={() => save(p)}>Publish {p}</button>{row(p) && <button className="btn ghost" disabled={busy} onClick={() => run(async () => { await api(`/stations/${code}/rates/${p}`, { method: 'DELETE' }); reload(); }, 'Reset to standard')}>Reset to standard</button>}</div>
            {row(p) && <div className="f-hint mt-s">Last updated {dt(row(p).updatedAt)}</div>}
          </Card>
        ))}
      </div>
    </>
  );
}

function StockCards({ s }) {
  return <div className="grid g2">{[['Diesel', s.diesel, s.dieselCap], ['Petrol', s.petrol, s.petrolCap]].map(([n, v, c]) => (
    <Card key={n}><Gauge label={n} value={v} max={c} /></Card>
  ))}</div>;
}

function Dashboard({ user }) {
  const st = useLoad(() => api('/stations'));
  const ord = useLoad(() => api('/orders?open=1'));
  const dp = useLoad(() => (user.perms.includes('dips.view') ? api(`/stations/${user.stationCode}/dips`) : Promise.resolve(null)));
  useLiveReload(() => { st.reload(); ord.reload(); dp.reload(); }, ['order', 'dips']);
  if (st.error) return <Err error={st.error} retry={st.reload} />;
  if (!st.data || !ord.data) return <Loading />;
  const s = st.data[0];
  const today = todayStr();
  const dueToday = ord.data.filter((o) => o.collectionDate === today).length;
  const expected = ord.data.reduce((a, o) => a + o.qty, 0);
  return (
    <>
      <KpiStrip>
        <KpiCell icon="box" label="Open orders" value={ord.data.length} sub=" awaiting" />
        <KpiCell icon="clock" label="Due today" value={dueToday} />
        <KpiCell icon="drops" label="Litres expected" value={num(expected)} />
        <KpiCell icon="tank" label="Diesel in tank" value={s ? `${Math.round((s.diesel / (s.dieselCap || 1)) * 100)}%` : '-'} sub={s ? ` ${num(s.diesel)} L` : ''} />
        <KpiCell icon="tank" label="Petrol in tank" value={s ? `${Math.round((s.petrol / (s.petrolCap || 1)) * 100)}%` : '-'} sub={s ? ` ${num(s.petrol)} L` : ''} />
      </KpiStrip>

      <div className="with-rail">
        <div className="grid" style={{ gap: 14 }}>
          {dp.data && <DipStatus d={dp.data} />}
          {s && <StockCards s={s} />}
          <Card flush>
            <div className="head"><h2>Next collections</h2>{user.perms.includes('collection.verify') && <a className="btn sm primary" href="#/verify">Verify a collection</a>}</div>
            <OrdersTable rows={ord.data.slice(0, 8)} />
          </Card>
        </div>

        <Rail>
          <RailCard title="Tank levels" action={<span className="muted mono" style={{ fontSize: 11.5 }}>{s ? `${Math.round(((s.diesel + s.petrol) / ((s.dieselCap + s.petrolCap) || 1)) * 100)}%` : '-'}</span>}>
            {s && <>
              <div className="row between" style={{ marginBottom: 4 }}><span className="muted" style={{ fontSize: 11.5 }}>Diesel</span><span className="mono" style={{ fontSize: 11.5 }}>{num(s.diesel)} / {num(s.dieselCap)} L</span></div>
              <Bar value={s.diesel} max={s.dieselCap} tone={s.diesel / (s.dieselCap || 1) < 0.15 ? 'bad' : ''} />
              <div className="row between" style={{ margin: '12px 0 4px' }}><span className="muted" style={{ fontSize: 11.5 }}>Petrol</span><span className="mono" style={{ fontSize: 11.5 }}>{num(s.petrol)} / {num(s.petrolCap)} L</span></div>
              <Bar value={s.petrol} max={s.petrolCap} tone={s.petrol / (s.petrolCap || 1) < 0.15 ? 'bad' : ''} />
              <div style={{ marginTop: 12 }}><Spark data={[s.diesel / (s.dieselCap || 1) * 100, s.petrol / (s.petrolCap || 1) * 100]} tone="amber" /></div>
            </>}
          </RailCard>
          <RailCard title="Station">
            <div className="rail-rows">
              <div className="rail-row"><span className="k">Name</span><span className="val">{user.station?.name || 'Station'}</span></div>
              <div className="rail-row"><span className="k">Code</span><span className="val">{user.stationCode}</span></div>
              <div className="rail-row"><span className="k">Open orders</span><span className="val">{ord.data.length}</span></div>
              <div className="rail-row"><span className="k">Due today</span><span className="val">{dueToday}</span></div>
            </div>
          </RailCard>
        </Rail>
      </div>
    </>
  );
}
const OrdersTable = ({ rows }) => <Table cols={[{ h: 'Order No.', f: (o) => <span className="mono">{o.id}</span> }, { h: 'Customer', f: (o) => o.company }, { h: 'Product', f: (o) => o.product }, { h: 'Litres', num: 1, f: (o) => num(o.qty) }, { h: 'Collect on', f: (o) => day(o.collectionDate) }, { h: 'Vehicles', f: (o) => o.vehicles.map((v) => v.vehicleNo).join(', ') }, { h: 'OTP', f: (o) => o.otpLocked ? <Chip tone="bad">Locked</Chip> : <Chip tone="info">Awaiting</Chip> }]} rows={rows} empty="No open orders for this station." />;
function Expected() {
  const { data, error, reload } = useLoad(() => api('/orders?open=1'));
  useLiveReload(reload, ['order']);
  if (error) return <Err error={error} retry={reload} />; if (!data) return <Loading />;
  return <Card flush><OrdersTable rows={data} /></Card>;
}

// Four steps: OTP, review, pump photo + driver signature, confirm. Nothing changes (no stock, no invoice) until the last step.
const Steps = ({ at }) => <div className="steps">{['1 OTP', '2 Review', '3 Pump and signature', '4 Done'].map((l, i) => <span key={l} className={i + 1 === at ? 'on' : i + 1 < at ? 'done' : ''}>{l}</span>)}</div>;

function Verify() {
  const [f, setF] = useState({ orderNo: '', otp: '' });
  const [v, setV] = useState(null); const [step, setStep] = useState(1); const [res, setRes] = useState(null); const [err, setErr] = useState('');
  const [pr, setPr] = useState({ meterOpen: '', meterClose: '', signerName: '', note: '' }); const [pump, setPump] = useState(null); const [sig, setSig] = useState(null); const [saved, setSaved] = useState(null);
  const [busy, run] = useAction();
  const verify = (e) => { e.preventDefault(); setErr(''); run(async () => { try { const r = await post('/station/verify', f); setV(r); setPr((p) => ({ ...p, signerName: r.order.vehicles?.[0]?.driverName || '' })); setStep(2); } catch (x) { setErr(x.message); setF({ ...f, otp: '' }); } }); };
  const dispensed = pr.meterOpen !== '' && pr.meterClose !== '' ? Number(pr.meterClose) - Number(pr.meterOpen) : null;
  const diffPct = v && dispensed !== null && dispensed > 0 ? Math.abs(dispensed - v.order.qty) / v.order.qty * 100 : null;
  const needNote = diffPct !== null && diffPct > (v?.variancePct ?? 1);
  const proofOk = pump && sig && dispensed > 0 && (!needNote || pr.note.trim().length >= 4);
  const submitProof = () => run(async () => {
    setErr('');
    const form = new FormData();
    form.set('orderNo', v.order.id); form.set('token', v.confirmToken); form.set('meterOpen', pr.meterOpen); form.set('meterClose', pr.meterClose); form.set('signerName', pr.signerName); form.set('note', pr.note);
    form.set('pumpPhoto', pump, 'pump.jpg'); form.set('signature', sig, 'signature.png');
    try { setSaved(await api('/station/proof', { method: 'POST', form })); } catch (x) { setErr(x.message); }
  });
  const confirm = () => run(async () => { try { setRes(await post('/station/confirm', { orderNo: v.order.id, token: v.confirmToken })); setStep(4); } catch (x) { setErr(x.message); } });
  const reset = () => { setF({ orderNo: '', otp: '' }); setV(null); setRes(null); setErr(''); setStep(1); setPr({ meterOpen: '', meterClose: '', signerName: '', note: '' }); setPump(null); setSig(null); setSaved(null); };

  if (step === 4 && res) return (
    <><Steps at={4} /><Card title="Collection confirmed">
      <div className="alert ok"><b>{litres(res.order.qty)} of {res.order.product} released to {res.order.vehicles.map((x) => x.vehicleNo).join(', ')}.</b>Stock has been reduced and the OTP is now used.</div>
      {res.stockShortfallLitres > 0 && <div className="alert warn">Recorded stock was {litres(res.stockShortfallLitres)} short of this order. Please reconcile with a stock adjustment.</div>}
      <p>Invoice <b className="mono">{res.invoiceId}</b> was generated automatically at the customer's bulk rate. The customer is being emailed the completion confirmation with the pump reading, the driver's signature and the delivery receipt.</p>
      <ProofPanel orderId={res.order.id} />
      <button className="btn big mt" onClick={reset}>Verify another collection</button>
    </Card></>
  );
  if (v && step >= 2) { const o = v.order; return (
    <>
      <Steps at={step} />
      {err && <div className="alert bad" role="alert">{err}</div>}
      <Card title={step === 2 ? 'OTP correct. Review before releasing fuel' : `Order ${o.id}`}>
        <dl className="kv"><dt>Order No.</dt><dd className="mono">{o.id}</dd><dt>Customer</dt><dd>{o.company}</dd><dt>Product</dt><dd>{o.product}</dd><dt>Quantity ordered</dt><dd><b>{litres(o.qty)}</b></dd><dt>Value</dt><dd>{zmk(o.amount)}</dd><dt>Truck(s)</dt><dd>{o.vehicles.map((x) => `${x.vehicleNo} (${x.driverName}, ${x.driverNo})`).join('; ')}</dd></dl>
        {step === 2 && <>
          <div className="alert warn mt">Check the truck number plate and driver ID match before releasing fuel.</div>
          <div className="row"><button className="btn big" onClick={() => setStep(3)}>Continue: pump photo and driver signature</button><button className="btn ghost" onClick={reset}>Cancel</button></div>
        </>}
      </Card>
      {step === 3 && !saved && (
        <Card title="Pump reading and driver signature" className="mt">
          <div className="grid g2">
            <Field label="Meter reading before (opening)"><input type="number" step="0.1" inputMode="decimal" value={pr.meterOpen} onChange={(e) => setPr({ ...pr, meterOpen: e.target.value })} /></Field>
            <Field label="Meter reading after (closing)"><input type="number" step="0.1" inputMode="decimal" value={pr.meterClose} onChange={(e) => setPr({ ...pr, meterClose: e.target.value })} /></Field>
          </div>
          {dispensed !== null && <div className={`alert mt-s ${dispensed <= 0 ? 'bad' : needNote ? 'warn' : 'ok'}`}>{dispensed <= 0 ? 'The closing reading must be higher than the opening reading.' : <>Metered <b className="i">{litres(dispensed)}</b> against <b className="i">{litres(o.qty)}</b> ordered{diffPct > 0.005 ? <> ({diffPct.toFixed(2)}% difference)</> : null}.{needNote && ' A short explanation is required before you can continue.'}</>}</div>}
          {needNote && <div className="mt-s"><Field label="Reason for the difference (required)"><input value={pr.note} onChange={(e) => setPr({ ...pr, note: e.target.value })} maxLength={200} placeholder="For example: pump 2 meter drift, driver agreed" /></Field></div>}
          <div className="grid g2 mt"><PhotoCapture label="Photo of the pump meter reading" hint="Make sure the digits are readable." value={pump} onChange={setPump} />
            <div><SignaturePad onChange={setSig} /><div className="mt-s"><Field label="Driver name"><input value={pr.signerName} onChange={(e) => setPr({ ...pr, signerName: e.target.value })} maxLength={80} /></Field></div></div></div>
          <div className="row mt"><button className="btn big" disabled={busy || !proofOk} onClick={submitProof}>Save proof</button><button className="btn ghost" onClick={reset}>Cancel</button></div>
          {!proofOk && <div className="f-hint mt-s">Needs: both meter readings, the pump photo, the driver's signature{needNote ? ' and the reason for the difference' : ''}.</div>}
        </Card>
      )}
      {step === 3 && saved && (
        <Card title="Proof saved. Release the fuel, then confirm" className="mt">
          <ProofPanel orderId={o.id} reloadKey={saved.signedAt} />
          <div className="alert warn mt">Confirming reduces stock, issues the invoice and emails the customer. It cannot be undone.</div>
          <div className="row"><button className="btn ok big" disabled={busy} onClick={confirm}>Confirm collection and release fuel</button><button className="btn ghost" onClick={() => setSaved(null)}>Redo proof</button></div>
        </Card>
      )}
    </>
  ); }
  return (
    <><Steps at={1} /><Card title="Enter the Order No. and the driver's OTP">
      {err && <div className="alert bad" role="alert">{err}</div>}
      <form onSubmit={verify} className="grid" style={{ maxWidth: 420 }}>
        <Field label="Order No."><input value={f.orderNo} onChange={(e) => setF({ ...f, orderNo: e.target.value.toUpperCase() })} className="mono" placeholder="MOIL-LSK-2026-0001" required autoFocus /></Field>
        <Field label="OTP (6 digits)"><input inputMode="numeric" pattern="\d{6}" maxLength={6} value={f.otp} onChange={(e) => setF({ ...f, otp: e.target.value.replace(/\D/g, '') })} className="mono center" style={{ fontSize: 22, letterSpacing: 6 }} required /></Field>
        <button className="btn big" disabled={busy}>Verify OTP</button>
      </form>
    </Card></>
  );
}

function Stock({ can }) {
  const st = useLoad(() => api('/stations'));
  const [code, setCode] = useState('');
  const sc = code || st.data?.[0]?.code;
  const ev = useLoad(() => (sc ? api(`/stations/${sc}/events`) : Promise.resolve([])), [sc]);
  const [mode, setMode] = useState(null); const [f, setF] = useState({}); const [busy, run] = useAction();
  if (st.error) return <Err error={st.error} />; if (!st.data) return <Loading />;
  const s = st.data.find((x) => x.code === sc);
  const submit = (e) => { e.preventDefault(); run(async () => { await post(`/stations/${sc}/${mode}`, { ...f, qty: Number(f.qty) }); setMode(null); setF({}); st.reload(); ev.reload(); }, mode === 'receive' ? 'Stock received' : 'Stock adjusted'); };
  const k = (n) => (e) => setF({ ...f, [n]: e.target.value });
  return (
    <>
      {st.data.length > 1 && <select value={sc} onChange={(e) => setCode(e.target.value)} style={{ maxWidth: 320 }} className="mb">{st.data.map((x) => <option key={x.code} value={x.code}>{x.name}</option>)}</select>}
      {s && <StockCards s={s} />}
      <div className="row mt mb">{can('stock.receive') && <button className="btn" onClick={() => { setMode('receive'); setF({ product: 'Diesel', date: todayStr() }); }}>Receive stock</button>}{can('stock.adjust') && <button className="btn ghost" onClick={() => { setMode('adjust'); setF({ product: 'Diesel', direction: 'Add' }); }}>Adjust stock</button>}</div>
      {mode && <Card title={mode === 'receive' ? 'Receive stock from supplier' : 'Stock adjustment (reason required, audited)'}>
        <form onSubmit={submit} className="grid g3">
          <Field label="Product"><select value={f.product} onChange={k('product')}><option>Diesel</option><option>Petrol</option></select></Field>
          {mode === 'adjust' && <Field label="Direction"><select value={f.direction} onChange={k('direction')}><option>Add</option><option>Remove</option></select></Field>}
          <Field label="Litres"><input type="number" min="1" value={f.qty || ''} onChange={k('qty')} required /></Field>
          {mode === 'receive' && <><Field label="Supplier"><input value={f.supplier || ''} onChange={k('supplier')} /></Field><Field label="Delivery note no."><input value={f.note || ''} onChange={k('note')} /></Field><Field label="Tank (optional)"><input value={f.tank || ''} onChange={k('tank')} /></Field></>}
          {mode === 'adjust' && <Field label="Reason"><input value={f.reason || ''} onChange={k('reason')} minLength={4} required /></Field>}
          <div className="row" style={{ alignItems: 'end' }}><button className="btn" disabled={busy}>Save</button><button type="button" className="btn ghost" onClick={() => setMode(null)}>Cancel</button></div>
        </form></Card>}
      <Card title="Stock log" flush><Table cols={[{ h: 'Date', f: (e) => day(e.date) }, { h: 'Product', f: (e) => e.product }, { h: 'Type', f: (e) => <Chip tone={e.type === 'Received' ? 'ok' : 'info'}>{e.type}</Chip> }, { h: 'Litres', num: 1, f: (e) => num(e.litres) }, { h: 'Note', f: (e) => e.note }, { h: 'By', f: (e) => e.by }]} rows={ev.data || []} empty="No stock movements yet." /></Card>
    </>
  );
}
