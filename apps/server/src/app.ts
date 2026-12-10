import { createHmac, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyWebsocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import { eq } from 'drizzle-orm';
import { ConfigError, type Config } from './config.js';
import type { Db } from './db/client.js';
import { meta } from './db/schema.js';
import { authRoutes } from './auth/routes.js';
import { LoginThrottle } from './auth/throttle.js';
import { assertSameOrigin } from './http/origin.js';
import { HttpError } from './http-error.js';
import { userRoutes } from './users/routes.js';
import { printerRoutes } from './printers/routes.js';
import { liveRoutes } from './live/ws.js';
import { EventBus } from './bus/event-bus.js';
import type { DriverFactory } from '@printhub/drivers';
import { DriverManager, type RemoteDriverFactory } from './core/driver-manager.js';
import { AgentHub } from './agents/hub.js';
import { AgentUpdates } from './agents/updates.js';
import { RemotePrinter } from './agents/remote-printer.js';
import { TempHistory } from './telemetry/temp-history.js';
import { HotendLog } from './telemetry/hotend-log.js';
import { SpoolBook } from './filament/spools.js';
import { filamentRoutes } from './filament/routes.js';
import { boardRoutes } from './boards/routes.js';
import { agentRoutes } from './agents/routes.js';
import { fileRoutes } from './files/routes.js';
import { jobRoutes } from './jobs/routes.js';
import { JobTracker } from './jobs/tracker.js';
import { audit } from './audit/log.js';
import { PendingStarts } from './jobs/pending-starts.js';
import { JobStarter } from './jobs/starter.js';
import { cameraRoutes } from './cameras/routes.js';
import { PrinterCameras } from './cameras/backend.js';
import { FrameKeeper } from './cameras/keeper.js';
import { Go2rtcClient } from './cameras/go2rtc.js';
import { JobPhotos } from './jobs/photo.js';
import { TimelapseCapture } from './timelapse/capture.js';
import { TimelapseRenderer } from './timelapse/render.js';
import { timelapseRoutes } from './timelapse/routes.js';
import { MaintenanceChecker } from './maintenance/checker.js';
import { maintenanceRoutes } from './maintenance/routes.js';
import { QueueDispatcher } from './queue/dispatcher.js';
import { queueRoutes } from './queue/routes.js';
import { Notifier } from './notifications/notifier.js';
import { Outbox } from './notifications/outbox.js';
import { costRoutes } from './costs/routes.js';
import { historyRoutes } from './history/routes.js';
import { notificationRoutes } from './notifications/routes.js';
import type { FetchFn } from './notifications/senders.js';
import { seedSimulatorsIfEmpty } from './core/seed-simulators.js';
import { defaultFactories } from '@printhub/drivers';

/** Built web app next to the server in the monorepo (`apps/web/dist`), from both `src/` (dev) and `dist/` (built). */
export function defaultWebDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '../../web/dist');
}

const KEY_CHECK = 'secret_key_check';

