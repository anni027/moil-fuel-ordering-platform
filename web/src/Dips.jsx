import React, { useState } from 'react';
import { api } from './api.js';
import { PhotoCapture } from './Capture.jsx';
import { useLiveReload } from './live.js';
import { Card, Chip, Err, Field, Loading, Modal, Table, day, dt, litres, num, useAction, useLoad } from './ui.jsx';

const tone = { done: 'ok', pending: 'info', overdue: 'bad', none: 'info' };
const label = { done: 'Done', pending: 'Due', overdue: 'Overdue', none: 'No tanks' };

export function DipStatus({ d }) {
  const late = d.status.morning === 'overdue' || d.status.evening === 'overdue';
  return (
    <Card title="Tank dips today" className="mb" actions={<a className="btn" href="#/dips">{late ? 'Submit now' : 'Open'}</a>}>
      <div className="row wrap">
        <span>Morning (by {d.schedule.morningDue}) <Chip tone={tone[d.status.morning]}>{label[d.status.morning]}</Chip></span>
        <span>Evening (by {d.schedule.eveningDue}) <Chip tone={tone[d.status.evening]}>{label[d.status.evening]}</Chip></span>
      </div>
    </Card>
  );
}

export default function Dips({ can, user }) {
  const code = user.stationCode;
  const day0 = useLoad(() => api(`/stations/${code}/dips`), [code]);
  const hist = useLoad(() => api(`/stations/${code}/dips/history`), [code]);
  useLiveReload(() => { day0.reload(); hist.reload(); }, ['dips', 'order']);
  const [entry, setEntry] = useState(null);
  if (day0.error) return <Err error={day0.error} retry={day0.reload} />;
  if (!day0.data) return <Loading />;
  const d = day0.data;
  return (
    <>
      <Card className="mb"><div className="row between wrap">
        <div><b>{d.stationName}</b> <span className="muted">{day(d.date)}</span></div>
        <div className="row wrap"><span>Morning by {d.schedule.morningDue} <Chip tone={tone[d.status.morning]}>{label[d.status.morning]}</Chip></span><span>Evening by {d.schedule.eveningDue} <Chip tone={tone[d.status.evening]}>{label[d.status.evening]}</Chip></span></div>
      </div>
      <div className="f-hint">Record the morning dip before dispensing starts and the evening dip at close. The system converts each dip to litres with the tank's chart and checks the day's stock.</div></Card>
      {!d.tanks.length && <div className="alert warn">No tanks are set up for this station yet. Ask Admin to add the tanks and upload their dip charts.</div>}
      <div className="grid g2">
        {d.tanks.map((t) => (
          <Card key={t.id} title={`${t.name}: ${t.product}`} actions={<span className="muted">Capacity {litres(t.capacity)}</span>}>
            {!t.hasChart && <div className="alert warn">No dip chart uploaded for this tank. Readings are blocked until Admin uploads one.</div>}
            <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))' }}>
              {['morning', 'evening'].map((k) => {
                const r = t[k]; const S = k === 'morning' ? 'Morning' : 'Evening';
                return (
                  <div key={k} className="card flush" style={{ padding: 12, boxShadow: 'none' }}>
                    <b>{S}</b>
                    {r ? <>
                      <div style={{ fontSize: 22, fontWeight: 700 }}>{litres(r.litres)}</div>
                      <div className="muted" style={{ fontSize: 12 }}>Dip {num(r.dip, 1)} {r.unit} at {dt(r.at)}{r.late && <> <Chip tone="warn">Late</Chip></>}<br />by {r.by}</div>
                      {r.hasPhoto && <a href={`/api/dips/${r.id}/photo`} target="_blank" rel="noreferrer" className="sm">View dipstick photo</a>}
                    </> : <div className="muted mt-s">Not recorded</div>}
                    {can('dips.record') && t.hasChart && <div className="mt-s"><button className="btn sm" style={{ whiteSpace: 'normal', height: 'auto', minHeight: 44 }} onClick={() => setEntry({ tank: t, session: S })}>{r ? 'Correct' : 'Record'} {S.toLowerCase()} dip</button></div>}
                  </div>
                );
              })}
            </div>
          </Card>
        ))}
      </div>
      {d.products.length > 0 && (
        <Card title="Daily stock tally" className="mt" flush>
          <Table rows={d.products.map((p) => ({ ...p, key: p.product }))} cols={[
            { h: 'Product', f: (p) => <b>{p.product}</b> },
            { h: 'Morning dip', num: 1, f: (p) => (p.morningTotal === null ? '-' : litres(p.morningTotal)) },
            { h: 'Received', num: 1, f: (p) => litres(p.received) },
            { h: 'Collected', num: 1, f: (p) => litres(p.collected) },
            { h: 'Adjust.', num: 1, f: (p) => (p.adjustments ? litres(p.adjustments) : '-') },
            { h: 'Expected closing', num: 1, f: (p) => (p.expectedClosing === null ? '-' : litres(p.expectedClosing)) },
            { h: 'Evening dip', num: 1, f: (p) => (p.eveningTotal === null ? '-' : litres(p.eveningTotal)) },
            { h: 'Variance', num: 1, f: (p) => (p.variance === null ? '-' : <Chip tone={p.alert ? 'bad' : 'ok'}>{p.variance > 0 ? '+' : ''}{num(p.variance, 1)} L ({p.variancePct}%)</Chip>) },
            { h: 'Overnight', num: 1, f: (p) => (p.overnightChange === null ? '-' : <Chip tone={p.overnightAlert ? 'warn' : 'ok'}>{p.overnightChange > 0 ? '+' : ''}{num(p.overnightChange, 1)} L</Chip>) },
            { h: 'Dip vs system stock', num: 1, f: (p) => (p.systemDelta === null ? '-' : `${p.systemDelta > 0 ? '+' : ''}${num(p.systemDelta)} L`) },
          ]} />
          <div className="f-hint" style={{ padding: '8px 14px' }}>Expected closing = morning dip + received - collected +/- adjustments. A variance beyond {d.tolerancePct}% is flagged to Admin.</div>
        </Card>
      )}
      <Card title="Recent days" className="mt" flush><Table rows={(hist.data || []).map((h, i) => ({ ...h, key: i }))} cols={[{ h: 'Date', f: (h) => day(h.date) }, { h: 'Session', f: (h) => h.session }, { h: 'Tanks', num: 1, f: (h) => h.tanks }, { h: 'Total in tanks', num: 1, f: (h) => litres(h.litres) }, { h: 'On time', f: (h) => (h.late ? <Chip tone="warn">Late</Chip> : <Chip tone="ok">Yes</Chip>) }]} empty="No readings yet." /></Card>
      {entry && <EntryModal code={code} tank={entry.tank} session={entry.session} onClose={() => setEntry(null)} onSaved={() => { setEntry(null); day0.reload(); hist.reload(); }} />}
    </>
  );
}

