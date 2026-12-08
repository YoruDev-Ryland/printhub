import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { AGENT_ZIP_MAX_BYTES, assetFor, compareVersions, type HubToAgent } from '@printhub/shared';
import type { Logger } from '../log.js';
import type { HubLink } from '../runtime.js';
import { UpdateError, verifyRelease } from './verify.js';
import { readZip } from './zip.js';

/** The files of a staged update in the update folder. */
export const STAGED = {
  manifest: 'manifest.json',
  signature: 'manifest.sig',
  zip: 'release.zip',
  /** Linux: written last; the root-run printhub-agent-update.path unit starts the update when it changes. */
  ready: 'ready',
  /** The `at` of the last result this agent reported, so each is reported once. */
  seen: 'result-seen',
  /** Windows: the copy of the agent the update task runs (removed once it has finished). */
  updater: 'updater.exe',
} as const;

export interface UpdateResult {
  version: string;
  ok: boolean;
  error?: string;
  /** When apply-update wrote it (ISO 8601). */
  at: string;
}

/** Where apply-update leaves its result: in the install dir, which only admin/root can write. */
export const updateResultFile = (installDir: string): string => join(installDir, 'update-result.json');

/** The executable's name in a release zip. */
export const agentExeName = (platform: NodeJS.Platform = process.platform): string => (platform === 'win32' ? 'printhub-agent.exe' : 'printhub-agent');

/** How long an update counts as in progress: after this a stuck one no longer blocks the next. */
const IN_PROGRESS_MS = 10 * 60_000;
const DOWNLOAD_TIMEOUT_MS = 15 * 60_000;

export interface UpdaterOptions {
  conn: HubLink;
  log: Logger;
  version: string;
  /** `process.platform-process.arch`, as in `hello`. */
  platform: string;
  /** Where the release is staged for the privileged side. */
  updateDir: string;
  keys: readonly string[];
  /** Why updating now would break something (a print being sent), or null. */
  busy: () => string | null;
  /** Why this agent cannot update itself (not running as the installed service), or null. */
  unsupported: () => string | null;
  /** Hands the staged release to the privileged side (per OS), which stops this agent and starts the new one. */
  handOff: () => Promise<void>;
  fetch?: (url: string, init: { signal: AbortSignal; redirect: 'follow' }) => Promise<Response>;
  now?: () => number;
}

/**
 * Takes the hub's `update`: checks the signed manifest against the pinned keys, refuses anything not newer than
 * this agent, downloads this platform's zip and checks its size and SHA-256, stages it with the manifest and
 * signature, and hands it to the privileged side. Answers `result` once the hand-off is done (or with why not).
 * The privileged side checks the signature and the zip again before it installs anything.
 */
export class AgentUpdater {
  private startedAt: number | null = null;
  private readonly off: () => void;

  constructor(private readonly o: UpdaterOptions) {
    this.off = o.conn.on('update', (m) => void this.handle(m));
  }

  stop(): void {
    this.off();
  }

  /** Resolves once the update is handed off or refused (tests await it). */
  async handle(m: Extract<HubToAgent, { type: 'update' }>): Promise<void> {
    const now = this.o.now ?? Date.now;
    if (this.startedAt !== null && now() - this.startedAt < IN_PROGRESS_MS) {
      this.reply(m.reqId, 'An update is already in progress');
      return;
    }
    this.startedAt = now();
    try {
      const version = await this.stage(m);
      await this.o.handOff();
      this.o.log.info(`update to ${version} handed off; this agent stops shortly`);
      this.o.conn.send({ type: 'result', reqId: m.reqId, ok: true });
    } catch (err) {
      this.startedAt = null;
      const message = err instanceof UpdateError ? err.message : `Update failed: ${err instanceof Error ? err.message : String(err)}`;
      this.o.log.warn(message);
      this.reply(m.reqId, message);
    }
  }

  private reply(reqId: string, message: string): void {
    this.o.conn.send({ type: 'result', reqId, ok: false, error: { kind: 'state', message: message.slice(0, 1000) } });
  }

