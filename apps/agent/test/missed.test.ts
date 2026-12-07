import { afterEach, describe, expect, it } from 'vitest';
import { AUTH_ERROR_CODE, MISSED_MAX_SNAPSHOTS, type AgentPrinter, type AgentToHub, type HubToAgent, type PrinterSnapshot, type PrinterState } from '@printhub/shared';
import { offlineSnapshot, type DriverFactory, type PrinterDriver } from '@printhub/drivers';
import { MissedSnapshots } from '../src/missed.js';
import { AgentRuntime, type HubLink } from '../src/runtime.js';
import type { Logger } from '../src/log.js';

let clock = Date.parse('2026-12-01T10:00:00.000Z');

function snap(state: PrinterState, fileName: string | null = null, progressPct = 0, printerId = 'p1'): PrinterSnapshot {
  clock += 1000;
  return {
    ...offlineSnapshot(printerId),
    state,
    job: fileName === null ? null : { fileName, progressPct, layer: null, totalLayers: null, zMm: null, elapsedS: null, remainingS: null, filamentUsedG: null },
    updatedAt: new Date(clock).toISOString(),
  } as PrinterSnapshot;
}

const summary = (list: PrinterSnapshot[]) => list.map((s) => `${s.state}:${s.job?.fileName ?? '-'}:${s.job?.progressPct ?? '-'}`);

describe('MissedSnapshots', () => {
  it('an unchanged state and file replace the last entry, keeping the newest progress', () => {
    const m = new MissedSnapshots();
    m.record(snap('printing', 'a.gcode', 10));
    m.record(snap('printing', 'a.gcode', 20));
    m.record(snap('printing', 'a.gcode', 30));
    expect(summary(m.take('p1'))).toEqual(['printing:a.gcode:30']);
  });

  it('a replaced entry keeps the time its change began', () => {
    const m = new MissedSnapshots();
    const printing = snap('printing', 'a.gcode', 10);
    m.record(printing);
    m.record(snap('printing', 'a.gcode', 60));
    const first = snap('finished', 'a.gcode', 99);
    const finished = { ...first, job: { ...first.job!, filamentUsedG: 11 } };
    m.record(finished);
    const later = snap('finished', 'a.gcode', 100);
    m.record({ ...later, job: { ...later.job!, filamentUsedG: 12.5 } });
    const kept = m.take('p1');
    expect(kept.map((s) => s.updatedAt)).toEqual([printing.updatedAt, finished.updatedAt]);
    expect(kept[0]!.job!.progressPct).toBe(60);
    expect(kept[1]!.job).toMatchObject({ progressPct: 100, filamentUsedG: 12.5 });
  });

  it('a state change or a file change appends', () => {
    const m = new MissedSnapshots();
    m.record(snap('printing', 'a.gcode', 50));
    m.record(snap('paused', 'a.gcode', 50));
    m.record(snap('printing', 'a.gcode', 60));
    m.record(snap('printing', 'b.gcode', 1));
    m.record(snap('idle'));
    expect(summary(m.take('p1'))).toEqual(['printing:a.gcode:50', 'paused:a.gcode:50', 'printing:a.gcode:60', 'printing:b.gcode:1', 'idle:-:-']);
  });

  it('offline and sign-in error snapshots are skipped', () => {
    const m = new MissedSnapshots();
    m.record(snap('printing', 'a.gcode', 10));
    m.record(snap('offline'));
    m.record({ ...snap('error'), error: { code: AUTH_ERROR_CODE, message: 'Wrong access code', action: 'Check it' } } as PrinterSnapshot);
    m.record(snap('printing', 'a.gcode', 40));
    expect(summary(m.take('p1'))).toEqual(['printing:a.gcode:40']);
  });

  it('the first change after the drop is compared with the last delivered snapshot', () => {
    const m = new MissedSnapshots();
    m.delivered(snap('printing', 'a.gcode', 10));
    m.record(snap('printing', 'a.gcode', 20));
    expect(m.take('p1')).toEqual([]);
    m.record(snap('finished', 'a.gcode', 100));
    expect(summary(m.take('p1'))).toEqual(['finished:a.gcode:100']);
  });

  it('keeps the newest 200 changes', () => {
    expect(MISSED_MAX_SNAPSHOTS).toBe(200);
    const m = new MissedSnapshots();
    for (let i = 0; i < 250; i++) m.record(snap('printing', `f${i}.gcode`, 5));
    const kept = m.take('p1');
    expect(kept).toHaveLength(200);
    expect(kept[0]!.job!.fileName).toBe('f50.gcode');
    expect(kept[199]!.job!.fileName).toBe('f249.gcode');
  });

  it('take clears; forget drops; printers are kept apart', () => {
    const m = new MissedSnapshots();
    m.record(snap('printing', 'a.gcode', 10, 'p1'));
    m.record(snap('printing', 'b.gcode', 10, 'p2'));
    expect(m.has('p1')).toBe(true);
    expect(m.take('p1')).toHaveLength(1);
    expect(m.take('p1')).toEqual([]);
    expect(m.has('p1')).toBe(false);
    m.forget('p2');
    expect(m.take('p2')).toEqual([]);
    expect(m.printerIds()).toEqual([]);
  });
});

