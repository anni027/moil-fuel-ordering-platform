import React, { useEffect, useState } from 'react';
import { api, post } from './api.js';
import { Field, Logo, useAction } from './ui.jsx';

const DEMO = [
  ['Super Admin (2FA enrols on first login)', 'admin@moilzambia.com', 'Kasupe#Ops!2026'],
  ['Admin (operations)', 'ops.admin@moilzambia.com', 'Kasupe#Ops!2026'],
  ['Customer: Kabwe Fuels (Primary)', 'mwansa.kabaso@kabwefuels.co.zm', 'Lusaka#Fuel!2026'],
  ['Station: Lusaka Depot manager', 'grace.banda@moilzambia.com', 'Depot#Fuel!2026'],
];

function Box({ children, note }) {
  return (
    <div className="auth">
      <div className="scene" aria-hidden="true"><div className="glow" /></div>
      <div className="box">
        <div className="brand"><Logo /><div><b>MOIL ENERGIES</b><small>Zambia | B2B Fuel Command</small></div></div>
        {note && <div className="alert info">{note}</div>}
        {children}
      </div>
    </div>
  );
}

export default function Auth({ step, user, onDone, notice }) {
  if (step === 'mfa') return <MfaCode onDone={onDone} />;
  if (step === 'mfa_setup') return <MfaSetup onDone={onDone} />;
  if (step === 'password_change') return <ChangePw user={user} onDone={onDone} />;
  return <Login onDone={onDone} notice={notice} />;
}

function Login({ onDone, notice }) {
  const [email, setEmail] = useState(''); const [password, setPassword] = useState('');
  const [busy, run] = useAction(); const [err, setErr] = useState('');
  const [meta, setMeta] = useState({ demo: false });
  useEffect(() => { api('/meta').then(setMeta).catch(() => {}); }, []);
  const [cap, setCap] = useState(null); const [answer, setAnswer] = useState(''); const [tsToken, setTsToken] = useState('');
  const loadCap = () => { setAnswer(''); setTsToken(''); api('/auth/captcha').then(setCap).catch(() => setCap({ mode: 'builtin', image: '', token: '' })); };
  useEffect(loadCap, []);
  useEffect(() => { // Cloudflare Turnstile widget, only when the server is configured for it
    if (cap?.mode !== 'turnstile') return undefined;
    const mount = () => window.turnstile?.render('#ts-box', { sitekey: cap.siteKey, callback: setTsToken, 'expired-callback': () => setTsToken('') });
    if (window.turnstile) { mount(); return undefined; }
    const sc = document.createElement('script'); sc.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'; sc.async = true; sc.onload = mount; document.head.appendChild(sc);
    return undefined;
  }, [cap]);
  const submit = async (e) => {
    e?.preventDefault(); setErr('');
    try {
      const body = { email, password };
      if (cap?.mode === 'builtin') { body.captchaToken = cap.token; body.captchaAnswer = answer; }
      if (cap?.mode === 'turnstile') body.captchaToken = tsToken;
      onDone(await post('/auth/login', body));
    } catch (x) { setErr(x.message); if (cap?.mode === 'builtin') loadCap(); else window.turnstile?.reset(); setTsToken(''); }
  };
  return (
    <Box note={notice}>
      <h1>Sign in</h1><p className="muted">Accounts are created by MOIL Admin. There is no self-registration.</p>
      {err && <div className="alert bad" role="alert">{err}</div>}
      <form onSubmit={submit} className="grid">
        <Field label="Email or phone number"><input type="text" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@company.co.zm or +260 97…" required autoFocus /></Field>
        <Field label="Password"><input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required /></Field>
        {cap?.mode === 'builtin' && (
          <div>
            <label className="f">Human check: type the letters you see</label>
            <div className="row gap-s" style={{ alignItems: 'center' }}>
              {cap.image ? (
                <img src={cap.image} alt="Verification letters" width="190" height="64" style={{ borderRadius: 8, border: '1px solid var(--line)' }}
                  onError={(e) => { e.currentTarget.style.display = 'none'; }} />
              ) : <div className="muted">Loading captcha…</div>}
              <button type="button" className="btn ghost sm" onClick={loadCap} aria-label="Get a new picture">New picture</button>
            </div>
            <input value={answer} onChange={(e) => setAnswer(e.target.value.toUpperCase())} className="mono" style={{ marginTop: 8, letterSpacing: 4, textTransform: 'uppercase' }} maxLength={5} autoComplete="off" autoCapitalize="characters" spellCheck="false" required />
          </div>
        )}
        {cap?.mode === 'turnstile' && <div id="ts-box" />}
        <button className="btn" disabled={busy || (cap?.mode === 'turnstile' && !tsToken)}>Sign in</button>
      </form>
      {meta.demo && (
        <div className="demo"><b>Demo accounts (demo data is on)</b>
          {DEMO.map(([l, e, p]) => <button key={e} type="button" onClick={() => { setEmail(e); setPassword(p); }}><b>{l}</b><br /><span className="mono">{e}</span></button>)}
        </div>
      )}
    </Box>
  );
}

