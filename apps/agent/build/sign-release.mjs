// Signs an agent release: `node apps/agent/build/sign-release.mjs v0.3.1 [--key <pem>]`
//
// Run by the maintainer once CI has attached the zips to the GitHub release (agent.yml). Downloads them with gh,
// reads the version from the linux-x64 executable inside (it must equal the tag), writes agent-manifest.json
// (each zip's platform, URL, size and SHA-256) and signs it with the release key, then uploads the manifest and
// agent-manifest.json.sig to the release. Hubs offer the newest signed release to their agents; agents install
// only what one of their pinned keys signed. The key defaults to ~/.config/printhub/agent-release-key.pem and
// never goes anywhere else.
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { manifestText, signText, zipPlatform } from './release-manifest.mjs';

const tag = process.argv[2];
const keyArg = process.argv.indexOf('--key');
const keyFile = keyArg > 0 ? process.argv[keyArg + 1] : join(homedir(), '.config', 'printhub', 'agent-release-key.pem');
if (!tag || !/^v\d+\.\d+\.\d+$/.test(tag)) {
  console.error('usage: node apps/agent/build/sign-release.mjs vX.Y.Z [--key <pem>]');
  process.exit(64);
}
const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });

/** One file out of a zip as sea.mjs writes them. */
function unzipOne(buf, want) {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  let p = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < buf.readUInt16LE(eocd + 10); i++) {
    const nameLen = buf.readUInt16LE(p + 28);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString();
    const local = buf.readUInt32LE(p + 42);
    const packed = buf.readUInt32LE(p + 20);
    if (name === want) {
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const raw = buf.subarray(start, start + packed);
      return buf.readUInt16LE(p + 10) === 8 ? inflateRawSync(raw) : raw;
    }
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  throw new Error(`${want} not found`);
}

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

  const linux = zips.find((z) => z.name === 'printhub-agent-linux-x64.zip');
  if (!linux) throw new Error('the linux-x64 zip is needed to read the version');
  const exe = join(dir, 'printhub-agent');
  writeFileSync(exe, unzipOne(linux.data, 'printhub-agent'));
  chmodSync(exe, 0o755);
  const version = execFileSync(exe, ['--version'], { encoding: 'utf8' }).trim();
  if (`v${version}` !== tag) throw new Error(`the executables say ${version}, the tag is ${tag}`);

  const text = manifestText(version, zips);
  writeFileSync(join(dir, 'agent-manifest.json'), text);
  writeFileSync(join(dir, 'agent-manifest.json.sig'), `${signText(text, key)}\n`);
  gh('release', 'upload', tag, join(dir, 'agent-manifest.json'), join(dir, 'agent-manifest.json.sig'), '--clobber');
  console.log(`signed ${tag}: ${zips.map((z) => zipPlatform(z.name)).join(', ')}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
