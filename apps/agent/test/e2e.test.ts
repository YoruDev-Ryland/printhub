// End to end: a real hub (apps/server's testApp, listening on a random port) + a real HubConnection and
// AgentRuntime running the real Moonraker driver against FakeMoonraker.
//
// The hub is imported relatively from apps/server/test/helpers.ts on purpose: it is test-only code, so it
// stays out of the agent's package.json and runtime dependency graph (the release bundles src/ into one
// executable; boundary.test.ts checks src/ never imports hub code).
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import type { PrinterSnapshot } from '@printhub/shared';
import { BambuDriver, bambuConfigSchema, bambuDriverFactory, bambuSecretsSchema, defaultFactories, type DriverFactory } from '@printhub/drivers';
import { FakeBambu, FakeMoonraker } from '@printhub/drivers/testing';
import { testApp } from '../../server/test/helpers.js';
import type { Db } from '../../server/src/db/client.js';
import { HubConnection } from '../src/hub-connection.js';
import { AgentRuntime } from '../src/runtime.js';
import type { Logger } from '../src/log.js';

const AGENT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const PASSWORD = 'correct horse battery';
const API_KEY = 'moonraker-sekrit';

const logLines: string[] = [];
const log: Logger = {
  info: (m) => logLines.push(`INFO ${m}`),
  warn: (m) => logLines.push(`WARN ${m}`),
  error: (m) => logLines.push(`ERROR ${m}`),
};

interface Hub {
  app: FastifyInstance;
  db: Db;
  port: number;
  url: string;
  close(): Promise<void>;
}

/** Boots the hub the way main.ts does: printers attached before it listens. */
async function startHub(opts: { dataDir?: string; secretKey?: Buffer; port?: number } = {}): Promise<Hub> {
  const { app, db } = await testApp({
    ...(opts.dataDir ? { dataDir: opts.dataDir } : {}),
    ...(opts.secretKey ? { secretKey: opts.secretKey } : {}),
  });
  await app.drivers.startAll();
  await app.listen({ host: '127.0.0.1', port: opts.port ?? 0 });
  const port = (app.server.address() as AddressInfo).port;
  let closed = false;
  const hub: Hub = {
    app,
    db,
    port,
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      if (closed) return;
      closed = true;
      await app.close();
      db.$client.close();
    },
  };
  hubs.push(hub);
  return hub;
}

interface Agent {
  conn: HubConnection;
  runtime: AgentRuntime;
  stop(): Promise<void>;
}

/** What `printhub-agent run` does, minus the config file. */
function startAgent(url: string, key: string, extra: Record<string, DriverFactory> = {}): Agent {
  const conn = new HubConnection({ hubUrl: url, agentKey: key, version: '0.0.0-test', log });
  const runtime = new AgentRuntime(conn, { ...defaultFactories(), ...extra }, log);
  conn.start();
  let stopped = false;
  const agent: Agent = {
    conn,
    runtime,
    stop: async () => {
      if (stopped) return;
      stopped = true;
      await conn.stop();
      await runtime.stop();
    },
  };
  agents.push(agent);
  return agent;
}

const hubs: Hub[] = [];
const agents: Agent[] = [];
const fakes: FakeMoonraker[] = [];
const sockets: WebSocket[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const s of sockets.splice(0)) s.terminate();
  for (const a of agents.splice(0)) await a.stop();
  for (const h of hubs.splice(0)) await h.close();
  for (const f of fakes.splice(0)) await f.stop();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  // secrets and keys never reach the agent's log
  expect(logLines.join('\n')).not.toMatch(/sekrit|pha_/);
  logLines.length = 0;
});

const cookieOf = (res: { cookies: { name: string; value: string }[] }) =>
  `ph_session=${res.cookies.find((x) => x.name === 'ph_session')!.value}`;

