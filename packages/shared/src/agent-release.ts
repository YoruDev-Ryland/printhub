import { z } from 'zod';

/**
 * Signed agent releases. Every release carries `agent-manifest.json` (which zip each OS gets, with its size and
 * SHA-256) and `agent-manifest.json.sig` (an Ed25519 signature of the manifest's exact bytes, base64). The
 * signing key never leaves the maintainer's machine; agents and the hub trust only the public keys below.
 */

/** Raw Ed25519 public keys (base64) that may sign agent releases. A new key is added here before the old one is dropped. */
export const AGENT_RELEASE_KEYS: readonly string[] = ['9dGPxB5DsmGn2tY4ArUkqc1wlTG8hyADuHk71D6OgjM='];

export const AGENT_MANIFEST_FILE = 'agent-manifest.json';
export const AGENT_MANIFEST_SIG_FILE = 'agent-manifest.json.sig';

/** The feature an agent announces in `hello` when it takes `update`. */
export const AGENT_FEATURE_UPDATE = 'update';

/** Largest manifest the hub fetches or the agent accepts. */
export const AGENT_MANIFEST_MAX_BYTES = 64 * 1024;

/** Largest release zip an agent downloads. */
export const AGENT_ZIP_MAX_BYTES = 512 * 1024 * 1024;

const VERSION_RE = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;

export const AgentReleaseAssetSchema = z.object({
  /** `process.platform-process.arch` of the agents it is for, as in `hello` (e.g. 'win32-x64'). */
  platform: z.string().regex(/^[a-z0-9]+-[a-z0-9]+$/).max(32),
  name: z.string().regex(/^[A-Za-z0-9._-]+\.zip$/).max(128),
  url: z.url({ protocol: /^https?$/ }).max(2048),
  size: z.number().int().min(1).max(AGENT_ZIP_MAX_BYTES),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type AgentReleaseAsset = z.infer<typeof AgentReleaseAssetSchema>;

export const AgentManifestSchema = z.object({
  product: z.literal('printhub-agent'),
  version: z.string().regex(VERSION_RE),
  publishedAt: z.iso.datetime(),
  assets: z.array(AgentReleaseAssetSchema).min(1).max(32),
});
export type AgentManifest = z.infer<typeof AgentManifestSchema>;

/** A signed manifest as it travels: the manifest's exact text and its base64 signature. */
export const SignedManifestSchema = z.object({
  manifest: z.string().min(2).max(AGENT_MANIFEST_MAX_BYTES),
  signature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/),
});
export type SignedManifest = z.infer<typeof SignedManifestSchema>;

/** `x.y.z` → [x, y, z]; null for anything else. */
export function parseVersion(v: string | null | undefined): [number, number, number] | null {
  if (!v || !VERSION_RE.test(v)) return null;
  const [a, b, c] = v.split('.').map(Number) as [number, number, number];
  return [a, b, c];
}

/** < 0 when a is older than b, 0 when equal, > 0 when newer. A version that is not x.y.z counts as oldest. */
export function compareVersions(a: string | null | undefined, b: string | null | undefined): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return (pa ? 1 : 0) - (pb ? 1 : 0);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i]! - pb[i]!;
  return 0;
}

/** The asset of a manifest for an agent's platform (`win32-x64`…), if the release has one. */
export function assetFor(manifest: AgentManifest, platform: string): AgentReleaseAsset | undefined {
  return manifest.assets.find((a) => a.platform === platform);
}
