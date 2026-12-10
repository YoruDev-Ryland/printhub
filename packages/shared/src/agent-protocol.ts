import { z } from 'zod';
import { SignedManifestSchema } from './agent-release.js';
import { FileKindSchema } from './files.js';
import { AxisSchema, CONSOLE_MAX_LINES, ConsoleLineSchema, JOG_MAX_MM, PrinterSnapshotSchema } from './printer-model.js';

/**
 * Hub ↔ agent wire protocol. Every message is one JSON text frame `{ type, ... }`.
 * The hub validates everything an agent sends; the agent validates everything the hub sends.
 */
export const PROTOCOL_VERSION = 1;

const id = z.string().min(1).max(200);

/** A printer command. The same schema (and limits) validates HTTP bodies and agent `command` messages. */
export const DriverCommandSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('pause') }),
  z.object({ kind: z.literal('resume') }),
  z.object({ kind: z.literal('cancel') }),
  z.object({ kind: z.literal('estop') }),
  z.object({ kind: z.literal('confirmBedClear') }),
  z.object({
    kind: z.literal('setTemp'),
    target: z.union([z.literal('bed'), z.literal('chamber'), z.object({ tool: z.number().int().min(0) })]),
    celsius: z.number().min(0).max(500),
  }),
  z.object({ kind: z.literal('setFan'), fan: z.string().min(1).max(64), pct: z.number().min(0).max(100) }),
  z.object({ kind: z.literal('setSpeed'), pct: z.number().min(10).max(300) }),
  z.object({ kind: z.literal('setLight'), on: z.boolean() }),
  /** Free-form G-code, one or more lines, as typed into the console. */
  z.object({ kind: z.literal('gcode'), script: z.string().trim().min(1).max(2000) }),
  /** One of the macros the printer lists in its snapshot, without arguments. */
  z.object({ kind: z.literal('macro'), name: z.string().min(1).max(64) }),
  /** Leave one part of the running print out. It cannot be brought back. */
  z.object({ kind: z.literal('excludeObject'), name: z.string().min(1).max(128) }),
  /** Home the given axes; none means all of them. */
  z.object({ kind: z.literal('home'), axes: z.array(AxisSchema).max(3) }),
  /** Move one axis by a distance in millimetres, relative to where it is. */
  z.object({ kind: z.literal('jog'), axis: AxisSchema, mm: z.number().min(-JOG_MAX_MM).max(JOG_MAX_MM).refine((v) => v !== 0, 'Nothing to move') }),
  /** Release the stepper motors, so the axes move by hand (and need homing again). */
  z.object({ kind: z.literal('motorsOff') }),
]);
export type DriverCommandInput = z.infer<typeof DriverCommandSchema>;

/** A printer as the agent runs it. `secrets` are plain values: held in the agent's memory only. */
export const AgentPrinterSchema = z.object({
  id,
  driver: z.string().min(1).max(64),
  config: z.record(z.string(), z.unknown()),
  secrets: z.record(z.string(), z.string()),
});
export type AgentPrinter = z.infer<typeof AgentPrinterSchema>;

// Agent → hub

export const HelloSchema = z.object({
  type: z.literal('hello'),
  protocol: z.number().int(),
  version: z.string().min(1).max(64),
  /** `process.platform-process.arch`, e.g. 'win32-x64'. */
  platform: z.string().min(1).max(64),
  hostname: z.string().max(255),
  /** Whether ffmpeg runs on the agent's PC (needed for snapshots of H.264 cameras). Absent from older agents. */
  ffmpeg: z.boolean().optional(),
  /** Optional features this agent handles, e.g. 'print'. Absent from older agents. */
  features: z.array(z.string().max(32)).max(32).optional(),
  /** How the last `update` ended, sent once after it (the agent restarted on the new version, or rolled back). */
  lastUpdate: z
    .object({ version: z.string().max(32), ok: z.boolean(), error: z.string().max(500).optional() })
    .optional(),
});

/** The feature an agent announces in `hello` when it handles `print` and `printCancel`. */
export const AGENT_FEATURE_PRINT = 'print';

/**
 * The feature the hub announces in `welcome` when it takes `missed`: the printer changes an agent saw while it
 * could not reach the hub.
 */
export const AGENT_FEATURE_MISSED = 'missed';

/** Most snapshots one `missed` carries; the agent keeps at most this many changes per printer. */
export const MISSED_MAX_SNAPSHOTS = 200;

/** The `result` error message (kind 'state') an agent sends when a download fails its size or SHA-256 check; the hub words it for the user. */
export const PRINT_ERROR_FILE_DAMAGED = 'file-damaged';

/**
 * The feature for printer consoles. An agent that announces it takes the `gcode`, `macro` and `excludeObject`
 * commands; a hub that announces it takes `console`.
 */
export const AGENT_FEATURE_CONSOLE = 'console';
/** The commands only an agent with the console feature understands. */
export const CONSOLE_COMMAND_KINDS: ReadonlySet<string> = new Set(['gcode', 'macro', 'excludeObject']);
/** Agents that move a printer's axes on request say so with this feature. */
export const AGENT_FEATURE_MOTION = 'motion';
export const MOTION_COMMAND_KINDS: ReadonlySet<string> = new Set(['home', 'jog', 'motorsOff']);
/** The feature an agent must announce before the hub sends it a command of this kind; kinds not listed need none. */
export function commandFeature(kind: string): string | null {
  if (CONSOLE_COMMAND_KINDS.has(kind)) return AGENT_FEATURE_CONSOLE;
  if (MOTION_COMMAND_KINDS.has(kind)) return AGENT_FEATURE_MOTION;
  return null;
}