function EntryModal({ code, tank, session, onClose, onSaved }) {
  const [dip, setDip] = useState(''); const [note, setNote] = useState(''); const [photo, setPhoto] = useState(null); const [err, setErr] = useState('');
  const [busy, run] = useAction();
  const existing = tank[session.toLowerCase()];
  const save = (e) => {
    e.preventDefault(); setErr('');
    run(async () => {
      const form = new FormData(); form.set('tankId', tank.id); form.set('session', session); form.set('dip', dip); if (note) form.set('note', note); if (photo) form.set('photo', photo, 'dip.jpg');
      try { const r = await api(`/stations/${code}/dips`, { method: 'POST', form }); onSaved(r); } catch (x) { setErr(x.message); }
    }, `${session} dip saved`);
  };
  return (
    <Modal title={`${session} dip: ${tank.name} (${tank.product})`} onClose={onClose}>
      {err && <div className="alert bad" role="alert">{err}</div>}
      {existing && <div className="alert warn">A {session.toLowerCase()} dip is already recorded ({litres(existing.litres)}). Saving replaces it and the change is audited.</div>}
      <form onSubmit={save} className="grid">
        <Field label={`Dipstick reading (${tank.unit})`} hint={`The chart for this tank covers 0 to ${tank.maxDip} ${tank.unit}.`}><input type="number" step="0.01" min="0" max={tank.maxDip || undefined} inputMode="decimal" value={dip} onChange={(e) => setDip(e.target.value)} required autoFocus /></Field>
        <PhotoCapture label="Photo of the dipstick (recommended)" value={photo} onChange={setPhoto} />
        <Field label="Note (optional)"><input value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} /></Field>
        <button className="btn big" disabled={busy || dip === ''}>Save {session.toLowerCase()} dip</button>
      </form>
    </Modal>
  );
}
