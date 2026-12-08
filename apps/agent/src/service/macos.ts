import { rm, writeFile } from 'node:fs/promises';
import { dirname, posix } from 'node:path';
import {
  installFile,
  mkdirp,
  must,
  retry,
  writeConfigFile,
  type Exec,
  type InstallPlan,
  type ServiceManager,
  type ServiceState,
} from './common.js';

export const LABEL = 'com.printhub.agent';
export const MAC_INSTALL_DIR = '/usr/local/printhub-agent';
export const MAC_LOG_DIR = '/Library/Logs/Printhub Agent';
const PLIST_FILE = `/Library/LaunchDaemons/${LABEL}.plist`;
export const UPDATE_LABEL = 'com.printhub.agent.update';

/**
 * The one-off launchd job that runs `apply-update`: a job of its own, so it survives the agent's job being booted
 * out. Its plist lives in the root-only update dir (not LaunchDaemons), so it never runs again at boot.
 */
export function updatePlist(opts: { installDir: string; updateDir: string; logDir: string }): string {
  const log = xml(posix.join(opts.logDir, 'update.log'));
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${UPDATE_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(posix.join(opts.installDir, 'printhub-agent'))}</string>
    <string>apply-update</string>
    <string>--dir</string>
    <string>${xml(opts.updateDir)}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>LaunchOnlyOnce</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${log}</string>
  <key>StandardErrorPath</key>
  <string>${log}</string>
</dict>
</plist>
`;
}

const xml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * The LaunchDaemon: started at boot (no login needed) and kept alive. launchd throttles restarts to one per
 * 10 s by default; ThrottleInterval 5 brings a crashed agent back within 5 s. It runs as root, the service
 * account on macOS (creating a hidden system user needs dscl gymnastics for no gain: the config is 600 root).
 */
export function launchdPlist(opts: { installDir: string; logDir: string }): string {
  const log = xml(posix.join(opts.logDir, 'agent.log'));
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(posix.join(opts.installDir, 'printhub-agent'))}</string>
    <string>run</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xml(opts.installDir)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>ExitTimeOut</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${log}</string>
  <key>StandardErrorPath</key>
  <string>${log}</string>
</dict>
</plist>
`;
}

/** launchd on macOS: `/usr/local/printhub-agent`, LaunchDaemon `com.printhub.agent`. */
export function macosService(run: Exec, configPath: string): ServiceManager {
  const configDir = dirname(configPath);
  const target = `system/${LABEL}`;
  const updateDir = posix.join(configDir, 'update');
  const updatePlistFile = posix.join(updateDir, `${UPDATE_LABEL}.plist`);
  // bootstrap fails while the old instance is still being torn down
  const start = () => retry(() => must(run, 'launchctl', ['bootstrap', 'system', PLIST_FILE])).then(() => undefined);
  return {
    updateDir,
    installDir: MAC_INSTALL_DIR,
    logs: posix.join(MAC_LOG_DIR, 'agent.log'),
    privilegeHint: 'printhub-agent install needs root: run it with sudo',
    isPrivileged: async () => process.getuid?.() === 0,

    async install(plan: InstallPlan, opts: { start?: boolean } = {}) {
      await run('launchctl', ['bootout', target]); // an update: nothing to stop on a first install
      await mkdirp(MAC_INSTALL_DIR);
      await installFile(plan.executable, MAC_INSTALL_DIR, 'printhub-agent');
      await installFile(plan.go2rtc, MAC_INSTALL_DIR, 'go2rtc');
      // Files from a downloaded zip carry the quarantine flag; launchd would refuse to run them.
      await run('xattr', ['-dr', 'com.apple.quarantine', MAC_INSTALL_DIR]);
      await mkdirp(MAC_LOG_DIR);
      await mkdirp(configDir);
      await writeConfigFile(plan.configPath, plan); // root-owned, 600
      await writeFile(PLIST_FILE, launchdPlist({ installDir: MAC_INSTALL_DIR, logDir: MAC_LOG_DIR }), { mode: 0o644 });
      await run('launchctl', ['enable', target]);
      if (opts.start !== false) await start();
    },

    start,

    async startUpdate() {
      await mkdirp(updateDir, 0o700);
      await writeFile(updatePlistFile, updatePlist({ installDir: MAC_INSTALL_DIR, updateDir, logDir: MAC_LOG_DIR }), { mode: 0o644 });
      await run('launchctl', ['bootout', `system/${UPDATE_LABEL}`]); // one left from an earlier update
      await retry(() => must(run, 'launchctl', ['bootstrap', 'system', updatePlistFile]));
    },

    async endUpdate() {
      // Called last by apply-update, which runs in this very job: booting it out ends that process.
      await rm(updatePlistFile, { force: true }).catch(() => {});
      await run('launchctl', ['bootout', `system/${UPDATE_LABEL}`]);
    },

    async uninstall(purge: boolean) {
      await run('launchctl', ['bootout', target]);
      await run('launchctl', ['bootout', `system/${UPDATE_LABEL}`]);
      await rm(PLIST_FILE, { force: true });
      await rm(MAC_INSTALL_DIR, { recursive: true, force: true });
      if (purge) {
        await rm(configDir, { recursive: true, force: true });
        await rm(MAC_LOG_DIR, { recursive: true, force: true });
      }
    },

    async state(): Promise<ServiceState> {
      const r = await run('launchctl', ['print', target]);
      if (r.code !== 0) return 'not installed';
      return /^\s*state = running\s*$/m.test(r.stdout) ? 'running' : 'stopped';
    },
  };
}
