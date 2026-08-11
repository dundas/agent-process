import { test, expect, afterEach } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawn } from 'child_process';
import { acquireLock, releaseLock, setupSignals, type LockOptions } from './lifecycle';

function tempLockDir(): string {
  return mkdtempSync(join(tmpdir(), 'agent-lock-'));
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

function lockOpts(dir: string, name: string): LockOptions {
  return { lockDir: dir, lockName: `${name}.lock` };
}

// ─── Signal Handling ───────────────────────────────────────

test('setupSignals registers handlers and remove() cleans them all up', () => {
  const before = process.listenerCount('SIGINT');
  const cleanup = setupSignals({ onShutdown: () => {} });
  expect(process.listenerCount('SIGINT')).toBe(before + 1);
  expect(process.listenerCount('SIGTERM')).toBeGreaterThanOrEqual(1);
  expect(process.listenerCount('SIGUSR1')).toBeGreaterThanOrEqual(1);
  cleanup.remove();
  expect(process.listenerCount('SIGINT')).toBe(before);
});

test('setupSignals does not accumulate listeners across multiple setups', () => {
  const before = process.listenerCount('SIGINT');
  const a = setupSignals({ onShutdown: () => {} });
  const b = setupSignals({ onShutdown: () => {} });
  expect(process.listenerCount('SIGINT')).toBe(before + 2);
  a.remove();
  b.remove();
  expect(process.listenerCount('SIGINT')).toBe(before);
});

// ─── PID Lock: stale & live ─────────────────────────────────

test('acquireLock reclaims a stale lock (holder not running)', () => {
  const dir = tempLockDir();
  dirs.push(dir);
  const lockFile = join(dir, 'stale.lock');
  writeFileSync(lockFile, JSON.stringify({ lockFile, pid: 999999, acquiredAt: new Date().toISOString() }));

  const lock = acquireLock('stale', lockOpts(dir, 'stale'));
  expect(lock).not.toBeNull();
  expect(lock!.pid).toBe(process.pid);
  expect(existsSync(lockFile)).toBe(true);
  releaseLock(lock!);
});

test('acquireLock returns null when a live holder is genuinely running', () => {
  const dir = tempLockDir();
  dirs.push(dir);
  const lockFile = join(dir, 'live.lock');
  // Claim the lock is held by *this* process, acquired just now — it's running.
  writeFileSync(lockFile, JSON.stringify({
    lockFile,
    pid: process.pid,
    acquiredAt: new Date().toISOString(),
  }));

  const lock = acquireLock('live', lockOpts(dir, 'live'));
  expect(lock).toBeNull();
});

test('acquireLock reclaims a lock whose PID was recycled after acquisition', async () => {
  const dir = tempLockDir();
  dirs.push(dir);
  const lockFile = join(dir, 'recycled.lock');

  // Spawn a short-lived child whose PID we'll claim was "recycled".
  const child = spawn('sleep', ['3'], { stdio: 'ignore' });
  const childPid = child.pid!;
  // Give the OS a moment to register the child so `ps` can see its uptime.
  await new Promise((r) => setTimeout(r, 20));

  // Lock claims it was acquired 1 hour ago by this PID, but the PID's process
  // actually started seconds ago — i.e. the PID was recycled. Safe to reclaim.
  const longAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  writeFileSync(lockFile, JSON.stringify({ lockFile, pid: childPid, acquiredAt: longAgo }));

  const lock = acquireLock('recycled', lockOpts(dir, 'recycled'));
  expect(lock).not.toBeNull();
  expect(lock!.pid).toBe(process.pid);
  releaseLock(lock!);

  child.kill();
});

test('acquireLock is stable and writable for the current process', () => {
  const dir = tempLockDir();
  dirs.push(dir);
  const lock = acquireLock('fresh', lockOpts(dir, 'fresh'));
  expect(lock).not.toBeNull();
  const content = JSON.parse(readFileSync(lock!.lockFile, 'utf-8'));
  expect(content.pid).toBe(process.pid);
  expect(content.acquiredAt).toBeDefined();
  releaseLock(lock!);
  expect(existsSync(lock!.lockFile)).toBe(false);
});

// ─── setupSignals: synchronous shutdown must exit the process ──

test('setupSignals exits 0 after a synchronous onShutdown callback on SIGINT', async () => {
  // Installing a SIGINT handler suppresses Node's default termination, so a
  // synchronous `() => void` onShutdown must still call process.exit(0);
  // otherwise the process would hang until the force-exit timer kills it with
  // code 1. Spawn a child that wires up the handler and signals itself.
  const child = spawn(process.execPath, ['-e', `
    import { setupSignals } from './src/lifecycle.ts';
    setupSignals({ onShutdown: () => { console.log('sync-done'); } }, { forceExitMs: 500 });
    process.kill(process.pid, 'SIGINT');
  `], {
    stdio: ['ignore', 'pipe', 'pipe'],
    cwd: process.cwd(),
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  const code = await new Promise<number>((resolve) => {
    const t = setTimeout(() => { child.kill('SIGKILL'); resolve(-1); }, 4000);
    child.on('exit', (c) => { clearTimeout(t); resolve(c ?? -1); });
  });
  expect(code).toBe(0);
  expect(stdout).toContain('sync-done');
  expect(stderr).not.toContain('Shutdown timeout');
});
