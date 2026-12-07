import table from './hms-en.json' with { type: 'json' };

type Entry = string | Record<string, string>; // plain text = generic; object = per serial-prefix texts ('' = generic)
const tables = table as { device_hms: Record<string, Entry>; device_error: Record<string, Entry> };

const hex = (n: number, width: number): string => (n >>> 0).toString(16).toUpperCase().padStart(width, '0');

/** HMS entry `{attr, code}` → "0300_0100_0001_0007". */
export function formatHms(attr: number, code: number): string {
  return [attr >>> 16, attr & 0xffff, code >>> 16, code & 0xffff].map((n) => hex(n, 4)).join('_');
}

/** `print_error` int → "0700_8006". */
export function formatPrintError(n: number): string {
  const h = hex(n, 8);
  return `${h.slice(0, 4)}_${h.slice(4)}`;
}

/** Look up the English text of an HMS ("0300_0100_0001_0007") or print_error ("0700_8006") code. */
export function hmsLookup(code: string, serialPrefix: string): { message: string; action: string | null } | null {
  const key = code.replaceAll('_', '').toUpperCase();
  const entry = (key.length === 16 ? tables.device_hms : key.length === 8 ? tables.device_error : {})[key];
  if (entry === undefined) return null;
  const message = typeof entry === 'string' ? entry : (entry[serialPrefix.toUpperCase()] ?? entry['']);
  // The vendored table carries no separate action text, and we don't invent any.
  return message ? { message, action: null } : null;
}
