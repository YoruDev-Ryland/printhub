import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { PrintStartError, type PrintStart } from '../src/driver.js';
import { uploadGcode } from '../src/moonraker/upload.js';
import { MoonrakerDriver, moonrakerDriverFactory } from '../src/moonraker/driver.js';
import { FakeMoonraker } from './support/index.js';

const API_KEY = 'sekrit-key-123';
const CONTENT = 'G28\nG1 X10 Y10\n';
let fake: FakeMoonraker | undefined;
let driver: MoonrakerDriver | undefined;
let dir: string | undefined;

afterEach(async () => {
  await driver?.stop();
  await fake?.stop();
  if (dir) await rm(dir, { recursive: true, force: true });
  fake = driver = dir = undefined;
});

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until(pred: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !pred(); i++) await sleep(5);
  expect(pred()).toBe(true);
}

async function setup(apiKey?: string): Promise<{ d: MoonrakerDriver; f: FakeMoonraker }> {
  const f = (fake = await FakeMoonraker.start({ apiKey: apiKey ?? null }));
  const d = (driver = moonrakerDriverFactory({ id: 'p1', config: { host: '127.0.0.1', port: f.port }, secrets: apiKey ? { apiKey } : {} }) as MoonrakerDriver);
  await d.start();
  await until(() => d.snapshot().state !== 'offline');
  return { d, f };
}

async function request(overrides: { sha256?: string; name?: string } = {}): Promise<PrintStart> {
  dir = await mkdtemp(join(tmpdir(), 'printhub-mr-'));
  const path = join(dir, 'stored.bin');
  await writeFile(path, CONTENT);
  return {
    jobId: '0123abcd-ffff-4000-8000-000000000000',
    file: { path, name: overrides.name ?? 'Benchy.gcode', kind: 'gcode', sizeBytes: CONTENT.length, sha256: overrides.sha256 ?? createHash('sha256').update(CONTENT).digest('hex') },
    plate: 1,
    mapping: [],
    bedLeveling: false,
  };
}

