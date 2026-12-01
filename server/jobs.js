import { config } from './config.js';
import { events } from './events.js';
import { getSettings } from './settings.js';
import { processOutbox, sweepCompletions } from './services/outbox.js';
import { runReminders } from './services/reminders.js';

export async function runTick(db, now = new Date()) {
  const settings = getSettings(db);
  const out = { reminders: runReminders(db, settings, now), swept: sweepCompletions(db), sent: 0 };
  out.sent = await processOutbox(db, now);
  return out;
}

export function startJobs(db) {
  if (config.disableScheduler) return { stop() {} };
  let busy = false;
  const tick = async () => { if (busy) return; busy = true; try { await runTick(db); } catch (e) { console.error('job tick failed:', e.message); } finally { busy = false; } };
  const t = setInterval(tick, 60000); t.unref?.();
  let pending;
  const soon = () => { clearTimeout(pending); pending = setTimeout(tick, 1500); pending.unref?.(); };
  events.on('mail', soon);
  setTimeout(tick, 3000).unref?.();
  return { stop() { clearInterval(t); clearTimeout(pending); events.off('mail', soon); } };
}
