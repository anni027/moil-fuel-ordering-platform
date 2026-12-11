import React, { useEffect, useRef, useState } from 'react';
import { Card, Chip, Empty, Table, day as displayDate, dt } from '../ui.jsx';
import { post } from './api.js';
import { fuel, litres } from './booking-values.js';
import { LabeledField, Message } from './controls.jsx';
import { DataState, DirectorySelect, Form, WriteState } from './workspace-controls.jsx';
import { apiPath, byId, useData, useIdempotentWrite, useWrite } from './workspace-data.js';
import { scaledInteger, tankReadings } from './station-values.js';
import StationWork from './StationWork.jsx';

const stationName = (s) => `${s.name} (${s.code}) — ${s.province}`;
export default function StationDay({ onSessionExpired }) {
  const [stationId, setStationId] = useState('');
  const [locked, setLocked] = useState(false);
  // A manager assigned to a single station lands straight on its queue.
  const assigned = useData('/stations', onSessionExpired);
  useEffect(() => {
    const list = assigned.result?.data ?? [];
    if (!stationId && list.length === 1) setStationId(list[0].id);
  }, [assigned.result, stationId]);
  return <div className="grid staging-workspace">
    <Message tone="warn"><strong>Staging only.</strong> Use synthetic data and evidence. Nothing in this workspace authorises dispensing real fuel.</Message>
    <Card title="Assigned stations">
      <div className="staging-short">
        <DirectorySelect path="/stations" label="Station" value={stationId} display={stationName} disabled={locked}
          onChange={(event) => setStationId(event.target.value)} onSessionExpired={onSessionExpired} />
      </div>
      {locked && <p className="muted">Finish or discard the active collection before switching stations.</p>}
    </Card>
    {stationId && <DayWorkspace key={stationId} stationId={stationId} onSessionExpired={onSessionExpired} onLock={setLocked} locked={locked} />}
  </div>;
}

function DayWorkspace({ stationId, onSessionExpired, onLock, locked }) {
  const todayState = useData(apiPath('/station/day/today', { stationId }), onSessionExpired);
  const today = todayState.result?.data;
  return <>
    <Card title={today ? `Station day · ${displayDate(today.businessDate)}` : 'Today’s station day'} actions={
      <button type="button" className="btn ghost" onClick={todayState.reload} disabled={todayState.loading || locked}>Refresh day</button>
    }>
      <DataState state={todayState} label="station day" />
      {today && <>
        <div className="row wrap mb">
          <Chip tone={today.requiresOpening ? 'warn' : 'ok'}>{today.requiresOpening ? 'Opening readings needed' : 'Opening readings recorded'}</Chip>
          {today.day?.openedAt && <span className="muted">Opened {dt(today.day.openedAt)} (Zambia time)</span>}
        </div>
        {today.tanks.length ? today.requiresOpening
          ? <Opening key={today.businessDate} today={today} onSessionExpired={onSessionExpired} onSaved={todayState.reload} />
          : <Table cols={[
            { h: 'Tank', f: (tank) => tank.code }, { h: 'Fuel', f: (tank) => fuel(tank.product) },
            { h: 'Opening reading', f: (tank) => litres(tank.observedMl), num: true },
            { h: 'Capacity', f: (tank) => litres(tank.capacityMl), num: true },
          ]} rows={today.tanks.map((tank) => ({ ...tank, observedMl: today.readings.find((r) => r.tankId === tank.id)?.observedMl }))} />
          : <Empty>No tanks are configured. Ask a MOIL administrator to add tanks before opening the day.</Empty>}
      </>}
    </Card>
    {today ? <Operations key={today.businessDate} today={today} onLock={onLock} onSessionExpired={onSessionExpired} /> :
      <StationWork day={{ stationId }} enabled={false} onSessionExpired={onSessionExpired} />}
  </>;
}

function TankFields({ tanks, type }) {
  return <div className="grid g2">
    {tanks.map((tank) => <LabeledField key={tank.id} label={`${tank.code} — ${type} reading (litres)`}
      hint={`${fuel(tank.product)} · capacity ${litres(tank.capacityMl)}`}>
      <input name={tank.id} type="number" inputMode="decimal" min="0" max={tank.capacityMl / 1000} step="0.001" required />
    </LabeledField>)}
  </div>;
}

