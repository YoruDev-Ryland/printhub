import { describe, expect, it } from 'vitest';
import { PrinterSnapshotSchema } from '@printhub/shared';
import { toSnapshot, type KlipperView } from '../src/moonraker/mapping.js';
import { moonrakerConfigSchema } from '../src/moonraker/config.js';

const heater = (temperature: number, target: number) => ({ temperature, target, power: 0 });

function view(over: Partial<KlipperView> = {}, status: KlipperView['status'] = {}): KlipperView {
  const extruders = over.extruders ?? ['extruder', 'extruder1', 'extruder2', 'extruder3'];
  const base: KlipperView['status'] = {
    print_stats: { state: 'standby', filename: '', print_duration: 0, message: '', info: { current_layer: null, total_layer: null } },
    virtual_sdcard: { progress: 0 },
    toolhead: { extruder: 'extruder' },
    gcode_move: { speed_factor: 1, gcode_position: [0, 0, 0, 0] },
    heater_bed: heater(60.2, 60),
    fan: { speed: 0.5 },
    'fan_generic exhaust': { speed: 0.25 },
    'temperature_sensor chamber': { temperature: 31 },
    'output_pin caselight': { value: 1 },
  };
  extruders.forEach((e) => (base[e] = heater(24, 0)));
  for (const [k, v] of Object.entries(status)) base[k] = { ...base[k], ...v };
  return {
    klippy: { state: 'ready', message: 'Printer is ready' },
    status: base,
    extruders,
    nozzleDiameters: extruders.map(() => 0.4),
    fileMeta: null,
    chamberObject: 'temperature_sensor chamber',
    lightObject: 'output_pin caselight',
    bedClear: true,
    finishAcknowledged: false,
    firmware: 'v2025.01-kalico',
    latencyMs: 12,
    ...over,
  };
}

