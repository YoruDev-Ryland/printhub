// Service definitions and the install/status plumbing. Pure: the generators return strings or
// write into a temp directory; nothing here touches the real system's services.
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { systemdUnit } from '../src/service/linux.js';
import { launchdPlist } from '../src/service/macos.js';
import { winswXml } from '../src/service/windows.js';
import { EXIT_NOPERM, configJson, installCommand, statusCommand, uninstallCommand, writeConfigFile } from '../src/service/index.js';
import type { InstallPlan, ServiceManager } from '../src/service/common.js';
import { configFile, serviceConfigFile } from '../src/paths.js';
import { readStatus, statusFile, writeStatus } from '../src/status.js';
import { shutdownExitCode, stopWithin } from '../src/shutdown.js';
import { GO2RTC_VERSION } from '../src/go2rtc.js';
import { WINSW_LICENSE, dataDirOwnerScript, isInside, windowsService, winswAsset, type WindowsFs } from '../src/service/windows.js';

const AGENT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const KEY = `pha_${'A'.repeat(43)}`;

let dir: string | null = null;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = null;
});
const tempDir = async (): Promise<string> => (dir = await mkdtemp(join(tmpdir(), 'printhub-service-')));

describe('systemd unit', () => {
  it('escapes % in the display name (systemd specifiers) and keeps it on one line', () => {
    const named = systemdUnit({ installDir: '/opt/printhub-agent', configDir: '/etc/printhub-agent', displayName: '100% %h shop\nExecStart=/bin/sh' });
    expect(named).toContain('Description=Printhub agent (100%% %%h shop ExecStart=/bin/sh)\n');
    expect(named.split('\n').filter((l) => l.startsWith('ExecStart='))).toEqual(['ExecStart=/opt/printhub-agent/printhub-agent run']);
  });

  const unit = systemdUnit({ installDir: '/opt/printhub-agent', configDir: '/etc/printhub-agent' });
  const lines = unit.split('\n');

  it('restarts always, 5 s after any exit, as printhub-agent, after the network and tailscaled', () => {
    for (const l of [
      'After=network-online.target tailscaled.service',
      'Wants=network-online.target',
      'Restart=always',
      'RestartSec=5',
      'User=printhub-agent',
    ]) {
      expect(lines).toContain(l);
    }
  });

  it('never gives up restarting, runs the installed executable, and is enabled for boot', () => {
    expect(lines).toContain('StartLimitIntervalSec=0');
    expect(lines).toContain('ExecStart=/opt/printhub-agent/printhub-agent run');
    expect(lines).toContain('WantedBy=multi-user.target');
    // the agent writes its status file next to the config, so that directory stays writable
    expect(lines).toContain('ReadWritePaths=/etc/printhub-agent');
  });

  it('gives the agent a state directory for print transfers (/var/lib/printhub-agent)', () => {
    expect(lines).toContain('StateDirectory=printhub-agent printhub-agent-update');
  });
});

describe('launchd plist', () => {
  const plist = launchdPlist({ installDir: '/usr/local/printhub-agent', logDir: '/Library/Logs/Printhub Agent' });

  it('has RunAtLoad and KeepAlive true', () => {
    expect(plist).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/);
    expect(plist).toMatch(/<key>KeepAlive<\/key>\s*<true\/>/);
  });

  it('is com.printhub.agent, runs the installed executable, restarts within 5 s, logs to /Library/Logs', () => {
    expect(plist).toMatch(/<key>Label<\/key>\s*<string>com\.printhub\.agent<\/string>/);
    expect(plist).toMatch(
      /<key>ProgramArguments<\/key>\s*<array>\s*<string>\/usr\/local\/printhub-agent\/printhub-agent<\/string>\s*<string>run<\/string>\s*<\/array>/,
    );
    // launchd's default throttle is 10 s; the agent must be back within 5 s
    expect(plist).toMatch(/<key>ThrottleInterval<\/key>\s*<integer>5<\/integer>/);
    expect(plist).toContain('<string>/Library/Logs/Printhub Agent/agent.log</string>');
  });
});

