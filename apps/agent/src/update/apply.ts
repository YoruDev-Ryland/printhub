// `apply-update` and `upgrade`: the privileged half of an agent update.
//
// The running agent stages a release in its update dir and starts `apply-update` as admin/root through the OS
// (Windows: a scheduled task; macOS: a one-off launchd job; Linux: a path unit), so it outlives the service. Then:
//   1. the staged files are read into memory, never following links (on Linux the update dir is the unprivileged
//      agent's), and the signature, version and checksum are checked again with this executable's own keys
//   2. the new files are unpacked into `<install dir>/.update/new`, the installed ones copied to `.update/previous`
//   3. `new/printhub-agent upgrade --no-start` installs the new version over the old one with the same config
//   4. the result is written for the agent to report, the service is started and must be running after a while
//   5. if 3 or 4 fails, `previous/printhub-agent upgrade` puts the old version back and starts it
import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { appendFile, chmod, copyFile, lstat, mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isSea } from 'node:sea';
import { AGENT_MANIFEST_MAX_BYTES, AGENT_ZIP_MAX_BYTES, assetFor, compareVersions } from '@printhub/shared';
import { flag } from '../cli-args.js';
import { AgentConfigError, loadConfig } from '../config.js';
import { go2rtcBinary } from '../go2rtc.js';
import type { Logger } from '../log.js';
import { consoleLogger } from '../log.js';
import { serviceConfigFile } from '../paths.js';
import { exec, sleep, type Exec, type ServiceManager } from '../service/common.js';
import { EXIT_NOPERM, serviceManager } from '../service/index.js';
import { SERVICE_ID, winswAsset, WINSW_LICENSE } from '../service/windows.js';
import { VERSION } from '../version.js';
import { trustedReleaseKeys } from './keys.js';
import { STAGED, agentExeName, updateResultFile, type UpdateResult } from './updater.js';
import { UpdateError, verifyRelease } from './verify.js';
import { readZip } from './zip.js';

export interface ApplyDeps {
  manager: ServiceManager;
  run: Exec;
  log: Logger;
  version: string;
  platform: string;
  osPlatform: NodeJS.Platform;
  keys: readonly string[];
  /** How long the new service must keep running before the update counts as done. */
  settleMs: number;
}

/** Reads a regular file (never through a link) of at most `max` bytes. */
async function readPlain(file: string, max: number): Promise<Buffer> {
  // O_NONBLOCK: a FIFO planted in its place must not hang the update.
  const fh = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new UpdateError(`${file} is not a plain file`);
    if (st.size > max) throw new UpdateError(`${file} is larger than expected`);
    return await fh.readFile();
  } finally {
    await fh.close();
  }
}

/**
 * Writes the result for the agent into the install dir: admin/root-owned, readable by the agent, and never in the
 * agent's own folder (on Linux the agent could point that anywhere). A fresh file renamed into place.
 */
async function writeResult(installDir: string, result: UpdateResult): Promise<void> {
  const tmp = join(installDir, `.result-${randomBytes(6).toString('hex')}`);
  await writeFile(tmp, `${JSON.stringify(result)}\n`, { mode: 0o644, flag: 'wx' });
  await rename(tmp, updateResultFile(installDir));
}

/**
 * The installed files `previous` keeps, as (name in the install dir, name in a release zip, required). Without
 * the required ones the old version could not be put back, so the update does not start.
 */
function installedFiles(platform: NodeJS.Platform): [string, string, boolean][] {
  if (platform === 'win32') {
    return [
      ['printhub-agent.exe', 'printhub-agent.exe', true],
      ['go2rtc.exe', 'go2rtc.exe', true],
      ['ffmpeg.exe', 'ffmpeg.exe', false],
      ['ffmpeg-LICENSE.txt', 'ffmpeg-LICENSE.txt', false],
      [`${SERVICE_ID}.exe`, winswAsset(), true],
      [WINSW_LICENSE, WINSW_LICENSE, false],
    ];
  }
  return [
    ['printhub-agent', 'printhub-agent', true],
    ['go2rtc', 'go2rtc', true],
    ['ffmpeg', 'ffmpeg', false],
    ['ffmpeg-LICENSE.txt', 'ffmpeg-LICENSE.txt', false],
  ];
}

