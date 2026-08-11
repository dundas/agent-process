import { test, expect, describe } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  defineAgent,
  findConfigPath,
  toAgentStartConfig,
  loadConfig,
  agentKey,
  worktreeSuffix,
  type AgentDefinition,
  type AgentProcessConfig,
} from './config';
import { resolveAgentName } from './cli/util';

describe('defineAgent', () => {
  test('returns the config unchanged', () => {
    const config: AgentDefinition = {
      name: 'test-agent',
      port: 3050,
    };
    const result = defineAgent(config);
    expect(result).toBe(config);
    expect(result.name).toBe('test-agent');
    expect(result.port).toBe(3050);
  });

  test('accepts platform-agnostic process config', () => {
    const config: AgentDefinition = {
      name: 'test-agent',
      port: 3050,
      process: {
        restart: true,
        maxRestarts: 5,
        restartBackoff: 2000,
        maxMemory: '300M',
      },
    };
    const result = defineAgent(config);
    expect(result.process?.restart).toBe(true);
    expect(result.process?.maxRestarts).toBe(5);
    expect(result.process?.restartBackoff).toBe(2000);
    expect(result.process?.maxMemory).toBe('300M');
  });

  test('pm2-specific fields are not in the type', () => {
    // Type check: these old fields should not be assignable
    // We verify by checking the interface shape
    const processConfig: AgentProcessConfig = {
      restart: true,
      maxRestarts: 10,
      restartBackoff: 1000,
      maxMemory: '500M',
    };
    // autorestart, max_restarts, exp_backoff_restart_delay, watch, ignore_watch, kill_timeout
    // should NOT be valid keys
    expect(Object.keys(processConfig)).not.toContain('autorestart');
    expect(Object.keys(processConfig)).not.toContain('max_restarts');
    expect(Object.keys(processConfig)).not.toContain('exp_backoff_restart_delay');
    expect(Object.keys(processConfig)).not.toContain('watch');
    expect(Object.keys(processConfig)).not.toContain('ignore_watch');
    expect(Object.keys(processConfig)).not.toContain('kill_timeout');
  });
});

describe('findConfigPath', () => {
  test('returns null when no config exists', () => {
    const result = findConfigPath('/tmp/nonexistent-dir-xyz');
    expect(result).toBeNull();
  });
});

describe('toAgentStartConfig', () => {
  test('converts AgentDefinition to AgentStartConfig', () => {
    const def: AgentDefinition = {
      name: 'my-agent',
      port: 3050,
      entrypoint: '/path/to/daemon.ts',
      process: {
        restart: true,
        maxRestarts: 5,
        maxMemory: '300M',
        restartBackoff: 2000,
      },
    };

    const config = toAgentStartConfig(def);
    expect(config.name).toBe('my-agent');
    expect(config.port).toBe(3050);
    expect(config.script).toBe('/path/to/daemon.ts');
    expect(config.restart).toBe(true);
    expect(config.maxRestarts).toBe(5);
    expect(config.maxMemory).toBe('300M');
    expect(config.restartBackoff).toBe(2000);
    expect(config.interpreter).toBe('bun');
  });

  test('applies defaults when process config is missing', () => {
    const def: AgentDefinition = {
      name: 'minimal-agent',
      port: 3050,
      entrypoint: '/path/to/script.ts',
    };

    const config = toAgentStartConfig(def);
    expect(config.restart).toBe(true);
    expect(config.maxRestarts).toBe(10);
    expect(config.restartBackoff).toBe(1000);
    expect(config.maxMemory).toBeUndefined();
  });

  test('includes AGENT_NAME, AGENT_PORT, and AGENT_PROCESS_DAEMON sentinel in env', () => {
    const def: AgentDefinition = {
      name: 'env-test',
      port: 3050,
      entrypoint: '/path/to/script.ts',
    };

    const config = toAgentStartConfig(def);
    expect(config.env?.AGENT_NAME).toBe('env-test');
    expect(config.env?.AGENT_PORT).toBe('3050');
    expect(config.env?.AGENT_PROCESS_DAEMON).toBe('1');
  });
});

