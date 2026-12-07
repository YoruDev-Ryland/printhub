import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { auditLog, meta, ntfySettings, printers, users } from '../src/db/schema.js';
import type { Db } from '../src/db/client.js';
import type { FetchFn } from '../src/notifications/senders.js';
import { testApp } from './helpers.js';

const PASSWORD = 'correct horse battery';
const INSTALL_TOKEN = 'INSTALLtokenSEGMENT123';
const PRINTER_TOKEN = 'PRINTERtokenSEGMENT456';
const INSTALL_URL = `https://discord.com/api/webhooks/111/${INSTALL_TOKEN}`;
const PRINTER_URL = `https://discord.com/api/webhooks/222/${PRINTER_TOKEN}`;

let app: FastifyInstance;
let db: Db;
let requests: Array<{ url: string; body: unknown; headers: Record<string, string> }>;
let respond: () => Response | Promise<Response>;

const fakeFetch: FetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
  requests.push({
    url: String(url),
    body: JSON.parse(String(init?.body)),
    headers: init?.headers as Record<string, string>,
  });
  return respond();
}) as FetchFn;

afterEach(async () => {
  await app?.close();
});

const cookieOf = (res: { cookies: { name: string; value: string }[] }) =>
  `ph_session=${res.cookies.find((x) => x.name === 'ph_session')!.value}`;

const idOf = (username: string) => db.select({ id: users.id }).from(users).where(eq(users.username, username)).get()!.id;

/** alice (admin, owns the printer), bob (operator), carol (stranger). */
async function boot() {
  requests = [];
  respond = () => new Response(null, { status: 204 });
  ({ app, db } = await testApp({ publicUrl: 'https://hub.example' }, { fetchFn: fakeFetch }));
  await app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'alice', password: PASSWORD } });
  const alice = cookieOf(
    await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } }),
  );
  const add = async (username: string) => {
    const inv = await app.inject({ method: 'POST', url: '/api/invites', headers: { cookie: alice }, payload: {} });
    return cookieOf(
      await app.inject({ method: 'POST', url: `/api/invites/${inv.json().token}/accept`, payload: { username, password: PASSWORD } }),
    );
  };
  const bob = await add('bob');
  const carol = await add('carol');
  const pid = (
    await app.inject({
      method: 'POST',
      url: '/api/printers',
      headers: { cookie: alice },
      payload: { name: 'Bench', driver: 'sim', config: { profile: 'p2s' }, ownerUserIds: [idOf('alice')] },
    })
  ).json().id as string;
  await app.inject({
    method: 'PUT',
    url: `/api/printers/${pid}/access/${idOf('bob')}`,
    headers: { cookie: alice },
    payload: { role: 'operator', estop: false },
  });
  return { alice, bob, carol, pid };
}

const call = (cookie: string, method: 'GET' | 'PUT' | 'POST' | 'DELETE' | 'PATCH', url: string, payload?: object) =>
  app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });

const NTFY = { server: 'https://ntfy.example', topic: 'my-topic', enabled: true };

