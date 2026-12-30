import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  AGENT_FEATURE_PRINT,
  DriverCommandSchema,
  TEMP_RANGES,
  can,
  type AdminPrinterSummary,
  type Permission,
  type PrinterAccessEntry,
  type PrinterConfigView,
  type HotendView,
  type TempSample,
} from '@printhub/shared';
import { audit } from '../audit/log.js';
import { requireAdmin, requireUser } from '../auth/guard.js';
import { parse } from '../auth/routes.js';
import { jobs, meta, printerGrants, printers, users } from '../db/schema.js';
import { HttpError } from '../http-error.js';
import { CommandStateError, UnsupportedCommandError, type DriverCommand } from '@printhub/drivers';
import { removeTimelapse } from '../timelapse/store.js';
import { activeJob, endJob, removeJobThumbs, setCancelRequested, toJobView } from '../jobs/registry.js';
import { DISCORD_WEBHOOK_KEY } from '../notifications/settings.js';
import { markBedConfirmed } from './bed.js';
import { grantFor, printerExists, requirePrinterPermission, setGrant } from './access.js';
import {
  agentRef,
  createPrinter,
  deletePrinter,
  listAdminPrinters,
  listPrintersFor,
  readSecrets,
  summaryFor,
  updatePrinter,
  writeSecrets,
} from './registry.js';

const MAX_CONFIG_BYTES = 4096;
const configSchema = z
  .record(z.string(), z.unknown())
  .refine((c) => Buffer.byteLength(JSON.stringify(c)) <= MAX_CONFIG_BYTES, 'config is too large (max 4 KiB)');
const secretsSchema = z
  .record(z.string().max(64, 'secret key is too long (max 64 characters)'), z.string().max(1024, 'secret value is too large (max 1 KiB)'))
  .refine((r) => Object.keys(r).length <= 16, 'too many secrets (max 16)');
const createBody = z.object({
  name: z.string().trim().min(1, 'name is required').max(100),
  driver: z.enum(['sim', 'moonraker', 'bambu']),
  config: configSchema,
  secrets: secretsSchema.optional(),
  ownerUserIds: z.array(z.string()).min(1, 'at least one owner is required'),
  /** The agent that runs this printer; omitted = the hub's built-in agent. */
  agentId: z.string().min(1).optional(),
});
const patchBody = z
  .object({
    name: z.string().trim().min(1, 'name is required').max(100).optional(),
    config: configSchema.optional(),
    agentId: z.string().min(1).nullable().optional(),
    /** "Printer model as your slicer names it"; null = use the driver's report. */
    model: z.string().trim().min(1, 'model is required').max(100).nullable().optional(),
    /** Prints by non-owners wait for an owner's approval. */
    requireApproval: z.boolean().optional(),
    /** Events from this printer may post to the install's shared Discord webhook. */
    discordShared: z.boolean().optional(),
    /** Record a timelapse of this printer's prints. */
    timelapse: z.boolean().optional(),
  })
  .strict();
const accessBody = z.object({ role: z.enum(['viewer', 'operator', 'owner']).nullable(), estop: z.boolean() });

// One schema for HTTP bodies and agent `command` messages; it must stay assignable to DriverCommand.
const commandBody: z.ZodType<DriverCommand> = DriverCommandSchema;

// Job commands need at least 'cancelOwnJob'; without 'cancelAnyJob' the active job must also be the caller's.
const COMMAND_PERMISSION: Record<DriverCommand['kind'], Permission> = {
  pause: 'cancelOwnJob',
  resume: 'cancelOwnJob',
  cancel: 'cancelOwnJob',
  estop: 'estop',
  setTemp: 'control',
  setFan: 'control',
  setSpeed: 'control',
  setLight: 'control',
  confirmBedClear: 'confirmBedClear',
  gcode: 'console',
  macro: 'control',
  excludeObject: 'control',
  home: 'control',
  jog: 'control',
  motorsOff: 'control',
};

/** What the audit log keeps of a command: its kind, and for console commands what was sent. */
function commandDetail(cmd: DriverCommand): Record<string, unknown> {
  if (cmd.kind === 'gcode') return { kind: cmd.kind, script: cmd.script.slice(0, 200) };
  if (cmd.kind === 'macro' || cmd.kind === 'excludeObject') return { kind: cmd.kind, name: cmd.name };
  if (cmd.kind === 'home') return { kind: cmd.kind, axes: cmd.axes.join('') || 'all' };
  if (cmd.kind === 'jog') return { kind: cmd.kind, axis: cmd.axis, mm: cmd.mm };
  return { kind: cmd.kind };
}

