import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import type { JobView } from '@printhub/shared';
import { EventBus } from '../src/bus/event-bus.js';
import { openDb, type Db } from '../src/db/client.js';
import { jobs, maintenanceTasks, notificationMarks, printerGrants, printers, users } from '../src/db/schema.js';
import { MaintenanceChecker } from '../src/maintenance/checker.js';
import { printerTaskStates } from '../src/maintenance/query.js';
import { Notifier } from '../src/notifications/notifier.js';
import { Outbox } from '../src/notifications/outbox.js';
import type { FetchFn } from '../src/notifications/senders.js';
import { setInstallDiscord, setNtfy, setPrefs } from '../src/notifications/settings.js';

vi.mock('../src/maintenance/query.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/maintenance/query.js')>();
  return { ...real, printerTaskStates: vi.fn(real.printerTaskStates) };
});

const BASE = 'https://hub.example';
const HOUR = 3_600_000;
const DAY = 86_400_000;
const T0 = 1000 * DAY;
const P = 'printer-1';
const DISCORD_URL = 'https://discord.com/api/webhooks/111/INSTALLsegment';

interface Sent {
  url: string;
  body: { topic?: string; title?: string; message?: string; click?: string; tags?: string[]; embeds?: Array<{ title: string; description: string }> };
}

const silentLog = () => ({ warn: vi.fn(), error: vi.fn() });

let db: Db;
let bus: EventBus;
let key: Buffer;
let outbox: Outbox;
let sent: Sent[];
let fetchFn: FetchFn;
let log: ReturnType<typeof silentLog>;
let clock: number;
let seq = 0;
const started: { stop(): void }[] = [];

/** A notifier and a checker on the shared bus and database, as a hub run would have them. */
function hub(): MaintenanceChecker {
  const now = () => clock;
  const notifier = new Notifier({ db, bus, key, outbox, fetchFn, publicUrl: BASE, log, queue: { candidatesFor: () => [] }, now });
  notifier.start();
  const checker = new MaintenanceChecker({ db, bus, notify: (e, k) => notifier.maintenance(e, k), publicUrl: BASE, log, now });
  checker.start();
  started.push(checker, notifier);
  return checker;
}

/** Records a job that printed for `hours` and ended now, then announces its end. */
function print(hours: number, printerId = P): void {
  const id = `j${++seq}`;
  db.insert(jobs)
    .values({ id, printerId, fileName: 'cube.gcode', plate: 1, status: 'finished', createdAt: clock - hours * HOUR, startedAt: clock - hours * HOUR, endedAt: clock })
    .run();
  bus.publish({ type: 'job', printerId, job: { id, printerId, status: 'finished' } as JobView });
}

function task(over: Partial<typeof maintenanceTasks.$inferInsert> = {}): string {
  const id = over.id ?? `t${++seq}`;
  db.insert(maintenanceTasks)
    .values({ id, printerId: P, name: 'Oil the rails', unit: 'hours', every: 10, lastDoneAt: T0, lastDoneBy: null, createdAt: T0, ...over })
    .run();
  return id;
}

const drained = async () => {
  await new Promise((r) => setImmediate(r));
  await outbox.drain();
};
/** Discord posts about maintenance; the job's own finished post goes there too. */
const discordReminders = () =>
  sent.filter((s) => s.url === DISCORD_URL && s.body.embeds?.[0]?.title.startsWith('Bench: ')).map((s) => s.body.embeds![0]!);
const ntfySent = () => sent.filter((s) => s.body.topic !== undefined).map((s) => [s.body.topic, s.body.title, s.body.message]);

beforeEach(() => {
  db = openDb(':memory:');
  bus = new EventBus();
  key = randomBytes(32);
  log = silentLog();
  outbox = new Outbox({ log });
  sent = [];
  fetchFn = (async (url: string, init: RequestInit) => {
    sent.push({ url, body: JSON.parse(init.body as string) as Sent['body'] });
    return new Response(null, { status: 200 });
  }) as unknown as FetchFn;
  clock = T0 + HOUR;
  db.insert(printers).values({ id: P, name: 'Bench', driver: 'sim', createdAt: 1 }).run();
  for (const [id, role] of [
    ['alice', 'owner'],
    ['bob', 'operator'],
    ['carol', 'viewer'],
  ] as const) {
    db.insert(users).values({ id, username: id, passwordHash: 'x', createdAt: 1 }).run();
    db.insert(printerGrants).values({ printerId: P, userId: id, role, estop: false }).run();
    setNtfy(db, key, id, { server: 'https://ntfy.example', topic: `t-${id}`, token: null, enabled: true });
  }
  // Stored directly: the API refuses these scopes for maintenance, but the hub must not depend on that.
  setPrefs(db, 'bob', { maintenance: 'all' });
  setPrefs(db, 'carol', { maintenance: 'owned' });
});