type Handler = (msg: HubToAgent) => void;

/** Stands in for HubConnection; `up` says whether a send reaches the hub. */
class MockHub implements HubLink {
  readonly sent: AgentToHub[] = [];
  up = true;
  /** Message types that fail to send even while the link is up (it drops right then). */
  readonly failing = new Set<AgentToHub['type']>();
  private readonly handlers = new Map<string, Set<Handler>>();

  send(msg: AgentToHub): boolean {
    if (!this.up || this.failing.has(msg.type)) return false;
    this.sent.push(msg);
    return true;
  }

  on<T extends HubToAgent['type']>(type: T, cb: (msg: Extract<HubToAgent, { type: T }>) => void): () => void {
    let set = this.handlers.get(type);
    if (!set) this.handlers.set(type, (set = new Set()));
    set.add(cb as Handler);
    return () => set.delete(cb as Handler);
  }

  deliver(msg: HubToAgent): void {
    for (const cb of this.handlers.get(msg.type) ?? []) cb(msg);
  }

  /** What the hub got for one printer, in order: `missed` lists, then snapshots. */
  timeline(printerId = 'p1'): string[] {
    const out: string[] = [];
    for (const m of this.sent) {
      if (m.type === 'missed' && m.printerId === printerId) out.push(`missed[${summary(m.snapshots).join(' ')}]`);
      if (m.type === 'snapshot' && m.snapshot.printerId === printerId) out.push(`snapshot ${summary([m.snapshot])[0]}`);
    }
    return out;
  }
}