function Opening({ today, onSessionExpired, onSaved }) {
  const write = useWrite(onSessionExpired);
  return <>
    <p className="muted">Enter exactly one observed stock reading for every tank, to the nearest millilitre (up to three decimal places in litres).</p>
    <WriteState write={write} />
    <Form label="Opening readings" disabled={write.busy} onSubmit={(fields) => write.submit(async () => {
      const readings = tankReadings(today.tanks, fields);
      await post('/station/day/open', { stationId: today.stationId, businessDate: today.businessDate, readings });
      onSaved();
      return 'Opening readings saved.';
    })}>
      <TankFields tanks={today.tanks} type="opening" />
      <div><button className="btn">{write.busy ? 'Saving readings…' : 'Open station day'}</button></div>
    </Form>
  </>;
}

function Operations({ today, onSessionExpired, onLock }) {
  const reportPath = today.day ? byId('/station/day', today.day.id) : null;
  const reportState = useData(reportPath && apiPath(`${reportPath}/reconciliation`, { stationId: today.stationId }), onSessionExpired);
  const [closedReport, setClosedReport] = useState(null);
  const [collectionActive, setCollectionActive] = useState(false);
  const [receiptActive, setReceiptActive] = useState(false);
  const [closeActive, setCloseActive] = useState(false);
  const persistedReport = reportState.result?.data;
  const report = persistedReport?.closure ? persistedReport : closedReport ?? persistedReport;
  const open = !today.requiresOpening && report?.status === 'open';
  const closed = Boolean(report?.closure);
  useEffect(() => {
    onLock(collectionActive || receiptActive || closeActive);
    return () => onLock(false);
  }, [collectionActive, receiptActive, closeActive, onLock]);

  return <>
    <StationWork day={today} enabled={open || collectionActive} allowNew={open && !closeActive}
      onLock={setCollectionActive} onSessionExpired={onSessionExpired} onRecorded={reportState.reload} />
    {today.day && <>
      {(open || receiptActive) && <Receipt today={today} disabled={!open || closeActive} onLock={setReceiptActive} onSessionExpired={onSessionExpired} onSaved={reportState.reload} />}
      <Card title="Stock reconciliation" actions={
        <button type="button" className="btn ghost" onClick={reportState.reload} disabled={reportState.loading}>Refresh reconciliation</button>
      }>
        <DataState state={reportState} label="stock reconciliation" />
        {report && <ReconciliationReport report={report} />}
        {open && !closed && !collectionActive && !receiptActive && <Close today={today} reportPath={reportPath}
          onSessionExpired={onSessionExpired} onLock={setCloseActive} onClosed={(result) => {
            setClosedReport(result);
            reportState.reload();
          }} />}
        {open && (collectionActive || receiptActive) && <p className="muted">Finish the active collection or delivery before closing this day.</p>}
      </Card>
    </>}
  </>;
}

const reconcileColumns = [
  { h: 'Tank', f: (t) => `${t.code} — ${fuel(t.product)}` },
  { h: 'Opening', f: (t) => litres(t.openingMl), num: true },
  { h: 'Deliveries', f: (t) => litres(t.receiptsMl), num: true },
  { h: 'Collected', f: (t) => litres(t.dispensedMl), num: true },
  { h: 'Expected', f: (t) => litres(t.expectedMl), num: true },
  { h: 'Closing', f: (t) => t.observedMl == null ? '—' : litres(t.observedMl), num: true },
  { h: 'Variance', f: (t) => t.varianceMl == null ? '—' : <span className={t.outsideTolerance ? 'reconciliation-variance' : undefined}>
    {litres(t.varianceMl)}{t.outsideTolerance && ' (over tolerance)'}
  </span>, num: true },
];

