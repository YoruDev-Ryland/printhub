import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createCipheriv } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { decryptSecret, decryptValue, encryptSecret, encryptValue } from '../src/secrets/crypto.js';
import { openDb } from '../src/db/client.js';
import { printers } from '../src/db/schema.js';
import { upgradeLegacySecrets } from '../src/printers/registry.js';

describe('secret crypto', () => {
  const key = randomBytes(32);

  it('round-trips and never repeats ciphertext', () => {
    const a = encryptSecret(key, 'hunter2 ✓', 'p1');
    const b = encryptSecret(key, 'hunter2 ✓', 'p1');
    expect(a).toMatch(/^v2:[A-Za-z0-9+/]+=*$/);
    expect(a).not.toBe(b);
    expect(a).not.toContain('hunter2');
    expect(decryptSecret(key, a, 'p1')).toBe('hunter2 ✓');
  });

  it('binds a value to its AAD', () => {
    const blob = encryptValue(key, 'https://hook', 'printhub:discord:install');
    expect(decryptValue(key, blob, 'printhub:discord:install')).toBe('https://hook');
    expect(() => decryptValue(key, blob, 'printhub:discord:printer:p1')).toThrow();
  });

  it('throws on a tampered blob', () => {
    const blob = encryptSecret(key, 'secret', 'p1');
    const raw = Buffer.from(blob.slice(3), 'base64');
    raw[raw.length - 1]! ^= 1;
    expect(() => decryptSecret(key, 'v2:' + raw.toString('base64'), 'p1')).toThrow();
  });

  it('throws with the wrong key, unknown version, or garbage', () => {
    const blob = encryptSecret(key, 'secret', 'p1');
    expect(() => decryptSecret(randomBytes(32), blob, 'p1')).toThrow();
    expect(() => decryptSecret(key, 'v3:' + blob.slice(3), 'p1')).toThrow();
    expect(() => decryptSecret(key, 'v1:AAAA', 'p1')).toThrow();
  });

  it('v2 round-trips for the same printer id', () => {
    expect(decryptSecret(key, encryptSecret(key, 'x', 'p1'), 'p1')).toBe('x');
  });

  it('a v2 blob copied to another printer fails to decrypt', () => {
    expect(() => decryptSecret(key, encryptSecret(key, 'x', 'p1'), 'p2')).toThrow();
  });

  const legacy = (plain: string): string => {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', key, iv);
    const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
    return 'v1:' + Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
  };

  it('v1 blobs still decrypt', () => {
    expect(decryptSecret(key, legacy('old'), 'anything')).toBe('old');
  });

  it('upgradeLegacySecrets rewrites v1 rows as v2 and is idempotent', () => {
    const db = openDb(':memory:');
    const base = { driver: 'sim', configJson: '{}', createdAt: 1 };
    db.insert(printers).values({ id: 'a', name: 'A', ...base, secretsEnc: legacy('{"k":"v"}') }).run();
    db.insert(printers).values({ id: 'b', name: 'B', ...base, secretsEnc: null }).run();
    expect(upgradeLegacySecrets(db, key)).toBe(1);
    const row = db.select().from(printers).where(eq(printers.id, 'a')).get()!;
    expect(row.secretsEnc).toMatch(/^v2:/);
    expect(decryptSecret(key, row.secretsEnc!, 'a')).toBe('{"k":"v"}');
    expect(upgradeLegacySecrets(db, key)).toBe(0);
  });

  it('upgradeLegacySecrets skips an unreadable v1 row, upgrades the rest, and does not throw', () => {
    const db = openDb(':memory:');
    const base = { driver: 'sim', configJson: '{}', createdAt: 1 };
    db.insert(printers).values({ id: 'good', name: 'G', ...base, secretsEnc: legacy('{"k":"v"}') }).run();
    db.insert(printers).values({ id: 'bad', name: 'B', ...base, secretsEnc: 'v1:AAAA' }).run();
    const skipped: string[] = [];
    expect(upgradeLegacySecrets(db, key, (id) => skipped.push(id))).toBe(1);
    expect(skipped).toEqual(['bad']);
    expect(db.select().from(printers).where(eq(printers.id, 'good')).get()!.secretsEnc).toMatch(/^v2:/);
    expect(db.select().from(printers).where(eq(printers.id, 'bad')).get()!.secretsEnc).toBe('v1:AAAA');
  });
});
