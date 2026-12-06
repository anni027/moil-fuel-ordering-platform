import { addAbortListener } from 'node:events';
import { isIP } from 'node:net';
import { Queue, Worker, type RedisOptions } from 'bullmq';

const queueName = 'moil-notification-outbox';
const schedulerId = 'poll-postgres-outbox';
const startupTimeoutMs = 10_000;
type Tick = Record<never, never>;

export function redisConnection(redisUrl: string): RedisOptions {
  try {
    const url = new URL(redisUrl);
    const secure = url.protocol === 'rediss:';
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const port = Number(url.port || '6379');
    if ((!secure && url.protocol !== 'redis:') || !host || port < 1 || url.search || url.hash
        || !/^(?:\/[0-9]*)?$/.test(url.pathname)) {
      throw new Error();
    }
    const db = Number(url.pathname.slice(1));
    if (!Number.isSafeInteger(db)) throw new Error();
    return {
      host, port, db,
      username: decodeURIComponent(url.username) || undefined,
      password: decodeURIComponent(url.password) || undefined,
      ...(secure ? { tls: isIP(host) ? {} : { servername: host } } : {}),
      connectTimeout: 5_000,
      // Do not set commandTimeout here. BullMQ's Worker keeps a blocking Redis
      // command open, and ioredis aborts it every few seconds, which silently
      // breaks the scheduler connection.
      enableOfflineQueue: false,
    };
  } catch {
    throw new Error('Invalid notification scheduler Redis URL.');
  }
}

/**
 * Redis stores only a recurring wake-up tick. The callback owns all PostgreSQL
 * claims, delivery attempts and retries. Replicas must use the same interval.
 * Await ready for registration; stop aborts and drains local work without
 * removing the shared schedule.
 */
export function startRedisNotificationScheduler(input: {
  redisUrl: string;
  intervalMs: number;
  poll: (signal: AbortSignal) => Promise<unknown>;
  log?: Pick<Console, 'error'>;
}): { ready: Promise<void>; stop(): Promise<void> } {
  const { intervalMs, poll, log = console } = input;
  if (!Number.isInteger(intervalMs) || intervalMs < 1 || intervalMs > 2_147_483_647) {
    throw new Error('Invalid MOIL_NOTIFICATION_INTERVAL_MS.');
  }
  const connection = redisConnection(input.redisUrl);
  const shutdown = new AbortController();
  const signal = shutdown.signal;
  const queue = new Queue<Tick, void>(queueName, { connection: { ...connection, maxRetriesPerRequest: 1 } });
  const worker = new Worker<Tick, void>(queueName, async (job) => {
    if (signal.aborted || job.name !== schedulerId || job.repeatJobKey !== schedulerId) return;
    try {
      await poll(signal);
    } catch {
      if (signal.aborted) return;
      const message = 'Notification scheduler poll failed.';
      log.error(message);
      // BullMQ can persist thrown errors; never propagate a database/provider error.
      throw new Error(message);
    }
  }, { connection: { ...connection, maxRetriesPerRequest: null }, autorun: false });

  const redisError = () => {
    if (!signal.aborted) log.error('Notification scheduler Redis operation failed.');
  };
  queue.on('error', redisError);
  worker.on('error', redisError);

  let running = false;
  let stopping: Promise<void> | undefined;
  const stop = () => {
    if (!stopping) {
      stopping = Promise.resolve().then(async () => {
        const closed = await Promise.allSettled([worker.close(!running), queue.close()]);
        if (closed.some((result) => result.status === 'rejected')) {
          throw new Error('Notification scheduler shutdown failed.');
        }
      });
      shutdown.abort();
    }
    return stopping;
  };

  const startup = AbortSignal.any([signal, AbortSignal.timeout(startupTimeoutMs)]);
  const register = async () => {
    await Promise.all([queue.waitUntilReady(), worker.waitUntilReady()]);
    startup.throwIfAborted();
    // Concurrency 1 is shared by replicas, not just this local worker.
    await queue.setGlobalConcurrency(1);
    startup.throwIfAborted();
    await queue.upsertJobScheduler(schedulerId, { every: intervalMs }, {
      name: schedulerId,
      data: {},
      opts: { attempts: 1, removeOnComplete: true, removeOnFail: true, stackTraceLimit: 0 },
    });
  };
  const ready = (async () => {
    let abortListener: ReturnType<typeof addAbortListener> | undefined;
    try {
      const abort = new Promise<never>((_, reject) => {
        abortListener = addAbortListener(startup, () => reject());
      });
      await Promise.race([register(), abort]);
      startup.throwIfAborted();
      running = true;
      void worker.run().catch(() => {
        if (!signal.aborted) log.error('Notification scheduler worker stopped unexpectedly.');
        void stop().catch(() => log.error('Notification scheduler shutdown failed.'));
      });
    } catch {
      const message = signal.aborted
        ? 'Notification scheduler stopped before startup completed.'
        : 'Notification scheduler startup failed.';
      await stop().catch(() => log.error('Notification scheduler shutdown failed.'));
      throw new Error(message);
    } finally {
      abortListener?.[Symbol.dispose]();
    }
  })();

  return { ready, stop };
}
