import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = new URL('..', import.meta.url).pathname;
const ALLOWED = ['@printhub/shared', 'zod', 'ws', 'mqtt', 'basic-ftp'];

function tsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? tsFiles(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : [],
  );
}

describe('driver boundary', () => {
  it('package.json dependencies are limited to shared, zod, ws, mqtt and basic-ftp', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> };
    for (const dep of Object.keys(pkg.dependencies ?? {})) expect(ALLOWED).toContain(dep);
  });

  it('every import in src is relative, an allowed package or node:*', () => {
    const files = tsFiles(join(root, 'src'));
    expect(files.length).toBeGreaterThan(0);
    // Matches `import/export ... from "x"`, bare `import "x"` and `import("x")` at the start of a line.
    const re = /^\s*(?:(?:import|export)\b[^;'"]*?\bfrom\s*|import\s*\(?\s*)['"]([^'"]+)['"]/gms;
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      for (const m of src.matchAll(re)) {
        const spec = m[1]!;
        const ok = spec.startsWith('.') || spec.startsWith('node:') || ALLOWED.some((p) => spec === p || spec.startsWith(`${p}/`));
        expect(ok, `${f} imports ${spec}`).toBe(true);
      }
    }
  });
});
