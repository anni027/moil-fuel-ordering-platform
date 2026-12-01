import React, { useEffect, useRef, useState } from 'react';
import { api } from './api.js';
import { Chip, dt, litres, num } from './ui.jsx';

// Phone photos are 3-8 MB. Shrink to a readable 1600 px JPEG (about 300 KB) before upload so it works on weak mobile data.
export async function compressImage(file, maxDim = 1600, quality = 0.8) {
  const bmp = await createImageBitmap(file).catch(() => null);
  if (!bmp) throw new Error('That file could not be read as a picture. Please take the photo again.');
  const scale = Math.min(1, maxDim / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas'); c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('Could not process the photo'))), 'image/jpeg', quality));
}

// Opens the phone or tablet camera directly (capture="environment" = rear camera). On a desktop it falls back to a file picker.
export function PhotoCapture({ label, hint, value, onChange }) {
  const [url, setUrl] = useState(''); const [busy, setBusy] = useState(false); const [err, setErr] = useState('');
  const input = useRef();
  useEffect(() => () => url && URL.revokeObjectURL(url), [url]);
  const pick = async (e) => {
    const f = e.target.files?.[0]; e.target.value = '';
    if (!f) return;
    setErr(''); setBusy(true);
    try { const b = await compressImage(f); setUrl(URL.createObjectURL(b)); onChange(b); } catch (x) { setErr(x.message); onChange(null); } finally { setBusy(false); }
  };
  return (
    <div>
      <label className="f">{label}</label>
      <input ref={input} type="file" accept="image/*" capture="environment" onChange={pick} hidden />
      <div className={`photo ${value ? 'has' : ''}`}>
        {url ? <img src={url} alt={label} /> : <div className="ph">No photo yet</div>}
      </div>
      <div className="row mt-s wrap"><button type="button" className="btn big" disabled={busy} onClick={() => input.current.click()}>{busy ? 'Processing...' : value ? 'Retake photo' : 'Take photo'}</button>{value && <span className="muted">{Math.round(value.size / 1024)} KB</span>}</div>
      {hint && <div className="f-hint">{hint}</div>}
      {err && <div className="alert bad mt-s">{err}</div>}
    </div>
  );
}

// Finger / stylus signature. Pointer events cover touch, pen and mouse. The PNG is only produced once there is a real amount of ink.
export function SignaturePad({ label = 'Driver signature', onChange }) {
  const cv = useRef(); const drawing = useRef(false); const ink = useRef(0); const last = useRef(null);
  const [has, setHas] = useState(false);
  const reset = () => {
    const c = cv.current; const r = Math.min(2, window.devicePixelRatio || 1);
    c.width = Math.round(c.clientWidth * r); c.height = Math.round(c.clientHeight * r);
    const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    g.strokeStyle = '#d8d8e6'; g.lineWidth = r; g.beginPath(); g.moveTo(16 * r, c.height - 36 * r); g.lineTo(c.width - 16 * r, c.height - 36 * r); g.stroke();
    ink.current = 0; setHas(false); onChange(null);
  };
  useEffect(() => { reset(); }, []); // eslint-disable-line
  const pos = (e) => { const b = cv.current.getBoundingClientRect(); const r = cv.current.width / b.width; return [(e.clientX - b.left) * r, (e.clientY - b.top) * r]; };
  const down = (e) => { e.preventDefault(); cv.current.setPointerCapture(e.pointerId); drawing.current = true; last.current = pos(e); };
  const move = (e) => {
    if (!drawing.current) return; e.preventDefault();
    const g = cv.current.getContext('2d'); const p = pos(e); const r = cv.current.width / cv.current.clientWidth;
    g.strokeStyle = '#12104a'; g.lineWidth = 2.6 * r; g.lineCap = 'round'; g.lineJoin = 'round';
    g.beginPath(); g.moveTo(...last.current); g.lineTo(...p); g.stroke();
    ink.current += Math.hypot(p[0] - last.current[0], p[1] - last.current[1]) / r; last.current = p;
  };
  const up = () => {
    if (!drawing.current) return; drawing.current = false;
    if (ink.current < 140) { setHas(false); onChange(null); return; } // a tap or a dot is not a signature
    setHas(true); cv.current.toBlob((b) => onChange(b), 'image/png');
  };
  return (
    <div>
      <label className="f">{label}</label>
      <canvas ref={cv} className="sigpad" onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} aria-label="Signature area. Sign with a finger or stylus." />
      <div className="row between mt-s"><span className="muted" style={{ fontSize: 12 }}>{has ? 'Signature captured' : 'Sign above the line with a finger or stylus'}</span><button type="button" className="btn ghost sm" onClick={reset}>Clear</button></div>
    </div>
  );
}

// Read-only view of what was captured at the pump (customer, admin and station all use this).
export function ProofPanel({ orderId, reloadKey }) {
  const [p, setP] = useState(undefined);
  useEffect(() => { let ok = true; api(`/orders/${orderId}/proof`).then((x) => ok && setP(x)).catch(() => ok && setP(null)); return () => { ok = false; }; }, [orderId, reloadKey]);
  if (p === undefined) return null;
  if (!p) return <div className="muted mt">No delivery proof was captured for this order.</div>;
  return (
    <div className="mt">
      <h3>Delivery proof</h3>
      <dl className="kv">
        <dt>Pump meter</dt><dd>{num(p.meterOpen, 1)} to {num(p.meterClose, 1)}</dd>
        <dt>Metered litres</dt><dd><b>{litres(p.dispensed)}</b> {p.discrepancy ? <Chip tone="warn">Variance noted</Chip> : <Chip tone="ok">Matches order</Chip>}</dd>
        {p.discrepancy && <><dt>Station note</dt><dd>{p.discrepancyNote}</dd></>}
        <dt>Signed by</dt><dd>{p.signerName || 'Driver'} at {dt(p.signedAt)}</dd><dt>Captured by</dt><dd>{p.capturedBy}</dd>
      </dl>
      <div className="grid g2 mt-s">
        <figure className="proof"><img src={`/api/orders/${orderId}/proof/pump`} alt="Pump meter reading" loading="lazy" /><figcaption>Pump reading</figcaption></figure>
        <figure className="proof"><img src={`/api/orders/${orderId}/proof/signature`} alt="Driver signature" loading="lazy" /><figcaption>Driver signature</figcaption></figure>
      </div>
    </div>
  );
}
