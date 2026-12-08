// Agent updates on the hub: the signed release lookup, the admin routes, and automatic updates.
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { desc } from 'drizzle-orm';
import { simDriverFactory } from '@printhub/drivers';
import { AGENT_FEATURE_UPDATE, type AgentSummary, type PrinterSnapshot } from '@printhub/shared';
import { auditLog } from '../src/db/schema.js';
import type { Db } from '../src/db/client.js';
import { testApp } from './helpers.js';
import { TestAgent } from './support/test-agent.js';

const PASSWORD = 'correct horse battery';
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const PUBLIC = publicKey.export({ type: 'spki', format: 'der' }).subarray(12).toString('base64');
const other = generateKeyPairSync('ed25519').privateKey;

let app: FastifyInstance;
let db: Db;
const dirs: string[] = [];
const agentsOpen: TestAgent[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  for (const a of agentsOpen.splice(0)) a.close();
  await app?.close();
  db?.$client.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function manifest(version: string, platforms = ['linux-x64', 'win32-x64']): string {
  return `${JSON.stringify({
    product: 'printhub-agent',
    version,
    publishedAt: '2026-12-08T12:00:00.000Z',
    assets: platforms.map((p) => ({
      platform: p,
      name: `printhub-agent-${p}.zip`,
      url: `https://releases.test/printhub-agent-${p}.zip`,
      size: 1000,
      sha256: 'a'.repeat(64),
    })),
  })}\n`;
}

/** Serves agent-manifest.json and its signature at https://releases.test/. */
function serveRelease(text: string, key = privateKey): void {
  const sig = sign(null, Buffer.from(text), key).toString('base64');
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === 'https://releases.test/agent-manifest.json') return new Response(text);
    if (url === 'https://releases.test/agent-manifest.json.sig') return new Response(`${sig}\n`);
    return new Response('', { status: 404 });
  });
}

const cookieOf = (res: { cookies: { name: string; value: string }[] }) => `ph_session=${res.cookies.find((x) => x.name === 'ph_session')!.value}`;

async function until<T>(fn: () => T | undefined | null | false, ms = 3000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - start > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function boot() {
  const dir = mkdtempSync(join(tmpdir(), 'printhub-updates-'));
  dirs.push(dir);
  ({ app, db } = await testApp({ dataDir: dir, agentUpdatesUrl: 'https://releases.test/', agentReleaseKey: PUBLIC }));
  await app.drivers.startAll();
  await app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'alice', password: PASSWORD } });
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } });
  const cookie = cookieOf(login);
  const aliceId = login.json().id as string;
  const res = await app.inject({ method: 'POST', url: '/api/admin/agents', headers: { cookie }, payload: { name: 'garage-pc' } });
  const agent = { id: res.json().agent.id as string, key: res.json().key as string };
  const printer = await app.inject({
    method: 'POST',
    url: '/api/printers',
    headers: { cookie },
    payload: { name: 'P2S', driver: 'sim', config: { profile: 'p2s' }, ownerUserIds: [aliceId], agentId: agent.id },
  });
  const pid = printer.json().id as string;
  await app.drivers.reload(pid);
  return { cookie, agent, pid };
}

async function connect(key: string, hello: { version?: string; features?: string[]; lastUpdate?: { version: string; ok: boolean; error?: string } } = {}) {
  const a = await TestAgent.connect(app, key);
  agentsOpen.push(a);
  a.hello({ version: '0.3.0', platform: 'linux-x64', features: [AGENT_FEATURE_UPDATE], ...hello });
  await a.next('welcome');
  return a;
}

const list = async (cookie: string): Promise<AgentSummary> =>
  ((await app.inject({ method: 'GET', url: '/api/admin/agents', headers: { cookie } })).json() as AgentSummary[])[0]!;

const auditActions = () => db.select().from(auditLog).orderBy(desc(auditLog.at)).all().map((r) => r.action);

describe('agent updates', () => {
  it('offers a newer signed release to agents that can update themselves', async () => {
    const { cookie, agent } = await boot();
    serveRelease(manifest('0.3.1'));
    await app.agentUpdates.refresh();
    expect(app.agentUpdates.latestVersion()).toBe('0.3.1');
    await connect(agent.key);
    expect(await list(cookie)).toMatchObject({ canUpdate: true, autoUpdate: true, updateTo: '0.3.1', update: null });
  });

  it('ignores a release signed by an unknown key, and one that is not newer', async () => {
    const { cookie, agent } = await boot();
    serveRelease(manifest('0.3.1'), other);
    await app.agentUpdates.refresh();
    expect(app.agentUpdates.latestVersion()).toBeNull();
    serveRelease(manifest('0.3.0'));
    await app.agentUpdates.refresh();
    await connect(agent.key);
    expect((await list(cookie)).updateTo).toBeNull();
  });

  it('offers nothing to an agent whose platform the release has no build for, or that cannot update itself', async () => {
    const { cookie, agent } = await boot();
    serveRelease(manifest('0.3.1', ['win32-x64']));
    await app.agentUpdates.refresh();
    const a = await connect(agent.key);
    expect((await list(cookie)).updateTo).toBeNull();
    a.close();
    serveRelease(manifest('0.3.1'));
    await app.agentUpdates.refresh();
    await connect(agent.key, { features: [] });
    expect(await list(cookie)).toMatchObject({ canUpdate: false, updateTo: null });
    const res = await app.inject({ method: 'POST', url: `/api/admin/agents/${agent.id}/update`, headers: { cookie } });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/cannot update itself/);
  });

  it('Update now sends the signed release; the agent comes back on the new version and says so', async () => {
    const { cookie, agent } = await boot();
    const text = manifest('0.3.1');
    serveRelease(text);
    await app.agentUpdates.refresh();
    const a = await connect(agent.key);
    const res = await app.inject({ method: 'POST', url: `/api/admin/agents/${agent.id}/update`, headers: { cookie } });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ version: '0.3.1' });
    const msg = await a.next('update');
    expect(msg.release.manifest).toBe(text);
    expect((await list(cookie)).update).toMatchObject({ state: 'updating', version: '0.3.1' });
    // a second click while it runs
    expect((await app.inject({ method: 'POST', url: `/api/admin/agents/${agent.id}/update`, headers: { cookie } })).statusCode).toBe(409);
    a.send({ type: 'result', reqId: msg.reqId, ok: true });
    a.close();
    await connect(agent.key, { version: '0.3.1', lastUpdate: { version: '0.3.1', ok: true } });
    expect(await list(cookie)).toMatchObject({ version: '0.3.1', updateTo: null, update: { state: 'updated', version: '0.3.1' } });
    expect(auditActions()).toEqual(expect.arrayContaining(['agent_update_requested', 'agent_updated']));
  });

  it("shows the agent's reason when it refuses, and a failed update it reports after a rollback", async () => {
    const { cookie, agent } = await boot();
    serveRelease(manifest('0.3.1'));
    await app.agentUpdates.refresh();
    const a = await connect(agent.key);
    await app.inject({ method: 'POST', url: `/api/admin/agents/${agent.id}/update`, headers: { cookie } });
    const msg = await a.next('update');
    a.send({ type: 'result', reqId: msg.reqId, ok: false, error: { kind: 'state', message: 'A print is being sent to a printer; try again once it has started' } });
    await until(() => app.agentUpdates.view(agent.id)?.state === 'failed');
    expect((await list(cookie)).update).toMatchObject({ state: 'failed', error: 'A print is being sent to a printer; try again once it has started' });
    a.close();
    await connect(agent.key, { lastUpdate: { version: '0.3.1', ok: false, error: 'the new version did not keep running; the previous version was put back' } });
    expect((await list(cookie)).update).toMatchObject({ state: 'failed', error: expect.stringMatching(/put back/) });
    expect(auditActions()).toContain('agent_update_failed');
  });

  it('updates automatically only once none of the agent’s printers is printing, and not when switched off', async () => {
    const { cookie, agent, pid } = await boot();
    serveRelease(manifest('0.3.1'));
    await app.agentUpdates.refresh();
    const a = await connect(agent.key);
    // just connected: its printers may not have reported yet
    await app.agentUpdates.tick();
    expect(a.of('update')).toHaveLength(0);
    const later = Date.now() + 3 * 60_000;
    vi.spyOn(Date, 'now').mockImplementation(() => later);
    const printing: PrinterSnapshot = { ...simDriverFactory({ id: pid, config: { profile: 'p2s' }, secrets: {} }).snapshot(), printerId: pid, state: 'printing' };
    a.send({ type: 'snapshot', snapshot: printing });
    await until(() => app.drivers.get(pid)?.snapshot().state === 'printing');
    await app.agentUpdates.tick();
    expect(a.of('update')).toHaveLength(0);

    // switched off: nothing even when idle
    expect((await app.inject({ method: 'PATCH', url: `/api/admin/agents/${agent.id}`, headers: { cookie }, payload: { autoUpdate: false } })).statusCode).toBe(204);
    a.send({ type: 'snapshot', snapshot: { ...printing, state: 'idle' } });
    await until(() => app.drivers.get(pid)?.snapshot().state === 'idle');
    await app.agentUpdates.tick();
    expect(a.of('update')).toHaveLength(0);
    expect((await list(cookie)).autoUpdate).toBe(false);

    await app.inject({ method: 'PATCH', url: `/api/admin/agents/${agent.id}`, headers: { cookie }, payload: { autoUpdate: true } });
    const tick = app.agentUpdates.tick();
    const msg = await a.next('update');
    a.send({ type: 'result', reqId: msg.reqId, ok: false, error: { kind: 'state', message: 'nope' } });
    await tick;
    // the same version is not tried again right away
    await app.agentUpdates.tick();
    expect(a.of('update')).toHaveLength(1);
    expect(auditActions()).toContain('agent_auto_update_set');
    vi.restoreAllMocks();
  });

  it('a manual update while a printer is busy needs force', async () => {
    const { cookie, agent, pid } = await boot();
    serveRelease(manifest('0.3.1'));
    await app.agentUpdates.refresh();
    const a = await connect(agent.key);
    const err: PrinterSnapshot = { ...simDriverFactory({ id: pid, config: { profile: 'p2s' }, secrets: {} }).snapshot(), printerId: pid, state: 'error' };
    a.send({ type: 'snapshot', snapshot: err });
    await until(() => app.drivers.get(pid)?.snapshot().state === 'error');
    expect((await list(cookie)).busyPrinters).toBe(1);
    const refused = await app.inject({ method: 'POST', url: `/api/admin/agents/${agent.id}/update`, headers: { cookie }, payload: {} });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toMatch(/printing, paused or in an error/);
    const forced = await app.inject({ method: 'POST', url: `/api/admin/agents/${agent.id}/update`, headers: { cookie }, payload: { force: true } });
    expect(forced.statusCode).toBe(202);
    await a.next('update');
  });
});
