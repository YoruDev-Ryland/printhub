import { fastifyCookie } from '@fastify/cookie';
import { can } from '@printhub/shared';
import type { FastifyInstance } from 'fastify';
import { requireUser } from '../auth/guard.js';
import { SESSION_COOKIE, hashToken } from '../auth/sessions.js';
import { printers } from '../db/schema.js';
import { offlineSnapshot } from '@printhub/drivers';
import { assertSameOrigin } from '../http/origin.js';
import { grantFor } from '../printers/access.js';
import { keepAlive, sendLatest } from './socket-utils.js';

const POLICY_VIOLATION = 1008;

/**
 * GET /api/live. Each socket keeps a printerId -> canView cache that is only changed by bus events
 * (grantsChanged / printerRemoved), so a snapshot is never sent for a printer the user cannot view.
 */
export async function liveRoutes(app: FastifyInstance): Promise<void> {
  const { db, bus } = app;

  // Unauthenticated upgrades are answered with a plain 401 before the handshake completes.
  app.get('/api/live', { websocket: true, preValidation: [async (req) => assertSameOrigin(req), requireUser] }, (socket, req) => {
    const userId = req.user!.id;
    const tokenHash = hashToken(fastifyCookie.parse(req.headers.cookie ?? '')[SESSION_COOKIE] ?? '');
    const canView = new Map<string, boolean>();
    /** Printers whose console this user may read. */
    const canConsole = new Set<string>();
    // Snapshots are superseded by the next one, so a backed-up client skips them; removed/grantChanged are never dropped.
    const send = (msg: { type: string; [k: string]: unknown }): void => {
      if (socket.readyState !== socket.OPEN) return;
      const data = JSON.stringify(msg);
      if (msg.type === 'snapshot') sendLatest(socket, data);
      else socket.send(data);
    };
    const sendSnapshot = (printerId: string): void => {
      const driver = app.drivers.get(printerId);
      const snapshot = driver?.snapshot() ?? app.drivers.snapshot(printerId) ?? offlineSnapshot(printerId);
      send({ type: 'snapshot', snapshot });
    };
    const refresh = (printerId: string): void => {
      const grant = grantFor(db, printerId, userId);
      const now = can(grant, 'view');
      if (can(grant, 'console')) canConsole.add(printerId);
      else canConsole.delete(printerId);
      const before = canView.get(printerId) ?? false;
      canView.set(printerId, now);
      if (now && !before) sendSnapshot(printerId);
      else if (!now && before) send({ type: 'removed', printerId });
      else if (now && before) send({ type: 'grantChanged', printerId }); // role/estop changed; the UI refetches
    };

    const unsubscribe = bus.subscribe((e) => {
      switch (e.type) {
        case 'snapshot':
          if (canView.get(e.snapshot.printerId)) send({ type: 'snapshot', snapshot: e.snapshot });
          break;
        case 'console':
          if (canConsole.has(e.printerId)) send({ type: 'console', printerId: e.printerId, lines: e.lines, reset: e.reset });
          break;
        case 'job':
          if (canView.get(e.printerId)) send({ type: 'job', printerId: e.printerId, job: e.job });
          break;
        case 'queueChanged':
          // No payload: each client refetches GET /api/queue, which applies its own visibility rules.
          send({ type: 'queue' });
          break;
        case 'grantsChanged':
          if (e.userId === userId) refresh(e.printerId);
          break;
        case 'printerRemoved':
          if (canView.get(e.printerId)) send({ type: 'removed', printerId: e.printerId });
          canView.delete(e.printerId);
          canConsole.delete(e.printerId);
          break;
        case 'sessionEnded':
          if (e.userId === userId && (!e.tokenHash || e.tokenHash === tokenHash)) {
            canView.clear();
            canConsole.clear();
            socket.close(POLICY_VIOLATION, 'session ended');
          }
          break;
      }
    });
    const stopKeepAlive = keepAlive(socket);
    socket.on('close', unsubscribe);
    socket.on('error', () => {
      unsubscribe();
      stopKeepAlive();
    });

    for (const { id } of db.select({ id: printers.id }).from(printers).all()) refresh(id);
  });
}
