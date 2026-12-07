import { eq } from 'drizzle-orm';
import { can } from '@printhub/shared';
import type { Db } from '../db/client.js';
import { printerGrants, users } from '../db/schema.js';
import { discordPayload, ntfyPayload, type NotifyEvent } from './format.js';
import { sendDiscord, sendNtfy, type FetchFn, type SendResult } from './senders.js';
import { getInstallDiscord, getNtfy, getPrefs, getPrinterDiscord, type WarnLog } from './settings.js';

export interface Target {
  channel: 'ntfy' | 'discord';
  target: 'user' | 'install' | 'printer';
  userId?: string;
  printerId?: string;
  /** Builds the payload and sends it; closes over the decrypted destination. */
  send: (fetchFn: FetchFn) => Promise<SendResult>;
}

/**
 * Everyone and everywhere this event goes, decided now: enabled users who can view the printer (minus the
 * actor) whose scope matches, on their own ntfy, plus at most one Discord webhook.
 */
export function targetsFor(db: Db, key: Buffer, e: NotifyEvent, log?: WarnLog): Target[] {
  // Test sends are addressed directly by their endpoint.
  if (e.kind === 'test' || e.printerId === null) return [];
  const { kind, printerId } = e;
  const out: Target[] = [];

  // Settings report which secret failed; the channel follows from the target.
  const warnLog: WarnLog | undefined = log && {
    warn: (obj, msg) => log.warn({ channel: (obj as { target?: string }).target === 'user' ? 'ntfy' : 'discord', ...obj }, msg),
  };

  const rows = db
    .select({ userId: printerGrants.userId, role: printerGrants.role, estop: printerGrants.estop, disabledAt: users.disabledAt })
    .from(printerGrants)
    .innerJoin(users, eq(users.id, printerGrants.userId))
    .where(eq(printerGrants.printerId, printerId))
    .all();

  for (const r of rows) {
    if (r.disabledAt !== null || r.userId === e.actorId) continue;
    const grant = { role: r.role, estop: r.estop };
    if (!can(grant, 'view')) continue;
    if (kind === 'approval' && !can(grant, 'approveJobs')) continue;
    if (kind === 'maintenance' && !can(grant, 'manage')) continue;

    const scope = getPrefs(db, r.userId)[kind];
    const matches =
      scope === 'all' ||
      (scope === 'mine' && e.userIds.includes(r.userId)) ||
      (scope === 'owned' && (e.userIds.includes(r.userId) || r.role === 'owner'));
    if (!matches) continue;

    const ntfy = getNtfy(db, key, r.userId, warnLog);
    if (!ntfy?.enabled) continue;
    out.push({
      channel: 'ntfy',
      target: 'user',
      userId: r.userId,
      send: (fetchFn) => sendNtfy(fetchFn, ntfy.server, ntfy.token, ntfyPayload(e, ntfy.topic)),
    });
  }

  const install = getInstallDiscord(db, key, warnLog);
  if (install.kinds.includes(kind)) {
    const printer = getPrinterDiscord(db, key, printerId, warnLog);
    const send = (url: string) => (fetchFn: FetchFn) => sendDiscord(fetchFn, url, discordPayload(e));
    if (printer.url) out.push({ channel: 'discord', target: 'printer', printerId, send: send(printer.url) });
    else if (printer.shared && install.url) out.push({ channel: 'discord', target: 'install', printerId, send: send(install.url) });
  }
  return out;
}
