import assert from 'node:assert/strict';
import test from 'node:test';
import { startAutoRefresh, WORKSPACE_REFRESH_MS as intervalMs } from '../src/staging/auto-refresh.js';

function environment(t) {
  let now = 0;
  let nextId = 0;
  const timers = new Map();
  t.mock.method(Date, 'now', () => now);
  const events = () => {
    const listeners = new Map();
    return {
      addEventListener: (key, callback) => listeners.set(key, callback),
      removeEventListener: (key) => listeners.delete(key),
      emit: (key, event = {}) => listeners.get(key)?.(event),
      listeners,
    };
  };
  const page = { ...events(), visibilityState: 'visible' };
  const browser = {
    ...events(),
    navigator: { onLine: true },
    setTimeout: (callback, delay) => {
      timers.set(++nextId, { at: now + delay, callback });
      return nextId;
    },
    clearTimeout: (id) => timers.delete(id),
  };
  const advance = async (amount) => {
    const end = now + amount;
    await new Promise(setImmediate);
    for (;;) {
      const next = [...timers].filter(([, job]) => job.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      const [id, job] = next;
      timers.delete(id);
      now = job.at;
      job.callback();
      await new Promise(setImmediate);
    }
    now = end;
  };
  return {
    browser, page, advance, timers,
    activity: () => page.emit('pointerdown', { isTrusted: true }),
    start: (refresh, onError = () => {}) => startAutoRefresh(refresh, { intervalMs, startedAt: now, onError }, page, browser),
  };
}

test('polls only when visible, online and recently active; idle tabs do not extend sessions indefinitely', async (t) => {
  const env = environment(t);
  const calls = [];
  const stop = env.start(async () => { calls.push(Date.now()); });
  await env.advance(intervalMs * 4);
  assert.deepEqual(calls, [intervalMs]);
  env.page.emit('keydown', { isTrusted: false });
  env.page.emit('keydown', { isTrusted: true, repeat: true });
  await env.advance(0);
  assert.equal(calls.length, 1);

  env.page.visibilityState = 'hidden';
  env.page.emit('visibilitychange');
  env.activity();
  await env.advance(intervalMs);
  env.browser.navigator.onLine = false;
  env.page.visibilityState = 'visible';
  env.page.emit('visibilitychange');
  env.activity();
  await env.advance(intervalMs);
  env.browser.navigator.onLine = true;
  env.browser.emit('online');
  await env.advance(0);
  assert.equal(calls.length, 1);

  env.activity();
  await env.advance(0);
  assert.equal(calls.length, 2);
  stop();
  assert.equal(env.timers.size, 0);
  assert.equal(env.page.listeners.size + env.browser.listeners.size, 0);
});

test('does not overlap requests, backs off after a timeout, and stops on a terminal response', async (t) => {
  const env = environment(t);
  const calls = [];
  const terminal = new Error('access denied');
  const problems = [];
  env.start((signal) => {
    calls.push(Date.now());
    if (calls.length === 2) return Promise.reject(terminal);
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  }, (error) => {
    problems.push(error);
    if (error === terminal) return 'stop';
  });
  await env.advance(intervalMs);
  env.activity();
  await env.advance(12_000);
  assert.deepEqual(calls, [intervalMs]);
  assert.deepEqual(problems, ['timeout']);
  await env.advance(intervalMs);
  env.activity();
  await env.advance(intervalMs - 1);
  assert.equal(calls.length, 1);
  await env.advance(1);
  assert.equal(calls.length, 2);
  assert.deepEqual(problems, ['timeout', terminal]);
  env.activity();
  await env.advance(intervalMs * 2);
  assert.equal(calls.length, 2);
  assert.equal(env.timers.size, 0);
});

test('hide and cleanup abort active reads without reporting stale or failed refreshes', async (t) => {
  const env = environment(t);
  const calls = [];
  const problems = [];
  const stop = env.start((signal) => {
    calls.push(signal);
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  }, (error) => problems.push(error));
  await env.advance(intervalMs);
  env.page.visibilityState = 'hidden';
  env.page.emit('visibilitychange');
  await env.advance(intervalMs);
  assert.equal(calls[0].aborted, true);
  assert.equal(calls.length, 1);
  env.page.visibilityState = 'visible';
  env.page.emit('visibilitychange');
  env.activity();
  await env.advance(0);
  assert.equal(calls.length, 2);
  stop();
  await env.advance(intervalMs * 2);
  assert.equal(calls[1].aborted, true);
  assert.deepEqual(problems, []);
  assert.equal(env.timers.size, 0);
});
