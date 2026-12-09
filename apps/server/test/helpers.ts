import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { DriverFactory } from '@printhub/drivers';
import { buildApp } from '../src/app.js';
import type { FetchFn } from '../src/notifications/senders.js';
import type { Config } from '../src/config.js';
import type { LoginThrottle } from '../src/auth/throttle.js';
import { openDb, type Db } from '../src/db/client.js';

export function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    dataDir: ':memory:',
    secretKey: randomBytes(32),
    host: '127.0.0.1',
    port: 0,
    simulators: false,
    secureCookies: false,
    trustedProxies: [],
    publicUrl: null,
    go2rtcUrl: null,
    maxUploadBytes: 1024 * 1024 * 1024,
    maxUploadMb: 1024,
    ffmpeg: 'ffmpeg',
    agentUpdatesUrl: null,
    agentReleaseKey: null,
    cameraKeepFresh: false,
    ...overrides,
  };
}

export async function testApp(
  overrides: Partial<Config> = {},
  deps: {
    driverFactories?: Record<string, DriverFactory>;
    startLimitMs?: number;
    fetchFn?: FetchFn;
    loginThrottle?: LoginThrottle;
  } = {},
): Promise<{ app: FastifyInstance; db: Db }> {
  const config = testConfig(overrides);
  const db = openDb(config.dataDir);
  const app = await buildApp({ config, db, ...deps });
  return { app, db };
}
