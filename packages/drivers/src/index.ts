import { bambuDriverFactory } from './bambu/driver.js';
import type { DriverFactory } from './driver.js';
import { moonrakerDriverFactory } from './moonraker/driver.js';
import { simDriverFactory } from './sim/sim-driver.js';

export {
  CommandStateError,
  UnsupportedCommandError,
  PrintStartError,
  offlineSnapshot,
  type DriverCommand,
  type DriverFactory,
  type DriverLog,
  type PrintStart,
  type PrinterDriver,
} from './driver.js';
export { bambuConfigSchema, bambuSecretsSchema, type BambuConfig, type BambuSecrets } from './bambu/config.js';
export { BambuAuthError, BambuCommandRefused, BambuMqtt, BambuTlsError, type BambuMqttOptions } from './bambu/client.js';
export { BAMBU_CA_PEM } from './bambu/certs.js';
export { BambuNoUsbError, deleteFromUsb, uploadToUsb, type BambuTlsOptions } from './bambu/ftps.js';
export { TunnelUnavailableError, uploadToInternal } from './bambu/tunnel.js';
export {
  extruderCount,
  firmwareFrom,
  isSigningRequired,
  mergeReport,
  modelFrom,
  supportsInternalStorage,
  type BambuModel,
  type BambuPrint,
} from './bambu/report.js';
export { printerFileName } from './print-name.js';
export { BambuDriver, bambuDriverFactory } from './bambu/driver.js';
export { moonrakerConfigSchema, type MoonrakerConfig, type MoonrakerSecrets } from './moonraker/config.js';
export { MoonrakerDriver, moonrakerDriverFactory } from './moonraker/driver.js';
export { simConfigSchema, simDriverFactory, type SimConfig } from './sim/sim-driver.js';
export { SIM_CAMERA_SOURCE } from './sim/profiles.js';

/** The built-in driver factories, keyed by driver type. */
export function defaultFactories(): Record<string, DriverFactory> {
  return { sim: simDriverFactory, moonraker: moonrakerDriverFactory, bambu: bambuDriverFactory };
}
