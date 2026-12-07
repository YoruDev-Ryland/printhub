// Dev runner: a stand-in Bambu printer (TLS MQTT, LAN mode) with a demo print, and its port-6000 file tunnel
// (uploads to internal storage).
//   npm -w @printhub/drivers run fake-bambu -- [--model H2C|P2S] [--port 8883] [--tunnel-port 6000] [--signing-required]
// Connect as user bblp, access code 12345678, trusting the printed CA.
import { fileURLToPath } from 'node:url';
import { FakeBambu } from '../test/support/fake-bambu.js';
import { FakeBambuTunnel } from '../test/support/fake-bambu-tunnel.js';

const args = process.argv.slice(2);
const opt = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const fail = (msg: string): never => {
  console.error(msg);
  process.exit(1);
};

const model = (opt('model') ?? 'H2C').toUpperCase();
if (model !== 'H2C' && model !== 'P2S') fail('--model must be H2C or P2S');
const portOpt = (name: string, def: string): number => {
  const arg = opt(name) ?? def;
  const n = Number(arg);
  if (!/^\d+$/.test(arg) || n < 1 || n > 65535) fail(`--${name} must be an integer from 1 to 65535`);
  return n;
};
const port = portOpt('port', '8883');
const tunnelPort = portOpt('tunnel-port', '6000');

const fake = await FakeBambu.start({
  model: model as 'H2C' | 'P2S',
  port,
  signingRequired: args.includes('--signing-required'),
  // Advertise the tunnel (fun2 bit 0): the H2C fixture comes from an older firmware that has it clear.
  fun2: model === 'H2C' ? 'F' : undefined,
});
const tunnel = await FakeBambuTunnel.start({ model: model as 'H2C' | 'P2S', port: tunnelPort });
// A demo print: the fake publishes progress deltas while gcode_state is RUNNING.
fake.setState({ gcode_state: 'RUNNING', mc_percent: 0, mc_remaining_time: 60 });

const caPath = fileURLToPath(new URL('../test/fixtures/bambu/tls/ca.pem', import.meta.url));
console.log(`fake Bambu ${model} listening: mqtts://127.0.0.1:${fake.port} (user bblp, access code 12345678)`);
console.log(`file tunnel (internal storage): tls://127.0.0.1:${tunnel.port}`);
console.log(`CA certificate: ${caPath}`);
const shutdown = (): void => {
  void Promise.all([fake.stop(), tunnel.stop()]).then(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
