import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import { eq } from 'drizzle-orm';
import type { PrinterSnapshot, PrinterState } from '@printhub/shared';
import { offlineSnapshot } from '@printhub/drivers';
import { EventBus, type BusEvent } from '../src/bus/event-bus.js';
import { openDb, type Db } from '../src/db/client.js';
import { jobs, printers, users } from '../src/db/schema.js';
import { setCostSettings } from '../src/costs/prices.js';
import { BusyError, activeJob, createJob, setJobStatus, toJobView, type JobRow } from '../src/jobs/registry.js';
import { JobTracker } from '../src/jobs/tracker.js';
import { testApp } from './helpers.js';
import { stubFactory, type StubDriver } from './support/stub-driver.js';

const RESTART = 'Printhub restarted while sending the file. Try again';
const TIMEOUT = "The printer didn't start the print";
const MIN = 60_000;

describe('job registry', () => {
  let db: Db;
  let pid: string;
  let uid: string;
  beforeEach(() => {
    db = openDb(':memory:');
    ({ pid, uid } = seed(db));
  });

  it('allows one active job per printer, enforced by the index', () => {
    const a = newJob(db, pid, uid, 'printing');
    expect(() => newJob(db, pid, uid, 'sending')).toThrow(BusyError);
    // Raw SQL hits the same partial unique index.
    expect(() =>
      db.$client
        .prepare(`insert into jobs (id, printer_id, file_name, plate, status, created_at) values (?, ?, 'x', 1, 'paused', 0)`)
        .run(randomUUID(), pid),
    ).toThrow(/UNIQUE/);
    setJobStatus(db, a.id, 'finished', { endedAt: 1 });
    expect(newJob(db, pid, uid, 'sending').status).toBe('sending');
    newJob(db, pid, uid, 'failed');
    expect(activeJob(db, pid)?.status).toBe('sending');
  });
});

