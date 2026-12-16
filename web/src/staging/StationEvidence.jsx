import React, { useEffect, useId, useRef, useState } from 'react';
import { Chip, Empty, dt } from '../ui.jsx';
import { fuel, litres, money } from './booking-values.js';
import { LabeledField, Message } from './controls.jsx';
import { Form, WriteState } from './workspace-controls.jsx';
import { useIdempotentWrite } from './workspace-data.js';
import {
  MAX_METER_ML, MAX_SIGNATURE_STROKES, MAX_STROKE_POINTS, collectionPayload, compressPhoto, normalisedPoint, scaledInteger,
} from './station-values.js';

const START = [500, 500];
function SignaturePad({ value, onChange, disabled }) {
  const hintId = useId();
  const [cursor, setCursor] = useState(null);
  const [drawing, setDrawing] = useState(false);
  const pointer = useRef(null);
  // The stylus owns the pad while it is writing: palm/finger touches landing
  // mid-signature are ignored, and a pen arriving over a finger touch takes over.
  const pen = useRef(null);
  const append = (point) => {
    onChange((strokes) => {
      const last = strokes.at(-1);
      if (!last || last.length >= MAX_STROKE_POINTS || last.at(-1).every((n, i) => n === point[i])) return strokes;
      return [...strokes.slice(0, -1), [...last, point]];
    });
  };
  const begin = (point) => onChange((strokes) => [...strokes.filter((s) => s.length >= 2), [point]].slice(0, MAX_SIGNATURE_STROKES));
  const end = () => {
    pointer.current = null;
    pen.current = null;
    setDrawing(false);
    onChange((strokes) => strokes.filter((stroke) => stroke.length >= 2));
  };
  const point = (e) => normalisedPoint(e.clientX, e.clientY, e.currentTarget.getBoundingClientRect());
  const keyboard = (e) => {
    const movement = { ArrowLeft: [-25, 0], ArrowRight: [25, 0], ArrowUp: [0, -25], ArrowDown: [0, 25] }[e.key];
    if (disabled || pointer.current != null || (!movement && ![' ', 'Escape'].includes(e.key))) return;
    e.preventDefault();
    if (value.length >= MAX_SIGNATURE_STROKES && !drawing && !movement) return;
    if (e.key === 'Escape') return end();
    if (e.key === ' ') {
      if (e.repeat) return;
      if (drawing) end();
      else {
        setCursor(cursor ?? START);
        begin(cursor ?? START);
        setDrawing(true);
      }
      return;
    }
    const next = (cursor ?? START).map((n, i) => Math.max(0, Math.min(1000, n + movement[i])));
    if (drawing) append(next);
    setCursor(next);
  };

  return <div>
    <p className="f">Station manager signature</p>
    <p className="f-hint staging-time-note" id={hintId}>
      Station manager: sign with a finger or stylus, resting your palm on the tablet if you like. Keyboard: use arrows to move and Space to start or end a stroke.
    </p>
    <svg className="staging-signature" viewBox="0 0 1000 1000" preserveAspectRatio="none" tabIndex={disabled ? -1 : 0}
      role="group" aria-label="Station manager signature pad" aria-describedby={hintId} aria-disabled={disabled} onKeyDown={keyboard}
      onBlur={() => { if (pointer.current == null && drawing) end(); setCursor(null); }}
      onPointerDown={(e) => {
        if (disabled || e.button !== 0) return;
        // A stylus arriving over an in-progress finger/palm touch takes over.
        if (e.pointerType === 'pen' && pointer.current != null && pointer.current !== e.pointerId) end();
        // While the pen is writing, palm touches do not start a second stroke.
        if (pen.current != null && e.pointerId !== pen.current) return;
        if (pointer.current != null || value.length >= MAX_SIGNATURE_STROKES) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        pointer.current = e.pointerId;
        if (e.pointerType === 'pen') pen.current = e.pointerId;
        setCursor(null);
        begin(point(e));
        setDrawing(true);
      }}
      onPointerMove={(e) => {
        if (disabled || pointer.current !== e.pointerId) return;
        if (pen.current != null && e.pointerId !== pen.current) return;
        // Coalesced events keep fast stylus strokes smooth instead of polygonal.
        const rect = e.currentTarget.getBoundingClientRect();
        const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
        for (const event of events) append(normalisedPoint(event.clientX, event.clientY, rect));
      }}
      onPointerUp={(e) => { if (pointer.current === e.pointerId) { append(point(e)); end(); } }}
      onLostPointerCapture={end}>
      {value.map((stroke, i) => <polyline key={i} points={stroke.map((p) => p.join(',')).join(' ')}
        fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />)}
      {cursor && <ellipse cx={cursor[0]} cy={cursor[1]} rx="8" ry="24" fill="none" stroke="currentColor"
        strokeWidth="1" vectorEffect="non-scaling-stroke" />}
    </svg>
    <div className="row gap-s mt-s">
      <button type="button" className="btn ghost" disabled={disabled || !value.length} onClick={() => { end(); onChange([]); }}>Clear signature</button>
      {value.some((s) => s.length >= 2) && <span className="muted">Signature captured</span>}
    </div>
  </div>;
}

