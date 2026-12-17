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
import { computeThreadLive } from "../../core/threads/live.js";
import { getFederationAggregator } from "../../core/federation/registry.js";
import { buildGraph } from "../../core/graph.js";
import { resourceId, type ServerContext } from "../context.js";

export function registerProjectRoutes(app: FastifyInstance, ctx: ServerContext): void {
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

  app.get("/healthz", async (_req, reply) =>
    reply.send({ ok: true, version: APP_VERSION, schema: "v2" }),
  );

  app.get("/workspace/tree", async (req, reply) => {
    const aggregator = getFederationAggregator(db);
    const remoteThreads = aggregator ? aggregator.getRemoteThreads() : [];
    const probes = await probeLocalClisAsync(db);
    const ttlMs = readPeerTtlMs();
    const now = Date.now();
    const cacheKey = `${readDbVersionKey(remoteSig(remoteThreads), ttlMs)}:${probes.length}`;
    if (!treeCache || treeCache.key !== cacheKey || now >= treeCache.validUntilMs) {
      const manager = getThreadManager();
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

  app.get("/graph", async (req, reply) => {
    const aggregator = getFederationAggregator(db);
    const remoteThreads = aggregator ? aggregator.getRemoteThreads() : [];
    const ttlMs = readPeerTtlMs();
    const now = Date.now();
    const cacheKey = readDbVersionKey(remoteSig(remoteThreads), ttlMs);
    if (!graphCache || graphCache.key !== cacheKey || now >= graphCache.validUntilMs) {
      const graph = buildGraph(db);
      if (remoteThreads.length > 0) {
        // Remote federation nodes join the topology as first-class vertices,
        // gated by liveness. The sender's verdict travels with the cached
        // thread (skew-immune); only legacy senders without one fall back to
        // the local TTL check. Offline/stopped/disconnected sessions are
        // history, not topology.
        for (const thread of remoteThreads) {
          if (!(thread.live ?? computeThreadLive(thread))) continue;
          graph.nodes.push({
            id: thread.id,
            name: thread.name,
            kind: thread.kind,
            runtime: thread.runtime,
            state: thread.state,
            host: thread.host,
            incoming_call_mode: thread.incoming_call_mode,
            external_session_id: thread.external_session_id ?? null,
            project_id: null,
            project_name: null,
            workdir: thread.workdir,
            worktree_branch: thread.worktree_branch,
            pending_approvals: 0,
            context_count: 0,
            room_ids: [],
            live: true,
            remote_node_id: thread.remote_node_id ?? null,
          });
        }
      }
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
    const settings = await write(() => saveRuntimeSettings(db, req.body ?? {}));
    clearCliProbeCache();
    treeCache = null;
    discoveredProjectsCache = null;
    return reply.send({ settings });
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
    const sessions = coordinator ? coordinator.listKnownLocalSessions(300) : [];
    const projects = discoverProjectCandidates(db, sessions);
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
