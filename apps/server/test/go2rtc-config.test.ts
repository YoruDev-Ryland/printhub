// The hub's go2rtc: its compose configuration and the client's basic auth.
// The real pinned binary runs this configuration in apps/agent/test/go2rtc-real.test.ts.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { HUB_GO2RTC_CONFIG, Go2rtcClient } from '../src/cameras/go2rtc.js';
import { LocalCameraBackend } from '../src/cameras/backend.js';
import { FakeGo2rtc } from './support/fake-go2rtc.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** The inline JSON config passed to go2rtc on its compose command line. */
function inlineConfig(file: string): unknown {
  const text = readFileSync(join(ROOT, file), 'utf8');
  const m = /^\s*- '(\{.*\})'\s*$/m.exec(text);
  if (!m) throw new Error(`no inline go2rtc config in ${file}`);
  return JSON.parse(m[1]!);
}

describe('hub go2rtc config', () => {
  it.each(['compose.yaml', 'compose.dev.yaml'])('%s passes exactly HUB_GO2RTC_CONFIG', (file) => {
    expect(inlineConfig(file)).toEqual(HUB_GO2RTC_CONFIG);
  });

  it('restricts modules, exec and API paths; every listener but the API is off', () => {
    expect(HUB_GO2RTC_CONFIG.app.modules).toEqual(['api', 'ws', 'http', 'mjpeg', 'mp4', 'ffmpeg', 'exec', 'rtsp']);
    expect(HUB_GO2RTC_CONFIG.exec).toEqual({ allow_paths: ['ffmpeg'] });
    expect(HUB_GO2RTC_CONFIG.api.allow_paths).toEqual(['/api', '/api/streams', '/api/frame.jpeg', '/api/ws']);
    for (const s of ['rtsp', 'webrtc', 'srtp', 'rtmp'] as const) expect(HUB_GO2RTC_CONFIG[s]).toEqual({ listen: '' });
  });

  it('defines the bambu ffmpeg input template (same as the agent)', () => {
    expect(HUB_GO2RTC_CONFIG.ffmpeg).toEqual({
      bambu: '-use_wallclock_as_timestamps 1 -probesize 1000000 -analyzeduration 500000 -rtsp_transport tcp -i {input}',
    });
  });
});

describe('hub Go2rtcClient auth', () => {
  const AUTH = { username: 'hub', password: 'p@ss:word' };

  it('takes credentials from the URL, keeps them out of baseUrl, and sends them on HTTP and the ws upgrade', async () => {
    const fake = await FakeGo2rtc.start({ auth: AUTH });
    cleanups.push(() => fake.stop());
    const u = new URL(fake.url);
    u.username = encodeURIComponent(AUTH.username);
    u.password = encodeURIComponent(AUTH.password);
    const client = new Go2rtcClient(u.toString());
    expect(client.baseUrl).toBe(fake.url);
    expect(client.wsUrl('x')).not.toContain('p%40ss');

    const backend = new LocalCameraBackend(client, { get: () => ({ cameraSource: () => 'http://cam.lan/stream' }) } as never);
    expect((await backend.frame('p1', 'c1')).length).toBeGreaterThan(0);
    const ws: WebSocket = await backend.openStream('p1', 'c1');
    cleanups.push(() => ws.terminate());
    expect(fake.unauthorized).toBe(0);
  });

  it('without credentials sends no authorization header', () => {
    expect(new Go2rtcClient('http://go2rtc:1984/').headers).toEqual({});
    expect(new Go2rtcClient('http://go2rtc:1984/').baseUrl).toBe('http://go2rtc:1984');
  });
});
