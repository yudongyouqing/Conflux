import Fastify, { type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import fastifyStatic from "@fastify/static";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { APP_VERSION } from "../version.js";
import { resolveConfig, resolveHttpHost, resolveHttpPort, type Scope } from "../config.js";
import { openDb, stopWalCheckpoint, type DB } from "../core/db.js";
import { logger } from "../log.js";
import { createServerContext, httpError } from "./context.js";
import { registerProjectRoutes } from "./routes/projects.js";
import { registerThreadRoutes } from "./routes/threads.js";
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
import { getSharedTailscaleDetector } from "../core/tailscale/detector.js";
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
import {
  createToolRegistry,
  getToolRegistry,
  setToolRegistry,
} from "../core/tools.js";
import { ExtensionHost } from "../core/extension-host.js";
import { PluginSecretsStore } from "../core/plugin-secrets.js";
import { resetAllLocalStorage } from "../core/reset-storage.js";

export interface HttpServerOptions {
  host?: string;
  port?: number;
  scope?: Scope;
  overrideDataDir?: string;
  /** Override static web dist root (defaults to CONFLUX_WEB_DIST or apps/web/dist). */
  webDist?: string;
  /**
   * Register OpenAPI / Swagger UI (`/docs`). Defaults to disabled in desktop
   * shell launches (`CONFLUX_DESKTOP=1`) unless `CONFLUX_ENABLE_DOCS=1`, saving
   * cold-start latency and keeping Swagger UI static assets out of the desktop bundle.
   */
  enableDocs?: boolean;
  threadManagerOptions?: ThreadManagerOptions;
  micaBridgeOptions?: MicaBridgeOptions;
  /**
   * Local multi-runtime session discovery. Disabled by default so tests never
   * touch the developer's real CLI homes; the `conflux serve` entry opts in.
   */
  discoveryOptions?: Partial<DiscoveryOptions>;
  /**
   * Peer-to-peer federation aggregation over LAN / Tailscale. Disabled by
   * default; tests inject explicit peer URLs, `conflux serve` enables real
   * Tailscale-based auto-discovery.
   */
  federationOptions?: {
    enabled?: boolean;
    probeIntervalMs?: number;
    manualPeers?: string[];
    /** Shared federation secret persisted into settings on startup. */
    secret?: string;
    useTailscaleDetector?: boolean;
    fetchImpl?: typeof fetch;
  };
  /** Override user home directory for local skill discovery/management (used by tests). */
  skillsHomeDir?: string;
  /** Override user home directory for global plugin discovery; falls back to skillsHomeDir. */
  pluginsHomeDir?: string;
  /**
   * Extension Host (isolated executable-plugin worker). Auto-sync activates
   * eligible plugins on startup; only the user-facing serve entry opts in so
   * tests never fork workers unintentionally.
   */
  extensionHostOptions?: {
    autoSync?: boolean;
    crashBackoffMs?: number;
  };
}

const TRUSTED_LOCAL_OR_LAN_CORS_RE =
  /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|(?:[a-z0-9-]+\.)+ts\.net)(?::\d+)?$/i;

const UNHASHED_WEB_ENTRY_RE = /(?:^|[\\/])(?:index\.html|theme-preload\.js)$/i;

export function isAllowedCorsOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  return TRUSTED_LOCAL_OR_LAN_CORS_RE.test(origin);
}

