import { describe, expect, it } from 'vitest';
import type { PrinterSnapshot, SlicedFileMeta, SlicedFilament } from '@printhub/shared';
import { simDriverFactory } from '@printhub/drivers';
import { evaluate, parseList, summarizeWaits, type Candidate, type EntryRow, type Verdict } from '../src/queue/eligibility.js';

function simSnapshot(profile: 'h2c' | 'p2s' | 'creator5pro'): PrinterSnapshot {
  return simDriverFactory({ id: `sim-${profile}`, config: { profile }, secrets: {} }).snapshot();
}

const fil = (id: number, material: string | null): SlicedFilament => ({
  id,
  material,
  colorHex: '#ffffff',
  grams: 5,
  tool: 0,
  trayInfoIdx: 'GFA00',
});

const meta: SlicedFileMeta = {
  kind: 'gcode.3mf',
  printerModel: 'Bambu Lab H2C',
  printerModelId: 'O1C2',
  slicer: 'BambuStudio 02.05.00.66',
  projectFilamentCount: 1,
  plates: [
    { index: 1, estimatedS: 600, weightG: 5, filaments: [fil(1, 'PLA')], nozzleDiametersMm: [0.4, 0.4], thumbnail: null },
  ],
};

const entry = (over: Partial<EntryRow> = {}): EntryRow => ({
  id: 'e1',
  fileId: 'f1',
  userId: 'u1',
  printerId: 'p1',
  plate: 1,
  mappingJson: null,
  bedLeveling: true,
  timelapse: true,
  acceptedWarningsJson: '[]',
  status: 'queued',
  reason: null,
  jobId: null,
  position: 1,
  createdAt: 1,
  updatedAt: 1,
  ...over,
});

function candidate(over: Partial<Candidate> = {}): Candidate {
  const snapshot = over.snapshot ?? simSnapshot('h2c');
  return {
    printer: {
      id: 'p1',
      name: 'Bench',
      driver: 'bambu',
      model: snapshot.info.model,
      requireApproval: true,
      bedConfirmedAt: 2,
      bedUsedAt: 1,
    },
    snapshot,
    hasActiveJob: false,
    cannotStart: null,
    requester: { role: 'owner', estop: false },
    approval: null,
    ...over,
  };
}

const operator = { role: 'operator', estop: false } as const;
const waitOf = (v: Verdict) => (v.kind === 'wait' ? v.wait : null);

/** The H2C's first AMS slot holds PETG, so a PLA filament mapped there warns. */
function petgSnapshot(): PrinterSnapshot {
  const snap = simSnapshot('h2c');
  const slot = snap.slots.find((s) => s.id === 'ams0-0')!;
  slot.material = 'PETG';
  return snap;
}

