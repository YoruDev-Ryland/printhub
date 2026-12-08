import { existsSync } from 'node:fs';
import { copyFile, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { win32 } from 'node:path';
import {
  ServiceError,
  installFile,
  mkdirp,
  must,
  oneLine,
  retry,
  writeConfigFile,
  type Exec,
  type InstallPlan,
  type ServiceManager,
  type ServiceState,
} from './common.js';

/** Whether `file` lies inside `dir` (Windows paths, case-insensitive). */
export function isInside(dir: string, file: string): boolean {
  const rel = win32.relative(dir, file);
  return rel !== '' && !rel.startsWith('..') && !win32.isAbsolute(rel);
}

export const SERVICE_ID = 'PrinthubAgent';

/** `%ProgramFiles%\Printhub Agent`. */
export function windowsInstallDir(env: NodeJS.ProcessEnv = process.env): string {
  return win32.join(env.ProgramFiles || env.PROGRAMFILES || 'C:\\Program Files', 'Printhub Agent');
}

/** The WinSW executable's name in the release zip, next to printhub-agent.exe (build/fetch-go2rtc.mjs pins it). */
export function winswAsset(arch: string = process.arch): string {
  return `WinSW-${arch === 'arm64' ? 'arm64' : 'x64'}.exe`;
}
export const WINSW_LICENSE = 'WinSW-LICENSE.txt';

const xml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * The WinSW (2.x) service definition. Automatic (Delayed Start) so it starts at boot without a login.
 * `onfailure restart 5 sec`: WinSW repeats the last action for every further failure, so it restarts
 * forever. WinSW counts only a non-zero exit as a failure; the agent exits non-zero on anything but a stop
 * WinSW asked for (see shutdown.ts). Ctrl+C (WinSW's stop) gets 10 s before WinSW kills the process.
 */
export function winswXml(opts: { installDir: string; logDir: string; displayName?: string }): string {
  const name = opts.displayName ? `Printhub Agent (${oneLine(opts.displayName)})` : 'Printhub Agent';
  return `<service>
  <id>${SERVICE_ID}</id>
  <name>${xml(name)}</name>
  <description>Runs this PC's printers and cameras for Printhub. Connects out to the hub; opens no ports.</description>
  <executable>${xml(win32.join(opts.installDir, 'printhub-agent.exe'))}</executable>
  <arguments>run</arguments>
  <workingdirectory>${xml(opts.installDir)}</workingdirectory>
  <startmode>Automatic</startmode>
  <delayedAutoStart>true</delayedAutoStart>
  <onfailure action="restart" delay="5 sec"/>
  <resetfailure>1 hour</resetfailure>
  <stoptimeout>10 sec</stoptimeout>
  <logpath>${xml(opts.logDir)}</logpath>
  <log mode="roll-by-size">
    <sizeThreshold>10240</sizeThreshold>
    <keepFiles>8</keepFiles>
  </log>
</service>
`;
}

/** Well-known SIDs, so the ACLs work on every Windows language: SYSTEM and BUILTIN\Administrators. */
const SYSTEM = '*S-1-5-18';
const ADMINS = '*S-1-5-32-544';

/**
 * The icacls runs that make `%ProgramData%\Printhub Agent` (`dataDir`) SYSTEM- and Administrators-only.
 * ProgramData lets every user read and create files, so without this a non-admin could open
 * `agent.json.new` between its creation and its ACL change and read the key later, or plant files where the
 * service writes. `lock` runs right after the (empty) dir is created, before anything else goes in:
 *   1. Administrators take ownership of the dir and anything in it (a non-admin who pre-created the dir or
 *      a file in it would otherwise keep the owner's right to rewrite its ACL).
 *   2. The dir stops inheriting from ProgramData and grants only SYSTEM and Administrators, inherited by
 *      everything created in it from now on.
 * `reset` then runs once the logs dir exists (so `<dataDir>\*` always matches something): every entry,
 * including any planted or left over from an older install, is reset to inherit just that.
 * Non-admins get no access at all, so on Windows `status` shows the hub and the last connection only in an
 * elevated shell (the service state shows without).
 */
export function dataDirAcl(dataDir: string): { lock: string[][]; reset: string[] } {
  return {
    lock: [
      [dataDir, '/setowner', ADMINS, '/T'],
      [dataDir, '/inheritance:r', '/grant:r', `${SYSTEM}:(OI)(CI)F`, `${ADMINS}:(OI)(CI)F`],
    ],
    reset: [win32.join(dataDir, '*'), '/reset', '/T'],
  };
}

/** Owners a data dir may already have and be kept with: SYSTEM and BUILTIN\Administrators, as SIDs. */
const TRUSTED_OWNERS = new Set(['S-1-5-18', 'S-1-5-32-544']);

/**
 * A Windows PowerShell script that prints the owner of `dir` as a SID string, or `not-a-directory` for a
 * file, junction or symbolic link. The SID (not the account name, which Windows translates into the display
 * language) is what makes the check work on every Windows language. Any failure (no such path, an ACL that
 * hides the owner from administrators) exits non-zero, and the caller treats it as untrusted.
 */
export function dataDirOwnerScript(dir: string): string {
  const path = `'${dir.replace(/'/g, "''")}'`;
  return [
    "$ErrorActionPreference = 'Stop'",
    `$i = Get-Item -LiteralPath ${path} -Force`,
    "if (-not $i.PSIsContainer -or ($i.Attributes -band [IO.FileAttributes]::ReparsePoint)) { 'not-a-directory'; exit 0 }",
    `(Get-Acl -LiteralPath ${path}).GetOwner([Security.Principal.SecurityIdentifier]).Value`,
  ].join('; ');
}

export const UPDATE_TASK = 'Printhub Agent Update';

/** Single-quoted for PowerShell: ' doubles. */
const psq = (s: string): string => `'${s.replace(/'/g, "''")}'`;

/**
 * The PowerShell that registers and starts the update task: `apply-update` as SYSTEM from a copy of the agent in
 * the update dir. Task Scheduler runs it outside the service, so it survives WinSW stopping the agent (and the
 * agent's executable can be replaced, as the copy is what runs).
 */
export function updateTaskScript(opts: { updater: string; updateDir: string; log: string }): string {
  const args = `apply-update --dir "${opts.updateDir}" --log "${opts.log}"`;
  return [
    "$ErrorActionPreference = 'Stop'",
    `$a = New-ScheduledTaskAction -Execute ${psq(opts.updater)} -Argument ${psq(args)}`,
    "$p = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest",
    '$s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 30)',
    `Register-ScheduledTask -TaskName ${psq(UPDATE_TASK)} -Action $a -Principal $p -Settings $s -Force | Out-Null`,
    `Start-ScheduledTask -TaskName ${psq(UPDATE_TASK)}`,
  ].join('; ');
}

/** `20261204T101500Z`: a timestamp for a directory name. */
const stamp = (d: Date): string => d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

/** The file operations (and the warning output) install uses (replaced in tests). */
export interface WindowsFs {
  existsSync: (path: string) => boolean;
  mkdirp: (dir: string) => Promise<void>;
  /** Creates one directory; fails (EEXIST) if it already exists. */
  mkdirExclusive: (dir: string) => Promise<void>;
  rename: (from: string, to: string) => Promise<void>;
  warn: (message: string) => void;
  now: () => Date;
  installFile: typeof installFile;
  writeFile: (path: string, data: string) => Promise<void>;
  writeConfigFile: typeof writeConfigFile;
  copyFile: (from: string, to: string) => Promise<void>;
}

const realFs: WindowsFs = {
  existsSync,
  mkdirp: (dir) => mkdirp(dir),
  mkdirExclusive: (dir) => mkdir(dir),
  rename: (from, to) => rename(from, to),
  warn: (message) => void process.stderr.write(`warning: ${message}\n`),
  now: () => new Date(),
  installFile,
  writeFile: (path, data) => writeFile(path, data),
  writeConfigFile,
  copyFile: (from, to) => copyFile(from, to),
};

/**
 * A WinSW service on Windows: `%ProgramFiles%\Printhub Agent\` holds printhub-agent.exe, go2rtc.exe and the
 * wrapper as PrinthubAgent.exe + PrinthubAgent.xml (WinSW reads the XML with its own name). The config, the
 * status file and the logs live in `%ProgramData%\Printhub Agent\`, which only SYSTEM and Administrators
 * can open (see dataDirAcl).
 */
export function windowsService(
  run: Exec,
  configPath: string,
  env: NodeJS.ProcessEnv = process.env,
  fs: WindowsFs = realFs,
): ServiceManager {
  const installDir = windowsInstallDir(env);
  const dataDir = win32.dirname(configPath);
  const logDir = win32.join(dataDir, 'logs');
  const wrapper = win32.join(installDir, `${SERVICE_ID}.exe`);
  const updateDir = win32.join(dataDir, 'update');
  const updater = win32.join(updateDir, 'updater.exe');
  const powershell = (script: string) => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);

  const exists = async (): Promise<boolean> => (await run('sc.exe', ['query', SERVICE_ID])).code === 0;

  /** The data dir's owner SID, `not-a-directory`, or null when it cannot be read. */
  async function dataDirOwner(): Promise<string | null> {
    const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', dataDirOwnerScript(dataDir)]);
    const out = r.stdout.trim();
    return r.code === 0 && out ? out : null;
  }

  /**
   * Makes sure the data dir about to be locked was not prepared by someone else. ProgramData
   * lets any user create a folder in it, and whoever creates `Printhub Agent` owns it: the owner can always
   * rewrite its ACL, and a handle opened with WRITE_DAC before install survives the lock. So:
   * - it does not exist: it is created here with a mkdir that fails if someone else creates it first;
   * - it exists, owned by SYSTEM or Administrators (an earlier install; an update): it is kept;
   * - anything else (another owner, a junction or link, an owner that cannot be read): it is renamed to
   *   `Printhub Agent.untrusted-<time>` with a warning, and a fresh one is created as above.
   */
  async function prepareDataDir(): Promise<void> {
    if (fs.existsSync(dataDir)) {
      const owner = await dataDirOwner();
      if (owner && TRUSTED_OWNERS.has(owner)) return;
      const aside = `${dataDir}.untrusted-${stamp(fs.now())}`;
      try {
        await fs.rename(dataDir, aside);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        throw new ServiceError(
          `cannot move ${dataDir} aside${code ? ` (${code})` : ''}, and it is not owned by SYSTEM or Administrators: remove it (or close what holds it open) and run install again`,
        );
      }
      fs.warn(
        `${dataDir} was not owned by SYSTEM or Administrators (${owner === null ? 'owner unknown' : owner === 'not-a-directory' ? 'not a plain directory' : `owner ${owner}`}); moved it to ${aside} and created a new one`,
      );
    }
    try {
      await fs.mkdirExclusive(dataDir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EEXIST') throw new ServiceError(`${dataDir} appeared while installing; run install again`);
      throw new ServiceError(`cannot create ${dataDir}${code ? ` (${code})` : ''}`);
    }
  }

  async function remove(): Promise<void> {
    if (!(await exists())) return;
    if (fs.existsSync(wrapper)) {
      await run(wrapper, ['stopwait']);
      await must(run, wrapper, ['uninstall']);
    } else {
      await run('sc.exe', ['stop', SERVICE_ID]);
      await must(run, 'sc.exe', ['delete', SERVICE_ID]);
    }
  }

  return {
    installDir,
    logs: logDir,
    privilegeHint: 'printhub-agent install needs administrator rights: run it from an elevated PowerShell (Run as administrator)',
    // `net session` succeeds only in an elevated process.
    isPrivileged: async () => (await run('net', ['session'])).code === 0,

    updateDir,

    async install(plan: InstallPlan, opts: { start?: boolean } = {}) {
      const winsw = win32.join(win32.dirname(plan.executable), winswAsset());
      const licence = win32.join(win32.dirname(plan.executable), WINSW_LICENSE);
      if (!fs.existsSync(winsw)) throw new ServiceError(`${winswAsset()} is missing next to ${plan.executable}; extract the whole zip`);
      await remove(); // an update: stop and unregister the old service first (its files are in use otherwise)
      await fs.mkdirp(installDir);
      await fs.installFile(plan.executable, installDir, 'printhub-agent.exe');
      await fs.installFile(plan.go2rtc, installDir, 'go2rtc.exe');
      // The bundled LGPL ffmpeg (and its licence) next to go2rtc, where detectFfmpeg looks first.
      for (const name of ['ffmpeg.exe', 'ffmpeg-LICENSE.txt']) {
        const src = win32.join(win32.dirname(plan.executable), name);
        if (fs.existsSync(src)) await fs.installFile(src, installDir, name);
      }
      await fs.installFile(winsw, installDir, `${SERVICE_ID}.exe`);
      if (fs.existsSync(licence)) await fs.installFile(licence, installDir, WINSW_LICENSE);
      await fs.writeFile(win32.join(installDir, `${SERVICE_ID}.xml`), winswXml({ installDir, logDir, displayName: plan.displayName }));
      // Lock %ProgramData%\Printhub Agent before anything is created in it.
      const acl = dataDirAcl(dataDir);
      await prepareDataDir();
      for (const args of acl.lock) await must(run, 'icacls', args);
      await fs.mkdirp(logDir);
      await must(run, 'icacls', acl.reset);
      // The config also gets its own protected ACL (belt and braces; the directory already allows nobody else).
      await fs.writeConfigFile(plan.configPath, plan, (tmp) =>
        must(run, 'icacls', [tmp, '/inheritance:r', '/grant:r', `${SYSTEM}:F`, `${ADMINS}:F`]).then(() => undefined),
      );
      // The old service may still be "marked for deletion" for a moment.
      await retry(() => must(run, wrapper, ['install']));
      if (opts.start !== false) await must(run, wrapper, ['start']);
    },

    async start() {
      await must(run, wrapper, ['start']);
    },

    async startUpdate() {
      await fs.mkdirp(updateDir);
      await fs.copyFile(win32.join(installDir, 'printhub-agent.exe'), updater);
      const r = await powershell(updateTaskScript({ updater, updateDir, log: win32.join(logDir, 'update.log') }));
      if (r.code !== 0) throw new ServiceError(`cannot start the update task: ${(r.stderr || r.stdout).trim().split('\n').slice(-2).join(' ')}`);
    },

    async endUpdate() {
      await powershell(`Unregister-ScheduledTask -TaskName ${psq(UPDATE_TASK)} -Confirm:$false -ErrorAction SilentlyContinue`);
      await rm(updater, { force: true }).catch(() => {});
    },

    async uninstall(purge: boolean) {
      await remove();
      await powershell(`Unregister-ScheduledTask -TaskName ${psq(UPDATE_TASK)} -Confirm:$false -ErrorAction SilentlyContinue`);
      // The config (with the key) first: removing the install dir fails when this very exe runs from it.
      if (purge) await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
      await rm(installDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }).catch((err) => {
        // Run by the setup's uninstaller from the install dir: Windows keeps a running exe, and the
        // uninstaller deletes the files itself once this returns.
        if (!isInside(installDir, process.execPath)) throw err;
      });
    },

    async state(): Promise<ServiceState> {
      const r = await run('sc.exe', ['query', SERVICE_ID]);
      if (r.code === 1060) return 'not installed'; // ERROR_SERVICE_DOES_NOT_EXIST
      if (r.code !== 0) return 'unknown';
      return /STATE\s*:\s*\d+\s+RUNNING/.test(r.stdout) ? 'running' : 'stopped';
    },
  };
}
