/**
 * Agent Lifecycle Management
 *
 * Handles PID locking, signal handling, and graceful shutdown.
 * Extracted from decisive_redux/brain and agentbootup daemon patterns.
 */

import { execSync } from 'child_process';
import fs from 'fs';
import path from 'path';

// ─── PID Lock ───────────────────────────────────────────────

export interface ProcessLock {
  lockFile: string;
  pid: number;
  acquiredAt: string;
}

export interface LockOptions {
  /** Directory for lock files. Defaults to ~/.dundas/locks/ */
  lockDir?: string;
  /** Lock file name. Defaults to {agentName}.lock */
  lockName?: string;
}

function defaultLockDir(): string {
  const home = process.env.HOME || process.env.USERPROFILE || '/tmp';
  return path.join(home, '.dundas', 'locks');
}

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Get the elapsed uptime of a running process in seconds via `ps -o etime=`.
 * Returns null if it cannot be determined (e.g. on platforms without `ps`).
 * Uses elapsed time rather than a wall-clock start time so the comparison is
 * independent of the system timezone and of how `Date.parse` interprets the
 * locale-formatted `lstart` string.
 */
function getProcessUptimeSeconds(pid: number): number | null {
  try {
    const etime = execSync(`ps -p ${pid} -o etime=`, { encoding: 'utf-8', timeout: 5000 }).trim();
    return parseEtimeSeconds(etime);
  } catch {
    return null;
  }
}

/**
 * Parse a `ps etime` value (`[[dd-]hh:]mm:ss`) into seconds.
 * Returns null for an unparseable value.
 */
function parseEtimeSeconds(etime: string): number | null {
  let days = 0;
  let rest = etime;
  if (rest.includes('-')) {
    const [d, r] = rest.split('-');
    days = parseInt(d, 10);
    rest = r;
  }
  const parts = rest.split(':').map((n) => parseInt(n, 10));
  if (parts.some((n) => isNaN(n))) return null;
  let hh = 0, mm = 0, ss = 0;
  if (parts.length === 3) [hh, mm, ss] = parts;
  else if (parts.length === 2) [mm, ss] = parts;
  else if (parts.length === 1) [ss] = parts;
  else return null;
  return days * 86400 + hh * 3600 + mm * 60 + ss;
}

/**
 * Returns true if the process currently running at `pid` is *younger* than the
 * lock (i.e. it started after the lock was acquired), which means the PID was
 * recycled after the original holder died and the lock is safe to reclaim.
 * Returns false (conservative — do not reclaim) when the uptime can't be
 * determined, so a failed `ps` lookup on a non-Unix host never clobbers a live
 * agent's lock.
 */
function isProcessYoungerThanLock(pid: number, acquiredAtIso: string): boolean {
  const uptime = getProcessUptimeSeconds(pid);
  if (uptime === null) return false; // conservative: can't verify, don't reclaim
  const acquiredMs = Date.parse(acquiredAtIso);
  if (isNaN(acquiredMs)) return false;
  const lockAgeSec = (Date.now() - acquiredMs) / 1000;
  if (lockAgeSec < 0) return false; // clock moved backwards; be safe
  const SKEW_SEC = 3; // tolerate measurement jitter so a genuine holder is never reclaimed
  return uptime < lockAgeSec - SKEW_SEC;
}

export function acquireLock(agentName: string, options: LockOptions = {}): ProcessLock | null {
  const lockDir = options.lockDir || defaultLockDir();
  const lockName = options.lockName || `${agentName}.lock`;
  const lockFile = path.join(lockDir, lockName);

  // Ensure lock directory exists
  if (!fs.existsSync(lockDir)) {
    fs.mkdirSync(lockDir, { recursive: true });
  }

  // Check existing lock
  if (fs.existsSync(lockFile)) {
    try {
      const existing: ProcessLock = JSON.parse(fs.readFileSync(lockFile, 'utf-8'));

      if (isProcessRunning(existing.pid)) {
        // The PID is alive, but it could be a recycled PID: the original holder
        // died and the OS reused its PID for an unrelated process. If the
        // process now running at that PID is younger than the lock, the PID was
        // recycled and the stale lock is safe to reclaim.
        if (existing.acquiredAt && isProcessYoungerThanLock(existing.pid, existing.acquiredAt)) {
          // PID recycled after lock was acquired — clear stale lock
          fs.unlinkSync(lockFile);
        } else {
          return null; // Another instance is genuinely running
        }
      } else {
        // Stale lock — remove it
        fs.unlinkSync(lockFile);
      }
    } catch {
      // Corrupt lock file — remove it
      fs.unlinkSync(lockFile);
    }
  }

  const lock: ProcessLock = {
    lockFile,
    pid: process.pid,
    acquiredAt: new Date().toISOString(),
  };

  fs.writeFileSync(lockFile, JSON.stringify(lock, null, 2), { mode: 0o600 });
  return lock;
}

export function releaseLock(lock: ProcessLock): void {
  try {
    if (fs.existsSync(lock.lockFile)) {
      fs.unlinkSync(lock.lockFile);
    }
  } catch {
    // Best-effort cleanup
  }
}

// ─── Signal Handling ────────────────────────────────────────

export interface SignalCallbacks {
  onShutdown: () => void | Promise<void>;
  onRestart?: () => void | Promise<void>;
}

export interface SignalCleanup {
  remove: () => void;
}

export function setupSignals(callbacks: SignalCallbacks, options: { forceExitMs?: number } = {}): SignalCleanup {
  const forceExitMs = options.forceExitMs ?? 5000;
  let shutdownInitiated = false;

  const handleShutdown = (signal: string) => {
    if (shutdownInitiated) return; // Prevent double-shutdown
    shutdownInitiated = true;

    console.log(`[agent-process] Received ${signal} — shutting down`);
    const result = callbacks.onShutdown();

    // Force exit if shutdown hangs
    const forceTimer = setTimeout(() => {
      console.error('[agent-process] Shutdown timeout — forcing exit');
      process.exit(1);
    }, forceExitMs);

    // Don't let the timer prevent exit
    if (forceTimer.unref) forceTimer.unref();

    const clearForceTimer = () => clearTimeout(forceTimer);

    // If onShutdown returns a promise, wait for it
    if (result && typeof (result as Promise<void>).then === 'function') {
      (result as Promise<void>)
        .then(() => { clearForceTimer(); process.exit(0); })
        .catch(() => { clearForceTimer(); process.exit(1); });
    } else {
      // Synchronous shutdown completed — disarm the force-exit timer so it
      // cannot fire later and spuriously kill the process, then exit cleanly.
      // Installing a signal handler suppresses Node's default SIGINT/SIGTERM
      // termination, so we must exit explicitly (otherwise a `() => void`
      // callback would leave the process running).
      clearForceTimer();
      process.exit(0);
    }
  };

  const sigtermHandler = () => handleShutdown('SIGTERM');
  const sigintHandler = () => handleShutdown('SIGINT');
  const sigusr1Handler = () => {
    if (callbacks.onRestart) {
      console.log('[agent-process] Received SIGUSR1 — restarting');
      callbacks.onRestart();
    }
  };

  process.on('SIGTERM', sigtermHandler);
  process.on('SIGINT', sigintHandler);
  process.on('SIGUSR1', sigusr1Handler);

  return {
    remove() {
      process.off('SIGTERM', sigtermHandler);
      process.off('SIGINT', sigintHandler);
      process.off('SIGUSR1', sigusr1Handler);
    },
  };
}
