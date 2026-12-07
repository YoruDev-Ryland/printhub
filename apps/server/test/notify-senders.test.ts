import { describe, expect, it, vi } from 'vitest';
import { failureText, sendDiscord, sendNtfy } from '../src/notifications/senders.js';

const fakeFetch = (res: Response | Error) => vi.fn(async () => {
  if (res instanceof Error) throw res;
  return res;
});
const asFetch = (f: ReturnType<typeof fakeFetch>) => f as unknown as typeof fetch;
const named = (name: string) => Object.assign(new Error('x'), { name });

describe('senders', () => {
  it('request shape for discord', async () => {
    const f = fakeFetch(new Response(null, { status: 204 }));
    expect(await sendDiscord(asFetch(f), 'https://discord.com/api/webhooks/1/a', { hi: 1 })).toEqual({ ok: true });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://discord.com/api/webhooks/1/a');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ 'content-type': 'application/json' });
    expect(init.body).toBe('{"hi":1}');
    expect(init.redirect).toBe('manual');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });
  it('request shape for ntfy, with and without a token', async () => {
    const f = fakeFetch(new Response('{}', { status: 200 }));
    await sendNtfy(asFetch(f), 'https://ntfy.sh', 'tk_1', { topic: 't' });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://ntfy.sh/');
    expect(init.headers).toEqual({ 'content-type': 'application/json', authorization: 'Bearer tk_1' });
    const g = fakeFetch(new Response('{}', { status: 200 }));
    await sendNtfy(asFetch(g), 'http://h:8080/sub', null, {});
    const [url2, init2] = g.mock.calls[0] as unknown as [string, RequestInit];
    expect(url2).toBe('http://h:8080/sub/');
    expect(init2.headers).toEqual({ 'content-type': 'application/json' });
  });
  it('classifies statuses', async () => {
    const send = (status: number, init?: ResponseInit & { body?: string }) =>
      sendDiscord(asFetch(fakeFetch(new Response(init?.body ?? null, { status, headers: init?.headers }))), 'u', {});
    expect(await send(302)).toEqual({ ok: false, retry: false, reason: 'status', status: 302 });
    expect(await send(400)).toEqual({ ok: false, retry: false, reason: 'status', status: 400 });
    expect(await send(503)).toEqual({ ok: false, retry: true, reason: 'status', status: 503 });
    expect(await send(429, { body: '{"retry_after":2.5}' })).toEqual({ ok: false, retry: true, reason: 'status', status: 429, retryAfterMs: 2500 });
    expect(await send(429, { body: 'nope', headers: { 'retry-after': '7' } })).toMatchObject({ retry: true, retryAfterMs: 7000 });
    expect(await send(429)).toEqual({ ok: false, retry: true, reason: 'status', status: 429 });
  });
  it('an empty Retry-After is no hint', async () => {
    for (const value of ['', '  ']) {
      const f = fakeFetch(new Response(null, { status: 429, headers: { 'retry-after': value } }));
      expect(await sendNtfy(asFetch(f), 'https://n', null, {})).toEqual({ ok: false, retry: true, reason: 'status', status: 429 });
    }
  });
  it('ntfy 429 uses the header', async () => {
    const f = fakeFetch(new Response(null, { status: 429, headers: { 'retry-after': '3' } }));
    expect(await sendNtfy(asFetch(f), 'https://n', null, {})).toMatchObject({ retry: true, retryAfterMs: 3000 });
  });
  it('timeouts and network errors', async () => {
    expect(await sendDiscord(asFetch(fakeFetch(named('TimeoutError'))), 'u', {})).toEqual({ ok: false, retry: true, reason: 'timeout' });
    expect(await sendDiscord(asFetch(fakeFetch(named('AbortError'))), 'u', {})).toMatchObject({ reason: 'timeout' });
    expect(await sendNtfy(asFetch(fakeFetch(new TypeError('fetch failed'))), 'https://n', null, {})).toEqual({ ok: false, retry: true, reason: 'network' });
  });
  it('failureText', () => {
    expect(failureText({ ok: false, retry: false, reason: 'status', status: 400 })).toBe('the server answered 400');
    expect(failureText({ ok: false, retry: true, reason: 'timeout' })).toBe("the server didn't answer in time");
    expect(failureText({ ok: false, retry: true, reason: 'network' })).toBe("couldn't reach the server");
  });
});
