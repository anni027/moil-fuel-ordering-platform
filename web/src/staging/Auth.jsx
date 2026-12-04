import React, { useState } from 'react';
import { post } from './api.js';
import { Brand, CodeField, LabeledField, Message, QrCanvas, useSubmission } from './controls.jsx';

export function AuthFrame({ title, children }) {
  return (
    <main className="auth staging">
      <div className="box">
        <Brand />
        <h1>{title}</h1>
        {children}
      </div>
    </main>
  );
}

export function Login({ onStep, onInvite, onReset, notice }) {
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, run] = useSubmission();

  const submit = (e) => {
    e.preventDefault();
    void run(async () => {
      setError('');
      try {
        const { data } = await post('/auth/login', { identifier: identifier.trim(), password });
        if (!['mfa_verify', 'done'].includes(data.step)) throw new Error('Sign-in status is unavailable. Try again.');
        onStep(data.step);
      } catch (e) {
        setError(e.message);
      } finally {
        setPassword('');
      }
    });
  };

  return (
    <AuthFrame title="Sign in">
      <p className="muted">Use your MOIL account email or phone number.</p>
      <Message tone="info">{notice}</Message>
      <Message>{error}</Message>
      <form className="grid" method="post" onSubmit={submit}>
        <LabeledField label="Email or phone number">
          <input type="text" autoComplete="username" autoCapitalize="none" spellCheck={false}
            value={identifier} onChange={(e) => setIdentifier(e.target.value)} maxLength={254}
            disabled={busy} required />
        </LabeledField>
        <LabeledField label="Password">
          <input type="password" autoComplete="current-password" value={password}
            onChange={(e) => setPassword(e.target.value)} maxLength={256} disabled={busy} required />
        </LabeledField>
        <button className="btn" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
      </form>
      <div className="row wrap gap-s mt">
        <button type="button" className="btn ghost" onClick={onInvite} disabled={busy}>Accept an invitation</button>
        <button type="button" className="btn ghost" onClick={onReset} disabled={busy}>Reset password</button>
      </div>
    </AuthFrame>
  );
}

export function ResetPassword({ onCancel, onDone }) {
  const [error, setError] = useState('');
  const [busy, run] = useSubmission();
  return <AuthFrame title="Reset your password">
    <p className="muted">Ask your administrator for a private reset token. If you use an authenticator, you’ll need a fresh code from it too.</p>
    <Message>{error}</Message>
    <form className="grid" method="post" onSubmit={(e) => {
      e.preventDefault();
      const fields = new FormData(e.currentTarget);
      void run(async () => {
        setError('');
        try {
          const password = fields.get('password');
          if (password !== fields.get('confirm')) throw new Error('The passwords do not match.');
          const token = fields.get('token').trim();
          const code = fields.get('code').trim();
          await post('/auth/password-reset/complete', { token, password, ...(code && { code }) });
          onDone();
        } catch (err) { setError(err.message); }
      });
    }}>
      <fieldset className="grid staging-fields" disabled={busy}>
        <LabeledField label="Reset token">
          <input name="token" type="password" autoComplete="off" pattern={String.raw`[A-Za-z0-9_\-]{43}`} maxLength={43} required />
        </LabeledField>
        <LabeledField label="New password" hint="Use 12–128 characters.">
          <input name="password" type="password" autoComplete="new-password" minLength={12} maxLength={128} required />
        </LabeledField>
        <LabeledField label="Confirm new password">
          <input name="confirm" type="password" autoComplete="new-password" minLength={12} maxLength={128} required />
        </LabeledField>
        <LabeledField label="Authenticator code (if enrolled)">
          <input name="code" inputMode="numeric" pattern="[0-9]{6}" autoComplete="one-time-code" maxLength={6} />
        </LabeledField>
        <button className="btn">{busy ? 'Changing password…' : 'Change password'}</button>
      </fieldset>
    </form>
    <button type="button" className="btn ghost mt" onClick={onCancel} disabled={busy}>Back to sign-in</button>
  </AuthFrame>;
}

