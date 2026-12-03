import React, { useCallback, useEffect, useRef, useState } from 'react';

export const zmk = (n, d = 2) => 'ZMK ' + Number(n || 0).toLocaleString('en-ZM', { minimumFractionDigits: d, maximumFractionDigits: d });
export const num = (n, d = 0) => Number(n || 0).toLocaleString('en-ZM', { minimumFractionDigits: d, maximumFractionDigits: d });
export const litres = (n) => num(n) + ' L';
export const dt = (s) => (s ? new Date(s).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Africa/Lusaka' }) : '-');
export const day = (s) => (s ? new Date(s.length === 10 ? s + 'T12:00:00' : s).toLocaleDateString('en-GB', { dateStyle: 'medium', timeZone: 'Africa/Lusaka' }) : '-');
export const todayStr = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Lusaka' });
export const pct = (a, b) => (b > 0 ? Math.min(100, Math.max(0, (a / b) * 100)) : 0);

export function statusTone(s = '') {
  if (/Collected|Approved|Paid|Active|ok|Passed/i.test(s) && !/Awaiting/i.test(s)) return 'ok';
  if (/Cancel|Reject|Suspend|Blacklist|Overdue|Failed|locked/i.test(s)) return 'bad';
  if (/Pending|Awaiting|Unpaid|Partial|Part/i.test(s)) return 'warn';
  return 'info';
}
export const Chip = ({ children, tone }) => <span className={`chip ${tone || statusTone(String(children))}`}>{children}</span>;

export function useLoad(fn, deps = []) {
  const [state, set] = useState({ data: null, error: null, loading: true });
  const run = useCallback(async () => {
    set((s) => ({ ...s, loading: true }));
    try { set({ data: await fn(), error: null, loading: false }); } catch (e) { set({ data: null, error: e.message, loading: false }); }
  }, deps); // eslint-disable-line
  useEffect(() => { run(); }, [run]);
  return { ...state, reload: run };
}

const ToastCtx = React.createContext(() => {});
export const useToast = () => React.useContext(ToastCtx);
export function ToastHost({ children }) {
  const [t, setT] = useState(null);
  const timer = useRef();
  const show = useCallback((msg, bad) => { setT({ msg, bad }); clearTimeout(timer.current); timer.current = setTimeout(() => setT(null), 5000); }, []);
  return <ToastCtx.Provider value={show}>{children}{t && <div className={`toast ${t.bad ? 'bad' : ''}`} role="status">{t.msg}</div>}</ToastCtx.Provider>;
}

export const Card = ({ title, actions, flush, children, className = '' }) => (
  <section className={`card ${flush ? 'flush' : ''} ${className}`}>
    {(title || actions) && <div className="head"><h2>{title}</h2><div className="row gap-s wrap">{actions}</div></div>}
    {children}
  </section>
);
export const Kpi = ({ label, value, sub, tone }) => <div className={`card kpi ${tone || ''}`}><div className="l">{label}</div><div className="v">{value}</div>{sub && <div className="s">{sub}</div>}</div>;
export const Empty = ({ children = 'Nothing here yet.' }) => <div className="empty">{children}</div>;
export const Err = ({ error, retry }) => error ? <div className="alert bad"><b>Something went wrong</b>{error}{retry && <> <button className="btn sm ghost" onClick={retry}>Retry</button></>}</div> : null;
export const Loading = () => <div className="empty">Loading...</div>;
export const Field = ({ label, hint, children }) => <div><label className="f">{label}</label>{children}{hint && <div className="f-hint">{hint}</div>}</div>;
export const Bar = ({ value, max, tone }) => <div className={`bar ${tone || ''}`}><i style={{ width: pct(value, max) + '%' }} /></div>;

// Vertical fuel gauge — tank level read like a pump dial, with tick marks.
export function Gauge({ label, value, max, unit = 'L' }) {
  const p = pct(value, max);
  const low = max > 0 && value / max < 0.15;
  return (
    <div className="gauge">
      <div className="tube" role="img" aria-label={`${label}: ${num(value)} of ${num(max)} ${unit}, ${Math.round(p)}% full`}>
        <div className={`fill ${low ? 'low' : ''}`} style={{ height: p + '%' }} />
        <div className="ticks" />
      </div>
      <div className="meta">
        <b>{label}</b>
        <span className="pct" style={{ color: low ? 'var(--red)' : 'var(--ink)' }}>{Math.round(p)}%</span>
        <span className="muted" style={{ fontSize: 12 }}>{num(value)} / {num(max)} {unit}</span>
      </div>
    </div>
  );
}

export function Modal({ title, onClose, children, wide }) {
  useEffect(() => { const k = (e) => e.key === 'Escape' && onClose(); window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k); }, [onClose]);
  return (
    <div className="modal-bg" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal ${wide ? 'wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <div className="row between mb"><h2>{title}</h2><button className="btn ghost sm" onClick={onClose} aria-label="Close">Close</button></div>
        {children}
      </div>
    </div>
  );
}

export function Tabs({ tabs, value, onChange }) {
  return <div className="tabs" role="tablist">{tabs.map(([k, l]) => <button key={k} role="tab" aria-selected={value === k} className={value === k ? 'on' : ''} onClick={() => onChange(k)}>{l}</button>)}</div>;
}

// Styled confirmation dialog (replaces native confirm/prompt). ask() resolves to true/false, or the
// entered string when an input is requested (null if cancelled). Render the returned modal once per component.
export function useConfirm() {
  const [req, setReq] = useState(null);
  const ask = useCallback((opts) => new Promise((resolve) => setReq({ ...opts, resolve })), []);
  const done = (val) => { req?.resolve(val); setReq(null); };
  const modal = req ? <ConfirmDialog req={req} done={done} /> : null;
  return [ask, modal];
}
function ConfirmDialog({ req, done }) {
  const [val, setVal] = useState('');
  const cancel = () => done(req.input ? null : false);
  const ok = () => done(req.input ? val.trim() : true);
  return (
    <Modal title={req.title || 'Are you sure?'} onClose={cancel}>
      {req.body && <p className="muted" style={{ marginTop: 0 }}>{req.body}</p>}
      {req.input && <Field label={req.input.label}><input value={val} onChange={(e) => setVal(e.target.value)} placeholder={req.input.placeholder || ''} maxLength={300} autoFocus onKeyDown={(e) => e.key === 'Enter' && val.trim() && ok()} /></Field>}
      <div className="row between mt">
        <button className="btn ghost" onClick={cancel}>Keep</button>
        <button className={`btn ${req.danger ? 'danger' : ''}`} disabled={!!req.input && !val.trim()} onClick={ok}>{req.confirmLabel || 'Confirm'}</button>
      </div>
    </Modal>
  );
}

// Small helper so every form action shows busy state and surfaces server errors.
export function useAction() {
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const run = async (fn, okMsg) => {
    setBusy(true);
    try { const r = await fn(); if (okMsg) toast(okMsg); return r; } catch (e) { toast(e.message, true); return undefined; } finally { setBusy(false); }
  };
  return [busy, run];
}

export function downloadBlob(path, filename) {
  return fetch('/api' + path, { credentials: 'same-origin', headers: { 'x-requested-with': 'moil' } }).then(async (r) => {
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Download failed');
    const b = await r.blob(); const a = document.createElement('a'); a.href = URL.createObjectURL(b); a.download = filename; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  });
}

export function Table({ cols, rows, onRow, empty }) {
  if (!rows?.length) return <Empty>{empty}</Empty>;
  return (
    <div className="tablewrap"><table>
      <thead><tr>{cols.map((c) => <th key={c.h} className={c.num ? 'num' : ''}>{c.h}</th>)}</tr></thead>
      <tbody>{rows.map((r, i) => <tr key={r.id || r.key || i} className={onRow ? 'click' : ''} onClick={onRow ? () => onRow(r) : undefined}>{cols.map((c) => <td key={c.h} className={c.num ? 'num' : ''}>{c.f(r)}</td>)}</tr>)}</tbody>
    </table></div>
  );
}

// Minimal hash router
export function useHash() {
  const [h, setH] = useState(() => location.hash.slice(1) || '/');
  useEffect(() => { const f = () => setH(location.hash.slice(1) || '/'); window.addEventListener('hashchange', f); return () => window.removeEventListener('hashchange', f); }, []);
  return h;
}
export const go = (p) => { location.hash = p; };

export const Logo = ({ size = 34 }) => (
  <span className="logo" style={{ width: size, height: size }}>
    <svg viewBox="0 0 32 32" width={size * 0.62} height={size * 0.62}><path d="M16 4c1 5.5 8 8.5 8 15a8 8 0 0 1-16 0c0-3.5 2.2-5.6 3.4-8 1.1 2.2 2.2 3.3 3.6 3.3-1.2-3.6-1.2-6.8 1-10.3z" fill="#fff" /></svg>
  </span>
);
