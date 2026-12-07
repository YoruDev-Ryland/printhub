import { z } from 'zod';

/**
 * A printer host: a hostname or an IPv4 address, nothing else. The host ends up inside URLs and go2rtc source strings
 * (where `#` starts an option), so no scheme, port, path, credentials, query or fragment may slip through.
 * Underscores and one trailing dot are allowed: older versions accepted them and real LAN names use them.
 */
export const hostSchema = z
  .string()
  .min(1)
  .regex(/^[A-Za-z0-9_](?:[A-Za-z0-9_.-]{0,251}[A-Za-z0-9_])?\.?$/, 'host only: a hostname or IP address, no scheme, port or path');