export function Verify({ onDone, onExpired }) {
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, run] = useSubmission();

  const submit = (e) => {
    e.preventDefault();
    void run(async () => {
      setError('');
      try {
        await post('/auth/mfa/verify', { code });
        onDone();
      } catch (e) {
        if (e.code === 'AUTH_REQUIRED') onExpired();
        else setError(e.message);
      } finally {
        setCode('');
      }
    });
  };

  const cancel = () => void run(async () => {
    setError('');
    try {
      await post('/auth/logout');
      onExpired('Sign-in cancelled.');
    } catch (e) {
      setError(e.message);
    }
  });

  return (
    <AuthFrame title="Verify your sign-in">
      <p className="muted">Enter a fresh six-digit code from your authenticator app.</p>
      <Message>{error}</Message>
      <form className="grid" method="post" onSubmit={submit}>
        <CodeField value={code} onChange={setCode} disabled={busy} autoFocus />
        <button className="btn" disabled={busy}>Verify code</button>
      </form>
      <button type="button" className="btn ghost mt" onClick={cancel} disabled={busy}>Cancel sign-in</button>
    </AuthFrame>
  );
}

function Enrollment({ uri, secret }) {
  return (
    <section aria-label="Authenticator setup">
      <p>Scan this code with your authenticator app, then enter the six-digit code it generates. Keep this setup information private.</p>
      <QrCanvas value={uri} label="Authenticator setup QR code" fallback="The QR code could not be drawn. Use the manual setup key below." />
      <details className="mb">
        <summary>Enter a setup key instead</summary>
        <p className="muted">In your authenticator, add a time-based account named MOIL Platform and enter this key:</p>
        <code className="staging-secret">{secret}</code>
      </details>
    </section>
  );
}

function enrollmentSecret(uri) {
  try {
    const parsed = new URL(uri);
    const secret = parsed.searchParams.get('secret');
    if (parsed.protocol === 'otpauth:' && parsed.hostname === 'totp' && /^[A-Z2-7]+$/.test(secret ?? '')) return secret;
  } catch { /* A malformed response must not produce a QR code. */ }
  throw new Error('Authenticator setup is unavailable. Check the invitation again.');
}

export function Invitation({ onCancel, onAccepted }) {
  const [token, setToken] = useState('');
  const [prepared, setPrepared] = useState(null);
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, run] = useSubmission();

  const submit = (e) => {
    e.preventDefault();
    void run(async () => {
      setError('');
      try {
        if (!prepared) {
          const inviteToken = token.trim();
          if (!/^[A-Za-z0-9_-]{43}$/.test(inviteToken)) {
            throw new Error('Enter the 43-character token from your invitation.');
          }
          const { data } = await post('/auth/invitations/prepare', { token: inviteToken });
          if (typeof data.mfaRequired !== 'boolean') throw new Error('Invitation status is unavailable. Try again.');
          setPrepared(data.mfaRequired ? { uri: data.otpAuthUri, secret: enrollmentSecret(data.otpAuthUri) } : {});
        } else {
          const length = [...password].length;
          if (length < 12 || length > 128) throw new Error('Choose a password of 12–128 characters.');
          if (password !== confirmation) throw new Error('The passwords do not match.');
          const body = { token: token.trim(), password };
          if (prepared.uri) body.code = code;
          await post('/auth/invitations/accept', body);
          onAccepted(Boolean(prepared.uri));
        }
      } catch (e) {
        setError(e.message);
        if (e.code === 'INVITATION_UNAVAILABLE') {
          setPrepared(null);
          setPassword('');
          setConfirmation('');
          setToken('');
        }
      } finally {
        setCode('');
      }
    });
  };

  return (
    <AuthFrame title={prepared ? 'Activate your account' : 'Accept an invitation'}>
      {!prepared && <p className="muted">Paste the invitation token you received privately from your administrator.</p>}
      {prepared?.uri && <Enrollment uri={prepared.uri} secret={prepared.secret} />}
      <Message>{error}</Message>
      <form className="grid" method="post" onSubmit={submit}>
        {!prepared ? (
          <LabeledField label="Invitation token">
            <input type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)}
              disabled={busy} maxLength={80} required autoFocus />
          </LabeledField>
        ) : (
          <>
            <LabeledField label="New password" hint="Choose a unique password of 12–128 characters.">
              <input type="password" autoComplete="new-password" value={password}
                onChange={(e) => setPassword(e.target.value)} disabled={busy} maxLength={256} required autoFocus />
            </LabeledField>
            <LabeledField label="Confirm password">
              <input type="password" autoComplete="new-password" value={confirmation}
                onChange={(e) => setConfirmation(e.target.value)} disabled={busy} maxLength={256} required />
            </LabeledField>
            {prepared.uri && <CodeField value={code} onChange={setCode} disabled={busy} />}
          </>
        )}
        <button className="btn" disabled={busy}>{busy ? 'Checking…' : prepared ? 'Activate account' : 'Check invitation'}</button>
      </form>
      <button type="button" className="btn ghost mt" onClick={onCancel} disabled={busy}>Back to sign in</button>
    </AuthFrame>
  );
}
