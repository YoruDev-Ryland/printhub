import { existsSync } from 'node:fs';
import { chown, rm, writeFile } from 'node:fs/promises';
import { dirname, posix } from 'node:path';
import {
  installFile,
  mkdirp,
  must,
  oneLine,
  writeConfigFile,
  type Exec,
  type InstallPlan,
  type ServiceManager,
  type ServiceState,
} from './common.js';

export const SERVICE_USER = 'printhub-agent';
export const UNIT = 'printhub-agent.service';
export const LINUX_INSTALL_DIR = '/opt/printhub-agent';
/** systemd's StateDirectory=printhub-agent: where print transfers go. Removed by uninstall --purge. */
const LINUX_STATE_DIR = '/var/lib/printhub-agent';
const UNIT_FILE = `/etc/systemd/system/${UNIT}`;

/**
 * The systemd unit. Restart=always with RestartSec=5 brings the agent back 5 s after any exit (crash,
 * kill -9, a clean exit); StartLimitIntervalSec=0 means systemd never gives up. The agent writes its status
 * file next to the config, and print transfers to its state directory (/var/lib/printhub-agent, created by
 * systemd and passed as STATE_DIRECTORY).
 */
export function systemdUnit(opts: { installDir: string; configDir: string; displayName?: string }): string {
  // `%` starts a systemd specifier (%h, %u…): doubled, it is a literal percent sign.
  const name = opts.displayName ? ` (${oneLine(opts.displayName).replace(/%/g, '%%')})` : '';
  return `[Unit]
Description=Printhub agent${name}
After=network-online.target tailscaled.service
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
Type=simple
ExecStart=${posix.join(opts.installDir, 'printhub-agent')} run
Restart=always
RestartSec=5
User=${SERVICE_USER}
Group=${SERVICE_USER}
TimeoutStopSec=10
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
ReadWritePaths=${opts.configDir}
StateDirectory=printhub-agent

[Install]
WantedBy=multi-user.target
`;
}

/** systemd on Linux: `/opt/printhub-agent`, unit `printhub-agent.service`, system user `printhub-agent`. */
export function linuxService(run: Exec, configPath: string): ServiceManager {
  const configDir = dirname(configPath);
  const systemctl = (...args: string[]) => run('systemctl', args);

  async function serviceUser(): Promise<{ uid: number; gid: number }> {
    let entry = await run('getent', ['passwd', SERVICE_USER]);
    if (entry.code !== 0) {
      const shell = ['/usr/sbin/nologin', '/sbin/nologin'].find((p) => existsSync(p)) ?? '/bin/false';
      await must(run, 'useradd', ['--system', '--user-group', '--no-create-home', '--home-dir', '/nonexistent', '--shell', shell, SERVICE_USER]);
      entry = await run('getent', ['passwd', SERVICE_USER]);
    }
    const [, , uid, gid] = entry.stdout.trim().split(':');
    if (!uid || !gid) throw new Error(`could not look up the ${SERVICE_USER} user`);
    return { uid: Number(uid), gid: Number(gid) };
  }

  return {
    installDir: LINUX_INSTALL_DIR,
    logs: `journalctl -u ${UNIT}`,
    privilegeHint: 'printhub-agent install needs root: run it with sudo',
    isPrivileged: async () => process.getuid?.() === 0,

    async install(plan: InstallPlan) {
      const user = await serviceUser();
      await systemctl('stop', UNIT); // an update: nothing to stop on a first install
      await mkdirp(LINUX_INSTALL_DIR);
      await installFile(plan.executable, LINUX_INSTALL_DIR, 'printhub-agent');
      await installFile(plan.go2rtc, LINUX_INSTALL_DIR, 'go2rtc');
      // The bundled LGPL ffmpeg (and its licence) next to go2rtc, where detectFfmpeg looks first.
      for (const name of ['ffmpeg', 'ffmpeg-LICENSE.txt']) {
        const src = posix.join(dirname(plan.go2rtc), name);
        if (existsSync(src)) await installFile(src, LINUX_INSTALL_DIR, name, name.endsWith('.txt') ? 0o644 : 0o755);
      }
      // The config dir belongs to the service account (it writes status.json there); the config is 600.
      await mkdirp(configDir);
      await chown(configDir, user.uid, user.gid);
      await writeConfigFile(plan.configPath, plan, (tmp) => chown(tmp, user.uid, user.gid));
      await writeFile(UNIT_FILE, systemdUnit({ installDir: LINUX_INSTALL_DIR, configDir, displayName: plan.displayName }), { mode: 0o644 });
      await must(run, 'systemctl', ['daemon-reload']);
      await must(run, 'systemctl', ['enable', '--now', UNIT]);
    },

    async uninstall(purge: boolean) {
      await systemctl('disable', '--now', UNIT);
      await rm(UNIT_FILE, { force: true });
      await systemctl('daemon-reload');
      await systemctl('reset-failed', UNIT);
      await rm(LINUX_INSTALL_DIR, { recursive: true, force: true });
      if (purge) {
        await rm(configDir, { recursive: true, force: true });
        await rm(LINUX_STATE_DIR, { recursive: true, force: true });
        await run('userdel', [SERVICE_USER]);
      }
    },

    async state(): Promise<ServiceState> {
      const load = await systemctl('show', '--property=LoadState', '--value', UNIT);
      if (load.code !== 0) return 'unknown';
      if (load.stdout.trim() === 'not-found') return 'not installed';
      const active = await systemctl('is-active', UNIT);
      return active.stdout.trim() === 'active' ? 'running' : 'stopped';
    },
  };
}