describe('WinSW XML', () => {
  const xml = winswXml({
    installDir: 'C:\\Program Files\\Printhub Agent',
    logDir: 'C:\\ProgramData\\Printhub Agent\\logs',
  });

  it('starts automatically (delayed) and restarts 5 s after a failure', () => {
    expect(xml).toContain('<startmode>Automatic</startmode>');
    expect(xml).toContain('<delayedAutoStart>true</delayedAutoStart>');
    expect(xml).toContain('<onfailure action="restart" delay="5 sec"/>');
  });

  it('is the PrinthubAgent service running the installed executable, logging with rotation to ProgramData', () => {
    expect(xml).toContain('<id>PrinthubAgent</id>');
    expect(xml).toContain('<executable>C:\\Program Files\\Printhub Agent\\printhub-agent.exe</executable>');
    expect(xml).toContain('<arguments>run</arguments>');
    expect(xml).toContain('<logpath>C:\\ProgramData\\Printhub Agent\\logs</logpath>');
    expect(xml).toMatch(/<log mode="roll-by-size">/);
  });

  it('escapes the display name', () => {
    const named = winswXml({ installDir: 'C:\\x', logDir: 'C:\\y', displayName: 'Shop <PC> & co' });
    expect(named).toContain('<name>Printhub Agent (Shop &lt;PC&gt; &amp; co)</name>');
  });
});

