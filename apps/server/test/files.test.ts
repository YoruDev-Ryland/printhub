import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { Writable } from 'node:stream';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import type { FileSummary } from '@printhub/shared';
import { auditLog, files, jobs, users } from '../src/db/schema.js';
import type { Db } from '../src/db/client.js';
import { fileDir, storeIo, sweepTemp } from '../src/files/store.js';
import { testApp } from './helpers.js';
import {
  buildH2cTwoPlate3mf,
  buildP2sSinglePlate3mf,
  buildUnsliced3mf,
} from './support/sliced-fixtures.js';

const PASSWORD = 'correct horse battery';
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

let app: FastifyInstance;
let db: Db;
let dataDir = '';
const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await app?.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const mkdir = () => {
  const d = mkdtempSync(join(tmpdir(), 'printhub-files-'));
  dirs.push(d);
  return d;
};

const cookieOf = (res: { cookies: { name: string; value: string }[] }) =>
  `ph_session=${res.cookies.find((x) => x.name === 'ph_session')!.value}`;

async function boot(limit?: { bytes: number; mb: number }) {
  dataDir = mkdir();
  ({ app, db } = await testApp({ dataDir, ...(limit ? { maxUploadBytes: limit.bytes, maxUploadMb: limit.mb } : {}) }));
  await app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'alice', password: PASSWORD } });
  const alice = cookieOf(
    await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } }),
  );
  const inv = await app.inject({ method: 'POST', url: '/api/invites', headers: { cookie: alice }, payload: {} });
  const bob = cookieOf(
    await app.inject({
      method: 'POST',
      url: `/api/invites/${inv.json().token}/accept`,
      payload: { username: 'bob', password: PASSWORD },
    }),
  );
  // Uploading needs print on some printer: alice owns one, bob operates it.
  const id = (n: string) => db.select({ id: users.id }).from(users).where(eq(users.username, n)).get()!.id;
  const res = await app.inject({
    method: 'POST',
    url: '/api/printers',
    headers: { cookie: alice },
    payload: { name: 'Home', driver: 'sim', config: { profile: 'p2s' }, ownerUserIds: [id('alice')] },
  });
  await app.inject({
    method: 'PUT',
    url: `/api/printers/${res.json().id}/access/${id('bob')}`,
    headers: { cookie: alice },
    payload: { role: 'operator', estop: false },
  });
  return { alice, bob, homeId: res.json().id as string };
}

