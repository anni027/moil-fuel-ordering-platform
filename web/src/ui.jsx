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
  const q = useSearch();
  const shown = q ? (rows || []).filter((r) => matches(r, q)) : (rows || []);
  if (!shown.length) return <Empty>{q ? `Nothing matches “${q}”.` : empty}</Empty>;
  return (
    <div className="tablewrap"><table>
      <thead><tr>{cols.map((c) => <th key={c.h} className={c.num ? 'num' : ''}>{c.h}</th>)}</tr></thead>
      <tbody>{shown.map((r, i) => <tr key={r.id || r.key || i} className={onRow ? 'click' : ''} onClick={onRow ? () => onRow(r) : undefined}>{cols.map((c) => <td key={c.h} className={c.num ? 'num' : ''}>{c.f(r)}</td>)}</tr>)}</tbody>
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

/* ============================ icons ============================
   One authored set: 24px grid, 1.7 stroke, round caps. Color is
   inherited so a nav item, chip, or button can tint it. */
const paths = {
  grid: <><rect x="3" y="3" width="7.5" height="7.5" rx="1.6" /><rect x="13.5" y="3" width="7.5" height="7.5" rx="1.6" /><rect x="3" y="13.5" width="7.5" height="7.5" rx="1.6" /><rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.6" /></>,
  box: <><path d="M3.5 7.5 12 3l8.5 4.5v9L12 21l-8.5-4.5z" /><path d="M3.5 7.5 12 12l8.5-4.5" /><path d="M12 12v9" /></>,
  users: <><circle cx="9" cy="8" r="3.2" /><path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6" /><path d="M16 5.2A3.2 3.2 0 0 1 16 11" /><path d="M17.5 14.3A6 6 0 0 1 21 20" /></>,
  tank: <><rect x="4" y="6" width="16" height="13" rx="2.5" /><path d="M4 11h16" /><path d="M12 6V3.5" /><path d="M8 3.5h8" /></>,
  drops: <><path d="M12 3.5c3 3.4 6 6.4 6 10a6 6 0 0 1-12 0c0-3.6 3-6.6 6-10z" /></>,
  bars: <><path d="M4 20V10" /><path d="M10 20V4" /><path d="M16 20v-7" /><path d="M22 20v-4" /></>,
  chart: <><path d="M4 4v16h16" /><path d="M7 15l4-4 3 3 5-6" /></>,
  book: <><path d="M5 4.5A2.5 2.5 0 0 1 7.5 2H20v17H7.5A2.5 2.5 0 0 0 5 21.5z" /><path d="M5 19.5A2.5 2.5 0 0 1 7.5 17H20" /></>,
  bell: <><path d="M18 8a6 6 0 0 0-12 0c0 6-2.5 7.5-2.5 7.5h17S18 14 18 8z" /><path d="M10.2 19a2 2 0 0 0 3.6 0" /></>,
  shield: <><path d="M12 3 5 5.5v5.5c0 4.3 3 8 7 9.5 4-1.5 7-5.2 7-9.5V5.5z" /><path d="M9.2 12l2 2 3.6-4" /></>,
  list: <><path d="M8 6h12" /><path d="M8 12h12" /><path d="M8 18h12" /><path d="M4 6h.01" /><path d="M4 12h.01" /><path d="M4 18h.01" /></>,
  search: <><circle cx="11" cy="11" r="6.5" /><path d="m20 20-3.6-3.6" /></>,
  plus: <><path d="M12 5v14" /><path d="M5 12h14" /></>,
  truck: <><path d="M3 6.5h10v9H3z" /><path d="M13 9.5h4l3 3v3h-7z" /><circle cx="7" cy="17.5" r="1.7" /><circle cx="17" cy="17.5" r="1.7" /></>,
  wallet: <><rect x="3" y="6" width="18" height="13" rx="2.5" /><path d="M3 10h18" /><circle cx="16.5" cy="14.5" r="1.1" /></>,
  gauge: <><path d="M4 19a9 9 0 1 1 16 0" /><path d="M12 19l4.5-6" /><circle cx="12" cy="19" r="1.4" /></>,
  pin: <><path d="M12 21s6.5-6 6.5-11a6.5 6.5 0 1 0-13 0C5.5 15 12 21 12 21z" /><circle cx="12" cy="10" r="2.3" /></>,
  clock: <><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" /></>,
  check: <><path d="M4.5 12.5 10 18 20 6.5" /></>,
  download: <><path d="M12 3.5v11" /><path d="m7.5 10 4.5 4.5L16.5 10" /><path d="M4.5 20h15" /></>,
  refresh: <><path d="M20 11a8 8 0 1 0-2.6 6.1" /><path d="M20 4.5V11h-6.5" /></>,
  gear: <><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" /></>,
  logout: <><path d="M14 3.5h4.5A1.5 1.5 0 0 1 20 5v14a1.5 1.5 0 0 1-1.5 1.5H14" /><path d="M10 8l-4 4 4 4" /><path d="M6 12h10" /></>,
};
export const Icon = ({ name, size = 17, stroke = 1.7, className = '' }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={stroke}
    strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
    {paths[name] || paths.grid}
  </svg>
);

/* ============================ search ============================
   The top-bar search writes a query here; any Table reads it and
   filters its own rows, so the control is real on every list. */
export const SearchCtx = React.createContext('');
export const useSearch = () => React.useContext(SearchCtx);
export const matches = (row, q) => !q || JSON.stringify(row).toLowerCase().includes(q.trim().toLowerCase());

/* ============================ dashboard primitives ============================ */
export const Delta = ({ value, suffix = '%', solid }) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return <span className="delta flat">-</span>;
  const dir = n === 0 ? 'flat' : n > 0 ? 'up' : 'down';
  const shown = Math.abs(n) < 10 ? n.toFixed(1) : n.toFixed(0);
  return <span className={`delta ${dir} ${solid ? 'solid' : ''}`}>{dir === 'up' ? '▲' : dir === 'down' ? '▼' : ''} {n > 0 ? '+' : ''}{shown}{suffix}</span>;
};

