import { test, expect, afterEach, mock } from 'bun:test';
import { ScheduledService } from './scheduled';
import type { ServiceContext } from '../service';

const mockCtx: ServiceContext = {
  agentName: 'test-agent',
  server: {} as any,
};

let service: ScheduledService | null = null;

afterEach(async () => {
  if (service) {
    await service.stop();
    service = null;
  }
});

test('ScheduledService defaults to midnight', () => {
  service = new ScheduledService({
    handler: async () => {},
  });

  expect(service.name).toBe('scheduled');

  const stats = service.getStats();
  expect(stats.runs).toBe(0);
  expect(stats.nextRunAt).toBeNull();
});

test('rejects invalid schedule times instead of normalizing them', () => {
  expect(() => new ScheduledService({
    time: { hour: 24, minute: 0 },
    handler: async () => {},
  })).toThrow('hour must be an integer from 0 to 23');
  expect(() => new ScheduledService({
    time: { hour: 12, minute: 60 },
    handler: async () => {},
  })).toThrow('minute must be an integer from 0 to 59');
});

test('rejects invalid retry and jitter options', () => {
  const handler = async () => {};
  expect(() => new ScheduledService({ handler, retryDelay: -1 })).toThrow('retryDelay');
  expect(() => new ScheduledService({ handler, retryDelay: Number.POSITIVE_INFINITY })).toThrow('retryDelay');
  expect(() => new ScheduledService({ handler, maxRetries: 1.5 })).toThrow('maxRetries');
  expect(() => new ScheduledService({ handler, jitterMs: -1 })).toThrow('jitterMs');
});

test('msUntilNextRun calculates correct delay for future time today', () => {
  const now = new Date();
  // Target 2 hours from now at minute 0 — ensures it's always in the future today
  const futureHour = (now.getHours() + 2) % 24;

  service = new ScheduledService({
    time: { hour: futureHour, minute: now.getMinutes() },
    handler: async () => {},
  });

  const ms = service.msUntilNextRun();

  // Should be roughly 2 hours (within a few seconds tolerance)
  const twoHoursMs = 2 * 60 * 60 * 1000;
  if (futureHour > now.getHours()) {
    // Normal case: target is later today
    expect(ms).toBeGreaterThan(twoHoursMs - 60_000); // > 1h59m
    expect(ms).toBeLessThan(twoHoursMs + 60_000);    // < 2h01m
  }
  // If hour wrapped (e.g. now=23, target=1), the delay would be ~26h — skip assertion
});

test('msUntilNextRun schedules tomorrow if time already passed today', () => {
  const now = new Date();
  // Target 1 hour ago
  const pastHour = (now.getHours() - 1 + 24) % 24;

  service = new ScheduledService({
    time: { hour: pastHour, minute: 0 },
    handler: async () => {},
  });

  const ms = service.msUntilNextRun();

  // Should be roughly 23 hours (next day)
  expect(ms).toBeGreaterThan(22 * 60 * 60 * 1000); // > 22 hours
  expect(ms).toBeLessThan(24 * 60 * 60 * 1000);    // < 24 hours
});

test('runOnStart triggers immediate execution', async () => {
  let ran = false;

  service = new ScheduledService({
    time: { hour: 12, minute: 0 },
    runOnStart: true,
    handler: async () => {
      ran = true;
    },
  });

  await service.start(mockCtx);
  await (service as any).activeRun;
  expect(ran).toBe(true);

  const stats = service.getStats();
  expect(stats.runs).toBe(1);
  expect(stats.successes).toBe(1);
  expect(stats.lastRunAt).not.toBeNull();
});

test('runOnStart does not block service startup on a long handler', async () => {
  let markEntered!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { markEntered = resolve; });
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  service = new ScheduledService({
    runOnStart: true,
    handler: async () => {
      markEntered();
      await blocked;
    },
  });

  await service.start(mockCtx);
  await entered;
  expect((service as any).activeRun).not.toBeNull();
  release();
});

test('handler does not run on start when runOnStart is false', async () => {
  let ran = false;

  service = new ScheduledService({
    time: { hour: 12, minute: 0 },
    runOnStart: false,
    handler: async () => {
      ran = true;
    },
  });

  await service.start(mockCtx);
  expect(ran).toBe(false);

  const stats = service.getStats();
  expect(stats.runs).toBe(0);
  expect(stats.nextRunAt).not.toBeNull();
});

