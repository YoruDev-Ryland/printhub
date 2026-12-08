import { execFile } from 'node:child_process';
import { chmod, copyFile, mkdir, open, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** What every OS's service manager offers `install`, `uninstall` and `status`. */
export interface ServiceManager {
  /** Admin (Windows) or root (Linux, macOS). */
  isPrivileged(): Promise<boolean>;
  /** How to get those rights, for the exit-77 message. */
  privilegeHint: string;
  installDir: string;
  /** Where the service's logs go, for messages and `status`. */
  logs: string;
  /**
   * Copies the files, writes the config, registers and starts the service. Re-running it updates in place.
   * With `start: false` the service is registered but not started (an update starts it itself, then checks it runs).
   */
  install(plan: InstallPlan, opts?: { start?: boolean }): Promise<void>;
  /** Starts the installed service. */
  start(): Promise<void>;
  /** Where the running agent stages an update for `apply-update` (writable by the service account). */
  updateDir: string;
  /**
   * Called by the running agent once an update is staged: starts `apply-update` as admin/root in a way that
   * survives this service being stopped. Throws when this install cannot do that.
   */
  startUpdate(): Promise<void>;
  /** Called by the agent after an update: removes what startUpdate left behind (a task or job). Never throws. */
  endUpdate(): Promise<void>;
  /** Stops and removes the service and the install dir; the config (and logs) too with `purge`. */
  uninstall(purge: boolean): Promise<void>;
  state(): Promise<ServiceState>;
}

export type ServiceState = 'running' | 'stopped' | 'not installed' | 'unknown';

export interface InstallPlan {
  hubUrl: string;
  agentKey: string;
  /** Shown in the service manager next to "Printhub Agent". */
  displayName?: string;
  /** The running executable and go2rtc next to it (the extracted release zip). */
  executable: string;
  go2rtc: string;
  /** Where the config goes (the per-OS path from paths.ts). */
  configPath: string;
}

/** The config file as `install` writes it. `name` is the display name, kept so an update can keep it. */
export interface ConfigContent {
  hubUrl: string;
  agentKey: string;
  name?: string;
}

/** A step of install/uninstall failed; the message says which and why (never the key). */
export class ServiceError extends Error {}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}
export type Exec = (cmd: string, args: string[]) => Promise<ExecResult>;

/** Runs a command and resolves with its exit code and output; never rejects (127 when it cannot start). */
export const exec: Exec = (cmd, args) =>
  new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, encoding: 'utf8' }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : 127) : 0;
      resolve({ code, stdout, stderr: stderr || (err && typeof err.code !== 'number' ? err.message : '') });
    });
  });

/** Runs a command that must succeed. */
export async function must(run: Exec, cmd: string, args: string[]): Promise<string> {
  const r = await run(cmd, args);
  if (r.code !== 0) {
    const why = (r.stderr || r.stdout).trim().split('\n').slice(-3).join(' ');
    throw new ServiceError(`${cmd} ${args.join(' ')} failed (exit ${r.code})${why ? `: ${why}` : ''}`);
  }
  return r.stdout;
}

/**
 * Copies `src` into `dir` as `name` (via a temporary file and a rename, so a running copy on Linux/macOS is
 * replaced rather than overwritten). A file that already is the target (install re-run from the install
 * dir) is left alone.
 */
export async function installFile(src: string, dir: string, name: string, mode = 0o755): Promise<void> {
  const dest = join(dir, name);
  const same = await Promise.all([realpath(src), realpath(dest).catch(() => null)]).then(([a, b]) => a === b);
  if (same) return;
  const tmp = `${dest}.new`;
  await copyFile(src, tmp);
  if (process.platform !== 'win32') await chmod(tmp, mode);
  await rename(tmp, dest);
}

export async function mkdirp(dir: string, mode = 0o755): Promise<void> {
  await mkdir(dir, { recursive: true, mode });
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Retries `fn` (a service manager that is still tearing the old service down) a few times. */
export async function retry<T>(fn: () => Promise<T>, attempts = 5, delayMs = 1_000): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i >= attempts) throw err;
      await sleep(delayMs);
    }
  }
}

/** One line of text, safe for a service description. */
export function oneLine(s: string): string {
  return s.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 100);
}

/** The config file's whole content: `{ hubUrl, agentKey }` and the display name, if any, and nothing else. */
export function configJson(cfg: { hubUrl: string; agentKey: string; displayName?: string }): string {
  const content: ConfigContent = { hubUrl: cfg.hubUrl, agentKey: cfg.agentKey, ...(cfg.displayName ? { name: oneLine(cfg.displayName) } : {}) };
  return `${JSON.stringify(content, null, 2)}\n`;
}

/**
 * Writes the config file: created empty with mode 600, then `secure` (Windows: the ACL) runs on it, and only
 * then is the key written. Written to a temporary file and renamed, so a half-written key is never read.
 */
export async function writeConfigFile(
  file: string,
  cfg: { hubUrl: string; agentKey: string; displayName?: string },
  secure?: (path: string) => Promise<void>,
  /** Linux: the service account, given the file through its open handle (never by a path it could swap). */
  owner?: { uid: number; gid: number },
): Promise<void> {
  await mkdirp(dirname(file));
  const tmp = `${file}.new`;
  await rm(tmp, { force: true });
  const fh = await open(tmp, 'wx', 0o600);
  try {
    if (owner) await fh.chown(owner.uid, owner.gid);
    await secure?.(tmp);
    await fh.writeFile(configJson(cfg));
  } finally {
    await fh.close();
  }
  await rename(tmp, file);
}