function difference(opening, closing) {
  try {
    return scaledInteger(closing, 3, 0, MAX_METER_ML, 'Closing meter') - scaledInteger(opening, 3, 0, MAX_METER_ML, 'Opening meter');
  } catch {
    return null;
  }
}

export default function StationEvidence({ day, verified, onSessionExpired, onRecorded, onDiscard }) {
  const [photo, setPhoto] = useState(null);
  const [preparing, setPreparing] = useState(false);
  const [photoError, setPhotoError] = useState('');
  const [signature, setSignature] = useState([]);
  const [opening, setOpening] = useState('');
  const [closing, setClosing] = useState('');
  const [expired, setExpired] = useState(false);
  const photoVersion = useRef(0);
  const draftKey = `collection-draft:${verified.ticketId}`;
  const clearDraft = () => {
    try { sessionStorage.removeItem(draftKey); } catch { /* storage unavailable */ }
  };

  // Restore an interrupted draft (tablet slept or the page reloaded) so a
  // collection already in progress is not lost. The OTP expiry still applies.
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem(draftKey);
      if (!raw || Date.now() >= verified.expiresAt) return;
      const draft = JSON.parse(raw);
      if (typeof draft.photo === 'string') setPhoto(draft.photo);
      if (Array.isArray(draft.signature)) setSignature(draft.signature);
      if (typeof draft.opening === 'string') setOpening(draft.opening);
      if (typeof draft.closing === 'string') setClosing(draft.closing);
    } catch { /* corrupted draft: start fresh */ }
    // Once per ticket; subsequent changes are saved by the effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    try {
      const draft = {
        opening, closing, signature,
        photo: photo && photo.length < 1_500_000 ? photo : null,
      };
      sessionStorage.setItem(draftKey, JSON.stringify(draft));
    } catch { /* quota or storage disabled: continue without a draft */ }
  }, [opening, closing, signature, photo, draftKey]);
  const write = useIdempotentWrite(onSessionExpired, 'The confirmation could not be received. Retry the same submission before leaving this page.');
  const tanks = day.tanks.filter((tank) => !verified.product || tank.product === verified.product);
  const actual = difference(opening, closing);
  const variance = actual > 0 && verified.volumeMl != null && actual !== verified.volumeMl;
  const meterInput = { type: 'number', inputMode: 'decimal', min: 0, max: MAX_METER_ML / 1000, step: '0.001', required: true };
  const locked = write.busy || write.pending || expired;

  useEffect(() => {
    const timer = setTimeout(() => {
      setExpired(true);
      if (!write.pending) {
        setPhoto(null);
        setSignature([]);
      }
      photoVersion.current++;
    }, Math.max(0, verified.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [verified.expiresAt, write.pending]);

  const readPhoto = async (e) => {
    const version = ++photoVersion.current;
    const input = e.target;
    const file = input.files?.[0];
    setPhoto(null);
    setPhotoError('');
    setPreparing(Boolean(file));
    if (!file) return;
    try {
      const base64 = await compressPhoto(file);
      if (version === photoVersion.current) setPhoto(base64);
    } catch (error) {
      if (version === photoVersion.current) {
        input.value = '';
        setPhotoError(error.message);
      }
    } finally {
      if (version === photoVersion.current) setPreparing(false);
    }
  };

  const submit = (fields) => {
    if (!write.pending && (expired || preparing)) return;
    write.send('/station/collections',
      () => collectionPayload(day.stationId, verified.ticketId, fields, photo, signature, verified.volumeMl),
      (record) => { clearDraft(); onRecorded(record); });
  };

  return <>
    <div className="row wrap gap-s mb">
      <Chip tone="ok">Code verified in this session</Chip>
    </div>
    <h3 className="mb-s">Booking details</h3>
    <dl className="staging-totals mb">
      <div className="stat-row"><dt>Ticket</dt><dd className="mono">{verified.ticketNo}</dd></div>
      <div className="stat-row"><dt>Company</dt><dd>{verified.orgName}</dd></div>
      <div className="stat-row"><dt>Vehicle</dt><dd>{verified.vehicleRef}</dd></div>
      <div className="stat-row"><dt>Driver</dt><dd>{verified.driverName}</dd></div>
      <div className="stat-row"><dt>Fuel</dt><dd>{fuel(verified.product)}</dd></div>
      <div className="stat-row"><dt>Booked volume</dt><dd>{litres(verified.volumeMl)}</dd></div>
      <div className="stat-row"><dt>Collection window (Zambia time)</dt><dd>{dt(verified.windowStart)} – {dt(verified.windowEnd)}</dd></div>
      <div className="stat-row"><dt>Booked amount</dt><dd>{money(verified.grossCents)}</dd></div>
    </dl>
    <p className="muted">Record the collection evidence within 30 minutes of verifying the code. Photograph the meter display.</p>
    <WriteState write={write} />
    {expired && !write.pending && <Message>The verification window ended. Start over with a replacement code from the booking organisation.</Message>}
    {!tanks.length ? <Empty>No matching tank is configured for this station.</Empty> : <>
      <Form onSubmit={submit} label="Collection evidence" disabled={locked}>
        <label className="staging-check"><input type="checkbox" name="detailsVerified" required />
          <span>I have verified the company, vehicle, driver, fuel and volume above against the driver and vehicle at the station.</span>
        </label>
        <div className="grid g2">
          <LabeledField label="Tank">
            <select name="tankId" defaultValue={tanks.length === 1 ? tanks[0].id : ''} required>
              <option value="">Choose tank</option>
              {tanks.map((tank) => <option key={tank.id} value={tank.id}>{tank.code} — {fuel(tank.product)}</option>)}
            </select>
          </LabeledField>
          <LabeledField label="Meter photo" hint="JPEG, PNG or WebP, up to 15 MB. Resized and converted to JPEG on this device.">
            <input type="file" accept="image/jpeg,image/png,image/webp" capture="environment" onChange={readPhoto} required />
          </LabeledField>
          <LabeledField label="Opening meter (litres)">
            <input {...meterInput} name="opening" value={opening} onChange={(e) => setOpening(e.target.value)} />
          </LabeledField>
          <LabeledField label="Closing meter (litres)">
            <input {...meterInput} name="closing" value={closing} onChange={(e) => setClosing(e.target.value)} />
          </LabeledField>
        </div>
        <Message>{photoError}</Message>
        {preparing && !expired && <p className="muted" role="status">Preparing image…</p>}
        {photo && <p className="muted" role="status">Meter photo is ready.</p>}
        {actual != null && <p className="muted" aria-live="polite">Actual volume: {actual > 0 ? litres(actual) : 'Closing meter must be greater than opening meter.'}</p>}
        {variance && <Message>Actual volume must match the booking exactly.</Message>}
        <SignaturePad value={signature} onChange={setSignature} disabled={locked} />
        <label className="staging-check"><input type="checkbox" name="declaration" required />
          <span>I confirm these meter readings are correct, the booking details are verified, and I have signed as the station manager for this collection.</span>
        </label>
        {!write.pending && <div><button className="btn" disabled={preparing || expired || variance}>Submit accounting confirmation</button></div>}
      </Form>
      {write.pending && <button type="button" className="btn mt" disabled={write.busy} onClick={() => submit()}>
        {write.busy ? 'Submitting confirmation…' : 'Retry accounting confirmation'}
      </button>}
    </>}
    <details className="staging-discard">
      <summary>Discard evidence and start over</summary>
      <p className="muted mt-s">If you submitted but did not receive a result, retry that submission first. Starting over clears this draft and may require a replacement code.</p>
      <button type="button" className="btn ghost" onClick={() => { clearDraft(); onDiscard(); }} disabled={write.busy}>Discard draft</button>
    </details>
  </>;
}

export function CollectionResult({ confirmation }) {
  return <>
    <Message tone="ok">Staging accounting confirmation recorded. This is not permission to dispense fuel.</Message>
    <dl className="staging-totals">
      <div className="stat-row"><dt>Collected volume</dt><dd>{litres(confirmation.actualMl)}</dd></div>
      <div className="stat-row"><dt>Gross amount</dt><dd>{money(confirmation.grossCents)}</dd></div>
      <div className="stat-row"><dt>Certificate</dt><dd className="mono">{confirmation.certificateNo}</dd></div>
      <div className="stat-row"><dt>Invoice</dt><dd className="mono">{confirmation.invoiceNo}</dd></div>
    </dl>
    <div className="row wrap gap-s">
      <a className="btn ghost" href={`/api/v1/station/collections/${encodeURIComponent(confirmation.id)}/documents/certificate`}>Download certificate</a>
      <a className="btn ghost" href={`/api/v1/station/collections/${encodeURIComponent(confirmation.id)}/documents/invoice`}>Download statement</a>
    </div>
  </>;
}