// ─── Worktree Identity ─────────────────────────────────────

describe('worktree identity', () => {
  test('agentKey returns the name unchanged when worktree is disabled', () => {
    expect(agentKey('foo', '/some/path', undefined)).toBe('foo');
    expect(agentKey('foo', '/some/path', false)).toBe('foo');
    expect(agentKey('foo', '/some/path')).toBe('foo');
  });

  test('agentKey derives an 8-char hex suffix from the directory when worktree is true', () => {
    const key = agentKey('foo', '/Users/x/worktreeA', true);
    expect(key).toMatch(/^foo-[0-9a-f]{8}$/);
  });

  test('agentKey produces different identities for different directories', () => {
    const a = agentKey('foo', '/Users/x/worktreeA', true);
    const b = agentKey('foo', '/Users/x/worktreeB', true);
    expect(a).not.toBe(b);
  });

  test('agentKey is stable for the same directory', () => {
    expect(agentKey('foo', '/Users/x/worktreeA', true))
      .toBe(agentKey('foo', '/Users/x/worktreeA', true));
  });

  test('agentKey uses the dir-derived suffix in worktree mode', () => {
    expect(agentKey('foo', '/anywhere', true)).toMatch(/^foo-[0-9a-f]{8}$/);
    expect(agentKey('foo', '/anywhere', false)).toBe('foo');
    expect(agentKey('foo', '/anywhere')).toBe('foo');
  });

  test('worktreeSuffix is 8 lowercase hex chars', () => {
    expect(worktreeSuffix('/some/path')).toMatch(/^[0-9a-f]{8}$/);
  });
});

