import { test, expect, afterEach } from 'bun:test';
import { HeartbeatService } from './heartbeat';
import type { ServiceContext } from '../service';

const ctx = { agentName: 'test', server: {} } as unknown as ServiceContext;
const services: HeartbeatService[] = [];

afterEach(async () => {
  for (const s of services.splice(0)) {
    try { await s.stop(); } catch {}
  }
});

test('runs the handler on start when runOnStart is true', async () => {
  let ran = 0;
  const s = new HeartbeatService({
    interval: 600000,
    runOnStart: true,
    handler: async () => { ran++; },
  });
  services.push(s);
  await s.start(ctx);
  expect(ran).toBe(1);
  expect(s.getStats().runs).toBe(1);
  expect(s.getStats().successes).toBe(1);
});

test('does not overlap a slow handler with subsequent interval ticks', async () => {
  let concurrent = 0;
  let maxConcurrent = 0;
  let resolveFirst!: () => void;
  const firstRun = new Promise<void>((r) => { resolveFirst = r; });
  let firstStarted = false;

  const s = new HeartbeatService({
    interval: 10, // very fast ticks
    runOnStart: false,
    handler: async () => {
      concurrent++;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      if (!firstStarted) {
        firstStarted = true;
        await firstRun; // block the first run only
      }
      concurrent--;
    },
  });
  services.push(s);

  await s.start(ctx);
  // Let several interval ticks fire while the first run is still blocked.
  await new Promise((r) => setTimeout(r, 60));
  resolveFirst();
  await s.stop();

  // Without the activeRun guard, ticks would have piled up and run
  // concurrently, producing maxConcurrent > 1.
  expect(maxConcurrent).toBe(1);
});

test('stop awaits an in-flight handler (graceful shutdown boundary)', async () => {
  let handlerStarted = false;
  let resolveHandler!: () => void;
  const handlerDone = new Promise<void>((r) => { resolveHandler = r; });
  let handlerCompleted = false;

  const s = new HeartbeatService({
    interval: 5,
    runOnStart: false,
    handler: async () => {
      handlerStarted = true;
      await handlerDone;
      handlerCompleted = true;
    },
  });
  services.push(s);

  await s.start(ctx);
  await new Promise((r) => setTimeout(r, 25)); // let an interval tick start the handler
  expect(handlerStarted).toBe(true);
  expect(handlerCompleted).toBe(false);

  let stopResolved = false;
  const stopP = s.stop().then(() => { stopResolved = true; });
  await new Promise((r) => setTimeout(r, 30));
  // stop() must still be waiting on the in-flight handler.
  expect(stopResolved).toBe(false);

  resolveHandler();
  await stopP;
  expect(handlerCompleted).toBe(true);
});

test('stop does not block shutdown on a stuck handler (bounded grace)', async () => {
  // A handler that never resolves must not keep stop() (and thus the signal
  // path's force-exit timer) waiting indefinitely — stop() returns after a
  // short grace so a clean shutdown isn't turned into an exit-1 timeout.
  const s = new HeartbeatService({
    interval: 5,
    runOnStart: false,
    handler: async () => {
      // Never resolves.
      await new Promise<void>(() => {});
    },
  });
  services.push(s);

  await s.start(ctx);
  await new Promise((r) => setTimeout(r, 25)); // let a tick start the handler

  const stopStart = Date.now();
  await s.stop();
  const elapsed = Date.now() - stopStart;
  // Returns within a bounded window (~1s grace + slack), well under the 5s
  // force-exit timer that would otherwise fire.
  expect(elapsed).toBeLessThan(2500);
});

test('clears a pending retry on stop so the failure count does not climb', async () => {
  let runs = 0;
  const s = new HeartbeatService({
    interval: 600000,
    retryDelay: 15,
    maxRetries: 5,
    runOnStart: true,
    handler: async () => { runs++; throw new Error('boom'); },
  });
  services.push(s);

  await s.start(ctx); // runOnStart runs once, fails, schedules a retry in 15ms
  expect(runs).toBe(1);
  expect(s.getStats().consecutiveFailures).toBe(1);

  await s.stop(); // must cancel the pending retry timer

  // Wait well past the retry delay; the retry must NOT fire.
  await new Promise((r) => setTimeout(r, 80));
  expect(runs).toBe(1);
  expect(s.getStats().consecutiveFailures).toBe(1);
});

test('retries the handler on failure when not stopped', async () => {
  let runs = 0;
  const s = new HeartbeatService({
    interval: 600000,
    retryDelay: 15,
    maxRetries: 5,
    runOnStart: true,
    handler: async () => {
      runs++;
      if (runs < 3) throw new Error('boom');
    },
  });
  services.push(s);

  await s.start(ctx);
  // Wait for the scheduled retry(s) to fire.
  await new Promise((r) => setTimeout(r, 80));
  expect(runs).toBe(3);
  expect(s.getStats().successes).toBe(1);
  expect(s.getStats().failures).toBe(2);
  expect(s.getStats().consecutiveFailures).toBe(0);
});
