import React, { useEffect, useId, useRef, useState } from 'react';
import { Chip, Empty } from '../ui.jsx';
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
    <p className="f">Synthetic signature</p>
    <p className="f-hint staging-time-note" id={hintId}>
      Draw a test mark, not a real signature. Keyboard: use arrows to move and Space to start or end a stroke.
    </p>
    <svg className="staging-signature" viewBox="0 0 1000 1000" preserveAspectRatio="none" tabIndex={disabled ? -1 : 0}
      role="group" aria-label="Synthetic signature pad" aria-describedby={hintId} aria-disabled={disabled} onKeyDown={keyboard}
      onBlur={() => { if (pointer.current == null && drawing) end(); setCursor(null); }}
      onPointerDown={(e) => {
        if (disabled || e.button !== 0 || pointer.current != null || value.length >= MAX_SIGNATURE_STROKES) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        pointer.current = e.pointerId;
        setCursor(null);
        begin(point(e));
        setDrawing(true);
      }}
      onPointerMove={(e) => { if (!disabled && pointer.current === e.pointerId) append(point(e)); }}
      onPointerUp={(e) => { if (pointer.current === e.pointerId) { append(point(e)); end(); } }}
      onLostPointerCapture={end}>
      {value.map((stroke, i) => <polyline key={i} points={stroke.map((p) => p.join(',')).join(' ')}
        fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />)}
      {cursor && <ellipse cx={cursor[0]} cy={cursor[1]} rx="8" ry="24" fill="none" stroke="currentColor"
        strokeWidth="1" vectorEffect="non-scaling-stroke" />}
    </svg>
    <div className="row gap-s mt-s">
      <button type="button" className="btn ghost" disabled={disabled || !value.length} onClick={() => { end(); onChange([]); }}>Clear signature</button>
      {value.some((s) => s.length >= 2) && <span className="muted">Test mark captured</span>}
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
      onRecorded);
  };

  return <>
    <div className="row wrap gap-s mb">
      <Chip tone="ok">Code verified in this session</Chip>
      {verified.volumeMl != null && <span className="muted">Booked: {litres(verified.volumeMl)}</span>}
    </div>
    <p className="muted">Record simulated collection evidence within 30 minutes of verifying the code. Use a test image without people, plates or documents.</p>
    <WriteState write={write} />
    {expired && !write.pending && <Message>The verification window ended. Start over with a replacement code from the booking organisation.</Message>}
    {!tanks.length ? <Empty>No matching tank is configured for this station.</Empty> : <>
      <Form onSubmit={submit} label="Collection evidence" disabled={locked}>
        <div className="grid g2">
          <LabeledField label="Tank">
            <select name="tankId" defaultValue={tanks.length === 1 ? tanks[0].id : ''} required>
              <option value="">Choose tank</option>
              {tanks.map((tank) => <option key={tank.id} value={tank.id}>{tank.code} — {fuel(tank.product)}</option>)}
            </select>
          </LabeledField>
          <LabeledField label="Synthetic meter photo" hint="JPEG, PNG or WebP, up to 15 MB. Resized and converted to JPEG on this device.">
            <input type="file" accept="image/jpeg,image/png,image/webp" onChange={readPhoto} required />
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
        {photo && <p className="muted" role="status">Test image is ready.</p>}
        {actual != null && <p className="muted" aria-live="polite">Actual volume: {actual > 0 ? litres(actual) : 'Closing meter must be greater than opening meter.'}</p>}
        {variance && <Message>Actual volume must match the booking exactly.</Message>}
        <SignaturePad value={signature} onChange={setSignature} disabled={locked} />
        <label className="staging-check"><input type="checkbox" name="declaration" required />
          <span>I confirm these readings and evidence are for a simulated collection only.</span>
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
      <button type="button" className="btn ghost" onClick={onDiscard} disabled={write.busy}>Discard draft</button>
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
