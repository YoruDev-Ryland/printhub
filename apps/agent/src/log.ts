/**
 * Plain log lines on stdout/stderr; the service manager (WinSW, systemd, launchd) captures them.
 * Callers never pass agent keys, printer secrets or camera URLs.
 */
export interface Logger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

export function consoleLogger(): Logger {
  const line = (level: string, msg: string): string => `${new Date().toISOString()} ${level} ${msg}`;
  return {
    info: (msg) => process.stdout.write(`${line('INFO', msg)}\n`),
    warn: (msg) => process.stderr.write(`${line('WARN', msg)}\n`),
    error: (msg) => process.stderr.write(`${line('ERROR', msg)}\n`),
  };
}

/** A logger whose lines start with `[prefix]`. */
export function prefixed(log: Logger, prefix: string): Logger {
  return {
    info: (msg) => log.info(`[${prefix}] ${msg}`),
    warn: (msg) => log.warn(`[${prefix}] ${msg}`),
    error: (msg) => log.error(`[${prefix}] ${msg}`),
  };
}
