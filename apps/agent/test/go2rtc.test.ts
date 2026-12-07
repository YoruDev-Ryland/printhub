// The agent's go2rtc configuration and client auth. The real pinned binary is exercised in
// go2rtc-real.test.ts; these tests pin the generated config and the client's headers.
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { FakeGo2rtc } from '../../server/test/support/fake-go2rtc.js';
import { BAMBU_FFMPEG_INPUT, GO2RTC_API_PATHS, GO2RTC_MODULES, detectFfmpeg, Go2rtcClient, go2rtcConfig, newGo2rtcAuth, toYaml } from '../src/go2rtc.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const AUTH = { username: 'u-test', password: 'p-test' };
const basic = (a: { username: string; password: string }) => `Basic ${Buffer.from(`${a.username}:${a.password}`).toString('base64')}`;

describe('go2rtcConfig', () => {
  const cfg = go2rtcConfig(4321, AUTH);

  it('loads only the modules the camera relay needs: no exec-like sources besides ffmpeg, no extra servers', () => {
    expect(cfg.app!.modules).toEqual(['api', 'ws', 'http', 'mjpeg', 'mp4', 'ffmpeg', 'exec', 'rtsp']);
    expect(GO2RTC_MODULES).toEqual(cfg.app!.modules);
    for (const m of ['echo', 'expr', 'webrtc', 'rtmp', 'srtp', 'hass', 'homekit', 'onvif', 'debug', 'ngrok', 'pinggy', 'hls']) {
      expect(cfg.app!.modules).not.toContain(m);
    }
  });

  it('exec may only run ffmpeg (the ffmpeg: sources go through exec)', () => {
    expect(cfg.exec).toEqual({ allow_paths: ['ffmpeg'] });
  });

  it('API: loopback only, the four endpoints the client uses, basic auth required even from localhost', () => {
    expect(cfg.api).toEqual({
      listen: '127.0.0.1:4321',
      username: 'u-test',
      password: 'p-test',
      local_auth: true,
      allow_paths: ['/api', '/api/streams', '/api/frame.jpeg', '/api/ws'],
    });
    expect(GO2RTC_API_PATHS).toEqual(cfg.api!.allow_paths);
  });

  it('go2rtcConfig loads rtsp with listen "" (client sources only, no RTSP server)', () => {
    expect(cfg.app!.modules).toContain('rtsp');
    expect(cfg.rtsp).toEqual({ listen: '' });
  });

  it('the config defines ffmpeg.bambu', () => {
    expect(cfg.ffmpeg).toEqual({ bambu: BAMBU_FFMPEG_INPUT });
    expect(BAMBU_FFMPEG_INPUT).toBe('-use_wallclock_as_timestamps 1 -probesize 1000000 -analyzeduration 500000 -rtsp_transport tcp -i {input}');
    expect(toYaml(cfg)).toContain(`ffmpeg:\n  bambu: ${JSON.stringify(BAMBU_FFMPEG_INPUT)}\n`);
  });

  it('every other listener stays off', () => {
    for (const s of ['rtsp', 'webrtc', 'srtp', 'rtmp']) expect(cfg[s]).toEqual({ listen: '' });
  });

  it('renders as block-mapping YAML with flow lists and booleans', () => {
    const yaml = toYaml(go2rtcConfig(4321, AUTH));
    expect(yaml).toContain('app:\n  modules: ["api","ws","http","mjpeg","mp4","ffmpeg","exec","rtsp"]\n');
    expect(yaml).toContain('  local_auth: true\n');
    expect(yaml).toContain('  allow_paths: ["/api","/api/streams","/api/frame.jpeg","/api/ws"]\n');
    expect(yaml).toContain('exec:\n  allow_paths: ["ffmpeg"]\n');
    expect(yaml).toContain('  password: "p-test"\n');
  });

  it('newGo2rtcAuth: fresh random credentials every time', () => {
    const a = newGo2rtcAuth();
    const b = newGo2rtcAuth();
    expect(a.username).toMatch(/^[A-Za-z0-9_-]{16,}$/);
    expect(a.password).toMatch(/^[A-Za-z0-9_-]{32,}$/);
    expect(a).not.toEqual(b);
  });
});

describe('Go2rtcClient auth', () => {
  it('sends basic auth on every HTTP request and on the ws upgrade', async () => {
    const fake = await FakeGo2rtc.start({ auth: AUTH });
    cleanups.push(() => fake.stop());

    const anonymous = new Go2rtcClient(fake.url);
    await expect(anonymous.registerStream('ph_x', 'http://cam/stream')).rejects.toThrow(/HTTP 401/);

    const client = new Go2rtcClient(fake.url, AUTH);
    expect(client.headers).toEqual({ authorization: basic(AUTH) });
    await client.registerStream('ph_x', 'http://cam/stream');
    await client.ensureStream('ph_x', 'http://cam/stream');
    expect((await client.frame('ph_x')).status).toBe(200);
    const ws = new WebSocket(client.wsUrl('ph_x'), { headers: client.headers });
    cleanups.push(() => ws.terminate());
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    expect(fake.unauthorized).toBe(1); // only the anonymous PUT
  });
});

describe('detectFfmpeg', () => {
  const ok = () => Promise.resolve(true);
  it('tries ffmpeg next to go2rtc first, then PATH', async () => {
    const tried: string[] = [];
    const run = (bin: string) => (tried.push(bin), Promise.resolve(bin === 'ffmpeg'));
    expect(await detectFfmpeg('/opt/ph/go2rtc', run, 'linux')).toBe(true);
    expect(tried).toEqual(['/opt/ph/ffmpeg', 'ffmpeg']);
    tried.length = 0;
    expect(await detectFfmpeg('/opt/ph/go2rtc', (b) => (tried.push(b), ok()), 'linux')).toBe(true);
    expect(tried).toEqual(['/opt/ph/ffmpeg']);
  });
  it('is false when neither runs; uses ffmpeg.exe on Windows', async () => {
    const tried: string[] = [];
    expect(await detectFfmpeg('C:\\ph\\go2rtc.exe', (b) => (tried.push(b), Promise.resolve(false)), 'win32')).toBe(false);
    expect(tried[0]).toMatch(/ffmpeg\.exe$/);
    expect(tried).toHaveLength(2);
  });
});
