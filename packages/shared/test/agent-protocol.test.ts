import { describe, expect, it } from 'vitest';
import {
  AgentToHubSchema,
  DriverCommandSchema,
  HubToAgentSchema,
  PROTOCOL_VERSION,
  type AgentToHub,
  type HubToAgent,
  type PrinterSnapshot,
} from '../src/index.js';

const snapshot = {
  printerId: 'p1',
  state: 'offline',
  bedClear: false,
  tools: [],
  slots: [],
  filamentUnits: [],
  hotends: [],
  bed: null,
  chamber: null,
  job: null,
  error: null,
  fans: [],
  speedFactorPct: null,
  light: null,
  info: { firmware: null, latencyMs: null, model: null },
  capabilities: {
    cameras: [],
    cameraHint: null,
    chamberTemp: false,
    light: false,
    speedProfiles: false,
    commands: { pauseResume: false, cancel: false, estop: false, setTemps: false, upload: false, start: false, setFan: false, setSpeed: false, setLight: false },
    readOnlyReason: null,
  },
  updatedAt: '2026-12-04T10:00:00.000Z',
};

describe('agent protocol', () => {
  it('is version 1', () => {
    expect(PROTOCOL_VERSION).toBe(1);
  });

  it('accepts every agent → hub message', () => {
    const msgs: AgentToHub[] = [
      { type: 'hello', protocol: 1, version: '0.1.0', platform: 'win32-x64', hostname: 'garage-pc' },
      { type: 'snapshot', snapshot: snapshot as PrinterSnapshot },
      { type: 'result', reqId: 'r1', ok: true },
      { type: 'result', reqId: 'r2', ok: false, error: { kind: 'state', message: 'Not printing' } },
      { type: 'frame', reqId: 'r3', jpegBase64: '/9j/' },
      { type: 'frame', reqId: 'r4', error: 'Camera unavailable' },
      { type: 'printSent', reqId: 'r5' },
      { type: 'result', reqId: 'r5', ok: false, error: { kind: 'state', message: 'The printer refused to start: SD busy', refused: true } },
    ];
    for (const m of msgs) expect(AgentToHubSchema.parse(m)).toEqual(m);
  });

  it('accepts an older agent (no hello.ffmpeg, no capabilities.cameraHint)', () => {
    const hello = { type: 'hello', protocol: 1, version: '0.2.0', platform: 'linux-x64', hostname: 'old-pc' };
    expect(AgentToHubSchema.safeParse(hello).success).toBe(true);
    const { cameraHint: _omit, ...m2caps } = snapshot.capabilities;
    const r = AgentToHubSchema.safeParse({ type: 'snapshot', snapshot: { ...snapshot, capabilities: m2caps } });
    expect(r.success).toBe(true);
    if (r.success && r.data.type === 'snapshot') expect(r.data.snapshot.capabilities.cameraHint).toBeNull();
  });

  it('accepts an agent from before filament brands, AMS readings and hotends', () => {
    const { filamentUnits: _u, hotends: _h, ...older } = snapshot;
    const slot = { id: 'ams0-0', source: { kind: 'ams', unit: 0 }, material: 'PLA', colorHex: '#ffffff', remainingPct: 50, feedsTool: null, active: false };
    const r = AgentToHubSchema.safeParse({ type: 'snapshot', snapshot: { ...older, slots: [slot] } });
    expect(r.success).toBe(true);
    if (r.success && r.data.type === 'snapshot') {
      expect(r.data.snapshot.filamentUnits).toEqual([]);
      expect(r.data.snapshot.hotends).toEqual([]);
      expect(r.data.snapshot.slots[0]?.brand).toBeNull();
    }
  });

  it('accepts every hub → agent message', () => {
    const printer = { id: 'p1', driver: 'moonraker', config: { host: 'printer.lan', port: 7125 }, secrets: { apiKey: 'k' } };
    const msgs: HubToAgent[] = [
      { type: 'welcome', agentId: 'a1', printers: [printer] },
      { type: 'assign', printer },
      { type: 'unassign', printerId: 'p1' },
      { type: 'command', reqId: 'r1', printerId: 'p1', cmd: { kind: 'setTemp', target: { tool: 3 }, celsius: 200 } },
      { type: 'frameRequest', reqId: 'r2', printerId: 'p1', cameraId: 'main' },
      { type: 'openStream', streamId: 's1', printerId: 'p1', cameraId: 'main' },
    ];
    for (const m of msgs) expect(HubToAgentSchema.parse(m)).toEqual(m);
  });

  it('rejects malformed messages', () => {
    expect(AgentToHubSchema.safeParse({ type: 'hello', protocol: '1' }).success).toBe(false);
    expect(AgentToHubSchema.safeParse({ type: 'result', reqId: 'r', ok: false }).success).toBe(false);
    expect(AgentToHubSchema.safeParse({ type: 'result', reqId: 'r', ok: false, error: { kind: 'weird', message: '' } }).success).toBe(false);
    expect(AgentToHubSchema.safeParse({ type: 'frame', reqId: 'r' }).success).toBe(false);
    expect(AgentToHubSchema.safeParse({ type: 'printSent' }).success).toBe(false);
    expect(AgentToHubSchema.safeParse({ type: 'snapshot', snapshot: { ...snapshot, state: 'melting' } }).success).toBe(false);
    expect(AgentToHubSchema.safeParse({ type: 'welcome', agentId: 'a', printers: [] }).success).toBe(false);
    expect(HubToAgentSchema.safeParse({ type: 'assign', printer: { id: 'p', driver: 'sim', config: {}, secrets: { k: 1 } } }).success).toBe(false);
  });

  it('validates driver commands with the same limits as the HTTP API', () => {
    expect(DriverCommandSchema.safeParse({ kind: 'setSpeed', pct: 5 }).success).toBe(false);
    expect(DriverCommandSchema.safeParse({ kind: 'setFan', fan: 'part', pct: 101 }).success).toBe(false);
    expect(DriverCommandSchema.safeParse({ kind: 'setTemp', target: 'bed', celsius: 60 }).success).toBe(true);
    expect(DriverCommandSchema.safeParse({ kind: 'reboot' }).success).toBe(false);
  });
});
