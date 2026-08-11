/**
 * Agent Configuration (v2 — Platform-Agnostic)
 *
 * Defines the agent.config.ts format and loader.
 * Each project creates an agent.config.ts in its root
 * with a default export from defineAgent().
 *
 * v2 changes: Platform-agnostic process config fields.
 * Old pm2-specific fields (autorestart, max_restarts, etc.) are
 * renamed to match the library API (restart, maxRestarts, etc.).
 */

import { existsSync } from 'fs';
import { createHash } from 'crypto';
import { join, resolve } from 'path';
import type { AgentConfig } from './agent';
import type { AgentStartConfig } from './platform/interface';

// ─── Types ──────────────────────────────────────────────

export interface AgentProcessConfig {
  /** Auto-restart on crash. Default: true */
  restart?: boolean;
  /** Maximum number of restarts. Default: 10 */
  maxRestarts?: number;
  /** Backoff delay between restarts (ms). Default: 1000 */
  restartBackoff?: number;
  /** Restart if memory exceeds this (e.g. '500M'). */
  maxMemory?: string;
}

export interface AgentDefinition extends AgentConfig {
  /** Custom entrypoint script (for wrapping existing daemons). */
  entrypoint?: string;
  /** Process management options. */
  process?: AgentProcessConfig;
  /**
   * Worktree isolation. By default an agent is identified only by its name,
   * so two git worktrees of the same project collide (same lock file, same
   * service label, same logs, same port). When enabled, an 8-char suffix is
   * derived from the config directory path, so each worktree gets a distinct
   * identity `<name>-<suffix>` everywhere (service labels, lock files, log
   * files, fleet listings, and a distinct port).
   */
  worktree?: boolean;
}

// ─── Worktree Identity ───────────────────────────────────

/**
 * Derive a stable 8-char hex suffix from a directory path. Two worktrees of
 * the same project resolve to different suffixes, so their agents don't
 * collide on locks, service labels, logs, or ports.
 */
export function worktreeSuffix(cwd: string): string {
  return createHash('sha256').update(resolve(cwd)).digest('hex').slice(0, 8);
}

/**
 * Compute the effective agent identity for the given name.
 * - `worktree` falsy → returns `name` unchanged.
 * - `worktree` true  → returns `<name>-<suffix(cwd)>`.
 */
export function agentKey(name: string, cwd?: string, worktree?: boolean): string {
  if (!worktree) return name;
  return `${name}-${worktreeSuffix(cwd ?? process.cwd())}`;
}

/**
 * Derive a deterministic port offset in [0, 1000) from the worktree suffix, so
 * two worktrees sharing one agent.config.ts bind distinct ports. The window is
 * deliberately small (1000) to keep worktree-derived ports near the configured
 * base port and easy to reason about; callers needing collision-free isolation
 * across many worktrees should set an explicit `port` per worktree's config.
 */
function worktreePortOffset(suffix: string): number {
  return parseInt(createHash('sha256').update(suffix).digest('hex').slice(0, 8), 16) % 1000;
}

// ─── Factory ────────────────────────────────────────────

/**
 * Define an agent configuration. Use as the default export of agent.config.ts.
 *
 * @example
 * ```typescript
 * // agent.config.ts
 * import { defineAgent } from '@derivativelabs/agent-process';
 *
 * export default defineAgent({
 *   name: 'my-brain',
 *   port: 3051,
 *   services: [...],
 *   process: { restart: true, maxMemory: '500M' },
 *   worktree: true, // isolate per git worktree
 * });
 * ```
 */
export function defineAgent(config: AgentDefinition): AgentDefinition {
  return config;
}

// ─── Loader ─────────────────────────────────────────────

const CONFIG_FILENAMES = ['agent.config.ts', 'agent.config.js', 'agent.config.mjs'];

export interface LoadConfigOptions {
  /** Override worktree isolation from the CLI (e.g. --worktree). */
  worktree?: boolean;
}

/**
 * Find and load agent.config.ts from a directory.
 * Searches for agent.config.{ts,js,mjs} in the given directory.
 *
 * When worktree isolation is enabled (via the config's `worktree` field or the
 * `options.worktree` override), the returned `name` is the suffixed identity
 * so it flows through `toAgentStartConfig` into platform labels, lock files,
 * and log files.
 *
 * When the process is launched by a platform manager (launchd/systemd/pm2), it
 * sets `AGENT_NAME` and `AGENT_PORT` in the child environment; `loadConfig`
 * honors those as authoritative overrides so the in-process agent locks under
 * the exact identity the installer chose, even if the working directory drifts.
 */
