/**
 * Scheduled Service
 *
 * Runs a handler at a specific time of day with retry on failure.
 * Complements HeartbeatService (intervals) with time-of-day scheduling.
 *
 * Usage:
 *   new ScheduledService({
 *     time: { hour: 0, minute: 0 },  // midnight
 *     handler: async (ctx) => { ... },
 *   })
 */

import type { Service, ServiceContext } from '../service';

export interface ScheduledConfig {
  /** Time of day to run (24h format). Default: { hour: 0, minute: 0 } (midnight) */
  time?: { hour: number; minute: number };
  /** The scheduled task handler function */
  handler: (ctx: ServiceContext, signal: AbortSignal, controls: ScheduledControls) => void | Promise<void>;
  /** Run handler immediately on start (for first-run catch-up). Default: false */
  runOnStart?: boolean;
  /** Retry delay on failure in ms. Default: 5 minutes */
  retryDelay?: number;
  /** Max retries before waiting for next scheduled time. Default: 3 */
  maxRetries?: number;
  /** Random jitter in ms added before execution (prevents thundering herd). Default: 0 */
  jitterMs?: number;
}

export interface ScheduledControls {
  /** Request that this service stop without awaiting the handler's own promise. */
  stop(): void;
}

export class ScheduledService implements Service {
  readonly name = 'scheduled';

  private config: Required<Omit<ScheduledConfig, 'handler'>> & Pick<ScheduledConfig, 'handler'>;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private ctx: ServiceContext | null = null;
  private running = false;
  private activeGeneration: number | null = null;
  private generation = 0;
  private activeRun: Promise<void> | null = null;
  private activeAbortController: AbortController | null = null;
  private stats = {
    runs: 0,
    successes: 0,
    failures: 0,
    consecutiveFailures: 0,
    lastRunAt: null as string | null,
    lastErrorAt: null as string | null,
    lastError: null as string | null,
    nextRunAt: null as string | null,
  };

  constructor(config: ScheduledConfig) {
    const time = config.time ?? { hour: 0, minute: 0 };
    const retryDelay = config.retryDelay ?? 5 * 60 * 1000;
    const maxRetries = config.maxRetries ?? 3;
    const jitterMs = config.jitterMs ?? 0;
    if (!Number.isInteger(time.hour) || time.hour < 0 || time.hour > 23) {
      throw new Error('ScheduledService hour must be an integer from 0 to 23');
    }
    if (!Number.isInteger(time.minute) || time.minute < 0 || time.minute > 59) {
      throw new Error('ScheduledService minute must be an integer from 0 to 59');
    }
    if (!Number.isFinite(retryDelay) || retryDelay < 0) {
      throw new Error('ScheduledService retryDelay must be a finite non-negative number');
    }
    if (!Number.isInteger(maxRetries) || maxRetries < 0) {
      throw new Error('ScheduledService maxRetries must be a non-negative integer');
    }
    if (!Number.isFinite(jitterMs) || jitterMs < 0) {
      throw new Error('ScheduledService jitterMs must be a finite non-negative number');
    }
    this.config = {
      time,
      runOnStart: false,
      retryDelay,
      maxRetries,
      jitterMs,
      ...config,
    };
  }

  async start(ctx: ServiceContext): Promise<void> {
    if (this.running) {
      throw new Error('ScheduledService is already running');
    }
    if (this.activeRun) {
      throw new Error('ScheduledService cannot restart while a previous handler is still running');
    }
    const generation = ++this.generation;
    this.ctx = ctx;
    this.running = true;
    this.stats.consecutiveFailures = 0;

    if (this.config.runOnStart) {
      void this.runHandler(generation).then((cycleComplete) => {
        if (cycleComplete) this.scheduleNext(generation);
      });
    } else {
      this.scheduleNext(generation);
    }
    if (!this.running || generation !== this.generation) return;
    const { hour, minute } = this.config.time;
    console.log(`[scheduled] Started — target time ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`);
  }

