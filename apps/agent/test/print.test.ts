import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PRINT_ERROR_FILE_DAMAGED } from '@printhub/shared';
import { PrintStartError, simDriverFactory, type PrintStart, type PrinterDriver } from '@printhub/drivers';
import { clearTransfers, runPrint, type PrintMessage } from '../src/print.js';
import { transfersDir } from '../src/paths.js';

const KEY = `pha_${'k'.repeat(43)}`;
const BODY = Buffer.from('G28\nG1 X10 Y10\nM104 S200\n'.repeat(50));
const SHA = createHash('sha256').update(BODY).digest('hex');

const dirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function dataDir(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'printhub-agent-print-'));
  dirs.push(d);
  return d;
}

interface FakeHub {
  url: string;
  requests: { url: string; authorization: string | undefined }[];
}

/** An HTTP server standing in for the hub's transfer route. */
async function fakeHub(handler: (req: IncomingMessage, res: ServerResponse) => void = serve(BODY)): Promise<FakeHub> {
  const requests: FakeHub['requests'] = [];
  const server = createServer((req, res) => {
    requests.push({ url: req.url ?? '', authorization: req.headers.authorization });
    handler(req, res);
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

function serve(body: Buffer) {
  return (_req: IncomingMessage, res: ServerResponse) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': body.length });
    res.end(body);
  };
}

function message(overrides: Partial<PrintMessage['start']['file']> = {}): PrintMessage {
  return {
    type: 'print',
    reqId: 'req-1',
    printerId: 'p1',
    transferId: 'transfer_abc-123',
    start: {
      jobId: 'job-1',
      plate: 1,
      mapping: ['ams0-0'],
      bedLeveling: true,
      file: { name: 'part.gcode', kind: 'gcode', sizeBytes: BODY.length, sha256: SHA, ...overrides },
    },
  };
}

/** A sim driver whose startPrint is the test's: records what it was given and the file's bytes at that time. */
function driver(impl: (req: PrintStart, signal: AbortSignal) => Promise<void> = async () => {}) {
  const d = simDriverFactory({ id: 'p1', config: { profile: 'p2s' }, secrets: {} });
  const seen: { req: PrintStart; bytes: Buffer }[] = [];
  d.startPrint = async (req, signal) => {
    seen.push({ req, bytes: await readFile(req.file.path) });
    return impl(req, signal);
  };
  return { driver: d as PrinterDriver, seen };
}

const leftovers = async (dir: string) => readdir(transfersDir(dir)).catch(() => []);

describe('runPrint', () => {
  it('downloads with the key in the Authorization header only, verifies, and gives the driver a PrintStart', async () => {
    const hub = await fakeHub();
    const dir = await dataDir();
    const { driver: d, seen } = driver();

    await runPrint({ hubUrl: hub.url, key: KEY, dataDir: dir, driver: d, msg: message(), signal: new AbortController().signal });

    expect(hub.requests).toEqual([{ url: '/api/agent/files/transfer_abc-123', authorization: `Bearer ${KEY}` }]);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.bytes.equals(BODY)).toBe(true);
    expect(seen[0]!.req).toEqual({
      jobId: 'job-1',
      file: { path: join(transfersDir(dir), 'transfer_abc-123'), name: 'part.gcode', kind: 'gcode', sizeBytes: BODY.length, sha256: SHA },
      plate: 1,
      mapping: ['ams0-0'],
      bedLeveling: true,
    });
  });

  it('a SHA-256 mismatch rejects and leaves no temp file', async () => {
    const hub = await fakeHub();
    const dir = await dataDir();
    const { driver: d, seen } = driver();
    const run = runPrint({ hubUrl: hub.url, key: KEY, dataDir: dir, driver: d, msg: message({ sha256: 'f'.repeat(64) }), signal: new AbortController().signal });
    await expect(run).rejects.toThrow(new PrintStartError(PRINT_ERROR_FILE_DAMAGED));
    expect(seen).toEqual([]);
    expect(await leftovers(dir)).toEqual([]);
  });

  it('a body larger than the file is cut off and rejected as damaged', async () => {
    const hub = await fakeHub(serve(Buffer.concat([BODY, Buffer.from('extra')])));
    const dir = await dataDir();
    const { driver: d, seen } = driver();
    const run = runPrint({ hubUrl: hub.url, key: KEY, dataDir: dir, driver: d, msg: message(), signal: new AbortController().signal });
    await expect(run).rejects.toThrow(new PrintStartError(PRINT_ERROR_FILE_DAMAGED));
    expect(seen).toEqual([]);
    expect(await leftovers(dir)).toEqual([]);
  });

  it('a short body is rejected as damaged', async () => {
    const hub = await fakeHub(serve(BODY.subarray(0, 10)));
    const dir = await dataDir();
    const { driver: d } = driver();
    const run = runPrint({ hubUrl: hub.url, key: KEY, dataDir: dir, driver: d, msg: message(), signal: new AbortController().signal });
    await expect(run).rejects.toThrow(new PrintStartError(PRINT_ERROR_FILE_DAMAGED));
    expect(await leftovers(dir)).toEqual([]);
  });

  it('the temp file is deleted after success and after a driver failure', async () => {
    const hub = await fakeHub();
    const dir = await dataDir();
    await runPrint({ hubUrl: hub.url, key: KEY, dataDir: dir, driver: driver().driver, msg: message(), signal: new AbortController().signal });
    expect(await leftovers(dir)).toEqual([]);

    const failing = driver(async () => {
      throw new PrintStartError('The printer is busy');
    });
    const run = runPrint({ hubUrl: hub.url, key: KEY, dataDir: dir, driver: failing.driver, msg: message(), signal: new AbortController().signal });
    await expect(run).rejects.toThrow(new PrintStartError('The printer is busy'));
    expect(failing.seen).toHaveLength(1);
    expect(await leftovers(dir)).toEqual([]);
  });

  it('a temp file that cannot be removed never hides the real error', async () => {
    const hub = await fakeHub();
    const dir = await dataDir();
    // The driver leaves a non-empty directory where the temp file was: rm without recursive fails on it.
    const { driver: d } = driver(async (req) => {
      await rm(req.file.path);
      await mkdir(join(req.file.path, 'x'), { recursive: true });
      throw new PrintStartError('The printer is busy');
    });
    const run = runPrint({ hubUrl: hub.url, key: KEY, dataDir: dir, driver: d, msg: message(), signal: new AbortController().signal });
    await expect(run).rejects.toThrow(new PrintStartError('The printer is busy'));
  });

  it('a hub error is a plain error that names neither the hub nor the key', async () => {
    const hub = await fakeHub((_req, res) => {
      res.writeHead(404).end();
    });
    const dir = await dataDir();
    const run = runPrint({ hubUrl: hub.url, key: KEY, dataDir: dir, driver: driver().driver, msg: message(), signal: new AbortController().signal });
    const err = (await run.catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(PrintStartError);
    expect(err.message).not.toMatch(/127\.0\.0\.1|pha_|transfer_abc/);
    expect(await leftovers(dir)).toEqual([]);
  });

  it('a driver without startPrint gets the "can\'t start" copy and downloads nothing', async () => {
    const hub = await fakeHub();
    const dir = await dataDir();
    const d = simDriverFactory({ id: 'p1', config: { profile: 'p2s' }, secrets: {} });
    (d as { startPrint?: unknown }).startPrint = undefined;
    const run = runPrint({ hubUrl: hub.url, key: KEY, dataDir: dir, driver: d, msg: message(), signal: new AbortController().signal });
    await expect(run).rejects.toThrow(new PrintStartError("This printer can't start prints from Printhub"));
    expect(hub.requests).toEqual([]);
  });

  it('a transfer id that is not a plain token is refused before anything is written', async () => {
    const hub = await fakeHub();
    const dir = await dataDir();
    const msg = { ...message(), transferId: '../../evil' };
    await expect(runPrint({ hubUrl: hub.url, key: KEY, dataDir: dir, driver: driver().driver, msg, signal: new AbortController().signal })).rejects.toThrow();
    expect(hub.requests).toEqual([]);
    expect(await leftovers(dir)).toEqual([]);
  });

  it('cancel during the download rejects with Cancelled and leaves no temp file', async () => {
    let sent!: () => void;
    const started = new Promise<void>((r) => (sent = r));
    // Sends half the file, then stalls.
    const hub = await fakeHub((_req, res) => {
      res.writeHead(200, { 'content-length': BODY.length });
      res.write(BODY.subarray(0, BODY.length / 2), () => sent());
    });
    const dir = await dataDir();
    const { driver: d, seen } = driver();
    const ac = new AbortController();
    const run = runPrint({ hubUrl: hub.url, key: KEY, dataDir: dir, driver: d, msg: message(), signal: ac.signal });
    await started;
    await new Promise((r) => setTimeout(r, 50));
    expect(await leftovers(dir)).toEqual(['transfer_abc-123']);
    ac.abort();
    await expect(run).rejects.toThrow(new PrintStartError('Cancelled'));
    expect(seen).toEqual([]);
    expect(await leftovers(dir)).toEqual([]);
  });

  it('cancel during driver.startPrint rejects with Cancelled and leaves no temp file', async () => {
    const hub = await fakeHub();
    const dir = await dataDir();
    let inStart!: () => void;
    const starting = new Promise<void>((r) => (inStart = r));
    const { driver: d } = driver(
      (_req, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new PrintStartError('Cancelled')), { once: true });
          inStart();
        }),
    );
    const ac = new AbortController();
    const run = runPrint({ hubUrl: hub.url, key: KEY, dataDir: dir, driver: d, msg: message(), signal: ac.signal });
    await starting;
    expect(await leftovers(dir)).toEqual(['transfer_abc-123']);
    ac.abort();
    await expect(run).rejects.toThrow(new PrintStartError('Cancelled'));
    expect(await leftovers(dir)).toEqual([]);
  });
});

describe('clearTransfers', () => {
  it('startup empties the transfers dir', async () => {
    const dir = await dataDir();
    await mkdir(join(transfersDir(dir), 'half-dir'), { recursive: true });
    await writeFile(join(transfersDir(dir), 'stale'), 'x');
    await clearTransfers(dir);
    expect(await readdir(transfersDir(dir))).toEqual([]);
  });

  it('a missing transfers dir is fine', async () => {
    const dir = await dataDir();
    await clearTransfers(dir);
    expect(await leftovers(dir)).toEqual([]);
  });
});
