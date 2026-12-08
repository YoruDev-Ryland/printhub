// The signed agent manifest (see packages/shared/src/agent-release.ts): built and signed here, for
// sign-release.mjs and for CI's update test.
import { createHash, createPrivateKey, sign } from 'node:crypto';

/** printhub-agent-windows-x64.zip → win32-x64 (the platform agents report in hello). */
export function zipPlatform(name) {
  const m = /^printhub-agent-(windows|macos|linux)-([a-z0-9]+)\.zip$/.exec(name);
  if (!m) return null;
  return `${{ windows: 'win32', macos: 'darwin', linux: 'linux' }[m[1]]}-${m[2]}`;
}

/** `zips`: [{ name, data, url }]. Returns the manifest's exact text. */
export function manifestText(version, zips, publishedAt = new Date()) {
  const assets = zips.map(({ name, data, url }) => {
    const platform = zipPlatform(name);
    if (!platform) throw new Error(`${name} is not an agent zip`);
    return { platform, name, url, size: data.length, sha256: createHash('sha256').update(data).digest('hex') };
  });
  return `${JSON.stringify({ product: 'printhub-agent', version, publishedAt: publishedAt.toISOString(), assets }, null, 2)}\n`;
}

/** The Ed25519 signature (base64) of the text's exact bytes. */
export function signText(text, privateKeyPem) {
  return sign(null, Buffer.from(text, 'utf8'), createPrivateKey(privateKeyPem)).toString('base64');
}