describe('JobTracker', () => {
  let db: Db;
  let bus: EventBus;
  let pid: string;
  let uid: string;
  let now: number;
  let tracker: JobTracker;
  let events: Extract<BusEvent, { type: 'job' }>[];
  let cancels: string[];

  beforeEach(() => {
    vi.useFakeTimers();
    db = openDb(':memory:');
    bus = new EventBus();
    ({ pid, uid } = seed(db));
    now = 1_000_000;
    events = [];
    bus.subscribe((e) => {
      if (e.type === 'job') events.push(e);
    });
    cancels = [];
    tracker = new JobTracker(db, bus, () => now, {
      cancel: async (printerId) => {
        cancels.push(printerId);
      },
    });
  });
  afterEach(() => {
    tracker.stop();
    vi.useRealTimers();
  });

  const snap = (state: PrinterState, over: Partial<PrinterSnapshot> = {}): void =>
    bus.publish({ type: 'snapshot', snapshot: { ...offlineSnapshot(pid), state, ...over } });
  const row = (id: string): JobRow => db.select().from(jobs).where(eq(jobs.id, id)).get()!;

  it('starting + printing or paused → that status, with startedAt', () => {
    tracker.start();
    const a = newJob(db, pid, uid, 'starting');
    now += 5000;
    snap('printing');
    expect(row(a.id)).toMatchObject({ status: 'printing', startedAt: now });
    setJobStatus(db, a.id, 'finished');
    const b = newJob(db, pid, uid, 'starting');
    snap('paused');
    expect(row(b.id)).toMatchObject({ status: 'paused', startedAt: now });
  });

  it('starting ignores idle and finished (the timeout decides)', () => {
    tracker.start();
    const a = newJob(db, pid, uid, 'starting');
    for (const s of ['idle', 'finished'] as const) snap(s);
    expect(row(a.id).status).toBe('starting');
  });

  it("starting + error → start_failed with the snapshot's error message; cancelled when a cancel was requested", () => {
    tracker.start();
    const a = newJob(db, pid, uid, 'starting');
    now += 1;
    snap('error', { error: { code: 'X', message: 'Build plate not detected', action: null } });
    expect(row(a.id)).toMatchObject({ status: 'start_failed', error: 'Build plate not detected', endedAt: now });
    const b = newJob(db, pid, uid, 'starting');
    db.update(jobs).set({ cancelRequested: true }).where(eq(jobs.id, b.id)).run();
    snap('error', { error: { code: 'X', message: 'Build plate not detected', action: null } });
    expect(row(b.id)).toMatchObject({ status: 'cancelled', error: null, endedAt: now });
  });

  it('a sending job is left alone', () => {
    tracker.start();
    const a = newJob(db, pid, uid, 'sending');
    snap('printing');
    snap('idle');
    expect(row(a.id).status).toBe('sending');
  });

  it('printing ↔ paused follow the snapshot, and every change emits a job event', () => {
    tracker.start();
    const a = newJob(db, pid, uid, 'printing');
    snap('paused');
    expect(row(a.id).status).toBe('paused');
    snap('paused');
    snap('printing');
    expect(row(a.id).status).toBe('printing');
    expect(events.map((e) => [e.printerId, e.job.id, e.job.status])).toEqual([
      [pid, a.id, 'paused'],
      [pid, a.id, 'printing'],
    ]);
  });

  it('printing/paused + finished → finished, with endedAt', () => {
    tracker.start();
    const a = newJob(db, pid, uid, 'paused');
    now += 1;
    snap('finished');
    expect(row(a.id)).toMatchObject({ status: 'finished', endedAt: now, error: null });
  });

  it("printing + error → failed with the snapshot's error message", () => {
    tracker.start();
    const a = newJob(db, pid, uid, 'printing');
    snap('error', { error: { code: 'X', message: 'Nozzle clog', action: null } });
    expect(row(a.id)).toMatchObject({ status: 'failed', error: 'Nozzle clog', endedAt: now });
  });

  it('cancel then idle ends cancelled; idle without cancel ends failed', () => {
    tracker.start();
    const a = newJob(db, pid, uid, 'printing');
    db.update(jobs).set({ cancelRequested: true }).where(eq(jobs.id, a.id)).run();
    snap('idle');
    expect(row(a.id).status).toBe('cancelled');
    const b = newJob(db, pid, uid, 'paused');
    snap('idle');
    expect(row(b.id).status).toBe('failed');
  });

  it('offline changes nothing, and the job carries on when the driver reconnects', () => {
    tracker.start();
    const a = newJob(db, pid, uid, 'printing');
    snap('offline');
    expect(row(a.id).status).toBe('printing');
    snap('printing');
    snap('finished');
    expect(row(a.id).status).toBe('finished');
    expect(events.map((e) => e.job.status)).toEqual(['finished']);
  });

  it('starting for 6 min → start_failed with the timeout copy, checked every 15 s', () => {
    tracker.start();
    const a = newJob(db, pid, uid, 'sending');
    bus.publish({ type: 'job', printerId: pid, job: toJobView(db, setJobStatus(db, a.id, 'starting')) });
    now += 6 * MIN - 1000;
    vi.advanceTimersByTime(15_000);
    expect(row(a.id).status).toBe('starting');
    now += 1000;
    vi.advanceTimersByTime(15_000);
    expect(row(a.id)).toMatchObject({ status: 'start_failed', error: TIMEOUT, endedAt: now });
  });

  it('a job that just became starting is checked against the last snapshot at once', async () => {
    tracker.start();
    const a = newJob(db, pid, uid, 'sending');
    snap('printing');
    expect(row(a.id).status).toBe('sending');
    bus.publish({ type: 'job', printerId: pid, job: toJobView(db, setJobStatus(db, a.id, 'starting')) });
    await Promise.resolve();
    expect(row(a.id).status).toBe('printing');
    expect(events.map((e) => e.job.status)).toEqual(['starting', 'printing']);
  });

  it('restart turns sending into start_failed with the exact copy', () => {
    const a = newJob(db, pid, uid, 'sending');
    tracker.start();
    expect(row(a.id)).toMatchObject({ status: 'start_failed', error: RESTART, endedAt: now });
    expect(events.map((e) => e.job.status)).toEqual(['start_failed']);
  });

  it('restart counts the starting timeout from max(createdAt, tracker start), through the 15 s check', () => {
    const old = newJob(db, pid, uid, 'starting', now - 7 * MIN);
    tracker.start();
    // Not failed at boot: the printer may still be starting it.
    expect(row(old.id).status).toBe('starting');
    now += 6 * MIN - 1000;
    vi.advanceTimersByTime(15_000);
    expect(row(old.id).status).toBe('starting');
    now += 1000;
    vi.advanceTimersByTime(15_000);
    expect(row(old.id)).toMatchObject({ status: 'start_failed', error: TIMEOUT });
  });

  it('starting + cancel requested ignores the idle snapshot from before the start', async () => {
    tracker.start();
    snap('idle');
    const a = newJob(db, pid, uid, 'sending');
    db.update(jobs).set({ cancelRequested: true }).where(eq(jobs.id, a.id)).run();
    bus.publish({ type: 'job', printerId: pid, job: toJobView(db, setJobStatus(db, a.id, 'starting')) });
    await Promise.resolve();
    snap('idle');
    expect(row(a.id).status).toBe('starting');
    expect(cancels).toEqual([]);
  });

  it('starting + cancel requested: the printer seen printing gets a cancel, and idle afterwards ends the job cancelled', () => {
    tracker.start();
    const a = newJob(db, pid, uid, 'starting');
    db.update(jobs).set({ cancelRequested: true }).where(eq(jobs.id, a.id)).run();
    snap('printing');
    expect(cancels).toEqual([pid]);
    expect(row(a.id).status).toBe('printing');
    // One cancel, not one per snapshot.
    snap('printing');
    expect(cancels).toEqual([pid]);
    now += 1;
    snap('idle');
    expect(row(a.id)).toMatchObject({ status: 'cancelled', endedAt: now });
  });

  it('starting + cancel requested: a printer that never starts ends the job cancelled at the starting timeout', () => {
    tracker.start();
    const a = newJob(db, pid, uid, 'sending');
    db.update(jobs).set({ cancelRequested: true }).where(eq(jobs.id, a.id)).run();
    bus.publish({ type: 'job', printerId: pid, job: toJobView(db, setJobStatus(db, a.id, 'starting')) });
    now += 6 * MIN;
    vi.advanceTimersByTime(15_000);
    expect(row(a.id)).toMatchObject({ status: 'cancelled', error: null, endedAt: now });
    expect(cancels).toEqual([]);
  });

  it('a failing follow-up cancel is only logged', async () => {
    tracker.stop();
    const warnings: unknown[] = [];
    tracker = new JobTracker(db, bus, () => now, {
      cancel: async () => {
        throw new Error('No print to cancel');
      },
      log: { warn: (obj) => warnings.push(obj) },
    });
    tracker.start();
    const a = newJob(db, pid, uid, 'starting');
    db.update(jobs).set({ cancelRequested: true }).where(eq(jobs.id, a.id)).run();
    snap('printing');
    await vi.waitFor(() => expect(warnings).toHaveLength(1));
    expect(row(a.id).status).toBe('printing');
  });
});

