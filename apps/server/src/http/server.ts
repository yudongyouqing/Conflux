import Fastify, { type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import fastifyStatic from "@fastify/static";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { APP_VERSION } from "../version.js";
import { resolveConfig, resolveHttpHost, resolveHttpPort, type Scope } from "../config.js";
import { closeDb, openDb, type DB } from "../core/db.js";
import { logger } from "../log.js";
import { createServerContext, httpError } from "./context.js";
import { registerProjectRoutes } from "./routes/projects.js";
import { registerThreadRoutes } from "./routes/threads.js";
import { registerSessionLeaseRoutes } from "./routes/session-lease.js";
import { SessionLeaseRegistry } from "../core/session-lease.js";
import { registerRoomAndMemoryRoutes } from "./routes/rooms.js";
import { registerWorkflowRoutes } from "./routes/workflows.js";
import { registerLiveEventsRoutes } from "./routes/live-events.js";
import { registerMcpHttpRoutes } from "./routes/mcp.js";
import { registerMeshRoutes } from "./routes/mesh.js";
import { registerMicaTerminalRoutes } from "./routes/mica.js";
import { installRoomOrchestrationHooks } from "../core/rooms.js";
import { installWorkflowHooks } from "../core/workflows.js";
import { startMicaBridge, stopMicaBridge, type MicaBridgeOptions } from "../core/mica/watcher.js";
import {
  ThreadManager,
  getThreadManager,
  setThreadManager,
  type ThreadManagerOptions,
} from "../core/threads/executor.js";
import {
  DiscoveryCoordinator,
  type DiscoveryOptions,
} from "../core/discovery/coordinator.js";
import { setDiscoveryCoordinator } from "../core/discovery/registry.js";
import { FederationAggregator } from "../core/federation/aggregator.js";
import { setFederationAggregator } from "../core/federation/registry.js";
import { getFederationSettings, saveFederationSettings } from "../core/federation/types.js";
import { getSharedTailscaleDetector, type TailscaleDetector } from "../core/tailscale/detector.js";
import { probeLocalClisAsync } from "../core/cli-probe.js";
import { resolveRuntimeExecutable } from "../core/runtime-env.js";
import {
  disposePrewarmedClaude,
  prewarmClaudeIdleProcess,
} from "../core/managed-claude/prewarm.js";
import { pruneStaleEmptyExternalShells } from "../core/threads/store.js";
import {
  backfillLegacySourceVariants,
  pruneObservedSubagentThreads,
} from "../core/discovery/source-backfill.js";
import { registerFederationRoutes } from "./routes/federation.js";
import { registerSkillRoutes } from "./routes/skills.js";
import { registerPluginRoutes } from "./routes/plugins.js";
import { registerToolRoutes } from "./routes/tools.js";
import { registerAppearanceRoutes } from "./routes/appearance.js";
import { registerUiResearchRoutes } from "./routes/ui-research.js";
import { registerTransportRoutes } from "./routes/transport.js";
import { TransportManager, type TransportManagerOptions } from "../core/transport/manager.js";
import {
  createToolRegistry,
  getToolRegistry,
  setToolRegistry,
} from "../core/tools.js";
import { ExtensionHost } from "../core/extension-host.js";
import { PluginSecretsStore } from "../core/plugin-secrets.js";
import { resetAllLocalStorage } from "../core/reset-storage.js";
import {
  acquireDaemonLock,
  releaseDaemonLock,
  removeRuntimeInfoIfOwned,
  writeRuntimeInfoAtomic,
} from "../core/daemon.js";
import { AppError } from "../core/errors/index.js";

export interface HttpServerOptions {
  host?: string;
  port?: number;
  scope?: Scope;
  overrideDataDir?: string;
  webDist?: string;
  enableDocs?: boolean;
  threadManagerOptions?: ThreadManagerOptions;
  micaBridgeOptions?: MicaBridgeOptions;
  discoveryOptions?: Partial<DiscoveryOptions>;
  federationOptions?: {
    enabled?: boolean;
    probeIntervalMs?: number;
    manualPeers?: string[];
    secret?: string;
    useTailscaleDetector?: boolean;
    tailscaleDetector?: TailscaleDetector;
    fetchImpl?: typeof fetch;
  };
  skillsHomeDir?: string;
  pluginsHomeDir?: string;
  extensionHostOptions?: {
    autoSync?: boolean;
    crashBackoffMs?: number;
  };
  /** Optional transport / E2EE relay overrides (useful in tests or custom enterprise auth). */
  transportOptions?: Partial<Pick<TransportManagerOptions, "identityProvider" | "onSignal" | "p2pOptions">> & {
    autoStart?: boolean;
  };
  /** When true (CLI serve / daemon mode), acquire daemon.lock and publish runtime.json. */
  publishRuntime?: boolean;
  /** Optional callback invoked after POST /system/daemon/shutdown finishes closing the server. */
  onGracefulShutdown?: () => void;
}

const TRUSTED_LOCAL_OR_LAN_CORS_RE =
  /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|(?:[a-z0-9-]+\.)+ts\.net)(?::\d+)?$/i;