/** A driver the test moves by hand. */
class HandDriver implements PrinterDriver {
  private current: PrinterSnapshot;
  private readonly listeners = new Set<(s: PrinterSnapshot) => void>();
  constructor(readonly printerId: string) {
    this.current = snap('idle', null, 0, printerId);
  }
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  snapshot(): PrinterSnapshot {
    return this.current;
  }
  async command(): Promise<void> {}
  onSnapshot(listener: (s: PrinterSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  emit(state: PrinterState, fileName: string | null = null, progressPct = 0): void {
    this.current = snap(state, fileName, progressPct, this.printerId);
    for (const l of this.listeners) l(this.current);
  }
}

const log: Logger = { info: () => {}, warn: () => {}, error: () => {} };
const printer = (id: string): AgentPrinter => ({ id, driver: 'hand', config: {}, secrets: {} });

let runtime: AgentRuntime | null = null;
afterEach(async () => {
  await runtime?.stop();
  runtime = null;
});

async function connected(ids: string[] = ['p1']) {
  const drivers = new Map<string, HandDriver>();
  const hand: DriverFactory = (p) => {
    const d = new HandDriver(p.id);
    drivers.set(p.id, d);
    return d;
  };
  const hub = new MockHub();
  runtime = new AgentRuntime(hub, { hand }, log);
  hub.deliver({ type: 'welcome', agentId: 'a1', printers: ids.map(printer), features: ['missed'] });
  await runtime.idle();
  const d = (id = 'p1') => drivers.get(id)!;
  return { hub, d };
}

/** A print that started and finished while the hub link was down. */
function printWhileAway(hub: MockHub, driver: HandDriver): void {
  driver.emit('printing', 'a.gcode', 10);
  hub.up = false;
  driver.emit('printing', 'a.gcode', 40);
  driver.emit('printing', 'a.gcode', 90);
  driver.emit('finished', 'a.gcode', 100);
  driver.emit('idle');
  driver.emit('printing', 'b.gcode', 5);
  driver.emit('printing', 'b.gcode', 15);
}

describe('AgentRuntime while the hub is unreachable', () => {
  it('records the changes and sends them as missed before the latest snapshot; nothing on the next welcome', async () => {
    const { hub, d } = await connected();
    printWhileAway(hub, d());
    hub.sent.length = 0;
    hub.up = true;
    const before = Date.now();
    hub.deliver({ type: 'welcome', agentId: 'a1', printers: [printer('p1')], features: ['missed'] });
    await runtime!.idle();
    expect(hub.timeline()).toEqual([
      'missed[finished:a.gcode:100 idle:-:- printing:b.gcode:15]',
      'snapshot printing:b.gcode:15',
    ]);
    const missed = hub.sent.find((m) => m.type === 'missed')!;
    expect(missed.type === 'missed' && Date.parse(missed.sentAt)).toBeGreaterThanOrEqual(before - 1000);
    expect(missed.type === 'missed' && missed.sentAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);

    hub.sent.length = 0;
    hub.deliver({ type: 'welcome', agentId: 'a1', printers: [printer('p1')], features: ['missed'] });
    await runtime!.idle();
    expect(hub.timeline()).toEqual(['snapshot printing:b.gcode:15']);
  });

  it('a live snapshot between the link coming back and the welcome is held until the missed changes are sent', async () => {
    const { hub, d } = await connected();
    printWhileAway(hub, d());
    hub.sent.length = 0;
    hub.up = true; // the socket is open, the welcome has not arrived yet
    d().emit('finished', 'b.gcode', 100);
    expect(hub.timeline()).toEqual([]);
    hub.deliver({ type: 'welcome', agentId: 'a1', printers: [printer('p1')], features: ['missed'] });
    d().emit('idle'); // live, before the queued welcome handling has run
    await runtime!.idle();
    expect(hub.timeline()).toEqual([
      'missed[finished:a.gcode:100 idle:-:- printing:b.gcode:15 finished:b.gcode:100]',
      'snapshot idle:-:-',
      'snapshot idle:-:-',
    ]);
  });

  it('a welcome while earlier hub messages are still being applied still sends missed before any live snapshot', async () => {
    const { hub, d } = await connected(['p1', 'p2']);
    printWhileAway(hub, d());
    hub.sent.length = 0;
    hub.up = true;
    hub.deliver({ type: 'unassign', printerId: 'p2' }); // queued work ahead of the welcome
    hub.deliver({ type: 'welcome', agentId: 'a1', printers: [printer('p1')], features: ['missed'] });
    d().emit('finished', 'b.gcode', 100);
    await runtime!.idle();
    const timeline = hub.timeline();
    expect(timeline[0]).toBe('missed[finished:a.gcode:100 idle:-:- printing:b.gcode:15]');
    expect(timeline.slice(1)).toEqual(['snapshot finished:b.gcode:100', 'snapshot finished:b.gcode:100']);
  });

  it('changes whose missed send fails are kept and sent on the next welcome', async () => {
    const { hub, d } = await connected();
    printWhileAway(hub, d());
    hub.sent.length = 0;
    hub.up = true;
    hub.failing.add('missed');
    hub.failing.add('snapshot');
    hub.deliver({ type: 'welcome', agentId: 'a1', printers: [printer('p1')], features: ['missed'] });
    await runtime!.idle();
    expect(hub.timeline()).toEqual([]);
    hub.up = false;
    hub.failing.clear();
    d().emit('idle');
    hub.up = true;
    hub.deliver({ type: 'welcome', agentId: 'a1', printers: [printer('p1')], features: ['missed'] });
    await runtime!.idle();
    expect(hub.timeline()).toEqual(['missed[finished:a.gcode:100 idle:-:- printing:b.gcode:15 idle:-:-]', 'snapshot idle:-:-']);
  });

  it('a hub without the feature gets no missed, and the changes are cleared', async () => {
    const { hub, d } = await connected();
    printWhileAway(hub, d());
    hub.sent.length = 0;
    hub.up = true;
    hub.deliver({ type: 'welcome', agentId: 'a1', printers: [printer('p1')] });
    await runtime!.idle();
    expect(hub.timeline()).toEqual(['snapshot printing:b.gcode:15']);
    hub.sent.length = 0;
    hub.deliver({ type: 'welcome', agentId: 'a1', printers: [printer('p1')], features: ['missed'] });
    await runtime!.idle();
    expect(hub.sent.some((m) => m.type === 'missed')).toBe(false);
  });

  it('changes of a printer the welcome no longer lists are dropped', async () => {
    const { hub, d } = await connected(['p1', 'p2']);
    printWhileAway(hub, d('p1'));
    d('p2').emit('printing', 'c.gcode', 50);
    hub.sent.length = 0;
    hub.up = true;
    hub.deliver({ type: 'welcome', agentId: 'a1', printers: [printer('p2')], features: ['missed'] });
    await runtime!.idle();
    expect(hub.timeline('p1')).toEqual([]);
    expect(hub.timeline('p2')).toEqual(['missed[printing:c.gcode:50]', 'snapshot printing:c.gcode:50']);
  });

  it("an unassigned printer's changes are dropped", async () => {
    const { hub, d } = await connected();
    printWhileAway(hub, d());
    hub.deliver({ type: 'unassign', printerId: 'p1' });
    await runtime!.idle();
    hub.sent.length = 0;
    hub.up = true;
    hub.deliver({ type: 'welcome', agentId: 'a1', printers: [printer('p1')], features: ['missed'] });
    await runtime!.idle();
    expect(hub.sent.some((m) => m.type === 'missed')).toBe(false);
  });
});
