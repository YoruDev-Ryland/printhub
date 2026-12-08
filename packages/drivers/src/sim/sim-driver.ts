import { z } from 'zod';
import type { FilamentSlot, PrinterError, PrinterSnapshot, Temp, Tool } from '@printhub/shared';
import {
  CommandStateError,
  PrintStartError,
  UnsupportedCommandError,
  type DriverCommand,
  type DriverFactory,
  type PrinterDriver,
  type PrintStart,
} from '../driver.js';
import { MATERIAL_TEMPS, SIM_CAMERA_SOURCE, SIM_PROFILES, type SimProfile } from './profiles.js';

export const simConfigSchema = z.object({
  profile: z.enum(['creator5pro', 'h2c', 'p2s']),
  /** Time multiplier; 1 = a print takes the profile's durationS (a few minutes). */
  speed: z.number().positive().max(10_000).optional(),
  /** Pause with a runout error when progress reaches this percent. */
  failAt: z.number().min(0).max(100).optional(),
  readOnly: z.boolean().optional(),
});
export type SimConfig = z.infer<typeof simConfigSchema>;

const TICK_MS = 1000; // real time between ticks; always <= 2 s so the UI keeps moving
const AMBIENT_C = 24;
const IDLE_DWELL_S = 5; // simulated seconds from "bed clear" to the next print starting
const START_DELAY_MS = 200;
const READ_ONLY_REASON = 'Needs Bambu Developer Mode';

const round1 = (n: number): number => Math.round(n * 10) / 10;

export class SimDriver implements PrinterDriver {
  private readonly profile: SimProfile;
  private readonly speed: number;
  private readonly failAt: number | null;
  private readonly readOnly: boolean;
  private readonly listeners = new Set<(s: PrinterSnapshot) => void>();
  private timer: ReturnType<typeof setInterval> | null = null;

  private state: PrinterSnapshot['state'] = 'idle';
  private bedClear = true;
  private error: PrinterError | null = null;
  private jobActive = false;
  private fileName: string;
  private elapsedS = 0;
  private failedThisJob = false;
  private idleS = 0;
  private toolCur: number[];
  private toolTarget: (number | null)[];
  private bedCur = AMBIENT_C;
  private bedTarget: number | null = null;
  private chamberCur = AMBIENT_C;
  private chamberTarget: number | null = null;
  private slotRemaining: number[];
  private fanPct: number[];
  private speedPct = 100;
  private lightOn: boolean;
  private lastSig = '';

  constructor(
    readonly printerId: string,
    config: SimConfig,
  ) {
    this.profile = SIM_PROFILES[config.profile];
    this.fileName = this.profile.job.fileName;
    this.speed = config.speed ?? 1;
    this.failAt = config.failAt ?? null;
    this.readOnly = config.readOnly ?? false;
    this.toolCur = this.profile.toolLabels.map(() => AMBIENT_C);
    this.toolTarget = this.profile.toolLabels.map(() => null);
    this.slotRemaining = this.profile.slots.map((s) => s.remainingPct);
    this.fanPct = this.profile.fans.map(() => 0);
    this.lightOn = this.profile.light;
  }

  async start(): Promise<void> {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(this.speed), TICK_MS);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  cameraSource(cameraId: string): string | null {
    return this.profile.cameras.some((c) => c.id === cameraId) ? SIM_CAMERA_SOURCE : null;
  }