const tail = (s: string): string => s.trim().split('\n').slice(-3).join(' ').slice(0, 300);

export async function applyUpdate(dir: string, d: ApplyDeps): Promise<number> {
  const staging = join(d.manager.installDir, '.update');
  const fresh = join(staging, 'new');
  const previous = join(staging, 'previous');
  const exe = agentExeName(d.osPlatform);
  let version = 'unknown';
  const report = async (r: Omit<UpdateResult, 'at'>): Promise<void> => {
    if (r.ok) d.log.info(`update to ${r.version} installed`);
    else d.log.error(`update to ${r.version} failed: ${r.error}`);
    await writeResult(d.manager.installDir, { ...r, at: new Date().toISOString() }).catch((err: unknown) => d.log.warn(`cannot write the update result: ${String(err)}`));
  };

  // 1.–2. Nothing changes on this PC until these have passed. Nothing here writes, chowns or deletes in `dir`
  // (on Linux the agent's own folder): it is only read, file by file, never through a link at its end.
  try {
    const st = await lstat(dir);
    if (!st.isDirectory()) throw new UpdateError(`${dir} is not a folder`);
    await rm(staging, { recursive: true, force: true });
    await mkdir(fresh, { recursive: true, mode: 0o755 });
    await mkdir(previous, { recursive: true, mode: 0o755 });
    const manifest = (await readPlain(join(dir, STAGED.manifest), AGENT_MANIFEST_MAX_BYTES)).toString('utf8');
    const signature = (await readPlain(join(dir, STAGED.signature), 256)).toString('utf8').trim();
    const zip = await readPlain(join(dir, STAGED.zip), AGENT_ZIP_MAX_BYTES);
    const release = verifyRelease({ manifest, signature }, d.keys);
    version = release.version;
    if (compareVersions(release.version, d.version) <= 0) throw new UpdateError(`${d.version} is installed; the release is ${release.version}`);
    const asset = assetFor(release, d.platform);
    if (!asset) throw new UpdateError(`the release has no build for ${d.platform}`);
    if (zip.length !== asset.size || createHash('sha256').update(zip).digest('hex') !== asset.sha256) {
      throw new UpdateError(`${asset.name} does not match the release's checksum`);
    }
    const entries = readZip(zip, AGENT_ZIP_MAX_BYTES * 4);
    if (!entries.some((e) => e.name === exe)) throw new UpdateError(`${asset.name} holds no ${exe}`);
    for (const e of entries) {
      const file = join(fresh, e.name);
      await writeFile(file, e.data, { mode: e.mode || 0o644 });
      if (d.osPlatform !== 'win32') await chmod(file, e.mode || 0o644);
    }
    for (const [installed, asZip, required] of installedFiles(d.osPlatform)) {
      await copyFile(join(d.manager.installDir, installed), join(previous, asZip)).catch((err: unknown) => {
        if (required) throw new UpdateError(`cannot keep a copy of the installed ${installed} to go back to: ${String(err)}`);
      });
    }
  } catch (err) {
    await report({ version, ok: false, error: err instanceof UpdateError ? err.message : `cannot prepare the update: ${String(err)}` });
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    await d.manager.endUpdate().catch(() => {});
    return 1;
  }

  // 3.–5.
  d.log.info(`installing ${version}`);
  const upgraded = await d.run(join(fresh, exe), ['upgrade', '--no-start']);
  let failure: string | null = upgraded.code === 0 ? null : `installing it failed (exit ${upgraded.code}): ${tail(upgraded.stderr || upgraded.stdout)}`;
  if (!failure) {
    await report({ version, ok: true });
    try {
      await d.manager.start();
      await sleep(d.settleMs);
      const state = await d.manager.state();
      if (state !== 'running') failure = `the new version did not keep running (service ${state})`;
    } catch (err) {
      failure = `starting the new version failed: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  if (failure) {
    await report({ version, ok: false, error: `${failure}; the previous version was put back` });
    const back = await d.run(join(previous, exe), ['upgrade']);
    if (back.code !== 0) d.log.error(`putting the previous version back failed too (exit ${back.code}): ${tail(back.stderr || back.stdout)}`);
  }
  await rm(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }).catch(() => {});
  // Last: removing the task or job may end this very process.
  await d.manager.endUpdate().catch(() => {});
  return failure ? 1 : 0;
}

/** Appends log lines to `file` (Windows: the task has no console anyone reads). */
function fileLogger(file: string): Logger {
  const line = (level: string, msg: string) => appendFile(file, `${new Date().toISOString()} ${level} ${msg}\n`).catch(() => {});
  return { info: (m) => void line('INFO', m), warn: (m) => void line('WARN', m), error: (m) => void line('ERROR', m) };
}

/** `apply-update --dir <update dir> [--log <file>]`: admin/root, run by the OS for the agent (see the top). */
export async function applyUpdateCommand(args: string[]): Promise<number> {
  const dir = flag(args, 'dir');
  if (!dir) {
    process.stderr.write('printhub-agent apply-update: --dir is required\n');
    return 64;
  }
  const logPath = flag(args, 'log');
  if (logPath) await mkdir(dirname(logPath), { recursive: true }).catch(() => {});
  const log = logPath ? fileLogger(logPath) : consoleLogger();
  const manager = serviceManager();
  if (!(await manager.isPrivileged())) {
    log.error('apply-update needs admin/root');
    return EXIT_NOPERM;
  }
  log.info(`apply-update from ${VERSION}`);
  return applyUpdate(dir, {
    manager,
    run: exec,
    log,
    version: VERSION,
    platform: `${process.platform}-${process.arch}`,
    osPlatform: process.platform,
    keys: trustedReleaseKeys(),
    settleMs: 15_000,
  });
}

/**
 * `upgrade [--no-start]`: admin/root, from the packaged executable. Installs this executable (and what is next to
 * it) over the installed agent, keeping the installed config. `apply-update` runs it from the new version's files.
 */
export async function upgradeCommand(args: string[], manager: ServiceManager = serviceManager()): Promise<number> {
  if (!(await manager.isPrivileged())) {
    process.stderr.write(`${manager.privilegeHint.replace('install', 'upgrade')}\n`);
    return EXIT_NOPERM;
  }
  if (!isSea()) {
    process.stderr.write('printhub-agent upgrade: run this from the packaged executable\n');
    return 1;
  }
  const configPath = serviceConfigFile();
  let config;
  try {
    config = await loadConfig(configPath);
  } catch (err) {
    process.stderr.write(`printhub-agent upgrade: ${err instanceof AgentConfigError ? err.message : String(err)}\n`);
    return 1;
  }
  try {
    await manager.install(
      {
        hubUrl: config.hubUrl,
        agentKey: config.agentKey,
        ...(config.name ? { displayName: config.name } : {}),
        executable: process.execPath,
        go2rtc: go2rtcBinary(process.env, process.execPath),
        configPath,
      },
      { start: !args.includes('--no-start') },
    );
  } catch (err) {
    process.stderr.write(`printhub-agent upgrade failed: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
  if (process.platform === 'win32') await setInstallerVersion(exec);
  process.stdout.write(`Upgraded to ${VERSION}\n`);
  return 0;
}

/** The Windows setup's entry in Apps & features (see installer/printhub-agent.iss). */
export const INSTALLER_UNINSTALL_KEY = 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{7A0C2F4E-5B8D-4E61-9C3A-2D7F1B6E8A90}_is1';

/** Keeps the version Apps & features shows in step after an update (when the agent came from the setup). */
async function setInstallerVersion(run: Exec): Promise<void> {
  if ((await run('reg', ['query', INSTALLER_UNINSTALL_KEY])).code !== 0) return;
  await run('reg', ['add', INSTALLER_UNINSTALL_KEY, '/v', 'DisplayVersion', '/t', 'REG_SZ', '/d', VERSION, '/f']);
}
