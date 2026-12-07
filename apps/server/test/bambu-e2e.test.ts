import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { BambuDriver, bambuConfigSchema, bambuSecretsSchema, bambuDriverFactory, type DriverFactory } from '@printhub/drivers';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeBambu, FakeBambuFtps } from '@printhub/drivers/testing';
import { auditLog, jobs, users } from '../src/db/schema.js';
import type { Db } from '../src/db/client.js';
import { offlineSnapshot } from '@printhub/drivers';
import { testApp } from './helpers.js';
import { TestAgent } from './support/test-agent.js';
import { buildP2sSinglePlate3mf } from './support/sliced-fixtures.js';

const PASSWORD = 'correct horse battery';
const SERIAL = '31B00000000001';
const CODE = 'Ab3dEf9h';
const NEW_CODE = 'Zz9yXx8w';

let app: FastifyInstance;
let db: Db;
let fake: FakeBambu | undefined;
const agentsOpen: TestAgent[] = [];

afterEach(async () => {
  for (const a of agentsOpen.splice(0)) a.close();
  await app?.close();
  await fake?.stop();
  fake = undefined;
});

const cookieOf = (res: { cookies: { name: string; value: string }[] }) =>
  `ph_session=${res.cookies.find((x) => x.name === 'ph_session')!.value}`;

/** The real Bambu factory, pointed at the fake: loopback port and the fake's CA. */
function testBambu(): DriverFactory {
  return Object.assign(
    (p: Parameters<DriverFactory>[0]) =>
      new BambuDriver(p.id, bambuConfigSchema.parse(p.config), bambuSecretsSchema.parse(p.secrets), p.log ?? { info: () => {}, warn: () => {} }, {
        port: fake!.port,
        ca: fake!.caPem,
      }),
    { configSchema: bambuDriverFactory.configSchema, secretsSchema: bambuDriverFactory.secretsSchema },
  );
}

async function boot() {
  fake = await FakeBambu.start({ model: 'H2C', accessCode: CODE });
  ({ app, db } = await testApp({}, { driverFactories: { bambu: testBambu() } }));
  await app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'alice', password: PASSWORD } });
  const admin = cookieOf(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } }));
  const adminId = db.select().from(users).where(eq(users.username, 'alice')).get()!.id;
  return { admin, adminId };
}

async function addViewer(admin: string, pid: string) {
  const inv = await app.inject({ method: 'POST', url: '/api/invites', headers: { cookie: admin }, payload: {} });
  const res = await app.inject({ method: 'POST', url: `/api/invites/${inv.json().token}/accept`, payload: { username: 'vera', password: PASSWORD } });
  const access = await app.inject({ method: 'PUT', url: `/api/printers/${pid}/access/${res.json().id}`, headers: { cookie: admin }, payload: { role: 'viewer', estop: false } });
  expect(access.statusCode).toBeLessThan(300);
  return cookieOf(res);
}

async function mkPrinter(admin: string, adminId: string, over: Record<string, unknown> = {}) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/printers',
    headers: { cookie: admin },
    payload: {
      name: 'H2C',
      driver: 'bambu',
      config: { host: '127.0.0.1' },
      secrets: { serial: SERIAL, accessCode: CODE },
      ownerUserIds: [adminId],
      ...over,
    },
  });
  return res;
}

const jobRow = (id: string) => db.select().from(jobs).where(eq(jobs.id, id)).get()!;
const state = (pid: string) => app.drivers.get(pid)!.snapshot().state;
const command = (cookie: string, pid: string, cmd: object) =>
  app.inject({ method: 'POST', url: `/api/printers/${pid}/commands`, headers: { cookie }, payload: cmd });

