import { dirname, join, posix, win32 } from 'node:path';

/** Overrides the config file location (tests and development). */
export const CONFIG_ENV = 'PRINTHUB_AGENT_CONFIG';

/**
 * The fixed per-OS location of `agent.json`, unless `PRINTHUB_AGENT_CONFIG` is set.
 * The file holds only `{ hubUrl, agentKey }` and is readable only by the service account (`install` sets that up).
 */
export function configFile(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const override = env[CONFIG_ENV];
  if (override) return override;
  switch (platform) {
    case 'win32':
      return win32.join(env.ProgramData || env.PROGRAMDATA || 'C:\\ProgramData', 'Printhub Agent', 'agent.json');
    case 'darwin':
      return posix.join('/Library/Application Support/Printhub Agent', 'agent.json');
    default:
      return posix.join('/etc/printhub-agent', 'agent.json');
  }
}

/**
 * The config path `install`, `uninstall` and `status` use: always the fixed per-OS location, whatever
 * `PRINTHUB_AGENT_CONFIG` says. Those commands run as admin or root and chown, lock down or delete the
 * config's directory, so they must never be pointed somewhere else.
 */
export function serviceConfigFile(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  return configFile({ ...env, [CONFIG_ENV]: undefined }, platform);
}

/**
 * Where the agent keeps print transfers: systemd's `STATE_DIRECTORY` (`/var/lib/printhub-agent`, from the unit's
 * `StateDirectory=`) when set, else the config file's directory (Windows and macOS: the service's data dir).
 */
export function dataDir(configPath: string, env: NodeJS.ProcessEnv = process.env): string {
  const state = env.STATE_DIRECTORY?.split(':')[0];
  return state || dirname(configPath);
}

/** Where print files are downloaded to, one file per transfer; emptied at startup. */
export function transfersDir(dir: string): string {
  return join(dir, 'transfers');
}
