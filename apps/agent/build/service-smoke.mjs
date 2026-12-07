// CI service smoke test (agent.yml), run after build:exe on each OS. Needs a built hub (apps/server/dist)
// and sudo without a password (Linux, macOS) or an elevated shell (Windows): GitHub's runners have both.
//
//   1. start a hub (node apps/server/dist/main.js, simulators on) and create an agent through the API
//   2. unzip the release zip and `install` it against that hub; wait until the hub shows it connected
//   3. kill the agent process (kill -9 / taskkill /F): it must be connected again within 20 s
//   4. `uninstall --purge`
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const repo = join(root, '..', '..');
const win = process.platform === 'win32';
const PORT = 18080;
const HUB = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Runs a command (with sudo on Linux/macOS when `root`), returns stdout; throws on failure unless `allowFail`. */
function sh(cmd, args, { root = false, allowFail = false } = {}) {
  const [c, a] = root && !win ? ['sudo', [cmd, ...args]] : [cmd, args];
  try {
    return execFileSync(c, a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  } catch (err) {
    if (allowFail) return err.stdout ?? '';
    // not err itself: its message repeats the command line, which can hold the agent key
    throw new Error(`${cmd} ${args[0] ?? ''} failed (exit ${err.status ?? err.code})`);
  }
}

async function waitFor(what, timeoutMs, check) {
  const start = Date.now();
  for (;;) {
    if (await check().catch(() => false)) return Date.now() - start;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out after ${timeoutMs / 1000} s waiting for ${what}`);
    await sleep(250);
  }
}

// 1. hub
const data = mkdtempSync(join(tmpdir(), 'printhub-hub-'));
const hub = spawn(process.execPath, [join(repo, 'apps', 'server', 'dist', 'main.js')], {
  env: {
    ...process.env,
    PRINTHUB_SECRET_KEY: randomBytes(32).toString('base64'),
    PRINTHUB_DATA_DIR: data,
    PRINTHUB_HOST: '127.0.0.1',
    PRINTHUB_PORT: String(PORT),
    PRINTHUB_SIMULATORS: 'true',
  },
  stdio: ['ignore', 'ignore', 'inherit'],
});

let cookie = '';
async function api(method, path, body) {
  const res = await fetch(`${HUB}${path}`, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status}`);
  const set = res.headers.getSetCookie();
  if (set.length) cookie = set.map((c) => c.split(';')[0]).join('; ');
  return res.status === 204 ? null : res.json();
}

const agentPid = () => {
  if (process.platform === 'linux') return Number(sh('systemctl', ['show', '--property=MainPID', '--value', 'printhub-agent.service']).trim()) || null;
  if (process.platform === 'darwin') return Number(/^\s*pid = (\d+)/m.exec(sh('launchctl', ['print', 'system/com.printhub.agent'], { root: true, allowFail: true }))?.[1]) || null;
  return null;
};

let installed = false;
let exe = '';
let unpacked = '';
try {
  await waitFor('the hub', 30_000, async () => (await fetch(`${HUB}/api/health`)).ok);
  const creds = { username: 'admin', password: 'correct horse battery staple' };
  await api('POST', '/api/setup', creds);
  await api('POST', '/api/auth/login', creds);
  const { agent, key } = await api('POST', '/api/admin/agents', { name: `CI ${process.platform}-${process.arch}` });
  const connected = async () => (await api('GET', '/api/admin/agents')).find((a) => a.id === agent.id)?.connected === true;

  // 2. install from the release zip
  const zip = readdirSync(join(root, 'dist')).find((f) => /^printhub-agent-.*\.zip$/.test(f));
  if (!zip) throw new Error('no zip in apps/agent/dist; run build:exe first');
  unpacked = mkdtempSync(join(tmpdir(), 'printhub-agent-zip-'));
  if (win) sh('tar', ['-xf', join(root, 'dist', zip), '-C', unpacked]);
  else sh('unzip', ['-q', join(root, 'dist', zip), '-d', unpacked]);
  exe = join(unpacked, win ? 'printhub-agent.exe' : 'printhub-agent');
  console.log(sh(exe, ['--version']).trim());
  sh(exe, ['install', '--hub', HUB, '--key', key, '--name', 'CI smoke test'], { root: true });
  installed = true;
  console.log(`installed; connected after ${await waitFor('the agent to connect', 60_000, connected)} ms`);
  console.log(sh(exe, ['status'], { root: true, allowFail: true }));

  // 3. kill it: the service manager must bring it back
  const before = agentPid();
  if (win) sh('taskkill', ['/F', '/IM', 'printhub-agent.exe']);
  else sh('kill', ['-9', String(before)], { root: true });
  console.log(`killed the agent (pid ${before ?? '?'})`);
  const t0 = Date.now();
  await waitFor('the hub to see the agent drop', 10_000, async () => !(await connected()));
  await waitFor('the agent to reconnect after the kill', 20_000 - (Date.now() - t0), async () => (await connected()) && (before === null || agentPid() !== before));
  console.log(`back and connected ${Date.now() - t0} ms after the kill (pid ${agentPid() ?? '?'})`);
} catch (err) {
  console.error(`SMOKE TEST FAILED: ${err instanceof Error ? err.message : String(err)}`);
  if (process.platform === 'linux') sh('journalctl', ['-u', 'printhub-agent.service', '--no-pager', '-n', '50'], { root: true, allowFail: true });
  if (process.platform === 'darwin') console.error(sh('cat', ['/Library/Logs/Printhub Agent/agent.log'], { root: true, allowFail: true }));
  if (win) {
    const logs = join(process.env.ProgramData ?? 'C:\\ProgramData', 'Printhub Agent', 'logs');
    const files = (() => {
      try {
        return readdirSync(logs).map((f) => join(logs, f));
      } catch {
        return [];
      }
    })();
    for (const f of files) console.error(`--- ${f}\n${readFileSync(f, 'utf8').split('\n').slice(-50).join('\n')}`);
  }
  process.exitCode = 1;
} finally {
  // 4. uninstall
  if (installed) {
    sh(exe, ['uninstall', '--purge'], { root: true, allowFail: true });
    const state = sh(exe, ['status'], { allowFail: true });
    console.log(state);
    if (!/service: not installed/.test(state)) {
      console.error('uninstall left the service behind');
      process.exitCode = 1;
    }
  }
  hub.kill();
  await new Promise((r) => (hub.exitCode !== null ? r() : hub.once('exit', r)));
  for (const d of [data, unpacked]) if (d) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
}
