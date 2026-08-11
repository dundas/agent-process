/**
 * Platform Factory
 *
 * Returns the correct ProcessManager implementation based on the current platform.
 * Lazy-imports platform implementations to avoid loading unused code.
 */

import { getPlatform } from './detect';
import type { ProcessManager, Platform } from './interface';

// Re-export all types and detection utilities
export * from './interface';
export { getPlatform, isWSL, resolveBunPath, buildServicePath } from './detect';

/**
 * Cached ProcessManager instance. The platform managers are stateless (they
 * shell out to launchctl/systemctl/pm2), so a single instance can be reused
 * across every library API call instead of re-detecting the platform and
 * re-instantiating (and re-importing) the manager on each call.
 */
let cachedManager: ProcessManager | null = null;

/**
 * Get the ProcessManager implementation for the current platform.
 *
 * - darwin → LaunchdManager
 * - linux (non-WSL) → SystemdManager
 * - windows/WSL → PM2Manager
 */
export async function getProcessManager(): Promise<ProcessManager> {
  if (cachedManager) return cachedManager;

  const platform: Platform = getPlatform();
  let manager: ProcessManager;

  switch (platform) {
    case 'launchd': {
      const { LaunchdManager } = await import('./launchd');
      manager = new LaunchdManager();
      break;
    }
    case 'systemd': {
      const { SystemdManager } = await import('./systemd');
      manager = new SystemdManager();
      break;
    }
    case 'pm2': {
      const { PM2Manager } = await import('./pm2');
      manager = new PM2Manager();
      break;
    }
    default:
      throw new Error(`Unsupported platform: ${platform}`);
  }

  cachedManager = manager;
  return manager;
}