describe('job commands and live events', () => {
  const PASSWORD = 'correct horse battery';
  let app: FastifyInstance;
  let db: Db;
  let stub: StubDriver;
  const sockets: WebSocket[] = [];

  afterEach(async () => {
    for (const s of sockets.splice(0)) s.terminate();
    await app?.close();
  });

  const cookieOf = (res: { cookies: { name: string; value: string }[] }) =>
    `ph_session=${res.cookies.find((x) => x.name === 'ph_session')!.value}`;

  async function boot() {
    const stubs = stubFactory();
    ({ app, db } = await testApp({}, { driverFactories: { sim: stubs.factory } }));
    await app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'alice', password: PASSWORD } });
    const alice = cookieOf(
      await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } }),
    );
    const add = async (username: string) => {
      const inv = await app.inject({ method: 'POST', url: '/api/invites', headers: { cookie: alice }, payload: {} });
      const res = await app.inject({ method: 'POST', url: `/api/invites/${inv.json().token}/accept`, payload: { username, password: PASSWORD } });
      return { id: res.json().id as string, cookie: cookieOf(res) };
    };
    const bob = await add('bob');
    const carol = await add('carol');
    const aliceId = db.select().from(users).where(eq(users.username, 'alice')).get()!.id;
    const pid = (
      await app.inject({
        method: 'POST',
        url: '/api/printers',
        headers: { cookie: alice },
        payload: { name: 'P', driver: 'sim', config: { profile: 'p2s' }, ownerUserIds: [aliceId] },
      })
    ).json().id as string;
    await app.inject({ method: 'PUT', url: `/api/printers/${pid}/access/${bob.id}`, headers: { cookie: alice }, payload: { role: 'operator', estop: false } });
    for (let i = 0; i < 100 && !stubs.drivers.get(pid); i++) await new Promise((r) => setTimeout(r, 10));
    stub = stubs.drivers.get(pid)!;
    return { alice: { id: aliceId, cookie: alice }, bob, carol, pid };
  }

  const command = (cookie: string, pid: string, kind: string) =>
    app.inject({ method: 'POST', url: `/api/printers/${pid}/commands`, headers: { cookie }, payload: { kind } });
  const row = (id: string) => db.select().from(jobs).where(eq(jobs.id, id)).get()!;

  it('an operator can cancel their own job, not another\'s, and not a print with no job', async () => {
    const { alice, bob, pid } = await boot();
    stub.set({ state: 'printing' });

    // No job: a print started outside Printhub. Only owners.
    expect((await command(bob.cookie, pid, 'cancel')).statusCode).toBe(403);
    expect((await command(bob.cookie, pid, 'pause')).statusCode).toBe(403);

    const theirs = createJob(db, { printerId: pid, fileId: null, fileName: 'a.gcode', plate: 1, userId: alice.id, status: 'printing', thumbnail: null });
    expect((await command(bob.cookie, pid, 'cancel')).statusCode).toBe(403);
    expect((await command(bob.cookie, pid, 'resume')).statusCode).toBe(403);
    expect(row(theirs.id).cancelRequested).toBe(false);
    setJobStatus(db, theirs.id, 'finished');

    const mine = createJob(db, { printerId: pid, fileId: null, fileName: 'b.gcode', plate: 1, userId: bob.id, status: 'printing', thumbnail: null });
    expect((await command(bob.cookie, pid, 'pause')).statusCode).toBe(202);
    expect((await command(bob.cookie, pid, 'resume')).statusCode).toBe(202);
    expect(row(mine.id).cancelRequested).toBe(false);
    expect((await command(bob.cookie, pid, 'cancel')).statusCode).toBe(202);
    expect(row(mine.id).cancelRequested).toBe(true);
    expect(stub.calls.map((c) => c.kind)).toEqual(['pause', 'resume', 'cancel']);
  });

  it('an owner can cancel anyone\'s job and a print with no job', async () => {
    const { alice, bob, pid } = await boot();
    stub.set({ state: 'printing' });
    expect((await command(alice.cookie, pid, 'cancel')).statusCode).toBe(202);
    const j = createJob(db, { printerId: pid, fileId: null, fileName: 'b.gcode', plate: 1, userId: bob.id, status: 'printing', thumbnail: null });
    expect((await command(alice.cookie, pid, 'cancel')).statusCode).toBe(202);
    expect(row(j.id).cancelRequested).toBe(true);
  });

  it('cancel then idle ends cancelled; idle without cancel ends failed (through the hub)', async () => {
    const { bob, pid } = await boot();
    stub.set({ state: 'printing' });
    const a = createJob(db, { printerId: pid, fileId: null, fileName: 'a.gcode', plate: 1, userId: bob.id, status: 'printing', thumbnail: null });
    expect((await command(bob.cookie, pid, 'cancel')).statusCode).toBe(202);
    stub.set({ state: 'idle' });
    expect(row(a.id).status).toBe('cancelled');

    stub.set({ state: 'printing' });
    const b = createJob(db, { printerId: pid, fileId: null, fileName: 'b.gcode', plate: 1, userId: bob.id, status: 'printing', thumbnail: null });
    stub.set({ state: 'idle' });
    expect(row(b.id).status).toBe('failed');
  });

  it('cancelling a send with no start in flight ends it cancelled with the currency', async () => {
    const { alice, pid } = await boot();
    setCostSettings(db, { currency: 'EUR' });
    const plan = [{ material: 'PLA', colorHex: null, grams: 50, pricePerKg: 20 }];
    const j = createJob(db, { printerId: pid, fileId: null, fileName: 'a.gcode', plate: 1, userId: alice.id, status: 'sending', thumbnail: null, filamentJson: plan });
    expect((await command(alice.cookie, pid, 'cancel')).statusCode).toBe(202);
    expect(row(j.id)).toMatchObject({ status: 'cancelled', usedG: null, cost: null, costPartial: false, currency: 'EUR' });
  });

  it('ws sends job events only to viewers', async () => {
    const { alice, bob, carol, pid } = await boot();
    const connect = async (cookie: string) => {
      const msgs: { type: string; printerId?: string; job?: { id: string; status: string } }[] = [];
      const ws = await app.injectWS('/api/live', { headers: { cookie } }, {
        onInit: (s) => s.on('message', (d) => msgs.push(JSON.parse(d.toString()))),
      });
      sockets.push(ws);
      return msgs;
    };
    const [a, b, c] = [await connect(alice.cookie), await connect(bob.cookie), await connect(carol.cookie)];
    const j = createJob(db, { printerId: pid, fileId: null, fileName: 'a.gcode', plate: 1, userId: bob.id, status: 'starting', thumbnail: null });
    stub.set({ state: 'printing' });
    await new Promise((r) => setTimeout(r, 60));
    const jobMsgs = (m: typeof a) => m.filter((x) => x.type === 'job');
    for (const m of [a, b]) {
      expect(jobMsgs(m)).toEqual([{ type: 'job', printerId: pid, job: expect.objectContaining({ id: j.id, status: 'printing' }) }]);
    }
    expect(jobMsgs(c)).toEqual([]);
    expect(c.filter((x) => x.printerId === pid)).toEqual([]);
  });
});

function seed(db: Db): { pid: string; uid: string } {
  const uid = randomUUID();
  const pid = randomUUID();
  db.insert(users).values({ id: uid, username: `u-${uid}`, passwordHash: 'x', createdAt: 0 }).run();
  db.insert(printers).values({ id: pid, name: 'P', driver: 'sim', createdAt: 0 }).run();
  return { pid, uid };
}

function newJob(db: Db, printerId: string, userId: string, status: JobRow['status'], createdAt?: number): JobRow {
  return createJob(db, { printerId, fileId: null, fileName: 'x.gcode', plate: 1, userId, status, thumbnail: null, createdAt });
}
