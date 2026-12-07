import { buildApp } from './app.js';
import { ConfigError, configWarnings, loadConfig } from './config.js';
import { openDb } from './db/client.js';
import { sweepTemp } from './files/store.js';
import { upgradeLegacySecrets } from './printers/registry.js';

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  for (const w of configWarnings(config)) console.warn(`Configuration warning: ${w}`);
  const db = openDb(config.dataDir);
  const upgraded = upgradeLegacySecrets(db, config.secretKey, (id) =>
    console.warn(`Printer ${id}: its stored secrets could not be read and were left unchanged`),
  );
  if (upgraded > 0) console.log(`Upgraded ${upgraded} printer secret(s) to the bound format`);
  sweepTemp(config.dataDir);
  // PRINTHUB_WEB_DIR overrides where the built web app lives (e.g. in the container image).
  const app = await buildApp({ config, db, webDir: process.env.PRINTHUB_WEB_DIR || undefined });
  const close = async (): Promise<void> => {
    await app.close();
    db.$client.close();
    process.exit(0);
  };
  process.on('SIGINT', close);
  process.on('SIGTERM', close);
  // Start (attach) every printer before accepting connections, so an agent reconnecting right after a hub
  // restart gets a welcome listing all its printers instead of an empty one (which would stop them).
  await app.drivers.startAll();
  await app.listen({ host: config.host, port: config.port });
}

main().catch((err: unknown) => {
  if (err instanceof ConfigError) {
    console.error(`Configuration error: ${err.message}`);
  } else {
    console.error(err);
  }
  process.exit(1);
});
