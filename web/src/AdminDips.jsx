import React, { useState } from 'react';
import { api, post, put } from './api.js';
import { useLiveReload } from './live.js';
import { Card, Chip, Empty, Err, Field, Loading, Modal, Table, Tabs, dt, litres, num, useAction, useLoad } from './ui.jsx';

// Admin: tanks and their calibration charts, the daily cut-off times per station, and today's tally for every station.
export function TanksDips() {
  const [tab, setTab] = useState('today');
  return (
    <>
      <Tabs tabs={[['today', 'Today across stations'], ['tanks', 'Tanks and dip charts'], ['sched', 'Reminder times']]} value={tab} onChange={setTab} />
      {tab === 'today' && <Today />}{tab === 'tanks' && <Tanks />}{tab === 'sched' && <Schedules />}
    </>
  );
}

function Today() {
  const { data, error, reload } = useLoad(() => api('/admin/dips/overview'));
  useLiveReload(reload, ['dips', 'order']);
  if (error) return <Err error={error} retry={reload} />; if (!data) return <Loading />;
  const tone = { done: 'ok', pending: 'info', overdue: 'bad', none: 'info' };
  return (
    <Card flush>
      <Table rows={data.map((s) => ({ ...s, key: s.stationCode }))} cols={[
        { h: 'Station', f: (s) => <b>{s.stationName}</b> },
        { h: 'Morning', f: (s) => <Chip tone={tone[s.status.morning]}>{s.status.morning} (by {s.schedule.morningDue})</Chip> },
        { h: 'Evening', f: (s) => <Chip tone={tone[s.status.evening]}>{s.status.evening} (by {s.schedule.eveningDue})</Chip> },
        { h: 'Tally', f: (s) => s.products.map((p) => <div key={p.product}>{p.product}: {p.variance === null ? <span className="muted">awaiting evening dip</span> : <Chip tone={p.alert ? 'bad' : 'ok'}>{p.variance > 0 ? '+' : ''}{num(p.variance, 1)} L ({p.variancePct}%)</Chip>}</div>) },
      ]} empty="No stations." />
    </Card>
  );
}

function Tanks() {
  const { data, error, reload } = useLoad(() => api('/admin/tanks'));
  const st = useLoad(() => api('/stations'));
  const [chart, setChart] = useState(null); const [add, setAdd] = useState(null);
  if (error) return <Err error={error} retry={reload} />; if (!data) return <Loading />;
  return (
    <>
      <div className="row mb"><button className="btn" onClick={() => setAdd({ stationCode: st.data?.[0]?.code || '', name: '', product: 'Diesel', capacity: '' })}>Add tank</button></div>
      <Card flush><Table rows={data} cols={[
        { h: 'Station', f: (t) => t.stationCode }, { h: 'Tank', f: (t) => <b>{t.name}</b> }, { h: 'Product', f: (t) => t.product }, { h: 'Capacity', num: 1, f: (t) => litres(t.capacity) },
        { h: 'Dip chart', f: (t) => (t.chart ? <Chip tone="ok">{t.chart.rows} rows, {t.chart.unit}, up to {num(t.chart.maxLitres)} L</Chip> : <Chip tone="bad">None</Chip>) },
        { h: '', f: (t) => <button className="btn ghost sm" onClick={() => setChart(t)}>{t.chart ? 'Replace chart' : 'Upload chart'}</button> },
      ]} empty="No tanks yet." /></Card>
      {add && <AddTank f={add} setF={setAdd} stations={st.data || []} onDone={() => { setAdd(null); reload(); }} />}
      {chart && <ChartModal tank={chart} onClose={() => setChart(null)} onDone={() => { setChart(null); reload(); }} />}
    </>
  );
}

