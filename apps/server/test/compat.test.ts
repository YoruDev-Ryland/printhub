import { describe, expect, it } from 'vitest';
import type { PrinterSnapshot, SlicedFileMeta, SlicedFilament, SlicedPlate } from '@printhub/shared';
import { offlineSnapshot, simDriverFactory } from '@printhub/drivers';
import { checkPrint, proposeMapping, type CheckInput } from '../src/files/compat.js';

const UNKNOWN_PRINTER_MODEL =
  "Printhub doesn't know this printer's model, so it can't check the file. Set it in the printer's settings";

/** A sim snapshot, as-is. */
function simSnapshot(profile: 'h2c' | 'p2s' | 'creator5pro'): PrinterSnapshot {
  const snap = simDriverFactory({ id: `sim-${profile}`, config: { profile }, secrets: {} }).snapshot();
  return snap;
}

/** The creator5pro reduced to one toolhead. */
function oneToolKlipper(): PrinterSnapshot {
  const snap = simSnapshot('creator5pro');
  snap.tools = snap.tools.slice(0, 1);
  snap.slots = snap.slots.slice(0, 1);
  return snap;
}

const fil = (id: number, material: string | null, colorHex: string | null, tool: number | null = 0): SlicedFilament => ({
  id,
  material,
  colorHex,
  grams: 5,
  tool,
  trayInfoIdx: 'GFA00',
});

function meta(over: Partial<SlicedFileMeta> = {}, plate: Partial<SlicedPlate> = {}): SlicedFileMeta {
  return {
    kind: 'gcode.3mf',
    printerModel: 'Bambu Lab H2C',
    printerModelId: 'O1C2',
    slicer: 'BambuStudio 02.05.00.66',
    projectFilamentCount: 1,
    plates: [
      {
        index: 1,
        estimatedS: 600,
        weightG: 5,
        filaments: [fil(1, 'PLA', '#ffffff', 0)],
        nozzleDiametersMm: [0.4, 0.4],
        thumbnail: null,
        ...plate,
      },
    ],
    ...over,
  };
}

function input(over: Partial<CheckInput> & { snapshot?: PrinterSnapshot; driver?: string; model?: string | null } = {}): CheckInput {
  const { snapshot, driver, model, ...rest } = over;
  const snap = snapshot ?? simSnapshot('h2c');
  return {
    meta: meta(),
    plate: 1,
    printer: { driver: driver ?? 'bambu', model: model === undefined ? snap.info.model : model, snapshot: snap },
    isOwner: true,
    canConfirmBedClear: true,
    ...rest,
  };
}

const messages = (issues: { message: string }[]) => issues.map((i) => i.message);

