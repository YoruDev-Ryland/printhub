// CI service smoke test (agent.yml), run after build:exe on each OS (see smoke-lib.mjs for what it needs).
//
//   1. start a hub (simulators on) and create an agent through the API
//   2. unzip the release zip and `install` it against that hub; wait until the hub shows it connected
//   3. kill the agent process (kill -9 / taskkill /F): it must be connected again within 20 s
//   4. `uninstall --purge`
import { join } from 'node:path';
import { dumpLogs, exeIn, root, sh, startHub, unpack, waitFor, win, zipIn } from './smoke-lib.mjs';
import { rmSync } from 'node:fs';

const agentPid = () => {
  if (process.platform === 'linux') return Number(sh('systemctl', ['show', '--property=MainPID', '--value', 'printhub-agent.service']).trim()) || null;
  if (process.platform === 'darwin') return Number(/^\s*pid = (\d+)/m.exec(sh('launchctl', ['print', 'system/com.printhub.agent'], { root: true, allowFail: true }))?.[1]) || null;
  return null;
};

const hub = await startHub(18080);
let installed = false;
let exe = '';
let unpacked = '';
try {
  const { agent, key } = await hub.api('POST', '/api/admin/agents', { name: `CI ${process.platform}-${process.arch}` });
  const connected = async () => (await hub.agent(agent.id))?.connected === true;

  // 2. install from the release zip
  unpacked = unpack(zipIn(join(root, 'dist')));
  exe = exeIn(unpacked);
  console.log(sh(exe, ['--version']).trim());
  sh(exe, ['install', '--hub', hub.url, '--key', key, '--name', 'CI smoke test'], { root: true });
  installed = true;
  console.log(`installed; connected after ${await waitFor('the agent to connect', 60_000, connected)} ms`);
  console.log(sh(exe, ['status'], { root: true, allowFail: true }));
  const listed = await hub.agent(agent.id);
  if (listed.canUpdate !== true) throw new Error('the installed agent does not announce that it can update itself');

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
  dumpLogs();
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
  await hub.stop();
  if (unpacked) rmSync(unpacked, { recursive: true, force: true, maxRetries: 5 });
}