const JOB_COMMANDS = new Set<DriverCommand['kind']>(['pause', 'resume', 'cancel']);

type IdParams = { Params: { id: string } };

export async function printerRoutes(app: FastifyInstance): Promise<void> {
  const { db, config } = app;

  app.post('/api/printers', { preHandler: requireAdmin }, async (req, reply) => {
    const body = parse(createBody, req.body);
    const problem = app.drivers.configProblem(body.driver, body.config);
    if (problem) throw new HttpError(400, problem);
    // Checked even when none were sent: a driver that needs secrets (Bambu) would otherwise fail every minute forever.
    const secretsProblem = app.drivers.secretsProblem(body.driver, body.secrets ?? {});
    if (secretsProblem) throw new HttpError(400, secretsProblem);
    const p = createPrinter(db, config.secretKey, req.user!.id, body, app.bus);
    void app.drivers.reload(p.id);
    return reply.code(201).send(summaryFor(db, req.user!.id, { ...p, timelapse: true }));
  });

  app.get('/api/printers', { preHandler: requireUser }, async (req) => listPrintersFor(db, req.user!.id));

  app.get<IdParams>('/api/admin/printers', { preHandler: requireAdmin }, async (req): Promise<AdminPrinterSummary[]> =>
    listAdminPrinters(db, req.user!.id),
  );

  app.get<IdParams & { Querystring: { range?: string } }>('/api/printers/:id/temps', async (req): Promise<TempSample[]> => {
    await requirePrinterPermission(req, req.params.id, 'view');
    const range = TEMP_RANGES.find((r) => r === req.query.range) ?? '30m';
    return app.temps.samples(req.params.id, range);
  });

  app.get<IdParams>('/api/printers/:id/hotends', async (req): Promise<HotendView[]> => {
    await requirePrinterPermission(req, req.params.id, 'view');
    return app.hotends.views(req.params.id);
  });

  const agentView = (agentId: string | null): PrinterConfigView['agent'] => {
    const ref = agentRef(db, agentId);
    return ref && { ...ref, canPrint: app.agents.features(ref.id)?.includes(AGENT_FEATURE_PRINT) ?? null };
  };

  app.get<IdParams>('/api/printers/:id/config', async (req): Promise<PrinterConfigView> => {
    await requirePrinterPermission(req, req.params.id, 'manage');
    const row = db.select().from(printers).where(eq(printers.id, req.params.id)).get();
    if (!row) throw new HttpError(404, 'Printer not found');
    return {
      name: row.name,
      driver: row.driver,
      agent: agentView(row.agentId),
      model: row.model,
      config: JSON.parse(row.configJson) as Record<string, unknown>,
      secretKeys: Object.keys(readSecrets(db, config.secretKey, row.id)),
      requireApproval: row.requireApproval,
      discordShared: row.discordShared,
      timelapse: row.timelapse,
      hasDiscordWebhook: row.discordWebhookEnc !== null,
      sharedDiscordConfigured: db.select().from(meta).where(eq(meta.key, DISCORD_WEBHOOK_KEY)).get() !== undefined,
    };
  });

  app.patch<IdParams>('/api/printers/:id', async (req) => {
    const me = await requireUser(req);
    const { id } = req.params;
    const body = parse(patchBody, req.body);
    if (Object.values(body).every((v) => v === undefined)) {
      throw new HttpError(400, 'Nothing to change');
    }
    const mine = grantFor(db, id, me.id);
    // Moving a printer hands its decrypted secrets to the new agent: that takes a site admin who also
    // manages the printer. Without view it stays invisible (404), as everywhere else.
    if (body.agentId !== undefined && !(me.isAdmin && can(mine, 'manage'))) {
      throw new HttpError(can(mine, 'view') ? 403 : 404, can(mine, 'view') ? 'Not allowed' : 'Printer not found');
    }
    if (body.name !== undefined || body.config !== undefined || body.model !== undefined || body.requireApproval !== undefined || body.discordShared !== undefined || body.timelapse !== undefined) {
      await requirePrinterPermission(req, id, 'manage');
    }
    const current = db.select().from(printers).where(eq(printers.id, id)).get();
    if (!current) throw new HttpError(404, 'Printer not found');
    if (body.config !== undefined) {
      const problem = app.drivers.configProblem(current.driver, body.config);
      if (problem) throw new HttpError(400, problem);
    }
    const row = updatePrinter(db, me.id, id, body);
    if (body.timelapse === true) {
      // Turned on mid-print: the print under way is recorded from here on.
      const running = activeJob(db, id);
      const cameras = app.drivers.snapshot(id)?.capabilities.cameras.length ?? 0;
      if (running && running.status === 'printing' && running.timelapseStatus === null && cameras > 0) {
        db.update(jobs).set({ timelapse: true, timelapseStatus: 'capturing' }).where(eq(jobs.id, running.id)).run();
      }
    }
    if (body.config !== undefined || body.agentId !== undefined) void app.drivers.reload(id);
    if (body.requireApproval !== undefined) {
      // Entries waiting for approval on this printer may now go ahead (or wait).
      app.bus.publish({ type: 'queueChanged' });
      app.queue.kick();
    }
    return summaryFor(db, me.id, row);
  });

  app.delete<IdParams>('/api/printers/:id', { preHandler: requireAdmin }, async (req, reply) => {
    // A start in flight would keep uploading to a printer that no longer exists in Printhub.
    const inFlight = activeJob(db, req.params.id);
    if (inFlight) app.starts.abort(inFlight.id);
    const removedJobs = deletePrinter(db, req.user!.id, req.params.id, app.bus);
    void app.drivers.reload(req.params.id);
    // The delete is committed; a thumbnail that can't be removed is only worth a log line.
    removeJobThumbs(config.dataDir, removedJobs, (err, jobId) => req.log.warn({ err, jobId }, 'could not remove a job thumbnail'));
    // A render still running for one of these jobs ends first, so it can't write into a folder that was just removed.
    const jobIds = removedJobs.map((j) => j.id);
    await app.renderer.drop(jobIds);
    await Promise.all(
      jobIds.map((jobId) =>
        removeTimelapse(config.dataDir, jobId).catch((err: unknown) => req.log.warn({ err, jobId }, 'could not remove a job timelapse')),
      ),
    );
    return reply.code(204).send();
  });

  const commandSent = (printerId: string, userId: string, kind: DriverCommand['kind']): void => {
    app.bus.publish({ type: 'commandSent', printerId, userId, kind });
  };

  const recordBedConfirmed = (printerId: string, userId: string): void => {
    markBedConfirmed(db, printerId);
    audit(db, { userId, printerId, action: 'printer_command', detail: { kind: 'confirmBedClear' } });
    commandSent(printerId, userId, 'confirmBedClear');
    app.bus.publish({ type: 'bedConfirmed', printerId });
  };

  app.post<IdParams>('/api/printers/:id/commands', async (req, reply) => {
    const cmd: DriverCommand = parse(commandBody, req.body);
    const me = await requirePrinterPermission(req, req.params.id, COMMAND_PERMISSION[cmd.kind]);
    // A print started outside Printhub has no job, so only 'cancelAnyJob' (owners) can pause or cancel it.
    const job = JOB_COMMANDS.has(cmd.kind) ? activeJob(db, req.params.id) : null;
    if (JOB_COMMANDS.has(cmd.kind) && !can(grantFor(db, req.params.id, me.id), 'cancelAnyJob') && job?.userId !== me.id) {
      throw new HttpError(403, 'Not allowed');
    }
    if (job?.status === 'sending') {
      // Nothing is on the printer yet: a cancel aborts the upload, and the start route ends the job `cancelled`.
      if (cmd.kind !== 'cancel') throw new HttpError(409, `Cannot ${cmd.kind} while the file is being sent`);
      setCancelRequested(db, job.id, true);
      if (!app.starts.abort(job.id)) {
        // No start in flight to settle it (it just finished, or the hub restarted): end it here.
        const row = endJob(db, job.id, ['sending'], 'cancelled', { endedAt: Date.now() });
        if (row) app.bus.publish({ type: 'job', printerId: row.printerId, job: toJobView(db, row) });
      }
      audit(db, { userId: me.id, printerId: req.params.id, action: 'printer_command', detail: { kind: cmd.kind } });
      commandSent(req.params.id, me.id, cmd.kind);
      return reply.code(202).send();
    }
    if (job?.status === 'starting' && cmd.kind === 'cancel') {
      // The start command has left: the printer may begin at any moment, or already has. A start still waiting
      // for the printer's confirmation is aborted and the start route cancels on the printer; otherwise the cancel
      // goes out here. Either way it is best effort, and the tracker cancels again once the printer is seen printing.
      setCancelRequested(db, job.id, true);
      audit(db, { userId: me.id, printerId: req.params.id, action: 'printer_command', detail: { kind: cmd.kind } });
      commandSent(req.params.id, me.id, cmd.kind);
      if (!app.starts.abort(job.id)) {
        try {
          await app.drivers.get(req.params.id)?.command(cmd);
        } catch (err) {
          req.log.warn({ err, jobId: job.id }, 'cancel before the print began failed');
        }
      }
      return reply.code(202).send();
    }
    const driver = app.drivers.get(req.params.id);
    if (!driver) throw new HttpError(409, 'Printer is not connected');
    if (cmd.kind === 'confirmBedClear') {
      // Drivers assume an idle printer's bed is clear, so some have nothing to confirm; the hub records the person's word itself.
      const { state, bedClear } = driver.snapshot();
      if ((state === 'idle' || state === 'finished') && bedClear) {
        recordBedConfirmed(req.params.id, me.id);
        return reply.code(202).send();
      }
    }
    // Before the command: a printer may report idle before the command returns, and the tracker must see the request.
    const cancelling = cmd.kind === 'cancel' && job !== null;
    if (cancelling) setCancelRequested(db, job.id, true);
    // Announced before it is sent for the same reason: a printer may report itself paused before the command
    // returns, and whoever explains the pause must already know who asked. A bed confirmation announces itself
    // once it is recorded.
    if (cmd.kind !== 'confirmBedClear') commandSent(req.params.id, me.id, cmd.kind);
    try {
      await driver.command(cmd);
    } catch (e) {
      if (cancelling) setCancelRequested(db, job.id, false);
      if (e instanceof UnsupportedCommandError) {
        throw new HttpError(409, driver.snapshot().capabilities.readOnlyReason ?? 'Not supported by this printer');
      }
      if (e instanceof CommandStateError) throw new HttpError(409, e.message);
      throw e;
    }
    if (cmd.kind === 'confirmBedClear') {
      recordBedConfirmed(req.params.id, me.id);
      return reply.code(202).send();
    }
    audit(db, { userId: me.id, printerId: req.params.id, action: 'printer_command', detail: commandDetail(cmd) });
    return reply.code(202).send();
  });

  app.get<IdParams>('/api/printers/:id/access', async (req): Promise<PrinterAccessEntry[]> => {
    // Site admins may see and change who uses any printer; using it themselves still takes a role on it.
    const me = await requireUser(req);
    if (!me.isAdmin) await requirePrinterPermission(req, req.params.id, 'manage');
    else if (!printerExists(db, req.params.id)) throw new HttpError(404, 'Printer not found');
    return db
      .select({ userId: users.id, username: users.username, role: printerGrants.role, estop: printerGrants.estop })
      .from(printerGrants)
      .innerJoin(users, eq(users.id, printerGrants.userId))
      .where(eq(printerGrants.printerId, req.params.id))
      .orderBy(users.username)
      .all();
  });

  app.put<IdParams & { Params: { userId: string } }>(
    '/api/printers/:id/access/:userId',
    async (req, reply) => {
      const me = await requireUser(req, reply);
      const { id, userId } = req.params;
      const body = parse(accessBody, req.body);
      const mine = grantFor(db, id, me.id);
      let override = false;
      if (!can(mine, 'manage')) {
        // A site admin may change anyone's role on any printer, their own included. It is audited as an override.
        if (me.isAdmin) {
          if (!printerExists(db, id)) throw new HttpError(404, 'Printer not found');
          override = true;
        } else if (!can(mine, 'view')) {
          throw new HttpError(404, 'Printer not found');
        } else {
          throw new HttpError(403, 'Not allowed');
        }
      }
      if (!db.select({ id: users.id }).from(users).where(eq(users.id, userId)).get()) {
        throw new HttpError(404, 'User not found');
      }
      setGrant(db, id, userId, body, (tx) =>
        audit(tx, {
          userId: me.id,
          printerId: id,
          action: !override ? 'printer_access_changed' : body.role === 'owner' ? 'admin_owner_override' : 'admin_access_override',
          detail: { targetUserId: userId, role: body.role, estop: body.estop },
        }),
        app.bus,
      );
      return reply.code(204).send();
    },
  );

  app.get<IdParams>('/api/printers/:id/secrets', async (req) => {
    await requirePrinterPermission(req, req.params.id, 'manage');
    return readSecrets(db, config.secretKey, req.params.id);
  });

  app.put<IdParams>('/api/printers/:id/secrets', async (req, reply) => {
    const me = await requirePrinterPermission(req, req.params.id, 'manage');
    const secrets = parse(secretsSchema, req.body);
    const row = db.select({ driver: printers.driver }).from(printers).where(eq(printers.id, req.params.id)).get();
    if (!row) throw new HttpError(404, 'Printer not found');
    const problem = app.drivers.secretsProblem(row.driver, secrets);
    if (problem) throw new HttpError(400, problem);
    writeSecrets(db, config.secretKey, me.id, req.params.id, secrets);
    void app.drivers.reload(req.params.id);
    return reply.code(204).send();
  });
}
