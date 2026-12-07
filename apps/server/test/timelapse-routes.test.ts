import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { TimelapseListEntry } from '@printhub/shared';
import type { Db } from '../src/db/client.js';
import { auditLog, jobs, printerGrants, printers, users } from '../src/db/schema.js';
import { timelapseDir, videoPath, posterPath, framesDir } from '../src/timelapse/store.js';
import { testApp } from './helpers.js';

const PASSWORD = 'correct horse battery';
const VIDEO = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz');
const POSTER = Buffer.from('jpegbytes');

let app: FastifyInstance;
let db: Db;
let dataDir = '';
let seq = 0;
const dirs: string[] = [];

afterEach(async () => {
  await app?.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const cookieOf = (res: { cookies: { name: string; value: string }[] }) =>
  `ph_session=${res.cookies.find((x) => x.name === 'ph_session')!.value}`;
const idOf = (username: string) => db.select({ id: users.id }).from(users).where(eq(users.username, username)).get()!.id;

/** alice (admin), bob, carol, dan. */
async function boot() {
  dataDir = mkdtempSync(join(tmpdir(), 'printhub-tl-'));
  dirs.push(dataDir);
  ({ app, db } = await testApp({ dataDir }));
  await app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'alice', password: PASSWORD } });
  const alice = cookieOf(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } }));
  const add = async (username: string) => {
    const inv = await app.inject({ method: 'POST', url: '/api/invites', headers: { cookie: alice }, payload: {} });
    return cookieOf(await app.inject({ method: 'POST', url: `/api/invites/${inv.json().token}/accept`, payload: { username, password: PASSWORD } }));
  };
  return { alice, bob: await add('bob'), carol: await add('carol'), dan: await add('dan') };
}

function printer(name: string, grants: Record<string, 'viewer' | 'operator' | 'owner'>): string {
  const id = `p-${name}`;
  db.insert(printers).values({ id, name, driver: 'sim', createdAt: 0 }).run();
  for (const [u, role] of Object.entries(grants)) db.insert(printerGrants).values({ printerId: id, userId: idOf(u), role, estop: false }).run();
  return id;
}

function job(printerId: string, over: Partial<typeof jobs.$inferInsert> = {}): string {
  const id = over.id ?? `j-${String(++seq).padStart(4, '0')}`;
  db.insert(jobs)
    .values({ id, printerId, fileName: 'cube.v2.gcode', plate: 1, status: 'finished', createdAt: 0, startedAt: 1000, endedAt: 4_601_000, ...over })
    .run();
  return id;
}

/** A job with a finished video and poster on disk. */
function readyJob(printerId: string, over: Partial<typeof jobs.$inferInsert> = {}): string {
  const id = job(printerId, { timelapse: true, timelapseStatus: 'ready', timelapseFrames: 12, timelapseBytes: VIDEO.length, ...over });
  mkdirSync(timelapseDir(dataDir, id), { recursive: true });
  writeFileSync(videoPath(dataDir, id), VIDEO);
  writeFileSync(posterPath(dataDir, id), POSTER);
  return id;
}

const get = (cookie: string, url: string, headers: Record<string, string> = {}) =>
  app.inject({ method: 'GET', url, headers: { cookie, ...headers } });
const del = (cookie: string, url: string) => app.inject({ method: 'DELETE', url, headers: { cookie } });

describe('GET /api/printers/:id/timelapses', () => {
  it('lists the printer\'s timelapses newest first, without none or null', async () => {
    const { bob, carol } = await boot();
    const p = printer('a', { bob: 'viewer', carol: 'owner' });
    const other = printer('b', { bob: 'viewer' });
    job(p, { id: 'old', endedAt: 5_000_000, startedAt: 1_000_000, userId: idOf('carol'), timelapseStatus: 'ready' });
    job(p, { id: 'new', endedAt: 9_000_000, startedAt: 2_000_000, userId: idOf('bob'), timelapseStatus: 'rendering' });
    job(p, { id: 'none', endedAt: 8_000_000, timelapseStatus: 'none' });
    job(p, { id: 'plain', endedAt: 7_000_000 });
    job(p, { id: 'recording', status: 'printing', startedAt: 10_000_000, endedAt: null, timelapseStatus: 'capturing' });
    job(other, { id: 'elsewhere', timelapseStatus: 'ready' });
    const res = await get(bob, `/api/printers/${p}/timelapses`);
    expect(res.statusCode).toBe(200);
    const entries = res.json().entries as TimelapseListEntry[];
    expect(entries.map((e) => e.jobId)).toEqual(['recording', 'new', 'old']);
    expect(entries[1]).toMatchObject({
      fileName: 'cube.v2.gcode',
      endedAt: 9_000_000,
      durationS: 7000,
      user: { id: idOf('bob'), username: 'bob' },
      timelapse: { status: 'rendering', canDelete: true },
    });
    expect(entries[2]!.timelapse.canDelete).toBe(false);
    const asOwner = (await get(carol, `/api/printers/${p}/timelapses`)).json().entries as TimelapseListEntry[];
    expect(asOwner.every((e) => e.timelapse.canDelete)).toBe(true);
  });

  it('is a 404 without a grant', async () => {
    const { dan } = await boot();
    const p = printer('a', { bob: 'viewer' });
    job(p, { timelapseStatus: 'ready' });
    expect((await get(dan, `/api/printers/${p}/timelapses`)).statusCode).toBe(404);
  });
});

