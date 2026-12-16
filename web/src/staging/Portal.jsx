import React, { useCallback, useEffect, useState } from 'react';
import { Card, Chip, Icon, Logo, SearchCtx, Tabs, dt } from '../ui.jsx';
import { post, request } from './api.js';
import { AuthFrame, Invitation, Login, ResetPassword, Verify } from './Auth.jsx';
import { Message, useSubmission } from './controls.jsx';
import Organisation from './Organisation.jsx';
import StationDay from './StationDay.jsx';
import Rates from './Rates.jsx';
import Payments from './ManualPayments.jsx';
import Controls from './OrgControls.jsx';
import Reports from './Reports.jsx';
import Credit from './Credit.jsx';
import { Organisations, Stations, Users } from './AdminDirectory.jsx';
import Orders from './Orders.jsx';
import { exportReport } from './report-export.js';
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
    return [['reports', 'Reports'], ...(role === 'super_admin' ? [['orders', 'Orders']] : []),
      ['credit', 'Credit'], ['rates', 'Rates'], ['payments', 'Payments'],
      ['controls', 'Controls'], ['directory', 'Directory']];
  }
  if (role === 'station_manager') return [['day', 'Station day'], ['rates', 'Rates']];
  if (role === 'org_admin') return [['fuel', 'Fuel ordering'], ['payments', 'Payments'], ['team', 'Team']];
  if (paymentRoles.includes(role)) return [['fuel', 'Fuel ordering'], ['payments', 'Payments']];
  return [];
};

// One icon per workspace section, mirroring the reference's menu glyphs.
const sectionIcons = {
  reports: 'chart', orders: 'list', credit: 'wallet', rates: 'gauge', payments: 'book',
  controls: 'gear', directory: 'users', team: 'users', day: 'tank', fuel: 'drops',
};

// The ledger views behind the dashboard. They are sub-items of the report
// section, the way the reference nests its data sources under a menu group.
const ledgerViews = [
  { id: 'stations', label: 'Station performance' },
  { id: 'credit', label: 'Organisation credit' },
  { id: 'demographics', label: 'Client mix' },
  { id: 'deliveries', label: 'Notifications' },
  { id: 'audit', label: 'Audit log' },
];
const reportNames = ['overview', 'demographics', 'ageing', 'station-performance'];
const reportLabels = {
  overview: 'Station volume (overview)',
  demographics: 'Client demographics',
  ageing: 'Collection ageing',
  'station-performance': 'Station performance',
};
const EXPORT_DAYS = 30;

function Chevron() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
  );
}

function NavItem({ icon, label, active = false, onClick, chevron = false, open = true }) {
  return (
    <button type="button" className={`app-nav-item${active ? ' on' : ''}`} aria-current={active || undefined}
      aria-expanded={chevron ? open : undefined} onClick={onClick}>
      <Icon name={icon} size={16} />
      <span>{label}</span>
      {chevron && <span className={`app-nav-chev${open ? '' : ' closed'}`}><Chevron /></span>}
    </button>
  );
}

/* Recent activity popover: the audit log is already the source of truth for
   operator actions, so the bell reads it on demand instead of inventing a feed. */
