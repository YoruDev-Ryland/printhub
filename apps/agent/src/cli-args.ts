/** A bad command line: main prints the message and the usage, and exits 64 (EX_USAGE). */
export class UsageError extends Error {}

/** The value after `--<name>`, or undefined when the flag is absent. */
export function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const v = args[i + 1];
  if (v === undefined || v.startsWith('--')) throw new UsageError(`--${name} needs a value`);
  return v;
}