describe('GET /api/jobs/:id/timelapse.mp4', () => {
  it('sends the video with its headers', async () => {
    const { bob } = await boot();
    const id = readyJob(printer('a', { bob: 'viewer' }));
    const res = await get(bob, `/api/jobs/${id}/timelapse.mp4`);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('video/mp4');
    expect(res.headers['cache-control']).toBe('private, max-age=86400');
    expect(res.headers['content-disposition']).toBeUndefined();
    expect(res.rawPayload.equals(VIDEO)).toBe(true);
  });

  it('video supports range requests', async () => {
    const { bob } = await boot();
    const id = readyJob(printer('a', { bob: 'viewer' }));
    const res = await get(bob, `/api/jobs/${id}/timelapse.mp4`, { range: 'bytes=0-9' });
    expect(res.statusCode).toBe(206);
    expect(res.rawPayload.length).toBe(10);
    expect(res.rawPayload.equals(VIDEO.subarray(0, 10))).toBe(true);
    expect(res.headers['content-range']).toBe(`bytes 0-9/${VIDEO.length}`);
    expect(res.headers['accept-ranges']).toBe('bytes');
  });

  it('?download=1 names the file after the print', async () => {
    const { bob } = await boot();
    const id = readyJob(printer('a', { bob: 'viewer' }), { fileName: 'my "cube"\r\n.gcode' });
    const res = await get(bob, `/api/jobs/${id}/timelapse.mp4?download=1`);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-disposition']).toBe(
      `attachment; filename="my _cube___-timelapse.mp4"; filename*=UTF-8''my%20%22cube%22__-timelapse.mp4`,
    );
    const plain = readyJob(printer('b', { bob: 'viewer' }), { fileName: 'Benchy.3mf' });
    expect((await get(bob, `/api/jobs/${plain}/timelapse.mp4?download=1`)).headers['content-disposition']).toBe(
      `attachment; filename="Benchy-timelapse.mp4"; filename*=UTF-8''Benchy-timelapse.mp4`,
    );
  });

  it('adds a UTF-8 name for non-ASCII prints and falls back to a plain one', async () => {
    const { bob } = await boot();
    const p = printer('a', { bob: 'viewer' });
    const a = readyJob(p, { fileName: 'Würfel (1).gcode' });
    expect((await get(bob, `/api/jobs/${a}/timelapse.mp4?download=1`)).headers['content-disposition']).toBe(
      `attachment; filename="W_rfel _1_-timelapse.mp4"; filename*=UTF-8''W%C3%BCrfel%20%281%29-timelapse.mp4`,
    );
    const b = readyJob(p, { fileName: '日本.gcode' });
    expect((await get(bob, `/api/jobs/${b}/timelapse.mp4?download=1`)).headers['content-disposition']).toBe(
      `attachment; filename="timelapse-timelapse.mp4"; filename*=UTF-8''%E6%97%A5%E6%9C%AC-timelapse.mp4`,
    );
  });

  it('is 409 until the video is ready, 404 for unknown or unviewable jobs', async () => {
    const { bob, dan } = await boot();
    const p = printer('a', { bob: 'viewer' });
    const rendering = job(p, { timelapseStatus: 'rendering' });
    const none = job(p);
    const res = await get(bob, `/api/jobs/${rendering}/timelapse.mp4`);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: "The timelapse isn't ready yet" });
    expect((await get(bob, `/api/jobs/${none}/timelapse.mp4`)).statusCode).toBe(404);
    expect((await get(bob, '/api/jobs/nope/timelapse.mp4')).statusCode).toBe(404);
    const ready = readyJob(p);
    const hidden = await get(dan, `/api/jobs/${ready}/timelapse.mp4`);
    expect(hidden.statusCode).toBe(404);
    expect(hidden.json()).toEqual({ error: 'Timelapse not found' });
  });

  it('is 404 when the file is missing from disk', async () => {
    const { bob } = await boot();
    const id = job(printer('a', { bob: 'viewer' }), { timelapseStatus: 'ready' });
    expect((await get(bob, `/api/jobs/${id}/timelapse.mp4`)).statusCode).toBe(404);
  });
});

