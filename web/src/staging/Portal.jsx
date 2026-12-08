import React, { useCallback, useEffect, useState } from 'react';
import { Card, Chip, Tabs } from '../ui.jsx';
import { post, request } from './api.js';
import { AuthFrame, Invitation, Login, ResetPassword, Verify } from './Auth.jsx';
import { Brand, Message, useSubmission } from './controls.jsx';
import Organisation from './Organisation.jsx';
import StationDay from './StationDay.jsx';
import Rates from './Rates.jsx';
import Payments from './ManualPayments.jsx';
import Controls from './OrgControls.jsx';
import Reports from './Reports.jsx';
import Credit from './Credit.jsx';
import { Organisations, Stations, Users } from './AdminDirectory.jsx';
import './staging.css';

const roleLabels = {
  super_admin: 'Super Admin',
  admin: 'Admin',
  station_manager: 'Station Manager',
  org_admin: 'Organisation Admin',
  org_booker: 'Organisation Booker',
  org_finance: 'Organisation Finance',
  org_fleet: 'Organisation Fleet',
  org_viewer: 'Organisation Viewer',
};
const ticketRoles = ['org_admin', 'org_booker', 'org_finance', 'org_viewer'];
const bookingRoles = ['org_admin', 'org_booker'];
const paymentRoles = ['org_admin', 'org_finance'];

const workspaceTabs = (role) => {
  if (role === 'super_admin' || role === 'admin') {
    return [['reports', 'Reports'], ['credit', 'Credit'], ['rates', 'Rates'], ['payments', 'Payments'],
      ['controls', 'Controls'], ['directory', 'Directory']];
  }
  if (role === 'station_manager') return [['day', 'Station day'], ['rates', 'Rates']];
  if (role === 'org_admin') return [['fuel', 'Fuel ordering'], ['payments', 'Payments'], ['team', 'Team']];
  if (paymentRoles.includes(role)) return [['fuel', 'Fuel ordering'], ['payments', 'Payments']];
  return [];
};

function Directory({ actor, onSessionExpired }) {
  const [tab, setTab] = useState('organisations');
  return <div className="grid">
    <Tabs tabs={[['organisations', 'Organisations'], ['stations', 'Stations'], ['users', 'Users']]}
      value={tab} onChange={setTab} />
    {tab === 'organisations' && <Organisations onSessionExpired={onSessionExpired} />}
    {tab === 'stations' && <Stations onSessionExpired={onSessionExpired} />}
    {tab === 'users' && <Users actor={actor} onSessionExpired={onSessionExpired} />}
  </div>;
}

export default function Portal() {
  const [screen, setScreen] = useState('checking');
  const [actor, setActor] = useState(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [tab, setTab] = useState(null);
  const [busy, run] = useSubmission();

  const signInScreen = useCallback((message = '') => {
    setActor(null);
    setError('');
    setNotice(message);
    setScreen('login');
  }, []);
  const sessionExpired = useCallback(() => signInScreen('Your session expired. Sign in again.'), [signInScreen]);

  useEffect(() => {
    if (screen !== 'checking') return;
    const controller = new AbortController();
    request('/auth/me', { signal: controller.signal }).then(({ data }) => {
      if (!data?.id || !data?.name || !data?.role) throw new Error('The staging API did not return a session.');
      if (controller.signal.aborted) return;
      setActor(data);
      setScreen('workspace');
    }).catch((e) => {
      if (controller.signal.aborted) return;
      if (e.code === 'AUTH_REQUIRED') signInScreen();
      else {
        setError(e.message);
        setScreen('unavailable');
      }
    });
    return () => controller.abort();
  }, [screen, signInScreen]);

  const logout = () => void run(async () => {
    setError('');
    try {
      await post('/auth/logout');
      signInScreen('You’re signed out.');
    } catch (e) {
      setError(e.message);
    }
  });

  if (screen === 'checking') {
    return <AuthFrame title="Loading staging portal"><p className="muted" role="status">Checking your session…</p></AuthFrame>;
  }
  if (screen === 'unavailable') {
    return (
      <AuthFrame title="Staging portal unavailable">
        <Message>{error}</Message>
        <button className="btn" onClick={() => { setError(''); setScreen('checking'); }}>Check connection again</button>
      </AuthFrame>
    );
  }
  if (screen === 'login') {
    return <Login notice={notice} onInvite={() => setScreen('invite')} onReset={() => setScreen('reset')}
      onStep={(step) => setScreen(step === 'mfa_verify' ? 'verify' : 'checking')} />;
  }
  if (screen === 'invite') {
    return <Invitation onCancel={() => signInScreen()} onAccepted={(mfa) => signInScreen(mfa
      ? 'Account activated. Sign in and wait for a fresh authenticator code before verifying.'
      : 'Account activated. You can now sign in.')} />;
  }
  if (screen === 'reset') return <ResetPassword onCancel={() => signInScreen()}
    onDone={() => signInScreen('Password changed. Sign in with your new password.')} />;
  if (screen === 'verify') {
    return <Verify onDone={() => setScreen('checking')}
      onExpired={(message) => signInScreen(message || 'Verification expired. Sign in again.')} />;
  }

  const tabs = workspaceTabs(actor.role);
  const active = tabs.some(([key]) => key === tab) ? tab : tabs[0]?.[0] ?? null;
  const available = tabs.length > 0 || (actor.orgId && ticketRoles.includes(actor.role));

  return (
    <div className={`staging${active === 'reports' ? ' staging-wide' : ''}`}>
      <header className="staging-header">
        <div className="staging-width row between wrap">
          <Brand />
          <div className="row gap-s wrap">
            <span className="staging-name">{actor.name}</span>
            <button type="button" className="btn ghost" onClick={logout} disabled={busy}>{busy ? 'Signing out…' : 'Sign out'}</button>
          </div>
        </div>
      </header>
      <main className="main staging-width">
        <div className="topbar">
          <div>
            <h1>Fuel ordering</h1>
            <Chip tone="info">{roleLabels[actor.role] ?? 'Unrecognised role'}</Chip>
          </div>
        </div>
        {tabs.length > 0 && <Tabs tabs={tabs} value={active} onChange={setTab} />}
        <Message>{error}</Message>
        {active === 'reports' && <Reports onSessionExpired={sessionExpired} actorName={actor.name}
          menu={tabs} onMenu={setTab} />}
        {active === 'credit' && <Credit onSessionExpired={sessionExpired} />}
        {active === 'rates' && <Rates actor={actor} onSessionExpired={sessionExpired} />}
        {active === 'payments' && <Payments actor={actor} onSessionExpired={sessionExpired} />}
        {active === 'controls' && <Controls actor={actor} onSessionExpired={sessionExpired} />}
        {active === 'directory' && <Directory actor={actor} onSessionExpired={sessionExpired} />}
        {active === 'team' && <Users actor={actor} onSessionExpired={sessionExpired} />}
        {active === 'day' && <StationDay onSessionExpired={sessionExpired} />}
        {(active === 'fuel' || (!tabs.length && actor.orgId && ticketRoles.includes(actor.role)))
          && <Organisation canBook={bookingRoles.includes(actor.role)} onSessionExpired={sessionExpired} />}
        {!available && <Card title="Workspace unavailable">
          <p className="muted">You’re signed in, but this role’s workspace is not available in the staging portal.</p>
        </Card>}
      </main>
    </div>
  );
}
