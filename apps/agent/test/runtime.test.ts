import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentPrinter, AgentToHub, HubToAgent } from '@printhub/shared';
import {
  CommandStateError,
  PrintStartError,
  UnsupportedCommandError,
  simDriverFactory,
  type DriverFactory,
  type PrinterDriver,
} from '@printhub/drivers';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { AgentRuntime, type HubLink } from '../src/runtime.js';
import { transfersDir } from '../src/paths.js';
import type { Logger } from '../src/log.js';

type Handler = (msg: HubToAgent) => void;

/** Stands in for HubConnection: the test plays the hub. */
class MockHub implements HubLink {
  readonly sent: AgentToHub[] = [];
  private readonly handlers = new Map<string, Set<Handler>>();

  send(msg: AgentToHub): boolean {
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

  of<T extends AgentToHub['type']>(type: T): Extract<AgentToHub, { type: T }>[] {
    return this.sent.filter((m): m is Extract<AgentToHub, { type: T }> => m.type === type);
  }
}

const lines: string[] = [];
const log: Logger = {
  info: (m) => lines.push(`INFO ${m}`),
  warn: (m) => lines.push(`WARN ${m}`),
  error: (m) => lines.push(`ERROR ${m}`),
};

/** Wraps the sim factory and records every driver it creates (and whether it was stopped). */
function spyFactories() {
  const drivers: { id: string; config: unknown; stopped: boolean; driver: PrinterDriver }[] = [];
  const sim: DriverFactory = (p) => {
    const driver = simDriverFactory(p);
    const rec = { id: p.id, config: p.config, stopped: false, driver };
    drivers.push(rec);
    const stop = driver.stop.bind(driver);
    driver.stop = async () => {
      rec.stopped = true;
      await stop();
    };
    return driver;
  };
  return { factories: { sim }, drivers, running: () => drivers.filter((d) => !d.stopped) };
}

const simPrinter = (id: string, config: Record<string, unknown> = { profile: 'creator5pro' }, secrets: Record<string, string> = {}): AgentPrinter => ({
  id,
  driver: 'sim',
  config,
  secrets,
});

let runtime: AgentRuntime | null = null;
afterEach(async () => {
  await runtime?.stop();
  runtime = null;
  lines.length = 0;
});

function boot(factories: Record<string, DriverFactory>) {
  const hub = new MockHub();
  runtime = new AgentRuntime(hub, factories, log);
  return hub;
}

describe('AgentRuntime', () => {
  it('a welcome with 2 sim printers starts 2 drivers', async () => {
    const spy = spyFactories();
    const hub = boot(spy.factories);
    hub.deliver({ type: 'welcome', agentId: 'a1', printers: [simPrinter('p1'), simPrinter('p2', { profile: 'p2s' })] });
    await runtime!.idle();
    expect(spy.running().map((d) => d.id).sort()).toEqual(['p1', 'p2']);
    expect(spy.drivers).toHaveLength(2);
    // their snapshots go to the hub
    await vi.waitFor(() => {
      const ids = new Set(hub.of('snapshot').map((m) => m.snapshot.printerId));
      expect(ids).toEqual(new Set(['p1', 'p2']));
    });
  });

  it("a second welcome with one printer's config changed restarts only that printer", async () => {
    const spy = spyFactories();
    const hub = boot(spy.factories);
    hub.deliver({ type: 'welcome', agentId: 'a1', printers: [simPrinter('p1', { profile: 'creator5pro', speed: 2 }), simPrinter('p2')] });
    await runtime!.idle();
    const [p1, p2] = spy.drivers;
    hub.sent.length = 0;

    // reconnect: p1 unchanged (key order differs, still the same config), p2's config changed
    hub.deliver({
      type: 'welcome',
      agentId: 'a1',
      printers: [simPrinter('p1', { speed: 2, profile: 'creator5pro' }), simPrinter('p2', { profile: 'creator5pro', speed: 5 })],
    });
    await runtime!.idle();
    expect(p1!.stopped).toBe(false);
    expect(p2!.stopped).toBe(true);
    expect(spy.drivers).toHaveLength(3);
    expect(spy.running().map((d) => [d.id, d.config])).toEqual([
      ['p1', { profile: 'creator5pro', speed: 2 }],
      ['p2', { profile: 'creator5pro', speed: 5 }],
    ]);
    // right after welcome the hub gets the latest snapshot of every printer, including the one that kept running
    const ids = hub.of('snapshot').map((m) => m.snapshot.printerId);
    expect(ids).toContain('p1');
    expect(ids).toContain('p2');
  });

  it('a welcome without a printer stops it; changed secrets restart it; an identical assign does nothing', async () => {
    const spy = spyFactories();
    const hub = boot(spy.factories);
    hub.deliver({ type: 'welcome', agentId: 'a1', printers: [simPrinter('p1'), simPrinter('p2')] });
    await runtime!.idle();
    hub.deliver({ type: 'welcome', agentId: 'a1', printers: [simPrinter('p1')] });
    await runtime!.idle();
    expect(spy.running().map((d) => d.id)).toEqual(['p1']);

    hub.deliver({ type: 'assign', printer: simPrinter('p1') });
    await runtime!.idle();
    expect(spy.drivers).toHaveLength(2); // no restart

    hub.deliver({ type: 'assign', printer: simPrinter('p1', { profile: 'creator5pro' }, { apiKey: 'new' }) });
    await runtime!.idle();
    expect(spy.drivers).toHaveLength(3);
    expect(spy.running()).toHaveLength(1);

    hub.deliver({ type: 'assign', printer: simPrinter('p3') });
    await runtime!.idle();
    expect(spy.running().map((d) => d.id).sort()).toEqual(['p1', 'p3']);
  });

  it('unassign stops it', async () => {
    const spy = spyFactories();
    const hub = boot(spy.factories);
    hub.deliver({ type: 'welcome', agentId: 'a1', printers: [simPrinter('p1'), simPrinter('p2')] });
    await runtime!.idle();
    hub.deliver({ type: 'unassign', printerId: 'p1' });
    await runtime!.idle();
    expect(spy.running().map((d) => d.id)).toEqual(['p2']);
    // a stopped printer reports nothing more
    hub.sent.length = 0;
    await new Promise((r) => setTimeout(r, 1100)); // one sim tick
    expect(hub.of('snapshot').every((m) => m.snapshot.printerId === 'p2')).toBe(true);
    // unassigning an unknown printer is harmless
    hub.deliver({ type: 'unassign', printerId: 'nope' });
    await runtime!.idle();
  });

  it('a command for an unknown printer → result with ok: false, kind other', async () => {
    const hub = boot(spyFactories().factories);
    hub.deliver({ type: 'welcome', agentId: 'a1', printers: [] });
    hub.deliver({ type: 'command', reqId: 'r1', printerId: 'ghost', cmd: { kind: 'pause' } });
    await vi.waitFor(() => expect(hub.of('result')).toHaveLength(1));
    expect(hub.of('result')[0]).toMatchObject({ type: 'result', reqId: 'r1', ok: false, error: { kind: 'other' } });
  });

  it('commands run on the driver; driver errors map to unsupported / state / other', async () => {
    const outcomes: Record<string, () => Promise<void>> = {
      pause: async () => {},
      resume: async () => {
        throw new CommandStateError('Not paused');
      },
      setLight: async () => {
        throw new UnsupportedCommandError('No light');
      },
      cancel: async () => {
        throw new Error('boom');
      },
    };
    const fake: DriverFactory = (p) => {
      const d = simDriverFactory({ ...p, config: { profile: 'creator5pro' } });
      d.command = (cmd) => outcomes[cmd.kind]!();
      return d;
    };
    const hub = boot({ fake });
    hub.deliver({ type: 'welcome', agentId: 'a1', printers: [{ id: 'p1', driver: 'fake', config: {}, secrets: {} }] });
    await runtime!.idle();
    hub.deliver({ type: 'command', reqId: 'ok', printerId: 'p1', cmd: { kind: 'pause' } });
    hub.deliver({ type: 'command', reqId: 'st', printerId: 'p1', cmd: { kind: 'resume' } });
    hub.deliver({ type: 'command', reqId: 'un', printerId: 'p1', cmd: { kind: 'setLight', on: true } });
    hub.deliver({ type: 'command', reqId: 'ot', printerId: 'p1', cmd: { kind: 'cancel' } });
    await vi.waitFor(() => expect(hub.of('result')).toHaveLength(4));
    const byId = Object.fromEntries(hub.of('result').map((r) => [r.reqId, r]));
    expect(byId.ok).toEqual({ type: 'result', reqId: 'ok', ok: true });
    expect(byId.st).toMatchObject({ ok: false, error: { kind: 'state', message: 'Not paused' } });
    expect(byId.un).toMatchObject({ ok: false, error: { kind: 'unsupported', message: 'No light' } });
    expect(byId.ot).toMatchObject({ ok: false, error: { kind: 'other', message: 'boom' } });
  });

  it('an unknown driver or a bad config → offline snapshot explaining why; never logs secrets', async () => {
    const hub = boot(spyFactories().factories);
    hub.deliver({
      type: 'welcome',
      agentId: 'a1',
      printers: [
        { id: 'p1', driver: 'bambu', config: {}, secrets: { accessCode: 'sekrit-1' } },
        { id: 'p2', driver: 'sim', config: { profile: 'nope' }, secrets: { apiKey: 'sekrit-2' } },
      ],
    });
    await runtime!.idle();
    const snaps = Object.fromEntries(hub.of('snapshot').map((m) => [m.snapshot.printerId, m.snapshot]));
    expect(snaps.p1).toMatchObject({ state: 'offline', error: { code: 'AGENT_DRIVER_UNAVAILABLE' } });
    expect(snaps.p1!.error!.message).toMatch(/bambu/);
    expect(snaps.p2).toMatchObject({ state: 'offline', error: { code: 'AGENT_DRIVER_UNAVAILABLE' } });
    expect(JSON.stringify(hub.sent)).not.toMatch(/sekrit/);
    expect(lines.join('\n')).not.toMatch(/sekrit/);
    // a command to such a printer fails cleanly
    hub.deliver({ type: 'command', reqId: 'r', printerId: 'p1', cmd: { kind: 'pause' } });
    await vi.waitFor(() => expect(hub.of('result')).toHaveLength(1));
    expect(hub.of('result')[0]).toMatchObject({ ok: false });
  });

  it('driver() returns the running driver of an assigned printer (AgentCameras looks cameras up through it)', async () => {
    const spy = spyFactories();
    const hub = boot(spy.factories);
    hub.deliver({ type: 'welcome', agentId: 'a1', printers: [simPrinter('p1')] });
    await runtime!.idle();
    expect(runtime!.driver('p1')).toBe(spy.drivers[0]!.driver);
    expect(runtime!.driver('nope')).toBeUndefined();
    hub.deliver({ type: 'unassign', printerId: 'p1' });
    await runtime!.idle();
    expect(runtime!.driver('p1')).toBeUndefined();
  });

  it('stop() stops every driver', async () => {
    const spy = spyFactories();
    const hub = boot(spy.factories);
    hub.deliver({ type: 'welcome', agentId: 'a1', printers: [simPrinter('p1'), simPrinter('p2')] });
    await runtime!.idle();
    await runtime!.stop();
    expect(spy.running()).toEqual([]);
  });

  it('a printer whose driver factory threw is retried after 60 s with unchanged settings', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const flaky: DriverFactory = (p) => {
        if (++calls === 1) throw new Error('boom');
        return simDriverFactory({ ...p, config: { profile: 'creator5pro' } });
      };
      const hub = boot({ flaky });
      hub.deliver({ type: 'welcome', agentId: 'a1', printers: [{ id: 'p1', driver: 'flaky', config: {}, secrets: {} }] });
      await runtime!.idle();
      expect(calls).toBe(1);
      expect(runtime!.driver('p1')).toBeUndefined();
      await vi.advanceTimersByTimeAsync(59_000);
      expect(calls).toBe(1);
      await vi.advanceTimersByTimeAsync(1_500);
      await runtime!.idle();
      expect(calls).toBe(2);
      expect(runtime!.driver('p1')).toBeDefined();
    } finally {
      await runtime?.stop();
      vi.useRealTimers();
    }
  });
});

