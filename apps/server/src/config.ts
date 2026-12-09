import { isIP } from 'node:net';
import { z } from 'zod';

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export interface Config {
  dataDir: string;
  secretKey: Buffer;
  host: string;
  port: number;
  simulators: boolean;
  /** Session cookie `Secure` attribute: always, never, or `auto` (only for requests that arrived over HTTPS). */
  secureCookies: boolean | 'auto';
  /**
   * Addresses and CIDR ranges of reverse proxies whose X-Forwarded-For/-Proto/-Host are believed
   * (PRINTHUB_TRUSTED_PROXIES). Empty = trust nobody.
   */
  trustedProxies: string[];
  /** Base URL of the hub's go2rtc (camera relay for built-in printers), e.g. http://go2rtc:1984; null = none. */
  go2rtcUrl: string | null;
  /** Address people open Printhub at (PRINTHUB_PUBLIC_URL), for links in notifications; null = no links. */
  publicUrl: string | null;
  /** Largest accepted file upload, in bytes (PRINTHUB_MAX_UPLOAD_MB). */
  maxUploadBytes: number;
  /** The configured PRINTHUB_MAX_UPLOAD_MB, for user-facing copy. */
  maxUploadMb: number;
  /** The ffmpeg binary used to assemble timelapses (PRINTHUB_FFMPEG). */
  ffmpeg: string;
  /**
   * Where signed agent releases are fetched from (PRINTHUB_AGENT_UPDATES): a folder URL holding agent-manifest.json
   * and its .sig. Defaults to Printhub's latest GitHub release; null (`off`) turns agent updates off.
   */
  agentUpdatesUrl: string | null;
  /** One more trusted release key (PRINTHUB_AGENT_RELEASE_KEY, raw Ed25519 base64): for testing updates. */
  agentReleaseKey: string | null;
  /**
   * Keep each online camera's latest frame fresh in memory, so pages show a picture at once
   * (PRINTHUB_CAMERA_KEEP_FRESH, default on; `off` fetches frames only when someone looks).
   */
  cameraKeepFresh: boolean;
}

/** Printhub's latest GitHub release, where agent-manifest.json is published. */
export const DEFAULT_AGENT_UPDATES_URL = 'https://github.com/YoruDev-Ryland/printhub/releases/latest/download/';

const boolish = z
  .enum(['true', 'false'])
  .default('false')
  .transform((v) => v === 'true');

/** A PRINTHUB_TRUSTED_PROXIES entry split into its address, IP version and prefix length (null = no prefix). */
function parseRange(entry: string): { version: 4 | 6; prefix: number | null } | null {
  if (entry.includes('%')) return null; // zone ids never match a peer address
  const slash = entry.indexOf('/');
  const address = slash === -1 ? entry : entry.slice(0, slash);
  const version = isIP(address);
  if (version !== 4 && version !== 6) return null;
  if (slash === -1) return { version, prefix: null };
  const prefix = entry.slice(slash + 1);
  // /0 would trust every address (and the proxy matcher refuses it)
  if (!/^\d{1,3}$/.test(prefix) || Number(prefix) < 1 || Number(prefix) > (version === 4 ? 32 : 128)) return null;
  return { version, prefix: Number(prefix) };
}

/** Settings that are valid but probably a mistake, worded for the start-up log. */
export function configWarnings(config: Config): string[] {
  const broad = config.trustedProxies.filter((entry) => {
    const r = parseRange(entry);
    // Wider than any single provider publishes (Cloudflare's widest are an IPv4 /13 and an IPv6 /29).
    return r !== null && r.prefix !== null && r.prefix <= (r.version === 4 ? 8 : 24);
  });
  return broad.length === 0
    ? []
    : [
        `PRINTHUB_TRUSTED_PROXIES has very broad ranges (${broad.join(', ')}): anyone in them can set the client address, protocol and host Printhub sees. Name only your proxies.`,
      ];
}

