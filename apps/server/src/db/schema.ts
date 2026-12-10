import { sql } from 'drizzle-orm';
import { index, primaryKey, integer, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { JOB_STATUSES, MAINTENANCE_UNITS, NOTIFY_KINDS, NOTIFY_SCOPES, QUEUE_STATUSES, TIMELAPSE_STATUSES } from '@printhub/shared';

// Timestamps are unix epoch milliseconds. IDs are text (UUIDs).

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  username: text('username').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  isAdmin: integer('is_admin', { mode: 'boolean' }).notNull().default(false),
  createdAt: integer('created_at').notNull(),
  disabledAt: integer('disabled_at'),
});

export const sessions = sqliteTable('sessions', {
  id: text('id').primaryKey(),
  userId: text('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull().unique(),
  expiresAt: integer('expires_at').notNull(),
  createdAt: integer('created_at').notNull(),
});

export const invites = sqliteTable('invites', {
  id: text('id').primaryKey(),
  tokenHash: text('token_hash').notNull().unique(),
  createdBy: text('created_by')
    .notNull()
    .references(() => users.id),
  expiresAt: integer('expires_at').notNull(),
  acceptedBy: text('accepted_by').references(() => users.id),
  acceptedAt: integer('accepted_at'),
  makeAdmin: integer('make_admin', { mode: 'boolean' }).notNull().default(false),
});

/**
 * Remote Printhub agents. Deleting an agent sets `revokedAt`; the row stays for the audit trail.
 * `name` is unique among agents that are not revoked, so a deleted PC's name can be reused.
 */
export const agents = sqliteTable(
  'agents',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    /** SHA-256 (hex) of the agent key. The key itself is never stored. */
    keyHash: text('key_hash').notNull().unique(),
    createdAt: integer('created_at').notNull(),
    lastSeenAt: integer('last_seen_at'),
    lastVersion: text('last_version'),
    lastPlatform: text('last_platform'),
    /** Whether the hub updates this agent to new signed releases by itself (when none of its printers is busy). */
    autoUpdate: integer('auto_update', { mode: 'boolean' }).notNull().default(true),
    revokedAt: integer('revoked_at'),
  },
  (t) => [uniqueIndex('agents_name_active_unique').on(t.name).where(sql`${t.revokedAt} IS NULL`)],
);

export const printers = sqliteTable('printers', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  driver: text('driver').notNull(),
  configJson: text('config_json').notNull().default('{}'),
  secretsEnc: text('secrets_enc'),
  createdAt: integer('created_at').notNull(),
  /** The agent that runs this printer; null = the hub's built-in agent. */
  agentId: text('agent_id').references(() => agents.id),
  /** Owner-set "printer model as your slicer names it"; null = use the driver's info.model. */
  model: text('model'),
  /** Prints by non-owners wait for an owner's approval. */
  requireApproval: integer('require_approval', { mode: 'boolean' }).notNull().default(true),
  /** When someone last confirmed the bed is clear; a queued start needs this to be newer than `bedUsedAt`. */
  bedConfirmedAt: integer('bed_confirmed_at'),
  /** When the printer last started or was seen running a print. */
  bedUsedAt: integer('bed_used_at'),
  /** Events from this printer may post to the install's shared Discord webhook. */
  discordShared: integer('discord_shared', { mode: 'boolean' }).notNull().default(false),
  /** The printer's own Discord webhook URL, encrypted. */
  discordWebhookEnc: text('discord_webhook_enc'),
  /** Owner-set prices per kg by material (a JSON object), overriding the install's; null = none. */
  filamentPricesJson: text('filament_prices_json'),
  /** Record a timelapse of this printer's prints (when it has a camera). */
  timelapse: integer('timelapse', { mode: 'boolean' }).notNull().default(false),
});

export const printerGrants = sqliteTable(
  'printer_grants',
  {
    printerId: text('printer_id')
      .notNull()
      .references(() => printers.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role', { enum: ['viewer', 'operator', 'owner'] }).notNull(),
    estop: integer('estop', { mode: 'boolean' }).notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.printerId, t.userId] })],
);

export const auditLog = sqliteTable('audit_log', {
  id: text('id').primaryKey(),
  at: integer('at').notNull(),
  userId: text('user_id'),
  printerId: text('printer_id'),
  action: text('action').notNull(),
  detailJson: text('detail_json'),
});

