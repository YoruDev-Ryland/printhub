import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp, serializeRequest } from '../src/app.js';
import { ConfigError } from '../src/config.js';
import { openDb } from '../src/db/client.js';
import { printers, users } from '../src/db/schema.js';
import { testApp, testConfig } from './helpers.js';

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'printhub-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('health', () => {
  it('GET /api/health returns ok', async () => {
    const { app } = await testApp();
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    await app.close();
  });
});

describe('openDb', () => {
  it('creates every table', () => {
    const db = openDb(tmp());
    const rows = db.$client
      .prepare("select name from sqlite_master where type='table'")
      .all() as { name: string }[];
    const names = rows.map((r) => r.name);
    for (const t of ['users', 'sessions', 'invites', 'printers', 'printer_grants', 'audit_log', 'meta']) {
      expect(names).toContain(t);
    }
    db.$client.close();
  });
});

describe('secret key check', () => {
  it('throws ConfigError when the key changes for the same data dir', async () => {
    const dataDir = tmp();
    const first = testConfig({ dataDir });
    const db1 = openDb(dataDir);
    const app1 = await buildApp({ config: first, db: db1 });
    await app1.close();
    db1.$client.close();

    const db2 = openDb(dataDir);
    const second = testConfig({ dataDir, secretKey: randomBytes(32) });
    const err = await buildApp({ config: second, db: db2 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as Error).message).toContain('PRINTHUB_SECRET_KEY does not match');
    db2.$client.close();
  });

  it('refuses a wrong key before seeding any simulators', async () => {
    const dataDir = tmp();
    const first = testConfig({ dataDir });
    const db1 = openDb(dataDir);
    const app1 = await buildApp({ config: first, db: db1 });
    db1.insert(users).values({ id: 'a', username: 'a', passwordHash: 'x', isAdmin: true, createdAt: Date.now() }).run();
    await app1.close();
    db1.$client.close();

    const db2 = openDb(dataDir);
    const wrong = testConfig({ dataDir, secretKey: randomBytes(32), simulators: true });
    await expect(buildApp({ config: wrong, db: db2 })).rejects.toThrow('PRINTHUB_SECRET_KEY does not match');
    expect(db2.select().from(printers).all()).toHaveLength(0);
    db2.$client.close();
  });

  it('accepts the same key on a later boot', async () => {
    const dataDir = tmp();
    const config = testConfig({ dataDir });
    for (let i = 0; i < 2; i++) {
      const db = openDb(dataDir);
      const app = await buildApp({ config, db });
      await app.close();
      db.$client.close();
    }
  });
});

describe('request log', () => {
  it('logs agent file downloads without their transfer id', () => {
    const req = { method: 'GET', url: '/api/agent/files/AbC_-123?x=1', host: 'hub:8080', ip: '10.0.0.2', socket: { remotePort: 5555 } };
    expect(serializeRequest(req)).toEqual({ method: 'GET', url: '/api/agent/files/<transfer>', host: 'hub:8080', remoteAddress: '10.0.0.2', remotePort: 5555 });
    expect(serializeRequest({ ...req, url: '/api/printers/p1' }).url).toBe('/api/printers/p1');
  });
});
