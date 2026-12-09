import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { AUTH_ERROR_CODE, type PrinterSnapshot } from '@printhub/shared';
import { EventBus } from '../src/bus/event-bus.js';
import { openDb, type Db } from '../src/db/client.js';
import { jobs, notificationMarks, printerGrants, printers, users } from '../src/db/schema.js';
import { createJob } from '../src/jobs/registry.js';
import { JobTracker } from '../src/jobs/tracker.js';
import { Notifier } from '../src/notifications/notifier.js';
import { Outbox } from '../src/notifications/outbox.js';
import { targetsFor } from '../src/notifications/recipients.js';
import type { FetchFn } from '../src/notifications/senders.js';
import { setNtfy, setPrefs } from '../src/notifications/settings.js';
import { markBedConfirmed, markBedUsed } from '../src/printers/bed.js';
import { QueueDispatcher } from '../src/queue/dispatcher.js';
import type { EntryRow } from '../src/queue/eligibility.js';
import { testApp } from './helpers.js';
import { stubFactory, StubDriver } from './support/stub-driver.js';

vi.mock('../src/notifications/recipients.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/notifications/recipients.js')>();
  return { ...real, targetsFor: vi.fn(real.targetsFor) };
});

const PASSWORD = 'correct horse battery';
const BASE = 'https://hub.example';
const DAY = 24 * 60 * 60_000;

interface Sent {
  topic: string;
  title: string;
  message: string;
  click?: string;
  actions?: unknown;
  tags: string[];
}

/** A fetch that answers 200 and records each ntfy payload. */
function fakeFetch(): { fetchFn: FetchFn; sent: Sent[] } {
  const sent: Sent[] = [];
  const fetchFn = (async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(init.body as string) as Sent);
    return new Response(null, { status: 200 });
  }) as unknown as FetchFn;
  return { fetchFn, sent };
}

const silentLog = () => ({ warn: vi.fn(), error: vi.fn() });

