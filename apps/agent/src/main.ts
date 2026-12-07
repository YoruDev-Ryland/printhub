#!/usr/bin/env node
// printhub-agent: the Printhub site agent. `run` is what the OS service starts.
import { AgentConfigError, loadConfig } from './config.js';
import { UsageError, flag } from './cli-args.js';
import { defaultFactories } from '@printhub/drivers';
import { AGENT_FEATURE_PRINT } from '@printhub/shared';
import { AgentCameras } from './cameras.js';
import { Go2rtcProcess, detectFfmpeg, go2rtcBinary } from './go2rtc.js';
import { HubConnection } from './hub-connection.js';
import { consoleLogger } from './log.js';
import { configFile, dataDir } from './paths.js';
import { clearTransfers } from './print.js';
import { probeBambuCommand } from './probe-bambu.js';
import { AgentRuntime } from './runtime.js';
import { installCommand, statusCommand, uninstallCommand } from './service/index.js';
import { SHUTDOWN_TIMEOUT_MS, shutdownExitCode, stopWithin } from './shutdown.js';
import { statusFile, writeStatus } from './status.js';
import { VERSION } from './version.js';

/** sysexits.h: EX_USAGE and EX_CONFIG. install/uninstall exit EX_NOPERM (77) without admin/root. */
const EXIT_USAGE = 64;
const EXIT_CONFIG = 78;

const USAGE = `Usage:
  printhub-agent run [--config <path>]       run in the foreground (what the service runs; install, uninstall
                                             and status always use the fixed per-OS config path)
  printhub-agent install --hub <url> --key <pha_…> [--name <display>]   (admin/root: installs the service)
  printhub-agent uninstall [--purge]          (admin/root; --purge also removes the config)
  printhub-agent status
  printhub-agent probe-bambu --host <ip> --serial <serial> [--out <file>] [--no-verify] [--try-light]
                            [--try-storage]
                                             (reads the printer's access code from stdin; exit 0 connected,
                                             2 wrong code, 3 TLS, 4 unreachable, 5 not idle for --try-storage)
  printhub-agent --version`;

async function run(args: string[]): Promise<number | null> {
  const file = flag(args, 'config') ?? configFile();
  const config = await loadConfig(file);
  const log = consoleLogger();
  log.info(`Printhub agent ${VERSION} starting (${process.platform}-${process.arch}, config ${file})`);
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
  const conn = new HubConnection({
    hubUrl: config.hubUrl,
    agentKey: config.agentKey,
    version: VERSION,
    ffmpeg,
    features: [AGENT_FEATURE_PRINT],
    log,
    onStatus: (s) => {
      // The hub fails the jobs of prints in flight when the link drops: stop them here too.
      if (!s.connected) runtime.abortPrints();
      void onStatus(s);
    },
  });
  const runtime = new AgentRuntime(conn, defaultFactories(), log, { hubUrl: config.hubUrl, key: config.agentKey, dataDir: data });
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

async function main(argv: string[]): Promise<number | null> {
  const [cmd, ...args] = argv;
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
