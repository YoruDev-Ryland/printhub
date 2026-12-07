import { stat } from 'node:fs/promises';
import type { TLSSocket } from 'node:tls';
import { Client, FTPError } from 'basic-ftp';
import { PrintStartError } from '../driver.js';
import { bambuTlsOptions, isCertificateError, peerCnMatches } from './client.js';

const FTPS_PORT = 990;
const FTPS_USER = 'bblp';
/** Default control and data inactivity timeout. */
const TIMEOUT_MS = 30_000;
const NO_USB = 'Insert a USB stick (FAT32 or exFAT) into the printer, then try again';
const INCOMPLETE = "The file didn't arrive complete on the printer. Try again";

export interface BambuTlsOptions {
  host: string;
  serial: string;
  ca: string;
  verifyCertificate: boolean;
  /** Default: the protocol's port (990 FTPS, 6000 tunnel); tests only. */
  port?: number;
}

/** The printer has no USB stick (sdcard false, or STOR answered 553/552). */
export class BambuNoUsbError extends PrintStartError {
  constructor() {
    super(NO_USB);
    this.name = 'BambuNoUsbError';
  }
}

const ftpCode = (err: unknown): number | null => (err instanceof FTPError && typeof err.code === 'number' ? err.code : null);
const isTimeout = (err: unknown): boolean => err instanceof Error && /^Timeout\b/.test(err.message);

/**
 * Upload a file to the root of the printer's USB stick over implicit FTPS (port 990). The data
 * connection resumes the control connection's TLS session (basic-ftp ≥ 6.2.6 does that). A 426 or a timeout after
 * the transfer is checked with SIZE: the P2S often answers 426 after a complete upload. Every failure is a
 * PrintStartError whose message holds no secret, host or path. The session is always closed.
 */
export async function uploadToUsb(
  tls: BambuTlsOptions,
  accessCode: string,
  localPath: string,
  remoteName: string,
  signal: AbortSignal,
  opts: { /** Inactivity timeout; default 30 s. Tests only. */ timeoutMs?: number } = {},
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? TIMEOUT_MS;
  if (signal.aborted) throw new PrintStartError('Cancelled');
  let size: number;
  try {
    size = (await stat(localPath)).size;
  } catch {
    throw new PrintStartError('The file is no longer available on the Printhub server');
  }
  const remotePath = `/${remoteName}`;
  let client: Client | null = null;
  const onAbort = (): void => client?.close();
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    client = await open(tls, accessCode, signal, timeoutMs);
    try {
      await client.uploadFrom(localPath, remotePath);
      return;
    } catch (err) {
      if (signal.aborted) throw new PrintStartError('Cancelled');
      const code = ftpCode(err);
      if (code === 553 || code === 552) throw new BambuNoUsbError();
      if (code !== 426 && !isTimeout(err)) {
        throw new PrintStartError(code !== null ? `The printer refused the upload (FTP ${code})` : 'The upload to the printer failed. Try again');
      }
    }
    // 426 or timeout: the file may still be complete. A timeout closed the session, so open a new one (still one at a time).
    if (client.closed) {
      client.close();
      client = await open(tls, accessCode, signal, timeoutMs);
    }
    let remoteSize: number;
    try {
      remoteSize = await client.size(remotePath);
    } catch {
      if (signal.aborted) throw new PrintStartError('Cancelled');
      throw new PrintStartError(INCOMPLETE);
    }
    if (remoteSize !== size) throw new PrintStartError(INCOMPLETE);
  } finally {
    signal.removeEventListener('abort', onAbort);
    client?.close();
  }
}

/**
 * Delete a file from the root of the printer's USB stick (used by the agent's storage probe to clean up after itself).
 * Failures are PrintStartErrors with no secret, host or path in the message. The session is always closed.
 */
export async function deleteFromUsb(
  tls: BambuTlsOptions,
  accessCode: string,
  remoteName: string,
  signal: AbortSignal,
  opts: { /** Inactivity timeout; default 30 s. Tests only. */ timeoutMs?: number } = {},
): Promise<void> {
  const client = await open(tls, accessCode, signal, opts.timeoutMs ?? TIMEOUT_MS);
  try {
    await client.remove(`/${remoteName}`);
  } catch (err) {
    if (signal.aborted) throw new PrintStartError('Cancelled');
    const code = ftpCode(err);
    throw new PrintStartError(code !== null ? `The printer refused to delete the file (FTP ${code})` : 'Deleting the file on the printer failed');
  } finally {
    client.close();
  }
}

/** Connect, check the certificate's CN before the access code is sent, log in and switch to PBSZ 0 / PROT P. */
async function open(tls: BambuTlsOptions, accessCode: string, signal: AbortSignal, timeoutMs: number): Promise<Client> {
  const client = new Client(timeoutMs);
  const onAbort = (): void => client.close();
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    if (signal.aborted) throw new Error('aborted');
    await client.connectImplicitTLS(tls.host, tls.port ?? FTPS_PORT, bambuTlsOptions(tls));
    if (!peerCnMatches(client.ftp.socket as TLSSocket, tls.serial)) throw new PrintStartError("The printer's certificate could not be verified");
    await client.login(FTPS_USER, accessCode);
    await client.useDefaultSettings();
    return client;
  } catch (err) {
    client.close();
    if (signal.aborted) throw new PrintStartError('Cancelled');
    if (err instanceof PrintStartError) throw err;
    const code = ftpCode(err);
    if (code === 530) throw new PrintStartError('The printer rejected the access code');
    if (code === 421) throw new PrintStartError('The printer has too many file transfers open. Try again in a minute');
    if (isCertificateError((err as { code?: unknown } | null)?.code)) throw new PrintStartError("The printer's certificate could not be verified");
    throw new PrintStartError('Could not reach the printer to upload the file');
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}