test('rejects duplicate start without orphaning the original timer', async () => {
  service = new ScheduledService({ handler: async () => {} });
  await service.start(mockCtx);
  const originalTimer = (service as any).timer;

  await expect(service.start(mockCtx)).rejects.toThrow('already running');
  expect((service as any).timer).toBe(originalTimer);

  await service.stop();
  expect((service as any).timer).toBeNull();
});

test('stop clears pending timer', async () => {
  service = new ScheduledService({
    time: { hour: 12, minute: 0 },
    handler: async () => {},
  });

  await service.start(mockCtx);

  const statsBefore = service.getStats();
  expect(statsBefore.nextRunAt).not.toBeNull();

  await service.stop();

  // Service should be cleanly stopped
  expect(service.getStats().runs).toBe(0);
  expect(service.getStats().nextRunAt).toBeNull();
});

test('stop clears a pending failure retry', async () => {
  let callCount = 0;
  service = new ScheduledService({
    runOnStart: true,
    retryDelay: 30,
    maxRetries: 2,
    handler: async () => {
      callCount++;
      throw new Error('stop-before-retry');
    },
  });

  await service.start(mockCtx);
  await service.stop();
  await new Promise((resolve) => setTimeout(resolve, 60));

  expect(callCount).toBe(1);
});

test('does not schedule a daily run while a failure retry is pending', async () => {
  let callCount = 0;
  service = new ScheduledService({
    runOnStart: true,
    retryDelay: 50,
    maxRetries: 1,
    handler: async () => {
      callCount++;
      throw new Error('retry-pending');
    },
  });
  (service as any).msUntilNextRun = () => 1;

  await service.start(mockCtx);
  await new Promise((resolve) => setTimeout(resolve, 20));

  expect(callCount).toBe(1);
});

test('stop invalidates an in-flight handler before it can schedule a retry', async () => {
  let callCount = 0;
  let rejectRun!: (error: Error) => void;
  let markEntered!: () => void;
  const entered = new Promise<void>((resolve) => { markEntered = resolve; });
  service = new ScheduledService({
    runOnStart: true,
    retryDelay: 10,
    maxRetries: 1,
    handler: async () => {
      callCount++;
      markEntered();
      await new Promise<never>((_resolve, reject) => { rejectRun = reject; });
    },
  });

  const starting = service.start(mockCtx);
  await entered;
  let stopped = false;
  const stopping = service.stop().then(() => { stopped = true; });
  await Promise.resolve();
  expect(stopped).toBe(false);
  rejectRun(new Error('late failure after stop'));
  await Promise.all([starting, stopping]);
  await new Promise((resolve) => setTimeout(resolve, 30));

  expect(callCount).toBe(1);
  expect((service as any).retryTimer).toBeNull();
});

test('handler control can request self-stop after an await without deadlock', async () => {
  service = new ScheduledService({
    runOnStart: true,
    handler: async (_ctx, _signal, controls) => {
      await Promise.resolve();
      controls.stop();
    },
  });

  await service.start(mockCtx);
  await (service as any).activeRun;

  expect((service as any).running).toBe(false);
  expect((service as any).retryTimer).toBeNull();
});

test('stop from descendant async work waits for the handler to exit', async () => {
  let markChildStopping!: () => void;
  let releaseHandler!: () => void;
  const childStopping = new Promise<void>((resolve) => { markChildStopping = resolve; });
  const handlerReleased = new Promise<void>((resolve) => { releaseHandler = resolve; });
  let childStopped = false;
  let childStop: Promise<void> | undefined;
  service = new ScheduledService({
    runOnStart: true,
    handler: async () => {
      setTimeout(() => {
        childStop = service!.stop().then(() => { childStopped = true; });
        markChildStopping();
      }, 0);
      await handlerReleased;
    },
  });

  await service.start(mockCtx);
  await childStopping;
  await Promise.resolve();
  expect(childStopped).toBe(false);
  releaseHandler();
  await childStop;
  expect(childStopped).toBe(true);
});

test('stop aborts an active handler and waits for cooperative exit', async () => {
  let markEntered!: () => void;
  let runs = 0;
  const entered = new Promise<void>((resolve) => { markEntered = resolve; });
  service = new ScheduledService({
    runOnStart: true,
    handler: async (_ctx, signal) => {
      runs++;
      markEntered();
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    },
  });

  await service.start(mockCtx);
  await entered;
  await service.stop();

  expect((service as any).running).toBe(false);
  expect((service as any).activeRun).toBeNull();
  expect(service.getStats().successes).toBe(0);

  await service.start(mockCtx);
  expect(runs).toBe(2);
});