describe('evaluate', () => {
  it("waits for approval when an operator's entry has none", () => {
    const v = evaluate(entry(), meta, candidate({ requester: operator }));
    expect(v).toEqual({ kind: 'wait', wait: { code: 'approval', printerId: 'p1', message: "Waiting for Bench's owner to approve" } });
  });

  it("an owner's entry needs no approval", () => {
    expect(evaluate(entry(), meta, candidate()).kind).toBe('start');
  });

  it('an approval by someone who no longer owns the printer does not count', () => {
    const v = evaluate(entry(), meta, candidate({ requester: operator, approval: null }));
    expect(waitOf(v)?.message).toBe("Waiting for Bench's owner to approve");
  });

  it('an any-printer entry waits for a printer owner to approve', () => {
    const v = evaluate(entry({ printerId: null }), meta, candidate({ requester: operator }));
    expect(waitOf(v)).toEqual({ code: 'approval', printerId: 'p1', message: 'Waiting for a printer owner to approve' });
  });

  it('waits for the bed when nobody confirmed it', () => {
    const c = candidate();
    c.printer.bedConfirmedAt = null;
    expect(waitOf(evaluate(entry(), meta, c))).toEqual({
      code: 'bed',
      printerId: 'p1',
      message: "Waiting for someone to confirm Bench's bed is clear",
    });
  });

  it('waits for the bed when the printer was used since it was confirmed', () => {
    const c = candidate();
    c.printer.bedConfirmedAt = 1;
    c.printer.bedUsedAt = 2;
    expect(waitOf(evaluate(entry(), meta, c))?.code).toBe('bed');
  });

  it('waits for the printer to finish', () => {
    const snap = simSnapshot('h2c');
    snap.state = 'printing';
    expect(waitOf(evaluate(entry(), meta, candidate({ snapshot: snap })))?.message).toBe('Waiting for Bench to finish');
    expect(waitOf(evaluate(entry(), meta, candidate({ hasActiveJob: true })))?.code).toBe('busy');
  });

  it('waits while the printer is offline', () => {
    const snap = simSnapshot('h2c');
    snap.state = 'offline';
    expect(waitOf(evaluate(entry(), meta, candidate({ snapshot: snap })))).toEqual({
      code: 'offline',
      printerId: 'p1',
      message: 'Bench is offline',
    });
  });

  it('waits for a printer in another state to be ready', () => {
    const snap = simSnapshot('h2c');
    snap.state = 'error';
    expect(waitOf(evaluate(entry(), meta, candidate({ snapshot: snap })))?.message).toBe('Waiting for Bench to be ready');
  });

  it('holds a specific entry on a printer that cannot start prints', () => {
    expect(evaluate(entry(), meta, candidate({ cannotStart: 'Read-only' }))).toEqual({ kind: 'hold', reason: 'Read-only' });
    expect(waitOf(evaluate(entry({ printerId: null }), meta, candidate({ cannotStart: 'Read-only' })))?.code).toBe('any');
  });

  it('holds when access to the printer was lost', () => {
    const c = candidate({ requester: { role: 'viewer', estop: false } });
    expect(evaluate(entry(), meta, c)).toEqual({ kind: 'hold', reason: 'You no longer have print access to Bench' });
    expect(waitOf(evaluate(entry({ printerId: null }), meta, c))?.code).toBe('any');
  });

  it('holds on a new warning', () => {
    const v = evaluate(entry({ mappingJson: JSON.stringify(['ams0-0']) }), meta, candidate({ snapshot: petgSnapshot() }));
    expect(v).toEqual({ kind: 'hold', reason: 'Filament 1 is PLA, but AMS 1 · slot 1 has PETG' });
  });

  it('starts when the owner accepted the warning on the entry', () => {
    const e = entry({
      mappingJson: JSON.stringify(['ams0-0']),
      acceptedWarningsJson: JSON.stringify(['Filament 1 is PLA, but AMS 1 · slot 1 has PETG']),
    });
    expect(evaluate(e, meta, candidate({ snapshot: petgSnapshot() })).kind).toBe('start');
  });

  it("ignores warnings an operator accepted on the entry; only the approval's count", () => {
    const warning = 'Filament 1 is PLA, but AMS 1 · slot 1 has PETG';
    const e = entry({ mappingJson: JSON.stringify(['ams0-0']), acceptedWarningsJson: JSON.stringify([warning]) });
    const base = { snapshot: petgSnapshot(), requester: operator };
    expect(evaluate(e, meta, candidate({ ...base, approval: { acceptedWarnings: [] } })).kind).toBe('hold');
    expect(evaluate(e, meta, candidate({ ...base, approval: { acceptedWarnings: [warning] } })).kind).toBe('start');
  });

  it('starts when the warning was accepted by an approval', () => {
    const e = entry({ mappingJson: JSON.stringify(['ams0-0']) });
    const c = candidate({
      snapshot: petgSnapshot(),
      requester: operator,
      approval: { acceptedWarnings: ['Filament 1 is PLA, but AMS 1 · slot 1 has PETG'] },
    });
    expect(evaluate(e, meta, c)).toEqual({ kind: 'start', mapping: ['ams0-0'] });
  });

  it('holds when the stored mapping no longer fits', () => {
    const v = evaluate(entry({ mappingJson: JSON.stringify(['ams9-9']) }), meta, candidate());
    expect(v).toEqual({ kind: 'hold', reason: 'Choose a slot for filament 1' });
  });

  it('an any-printer entry never holds; it waits for a compatible printer to be free', () => {
    const gone = evaluate(entry({ printerId: null, mappingJson: JSON.stringify(['ams9-9']) }), meta, candidate());
    expect(gone.kind).toBe('start');
    const free = { code: 'any', printerId: null, message: 'Waiting for a compatible printer to be free' };
    // A block on an any-printer entry: the file was sliced for another model.
    const wrongModel = { ...meta, printerModel: 'Bambu Lab P2S', printerModelId: 'N7' };
    expect(waitOf(evaluate(entry({ printerId: null }), wrongModel, candidate()))).toEqual(free);
    expect(evaluate(entry(), wrongModel, candidate()).kind).toBe('hold');
    // A warning nobody accepted: this printer is idle, so "to be ready" would never come true.
    const allPetg = simSnapshot('h2c');
    for (const slot of allPetg.slots) slot.material = 'PETG';
    expect(waitOf(evaluate(entry({ printerId: null }), meta, candidate({ snapshot: allPetg })))).toEqual(free);
    expect(evaluate(entry(), meta, candidate({ snapshot: allPetg })).kind).toBe('hold');
    // Lost access.
    const viewer = { role: 'viewer', estop: false } as const;
    expect(waitOf(evaluate(entry({ printerId: null }), meta, candidate({ requester: viewer })))).toEqual(free);
  });

  it('starts with the proposed mapping for an any-printer entry', () => {
    const v = evaluate(entry({ printerId: null }), meta, candidate());
    expect(v).toEqual({ kind: 'start', mapping: ['ams0-0'] });
  });
});

