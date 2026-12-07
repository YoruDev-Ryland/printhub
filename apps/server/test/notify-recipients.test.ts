import { randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NotifyKind, NotifyScope } from '@printhub/shared';
import { openDb, type Db } from '../src/db/client.js';
import { notificationPrefs, printerGrants, printers, users } from '../src/db/schema.js';
import type { NotifyEvent } from '../src/notifications/format.js';
import { targetsFor } from '../src/notifications/recipients.js';
import {
  setInstallDiscord,
  setNtfy,
  setPrefs,
  setPrinterDiscordUrl,
} from '../src/notifications/settings.js';
import type { FetchFn } from '../src/notifications/senders.js';

const INSTALL_URL = 'https://discord.com/api/webhooks/111/INSTALLsegment';
const PRINTER_URL = 'https://discord.com/api/webhooks/222/PRINTERsegment';

let db: Db;
let key: Buffer;

const P = 'printer-1';

function addUser(id: string, disabled = false): void {
  db.insert(users)
    .values({ id, username: id, passwordHash: 'x', createdAt: 1, disabledAt: disabled ? 5 : null })
    .run();
}
const grant = (userId: string, role: 'viewer' | 'operator' | 'owner'): void => {
  db.insert(printerGrants).values({ printerId: P, userId, role, estop: false }).run();
};
const ntfy = (userId: string, enabled = true): void =>
  setNtfy(db, key, userId, { server: 'https://ntfy.example', topic: `t-${userId}`, token: null, enabled });

beforeEach(() => {
  db = openDb(':memory:');
  key = randomBytes(32);
  db.insert(printers).values({ id: P, name: 'Bench', driver: 'sim', createdAt: 1 }).run();
  for (const u of ['alice', 'bob', 'carol', 'dave']) addUser(u);
  addUser('erin', true);
  grant('alice', 'owner');
  grant('bob', 'operator');
  grant('carol', 'viewer');
  grant('erin', 'operator');
  for (const u of ['alice', 'bob', 'carol', 'dave', 'erin']) ntfy(u);
});

const event = (over: Partial<NotifyEvent> = {}): NotifyEvent => ({
  kind: 'finished',
  printerId: P,
  printerName: 'Bench',
  userIds: ['bob'],
  actorId: null,
  title: 'Print finished on Bench',
  body: 'cube.3mf',
  link: null,
  at: 1000,
  ...over,
});
const prefs = (userId: string, p: Partial<Record<NotifyKind, NotifyScope>>): void => setPrefs(db, userId, p);
const ntfyUsers = (e: NotifyEvent): string[] =>
  targetsFor(db, key, e)
    .filter((t) => t.channel === 'ntfy')
    .map((t) => t.userId!)
    .sort();

