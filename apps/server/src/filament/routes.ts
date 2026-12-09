import type { FastifyInstance } from 'fastify';
import { SpoolInputSchema, type ConsoleView } from '@printhub/shared';
import { audit } from '../audit/log.js';
import { parse } from '../auth/routes.js';
import { HttpError } from '../http-error.js';
import { requirePrinterPermission } from '../printers/access.js';

type IdParams = { Params: { id: string } };
type SlotParams = { Params: { id: string; slotId: string } };

/** Spools Printhub keeps count of, and the printer's console. */
export async function filamentRoutes(app: FastifyInstance): Promise<void> {
  const { db } = app;

  app.get<IdParams>('/api/printers/:id/console', async (req): Promise<ConsoleView> => {
    await requirePrinterPermission(req, req.params.id, 'console');
    return { lines: app.drivers.get(req.params.id)?.consoleLines?.() ?? [] };
  });

  app.put<SlotParams>('/api/printers/:id/spools/:slotId', async (req, reply) => {
    const { id, slotId } = req.params;
    const me = await requirePrinterPermission(req, id, 'print');
    const input = parse(SpoolInputSchema, req.body);
    if (!app.spools.has(id, slotId)) {
      // Only where the printer itself doesn't say what is left: a slot on a toolhead it reports no percentage for.
      const slot = app.drivers.snapshot(id)?.slots.find((s) => s.id === slotId);
      if (!slot) throw new HttpError(409, 'The printer is not reporting that filament slot right now');
      if (slot.source.kind !== 'toolhead' || slot.remainingPct !== null) throw new HttpError(409, 'This printer keeps count of that spool itself');
    }
    app.spools.set(id, slotId, input);
    audit(db, { userId: me.id, printerId: id, action: 'spool_set', detail: { slotId, capacityG: input.capacityG, remainingG: input.remainingG } });
    app.drivers.republish(id);
    return reply.code(204).send();
  });

  app.delete<SlotParams>('/api/printers/:id/spools/:slotId', async (req, reply) => {
    const { id, slotId } = req.params;
    const me = await requirePrinterPermission(req, id, 'print');
    if (app.spools.has(id, slotId)) {
      app.spools.remove(id, slotId);
      audit(db, { userId: me.id, printerId: id, action: 'spool_removed', detail: { slotId } });
      app.drivers.republish(id);
    }
    return reply.code(204).send();
  });
}
