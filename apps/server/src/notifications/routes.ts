import type { FastifyInstance } from 'fastify';
import {
  DiscordBodySchema,
  NtfyBodySchema,
  PrefsBodySchema,
  PrinterDiscordBodySchema,
  type AdminNotificationsView,
  type MyNotificationsView,
} from '@printhub/shared';
import { audit } from '../audit/log.js';
import { requireAdmin, requireUser } from '../auth/guard.js';
import { parse } from '../auth/routes.js';
import { HttpError } from '../http-error.js';
import { requirePrinterPermission } from '../printers/access.js';
import { discordPayload, ntfyPayload, testEvent } from './format.js';
import { failureText, sendDiscord, sendNtfy, type SendResult } from './senders.js';
import {
  clearNtfy,
  getInstallDiscord,
  getNtfy,
  getPrefs,
  getPrinterDiscord,
  setInstallDiscord,
  setNtfy,
  setPrefs,
  setPrinterDiscordUrl,
} from './settings.js';

const TEST_INTERVAL_MS = 5000;

export async function notificationRoutes(app: FastifyInstance): Promise<void> {
  const { db, config } = app;
  const key = config.secretKey;

  // One test send per user per few seconds, across every test endpoint.
  const lastTest = new Map<string, number>();
  const checkRate = (userId: string): void => {
    const last = lastTest.get(userId);
    if (last !== undefined && Date.now() - last < TEST_INTERVAL_MS) {
      throw new HttpError(429, 'Wait a few seconds before sending another test');
    }
  };
  const markTest = (userId: string): void => {
    lastTest.set(userId, Date.now());
    // Entries older than the interval no longer matter; keep the map from growing.
    for (const [id, at] of lastTest) if (Date.now() - at >= TEST_INTERVAL_MS) lastTest.delete(id);
  };
  const settle = (r: SendResult): void => {
    if (!r.ok) throw new HttpError(502, `Couldn't deliver the test: ${failureText(r)}`);
  };

  app.get('/api/me/notifications', { preHandler: requireUser }, async (req): Promise<MyNotificationsView> => {
    const me = req.user!;
    const ntfy = getNtfy(db, key, me.id, req.log);
    return {
      prefs: getPrefs(db, me.id),
      ntfy: ntfy && { server: ntfy.server, topic: ntfy.topic, hasToken: ntfy.token !== null, enabled: ntfy.enabled },
      linksEnabled: config.publicUrl !== null,
    };
  });

  app.put('/api/me/notifications/prefs', { preHandler: requireUser }, async (req, reply) => {
    setPrefs(db, req.user!.id, parse(PrefsBodySchema, req.body));
    return reply.code(204).send();
  });

  app.put('/api/me/notifications/ntfy', { preHandler: requireUser }, async (req, reply) => {
    setNtfy(db, key, req.user!.id, parse(NtfyBodySchema, req.body));
    return reply.code(204).send();
  });

  app.delete('/api/me/notifications/ntfy', { preHandler: requireUser }, async (req, reply) => {
    clearNtfy(db, req.user!.id);
    return reply.code(204).send();
  });

  app.post('/api/me/notifications/test', { preHandler: requireUser }, async (req, reply) => {
    const me = req.user!;
    checkRate(me.id);
    const ntfy = getNtfy(db, key, me.id, req.log);
    if (!ntfy) throw new HttpError(409, 'Set up ntfy first');
    markTest(me.id);
    settle(await sendNtfy(app.fetchFn, ntfy.server, ntfy.token, ntfyPayload(testEvent({ at: Date.now() }), ntfy.topic)));
    return reply.code(204).send();
  });

  app.get('/api/admin/notifications', { preHandler: requireAdmin }, async (req): Promise<AdminNotificationsView> => {
    const d = getInstallDiscord(db, key, req.log);
    return { discord: { configured: d.url !== null, kinds: d.kinds } };
  });

  app.put('/api/admin/notifications/discord', { preHandler: requireAdmin }, async (req, reply) => {
    const body = parse(DiscordBodySchema, req.body);
    setInstallDiscord(db, key, body);
    const d = getInstallDiscord(db, key, req.log);
    audit(db, { userId: req.user!.id, action: 'notifications_discord_changed', detail: { configured: d.url !== null, kinds: d.kinds } });
    return reply.code(204).send();
  });

  app.post('/api/admin/notifications/discord/test', { preHandler: requireAdmin }, async (req, reply) => {
    const me = req.user!;
    checkRate(me.id);
    const { url } = getInstallDiscord(db, key, req.log);
    if (!url) throw new HttpError(409, 'Add a Discord webhook first');
    markTest(me.id);
    settle(await sendDiscord(app.fetchFn, url, discordPayload(testEvent({ at: Date.now() }))));
    return reply.code(204).send();
  });

  type IdParams = { Params: { id: string } };

  app.put<IdParams>('/api/printers/:id/discord', async (req, reply) => {
    const me = await requirePrinterPermission(req, req.params.id, 'manage');
    const { url } = parse(PrinterDiscordBodySchema, req.body);
    setPrinterDiscordUrl(db, key, req.params.id, url);
    audit(db, { userId: me.id, printerId: req.params.id, action: 'printer_discord_changed', detail: { configured: url !== null } });
    return reply.code(204).send();
  });

  app.post<IdParams>('/api/printers/:id/discord/test', async (req, reply) => {
    const me = await requirePrinterPermission(req, req.params.id, 'manage');
    checkRate(me.id);
    const { url } = getPrinterDiscord(db, key, req.params.id, req.log);
    if (!url) throw new HttpError(409, 'Add a Discord webhook first');
    markTest(me.id);
    settle(await sendDiscord(app.fetchFn, url, discordPayload(testEvent({ at: Date.now() }))));
    return reply.code(204).send();
  });
}
