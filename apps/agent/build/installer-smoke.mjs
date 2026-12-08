// CI smoke test of the Windows setup (agent.yml):
//   node apps/agent/build/installer-smoke.mjs <printhub-agent-windows-x64-setup.exe>
//
//   1. run the setup unattended against a hub: the agent must connect
//   2. run it again with no address or key (an update): it keeps the installed ones and connects again
//   3. uninstall through the setup's uninstaller: the service and the config must be gone
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { dumpLogs, sh, startHub, waitFor } from './smoke-lib.mjs';

const setup = process.argv[2];
if (!setup) throw new Error('usage: installer-smoke.mjs <setup.exe>');
const installDir = join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Printhub Agent');
const config = join(process.env.ProgramData ?? 'C:\\ProgramData', 'Printhub Agent', 'agent.json');
const quiet = ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/SP-'];
const runSetup = (exe, args, opts = {}) => sh(exe, args, { detached: true, timeoutMs: 5 * 60_000, ...opts });

const hub = await startHub(18083);
let installed = false;
try {
  const { agent, key } = await hub.api('POST', '/api/admin/agents', { name: 'CI setup' });
  const connected = async () => (await hub.agent(agent.id))?.connected === true;

  // Unattended with no key and nothing installed: the setup must stop with an error, not wait on a dialog.
  const { PRINTHUB_AGENT_KEY: _, ...noKey } = process.env;
  let refused = false;
  try {
    runSetup(setup, [...quiet, `/HUB=${hub.url}`, '/LOG=setup-0.log'], { env: noKey, timeoutMs: 60_000 });
  } catch (err) {
    if (/timed out/.test(err.message)) throw err;
    refused = true;
  }
  if (!refused) throw new Error('the setup installed without a key');
  console.log('setup without a key: refused');

  // The key goes in through the environment, as the setup documents: never as an argument.
  runSetup(setup, [...quiet, `/HUB=${hub.url}`, '/LOG=setup-1.log'], { env: { ...process.env, PRINTHUB_AGENT_KEY: key } });
  installed = true;
  console.log(`setup: connected after ${await waitFor('the agent to connect', 60_000, connected)} ms`);

  runSetup(setup, [...quiet, '/LOG=setup-2.log']);
  await waitFor('the hub to see the agent drop during the update', 30_000, async () => !(await connected())).catch(() => {});
  console.log(`setup again (keeping the config): connected after ${await waitFor('the agent to reconnect', 60_000, connected)} ms`);

  runSetup(join(installDir, 'unins000.exe'), [...quiet]);
  installed = false;
  await waitFor('the uninstaller to finish', 60_000, async () => !existsSync(join(installDir, 'printhub-agent.exe')));
  const state = sh('sc.exe', ['query', 'PrinthubAgent'], { allowFail: true });
  if (/RUNNING|STOPPED/.test(state)) throw new Error('the uninstaller left the service behind');
  if (existsSync(config)) throw new Error('the uninstaller left the config (and its key) behind');
  console.log('uninstalled: service and config gone');
} catch (err) {
  console.error(`SETUP SMOKE TEST FAILED: ${err instanceof Error ? err.message : String(err)}`);
  dumpLogs();
  for (const f of ['setup-0.log', 'setup-1.log', 'setup-2.log']) if (existsSync(f)) console.error(sh('powershell', ['-Command', `Get-Content -Tail 60 ${f}`], { allowFail: true }));
  console.error(sh('powershell', ['-Command', "Get-Process | Where-Object { $_.Name -match 'setup|printhub|unins|cmd' } | Format-Table Id,Name,StartTime -AutoSize | Out-String"], { allowFail: true }));
  process.exitCode = 1;
} finally {
  if (installed && existsSync(join(installDir, 'unins000.exe'))) runSetup(join(installDir, 'unins000.exe'), [...quiet], { allowFail: true });
  await hub.stop();
}
