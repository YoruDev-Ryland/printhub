import { z } from 'zod';

export const NOTIFY_KINDS = ['finished', 'failed', 'attention', 'bed', 'approval', 'maintenance'] as const;
export type NotifyKind = (typeof NOTIFY_KINDS)[number];
export const NOTIFY_SCOPES = ['off', 'mine', 'owned', 'all'] as const;
export type NotifyScope = (typeof NOTIFY_SCOPES)[number];

export const DEFAULT_PREFS: Record<NotifyKind, NotifyScope> = {
  finished: 'mine',
  failed: 'mine',
  attention: 'mine',
  bed: 'mine',
  approval: 'owned',
  maintenance: 'owned',
};
export const DEFAULT_DISCORD_KINDS: NotifyKind[] = ['finished', 'failed', 'attention', 'bed', 'maintenance'];

export const NTFY_TOPIC_RE = /^[-_A-Za-z0-9]{1,64}$/;
export const DISCORD_WEBHOOK_RE = /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api(?:\/v\d+)?\/webhooks\/\d+\/[\w-]+$/;
export const DEFAULT_NTFY_SERVER = 'https://ntfy.sh';

const BAD_SCOPE = 'Approval requests can only be off or for printers you own';
const BAD_MAINTENANCE_SCOPE = 'Maintenance reminders can only be off or for printers you own';
const BAD_TOPIC = 'Topics use letters, numbers, - and _ (up to 64)';
const BAD_SERVER = "Enter the ntfy server's address, such as https://ntfy.sh";
const BAD_WEBHOOK = "That isn't a Discord webhook URL";

const isNtfyServer = (v: string): boolean => {
  if (v.length > 200) return false;
  try {
    const u = new URL(v);
    return (u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password && !u.search && !u.hash && !v.includes('?') && !v.includes('#');
  } catch {
    return false;
  }
};

const webhookUrl = z.string().max(300, BAD_WEBHOOK).regex(DISCORD_WEBHOOK_RE, BAD_WEBHOOK);

export const PrefsBodySchema = z
  .partialRecord(z.enum(NOTIFY_KINDS), z.enum(NOTIFY_SCOPES))
  .refine((b) => b.approval === undefined || b.approval === 'off' || b.approval === 'owned', { message: BAD_SCOPE })
  .refine((b) => b.maintenance === undefined || b.maintenance === 'off' || b.maintenance === 'owned', { message: BAD_MAINTENANCE_SCOPE });

export const NtfyBodySchema = z.object({
  server: z.string().refine(isNtfyServer, { message: BAD_SERVER }),
  topic: z.string().regex(NTFY_TOPIC_RE, BAD_TOPIC),
  token: z.string().min(1).max(200).nullable().optional(),
  enabled: z.boolean(),
});

export const DiscordBodySchema = z.object({
  url: webhookUrl.nullable().optional(),
  kinds: z
    .array(z.enum(NOTIFY_KINDS))
    .transform((k) => [...new Set(k)])
    .optional(),
});

export const PrinterDiscordBodySchema = z.object({ url: webhookUrl.nullable() });

export interface MyNotificationsView {
  prefs: Record<NotifyKind, NotifyScope>;
  ntfy: { server: string; topic: string; hasToken: boolean; enabled: boolean } | null;
  /** PRINTHUB_PUBLIC_URL is set, so messages carry links. */
  linksEnabled: boolean;
}
export interface AdminNotificationsView {
  discord: { configured: boolean; kinds: NotifyKind[] };
}
