import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import type { SlicedPlate } from '@printhub/shared';
import { PrintStartError, type PrinterDriver } from '@printhub/drivers';
import { EventBus } from '../src/bus/event-bus.js';
import { openDb, type Db } from '../src/db/client.js';
import { auditLog, files, jobs, printers, queueEntries, users } from '../src/db/schema.js';
import { setCostSettings } from '../src/costs/prices.js';
import { PendingStarts } from '../src/jobs/pending-starts.js';
import { JobStarter } from '../src/jobs/starter.js';
import { ClaimLostError, claimEntry } from '../src/queue/registry.js';

let db: Db;
let starter: JobStarter;
let starts: PendingStarts;
let dir: string;
let printerId: string;
let userId: string;
let file: typeof files.$inferSelect;

const plate: SlicedPlate = { index: 1, thumbnail: null, filaments: [] } as unknown as SlicedPlate;
const driver = {
  startPrint: async () => {},
  command: async () => {},
} as unknown as PrinterDriver & { startPrint: NonNullable<PrinterDriver['startPrint']> };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'printhub-starter-'));
  db = openDb(':memory:');
  userId = randomUUID();
  printerId = randomUUID();
  db.insert(users).values({ id: userId, username: 'u', passwordHash: 'x', createdAt: 0 }).run();
  db.insert(printers).values({ id: printerId, name: 'P', driver: 'sim', createdAt: 0 }).run();
  file = { id: randomUUID(), userId, name: 'a.gcode', kind: 'gcode', sizeBytes: 1, sha256: 'x', metaJson: '{}', createdAt: 0 };
  db.insert(files).values(file).run();
  const log = { error() {}, warn() {}, info() {} } as never;
  starts = new PendingStarts();
  starter = new JobStarter({ db, bus: new EventBus(), starts, dataDir: dir, log });
});

afterEach(() => {
  starter.close();
  rmSync(dir, { recursive: true, force: true });
});

const input = { get printerId() { return printerId; }, get file() { return file; }, plate, mapping: [], bedLeveling: false, get userId() { return userId; } };

describe('JobStarter', () => {
  it("sets the printer's bed_used_at in the job's transaction", () => {
    starter.start({ ...input, source: 'direct' }, driver);
    expect(db.select().from(printers).where(eq(printers.id, printerId)).get()!.bedUsedAt).toBeGreaterThan(0);
    const boom = new Error('claim lost');
    db.delete(jobs).run();
    db.update(printers).set({ bedUsedAt: null }).run();
    expect(() => starter.start({ ...input, source: 'queue', inTx: () => { throw boom; } }, driver)).toThrow(boom);
    expect(db.select().from(printers).where(eq(printers.id, printerId)).get()!.bedUsedAt).toBeNull();
  });

  it("inTx runs in the job's transaction and a throw rolls the job back", () => {
    let seen: string | null = null;
    const boom = new Error('claim lost');
    expect(() =>
      starter.start(
        { ...input, source: 'queue', inTx: (_tx, jobId) => { seen = jobId; throw boom; } },
        driver,
      ),
    ).toThrow(boom);
    expect(seen).not.toBeNull();
    expect(db.select().from(jobs).where(eq(jobs.id, seen!)).get()).toBeUndefined();
    expect(db.select().from(auditLog).all()).toHaveLength(0);
  });

  it('a claim on an entry that is no longer queued rolls the whole start back', () => {
    const entryId = randomUUID();
    db.insert(queueEntries)
      .values({ id: entryId, fileId: file.id, userId, printerId, plate: 1, bedLeveling: true, status: 'held', position: 1, createdAt: 0, updatedAt: 0 })
      .run();
    db.update(printers).set({ bedUsedAt: 123 }).run();
    expect(() =>
      starter.start({ ...input, source: 'queue', inTx: (tx, jobId) => claimEntry(tx, entryId, jobId) }, driver),
    ).toThrow(ClaimLostError);
    expect(db.select().from(jobs).all()).toEqual([]);
    expect(db.select().from(auditLog).where(eq(auditLog.action, 'print_started')).all()).toEqual([]);
    expect(db.select().from(printers).where(eq(printers.id, printerId)).get()!.bedUsedAt).toBe(123);
    expect(db.select().from(queueEntries).where(eq(queueEntries.id, entryId)).get()).toMatchObject({ status: 'held', jobId: null });
  });

  it('records the source in the audit entry', () => {
    const job = starter.start({ ...input, source: 'queue' }, driver);
    const [entry] = db.select().from(auditLog).where(eq(auditLog.action, 'print_started')).all();
    expect(JSON.parse(entry!.detailJson!)).toEqual({ jobId: job.id, fileId: file.id, plate: 1, source: 'queue' });
  });

  it('a start cancelled before it was sent settles the job cancelled with the currency', async () => {
    setCostSettings(db, { currency: 'EUR', prices: { PLA: 20 } });
    const planned = { index: 1, thumbnail: null, filaments: [{ material: 'PLA', colorHex: null, grams: 50 }] } as unknown as SlicedPlate;
    const waiting = {
      startPrint: (_start: unknown, signal: AbortSignal) =>
        new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('Cancelled')))),
      command: async () => {},
    } as unknown as PrinterDriver & { startPrint: NonNullable<PrinterDriver['startPrint']> };
    const job = starter.start({ ...input, plate: planned, source: 'direct' }, waiting);
    db.update(jobs).set({ cancelRequested: true }).where(eq(jobs.id, job.id)).run();
    expect(starts.abort(job.id)).toBe(true);
    await vi.waitFor(() => expect(db.select().from(jobs).where(eq(jobs.id, job.id)).get()!.status).toBe('cancelled'));
    expect(db.select().from(jobs).where(eq(jobs.id, job.id)).get()).toMatchObject({ error: null, usedG: null, cost: null, currency: 'EUR' });
  });

  it('a refused start settles the job with nothing used and the currency', async () => {
    setCostSettings(db, { currency: 'EUR', prices: { PLA: 20 } });
    const planned = { index: 1, thumbnail: null, filaments: [{ material: 'PLA', colorHex: null, grams: 50 }] } as unknown as SlicedPlate;
    const refusing = {
      startPrint: async () => {
        throw new PrintStartError('The printer is busy', { refused: true });
      },
      command: async () => {},
    } as unknown as PrinterDriver & { startPrint: NonNullable<PrinterDriver['startPrint']> };
    const job = starter.start({ ...input, plate: planned, source: 'direct' }, refusing);
    await vi.waitFor(() => expect(db.select().from(jobs).where(eq(jobs.id, job.id)).get()!.status).toBe('start_failed'));
    expect(db.select().from(jobs).where(eq(jobs.id, job.id)).get()).toMatchObject({
      error: 'The printer is busy',
      usedG: 0,
      cost: 0,
      currency: 'EUR',
    });
  });
});
