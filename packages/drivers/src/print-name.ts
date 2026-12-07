const MAX_LENGTH = 100;
/** Letters NFKD does not decompose. */
const TRANSLITERATE: Record<string, string> = { ø: 'o', Ø: 'O', æ: 'ae', Æ: 'AE', ß: 'ss', đ: 'd', Đ: 'D', ł: 'l', Ł: 'L' };

/** Safe ASCII name for the printer: "<base>-<jobId first 8>.<ext>", [A-Za-z0-9._-] only, ≤ 100 chars. */
export function printerFileName(displayName: string, jobId: string, ext: 'gcode' | 'gcode.3mf'): string {
  const short = jobId.replace(/[^A-Za-z0-9]/g, '').slice(0, 8);
  const suffix = `-${short}.${ext}`;
  // A leading '.', '_' or '-' would make a hidden or option-like name: strip them along with edge underscores.
  const trim = (s: string) => s.replace(/_+$/, '').replace(/^[._-]+/, '');
  const base = trim(
    displayName
      .replace(/\.(gcode\.3mf|gcode|3mf)$/i, '')
      .normalize('NFKD')
      .replace(/\p{M}+/gu, '')
      .replace(/[øØæÆßđĐłŁ]/g, (c) => TRANSLITERATE[c]!)
      .replace(/[^A-Za-z0-9.-]/g, '_')
      .replace(/\.{2,}/g, '.')
      .replace(/^\.+/, '')
      .replace(/_+/g, '_'),
  );
  return `${trim(base.slice(0, MAX_LENGTH - suffix.length)) || 'print'}${suffix}`;
}