/** First-run setup, an agent, and a moonraker printer on it (owned by the admin). */
async function seed(hub: Hub, fake: FakeMoonraker) {
  const { app } = hub;
  await app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'alice', password: PASSWORD } });
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } });
  const admin = cookieOf(login);
  const adminId = login.json().id as string;
  const created = await app.inject({ method: 'POST', url: '/api/admin/agents', headers: { cookie: admin }, payload: { name: 'garage-pc' } });
  expect(created.statusCode).toBe(201);
  const agentId = created.json().agent.id as string;
  const key = created.json().key as string;
  const printer = await app.inject({
    method: 'POST',
    url: '/api/printers',
    headers: { cookie: admin },
    payload: {
      name: 'Creator 5 Pro',
      driver: 'moonraker',
      config: { host: '127.0.0.1', port: fake.port, tls: false },
      secrets: { apiKey: API_KEY },
      ownerUserIds: [adminId],
      agentId,
    },
  });
  expect(printer.statusCode).toBe(201);
  const pid = printer.json().id as string;
  await app.drivers.reload(pid); // queued behind the route's reload
  return { admin, adminId, agentId, key, pid };
}

async function addViewer(hub: Hub, admin: string, pid: string): Promise<string> {
  const { app } = hub;
  const inv = await app.inject({ method: 'POST', url: '/api/invites', headers: { cookie: admin }, payload: {} });
  const res = await app.inject({ method: 'POST', url: `/api/invites/${inv.json().token}/accept`, payload: { username: 'vera', password: PASSWORD } });
  const viewer = cookieOf(res);
  const access = await app.inject({ method: 'PUT', url: `/api/printers/${pid}/access/${res.json().id}`, headers: { cookie: admin }, payload: { role: 'viewer', estop: false } });
  expect(access.statusCode).toBeLessThan(300);
  return viewer;
}

async function live(hub: Hub, cookie: string): Promise<PrinterSnapshot[]> {
  const snaps: PrinterSnapshot[] = [];
  const ws = await hub.app.injectWS('/api/live', { headers: { cookie } }, {
    onInit: (s) =>
      s.on('message', (d) => {
        const m = JSON.parse(d.toString()) as { type: string; snapshot?: PrinterSnapshot };
        if (m.type === 'snapshot' && m.snapshot) snaps.push(m.snapshot);
      }),
  });
  sockets.push(ws);
  return snaps;
}

const subscribes = (f: FakeMoonraker) => f.calls.filter((c) => c.method === 'printer.objects.subscribe').length;
const gcodes = (f: FakeMoonraker) =>
  f.calls.filter((c) => c.method === 'printer.gcode.script').map((c) => (c.params as { script: string }).script);
const hubSnapshot = (hub: Hub, pid: string) => hub.app.drivers.get(pid)!.snapshot();

async function fakeMoonraker(): Promise<FakeMoonraker> {
  const f = await FakeMoonraker.start({ apiKey: API_KEY });
  fakes.push(f);
  return f;
}

/** The real Bambu factory pointed at a FakeBambu: loopback port and the fake's CA. */
function bambuFor(fake: FakeBambu): DriverFactory {
  return Object.assign(
    (p: Parameters<DriverFactory>[0]) =>
      new BambuDriver(p.id, bambuConfigSchema.parse(p.config), bambuSecretsSchema.parse(p.secrets), p.log ?? { info: () => {}, warn: () => {} }, {
        port: fake.port,
        ca: fake.caPem,
      }),
    { configSchema: bambuDriverFactory.configSchema, secretsSchema: bambuDriverFactory.secretsSchema },
  );
}

