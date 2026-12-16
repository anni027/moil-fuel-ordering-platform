import React, { useEffect, useRef, useState } from 'react';
import { Card, Chip, Table, dt } from '../ui.jsx';
import { post } from './api.js';
import { WORKSPACE_REFRESH_MS } from './auto-refresh.js';
import { fuel, litres } from './booking-values.js';
import { LabeledField, Message } from './controls.jsx';
import StationEvidence, { CollectionResult } from './StationEvidence.jsx';
import { DirectoryCard, Form, WriteState, usePagedData } from './workspace-controls.jsx';
import { useWrite } from './workspace-data.js';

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
  const [verified, setVerified] = useState(null);
  const [confirmation, setConfirmation] = useState(null);
  const [version, setVersion] = useState(0);
  const [locked, setLocked] = useState(false);
  const heading = useRef(null);
  useEffect(() => {
    onLock?.(locked || Boolean(verified && !confirmation));
  }, [locked, verified, confirmation, onLock]);
  const invalidate = () => {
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
          <button type="button" className="btn ghost sm" aria-label={`Use ticket ${t.ticketNo}`} disabled={!allowNew || locked || Boolean(verified && !confirmation)}
            onClick={() => select(t)}>Use ticket</button>,
      }] : [])]} />}
    </DirectoryCard>
    {enabled && <Card>
      <h2 ref={heading} tabIndex={-1} className="mb">Verify and record a collection</h2>
      <p className="muted staging-steps" aria-label="Collection steps">
        <span aria-current={!verified && !confirmation ? 'step' : undefined}>1. Enter code</span>
        <span aria-current={verified && !confirmation ? 'step' : undefined}>2. Verify, photograph and sign</span>
        <span aria-current={confirmation ? 'step' : undefined}>3. Confirmation</span>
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
      </> : <OtpForm key={version} ticket={selected} stationId={day.stationId} onSessionExpired={onSessionExpired} onBusy={setLocked}
        onVerified={(details, expiresAt) => {
          setVerified({ ...details, expiresAt: new Date(expiresAt).getTime() });
          queue.reload();
        }} />}
      {!verified && !confirmation && selected &&
        <button type="button" className="btn ghost mt" onClick={invalidate} disabled={locked}>Clear selected ticket</button>}
    </Card>}
  </>;
}

function OtpForm({ ticket, stationId, onSessionExpired, onVerified, onBusy }) {
  const write = useWrite(onSessionExpired);
  const submit = (fields) => write.submit(async () => {
    onBusy(true);
    try {
      const { data } = await post('/station/otp/redeem', {
        stationId, ...(ticket ? { ticketId: ticket.id } : {}), code: fields.get('code'),
      });
      if (data.status !== 'otp_verified' || !data.details) throw new Error('The API did not confirm code verification.');
      onVerified(data.details, data.expiresAt);
    } finally {
      onBusy(false);
    }
  });
  return <>
    {ticket
      ? <Message tone="ok">Ticket <strong>{ticket.ticketNo}</strong> selected. Enter the driver&apos;s one-time code to open its details.</Message>
      : <p className="muted">Enter the six-digit one-time code from the driver&apos;s booking. You will see the booking details next, verify them, take the photos and have the driver sign for the collection.</p>}
    <WriteState write={write} />
    <Form onSubmit={submit} label="Enter collection code" disabled={write.busy}>
      <div className="staging-short"><LabeledField label="One-time collection code">
        <input name="code" className="mono staging-code" type="text" inputMode="numeric" pattern="[0-9]{6}"
          maxLength={6} autoComplete="one-time-code" autoFocus required />
      </LabeledField></div>
      <div><button className="btn">{write.busy ? 'Verifying code…' : 'Verify code'}</button></div>
    </Form>
  </>;
}
