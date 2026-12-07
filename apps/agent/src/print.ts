import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream } from 'node:stream/web';
import { PRINT_ERROR_FILE_DAMAGED, type HubToAgent } from '@printhub/shared';
import { PrintStartError, type PrinterDriver } from '@printhub/drivers';
import { fileUrl } from './hub-connection.js';
import { transfersDir } from './paths.js';

export type PrintMessage = Extract<HubToAgent, { type: 'print' }>;

const CANNOT_START = "This printer can't start prints from Printhub";
/** Transfer ids become file names: only a plain token is accepted (the hub issues base64url). */
const TRANSFER_ID = /^[A-Za-z0-9_-]{1,200}$/;

/** The body was larger than the file the hub announced: stop reading at once. */
class TooLarge extends Error {}

/** The hub refused the download (the transfer was used, expired or never issued to this agent). */
class Refused extends Error {}

/**
 * Runs one `print`: downloads the file to `<dataDir>/transfers/<transferId>` (key in the Authorization header
 * only), checks its size and SHA-256, and calls the driver's startPrint. The temp file is always deleted.
 *
 * Rejects with PrintStartError for anything the user should read (a damaged file is PRINT_ERROR_FILE_DAMAGED,
 * which the hub words), PrintStartError('Cancelled') once `signal` aborts, and a plain Error otherwise.
 * No error names the hub, the key or a path.
 */
export async function runPrint(opts: {
  hubUrl: string;
  key: string;
  dataDir: string;
  driver: PrinterDriver;
  msg: PrintMessage;
  signal: AbortSignal;
  /** Passed to the driver as PrintStart.onSent. */
  onSent?: () => void;
}): Promise<void> {
  const { driver, msg, signal } = opts;
  const { start, transferId } = msg;
  if (!driver.startPrint) throw new PrintStartError(CANNOT_START);
  if (!TRANSFER_ID.test(transferId)) throw new Error('the hub sent an invalid transfer id');
  const dir = transfersDir(opts.dataDir);
  await mkdir(dir, { recursive: true });
  const path = join(dir, transferId);
  try {
    await download(fileUrl(opts.hubUrl, transferId), opts.key, path, start.file.sizeBytes, start.file.sha256, signal);
    if (signal.aborted) throw new PrintStartError('Cancelled');
    await driver.startPrint({ ...start, file: { ...start.file, path }, ...(opts.onSent ? { onSent: opts.onSent } : {}) }, signal);
  } finally {
    // Never hides the real outcome; anything left behind is swept at the next start.
    await rm(path, { force: true }).catch(() => {});
  }
}

async function download(url: string, key: string, path: string, sizeBytes: number, sha256: string, signal: AbortSignal): Promise<void> {
  const hash = createHash('sha256');
  let received = 0;
  try {
    const res = await fetch(url, { headers: { authorization: `Bearer ${key}` }, signal, redirect: 'error' });
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw new Refused(`the hub answered ${res.status} to the file download`);
    }
    await pipeline(
      Readable.fromWeb(res.body as ReadableStream<Uint8Array>),
      async function* (chunks: AsyncIterable<Buffer>) {
        for await (const chunk of chunks) {
          received += chunk.length;
          if (received > sizeBytes) throw new TooLarge();
          hash.update(chunk);
          yield chunk;
        }
      },
      createWriteStream(path, { mode: 0o600 }),
      { signal },
    );
  } catch (err) {
    if (signal.aborted) throw new PrintStartError('Cancelled');
    if (err instanceof TooLarge) throw new PrintStartError(PRINT_ERROR_FILE_DAMAGED);
    // fetch's own errors carry the hub's address in their cause: never passed on.
    if (err instanceof Refused) throw err;
    throw new Error('the file download failed', { cause: err });
  }
  if (received !== sizeBytes || hash.digest('hex') !== sha256) throw new PrintStartError(PRINT_ERROR_FILE_DAMAGED);
}

/** At startup: files of prints that were in flight when the agent stopped are garbage. */
export async function clearTransfers(dataDir: string): Promise<void> {
  const dir = transfersDir(dataDir);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
  await Promise.all(names.map((n) => rm(join(dir, n), { recursive: true, force: true })));
}
