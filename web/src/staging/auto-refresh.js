export const WORKSPACE_REFRESH_MS = 30_000;

// These API reads count as session activity. Never let an unattended tab keep
// making them, even if the browser still reports it as visible.
const ACTIVITY_WINDOW_MS = 60_000;
const REQUEST_TIMEOUT_MS = 12_000;
const MAX_BACKOFF_MS = 5 * 60_000;
const activityEvents = ['pointerdown', 'keydown', 'wheel'];

export function startAutoRefresh(refresh, { intervalMs, startedAt, onError }, page = document, browser = window) {
  let activeAt = startedAt;
  let dueAt = Date.now() + intervalMs;
  let delay = intervalMs;
  let timer;
  let pending;
  let stopped = false;
  const available = () => page.visibilityState === 'visible' && browser.navigator.onLine !== false;

  function schedule() {
    browser.clearTimeout(timer);
    if (stopped || pending || !available() || Math.max(Date.now(), dueAt) >= activeAt + ACTIVITY_WINDOW_MS) return;
    timer = browser.setTimeout(tick, Math.max(0, dueAt - Date.now()));
  }

  async function tick() {
    if (stopped || pending || !available() || Date.now() >= activeAt + ACTIVITY_WINDOW_MS) return;
    const controller = new AbortController();
    const timeout = browser.setTimeout(() => controller.abort('timeout'), REQUEST_TIMEOUT_MS);
    pending = () => { browser.clearTimeout(timeout); controller.abort(); };
    try {
      await refresh(controller.signal);
      if (!controller.signal.aborted) delay = intervalMs;
    } catch (error) {
      if (!stopped && (!controller.signal.aborted || controller.signal.reason === 'timeout')) {
        if (onError(error) === 'stop') stop();
        else delay = Math.min(MAX_BACKOFF_MS, delay * 2);
      }
    } finally {
      browser.clearTimeout(timeout);
      pending = null;
      dueAt = Date.now() + delay;
      schedule();
    }
  }

  function onActivity(event) {
    if (!event.isTrusted || event.repeat || !available()) return;
    activeAt = Date.now();
    schedule();
  }

  function onAvailability() {
    if (!available()) pending?.();
    schedule();
  }

  function stop() {
    stopped = true;
    browser.clearTimeout(timer);
    pending?.();
    for (const event of activityEvents) page.removeEventListener(event, onActivity);
    page.removeEventListener('visibilitychange', onAvailability);
    browser.removeEventListener('online', onAvailability);
    browser.removeEventListener('offline', onAvailability);
  }

  for (const event of activityEvents) page.addEventListener(event, onActivity, { passive: true });
  page.addEventListener('visibilitychange', onAvailability);
  browser.addEventListener('online', onAvailability);
  browser.addEventListener('offline', onAvailability);
  schedule();
  return stop;
}