describe('AgentRuntime console', () => {
  function consoleFactory() {
    let emit: (lines: { t: number; kind: 'command' | 'response'; text: string }[], reset: boolean) => void = () => {};
    const stored = [{ t: 1, kind: 'response' as const, text: 'ready' }];
    const fake: DriverFactory = (p) => {
      const d = simDriverFactory({ ...p, config: { profile: 'creator5pro' } });
      d.consoleLines = () => stored;
      d.onConsole = (l) => {
        emit = l;
        return () => {};
      };
      return d;
    };
    return { fake, say: (text: string) => emit([{ t: 2, kind: 'response', text }], false) };
  }
  const printers = [{ id: 'p1', driver: 'fake', config: {}, secrets: {} }];

  it('sends the whole console on welcome and new lines as they come, to a hub that takes them', async () => {
    const { fake, say } = consoleFactory();
    const hub = boot({ fake });
    hub.deliver({ type: 'welcome', agentId: 'a1', printers, features: ['console'] });
    await runtime!.idle();
    expect(hub.of('console')).toEqual([{ type: 'console', printerId: 'p1', reset: true, lines: [{ t: 1, kind: 'response', text: 'ready' }] }]);
    say('// homed');
    expect(hub.of('console').at(-1)).toEqual({ type: 'console', printerId: 'p1', reset: false, lines: [{ t: 2, kind: 'response', text: '// homed' }] });
  });

  it('sends no console to a hub that did not ask for it', async () => {
    const { fake, say } = consoleFactory();
    const hub = boot({ fake });
    hub.deliver({ type: 'welcome', agentId: 'a1', printers });
    await runtime!.idle();
    say('// homed');
    expect(hub.of('console')).toEqual([]);
  });
});

