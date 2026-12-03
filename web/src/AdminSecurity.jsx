import React, { useState } from 'react';
import { api, post, put } from './api.js';
import { Card, Chip, Err, Field, Kpi, Loading, Modal, Table, Tabs, dt, downloadBlob, num, useAction, useConfirm, useLoad, useToast } from './ui.jsx';

const bytes = (b) => (b > 1e6 ? (b / 1e6).toFixed(1) + ' MB' : Math.round((b || 0) / 1e3) + ' KB');

export default function Security() {
  const [tab, setTab] = useState('backup');
  return <>
    <Tabs value={tab} onChange={setTab} tabs={[['backup', 'Backup & Restore'], ['access', 'Access & Authentication'], ['sessions', 'Sessions & Alerts']]} />
    {tab === 'backup' && <Backup />}{tab === 'access' && <Access />}{tab === 'sessions' && <SessionsAlerts />}
  </>;
}

function Backup() {
  const { data: b, error, reload } = useLoad(() => api('/admin/backup/status'));
  const [busy, run] = useAction(); const toast = useToast();
  const [restore, setRestore] = useState(null); const [result, setResult] = useState(null);
  if (error) return <Err error={error} retry={reload} />; if (!b) return <Loading />;
  const tone = b.health === 'healthy' ? 'ok' : b.health === 'attention' ? 'warn' : 'bad';
  return (
    <>
      <div className={`alert ${tone}`}><b>Backup health: {b.health}</b>{b.issues?.length ? b.issues.map((i) => <div key={i}>{i}</div>) : 'All checks pass: journal is current, a recent snapshot exists and the monthly restore test is on schedule.'}</div>
      <div className="grid g4 mb">
        <Kpi label="Journal lag" value={`${b.lagSeconds}s`} sub={`${b.pendingEntries} entries shipped, continuous`} tone={b.lagSeconds > 60 ? 'bad' : 'ok'} />
        <Kpi label="Restore points" value={b.restorePointCount} sub={`Retention ${b.retentionDays} days`} />
        <Kpi label="Restorable window" value={b.restorableFrom ? 'Point in time' : 'None'} sub={b.restorableFrom ? `${dt(b.restorableFrom)} to now` : ''} />
        <Kpi label="Last restore test" value={b.lastRestoreTest ? (b.lastRestoreTest.ok ? 'Passed' : 'FAILED') : 'Never run'} sub={`Next due ${dt(b.nextRestoreTestDue)}`} tone={b.lastRestoreTest ? (b.lastRestoreTest.ok ? 'ok' : 'bad') : 'warn'} />
      </div>
      <div className="grid g2">
        <Card title="How backup works">
          <dl className="kv"><dt>Mode</dt><dd>{b.mode}</dd><dt>Encryption</dt><dd>{b.encryption}</dd><dt>Store</dt><dd className="mono" style={{ wordBreak: 'break-all' }}>{b.store}</dd><dt>Kept separate</dt><dd>{b.storeKind === 'local' ? 'Separate directory (point BACKUP_DIR at a different volume or use the S3 store in production)' : 'Separate bucket'}</dd></dl>
        </Card>
        <Card title="Actions">
          <div className="row wrap">
            <button className="btn" disabled={busy} onClick={() => run(async () => { await post('/admin/backup/snapshot'); reload(); }, 'Snapshot created and encrypted')}>Back up now</button>
            <button className="btn ghost" disabled={busy} onClick={() => run(async () => { const r = await post('/admin/backup/restore-test'); toast(r.ok ? `Restore test passed in ${r.ms} ms (integrity ${r.integrity}, audit chain ${r.auditChainOk ? 'ok' : 'BROKEN'})` : 'Restore test FAILED. See alerts.', !r.ok); reload(); })}>Run restore test</button>
            <button className="btn ghost" onClick={() => setRestore({ target: '' })}>Restore to a point in time</button>
            <button className="btn navy" onClick={() => downloadBlob('/admin/export/full.zip', 'moil-full-export.zip').catch((e) => toast(e.message, true))}>Export full CSV backup</button>
          </div>
          <p className="muted mt-s" style={{ fontSize: 12 }}>Restores go to a staging copy first. Production is never overwritten from the browser. The CSV export excludes password hashes, 2FA secrets and OTP hashes.</p>
        </Card>
      </div>
      <Card title="Restore points (encrypted snapshots)" className="mt" flush><Table cols={[{ h: 'Snapshot', f: (p) => <span className="mono">{p.name}</span> }, { h: 'Taken', f: (p) => dt(p.ts) }, { h: 'Size', num: 1, f: (p) => bytes(p.bytes) }]} rows={[...b.restorePoints].reverse().slice(0, 30).map((p) => ({ ...p, id: p.name }))} empty="No snapshots yet." /></Card>
      <Card title="Recent backup activity" className="mt" flush><Table cols={[{ h: 'Time', f: (r) => dt(r.ts) }, { h: 'Kind', f: (r) => r.kind }, { h: 'Result', f: (r) => <Chip tone={r.status === 'ok' ? 'ok' : 'bad'}>{r.status}</Chip> }, { h: 'Size', num: 1, f: (r) => r.bytes ? bytes(r.bytes) : '' }]} rows={b.recentRuns.map((r, i) => ({ ...r, id: i }))} empty="No activity." /></Card>
      {restore && <Modal title="Restore to a point in time" onClose={() => { setRestore(null); setResult(null); }}>
        {result ? <div className="alert ok"><b>Restored into a staging copy: {result.stagingFile}</b>{result.note}<pre className="json">{JSON.stringify({ snapshot: result.snapshot, journalEntriesApplied: result.journalEntriesApplied, restoredUpTo: result.restoredUpTo }, null, 1)}</pre></div> : (
          <form className="grid" onSubmit={(e) => { e.preventDefault(); run(async () => setResult(await post('/admin/backup/restore', restore.target ? { target: new Date(restore.target).toISOString() } : {}))); }}>
            <Field label="Restore to (your local time)" hint={b.restorableFrom ? `Available from ${dt(b.restorableFrom)}. Leave empty for the latest point.` : ''}><input type="datetime-local" value={restore.target} onChange={(e) => setRestore({ target: e.target.value })} /></Field>
            <button className="btn" disabled={busy}>Create staging restore</button>
          </form>)}
      </Modal>}
    </>
  );
}