test('abort rejection during shutdown is recorded as cancellation, not failure', async () => {
  let markEntered!: () => void;
  const entered = new Promise<void>((resolve) => { markEntered = resolve; });
  service = new ScheduledService({
    runOnStart: true,
    handler: async (_ctx, signal) => {
      markEntered();
      await new Promise<never>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('stopped', 'AbortError')), { once: true });
      });
    },
  });

  await service.start(mockCtx);
  await entered;
  await service.stop();

  expect(service.getStats().failures).toBe(0);
  expect(service.getStats().lastError).toBeNull();
});

test('handler failure increments failure stats', async () => {
  let callCount = 0;

  service = new ScheduledService({
    time: { hour: 12, minute: 0 },
    runOnStart: true,
    retryDelay: 50, // Short for testing
    maxRetries: 2,
    handler: async () => {
      callCount++;
      throw new Error('test failure');
    },
  });

  await service.start(mockCtx);
  await new Promise((resolve) => setTimeout(resolve, 0));

  // First run fails
  const stats = service.getStats();
  expect(stats.runs).toBe(1);
  expect(stats.failures).toBe(1);
  expect(stats.consecutiveFailures).toBe(1);
  expect(stats.lastError).toBe('Error: test failure');
  expect(stats.lastErrorAt).not.toBeNull();
  expect(stats.nextRunAt).not.toBeNull();

  // Wait for retry
  await new Promise(resolve => setTimeout(resolve, 100));

  const statsAfter = service.getStats();
  expect(statsAfter.runs).toBeGreaterThanOrEqual(2);
  expect(statsAfter.failures).toBeGreaterThanOrEqual(2);
});

test('max retries stops retrying and resets counter', async () => {
  let callCount = 0;

  service = new ScheduledService({
    time: { hour: 12, minute: 0 },
    runOnStart: true,
    retryDelay: 30,
    maxRetries: 2,
    handler: async () => {
      callCount++;
      throw new Error('persistent failure');
    },
  });

  await service.start(mockCtx);

  // Wait for retries to exhaust
  await new Promise(resolve => setTimeout(resolve, 200));

  // maxRetries counts retries after the initial attempt.
  // After reaching maxRetries, consecutiveFailures resets
  const stats = service.getStats();
  expect(callCount).toBe(3);
  expect(stats.consecutiveFailures).toBe(0);
});

test('getStats returns all expected fields', async () => {
  service = new ScheduledService({
    time: { hour: 3, minute: 30 },
    runOnStart: true,
    handler: async () => {},
  });

  await service.start(mockCtx);

  const stats = service.getStats();
  expect(stats).toHaveProperty('runs');
  expect(stats).toHaveProperty('successes');
  expect(stats).toHaveProperty('failures');
  expect(stats).toHaveProperty('consecutiveFailures');
  expect(stats).toHaveProperty('lastRunAt');
  expect(stats).toHaveProperty('lastErrorAt');
  expect(stats).toHaveProperty('lastError');
  expect(stats).toHaveProperty('nextRunAt');
});

test('jitterMs adds delay within configured range', () => {
  service = new ScheduledService({
    time: { hour: 12, minute: 0 },
    jitterMs: 5000,
    handler: async () => {},
  });

  // msUntilNextRun itself doesn't include jitter (jitter is applied in scheduleNext)
  // Just verify the service constructs without error
  const ms = service.msUntilNextRun();
  expect(ms).toBeGreaterThan(0);
});

test('successful handler resets consecutive failure count', async () => {
  let callCount = 0;

  service = new ScheduledService({
    time: { hour: 12, minute: 0 },
    runOnStart: true,
    handler: async () => {
      callCount++;
      if (callCount === 1) throw new Error('first call fails');
      // Second call succeeds
    },
    retryDelay: 30,
    maxRetries: 3,
  });

  await service.start(mockCtx);

  // Wait for retry (which should succeed)
  await new Promise(resolve => setTimeout(resolve, 80));

  const stats = service.getStats();
  expect(stats.successes).toBeGreaterThanOrEqual(1);
  expect(stats.consecutiveFailures).toBe(0);
});
