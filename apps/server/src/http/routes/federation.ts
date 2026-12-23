import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { timingSafeEqual } from "node:crypto";
import type { AgentThread, RuntimeId, TakeoverMode } from "@conflux/shared";
import { getLiveEventSeq, publishLiveEvent, subscribeLiveEvents } from "../../core/event-bus.js";
import { approvePendingCall, askThread, hangupCall } from "../../core/messages.js";
import { getDiscoveryCoordinator } from "../../core/discovery/registry.js";
import { readTranscript } from "../../core/discovery/transcript-reader.js";
import { getThread, isValidRuntime, listThreads } from "../../core/threads/store.js";
import type { ThreadManager } from "../../core/threads/executor.js";
import { computeThreadLive } from "../../core/threads/live.js";
import { listProjects } from "../../core/projects.js";
import { probeLocalClisAsync } from "../../core/cli-probe.js";
import { ATTACHMENT_UPLOAD_BODY_LIMIT } from "../../core/threads/attachments.js";
import { startPresenceSweep } from "../../core/federation/presence.js";
import {
  isAllowedRemoteThreadSubpath,
  requiresFederationSecret,
} from "../../core/federation/proxy-policy.js";
import {
  assertPrivatePeerUrl,
  buildLocalNodeInfo,
  getFederationSettings,
  getOrCreateFederationNodeId,
  isLoopbackAddress,
  isValidPeerUrl,
  saveFederationSettings,
  toWireFederationSettings,
} from "../../core/federation/types.js";
import { getFederationAggregator } from "../../core/federation/registry.js";
import { logger } from "../../log.js";
import { resourceId, WEB_CONSOLE_ID, type ServerContext } from "../context.js";

const FEDERATION_EVENT_TYPES = new Set([
  "thread.updated",
  "session.lock_changed",
  "transcript.delta",
  "thread.event",
  "approval.updated",
  "thread.elicitation.requested",
  "thread.elicitation.resolved",
  "git.dirty",
  "peer.message",
]);

function isLoopback(ip: string): boolean {
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
}

function isPrivateLan(ip: string): boolean {
  const parts = ip.replace("::ffff:", "").split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n))) return false;
  if (parts[0] === 10) return true;
  if (parts[0] === 192 && parts[1] === 168) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
  return false;
}

function secretsMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Federation admission: only loopback, RFC1918 LAN and Tailscale CGNAT callers
 * may reach these endpoints; an optional shared secret (multi-user tailnets)
 * is compared with a constant-time check.
 */