  async stop(): Promise<void> {
    this.requestStop();

    // Public stop is an external graceful-shutdown boundary: dependencies must
    // remain available until active work has actually exited.
    if (this.activeRun) await this.activeRun.catch(() => {});

    console.log('[scheduled] Stopped');
  }

  private requestStop(): void {
    this.running = false;
    this.generation++;

    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.stats.nextRunAt = null;

    this.activeAbortController?.abort();
  }

  getStats(): Record<string, unknown> {
    return { ...this.stats };
  }

  /** Calculate milliseconds until the next occurrence of the configured time */
  msUntilNextRun(): number {
    const now = new Date();
    const target = new Date(now);
    target.setHours(this.config.time.hour, this.config.time.minute, 0, 0);

    // If target time already passed today, schedule for tomorrow
    if (target.getTime() <= now.getTime()) {
      target.setDate(target.getDate() + 1);
    }

    return target.getTime() - now.getTime();
  }

  private scheduleNext(generation = this.generation): void {
    if (!this.running || generation !== this.generation) return;

    const delay = this.msUntilNextRun();
    const jitter = this.config.jitterMs > 0
      ? Math.floor(Math.random() * this.config.jitterMs)
      : 0;
    const totalDelay = delay + jitter;

    const nextRun = new Date(Date.now() + totalDelay);
    this.stats.nextRunAt = nextRun.toISOString();

    this.timer = setTimeout(() => this.executeAndReschedule(generation), totalDelay);
  }

  private async executeAndReschedule(generation: number): Promise<void> {
    if (!this.running || generation !== this.generation) return;
    this.timer = null;

    const cycleComplete = await this.runHandler(generation);

    // A failed cycle owns its retry timer. Schedule the next daily run only
    // after success or retry exhaustion, so the chains cannot overlap.
    if (cycleComplete) this.scheduleNext(generation);
  }

  private async runHandler(generation: number): Promise<boolean> {
    if (!this.running || generation !== this.generation || !this.ctx || this.activeGeneration === generation) return false;
    this.activeGeneration = generation;
    this.stats.nextRunAt = null;

    this.stats.runs++;
    this.stats.lastRunAt = new Date().toISOString();

    let runPromise: Promise<void> | null = null;
    const abortController = new AbortController();
    this.activeAbortController = abortController;
    const controls: ScheduledControls = { stop: () => this.requestStop() };
    try {
      runPromise = Promise.resolve().then(() => (
        this.config.handler(this.ctx!, abortController.signal, controls)
      ));
      this.activeRun = runPromise;
      await runPromise;
      if (!this.running || generation !== this.generation) {
        this.stats.consecutiveFailures = 0;
        return false;
      }
      this.stats.successes++;
      this.stats.consecutiveFailures = 0;
      return true;
    } catch (err) {
      // Abort-driven rejection during an intentional stop is cancellation, not
      // a task failure. Generation invalidation also prevents any late retry.
      if (!this.running || generation !== this.generation) {
        this.stats.consecutiveFailures = 0;
        return false;
      }

      this.stats.failures++;
      this.stats.consecutiveFailures++;
      this.stats.lastErrorAt = new Date().toISOString();
      this.stats.lastError = String(err);

      console.error(
        `[scheduled] Failed (attempt ${this.stats.consecutiveFailures}/${this.config.maxRetries + 1}):`,
        err,
      );

      // Schedule retry if under max retries
      if (this.stats.consecutiveFailures <= this.config.maxRetries) {
        this.stats.nextRunAt = new Date(Date.now() + this.config.retryDelay).toISOString();
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          void this.runHandler(generation).then((cycleComplete) => {
            if (cycleComplete) this.scheduleNext(generation);
          });
        }, this.config.retryDelay);
        return false;
      } else {
        console.error('[scheduled] Max retries reached — waiting for next scheduled time');
        this.stats.consecutiveFailures = 0;
        return true;
      }
    } finally {
      if (this.activeRun === runPromise) {
        this.activeRun = null;
        this.activeGeneration = null;
      }
      if (this.activeAbortController === abortController) this.activeAbortController = null;
    }
  }
}