const envSchema = z.object({
  PRINTHUB_DATA_DIR: z.string().min(1).default('/data'),
  PRINTHUB_SECRET_KEY: z
    .string({ error: 'PRINTHUB_SECRET_KEY is required (32 bytes, base64 encoded)' })
    .min(1, 'PRINTHUB_SECRET_KEY is required (32 bytes, base64 encoded)'),
  PRINTHUB_HOST: z.string().min(1).default('0.0.0.0'),
  PRINTHUB_PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  PRINTHUB_SIMULATORS: boolish,
  PRINTHUB_SECURE_COOKIES: z
    .enum(['true', 'false', 'auto'], { error: 'PRINTHUB_SECURE_COOKIES must be true, false or auto' })
    .default('auto')
    .transform((v) => (v === 'auto' ? 'auto' : v === 'true')),
  PRINTHUB_TRUSTED_PROXIES: z
    .string()
    .optional()
    .transform((v) => (v ?? '').split(',').map((s) => s.trim()).filter((s) => s !== ''))
    .superRefine((entries, ctx) => {
      // Names only the offending entries of this variable; never another setting's value.
      const bad = entries.filter((e) => parseRange(e) === null);
      if (bad.length > 0) {
        ctx.addIssue({
          code: 'custom',
          message: `PRINTHUB_TRUSTED_PROXIES must be a comma-separated list of IP addresses or CIDR ranges (such as 172.18.0.5 or 172.18.0.0/16); not valid: ${bad.map((b) => JSON.stringify(b)).join(', ')}`,
        });
      }
    }),
  PRINTHUB_MAX_UPLOAD_MB: z.coerce.number().int().min(1).max(10240).default(1024),
  PRINTHUB_FFMPEG: z.string().min(1).default('ffmpeg'),
  PRINTHUB_GO2RTC_URL: z
    .string()
    .optional()
    .transform((v) => (v && v.trim() !== '' ? v.trim() : null))
    .refine((v) => v === null || /^https?:\/\/[^/?#\s]+(\/[^?#\s]*)?$/i.test(v), {
      message: 'PRINTHUB_GO2RTC_URL must be an http(s) URL such as http://go2rtc:1984',
    }),
  PRINTHUB_PUBLIC_URL: z
    .string()
    .optional()
    .transform((v) => (v && v.trim() !== '' ? v.trim() : null))
    .refine((v) => v === null || /^https?:\/\/[^/?#\s]+(\/[^?#\s]*)?$/i.test(v), {
      message: 'PRINTHUB_PUBLIC_URL must be the address people open Printhub at, such as https://printhub.example.ts.net',
    }),
  PRINTHUB_AGENT_UPDATES: z
    .string()
    .optional()
    .transform((v) => (v === undefined || v.trim() === '' ? DEFAULT_AGENT_UPDATES_URL : v.trim()))
    .refine((v) => v === 'off' || /^https?:\/\/[^?#\s]+\/$/i.test(v), {
      message: 'PRINTHUB_AGENT_UPDATES must be off or an http(s) URL ending in / (the folder holding agent-manifest.json)',
    })
    .transform((v) => (v === 'off' ? null : v)),
  PRINTHUB_AGENT_RELEASE_KEY: z
    .string()
    .optional()
    .transform((v) => (v && v.trim() !== '' ? v.trim() : null))
    .refine((v) => v === null || /^[A-Za-z0-9+/]{43}=$/.test(v), {
      message: 'PRINTHUB_AGENT_RELEASE_KEY must be a raw Ed25519 public key in base64',
    }),
  PRINTHUB_CAMERA_KEEP_FRESH: z
    .string()
    .optional()
    .transform((v) => (v ?? 'on').trim().toLowerCase() || 'on')
    .refine((v) => v === 'on' || v === 'off', { message: 'PRINTHUB_CAMERA_KEEP_FRESH must be on or off' })
    .transform((v) => v === 'on'),
});

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const msg = parsed.error.issues
      .map((i) => {
        const name = String(i.path[0] ?? '');
        return i.message.includes(name) ? i.message : `${name}: ${i.message}`;
      })
      .join('; ');
    throw new ConfigError(`Invalid configuration: ${msg}`);
  }
  const e = parsed.data;
  const secretKey = Buffer.from(e.PRINTHUB_SECRET_KEY, 'base64');
  if (secretKey.length !== 32) {
    throw new ConfigError(
      `PRINTHUB_SECRET_KEY must decode to exactly 32 bytes (base64); got ${secretKey.length} bytes. Generate one with: openssl rand -base64 32`,
    );
  }
  return {
    dataDir: e.PRINTHUB_DATA_DIR,
    secretKey,
    host: e.PRINTHUB_HOST,
    port: e.PRINTHUB_PORT,
    simulators: e.PRINTHUB_SIMULATORS,
    secureCookies: e.PRINTHUB_SECURE_COOKIES,
    trustedProxies: e.PRINTHUB_TRUSTED_PROXIES,
    publicUrl: e.PRINTHUB_PUBLIC_URL === null ? null : e.PRINTHUB_PUBLIC_URL.replace(/\/+$/, ''),
    maxUploadBytes: e.PRINTHUB_MAX_UPLOAD_MB * 1024 * 1024,
    agentUpdatesUrl: e.PRINTHUB_AGENT_UPDATES,
    agentReleaseKey: e.PRINTHUB_AGENT_RELEASE_KEY,
    cameraKeepFresh: e.PRINTHUB_CAMERA_KEEP_FRESH,
    maxUploadMb: e.PRINTHUB_MAX_UPLOAD_MB,
    ffmpeg: e.PRINTHUB_FFMPEG,
    go2rtcUrl: e.PRINTHUB_GO2RTC_URL === null ? null : e.PRINTHUB_GO2RTC_URL.replace(/\/+$/, ''),
  };
}