/** The `frame` error an agent sends when a camera needs ffmpeg and the agent has none; the hub words it for the user. */
export const FRAME_ERROR_FFMPEG_MISSING = 'ffmpeg-missing';

export const ResultErrorKindSchema = z.enum(['unsupported', 'state', 'other']);
export type ResultErrorKind = z.infer<typeof ResultErrorKindSchema>;

const AgentToHubOptions = [
  HelloSchema,
  z.object({ type: z.literal('snapshot'), snapshot: PrinterSnapshotSchema }),
  z.object({ type: z.literal('result'), reqId: id, ok: z.literal(true) }),
  z.object({
    type: z.literal('result'),
    reqId: id,
    ok: z.literal(false),
    error: z.object({
      kind: ResultErrorKindSchema,
      message: z.string().max(1000),
      /** A `print` the printer answered with a definite no (see PrintStartError.refused). */
      refused: z.boolean().optional(),
    }),
  }),
  /**
   * A `print`'s start command has left the agent for the printer (PrintStart.onSent): from now on the printer may
   * begin the print, whatever the `result` says. Sent at most once per `print`, before its `result`.
   */
  z.object({ type: z.literal('printSent'), reqId: id }),
  z.object({ type: z.literal('frame'), reqId: id, jpegBase64: z.string() }),
  z.object({ type: z.literal('frame'), reqId: id, error: z.string().max(1000) }),
  /**
   * The snapshots of one printer that changed while the agent could not reach the hub, oldest first. `sentAt` is
   * the agent's clock when sending, so the hub can correct the snapshots' `updatedAt` for the agent's clock.
   * Sent only to hubs that announced the 'missed' feature.
   */
  z.object({
    type: z.literal('missed'),
    printerId: id,
    sentAt: z.iso.datetime(),
    snapshots: z.array(PrinterSnapshotSchema).min(1).max(MISSED_MAX_SNAPSHOTS),
  }),
  /**
   * New console lines of one printer, oldest first. With `reset` they are everything the agent holds and replace
   * what the hub had. Sent only to hubs that announced the 'console' feature.
   */
  z.object({ type: z.literal('console'), printerId: id, reset: z.boolean(), lines: z.array(ConsoleLineSchema).max(CONSOLE_MAX_LINES) }),
] as const;
export const AgentToHubSchema = z.union(AgentToHubOptions);
export type AgentToHub = z.infer<typeof AgentToHubSchema>;

// Hub → agent

/**
 * A print start as the agent receives it: the driver's PrintStart without the file's path. The agent downloads
 * the file from `/api/agent/files/<transferId>` and checks it against `sizeBytes` and `sha256`.
 */
export const PrintStartParamsSchema = z.object({
  jobId: id,
  plate: z.number().int().min(1).max(64),
  mapping: z.array(z.string().max(64).nullable()).max(64),
  bedLeveling: z.boolean(),
  file: z.object({
    name: z.string().min(1).max(255),
    kind: FileKindSchema,
    sizeBytes: z.number().int().min(1),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  }),
});
export type PrintStartParams = z.infer<typeof PrintStartParamsSchema>;

export const HubToAgentSchema = z.union([
  z.object({
    type: z.literal('welcome'),
    agentId: id,
    printers: z.array(AgentPrinterSchema),
    /** Optional features this hub handles, e.g. 'missed'. Absent from older hubs. */
    features: z.array(z.string().max(32)).max(32).optional(),
  }),
  z.object({ type: z.literal('assign'), printer: AgentPrinterSchema }),
  z.object({ type: z.literal('unassign'), printerId: id }),
  z.object({ type: z.literal('command'), reqId: id, printerId: id, cmd: DriverCommandSchema }),
  z.object({ type: z.literal('frameRequest'), reqId: id, printerId: id, cameraId: id }),
  z.object({ type: z.literal('openStream'), streamId: id, printerId: id, cameraId: id }),
  /** Sent only to agents that announced the 'print' feature; answered with `result`. */
  z.object({ type: z.literal('print'), reqId: id, printerId: id, transferId: id, start: PrintStartParamsSchema }),
  /** The print `reqId` was cancelled on the hub: stop its download or start. The hub expects no answer. */
  z.object({ type: z.literal('printCancel'), reqId: id }),
  /**
   * Update to the release in this signed manifest. Sent only to agents that announced the 'update' feature. The
   * agent checks the signature against its own pinned keys, downloads and checks the zip, answers `result`, then
   * restarts on the new version (its next `hello` carries `lastUpdate`).
   */
  z.object({ type: z.literal('update'), reqId: id, release: SignedManifestSchema }),
]);
export type HubToAgent = z.infer<typeof HubToAgentSchema>;

/** Close codes on the agent connection. */
export const AGENT_CLOSE = {
  /** First message was not a `hello` with this protocol version, or none arrived within 10 s. */
  protocolMismatch: 4000,
  /** Another connection with the same key replaced this one. */
  replaced: 4001,
  /** The agent's key was rotated or the agent was deleted; reconnecting with the same key fails with 401. */
  revoked: 4003,
} as const;
