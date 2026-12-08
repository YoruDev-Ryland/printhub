// `install`, `uninstall` and `status`: the OS-independent half. The per-OS halves are in
// linux.ts (systemd), macos.ts (launchd) and windows.ts (WinSW).
import { existsSync } from 'node:fs';
import { isSea } from 'node:sea';
import { AgentConfigSchema, loadConfig } from '../config.js';
import { flag } from '../cli-args.js';
import { go2rtcBinary } from '../go2rtc.js';
import { serviceConfigFile } from '../paths.js';
import { readStatus, statusFile } from '../status.js';
import { VERSION } from '../version.js';
import { ServiceError, exec, type ServiceManager, type ServiceState } from './common.js';
import { linuxService } from './linux.js';
import { macosService } from './macos.js';
import { windowsService } from './windows.js';

export { configJson, writeConfigFile, type ServiceManager, type ServiceState } from './common.js';

/** sysexits.h EX_NOPERM: install/uninstall without admin or root. */
export const EXIT_NOPERM = 77;
const EXIT_USAGE = 64;

/** The service manager for this OS. */
export function serviceManager(platform: NodeJS.Platform = process.platform, config: string = serviceConfigFile()): ServiceManager {
  switch (platform) {
    case 'win32':
      return windowsService(exec, config);
    case 'darwin':
      return macosService(exec, config);
    default:
      return linuxService(exec, config);
  }
}

export interface CommandDeps {
  /** The config path (tests). The commands themselves always use the fixed per-OS path. */
  configPath: string;
  /** Overrides the service manager's privilege check (tests). */
  isPrivileged: () => Promise<boolean>;
  /** Overrides the service manager's state (tests). */
  serviceState: () => Promise<ServiceState>;
  manager: ServiceManager;
  fetch: (url: string, init: { signal: AbortSignal }) => Promise<{ ok: boolean; status: number }>;
  isSea: boolean;
  execPath: string;
  out: (s: string) => void;
  err: (s: string) => void;
  env: NodeJS.ProcessEnv;
  /** Asks the person at the terminal; null when nobody is there (not a terminal). */
  prompt: (question: string, opts: { secret: boolean }) => Promise<string | null>;
}

function withDefaults(deps: Partial<CommandDeps>): CommandDeps & { config: string } {
  // Always the fixed per-OS path: never --config or PRINTHUB_AGENT_CONFIG (these commands chown, lock down or
  // delete the config's directory as admin or root).
  const config = deps.configPath ?? serviceConfigFile();
  const manager = deps.manager ?? serviceManager(process.platform, config);
  return {
    config,
    configPath: config,
    manager,
    isPrivileged: deps.isPrivileged ?? (() => manager.isPrivileged()),
    serviceState: deps.serviceState ?? (() => manager.state()),
    fetch: deps.fetch ?? ((url, init) => fetch(url, init)),
    isSea: deps.isSea ?? isSea(),
    execPath: deps.execPath ?? process.execPath,
    out: deps.out ?? ((s) => process.stdout.write(s)),
    err: deps.err ?? ((s) => process.stderr.write(s)),
    env: deps.env ?? process.env,
    prompt: deps.prompt ?? terminalPrompt,
  };
}

/** Asks on the terminal; the answer to a secret question is not echoed. null when stdin is not a terminal. */
export async function terminalPrompt(question: string, opts: { secret: boolean }): Promise<string | null> {
  if (!process.stdin.isTTY) return null;
  const { createInterface } = await import('node:readline');
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  if (opts.secret) {
    // Echo nothing while the key is typed or pasted.
    const r = rl as unknown as { _writeToOutput: (s: string) => void; output: NodeJS.WritableStream };
    let asked = false;
    r._writeToOutput = (s: string) => {
      if (!asked) {
        asked = true;
        r.output.write(s);
      }
    };
  }
  try {
    return await new Promise<string>((resolve) => rl.question(question, (a) => resolve(a.trim())));
  } finally {
    if (opts.secret) process.stdout.write('\n');
    rl.close();
  }
}

/** `--config` is refused by install, uninstall and status: true (after printing why) when it was given. */
function refuseConfigFlag(cmd: string, args: string[], d: CommandDeps & { config: string }): boolean {
  if (!args.includes('--config')) return false;
  d.err(`printhub-agent ${cmd}: --config is not accepted; the service always uses ${d.config}\n`);
  return true;
}

/** `<hub>/api/health`, for any accepted hub URL (http(s) or ws(s), optional path prefix). */
export function healthUrl(hubUrl: string): string {
  const u = new URL(hubUrl);
  if (u.protocol === 'ws:') u.protocol = 'http:';
  else if (u.protocol === 'wss:') u.protocol = 'https:';
  u.pathname = `${u.pathname.replace(/\/+$/, '')}/api/health`;
  u.search = '';
  u.hash = '';
  u.username = '';
  u.password = '';
  return u.toString();
}

/** zod's messages name the field and the rule, never the value. */
const issueText = (issues: { path: PropertyKey[]; message: string }[]): string =>
  issues.map((i) => `--${i.path[0] === 'hubUrl' ? 'hub' : 'key'}: ${i.message}`).join('; ');

/**
 * `install [--hub <url>] [--key <pha_…>] [--name <display>]`: needs admin/root (else 77). The key can also come
 * from PRINTHUB_AGENT_KEY (the Windows setup passes it that way, off the command line). What is not given is
 * taken from the installed config (an update) or asked for on the terminal. Checks the hub is reachable (warns
 * and continues if not), copies this executable and go2rtc into the install dir, writes the config and registers
 * and starts the service. Re-running it with a newer zip updates in place.
 */