export async function startHttpServer(opts: HttpServerOptions = {}): Promise<FastifyInstance> {
  const config = resolveConfig(opts.scope ?? "global", opts.overrideDataDir);
  const db: DB = openDb(config);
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

  // Tool System: the owning server mints the process-shared registry so /tools
  // routes and /mcp Streamable HTTP sessions execute through one gateway.
  const toolRegistry = createToolRegistry(db);
  setToolRegistry(toolRegistry);

  // Plugin System: encrypted settings store + isolated Extension Host worker
  // bridging activated executable plugins into the tool registry.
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
  // Exposed for integration tests that need to drive scans deterministically.
  (app as FastifyInstance & { confluxDiscovery?: DiscoveryCoordinator }).confluxDiscovery =
    discovery;

  const federation = new FederationAggregator(db, {
    port,
    ...(opts.federationOptions?.probeIntervalMs !== undefined
      ? { probeIntervalMs: opts.federationOptions.probeIntervalMs }
      : {}),
    ...(opts.federationOptions?.fetchImpl ? { fetchImpl: opts.federationOptions.fetchImpl } : {}),
    // Tailscale probing spawns a real CLI: only the user-facing serve entry
    // opts in; tests inject explicit peer URLs instead.
    ...(opts.federationOptions?.useTailscaleDetector ? { detector: getSharedTailscaleDetector() } : {}),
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

  let resourcesClosed = false;
  const closeResources = async () => {
    if (resourcesClosed) return;
    resourcesClosed = true;
    // Kill the extension host worker before its sdk handlers lose the db.
    await extensionHost.dispose();
    federation.stop();
    setFederationAggregator(db, null);
    discovery.stop();
    setDiscoveryCoordinator(db, null);
    if (getThreadManager() === threadManager) setThreadManager(null);
    if (getToolRegistry() === toolRegistry) setToolRegistry(null);
    // Stop THIS server's bridge only: a co-hosted server's bridge must keep
    // running (the registry is keyed per-DB for exactly that reason).
    await stopMicaBridge(db);
    // Release the parked Claude spare process with everything else it holds.
    await disposePrewarmedClaude();
    await threadManager.shutdown();
    stopWalCheckpoint(db);
    if (db.open) db.close();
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
        // Prevent WebView2 and browsers from holding stale SPA entrypoints
        // across rebuilds while leaving content-hashed /assets/* cacheable.
        if (UNHASHED_WEB_ENTRY_RE.test(filePath)) {
          reply.header("Cache-Control", "no-store, must-revalidate");
        }
      },
    });
  }

  const ctx = createServerContext(db, {
    dataDir: config.dataDir,
    port,
    // The owning manager travels with the context so every route file talks
    // to THIS server's executor even when several servers share a process.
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
      }),
  });
  registerThreadRoutes(app, ctx, opts.skillsHomeDir ? { homeDir: opts.skillsHomeDir } : {});
  registerRoomAndMemoryRoutes(app, ctx);
  registerWorkflowRoutes(app, ctx);
  registerLiveEventsRoutes(app);
  registerMcpHttpRoutes(app, ctx);
  registerMeshRoutes(app, ctx);
  registerMicaTerminalRoutes(app, ctx);
  // The owning manager is passed explicitly: the module-global manager slot
  // cannot disambiguate two servers living in one process (tests, tooling).
  registerFederationRoutes(app, ctx, { threadManager });
  registerSkillRoutes(app, ctx, opts.skillsHomeDir ? { homeDir: opts.skillsHomeDir } : {});
  const pluginsHomeDir = opts.pluginsHomeDir ?? opts.skillsHomeDir;
  registerPluginRoutes(app, ctx, {
    ...(pluginsHomeDir ? { homeDir: pluginsHomeDir } : {}),
    extensionHost,
    secrets: pluginSecrets,
    toolRegistry,
  });
  // The registry travels explicitly: two servers in one process (tests) must
  // never route /tools through the other server's gateway.
  registerToolRoutes(app, ctx, { toolRegistry });
  registerAppearanceRoutes(app, ctx);

  try {
    await app.listen({ host, port });
  } catch (err) {
    await closeResources();
    throw err;
  }

  // Start background scanners/probes only after Fastify plugins and the HTTP
  // socket are live, so heavy initial CLI-home scans never trip plugin timeouts
  // or delay first-byte readiness.
  if (discovery.opts.enabled) {
    discovery.start();
  }
  if (opts.federationOptions?.enabled) {
    federation.start();
  }
  // Pre-warm CLI probe cache asynchronously after the HTTP socket is live
  // when running as an interactive server (tests leave discovery disabled).
  if (discovery.opts.enabled) {
    void probeLocalClisAsync(db);
    // Park a spare Claude CLI process so the next session skips spawn and MCP
    // handshakes. Strictly test-disabled and never blocking: a refusal or an
    // old CLI lands at debug level, startup has already succeeded by now.
    void prewarmClaudeIdleProcess({ executable: resolveRuntimeExecutable(db, "claude") }).catch(() => {});
  }
  // Activate eligible executable plugins (builtin github tool etc.) once the
  // socket is live; failures land in plugin_states.last_error, never fatal.
  if (opts.extensionHostOptions?.autoSync) {
    void extensionHost.syncAll().catch((err) => {
      logger.warn({ err }, "extension host startup sync failed");
    });
  }

  logger.info({ webDist, host, port, dbPath: config.dbPath }, "conflux v2 http server listening");
  return app;
}