export async function loadConfig(cwd?: string, options?: LoadConfigOptions): Promise<AgentDefinition> {
  const dir = resolve(cwd || process.cwd());

  for (const filename of CONFIG_FILENAMES) {
    const configPath = join(dir, filename);
    if (existsSync(configPath)) {
      const mod = await import(configPath);
      const config = mod.default;
      if (!config || !config.name) {
        throw new Error(`${configPath}: default export must be a valid agent config with a 'name' field`);
      }

      const result: AgentDefinition = { ...config };
      const worktreeMode = options?.worktree !== undefined ? options.worktree : config.worktree;

      if (process.env.AGENT_PROCESS_DAEMON === '1' && process.env.AGENT_NAME) {
        // Daemon side: the platform manager set the exact identity to use. The
        // AGENT_PROCESS_DAEMON sentinel (set in toAgentStartConfig's env block)
        // gates this so an interactive shell with a stray AGENT_NAME export can
        // never silently override the agent.config.ts name.
        result.name = process.env.AGENT_NAME;
      } else if (worktreeMode) {
        // Install/CLI side: derive the suffixed identity from this directory.
        const suffix = worktreeSuffix(dir);
        result.name = `${config.name}-${suffix}`;
        // Port isolation: two worktrees sharing one agent.config.ts would
        // otherwise contend for the same listening socket. Offset the port by
        // a deterministic value hashed from the same suffix so each worktree
        // binds a distinct port, wrapped into the valid non-privileged TCP
        // range [1024, 65535] so a high base port (e.g. 65000) plus the offset
        // never overflows into an invalid port. The 1000-wide offset window is
        // a best-effort heuristic for the common 2-3 worktree case; for many
        // worktrees set an explicit `port` per worktree's agent.config.ts.
        // (Skipped when the daemon side already pinned the port via AGENT_PORT.)
        if (typeof config.port === 'number' && config.port > 0) {
          const offset = worktreePortOffset(suffix);
          const range = 65535 - 1024 + 1;
          const base = Math.max(config.port, 1024);
          result.port = 1024 + ((base - 1024 + offset) % range);
        }
      }

      if (process.env.AGENT_PROCESS_DAEMON === '1' && process.env.AGENT_PORT) {
        const port = parseInt(process.env.AGENT_PORT, 10);
        if (!isNaN(port)) result.port = port;
      }

      return result;
    }
  }

  throw new Error(
    `No agent config found in ${dir}. Create one of: ${CONFIG_FILENAMES.join(', ')}`
  );
}

/**
 * Find the config file path without loading it.
 * Returns null if no config file exists.
 */
export function findConfigPath(cwd?: string): string | null {
  const dir = resolve(cwd || process.cwd());
  for (const filename of CONFIG_FILENAMES) {
    const configPath = join(dir, filename);
    if (existsSync(configPath)) {
      return configPath;
    }
  }
  return null;
}

// ─── Converters ─────────────────────────────────────────

/**
 * Convert an AgentDefinition to an AgentStartConfig for the library API.
 * This bridges the config file format with the platform abstraction.
 */
export function toAgentStartConfig(config: AgentDefinition): AgentStartConfig {
  const script = config.entrypoint ?? findConfigPath() ?? '';

  return {
    name: config.name,
    script,
    port: config.port,
    interpreter: 'bun',
    env: {
      AGENT_NAME: config.name,
      ...(config.port ? { AGENT_PORT: String(config.port) } : {}),
      AGENT_CONFIG_DIR: process.cwd(),
      // Sentinel: marks this process as a platform-launched daemon so loadConfig
      // knows the AGENT_NAME/AGENT_PORT env vars were set by the installer and
      // are safe to honor. Interactive CLI use never sets this, so a user who
      // happens to `export AGENT_NAME=...` in their shell cannot silently
      // override their agent.config.ts name.
      AGENT_PROCESS_DAEMON: '1',
    },
    workingDirectory: process.cwd(),
    restart: config.process?.restart ?? true,
    maxMemory: config.process?.maxMemory,
    maxRestarts: config.process?.maxRestarts ?? 10,
    restartBackoff: config.process?.restartBackoff ?? 1000,
  };
}
