// Visual + manual check for the live Printers page, People and Printer access.
// Usage: BASE=http://localhost:5173 OUT=./shots node scripts/screenshots-fleet.mjs
// Needs a server with PRINTHUB_SIMULATORS=true and a fresh data dir: it completes setup, invites two people,
// waits for the P2S simulator to hit its 41% runout, resumes it, waits for it to finish and confirms the bed.
// PLAYWRIGHT_CHROMIUM may point at an existing chromium/headless-shell binary.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, request } from '@playwright/test';

const BASE = process.env.BASE ?? 'http://localhost:5173';
const OUT = process.env.OUT ?? 'shots';
const ADMIN = { username: 'admin', password: 'correct horse battery' };
const SIZES = { desktop: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } };
const THEMES = ['dark', 'light'];
mkdirSync(OUT, { recursive: true });

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// ---- data: setup, two invited people with grants ----
const api = await request.newContext({ baseURL: BASE });
if ((await (await api.get('/api/setup')).json()).needed) {
  const r = await api.post('/api/setup', { data: ADMIN });
  if (!r.ok()) throw new Error(`setup failed ${r.status()}`);
}
await api.post('/api/auth/login', { data: ADMIN });
const printers = await (await api.get('/api/printers')).json();
const byName = (n) => printers.find((p) => p.name.startsWith(n));
log('printers', printers.map((p) => p.name).join(', '));

async function invitePerson(username, makeAdmin = false) {
  const users = await (await api.get('/api/users')).json();
  const existing = users.find((u) => u.username === username);
  if (existing) return existing.id;
  const { url } = await (await api.post('/api/invites', { data: { makeAdmin } })).json();
  const token = url.split('/invite/')[1];
  const anon = await request.newContext({ baseURL: BASE });
  const me = await (await anon.post(`/api/invites/${token}/accept`, { data: { username, password: 'correct horse battery' } })).json();
  await anon.dispose();
  return me.id;
}
const sam = await invitePerson('sam');
const alex = await invitePerson('alex');
await invitePerson('kai'); // no grants: shows up in the access page's "Add a person" list
await api.put(`/api/printers/${byName('Creator').id}/access/${sam}`, { data: { role: 'operator', estop: false } });
await api.put(`/api/printers/${byName('Creator').id}/access/${alex}`, { data: { role: 'viewer', estop: true } });
await api.put(`/api/printers/${byName('Bambu P2S').id}/access/${sam}`, { data: { role: 'viewer', estop: false } });

// Start every simulator from a fresh job so the run is repeatable against a long-running server.
for (const p of printers) {
  await api.post(`/api/printers/${p.id}/commands`, { data: { kind: 'cancel' } }); // 409 when idle: fine
  await api.post(`/api/printers/${p.id}/commands`, { data: { kind: 'confirmBedClear' } });
}

// ---- browser ----
const browser = await chromium.launch(
  process.env.PLAYWRIGHT_CHROMIUM ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM } : {},
);

async function open(size, theme, path) {
  const ctx = await browser.newContext({ viewport: SIZES[size], deviceScaleFactor: 2 });
  await ctx.addInitScript((t) => localStorage.setItem('printhub.theme', t), theme);
  const res = await ctx.request.post(`${BASE}/api/auth/login`, { data: ADMIN });
  if (!res.ok()) throw new Error(`login failed: ${res.status()}`);
  const p = await ctx.newPage();
  await p.goto(`${BASE}${path}`);
  await p.evaluate(() => document.fonts.ready);
  return { ctx, p };
}

async function save(p, name, { full = false } = {}) {
  const file = join(OUT, `${name}.png`);
  await p.screenshot({ path: file, fullPage: full });
  const overflow = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  log(`${file}${overflow > 0 ? `  OVERFLOWS by ${overflow}px` : ''}`);
}

async function shotAll(name, path, before) {
  for (const size of Object.keys(SIZES))
    for (const theme of THEMES) {
      const { ctx, p } = await open(size, theme, path);
      if (before) await before(p, size);
      await p.waitForTimeout(300);
      await save(p, `${name}-${size}-${theme}`, { full: size === 'phone' });
      await ctx.close();
    }
}