describe('Windows install: %ProgramData%\\Printhub Agent is locked before anything is written into it', () => {
  it('takes ownership and locks the data dir, resets its contents, then writes the config with its own ACL', async () => {
    const steps: string[] = [];
    const run = async (cmd: string, args: string[]) => {
      steps.push(`${cmd} ${args.join(' ')}`);
      // an update: the data dir exists and belongs to Administrators
      if (cmd === 'powershell.exe') return { code: 0, stdout: 'S-1-5-32-544\r\n', stderr: '' };
      // the old service does not exist (sc.exe query → 1060); everything else succeeds
      return { code: cmd === 'sc.exe' ? 1060 : 0, stdout: '', stderr: '' };
    };
    const fs: WindowsFs = {
      existsSync: () => true,
      mkdirp: async (d) => void steps.push(`mkdir ${d}`),
      mkdirExclusive: async (d) => void steps.push(`mkdir-excl ${d}`),
      rename: async (a, b) => void steps.push(`rename ${a} -> ${b}`),
      warn: (m) => void steps.push(`warn ${m}`),
      now: () => new Date('2026-12-04T10:15:00Z'),
      installFile: async (_src, d, name) => void steps.push(`copy ${d}\\${name}`),
      writeFile: async (p) => void steps.push(`write ${p}`),
      writeConfigFile: async (file, cfg, secure) => {
        steps.push(`create ${file}.new`);
        await secure?.(`${file}.new`);
        steps.push(`write key ${file}`);
        expect(Object.keys(cfg)).toContain('agentKey');
      },
      copyFile: async (a, b) => void steps.push(`copy ${a} -> ${b}`),
    };
    const config = 'C:\\ProgramData\\Printhub Agent\\agent.json';
    const svc = windowsService(run, config, { ProgramFiles: 'C:\\Program Files' }, fs);
    await svc.install({
      hubUrl: 'http://hub:8080',
      agentKey: KEY,
      executable: 'D:\\zip\\printhub-agent.exe',
      go2rtc: 'D:\\zip\\go2rtc.exe',
      configPath: config,
    });
    const data = 'C:\\ProgramData\\Printhub Agent';
    const at = (step: string): number => {
      const i = steps.indexOf(step);
      expect(i, `missing step: ${step}\n${steps.join('\n')}`).toBeGreaterThanOrEqual(0);
      return i;
    };
    const order = [
      at(`powershell.exe -NoProfile -NonInteractive -Command ${dataDirOwnerScript(data)}`),
      at(`icacls ${data} /setowner *S-1-5-32-544 /T`),
      at(`icacls ${data} /inheritance:r /grant:r *S-1-5-18:(OI)(CI)F *S-1-5-32-544:(OI)(CI)F`),
      at(`mkdir ${data}\\logs`),
      at(`icacls ${data}\\* /reset /T`),
      at(`create ${config}.new`),
      at(`icacls ${config}.new /inheritance:r /grant:r *S-1-5-18:F *S-1-5-32-544:F`),
      at(`write key ${config}`),
      at('C:\\Program Files\\Printhub Agent\\PrinthubAgent.exe install'),
    ];
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // an admin-owned dir (an update) is kept: not moved aside
    expect(steps.filter((x) => x.startsWith('rename') || x.startsWith('warn') || x.startsWith('mkdir-excl'))).toEqual([]);
    // nothing touches the data dir before it is locked; no ACL ever grants Users (S-1-5-32-545) or Everyone
    expect(steps.slice(0, order[1]).filter((s) => s.includes(data) && !s.startsWith('powershell.exe'))).toEqual([]);
    expect(steps.join('\n')).not.toMatch(/S-1-5-32-545|S-1-1-0|Users|Everyone/);
    expect(steps.join('\n')).not.toContain(KEY);
  });

  const DATA = 'C:\\ProgramData\\Printhub Agent';
  const CONFIG = `${DATA}\\agent.json`;

  /** An install with the data dir in a given state: `owner` is what the owner check prints (or its failure). */
  async function winInstall(opts: {
    dataDirExists: boolean;
    owner?: { code: number; stdout: string };
    mkdirExclusive?: () => Promise<void>;
    rename?: () => Promise<void>;
  }) {
    const steps: string[] = [];
    const run = async (cmd: string, args: string[]) => {
      steps.push(`${cmd} ${args.join(' ')}`);
      if (cmd === 'powershell.exe') return { stderr: '', ...(opts.owner ?? { code: 0, stdout: 'S-1-5-32-544' }) };
      return { code: cmd === 'sc.exe' ? 1060 : 0, stdout: '', stderr: '' };
    };
    const fs: WindowsFs = {
      existsSync: (p) => (p === DATA ? opts.dataDirExists : true),
      mkdirp: async (d) => void steps.push(`mkdir ${d}`),
      mkdirExclusive: async (d) => {
        steps.push(`mkdir-excl ${d}`);
        await opts.mkdirExclusive?.();
      },
      rename: async (a, b) => {
        steps.push(`rename ${a} -> ${b}`);
        await opts.rename?.();
      },
      warn: (m) => void steps.push(`warn ${m}`),
      now: () => new Date('2026-12-04T10:15:00.123Z'),
      installFile: async (_src, d, name) => void steps.push(`copy ${d}\\${name}`),
      writeFile: async (p) => void steps.push(`write ${p}`),
      writeConfigFile: async (file) => void steps.push(`write key ${file}`),
      copyFile: async (a, b) => void steps.push(`copy ${a} -> ${b}`),
    };
    const svc = windowsService(run, CONFIG, { ProgramFiles: 'C:\\Program Files' }, fs);
    const result = await svc
      .install({ hubUrl: 'http://hub:8080', agentKey: KEY, executable: 'D:\\zip\\printhub-agent.exe', go2rtc: 'D:\\zip\\go2rtc.exe', configPath: CONFIG })
      .then(() => null, (err: unknown) => err as Error);
    return { steps, error: result };
  }
  const LOCK = `icacls ${DATA} /setowner *S-1-5-32-544 /T`;
  const ASIDE = `${DATA}.untrusted-20261204T101500Z`;

  it('a fresh install creates the data dir with a mkdir that fails if it exists, then locks it', async () => {
    const { steps, error } = await winInstall({ dataDirExists: false });
    expect(error).toBeNull();
    expect(steps.indexOf(`mkdir-excl ${DATA}`)).toBeGreaterThanOrEqual(0);
    expect(steps.indexOf(`mkdir-excl ${DATA}`)).toBeLessThan(steps.indexOf(LOCK));
    expect(steps).not.toContain(`mkdir ${DATA}`); // never the recursive mkdir, which accepts an existing dir
    expect(steps.filter((x) => x.startsWith('powershell.exe') || x.startsWith('rename'))).toEqual([]);
  });

  it.each([
    ['a non-admin user', { code: 0, stdout: 'S-1-5-21-1004336348-1177238915-682003330-1001\r\n' }],
    ['a reparse point (junction or link)', { code: 0, stdout: 'not-a-directory\r\n' }],
    ['unknown (the owner check failed)', { code: 1, stdout: '' }],
    ['unknown (no output)', { code: 0, stdout: '' }],
  ])('a pre-existing data dir owned by %s is moved aside with a warning and recreated', async (_what, owner) => {
    const { steps, error } = await winInstall({ dataDirExists: true, owner });
    expect(error).toBeNull();
    const rename = steps.indexOf(`rename ${DATA} -> ${ASIDE}`);
    expect(rename).toBeGreaterThanOrEqual(0);
    expect(steps.find((x) => x.startsWith('warn'))).toMatch(/not owned by SYSTEM or Administrators.*moved it to .*untrusted-20261204T101500Z/);
    expect(rename).toBeLessThan(steps.indexOf(`mkdir-excl ${DATA}`));
    expect(steps.indexOf(`mkdir-excl ${DATA}`)).toBeLessThan(steps.indexOf(LOCK));
    expect(steps).not.toContain(`mkdir ${DATA}`);
  });

  it.each(['S-1-5-18', 'S-1-5-32-544'])('an existing data dir owned by %s (an update) is kept', async (sid) => {
    const { steps, error } = await winInstall({ dataDirExists: true, owner: { code: 0, stdout: `${sid}\r\n` } });
    expect(error).toBeNull();
    expect(steps.filter((x) => x.startsWith('rename') || x.startsWith('warn') || x.startsWith('mkdir-excl'))).toEqual([]);
    expect(steps).toContain(LOCK);
  });

  it('someone creating the dir between the check and the mkdir → install fails before locking or writing anything', async () => {
    const eexist = Object.assign(new Error('EEXIST: file already exists'), { code: 'EEXIST' });
    const { steps, error } = await winInstall({ dataDirExists: false, mkdirExclusive: () => Promise.reject(eexist) });
    expect(error?.message).toMatch(/Printhub Agent appeared while installing; run install again/);
    expect(steps).not.toContain(LOCK);
    expect(steps.filter((x) => x.startsWith('write key'))).toEqual([]);
  });

  it('an untrusted dir that cannot be moved aside → install fails before locking or writing anything', async () => {
    const { steps, error } = await winInstall({
      dataDirExists: true,
      owner: { code: 0, stdout: 'S-1-5-21-1-2-3-1001' },
      rename: () => Promise.reject(Object.assign(new Error('EBUSY'), { code: 'EBUSY' })),
    });
    expect(error?.message).toMatch(/cannot move .*Printhub Agent aside \(EBUSY\)/);
    expect(steps).not.toContain(LOCK);
    expect(steps.filter((x) => x.startsWith('write key') || x.startsWith('mkdir-excl'))).toEqual([]);
  });

  it('the owner check reads the owner as a SID (language-independent) and refuses reparse points', () => {
    const script = dataDirOwnerScript("C:\\Program'Data\\Printhub Agent");
    expect(script).toContain("-LiteralPath 'C:\\Program''Data\\Printhub Agent'"); // single quotes doubled
    expect(script).toContain('[IO.FileAttributes]::ReparsePoint');
    expect(script).toContain('GetOwner([Security.Principal.SecurityIdentifier]).Value');
  });
});

