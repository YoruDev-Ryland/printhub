// Helpers shared by CI's smoke tests (service-smoke.mjs, update-smoke.mjs, installer-smoke.mjs). They need a
// built hub (apps/server/dist) and sudo without a password (Linux, macOS) or an elevated shell (Windows).
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export const repo = join(root, '..', '..');
export const win = process.platform === 'win32';
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Runs a command (with sudo on Linux/macOS when `root`), returns stdout; throws on failure unless `allowFail`. */
export function sh(cmd, args, { root: asRoot = false, allowFail = false, env, timeoutMs, detached = false } = {}) {
  const [c, a] = asRoot && !win ? ['sudo', [cmd, ...args]] : [cmd, args];
  try {
    // detached: no pipes at all, for programs (a setup) whose children may keep an inherited handle open
    return execFileSync(c, a, {
      encoding: 'utf8',
      stdio: detached ? 'ignore' : ['ignore', 'pipe', 'inherit'],
      ...(timeoutMs ? { timeout: timeoutMs } : {}),
      ...(env ? { env } : {}),
    }) ?? '';
  } catch (err) {
    if (allowFail) return err.stdout ?? '';
    // not err itself: its message repeats the command line, which can hold the agent key
    const why = err.code === 'ETIMEDOUT' ? `timed out after ${timeoutMs / 1000} s` : `exit ${err.status ?? err.code}`;
    throw new Error(`${cmd} ${args[0] ?? ''} failed (${why})`);
  }
}

export async function waitFor(what, timeoutMs, check) {
  const start = Date.now();
  for (;;) {
    if (await check().catch(() => false)) return Date.now() - start;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out after ${timeoutMs / 1000} s waiting for ${what}`);
    await sleep(250);
  }
}

/** Starts a hub on `port` with an empty data dir, sets up an admin and returns an API client. */
export async function startHub(port, env = {}) {
  const data = mkdtempSync(join(tmpdir(), 'printhub-hub-'));
  const url = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, [join(repo, 'apps', 'server', 'dist', 'main.js')], {
    env: {
      ...process.env,
      PRINTHUB_SECRET_KEY: randomBytes(32).toString('base64'),
      PRINTHUB_DATA_DIR: data,
      PRINTHUB_HOST: '127.0.0.1',
      PRINTHUB_PORT: String(port),
      PRINTHUB_SIMULATORS: 'true',
      PRINTHUB_AGENT_UPDATES: 'off',
      ...env,
    },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  let cookie = '';
  async function api(method, path, body) {
    const res = await fetch(`${url}${path}`, {
      method,
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status} ${await res.text().catch(() => '')}`);
    const set = res.headers.getSetCookie();
    if (set.length) cookie = set.map((c) => c.split(';')[0]).join('; ');
    return res.status === 204 ? null : res.json();
  }
  await waitFor('the hub', 30_000, async () => (await fetch(`${url}/api/health`)).ok);
  const creds = { username: 'admin', password: 'correct horse battery staple' };
  await api('POST', '/api/setup', creds);
  await api('POST', '/api/auth/login', creds);
  return {
    url,
    api,
    /** The agent as the admin list shows it. */
    agent: async (id) => (await api('GET', '/api/admin/agents')).find((a) => a.id === id),
    async stop() {
      proc.kill();
      await new Promise((r) => (proc.exitCode !== null ? r() : proc.once('exit', r)));
      rmSync(data, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}

/** Unzips a release zip into a fresh temp dir and returns the dir. */
export function unpack(zipFile) {
  const dir = mkdtempSync(join(tmpdir(), 'printhub-agent-zip-'));
  // Windows' own bsdtar: under Git Bash plain `tar` is GNU tar, which reads "D:\..." as a remote host
  if (win) sh(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', zipFile, '-C', dir]);
  else sh('unzip', ['-q', zipFile, '-d', dir]);
  return dir;
}

/** The release zip in `dist`. */
export function zipIn(dist) {
  const zip = readdirSync(dist).find((f) => /^printhub-agent-.*\.zip$/.test(f));
  if (!zip) throw new Error(`no zip in ${dist}; run build:exe first`);
  return join(dist, zip);
}

export const exeIn = (dir) => join(dir, win ? 'printhub-agent.exe' : 'printhub-agent');

/** Prints the installed agent's recent logs (and the update's), for a failed run. */
export function dumpLogs() {
  if (process.platform === 'linux') {
    sh('journalctl', ['-u', 'printhub-agent.service', '-u', 'printhub-agent-update.service', '--no-pager', '-n', '80'], { root: true, allowFail: true });
  }
  if (process.platform === 'darwin') {
    for (const f of ['agent.log', 'update.log']) console.error(sh('cat', [`/Library/Logs/Printhub Agent/${f}`], { root: true, allowFail: true }));
  }
  if (win) {
    const logs = join(process.env.ProgramData ?? 'C:\\ProgramData', 'Printhub Agent', 'logs');
    let files = [];
    try {
      files = readdirSync(logs).map((f) => join(logs, f));
    } catch {
      // none
    }
    for (const f of files) console.error(`--- ${f}\n${readFileSync(f, 'utf8').split('\n').slice(-60).join('\n')}`);
  }
}