export function ReconciliationReport({ report }) {
  const statuses = { open: 'Day open', balanced: 'Closed · within tolerance', variance: 'Closed · variance to review', resolved: 'Closed · variance resolved' };
  return <>
    <div className="row wrap mb">
      <Chip tone={report.status === 'variance' ? 'warn' : report.closure ? 'ok' : 'info'}>{statuses[report.status] ?? report.status}</Chip>
      {report.closure && <span className="muted">Closed {dt(report.closure.closedAt)} (Zambia time)</span>}
    </div>
    <Table cols={reconcileColumns} rows={report.tanks.map((tank) => ({ ...tank, id: tank.tankId }))} empty="No tank readings were recorded." />
    {report.closure?.note && <p className="staging-wrap"><strong>Closing note:</strong> {report.closure.note}</p>}
    {report.resolution?.note && <p className="staging-wrap"><strong>Resolution:</strong> {report.resolution.note}</p>}
  </>;
}

function Receipt({ today, disabled, onLock, onSessionExpired, onSaved }) {
  const write = useIdempotentWrite(onSessionExpired, 'The delivery was not confirmed. Retry the same delivery before leaving this page.');
  const formRef = useRef(null);
  const send = (fields, form) => {
    if (form) formRef.current = form;
    write.send('/station/receipts', () => {
      const tank = today.tanks.find((t) => t.id === fields.get('tankId'));
      if (!tank) throw new Error('Choose a tank.');
      const reference = String(fields.get('reference') ?? '').trim();
      if (!reference) throw new Error('Enter a delivery reference.');
      const volumeMl = scaledInteger(fields.get('volume'), 3, 1, tank.capacityMl, 'Delivery volume');
      return { stationId: today.stationId, tankId: tank.id, volumeMl, reference };
    }, (data) => {
      formRef.current?.reset();
      onSaved();
      return `Recorded delivery ${data.reference}: ${litres(data.volumeMl)}.`;
    });
  };
  useEffect(() => { onLock(write.busy || write.pending); }, [write.busy, write.pending, onLock]);
  return <Card title="Record stock delivery">
    <WriteState write={write} />
    <Form label="Stock delivery" onSubmit={send} disabled={disabled || write.busy || write.pending}>
      <div className="grid g3">
        <LabeledField label="Delivery tank">
          <select name="tankId" required defaultValue={today.tanks.length === 1 ? today.tanks[0].id : ''}>
            <option value="">Choose tank</option>
            {today.tanks.map((tank) => <option key={tank.id} value={tank.id}>{tank.code} — {fuel(tank.product)}</option>)}
          </select>
        </LabeledField>
        <LabeledField label="Delivery volume (litres)"><input type="number" inputMode="decimal" name="volume" min="0.001" step="0.001" required /></LabeledField>
        <LabeledField label="Delivery reference"><input name="reference" maxLength={120} autoComplete="off" required /></LabeledField>
      </div>
      {!write.pending && <div><button className="btn">{write.busy ? 'Recording delivery…' : 'Record delivery'}</button></div>}
    </Form>
    {write.pending && <button type="button" className="btn mt" disabled={write.busy} onClick={() => send()}>
      {write.busy ? 'Recording delivery…' : 'Retry delivery'}
    </button>}
  </Card>;
}

function Close({ today, reportPath, onSessionExpired, onLock, onClosed }) {
  const write = useWrite(onSessionExpired);
  return <details className="staging-discard">
    <summary>Close station day</summary>
    <p className="muted mt-s">Enter observed closing stock for every tank. Closing stops new collections and deliveries for this day. A variance outside tolerance requires a note.</p>
    <WriteState write={write} />
    <Form label="Close station day" disabled={write.busy} onSubmit={(fields) => write.submit(async () => {
      onLock(true);
      try {
        const readings = tankReadings(today.tanks, fields);
        const note = String(fields.get('note') ?? '').trim();
        const { data } = await post(`${reportPath}/close`, { stationId: today.stationId, readings, ...(note && { note }) });
        onClosed(data);
      } finally {
        onLock(false);
      }
    })}>
      <TankFields tanks={today.tanks} type="closing" />
      <LabeledField label="Closing note (required for an out-of-tolerance variance)"><textarea name="note" maxLength={1000} rows="2" /></LabeledField>
      <label className="staging-check"><input type="checkbox" name="confirmClose" required /><span>I’m ready to close this station day.</span></label>
      <div><button className="btn">{write.busy ? 'Closing station day…' : 'Submit closing readings'}</button></div>
    </Form>
  </details>;
}