describe('summarizeWaits', () => {
  const w = (code: 'approval' | 'bed' | 'busy' | 'offline' | 'printer', id: string): Verdict => ({
    kind: 'wait',
    wait: { code, printerId: id, message: `${code} ${id}` },
  });

  it('picks bed over approval over busy over printer over offline', () => {
    const all = [w('offline', 'a'), w('printer', 'b'), w('busy', 'c'), w('approval', 'd'), w('bed', 'e')];
    const order: string[] = [];
    for (let i = 0; i < 5; i++) {
      const s = summarizeWaits(all);
      order.push(s.code);
      all.splice(all.findIndex((v) => v.kind === 'wait' && v.wait.code === s.code), 1);
    }
    expect(order).toEqual(['bed', 'approval', 'busy', 'printer', 'offline']);
  });

  it('returns the winning wait as it is', () => {
    expect(summarizeWaits([w('busy', 'c'), w('bed', 'e')])).toEqual({ code: 'bed', printerId: 'e', message: 'bed e' });
  });

  it('falls back to a generic wait', () => {
    const any = { code: 'any', printerId: null, message: 'Waiting for a compatible printer to be free' };
    expect(summarizeWaits([])).toEqual(any);
    expect(summarizeWaits([{ kind: 'hold', reason: 'x' }, { kind: 'start', mapping: [] }])).toEqual(any);
  });
});

describe('parseList', () => {
  it('reads a stored array', () => {
    expect(parseList<string[]>('["a"]', [])).toEqual(['a']);
    expect(parseList<string[] | null>(null, null)).toBeNull();
  });

  it('gives the fallback for unreadable JSON and for JSON that is not an array', () => {
    for (const json of ['{', '{}', '5', '"x"', 'null', 'true']) {
      expect(parseList<string[]>(json, [])).toEqual([]);
      expect(parseList<string[] | null>(json, null)).toBeNull();
    }
  });
});