describe('AgentRuntime print', () => {
  const BODY = Buffer.from('G28\n');
  const SHA = createHash('sha256').update(BODY).digest('hex');
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const c of cleanups.splice(0)) await c();
  });

  async function setup(startPrint: PrinterDriver['startPrint'] | undefined, commands: string[] = []) {
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-length': BODY.length });
      res.end(BODY);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const dataDir = await mkdtemp(join(tmpdir(), 'printhub-runtime-print-'));
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await rm(dataDir, { recursive: true, force: true });
    });
    const sim: DriverFactory = (p) => {
      const d = simDriverFactory(p);
      d.startPrint = startPrint;
      const command = d.command.bind(d);
      d.command = async (cmd) => {
        commands.push(cmd.kind);
        return command(cmd);
      };
      return d;
    };
    const hub = new MockHub();
    const hubUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    runtime = new AgentRuntime(hub, { sim }, log, { hubUrl, key: `pha_${'k'.repeat(43)}`, dataDir });
    hub.deliver({ type: 'welcome', agentId: 'a1', printers: [simPrinter('p1', { profile: 'p2s' })] });
    await runtime.idle();
    return { hub, dataDir };
  }

  const printMsg = (printerId = 'p1'): Extract<HubToAgent, { type: 'print' }> => ({
    type: 'print',
    reqId: 'r1',
    printerId,
    transferId: 't1',
    start: { jobId: 'j1', plate: 1, mapping: [], bedLeveling: false, file: { name: 'a.gcode', kind: 'gcode', sizeBytes: BODY.length, sha256: SHA } },
  });

  it('a print runs on the driver and is answered ok', async () => {
    const starts: string[] = [];
    const { hub } = await setup(async (req) => {
      starts.push(req.jobId);
    });
    hub.deliver(printMsg());
    await vi.waitFor(() => expect(hub.of('result')).toEqual([{ type: 'result', reqId: 'r1', ok: true }]));
    expect(starts).toEqual(['j1']);
  });

  it('printCancel aborts the print: the result is state "Cancelled" and the temp file is gone', async () => {
    let inStart = false;
    const { hub, dataDir } = await setup(
      (_req, signal) =>
        new Promise((_resolve, reject) => {
          inStart = true;
          signal.addEventListener('abort', () => reject(new PrintStartError('Cancelled')), { once: true });
        }),
    );
    hub.deliver(printMsg());
    await vi.waitFor(() => expect(inStart).toBe(true));
    hub.deliver({ type: 'printCancel', reqId: 'r1' });
    await vi.waitFor(() =>
      expect(hub.of('result')).toEqual([{ type: 'result', reqId: 'r1', ok: false, error: { kind: 'state', message: 'Cancelled' } }]),
    );
    expect(await readdir(transfersDir(dataDir))).toEqual([]);
  });

  it('an unexpected error is answered with a fixed text, never its own', async () => {
    const { hub } = await setup(async () => {
      throw new Error('EACCES: /secret/path on 10.0.0.5');
    });
    hub.deliver(printMsg());
    await vi.waitFor(() =>
      expect(hub.of('result')).toEqual([
        { type: 'result', reqId: 'r1', ok: false, error: { kind: 'other', message: 'The agent could not start the print' } },
      ]),
    );
  });

  it('a printer without startPrint answers with the "can\'t start" copy; an unknown printer with kind other', async () => {
    const { hub } = await setup(undefined);
    hub.deliver(printMsg());
    hub.deliver({ ...printMsg('nope'), reqId: 'r2' });
    await vi.waitFor(() => expect(hub.of('result')).toHaveLength(2));
    expect(hub.of('result')).toContainEqual({
      type: 'result',
      reqId: 'r1',
      ok: false,
      error: { kind: 'state', message: "This printer can't start prints from Printhub" },
    });
    expect(hub.of('result')).toContainEqual({
      type: 'result',
      reqId: 'r2',
      ok: false,
      error: { kind: 'other', message: 'This printer is not running on this agent' },
    });
  });

  it('onSent is relayed to the hub as printSent, before the result', async () => {
    const { hub } = await setup(async (req) => {
      req.onSent?.();
    });
    hub.deliver(printMsg());
    await vi.waitFor(() => expect(hub.of('result')).toHaveLength(1));
    expect(hub.sent.filter((m) => m.type === 'printSent' || m.type === 'result')).toEqual([
      { type: 'printSent', reqId: 'r1' },
      { type: 'result', reqId: 'r1', ok: true },
    ]);
  });

  it('printCancel while the driver awaits confirmation: the wait stops, the agent sends no cancel of its own', async () => {
    const commands: string[] = [];
    const { hub } = await setup(
      (req, signal) =>
        new Promise((_resolve, reject) => {
          req.onSent?.();
          signal.addEventListener('abort', () => reject(new PrintStartError('Cancelled')), { once: true });
        }),
      commands,
    );
    hub.deliver(printMsg());
    await vi.waitFor(() => expect(hub.of('printSent')).toEqual([{ type: 'printSent', reqId: 'r1' }]));
    hub.deliver({ type: 'printCancel', reqId: 'r1' });
    await vi.waitFor(() =>
      expect(hub.of('result')).toEqual([{ type: 'result', reqId: 'r1', ok: false, error: { kind: 'state', message: 'Cancelled' } }]),
    );
    // The hub keeps the job and cancels on the printer itself once it is seen printing.
    await new Promise((r) => setTimeout(r, 20));
    expect(commands).toEqual([]);
  });

  it("a printer's refusal is relayed with refused: true", async () => {
    const { hub } = await setup(async (req) => {
      req.onSent?.();
      throw new PrintStartError('The printer refused to start: SD busy', { refused: true });
    });
    hub.deliver(printMsg());
    await vi.waitFor(() =>
      expect(hub.of('result')).toEqual([
        { type: 'result', reqId: 'r1', ok: false, error: { kind: 'state', message: 'The printer refused to start: SD busy', refused: true } },
      ]),
    );
  });

  it('a start that resolves after a printCancel is answered ok, and a late printCancel changes nothing', async () => {
    const commands: string[] = [];
    let hubRef: MockHub | null = null;
    // The cancel arrives during the start; the driver does not watch the signal and resolves anyway.
    const { hub } = await setup(async () => {
      hubRef!.deliver({ type: 'printCancel', reqId: 'r1' });
    }, commands);
    hubRef = hub;
    hub.deliver(printMsg());
    await vi.waitFor(() => expect(hub.of('result')).toEqual([{ type: 'result', reqId: 'r1', ok: true }]));
    hub.deliver({ type: 'printCancel', reqId: 'r1' });
    await new Promise((r) => setTimeout(r, 20));
    expect(commands).toEqual([]);
  });

  it('a hub link drop after onSent stops the wait but sends no cancel to the printer', async () => {
    const commands: string[] = [];
    let aborted = false;
    const { hub } = await setup(
      (req, signal) =>
        new Promise((_resolve, reject) => {
          req.onSent?.();
          signal.addEventListener('abort', () => ((aborted = true), reject(new PrintStartError('Cancelled'))), { once: true });
        }),
      commands,
    );
    hub.deliver(printMsg());
    await vi.waitFor(() => expect(hub.of('printSent')).toHaveLength(1));
    runtime!.abortPrints();
    await vi.waitFor(() => expect(aborted).toBe(true));
    await new Promise((r) => setTimeout(r, 20));
    expect(commands).toEqual([]);
  });

  it('abortPrints() aborts every print in flight (the hub link dropped)', async () => {
    let aborted = false;
    const { hub, dataDir } = await setup(
      (_req, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => ((aborted = true), reject(new PrintStartError('Cancelled'))), { once: true });
        }),
    );
    hub.deliver(printMsg());
    await vi.waitFor(async () => expect(await readdir(transfersDir(dataDir))).toHaveLength(1));
    runtime!.abortPrints();
    await vi.waitFor(() => expect(aborted).toBe(true));
    await vi.waitFor(async () => expect(await readdir(transfersDir(dataDir))).toEqual([]));
  });

  it('without print options the runtime ignores print', async () => {
    const hub = boot(spyFactories().factories);
    hub.deliver({ type: 'welcome', agentId: 'a1', printers: [simPrinter('p1')] });
    await runtime!.idle();
    hub.deliver(printMsg());
    await new Promise((r) => setTimeout(r, 20));
    expect(hub.of('result')).toEqual([]);
  });
});
