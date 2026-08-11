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
 * Get the start time of a running process as a human-readable date string.
 * Returns null if it cannot be determined (e.g. on platforms without `ps`).
 */
function getProcessStartTime(pid: number): string | null {
  try {
    return execSync(`ps -p ${pid} -o lstart=`, { encoding: 'utf-8', timeout: 5000 }).trim();
  } catch {
    return null;
  }
}

/**
 * Returns true if the process identified by `pid` started at or before the
 * given ISO timestamp (allowing for a small clock skew). Returns true
 * (conservative) when the start time cannot be determined, so we never
 * accidentally clobber a live agent's lock due to a failed `ps` lookup.
 */
function isProcessStartedBefore(pid: number, sinceIso: string): boolean {
  const startTime = getProcessStartTime(pid);
  if (!startTime) return true; // conservative: assume it's the original holder
  const startMs = Date.parse(startTime);
  const sinceMs = Date.parse(sinceIso);
  if (isNaN(startMs) || isNaN(sinceMs)) return true; // conservative
  return startMs <= sinceMs + 2000; // 2s skew tolerance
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
        // died and the OS reused its PID for an unrelated process. Verify the
        // running process started before the lock was acquired; if it started
        // after, the PID was recycled and the lock is safe to reclaim.
        if (existing.acquiredAt && !isProcessStartedBefore(existing.pid, existing.acquiredAt)) {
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
      // cannot fire later and spuriously kill the process.
      clearForceTimer();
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