const UNHASHED_WEB_ENTRY_RE = /(?:^|[\\/])(?:index\.html|theme-preload\.js)$/i;

export function isAllowedCorsOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  return TRUSTED_LOCAL_OR_LAN_CORS_RE.test(origin);
}

export interface BootPhaseTimings {
  db_ms: number;
  plugins_ms: number;
  routes_ms: number;
  listen_ms: number;
  total_ms: number;
}

// Round a wall-clock phase duration into a non-negative integer millisecond value.
function phaseMillis(startedAt: number): number {
  return Math.max(0, Math.round(performance.now() - startedAt));
}

export async function startHttpServer(opts: HttpServerOptions = {}): Promise<FastifyInstance> {
  const bootStartedAt = performance.now();
  const startedAtIso = new Date().toISOString();
  let phaseStartedAt = bootStartedAt;
  const config = resolveConfig(opts.scope ?? "global", opts.overrideDataDir);
  let daemonLockOwned = false;
  if (opts.publishRuntime) {
    const lock = acquireDaemonLock(config.dataDir, process.pid);
    if (!lock.acquired) {
      throw new AppError(
        {
          code: "CONFLICT",
          title: "已有运行中的 Conflux 后台服务",
          message: `数据目录 ${config.dataDir} 已被运行中的进程（PID ${lock.ownerPid}）占用，请直接复用或先执行 conflux daemon stop。`,
          severity: "modal",
          retryable: false,
        },
        409,
      );
    }
    daemonLockOwned = true;
  }
  let db: DB;
  try {
    db = openDb(config);
  } catch (err) {
    if (daemonLockOwned) {
      releaseDaemonLock(config.dataDir, process.pid);
      daemonLockOwned = false;
    }
    throw err;
  }
  db.pragma("busy_timeout = 50");
  try {
    const pruned = pruneStaleEmptyExternalShells(db);
    if (pruned.prunedThreads > 0 || pruned.prunedProjects > 0) {
      logger.info(pruned, "pruned stale empty external ghost shells");
    }
    const backfilled = backfillLegacySourceVariants(db);
    if (backfilled > 0) {
      logger.info({ backfilled }, "backfilled legacy external source_variant metadata");
    }
  } catch (err) {
    logger.debug({ err }, "startup maintenance skipped");
  }
  const db_ms = phaseMillis(phaseStartedAt);
  phaseStartedAt = performance.now();

  const host = resolveHttpHost(opts.host);
  const port = resolveHttpPort(opts.port);
  const webDist = opts.webDist
    ? resolve(opts.webDist)
    : process.env.CONFLUX_WEB_DIST
      ? resolve(process.env.CONFLUX_WEB_DIST)
      : existsSync(resolve(__dirname, "../../../web/dist"))
        ? resolve(__dirname, "../../../web/dist")
        : resolve(__dirname, "../../web/dist");

  const app = Fastify({ logger: false, bodyLimit: 2 * 1024 * 1024 });

  const toolRegistry = createToolRegistry(db);
  setToolRegistry(toolRegistry);

  const pluginSecrets = new PluginSecretsStore(config.dataDir);
  const extensionHost = new ExtensionHost({
    db,
    toolRegistry,
    secrets: pluginSecrets,
    ...(opts.pluginsHomeDir !== undefined
      ? { homeDir: opts.pluginsHomeDir }
      : opts.skillsHomeDir !== undefined
        ? { homeDir: opts.skillsHomeDir }
        : {}),
    ...(opts.extensionHostOptions?.crashBackoffMs !== undefined
      ? { crashBackoffMs: opts.extensionHostOptions.crashBackoffMs }
      : {}),
  });

  const threadManager = new ThreadManager(db, {
    ...opts.threadManagerOptions,
    dataDir: opts.threadManagerOptions?.dataDir ?? config.dataDir,
  });
  setThreadManager(threadManager);
  threadManager.startQueuePolling();
  installRoomOrchestrationHooks();
  installWorkflowHooks();
  startMicaBridge(db, opts.micaBridgeOptions ?? {});

  const discovery = new DiscoveryCoordinator(db, {
    ...(opts.discoveryOptions ?? {}),
    threadManager,
  });
  if (discovery.opts.enabled) {
    try {
      const prunedSubs = pruneObservedSubagentThreads(db, { agyHomes: discovery.opts.agyHomes });
      if (prunedSubs.prunedThreads > 0 || prunedSubs.prunedProjects > 0) {
        logger.info(prunedSubs, "pruned previously-imported observed subagent threads");
      }
    } catch (err) {
      logger.debug({ err }, "observed subagent prune skipped");
    }
    setDiscoveryCoordinator(db, discovery);
  }
  (app as FastifyInstance & { confluxDiscovery?: DiscoveryCoordinator }).confluxDiscovery =
    discovery;

  const tailscaleDetector =
    opts.federationOptions?.tailscaleDetector ??
    (opts.federationOptions?.useTailscaleDetector ? getSharedTailscaleDetector() : undefined);
  const federation = new FederationAggregator(db, {
    port,
    ...(opts.federationOptions?.probeIntervalMs !== undefined
      ? { probeIntervalMs: opts.federationOptions.probeIntervalMs }
      : {}),
    ...(opts.federationOptions?.fetchImpl ? { fetchImpl: opts.federationOptions.fetchImpl } : {}),
    ...(tailscaleDetector ? { detector: tailscaleDetector } : {}),
  });
  if (opts.federationOptions?.enabled || opts.federationOptions?.secret !== undefined) {
    saveFederationSettings(db, {
      ...(opts.federationOptions?.manualPeers?.length
        ? {
            manual_peers: [
              ...new Set([
                ...getFederationSettings(db).manual_peers,
                ...opts.federationOptions.manualPeers,
              ]),
            ],
          }
        : {}),
      ...(opts.federationOptions?.secret !== undefined
        ? { federation_secret: opts.federationOptions.secret }
        : {}),
    });
  }
  if (opts.federationOptions?.enabled) {
    setFederationAggregator(db, federation);
  }
  (app as FastifyInstance & { confluxFederation?: FederationAggregator }).confluxFederation =
    federation;

  const ALLOWED_RELAY_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
  const ALLOWED_RELAY_HEADERS = new Set(["content-type", "accept", "x-session-id"]);
  const isRelayRpcRouteAllowed = (method: string, rawPath: string): boolean => {
    const pathname = rawPath.split("?")[0] ?? "";
    if (!pathname.startsWith("/") || pathname.startsWith("//")) return false;
    // Block infinite SSE streams (app.inject would hang forever and leak timers).
    if (pathname === "/live/events" || pathname === "/api/federation/events") return false;
    // Block host-local administration, settings, MCP stdio/http, and prewarm routes.
    if (
      pathname.startsWith("/system/") ||
      pathname === "/settings" ||
      pathname.startsWith("/settings/") ||
      pathname === "/mcp" ||
      pathname.startsWith("/mcp/") ||
      pathname === "/runtime/prewarm" ||
      pathname.startsWith("/federation/settings") ||
      pathname === "/federation/rescan" ||
      pathname === "/federation/test"
    ) {
      return false;
    }
    // Block remote mutations on host plugins, tool policies/approvals, skills, and appearance media.
    if (method !== "GET") {
      if (
        pathname.startsWith("/plugins/") ||
        pathname.startsWith("/tools/") ||
        pathname.startsWith("/skills/") ||
        pathname.startsWith("/appearance/")
      ) {
        return false;
      }
    }
    return true;
  };
  const transport = new TransportManager({
    dataDir: config.dataDir,
    ...(opts.transportOptions?.identityProvider
      ? { identityProvider: opts.transportOptions.identityProvider }
      : {}),
    ...(opts.transportOptions?.onSignal ? { onSignal: opts.transportOptions.onSignal } : {}),
    ...(opts.transportOptions?.p2pOptions ? { p2pOptions: opts.transportOptions.p2pOptions } : {}),
    onRpcRequest: async (rpc) => {
      const method = (rpc.method || "GET").toUpperCase();
      if (!ALLOWED_RELAY_METHODS.has(method)) {
        return {
          status: 405,
          body: { code: "BAD_REQUEST", message: `method not allowed over relay: ${method}` },
        };
      }
      const urlPath = typeof rpc.path === "string" ? rpc.path : "";
      if (!urlPath.startsWith("/") || urlPath.startsWith("//")) {
        return {
          status: 400,
          body: { code: "BAD_REQUEST", message: "invalid relay rpc path" },
        };
      }
      if (!isRelayRpcRouteAllowed(method, urlPath)) {
        return {
          status: 403,
          body: { code: "FORBIDDEN", message: `route not permitted over remote transport: ${method} ${urlPath}` },
        };
      }
      const safeHeaders: Record<string, string> = {};
      if (rpc.headers && typeof rpc.headers === "object") {
        for (const [k, v] of Object.entries(rpc.headers)) {
          if (typeof v !== "string") continue;
          const lower = k.toLowerCase();
          if (!ALLOWED_RELAY_HEADERS.has(lower)) continue;
          safeHeaders[lower] = v;
        }
      }
      // Always set transport provenance header AFTER copying client headers.
      safeHeaders["x-conflux-transport"] = "relay-e2ee";
      let timeoutHandle: NodeJS.Timeout | null = null;
      const injectPromise = app.inject({
        method: method as "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
        url: urlPath,
        // Use a non-loopback RFC 5737 address so loopback-only host admin routes
        // remain strictly unreachable from remote paired devices.
        remoteAddress: "198.51.100.1",
        headers: safeHeaders,
        ...(rpc.body !== undefined ? { payload: rpc.body as string | object } : {}),
      });
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timeoutHandle = setTimeout(() => reject(new Error("relay rpc inject timeout")), 30_000);
        timeoutHandle.unref();
      });
      const injected = await Promise.race([injectPromise, timeoutPromise]).finally(() => {
        if (timeoutHandle) clearTimeout(timeoutHandle);
      });
      let parsedBody: unknown = injected.body;
      try {
        parsedBody = injected.json();
      } catch {
        /* non-JSON body */
      }
      return { status: injected.statusCode, body: parsedBody };
    },
  });
  (app as FastifyInstance & { confluxTransport?: TransportManager }).confluxTransport = transport;

  let resourcesClosed = false;
  const sessionLeases = new SessionLeaseRegistry();
  const closeResources = async () => {
    if (resourcesClosed) return;
    resourcesClosed = true;
    transport.dispose();
    sessionLeases.dispose();
    await extensionHost.dispose();
    federation.stop();
    setFederationAggregator(db, null);
    discovery.stop();
    setDiscoveryCoordinator(db, null);
    if (getThreadManager() === threadManager) setThreadManager(null);
    if (getToolRegistry() === toolRegistry) setToolRegistry(null);
    await stopMicaBridge(db);
    await disposePrewarmedClaude();
    await threadManager.shutdown();
    closeDb(db);
    if (opts.publishRuntime) {
      removeRuntimeInfoIfOwned(config.dataDir, process.pid);
    }
    if (daemonLockOwned) {
      releaseDaemonLock(config.dataDir, process.pid);
      daemonLockOwned = false;
    }
  };
  app.addHook("onClose", async () => {
    await closeResources();
  });

  const enableDocs =
    opts.enableDocs ??
    (process.env.CONFLUX_ENABLE_DOCS === "1" || process.env.CONFLUX_DESKTOP !== "1");
  if (enableDocs) {
    try {
      const [{ default: swagger }, { default: swaggerUi }] = await Promise.all([
        import("@fastify/swagger"),
        import("@fastify/swagger-ui"),
      ]);
      await app.register(swagger, {
        openapi: {
          info: {
            title: "Conflux v2",
            version: APP_VERSION,
            description: "Project-first multi-agent workbench & orchestration control plane.",
          },
        },
      });
      await app.register(swaggerUi, { routePrefix: "/docs" });
    } catch (err) {
      logger.debug({ err }, "swagger docs skipped (optional package unavailable)");
    }
  }

  await app.register(cors, {
    origin: (origin, cb) => cb(null, isAllowedCorsOrigin(origin)),
  });

  if (existsSync(webDist)) {
    await app.register(fastifyStatic, {
      root: webDist,
      prefix: "/",
      decorateReply: false,
      setHeaders(reply, filePath) {
        if (UNHASHED_WEB_ENTRY_RE.test(filePath)) {
          reply.header("Cache-Control", "no-store, must-revalidate");
        }
      },
    });
  }

  const plugins_ms = phaseMillis(phaseStartedAt);
  phaseStartedAt = performance.now();

  const ctx = createServerContext(db, {
    dataDir: config.dataDir,
    port,
    threadManager,
    toolRegistry,
  });
  app.setNotFoundHandler((req, reply) =>
    ctx.sendError(reply, httpError(404, `route not found: ${req.method} ${req.url}`)),
  );
  app.setErrorHandler((err, _req, reply) => {
    if (reply.sent) return;
    return ctx.sendError(reply, err);
  });

  registerProjectRoutes(app, ctx, {
    onResetAll: () =>
      resetAllLocalStorage({
        db,
        dbPath: config.dbPath,
        dataDir: config.dataDir,
        threadManager,
        discovery,
        federation,
        federationEnabled: Boolean(opts.federationOptions?.enabled),
        extensionHost,
        extensionHostAutoSync: Boolean(opts.extensionHostOptions?.autoSync),
        pluginSecrets,
        transport,
      }),
  });
  registerThreadRoutes(app, ctx, opts.skillsHomeDir ? { homeDir: opts.skillsHomeDir } : {});
  registerSessionLeaseRoutes(app, ctx, sessionLeases);
  registerRoomAndMemoryRoutes(app, ctx);
  registerWorkflowRoutes(app, ctx);
  registerLiveEventsRoutes(app);
  registerMcpHttpRoutes(app, ctx);
  let shutdownTriggered = false;
  registerMeshRoutes(app, ctx, {
    ...(tailscaleDetector ? { tailscaleDetector } : {}),
    host,
    startedAtIso,
    onGracefulShutdown: () => {
      if (shutdownTriggered) return;
      shutdownTriggered = true;
      void app.close().finally(() => {
        opts.onGracefulShutdown?.();
      });
    },
  });
  registerMicaTerminalRoutes(app, ctx);
  registerFederationRoutes(app, ctx, { threadManager });
  registerSkillRoutes(app, ctx, opts.skillsHomeDir ? { homeDir: opts.skillsHomeDir } : {});
  const pluginsHomeDir = opts.pluginsHomeDir ?? opts.skillsHomeDir;
  registerPluginRoutes(app, ctx, {
    ...(pluginsHomeDir ? { homeDir: pluginsHomeDir } : {}),
    extensionHost,
    secrets: pluginSecrets,
    toolRegistry,
  });
  registerToolRoutes(app, ctx, { toolRegistry });
  registerAppearanceRoutes(app, ctx);
  registerUiResearchRoutes(app, ctx);
  registerTransportRoutes(app, ctx, transport);
  const routes_ms = phaseMillis(phaseStartedAt);
  phaseStartedAt = performance.now();

  try {
    await app.listen({ host, port });
  } catch (err) {
    await closeResources();
    throw err;
  }
  const boundAddress = app.server.address();
  const boundPort =
    typeof boundAddress === "object" && boundAddress && boundAddress.port > 0
      ? boundAddress.port
      : port;
  ctx.port = boundPort;
  if (opts.publishRuntime) {
    writeRuntimeInfoAtomic(config.dataDir, {
      pid: process.pid,
      version: APP_VERSION,
      host,
      port: boundPort,
      base_url: `http://127.0.0.1:${boundPort}`,
      mcp_http_url: `http://127.0.0.1:${boundPort}/mcp`,
      data_dir: config.dataDir,
      started_at: startedAtIso,
    });
  }
  const listen_ms = phaseMillis(phaseStartedAt);
  const bootTimings: BootPhaseTimings = {
    db_ms,
    plugins_ms,
    routes_ms,
    listen_ms,
    total_ms: phaseMillis(bootStartedAt),
  };
  (app as FastifyInstance & { confluxBootTimings?: BootPhaseTimings }).confluxBootTimings =
    bootTimings;

  if (discovery.opts.enabled) {
    discovery.start();
  }
  if (opts.federationOptions?.enabled) {
    federation.start();
  }
  if (opts.transportOptions?.autoStart !== false) {
    transport.startIfConfigured();
  }
  if (discovery.opts.enabled) {
    void probeLocalClisAsync(db);
    void prewarmClaudeIdleProcess({ executable: resolveRuntimeExecutable(db, "claude") }).catch(() => {});
  }
  if (opts.extensionHostOptions?.autoSync) {
    void extensionHost.syncAll().catch((err) => {
      logger.warn({ err }, "extension host startup sync failed");
    });
  }

  logger.info(
    { webDist, host, port: boundPort, dbPath: config.dbPath, ...bootTimings },
    "conflux v2 http server listening",
  );
  return app;
}
