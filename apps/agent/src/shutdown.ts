import { constants } from 'node:os';

/** A service stop must never hang: after this long the agent exits anyway. */
export const SHUTDOWN_TIMEOUT_MS = 5_000;

/**
 * The exit code for a stop caused by `signal`.
 *
 * SIGTERM (systemd, launchd) and SIGINT (WinSW sends Ctrl+C) are how the service managers stop the agent:
 * exit 0. Anything else (SIGHUP: terminal or console closed; SIGBREAK) is an unexpected stop and exits
 * 128 + the signal number. That matters on Windows: WinSW reports a child that exits 0 on its own as a clean
 * stop and does not run its `onfailure` restart, so an unexpected stop must exit non-zero. (systemd
 * `Restart=always` and launchd `KeepAlive` restart on any exit.)
 */
export function shutdownExitCode(signal: NodeJS.Signals): number {
  if (signal === 'SIGTERM' || signal === 'SIGINT') return 0;
  // SIGBREAK exists only on Windows, where it is 21; os.constants has no entry for it elsewhere.
  return 128 + (signal === 'SIGBREAK' ? 21 : (constants.signals[signal] ?? 0));
}

/** Runs `stop`, but gives up after `ms`. Errors count as stopped (the process is exiting anyway). */
export async function stopWithin(stop: () => Promise<void>, ms: number): Promise<'stopped' | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), ms); // not unref'd: it keeps the process alive until we decide
  });
  try {
    return await Promise.race([stop().then(() => 'stopped' as const, () => 'stopped' as const), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