export async function installCommand(args: string[], partial: Partial<CommandDeps> = {}): Promise<number> {
  const d = withDefaults(partial);
  if (refuseConfigFlag('install', args, d)) return EXIT_USAGE;
  let hubUrl = flag(args, 'hub');
  let agentKey = flag(args, 'key') ?? (d.env.PRINTHUB_AGENT_KEY || undefined);
  let name = flag(args, 'name');
  // What was given must be valid before anything else happens.
  const given = AgentConfigSchema.partial().safeParse({ hubUrl, agentKey });
  if (!given.success) {
    d.err(`printhub-agent install: ${issueText(given.error.issues)}\n`);
    return EXIT_USAGE;
  }
  if (!(await d.isPrivileged())) {
    d.err(`${d.manager.privilegeHint}\n`);
    return EXIT_NOPERM;
  }
  // The installed config: keeps what is not given, and the display name unless a new one is.
  const installed = await loadConfig(d.config).catch(() => null);
  name ??= installed?.name;
  if (!hubUrl || !agentKey) {
    if (installed) {
      hubUrl ??= installed.hubUrl;
      agentKey ??= installed.agentKey;
      d.out(`Keeping the installed ${flag(args, 'hub') ? 'key' : flag(args, 'key') ? 'hub' : 'hub and key'} (${d.config})\n`);
    }
  }
  // --no-prompt: the Windows setup runs install on a console nobody sees.
  const ask = args.includes('--no-prompt') ? async () => null : d.prompt;
  if (!hubUrl) hubUrl = (await ask('Printhub address (e.g. https://printhub.example.com): ', { secret: false })) || undefined;
  if (!agentKey && hubUrl) agentKey = (await ask('Agent key (pha_…, from Admin > Agents; not shown as you type): ', { secret: true })) || undefined;
  if (!hubUrl || !agentKey) {
    d.err('printhub-agent install: --hub <url> and --key <pha_…> are required\n');
    return EXIT_USAGE;
  }
  const parsed = AgentConfigSchema.safeParse({ hubUrl, agentKey });
  if (!parsed.success) {
    d.err(`printhub-agent install: ${issueText(parsed.error.issues)}\n`);
    return EXIT_USAGE;
  }
  if (!d.isSea) {
    d.err('printhub-agent install: run this from the packaged executable (the release zip), not from source\n');
    return 1;
  }
  const go2rtc = go2rtcBinary(process.env, d.execPath);
  if (!existsSync(go2rtc)) {
    d.err(`printhub-agent install: ${go2rtc} is missing; extract the whole zip and run install from there\n`);
    return 1;
  }

  const health = healthUrl(parsed.data.hubUrl);
  try {
    const res = await d.fetch(health, { signal: AbortSignal.timeout(5_000) });
    if (res.ok) d.out(`Hub reachable at ${new URL(health).origin}\n`);
    else d.err(`warning: ${health} answered ${res.status}; installing anyway (the agent keeps retrying)\n`);
  } catch (err) {
    d.err(`warning: cannot reach ${health} (${err instanceof Error ? err.message : String(err)}); installing anyway (the agent keeps retrying)\n`);
  }

  try {
    await d.manager.install({
      hubUrl: parsed.data.hubUrl,
      agentKey: parsed.data.agentKey,
      ...(name ? { displayName: name } : {}),
      executable: d.execPath,
      go2rtc,
      configPath: d.config,
    });
  } catch (err) {
    d.err(`printhub-agent install failed: ${err instanceof ServiceError || err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
  d.out(`Installed in ${d.manager.installDir} and started. Config: ${d.config}. Logs: ${d.manager.logs}\nCheck it with: printhub-agent status\n`);
  return 0;
}

/** `uninstall [--purge]`: stops and removes the service and the install dir; the config stays unless --purge. */
export async function uninstallCommand(args: string[], partial: Partial<CommandDeps> = {}): Promise<number> {
  const d = withDefaults(partial);
  if (refuseConfigFlag('uninstall', args, d)) return EXIT_USAGE;
  if (!(await d.isPrivileged())) {
    d.err(`${d.manager.privilegeHint.replace('install', 'uninstall')}\n`);
    return EXIT_NOPERM;
  }
  const purge = args.includes('--purge');
  try {
    await d.manager.uninstall(purge);
  } catch (err) {
    d.err(`printhub-agent uninstall failed: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
  d.out(purge ? 'Removed the service, its files and the config.\n' : `Removed the service and its files. The config stays in ${d.config} (use --purge to remove it).\n`);
  return 0;
}

/**
 * `status`: the service state, the hub and the last connection (from the status file the agent writes).
 * Works without admin rights: the hub then comes from the status file. Exits 0 when the service runs, else 3.
 */
export async function statusCommand(args: string[], partial: Partial<CommandDeps> = {}): Promise<number> {
  const d = withDefaults(partial);
  if (refuseConfigFlag('status', args, d)) return EXIT_USAGE;
  const state = await d.serviceState().catch((): ServiceState => 'unknown');
  const last = await readStatus(statusFile(d.config));
  let hub: string;
  try {
    hub = new URL((await loadConfig(d.config)).hubUrl).origin;
  } catch (err) {
    hub = last?.hub ?? `unknown (${err instanceof Error ? err.message : String(err)})`;
  }
  const connection = !last
    ? 'unknown (the agent has not reported a connection yet)'
    : last.connected
      ? `connected since ${last.at}`
      : `not connected since ${last.at}: ${last.detail}`;
  d.out(`service: ${state}\nhub: ${hub}\nconnection: ${connection}\nconfig: ${d.config}\nlogs: ${d.manager.logs}\nversion: ${VERSION}\n`);
  return state === 'running' ? 0 : 3;
}