  onSnapshot(listener: (s: PrinterSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async command(cmd: DriverCommand): Promise<void> {
    if (this.readOnly) throw new UnsupportedCommandError(READ_ONLY_REASON);
    switch (cmd.kind) {
      case 'pause':
        this.require(this.state === 'printing', 'pause');
        this.state = 'paused';
        break;
      case 'resume':
        this.require(this.state === 'paused', 'resume');
        this.state = 'printing';
        this.error = null;
        break;
      case 'cancel':
        this.require(this.state === 'printing' || this.state === 'paused', 'cancel');
        this.endJob();
        this.state = 'idle';
        this.bedClear = false; // a cancelled part may still be on the plate
        this.error = null;
        break;
      case 'estop':
        this.endJob();
        this.state = 'error';
        this.error = { code: 'ESTOP', message: 'Emergency stop', action: 'Re-home and restart the printer' };
        break;
      case 'confirmBedClear':
        this.require(
          this.state === 'finished' || this.state === 'error' || (this.state === 'idle' && !this.bedClear),
          'confirm bed clear',
        );
        this.endJob();
        this.state = 'idle';
        this.bedClear = true;
        this.error = null;
        this.idleS = 0;
        break;
      case 'setTemp':
        this.setTemp(cmd.target, cmd.celsius);
        break;
      case 'setFan': {
        const i = this.profile.fans.findIndex((f) => f.id === cmd.fan);
        if (i < 0) throw new CommandStateError(`No fan ${cmd.fan}`);
        this.fanPct[i] = Math.min(100, Math.max(0, cmd.pct));
        break;
      }
      case 'setSpeed':
        this.speedPct = Math.min(300, Math.max(10, cmd.pct));
        break;
      case 'setLight':
        if (!this.profile.light) throw new UnsupportedCommandError('This printer has no light');
        this.lightOn = cmd.on;
        break;
    }
    this.emit();
  }

  async startPrint(req: PrintStart, signal: AbortSignal): Promise<void> {
    if (this.readOnly) throw new PrintStartError(READ_ONLY_REASON);
    if (signal.aborted) throw new PrintStartError('Cancelled');
    if (this.state !== 'idle' && this.state !== 'finished') throw new PrintStartError('The printer is busy');
    this.startJob(req.file.name);
    this.emit();
    req.onSent?.();
    // Once the job is running an abort only stops the wait: the print itself is cancelled with the cancel command.
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => (clearTimeout(timer), reject(new PrintStartError('Cancelled')));
      const timer = setTimeout(() => (signal.removeEventListener('abort', onAbort), resolve()), START_DELAY_MS);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  snapshot(): PrinterSnapshot {
    const p = this.profile;
    const progress = this.progressPct();
    const activeSlot = (i: number): boolean =>
      this.jobActive && this.state !== 'finished' && p.jobTools.includes(i);

    const tools: Tool[] = p.toolLabels.map((label, i) => ({
      index: i,
      label,
      nozzleDiameterMm: p.nozzleDiameterMm,
      temp: { current: round1(this.toolCur[i]!), target: this.toolTarget[i]! },
      active: activeSlot(i),
      slotId: p.toolSlotIds[i]!,
    }));
    const slots: FilamentSlot[] = p.slots.map((s, i) => ({
      id: s.id,
      source: { kind: s.kind, unit: s.unit },
      material: s.material,
      colorHex: s.colorHex,
      remainingPct: round1(this.slotRemaining[i]!),
      brand: null,
      feedsTool: s.feedsTool,
      active: p.jobTools.some((t) => p.toolSlotIds[t] === s.id) && activeSlot(s.feedsTool),
    }));
    const bed: Temp = { current: round1(this.bedCur), target: this.bedTarget };
    const chamber: Temp | null = p.chamber ? { current: round1(this.chamberCur), target: this.chamberTarget } : null;
    const { job } = p;
    const layer = Math.min(job.totalLayers, Math.floor((progress / 100) * job.totalLayers));

    return {
      printerId: this.printerId,
      state: this.state,
      bedClear: this.bedClear,
      tools,
      slots,
      filamentUnits: [],
      hotends: [],
      bed,
      chamber,
      job: this.jobActive
        ? {
            fileName: this.fileName,
            progressPct: round1(progress),
            layer,
            totalLayers: job.totalLayers,
            zMm: round1(layer * 0.2),
            elapsedS: Math.round(this.elapsedS),
            remainingS: Math.max(0, Math.round(job.durationS - this.elapsedS)),
            filamentUsedG: round1((progress / 100) * job.filamentG),
          }
        : null,
      error: this.error,
      fans: p.fans.map((f, i) => ({ id: f.id, label: f.label, pct: this.fanPct[i]! })),
      speedFactorPct: this.speedPct,
      light: p.light ? this.lightOn : null,
      info: { firmware: p.firmware, latencyMs: 0, model: p.model },
      capabilities: {
        cameras: p.cameras,
        cameraHint: null,
        chamberTemp: p.chamber,
        light: p.light,
        speedProfiles: p.speedProfiles,
        commands: this.readOnly
          ? { pauseResume: false, cancel: false, estop: false, setTemps: false, upload: false, start: false, setFan: false, setSpeed: false, setLight: false }
          : { pauseResume: true, cancel: true, estop: true, setTemps: true, upload: true, start: true, setFan: true, setSpeed: true, setLight: p.light },
        readOnlyReason: this.readOnly ? READ_ONLY_REASON : null,
      },
      updatedAt: new Date().toISOString(),
    };
  }

  private require(ok: boolean, what: string): void {
    if (!ok) throw new CommandStateError(`Cannot ${what} while ${this.state}`);
  }

  private progressPct(): number {
    return this.jobActive ? Math.min(100, (this.elapsedS / this.profile.job.durationS) * 100) : 0;
  }

  private setTemp(target: 'bed' | 'chamber' | { tool: number }, celsius: number): void {
    const t = celsius > 0 ? celsius : null;
    if (target === 'bed') this.bedTarget = t;
    else if (target === 'chamber') {
      if (!this.profile.chamber) throw new UnsupportedCommandError('This printer has no chamber heater');
      this.chamberTarget = t;
    } else {
      if (!Number.isInteger(target.tool) || target.tool < 0 || target.tool >= this.toolTarget.length) {
        throw new CommandStateError(`No tool ${target.tool}`);
      }
      this.toolTarget[target.tool] = t;
    }
  }

  private endJob(): void {
    this.jobActive = false;
    this.elapsedS = 0;
    this.failedThisJob = false;
    this.toolTarget = this.toolTarget.map(() => null);
    this.bedTarget = null;
    this.chamberTarget = null;
  }

  private startJob(fileName: string = this.profile.job.fileName): void {
    this.fileName = fileName;
    const p = this.profile;
    this.jobActive = true;
    this.bedClear = false; // a part is on the plate from the moment a job starts
    this.elapsedS = 0;
    this.failedThisJob = false;
    this.state = 'printing';
    const mats = p.jobTools.map((t) => MATERIAL_TEMPS[p.slots.find((s) => s.id === p.toolSlotIds[t])!.material]!);
    p.jobTools.forEach((t, i) => {
      this.toolTarget[t] = mats[i]!.nozzle;
    });
    this.bedTarget = Math.max(...mats.map((m) => m.bed));
    this.chamberTarget = p.chamber ? 40 : null;
  }

  private tick(dt: number): void {
    const p = this.profile;
    if (this.state === 'printing') {
      const before = this.progressPct();
      this.elapsedS += dt;
      if (this.failAt !== null && !this.failedThisJob && this.progressPct() >= this.failAt) {
        this.failedThisJob = true;
        this.elapsedS = (this.failAt / 100) * p.job.durationS;
        this.state = 'paused';
        const tool = p.jobTools[0]!;
        const slot = p.slots.findIndex((s) => s.id === p.toolSlotIds[tool]);
        const n = p.slotNoun === 'AMS slot' ? (slot % 4) + 1 : tool + 1;
        this.error = {
          code: p.slotNoun === 'AMS slot' ? 'AMS_RUNOUT' : 'FILAMENT_RUNOUT',
          message: `Filament ran out ${p.slotNoun === 'AMS slot' ? 'in' : 'on'} ${p.slotNoun} ${n}`,
          action: p.slotNoun === 'AMS slot' ? 'Load filament or switch slots, then resume' : 'Load filament, then resume',
        };
      } else if (this.progressPct() >= 100) {
        this.elapsedS = p.job.durationS;
        this.state = 'finished';
        this.bedClear = false;
        this.toolTarget = this.toolTarget.map(() => null);
        this.bedTarget = null;
        this.chamberTarget = null;
      }
      const used = ((this.progressPct() - before) / 100) * p.job.filamentG;
      for (const t of p.jobTools) {
        const i = p.slots.findIndex((s) => s.id === p.toolSlotIds[t]);
        this.slotRemaining[i] = Math.max(0, this.slotRemaining[i]! - used / p.jobTools.length / 10);
      }
    } else if (this.state === 'idle' && this.bedClear) {
      this.idleS += dt;
      if (this.idleS >= IDLE_DWELL_S) {
        this.idleS = 0;
        this.startJob();
      }
    }
    this.stepTemps(dt);
    // Always emit while printing; otherwise only when something visible changed.
    this.emit(this.state === 'printing');
  }

  private stepTemps(dt: number): void {
    const approach = (cur: number, target: number | null): number => {
      const goal = target ?? AMBIENT_C;
      const diff = goal - cur;
      if (Math.abs(diff) < 0.5) return goal;
      return cur + diff * Math.min(1, 0.15 * dt);
    };
    this.toolCur = this.toolCur.map((c, i) => approach(c, this.toolTarget[i]!));
    this.bedCur = approach(this.bedCur, this.bedTarget);
    this.chamberCur = approach(this.chamberCur, this.chamberTarget);
  }

  private emit(force = true): void {
    const snap = this.snapshot();
    const sig = JSON.stringify({ ...snap, updatedAt: '' });
    if (!force && sig === this.lastSig) return;
    this.lastSig = sig;
    for (const l of [...this.listeners]) l(snap);
  }
}

/** Throws on invalid config; DriverManager turns that into an offline printer. */
export const simDriverFactory: DriverFactory = Object.assign(
  ({ id, config }: Parameters<DriverFactory>[0]) => new SimDriver(id, simConfigSchema.parse(config)),
  { configSchema: simConfigSchema },
);
