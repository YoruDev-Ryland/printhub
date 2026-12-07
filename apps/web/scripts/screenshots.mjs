// Visual check: screenshots of the auth pages and the shell at desktop and phone widths, both themes.
// Usage: BASE=http://localhost:5173 OUT=./shots node scripts/screenshots.mjs
// Needs a running server with a fresh data dir (to capture /setup). It completes setup itself.
// PLAYWRIGHT_CHROMIUM may point at an existing chromium/headless-shell binary.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from '@playwright/test';

const BASE = process.env.BASE ?? 'http://localhost:5173';
const OUT = process.env.OUT ?? 'shots';
const USER = { username: 'admin', password: 'correct horse battery' };
const SIZES = { desktop: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } };
const THEMES = ['dark', 'light'];
mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch(
  process.env.PLAYWRIGHT_CHROMIUM ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM } : {},
);

async function page(size, theme, { signedIn = false } = {}) {
  const ctx = await browser.newContext({ viewport: SIZES[size], deviceScaleFactor: 2 });
  await ctx.addInitScript((t) => localStorage.setItem('printhub.theme', t), theme);
  if (signedIn) {
    const res = await ctx.request.post(`${BASE}/api/auth/login`, { data: USER });
    if (!res.ok()) throw new Error(`login failed: ${res.status()}`);
  }
  const p = await ctx.newPage();
  return { ctx, p };
}

async function shot(name, size, theme, path, { signedIn, before } = {}) {
  const { ctx, p } = await page(size, theme, { signedIn });
  await p.goto(`${BASE}${path}`);
  await p.waitForLoadState('networkidle');
  await p.evaluate(() => document.fonts.ready);
  if (before) await before(p);
  const file = join(OUT, `${name}-${size}-${theme}.png`);
  await p.screenshot({ path: file, fullPage: false });
  const overflow = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  console.log(`${file}${overflow > 0 ? `  OVERFLOWS by ${overflow}px` : ''}`);
  await ctx.close();
}

const setupNeeded = (await (await fetch(`${BASE}/api/setup`)).json()).needed;
for (const size of Object.keys(SIZES))
  for (const theme of THEMES) {
    if (setupNeeded) await shot('setup', size, theme, '/setup');
  }
if (setupNeeded) {
  const res = await fetch(`${BASE}/api/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(USER),
  });
  if (!res.ok) throw new Error(`setup failed: ${res.status}`);
}

for (const size of Object.keys(SIZES))
  for (const theme of THEMES) {
    await shot('login', size, theme, '/login');
    await shot('login-error', size, theme, '/login', {
      before: async (p) => {
        await p.fill('input[name=username]', 'admin');
        await p.fill('input[name=password]', 'wrong password');
        await p.click('button[type=submit]');
        await p.waitForSelector('[role=alert]');
      },
    });
    await shot('invite-unknown', size, theme, '/invite/not-a-real-token');
    await shot('shell-printers', size, theme, '/printers', { signedIn: true });
    await shot('shell-queue', size, theme, '/queue', { signedIn: true });
    await shot('shell-account-menu', size, theme, '/stats', {
      signedIn: true,
      before: async (p) => {
        await p.click('button[aria-label^="Account menu"]');
        await p.waitForSelector('[role=menu]');
        await p.waitForTimeout(250);
      },
    });
    if (size === 'phone')
      await shot('shell-sections-menu', size, theme, '/history', {
        signedIn: true,
        before: async (p) => {
          await p.click('button[aria-label="Sections"]');
          await p.waitForSelector('[role=menu]');
          await p.waitForTimeout(250);
        },
      });
    if (size === 'desktop')
      await shot('shell-upload-tooltip', size, theme, '/printers', {
        signedIn: true,
        before: async (p) => {
          await p.hover('.disabled-wrap');
          await p.waitForSelector('.tooltip');
          await p.waitForTimeout(250);
        },
      });
  }

// breakpoints in between, to catch overflow
for (const width of [1180, 1024, 880, 820, 800, 720, 600, 480, 360]) {
  const ctx = await browser.newContext({ viewport: { width, height: 700 } });
  await ctx.request.post(`${BASE}/api/auth/login`, { data: USER });
  const p = await ctx.newPage();
  await p.goto(`${BASE}/printers`);
  await p.waitForLoadState('networkidle');
  const overflow = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  const file = join(OUT, `bp-${width}.png`);
  await p.screenshot({ path: file, clip: { x: 0, y: 0, width, height: 120 } });
  console.log(`${file}${overflow > 0 ? `  OVERFLOWS by ${overflow}px` : ''}`);
  await ctx.close();
}

await browser.close();