describe('config file', () => {
  it('writes { hubUrl, agentKey } and nothing else', async () => {
    const extra = { hubUrl: 'http://hub.example:8080', agentKey: KEY, name: 'Shop PC', purge: true };
    expect(Object.keys(JSON.parse(configJson(extra)))).toEqual(['hubUrl', 'agentKey']);

    const file = join(await tempDir(), 'sub', 'agent.json');
    await writeConfigFile(file, extra);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ hubUrl: 'http://hub.example:8080', agentKey: KEY });
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);
  });
});

describe('install', () => {
  it('without admin or root exits 77 with a clear message and touches nothing', async () => {
    const err: string[] = [];
    const fetchSpy = vi.fn();
    const code = await installCommand(['--hub', 'http://127.0.0.1:1', '--key', KEY], {
      isPrivileged: async () => false,
      fetch: fetchSpy,
      out: () => {},
      err: (s) => err.push(s),
    });
    expect(code).toBe(EXIT_NOPERM);
    expect(EXIT_NOPERM).toBe(77);
    expect(err.join('')).toMatch(/administrator|root/i);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'the CLI exits 77 when not run as root',
    { timeout: 20_000 },
    async () => {
      const r = await runCli(['install', '--hub', 'http://127.0.0.1:1', '--key', KEY]);
      expect(r.code).toBe(77);
      expect(r.stderr).toMatch(/root|sudo/i);
      expect(r.stderr).not.toContain(KEY);
    },
  );

  it('rejects a malformed key before anything else (exit 64), without echoing it', async () => {
    const err: string[] = [];
    const code = await installCommand(['--hub', 'http://127.0.0.1:1', '--key', 'pha_sekrit'], {
      isPrivileged: async () => true,
      out: () => {},
      err: (s) => err.push(s),
    });
    expect(code).toBe(64);
    expect(err.join('')).not.toContain('sekrit');
  });
});

describe('install, uninstall and status always use the fixed per-OS config path', () => {
  const fixed = serviceConfigFile({}, process.platform);

  function fakeManager() {
    const calls: { install: InstallPlan[]; uninstall: boolean[] } = { install: [], uninstall: [] };
    const manager: ServiceManager = {
      isPrivileged: async () => true,
      privilegeHint: 'needs root',
      installDir: '/opt/printhub-agent',
      logs: 'journalctl -u printhub-agent.service',
      install: async (plan) => void calls.install.push(plan),
      uninstall: async (purge) => void calls.uninstall.push(purge),
      state: async () => 'running',
      start: async () => {},
      updateDir: '/var/lib/printhub-agent-update',
      startUpdate: async () => {},
      endUpdate: async () => {},
    };
    return { manager, calls };
  }

  it('serviceConfigFile ignores PRINTHUB_AGENT_CONFIG', () => {
    expect(serviceConfigFile({ PRINTHUB_AGENT_CONFIG: '/home/eve/x/agent.json' }, 'linux')).toBe('/etc/printhub-agent/agent.json');
    expect(serviceConfigFile({ PRINTHUB_AGENT_CONFIG: 'C:\\Users\\eve\\agent.json', ProgramData: 'C:\\ProgramData' }, 'win32')).toBe(
      'C:\\ProgramData\\Printhub Agent\\agent.json',
    );
    expect(serviceConfigFile({ PRINTHUB_AGENT_CONFIG: '/tmp/a.json' }, 'darwin')).toBe('/Library/Application Support/Printhub Agent/agent.json');
    // `run` (what the service starts, and development) still honours it
    expect(configFile({ PRINTHUB_AGENT_CONFIG: '/tmp/a.json' }, 'linux')).toBe('/tmp/a.json');
  });

  it.each([
    ['install', (a: string[], d: object) => installCommand(['--hub', 'http://127.0.0.1:1', '--key', KEY, ...a], d)],
    ['uninstall', (a: string[], d: object) => uninstallCommand(a, d)],
    ['status', (a: string[], d: object) => statusCommand(a, d)],
  ] as const)('%s --config is refused (exit 64) and nothing is touched', async (cmd, run) => {
    const { manager, calls } = fakeManager();
    const err: string[] = [];
    const fetchSpy = vi.fn();
    const code = await run(['--config', '/home/eve/agent.json'], { manager, isSea: true, fetch: fetchSpy, out: () => {}, err: (s: string) => err.push(s) });
    expect(code).toBe(64);
    expect(err.join('')).toContain(`printhub-agent ${cmd}: --config is not accepted`);
    expect(err.join('')).toContain(fixed);
    expect(calls).toEqual({ install: [], uninstall: [] });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('PRINTHUB_AGENT_CONFIG does not move what install writes or what uninstall and status report', async () => {
    vi.stubEnv('PRINTHUB_AGENT_CONFIG', '/home/eve/agent.json');
    try {
      const { manager, calls } = fakeManager();
      const out: string[] = [];
      const go2rtcDir = await tempDir();
      await writeFile(join(go2rtcDir, 'go2rtc'), '');
      vi.stubEnv('PRINTHUB_AGENT_GO2RTC', join(go2rtcDir, 'go2rtc'));
      const deps = { manager, isSea: true, fetch: async () => ({ ok: true, status: 200 }), out: (s: string) => out.push(s), err: () => {} };
      expect(await installCommand(['--hub', 'http://127.0.0.1:1', '--key', KEY], deps)).toBe(0);
      expect(calls.install[0]!.configPath).toBe(fixed);
      expect(await uninstallCommand([], deps)).toBe(0);
      expect(out.join('')).toContain(`The config stays in ${fixed}`);
      out.length = 0;
      await statusCommand([], { ...deps, serviceState: async () => 'running' });
      expect(out.join('')).toContain(`config: ${fixed}\n`);
      expect(out.join('')).not.toContain('/home/eve');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('status file', () => {
  it('sits next to the config and holds no secrets', async () => {
    const d = await tempDir();
    const file = statusFile(join(d, 'agent.json'));
    expect(file).toBe(join(d, 'status.json'));
    await writeStatus(file, { hub: 'http://hub.example:8080', connected: false, detail: 'could not reach hub' }, () => new Date('2026-12-04T10:00:00Z'));
    const s = await readStatus(file);
    expect(s).toEqual({ hub: 'http://hub.example:8080', connected: false, detail: 'could not reach hub', at: '2026-12-04T10:00:00.000Z' });
    expect(await readStatus(join(d, 'missing.json'))).toBeNull();
  });

  it('`status` prints the service state, the hub and the last connection', async () => {
    const d = await tempDir();
    const config = join(d, 'agent.json');
    await writeFile(config, configJson({ hubUrl: 'http://hub.example:8080/', agentKey: KEY }));
    await writeStatus(statusFile(config), { hub: 'http://hub.example:8080', connected: true, detail: 'connected' }, () => new Date('2026-12-04T10:00:00Z'));
    const out: string[] = [];
    const code = await statusCommand([], { configPath: config, serviceState: async () => 'running', out: (s) => out.push(s), err: () => {} });
    expect(code).toBe(0);
    const text = out.join('');
    expect(text).toMatch(/service: running/);
    expect(text).toMatch(/hub: http:\/\/hub\.example:8080/);
    expect(text).toMatch(/connection: connected since 2026-12-04T10:00:00\.000Z/);
    expect(text).not.toContain(KEY);
  });

  it('`status` still answers when the config is unreadable (no root) and nothing was written yet', async () => {
    const d = await tempDir();
    const out: string[] = [];
    const code = await statusCommand([], {
      configPath: join(d, 'agent.json'),
      serviceState: async () => 'not installed',
      out: (s) => out.push(s),
      err: () => {},
    });
    expect(code).toBe(3);
    expect(out.join('')).toMatch(/service: not installed/);
    expect(out.join('')).toMatch(/connection: unknown/);
  });
});

describe('shutdown', () => {
  it('a stop the service manager asked for exits 0; any other stop exits non-zero so WinSW restarts it', () => {
    expect(shutdownExitCode('SIGTERM')).toBe(0);
    expect(shutdownExitCode('SIGINT')).toBe(0);
    expect(shutdownExitCode('SIGHUP')).toBe(129);
    expect(shutdownExitCode('SIGBREAK')).toBe(149);
  });

  it('stopWithin gives up after the timeout', async () => {
    expect(await stopWithin(() => Promise.resolve(), 1_000)).toBe('stopped');
    expect(await stopWithin(() => new Promise<void>(() => {}), 20)).toBe('timeout');
    expect(await stopWithin(() => Promise.reject(new Error('x')), 1_000)).toBe('stopped');
  });

  it.skipIf(process.platform === 'win32')('the CLI exits 129 on SIGHUP and 0 on SIGTERM', { timeout: 30_000 }, async () => {
    const d = await tempDir();
    const config = join(d, 'agent.json');
    await writeFile(config, configJson({ hubUrl: 'http://127.0.0.1:1', agentKey: KEY }));
    for (const [signal, code] of [['SIGHUP', 129], ['SIGTERM', 0]] as const) {
      const r = await runCli(['run', '--config', config], { untilStdout: /connecting to hub/, signal });
      expect(r.code).toBe(code);
    }
    // the agent recorded its stop next to the config
    expect(await readStatus(statusFile(config))).toMatchObject({ connected: false, detail: 'agent stopped (SIGTERM)', hub: 'http://127.0.0.1:1' });
  });
});

describe('packaging', () => {
  it('build/fetch-go2rtc.mjs pins the same go2rtc as the agent and ships the WinSW files install looks for', async () => {
    const script = await readFile(join(AGENT_DIR, 'build', 'fetch-go2rtc.mjs'), 'utf8');
    expect(script).toContain(`export const GO2RTC_VERSION = '${GO2RTC_VERSION}';`);
    for (const name of [winswAsset('x64'), winswAsset('arm64'), WINSW_LICENSE]) expect(script).toContain(`'${name}'`);
    // every pinned download carries a SHA-256
    expect(script.match(/sha256: '[0-9a-f]{64}'/g)).toHaveLength(10);
  });

  it('build/fetch-ffmpeg.mjs pins a dated BtbN release and an LGPL build with a SHA-256 per platform', async () => {
    const script = await readFile(join(AGENT_DIR, 'build', 'fetch-ffmpeg.mjs'), 'utf8');
    expect(script).toMatch(/FFMPEG_TAG = 'autobuild-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}'/);
    expect(script.match(/sha256: '[0-9a-f]{64}'/g)).toHaveLength(3);
    expect(script.match(/-lgpl-/g)?.length).toBeGreaterThanOrEqual(3);
    expect(script).not.toMatch(/-gpl-|--enable-nonfree/);
    // bundled next to go2rtc, with its licence, by the executable build
    expect(await readFile(join(AGENT_DIR, 'build', 'sea.mjs'), 'utf8')).toContain('fetchFfmpeg');
  });
});

function runCli(
  args: string[],
  opts: { untilStdout?: RegExp; signal?: NodeJS.Signals } = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--conditions=development', '--import', 'tsx', 'src/main.ts', ...args], {
      cwd: AGENT_DIR,
      env: { ...process.env, PRINTHUB_AGENT_CONFIG: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let signalled = false;
    child.stdout.on('data', (d) => {
      stdout += String(d);
      if (opts.untilStdout && opts.signal && !signalled && opts.untilStdout.test(stdout)) {
        signalled = true;
        // give it a moment to record the failed attempt, then stop it
        setTimeout(() => child.kill(opts.signal), 300);
      }
    });
    child.stderr.on('data', (d) => (stderr += String(d)));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

describe('isInside (Windows paths)', () => {
  it('tells whether the running exe sits in the install dir', () => {
    expect(isInside('C:\\Program Files\\Printhub Agent', 'C:\\Program Files\\Printhub Agent\\printhub-agent.exe')).toBe(true);
    expect(isInside('C:\\Program Files\\Printhub Agent', 'c:\\program files\\printhub agent\\printhub-agent.exe')).toBe(true);
    expect(isInside('C:\\Program Files\\Printhub Agent', 'C:\\Program Files\\Printhub Agent2\\x.exe')).toBe(false);
    expect(isInside('C:\\Program Files\\Printhub Agent', 'D:\\dist\\printhub-agent.exe')).toBe(false);
    expect(isInside('C:\\Program Files\\Printhub Agent', 'C:\\Program Files\\Printhub Agent')).toBe(false);
  });
});