function AddTank({ f, setF, stations, onDone }) {
  const [busy, run] = useAction(); const k = (n) => (e) => setF({ ...f, [n]: e.target.value });
  return (
    <Modal title="Add tank" onClose={() => setF(null)}>
      <form className="grid" onSubmit={(e) => { e.preventDefault(); run(async () => { await post('/admin/tanks', { ...f, capacity: Number(f.capacity) }); onDone(); }, 'Tank added'); }}>
        <Field label="Station"><select value={f.stationCode} onChange={k('stationCode')}>{stations.map((s) => <option key={s.code} value={s.code}>{s.name}</option>)}</select></Field>
        <Field label="Tank name"><input value={f.name} onChange={k('name')} placeholder="Tank D2" required /></Field>
        <Field label="Product"><select value={f.product} onChange={k('product')}><option>Diesel</option><option>Petrol</option></select></Field>
        <Field label="Capacity (litres)"><input type="number" min="1" value={f.capacity} onChange={k('capacity')} required /></Field>
        <button className="btn" disabled={busy}>Add tank</button>
      </form>
    </Modal>
  );
}

function ChartModal({ tank, onClose, onDone }) {
  const [unit, setUnit] = useState(tank.chart?.unit || 'cm'); const [csv, setCsv] = useState(''); const [err, setErr] = useState(''); const [busy, run] = useAction();
  const read = async (e) => { const f = e.target.files?.[0]; if (f) setCsv(await f.text()); };
  return (
    <Modal title={`Dip chart: ${tank.stationCode} ${tank.name}`} onClose={onClose} wide>
      {err && <div className="alert bad" role="alert">{err}</div>}
      <p className="muted">Upload or paste the tank calibration chart as two columns: dip height, then litres. A header row is fine. Readings between two rows are interpolated; readings outside the chart are refused. Replacing a chart keeps the old one for the history of past readings.</p>
      <form className="grid" onSubmit={(e) => { e.preventDefault(); setErr(''); run(async () => { try { await put(`/admin/tanks/${tank.id}/chart`, { unit, csv }); onDone(); } catch (x) { setErr(x.message); } }, 'Dip chart saved'); }}>
        <div className="grid g2"><Field label="Dip unit"><select value={unit} onChange={(e) => setUnit(e.target.value)}><option value="cm">Centimetres</option><option value="mm">Millimetres</option></select></Field>
          <Field label="CSV file"><input type="file" accept=".csv,.txt,text/csv,text/plain" onChange={read} /></Field></div>
        <Field label="Or paste the rows" hint={`Capacity of this tank is ${litres(tank.capacity)}.`}><textarea className="mono" rows={10} value={csv} onChange={(e) => setCsv(e.target.value)} placeholder={'dip_cm,litres\n0,0\n5,420\n10,1150'} required /></Field>
        <button className="btn" disabled={busy || !csv.trim()}>Save chart</button>
      </form>
    </Modal>
  );
}

function Schedules() {
  const st = useLoad(() => api('/stations'));
  if (st.error) return <Err error={st.error} />; if (!st.data) return <Loading />;
  return <div className="grid g2">{st.data.map((s) => <ScheduleCard key={s.code} s={s} />)}</div>;
}
function ScheduleCard({ s }) {
  const { data, reload } = useLoad(() => api(`/admin/stations/${s.code}/schedule`), [s.code]);
  const [f, setF] = useState(null); const [busy, run] = useAction();
  if (!data) return <Card title={s.name}><Loading /></Card>;
  const cur = f || { morningDue: data.morningDue, eveningDue: data.eveningDue };
  return (
    <Card title={s.name} actions={data.custom ? <Chip tone="info">Custom</Chip> : <span className="muted">Default</span>}>
      <form className="grid g2" onSubmit={(e) => { e.preventDefault(); run(async () => { await put(`/admin/stations/${s.code}/schedule`, cur); setF(null); reload(); }, 'Times saved'); }}>
        <Field label="Morning dip due before"><input type="time" value={cur.morningDue} onChange={(e) => setF({ ...cur, morningDue: e.target.value })} required /></Field>
        <Field label="Evening dip due by"><input type="time" value={cur.eveningDue} onChange={(e) => setF({ ...cur, eveningDue: e.target.value })} required /></Field>
        <div className="row"><button className="btn" disabled={busy || !f}>Save</button></div>
      </form>
      <div className="f-hint mt-s">The Station Manager is reminded {data.remindMin} minutes before each time, again when it passes, and Admin is alerted a while later if it is still missing.</div>
    </Card>
  );
}