/** Agent file downloads are logged without their one-time transfer id. */
const TRANSFER_URL = /^(\/api\/agent\/files\/)[^/?#]*(?:[?#].*)?$/;

/**
 * The request log's `req`: Fastify's default fields, with the transfer id of `/api/agent/files/<id>` replaced
 * by `<transfer>`. Must never throw (pino).
 */
export function serializeRequest(req: {
  method: string;
  url: string;
  host?: string;
  ip?: string;
  socket?: { remotePort?: number };
}): { method: string; url: string; host?: string; remoteAddress?: string; remotePort?: number } {
  return {
    method: req.method,
    url: req.url.replace(TRANSFER_URL, '$1<transfer>'),
    host: req.host,
    remoteAddress: req.ip,
    remotePort: req.socket?.remotePort,
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function verifySecretKey(config: Config, db: Db): void {
  const expected = createHmac('sha256', config.secretKey).update('printhub').digest('hex');
  const row = db.select().from(meta).where(eq(meta.key, KEY_CHECK)).get();
  if (!row) {
    db.insert(meta).values({ key: KEY_CHECK, value: expected }).run();
    return;
  }
  const a = Buffer.from(row.value, 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new ConfigError(
      'PRINTHUB_SECRET_KEY does not match the key this database was created with. ' +
        'Restore the original key, or use a new data directory. Encrypted printer secrets cannot be read with a different key.',
    );
  }
}

export async function buildApp(deps: {
  config: Config;
  db: Db;
  bus?: EventBus;
  driverFactories?: Record<string, DriverFactory>;
  /**
   * Directory holding the built web app (must contain index.html). `undefined` uses
   * {@link defaultWebDir}; `null` disables static serving. A missing directory is skipped.
   */
  webDir?: string | null;
  /** The hub's limit on one print start (tests); default 20 min. */
  startLimitMs?: number;
  /** Used for every notification request (tests); default the global `fetch`. */
  fetchFn?: FetchFn;
  /** Sign-in throttling (tests inject a clock); default a fresh {@link LoginThrottle}. */
  loginThrottle?: LoginThrottle;
}): Promise<FastifyInstance> {
  const { config, db } = deps;
  // Verify the key before any database write, including first-run simulator seeding.
  verifySecretKey(config, db);

  const app = Fastify({
    logger: process.env.VITEST ? false : { serializers: { req: serializeRequest } },
    // X-Forwarded-For/-Proto/-Host are believed only from these peers (req.ip, req.protocol, req.host); none by default.
    trustProxy: config.trustedProxies.length > 0 ? config.trustedProxies : false,
  });
  app.decorate('config', config);
  app.decorate('loginThrottle', deps.loginThrottle ?? new LoginThrottle());
  if (config.trustedProxies.length > 0) {
    app.log.info({ trustedProxies: config.trustedProxies }, 'believing X-Forwarded-For/-Proto/-Host only from these proxies');
  }
  app.decorate('db', db);
  const bus = deps.bus ?? new EventBus();
  if (config.simulators) seedSimulatorsIfEmpty(db, config.secretKey, bus);
  const agents = new AgentHub(db, bus, app.log);
  const remote: RemoteDriverFactory = (p) =>
    new RemotePrinter(
      agents,
      p.agentId,
      { id: p.id, driver: p.driver, config: isRecord(p.config) ? p.config : {}, secrets: p.secrets },
      agents.agentName(p.agentId),
    );
  const spools = new SpoolBook(db, bus);
  app.decorate('spools', spools);
  const drivers = new DriverManager(db, bus, deps.driverFactories ?? defaultFactories(), config.secretKey, app.log, remote, spools);
  app.decorate('bus', bus);
  app.decorate('drivers', drivers);
  app.decorate('agents', agents);
  const agentUpdates = new AgentUpdates({ db, hub: agents, log: app.log, url: config.agentUpdatesUrl, extraKey: config.agentReleaseKey });
  app.decorate('agentUpdates', agentUpdates);
  agentUpdates.start();
  const temps = new TempHistory(bus, Date.now, db, app.log);
  app.decorate('temps', temps);
  const hotends = new HotendLog(db, bus);
  app.decorate('hotends', hotends);
  // Subscribes before any driver starts, and fails jobs a previous run left mid-send.
  const tracker = new JobTracker(db, bus, Date.now, {
    // A cancel requested before the print began reaches the printer once it is seen printing.
    cancel: async (printerId, job) => {
      const driver = drivers.get(printerId);
      if (!driver) return;
      await driver.command({ kind: 'cancel' });
      audit(db, { userId: job.userId, printerId, action: 'printer_command', detail: { kind: 'cancel', jobId: job.id } });
    },
    log: app.log,
  });
  tracker.start();
  const outbox = new Outbox({ log: app.log });
  app.decorate('outbox', outbox);
  app.decorate('fetchFn', deps.fetchFn ?? fetch);
  const starts = new PendingStarts(deps.startLimitMs);
  app.decorate('starts', starts);
  const starter = new JobStarter({ db, bus, starts, dataDir: config.dataDir, log: app.log });
  app.decorate('starter', starter);
  // Created after the tracker, so the sends it failed above are settled when the dispatcher starts.
  // The notifier needs the dispatcher, so the dispatcher reaches it through a late-bound closure; the dispatcher
  // starts passes only once every route is registered, long after the notifier exists.
  const queue = new QueueDispatcher({
    db,
    bus,
    drivers,
    agents,
    starter,
    log: app.log,
    onBedWait: (printerId, entry) => notifier.bedWait(printerId, entry),
  });
  app.decorate('queue', queue);
  // Subscribes after the tracker: a job's outcome is in the database by the time the notifier sees the snapshot.
  const notifier = new Notifier({
    db,
    bus,
    key: config.secretKey,
    outbox,
    fetchFn: app.fetchFn,
    publicUrl: config.publicUrl,
    log: app.log,
    queue,
  });
  notifier.start();
  // Subscribes after the tracker: a print's hours are recorded by the time the checker sees it end.
  const maintenance = new MaintenanceChecker({
    db,
    bus,
    notify: (event, markKey) => notifier.maintenance(event, markKey),
    publicUrl: config.publicUrl,
    log: app.log,
  });
  maintenance.start();
  const cameras = new PrinterCameras(config.go2rtcUrl ? new Go2rtcClient(config.go2rtcUrl) : null, drivers);
  app.decorate('cameras', cameras);
  const forgetFrames = bus.subscribe((e) => {
    if (e.type === 'printerRemoved') cameras.forget(e.printerId);
  });
  const frameKeeper = new FrameKeeper(cameras, bus);
  if (config.cameraKeepFresh) frameKeeper.start();
  const renderer = new TimelapseRenderer({ db, dataDir: config.dataDir, ffmpeg: config.ffmpeg, log: app.log });
  // Subscribes after the tracker: a snapshot's job row is up to date, and a job's end is recorded, when capture sees it.
  const capture = new TimelapseCapture({ db, bus, cameras, renderer, dataDir: config.dataDir, log: app.log });
  capture.start();
  // A photo of every print as it ends, for History.
  const photos = new JobPhotos({ db, bus, cameras, dataDir: config.dataDir, log: app.log });
  photos.start();
  app.decorate('renderer', renderer);
  // Renders what a previous run left capturing or rendering.
  renderer.recover().catch((e: unknown) => app.log.error({ error: (e as Error)?.name }, 'timelapse recovery failed'));
  // preClose, registered before @fastify/websocket: its own preClose closes every client without a code (1005),
  // so agents get their 1001 here first. Closing agent connections before drivers.stopAll() also means stopping
  // their RemotePrinters does not unassign them on the agent.
  app.addHook('preClose', async () => {
    await agents.close();
  });
  app.addHook('onClose', async () => {
    agentUpdates.stop();
    capture.stop();
    photos.stop();
    await renderer.stop();
    queue.stop();
    maintenance.stop();
    notifier.stop();
    outbox.close();
    await drivers.stopAll();
    temps.save();
    temps.close();
    forgetFrames();
    frameKeeper.stop();
    hotends.close();
    spools.close();
    tracker.stop();
  });

  app.decorateRequest('user', null);
  await app.register(fastifyCookie);
  // 64 KiB per inbound message for browser sockets. Agent routes raise it per socket (see setMaxPayload).
  await app.register(fastifyWebsocket, { options: { maxPayload: 65_536 } });

  // CSRF defence for cookie auth: every mutating /api request must come from this host (GET/HEAD are safe).
  app.addHook('onRequest', async (req) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return;
    const path = req.url.split('?')[0] ?? '';
    if (path === '/api' || path.startsWith('/api/')) assertSameOrigin(req);
  });

  // Consistent `{ error }` bodies for client errors; never leak internals for 5xx.
  app.setErrorHandler((err, req, reply) => {
    const e = err as Error & { statusCode?: number };
    const status = err instanceof HttpError ? err.statusCode : (e.statusCode ?? 500);
    // HttpError messages are written for users (e.g. 503 "Camera unavailable"); other 5xx never leak internals.
    if (status >= 500 && !(err instanceof HttpError)) {
      req.log.error(err);
      return reply.code(status).send({ error: 'Internal server error' });
    }
    return reply.code(status).send({ error: e.message });
  });

  await app.register(authRoutes);
  await app.register(userRoutes);
  await app.register(printerRoutes);
  await app.register(liveRoutes);
  await app.register(agentRoutes);
  await app.register(cameraRoutes);
  await app.register(fileRoutes);
  await app.register(jobRoutes);
  await app.register(queueRoutes);
  await app.register(notificationRoutes);
  await app.register(historyRoutes);
  await app.register(costRoutes);
  await app.register(timelapseRoutes);
  await app.register(maintenanceRoutes);
  await app.register(filamentRoutes);
  await app.register(boardRoutes);

  app.get('/api/health', async () => ({ ok: true }));

  // Once every route is in place: queued prints may start from here on.
  queue.start();

  const webDir = deps.webDir === undefined ? defaultWebDir() : deps.webDir;
  const serveWeb = webDir !== null && existsSync(join(webDir, 'index.html'));
  if (serveWeb) {
    await app.register(fastifyStatic, {
      root: webDir,
      wildcard: true,
      setHeaders(res, path: string) {
        // Vite fingerprints everything under assets/; the HTML entry must always be revalidated.
        const immutable = path.includes('/assets/');
        res.header('cache-control', immutable ? 'public, max-age=31536000, immutable' : 'no-cache');
      },
    });
  } else if (webDir !== null) {
    app.log.warn({ webDir }, 'Web app not found; serving the API only');
  }

  // SPA fallback: any other GET outside /api that does not look like a file gets index.html,
  // so client-side routes survive a reload. Everything else is a JSON 404.
  app.setNotFoundHandler((req, reply) => {
    const path = req.url.split('?')[0] ?? '';
    const isApi = path === '/api' || path.startsWith('/api/');
    // Existing files were already served by the static plugin; a miss under /assets/ is a real 404,
    // anything else (including dotted client routes like /u/john.doe) is a client-side route.
    const isAsset = path.startsWith('/assets/');
    if (serveWeb && (req.method === 'GET' || req.method === 'HEAD') && !isApi && !isAsset) {
      return reply.header('cache-control', 'no-cache').type('text/html').sendFile('index.html');
    }
    return reply.code(404).send({ error: 'Not found' });
  });

  return app;
}

declare module 'fastify' {
  interface FastifyInstance {
    config: Config;
    loginThrottle: LoginThrottle;
    db: Db;
    bus: EventBus;
    drivers: DriverManager;
    agents: AgentHub;
    agentUpdates: AgentUpdates;
    temps: TempHistory;
    hotends: HotendLog;
    spools: SpoolBook;
    starts: PendingStarts;
    starter: JobStarter;
    queue: QueueDispatcher;
    outbox: Outbox;
    fetchFn: FetchFn;
    cameras: PrinterCameras;
    renderer: TimelapseRenderer;
  }
}
