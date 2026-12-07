import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ALLOWED = /^(node:|\.\.?\/|@printhub\/shared$|@printhub\/drivers$|ws$|zod$)/;

describe('agent dependency boundary', () => {
  it('src/ imports only @printhub/shared, @printhub/drivers, ws, zod and node:* (no hub code, no native modules)', () => {
    const offenders: string[] = [];
    for (const file of readdirSync(join(ROOT, 'src'), { recursive: true }) as string[]) {
      if (!file.endsWith('.ts')) continue;
      const src = readFileSync(join(ROOT, 'src', file), 'utf8');
      for (const m of src.matchAll(/(?:import|export)[^'"]*?from\s*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g)) {
        const spec = m[1] ?? m[2]!;
        if (!ALLOWED.test(spec) || spec.includes('/server/') || spec.includes('/test')) offenders.push(`${file}: ${spec}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('package.json depends on exactly @printhub/shared, @printhub/drivers, ws and zod', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { dependencies: Record<string, string> };
    expect(Object.keys(pkg.dependencies).sort()).toEqual(['@printhub/drivers', '@printhub/shared', 'ws', 'zod']);
  });
});
