import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { Queue } from 'bullmq';
import { redisConnection, startRedisNotificationScheduler } from '../dist/notification-scheduler.js';

test('invalid scheduler configuration cannot expose the Redis URL', () => {
  const input = { redisUrl: 'https://user:secret@example.test', intervalMs: 100, poll: async () => {} };
  assert.throws(() => startRedisNotificationScheduler(input), {
    message: 'Invalid notification scheduler Redis URL.',
  });
  assert.throws(() => startRedisNotificationScheduler({ ...input, intervalMs: 0 }), {
    message: 'Invalid MOIL_NOTIFICATION_INTERVAL_MS.',
  });
});

test('the shared connection never times out BullMQ blocking commands', () => {
  const options = redisConnection('redis://user:secret@127.0.0.1:6379/0');
  assert.equal(options.commandTimeout, undefined);
  assert.equal(options.connectTimeout, 5_000);
  assert.equal(options.enableOfflineQueue, false);
});

test('stop cancels startup and is idempotent', { timeout: 2_000 }, async () => {
  const scheduler = startRedisNotificationScheduler({
    redisUrl: 'redis://127.0.0.1:1',
    intervalMs: 100,
    poll: async () => assert.fail('startup was canceled'),
    log: { error: () => {} },
  });
  const stopped = scheduler.stop();
  assert.equal(scheduler.stop(), stopped);
  await assert.rejects(scheduler.ready, {
    message: 'Notification scheduler stopped before startup completed.',
  });
  await stopped;
});

// Opt in with the port of a disposable Redis on 127.0.0.1 (database 15).
const port = process.env.MOIL_NOTIFICATION_TEST_REDIS_PORT;
test('Redis keeps one empty tick schedule across replicas and drains an aborted poll', {
  skip: !port, timeout: 15_000,
}, async (t) => {
  const db = 15;
  const queue = new Queue('moil-notification-outbox', { connection: {
    host: '127.0.0.1', port: Number(port), db, connectTimeout: 1_000, retryStrategy: () => null,
  } });
  queue.on('error', () => {});
  const workers = [];
  const release = Promise.withResolvers();
  let ownsQueue = false;
  t.after(async () => {
    release.resolve();
    try {
      await Promise.all(workers.map((worker) => worker.stop()));
      if (ownsQueue) await queue.obliterate();
    } finally {
      await queue.close();
    }
  });
  await queue.waitUntilReady();
  assert.equal(await queue.getJobSchedulersCount(), 0, 'use a disposable Redis database');
  assert.deepEqual(await queue.getJobs(), [], 'use a disposable Redis database');
  ownsQueue = true;

  const started = Promise.withResolvers();
  const messages = [];
  let polls = 0;
  const intervalMs = 100;
  const input = {
    redisUrl: `redis://127.0.0.1:${port}/${db}`,
    intervalMs,
    log: { error: (message) => messages.push(message) },
    poll: async (signal) => {
      polls += 1;
      if (polls === 1) throw new Error('canary password and recipient@example.test');
      started.resolve(signal);
      await release.promise;
    },
  };
  workers.push(startRedisNotificationScheduler(input), startRedisNotificationScheduler(input));
  await Promise.all(workers.map((worker) => worker.ready));
  const signal = await started.promise;
  const schedules = await queue.getJobSchedulers();
  assert.deepEqual(schedules.map(({ key, every }) => [key, every]), [['poll-postgres-outbox', intervalMs]]);
  const active = await queue.getActive();
  assert.equal(active.length, 1);
  assert.deepEqual(active[0].data, {});
  assert.deepEqual(messages, ['Notification scheduler poll failed.']);

  await delay(intervalMs * 2);
  assert.equal(polls, 2, 'the other replica must not poll while a tick is active');
  let drained = false;
  const stopped = Promise.all(workers.map((worker) => worker.stop())).then(() => { drained = true; });
  assert.equal(signal.aborted, true);
  await delay(20);
  assert.equal(drained, false, 'stop must wait for the callback to settle');
  release.resolve();
  await stopped;
  assert.equal(await queue.getJobSchedulersCount(), 1, 'shutdown must leave the shared schedule intact');
});