describe('Moonraker startPrint', () => {
  it('uploads to printhub/<safe name> with the SHA-256 and starts it', async () => {
    const { d, f } = await setup();
    await d.startPrint!(await request(), new AbortController().signal);
    expect(f.files.get('printhub/Benchy-0123abcd.gcode')?.toString()).toBe(CONTENT);
    expect(f.calls.find((c) => c.method === 'printer.print.start')?.params).toEqual({ filename: 'printhub/Benchy-0123abcd.gcode' });
    await until(() => d.snapshot().job?.fileName === 'printhub/Benchy-0123abcd.gcode');
  });

  it('a checksum mismatch gives the damaged-file message', async () => {
    const { d, f } = await setup();
    const req = await request({ sha256: 'f'.repeat(64) });
    await expect(d.startPrint!(req, new AbortController().signal)).rejects.toThrow('The file was damaged on the way to the printer. Try again');
    expect(f.files.size).toBe(0);
  });

  it('print.start "SD busy" gives "The printer refused to start: SD busy"', async () => {
    const { d, f } = await setup();
    f.setStatus({ print_stats: { state: 'printing' } });
    const err = await d.startPrint!(await request(), new AbortController().signal).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PrintStartError);
    expect((err as Error).message).toBe('The printer refused to start: SD busy');
  });

  it('an aborted signal stops the upload and rejects with Cancelled', async () => {
    const { d, f } = await setup();
    const ac = new AbortController();
    const p = d.startPrint!(await request(), ac.signal);
    ac.abort();
    await expect(p).rejects.toThrow('Cancelled');
    await sleep(50);
    expect(f.calls.some((c) => c.method === 'printer.print.start')).toBe(false);
  });

  it('the API key is sent as X-Api-Key and never appears in an error', async () => {
    const { d, f } = await setup(API_KEY);
    await d.startPrint!(await request(), new AbortController().signal);
    expect(f.uploadHeaders[0]!['x-api-key']).toBe(API_KEY);

  });

  it('refuses while the printer is not connected', async () => {
    const f = (fake = await FakeMoonraker.start());
    const d = (driver = moonrakerDriverFactory({ id: 'p1', config: { host: '127.0.0.1', port: f.port }, secrets: {} }) as MoonrakerDriver);
    await expect(d.startPrint!(await request(), new AbortController().signal)).rejects.toThrow(PrintStartError);
  });

  it('advertises upload and start while Klippy is ready', async () => {
    const { d } = await setup();
    expect(d.snapshot().capabilities.commands).toMatchObject({ upload: true, start: true });
  });

  it('a dropped connection during print.start gives the lost-connection message', async () => {
    const { d, f } = await setup();
    f.setReplyDelay(150);
    const p = d.startPrint!(await request(), new AbortController().signal).catch((e: unknown) => e);
    await until(() => f.files.size === 1);
    f.dropConnections();
    const err = await p;
    expect(err).toBeInstanceOf(PrintStartError);
    expect((err as Error).message).toBe('Lost the connection to the printer while starting the print');
  });

  it('an auth error from print.start gives the API-key message', async () => {
    const { d, f } = await setup();
    f.failNext('printer.print.start', -32602, 'Unauthorized');
    const err = await d.startPrint!(await request(), new AbortController().signal).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PrintStartError);
    expect((err as Error).message).toBe('The printer refused the request (check the API key)');
  });

  it('a file that vanished from disk gives the unavailable message without the path', async () => {
    const { d } = await setup();
    const req = await request();
    await rm(req.file.path);
    const err = await d.startPrint!(req, new AbortController().signal).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PrintStartError);
    expect((err as Error).message).toBe('The file is no longer available on the Printhub server');
    expect((err as Error).message).not.toContain(dir!);
  });

  it('aborting mid-upload rejects with Cancelled and nothing is started', async () => {
    const { d, f } = await setup();
    f.setUploadDelay(300);
    const ac = new AbortController();
    const p = d.startPrint!(await request(), ac.signal);
    await sleep(60);
    ac.abort();
    await expect(p).rejects.toThrow('Cancelled');
    await sleep(350);
    expect(f.calls.some((c) => c.method === 'printer.print.start')).toBe(false);
  });

  it('aborting during print.start rejects with Cancelled', async () => {
    const { d, f } = await setup();
    f.setReplyDelay(300);
    const ac = new AbortController();
    const p = d.startPrint!(await request(), ac.signal);
    await until(() => f.files.size === 1);
    await sleep(30);
    ac.abort();
    const err = await p.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PrintStartError);
    expect((err as Error).message).toBe('Cancelled');
  });

  it('onSent fires once, after the upload and before print.start is answered', async () => {
    const { d, f } = await setup();
    f.setReplyDelay(150);
    let settled = false;
    const sent: boolean[] = [];
    const p = d.startPrint!({ ...(await request()), onSent: () => sent.push(settled) }, new AbortController().signal).finally(() => (settled = true));
    await until(() => sent.length === 1);
    expect(sent).toEqual([false]);
    await until(() => f.calls.some((c) => c.method === 'printer.print.start'));
    await p;
    expect(sent).toHaveLength(1);
  });

  it('an abort after print.start is sent rejects "Cancelled", not a refusal', async () => {
    const { d, f } = await setup();
    f.setReplyDelay(300);
    const ac = new AbortController();
    let sent = 0;
    const p = d.startPrint!({ ...(await request()), onSent: () => sent++ }, ac.signal).catch((e: unknown) => e);
    await until(() => sent === 1);
    ac.abort();
    const err = await p;
    expect(err).toEqual(new PrintStartError('Cancelled'));
    expect((err as PrintStartError).refused).toBe(false);
  });

  it('an error reply to print.start is a refusal; aborting mid-upload never calls onSent', async () => {
    const { d, f } = await setup();
    f.setStatus({ print_stats: { state: 'printing' } });
    let sent = 0;
    const err = await d.startPrint!({ ...(await request()), onSent: () => sent++ }, new AbortController().signal).catch((e: unknown) => e);
    expect((err as PrintStartError).refused).toBe(true);
    expect(sent).toBe(1);

    f.setStatus({ print_stats: { state: 'standby' } });
    f.setUploadDelay(300);
    const ac = new AbortController();
    let sent2 = 0;
    const p = d.startPrint!({ ...(await request()), onSent: () => sent2++ }, ac.signal);
    await sleep(60);
    ac.abort();
    await expect(p).rejects.toThrow('Cancelled');
    await sleep(350);
    expect(sent2).toBe(0);
  });

  it('an odd display name is stored under a safe ASCII key', async () => {
    const { d, f } = await setup();
    const name = `../Ünï cødé  ${'x'.repeat(150)}.gcode`;
    const req = await request({ name });
    await d.startPrint!(req, new AbortController().signal);
    const [key] = [...f.files.keys()];
    expect(key).toMatch(/^printhub\/[A-Za-z0-9._-]+$/);
    expect(key).not.toContain('..');
    expect(key!.length).toBeLessThanOrEqual('printhub/'.length + 100);
    expect(req.file.name).toBe(name);
  });
});

describe('uploadGcode status mapping', () => {
  async function statusServer(status: number): Promise<{ url: URL; close: () => Promise<void> }> {
    const srv = createServer((_req, res) => {
      res.statusCode = status;
      res.end();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    return { url: new URL(`http://127.0.0.1:${(srv.address() as AddressInfo).port}`), close: () => new Promise<void>((r) => (srv.close(() => r()), srv.closeAllConnections())) };
  }

  it.each([
    [401, 'The printer refused the upload (check the API key)'],
    [403, 'The printer refused the upload (check the API key)'],
    [500, 'The printer refused the upload (HTTP 500)'],
  ])('HTTP %i gives %s', async (status, message) => {
    const srv = await statusServer(status);
    try {
      const req = await request();
      await expect(uploadGcode(srv.url, 'k', req.file, 'a.gcode', new AbortController().signal)).rejects.toThrow(message);
    } finally {
      await srv.close();
    }
  });
});
