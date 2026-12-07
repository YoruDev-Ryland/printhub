import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

// v2 blob: "v2:" + base64( iv[12] | authTag[16] | ciphertext ). AES-256-GCM, fresh random IV per call.
// The caller supplies the AAD (printers use "printhub:printer:<printerId>"), so a blob copied to another row fails to decrypt.
// v1 blobs (no AAD) are still readable; upgradeLegacySecrets rewrites them at startup.
const V1 = 'v1:';
const V2 = 'v2:';
const IV_LEN = 12;
const TAG_LEN = 16;

const printerAad = (printerId: string): string => 'printhub:printer:' + printerId;

export function encryptValue(key: Buffer, plaintext: string, aad: string): string {
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return V2 + Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64');
}

export const encryptSecret = (key: Buffer, plaintext: string, printerId: string): string =>
  encryptValue(key, plaintext, printerAad(printerId));

export function isLegacySecret(blob: string): boolean {
  return blob.startsWith(V1);
}

/** Reads v1 and v2. Throws on an unknown version, malformed blob, tampering, wrong key, or wrong AAD. */
export function decryptValue(key: Buffer, blob: string, aad: string): string {
  const version = blob.startsWith(V2) ? V2 : blob.startsWith(V1) ? V1 : null;
  if (!version) throw new Error('Unsupported secret format');
  const raw = Buffer.from(blob.slice(version.length), 'base64');
  if (raw.length < IV_LEN + TAG_LEN) throw new Error('Malformed secret blob');
  const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, IV_LEN));
  if (version === V2) decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(raw.subarray(IV_LEN, IV_LEN + TAG_LEN));
  return Buffer.concat([decipher.update(raw.subarray(IV_LEN + TAG_LEN)), decipher.final()]).toString('utf8');
}

export const decryptSecret = (key: Buffer, blob: string, printerId: string): string =>
  decryptValue(key, blob, printerAad(printerId));