describe('Bambu printers through the hub', () => {
  it('an owner creates a bambu printer on an agent: the agent gets serial+accessCode, the snapshot is live, a viewer sees no serial', async () => {
    const { admin, adminId } = await boot();
    const ag = await app.inject({ method: 'POST', url: '/api/admin/agents', headers: { cookie: admin }, payload: { name: 'garage-pc' } });
    const conn = await TestAgent.connect(app, ag.json().key as string);
    agentsOpen.push(conn);
    await conn.handshake();
    const res = await mkPrinter(admin, adminId, { agentId: ag.json().agent.id });
    expect(res.statusCode).toBe(201);
    const pid = res.json().id as string;
    const assign = await conn.next('assign', (m) => m.printer.id === pid);
    expect(assign.printer).toEqual({
      id: pid,
      driver: 'bambu',
      config: { host: '127.0.0.1' },
      secrets: { serial: SERIAL, accessCode: CODE },
    });
    conn.send({ type: 'snapshot', snapshot: { ...offlineSnapshot(pid), state: 'idle', error: null } });
    await vi.waitFor(() => expect(state(pid)).toBe('idle'));

    const viewer = await addViewer(admin, pid);
    const list = await app.inject({ method: 'GET', url: '/api/printers', headers: { cookie: viewer } });
    expect(list.statusCode).toBe(200);
    expect(list.body).toContain(pid);
    expect(list.body).not.toContain(SERIAL);
    expect(list.body).not.toContain(CODE);
    expect((await app.inject({ method: 'GET', url: `/api/printers/${pid}/secrets`, headers: { cookie: viewer } })).statusCode).toBe(403);
  });

  it('POST with an invalid access code → 400 with the access code message', async () => {
    const { admin, adminId } = await boot();
    const res = await mkPrinter(admin, adminId, { secrets: { serial: SERIAL, accessCode: 'short' } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error ?? res.body).toContain('access code: the 8 characters shown on the printer');
  });

  it('PUT /secrets with a new access code reloads the driver and reconnects; the audit row lists keys only', { timeout: 15_000 }, async () => {
    const { admin, adminId } = await boot();
    const res = await mkPrinter(admin, adminId, { secrets: { serial: SERIAL, accessCode: NEW_CODE } }); // wrong code
    expect(res.statusCode).toBe(201);
    const pid = res.json().id as string;
    await vi.waitFor(() => expect(app.drivers.get(pid)!.snapshot().error?.code).toBe('AUTH'), { timeout: 3000 });
    expect(state(pid)).toBe('offline');

    const bad = await app.inject({ method: 'PUT', url: `/api/printers/${pid}/secrets`, headers: { cookie: admin }, payload: { serial: SERIAL, accessCode: 'x' } });
    expect(bad.statusCode).toBe(400);
    const put = await app.inject({ method: 'PUT', url: `/api/printers/${pid}/secrets`, headers: { cookie: admin }, payload: { serial: SERIAL, accessCode: CODE } });
    expect(put.statusCode).toBe(204);
    fake!.setState({ gcode_state: 'IDLE' }); // the fixture's default is a failed print
    await vi.waitFor(() => expect(app.drivers.get(pid)!.snapshot()).toMatchObject({ state: 'idle', error: null }), { timeout: 8000 });

    const rows = db.select().from(auditLog).where(eq(auditLog.action, 'printer_secrets_changed')).all();
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.detailJson!)).toEqual({ keys: ['serial', 'accessCode'] });
    for (const r of db.select().from(auditLog).all()) {
      expect(r.detailJson).not.toContain(CODE);
      expect(r.detailJson).not.toContain(NEW_CODE);
      expect(r.detailJson).not.toContain(SERIAL);
    }
  });

  it("a viewer's command → 403; an owner's pause reaches the fake", async () => {
    const { admin, adminId } = await boot();
    fake!.setState({ gcode_state: 'RUNNING' });
    const pid = (await mkPrinter(admin, adminId)).json().id as string;
    await vi.waitFor(() => expect(state(pid)).toBe('printing'), { timeout: 5000 });
    const viewer = await addViewer(admin, pid);
    expect((await command(viewer, pid, { kind: 'pause' })).statusCode).toBe(403);
    expect(fake!.received.some((r) => 'print' in r.payload)).toBe(false);

    expect((await command(admin, pid, { kind: 'pause' })).statusCode).toBe(202);
    expect(fake!.received.some((r) => (r.payload.print as { command?: string } | undefined)?.command === 'pause')).toBe(true);
    await vi.waitFor(() => expect(state(pid)).toBe('paused'));
  });

  it("signing required: an owner's pause → 409 Needs Bambu Developer Mode", async () => {
    const { admin, adminId } = await boot();
    fake!.setState({ gcode_state: 'RUNNING' });
    fake!.setSigningRequired(true);
    const pid = (await mkPrinter(admin, adminId)).json().id as string;
    await vi.waitFor(() => expect(state(pid)).toBe('printing'), { timeout: 5000 });
    const res = await command(admin, pid, { kind: 'pause' });
    expect(res.statusCode).toBe(409);
    expect(res.body).toContain('Needs Bambu Developer Mode');
  });

  it('a cancel while the printer confirms the start: the job stays starting, and the print is cancelled once it runs', { timeout: 20_000 }, async () => {
    const P2S_SERIAL = '22E00000000001';
    // A printer that takes the file but says nothing yet (the 80-210 s parse on real hardware).
    fake = await FakeBambu.start({ model: 'P2S', accessCode: CODE, projectFile: 'silent' });
    const ftps = await FakeBambuFtps.start({ model: 'P2S', accessCode: CODE });
    const dir = mkdtempSync(join(tmpdir(), 'printhub-bambu-e2e-'));
    try {
      const bambu: DriverFactory = Object.assign(
        (p: Parameters<DriverFactory>[0]) =>
          new BambuDriver(p.id, bambuConfigSchema.parse(p.config), bambuSecretsSchema.parse(p.secrets), p.log ?? { info: () => {}, warn: () => {} }, {
            port: fake!.port,
            ftpsPort: ftps.port,
            ca: fake!.caPem,
          }),
        { configSchema: bambuDriverFactory.configSchema, secretsSchema: bambuDriverFactory.secretsSchema },
      );
      ({ app, db } = await testApp({ dataDir: dir }, { driverFactories: { bambu } }));
      await app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'alice', password: PASSWORD } });
      const admin = cookieOf(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } }));
      const adminId = db.select().from(users).where(eq(users.username, 'alice')).get()!.id;
      fake.setState({ gcode_state: 'IDLE' });
      const pid = (
        await mkPrinter(admin, adminId, { name: 'P2S', config: { host: '127.0.0.1', storage: 'usb' }, secrets: { serial: P2S_SERIAL, accessCode: CODE } })
      ).json().id as string;
      await vi.waitFor(() => expect(state(pid)).toBe('idle'), { timeout: 5000 });

      const path = await buildP2sSinglePlate3mf(dir);
      const boundary = '----printhubtest';
      const up = await app.inject({
        method: 'POST',
        url: '/api/files',
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, cookie: admin },
        payload: Buffer.concat([
          Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="p2s.gcode.3mf"\r\nContent-Type: application/octet-stream\r\n\r\n`),
          readFileSync(path),
          Buffer.from(`\r\n--${boundary}--\r\n`),
        ]),
      });
      expect(up.statusCode).toBe(201);
      const slot = app.drivers.get(pid)!.snapshot().slots[0]!.id;
      const res = await app.inject({
        method: 'POST',
        url: `/api/printers/${pid}/print`,
        headers: { cookie: admin },
        payload: { fileId: up.json().id, plate: 1, mapping: [slot], acceptWarnings: true, confirmBedClear: true },
      });
      expect(res.statusCode).toBe(202);
      const jobId = res.json().id as string;
      const projectFiles = () => fake!.received.filter((r) => (r.payload.print as { command?: string } | undefined)?.command === 'project_file');
      await vi.waitFor(() => expect(projectFiles()).toHaveLength(1), { timeout: 10_000 });
      // project_file is out: the job waits for the printer as `starting`.
      await vi.waitFor(() => expect(jobRow(jobId).status).toBe('starting'));

      expect((await command(admin, pid, { kind: 'cancel' })).statusCode).toBe(202);
      await new Promise((r) => setTimeout(r, 100));
      expect(jobRow(jobId)).toMatchObject({ status: 'starting', cancelRequested: true });

      // The printer confirms after all and begins.
      const body = projectFiles()[0]!.payload.print as Record<string, unknown>;
      fake.pushDelta({ command: 'project_file', subtask_id: body.subtask_id, sequence_id: body.sequence_id, result: 'SUCCESS' });
      fake.setState({ gcode_state: 'RUNNING', subtask_id: body.subtask_id });
      await vi.waitFor(() => expect(jobRow(jobId).status).toBe('cancelled'), { timeout: 5000 });
      const stops = fake.received.filter((r) => (r.payload.print as { command?: string } | undefined)?.command === 'stop');
      expect(stops.length).toBeGreaterThanOrEqual(1);
      expect(state(pid)).toBe('idle');
    } finally {
      await app.close();
      await ftps.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