  /** Checks, downloads and stages the release; returns its version. */
  private async stage(m: Extract<HubToAgent, { type: 'update' }>): Promise<string> {
    const why = this.o.unsupported() ?? this.o.busy();
    if (why) throw new UpdateError(why);
    const manifest = verifyRelease(m.release, this.o.keys);
    if (compareVersions(manifest.version, this.o.version) <= 0) {
      throw new UpdateError(`This agent already runs ${this.o.version}; the release is ${manifest.version}`);
    }
    const asset = assetFor(manifest, this.o.platform);
    if (!asset) throw new UpdateError(`Release ${manifest.version} has no build for ${this.o.platform}`);
    this.o.log.info(`updating to ${manifest.version}: downloading ${asset.name}`);

    const dir = this.o.updateDir;
    await mkdir(dir, { recursive: true });
    await clearStaged(dir);
    const part = join(dir, `${STAGED.zip}.${randomBytes(6).toString('hex')}.part`);
    try {
      const sha = await download(this.o.fetch ?? ((u, i) => fetch(u, i)), asset.url, part, asset.size);
      if (sha !== asset.sha256) throw new UpdateError(`The download of ${asset.name} does not match the release's checksum`);
      // The privileged side unpacks it again; this catches a broken zip while the hub can still be told.
      const names = readZip(await readFile(part), AGENT_ZIP_MAX_BYTES * 4).map((e) => e.name);
      if (!names.includes(agentExeName())) throw new UpdateError(`${asset.name} holds no ${agentExeName()}`);
      await rename(part, join(dir, STAGED.zip));
    } finally {
      await rm(part, { force: true });
    }
    await writeFile(join(dir, STAGED.manifest), m.release.manifest, { mode: 0o644 });
    await writeFile(join(dir, STAGED.signature), `${m.release.signature}\n`, { mode: 0o644 });
    return manifest.version;
  }
}

/** Streams `url` into `file`, refusing more than `size` bytes; returns the SHA-256 (hex) of what it wrote. */
async function download(
  fetchFn: NonNullable<UpdaterOptions['fetch']>,
  url: string,
  file: string,
  size: number,
): Promise<string> {
  const res = await fetchFn(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS), redirect: 'follow' });
  if (!res.ok || !res.body) throw new UpdateError(`Downloading the release failed (HTTP ${res.status})`);
  const hash = createHash('sha256');
  let got = 0;
  const count = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      got += chunk.length;
      if (got > size) {
        cb(new UpdateError('The download is larger than the release says'));
        return;
      }
      hash.update(chunk);
      cb(null, chunk);
    },
  });
  await pipeline(res.body, count, createWriteStream(file, { mode: 0o644 }));
  if (got !== size) throw new UpdateError('The download is smaller than the release says');
  return hash.digest('hex');
}

/** Removes a staged release (but not the last result, nor files other than ours). */
export async function clearStaged(dir: string): Promise<void> {
  const names = await readdir(dir).catch(() => [] as string[]);
  await Promise.all(
    names
      .filter((n) => n === STAGED.zip || n === STAGED.manifest || n === STAGED.signature || n === STAGED.updater || n.endsWith('.part'))
      .map((n) => rm(join(dir, n), { force: true })),
  );
}

/**
 * The result the last `apply-update` left (`resultFile`), once: what was reported is remembered in the update dir.
 * Also clears what that update staged (a running updater.exe stays until the next start). Never throws: an
 * unreadable result is reported as nothing.
 */
export async function takeUpdateResult(resultFile: string, dir: string): Promise<Omit<UpdateResult, 'at'> | undefined> {
  let result: Omit<UpdateResult, 'at'> | undefined;
  try {
    const st = await lstat(resultFile);
    if (st.isFile() && st.size < 4096) {
      const j = JSON.parse(await readFile(resultFile, 'utf8')) as Partial<UpdateResult>;
      const seen = await readFile(join(dir, STAGED.seen), 'utf8').catch(() => '');
      if (typeof j.version === 'string' && typeof j.ok === 'boolean' && typeof j.at === 'string' && seen.trim() !== j.at) {
        // Remembered first: a result that cannot be marked as reported is not reported (else it would be every time).
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, STAGED.seen), `${j.at}\n`);
        result = { version: j.version.slice(0, 32), ok: j.ok, ...(typeof j.error === 'string' ? { error: j.error.slice(0, 500) } : {}) };
      }
    }
  } catch {
    // none
  }
  await clearStaged(dir).catch(() => {});
  return result;
}
