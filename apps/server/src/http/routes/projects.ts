import type { FastifyInstance } from "fastify";
import type {
  ApprovalMode,
  DiscoveredProjectCandidate,
  RuntimeId,
  RuntimeSettings,
  WorkspaceTreeResponse,
} from "@conflux/shared";
import { APP_VERSION } from "../../version.js";
import {
  createProject,
  deleteProject,
  discoverProjectCandidates,
  getProject,
  listProjects,
  searchProjectFiles,
} from "../../core/projects.js";
import { getDiscoveryCoordinator } from "../../core/discovery/registry.js";
import { createTemplate, deleteTemplate, listTemplates } from "../../core/templates.js";
import { clearCliProbeCache, probeLocalClisAsync } from "../../core/cli-probe.js";
import { prewarmClaudeIdleProcess } from "../../core/managed-claude/prewarm.js";
import { getLiveEventSeq } from "../../core/event-bus.js";
import { getRuntimeSettings, resolveRuntimeExecutable, saveRuntimeSettings } from "../../core/runtime-env.js";
import { listRooms } from "../../core/rooms.js";
import { listWorkflows } from "../../core/workflows.js";
import { listPendingThreadApprovals, listThreads } from "../../core/threads/store.js";
import { getThreadManager } from "../../core/threads/executor.js";
import { getFederationAggregator } from "../../core/federation/registry.js";
import { buildGraph } from "../../core/graph.js";
import { RESET_ALL_CONFIRM_TOKEN, type ResetAllResult } from "../../core/reset-storage.js";
import { rejectNonLoopback } from "../loopback-guard.js";
import { resourceId, type ServerContext } from "../context.js";

export interface ProjectRoutesOptions {
  onResetAll?: () => Promise<ResetAllResult>;
}

