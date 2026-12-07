import { eq } from 'drizzle-orm';
import {
  DEFAULT_DISCORD_KINDS,
  DEFAULT_PREFS,
  NOTIFY_KINDS,
  type NotifyKind,
  type NotifyScope,
} from '@printhub/shared';
import type { z } from 'zod';
import type { NtfyBodySchema, DiscordBodySchema } from '@printhub/shared';
import type { Db } from '../db/client.js';
import { meta, notificationPrefs, ntfySettings, printers } from '../db/schema.js';
import { decryptValue, encryptValue } from '../secrets/crypto.js';

type NtfyBody = z.infer<typeof NtfyBodySchema>;
type DiscordBody = z.infer<typeof DiscordBodySchema>;

/** `meta` keys holding the install-wide Discord webhook (encrypted) and the kinds it receives (JSON array). */
export const DISCORD_WEBHOOK_KEY = 'discord_webhook_enc';
export const DISCORD_KINDS_KEY = 'discord_kinds';

const installAad = 'printhub:discord:install';
const printerAad = (printerId: string): string => `printhub:discord:printer:${printerId}`;
const ntfyAad = (userId: string): string => `printhub:ntfy:${userId}`;

/** Where an unreadable secret is reported; never given the blob. */
export interface WarnLog {
  warn(obj: object, msg: string): void;
}

/** A stored secret that can't be decrypted (wrong key, tampering) counts as not set. */
function readSecret(key: Buffer, blob: string | null | undefined, aad: string, where: object, log?: WarnLog): string | null {
  if (!blob) return null;
  try {
    return decryptValue(key, blob, aad);
  } catch {
    log?.warn(where, 'stored notification secret is unreadable');
    return null;
  }
}

export function getPrefs(db: Db, userId: string): Record<NotifyKind, NotifyScope> {
  const out = { ...DEFAULT_PREFS };
  for (const r of db.select().from(notificationPrefs).where(eq(notificationPrefs.userId, userId)).all()) out[r.kind] = r.scope;
  return out;
}

export function setPrefs(db: Db, userId: string, patch: Partial<Record<NotifyKind, NotifyScope>>): void {
  db.transaction((tx) => {
    for (const kind of NOTIFY_KINDS) {
      const scope = patch[kind];
      if (scope === undefined) continue;
      tx.insert(notificationPrefs)
        .values({ userId, kind, scope })
        .onConflictDoUpdate({ target: [notificationPrefs.userId, notificationPrefs.kind], set: { scope } })
        .run();
    }
  });
}

export function getNtfy(
  db: Db,
  key: Buffer,
  userId: string,
  log?: WarnLog,
): { server: string; topic: string; token: string | null; enabled: boolean } | null {
  const row = db.select().from(ntfySettings).where(eq(ntfySettings.userId, userId)).get();
  if (!row) return null;
  const token = readSecret(key, row.tokenEnc, ntfyAad(userId), { target: 'user', userId }, log);
  // A token that can't be read would make requests fail with 401s: treat the whole setup as not set.
  if (row.tokenEnc && token === null) return null;
  return { server: row.server, topic: row.topic, token, enabled: row.enabled };
}

/** `token` undefined keeps the stored one, null clears it. */
export function setNtfy(db: Db, key: Buffer, userId: string, body: NtfyBody): void {
  const server = body.server.replace(/\/+$/, '');
  const base = { server, topic: body.topic, enabled: body.enabled, updatedAt: Date.now() };
  const tokenEnc = body.token === undefined ? undefined : body.token === null ? null : encryptValue(key, body.token, ntfyAad(userId));
  db.insert(ntfySettings)
    .values({ userId, ...base, tokenEnc: tokenEnc ?? null })
    .onConflictDoUpdate({ target: ntfySettings.userId, set: tokenEnc === undefined ? base : { ...base, tokenEnc } })
    .run();
}

export function clearNtfy(db: Db, userId: string): void {
  db.delete(ntfySettings).where(eq(ntfySettings.userId, userId)).run();
}

const metaValue = (db: Db, k: string): string | undefined => db.select().from(meta).where(eq(meta.key, k)).get()?.value;

const putMeta = (db: Pick<Db, 'insert'>, k: string, value: string): void => {
  db.insert(meta).values({ key: k, value }).onConflictDoUpdate({ target: meta.key, set: { value } }).run();
};

export function getInstallDiscord(db: Db, key: Buffer, log?: WarnLog): { url: string | null; kinds: NotifyKind[] } {
  const url = readSecret(key, metaValue(db, DISCORD_WEBHOOK_KEY), installAad, { target: 'install' }, log);
  let kinds: NotifyKind[] = [...DEFAULT_DISCORD_KINDS];
  const raw = metaValue(db, DISCORD_KINDS_KEY);
  if (raw !== undefined) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) kinds = NOTIFY_KINDS.filter((k) => parsed.includes(k));
    } catch {
      // A damaged list falls back to the defaults.
    }
  }
  return { url, kinds };
}

/** `url` undefined keeps the stored webhook, null clears it; `kinds` undefined keeps the list. */
export function setInstallDiscord(db: Db, key: Buffer, body: DiscordBody): void {
  db.transaction((tx) => {
    if (body.url === null) tx.delete(meta).where(eq(meta.key, DISCORD_WEBHOOK_KEY)).run();
    else if (body.url !== undefined) putMeta(tx, DISCORD_WEBHOOK_KEY, encryptValue(key, body.url, installAad));
    if (body.kinds !== undefined) putMeta(tx, DISCORD_KINDS_KEY, JSON.stringify(body.kinds));
  });
}

export function getPrinterDiscord(db: Db, key: Buffer, printerId: string, log?: WarnLog): { url: string | null; shared: boolean } {
  const row = db.select({ enc: printers.discordWebhookEnc, shared: printers.discordShared }).from(printers).where(eq(printers.id, printerId)).get();
  if (!row) return { url: null, shared: false };
  return { url: readSecret(key, row.enc, printerAad(printerId), { target: 'printer', printerId }, log), shared: row.shared };
}

export function setPrinterDiscordUrl(db: Db, key: Buffer, printerId: string, url: string | null): void {
  db.update(printers)
    .set({ discordWebhookEnc: url === null ? null : encryptValue(key, url, printerAad(printerId)) })
    .where(eq(printers.id, printerId))
    .run();
}
