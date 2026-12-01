import { config } from './config.js';
import { uid, nowIso } from './lib.js';

// Stored in the database (shown in the Admin console) and pushed to ALERT_WEBHOOK_URL
// (Slack/Teams/any JSON webhook) so someone hears about it within minutes.
export function raiseAlert(db, level, type, message, { dedupeMinutes = 10 } = {}) {
  const since = new Date(Date.now() - dedupeMinutes * 60000).toISOString();
  const dup = db.prepare('SELECT id FROM alerts WHERE type = ? AND message = ? AND acknowledged = 0 AND ts > ?').get(type, message, since);
  if (dup) return dup.id;
  const id = uid('ALT');
  db.prepare('INSERT INTO alerts(id,ts,level,type,message) VALUES (?,?,?,?,?)').run(id, nowIso(), level, type, message);
  if (config.alertWebhook) {
    fetch(config.alertWebhook, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: `[MOIL ${level.toUpperCase()}] ${type}: ${message}` }),
      signal: AbortSignal.timeout(5000),
    }).catch((e) => console.error('alert webhook failed:', e.message));
  }
  return id;
}