describe('my notifications', () => {
  it('returns defaults for a new user', async () => {
    const { bob } = await boot();
    const res = await call(bob, 'GET', '/api/me/notifications');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      prefs: { finished: 'mine', failed: 'mine', attention: 'mine', bed: 'mine', approval: 'owned', maintenance: 'owned' },
      ntfy: null,
      linksEnabled: true,
    });
  });

  it('prefs round-trip, other users unaffected', async () => {
    const { alice, bob } = await boot();
    expect((await call(bob, 'PUT', '/api/me/notifications/prefs', { finished: 'all', approval: 'off' })).statusCode).toBe(204);
    expect((await call(bob, 'GET', '/api/me/notifications')).json().prefs).toEqual({
      finished: 'all',
      failed: 'mine',
      attention: 'mine',
      bed: 'mine',
      approval: 'off',
      maintenance: 'owned',
    });
    expect((await call(alice, 'GET', '/api/me/notifications')).json().prefs.finished).toBe('mine');
  });

  it('BAD_SCOPE for approval scopes other than off or owned', async () => {
    const { bob } = await boot();
    const res = await call(bob, 'PUT', '/api/me/notifications/prefs', { approval: 'all' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('Approval requests can only be off or for printers you own');
  });

  it('maintenance reminders are only off or owned', async () => {
    const { bob } = await boot();
    for (const scope of ['mine', 'all']) {
      const res = await call(bob, 'PUT', '/api/me/notifications/prefs', { maintenance: scope });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('Maintenance reminders can only be off or for printers you own');
    }
    expect((await call(bob, 'PUT', '/api/me/notifications/prefs', { maintenance: 'off' })).statusCode).toBe(204);
    expect((await call(bob, 'GET', '/api/me/notifications')).json().prefs.maintenance).toBe('off');
  });

  it('needs a session', async () => {
    await boot();
    expect((await app.inject({ method: 'GET', url: '/api/me/notifications' })).statusCode).toBe(401);
  });

  it('ntfy: the token is never returned; undefined keeps it and null clears it', async () => {
    const { bob } = await boot();
    expect((await call(bob, 'PUT', '/api/me/notifications/ntfy', { ...NTFY, token: 'SECRETTOKEN' })).statusCode).toBe(204);
    let res = await call(bob, 'GET', '/api/me/notifications');
    expect(res.json().ntfy).toEqual({ server: 'https://ntfy.example', topic: 'my-topic', hasToken: true, enabled: true });
    expect(res.body).not.toContain('SECRETTOKEN');
    expect(db.select().from(ntfySettings).get()!.tokenEnc).not.toContain('SECRETTOKEN');

    await call(bob, 'PUT', '/api/me/notifications/ntfy', { ...NTFY, topic: 'other', enabled: false });
    res = await call(bob, 'GET', '/api/me/notifications');
    expect(res.json().ntfy).toEqual({ server: 'https://ntfy.example', topic: 'other', hasToken: true, enabled: false });

    await call(bob, 'PUT', '/api/me/notifications/ntfy', { ...NTFY, token: null });
    expect((await call(bob, 'GET', '/api/me/notifications')).json().ntfy.hasToken).toBe(false);

    expect((await call(bob, 'DELETE', '/api/me/notifications/ntfy')).statusCode).toBe(204);
    expect((await call(bob, 'GET', '/api/me/notifications')).json().ntfy).toBeNull();
  });

  it('rejects a bad topic and server', async () => {
    const { bob } = await boot();
    const topic = await call(bob, 'PUT', '/api/me/notifications/ntfy', { ...NTFY, topic: 'no spaces' });
    expect(topic.json().error).toBe('Topics use letters, numbers, - and _ (up to 64)');
    const server = await call(bob, 'PUT', '/api/me/notifications/ntfy', { ...NTFY, server: 'ftp://x' });
    expect(server.json().error).toBe("Enter the ntfy server's address, such as https://ntfy.sh");
  });
});