function federationAdmission(
  req: FastifyRequest,
  reply: FastifyReply,
  secret: string,
): FastifyReply | null {
  const ip = (req.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
  if (!isLoopback(ip) && !isPrivateLan(ip)) {
    return reply.code(403).send({
      code: "FORBIDDEN",
      message: "联邦接口仅允许来自本机 / 局域网 / Tailscale 网段的请求",
    });
  }
  if (secret) {
    const header = req.headers["x-conflux-federation-secret"];
    const provided = Array.isArray(header) ? header[0] : header;
    if (typeof provided !== "string" || !secretsMatch(provided, secret)) {
      return reply.code(403).send({ code: "FORBIDDEN", message: "联邦密钥校验失败" });
    }
  }
  return null;
}

/**
 * Local threads only — remote aggregates are never re-broadcast (no loops).
 * Default export is the ONLINE set (the same verdict every other surface
 * uses), plus explicitly imported sessions: those are curated user content
 * that must survive on peers even while offline (parity with the local
 * curated sidebar). Passive unimported `observed` rows that fail live /
 * scanner verification are never exported. `include_offline` returns full
 * history for browsing endpoints.
 */
function localFederationThreads(
  ctx: ServerContext,
  manager: ThreadManager | null,
  opts: { includeOffline?: boolean } = {},
): AgentThread[] {
  return listThreads(ctx.db)
    .filter((t) => !t.id.startsWith("remote::"))
    .map((t) => (manager ? manager.decorateThread(t) : t))
    .filter((t) => opts.includeOffline || computeThreadLive(t, { manager }) || Boolean(t.imported_at));
}

/**
 * Peer-side cap for `catalog=1` archive browsing: a remote console may list
 * every CLI session on this disk, but the response stays bounded so a huge
 * archive cannot stall the peer (local browsing keeps its own limits).
 */
const FEDERATION_ARCHIVE_PEER_LIMIT = 500;

/** Strict import-body validation shared by both federation archive-import routes. */
function validateArchiveImportBody(
  body: { external_session_id?: unknown; runtime?: unknown } | undefined,
): { ok: true; runtime: RuntimeId; externalSessionId: string } | { ok: false; message: string } {
  const externalSessionId =
    typeof body?.external_session_id === "string" ? body.external_session_id.trim() : "";
  if (!externalSessionId) {
    return { ok: false, message: "external_session_id is required" };
  }
  const runtime = body?.runtime;
  if (!isValidRuntime(runtime)) {
    return { ok: false, message: "runtime 仅支持 claude / codex / antigravity / acp" };
  }
  return { ok: true, runtime, externalSessionId };
}

export function registerFederationRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
  opts: { threadManager?: ThreadManager | null } = {},
): void {
  const { db } = ctx;
  const manager = opts.threadManager ?? null;

  app.addHook("preHandler", async (req, reply) => {
    if (!req.url.startsWith("/api/federation")) return;
    const rejected = federationAdmission(req, reply, getFederationSettings(db).federation_secret);
    if (rejected) return rejected;
  });

  // Derived liveness means "went offline" is only observable after the TTL:
  // this sweep publishes online/offline transitions on the serving side so
  // connected peers converge without waiting for their own reconnect.
  const stopPresenceSweep = startPresenceSweep(db, manager);
  app.addHook("onClose", async () => stopPresenceSweep());

  app.get("/api/federation/info", async (_req, reply) => {
    // The node card advertises the live verdict only: explicitly imported
    // sessions stay exported via /api/federation/threads for browsing, but an
    // offline import must not inflate this machine's live-session count.
    const liveThreads = localFederationThreads(ctx, manager).filter((t) =>
      computeThreadLive(t, { manager }),
    );
    return reply.send(buildLocalNodeInfo(db, ctx.port, liveThreads));
  });

  app.get("/api/federation/workspace", async (_req, reply) => {
    const info = buildLocalNodeInfo(db, ctx.port, localFederationThreads(ctx, manager));
    const cliProbes = await probeLocalClisAsync(db);
    return reply.send({
      node_id: getOrCreateFederationNodeId(db),
      hostname: info.hostname,
      connected: true,
      projects: listProjects(db),
      cli_probes: cliProbes,
    });
  });

  app.post<{ Body: Record<string, unknown> }>("/api/federation/threads", async (req, reply) => {
    if (!manager) {
      return reply.code(503).send({ code: "SERVICE_UNAVAILABLE", message: "thread executor unavailable" });
    }
    const body = req.body ?? {};
    if (typeof body.remote_node_id === "string" && body.remote_node_id.trim()) {
      return reply.code(400).send({ code: "BAD_REQUEST", message: "禁止跨节点递归创建远程会话" });
    }
    try {
      const thread = await manager.createAndStartThread(
        body as unknown as Parameters<ThreadManager["createAndStartThread"]>[0],
      );
      return reply.code(201).send({ thread });
    } catch (err) {
      return ctx.sendError(reply, err);
    }
  });

  const handleFederationThreadProxy = async (
    req: FastifyRequest<{ Params: { id: string; "*"?: string } }>,
    reply: FastifyReply,
  ) => {
    const rawId = req.params.id;
    if (!rawId || rawId.startsWith("remote::")) {
      return reply.code(400).send({ code: "BAD_REQUEST", message: "禁止跨节点递归代理远程会话" });
    }
    const rest = req.params["*"] ? `/${req.params["*"]}` : "";
    const verdict = isAllowedRemoteThreadSubpath(req.method, rest);
    if (!verdict.allowed) {
      return reply.code(400).send({ code: "BAD_REQUEST", message: verdict.reason ?? "远程操作不被允许" });
    }
    // Remote command execution is gated behind the shared secret even from
    // loopback: the local UI calls /threads/:id/terminal/exec directly, so
    // anything arriving here crossed a host boundary. Enforced on the serving
    // peer, so older consoles cannot bypass it either.
    if (
      requiresFederationSecret(req.method, rest) &&
      !getFederationSettings(db).federation_secret.trim()
    ) {
      return reply.code(403).send({
        code: "FEDERATION_SECRET_REQUIRED",
        message: "远程终端执行需要双方配置相同的联邦共享密钥（设置 → 多机联邦）",
      });
    }
    const qIdx = req.url.indexOf("?");
    const qs = qIdx >= 0 ? req.url.slice(qIdx) : "";
    const targetUrl = `/threads/${encodeURIComponent(rawId)}${rest}${qs}`;
    const upper = req.method.toUpperCase();
    const contentType = req.headers["content-type"];
    const hasBody = upper !== "GET" && upper !== "HEAD" && req.body !== undefined;
    const injectRes = await app.inject({
      method: upper as "GET" | "POST" | "PUT" | "DELETE",
      url: targetUrl,
      headers: {
        "x-session-id": WEB_CONSOLE_ID,
        ...(hasBody && typeof contentType === "string" ? { "content-type": contentType } : {}),
      },
      ...(hasBody
        ? { payload: typeof req.body === "string" ? req.body : JSON.stringify(req.body) }
        : {}),
    });
    const outType = injectRes.headers["content-type"];
    if (typeof outType === "string") {
      reply.type(outType);
    }
    return reply.code(injectRes.statusCode).send(injectRes.rawPayload);
  };

  app.route<{ Params: { id: string } }>({
    method: ["GET", "DELETE"],
    url: "/api/federation/proxy/threads/:id",
    handler: handleFederationThreadProxy,
  });

  app.route<{ Params: { id: string; "*": string } }>({
    method: ["GET", "POST", "PUT", "DELETE"],
    url: "/api/federation/proxy/threads/:id/*",
    bodyLimit: ATTACHMENT_UPLOAD_BODY_LIMIT,
    handler: handleFederationThreadProxy,
  });

  app.get<{ Querystring: { include_offline?: string } }>(
    "/api/federation/threads",
    async (req, reply) => {
      // Seq is read BEFORE the thread list: any event landing in between
      // carries a higher id and safely overlays this snapshot on the
      // receiving side.
      const seq = getLiveEventSeq();
      return reply.send({
        seq,
        threads: localFederationThreads(ctx, manager, {
          includeOffline: req.query.include_offline === "true",
        }),
      });
    },
  );

  app.get<{ Params: { id: string }; Querystring: { cursor?: string; limit?: string } }>(
    "/api/federation/threads/:id/transcript",
    async (req, reply) => {
      const thread = getThread(db, req.params.id);
      if (!thread) return reply.code(404).send({ code: "NOT_FOUND", message: "thread not found" });
      getDiscoveryCoordinator(db)?.markThreadActive(thread.id);
      const cursor = req.query.cursor ? Number(req.query.cursor) : 0;
      const limit = req.query.limit ? Number(req.query.limit) : 400;
      const res = readTranscript(
        { thread_id: thread.id, runtime: thread.runtime, transcript_path: thread.transcript_path ?? null },
        { cursor: Number.isFinite(cursor) && cursor > 0 ? cursor : 0, limit: Number.isFinite(limit) ? limit : 400 },
      );
      getDiscoveryCoordinator(db)?.markThreadActive(thread.id, res.next_cursor);
      return reply.send(res);
    },
  );

  // Peer-side archive browsing & import: same contract as the local
  // /threads/archive endpoints, exposed to admitted federation peers so a
  // remote console can curate sessions that live on this machine.
  app.get<{
    Querystring: {
      q?: string;
      runtime?: string;
      limit?: string;
      dir?: string;
      include_recent?: string;
      catalog?: string;
      days?: string;
    };
  }>("/api/federation/archive", async (req, reply) => {
    const coordinator = getDiscoveryCoordinator(db);
    if (!coordinator) return reply.send({ sessions: [] });
    const limit = req.query.limit ? Number(req.query.limit) : 50;
    const days = req.query.days ? Number(req.query.days) : undefined;
    const includeRecent = req.query.include_recent === "1" || req.query.include_recent === "true";
    const sessions = coordinator.searchArchivedSessions(
      req.query.q ?? "",
      req.query.runtime,
      Number.isFinite(limit) ? limit : 50,
      {
        ...(req.query.dir ? { dir: req.query.dir } : {}),
        ...(includeRecent ? { includeRecent: true } : {}),
        catalog: req.query.catalog === "1",
        ...(typeof days === "number" && Number.isFinite(days) && days > 0 ? { days } : {}),
      },
    );
    return reply.send({ sessions: sessions.slice(0, FEDERATION_ARCHIVE_PEER_LIMIT) });
  });

  app.post<{
    Body: { runtime: RuntimeId; external_session_id: string; ensure_project?: boolean };
  }>("/api/federation/archive/import", async (req, reply) => {
    const coordinator = getDiscoveryCoordinator(db);
    if (!coordinator) {
      return reply.code(503).send({ code: "SERVICE_UNAVAILABLE", message: "discovery unavailable" });
    }
    const validated = validateArchiveImportBody(req.body);
    if (!validated.ok) {
      return reply.code(400).send({ code: "BAD_REQUEST", message: validated.message });
    }
    const thread = coordinator.importArchivedSession({
      runtime: validated.runtime,
      external_session_id: validated.externalSessionId,
      ensure_project: Boolean(req.body?.ensure_project),
    });
    if (!thread) return reply.code(404).send({ code: "NOT_FOUND", message: "archived session not found" });
    const decorated = manager ? manager.decorateThread(thread) : thread;
    publishLiveEvent({
      type: "thread.updated",
      project_id: decorated.project_id,
      thread_id: decorated.id,
      payload: { action: "archive_imported", thread: decorated },
    });
    return reply.code(201).send({ thread: decorated });
  });

  app.get("/api/federation/events", {}, async (_req, reply) => {
    for (const [k, v] of Object.entries(reply.getHeaders())) {
      if (v !== undefined) reply.raw.setHeader(k, v);
    }
    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    reply.raw.flushHeaders?.();
    reply.raw.write(": connected\n\n");

    let closed = false;
    let unsubscribe: (() => void) | undefined;
    let heartbeat: NodeJS.Timeout | undefined;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (heartbeat) clearInterval(heartbeat);
      unsubscribe?.();
    };
    const writeEvent = (ev: { id: number; type: string; thread_id?: string | null }) => {
      if (closed || reply.raw.writableEnded) return;
      // Only local-thread events leave this node; aggregated remote threads
      // would otherwise bounce between peers forever.
      if (!FEDERATION_EVENT_TYPES.has(ev.type)) return;
      if (ev.thread_id && ev.thread_id.startsWith("remote::")) return;
      try {
        reply.raw.write(`id: ${ev.id}\ndata: ${JSON.stringify(ev)}\n\n`);
      } catch {
        cleanup();
      }
    };
    unsubscribe = subscribeLiveEvents(writeEvent);
    heartbeat = setInterval(() => {
      try {
        reply.raw.write(": ping\n\n");
      } catch {
        cleanup();
      }
    }, 15_000);
    heartbeat.unref?.();
    reply.raw.on("close", cleanup);
    await Promise.resolve();
  });

  app.post<{ Params: { id: string }; Body: { prompt?: string; mode?: TakeoverMode } }>(
    "/api/federation/threads/:id/takeover",
    async (req, reply) => {
      const coordinator = getDiscoveryCoordinator(db);
      if (!coordinator) {
        return reply.code(503).send({ code: "SERVICE_UNAVAILABLE", message: "discovery unavailable" });
      }
      const res = await coordinator.takeover(req.params.id, {
        prompt: req.body?.prompt ?? "",
        mode: req.body?.mode,
      });
      if (!res.ok) {
        if (res.status === 409) {
          return reply.code(409).send({
            code: "SESSION_LOCKED",
            message: res.reason,
            lock: res.lock ?? null,
          });
        }
        return reply.code(res.status).send({ code: "BAD_REQUEST", message: res.reason });
      }
      return reply.send(res);
    },
  );

  app.post<{
    Body: {
      from_thread?: string;
      from_name?: string | null;
      from_host?: string | null;
      to_thread: string;
      question: string;
      context?: string | null;
      trace_id?: string | null;
      hop_count?: number;
    };
  }>("/api/federation/mesh/calls", async (req, reply) => {
    const rawTarget = req.body?.to_thread?.trim() ?? "";
    if (!rawTarget || !req.body?.question?.trim()) {
      return reply.code(400).send({ code: "BAD_REQUEST", message: "to_thread and question are required" });
    }
    if (rawTarget.startsWith("remote::")) {
      return reply.code(400).send({ code: "BAD_REQUEST", message: "禁止跨节点递归转发远程呼叫" });
    }
    try {
      const result = await askThread(db, {
        from_thread: req.body.from_thread?.trim() || "federation-peer",
        from_name: req.body.from_name ?? null,
        from_host: req.body.from_host ?? null,
        to_thread: rawTarget,
        question: req.body.question,
        context: req.body.context ?? null,
        trace_id: req.body.trace_id ?? null,
        hop_count: typeof req.body.hop_count === "number" ? req.body.hop_count : undefined,
        threadManager: manager,
      });
      return reply.code(201).send(result);
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode ?? 500;
      logger.warn({ err }, "federation mesh call rejected");
      return reply.code(status).send({ code: "BAD_REQUEST", message: (err as Error).message });
    }
  });

  app.post<{ Params: { id: string } }>("/api/federation/mesh/calls/:id/approve", async (req, reply) => {
    try {
      const result = await approvePendingCall(db, resourceId(req.params.id), {
        threadManager: manager,
      });
      return reply.send(result);
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode ?? 500;
      return reply.code(status).send({ code: "BAD_REQUEST", message: (err as Error).message });
    }
  });

  app.post<{ Params: { id: string }; Body: { reason?: string } }>(
    "/api/federation/mesh/calls/:id/hangup",
    async (req, reply) => {
      try {
        const message = hangupCall(
          db,
          resourceId(req.params.id),
          req.body?.reason?.trim() || "已由远端用户手动挂断",
        );
        return reply.send({ message });
      } catch (err) {
        const status = (err as { statusCode?: number }).statusCode ?? 500;
        return reply.code(status).send({ code: "BAD_REQUEST", message: (err as Error).message });
      }
    },
  );

  // ---- Local-side federation settings & discovery controls ----
  // These mutate machine-local config / drive the local aggregator, so they
  // are restricted to loopback callers (the desktop UI on this machine).

  app.get("/federation/nodes", async (_req, reply) => {
    const aggregator = getFederationAggregator(db);
    return reply.send({
      nodes: aggregator ? aggregator.listDiscoveredNodes() : [],
      settings: toWireFederationSettings(getFederationSettings(db)),
    });
  });

  app.get<{ Params: { nodeId: string } }>("/federation/nodes/:nodeId/workspace", async (req, reply) => {
    if (!isLoopbackAddress(req.socket.remoteAddress ?? "")) {
      return reply.code(403).send({ code: "FORBIDDEN", message: "仅允许本机读取远程节点工作区" });
    }
    const aggregator = getFederationAggregator(db);
    if (!aggregator) {
      return reply.code(404).send({ code: "NOT_FOUND", message: "联邦服务未启用" });
    }
    const workspace = await aggregator.fetchRemoteWorkspace(req.params.nodeId);
    if (!workspace) {
      return reply.code(404).send({ code: "NOT_FOUND", message: "未找到指定的远程节点" });
    }
    return reply.send(workspace);
  });

  // Loopback console proxies onto the peer's archive endpoints: browsing and
  // importing sessions that live on the selected remote computer.
  app.get<{ Params: { nodeId: string } }>("/federation/nodes/:nodeId/archive", async (req, reply) => {
    if (!isLoopbackAddress(req.socket.remoteAddress ?? "")) {
      return reply.code(403).send({ code: "FORBIDDEN", message: "仅允许本机读取远程节点会话归档" });
    }
    const aggregator = getFederationAggregator(db);
    if (!aggregator) {
      return reply.code(404).send({ code: "NOT_FOUND", message: "联邦服务未启用" });
    }
    const qIdx = req.url.indexOf("?");
    const qs = qIdx >= 0 ? req.url.slice(qIdx) : "";
    const res = await aggregator.fetchRemoteArchive(req.params.nodeId, qs);
    if (!res.ok) {
      return reply.code(res.status).send({ code: "REMOTE_ARCHIVE_FAILED", message: res.message });
    }
    return reply.send({ sessions: res.sessions });
  });

  app.post<{
    Params: { nodeId: string };
    Body: { runtime: RuntimeId; external_session_id: string; ensure_project?: boolean };
  }>("/federation/nodes/:nodeId/archive/import", async (req, reply) => {
    if (!isLoopbackAddress(req.socket.remoteAddress ?? "")) {
      return reply.code(403).send({ code: "FORBIDDEN", message: "仅允许本机导入远程节点会话" });
    }
    const aggregator = getFederationAggregator(db);
    if (!aggregator) {
      return reply.code(404).send({ code: "NOT_FOUND", message: "联邦服务未启用" });
    }
    const validated = validateArchiveImportBody(req.body);
    if (!validated.ok) {
      return reply.code(400).send({ code: "BAD_REQUEST", message: validated.message });
    }
    const res = await aggregator.importRemoteArchivedSession(req.params.nodeId, {
      runtime: validated.runtime,
      external_session_id: validated.externalSessionId,
      ensure_project: Boolean(req.body?.ensure_project),
    });
    if (!res.ok) {
      return reply.code(res.status).send({ code: "REMOTE_ARCHIVE_IMPORT_FAILED", message: res.message });
    }
    return reply.code(201).send({ thread: res.thread });
  });

  app.put<{
    Body: { manual_peers?: string[]; federation_secret?: string; auto_discovery?: boolean };
  }>("/federation/settings", async (req, reply) => {
    if (!isLoopbackAddress(req.socket.remoteAddress ?? "")) {
      return reply.code(403).send({ code: "FORBIDDEN", message: "联邦设置仅允许本机修改" });
    }
    if (
      req.body?.manual_peers !== undefined &&
      !req.body.manual_peers.every((p) => typeof p === "string" && isValidPeerUrl(p))
    ) {
      return reply.code(400).send({
        code: "BAD_REQUEST",
        message: "manual_peers 仅允许合法的 http:// 或 https:// 地址",
      });
    }
    // Header values are ASCII-only; a non-ASCII secret would fail every probe
    // with a cryptic transport error, so reject it up front.
    if (
      req.body?.federation_secret !== undefined &&
      !/^[\x21-\x7e]{0,128}$/.test(req.body.federation_secret)
    ) {
      return reply.code(400).send({
        code: "BAD_REQUEST",
        message: "联邦密钥仅支持 0-128 位可打印 ASCII 字符",
      });
    }
    const settings = saveFederationSettings(db, {
      ...(req.body?.manual_peers !== undefined ? { manual_peers: req.body.manual_peers } : {}),
      // undefined keeps the stored secret; "" clears it.
      ...(req.body?.federation_secret !== undefined
        ? { federation_secret: req.body.federation_secret }
        : {}),
      ...(req.body?.auto_discovery !== undefined ? { auto_discovery: req.body.auto_discovery } : {}),
    });
    // Peer list changes take effect immediately: re-probe and drop removed
    // manual peers instead of waiting for the next polling round.
    getFederationAggregator(db)?.refreshDiscovery();
    return reply.send({ settings: toWireFederationSettings(settings) });
  });

  app.post("/federation/refresh", async (req, reply) => {
    if (!isLoopbackAddress(req.socket.remoteAddress ?? "")) {
      return reply.code(403).send({ code: "FORBIDDEN", message: "仅允许本机触发联邦扫描" });
    }
    getFederationAggregator(db)?.refreshDiscovery();
    return reply.send({ ok: true });
  });

  app.post<{ Body: { base_url?: string } }>("/federation/nodes/test", async (req, reply) => {
    if (!isLoopbackAddress(req.socket.remoteAddress ?? "")) {
      return reply.code(403).send({ code: "FORBIDDEN", message: "仅允许本机测试联邦连通性" });
    }
    const baseUrl = req.body?.base_url?.trim().replace(/\/+$/, "");
    // SSRF guard: probe targets are restricted to loopback / LAN / Tailnet
    // addresses so a crafted body can never make us fetch public URLs.
    if (!baseUrl || !assertPrivatePeerUrl(baseUrl)) {
      return reply.code(400).send({
        code: "BAD_REQUEST",
        message: "base_url 仅允许本机 / 内网 / Tailscale 网段的 http(s) 地址",
      });
    }
    // Measure an authenticated round-trip against the peer's info endpoint; a
    // 403 here means the shared secret mismatched, anything else is transport.
    const startedAt = performance.now();
    try {
      const secret = getFederationSettings(db).federation_secret;
      const res = await fetch(`${baseUrl}/api/federation/info`, {
        signal: AbortSignal.timeout(3000),
        redirect: "error",
        headers: {
          Accept: "application/json",
          ...(secret ? { "X-Conflux-Federation-Secret": secret } : {}),
        },
      });
      const rttMs = Math.round(performance.now() - startedAt);
      if (!res.ok) {
        const secretMismatch = res.status === 403;
        return reply.send({
          ok: false,
          secret_valid: !secretMismatch,
          rtt_ms: rttMs,
          status: res.status,
          error: secretMismatch
            ? "节点可达，但联邦密钥校验失败（403）"
            : `节点返回 HTTP ${res.status}`,
        });
      }
      const info = (await res.json()) as {
        node_id?: string;
        hostname?: string;
        version?: string;
        active_threads?: number;
      };
      return reply.send({
        ok: true,
        secret_valid: true,
        rtt_ms: rttMs,
        status: res.status,
        node_id: typeof info.node_id === "string" ? info.node_id : null,
        hostname: typeof info.hostname === "string" ? info.hostname : null,
        version: typeof info.version === "string" ? info.version : null,
        active_threads: typeof info.active_threads === "number" ? info.active_threads : null,
      });
    } catch (err) {
      return reply.send({
        ok: false,
        secret_valid: null,
        rtt_ms: Math.round(performance.now() - startedAt),
        status: null,
        error: `连接失败：${err instanceof Error ? err.message : String(err)}`,
      });
    }
  });
}
