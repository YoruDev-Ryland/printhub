import { createPublicKey, verify } from 'node:crypto';
import { AgentManifestSchema, type AgentManifest, type SignedManifest } from '@printhub/shared';

/** An update was refused or failed; the message is for the hub's admin page (never a key or a secret). */
export class UpdateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UpdateError';
  }
}

/** DER prefix of an Ed25519 SubjectPublicKeyInfo; the raw 32-byte key follows. */
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

function publicKey(raw: string) {
  const bytes = Buffer.from(raw, 'base64');
  if (bytes.length !== 32) throw new Error('a release key is not a 32-byte Ed25519 key');
  return createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, bytes]), format: 'der', type: 'spki' });
}

/**
 * The manifest, once its signature checks out against one of `keys` and it parses. Throws UpdateError otherwise.
 * The signature covers the manifest's exact bytes (UTF-8), so nothing is re-serialised before checking.
 */
export function verifyRelease(signed: SignedManifest, keys: readonly string[]): AgentManifest {
  const data = Buffer.from(signed.manifest, 'utf8');
  const sig = Buffer.from(signed.signature, 'base64');
  const ok = sig.length === 64 && keys.some((k) => verify(null, data, publicKey(k), sig));
  if (!ok) throw new UpdateError('The release signature does not match a trusted key');
  let json: unknown;
  try {
    json = JSON.parse(signed.manifest);
  } catch {
    throw new UpdateError('The release manifest is not valid JSON');
  }
  const parsed = AgentManifestSchema.safeParse(json);
  if (!parsed.success) throw new UpdateError('The release manifest is not in the expected format');
  return parsed.data;
}
