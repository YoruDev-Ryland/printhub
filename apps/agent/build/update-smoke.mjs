// CI update smoke test (agent.yml): the whole self-update, on each OS, with two throwaway builds that trust a
// throwaway key (never a release key):
//
//   node apps/agent/build/update-smoke.mjs --base <dist of build A> --next <dist of build B> --key <test key .pem>
//
//   1. serve build B's zip with a manifest signed by the test key, and start a hub that looks for releases there
//   2. install build A as the service; it connects and announces that it can update itself
//   3. the hub offers B; ask it to update: the agent downloads and checks B, the OS runs apply-update, and the
//      agent must come back connected as B, and say so
//   4. `uninstall --purge`
import { createServer } from 'node:http';
import { readFileSync, rmSync } from 'node:fs';
import { basename } from 'node:path';
import { manifestText, signText } from './release-manifest.mjs';
import { dumpLogs, exeIn, sh, startHub, unpack, waitFor, zipIn } from './smoke-lib.mjs';

const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0 || !process.argv[i + 1]) throw new Error(`--${name} is required`);
  return process.argv[i + 1];
};
const RELEASES = 18081;
const nextZip = zipIn(arg('next'));
const nextName = basename(nextZip);
const nextData = readFileSync(nextZip);
const nextExe = unpack(nextZip);
const nextVersion = sh(exeIn(nextExe), ['--version']).trim();
rmSync(nextExe, { recursive: true, force: true, maxRetries: 5 });

// 1. the release
const manifest = manifestText(nextVersion, [{ name: nextName, data: nextData, url: `http://127.0.0.1:${RELEASES}/${nextName}` }]);
const files = {
  '/agent-manifest.json': Buffer.from(manifest),
  '/agent-manifest.json.sig': Buffer.from(`${signText(manifest, readFileSync(arg('key'), 'utf8'))}\n`),
  [`/${nextName}`]: nextData,
};
const releases = createServer((req, res) => {
  const body = files[req.url ?? ''];
  res.writeHead(body ? 200 : 404, { 'content-length': body?.length ?? 0 });
  res.end(body);
});
await new Promise((r) => releases.listen(RELEASES, '127.0.0.1', r));
const testKey = readFileSync(arg('key').replace(/\.pem$/, '.pub.txt'), 'utf8').trim();
const hub = await startHub(18082, { PRINTHUB_AGENT_UPDATES: `http://127.0.0.1:${RELEASES}/`, PRINTHUB_AGENT_RELEASE_KEY: testKey });

let installed = false;
let exe = '';
let unpacked = '';
try {
  const { agent, key } = await hub.api('POST', '/api/admin/agents', { name: `CI update ${process.platform}-${process.arch}` });
  // Automatic updates would race the request below; this test asks by hand.
  await hub.api('PATCH', `/api/admin/agents/${agent.id}`, { autoUpdate: false });

  // 2. build A
  unpacked = unpack(zipIn(arg('base')));
  exe = exeIn(unpacked);
  const baseVersion = sh(exe, ['--version']).trim();
  console.log(`base ${baseVersion}, release ${nextVersion}`);
  sh(exe, ['install', '--hub', hub.url, '--key', key], { root: true });
  installed = true;
  await waitFor('build A to connect', 60_000, async () => (await hub.agent(agent.id))?.connected === true);
  await waitFor('the hub to offer the release', 30_000, async () => (await hub.agent(agent.id))?.updateTo === nextVersion);

  // 3. update
  const t0 = Date.now();
  await hub.api('POST', `/api/admin/agents/${agent.id}/update`);
  await waitFor('the agent to come back on the new version', 180_000, async () => {
    const a = await hub.agent(agent.id);
    if (a?.update?.state === 'failed') throw new Error(`update failed: ${a.update.error}`);
    return a?.connected === true && a.version === nextVersion;
  });
  console.log(`updated to ${nextVersion} and connected ${Date.now() - t0} ms after asking`);
  await waitFor('the agent to report the update', 30_000, async () => (await hub.agent(agent.id))?.update?.state === 'updated');
  console.log(sh(exe, ['status'], { root: true, allowFail: true }));
} catch (err) {
  console.error(`UPDATE SMOKE TEST FAILED: ${err instanceof Error ? err.message : String(err)}`);
  dumpLogs();
  process.exitCode = 1;
} finally {
  if (installed) sh(exe, ['uninstall', '--purge'], { root: true, allowFail: true });
  await hub.stop();
  releases.close();
  if (unpacked) rmSync(unpacked, { recursive: true, force: true, maxRetries: 5 });
}
