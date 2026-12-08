// Self-update: signature and checksum checks, staging, the privileged apply with its rollback, and the per-OS
// hand-off definitions. Nothing here touches the real system's services.
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { crc32, deflateRawSync } from 'node:zlib';
import type { AgentToHub, HubToAgent } from '@printhub/shared';
import { applyUpdate, type ApplyDeps } from '../src/update/apply.js';
import { AgentUpdater, STAGED, takeUpdateResult, updateResultFile } from '../src/update/updater.js';
import { UpdateError, verifyRelease } from '../src/update/verify.js';
import { readZip } from '../src/update/zip.js';
import { updateUnits } from '../src/service/linux.js';
import { updatePlist } from '../src/service/macos.js';
import { updateTaskScript } from '../src/service/windows.js';
import type { ExecResult, ServiceManager, ServiceState } from '../src/service/common.js';
import { installCommand } from '../src/service/index.js';
import { configJson } from '../src/service/common.js';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const KEYS = [publicKey.export({ type: 'spki', format: 'der' }).subarray(12).toString('base64')];
const stranger = generateKeyPairSync('ed25519').privateKey;
const KEY = `pha_${'A'.repeat(43)}`;

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
const tempDir = async (): Promise<string> => {
  const d = await mkdtemp(join(tmpdir(), 'printhub-update-'));
  dirs.push(d);
  return d;
};

