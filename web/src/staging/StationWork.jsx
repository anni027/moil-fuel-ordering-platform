import React, { useEffect, useRef, useState } from 'react';
import { Card, Chip, Table, dt } from '../ui.jsx';
import { post } from './api.js';
import { WORKSPACE_REFRESH_MS } from './auto-refresh.js';
import { fuel, litres, syntheticRefPattern } from './booking-values.js';
import { LabeledField, Message } from './controls.jsx';
import StationEvidence, { CollectionResult } from './StationEvidence.jsx';
import { DirectoryCard, Form, WriteState, usePagedData } from './workspace-controls.jsx';
import { useWrite } from './workspace-data.js';
import { gatePayload } from './station-values.js';

const statusLabels = { booked: 'Booked', checked_in: 'Checked in', otp_verified: 'Code verified', collected: 'Collected' };
const queueColumns = [
  { h: 'Ticket', f: (t) => <span className="mono nowrap">{t.ticketNo}</span> },
  { h: 'Status', f: (t) => <Chip tone={t.status === 'collected' ? 'ok' : 'info'}>{statusLabels[t.status] ?? t.status}</Chip> },
  { h: 'Fuel', f: (t) => fuel(t.product) },
  { h: 'Booked volume', f: (t) => litres(t.volumeMl), num: true },
  { h: 'Window (Zambia time)', f: (t) => `${dt(t.windowStart)} – ${dt(t.windowEnd)}` },
];

export default function StationWork({ day, enabled, allowNew, onSessionExpired, onLock, onRecorded }) {
  const queue = usePagedData('/station/queue', onSessionExpired, { stationId: day.stationId },
    { autoRefreshMs: WORKSPACE_REFRESH_MS });
  // Polling replaces the queue silently; surface anything that appeared since the
  // last poll so the station manager actually notices a new booking.
  const [fresh, setFresh] = useState([]);
  const seen = useRef(null);
  useEffect(() => {
    const rows = queue.result?.data;
    if (!Array.isArray(rows)) return;
    if (seen.current === null) { seen.current = new Set(rows.map((row) => row.id)); return; }
    const added = rows.filter((row) => !seen.current.has(row.id));
    if (!added.length) return;
    for (const row of added) seen.current.add(row.id);
    setFresh(added);
  }, [queue.result]);
  const [selected, setSelected] = useState(null);
  const [checked, setChecked] = useState(null);
  const [verified, setVerified] = useState(null);
  const [confirmation, setConfirmation] = useState(null);
  const [version, setVersion] = useState(0);
  const [locked, setLocked] = useState(false);
  const heading = useRef(null);
  useEffect(() => {
    onLock?.(locked || Boolean((checked || verified) && !confirmation));
  }, [locked, checked, verified, confirmation, onLock]);
  const invalidate = () => {
    setChecked(null);
    setVerified(null);
    setConfirmation(null);
    setSelected(null);
    setVersion((n) => n + 1);
  };
  const select = (ticket) => {
    invalidate();
    setSelected(ticket);
    heading.current?.focus();
  };

  return <>
    {fresh.length > 0 && (
      <div className="alert ok" role="status">
        <b>New booking{fresh.length > 1 ? 's' : ''} at this station.</b>{' '}
        {fresh.map((row) => `${row.ticketNo} · ${fuel(row.product)} · ${litres(row.volumeMl)}`).join('   |   ')}
        <button type="button" className="btn ghost sm" style={{ marginLeft: 10 }}
          onClick={() => setFresh([])}>Dismiss</button>
      </div>
    )}
    <DirectoryCard title="Station queue" state={queue} empty="No active tickets are waiting at this station.">
      {(rows) => <Table rows={rows} cols={[...queueColumns, ...(enabled ? [{
        h: 'Action',
        f: (t) => !['booked', 'checked_in', 'otp_verified'].includes(t.status) ? '—' :
          <button type="button" className="btn ghost sm" aria-label={`Check in ${t.ticketNo}`} disabled={!allowNew || locked || Boolean((checked || verified) && !confirmation)}
            onClick={() => select(t)}>Use ticket</button>,
      }] : [])]} />}
    </DirectoryCard>
    {enabled && <Card>
      <h2 ref={heading} tabIndex={-1} className="mb">Verify and record a collection</h2>
      <p className="muted staging-steps" aria-label="Collection steps">
        <span aria-current={!checked && !confirmation ? 'step' : undefined}>1. Gate check</span>
        <span aria-current={checked && !verified && !confirmation ? 'step' : undefined}>2. Verify code</span>
        <span aria-current={verified || confirmation ? 'step' : undefined}>3. Record evidence</span>
      </p>
      {confirmation ? <>
        <CollectionResult confirmation={confirmation} />
        <button type="button" className="btn ghost" onClick={invalidate}>Start another collection</button>
      </> : verified ? <>
        <StationEvidence day={day} verified={verified} onSessionExpired={onSessionExpired} onDiscard={invalidate} onRecorded={(record) => {
          setConfirmation(record);
          setVerified(null);
          queue.reload();
          onRecorded?.();
        }} />
      </> : checked ? <>
        <OtpForm ticket={checked} stationId={day.stationId} onSessionExpired={onSessionExpired} onBusy={setLocked}
          onVerified={(expiresAt) => { setVerified({ ...checked, expiresAt }); queue.reload(); }} />
      </> : <GateForm key={version} stationId={day.stationId} selected={selected} onSessionExpired={onSessionExpired} onBusy={setLocked} disabled={!allowNew}
        onChecked={(ticket) => { setChecked(ticket); queue.reload(); }} />}
      {checked && !verified && !confirmation &&
        <button type="button" className="btn ghost mt" onClick={invalidate} disabled={locked}>Start over</button>}
    </Card>}
  </>;
}