// Every notification the system has queued or sent — email and WhatsApp — with a preview of what the customer receives.
export function EmailLog() {
  const [status, setStatus] = useState(''); const [channel, setChannel] = useState('');
  const q = new URLSearchParams(); if (status) q.set('status', status); if (channel) q.set('channel', channel);
  const { data, error, reload } = useLoad(() => api('/admin/emails' + (q.toString() ? '?' + q : '')), [status, channel]);
  const [view, setView] = useState(null); const [busy, run] = useAction();
  if (error) return <Err error={error} retry={reload} />; if (!data) return <Loading />;
  const tone = { sent: 'ok', pending: 'info', failed: 'bad' };
  const providerLabel = { graph: 'Microsoft 365', brevo: 'Brevo', sendgrid: 'SendGrid' }[data.driver];
  const emailLive = Boolean(providerLabel); const waLive = data.whatsappDriver === 'cloud';
  return (
    <>
      <div className="grid g2 mb">
        <div className={`alert ${emailLive ? 'ok' : 'warn'}`} style={{ margin: 0 }}>{emailLive ? <>Email sending through <b>{providerLabel}</b> as <b>{data.sender}</b>.</> : <><b>Email test mode.</b> Messages are recorded here but not delivered. Set Microsoft 365, Brevo or SendGrid credentials and MAIL_SENDER to go live.</>}</div>
        <div className={`alert ${waLive ? 'ok' : 'warn'}`} style={{ margin: 0 }}>{waLive ? <>WhatsApp sending through the <b>Business Cloud API</b>.</> : <><b>WhatsApp test mode.</b> Messages are recorded here but not delivered. Set WHATSAPP_TOKEN and WHATSAPP_PHONE_ID to go live.</>}</div>
      </div>
      <div className="row mb mt wrap">
        <select value={channel} onChange={(e) => setChannel(e.target.value)} style={{ maxWidth: 180 }}><option value="">All channels</option><option value="email">Email</option><option value="whatsapp">WhatsApp</option></select>
        <select value={status} onChange={(e) => setStatus(e.target.value)} style={{ maxWidth: 180 }}><option value="">All statuses</option><option value="pending">Pending</option><option value="sent">Sent</option><option value="failed">Failed</option></select>
        <button className="btn ghost" onClick={reload}>Refresh</button>
      </div>
      <Card flush><Table rows={data.items} cols={[
        { h: 'When', f: (e) => dt(e.createdAt) }, { h: 'Channel', f: (e) => <Chip tone={e.channel === 'whatsapp' ? 'ok' : 'info'}>{e.channel === 'whatsapp' ? 'WhatsApp' : 'Email'}</Chip> }, { h: 'Type', f: (e) => e.kind }, { h: 'To', f: (e) => <span className="mono">{e.channel === 'whatsapp' ? (e.toPhone || e.to) : e.to}</span> }, { h: 'Subject', f: (e) => e.subject },
        { h: 'Status', f: (e) => <><Chip tone={tone[e.status]}>{e.status}</Chip>{e.attempts > 0 && <span className="muted"> {e.attempts} tries</span>}{e.lastError && <div className="muted" style={{ fontSize: 12 }}>{e.lastError}</div>}</> },
        { h: '', f: (e) => <div className="row gap-s"><button className="btn ghost sm" onClick={() => api(`/admin/emails/${e.id}/preview`).then(setView)}>Preview</button>{e.status !== 'sent' && <button className="btn ghost sm" disabled={busy} onClick={() => run(async () => { await post(`/admin/emails/${e.id}/retry`); reload(); }, 'Queued to retry')}>Retry</button>}</div> },
      ]} empty="No notifications yet. Booking, collection and payment events queue email and WhatsApp here." /></Card>
      {view && <Modal title={view.subject} onClose={() => setView(null)} wide><div className="muted mb">{view.channel === 'whatsapp' ? 'WhatsApp to' : 'To'}: {view.to_addr || view.to}</div><iframe title="Notification preview" sandbox="" srcDoc={view.html} style={{ width: '100%', height: 520, border: '1px solid var(--line)', borderRadius: 10, background: '#fff' }} /></Modal>}
    </>
  );
}