describe('checkPrint', () => {
  it('an H2C file on the H2C proposes AMS slots on the right side for tool-0 filaments and on the left for tool-1', () => {
    const snap = simSnapshot('h2c');
    const r = checkPrint(
      input({
        snapshot: snap,
        meta: meta({ projectFilamentCount: 3 }, { filaments: [fil(1, 'PLA', '#ffffff', 0), fil(3, 'PLA', '#1f4fff', 1)] }),
      }),
    );
    expect(r.blocks).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(r.mapping).toEqual(['ams0-0', null, 'ams1-0']);
    const feeds = (id: string | null) => snap.slots.find((s) => s.id === id)?.feedsTool;
    expect(feeds(r.mapping[0]!)).toBe(0);
    expect(snap.tools[0]!.label).toBe('Right');
    expect(feeds(r.mapping[2]!)).toBe(1);
    expect(r.mappingEditable).toBe(true);
  });

  it('a P2S file on the H2C is blocked with "Sliced for Bambu Lab P2S, but this printer is a Bambu Lab H2C"', () => {
    const r = checkPrint(input({ meta: meta({ printerModel: 'Bambu Lab P2S', printerModelId: 'N7' }) }));
    expect(messages(r.blocks)).toEqual(['Sliced for Bambu Lab P2S, but this printer is a Bambu Lab H2C']);
  });

  it('an O1C model id is accepted on an H2C', () => {
    const r = checkPrint(input({ meta: meta({ printerModelId: 'O1C' }) }));
    expect(r.blocks).toEqual([]);
    expect(r.warnings).toEqual([]);
  });

  it('compares the model id, not the name, when the printer is a known Bambu model', () => {
    const r = checkPrint(input({ meta: meta({ printerModel: 'Bambu Lab H2C', printerModelId: 'N7' }) }));
    expect(messages(r.blocks)).toEqual(['Sliced for Bambu Lab P2S, but this printer is a Bambu Lab H2C']);
  });

  it('compares normalized names for non-Bambu printers', () => {
    const snap = simSnapshot('creator5pro');
    const ok = checkPrint(
      input({
        snapshot: snap,
        driver: 'moonraker',
        model: 'Flashforge Creator 5 Pro',
        meta: meta({ kind: 'gcode', printerModel: '  flashforge   creator 5 PRO ', printerModelId: null }, { nozzleDiametersMm: [0.4] }),
      }),
    );
    expect(ok.blocks).toEqual([]);
    const bad = checkPrint(
      input({
        snapshot: snap,
        driver: 'moonraker',
        model: 'Flashforge Creator 5 Pro',
        meta: meta({ kind: 'gcode', printerModel: 'Voron 2.4', printerModelId: null }, { nozzleDiametersMm: [0.4] }),
      }),
    );
    expect(messages(bad.blocks)).toEqual(['Sliced for Voron 2.4, but this printer is a Flashforge Creator 5 Pro']);
  });

  it('a file without a printer model gives the exact warning', () => {
    const r = checkPrint(input({ meta: meta({ printerModel: null, printerModelId: null }) }));
    expect(r.blocks).toEqual([]);
    expect(messages(r.warnings)).toEqual(["The file doesn't say which printer it was sliced for"]);
  });

  it('a .gcode on a Bambu printer is blocked with the exact copy', () => {
    const r = checkPrint(input({ meta: meta({ kind: 'gcode' }) }));
    expect(messages(r.blocks)).toEqual(['Bambu printers need a .gcode.3mf file from Bambu Studio or OrcaSlicer']);
  });

  it('a 3MF on a Moonraker printer is blocked', () => {
    const r = checkPrint(
      input({
        snapshot: simSnapshot('creator5pro'),
        driver: 'moonraker',
        meta: meta({ printerModel: 'Flashforge Creator 5 Pro', printerModelId: null }, { nozzleDiametersMm: [0.4] }),
      }),
    );
    expect(messages(r.blocks)).toEqual(['This printer needs a .gcode file']);
  });

  it('sim accepts both formats', () => {
    for (const kind of ['gcode', 'gcode.3mf'] as const) {
      const r = checkPrint(input({ driver: 'sim', meta: meta({ kind }) }));
      expect(r.blocks).toEqual([]);
    }
  });

  it('a 4-tool G-code on a 1-tool printer is blocked: "The file uses 4 toolheads; this printer has 1"', () => {
    const r = checkPrint(
      input({
        snapshot: oneToolKlipper(),
        driver: 'moonraker',
        meta: meta(
          { kind: 'gcode', printerModel: 'Flashforge Creator 5 Pro', printerModelId: null, projectFilamentCount: 4 },
          {
            filaments: [fil(1, 'PLA', '#e8e8e8', 0), fil(2, 'PLA', '#d9381e', 1), fil(3, 'PETG', '#1f6feb', 2), fil(4, 'PLA', '#202020', 3)],
            nozzleDiametersMm: [0.4, 0.4, 0.4, 0.4],
          },
        ),
      }),
    );
    expect(messages(r.blocks)).toEqual(['The file uses 4 toolheads; this printer has 1']);
  });

  it('Moonraker mapping is fixed to the tools\' slots and not editable', () => {
    const r = checkPrint(
      input({
        snapshot: simSnapshot('creator5pro'),
        driver: 'moonraker',
        mapping: ['t3', 't2', 't1'],
        meta: meta(
          { kind: 'gcode', printerModel: 'Flashforge Creator 5 Pro', printerModelId: null, projectFilamentCount: 3 },
          { filaments: [fil(1, 'PLA', '#e8e8e8', 0), fil(3, 'PETG', '#1f6feb', 2)], nozzleDiametersMm: [0.4, 0.4, 0.4, 0.4] },
        ),
      }),
    );
    expect(r.mapping).toEqual(['t0', null, 't2']);
    expect(r.mappingEditable).toBe(false);
    expect(r.blocks).toEqual([]);
    expect(r.warnings).toEqual([]);
  });

  it('Moonraker toolhead slots with unknown material give no warnings; a known different material still warns', () => {
    // Moonraker-shaped: toolhead slots `tool-<i>`, material and colour unknown.
    const snap = simSnapshot('creator5pro');
    snap.slots = snap.slots.map((s, i) => ({ ...s, id: `tool-${i}`, material: null, colorHex: null, remainingPct: null }));
    snap.tools = snap.tools.map((t, i) => ({ ...t, slotId: `tool-${i}` }));
    const gcode = meta(
      { kind: 'gcode', printerModel: 'Flashforge Creator 5 Pro', printerModelId: null, projectFilamentCount: 2 },
      { filaments: [fil(1, 'PLA', '#e8e8e8', 0), fil(2, 'PETG', '#1f6feb', 1)], nozzleDiametersMm: [0.4, 0.4, 0.4, 0.4] },
    );
    const r = checkPrint(input({ snapshot: snap, driver: 'moonraker', isOwner: false, meta: gcode }));
    expect(r.blocks).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(r.mapping).toEqual(['tool-0', 'tool-1']);

    snap.slots[1] = { ...snap.slots[1]!, material: 'PLA' };
    const known = checkPrint(input({ snapshot: snap, driver: 'moonraker', meta: gcode }));
    expect(messages(known.warnings)).toEqual(['Filament 2 is PETG, but Toolhead 2 has PLA']);
  });

  it('unknown printer model gives the exact warning; an owner may override, an operator may not', () => {
    const owner = checkPrint(input({ model: null, isOwner: true }));
    expect(owner.blocks).toEqual([]);
    expect(messages(owner.warnings)).toEqual([UNKNOWN_PRINTER_MODEL]);
    expect(owner.canOverrideWarnings).toBe(true);
    const operator = checkPrint(input({ model: null, isOwner: false }));
    expect(messages(operator.warnings)).toEqual([UNKNOWN_PRINTER_MODEL]);
    expect(operator.canOverrideWarnings).toBe(false);
  });

  it('a nozzle mismatch warns with both diameters', () => {
    const r = checkPrint(
      input({
        snapshot: simSnapshot('p2s'),
        meta: meta({ printerModel: 'Bambu Lab P2S', printerModelId: 'N7' }, { nozzleDiametersMm: [0.6] }),
      }),
    );
    expect(r.blocks).toEqual([]);
    expect(messages(r.warnings)).toEqual(['Sliced for a 0.6 mm nozzle, but Nozzle has a 0.4 mm nozzle']);
  });

  it('a PETG filament mapped to a PLA slot warns', () => {
    const r = checkPrint(
      input({
        snapshot: simSnapshot('p2s'),
        mapping: ['ams0-0'],
        meta: meta({ printerModel: 'Bambu Lab P2S', printerModelId: 'N7' }, { filaments: [fil(1, 'PETG', '#f5f5f5', 0)], nozzleDiametersMm: [0.4] }),
      }),
    );
    expect(r.blocks).toEqual([]);
    expect(r.mapping).toEqual(['ams0-0']);
    expect(messages(r.warnings)).toEqual(['Filament 1 is PETG, but AMS 1 · slot 1 has PLA']);
  });

  it('a filament mapped to an empty slot warns', () => {
    const snap = simSnapshot('p2s');
    snap.slots[0] = { ...snap.slots[0]!, material: null, colorHex: null, remainingPct: null };
    const r = checkPrint(
      input({
        snapshot: snap,
        mapping: ['ams0-0'],
        meta: meta({ printerModel: 'Bambu Lab P2S', printerModelId: 'N7' }, { nozzleDiametersMm: [0.4] }),
      }),
    );
    expect(r.blocks).toEqual([]);
    expect(messages(r.warnings)).toEqual(['Filament 1 is mapped to AMS 1 · slot 1, which is empty']);
  });

  it('mapping a filament to a slot on the other nozzle blocks', () => {
    const r = checkPrint(input({ mapping: ['ams1-0'] }));
    expect(messages(r.blocks)).toEqual(['Choose a slot for filament 1']);
  });

  it('an unmapped or unknown slot blocks with the filament number', () => {
    const meta3 = meta({ projectFilamentCount: 3 }, { filaments: [fil(2, 'PLA', '#ffffff', 0), fil(3, 'PLA', '#ffffff', 0)] });
    const r = checkPrint(input({ meta: meta3, mapping: [null, null, 'nope'] }));
    expect(messages(r.blocks)).toEqual(['Choose a slot for filament 2', 'Choose a slot for filament 3']);
  });

  it('a printing printer blocks with "The printer is printing"', () => {
    const snap = simSnapshot('h2c');
    snap.state = 'printing';
    const r = checkPrint(input({ snapshot: snap }));
    expect(messages(r.blocks)).toEqual(['The printer is printing']);
  });

  it('an offline printer blocks with "The printer is offline" and nothing else', () => {
    const r = checkPrint(input({ snapshot: offlineSnapshot('p'), model: 'Bambu Lab H2C', meta: meta({ projectFilamentCount: 2 }) }));
    expect(messages(r.blocks)).toEqual(['The printer is offline']);
    expect(r.needsBedClearConfirm).toBe(false);
    expect(r.mapping).toEqual([null, null]);
  });

  it('a printer that cannot start prints blocks with its read-only reason, else the default copy', () => {
    const snap = simSnapshot('h2c');
    snap.capabilities.commands.start = false;
    expect(messages(checkPrint(input({ snapshot: snap })).blocks)).toEqual([
      "This printer can't start prints from Printhub",
    ]);
    snap.capabilities.readOnlyReason = 'Needs Bambu Developer Mode';
    expect(messages(checkPrint(input({ snapshot: snap })).blocks)).toEqual(['Needs Bambu Developer Mode']);
  });

  it('bed not clear, operator with confirmBedClear: needsBedClearConfirm true and no block', () => {
    const snap = simSnapshot('h2c');
    snap.bedClear = false;
    const r = checkPrint(input({ snapshot: snap, isOwner: false, canConfirmBedClear: true }));
    expect(r.needsBedClearConfirm).toBe(true);
    expect(r.blocks).toEqual([]);
    const viewer = checkPrint(input({ snapshot: snap, isOwner: false, canConfirmBedClear: false }));
    expect(messages(viewer.blocks)).toEqual(['Confirm the bed is clear first']);
  });
});

