/**
 * Heartbeat Service
 *
 * Runs a handler on a periodic interval with retry on failure.
 * Extracted from decisive_redux/brain and agentdispatch/brain patterns.
 */

import type { Service, ServiceContext } from '../service';

export interface HeartbeatConfig {
  /** Interval between heartbeats in ms. Default: 30 minutes */
  interval?: number;
  /** Retry delay on failure in ms. Default: 30 seconds */
  retryDelay?: number;
  /** Max consecutive failures before backing off. Default: 5 */
  maxRetries?: number;
  /** The heartbeat handler function */
  handler: (ctx: ServiceContext) => void | Promise<void>;
  /** Run handler immediately on start. Default: true */
  runOnStart?: boolean;
}

export class HeartbeatService implements Service {
  readonly name = 'heartbeat';

  private config: Required<Omit<HeartbeatConfig, 'handler'>> & Pick<HeartbeatConfig, 'handler'>;
  private timer: ReturnType<typeof setInterval> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private ctx: ServiceContext | null = null;
  private running = false;
  private activeRun: Promise<void> | null = null;
  private stats = {
    runs: 0,
    successes: 0,
    failures: 0,
    consecutiveFailures: 0,
    lastRunAt: null as string | null,
    lastErrorAt: null as string | null,
    lastError: null as string | null,
  };

  constructor(config: HeartbeatConfig) {
    this.config = {
      interval: 30 * 60 * 1000,
      retryDelay: 30 * 1000,
      maxRetries: 5,
      runOnStart: true,
      ...config,
    };
  }

  async start(ctx: ServiceContext): Promise<void> {
    this.ctx = ctx;
    this.running = true;

    if (this.config.runOnStart) {
      await this.runHeartbeat();
    }

    this.timer = setInterval(() => this.runHeartbeat(), this.config.interval);
    console.log(`[heartbeat] Started — interval ${this.config.interval / 1000}s`);
  }

  async stop(): Promise<void> {
    this.running = false;

    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }

    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }

    // Give any in-flight handler a short grace window to finish so stop() is a
    // graceful-shutdown boundary, but never block shutdown on a stuck handler
    // (e.g. hung network I/O) — that would let the signal path's force-exit
    // timer fire and turn a clean shutdown into an exit-1 timeout. After the
    // grace the handler may still resolve in the background; the process is
    // shutting down anyway.
    if (this.activeRun) {
      await Promise.race([
        this.activeRun.catch(() => {}),
        new Promise<void>((r) => setTimeout(r, 1000)),
      ]);
    }

    console.log('[heartbeat] Stopped');
  }

  getStats(): Record<string, unknown> {
    return { ...this.stats };
  }

  private async runHeartbeat(): Promise<void> {
    if (!this.running || !this.ctx) return;
    // Prevent overlap: if a previous run (or its scheduled retry) is still in
    // flight, skip this tick. The next interval will try again.
    if (this.activeRun) return;

    this.stats.runs++;
    this.stats.lastRunAt = new Date().toISOString();

    const runPromise = (async () => {
      try {
        await this.config.handler(this.ctx!);
        this.stats.successes++;
        this.stats.consecutiveFailures = 0;
      } catch (err) {
        if (!this.running) return;
        this.stats.failures++;
        this.stats.consecutiveFailures++;
        this.stats.lastErrorAt = new Date().toISOString();
        this.stats.lastError = String(err);

        console.error(`[heartbeat] Failed (${this.stats.consecutiveFailures}/${this.config.maxRetries}):`, err);

        // Schedule retry if under max retries. Track the timer so stop() can
        // cancel it instead of leaking a handler invocation after shutdown.
        if (this.stats.consecutiveFailures < this.config.maxRetries) {
          this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            void this.runHeartbeat();
          }, this.config.retryDelay);
        } else {
          console.error('[heartbeat] Max retries reached — waiting for next scheduled interval');
          this.stats.consecutiveFailures = 0; // Reset for next interval
        }
      }
    })();

    this.activeRun = runPromise;
    try {
      await runPromise;
    } finally {
      if (this.activeRun === runPromise) this.activeRun = null;
    }
  }
}