describe('GET /api/jobs/:id/timelapse/poster.jpg', () => {
  it('sends the poster to viewers only', async () => {
    const { bob, dan } = await boot();
    const id = readyJob(printer('a', { bob: 'viewer' }));
    const res = await get(bob, `/api/jobs/${id}/timelapse/poster.jpg`);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/jpeg');
    expect(res.headers['cache-control']).toBe('private, max-age=86400');
    expect(res.rawPayload.equals(POSTER)).toBe(true);
    expect((await get(dan, `/api/jobs/${id}/timelapse/poster.jpg`)).statusCode).toBe(404);
  });

  it('is 404 when there is no poster', async () => {
    const { bob } = await boot();
    const id = job(printer('a', { bob: 'viewer' }), { timelapseStatus: 'failed' });
    expect((await get(bob, `/api/jobs/${id}/timelapse/poster.jpg`)).statusCode).toBe(404);
  });
});

describe('DELETE /api/jobs/:id/timelapse', () => {
  const row = (id: string) => db.select().from(jobs).where(eq(jobs.id, id)).get()!;

  it('lets the printer owner delete it, clearing files and row', async () => {
    const { carol } = await boot();
    const p = printer('a', { bob: 'operator', carol: 'owner' });
    const id = readyJob(p, { userId: idOf('bob') });
    expect((await del(carol, `/api/jobs/${id}/timelapse`)).statusCode).toBe(204);
    expect(existsSync(timelapseDir(dataDir, id))).toBe(false);
    expect(row(id)).toMatchObject({ timelapseStatus: null, timelapseFrames: 0, timelapseBytes: null });
    const entry = db.select().from(auditLog).where(eq(auditLog.action, 'timelapse_deleted')).get()!;
    expect(entry).toMatchObject({ userId: idOf('carol'), printerId: p });
    expect(JSON.parse(entry.detailJson!)).toEqual({ jobId: id });
  });

  it('lets the print\'s starter delete it', async () => {
    const { bob } = await boot();
    const id = readyJob(printer('a', { bob: 'operator' }), { userId: idOf('bob') });
    expect((await del(bob, `/api/jobs/${id}/timelapse`)).statusCode).toBe(204);
    expect(row(id).timelapseStatus).toBeNull();
  });

  it('refuses another operator', async () => {
    const { carol } = await boot();
    const id = readyJob(printer('a', { bob: 'operator', carol: 'operator' }), { userId: idOf('bob') });
    expect((await del(carol, `/api/jobs/${id}/timelapse`)).statusCode).toBe(403);
    expect(existsSync(videoPath(dataDir, id))).toBe(true);
    expect(row(id).timelapseStatus).toBe('ready');
  });

  it('is 404 for someone who cannot view it', async () => {
    const { dan } = await boot();
    const id = readyJob(printer('a', { bob: 'operator' }), { userId: idOf('bob') });
    expect((await del(dan, `/api/jobs/${id}/timelapse`)).statusCode).toBe(404);
  });

  it('is refused while capturing or rendering', async () => {
    const { alice } = await boot();
    const p = printer('a', { alice: 'owner' });
    for (const status of ['capturing', 'rendering'] as const) {
      const id = job(p, { timelapseStatus: status, status: 'finished' });
      mkdirSync(framesDir(dataDir, id), { recursive: true });
      const res = await del(alice, `/api/jobs/${id}/timelapse`);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: "The timelapse isn't ready yet" });
      expect(existsSync(framesDir(dataDir, id))).toBe(true);
    }
  });

  it('clears a failed timelapse and its leftover frames', async () => {
    const { alice } = await boot();
    const id = job(printer('a', { alice: 'owner' }), { timelapseStatus: 'failed', timelapseFrames: 4 });
    mkdirSync(framesDir(dataDir, id), { recursive: true });
    expect((await del(alice, `/api/jobs/${id}/timelapse`)).statusCode).toBe(204);
    expect(existsSync(timelapseDir(dataDir, id))).toBe(false);
  });
});

describe('deleting a printer', () => {
  it('deleting a printer removes its timelapse files', async () => {
    const { alice } = await boot();
    const p = printer('a', {});
    const keep = readyJob(printer('b', {}));
    const ready = readyJob(p);
    const failed = job(p, { timelapseStatus: 'failed' });
    mkdirSync(framesDir(dataDir, failed), { recursive: true });
    writeFileSync(join(framesDir(dataDir, failed), '000001.jpg'), 'x');
    const res = await app.inject({ method: 'DELETE', url: `/api/printers/${p}`, headers: { cookie: alice } });
    expect(res.statusCode).toBe(204);
    expect(existsSync(timelapseDir(dataDir, ready))).toBe(false);
    expect(existsSync(timelapseDir(dataDir, failed))).toBe(false);
    expect(existsSync(timelapseDir(dataDir, keep))).toBe(true);
  });
});

describe('history', () => {
  it('entries carry the job\'s timelapse', async () => {
    const { bob } = await boot();
    const p = printer('a', { bob: 'viewer' });
    const id = readyJob(p, { userId: idOf('bob') });
    const res = await get(bob, '/api/history');
    const entry = res.json().entries.find((e: { id: string }) => e.id === id);
    expect(entry.timelapse).toEqual({ status: 'ready', frames: 12, bytes: VIDEO.length, canDelete: true });
  });
});