const identityFields = [
  ['vehicleRef', 'Vehicle registration', 24],
  ['driverName', 'Driver name', 120],
  ['companyName', 'Company legal name', 160],
];
const syntheticInput = { pattern: syntheticRefPattern, maxLength: 36, autoCapitalize: 'characters', spellCheck: false, required: true };

function GateForm({ stationId, selected, onChecked, onSessionExpired, onBusy, disabled }) {
  const write = useWrite(onSessionExpired);
  const submit = (fields) => write.submit(async () => {
    onBusy(true);
    try {
      const payload = gatePayload(stationId, fields);
      const { data } = await post('/station/gate-check', payload);
      if (data.status !== 'checked_in' || !data.ticketId) throw new Error('The API did not confirm the gate check. Try again.');
      const matched = selected?.id === data.ticketId ? selected : null;
      onChecked({ ticketId: data.ticketId, ticketRef: payload.ticketRef, product: matched?.product, volumeMl: matched?.volumeMl });
    } finally {
      onBusy(false);
    }
  });

  return <>
    <p className="muted">Enter the details that were used when the ticket was booked. Use invented ID and licence references only.</p>
    <WriteState write={write} />
    <Form onSubmit={submit} label="Gate check" disabled={write.busy || disabled}>
      <div className="grid g2">
        <LabeledField label="Ticket reference">
          <input name="ticketRef" defaultValue={selected?.ticketNo ?? ''} minLength={6} maxLength={42} autoComplete="off" required />
        </LabeledField>
        {identityFields.map(([name, label, maxLength]) => <LabeledField key={name} label={label}>
          <input name={name} minLength={2} maxLength={maxLength} autoComplete="off" required />
        </LabeledField>)}
        <LabeledField label="Driver number" hint="Example: SYN-ID-123. Do not enter an actual ID number.">
          <input name="driverIdRef" {...syntheticInput} autoComplete="off" />
        </LabeledField>
        <LabeledField label="Driver licence" hint="Example: SYN-LIC-123. Do not enter an actual licence number.">
          <input name="driverLicenceRef" {...syntheticInput} autoComplete="off" />
        </LabeledField>
      </div>
      <div><button className="btn">{write.busy ? 'Checking ticket…' : 'Check in ticket'}</button></div>
    </Form>
  </>;
}

function OtpForm({ ticket, stationId, onSessionExpired, onVerified, onBusy }) {
  const write = useWrite(onSessionExpired);
  const submit = (fields) => write.submit(async () => {
    onBusy(true);
    try {
      const startedAt = Date.now();
      const { data } = await post('/station/otp/verify', { stationId, ticketId: ticket.ticketId, code: fields.get('code') });
      if (data.status !== 'otp_verified' || data.ticketId !== ticket.ticketId) throw new Error('The API did not confirm code verification.');
      onVerified(startedAt + 30 * 60_000);
    } finally {
      onBusy(false);
    }
  });
  return <>
    <Message tone="ok">Gate check recorded for <strong>{ticket.ticketRef}</strong>.</Message>
    <WriteState write={write} />
    <Form onSubmit={submit} label="Verify collection code" disabled={write.busy}>
      <div className="staging-short"><LabeledField label="One-time collection code">
        <input name="code" className="mono staging-code" type="text" inputMode="numeric" pattern="[0-9]{6}"
          maxLength={6} autoComplete="one-time-code" autoFocus required />
      </LabeledField></div>
      <div><button className="btn">{write.busy ? 'Verifying code…' : 'Verify code'}</button></div>
    </Form>
  </>;
}