describe('moonraker mapping', () => {
  it('4 extruders with toolhead.extruder = extruder2 → only T2 is active, one toolhead slot per tool', () => {
    const s = toSnapshot('p1', view({}, { toolhead: { extruder: 'extruder2' } }), []);
    expect(s.tools.map((t) => t.label)).toEqual(['T0', 'T1', 'T2', 'T3']);
    expect(s.tools.map((t) => t.active)).toEqual([false, false, true, false]);
    expect(s.tools[2]).toMatchObject({ index: 2, nozzleDiameterMm: 0.4, slotId: 'tool-2' });
    expect(s.slots[2]).toEqual({
      id: 'tool-2',
      source: { kind: 'toolhead', unit: 2 },
      material: null,
      colorHex: null,
      remainingPct: null,
      brand: null,
      feedsTool: 2,
      active: true,
    });
    expect(s.slots.filter((x) => x.active)).toHaveLength(1);
  });

  it('complete → finished with bedClear false (bedClear comes from the view)', () => {
    const s = toSnapshot('p1', view({ bedClear: false }, { print_stats: { state: 'complete', filename: 'a.gcode', print_duration: 100 }, virtual_sdcard: { progress: 1 } }), []);
    expect(s.state).toBe('finished');
    expect(s.bedClear).toBe(false);
    expect(s.job).toMatchObject({ fileName: 'a.gcode', progressPct: 100, remainingS: 0 });
  });

  it.each([
    ['standby', 'idle'],
    ['printing', 'printing'],
    ['paused', 'paused'],
    ['cancelled', 'idle'],
  ])('print_stats %s → %s', (ps, state) => {
    expect(toSnapshot('p1', view({}, { print_stats: { state: ps, filename: 'a.gcode' } }), []).state).toBe(state);
  });

  it('print_stats error → error PRINT_ERROR with Klipper message', () => {
    const s = toSnapshot('p1', view({}, { print_stats: { state: 'error', message: 'Heater extruder not heating at expected rate' } }), []);
    expect(s.state).toBe('error');
    expect(s.error).toEqual({ code: 'PRINT_ERROR', message: 'Heater extruder not heating at expected rate', action: null });
  });

  it("Klippy shutdown with 'MCU lost' → error, message 'MCU lost', no commands", () => {
    const s = toSnapshot('p1', view({ klippy: { state: 'shutdown', message: 'MCU lost' } }), []);
    expect(s.state).toBe('error');
    expect(s.error).toEqual({ code: 'KLIPPY_SHUTDOWN', message: 'MCU lost', action: 'Restart the firmware from Fluidd or Mainsail' });
    expect(Object.values(s.capabilities.commands).every((v) => v === false)).toBe(true);
    PrinterSnapshotSchema.parse(s);
  });

  it('Klippy error → KLIPPY_ERROR; startup → offline', () => {
    expect(toSnapshot('p1', view({ klippy: { state: 'error', message: 'Config error' } }), []).error?.code).toBe('KLIPPY_ERROR');
    const s = toSnapshot('p1', view({ klippy: { state: 'startup', message: null } }), []);
    expect(s.state).toBe('offline');
    expect(s.info).toEqual({ firmware: 'v2025.01-kalico', latencyMs: 12, model: null });
    PrinterSnapshotSchema.parse(s);
  });

  it('progress 0.25 with duration 600 → remainingS 1800; job fields', () => {
    const s = toSnapshot(
      'p1',
      view({}, {
        print_stats: { state: 'printing', filename: 'cube.gcode', print_duration: 600, info: { current_layer: 12, total_layer: 48 } },
        virtual_sdcard: { progress: 0.25 },
        gcode_move: { gcode_position: [10, 20, 2.4, 100] },
      }),
      [],
    );
    expect(s.job).toEqual({ fileName: 'cube.gcode', progressPct: 25, layer: 12, totalLayers: 48, zMm: 2.4, elapsedS: 600, remainingS: 1800, filamentUsedG: null });
  });

  it('progress ≤ 0.01 → remainingS from file metadata', () => {
    const s = toSnapshot('p1', view({ fileMeta: { estimatedTimeS: 5947, layerCount: null } }, { print_stats: { state: 'printing', filename: 'a.gcode', print_duration: 3 }, virtual_sdcard: { progress: 0.005 } }), []);
    expect(s.job?.remainingS).toBe(5947);
  });

  it('filament used in grams: the slicer\'s weight for its length, or a typical filament when the file gives none', () => {
    const status = { print_stats: { state: 'printing', filename: 'a.gcode', filament_used: 10_000 } };
    const exact = toSnapshot('p1', view({ fileMeta: { estimatedTimeS: null, layerCount: null, gramsPerMm: 217.37 / 69516.78 } }, status), []);
    expect(exact.job!.filamentUsedG).toBe(31.3);
    expect(toSnapshot('p1', view({}, status), []).job!.filamentUsedG).toBe(30);
    expect(toSnapshot('p1', view({}, { print_stats: { state: 'printing', filename: 'a.gcode' } }), []).job!.filamentUsedG).toBeNull();
  });

  it('a null total layer with fileMeta.layerCount 120 → 120', () => {
    const s = toSnapshot('p1', view({ fileMeta: { estimatedTimeS: null, layerCount: 120 } }, { print_stats: { state: 'printing', filename: 'a.gcode' } }), []);
    expect(s.job?.totalLayers).toBe(120);
  });

  it('a target of -1 → null', () => {
    const s = toSnapshot('p1', view({}, { heater_bed: { temperature: 22, target: -1 }, extruder1: { temperature: 22, target: -1 } }), []);
    expect(s.bed).toEqual({ current: 22, target: null });
    expect(s.tools[1]!.temp).toEqual({ current: 22, target: null });
  });

  it('fans, speed factor, light, chamber and capabilities', () => {
    const s = toSnapshot('p1', view({}, { gcode_move: { speed_factor: 1.5 } }), [{ id: 'cam', label: 'Cam' }]);
    expect(s.fans).toEqual([
      { id: 'part', label: 'Part cooling', pct: 50 },
      { id: 'exhaust', label: 'exhaust', pct: 25 },
    ]);
    expect(s.speedFactorPct).toBe(150);
    expect(s.light).toBe(true);
    expect(s.chamber).toEqual({ current: 31, target: null });
    expect(s.capabilities).toEqual({
      cameras: [{ id: 'cam', label: 'Cam' }],
      cameraHint: null,
      chamberTemp: true,
      light: true,
      speedProfiles: false,
      commands: { pauseResume: true, cancel: true, estop: true, setTemps: true, upload: true, start: true, setFan: true, setSpeed: true, setLight: true, gcode: true, excludeObject: false, jog: false },
      readOnlyReason: null,
    });
    expect(s.info).toEqual({ firmware: 'v2025.01-kalico', latencyMs: 12, model: null });
  });

  it('no fan, no light, no chamber → capabilities off, light null', () => {
    const v = view({ lightObject: null, chamberObject: null });
    delete v.status.fan;
    const s = toSnapshot('p1', v, []);
    expect(s.light).toBeNull();
    expect(s.chamber).toBeNull();
    expect(s.capabilities).toMatchObject({ light: false, chamberTemp: false, commands: { setFan: false, setLight: false } });
  });

  it('a heater_generic chamber reports its target', () => {
    const v = view({ chamberObject: 'heater_generic chamber' }, { 'heater_generic chamber': { temperature: 40, target: 45 } });
    expect(toSnapshot('p1', v, []).chamber).toEqual({ current: 40, target: 45 });
  });

  it('the output passes PrinterSnapshotSchema.parse in every state', () => {
    for (const ps of ['standby', 'printing', 'paused', 'complete', 'cancelled', 'error']) {
      const s = toSnapshot('p1', view({}, { print_stats: { state: ps, filename: 'x.gcode', print_duration: 10, message: '' } , virtual_sdcard: { progress: 0.5 } }), []);
      expect(() => PrinterSnapshotSchema.parse(s), ps).not.toThrow();
    }
  });
});

