import React, { useEffect, useId, useRef, useState } from 'react';
import QRCode from 'qrcode';

export function Brand() {
  return (
    <div className="brand">
      <span className="logo staging-logo" aria-hidden="true">
        <svg viewBox="0 0 32 32" width="21" height="21"><path d="M16 4c1 5.5 8 8.5 8 15a8 8 0 0 1-16 0c0-3.5 2.2-5.6 3.4-8 1.1 2.2 2.2 3.3 3.6 3.3-1.2-3.6-1.2-6.8 1-10.3z" fill="#fff" /></svg>
      </span>
      <div><b>MOIL ENERGIES</b><small>Zambia | Staging portal</small></div>
    </div>
  );
}

export function LabeledField({ label, hint, children }) {
  const id = useId();
  return (
    <div>
      <label className="f" htmlFor={id}>{label}</label>
      {React.cloneElement(children, { id, 'aria-describedby': hint ? `${id}-hint` : undefined })}
      {hint && <div className="f-hint" id={`${id}-hint`}>{hint}</div>}
    </div>
  );
}

export function Message({ children, tone = 'bad' }) {
  if (!children) return null;
  return <div className={`alert ${tone}`} role={tone === 'bad' ? 'alert' : 'status'}>{children}</div>;
}

export function CodeField({ value, onChange, disabled, autoFocus }) {
  return (
    <LabeledField label="Authenticator code">
      <input className="mono staging-code" type="text" inputMode="numeric" pattern="[0-9]{6}"
        maxLength={6} value={value} onChange={(e) => onChange(e.target.value.replace(/\D/g, ''))}
        autoComplete="one-time-code" disabled={disabled} autoFocus={autoFocus} required />
    </LabeledField>
  );
}

export function QrCanvas({ value, label, fallback }) {
  const ref = useRef(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    try {
      const { modules } = QRCode.create(value, { errorCorrectionLevel: 'M' });
      const side = ref.current.width;
      const scale = Math.floor(side / (modules.size + 8));
      if (!scale) throw new Error('QR too large.');
      const margin = Math.floor((side - modules.size * scale) / 2);
      const ctx = ref.current.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, side, side);
      ctx.fillStyle = '#000';
      for (let row = 0; row < modules.size; row++) {
        for (let col = 0; col < modules.size; col++) {
          if (modules.get(row, col)) ctx.fillRect(margin + col * scale, margin + row * scale, scale, scale);
        }
      }
    } catch { setFailed(true); }
  }, [value]);
  return failed ? <Message tone="warn">{fallback}</Message>
    : <canvas className="staging-qr" width="220" height="220" ref={ref} role="img" aria-label={label} />;
}

// Guard React's batched updates against two rapid submits of a write.
export function useSubmission() {
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  return [busy, async (action) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    try {
      await action();
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }];
}