function multipart(filename: string, content: Buffer) {
  const boundary = '----printhubtest';
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
    content,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { body, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

function upload(path: string, filename: string, cookie?: string) {
  const m = multipart(filename, readFileSync(path));
  return app.inject({
    method: 'POST',
    url: '/api/files',
    headers: { ...m.headers, ...(cookie ? { cookie } : {}) },
    payload: m.body,
  });
}

const tmpEntries = () => (existsSync(join(dataDir, 'files', '.tmp')) ? readdirSync(join(dataDir, 'files', '.tmp')) : []);
const fileDirs = () =>
  existsSync(join(dataDir, 'files')) ? readdirSync(join(dataDir, 'files')).filter((n) => n !== '.tmp') : [];

describe('file library', () => {
  it('uploads a P2S 3MF and lists it with its meta', async () => {
    const { alice } = await boot();
    const path = await buildP2sSinglePlate3mf(mkdir());
    const res = await upload(path, 'benchy.gcode.3mf', alice);
    expect(res.statusCode).toBe(201);
    const f = res.json();
    expect(f.name).toBe('benchy.gcode.3mf');
    expect(f.meta.kind).toBe('gcode.3mf');
    expect(f.meta.plates).toHaveLength(1);
    expect(f.sizeBytes).toBe(readFileSync(path).length);
    expect(existsSync(join(fileDir(dataDir, f.id), 'file.gcode.3mf'))).toBe(true);
    expect(tmpEntries()).toEqual([]);

    const list = await app.inject({ method: 'GET', url: '/api/files', headers: { cookie: alice } });
    expect(list.json()).toEqual([f]);
    const one = await app.inject({ method: 'GET', url: `/api/files/${f.id}`, headers: { cookie: alice } });
    expect(one.json()).toEqual(f);
    const audits = db.select().from(auditLog).where(eq(auditLog.action, 'file_uploaded')).all();
    expect(JSON.parse(audits[0]!.detailJson!)).toEqual({ fileId: f.id, sizeBytes: f.sizeBytes });
  });

  it('an unauthenticated upload is refused before the body is read', async () => {
    await boot();
    const path = await buildP2sSinglePlate3mf(mkdir());
    const res = await upload(path, 'x.gcode.3mf');
    expect(res.statusCode).toBe(401);
    // The upload handler creates .tmp as soon as it runs; it never ran.
    expect(existsSync(join(dataDir, 'files', '.tmp'))).toBe(false);
    expect(fileDirs()).toEqual([]);
  });

  it('every member sees my file with my name on it and how often it was printed, but only I or an admin can delete it', async () => {
    const { alice, bob } = await boot();
    const f = (await upload(await buildP2sSinglePlate3mf(mkdir()), 'b.gcode.3mf', bob)).json();
    expect(f).toMatchObject({ owner: { username: 'bob' }, mine: true, canDelete: true, printCount: 0, lastPrintedAt: null });
    const mine = (await upload(await buildP2sSinglePlate3mf(mkdir()), 'a.gcode.3mf', alice)).json();
    expect((await app.inject({ method: 'GET', url: `/api/files/${mine.id}/thumbnail?plate=1`, headers: { cookie: bob } })).statusCode).toBe(200);
    const list = (await app.inject({ method: 'GET', url: '/api/files', headers: { cookie: bob } })).json() as FileSummary[];
    expect(list.map((x) => [x.name, x.owner?.username, x.mine, x.canDelete])).toEqual([
      ['a.gcode.3mf', 'alice', false, false],
      ['b.gcode.3mf', 'bob', true, true],
    ]);
    const refused = await app.inject({ method: 'DELETE', url: `/api/files/${mine.id}`, headers: { cookie: bob } });
    expect(refused.statusCode).toBe(403);
    expect(existsSync(fileDir(dataDir, mine.id))).toBe(true);
    // A site admin sees it as deletable, and can.
    expect((await app.inject({ method: 'GET', url: `/api/files/${f.id}`, headers: { cookie: alice } })).json()).toMatchObject({ mine: false, canDelete: true });
    expect((await app.inject({ method: 'DELETE', url: `/api/files/${f.id}`, headers: { cookie: alice } })).statusCode).toBe(204);
  });

  it('a file over the limit gives 413 and leaves no temp file', async () => {
    const { alice } = await boot({ bytes: 1024, mb: 7 });
    const path = await buildP2sSinglePlate3mf(mkdir());
    expect(readFileSync(path).length).toBeGreaterThan(1024);
    const res = await upload(path, 'big.gcode.3mf', alice);
    expect(res.statusCode).toBe(413);
    expect(res.json().error).toBe('Files can be at most 7 MB');
    expect(tmpEntries()).toEqual([]);
    expect(fileDirs()).toEqual([]);
    expect(db.select().from(files).all()).toEqual([]);
  });

  it('an unsliced 3MF gives 400 with the exact copy and leaves nothing behind', async () => {
    const { alice } = await boot();
    const res = await upload(await buildUnsliced3mf(mkdir()), 'model.3mf', alice);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe(
      "This 3MF isn't sliced. Slice it in Bambu Studio or OrcaSlicer and export the sliced file (.gcode.3mf)",
    );
    expect(tmpEntries()).toEqual([]);
    expect(fileDirs()).toEqual([]);
  });

  it('ENOSPC during the write gives 507', async () => {
    const { alice } = await boot();
    vi.spyOn(storeIo, 'install').mockImplementation((d, id) => {
      mkdirSync(fileDir(d, id), { recursive: true });
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    });
    const res = await upload(await buildP2sSinglePlate3mf(mkdir()), 'a.gcode.3mf', alice);
    expect(res.statusCode).toBe(507);
    expect(res.json().error).toBe('The Printhub server is out of disk space');
    expect(tmpEntries()).toEqual([]);
    expect(fileDirs()).toEqual([]);
    expect(db.select().from(files).all()).toEqual([]);
  });

  it('thumbnail for plate 2 of the H2C file is a PNG', async () => {
    const { alice } = await boot();
    const f = (await upload(await buildH2cTwoPlate3mf(mkdir()), 'h2c.gcode.3mf', alice)).json();
    const res = await app.inject({ method: 'GET', url: `/api/files/${f.id}/thumbnail?plate=2`, headers: { cookie: alice } });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.headers['cache-control']).toBe('private, max-age=86400');
    expect(res.rawPayload.subarray(0, 4)).toEqual(PNG_MAGIC);
    const none = await app.inject({ method: 'GET', url: `/api/files/${f.id}/thumbnail?plate=9`, headers: { cookie: alice } });
    expect(none.statusCode).toBe(404);
  });

  it("delete removes the file's directory", async () => {
    const { alice } = await boot();
    const f = (await upload(await buildP2sSinglePlate3mf(mkdir()), 'a.gcode.3mf', alice)).json();
    const res = await app.inject({ method: 'DELETE', url: `/api/files/${f.id}`, headers: { cookie: alice } });
    expect(res.statusCode).toBe(204);
    expect(existsSync(fileDir(dataDir, f.id))).toBe(false);
    expect((await app.inject({ method: 'GET', url: `/api/files/${f.id}`, headers: { cookie: alice } })).statusCode).toBe(404);
    expect(db.select().from(auditLog).where(eq(auditLog.action, 'file_deleted')).all()).toHaveLength(1);
  });

  it('an unterminated multipart body gives 400 and leaves nothing behind', async () => {
    const { alice } = await boot();
    const m = multipart('a.gcode', Buffer.from('G1 X1\n'));
    const res = await app.inject({
      method: 'POST',
      url: '/api/files',
      headers: { ...m.headers, cookie: alice },
      payload: m.body.subarray(0, m.body.length - 12),
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('The upload was incomplete. Try again');
    expect(tmpEntries()).toEqual([]);
    expect(fileDirs()).toEqual([]);
    expect(db.select().from(files).all()).toEqual([]);
  });

  it('a mid-stream ENOSPC gives 507 and leaves no temp file', async () => {
    const { alice } = await boot();
    vi.spyOn(storeIo, 'writeStream').mockImplementation(
      () =>
        new Writable({
          write(_c, _e, cb) {
            cb(Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }));
          },
        }) as unknown as ReturnType<typeof storeIo.writeStream>,
    );
    const res = await upload(await buildP2sSinglePlate3mf(mkdir()), 'a.gcode.3mf', alice);
    expect(res.statusCode).toBe(507);
    expect(res.json().error).toBe('The Printhub server is out of disk space');
    expect(tmpEntries()).toEqual([]);
  });

  it('a full database (SQLITE_FULL) after the file is stored gives 507 and cleans up', async () => {
    const { alice } = await boot();
    const real = storeIo.install;
    vi.spyOn(storeIo, 'install').mockImplementation((...args) => {
      real(...args);
      throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
    });
    const res = await upload(await buildP2sSinglePlate3mf(mkdir()), 'a.gcode.3mf', alice);
    expect(res.statusCode).toBe(507);
    expect(res.json().error).toBe('The Printhub server is out of disk space');
    expect(tmpEntries()).toEqual([]);
    expect(fileDirs()).toEqual([]);
  });

  it('a client that disconnects mid-upload leaves nothing behind', async () => {
    const { alice } = await boot();
    const addr = await app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = new URL(addr);
    const boundary = '----abort';
    const sock = connect(Number(port), '127.0.0.1');
    await new Promise<void>((r) => sock.once('connect', () => r()));
    sock.write(
      `POST /api/files HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nCookie: ${alice}\r\nOrigin: http://127.0.0.1:${port}\r\n` +
        `Content-Type: multipart/form-data; boundary=${boundary}\r\nContent-Length: 100000\r\n\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.gcode"\r\n\r\nG1 X1\n`,
    );
    await vi.waitFor(() => expect(tmpEntries().length).toBe(1));
    sock.destroy();
    await vi.waitFor(() => expect(tmpEntries()).toEqual([]));
    expect(fileDirs()).toEqual([]);
    expect(db.select().from(files).all()).toEqual([]);
  });

  it('a name that is not G-code or 3MF gives 400 without writing to disk', async () => {
    const { alice } = await boot();
    const res = await upload(await buildP2sSinglePlate3mf(mkdir()), 'notes.txt', alice);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('Upload a sliced file: .gcode or .gcode.3mf');
    expect(existsSync(join(dataDir, 'files', '.tmp'))).toBe(false);
  });

  it('uploading needs print on at least one printer; listing and deleting my files does not', async () => {
    const { alice, bob, homeId } = await boot();
    const f = (await upload(await buildP2sSinglePlate3mf(mkdir()), 'b.gcode.3mf', bob)).json();
    const bobId = db.select({ id: users.id }).from(users).where(eq(users.username, 'bob')).get()!.id;
    // A viewer can't print, so can't upload.
    await app.inject({ method: 'PUT', url: `/api/printers/${homeId}/access/${bobId}`, headers: { cookie: alice }, payload: { role: 'viewer', estop: false } });
    const res = await upload(await buildP2sSinglePlate3mf(mkdir()), 'c.gcode.3mf', bob);
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe('You need permission to print on at least one printer to upload files');
    expect(tmpEntries()).toEqual([]);
    expect(fileDirs()).toEqual([f.id]);
    expect((await app.inject({ method: 'GET', url: '/api/files', headers: { cookie: bob } })).json()).toHaveLength(1);
    expect((await app.inject({ method: 'DELETE', url: `/api/files/${f.id}`, headers: { cookie: bob } })).statusCode).toBe(204);
  });

  it('a file with more than 64 plates or project filaments gives 400 with a plain message', async () => {
    const { alice } = await boot();
    const path = join(mkdir(), 'many.gcode');
    writeFileSync(path, ['; generated by OrcaSlicer 2.3.1', `; filament_type = ${Array(65).fill('PLA').join(';')}`, 'G28', ''].join('\n'));
    const res = await upload(path, 'many.gcode', alice);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('This file has more plates or filaments than Printhub supports (64)');
    expect(tmpEntries()).toEqual([]);
    expect(fileDirs()).toEqual([]);
    expect(db.select().from(files).all()).toEqual([]);
  });

  it('a thumbnail missing on disk is 404', async () => {
    const { alice } = await boot();
    const f = (await upload(await buildP2sSinglePlate3mf(mkdir()), 'a.gcode.3mf', alice)).json();
    for (const name of readdirSync(fileDir(dataDir, f.id))) if (name.endsWith('.png')) rmSync(join(fileDir(dataDir, f.id), name));
    const res = await app.inject({ method: 'GET', url: `/api/files/${f.id}/thumbnail?plate=1`, headers: { cookie: alice } });
    expect(res.statusCode).toBe(404);
  });

  it('startup sweep empties .tmp', () => {
    const d = mkdir();
    mkdirSync(join(d, 'files', '.tmp'), { recursive: true });
    writeFileSync(join(d, 'files', '.tmp', 'stale'), 'x');
    sweepTemp(d);
    expect(readdirSync(join(d, 'files', '.tmp'))).toEqual([]);
    expect(() => sweepTemp(mkdir())).not.toThrow();
  });
});

describe('compatibility check route', () => {
  const ids = () =>
    Object.fromEntries(
      (['alice', 'bob'] as const).map((n) => [n, db.select({ id: users.id }).from(users).where(eq(users.username, n)).get()!.id]),
    ) as { alice: string; bob: string };

  async function printer(admin: string, owner: string, profile = 'p2s') {
    const res = await app.inject({
      method: 'POST',
      url: '/api/printers',
      headers: { cookie: admin },
      payload: { name: 'P', driver: 'sim', config: { profile }, ownerUserIds: [owner] },
    });
    return res.json().id as string;
  }

  const grant = (admin: string, pid: string, uid: string, role: string) =>
    app.inject({ method: 'PUT', url: `/api/printers/${pid}/access/${uid}`, headers: { cookie: admin }, payload: { role, estop: false } });

  const check = (cookie: string, fileId: string, body: object) =>
    app.inject({ method: 'POST', url: `/api/files/${fileId}/check`, headers: { cookie }, payload: body });

  it('returns a CheckResult for my file on a printer I can print on', async () => {
    const { alice } = await boot();
    const pid = await printer(alice, ids().alice);
    const f = (await upload(await buildP2sSinglePlate3mf(mkdir()), 'a.gcode.3mf', alice)).json();
    const res = await check(alice, f.id, { printerId: pid, plate: 1 });
    expect(res.statusCode).toBe(200);
    const r = res.json();
    expect(r.mapping).toHaveLength(f.meta.projectFilamentCount);
    expect(r.canOverrideWarnings).toBe(true);
    expect(r.mappingEditable).toBe(false);
    expect(Array.isArray(r.blocks)).toBe(true);

    const noPlate = await check(alice, f.id, { printerId: pid, plate: 9 });
    expect(noPlate.statusCode).toBe(400);
  });

  it('the uploader or an admin renames a file; its ending stays, others are refused, and it is audited', async () => {
    const { alice, bob } = await boot();
    const f = (await upload(await buildP2sSinglePlate3mf(mkdir()), 'b.gcode.3mf', bob)).json();
    const rename = (cookie: string, name: unknown) => app.inject({ method: 'PATCH', url: `/api/files/${f.id}`, headers: { cookie }, payload: { name } });
    const ok = await rename(bob, '  Desk hook v2  ');
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ id: f.id, name: 'Desk hook v2.gcode.3mf', mine: true });
    // Typing an ending, even another kind's, does not change what the file is.
    expect((await rename(bob, 'hook.gcode')).json().name).toBe('hook.gcode.3mf');
    expect((await rename(bob, '../../etc/passwd')).json().name).toBe('passwd.gcode.3mf');
    expect((await rename(bob, '   ')).statusCode).toBe(400);
    expect((await rename(bob, '.gcode.3mf')).statusCode).toBe(400);
    expect((await rename(bob, 42)).statusCode).toBe(400);
    // An admin may; a third member may not.
    expect((await rename(alice, 'by admin')).json()).toMatchObject({ name: 'by admin.gcode.3mf', mine: false });
    const mine = (await upload(await buildP2sSinglePlate3mf(mkdir()), 'a.gcode.3mf', alice)).json();
    const refused = await app.inject({ method: 'PATCH', url: `/api/files/${mine.id}`, headers: { cookie: bob }, payload: { name: 'x' } });
    expect(refused.statusCode).toBe(403);
    expect(db.select().from(files).where(eq(files.id, mine.id)).get()!.name).toBe('a.gcode.3mf');
    const audited = db.select().from(auditLog).where(eq(auditLog.action, 'file_renamed')).all();
    expect(JSON.parse(audited[0]!.detailJson!)).toEqual({ fileId: f.id, from: 'b.gcode.3mf', to: 'Desk hook v2.gcode.3mf' });
    expect(audited).toHaveLength(4);
  });

  it('counts prints by what the file contains, whoever uploaded it, and adds up storage per person', async () => {
    const { alice, bob } = await boot();
    const dir = mkdir();
    const a = (await upload(await buildP2sSinglePlate3mf(dir), 'a.gcode.3mf', alice)).json();
    const b = (await upload(await buildP2sSinglePlate3mf(dir), 'same.gcode.3mf', bob)).json();
    const pid = await printer(alice, ids().alice);
    const job = (n: number, fileId: string, startedAt: number | null) =>
      db.insert(jobs).values({ id: `j${n}`, printerId: pid, fileId, fileName: 'x', plate: 1, userId: ids().alice, status: startedAt ? 'finished' : 'cancelled', createdAt: 1, startedAt, endedAt: 9 }).run();
    job(1, a.id, 1000);
    job(2, b.id, 5000);
    job(3, a.id, null);
    const list = (await app.inject({ method: 'GET', url: '/api/files', headers: { cookie: bob } })).json() as FileSummary[];
    expect(list.map((x) => [x.printCount, x.lastPrintedAt])).toEqual([[2, 5000], [2, 5000]]);
    const storage = (await app.inject({ method: 'GET', url: '/api/files/storage', headers: { cookie: bob } })).json();
    expect(storage.files).toEqual({ bytes: a.sizeBytes + b.sizeBytes, count: 2 });
    expect(storage.byUser.map((u: { username: string; count: number }) => [u.username, u.count]).sort()).toEqual([['alice', 1], ['bob', 1]]);
    expect(storage.timelapses).toEqual({ bytes: 0, count: 0 });
    expect(storage.disk === null || storage.disk.totalBytes >= storage.disk.freeBytes).toBe(true);
  });

  it('check on a printer I can only view is 404', async () => {
    const { alice, bob } = await boot();
    const pid = await printer(alice, ids().alice);
    expect((await grant(alice, pid, ids().bob, 'viewer')).statusCode).toBe(204);
    const f = (await upload(await buildP2sSinglePlate3mf(mkdir()), 'b.gcode.3mf', bob)).json();
    expect((await check(bob, f.id, { printerId: pid, plate: 1 })).statusCode).toBe(404);
    // Someone else's file can be checked on a printer I may print on.
    expect((await check(alice, f.id, { printerId: pid, plate: 1 })).statusCode).toBe(200);
    // Operators can print.
    await grant(alice, pid, ids().bob, 'operator');
    const ok = await check(bob, f.id, { printerId: pid, plate: 1 });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().canOverrideWarnings).toBe(false);
  });

  it('PATCH model needs manage', async () => {
    const { alice, bob } = await boot();
    const pid = await printer(alice, ids().alice);
    await grant(alice, pid, ids().bob, 'operator');
    const patch = (cookie: string, payload: object) =>
      app.inject({ method: 'PATCH', url: `/api/printers/${pid}`, headers: { cookie }, payload });
    expect((await patch(bob, { model: 'Bambu Lab H2C' })).statusCode).toBe(403);
    expect((await patch(alice, { model: '' })).statusCode).toBe(400);
    expect((await patch(alice, { model: 'x'.repeat(101) })).statusCode).toBe(400);
    expect((await patch(alice, { model: '  Bambu Lab H2C ' })).statusCode).toBe(200);
    const view = await app.inject({ method: 'GET', url: `/api/printers/${pid}/config`, headers: { cookie: alice } });
    expect(view.json().model).toBe('Bambu Lab H2C');
    // The owner-set model wins over the driver's: a P2S file on a "H2C" is now a mismatch.
    const f = (await upload(await buildP2sSinglePlate3mf(mkdir()), 'c.gcode.3mf', alice)).json();
    const r = (await check(alice, f.id, { printerId: pid, plate: 1 })).json();
    expect(r.blocks.map((b: { message: string }) => b.message)).toContain(
      'Sliced for Bambu Lab P2S, but this printer is a Bambu Lab H2C',
    );
    expect((await patch(alice, { model: null })).statusCode).toBe(200);
    const cleared = await app.inject({ method: 'GET', url: `/api/printers/${pid}/config`, headers: { cookie: alice } });
    expect(cleared.json().model).toBeNull();
  });
});
