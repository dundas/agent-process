/**
 * agent install — Install the agent service config without starting it
 *
 * Creates the platform-native service configuration (plist/unit/pm2 config)
 * from the agent.config.ts in the current directory.
 */

import { loadConfig, toAgentStartConfig } from '../../config';
import { getProcessManager, getPlatform } from '../../platform';
import { parseArgs } from '../util';

export async function cmdInstall(args: string[]) {
  const { flags } = parseArgs(args);
  const worktreeFlag = flags['worktree'] === true;
  const worktreeOpt = worktreeFlag ? { worktree: true } : undefined;

  const config = await loadConfig(undefined, worktreeOpt);
  const startConfig = toAgentStartConfig(config);
  const manager = await getProcessManager();
  const platform = getPlatform();

  await manager.install(startConfig);

  console.log(`${config.name} installed (${platform})`);
  console.log(`  Run "agent start" to start the service.`);
  if (worktreeFlag && !config.worktree) {
    console.warn('  Tip: set `worktree: true` in agent.config.ts so stop/restart/logs/health/remove');
    console.warn('       resolve this identity automatically, or pass --worktree to each command.');
  }
}
