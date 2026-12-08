// Signs an agent release: `node apps/agent/build/sign-release.mjs v0.3.1 [--key <pem>]`
//
// Run by the maintainer once CI has attached the zips to the GitHub release (agent.yml). Downloads them with gh
// and signs nothing it cannot trace back to this repository's agent workflow at this tag: each zip must carry
// GitHub's build provenance attestation (`gh attestation verify`). Nothing downloaded is ever run here, where the
// key is: the version comes from the tagged source (apps/agent/src/version.ts) and must equal the tag. Then it
// writes agent-manifest.json (each zip's platform, URL, size and SHA-256), signs it with the release key and
// uploads the manifest and agent-manifest.json.sig to the release. Hubs offer the newest signed release to their agents; agents install
// only what one of their pinned keys signed. The key defaults to ~/.config/printhub/agent-release-key.pem and
// never goes anywhere else.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { manifestText, signText, zipPlatform } from './release-manifest.mjs';

const tag = process.argv[2];
const keyArg = process.argv.indexOf('--key');
const keyFile = keyArg > 0 ? process.argv[keyArg + 1] : join(homedir(), '.config', 'printhub', 'agent-release-key.pem');
if (!tag || !/^v\d+\.\d+\.\d+$/.test(tag)) {
  console.error('usage: node apps/agent/build/sign-release.mjs vX.Y.Z [--key <pem>]');
  process.exit(64);
}
const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });

const key = readFileSync(keyFile, 'utf8');
const repo = JSON.parse(gh('repo', 'view', '--json', 'nameWithOwner')).nameWithOwner;
const dir = mkdtempSync(join(tmpdir(), 'printhub-sign-'));
try {
  gh('release', 'download', tag, '--pattern', 'printhub-agent-*.zip', '--dir', dir);
  const names = readdirSync(dir).filter((n) => zipPlatform(n));
  if (names.length === 0) throw new Error(`${tag} has no agent zips yet (is the agent workflow done?)`);
  const zips = names.map((name) => ({
    name,
    data: readFileSync(join(dir, name)),
    url: `https://github.com/${repo}/releases/download/${tag}/${name}`,
  }));

  // Built by this repository's agent workflow from this tag, or not signed.
  // The same commit whose version.ts is read below.
  const commit = execFileSync('git', ['rev-parse', `${tag}^{commit}`], { encoding: 'utf8' }).trim();
  for (const z of zips) {
    gh('attestation', 'verify', join(dir, z.name), '--repo', repo, '--signer-workflow', `${repo}/.github/workflows/agent.yml`,
      '--source-ref', `refs/tags/${tag}`, '--source-digest', commit, '--deny-self-hosted-runners');
  }
  const source = execFileSync('git', ['show', `${tag}:apps/agent/src/version.ts`], { encoding: 'utf8' });
  const version = /'(\d+\.\d+\.\d+)'/.exec(source)?.[1];
  if (`v${version}` !== tag) throw new Error(`apps/agent/src/version.ts at ${tag} says ${version}, the tag is ${tag}`);

  const text = manifestText(version, zips);
  writeFileSync(join(dir, 'agent-manifest.json'), text);
  writeFileSync(join(dir, 'agent-manifest.json.sig'), `${signText(text, key)}\n`);
  gh('release', 'upload', tag, join(dir, 'agent-manifest.json'), join(dir, 'agent-manifest.json.sig'), '--clobber');
  console.log(`signed ${tag}: ${zips.map((z) => zipPlatform(z.name)).join(', ')}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
