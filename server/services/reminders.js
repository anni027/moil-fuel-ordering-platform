import { raiseAlert } from '../alerts.js';
import { events } from '../events.js';
import { nowIso, todayLusaka, uid } from '../lib.js';
import { getSchedule } from './dips.js';
import { queueEmail } from './outbox.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const mins = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));
const hhmmOf = (d) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Lusaka', hour: '2-digit', minute: '2-digit', hour12: false }).format(d);

export function notify(db, userId, { kind, title, body = '', link = '', email = false }) {
  const id = uid('NTF');
  db.prepare('INSERT INTO notifications(id,user_id,kind,title,body,link,created_at) VALUES (?,?,?,?,?,?,?)').run(id, userId, kind, title, body, link, nowIso());
  events.emit('live', { type: 'notification', userId });
  if (email) {
    const u = db.prepare('SELECT email, name FROM users WHERE id = ?').get(userId);
    if (u?.email) queueEmail(db, { kind: 'reminder', ref: id, to: u.email, subject: title, html: `<div style="font-family:Segoe UI,Arial,sans-serif;max-width:560px"><div style="background:#12104a;color:#fff;padding:14px 18px;border-bottom:4px solid #ff4f00"><b>MOIL Energies Zambia</b></div><div style="padding:18px;border:1px solid #e4e4ee;border-top:0"><p>Hello ${esc(u.name)},</p><p><b>${esc(title)}</b></p><p>${esc(body)}</p></div></div>` });
  }
  return id;
}
export const listNotifications = (db, userId) => db.prepare('SELECT id,kind,title,body,link,created_at AS createdAt,read_at AS readAt FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 40').all(userId);
export const markAllRead = (db, userId) => db.prepare('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL').run(nowIso(), userId);

const once = (db, key) => {
  if (db.prepare('SELECT 1 FROM reminder_log WHERE id = ?').get(key)) return false;
  db.prepare('INSERT INTO reminder_log(id,ts) VALUES (?,?)').run(key, nowIso());
  return true;
};

// Called every minute. Before each cut-off the manager is reminded; at the cut-off they are told it is overdue;
// a while after it, Admin is alerted. Each step fires once per station, day and session.
export function runReminders(db, settings, now = new Date()) {
  const date = todayLusaka(now); const nowMin = mins(hhmmOf(now));
  let fired = 0;
  for (const st of db.prepare('SELECT id, name FROM stations').all()) {
    const tanks = db.prepare("SELECT id FROM tanks WHERE station_code = ? AND status = 'Active'").all(st.id);
    if (!tanks.length) continue;
    const sched = getSchedule(db, st.id, settings);
    const managers = db.prepare("SELECT id FROM users WHERE role = 'station' AND station_code = ? AND sub_role = 'Station Manager' AND status = 'active'").all(st.id);
    for (const [session, due] of [['Morning', sched.morningDue], ['Evening', sched.eveningDue]]) {
      const done = tanks.every((t) => db.prepare('SELECT 1 FROM dip_readings WHERE tank_id = ? AND date = ? AND session = ?').get(t.id, date, session));
      if (done) continue;
      const delta = nowMin - mins(due);
      const label = session === 'Morning' ? 'before dispensing starts' : 'at the end of the day';
      if (delta >= -sched.remindMin && delta < 0 && once(db, `${st.id}|${date}|${session}|remind`)) {
        for (const m of managers) notify(db, m.id, { kind: 'dip_reminder', title: `${session} tank dip due at ${due}`, body: `Please record the ${session.toLowerCase()} dip for every tank at ${st.name} ${label}.`, link: '/dips', email: true });
        fired++;
      }
      if (delta >= 0 && once(db, `${st.id}|${date}|${session}|overdue`)) {
        for (const m of managers) notify(db, m.id, { kind: 'dip_overdue', title: `${session} tank dip is overdue`, body: `The ${session.toLowerCase()} dip at ${st.name} was due at ${due}. Please submit it now.`, link: '/dips', email: true });
        fired++;
      }
      if (delta >= settings.dip_escalate_min && once(db, `${st.id}|${date}|${session}|escalate`)) {
        raiseAlert(db, 'warning', 'dip_missing', `${st.name}: ${session.toLowerCase()} tank dip not submitted (due ${due}, ${date}).`);
        fired++;
      }
    }
  }
  return fired;
}
