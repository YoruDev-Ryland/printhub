import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { openDb } from '../src/db/client.js';
import { testConfig } from './helpers.js';

const webDir = mkdtempSync(join(tmpdir(), 'printhub-web-'));
writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>Printhub</title><div id="root"></div>');
mkdirSync(join(webDir, 'assets'));
writeFileSync(join(webDir, 'assets', 'app.js'), 'console.log(1)');
afterAll(() => rmSync(webDir, { recursive: true, force: true }));

async function appWith(dir: string | null) {
  const config = testConfig();
  return buildApp({ config, db: openDb(config.dataDir), webDir: dir });
}

describe('static web app', () => {
  it('serves index.html for client-side routes (SPA fallback)', async () => {
    const app = await appWith(webDir);
    const res = await app.inject({ method: 'GET', url: '/printers/abc' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/html/);
    expect(res.body).toContain('<div id="root">');
    await app.close();
  });

  it('serves index.html at / and real files as themselves', async () => {
    const app = await appWith(webDir);
    expect((await app.inject({ method: 'GET', url: '/' })).body).toContain('<div id="root">');
    const js = await app.inject({ method: 'GET', url: '/assets/app.js' });
    expect(js.statusCode).toBe(200);
    expect(js.body).toBe('console.log(1)');
    await app.close();
  });

  it('treats dotted paths as client routes, but a missing asset is a 404', async () => {
    const app = await appWith(webDir);
    for (const url of ['/files/x.3mf', '/u/john.doe']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain('<div id="root">');
    }
    const missing = await app.inject({ method: 'GET', url: '/assets/missing.js' });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ error: 'Not found' });
    await app.close();
  });

  it('keeps unknown /api routes as JSON 404s', async () => {
    const app = await appWith(webDir);
    const res = await app.inject({ method: 'GET', url: '/api/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'Not found' });
    await app.close();
  });

  it('does not fall back to index.html for non-GET requests', async () => {
    const app = await appWith(webDir);
    const res = await app.inject({ method: 'POST', url: '/printers/abc' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'Not found' });
    await app.close();
  });

  it('skips static serving when the web dir does not exist, /api 404 stays JSON', async () => {
    const app = await appWith(join(webDir, 'missing'));
    const page = await app.inject({ method: 'GET', url: '/printers' });
    expect(page.statusCode).toBe(404);
    const api = await app.inject({ method: 'GET', url: '/api/nope' });
    expect(api.json()).toEqual({ error: 'Not found' });
    await app.close();
  });
});