export function registerProjectRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
  opts: ProjectRoutesOptions = {},
): void {
  const { db, sendHttpError, write } = ctx;

  // Per-DB cached serialized payloads for heavy read endpoints (/workspace/tree, /graph).
  // Keyed on SQLite total_changes + PRAGMA data_version (cross-process writes) +
  // live-event sequence + remote thread state + active TTL setting so any local
  // or external mutation invalidates instantaneously, while unchanged JSON
  // preserves its ETag across revalidations for zero-byte 304 responses.
  const totalChangesStmt = db.prepare<[]>(`SELECT total_changes() AS n`);
  const remoteSig = (
    remoteThreads: ReturnType<
      NonNullable<ReturnType<typeof getFederationAggregator>>["getRemoteThreads"]
    >,
  ): string => {
    if (remoteThreads.length === 0) return "0";
    let sig = `${remoteThreads.length}`;
    for (const t of remoteThreads) {
      sig += `|${t.id}:${t.state}:${t.live ? 1 : 0}:${t.lock?.locked ? 1 : 0}`;
    }
    return sig;
  };
  const readPeerTtlMs = (): number => {
    const raw = Number(process.env.CONFLUX_PEER_TTL_MS || 120_000);
    return Number.isFinite(raw) && raw > 0 ? raw : 120_000;
  };
  const readDbVersionKey = (remoteSignature: string, ttlMs: number): string => {
    const localWrites = (totalChangesStmt.get() as { n: number }).n;
    const crossProc = db.pragma("data_version", { simple: true }) as number;
    return `${localWrites}:${crossProc}:${getLiveEventSeq()}:${remoteSignature}:${ttlMs}`;
  };
  interface SerializedCacheEntry {
    key: string;
    validUntilMs: number;
    etag: string;
    json: string;
  }
  let cacheRevision = 0;
  let treeCache: SerializedCacheEntry | null = null;
  let graphCache: SerializedCacheEntry | null = null;

  // Short-TTL snapshot cache for /projects/discovered: candidate scanning
  // probes every observed workdir, so unchanged results are served from
  // memory while project mutations (create/delete/settings) invalidate
  // immediately and ?refresh=1 forces a rescan.
  const DISCOVERED_CACHE_TTL_MS = 20_000;
  let discoveredProjectsCache: { at: number; projects: DiscoveredProjectCandidate[] } | null = null;

  // `service` marks the listener as a Conflux server so the Tauri desktop
  // shell can verify identity (not just TCP liveness) before reusing a port;
  // shells older than the marker still accept via the `schema` signature.
  app.get("/healthz", async (_req, reply) =>
    reply.send({ ok: true, service: "conflux", version: APP_VERSION, schema: "v2" }),
  );

  app.get("/workspace/tree", async (req, reply) => {
    const aggregator = getFederationAggregator(db);
    const remoteThreads = aggregator ? aggregator.getRemoteThreads() : [];
    const probes = await probeLocalClisAsync(db);
    const ttlMs = readPeerTtlMs();
    const now = Date.now();
    const cacheKey = `${readDbVersionKey(remoteSig(remoteThreads), ttlMs)}:${probes.length}`;
    if (!treeCache || treeCache.key !== cacheKey || now >= treeCache.validUntilMs) {
      const manager = ctx.threadManager ?? getThreadManager();
      const threads = manager ? manager.listDecoratedThreads() : listThreads(db);
      const tree: WorkspaceTreeResponse = {
        projects: listProjects(db),
        threads: [...threads, ...remoteThreads],
        rooms: listRooms(db),
        workflows: listWorkflows(db),
        pending_approvals: listPendingThreadApprovals(db),
        cli_probes: probes,
      };
      const json = JSON.stringify(tree);
      const etag =
        treeCache && treeCache.json === json ? treeCache.etag : `W/"tree-${++cacheRevision}"`;
      const validUntilMs = ttlMs < 1000 ? 0 : now + Math.min(5000, Math.floor(ttlMs / 4));
      treeCache = { key: cacheKey, validUntilMs, etag, json };
    }
    reply.header("ETag", treeCache.etag);
    reply.header("Cache-Control", "no-cache");
    if (req.headers["if-none-match"] === treeCache.etag) {
      return reply.code(304).send();
    }
    return reply.type("application/json; charset=utf-8").send(treeCache.json);
  });

  app.get<{ Querystring: { include_stale_edges?: string } }>("/graph", async (req, reply) => {
    const aggregator = getFederationAggregator(db);
    const remoteThreads = aggregator ? aggregator.getRemoteThreads() : [];
    const ttlMs = readPeerTtlMs();
    const now = Date.now();
    const includeStaleEdges =
      req.query.include_stale_edges === "1" || req.query.include_stale_edges === "true";
    const cacheKey = `${readDbVersionKey(remoteSig(remoteThreads), ttlMs)}:${includeStaleEdges ? 1 : 0}`;
    if (!graphCache || graphCache.key !== cacheKey || now >= graphCache.validUntilMs) {
      const graph = buildGraph(db, {
        remoteThreads,
        includeStaleEdges,
        nowMs: now,
        threadManager: ctx.threadManager ?? getThreadManager(),
      });
      const json = JSON.stringify(graph);
      const etag =
        graphCache && graphCache.json === json ? graphCache.etag : `W/"graph-${++cacheRevision}"`;
      const validUntilMs = ttlMs < 1000 ? 0 : now + Math.min(5000, Math.floor(ttlMs / 4));
      graphCache = { key: cacheKey, validUntilMs, etag, json };
    }
    reply.header("ETag", graphCache.etag);
    reply.header("Cache-Control", "no-cache");
    if (req.headers["if-none-match"] === graphCache.etag) {
      return reply.code(304).send();
    }
    return reply.type("application/json; charset=utf-8").send(graphCache.json);
  });

  app.get<{ Querystring: { refresh?: string } }>("/runtimes/probe", async (req, reply) => {
    const force = req.query.refresh === "1" || req.query.refresh === "true";
    if (force) treeCache = null;
    return reply.send({ runtimes: await probeLocalClisAsync(db, { force }) });
  });

  app.post<{ Body: { cwd?: string; model?: string } }>(
    "/runtime/prewarm",
    async (req, reply) =>
      reply.send(
        await prewarmClaudeIdleProcess({
          cwd: typeof req.body?.cwd === "string" ? req.body.cwd : null,
          model: typeof req.body?.model === "string" ? req.body.model : null,
          executable: resolveRuntimeExecutable(db, "claude"),
        }),
      ),
  );

  app.get("/settings", async (_req, reply) => reply.send({ settings: getRuntimeSettings(db) }));

  app.put<{ Body: Partial<RuntimeSettings> }>("/settings", async (req, reply) => {
    // Settings rewrite CLI paths and autonomous-loop guardrails; loopback only.
    const denied = rejectNonLoopback(req, reply, "设置修改仅允许本机操作");
    if (denied) return denied;
    const settings = await write(() => saveRuntimeSettings(db, req.body ?? {}));
    // CLI paths may have been repointed: drop discovered models/modes too so
    // the old binary's state is never served while the new one re-probes.
    clearCliProbeCache({ clearModels: true });
    treeCache = null;
    discoveredProjectsCache = null;
    return reply.send({ settings });
  });

  app.post<{ Body: { confirm?: string } }>("/settings/reset-all", async (req, reply) => {
    // Wiping every table + dataDir artifact must never be reachable from
    // LAN/Tailnet peers, even with the (public constant) confirm token.
    const denied = rejectNonLoopback(req, reply, "清空存储仅允许本机操作");
    if (denied) return denied;
    if (req.body?.confirm !== RESET_ALL_CONFIRM_TOKEN) {
      return sendHttpError(
        reply,
        400,
        `缺少有效确认参数：请传 { confirm: "${RESET_ALL_CONFIRM_TOKEN}" }`,
      );
    }
    if (!opts.onResetAll) {
      return sendHttpError(reply, 503, "当前服务实例不支持清空存储");
    }
    const result = await opts.onResetAll();
    treeCache = null;
    graphCache = null;
    discoveredProjectsCache = null;
    return reply.send(result);
  });

  // ---- Projects ----

  app.get("/projects", async (_req, reply) => reply.send({ projects: listProjects(db) }));

  app.get<{ Querystring: { refresh?: string } }>("/projects/discovered", async (req, reply) => {
    const force = req.query.refresh === "1" || req.query.refresh === "true";
    const now = Date.now();
    if (
      !force &&
      discoveredProjectsCache &&
      now - discoveredProjectsCache.at < DISCOVERED_CACHE_TTL_MS
    ) {
      return reply.send({ projects: discoveredProjectsCache.projects });
    }
    const coordinator = getDiscoveryCoordinator(db);
    const sessions = coordinator ? await coordinator.listKnownLocalSessions(300) : [];
    const projects = await discoverProjectCandidates(db, sessions);
    discoveredProjectsCache = { at: Date.now(), projects };
    return reply.send({ projects });
  });

  app.post<{ Body: { root_path: string; name?: string } }>("/projects", async (req, reply) => {
    const project = await write(() => createProject(db, req.body));
    discoveredProjectsCache = null;
    return reply.code(201).send({ project });
  });

  app.delete<{ Params: { id: string } }>("/projects/:id", async (req, reply) => {
    const ok = await write(() => deleteProject(db, resourceId(req.params.id)));
    if (!ok) return sendHttpError(reply, 404, "project not found");
    discoveredProjectsCache = null;
    return reply.send({ ok: true });
  });

  app.get<{ Params: { id: string }; Querystring: { q?: string; limit?: string } }>(
    "/projects/:id/files",
    async (req, reply) => {
      const project = getProject(db, resourceId(req.params.id));
      if (!project) return sendHttpError(reply, 404, "project not found");
      const limit = req.query.limit ? Number(req.query.limit) : 30;
      return reply.send({ files: searchProjectFiles(project.root_path, req.query.q ?? "", limit) });
    },
  );

  // ---- Lightweight Agent Templates ----

  app.get("/templates", async (_req, reply) => reply.send({ templates: listTemplates(db) }));

  app.post<{
    Body: {
      name: string;
      runtime: RuntimeId;
      model?: string | null;
      instructions?: string | null;
      extra_env?: string | null;
      approval_mode?: ApprovalMode;
      use_worktree?: boolean;
    };
  }>("/templates", async (req, reply) => {
    const template = await write(() => createTemplate(db, req.body));
    return reply.code(201).send({ template });
  });

  app.delete<{ Params: { id: string } }>("/templates/:id", async (req, reply) => {
    const ok = await write(() => deleteTemplate(db, resourceId(req.params.id)));
    if (!ok) return sendHttpError(reply, 404, "template not found");
    return reply.send({ ok: true });
  });
}
