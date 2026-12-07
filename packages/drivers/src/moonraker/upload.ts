import { openAsBlob } from 'node:fs';
import { PrintStartError, type PrintStart } from '../driver.js';

const isAbort = (err: unknown): boolean => err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError');

/**
 * Upload a G-code file to Moonraker's `gcodes/printhub/` folder (POST /server/files/upload, streamed from disk) with
 * its SHA-256 so Moonraker verifies it. Rejects with a user-facing PrintStartError; the API key never enters a message.
 */
export async function uploadGcode(
  base: URL,
  apiKey: string | undefined,
  file: PrintStart['file'],
  remoteName: string,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) throw new PrintStartError('Cancelled');
  const form = new FormData();
  form.append('root', 'gcodes');
  form.append('path', 'printhub');
  form.append('checksum', file.sha256);
  let blob: Blob;
  try {
    blob = await openAsBlob(file.path);
  } catch {
    // ENOENT, EACCES and the like: never echo the disk path.
    throw new PrintStartError('The file is no longer available on the Printhub server');
  }
  form.append('file', blob, remoteName);
  let res: Response;
  try {
    res = await fetch(new URL('/server/files/upload', base), {
      method: 'POST',
      headers: apiKey ? { 'X-Api-Key': apiKey } : {},
      body: form,
      signal,
    });
  } catch (err) {
    if (signal.aborted || isAbort(err)) throw new PrintStartError('Cancelled');
    throw new PrintStartError('Could not reach the printer to upload the file');
  }
  void res.body?.cancel().catch(() => {});
  if (res.ok) return;
  if (res.status === 401 || res.status === 403) throw new PrintStartError('The printer refused the upload (check the API key)');
  if (res.status === 422) throw new PrintStartError('The file was damaged on the way to the printer. Try again');
  throw new PrintStartError(`The printer refused the upload (HTTP ${res.status})`);
}