describe('moonraker config', () => {
  it('defaults port 7125, tls false; rejects a scheme or port in host', () => {
    expect(moonrakerConfigSchema.parse({ host: 'printer.lan' })).toEqual({ host: 'printer.lan', port: 7125, tls: false });
    expect(moonrakerConfigSchema.safeParse({ host: 'http://printer.lan' }).success).toBe(false);
    expect(moonrakerConfigSchema.safeParse({ host: 'printer.lan:7125' }).success).toBe(false);
    expect(moonrakerConfigSchema.safeParse({ host: '' }).success).toBe(false);
    for (const host of ['printer#x', 'printer?x', 'u@printer', 'pri nter']) {
      const r = moonrakerConfigSchema.safeParse({ host });
      expect(r.success, host).toBe(false);
      if (!r.success) expect(r.error.issues[0]!.message).toBe('host only: a hostname or IP address, no scheme, port or path');
    }
    for (const host of ['192.168.1.20', 'printer.local', 'voron']) expect(moonrakerConfigSchema.safeParse({ host }).success, host).toBe(true);
  });

  it("takes material and colour from the printer's spool records, by the tool each feeds", () => {
    const s = toSnapshot('p1', view({}, {
      'AFC_lane extruder0': { material: 'PETG', color: '#1A2B3C', map: ['T1'], weight: 1000 },
      'AFC_lane extruder3': { material: '', color: 'ff0000ff', map: 'T3' },
      'AFC_lane spare': { material: 'PLA', color: 'nope', map: null },
    }), []);
    expect(s.slots.map((x) => [x.material, x.colorHex, x.remainingPct])).toEqual([
      [null, null, null],
      ['PETG', '#1a2b3c', null],
      [null, null, null],
      [null, '#ff0000', null],
    ]);
    expect(PrinterSnapshotSchema.safeParse(s).success).toBe(true);
  });

  it('lists the parts of a running print with their place on the bed, and none when idle', () => {
    const exclude_object = {
      objects: [
        { name: 'cube_id_0_copy_0', center: [50, 50], polygon: [[40, 40], [60, 40], [60, 62.04], [40, 60]] },
        { name: 'ring_id_1_copy_0', center: [120, 80] },
      ],
      excluded_objects: ['ring_id_1_copy_0'],
      current_object: 'cube_id_0_copy_0',
    };
    const printing = toSnapshot('p1', view({}, { print_stats: { state: 'printing', filename: 'a.gcode' }, exclude_object }), []);
    expect(printing.objects).toEqual([
      { name: 'cube_id_0_copy_0', excluded: false, current: true, box: [40, 40, 60, 62] },
      { name: 'ring_id_1_copy_0', excluded: true, current: false, box: null },
    ]);
    expect(printing.capabilities.commands.excludeObject).toBe(true);
    expect(PrinterSnapshotSchema.safeParse(printing).success).toBe(true);
    expect(toSnapshot('p1', view({}, { exclude_object }), []).objects).toEqual([]);
  });

  it('reports extra temperature sensors (not the chamber, which has its own place) and the macros', () => {
    const s = toSnapshot('p1', view({ macros: ['LOAD_FILAMENT', 'PARK'] }, {
      'temperature_sensor mcu_temp': { temperature: 41.26 },
      'temperature_fan board_fan': { temperature: 38, speed: 0.4 },
      'temperature_sensor broken': { temperature: null },
      'temperature_sensor _motor_value': { temperature: 50 },
    }), []);
    expect(s.sensors).toEqual([
      { id: 'mcu_temp', label: 'mcu temp', tempC: 41.3 },
      { id: 'board_fan', label: 'board fan', tempC: 38 },
    ]);
    expect(s.macros).toEqual(['LOAD_FILAMENT', 'PARK']);
  });
  it('reports where the toolhead is while idle, and only which axes are homed while printing', () => {
    const toolhead = { position: [10.004, 20, 5.5, 0], homed_axes: 'xy', axis_minimum: [0, -5, -2, 0], axis_maximum: [300, 300, 320, 0] };
    const idle = toSnapshot('p1', view({}, { toolhead }), []);
    expect(idle.motion).toEqual({ position: [10, 20, 5.5], homed: { x: true, y: true, z: false }, min: [0, -5, -2], max: [300, 300, 320] });
    expect(idle.capabilities.commands.jog).toBe(true);
    const printing = toSnapshot('p1', view({}, { toolhead, print_stats: { state: 'printing', filename: 'a.gcode' } }), []);
    expect(printing.motion?.position).toBeNull();
    expect(printing.capabilities.commands.jog).toBe(false);
    expect(toSnapshot('p1', view(), []).motion).toBeUndefined();
  });

  it('passes on the probed bed mesh, and nothing when there is none or it is not a clean grid', () => {
    const bed_mesh = { profile_name: 'default', mesh_min: [10, 10], mesh_max: [290, 290], probed_matrix: [[0.01234567, -0.05, 0], [0.1, 0, -0.02]] };
    expect(toSnapshot('p1', view({}, { bed_mesh }), []).bedMesh).toEqual({
      profile: 'default',
      min: [10, 10],
      max: [290, 290],
      points: [[0.0123, -0.05, 0], [0.1, 0, -0.02]],
    });
    expect(toSnapshot('p1', view({}, { bed_mesh: { profile_name: '', mesh_min: [0, 0], mesh_max: [0, 0], probed_matrix: [[]] } }), []).bedMesh).toBeUndefined();
    expect(toSnapshot('p1', view({}, { bed_mesh: { ...bed_mesh, probed_matrix: [[0, 1], [0]] } }), []).bedMesh).toBeUndefined();
    expect(toSnapshot('p1', view({}, { bed_mesh: { ...bed_mesh, probed_matrix: [[0, 'x'], [0, 1]] } }), []).bedMesh).toBeUndefined();
    expect(toSnapshot('p1', view(), []).bedMesh).toBeUndefined();
  });
});
