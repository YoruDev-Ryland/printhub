import { open } from 'node:fs/promises';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AGENT_CLOSE, AGENT_FEATURE_PRINT, type AgentSummary } from '@printhub/shared';
import { requireAdmin } from '../auth/guard.js';
import { parse } from '../auth/routes.js';
import { HttpError } from '../http-error.js';
import { keepAlive, setMaxPayload } from '../live/socket-utils.js';
import { agentForKey, createAgent, listLiveAgents, revokeAgent, rotateAgentKey, type AgentRow } from './registry.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by {@link requireAgent} on agent endpoints. */
    agent: AgentRow | null;
  }
}

const createBody = z.object({ name: z.string().trim().min(1, 'name is required').max(100) });

type IdParams = { Params: { id: string } };

/** Inbound limit on agent sockets: a frame reply (base64 JPEG) or a go2rtc video segment. */
export const AGENT_MAX_PAYLOAD = 16 * 1024 * 1024;

/** preValidation for agent sockets: `Authorization: Bearer pha_…`, unknown or revoked → 401 before the upgrade. */
export async function requireAgent(req: FastifyRequest): Promise<AgentRow> {
  const m = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '');
  const agent = m ? agentForKey(req.server.db, m[1]!) : null;
  if (!agent) throw new HttpError(401, 'Invalid agent key');
  req.agent = agent;
  return agent;
}

/** `features`: what the connected agent announced; null while it is not connected. */
function summary(row: AgentRow & { printerCount: number }, features: string[] | null): AgentSummary {
  return {
    id: row.id,
    name: row.name,
    connected: features !== null,
    lastSeenAt: row.lastSeenAt === null ? null : new Date(row.lastSeenAt).toISOString(),
    version: row.lastVersion,
    platform: row.lastPlatform,
    printerCount: row.printerCount,
    canPrint: features ? features.includes(AGENT_FEATURE_PRINT) : null,
  };
}

export async function agentRoutes(app: FastifyInstance): Promise<void> {
  const { db } = app;
  app.decorateRequest('agent', null);

  // Admin API. Keys are returned once, at creation or rotation; never listed, logged or audited.

  app.get('/api/admin/agents', { preHandler: requireAdmin }, async (): Promise<AgentSummary[]> =>
    listLiveAgents(db).map((a) => summary(a, app.agents.features(a.id))),
  );

  app.post('/api/admin/agents', { preHandler: requireAdmin }, async (req, reply) => {
    const { name } = parse(createBody, req.body);
    const { agent, key } = createAgent(db, req.user!.id, name);
    return reply.code(201).send({ agent: summary({ ...agent, printerCount: 0 }, null), key });
  });

  app.post<IdParams>('/api/admin/agents/:id/rotate-key', { preHandler: requireAdmin }, async (req) => {
    const key = rotateAgentKey(db, req.user!.id, req.params.id);
    app.agents.disconnect(req.params.id, AGENT_CLOSE.revoked, 'key revoked');
    return { key };
  });

  app.delete<IdParams>('/api/admin/agents/:id', { preHandler: requireAdmin }, async (req, reply) => {
    revokeAgent(db, req.user!.id, req.params.id);
    app.agents.disconnect(req.params.id, AGENT_CLOSE.revoked, 'key revoked');
    return reply.code(204).send();
  });

  // Agent sockets. Agents send no Origin header; the Bearer key is the only credential.
  // They carry camera frames (base64 JPEGs) and video segments, so they get a larger inbound limit than browsers.

  app.get('/api/agent/connect', { websocket: true, preValidation: requireAgent }, (socket, req) => {
    setMaxPayload(socket, AGENT_MAX_PAYLOAD);
    app.agents.accept(socket, req.agent!);
  });

  // One-time file downloads for `print`. Wrong agent, used, expired or unknown ids all get the same 404.
  // The file is streamed, never buffered.
  app.get<{ Params: { transferId: string } }>('/api/agent/files/:transferId', { preValidation: requireAgent }, async (req, reply) => {
    const transfer = app.agents.transfers.take(req.agent!.id, req.params.transferId);
    const file = transfer ? await open(transfer.path).catch(() => null) : null;
    if (!file) throw new HttpError(404, 'Not found');
    let size: number;
    try {
      ({ size } = await file.stat());
    } catch (e) {
      await file.close();
      throw e;
    }
    return reply
      .header('content-length', size)
      .header('cache-control', 'no-store')
      .type('application/octet-stream')
      .send(file.createReadStream());
  });

  app.get<{ Params: { streamId: string } }>(
    '/api/agent/streams/:streamId',
    {
      websocket: true,
      preValidation: async (req: FastifyRequest<{ Params: { streamId: string } }>) => {
        const agent = await requireAgent(req);
        if (!app.agents.expectsStream(agent.id, req.params.streamId)) throw new HttpError(404, 'Unknown stream');
      },
    },
    (socket, req) => {
      setMaxPayload(socket, AGENT_MAX_PAYLOAD);
      keepAlive(socket);
      app.agents.deliverStream(req.agent!.id, req.params.streamId, socket);
    },
  );
}