const Toggle = ({ label, hint, value, onChange }) => <label className="row between" style={{ padding: '10px 0', borderBottom: '1px dashed var(--line)' }}><span><b>{label}</b>{hint && <div className="muted" style={{ fontSize: 12 }}>{hint}</div>}</span><input type="checkbox" checked={!!value} onChange={(e) => onChange(e.target.checked)} style={{ width: 20, height: 20 }} /></label>;

function Access() {
  const { data: s, error, reload } = useLoad(() => api('/admin/settings'));
  const { data: o } = useLoad(() => api('/admin/security/overview'));
  const [d, setD] = useState({}); const [busy, run] = useAction();
  if (error) return <Err error={error} retry={reload} />; if (!s) return <Loading />;
  const v = (k) => (k in d ? d[k] : s[k]); const set = (k) => (x) => setD({ ...d, [k]: x }); const inp = (k) => (e) => set(k)(e.target.value);
  const dirty = Object.keys(d).length > 0;
  const save = () => run(async () => { await put('/admin/settings', d); setD({}); reload(); }, 'Security settings saved');
  return (
    <>
      {o && <div className="grid g4 mb">
        <Kpi label="Admin 2FA" value={`${o.mfaByRole.admin?.mfa || 0}/${o.mfaByRole.admin?.total || 0}`} sub="Mandatory" tone="ok" /><Kpi label="Failed logins (24h)" value={o.failedLogins24h} tone={o.failedLogins24h > 10 ? 'warn' : ''} /><Kpi label="Lockouts (24h)" value={o.lockouts24h} /><Kpi label="Audit chain" value={o.auditChain.ok ? 'Intact' : 'BROKEN'} sub={`${o.auditChain.checked} entries`} tone={o.auditChain.ok ? 'ok' : 'bad'} />
      </div>}
      <div className="grid g2">
        <Card title="Authentication">
          <Toggle label="Admin two-factor" hint="Always required. Cannot be turned off." value onChange={() => {}} />
          <Toggle label="Require 2FA for station users" value={v('require_2fa_station')} onChange={set('require_2fa_station')} />
          <Toggle label="Require 2FA for customer users" value={v('require_2fa_customer')} onChange={set('require_2fa_customer')} />
          <Toggle label="Login alerts" hint="Raise an alert on new-IP and lockout events" value={v('login_alerts')} onChange={set('login_alerts')} />
          <div className="grid g2 mt"><Field label="Session timeout (minutes idle)" hint="5 to 120. One active session per user."><input type="number" min="5" max="120" value={v('session_timeout_min')} onChange={inp('session_timeout_min')} /></Field>
            <Field label="Minimum password length" hint="Never below 10."><input type="number" min="10" max="64" value={v('password_min_length')} onChange={inp('password_min_length')} /></Field>
            <Field label="Admin password expiry (days)"><input type="number" min="1" max="365" value={v('password_expiry_days_admin')} onChange={inp('password_expiry_days_admin')} /></Field>
            <Field label="Lock after failed logins"><input type="number" min="3" max="10" value={v('lockout_threshold')} onChange={inp('lockout_threshold')} /></Field>
            <Field label="Lockout minutes"><input type="number" min="1" value={v('lockout_minutes')} onChange={inp('lockout_minutes')} /></Field></div>
        </Card>
        <div className="grid">
          <Card title="Admin IP allowlist"><Field label="Allowed IP addresses (comma separated, empty = off)" hint="You cannot save a list that excludes your current IP."><textarea rows="3" value={v('admin_ip_allowlist')} onChange={inp('admin_ip_allowlist')} className="mono" /></Field></Card>
          <Card title="Orders, OTP and pricing">
            <Toggle label="Admin must approve each order" hint="When on, stations cannot release fuel until Admin approves." value={v('require_order_approval')} onChange={set('require_order_approval')} />
            <Toggle label="Rates are VAT-inclusive" hint="Off means VAT is added on top of the rate. Applies to new orders only." value={v('vat_inclusive')} onChange={set('vat_inclusive')} />
            <div className="grid g3 mt"><Field label="VAT rate"><input type="number" step="0.01" min="0" max="0.5" value={v('vat_rate')} onChange={inp('vat_rate')} /></Field><Field label="Wrong OTP attempts"><input type="number" min="3" max="10" value={v('otp_max_attempts')} onChange={inp('otp_max_attempts')} /></Field><Field label="OTP lock (min)"><input type="number" min="1" value={v('otp_lock_minutes')} onChange={inp('otp_lock_minutes')} /></Field></div>
            <Field label="Backup retention (days)" hint="Never below 30."><input type="number" min="30" value={v('backup_retention_days')} onChange={inp('backup_retention_days')} style={{ maxWidth: 160 }} /></Field>
          </Card>
        </div>
      </div>
      <div className="row mt"><button className="btn" disabled={!dirty || busy} onClick={save}>Save changes</button>{dirty && <button className="btn ghost" onClick={() => setD({})}>Discard</button>}</div>
      {o && <Card title="Data protection posture" className="mt"><dl className="kv"><dt>Transport</dt><dd>{o.tls.note}</dd><dt>Secure cookies</dt><dd>{o.tls.cookieSecure ? 'On' : 'Off (enabled automatically in production)'}</dd><dt>Passwords</dt><dd>scrypt, salted. Never stored in plain text.</dd><dt>OTPs</dt><dd>Keyed one-way hash, bound to the order, single use, expire after the collection day.</dd><dt>Backups</dt><dd>AES-256-GCM, separate key and separate store.</dd><dt>2FA by role</dt><dd>{Object.entries(o.mfaByRole).map(([r, x]) => `${r}: ${x.mfa}/${x.total}`).join(' | ')}</dd></dl></Card>}
    </>
  );
}