// FIX_ONLY=1: just the screens of the card menu fixes (card menu, Add person, confirm dialogs).
if (process.env.FIX_ONLY) {
  for (const theme of THEMES) {
    const { ctx, p } = await open('desktop', theme, '/printers');
    await p.waitForSelector('article.prow [role=progressbar]', { timeout: 30_000 });
    await p.click('article.prow button[aria-label^="More actions for"]');
    await p.click('text=Emergency stop');
    await p.waitForSelector('[role=alertdialog]');
    await p.waitForTimeout(300);
    await save(p, `estop-dialog-desktop-${theme}`);
    await p.click('[role=alertdialog] >> text=Cancel');
    await ctx.close();
  }
  {
    const { ctx, p } = await open('phone', 'light', '/printers');
    await p.waitForSelector('article.prow');
    await p.click('article.prow button[aria-label^="More actions for"]');
    await p.click('text=Emergency stop');
    await p.waitForSelector('[role=alertdialog]');
    await p.waitForTimeout(300);
    await save(p, 'estop-dialog-phone-light');
    await ctx.close();
  }
  log('waiting for the P2S runout…');
  for (const theme of THEMES) {
    const { ctx, p } = await open('desktop', theme, '/printers');
    await p.waitForSelector('article.attn >> text=Filament ran out', { timeout: 240_000 });
    await p.click('article.attn button[aria-label^="More actions for"]');
    await p.waitForSelector('[role=menu]');
    await p.waitForTimeout(300);
    await save(p, `printers-attn-menu-desktop-${theme}`);
    await ctx.close();
  }
  await shotAll('access', `/printers/${byName('Creator').id}/access`, (p) => p.waitForSelector('form.add-person'));
  {
    const { ctx, p } = await open('desktop', 'dark', `/printers/${byName('Creator').id}/access`);
    await p.click('button[aria-label="Remove sam"]');
    await p.waitForSelector('[role=alertdialog]');
    await p.waitForTimeout(300);
    await save(p, 'access-remove-dialog-desktop-dark');
    await ctx.close();
  }
  for (const width of [390, 360]) {
    const ctx = await browser.newContext({ viewport: { width, height: 800 } });
    await ctx.request.post(`${BASE}/api/auth/login`, { data: ADMIN });
    const p = await ctx.newPage();
    for (const path of ['/printers', `/printers/${byName('Creator').id}/access`]) {
      await p.goto(`${BASE}${path}`);
      await p.waitForSelector('main h1');
      await p.waitForTimeout(800);
      const overflow = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      log(`${width}px ${path}${overflow > 0 ? ` OVERFLOWS by ${overflow}px` : ' ok'}`);
    }
    await ctx.close();
  }
  await browser.close();
  await api.dispose();
  process.exit(0);
}

// 1. the live page while everything is printing: progress must move
{
  const { ctx, p } = await open('desktop', 'dark', '/printers');
  await p.waitForSelector('article [role=progressbar]', { timeout: 30_000 });
  const read = () => p.$$eval('[role=progressbar]', (els) => els.map((e) => e.getAttribute('aria-valuenow')).join(','));
  const a = await read();
  await p.waitForTimeout(4000);
  const b = await read();
  log(`progress ${a} -> ${b}${a === b ? '  (DID NOT MOVE)' : ''}`);
  await save(p, 'printers-printing-desktop-dark');

  // 2. wait for the P2S runout at 41%
  log('waiting for the P2S runout…');
  await p.waitForSelector('article.attn >> text=Filament ran out', { timeout: 240_000 });
  log('runout card visible:', (await p.textContent('article.attn'))?.replace(/\s+/g, ' '));
  await ctx.close();
}

await shotAll('printers', '/printers', (p) => p.waitForSelector('article.attn'));
{
  const { ctx, p } = await open('desktop', 'dark', '/printers');
  await p.waitForSelector('article.prow');
  await p.click('article.prow button[aria-label^="More actions for"]');
  await p.waitForSelector('[role=menu]');
  await p.waitForTimeout(250);
  await save(p, 'printers-row-menu-desktop-dark');
  await ctx.close();
}

// 3. people + invite
await shotAll('people', '/people', async (p) => {
  await p.waitForSelector('table');
  await p.click('text=Create invite link');
  await p.waitForSelector('.invite-result input');
});

// 4. printer access
await shotAll('access', `/printers/${byName('Creator').id}/access`, (p) => p.waitForSelector('table select'));

// 5. resume the P2S, wait for it to finish, confirm the bed is clear
{
  const { ctx, p } = await open('desktop', 'light', '/printers');
  const card = p.locator('article.attn', { hasText: 'Bambu P2S' });
  await card.getByRole('button', { name: 'Resume' }).click();
  await p.waitForSelector('article.attn >> text=Filament ran out', { state: 'detached', timeout: 15_000 });
  log('resumed; waiting for the P2S to finish…');
  await p.waitForSelector('article.attn >> text=Print finished', { timeout: 240_000 });
  await p.waitForTimeout(300);
  await save(p, 'printers-finished-desktop-light');
  const done = p.locator('article.attn', { hasText: 'Print finished' }).first();
  const name = await done.getAttribute('aria-label');
  await done.getByRole('button', { name: 'Confirm bed clear' }).click();
  await p.waitForFunction(
    (n) => ![...document.querySelectorAll('article.attn')].some((a) => a.getAttribute('aria-label') === n),
    name,
    { timeout: 15_000 },
  );
  log(`confirmed bed clear on ${name}; card gone`);
  await p.waitForTimeout(300);
  await save(p, 'printers-after-confirm-desktop-light');
  await ctx.close();
}

// 6. in-between widths: nothing may overflow
for (const width of [1180, 1024, 960, 880, 720, 600, 480, 390, 360]) {
  for (const path of ['/printers', '/people', `/printers/${byName('Creator').id}/access`]) {
    const ctx = await browser.newContext({ viewport: { width, height: 800 } });
    await ctx.request.post(`${BASE}/api/auth/login`, { data: ADMIN });
    const p = await ctx.newPage();
    await p.goto(`${BASE}${path}`);
    await p.waitForSelector('main h1');
    await p.waitForTimeout(800);
    const overflow = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    if (overflow > 0) {
      log(`${width}px ${path} OVERFLOWS by ${overflow}px`);
      await p.screenshot({ path: join(OUT, `overflow-${width}-${path.split('/')[1]}.png`), fullPage: true });
    }
    await ctx.close();
  }
}
log('breakpoint sweep done');

await browser.close();
await api.dispose();
