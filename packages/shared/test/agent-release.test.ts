import { describe, expect, it } from 'vitest';
import { AgentManifestSchema, HubToAgentSchema, SignedManifestSchema, assetFor, compareVersions, parseVersion } from '../src/index.js';

describe('agent release versions', () => {
  it('compares x.y.z numerically, and anything else as oldest', () => {
    expect(compareVersions('0.3.10', '0.3.9')).toBeGreaterThan(0);
    expect(compareVersions('1.0.0', '0.99.99')).toBeGreaterThan(0);
    expect(compareVersions('0.3.0', '0.3.0')).toBe(0);
    expect(compareVersions('0.3.0', '0.3.1')).toBeLessThan(0);
    expect(compareVersions('0.3.0', '0.0.0-test')).toBeGreaterThan(0);
    expect(compareVersions(null, '0.0.1')).toBeLessThan(0);
    expect(parseVersion('1.2')).toBeNull();
    expect(parseVersion('v1.2.3')).toBeNull();
  });
});

describe('agent manifests', () => {
  const asset = { platform: 'win32-x64', name: 'printhub-agent-windows-x64.zip', url: 'https://x.test/a.zip', size: 10, sha256: 'a'.repeat(64) };
  const manifest = { product: 'printhub-agent', version: '0.3.1', publishedAt: '2026-12-08T12:00:00.000Z', assets: [asset] };

  it('takes a well-formed manifest and finds the asset of a platform', () => {
    const m = AgentManifestSchema.parse(manifest);
    expect(assetFor(m, 'win32-x64')).toEqual(asset);
    expect(assetFor(m, 'linux-x64')).toBeUndefined();
  });

  it.each([
    ['a path in the zip name', { assets: [{ ...asset, name: '../x.zip' }] }],
    ['a non-http URL', { assets: [{ ...asset, url: 'file:///etc/passwd' }] }],
    ['a short checksum', { assets: [{ ...asset, sha256: 'abc' }] }],
    ['another product', { product: 'something-else' }],
    ['a prerelease version', { version: '0.3.1-beta' }],
  ])('refuses %s', (_what, change) => {
    expect(AgentManifestSchema.safeParse({ ...manifest, ...change }).success).toBe(false);
  });

  it('carries a signed manifest in the update message, with an Ed25519-sized signature only', () => {
    const signature = `${'A'.repeat(86)}==`;
    expect(HubToAgentSchema.safeParse({ type: 'update', reqId: 'r', release: { manifest: '{}', signature } }).success).toBe(true);
    expect(SignedManifestSchema.safeParse({ manifest: '{}', signature: 'short' }).success).toBe(false);
  });
});
