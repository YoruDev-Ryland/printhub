import type { QueueEntryView, FileSummary, PrinterSnapshot, PrinterSummary, Role, SlicedFileMeta } from '@printhub/shared';

export function summary(id: string, name: string, role: Role | null = 'owner', estop = false): PrinterSummary {
  return { id, name, driver: 'sim', grant: { role, estop }, agent: null, timelapse: false, activeJob: null };
}

type Overrides = Partial<Omit<PrinterSnapshot, 'job'>> & { job?: Partial<NonNullable<PrinterSnapshot['job']>> | null };

/** A plausible snapshot; `job` overrides are merged into a default job unless `job: null`. */
export function snapshot(printerId: string, o: Overrides = {}): PrinterSnapshot {
  const { job, ...rest } = o;
  const state = rest.state ?? 'printing';
  const defaultJob = {
    fileName: 'part.gcode',
    progressPct: 50,
    layer: 100,
    totalLayers: 200,
    zMm: 20,
    elapsedS: 600,
    remainingS: 600,
    filamentUsedG: 10,
  };
  return {
    printerId,
    state,
    bedClear: true,
    tools: [{ index: 0, label: 'T0', nozzleDiameterMm: 0.4, temp: { current: 220, target: 220 }, active: true, slotId: 's0' }],
    slots: [
      { id: 's0', source: { kind: 'ams', unit: 0 }, material: 'PLA', colorHex: '#d62828', remainingPct: 70, brand: null, feedsTool: 0, active: true },
      { id: 's1', source: { kind: 'ams', unit: 0 }, material: 'PETG', colorHex: '#f5f5f5', remainingPct: 40, brand: null, feedsTool: 0, active: false },
    ],
    filamentUnits: [],
    hotends: [],
    bed: { current: 60, target: 60 },
    chamber: null,
    job: job === null ? null : { ...defaultJob, ...job },
    error: null,
    fans: [],
    speedFactorPct: 100,
    light: null,
    info: { firmware: null, latencyMs: null, model: null },
    capabilities: {
      cameras: [],
      cameraHint: null,
      chamberTemp: false,
      light: false,
      speedProfiles: false,
      commands: { pauseResume: true, cancel: true, estop: true, setTemps: true, upload: false, start: false, setFan: true, setSpeed: true, setLight: true },
      readOnlyReason: null,
    },
    updatedAt: '2026-12-04T10:00:00.000Z',
    ...rest,
  };
}

type FileOverrides = Partial<Omit<FileSummary, 'meta'>> & { meta?: Partial<SlicedFileMeta> };

/** An uploaded single-plate Bambu file: PLA + PETG, 1 h 2 min, 24.6 g, with a plate thumbnail. */
export function fileSummary(id: string, name: string, o: FileOverrides = {}): FileSummary {
  const { meta, ...rest } = o;
  return {
    id,
    name,
    sizeBytes: 1_234_567,
    createdAt: Date.UTC(2026, 11, 4, 9, 30),
    meta: {
      kind: 'gcode.3mf',
      printerModel: 'Bambu Lab H2C',
      printerModelId: 'O1C2',
      slicer: 'BambuStudio 02.05.00.66',
      projectFilamentCount: 2,
      plates: [
        {
          index: 1,
          estimatedS: 3723,
          weightG: 24.6,
          filaments: [
            { id: 1, material: 'PLA', colorHex: '#d62828', grams: 20, tool: 0, trayInfoIdx: 'GFA00' },
            { id: 2, material: 'PETG', colorHex: '#f5f5f5', grams: 4.6, tool: 0, trayInfoIdx: 'GFG00' },
          ],
          nozzleDiametersMm: [0.4],
          thumbnail: 'png',
        },
      ],
      ...meta,
    },
    ...rest,
  };
}

export function queueEntry(id: string, o: Partial<QueueEntryView> = {}): QueueEntryView {
  return {
    id,
    fileName: `${id}.gcode.3mf`,
    plate: 1,
    estimatedS: 3723,
    filaments: [{ colorHex: '#d62828', material: 'PLA' }],
    hasThumbnail: true,
    user: { id: 'u2', username: 'sam.lee' },
    printer: { id: 'p1', name: 'H2C' },
    status: 'queued',
    reason: null,
    waiting: { code: 'busy', printerId: 'p1', message: 'Waiting for H2C to finish' },
    createdAt: 1,
    timelapse: true,
    approvalWarnings: [],
    can: { remove: true, approveOn: [], reject: false, retry: false, moveToFront: false },
    ...o,
  };
}