function SessionsAlerts() {
  const o = useLoad(() => api('/admin/security/overview'));
  const al = useLoad(() => api('/admin/alerts'));
  const [busy, run] = useAction();
  const [ask, confirmModal] = useConfirm();
  if (o.error) return <Err error={o.error} retry={o.reload} />; if (!o.data) return <Loading />;
  const revoke = async (s) => { const ok = await ask({ title: 'Revoke session', body: `Sign out ${s.email} from this device?`, confirmLabel: 'Revoke', danger: true }); if (ok) run(async () => { await post(`/admin/sessions/${s.userId}/revoke`); o.reload(); }, 'Session revoked'); };
  return (
    <>
      <Card title="Active sessions" flush><Table cols={[{ h: 'User', f: (s) => s.email }, { h: 'Role', f: (s) => s.role }, { h: 'IP', f: (s) => s.ip }, { h: 'Signed in', f: (s) => dt(s.createdAt) }, { h: 'Last seen', f: (s) => dt(s.lastSeenAt) }, { h: '', f: (s) => <button className="btn sm danger" disabled={busy} onClick={() => revoke(s)}>Revoke</button> }]} rows={o.data.activeSessions.map((s) => ({ ...s, id: s.userId }))} /></Card>
      <Card title="Alerts" className="mt" flush>{al.data && <Table cols={[{ h: 'Time', f: (a) => dt(a.ts) }, { h: 'Level', f: (a) => <Chip tone={a.level === 'critical' ? 'bad' : a.level === 'warning' ? 'warn' : 'info'}>{a.level}</Chip> }, { h: 'Type', f: (a) => a.kind }, { h: 'Message', f: (a) => a.message }, { h: '', f: (a) => a.acknowledged ? <span className="muted">Acknowledged</span> : <button className="btn sm ghost" onClick={() => run(async () => { await post(`/admin/alerts/${a.id}/ack`); al.reload(); })}>Acknowledge</button> }]} rows={al.data} empty="No alerts. Good." />}</Card>
      {confirmModal}
    </>
  );
}