/** Uploaded sliced files (G-code or .gcode.3mf). The bytes live under <data>/files/<id>/; `metaJson` is a SlicedFileMeta. */
export const files = sqliteTable('files', {
  id: text('id').primaryKey(),
  userId: text('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  /** Original file name for display (at most 255 characters, control characters stripped). */
  name: text('name').notNull(),
  kind: text('kind', { enum: ['gcode', 'gcode.3mf'] }).notNull(),
  sizeBytes: integer('size_bytes').notNull(),
  sha256: text('sha256').notNull(),
  metaJson: text('meta_json').notNull(),
  createdAt: integer('created_at').notNull(),
});

/**
 * Prints started from Printhub. At most one active job (sending, starting, printing, paused) per printer,
 * enforced by the partial unique index. The thumbnail copy lives at <data>/jobs/<id>.<thumbnail>.
 */
export const jobs = sqliteTable(
  'jobs',
  {
    id: text('id').primaryKey(),
    printerId: text('printer_id')
      .notNull()
      .references(() => printers.id, { onDelete: 'cascade' }),
    fileId: text('file_id').references(() => files.id, { onDelete: 'set null' }),
    fileName: text('file_name').notNull(),
    plate: integer('plate').notNull(),
    userId: text('user_id').references(() => users.id, { onDelete: 'set null' }),
    status: text('status', { enum: [...JOB_STATUSES] }).notNull(),
    error: text('error'),
    cancelRequested: integer('cancel_requested', { mode: 'boolean' }).notNull().default(false),
    /** Type of the job's own thumbnail copy; null = the plate had none. */
    thumbnail: text('thumbnail', { enum: ['png', 'jpg'] }),
    createdAt: integer('created_at').notNull(),
    startedAt: integer('started_at'),
    endedAt: integer('ended_at'),
    /** 'outside': seen running on the printer without Printhub having started it. */
    source: text('source', { enum: ['printhub', 'outside'] }).notNull().default('printhub'),
    /** Last whole-percent progress seen while running. */
    progressPct: real('progress_pct'),
    /** A PlannedFilament[] with prices fixed at start; null = no plan. */
    filamentJson: text('filament_json'),
    /** Filament used in grams, set when the job ended. */
    usedG: real('used_g'),
    cost: real('cost'),
    costPartial: integer('cost_partial', { mode: 'boolean' }).notNull().default(false),
    currency: text('currency'),
    /** This job's frames are being captured for a timelapse. */
    timelapse: integer('timelapse', { mode: 'boolean' }).notNull().default(false),
    /** null = no timelapse for this job; else a TimelapseStatus. */
    timelapseStatus: text('timelapse_status', { enum: [...TIMELAPSE_STATUSES] }),
    timelapseFrames: integer('timelapse_frames').notNull().default(0),
    timelapseBytes: integer('timelapse_bytes'),
    /** A camera frame taken as the print ended is kept at <data>/jobs/<id>.photo.jpg. */
    photo: integer('photo', { mode: 'boolean' }).notNull().default(false),
  },
  (t) => [
    uniqueIndex('jobs_one_active').on(t.printerId).where(sql`status in ('sending','starting','printing','paused')`),
    index('jobs_ended').on(t.endedAt),
  ],
);

export const queueEntries = sqliteTable(
  'queue_entries',
  {
    id: text('id').primaryKey(),
    fileId: text('file_id')
      .notNull()
      .references(() => files.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** null = any compatible printer the requester can use. */
    printerId: text('printer_id').references(() => printers.id, { onDelete: 'cascade' }),
    plate: integer('plate').notNull(),
    mappingJson: text('mapping_json'),
    bedLeveling: integer('bed_leveling', { mode: 'boolean' }).notNull(),
    timelapse: integer('timelapse', { mode: 'boolean' }).notNull().default(true),
    acceptedWarningsJson: text('accepted_warnings_json').notNull().default('[]'),
    status: text('status', { enum: [...QUEUE_STATUSES] }).notNull(),
    reason: text('reason'),
    jobId: text('job_id').references(() => jobs.id, { onDelete: 'set null' }),
    /** Ascending order; new entries get the current time, "move to front" goes below the minimum. */
    position: real('position').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [index('queue_entries_status_position').on(t.status, t.position)],
);

export const queueApprovals = sqliteTable(
  'queue_approvals',
  {
    entryId: text('entry_id')
      .notNull()
      .references(() => queueEntries.id, { onDelete: 'cascade' }),
    printerId: text('printer_id')
      .notNull()
      .references(() => printers.id, { onDelete: 'cascade' }),
    userId: text('user_id').references(() => users.id, { onDelete: 'set null' }),
    acceptedWarningsJson: text('accepted_warnings_json').notNull().default('[]'),
    at: integer('at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.entryId, t.printerId] })],
);

export const meta = sqliteTable('meta', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
});

export const notificationPrefs = sqliteTable(
  'notification_prefs',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: [...NOTIFY_KINDS] }).notNull(),
    scope: text('scope', { enum: [...NOTIFY_SCOPES] }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.kind] })],
);

