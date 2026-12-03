import React, { useCallback, useEffect, useState } from 'react';
import { api, post, onAuthLost } from './api.js';
import Auth from './Auth.jsx';
import { Logo, ToastHost, dt, go, useHash, useToast } from './ui.jsx';
import { useLive } from './live.js';
import Customer from './Customer.jsx';
import Station from './Station.jsx';
import Admin from './Admin.jsx';

export default function App() {
  const [me, setMe] = useState(undefined); // undefined = loading
  const [notice, setNotice] = useState('');
  const refresh = useCallback(() => api('/auth/me').then(setMe).catch(() => setMe({ step: 'login', user: null })), []);
  useEffect(() => { refresh(); }, [refresh]);
  useEffect(() => onAuthLost((code) => { setNotice(code === 'SESSION_EXPIRED' ? 'You were signed out after a period of inactivity, or you signed in somewhere else.' : ''); setMe({ step: 'login', user: null }); }), []);

  if (me === undefined) return <div className="auth"><div className="box">Loading...</div></div>;
  if (me.step !== 'done') return <Auth step={me.step} user={me.user} notice={notice} onDone={(r) => { setNotice(''); setMe(r); location.hash = '/'; }} />;
  const logout = async () => { await post('/auth/logout').catch(() => {}); setMe({ step: 'login', user: null }); };
  return (
    <ToastHost>
      <Portal user={me.user} logout={logout} reloadMe={refresh} />
    </ToastHost>
  );
}

function Portal({ user, logout, reloadMe }) {
  const path = useHash();
  const [open, setOpen] = useState(false);
  useEffect(() => { setOpen(false); window.scrollTo(0, 0); }, [path]);
  const Role = { customer: Customer, station: Station, admin: Admin }[user.role];
  const { nav, view, title } = Role({ user, path, reloadMe });
  const toast = useToast();
  const [notes, setNotes] = useState([]); const [bell, setBell] = useState(false); const [online, setOnline] = useState(false); const [installEv, setInstallEv] = useState(null);
  const loadNotes = useCallback(() => api('/notifications').then(setNotes).catch(() => {}), []);
  useEffect(() => { loadNotes(); }, [loadNotes]);
  useEffect(() => {
    if ('serviceWorker' in navigator && location.protocol !== 'file:' && !navigator.webdriver && !window.__MOIL_QA) navigator.serviceWorker.register('/sw.js').catch(() => {});
    const h = (e) => { e.preventDefault(); setInstallEv(e); };
    window.addEventListener('beforeinstallprompt', h); return () => window.removeEventListener('beforeinstallprompt', h);
  }, []);
  useLive({
    open: () => setOnline(true), error: () => setOnline(false),
    order: (d) => { if (d.status && (user.role !== 'admin' || /Collected|Cancelled/.test(d.status))) toast(`Order ${d.orderId}: ${d.status}`); },
    notification: () => loadNotes().then(() => {
      // Browser alert (works while the app is open or installed). Background push is not part of this prototype.
      api('/notifications').then((n) => { const f = n.find((x) => !x.readAt); if (f && 'Notification' in window && Notification.permission === 'granted') new Notification(f.title, { body: f.body, icon: '/icon-192.png' }); }).catch(() => {});
    }),
    expired: () => location.reload(),
  });
  const unread = notes.filter((n) => !n.readAt);
  const dipAlert = unread.find((n) => n.kind === 'dip_overdue') || unread.find((n) => n.kind === 'dip_reminder');
  const readAll = () => post('/notifications/read-all').then(loadNotes);
  const items = nav.filter((n) => n.to);
  const active = items.filter((n) => n.to === '/' ? path === '/' : path === n.to || path.startsWith(n.to + '/')).sort((a, b) => b.to.length - a.to.length)[0]?.to;
  return (
    <div className="shell">
      <aside className={`side ${open ? 'open' : ''}`}>
        <div className="brand"><Logo /><div><b>MOIL ENERGIES</b><small>{user.role === 'admin' ? 'Admin console' : user.role === 'station' ? 'Station portal' : 'Customer portal'}</small></div></div>
        <nav className="nav">
          {nav.map((n, i) => n.section ? <div key={i} className="sec">{n.section}</div> : <a key={n.to} href={'#' + n.to} className={n.to === active ? 'on' : ''}>{n.label}</a>)}
        </nav>
        <div className="who"><b>{user.name}</b>{user.subRole || user.role}<br />{user.email}<br /><button className="btn ghost sm mt-s" onClick={logout}>Sign out</button>{installEv && <button className="btn sm mt-s" style={{ marginLeft: 6 }} onClick={() => { installEv.prompt(); setInstallEv(null); }}>Install app</button>}</div>
      </aside>
      <main className="main">
        {dipAlert && <div className={`banner ${dipAlert.kind === 'dip_overdue' ? 'bad' : ''}`} role="alert"><span><b>{dipAlert.title}.</b> {dipAlert.body}</span><span className="row gap-s"><a className="btn sm" href={'#' + (dipAlert.link || '/dips')}>Record now</a><button className="btn ghost sm" onClick={readAll}>Dismiss</button></span></div>}
        <div className="topbar">
          <div className="row"><button className="btn ghost menu-btn" onClick={() => setOpen(!open)} aria-label="Menu">Menu</button><div><h1>{title}</h1></div></div>
          <div className="row gap-s" style={{ position: 'relative' }}>
            <span className="muted" style={{ fontSize: 12 }} title={online ? 'Live updates connected' : 'Reconnecting...'}><i className={`livedot ${online ? 'on' : ''}`} />{online ? 'Live' : 'Offline'}</span>
            <button className="btn ghost bell" onClick={() => setBell(!bell)} aria-label={`Inbox, ${unread.length} unread`}>Inbox{unread.length > 0 && <span className="n">{unread.length}</span>}</button>
            {bell && <div className="pop" role="dialog" aria-label="Notifications">
              <div className="row between it"><b>Notifications</b><span className="row gap-s">{'Notification' in window && Notification.permission === 'default' && <button className="btn ghost sm" onClick={() => Notification.requestPermission().then(() => setBell(false))}>Enable pop-ups</button>}{unread.length > 0 && <button className="btn ghost sm" onClick={readAll}>Mark all read</button>}</span></div>
              {!notes.length && <div className="it muted">Nothing yet.</div>}
              {notes.map((n) => <div key={n.id} className={`it ${n.readAt ? '' : 'unread'}`}><b>{n.title}</b><div className="muted" style={{ fontSize: 12 }}>{n.body}</div><div className="muted" style={{ fontSize: 11 }}>{dt(n.createdAt)}</div></div>)}
            </div>}
            <span className="muted" style={{ fontSize: 12 }}>{user.customer?.company || user.station?.name || 'MOIL Energies Zambia Limited'}</span>
          </div>
        </div>
        {view}
      </main>
    </div>
  );
}