describe('Discord settings', () => {
  it('admin routes are for site admins', async () => {
    const { bob } = await boot();
    expect((await call(bob, 'GET', '/api/admin/notifications')).statusCode).toBe(403);
    expect((await call(bob, 'PUT', '/api/admin/notifications/discord', { url: INSTALL_URL })).statusCode).toBe(403);
    expect((await call(bob, 'POST', '/api/admin/notifications/discord/test')).statusCode).toBe(403);
  });

  it('install webhook: set, keep, change kinds, clear; audited without the URL', async () => {
    const { alice } = await boot();
    let res = await call(alice, 'GET', '/api/admin/notifications');
    expect(res.json()).toEqual({ discord: { configured: false, kinds: ['finished', 'failed', 'attention', 'bed', 'maintenance'] } });

    expect((await call(alice, 'PUT', '/api/admin/notifications/discord', { url: INSTALL_URL })).statusCode).toBe(204);
    await call(alice, 'PUT', '/api/admin/notifications/discord', { kinds: ['failed', 'failed', 'approval'] });
    res = await call(alice, 'GET', '/api/admin/notifications');
    expect(res.json()).toEqual({ discord: { configured: true, kinds: ['failed', 'approval'] } });

    const rows = db.select().from(auditLog).where(eq(auditLog.action, 'notifications_discord_changed')).all();
    expect(rows.map((r) => JSON.parse(r.detailJson!))).toEqual([
      { configured: true, kinds: ['finished', 'failed', 'attention', 'bed', 'maintenance'] },
      { configured: true, kinds: ['failed', 'approval'] },
    ]);

    await call(alice, 'PUT', '/api/admin/notifications/discord', { url: null });
    expect((await call(alice, 'GET', '/api/admin/notifications')).json().discord.configured).toBe(false);
  });

  it('rejects a URL that is not a Discord webhook', async () => {
    const { alice } = await boot();
    const res = await call(alice, 'PUT', '/api/admin/notifications/discord', { url: 'https://example.com/hook' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("That isn't a Discord webhook URL");
  });

  it('printer webhook: managers only; an operator gets 403 and a stranger 404', async () => {
    const { alice, bob, carol, pid } = await boot();
    expect((await call(bob, 'PUT', `/api/printers/${pid}/discord`, { url: PRINTER_URL })).statusCode).toBe(403);
    expect((await call(carol, 'PUT', `/api/printers/${pid}/discord`, { url: PRINTER_URL })).statusCode).toBe(404);
    expect((await call(bob, 'POST', `/api/printers/${pid}/discord/test`)).statusCode).toBe(403);
    expect((await call(carol, 'POST', `/api/printers/${pid}/discord/test`)).statusCode).toBe(404);
    expect((await call(bob, 'PATCH', `/api/printers/${pid}`, { discordShared: true })).statusCode).toBe(403);

    expect((await call(alice, 'PUT', `/api/printers/${pid}/discord`, { url: PRINTER_URL })).statusCode).toBe(204);
    const row = db.select().from(printers).where(eq(printers.id, pid)).get()!;
    expect(row.discordWebhookEnc).toBeTruthy();
    expect(row.discordWebhookEnc).not.toContain(PRINTER_TOKEN);
    const audits = db.select().from(auditLog).where(eq(auditLog.action, 'printer_discord_changed')).all();
    expect(audits).toHaveLength(1);
    expect(audits[0]!.printerId).toBe(pid);
    expect(JSON.parse(audits[0]!.detailJson!)).toEqual({ configured: true });

    await call(alice, 'PUT', `/api/printers/${pid}/discord`, { url: null });
    expect(db.select().from(printers).where(eq(printers.id, pid)).get()!.discordWebhookEnc).toBeNull();
  });

  it('PATCH discordShared is stored and audited as a changed field', async () => {
    const { alice, pid } = await boot();
    const res = await call(alice, 'PATCH', `/api/printers/${pid}`, { discordShared: true });
    expect(res.statusCode).toBe(200);
    expect(db.select().from(printers).where(eq(printers.id, pid)).get()!.discordShared).toBe(true);
    const row = db.select().from(auditLog).where(eq(auditLog.action, 'printer_updated')).all().at(-1)!;
    expect(JSON.parse(row.detailJson!)).toEqual({ fields: ['discordShared'] });
  });

  it('/config shows the webhook flags once they are set', async () => {
    const { alice, pid } = await boot();
    let cfg = (await call(alice, 'GET', `/api/printers/${pid}/config`)).json();
    expect(cfg).toMatchObject({ discordShared: false, hasDiscordWebhook: false, sharedDiscordConfigured: false });

    await call(alice, 'PUT', '/api/admin/notifications/discord', { url: INSTALL_URL });
    await call(alice, 'PUT', `/api/printers/${pid}/discord`, { url: PRINTER_URL });
    await call(alice, 'PATCH', `/api/printers/${pid}`, { discordShared: true });
    cfg = (await call(alice, 'GET', `/api/printers/${pid}/config`)).json();
    expect(cfg).toMatchObject({ discordShared: true, hasDiscordWebhook: true, sharedDiscordConfigured: true });
  });

  it('responses never contain the webhook', async () => {
    const { alice, pid } = await boot();
    await call(alice, 'PUT', '/api/admin/notifications/discord', { url: INSTALL_URL });
    await call(alice, 'PUT', `/api/printers/${pid}/discord`, { url: PRINTER_URL });
    for (const url of ['/api/admin/notifications', `/api/printers/${pid}/config`, '/api/printers', '/api/admin/printers', '/api/me/notifications']) {
      const body = (await call(alice, 'GET', url)).body;
      for (const t of [INSTALL_TOKEN, PRINTER_TOKEN, '/webhooks/']) expect(body, url).not.toContain(t);
    }
    const detail = db.select().from(auditLog).all().map((r) => r.detailJson ?? '').join('\n');
    for (const t of [INSTALL_TOKEN, PRINTER_TOKEN, '/webhooks/']) expect(detail).not.toContain(t);
    expect(db.select().from(meta).where(eq(meta.key, 'discord_webhook_enc')).get()!.value).not.toContain(INSTALL_TOKEN);
  });
});

describe('test sends', () => {
  it('ntfy: ok answers 204 after one request carrying the test message and token', async () => {
    const { bob } = await boot();
    await call(bob, 'PUT', '/api/me/notifications/ntfy', { ...NTFY, token: 'TOK' });
    const res = await call(bob, 'POST', '/api/me/notifications/test');
    expect(res.statusCode).toBe(204);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe('https://ntfy.example/');
    expect(requests[0]!.body).toMatchObject({ topic: 'my-topic', title: 'Printhub test' });
    expect(requests[0]!.headers.authorization).toBe('Bearer TOK');
  });

  it('ntfy: not set answers 409', async () => {
    const { bob } = await boot();
    const res = await call(bob, 'POST', '/api/me/notifications/test');
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('Set up ntfy first');
    expect(requests).toHaveLength(0);
  });

  it('a 400 from the server is a 502 with the reason', async () => {
    const { bob } = await boot();
    await call(bob, 'PUT', '/api/me/notifications/ntfy', NTFY);
    respond = () => new Response('nope', { status: 400 });
    const res = await call(bob, 'POST', '/api/me/notifications/test');
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toBe("Couldn't deliver the test: the server answered 400");
  });

  it('a timeout is reported as such', async () => {
    const { bob } = await boot();
    await call(bob, 'PUT', '/api/me/notifications/ntfy', NTFY);
    respond = () => {
      throw new DOMException('timed out', 'TimeoutError');
    };
    const res = await call(bob, 'POST', '/api/me/notifications/test');
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toBe("Couldn't deliver the test: the server didn't answer in time");
  });

  it('two tests within 5 s: the second is 429, across all test routes', async () => {
    const { alice } = await boot();
    await call(alice, 'PUT', '/api/me/notifications/ntfy', NTFY);
    await call(alice, 'PUT', '/api/admin/notifications/discord', { url: INSTALL_URL });
    expect((await call(alice, 'POST', '/api/me/notifications/test')).statusCode).toBe(204);
    const res = await call(alice, 'POST', '/api/admin/notifications/discord/test');
    expect(res.statusCode).toBe(429);
    expect(res.json().error).toBe('Wait a few seconds before sending another test');
    expect(requests).toHaveLength(1);
  });

  it('the rate limit is checked before "not set"', async () => {
    const { alice } = await boot();
    await call(alice, 'PUT', '/api/me/notifications/ntfy', NTFY);
    await call(alice, 'POST', '/api/me/notifications/test');
    expect((await call(alice, 'POST', '/api/admin/notifications/discord/test')).statusCode).toBe(429);
  });

  it('a user is not limited by someone else\'s test', async () => {
    const { alice, bob } = await boot();
    await call(alice, 'PUT', '/api/me/notifications/ntfy', NTFY);
    await call(bob, 'PUT', '/api/me/notifications/ntfy', NTFY);
    expect((await call(alice, 'POST', '/api/me/notifications/test')).statusCode).toBe(204);
    expect((await call(bob, 'POST', '/api/me/notifications/test')).statusCode).toBe(204);
  });

  it('install Discord: 409 when unset, an embed to the webhook when set', async () => {
    const { alice } = await boot();
    const none = await call(alice, 'POST', '/api/admin/notifications/discord/test');
    expect(none.statusCode).toBe(409);
    expect(none.json().error).toBe('Add a Discord webhook first');
    await call(alice, 'PUT', '/api/admin/notifications/discord', { url: INSTALL_URL });
    // The 409 above did not use up the window.
    const ok = await call(alice, 'POST', '/api/admin/notifications/discord/test');
    expect(ok.statusCode).toBe(204);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe(INSTALL_URL);
    expect(requests[0]!.body).toMatchObject({ username: 'Printhub', embeds: [{ title: 'Printhub test' }] });
  });

  it('printer Discord test uses only the printer\'s own webhook', async () => {
    const { alice, pid } = await boot();
    const test = () => call(alice, 'POST', `/api/printers/${pid}/discord/test`);
    // Each send needs a fresh rate-limit window, so move the clock forward between them.
    const realNow = Date.now;
    let offset = 0;
    Date.now = () => realNow() + offset;
    try {
      const none = await test();
      expect(none.statusCode).toBe(409);
      expect(none.json().error).toBe('Add a Discord webhook first');
      await call(alice, 'PUT', '/api/admin/notifications/discord', { url: INSTALL_URL });
      await call(alice, 'PATCH', `/api/printers/${pid}`, { discordShared: true });
      expect((await test()).statusCode).toBe(409);
      expect(requests).toHaveLength(0);
      await call(alice, 'PUT', `/api/printers/${pid}/discord`, { url: PRINTER_URL });
      expect((await test()).statusCode).toBe(204);
      expect(requests.at(-1)!.url).toBe(PRINTER_URL);
      offset += 6000;
      await call(alice, 'PUT', `/api/printers/${pid}/discord`, { url: null });
      expect((await test()).statusCode).toBe(409);
    } finally {
      Date.now = realNow;
    }
  });

  it('an unreadable stored secret counts as not set and the blob is not logged', async () => {
    const { alice, bob } = await boot();
    const warnings: unknown[][] = [];
    const orig = app.log.warn.bind(app.log);
    (app.log as { warn: unknown }).warn = (...a: unknown[]) => {
      warnings.push(a);
      return (orig as (...x: unknown[]) => void)(...a);
    };
    await call(alice, 'PUT', '/api/admin/notifications/discord', { url: INSTALL_URL });
    const row = db.select().from(meta).where(eq(meta.key, 'discord_webhook_enc')).get()!;
    const tampered = row.value.slice(0, -4) + (row.value.endsWith('AAAA') ? 'BBBB' : 'AAAA');
    db.update(meta).set({ value: tampered }).where(eq(meta.key, 'discord_webhook_enc')).run();
    const res = await call(alice, 'POST', '/api/admin/notifications/discord/test');
    expect(res.statusCode).toBe(409);
    expect(requests).toHaveLength(0);
    expect((await call(alice, 'GET', '/api/admin/notifications')).json().discord.configured).toBe(false);
    expect(warnings.length).toBeGreaterThan(0);
    expect(JSON.stringify(warnings)).not.toContain(tampered);

    await call(bob, 'PUT', '/api/me/notifications/ntfy', { ...NTFY, token: 'TOK' });
    const n = db.select().from(ntfySettings).get()!;
    db.update(ntfySettings).set({ tokenEnc: n.tokenEnc!.slice(0, -4) + (n.tokenEnc!.endsWith('AAAA') ? 'BBBB' : 'AAAA') }).run();
    expect((await call(bob, 'POST', '/api/me/notifications/test')).statusCode).toBe(409);
  });
});
