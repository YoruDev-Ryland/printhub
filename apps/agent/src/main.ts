#!/usr/bin/env node
// printhub-agent: the Printhub site agent. `run` is what the OS service starts.
import { AgentConfigError, configFromEnv, loadConfig } from './config.js';
import { UsageError, flag } from './cli-args.js';
import { defaultFactories } from '@printhub/drivers';
import { realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { isSea } from 'node:sea';
import { AGENT_FEATURE_CONSOLE, AGENT_FEATURE_MOTION, AGENT_FEATURE_PRINT, AGENT_FEATURE_UPDATE } from '@printhub/shared';
import { AgentCameras } from './cameras.js';
import { Go2rtcProcess, detectFfmpeg, go2rtcBinary } from './go2rtc.js';
import { HubConnection } from './hub-connection.js';
import { consoleLogger } from './log.js';
import { configFile, dataDir, serviceConfigFile } from './paths.js';
import { clearTransfers } from './print.js';
import { probeBambuCommand } from './probe-bambu.js';
import { AgentRuntime } from './runtime.js';
import { installCommand, serviceManager, statusCommand, uninstallCommand } from './service/index.js';
import type { ServiceManager } from './service/common.js';
import { applyUpdateCommand, upgradeCommand } from './update/apply.js';
import { trustedReleaseKeys } from './update/keys.js';
import { AgentUpdater, takeUpdateResult, updateResultFile } from './update/updater.js';
import { SHUTDOWN_TIMEOUT_MS, shutdownExitCode, stopWithin } from './shutdown.js';
import { statusFile, writeStatus } from './status.js';
import { VERSION } from './version.js';

/** sysexits.h: EX_USAGE and EX_CONFIG. install/uninstall exit EX_NOPERM (77) without admin/root. */
const EXIT_USAGE = 64;
const EXIT_CONFIG = 78;

const USAGE = `Usage:
  printhub-agent run [--config <path>]       run in the foreground (what the service runs; install, uninstall
                                             and status always use the fixed per-OS config path). Without
                                             --config, PRINTHUB_HUB_URL and PRINTHUB_AGENT_KEY together replace
                                             the config file (the container image runs this way)
  printhub-agent install [--hub <url>] [--key <pha_…>] [--name <display>]
                                             (admin/root: installs or updates the service; asks for what is
                                             missing, or keeps the installed hub and key; the key can also come
                                             from PRINTHUB_AGENT_KEY; --no-prompt never asks)
  printhub-agent uninstall [--purge]          (admin/root; --purge also removes the config)
  printhub-agent status
  printhub-agent probe-bambu --host <ip> --serial <serial> [--out <file>] [--no-verify] [--try-light]
                            [--try-storage]
                                             (reads the printer's access code from stdin; exit 0 connected,
                                             2 wrong code, 3 TLS, 4 unreachable, 5 not idle for --try-storage)
  printhub-agent --version`;

/**
 * Why this agent cannot update itself, or null when it can: only the installed service (the packaged executable
 * in the install dir, with the fixed config) can hand an update to `apply-update`.
 */
function selfUpdateBlocker(manager: ServiceManager, config: string): string | null {
  if (process.env.PRINTHUB_AGENT_CONTAINER) return 'This agent runs as a container; update it by pulling the new image';
  if (!isSea()) return 'This agent runs from source; update it by hand';
  const real = (p: string): string => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  if (real(dirname(process.execPath)) !== real(manager.installDir) || config !== serviceConfigFile()) {
    return 'This agent is not running as the installed service; update it by running install from the new release';
  }
  return null;
}

async function run(args: string[]): Promise<number | null> {
  // The status file and the transfers folder go next to `file` even when the environment holds the config.
  const given = flag(args, 'config');
  const file = given ?? configFile();
  const fromEnv = given === undefined ? configFromEnv() : null;
  if (!fromEnv && given === undefined && process.env.PRINTHUB_AGENT_CONTAINER) {
    throw new AgentConfigError('Set PRINTHUB_HUB_URL (the hub address) and PRINTHUB_AGENT_KEY (the key from Settings → Agents)');
  }
  const config = fromEnv ?? (await loadConfig(file));
  const log = consoleLogger();
  log.info(`Printhub agent ${VERSION} starting (${process.platform}-${process.arch}, config ${fromEnv ? 'from the environment' : file})`);
  // `printhub-agent status` reads this. Writes are queued so the file ends with the latest state; a failed
  // write never stops the agent.
  const status = statusFile(file);
  const hub = new URL(config.hubUrl).origin;
  let statusWarned = false;
  let statusWrites: Promise<void> = Promise.resolve();
  const onStatus = (s: { connected: boolean; detail: string }): Promise<void> =>
    (statusWrites = statusWrites
      .then(() => writeStatus(status, { hub, ...s }))
      .catch((err: unknown) => {
        if (statusWarned) return;
        statusWarned = true;
        log.warn(`cannot write ${status}: ${err instanceof Error ? err.message : String(err)}`);
      }));
  // Checked once at start: the hub tells viewers when snapshots of H.264 cameras need ffmpeg here.
  const ffmpeg = await detectFfmpeg(go2rtcBinary());
  if (!ffmpeg) log.warn('ffmpeg not found (next to go2rtc or on PATH): camera snapshots of Bambu printers will not work');
  // Files of prints that were in flight when the agent last stopped.
  const data = dataDir(file);
  await clearTransfers(data).catch((err: unknown) => log.warn(`cannot empty the transfers folder: ${err instanceof Error ? err.message : String(err)}`));
  // Updates: only the installed service can apply them. The result of the last one is reported in hello.
  const manager = serviceManager();
  const cannotUpdate = selfUpdateBlocker(manager, file);
  const lastUpdate = cannotUpdate ? undefined : await takeUpdateResult(updateResultFile(manager.installDir), manager.updateDir);
  if (lastUpdate) {
    log.info(lastUpdate.ok ? `updated to ${lastUpdate.version}` : `the update to ${lastUpdate.version} failed: ${lastUpdate.error ?? 'unknown error'}`);
  }
  const conn = new HubConnection({
    hubUrl: config.hubUrl,
    agentKey: config.agentKey,
    version: VERSION,
    ffmpeg,
    features: cannotUpdate ? [AGENT_FEATURE_PRINT, AGENT_FEATURE_CONSOLE, AGENT_FEATURE_MOTION] : [AGENT_FEATURE_PRINT, AGENT_FEATURE_CONSOLE, AGENT_FEATURE_MOTION, AGENT_FEATURE_UPDATE],
    ...(lastUpdate ? { lastUpdate } : {}),
    log,
    onStatus: (s) => {
      // The hub fails the jobs of prints in flight when the link drops: stop them here too.
      if (!s.connected) runtime.abortPrints();
      void onStatus(s);
    },
  });
  const runtime = new AgentRuntime(conn, defaultFactories(), log, { hubUrl: config.hubUrl, key: config.agentKey, dataDir: data });
  const updater = cannotUpdate
    ? null
    : new AgentUpdater({
        conn,
        log,
        version: VERSION,
        platform: `${process.platform}-${process.arch}`,
        updateDir: manager.updateDir,
        keys: trustedReleaseKeys(),
        busy: () => (runtime.printsInFlight() > 0 ? 'A print is being sent to a printer; try again once it has started' : null),
        unsupported: () => cannotUpdate,
        handOff: () => manager.startUpdate(),
      });
  // go2rtc starts on the first camera request (streams start on demand).
  const go2rtc = new Go2rtcProcess({ binary: go2rtcBinary(), log });
  const cameras = new AgentCameras({
    conn,
    drivers: (id) => runtime.driver(id),
    go2rtc,
    ffmpeg,
    hubUrl: config.hubUrl,
    agentKey: config.agentKey,
    log,
  });

  let stopping = false;
  const shutdown = (signal: NodeJS.Signals): void => {
    if (stopping) return;
    stopping = true;
    const code = shutdownExitCode(signal);
    log.info(`${signal} received; stopping${code === 0 ? '' : ` (unexpected stop: exit ${code} so the service manager restarts it)`}`);
    void (async () => {
      const stop = async (): Promise<void> => {
        updater?.stop();
        await conn.stop();
        await onStatus({ connected: false, detail: `agent stopped (${signal})` });
        await cameras.stop();
        await runtime.stop();
      };
      // A service stop must never hang (a driver or go2rtc that does not answer).
      if ((await stopWithin(stop, SHUTDOWN_TIMEOUT_MS)) === 'timeout') {
        log.warn(`shutdown took longer than ${SHUTDOWN_TIMEOUT_MS / 1000} s; exiting anyway`);
      }
      process.exit(code);
    })();
  };
  for (const s of ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP'] as const) process.on(s, () => shutdown(s));
  // Anything unexpected: exit non-zero and let the service manager restart us (within 5 s).
  process.on('uncaughtException', (err) => {
    log.error(`uncaught exception: ${err.stack ?? err.message}`);
    process.exit(1);
  });
  process.on('unhandledRejection', (err) => {
    log.error(`unhandled rejection: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    process.exit(1);
  });

  conn.start();
  return null; // keeps running until a signal
}

/**
 * Opened with no command from Explorer (a double-click): the console window would close before anyone read the
 * usage, so say what to do and wait for Enter.
 */
async function doubleClicked(): Promise<number> {
  process.stdout.write(
    'This is the Printhub agent. It runs as a Windows service and has no window of its own.\n\n' +
      'To install or update it, run printhub-agent-setup.exe from the release page,\n' +
      'or from an administrator PowerShell in this folder:  .\\printhub-agent.exe install\n\n' +
      'Press Enter to close this window.',
  );
  await new Promise<void>((resolve) => {
    process.stdin.once('data', () => resolve());
    process.stdin.resume();
  });
  return 0;
}

async function main(argv: string[]): Promise<number | null> {
  const [cmd, ...args] = argv;
  if (!cmd && process.platform === 'win32' && process.stdin.isTTY) return doubleClicked();
  switch (cmd) {
    case '--version':
    case '-v':
    case 'version':
      process.stdout.write(`${VERSION}\n`);
      return 0;
    case 'run':
      return run(args);
    case 'status':
      return statusCommand(args);
    case 'probe-bambu':
      return probeBambuCommand(args);
    case 'install':
      return installCommand(args);
    case 'uninstall':
      return uninstallCommand(args);
    case 'upgrade':
      return upgradeCommand(args);
    case 'apply-update':
      return applyUpdateCommand(args);
    case '--help':
    case '-h':
    case 'help':
      process.stdout.write(`${USAGE}\n`);
      return 0;
    default:
      throw new UsageError(cmd ? `unknown command "${cmd}"` : 'no command given');
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    if (code !== null) process.exit(code);
  },
  (err: unknown) => {
    if (err instanceof AgentConfigError) {
      process.stderr.write(`printhub-agent: ${err.message}\n`);
      process.exit(EXIT_CONFIG);
    }
    if (err instanceof UsageError) {
      process.stderr.write(`printhub-agent: ${err.message}\n${USAGE}\n`);
      process.exit(EXIT_USAGE);
    }
    process.stderr.write(`printhub-agent: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    process.exit(1);
  },
);