function ActivityBell({ onSessionExpired, onOpenAudit }) {
  const [open, setOpen] = useState(false);
  const [events, setEvents] = useState(null);

  useEffect(() => {
    if (!open) return undefined;
    let live = true;
    request('/admin/audit').then((body) => {
      if (live) setEvents((Array.isArray(body?.data) ? body.data : []).slice(0, 6));
    }).catch((error) => {
      if (!live) return;
      setEvents([]);
      if (error.code === 'AUTH_REQUIRED') onSessionExpired();
    });
    return () => { live = false; };
  }, [open, onSessionExpired]);

  return (
    <span className="app-bell-wrap">
      <button type="button" className="app-bell" aria-label="Recent activity" aria-expanded={open}
        title="Recent activity" onClick={() => setOpen((value) => !value)}>
        <Icon name="bell" size={17} />
      </button>
      {open && (
        <div className="app-pop" role="dialog" aria-label="Recent activity">
          <div className="app-pop-head"><b>Recent activity</b><span>Audit log</span></div>
          {events === null && <p className="app-pop-empty">Loading…</p>}
          {events?.length === 0 && <p className="app-pop-empty">Nothing recent.</p>}
          {events?.map((event) => (
            <div key={event.id} className="app-pop-row">
              <span className="mono">{event.action}</span>
              <small>{dt(event.occurredAt)}</small>
            </div>
          ))}
          <button type="button" className="app-pop-more"
            onClick={() => { setOpen(false); onOpenAudit(); }}>Open the audit log</button>
        </div>
      )}
    </span>
  );
}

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
  const [ledgerTab, setLedgerTab] = useState('stations');
  const [ledgerFocus, setLedgerFocus] = useState(0);
  const [sourcesOpen, setSourcesOpen] = useState(true);
  const [exportsOpen, setExportsOpen] = useState(true);
  const [query, setQuery] = useState('');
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

  const openLedger = (id) => {
    setTab('reports');
    setLedgerTab(id);
    setLedgerFocus((value) => value + 1);
  };
  const runExport = async (report) => {
    setError('');
    try {
      await exportReport(report, EXPORT_DAYS);
    } catch (e) {
      setError(e.message);
    }
  };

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
  const isAdmin = actor.role === 'super_admin' || actor.role === 'admin';
  const initials = (actor.name || 'M O').split(/\s+/).filter(Boolean).slice(0, 2)
    .map((part) => part[0].toUpperCase()).join('');

  return (
    <div className="staging app-workspace">
      <div className="app-shell">
        <aside className="app-side" aria-label="Workspace">
          <div className="app-brand">
            <Logo size={30} />
            <span><b>MOIL ENERGIES</b><small>Zambia · Staging</small></span>
          </div>
          <nav className="app-nav" aria-label="Workspace sections">
            {tabs.map(([key, label]) => (
              <React.Fragment key={key}>
                <NavItem icon={sectionIcons[key] ?? 'grid'}
                  label={key === 'reports' ? 'Realtime overview' : label}
                  active={active === key} onClick={() => setTab(key)} />
                {key === 'reports' && (
                  <>
                    <NavItem icon="list" label="Data sources" chevron open={sourcesOpen}
                      onClick={() => setSourcesOpen((value) => !value)} />
                    {sourcesOpen && (
                      <div className="app-nav-group">
                        {ledgerViews.map((view) => (
                          <button key={view.id} type="button"
                            className={`app-nav-sub${ledgerTab === view.id && active === 'reports' ? ' on' : ''}`}
                            onClick={() => openLedger(view.id)}>{view.label}</button>
                        ))}
                      </div>
                    )}
                    <NavItem icon="book" label="Exports" chevron open={exportsOpen}
                      onClick={() => setExportsOpen((value) => !value)} />
                    {exportsOpen && (
                      <div className="app-nav-group">
                        {reportNames.map((report) => (
                          <button key={report} type="button" className="app-nav-sub"
                            onClick={() => runExport(report)}>{reportLabels[report]}</button>
                        ))}
                      </div>
                    )}
                  </>
                )}
              </React.Fragment>
            ))}
          </nav>
          <div className="app-side-foot">
            <div className="app-who">
              <b>{actor.name}</b>
              <Chip tone="info">{roleLabels[actor.role] ?? 'Unrecognised role'}</Chip>
            </div>
            <button type="button" className="btn ghost sm" onClick={logout} disabled={busy}>
              {busy ? 'Signing out…' : 'Sign out'}
            </button>
          </div>
        </aside>

        <div className="app-main">
          <div className="app-topbar">
            <div className="app-search">
              <Icon name="search" size={15} />
              <input type="search" value={query} onChange={(event) => setQuery(event.target.value)}
                placeholder={active === 'orders' ? 'Search all orders…' : 'Search this workspace…'}
                aria-label={active === 'orders' ? 'Search all orders' : 'Search this workspace'}
                maxLength={active === 'orders' ? 160 : undefined} />
            </div>
            <div className="app-top-actions">
              {isAdmin && <ActivityBell onSessionExpired={sessionExpired} onOpenAudit={() => openLedger('audit')} />}
              <span className="app-avatar" title={actor.name} aria-hidden="true">{initials}</span>
            </div>
          </div>

          <Message>{error}</Message>

          <main className="app-content">
            <SearchCtx.Provider value={query}>
              {active === 'reports' && <Reports onSessionExpired={sessionExpired} ledgerTab={ledgerTab}
                onLedgerTab={setLedgerTab} ledgerFocus={ledgerFocus} />}
              {active === 'orders' && <Orders query={query} onSessionExpired={sessionExpired} />}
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
            </SearchCtx.Provider>
          </main>
        </div>
      </div>
    </div>
  );
}