/** A zip as build/sea.mjs writes them. */
function zip(entries: { name: string; data: Buffer; mode?: number }[]): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const { name, data, mode = 0o755 } of entries) {
    const n = Buffer.from(name);
    const body = deflateRawSync(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(n.length, 26);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(8, 10);
    dir.writeUInt32LE(crc32(data), 16);
    dir.writeUInt32LE(body.length, 20);
    dir.writeUInt32LE(data.length, 24);
    dir.writeUInt16LE(n.length, 28);
    dir.writeUInt32LE(((0o100000 | mode) << 16) >>> 0, 38);
    dir.writeUInt32LE(offset, 42);
    parts.push(local, n, body);
    central.push(dir, n);
    offset += 30 + n.length + body.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}

const releaseZip = zip([
  { name: 'printhub-agent', data: Buffer.from('new agent') },
  { name: 'go2rtc', data: Buffer.from('new go2rtc') },
]);
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

function release(version = '0.3.1', data = releaseZip, platform = 'linux-x64', key = privateKey) {
  const manifest = `${JSON.stringify({
    product: 'printhub-agent',
    version,
    publishedAt: '2026-12-08T12:00:00.000Z',
    assets: [{ platform, name: 'printhub-agent-linux-x64.zip', url: 'https://releases.test/agent.zip', size: data.length, sha256: sha(data) }],
  })}\n`;
  return { manifest, signature: sign(null, Buffer.from(manifest), key).toString('base64') };
}

describe('release signature', () => {
  it('accepts the signed bytes and nothing else', () => {
    const r = release();
    expect(verifyRelease(r, KEYS).version).toBe('0.3.1');
    expect(() => verifyRelease({ ...r, manifest: r.manifest.replace('0.3.1', '9.9.9') }, KEYS)).toThrow(UpdateError);
    expect(() => verifyRelease(release('0.3.1', releaseZip, 'linux-x64', stranger), KEYS)).toThrow(/trusted key/);
  });
});

describe('release zips', () => {
  it('reads files and modes, and refuses paths, damage and oversize', () => {
    expect(readZip(releaseZip, 1e6).map((e) => [e.name, e.mode, e.data.toString()])).toEqual([
      ['printhub-agent', 0o755, 'new agent'],
      ['go2rtc', 0o755, 'new go2rtc'],
    ]);
    expect(() => readZip(zip([{ name: '../evil', data: Buffer.from('x') }]), 1e6)).toThrow(/file name/);
    expect(() => readZip(zip([{ name: 'a/b', data: Buffer.from('x') }]), 1e6)).toThrow(/file name/);
    const damaged = Buffer.from(releaseZip);
    damaged[47] = (damaged[47] ?? 0) ^ 0xff; // inside the first file's compressed data
    expect(() => readZip(damaged, 1e6)).toThrow();
    expect(() => readZip(releaseZip, 5)).toThrow(/more than expected/);
  });
});

/** A hub link that records what the agent sends. */
function link() {
  const sent: AgentToHub[] = [];
  const handlers = new Map<string, (m: HubToAgent) => void>();
  return {
    sent,
    send: (m: AgentToHub) => (sent.push(m), true),
    on: <T extends HubToAgent['type']>(type: T, cb: (m: Extract<HubToAgent, { type: T }>) => void) => {
      handlers.set(type, cb as (m: HubToAgent) => void);
      return () => handlers.delete(type);
    },
  };
}

describe('the agent side of an update', () => {
  async function updater(o: { busy?: string; unsupported?: string; data?: Buffer; handOff?: () => Promise<void> } = {}) {
    const dir = await tempDir();
    const conn = link();
    const handOffs: number[] = [];
    const fetched: string[] = [];
    const u = new AgentUpdater({
      conn,
      log: { info: () => {}, warn: () => {}, error: () => {} },
      version: '0.3.0',
      platform: 'linux-x64',
      updateDir: dir,
      keys: KEYS,
      busy: () => o.busy ?? null,
      unsupported: () => o.unsupported ?? null,
      handOff: o.handOff ?? (async () => void handOffs.push(1)),
      fetch: async (url) => {
        fetched.push(url);
        return new Response(new Uint8Array(o.data ?? releaseZip));
      },
    });
    return { u, conn, dir, handOffs, fetched };
  }
  const msg = (r = release()) => ({ type: 'update' as const, reqId: 'r1', release: r });

  it('downloads, checks and stages the release, hands it off, then answers ok', async () => {
    const { u, conn, dir, handOffs, fetched } = await updater();
    const r = release();
    await u.handle(msg(r));
    expect(fetched).toEqual(['https://releases.test/agent.zip']);
    expect(handOffs).toHaveLength(1);
    expect(conn.sent).toEqual([{ type: 'result', reqId: 'r1', ok: true }]);
    expect(await readFile(join(dir, STAGED.manifest), 'utf8')).toBe(r.manifest);
    expect((await readFile(join(dir, STAGED.zip))).equals(releaseZip)).toBe(true);
  });

  it.each([
    ['an untrusted signature', () => msg(release('0.3.1', releaseZip, 'linux-x64', stranger)), {}, /trusted key/],
    ['a release that is not newer', () => msg(release('0.3.0')), {}, /already runs 0\.3\.0/],
    ['a release with no build for this platform', () => msg(release('0.3.1', releaseZip, 'win32-x64')), {}, /no build for linux-x64/],
    ['a download that does not match', () => msg(), { data: Buffer.concat([releaseZip.subarray(0, -1), Buffer.from('x')]) }, /checksum/],
    ['a print in flight', () => msg(), { busy: 'A print is being sent' }, /print is being sent/],
    ['an agent not running as the service', () => msg(), { unsupported: 'not the installed service' }, /installed service/],
  ])('refuses %s, stages nothing and hands nothing off', async (_what, m, opts, error) => {
    const { u, conn, dir, handOffs } = await updater(opts);
    await u.handle(m());
    expect(handOffs).toHaveLength(0);
    expect(conn.sent).toEqual([{ type: 'result', reqId: 'r1', ok: false, error: { kind: 'state', message: expect.stringMatching(error) } }]);
    expect(await readdir(dir)).toEqual([]);
  });

  it('refuses a second update while one is running', async () => {
    let release_: () => void = () => {};
    const { u, conn } = await updater({ handOff: () => new Promise<void>((r) => (release_ = r)) });
    const first = u.handle(msg());
    await new Promise((r) => setTimeout(r, 50));
    await u.handle({ ...msg(), reqId: 'r2' });
    expect(conn.sent).toEqual([{ type: 'result', reqId: 'r2', ok: false, error: { kind: 'state', message: 'An update is already in progress' } }]);
    release_();
    await first;
  });

  it('reports each result once (a later one again), and clears what was staged', async () => {
    const dir = await tempDir();
    const install = await tempDir();
    const file = updateResultFile(install);
    await writeFile(file, JSON.stringify({ version: '0.3.1', ok: true, at: '2026-12-08T12:00:00.000Z' }));
    await writeFile(join(dir, STAGED.zip), 'x');
    expect(await takeUpdateResult(file, dir)).toEqual({ version: '0.3.1', ok: true });
    expect(await takeUpdateResult(file, dir)).toBeUndefined();
    expect(await readdir(dir)).toEqual([STAGED.seen]);
    // rolled back afterwards: the old agent reports that
    await writeFile(file, JSON.stringify({ version: '0.3.1', ok: false, error: 'did not start', at: '2026-12-08T12:00:20.000Z' }));
    expect(await takeUpdateResult(file, dir)).toEqual({ version: '0.3.1', ok: false, error: 'did not start' });
  });
});

describe('apply-update', () => {
  interface Fake {
    deps: ApplyDeps;
    calls: string[];
    update: string;
    install: string;
  }
  async function setup(o: { upgradeCode?: number; stateAfter?: ServiceState; r?: ReturnType<typeof release> } = {}): Promise<Fake> {
    const update = await tempDir();
    const install = await tempDir();
    await writeFile(join(install, 'printhub-agent'), 'old agent');
    await writeFile(join(install, 'go2rtc'), 'old go2rtc');
    const r = o.r ?? release();
    await writeFile(join(update, STAGED.manifest), r.manifest);
    await writeFile(join(update, STAGED.signature), `${r.signature}\n`);
    await writeFile(join(update, STAGED.zip), releaseZip);
    await writeFile(join(update, STAGED.ready), '');
    const calls: string[] = [];
    const manager = {
      installDir: install,
      start: async () => void calls.push('start'),
      state: async () => o.stateAfter ?? 'running',
      endUpdate: async () => void calls.push('end'),
    } as unknown as ServiceManager;
    const run = async (cmd: string, args: string[]): Promise<ExecResult> => {
      const which = cmd.includes(`${join('.update', 'new')}`) ? 'new' : 'previous';
      calls.push(`${which} ${args.join(' ')} (${(await readFile(cmd, 'utf8'))})`);
      return { code: which === 'new' ? (o.upgradeCode ?? 0) : 0, stdout: '', stderr: which === 'new' && o.upgradeCode ? 'icacls failed' : '' };
    };
    const deps: ApplyDeps = {
      manager,
      run,
      log: { info: () => {}, warn: () => {}, error: () => {} },
      version: '0.3.0',
      platform: 'linux-x64',
      osPlatform: 'linux',
      keys: KEYS,
      settleMs: 0,
    };
    return { deps, calls, update, install };
  }
  const result = async (install: string) => JSON.parse(await readFile(updateResultFile(install), 'utf8'));

  it('installs the checked release, starts it, and reports success', async () => {
    const f = await setup();
    expect(await applyUpdate(f.update, f.deps)).toBe(0);
    expect(f.calls).toEqual(['new upgrade --no-start (new agent)', 'start', 'end']);
    expect(await result(f.install)).toEqual({ version: '0.3.1', ok: true, at: expect.any(String) });
    expect(await readdir(f.install)).toEqual(['go2rtc', 'printhub-agent', 'update-result.json']); // staging removed
    // nothing written into the agent's own folder
    expect((await readdir(f.update)).sort()).toEqual([STAGED.manifest, STAGED.signature, STAGED.ready, STAGED.zip].sort());
  });

  it('puts the previous version back when installing fails', async () => {
    const f = await setup({ upgradeCode: 1 });
    expect(await applyUpdate(f.update, f.deps)).toBe(1);
    expect(f.calls).toEqual(['new upgrade --no-start (new agent)', 'previous upgrade (old agent)', 'end']);
    expect(await result(f.install)).toEqual({ version: '0.3.1', ok: false, error: expect.stringMatching(/exit 1.*icacls failed.*put back/), at: expect.any(String) });
  });

  it('puts the previous version back when the new one does not keep running', async () => {
    const f = await setup({ stateAfter: 'stopped' });
    expect(await applyUpdate(f.update, f.deps)).toBe(1);
    expect(f.calls).toEqual(['new upgrade --no-start (new agent)', 'start', 'previous upgrade (old agent)', 'end']);
    expect((await result(f.install)).error).toMatch(/did not keep running \(service stopped\)/);
  });

  it.each([
    ['a staged release signed by another key', { r: release('0.3.1', releaseZip, 'linux-x64', stranger) }, /trusted key/],
    ['a staged release that is not newer (a replayed old one)', { r: release('0.3.0') }, /0\.3\.0 is installed/],
  ])('checks again and changes nothing for %s', async (_what, o, error) => {
    const f = await setup(o);
    expect(await applyUpdate(f.update, f.deps)).toBe(1);
    expect(f.calls).toEqual(['end']);
    expect((await result(f.install)).error).toMatch(error);
  });

  it('refuses a staged file that is a link (the update dir belongs to the unprivileged agent on Linux)', async () => {
    const f = await setup();
    const elsewhere = join(await tempDir(), 'zip');
    await writeFile(elsewhere, releaseZip);
    await rm(join(f.update, STAGED.zip));
    await symlink(elsewhere, join(f.update, STAGED.zip));
    expect(await applyUpdate(f.update, f.deps)).toBe(1);
    expect(f.calls).toEqual(['end']);
  });

  it('refuses an update folder that is a link, and touches nothing behind it', async () => {
    const f = await setup();
    const link = join(await tempDir(), 'update');
    await symlink(f.update, link);
    expect(await applyUpdate(link, f.deps)).toBe(1);
    expect(f.calls).toEqual(['end']);
    expect((await result(f.install)).error).toMatch(/not a folder/);
  });

  it('does not start when the installed agent cannot be kept to go back to', async () => {
    const f = await setup();
    await rm(join(f.install, 'printhub-agent'));
    expect(await applyUpdate(f.update, f.deps)).toBe(1);
    expect(f.calls).toEqual(['end']);
    expect((await result(f.install)).error).toMatch(/cannot keep a copy of the installed printhub-agent/);
  });
});

describe('the per-OS hand-off', () => {
  it('Linux: a root path unit runs the installed executable when the agent creates ready', () => {
    const u = updateUnits('/opt/printhub-agent');
    expect(u.path).toContain('PathModified=/var/lib/printhub-agent-update/ready\n');
    expect(u.service).toContain('ExecStart=/opt/printhub-agent/printhub-agent apply-update --dir /var/lib/printhub-agent-update\n');
    expect(u.service).not.toContain('User=');
  });

  it('macOS: a one-off job of its own runs apply-update', () => {
    const p = updatePlist({ installDir: '/usr/local/printhub-agent', updateDir: '/Library/Application Support/Printhub Agent/update', logDir: '/Library/Logs/Printhub Agent' });
    expect(p).toContain('<string>apply-update</string>');
    expect(p).toContain('<key>LaunchOnlyOnce</key>');
    expect(p).not.toContain('KeepAlive');
  });

  it('Windows: a SYSTEM scheduled task runs the copy of the agent, with quoted paths', () => {
    const s = updateTaskScript({
      updater: "C:\\ProgramData\\Printhub Agent\\update\\updater.exe",
      updateDir: "C:\\ProgramData\\Printhub Agent\\update",
      log: "C:\\ProgramData\\Printhub Agent\\logs\\update.log",
    });
    expect(s).toContain("-Execute 'C:\\ProgramData\\Printhub Agent\\update\\updater.exe'");
    expect(s).toContain(`-Argument 'apply-update --dir "C:\\ProgramData\\Printhub Agent\\update" --log "C:\\ProgramData\\Printhub Agent\\logs\\update.log"'`);
    expect(s).toContain("-UserId 'SYSTEM'");
    expect(s).toContain('Start-ScheduledTask');
  });
});

describe('install without retyping', () => {
  function manager(calls: unknown[]): ServiceManager {
    return {
      isPrivileged: async () => true,
      privilegeHint: 'needs root',
      installDir: '/opt/printhub-agent',
      logs: 'journal',
      install: async (plan) => void calls.push(plan),
      uninstall: async () => {},
      state: async () => 'running',
      start: async () => {},
      updateDir: '/tmp/x',
      startUpdate: async () => {},
      endUpdate: async () => {},
    };
  }
  async function go2rtcHere(): Promise<string> {
    const d = await tempDir();
    await writeFile(join(d, process.platform === 'win32' ? 'go2rtc.exe' : 'go2rtc'), '');
    return join(d, process.platform === 'win32' ? 'printhub-agent.exe' : 'printhub-agent');
  }

  it('keeps the installed hub, key and name when none are given (an update from a newer zip)', async () => {
    const d = await tempDir();
    const config = join(d, 'agent.json');
    await writeFile(config, configJson({ hubUrl: 'https://hub.example/', agentKey: KEY, displayName: 'Shop PC' }));
    const calls: { hubUrl: string; agentKey: string; displayName?: string }[] = [];
    const out: string[] = [];
    const code = await installCommand([], {
      configPath: config,
      manager: manager(calls),
      isSea: true,
      execPath: await go2rtcHere(),
      fetch: async () => ({ ok: true, status: 200 }),
      out: (s) => out.push(s),
      err: () => {},
      prompt: async () => null,
    });
    expect(code).toBe(0);
    expect(calls[0]).toMatchObject({ hubUrl: 'https://hub.example/', agentKey: KEY, displayName: 'Shop PC' });
    expect(out.join('')).toContain('Keeping the installed hub and key');
    expect(out.join('')).not.toContain(KEY);
  });

  it('takes the key from PRINTHUB_AGENT_KEY (the Windows setup) and asks for nothing', async () => {
    const calls: { agentKey: string }[] = [];
    const asked: string[] = [];
    const code = await installCommand(['--hub', 'https://hub.example/'], {
      configPath: join(await tempDir(), 'agent.json'),
      manager: manager(calls),
      isSea: true,
      execPath: await go2rtcHere(),
      fetch: async () => ({ ok: true, status: 200 }),
      out: () => {},
      err: () => {},
      env: { PRINTHUB_AGENT_KEY: KEY },
      prompt: async (q) => (asked.push(q), null),
    });
    expect(code).toBe(0);
    expect(calls[0]!.agentKey).toBe(KEY);
    expect(asked).toEqual([]);
  });

  it('asks for the hub and the key (hidden) on a terminal when there is no config', async () => {
    const calls: { hubUrl: string; agentKey: string }[] = [];
    const asked: [string, boolean][] = [];
    const answers = ['https://hub.example/', KEY];
    const code = await installCommand([], {
      configPath: join(await tempDir(), 'agent.json'),
      manager: manager(calls),
      isSea: true,
      execPath: await go2rtcHere(),
      fetch: async () => ({ ok: true, status: 200 }),
      out: () => {},
      err: () => {},
      env: {},
      prompt: async (q, { secret }) => (asked.push([q, secret]), answers.shift() ?? null),
    });
    expect(code).toBe(0);
    expect(asked.map(([, secret]) => secret)).toEqual([false, true]);
    expect(calls[0]).toMatchObject({ hubUrl: 'https://hub.example/', agentKey: KEY });
  });

  it('keeps the installed display name when a new hub and key are given', async () => {
    const d = await tempDir();
    const config = join(d, 'agent.json');
    await writeFile(config, configJson({ hubUrl: 'https://old.example/', agentKey: KEY, displayName: 'Shop PC' }));
    const calls: { hubUrl: string; displayName?: string }[] = [];
    const code = await installCommand(['--hub', 'https://new.example/', '--key', KEY], {
      configPath: config,
      manager: manager(calls),
      isSea: true,
      execPath: await go2rtcHere(),
      fetch: async () => ({ ok: true, status: 200 }),
      out: () => {},
      err: () => {},
      prompt: async () => null,
    });
    expect(code).toBe(0);
    expect(calls[0]).toMatchObject({ hubUrl: 'https://new.example/', displayName: 'Shop PC' });
  });

  it('--no-prompt never asks, even on a terminal (the setup runs it on a hidden console)', async () => {
    const asked: string[] = [];
    const code = await installCommand(['--no-prompt', '--hub', 'https://hub.example/'], {
      configPath: join(await tempDir(), 'agent.json'),
      manager: manager([]),
      isSea: true,
      env: {},
      out: () => {},
      err: () => {},
      prompt: async (q) => (asked.push(q), KEY),
    });
    expect(code).toBe(64);
    expect(asked).toEqual([]);
  });

  it('without a terminal or a config, says what is needed (exit 64)', async () => {
    const err: string[] = [];
    const code = await installCommand([], {
      configPath: join(await tempDir(), 'agent.json'),
      manager: manager([]),
      isSea: true,
      env: {},
      out: () => {},
      err: (s) => err.push(s),
      prompt: async () => null,
    });
    expect(code).toBe(64);
    expect(err.join('')).toContain('--hub <url> and --key <pha_…> are required');
  });
});