describe('ntfy recipients', () => {
  it('mine on finished reaches only the job owner', () => {
    expect(ntfyUsers(event())).toEqual(['bob']);
  });

  it('owned adds the printer owners, and covers events about nobody', () => {
    prefs('alice', { finished: 'owned' });
    expect(ntfyUsers(event())).toEqual(['alice', 'bob']);
    expect(ntfyUsers(event({ userIds: [] }))).toEqual(['alice']);
  });

  it('all reaches every viewer, owned does not', () => {
    prefs('carol', { finished: 'owned' });
    expect(ntfyUsers(event())).toEqual(['bob']);
    prefs('carol', { finished: 'all' });
    expect(ntfyUsers(event())).toEqual(['bob', 'carol']);
  });

  it('off reaches nobody', () => {
    prefs('bob', { finished: 'off' });
    expect(ntfyUsers(event())).toEqual([]);
  });

  it('no delivery without view', () => {
    prefs('dave', { finished: 'all' });
    expect(ntfyUsers(event({ userIds: ['dave'] }))).toEqual([]);
  });

  it('disabled users get nothing', () => {
    prefs('erin', { finished: 'all' });
    expect(ntfyUsers(event({ userIds: ['erin'] }))).toEqual([]);
  });

  it('the actor is excluded even with all', () => {
    prefs('bob', { finished: 'all' });
    expect(ntfyUsers(event({ actorId: 'bob' }))).toEqual([]);
  });

  it('approval goes to owners with owned, not to viewers holding a stored owned', () => {
    db.insert(notificationPrefs).values({ userId: 'carol', kind: 'approval', scope: 'owned' }).run();
    expect(ntfyUsers(event({ kind: 'approval', userIds: ['bob'], actorId: 'bob' }))).toEqual(['alice']);
  });

  it('maintenance reaches only people who manage the printer, whatever others store', () => {
    db.insert(notificationPrefs).values({ userId: 'bob', kind: 'maintenance', scope: 'all' }).run();
    db.insert(notificationPrefs).values({ userId: 'carol', kind: 'maintenance', scope: 'owned' }).run();
    expect(ntfyUsers(event({ kind: 'maintenance', userIds: [] }))).toEqual(['alice']);
    prefs('alice', { maintenance: 'off' });
    expect(ntfyUsers(event({ kind: 'maintenance', userIds: [] }))).toEqual([]);
  });

  it('approval respects off', () => {
    prefs('alice', { approval: 'off' });
    expect(ntfyUsers(event({ kind: 'approval', userIds: ['bob'], actorId: 'bob' }))).toEqual([]);
  });

  it('a disabled ntfy setting gets no target', () => {
    ntfy('bob', false);
    expect(ntfyUsers(event())).toEqual([]);
  });

  it('a user without ntfy set up gets no target', () => {
    db.delete(notificationPrefs).run();
    addUser('frank');
    grant('frank', 'operator');
    expect(ntfyUsers(event({ userIds: ['frank'] }))).toEqual([]);
  });

  it('an unreadable token skips the target and warns without the secret', () => {
    setNtfy(db, key, 'bob', { server: 'https://ntfy.example', topic: 'secret-topic', token: 'tk_secret', enabled: true });
    const warn = vi.fn();
    const out = targetsFor(db, randomBytes(32), event(), { warn });
    expect(out).toEqual([]);
    expect(warn).toHaveBeenCalledWith({ channel: 'ntfy', target: 'user', userId: 'bob' }, expect.any(String));
    expect(JSON.stringify(warn.mock.calls)).not.toContain('tk_secret');
  });

  it('a target sends the ntfy payload to its own topic', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchFn = (async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(null, { status: 200 });
    }) as unknown as FetchFn;
    const [t] = targetsFor(db, key, event());
    expect(t).toMatchObject({ channel: 'ntfy', target: 'user', userId: 'bob' });
    await t!.send(fetchFn);
    expect(calls[0]!.url).toBe('https://ntfy.example/');
    expect(calls[0]!.body).toMatchObject({ topic: 't-bob', title: 'Print finished on Bench' });
  });
});

describe('Discord routing', () => {
  const discordTargets = (e = event()) => targetsFor(db, key, e).filter((t) => t.channel === 'discord');
  const setShared = (shared: boolean): void => {
    db.update(printers).set({ discordShared: shared }).run();
  };

  it('the printer webhook wins over the install webhook', async () => {
    setInstallDiscord(db, key, { url: INSTALL_URL });
    setPrinterDiscordUrl(db, key, P, PRINTER_URL);
    setShared(true);
    const out = discordTargets();
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ channel: 'discord', target: 'printer', printerId: P });
    const urls: string[] = [];
    await out[0]!.send((async (url: string) => {
      urls.push(url);
      return new Response(null, { status: 204 });
    }) as unknown as FetchFn);
    expect(urls).toEqual([PRINTER_URL]);
  });

  it('shared plus an install webhook posts to the install', async () => {
    setInstallDiscord(db, key, { url: INSTALL_URL });
    setShared(true);
    const out = discordTargets();
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ channel: 'discord', target: 'install' });
    const urls: string[] = [];
    await out[0]!.send((async (url: string) => {
      urls.push(url);
      return new Response(null, { status: 204 });
    }) as unknown as FetchFn);
    expect(urls).toEqual([INSTALL_URL]);
  });

  it('shared without an install webhook goes nowhere', () => {
    setShared(true);
    expect(discordTargets()).toEqual([]);
  });

  it('not shared goes nowhere', () => {
    setInstallDiscord(db, key, { url: INSTALL_URL });
    expect(discordTargets()).toEqual([]);
  });

  it('a kind outside the install list goes nowhere, even to the printer webhook', () => {
    setPrinterDiscordUrl(db, key, P, PRINTER_URL);
    setInstallDiscord(db, key, { url: INSTALL_URL, kinds: ['failed'] });
    expect(discordTargets()).toEqual([]);
    expect(discordTargets(event({ kind: 'failed' }))).toHaveLength(1);
  });

  it('unreadable webhooks warn and produce no target', () => {
    setPrinterDiscordUrl(db, key, P, PRINTER_URL);
    setInstallDiscord(db, key, { url: INSTALL_URL });
    setShared(true);
    const warn = vi.fn();
    expect(targetsFor(db, randomBytes(32), event({ userIds: [] }), { warn })).toEqual([]);
    expect(warn).toHaveBeenCalledWith({ channel: 'discord', target: 'printer', printerId: P }, expect.any(String));
  });
});
