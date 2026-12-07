// Dev runner: a stand-in Moonraker (4-toolhead Kalico) running a demo print.
//   npm -w @printhub/drivers run fake-moonraker -- [--port 7125] [--api-key KEY]
import { FakeMoonraker } from '../test/support/fake-moonraker.js';

const args = process.argv.slice(2);
const opt = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const port = Number(opt('port') ?? 7125);
const apiKey = opt('api-key') ?? null;

const fake = await FakeMoonraker.start({
  port,
  apiKey,
  webcams: [
    {
      name: 'chamber',
      uid: '55d3801e-fdc1-438d-8728-2fff8b83b909',
      service: 'mjpegstreamer',
      enabled: true,
      stream_url: `http://127.0.0.1:${port}/webcam/?action=stream`,
      snapshot_url: `http://127.0.0.1:${port}/webcam/?action=snapshot`,
    },
  ],
});

const FILE = 'demo_benchy_4color.gcode';
const TOTAL_SECONDS = 3600;
const TOTAL_LAYERS = 240;
const TEMPS = { extruder: 215, extruder1: 220, extruder2: 210, extruder3: 230, bed: 60, chamber: 40 };
fake.setFileMetadata(FILE, {
  size: 4_200_000,
  slicer: 'OrcaSlicer',
  estimated_time: TOTAL_SECONDS,
  layer_height: 0.2,
  object_height: 48,
  first_layer_bed_temp: TEMPS.bed,
  filament_type: 'PLA;PETG;PLA;ABS',
  filament_weight_total: 31.4,
  thumbnails: [],
});

const jitter = (v: number): number => Math.round((v + (Math.random() - 0.5) * 0.8) * 10) / 10;
const tools = ['extruder', 'extruder1', 'extruder2', 'extruder3'] as const;
let elapsed = 0;
let active = 0;

fake.setStatus({
  print_stats: { state: 'printing', filename: FILE, info: { total_layer: TOTAL_LAYERS, current_layer: 1 } },
  virtual_sdcard: { file_path: FILE, is_active: true, file_size: 4_200_000 },
  toolhead: { homed_axes: 'xyz', extruder: 'extruder' },
  heater_bed: { target: TEMPS.bed },
  'temperature_sensor chamber': { temperature: TEMPS.chamber },
  fan: { speed: 0.6 },
  extruder: { target: TEMPS.extruder },
  extruder1: { target: TEMPS.extruder1 },
  extruder2: { target: TEMPS.extruder2 },
  extruder3: { target: TEMPS.extruder3 },
});

const timer = setInterval(() => {
  elapsed = Math.min(TOTAL_SECONDS, elapsed + 1);
  if (elapsed >= TOTAL_SECONDS) {
    fake.setStatus({ print_stats: { state: 'complete' }, virtual_sdcard: { is_active: false, progress: 1 }, display_status: { progress: 1 } });
    clearInterval(timer);
    return;
  }
  if (elapsed % 30 === 0) active = (active + 1 + Math.floor(Math.random() * 3)) % tools.length;
  const progress = elapsed / TOTAL_SECONDS;
  const patch: Record<string, Record<string, unknown>> = {
    print_stats: {
      print_duration: elapsed,
      total_duration: elapsed + 20,
      filament_used: Math.round(progress * 9200),
      info: { total_layer: TOTAL_LAYERS, current_layer: 1 + Math.floor(progress * (TOTAL_LAYERS - 1)) },
    },
    virtual_sdcard: { progress, file_position: Math.round(progress * 4_200_000) },
    display_status: { progress },
    toolhead: { extruder: tools[active] },
    heater_bed: { temperature: jitter(TEMPS.bed) },
    'temperature_sensor chamber': { temperature: jitter(TEMPS.chamber) },
  };
  tools.forEach((t, i) => {
    const target = TEMPS[t];
    patch[t] = { temperature: jitter(i === active ? target : target - 25), target: i === active ? target : target - 25 };
  });
  fake.setStatus(patch);
}, 1000);

console.log(`fake Moonraker listening: ws://127.0.0.1:${fake.port}/websocket (http://127.0.0.1:${fake.port})`);
if (apiKey) console.log('API key required (X-Api-Key).');
const shutdown = (): void => {
  clearInterval(timer);
  void fake.stop().then(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
