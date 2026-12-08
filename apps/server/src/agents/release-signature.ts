import { createPublicKey, verify } from 'node:crypto';
import { AgentManifestSchema, type AgentManifest, type SignedManifest } from '@printhub/shared';

/** DER prefix of an Ed25519 SubjectPublicKeyInfo; the raw 32-byte key follows. */
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/**
 * The manifest, when its signature (over its exact bytes) checks out against one of `keys` and it parses;
 * null otherwise. The hub only offers releases that pass; each agent checks again with its own pinned keys.
 */
export function verifiedManifest(signed: SignedManifest, keys: readonly string[]): AgentManifest | null {
  const data = Buffer.from(signed.manifest, 'utf8');
  const sig = Buffer.from(signed.signature, 'base64');
  if (sig.length !== 64) return null;
  const ok = keys.some((k) => {
    const raw = Buffer.from(k, 'base64');
    if (raw.length !== 32) return false;
    const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
    return verify(null, data, key, sig);
  });
  if (!ok) return null;
  try {
    const parsed = AgentManifestSchema.safeParse(JSON.parse(signed.manifest));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
