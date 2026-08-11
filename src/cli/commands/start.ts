/**
 * agent start — Start the agent defined in agent.config.ts
 *
 * Options:
 *   --foreground    Run in foreground (no pm2/launchd, for debugging)
 *   --worktree       Isolate this agent per git worktree (derive an 8-char
 *                    suffix from the cwd). Overrides worktree mode in
 *                    agent.config.ts.
 */

import { resolve, basename } from 'path';
import { agentStart, agentStatus } from '../../api';
import { loadConfig, toAgentStartConfig } from '../../config';
import { getPlatform } from '../../platform';
import { parseArgs } from '../util';

export async function cmdStart(args: string[]) {
  const { flags } = parseArgs(args);
  const foreground = flags['foreground'] === true || flags['f'] === true;
  const worktreeFlag = flags['worktree'] === true;
  const worktreeOpt = worktreeFlag ? { worktree: true } : undefined;

  const config = await loadConfig(undefined, worktreeOpt);

  if (foreground) {
    // Run inline — import and start directly
    const { createAgent } = await import('../../agent');
    const agent = createAgent(config);
    await agent.start();
    return; // Agent keeps running
  }

  // Check if already running
  try {
    const existing = await agentStatus(config.name);
    if (existing.state === 'online') {
      // Warn on the classic cross-worktree collision: same name, different
      // directory. Worktree mode gives each worktree a unique identity.
      if (existing.workingDirectory && resolve(existing.workingDirectory) !== resolve(process.cwd())) {
        console.warn(`WARNING: "${config.name}" is already running from ${existing.workingDirectory}.`);
        console.warn(`  This differs from the current directory (${process.cwd()}).`);
        console.warn(`  Enable worktree mode (worktree: true in agent.config.ts, or --worktree) to isolate per worktree.`);
      }
      console.log(`${config.name} is already running. Use "agent restart" to restart.`);
      return;
    }
  } catch {
    // Not found — proceed to start
  }

  const startConfig = toAgentStartConfig(config);
  const handle = await agentStart(startConfig);

  console.log(`${config.name} started`);
  console.log(`  PID: ${handle.pid > 0 ? handle.pid : 'pending'}`);
  console.log(`  Port: ${config.port ?? 'none'}`);
  console.log(`  Platform: ${handle.platform}`);
  if (config.port) {
    console.log(`  Health: http://localhost:${config.port}/health`);
  }
  if (worktreeFlag && !config.worktree) {
    console.warn('  Tip: set `worktree: true` in agent.config.ts so stop/restart/logs/health/remove');
    console.warn('       resolve this identity automatically, or pass --worktree to each command.');
  }
}