const dirs: string[] = [];
const mkdir = () => {
  const d = mkdtempSync(join(tmpdir(), 'printhub-notifier-'));
  dirs.push(d);
  return d;
};

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Snapshots and events driven straight onto a bus, with a notifier and no app around it. */
describe('notifier on a bare bus', () => {
  const P = 'printer-1';
  let db: Db;
  let bus: EventBus;
  let key: Buffer;
  let outbox: Outbox;
  let sent: Sent[];
  let fetchFn: FetchFn;
  let log: ReturnType<typeof silentLog>;
  let base: PrinterSnapshot;
  const started: { stop(): void }[] = [];

  const notifier = (now?: () => number): Notifier => {
    const n = new Notifier({ db, bus, key, outbox, fetchFn, publicUrl: BASE, log, queue: { candidatesFor: () => [] }, now });
    n.start();
    started.push(n);
    return n;
  };
  const tracker = (): JobTracker => {
    const t = new JobTracker(db, bus);
    t.start();
    started.push(t);
    return t;
  };
  const snap = (patch: Partial<PrinterSnapshot>) => bus.publish({ type: 'snapshot', snapshot: { ...base, ...patch } });
  const drained = async () => {
    await new Promise((r) => setImmediate(r));
    await outbox.drain();
  };

  beforeEach(() => {
    db = openDb(':memory:');
    bus = new EventBus();
    key = randomBytes(32);
    log = silentLog();
    outbox = new Outbox({ log });
    ({ fetchFn, sent } = fakeFetch());
    base = new StubDriver(P, 'p2s', true).snap;
    db.insert(printers).values({ id: P, name: 'Bench', driver: 'sim', createdAt: 1 }).run();
    for (const [id, role] of [
      ['alice', 'owner'],
      ['bob', 'operator'],
    ] as const) {
      db.insert(users).values({ id, username: id, passwordHash: 'x', createdAt: 1 }).run();
      db.insert(printerGrants).values({ printerId: P, userId: id, role, estop: false }).run();
      setNtfy(db, key, id, { server: 'https://ntfy.example', topic: `t-${id}`, token: null, enabled: true });
    }
  });

  afterEach(() => {
    for (const s of started.splice(0)) s.stop();
    outbox.close();
  });

  it('reconnect into error is not an event', async () => {
    setPrefs(db, 'alice', { attention: 'all' });
    notifier();
    // Unknown, then paused: the first snapshot only sets the baseline.
    snap({ state: 'paused' });
    snap({ state: 'offline' });
    snap({ state: 'error', error: { code: 'X', message: 'Heater fault', action: null } });
    await drained();
    expect(sent).toEqual([]);
  });

  for (const order of ['tracker first', 'notifier first'] as const) {
    it(`printing into error with a job sends only the failure (${order})`, async () => {
      setPrefs(db, 'alice', { attention: 'all' });
      setPrefs(db, 'bob', { attention: 'all' });
      if (order === 'tracker first') {
        tracker();
        notifier();
      } else {
        notifier();
        tracker();
      }
      createJob(db, { printerId: P, fileId: null, fileName: 'cube.gcode', plate: 1, userId: 'bob', status: 'printing', thumbnail: null });
      snap({ state: 'printing' });
      snap({ state: 'error', error: { code: 'X', message: 'Thermal runaway', action: null } });
      await drained();
      expect(sent.map((s) => [s.topic, s.title, s.message])).toEqual([['t-bob', 'Print failed on Bench', 'cube.gcode: Thermal runaway']]);
    });
  }

  for (const order of ['tracker first', 'notifier first'] as const) {
    it(`printing into error on an outside print sends one failure (${order})`, async () => {
      setPrefs(db, 'alice', { attention: 'all', failed: 'owned' });
      if (order === 'tracker first') {
        tracker();
        notifier();
      } else {
        notifier();
        tracker();
      }
      const job = { fileName: 'outside.gcode', progressPct: 10, layer: null, totalLayers: null, zMm: null, elapsedS: null, remainingS: null, filamentUsedG: null };
      snap({ state: 'printing', job });
      snap({ state: 'error', job, error: { code: 'X', message: 'Thermal runaway', action: null } });
      await drained();
      expect(db.select().from(jobs).all()).toEqual([expect.objectContaining({ source: 'outside', status: 'failed' })]);
      expect(sent.map((s) => [s.topic, s.title, s.message])).toEqual([['t-alice', 'Print failed on Bench', 'outside.gcode: Thermal runaway']]);
    });
  }

  for (const order of ['tracker first', 'notifier first'] as const) {
    it(`a rejected printer login during a job is reported once (${order})`, async () => {
      setPrefs(db, 'alice', { attention: 'all' });
      if (order === 'tracker first') {
        tracker();
        notifier();
      } else {
        notifier();
        tracker();
      }
      const row = createJob(db, { printerId: P, fileId: null, fileName: 'cube.gcode', plate: 1, userId: 'bob', status: 'printing', thumbnail: null });
      snap({ state: 'printing' });
      snap({ state: 'error', job: null, error: { code: AUTH_ERROR_CODE, message: 'Moonraker rejected the API key', action: null } });
      await drained();
      expect(sent.map((s) => [s.topic, s.title, s.message])).toEqual([['t-alice', 'Bench needs attention', 'Moonraker rejected the API key']]);
      expect(db.select().from(jobs).where(eq(jobs.id, row.id)).get()).toMatchObject({ status: 'printing', endedAt: null });
    });
  }

  it('an error long after the last job ended is news', async () => {
    setPrefs(db, 'alice', { attention: 'owned' });
    let t = 1_000_000;
    tracker();
    notifier(() => t);
    const job = createJob(db, { printerId: P, fileId: null, fileName: 'cube.gcode', plate: 1, userId: 'bob', status: 'printing', thumbnail: null });
    // The job ended well before the snapshot the error follows.
    db.update(jobs).set({ status: 'finished', endedAt: 500 }).where(eq(jobs.id, job.id)).run();
    snap({ state: 'idle' });
    t += 1000;
    snap({ state: 'error', error: null });
    await drained();
    expect(sent.map((s) => [s.topic, s.title, s.message])).toEqual([['t-alice', 'Bench needs attention', 'The printer reported an error']]);
  });

  it('a throwing targetsFor is logged and the bus keeps working', async () => {
    notifier();
    const job = createJob(db, { printerId: P, fileId: null, fileName: 'cube.gcode', plate: 1, userId: 'bob', status: 'finished', thumbnail: null });
    const view = {
      id: job.id,
      printerId: P,
      status: 'finished' as const,
      fileName: 'cube.gcode',
      plate: 1,
      user: { id: 'bob', username: 'bob' },
      createdAt: 1,
      startedAt: 1,
      endedAt: 2,
      error: null,
      hasThumbnail: false,
      hasPhoto: false,
      source: 'printhub' as const, progressPct: null, usedG: null, cost: null, costPartial: false, currency: null, timelapse: null,
    };
    vi.mocked(targetsFor).mockImplementationOnce(() => {
      throw new Error('boom');
    });
    const other = vi.fn();
    bus.subscribe(other);
    bus.publish({ type: 'job', printerId: P, job: view });
    expect(other).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith({ err: expect.any(Error) }, 'notification handling failed');
    bus.publish({ type: 'job', printerId: P, job: view });
    await drained();
    expect(sent.map((s) => s.title)).toEqual(['Print finished on Bench']);
  });

  it('marks older than 30 days are pruned on start', () => {
    const now = 100 * DAY;
    db.insert(notificationMarks)
      .values([
        { key: 'old', at: now - 31 * DAY },
        { key: 'recent', at: now - 29 * DAY },
      ])
      .run();
    notifier(() => now);
    expect(db.select().from(notificationMarks).all().map((m) => m.key)).toEqual(['recent']);
  });

  it('restart does not repeat a bed notification', async () => {
    markBedUsed(db, P, 5_000);
    const entry = { id: 'e1', userId: 'bob', printerId: P, status: 'queued' } as EntryRow;
    notifier().bedWait(P, entry);
    await drained();
    expect(sent).toHaveLength(1);
    for (const s of started.splice(0)) s.stop();
    notifier().bedWait(P, entry);
    await drained();
    expect(sent).toHaveLength(1);
  });
});