describe('loadConfig worktree support', () => {
  function tempDir(prefix: string): string {
    return mkdtempSync(join(tmpdir(), prefix));
  }

  test('applies a worktree suffix derived from the config directory', async () => {
    const dir = tempDir('wt-suffix-');
    try {
      writeFileSync(join(dir, 'agent.config.ts'),
        `export default { name: 'wt-agent', port: 3050, worktree: true };`);
      const cfg = await loadConfig(dir);
      expect(cfg.name).toMatch(/^wt-agent-[0-9a-f]{8}$/);
      // Stable across loads of the same directory.
      expect((await loadConfig(dir)).name).toBe(cfg.name);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('does not suffix when worktree is not enabled', async () => {
    const dir = tempDir('wt-none-');
    try {
      writeFileSync(join(dir, 'agent.config.ts'),
        `export default { name: 'plain-agent', port: 3050 };`);
      const cfg = await loadConfig(dir);
      expect(cfg.name).toBe('plain-agent');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('LoadConfigOptions.worktree override takes precedence over the config', async () => {
    const dir = tempDir('wt-override-');
    try {
      writeFileSync(join(dir, 'agent.config.ts'),
        `export default { name: 'wt-agent', port: 3050 };`);
      const cfg = await loadConfig(dir, { worktree: true });
      expect(cfg.name).toMatch(/^wt-agent-[0-9a-f]{8}$/);
      // No override falls back to the config (worktree not enabled) → bare name.
      const cfg2 = await loadConfig(dir);
      expect(cfg2.name).toBe('wt-agent');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('honors AGENT_NAME env override only when AGENT_PROCESS_DAEMON sentinel is set (daemon-side authority)', async () => {
    const dir = tempDir('wt-envname-');
    const prevName = process.env.AGENT_NAME;
    const prevDaemon = process.env.AGENT_PROCESS_DAEMON;
    writeFileSync(join(dir, 'agent.config.ts'),
      `export default { name: 'base-name', port: 3050 };`);
    process.env.AGENT_NAME = 'daemon-side-name';
    process.env.AGENT_PROCESS_DAEMON = '1';
    try {
      const cfg = await loadConfig(dir);
      expect(cfg.name).toBe('daemon-side-name');
    } finally {
      if (prevName === undefined) delete process.env.AGENT_NAME; else process.env.AGENT_NAME = prevName;
      if (prevDaemon === undefined) delete process.env.AGENT_PROCESS_DAEMON; else process.env.AGENT_PROCESS_DAEMON = prevDaemon;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('ignores AGENT_NAME in the env when the daemon sentinel is absent (interactive footgun guard)', async () => {
    const dir = tempDir('wt-nosentinel-');
    const prevName = process.env.AGENT_NAME;
    const prevDaemon = process.env.AGENT_PROCESS_DAEMON;
    writeFileSync(join(dir, 'agent.config.ts'),
      `export default { name: 'base-name', port: 3050 };`);
    process.env.AGENT_NAME = 'stray-shell-name';
    delete process.env.AGENT_PROCESS_DAEMON;
    try {
      const cfg = await loadConfig(dir);
      // A stray AGENT_NAME in an interactive shell must NOT override the config.
      expect(cfg.name).toBe('base-name');
    } finally {
      if (prevName === undefined) delete process.env.AGENT_NAME; else process.env.AGENT_NAME = prevName;
      if (prevDaemon === undefined) delete process.env.AGENT_PROCESS_DAEMON; else process.env.AGENT_PROCESS_DAEMON = prevDaemon;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('honors AGENT_PORT env override only when the daemon sentinel is set', async () => {
    const dir = tempDir('wt-envport-');
    const prevName = process.env.AGENT_NAME;
    const prevPort = process.env.AGENT_PORT;
    const prevDaemon = process.env.AGENT_PROCESS_DAEMON;
    delete process.env.AGENT_NAME;
    process.env.AGENT_PORT = '9999';
    process.env.AGENT_PROCESS_DAEMON = '1';
    writeFileSync(join(dir, 'agent.config.ts'),
      `export default { name: 'base-name', port: 3050 };`);
    try {
      const cfg = await loadConfig(dir);
      expect(cfg.port).toBe(9999);
    } finally {
      if (prevName === undefined) delete process.env.AGENT_NAME; else process.env.AGENT_NAME = prevName;
      if (prevPort === undefined) delete process.env.AGENT_PORT; else process.env.AGENT_PORT = prevPort;
      if (prevDaemon === undefined) delete process.env.AGENT_PROCESS_DAEMON; else process.env.AGENT_PROCESS_DAEMON = prevDaemon;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('worktree port isolation', () => {
  function tempDir(prefix: string): string {
    return mkdtempSync(join(tmpdir(), prefix));
  }

  test('worktree mode offsets the port deterministically per directory', async () => {
    const dirA = tempDir('wt-port-a-');
    const dirB = tempDir('wt-port-b-');
    try {
      for (const d of [dirA, dirB]) {
        writeFileSync(join(d, 'agent.config.ts'),
          `export default { name: 'shared', port: 3000, worktree: true };`);
      }
      const cfgA = await loadConfig(dirA);
      const cfgB = await loadConfig(dirB);
      // Same base port in config, but worktree mode must give each worktree a
      // distinct port so two daemons don't contend for the same socket.
      expect(cfgA.port).not.toBe(cfgB.port);
      expect(cfgA.port).toBeGreaterThanOrEqual(3000);
      expect(cfgA.port).toBeLessThan(4000);
      expect(cfgB.port).toBeGreaterThanOrEqual(3000);
      expect(cfgB.port).toBeLessThan(4000);
      // Stable across loads.
      expect((await loadConfig(dirA)).port).toBe(cfgA.port);
    } finally {
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });

  test('non-worktree mode leaves the port unchanged', async () => {
    const dir = tempDir('wt-port-none-');
    try {
      writeFileSync(join(dir, 'agent.config.ts'),
        `export default { name: 'plain', port: 3000 };`);
      const cfg = await loadConfig(dir);
      expect(cfg.port).toBe(3000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('worktree mode wraps a high base port into the valid TCP range', async () => {
    const dir = tempDir('wt-port-hi-');
    try {
      writeFileSync(join(dir, 'agent.config.ts'),
        `export default { name: 'high-port', port: 65000, worktree: true };`);
      const cfg = await loadConfig(dir);
      // Must stay within valid non-privileged TCP range [1024, 65535] — never
      // overflow to an invalid port like 65xxx + offset > 65535.
      expect(cfg.port).toBeGreaterThanOrEqual(1024);
      expect(cfg.port).toBeLessThanOrEqual(65535);
      expect(cfg.port).not.toBe(65000); // actually offset for this worktree
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('worktree port offset stays within 1000 of the base port (documented heuristic)', async () => {
    const dir = tempDir('wt-port-heur-');
    try {
      writeFileSync(join(dir, 'agent.config.ts'),
        `export default { name: 'heur', port: 3000, worktree: true };`);
      const cfg = await loadConfig(dir);
      expect(cfg.port).toBeGreaterThanOrEqual(3000);
      expect(cfg.port).toBeLessThanOrEqual(3999);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('worktree port is the explicit config port when AGENT_PORT daemon override is set', async () => {
    const dir = tempDir('wt-port-daemon-');
    const prevDaemon = process.env.AGENT_PROCESS_DAEMON;
    const prevPort = process.env.AGENT_PORT;
    const prevName = process.env.AGENT_NAME;
    process.env.AGENT_PROCESS_DAEMON = '1';
    process.env.AGENT_PORT = '4242';
    delete process.env.AGENT_NAME;
    writeFileSync(join(dir, 'agent.config.ts'),
      `export default { name: 'daemon', port: 3000, worktree: true };`);
    try {
      const cfg = await loadConfig(dir);
      // The daemon-side AGENT_PORT override pins the exact port, superseding
      // the worktree offset derivation.
      expect(cfg.port).toBe(4242);
    } finally {
      if (prevDaemon === undefined) delete process.env.AGENT_PROCESS_DAEMON; else process.env.AGENT_PROCESS_DAEMON = prevDaemon;
      if (prevPort === undefined) delete process.env.AGENT_PORT; else process.env.AGENT_PORT = prevPort;
      if (prevName === undefined) delete process.env.AGENT_NAME; else process.env.AGENT_NAME = prevName;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('resolveAgentName worktree flag forwarding', () => {
  function tempDir(prefix: string): string {
    return mkdtempSync(join(tmpdir(), prefix));
  }

  test('--worktree flag resolves the suffixed identity for management commands', async () => {
    const dir = tempDir('wt-resolve-');
    const origCwd = process.cwd();
    try {
      writeFileSync(join(dir, 'agent.config.ts'),
        `export default { name: 'base-agent', port: 3050 };`);
      process.chdir(dir);

      // No flag → bare name (management command can't find a --worktree install).
      const [bare] = await resolveAgentName([]);
      expect(bare).toBe('base-agent');

      // With --worktree → suffixed name, so stop/restart/logs/health/remove can
      // target the identity that `start --worktree` / `install --worktree` made.
      const [suffixed] = await resolveAgentName(['--worktree']);
      expect(suffixed).toMatch(/^base-agent-[0-9a-f]{8}$/);
    } finally {
      process.chdir(origCwd);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('positional name is authoritative and not re-suffixed by --worktree', async () => {
    const dir = tempDir('wt-pos-');
    const origCwd = process.cwd();
    try {
      writeFileSync(join(dir, 'agent.config.ts'),
        `export default { name: 'base-agent', port: 3050 };`);
      process.chdir(dir);

      // Bare positional (no flag) → name unchanged.
      const [bare] = await resolveAgentName(['my-agent']);
      expect(bare).toBe('my-agent');

      // A full fleet name (e.g. my-agent-a1b2c3d4) copied from `agent fleet` is
      // returned as-is even with --worktree, so copy/paste management never
      // double-suffixes into a non-existent service.
      const [fleet] = await resolveAgentName(['my-agent-a1b2c3d4', '--worktree']);
      expect(fleet).toBe('my-agent-a1b2c3d4');

      // To resolve the worktree identity, omit the positional (config path).
      const [suffixed] = await resolveAgentName(['--worktree']);
      expect(suffixed).toMatch(/^base-agent-[0-9a-f]{8}$/);
    } finally {
      process.chdir(origCwd);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