describe('agent ↔ hub end to end', () => {
  it('a bambu printer on the agent: live snapshot at the hub, owner pause reaches the fake, serial and access code stay out of logs', async () => {
    const SERIAL = '31B00000000001';
    const CODE = 'Ab3dEf9h';
    const bambu = await FakeBambu.start({ model: 'H2C', accessCode: CODE });
    try {
      bambu.setState({ gcode_state: 'RUNNING' });
      const hub = await startHub();
      const { admin, adminId, agentId, key } = await seed(hub, await fakeMoonraker());
      startAgent(hub.url, key, { bambu: bambuFor(bambu) });
      await vi.waitFor(() => expect(logLines.some((l) => /connected to hub/.test(l))).toBe(true));
      const created = await hub.app.inject({
        method: 'POST',
        url: '/api/printers',
        headers: { cookie: admin },
        payload: {
          name: 'H2C',
          driver: 'bambu',
          config: { host: '127.0.0.1' },
          secrets: { serial: SERIAL, accessCode: CODE },
          ownerUserIds: [adminId],
          agentId,
        },
      });
      expect(created.statusCode).toBe(201);
      const pid = created.json().id as string;
      await vi.waitFor(() => expect(hubSnapshot(hub, pid).state).toBe('printing'), { timeout: 5000 });

      const res = await hub.app.inject({ method: 'POST', url: `/api/printers/${pid}/commands`, headers: { cookie: admin }, payload: { kind: 'pause' } });
      expect(res.statusCode).toBe(202);
      expect(bambu.received.some((r) => (r.payload.print as { command?: string } | undefined)?.command === 'pause')).toBe(true);
      await vi.waitFor(() => expect(hubSnapshot(hub, pid).state).toBe('paused'));

      // signing required: the agent's driver refuses and the hub answers 409
      bambu.setSigningRequired(true);
      bambu.setState({ gcode_state: 'RUNNING' });
      await vi.waitFor(() => expect(hubSnapshot(hub, pid).state).toBe('printing'));
      const refused = await hub.app.inject({ method: 'POST', url: `/api/printers/${pid}/commands`, headers: { cookie: admin }, payload: { kind: 'pause' } });
      expect(refused.statusCode).toBe(409);
      expect(refused.body).toContain('Needs Bambu Developer Mode');
      expect(logLines.join('\n')).not.toContain(SERIAL);
      expect(logLines.join('\n')).not.toContain(CODE);
    } finally {
      await bambu.stop();
    }
  });

  it('admin assigns a moonraker printer to the agent → viewer sees its live snapshot via /api/live', async () => {
    const fake = await fakeMoonraker();
    const hub = await startHub();
    const { admin, adminId, agentId, key } = await seed(hub, fake);
    const agent = startAgent(hub.url, key);
    await vi.waitFor(() => expect(logLines.some((l) => /connected to hub/.test(l))).toBe(true));

    // assign a second printer while the agent is connected: it arrives as `assign`
    const created = await hub.app.inject({
      method: 'POST',
      url: '/api/printers',
      headers: { cookie: admin },
      payload: {
        name: 'Second',
        driver: 'moonraker',
        config: { host: '127.0.0.1', port: fake.port, tls: false },
        secrets: { apiKey: API_KEY },
        ownerUserIds: [adminId],
        agentId,
      },
    });
    expect(created.statusCode).toBe(201);
    const second = created.json().id as string;
    await hub.app.drivers.reload(second);
    const viewer = await addViewer(hub, admin, second);
    const snaps = await live(hub, viewer);
    await vi.waitFor(() => expect(snaps.some((s) => s.printerId === second && s.state === 'idle')).toBe(true), { timeout: 5000 });
    const s = snaps.findLast((x) => x.printerId === second)!;
    expect(s.tools).toHaveLength(4);
    expect(JSON.stringify(snaps)).not.toContain(API_KEY);
    expect(agent.runtime.printerIds()).toHaveLength(2);
  });

  it('owner sets T3 to 200 through the hub → FakeMoonraker received SET_HEATER_TEMPERATURE HEATER=extruder3 TARGET=200', async () => {
    const fake = await fakeMoonraker();
    const hub = await startHub();
    const { admin, key, pid } = await seed(hub, fake);
    startAgent(hub.url, key);
    await vi.waitFor(() => expect(hubSnapshot(hub, pid).state).toBe('idle'), { timeout: 5000 });
    const res = await hub.app.inject({
      method: 'POST',
      url: `/api/printers/${pid}/commands`,
      headers: { cookie: admin },
      payload: { kind: 'setTemp', target: { tool: 3 }, celsius: 200 },
    });
    expect(res.statusCode).toBe(202);
    expect(gcodes(fake)).toEqual(['SET_HEATER_TEMPERATURE HEATER=extruder3 TARGET=200']);
    await vi.waitFor(() => expect(hubSnapshot(hub, pid).tools[3]?.temp.target).toBe(200));

    // a command the printer rejects comes back as 409 with the driver's message
    const bad = await hub.app.inject({
      method: 'POST',
      url: `/api/printers/${pid}/commands`,
      headers: { cookie: admin },
      payload: { kind: 'setTemp', target: { tool: 7 }, celsius: 200 },
    });
    expect(bad.statusCode).toBe(409);
  });

  it('agent stops → printer offline AGENT_OFFLINE; agent restarts → live again; FakeMoonraker sees exactly one subscriber', async () => {
    const fake = await fakeMoonraker();
    const hub = await startHub();
    const { key, pid } = await seed(hub, fake);
    const first = startAgent(hub.url, key);
    await vi.waitFor(() => expect(hubSnapshot(hub, pid).state).toBe('idle'), { timeout: 5000 });
    expect(fake.connectionCount).toBe(1);

    await first.stop();
    await vi.waitFor(() => expect(hubSnapshot(hub, pid).error?.code).toBe('AGENT_OFFLINE'));
    expect(hubSnapshot(hub, pid).state).toBe('offline');
    await vi.waitFor(() => expect(fake.connectionCount).toBe(0));

    startAgent(hub.url, key);
    await vi.waitFor(() => expect(hubSnapshot(hub, pid).state).toBe('idle'), { timeout: 5000 });
    expect(hubSnapshot(hub, pid).error).toBeNull();
    await new Promise((r) => setTimeout(r, 300));
    expect(fake.connectionCount).toBe(1);
    expect(subscribes(fake)).toBe(2); // one per agent run, never two at once
  });

  it('hub closes and restarts on the same port and data dir → agent reconnects within 31 s and status resumes', { timeout: 45_000 }, async () => {
    const fake = await fakeMoonraker();
    const dataDir = await mkdtemp(join(tmpdir(), 'printhub-agent-e2e-'));
    dirs.push(dataDir);
    const secretKey = randomBytes(32);
    let hub = await startHub({ dataDir, secretKey });
    const { key, pid } = await seed(hub, fake);
    const agent = startAgent(hub.url, key);
    await vi.waitFor(() => expect(hubSnapshot(hub, pid).state).toBe('idle'), { timeout: 5000 });
    const port = hub.port;

    // the hub goes away (1001): the agent keeps running its printer
    await hub.close();
    await vi.waitFor(() => expect(logLines.some((l) => /1001/.test(l))).toBe(true));
    const downAt = Date.now();
    expect(agent.runtime.printerIds()).toEqual([pid]);
    fake.setStatus({ heater_bed: { target: 55 } }); // changes while the hub is down

    hub = await startHub({ dataDir, secretKey, port });
    await vi.waitFor(() => expect(hubSnapshot(hub, pid).state).toBe('idle'), { timeout: 31_000, interval: 50 });
    expect(Date.now() - downAt).toBeLessThan(31_000);
    // the hub got the latest snapshot right after welcome, including what changed while it was down
    expect(hubSnapshot(hub, pid).bed?.target).toBe(55);
    // same printer, same config: the agent did not restart it
    expect(subscribes(fake)).toBe(1);
    expect(fake.connectionCount).toBe(1);
  });

  it('missing config file → exit code 78', { timeout: 20_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'printhub-agent-cfg-'));
    dirs.push(dir);
    const missing = join(dir, 'agent.json');
    const r = await runCli(['run'], { PRINTHUB_AGENT_CONFIG: missing });
    expect(r.code).toBe(78);
    expect(r.stderr.trim().split('\n')).toHaveLength(1);
    expect(r.stderr).toContain(missing);

    // an invalid one too, without echoing its contents (it may hold the key)
    await writeFile(missing, JSON.stringify({ hubUrl: 'not a url', agentKey: 'pha_sekrit' }));
    const bad = await runCli(['run'], { PRINTHUB_AGENT_CONFIG: missing });
    expect(bad.code).toBe(78);
    expect(bad.stderr).toContain(missing);
    expect(bad.stderr).not.toContain('sekrit');
    expect(bad.stderr.trim().split('\n')).toHaveLength(1);

    // --config wins over the environment
    const other = join(dir, 'other.json');
    const flag = await runCli(['run', '--config', other], { PRINTHUB_AGENT_CONFIG: missing });
    expect(flag.code).toBe(78);
    expect(flag.stderr).toContain(other);
  });

  it('--version prints the version; an unknown command prints usage and exits 64', { timeout: 20_000 }, async () => {
    const pkg = (await import('../package.json', { with: { type: 'json' } })).default as { version: string };
    const v = await runCli(['--version'], {});
    expect(v.code).toBe(0);
    expect(v.stdout.trim()).toBe(pkg.version);
    const u = await runCli(['frobnicate'], {});
    expect(u.code).toBe(64);
    expect(u.stderr).toMatch(/usage/i);
  });
});

function runCli(args: string[], env: Record<string, string>): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--conditions=development', '--import', 'tsx', 'src/main.ts', ...args], {
      cwd: AGENT_DIR,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += String(d)));
    child.stderr.on('data', (d) => (stderr += String(d)));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}