/** The notifier inside the app, with stub printers, the queue and the HTTP routes. */
describe('notifier in the app', () => {
  let app: FastifyInstance;
  let db: Db;
  let stubs: Map<string, StubDriver>;
  let sent: Sent[];

  afterEach(async () => {
    await app?.close();
  });

  const cookieOf = (res: { cookies: { name: string; value: string }[] }) =>
    `ph_session=${res.cookies.find((x) => x.name === 'ph_session')!.value}`;

  async function until<T>(fn: () => T | undefined | null | false, ms = 3000): Promise<T> {
    const end = Date.now() + ms;
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() > end) throw new Error('timed out waiting');
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  const idOf = (username: string) => db.select({ id: users.id }).from(users).where(eq(users.username, username)).get()!.id;

  async function build(dataDir: string, secretKey: Buffer): Promise<void> {
    const s = stubFactory();
    stubs = s.drivers;
    const f = fakeFetch();
    sent = f.sent;
    ({ app, db } = await testApp({ dataDir, secretKey, publicUrl: BASE }, { driverFactories: { sim: s.factory }, fetchFn: f.fetchFn }));
  }

  async function invite(admin: string, username: string): Promise<string> {
    const inv = await app.inject({ method: 'POST', url: '/api/invites', headers: { cookie: admin }, payload: {} });
    return cookieOf(
      await app.inject({ method: 'POST', url: `/api/invites/${inv.json().token}/accept`, payload: { username, password: PASSWORD } }),
    );
  }

  /** alice (admin), bob and carol, each with ntfy on topic t-<name>. */
  async function boot(opts: { dataDir?: string; secretKey?: Buffer } = {}) {
    const dataDir = opts.dataDir ?? mkdir();
    const secretKey = opts.secretKey ?? randomBytes(32);
    await build(dataDir, secretKey);
    await app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'alice', password: PASSWORD } });
    const alice = cookieOf(
      await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } }),
    );
    const bob = await invite(alice, 'bob');
    const carol = await invite(alice, 'carol');
    for (const u of ['alice', 'bob', 'carol']) {
      setNtfy(db, app.config.secretKey, idOf(u), { server: 'https://ntfy.example', topic: `t-${u}`, token: null, enabled: true });
    }
    return { alice, bob, carol, dataDir, secretKey };
  }

  /** A stub P2S (approval on) owned by `owner`; `roles` grants others, set by `granter`. */
  async function printer(admin: string, opts: { name?: string; owner?: string; granter?: string; roles?: Record<string, string> } = {}) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/printers',
      headers: { cookie: admin },
      payload: { name: opts.name ?? 'Bench', driver: 'sim', config: { profile: 'p2s' }, ownerUserIds: [idOf(opts.owner ?? 'alice')] },
    });
    const pid = res.json().id as string;
    for (const [u, role] of Object.entries(opts.roles ?? {})) {
      const r = await app.inject({
        method: 'PUT',
        url: `/api/printers/${pid}/access/${idOf(u)}`,
        headers: { cookie: opts.granter ?? admin },
        payload: { role, estop: false },
      });
      expect(r.statusCode).toBe(204);
    }
    await until(() => stubs.get(pid));
    await until(() => app.drivers.get(pid));
    return pid;
  }

  async function uploadClean(cookie: string): Promise<string> {
    const path = join(mkdir(), 'clean.gcode');
    writeFileSync(
      path,
      ['; generated by OrcaSlicer 2.3.1', '; filament_type = PETG', '; nozzle_diameter = 0.4', '; printer_model = Bambu Lab P2S', 'G28', ''].join('\n'),
    );
    const boundary = '----printhubtest';
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="clean.gcode"\r\nContent-Type: application/octet-stream\r\n\r\n`),
      readFileSync(path),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const res = await app.inject({
      method: 'POST',
      url: '/api/files',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, cookie },
      payload: body,
    });
    expect(res.statusCode).toBe(201);
    return res.json().id as string;
  }

  async function enqueue(cookie: string, body: object): Promise<string> {
    const res = await app.inject({ method: 'POST', url: '/api/queue', headers: { cookie }, payload: body });
    expect(res.statusCode).toBe(201);
    return res.json().id as string;
  }

  /** Lets queue passes and approval scans run, then waits for every delivery. */
  async function drained(): Promise<void> {
    await app.queue.settled();
    await new Promise((r) => setImmediate(r));
    await app.outbox.drain();
  }

  const job = (pid: string, status: 'printing' | 'starting', userId: string) =>
    createJob(db, { printerId: pid, fileId: null, fileName: 'cube.gcode', plate: 1, userId, status, thumbnail: null });
  const summary = () => sent.map((s) => [s.topic, s.title, s.message]);

  it('a job finishing sends one ntfy to its owner with the finished copy and link', async () => {
    const { alice } = await boot();
    const pid = await printer(alice, { roles: { bob: 'operator' } });
    job(pid, 'printing', idOf('bob'));
    stubs.get(pid)!.set({ state: 'printing' });
    stubs.get(pid)!.set({ state: 'finished' });
    await drained();
    expect(sent).toEqual([
      {
        topic: 't-bob',
        title: 'Print finished on Bench',
        message: 'cube.gcode · started by bob',
        tags: ['white_check_mark'],
        priority: 3,
        click: `${BASE}/printers/${pid}`,
      },
    ]);
  });

  it("start_failed uses the didn't-start copy", async () => {
    const { alice } = await boot();
    const pid = await printer(alice, { roles: { bob: 'operator' } });
    setPrefs(db, idOf('bob'), { attention: 'all' });
    stubs.get(pid)!.set({ state: 'idle' });
    job(pid, 'starting', idOf('bob'));
    stubs.get(pid)!.set({ state: 'error', error: { code: 'X', message: 'Nozzle clog', action: null } });
    await drained();
    expect(summary()).toEqual([['t-bob', "Print didn't start on Bench", 'cube.gcode: Nozzle clog']]);
  });

  it('printing into paused says who paused it, and never tells them', async () => {
    const { alice } = await boot();
    const pid = await printer(alice, { roles: { bob: 'operator' } });
    setPrefs(db, idOf('alice'), { attention: 'all' });
    const stub = stubs.get(pid)!;
    job(pid, 'printing', idOf('bob'));
    stub.set({ state: 'printing' });
    stub.set({ state: 'paused' });
    await drained();
    expect(summary().sort()).toEqual([
      ['t-alice', 'Bench paused', 'cube.gcode is paused. Check the printer'],
      ['t-bob', 'Bench paused', 'cube.gcode is paused. Check the printer'],
    ]);

    sent.length = 0;
    stub.set({ state: 'printing' });
    // The printer reports the pause before the command returns.
    stub.onCommand = (cmd) => {
      if (cmd.kind === 'pause') stub.set({ state: 'paused' });
    };
    const res = await app.inject({ method: 'POST', url: `/api/printers/${pid}/commands`, headers: { cookie: alice }, payload: { kind: 'pause' } });
    expect(res.statusCode).toBe(202);
    await drained();
    expect(summary()).toEqual([['t-bob', 'Bench paused', 'cube.gcode · paused by alice']]);
  });

  it('a pause explains one pause, and a resume ends its window', async () => {
    const { alice } = await boot();
    const pid = await printer(alice, { roles: { bob: 'operator' } });
    setPrefs(db, idOf('alice'), { attention: 'all' });
    const stub = stubs.get(pid)!;
    job(pid, 'printing', idOf('bob'));
    stub.set({ state: 'printing' });
    stub.onCommand = (cmd) => {
      if (cmd.kind === 'pause') stub.set({ state: 'paused' });
      if (cmd.kind === 'resume') stub.set({ state: 'printing' });
    };
    const send = (kind: string) =>
      app.inject({ method: 'POST', url: `/api/printers/${pid}/commands`, headers: { cookie: alice }, payload: { kind } });
    expect((await send('pause')).statusCode).toBe(202);
    expect((await send('resume')).statusCode).toBe(202);
    await drained();
    sent.length = 0;
    stub.set({ state: 'paused' });
    await drained();
    expect(summary().sort()).toEqual([
      ['t-alice', 'Bench paused', 'cube.gcode is paused. Check the printer'],
      ['t-bob', 'Bench paused', 'cube.gcode is paused. Check the printer'],
    ]);
  });

  it('a pause is used up by the pause it explains', async () => {
    const { alice } = await boot();
    const pid = await printer(alice, { roles: { bob: 'operator' } });
    const stub = stubs.get(pid)!;
    job(pid, 'printing', idOf('bob'));
    stub.set({ state: 'printing' });
    stub.onCommand = (cmd) => {
      if (cmd.kind === 'pause') stub.set({ state: 'paused' });
    };
    await app.inject({ method: 'POST', url: `/api/printers/${pid}/commands`, headers: { cookie: alice }, payload: { kind: 'pause' } });
    stub.set({ state: 'printing' });
    sent.length = 0;
    stub.set({ state: 'paused' });
    await drained();
    expect(summary()).toEqual([['t-bob', 'Bench paused', 'cube.gcode is paused. Check the printer']]);
  });

  it('an error right after a finished print is still reported', async () => {
    const { alice } = await boot();
    const pid = await printer(alice, { roles: { bob: 'operator' } });
    setPrefs(db, idOf('alice'), { attention: 'all' });
    job(pid, 'printing', idOf('bob'));
    stubs.get(pid)!.set({ state: 'printing' });
    // Within one millisecond, so the job ends at the time of the snapshot before the error.
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      stubs.get(pid)!.set({ state: 'finished' });
      stubs.get(pid)!.set({ state: 'error', error: { code: 'X', message: 'Heater fault', action: null } });
    } finally {
      clock.mockRestore();
    }
    await drained();
    expect(summary().sort()).toEqual([
      ['t-alice', 'Bench needs attention', 'Heater fault'],
      ['t-bob', 'Print finished on Bench', 'cube.gcode · started by bob'],
    ]);
  });

  it('a pause command more than a minute old is not the cause', async () => {
    const { alice } = await boot();
    const pid = await printer(alice, { roles: { bob: 'operator' } });
    const stub = stubs.get(pid)!;
    job(pid, 'printing', idOf('bob'));
    stub.set({ state: 'printing' });
    const t0 = Date.now();
    await app.inject({ method: 'POST', url: `/api/printers/${pid}/commands`, headers: { cookie: alice }, payload: { kind: 'pause' } });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(t0 + 61_000);
    try {
      stub.set({ state: 'paused' });
    } finally {
      clock.mockRestore();
    }
    await drained();
    expect(summary()).toEqual([['t-bob', 'Bench paused', 'cube.gcode is paused. Check the printer']]);
  });

  it('idle into error needs attention', async () => {
    const { alice } = await boot();
    const pid = await printer(alice);
    setPrefs(db, idOf('alice'), { attention: 'owned' });
    stubs.get(pid)!.set({ state: 'idle' });
    stubs.get(pid)!.set({ state: 'error', error: { code: 'X', message: 'Heater fault', action: null } });
    await drained();
    expect(sent).toEqual([
      { topic: 't-alice', title: 'Bench needs attention', message: 'Heater fault', tags: ['warning'], priority: 4, click: `${BASE}/printers/${pid}` },
    ]);
  });

  it('printing into error with an active job sends only the failure', async () => {
    const { alice } = await boot();
    const pid = await printer(alice, { roles: { bob: 'operator' } });
    setPrefs(db, idOf('alice'), { attention: 'all' });
    setPrefs(db, idOf('bob'), { attention: 'all' });
    job(pid, 'printing', idOf('bob'));
    stubs.get(pid)!.set({ state: 'printing' });
    stubs.get(pid)!.set({ state: 'error', error: { code: 'X', message: 'Thermal runaway', action: null } });
    await drained();
    expect(summary()).toEqual([['t-bob', 'Print failed on Bench', 'cube.gcode: Thermal runaway']]);
  });

  it('the bed wait notifies once until the bed is confirmed and used again, and not after a restart', async () => {
    const { alice, dataDir, secretKey } = await boot();
    const pid = await printer(alice);
    await enqueue(alice, { fileId: await uploadClean(alice), plate: 1, printerId: pid });
    await drained();
    expect(sent).toEqual([
      {
        topic: 't-alice',
        title: 'Bench is waiting for a clear bed',
        message: '1 print is waiting. Confirm the bed is clear to start it',
        tags: ['broom'],
        priority: 3,
        click: `${BASE}/printers/${pid}?confirm-bed=1`,
        actions: [{ action: 'view', label: 'Open Printhub', url: `${BASE}/printers/${pid}?confirm-bed=1` }],
      },
    ]);

    // Every later pass sees the same wait, and a second entry joins it.
    await enqueue(alice, { fileId: await uploadClean(alice), plate: 1, printerId: pid });
    markBedUsed(db, pid, Date.now() + 1);
    app.queue.kick();
    await drained();
    expect(sent).toHaveLength(1);

    // The bed confirmed and used again (a print came and went, the printer went off the queue): a new wait.
    stubs.get(pid)!.set({ state: 'printing' });
    markBedConfirmed(db, pid, Date.now() + 2);
    markBedUsed(db, pid, Date.now() + 3);
    stubs.get(pid)!.set({ state: 'idle' });
    await drained();
    expect(summary()).toEqual([
      ['t-alice', 'Bench is waiting for a clear bed', '1 print is waiting. Confirm the bed is clear to start it'],
      ['t-alice', 'Bench is waiting for a clear bed', '2 prints are waiting. Confirm the bed is clear to start the next one'],
    ]);

    // A restart marks the bed used again; nobody has confirmed it since they were told.
    await app.close();
    await build(dataDir, secretKey);
    const before = db.select({ at: printers.bedUsedAt }).from(printers).where(eq(printers.id, pid)).get()!.at!;
    await app.drivers.startAll();
    await until(() => app.drivers.get(pid));
    app.queue.kick();
    await drained();
    // The hub saw the printer come online and counts the bed as used again.
    expect(db.select({ at: printers.bedUsedAt }).from(printers).where(eq(printers.id, pid)).get()!.at).toBeGreaterThan(before);
    app.queue.kick();
    await drained();
    expect(sent).toEqual([]);
  });

  it('approval notifies the printer owner once per entry and printer', async () => {
    const { alice, bob, carol } = await boot();
    const bench = await printer(alice, { roles: { bob: 'operator' } });
    await enqueue(bob, { fileId: await uploadClean(bob), plate: 1, printerId: bench });
    await drained();
    expect(sent).toEqual([
      {
        topic: 't-alice',
        title: 'Print waiting for approval',
        message: 'bob wants to print clean.gcode on Bench',
        tags: ['raised_hand'],
        priority: 3,
        click: `${BASE}/queue`,
        actions: [{ action: 'view', label: 'Open Printhub', url: `${BASE}/queue` }],
      },
    ]);

    app.bus.publish({ type: 'queueChanged' });
    await drained();
    expect(sent).toHaveLength(1);

    // An any-printer entry waits for approval on both printers: each owner hears about it once.
    sent.length = 0;
    await printer(alice, { name: 'Annex', owner: 'carol', granter: carol, roles: { bob: 'operator' } });
    await enqueue(bob, { fileId: await uploadClean(bob), plate: 1, printerId: null });
    await drained();
    expect(summary().sort()).toEqual([
      ['t-alice', 'Print waiting for approval', 'bob wants to print clean.gcode on Bench'],
      ['t-carol', 'Print waiting for approval', 'bob wants to print clean.gcode on Annex'],
    ]);
  });

  it('accepted commands are announced once, refused ones never', async () => {
    const { alice, bob } = await boot();
    const pid = await printer(alice, { roles: { bob: 'viewer' } });
    const seen: unknown[] = [];
    app.bus.subscribe((e) => {
      if (e.type === 'commandSent') seen.push(e);
    });
    const send = (cookie: string, payload: object) =>
      app.inject({ method: 'POST', url: `/api/printers/${pid}/commands`, headers: { cookie }, payload });
    expect((await send(bob, { kind: 'pause' })).statusCode).toBe(403);
    expect((await send(alice, { kind: 'confirmBedClear' })).statusCode).toBe(202);
    // A cancel while the file is still being sent ends the job here.
    createJob(db, { printerId: pid, fileId: null, fileName: 'cube.gcode', plate: 1, userId: idOf('alice'), status: 'sending', thumbnail: null });
    expect((await send(alice, { kind: 'cancel' })).statusCode).toBe(202);
    expect(seen).toEqual([
      { type: 'commandSent', printerId: pid, userId: idOf('alice'), kind: 'confirmBedClear' },
      { type: 'commandSent', printerId: pid, userId: idOf('alice'), kind: 'cancel' },
    ]);
  });

  it('the dispatcher calls its hook for a bed wait, and a failing hook does not stop the pass', async () => {
    const { alice } = await boot();
    const pid = await printer(alice);
    await enqueue(alice, { fileId: await uploadClean(alice), plate: 1, printerId: pid });
    await drained();
    const hook = vi.fn(() => {
      throw new Error('hook failed');
    });
    const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), trace: vi.fn(), fatal: vi.fn(), child: vi.fn(), level: 'info', silent: vi.fn() };
    const q = new QueueDispatcher({
      db,
      bus: app.bus,
      drivers: app.drivers,
      agents: app.agents,
      starter: app.starter,
      log: log as never,
      onBedWait: hook,
    });
    q.start();
    try {
      await q.settled();
      expect(hook).toHaveBeenCalledWith(pid, expect.objectContaining({ printerId: pid, status: 'queued' }));
      expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ err: expect.any(Error) }), expect.any(String));
      expect(log.error).not.toHaveBeenCalledWith(expect.anything(), 'queue pass failed');
    } finally {
      q.stop();
    }
  });
});