describe('proposeMapping', () => {
  it('proposeMapping picks the nearest colour and uses each slot once', () => {
    const snap = simSnapshot('p2s'); // ams0: PLA #f5f5f5, PLA #d62828, PETG #f77f00, PLA #222222
    const plate = meta(
      { projectFilamentCount: 4 },
      {
        filaments: [
          fil(1, 'PLA', '#f5f5f5', 0), // exactly the white
          fil(2, 'PLA', '#dddddd', 0), // light grey: nearest is the white, but it's taken; then the black
          fil(3, 'PETG', '#ffffff', 0), // the only PETG is orange: type beats colour
          fil(4, 'ABS', '#ffffff', 0), // no ABS loaded
        ],
      },
    ).plates[0]!;
    const m = proposeMapping(plate, 4, snap);
    expect(m).toEqual(['ams0-0', 'ams0-3', 'ams0-2', null]);
  });

  it('ties go to the slot with more filament left', () => {
    const snap = simSnapshot('p2s');
    snap.slots[1] = { ...snap.slots[1]!, colorHex: '#f5f5f5', remainingPct: 20 };
    snap.slots[0] = { ...snap.slots[0]!, remainingPct: 30 };
    snap.slots[3] = { ...snap.slots[3]!, colorHex: '#f5f5f5', remainingPct: 95 };
    const plate = meta({}, { filaments: [fil(1, 'PLA', '#f5f5f5', 0)] }).plates[0]!;
    expect(proposeMapping(plate, 1, snap)).toEqual(['ams0-3']);
  });

  it('proposeMapping reuses a slot only for an identical colour and material', () => {
    const snap = simSnapshot('p2s');
    snap.slots = [snap.slots[0]!]; // one PLA #f5f5f5
    const plate = meta(
      { projectFilamentCount: 3 },
      { filaments: [fil(1, 'PLA', '#f5f5f5', 0), fil(2, 'PLA', '#f5f5f5', 0), fil(3, 'PLA', '#f0f0f0', 0)] },
    ).plates[0]!;
    expect(proposeMapping(plate, 3, snap)).toEqual(['ams0-0', 'ams0-0', null]);
  });

  it('only offers slots that feed the filament\'s tool', () => {
    const snap = simSnapshot('h2c');
    const plate = meta({}, { filaments: [fil(1, 'PETG', '#9b5de5', 0)] }).plates[0]!;
    // The exact purple PETG is on the left AMS; the right AMS has a green PETG.
    expect(proposeMapping(plate, 1, snap)).toEqual(['ams0-2']);
  });
});