export const KpiCell = ({ label, value, sub, delta, deltaSuffix, icon }) => (
  <div className="kpi-cell">
    <div className="l">{icon && <Icon name={icon} size={14} />}{label}</div>
    <div className="v">{value}{sub && <small>{sub}</small>}</div>
    {delta !== undefined && <div style={{ marginTop: 4 }}><Delta value={delta} suffix={deltaSuffix} /></div>}
  </div>
);
export const KpiStrip = ({ children }) => <div className="kpi-strip mb">{children}</div>;

export function Rail({ children }) { return <div className="rail">{children}</div>; }
export function RailCard({ title, action, children, rows }) {
  return (
    <section className="rail-card">
      <div className="rc-head"><b>{title}</b>{action}</div>
      <div className="rc-body">{rows ? <div className="rail-rows">{rows.map(([k, v, tone]) => <div key={k} className="rail-row"><span className="k">{k}</span><span className="val" style={tone ? { color: `var(--${tone})` } : undefined}>{v}</span></div>)}</div> : children}</div>
    </section>
  );
}

export function Spark({ data, tone = '' }) {
  const max = Math.max(1, ...data);
  return <div className={`spark ${tone}`} role="img" aria-label="Trend bars">{data.map((v, i) => <i key={i} style={{ height: Math.max(6, (v / max) * 100) + '%' }} />)}</div>;
}

/* Two-series trend chart: flame area line + dashed blue comparison.
   Draws from real monthly data; no sparkline costume. */
export function Trend({ data, a = 'a', b = 'b', la = 'Series A', lb = 'Series B', formatAxis = (v) => num(v, 0) }) {
  if (!data?.length) return <Empty>No trend data yet.</Empty>;
  const W = 760, H = 220, pad = { t: 10, r: 8, b: 22, l: 42 };
  const max = Math.max(1, ...data.map((d) => Math.max(d[a], d[b])));
  const plotW = W - pad.l - pad.r, plotH = H - pad.t - pad.b;
  const x = (i) => pad.l + (data.length === 1 ? plotW / 2 : (i / (data.length - 1)) * plotW);
  const y = (v) => pad.t + plotH - (v / max) * plotH;
  const line = (key) => data.map((d, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)} ${y(d[key]).toFixed(1)}`).join(' ');
  const area = `${line(a)} L${x(data.length - 1).toFixed(1)} ${y(0)} L${x(0).toFixed(1)} ${y(0)} Z`;
  return (
    <svg className="trend" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={`${la} versus ${lb}`}>
      <defs><linearGradient id="gradA" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#ff5a1f" stopOpacity=".28" /><stop offset="1" stopColor="#ff5a1f" stopOpacity="0" /></linearGradient></defs>
      {[0, 0.25, 0.5, 0.75, 1].map((g) => <line key={g} className="gridline" x1={pad.l} x2={W - pad.r} y1={pad.t + g * plotH} y2={pad.t + g * plotH} />)}
      {[1, 0.75, 0.5, 0.25, 0].map((g) => <text key={g} className="axis" x={pad.l - 8} y={pad.t + (1 - g) * plotH + 3} textAnchor="end">{formatAxis(max * g)}</text>)}
      {data.map((d, i) => (i % Math.ceil(data.length / 8) === 0 || i === data.length - 1) && <text key={i} className="axis" x={x(i)} y={H - 5} textAnchor="middle">{d.label}</text>)}
      <path className="area-a" d={area} />
      <path className="series-b" d={line(b)} />
      <path className="series-a" d={line(a)} />
    </svg>
  );
}
