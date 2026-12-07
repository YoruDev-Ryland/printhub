// Step 1 of `npm run build:exe`: bundles src/main.ts and everything it imports into one CommonJS file
// (Node 24's single-executable applications run a CommonJS main script).
//
// @printhub/shared and @printhub/drivers resolve through their `development` export condition, i.e. straight
// from their TypeScript sources: the bundle never depends on a stale packages/*/dist.
import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export const BUNDLE = join(root, 'dist', 'bundle', 'main.cjs');

export async function bundle() {
  const nvmrc = (await readFile(join(root, '..', '..', '.nvmrc'), 'utf8')).trim();
  await build({
    entryPoints: [join(root, 'src', 'main.ts')],
    outfile: BUNDLE,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: `node${nvmrc}`,
    conditions: ['development'],
    // ws's optional native speed-ups: ws falls back to JavaScript when they are absent.
    external: ['bufferutil', 'utf-8-validate'],
    legalComments: 'inline',
    logLevel: 'warning',
  });
  return BUNDLE;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log(`bundled ${await bundle()}`);
}