function MfaCode({ onDone }) {
  const [code, setCode] = useState(''); const [err, setErr] = useState('');
  const submit = async (e) => { e.preventDefault(); setErr(''); try { onDone(await post('/auth/mfa/verify', { code })); } catch (x) { setErr(x.message); setCode(''); } };
  return (
    <Box>
      <h1>Two-factor code</h1><p className="muted">Open your authenticator app and enter the 6-digit code.</p>
      {err && <div className="alert bad" role="alert">{err}</div>}
      <form onSubmit={submit} className="grid">
        <input inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} className="mono center" style={{ fontSize: 26, letterSpacing: '0.3em' }} autoFocus required />
        <button className="btn">Verify</button>
      </form>
    </Box>
  );
}

function MfaSetup({ onDone }) {
  const [s, setS] = useState(null); const [code, setCode] = useState(''); const [err, setErr] = useState('');
  useEffect(() => { post('/auth/mfa/setup').then(setS).catch((x) => setErr(x.message)); }, []);
  const submit = async (e) => { e.preventDefault(); setErr(''); try { onDone(await post('/auth/mfa/enable', { code })); } catch (x) { setErr(x.message); setCode(''); } };
  return (
    <Box>
      <h1>Set up two-factor</h1>
      <p className="muted">Two-factor is mandatory for this account. Scan the QR code with Google Authenticator, Microsoft Authenticator or Authy, then enter the code it shows.</p>
      {err && <div className="alert bad" role="alert">{err}</div>}
      {s && <div className="center mb"><img src={s.qr} alt="2FA QR code" width="200" height="200" /><div className="muted" style={{ fontSize: 12 }}>Can't scan? Enter this key manually:</div><div className="mono" style={{ wordBreak: 'break-all' }}>{s.secret}</div></div>}
      <form onSubmit={submit} className="grid">
        <input inputMode="numeric" pattern="\d{6}" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} className="mono center" style={{ fontSize: 26, letterSpacing: '0.3em' }} required />
        <button className="btn" disabled={!s}>Turn on two-factor</button>
      </form>
    </Box>
  );
}

function ChangePw({ user, onDone }) {
  const [cur, setCur] = useState(''); const [nx, setNx] = useState(''); const [nx2, setNx2] = useState(''); const [err, setErr] = useState('');
  const [busy, run] = useAction();
  const submit = async (e) => {
    e.preventDefault(); setErr('');
    if (nx !== nx2) return setErr('The new passwords do not match');
    try { onDone(await post('/auth/password', { current: cur, next: nx })); } catch (x) { setErr(x.message); }
  };
  return (
    <Box note="You must set a new password before continuing.">
      <h1>Change password</h1>
      <p className="muted">Minimum {user?.passwordPolicy?.minLength || 10} characters with upper and lower case, a number and a symbol.</p>
      {err && <div className="alert bad" role="alert">{err}</div>}
      <form onSubmit={submit} className="grid">
        <Field label="Current (temporary) password"><input type="password" autoComplete="current-password" value={cur} onChange={(e) => setCur(e.target.value)} required /></Field>
        <Field label="New password"><input type="password" autoComplete="new-password" value={nx} onChange={(e) => setNx(e.target.value)} required /></Field>
        <Field label="Repeat new password"><input type="password" autoComplete="new-password" value={nx2} onChange={(e) => setNx2(e.target.value)} required /></Field>
        <button className="btn" disabled={busy}>Save password</button>
      </form>
    </Box>
  );
}