export const ntfySettings = sqliteTable('ntfy_settings', {
  userId: text('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  server: text('server').notNull(),
  topic: text('topic').notNull(),
  tokenEnc: text('token_enc'),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  updatedAt: integer('updated_at').notNull(),
});

/** Remembers which events were already announced, so a restart or reconnect doesn't repeat them. */
export const notificationMarks = sqliteTable('notification_marks', {
  key: text('key').primaryKey(),
  at: integer('at').notNull(),
});

/** A recurring chore on a printer, due after `every` print hours, prints or days since `lastDoneAt`. */
export const maintenanceTasks = sqliteTable(
  'maintenance_tasks',
  {
    id: text('id').primaryKey(),
    printerId: text('printer_id')
      .notNull()
      .references(() => printers.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    unit: text('unit', { enum: [...MAINTENANCE_UNITS] }).notNull(),
    every: integer('every').notNull(),
    lastDoneAt: integer('last_done_at').notNull(),
    lastDoneBy: text('last_done_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('maintenance_tasks_printer').on(t.printerId)],
);

/**
 * A hotend's state as the printer reported it, keyed by its serial number: one row when it is first seen and
 * whenever its runtime moves on enough or it changes place, type or filament. The latest row is its current state;
 * its `seen_at` says when the printer last reported it.
 */
export const hotendSamples = sqliteTable(
  'hotend_samples',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    printerId: text('printer_id')
      .notNull()
      .references(() => printers.id, { onDelete: 'cascade' }),
    serial: text('serial').notNull(),
    at: integer('at').notNull(),
    /** The last time the printer reported the hotend unchanged since this row. */
    seenAt: integer('seen_at').notNull(),
    runtimeS: integer('runtime_s'),
    mountedOn: integer('mounted_on'),
    typeCode: text('type_code'),
    diameterMm: real('diameter_mm'),
    filamentId: text('filament_id'),
    colorHex: text('color_hex'),
    /** The printer's undocumented `tm`, `wear` and `stat` values, as JSON. */
    rawJson: text('raw_json').notNull(),
  },
  (t) => [index('hotend_samples_printer_serial').on(t.printerId, t.serial, t.id)],
);

/** One temperature reading per printer per minute, kept for a week (see TempHistory). */
export const tempSamples = sqliteTable(
  'temp_samples',
  {
    printerId: text('printer_id')
      .notNull()
      .references(() => printers.id, { onDelete: 'cascade' }),
    /** Epoch ms. */
    t: integer('t').notNull(),
    /** A TempSample without `t`, as JSON. */
    dataJson: text('data_json').notNull(),
  },
  (t) => [primaryKey({ columns: [t.printerId, t.t] })],
);

/**
 * A spool Printhub keeps count of, for a filament slot whose printer does not say how much is left. Material, colour
 * and brand are what the person entered; null leaves the printer's own report in place.
 */
export const spools = sqliteTable(
  'spools',
  {
    printerId: text('printer_id')
      .notNull()
      .references(() => printers.id, { onDelete: 'cascade' }),
    /** The slot's id in the printer's snapshot, e.g. "tool-0". */
    slotId: text('slot_id').notNull(),
    material: text('material'),
    colorHex: text('color_hex'),
    brand: text('brand'),
    /** Grams of filament on the spool when full. */
    capacityG: real('capacity_g').notNull(),
    remainingG: real('remaining_g').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.printerId, t.slotId] })],
);

/** The filament a printer's current print had used when last seen, so what it uses next can be taken off a spool. */
export const filamentMeters = sqliteTable('filament_meters', {
  printerId: text('printer_id')
    .primaryKey()
    .references(() => printers.id, { onDelete: 'cascade' }),
  fileName: text('file_name').notNull(),
  usedG: real('used_g').notNull(),
});

/** A person's wall boards: what a screen on the wall shows, as they arranged it. `configJson` is a BoardConfig. */
export const boards = sqliteTable(
  'boards',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    configJson: text('config_json').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [index('boards_user').on(t.userId, t.createdAt)],
);