afterEach(() => {
  for (const s of started.splice(0)) s.stop();
  outbox.close();
  vi.useRealTimers();
});

describe('maintenance checker', () => {
  it('crossing into due after a print notifies the owner once, and overdue once more', async () => {
    task();
    hub();
    print(9.5);
    await drained();
    expect(sent).toEqual([]);

    print(1);
    await drained();
    expect(ntfySent()).toEqual([['t-alice', 'Bench: Oil the rails is due', '10.5 of 10 print hours']]);
    expect(sent[0]!.body).toMatchObject({ click: `${BASE}/printers/${P}/maintenance`, tags: ['wrench'] });

    print(1);
    await drained();
    expect(sent).toHaveLength(1);

    print(1.5);
    await drained();
    expect(ntfySent().slice(1)).toEqual([['t-alice', 'Bench: Oil the rails is overdue', '13 of 10 print hours']]);
  });

  it('done starts a new reminder cycle', async () => {
    const id = task({ unit: 'prints', every: 2 });
    hub();
    print(1);
    print(1);
    await drained();
    expect(ntfySent()).toEqual([['t-alice', 'Bench: Oil the rails is due', '2 of 2 prints']]);

    clock += HOUR;
    db.update(maintenanceTasks).set({ lastDoneAt: clock, lastDoneBy: 'alice' }).where(eq(maintenanceTasks.id, id)).run();
    bus.publish({ type: 'maintenanceChanged', printerId: P });
    clock += HOUR;
    print(1);
    await drained();
    expect(sent).toHaveLength(1);

    clock += HOUR;
    print(1);
    await drained();
    expect(ntfySent().slice(1)).toEqual([['t-alice', 'Bench: Oil the rails is due', '2 of 2 prints']]);
  });

  it('restart does not repeat', async () => {
    task({ unit: 'prints', every: 1 });
    hub();
    print(1);
    await drained();
    expect(sent).toHaveLength(1);

    for (const s of started.splice(0)) s.stop();
    hub();
    await drained();
    expect(sent).toHaveLength(1);
  });

  it('a restart more than 30 days into a cycle does not repeat it', async () => {
    task({ unit: 'prints', every: 1 });
    db.insert(notificationMarks).values({ key: 'bed:printer-1:0', at: clock }).run();
    hub();
    print(1);
    await drained();
    expect(sent).toHaveLength(1);

    for (const s of started.splice(0)) s.stop();
    clock += 31 * DAY;
    hub();
    await drained();
    expect(sent).toHaveLength(1);
    // Other kinds' marks still age out.
    expect(db.select().from(notificationMarks).all().map((m) => m.key)).toEqual([expect.stringMatching(/^maint:/)]);
  });

  it('a restart forgets the reminders of tasks whose printer was deleted', async () => {
    db.insert(printers).values({ id: 'gone', name: 'Gone', driver: 'sim', createdAt: 1 }).run();
    const goneTask = task({ printerId: 'gone', unit: 'prints', every: 1 });
    const kept = task({ unit: 'prints', every: 1 });
    db.insert(notificationMarks)
      .values([
        { key: `maint:${goneTask}:${T0}:due`, at: clock },
        { key: `maint:${kept}:${T0}:due`, at: clock },
      ])
      .run();
    db.delete(printers).where(eq(printers.id, 'gone')).run();
    hub();
    expect(db.select().from(notificationMarks).all().map((m) => m.key)).toEqual([`maint:${kept}:${T0}:due`]);
  });

  it('a cycle that reached overdue does not step back to due when the interval is raised', async () => {
    const id = task({ unit: 'prints', every: 1 });
    hub();
    print(1);
    print(1);
    await drained();
    // The first print already made it due; the second, overdue.
    expect(ntfySent().map((s) => s[1])).toEqual(['Bench: Oil the rails is due', 'Bench: Oil the rails is overdue']);

    db.delete(notificationMarks).where(eq(notificationMarks.key, `maint:${id}:${T0}:due`)).run();
    db.update(maintenanceTasks).set({ every: 2 }).where(eq(maintenanceTasks.id, id)).run();
    bus.publish({ type: 'maintenanceChanged', printerId: P });
    await drained();
    expect(sent).toHaveLength(2);
  });

  it('a task already due when the hub starts is announced by the first sweep', async () => {
    task({ unit: 'days', every: 7, lastDoneAt: T0 - 8 * DAY, createdAt: T0 - 8 * DAY });
    hub();
    await drained();
    expect(ntfySent()).toEqual([['t-alice', 'Bench: Oil the rails is due', '8 of 7 days']]);
  });

  it('a day-based task becomes due on the hourly sweep', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    task({ unit: 'days', every: 7 });
    clock = T0 + 6.95 * DAY;
    hub();
    await drained();
    expect(sent).toEqual([]);

    clock = T0 + 7.04 * DAY;
    vi.advanceTimersByTime(HOUR);
    await drained();
    expect(ntfySent()).toEqual([['t-alice', 'Bench: Oil the rails is due', '7 of 7 days']]);
  });

  it('a maintenance change checks the printer at once', async () => {
    hub();
    task({ unit: 'prints', every: 1 });
    print(1);
    await drained();
    expect(sent).toHaveLength(1);
    db.update(maintenanceTasks).set({ every: 2 }).run();
    bus.publish({ type: 'maintenanceChanged', printerId: P });
    task({ name: 'Clean the bed', unit: 'prints', every: 1 });
    bus.publish({ type: 'maintenanceChanged', printerId: P });
    await drained();
    expect(ntfySent().slice(1)).toEqual([['t-alice', 'Bench: Clean the bed is due', '1 of 1 prints']]);
  });

  it('deleted printer: its tasks go, and the checker carries on with the others', async () => {
    db.insert(printers).values({ id: 'gone', name: 'Gone', driver: 'sim', createdAt: 1 }).run();
    db.insert(printerGrants).values({ printerId: 'gone', userId: 'alice', role: 'owner', estop: false }).run();
    task({ printerId: 'gone', unit: 'prints', every: 1 });
    const checker = hub();
    db.delete(printers).where(eq(printers.id, 'gone')).run();
    expect(db.select().from(maintenanceTasks).where(eq(maintenanceTasks.printerId, 'gone')).all()).toEqual([]);

    task({ unit: 'prints', every: 1 });
    expect(() => bus.publish({ type: 'job', printerId: 'gone', job: { id: 'jx', printerId: 'gone', status: 'finished' } as JobView })).not.toThrow();
    expect(() => bus.publish({ type: 'maintenanceChanged', printerId: 'gone' })).not.toThrow();
    print(1);
    expect(() => checker.sweep()).not.toThrow();
    await drained();
    expect(ntfySent()).toEqual([['t-alice', 'Bench: Oil the rails is due', '1 of 1 prints']]);
    expect(log.error).not.toHaveBeenCalled();
  });

  it('a failing printer is logged and the sweep goes on', async () => {
    db.insert(printers).values({ id: 'p0', name: 'Annex', driver: 'sim', createdAt: 0 }).run();
    task({ unit: 'prints', every: 1, lastDoneAt: T0 - DAY });
    db.insert(jobs).values({ id: 'old', printerId: P, fileName: 'a.gcode', plate: 1, status: 'finished', createdAt: T0, startedAt: T0, endedAt: T0 + 1 }).run();
    const real = vi.mocked(printerTaskStates).getMockImplementation()!;
    vi.mocked(printerTaskStates).mockImplementation((d, printerId, now) => {
      if (printerId === 'p0') throw new Error('boom');
      return real(d, printerId, now);
    });
    try {
      expect(() => hub()).not.toThrow();
    } finally {
      vi.mocked(printerTaskStates).mockImplementation(real);
    }
    await drained();
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error.mock.calls[0]![0]).toMatchObject({ printerId: 'p0' });
    expect(ntfySent()).toEqual([['t-alice', 'Bench: Oil the rails is due', '1 of 1 prints']]);
  });

  it('scope off sends nothing', async () => {
    setPrefs(db, 'alice', { maintenance: 'off' });
    task({ unit: 'prints', every: 1 });
    hub();
    print(1);
    await drained();
    expect(sent).toEqual([]);
  });

  it('an owner whose grant was removed gets nothing', async () => {
    db.delete(printerGrants).where(and(eq(printerGrants.printerId, P), eq(printerGrants.userId, 'alice'))).run();
    task({ unit: 'prints', every: 1 });
    hub();
    print(1);
    await drained();
    expect(sent).toEqual([]);
  });

  it('Discord gets it when the install kinds include it', async () => {
    db.update(printers).set({ discordShared: true }).run();
    setInstallDiscord(db, key, { url: DISCORD_URL });
    task({ unit: 'prints', every: 1 });
    hub();
    print(1);
    await drained();
    expect(discordReminders()).toEqual([expect.objectContaining({ title: 'Bench: Oil the rails is due', description: '1 of 1 prints' })]);

    setInstallDiscord(db, key, { kinds: ['finished'] });
    task({ name: 'Clean the bed', unit: 'prints', every: 1 });
    bus.publish({ type: 'maintenanceChanged', printerId: P });
    await drained();
    expect(discordReminders()).toHaveLength(1);
    expect(ntfySent().map((s) => s[1])).toEqual(['Bench: Oil the rails is due', 'Bench: Clean the bed is due']);
  });
});
