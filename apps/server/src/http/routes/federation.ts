import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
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
import {
  classifyPeerHttpStatus,
  classifyPeerProbeError,
  peerProbeTimeoutMs,
  rankPeerProbeErrorKind,
  tailnetProbeCandidates,
  type PeerProbeErrorKind,
} from "../../core/federation/peer-prober.js";
import { buildFederationProbeError } from "../../core/errors/index.js";
import { logger } from "../../log.js";
import { resourceId, WEB_CONSOLE_ID, type ServerContext } from "../context.js";
import { rejectNonLoopback } from "../loopback-guard.js";
import { federationAdmission } from "../admission.js";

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

// Local threads only — remote aggregates are never re-broadcast (no loops).
function localFederationThreads(
  ctx: ServerContext,
  manager: ThreadManager | null,
  opts: { includeOffline?: boolean } = {},
): AgentThread[] {
  return listThreads(ctx.db)
    .filter((t) => !t.id.startsWith("remote::"))
    .map((t) => (manager ? manager.decorateThread(t) : t))
    .filter(
      (t) =>
        opts.includeOffline ||
        t.kind === "managed" ||
        computeThreadLive(t, { manager }) ||
        Boolean(t.imported_at),
    );
}

const FEDERATION_ARCHIVE_PEER_LIMIT = 500;

// Strict import-body validation shared by both federation archive-import routes.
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

  const stopPresenceSweep = startPresenceSweep(db, manager);
  app.addHook("onClose", async () => stopPresenceSweep());

  app.get("/api/federation/info", async (_req, reply) => {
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
    if (!coordinator) return reply.send({ sessions: [], has_more: false });
    const limit = req.query.limit ? Number(req.query.limit) : 50;
    const days = req.query.days ? Number(req.query.days) : undefined;
    const includeRecent = req.query.include_recent === "1" || req.query.include_recent === "true";
    const result = await coordinator.searchArchivedSessionsPage(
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
    const sessions = result.sessions.slice(0, FEDERATION_ARCHIVE_PEER_LIMIT);
    return reply.send({
      sessions,
      has_more: result.has_more || result.sessions.length > sessions.length,
    });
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
    const thread = await coordinator.importArchivedSession({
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

  app.get("/federation/nodes", async (req, reply) => {
    const denied = rejectNonLoopback(req, reply, "仅允许本机查看联邦节点");
    if (denied) return denied;
    const aggregator = getFederationAggregator(db);
    return reply.send({
      nodes: aggregator ? aggregator.listDiscoveredNodes() : [],
      settings: toWireFederationSettings(getFederationSettings(db)),
    });
  });

  app.get<{ Params: { nodeId: string } }>("/federation/nodes/:nodeId/workspace", async (req, reply) => {
    const denied = rejectNonLoopback(req, reply, "仅允许本机读取远程节点工作区");
    if (denied) return denied;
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
    return reply.send({ sessions: res.sessions, has_more: res.has_more });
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
    const denied = rejectNonLoopback(req, reply, "联邦设置仅允许本机修改");
    if (denied) return denied;
    if (
      req.body?.manual_peers !== undefined &&
      !req.body.manual_peers.every((p) => typeof p === "string" && isValidPeerUrl(p))
    ) {
      return reply.code(400).send({
        code: "BAD_REQUEST",
        message: "manual_peers 仅允许合法的 http:// 或 https:// 地址",
      });
    }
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
      ...(req.body?.federation_secret !== undefined
        ? { federation_secret: req.body.federation_secret }
        : {}),
      ...(req.body?.auto_discovery !== undefined ? { auto_discovery: req.body.auto_discovery } : {}),
    });
    getFederationAggregator(db)?.refreshDiscovery();
    return reply.send({ settings: toWireFederationSettings(settings) });
  });

  app.post("/federation/refresh", async (req, reply) => {
    const denied = rejectNonLoopback(req, reply, "仅允许本机触发联邦扫描");
    if (denied) return denied;
    getFederationAggregator(db)?.refreshDiscovery();
    return reply.send({ ok: true });
  });

  app.post<{
    Body: {
      base_url?: string;
      tailscale_ip?: string;
      dns_name?: string;
      hostname?: string;
      port?: number;
    };
  }>("/federation/nodes/test", async (req, reply) => {
    const denied = rejectNonLoopback(req, reply, "仅允许本机测试联邦连通性");
    if (denied) return denied;
    const baseUrl = req.body?.base_url?.trim().replace(/\/+$/, "") ?? "";
    const tailscaleIp = req.body?.tailscale_ip?.trim() ?? "";
    const dnsName = req.body?.dns_name?.trim().replace(/\.+$/, "") ?? "";
    const hostname = req.body?.hostname?.trim() || null;
    const rawPort = req.body?.port;
    const port =
      typeof rawPort === "number" && Number.isFinite(rawPort) && rawPort > 0 && rawPort < 65536
        ? Math.floor(rawPort)
        : ctx.port;
    // A Tailscale peer gets probed on both shapes: direct tailnet IP:port and
    // the peer's Tailscale Serve HTTPS URL (443) when a MagicDNS name exists.
    const candidates = tailnetProbeCandidates({
      ...(baseUrl ? { baseUrl } : {}),
      ...(tailscaleIp ? { tailscaleIp } : {}),
      ...(dnsName ? { dnsName } : {}),
      port,
    });
    if (!candidates.length || !candidates.every((url) => assertPrivatePeerUrl(url))) {
      return reply.code(400).send({
        code: "BAD_REQUEST",
        message: "目标仅允许本机 / 内网 / Tailscale 网段的 http(s) 地址",
      });
    }
    const secret = getFederationSettings(db).federation_secret;
    interface ProbeAttempt {
      baseUrl: string;
      rttMs: number;
      status: number | null;
      kind: PeerProbeErrorKind | null;
      message: string;
      info: {
        node_id?: string;
        hostname?: string;
        version?: string;
        active_threads?: number;
      } | null;
    }
    const probeOne = async (candidateUrl: string): Promise<ProbeAttempt> => {
      const startedAt = performance.now();
      try {
        const res = await fetch(`${candidateUrl}/api/federation/info`, {
          signal: AbortSignal.timeout(peerProbeTimeoutMs()),
          redirect: "error",
          headers: {
            Accept: "application/json",
            ...(secret ? { "X-Conflux-Federation-Secret": secret } : {}),
          },
        });
        const rttMs = Math.round(performance.now() - startedAt);
        if (!res.ok) {
          const kind: PeerProbeErrorKind = classifyPeerHttpStatus(res.status);
          return {
            baseUrl: candidateUrl,
            rttMs,
            status: res.status,
            kind,
            message:
              res.status === 403
                ? "节点可达，但联邦密钥校验失败（403）"
                : res.status === 401
                  ? "节点可达，但拒绝访问（401），请确认双方已配置相同的联邦密钥"
                  : kind === "bad_gateway"
                    ? `Tailscale 代理返回 HTTP ${res.status}（对方本地 Conflux 未运行或代理端口不匹配）`
                    : `节点返回 HTTP ${res.status}`,
            info: null,
          };
        }
        return {
          baseUrl: candidateUrl,
          rttMs,
          status: res.status,
          kind: null,
          message: "",
          info: (await res.json()) as ProbeAttempt["info"],
        };
      } catch (err) {
        return {
          baseUrl: candidateUrl,
          rttMs: Math.round(performance.now() - startedAt),
          status: null,
          kind: classifyPeerProbeError(err),
          message: `连接失败：${err instanceof Error ? err.message : String(err)}`,
          info: null,
        };
      }
    };
    const startedAt = performance.now();
    const attempts = await Promise.all(candidates.map((url) => probeOne(url)));
    const winner = attempts.find((attempt) => attempt.info !== null);
    if (winner) {
      return reply.send({
        ok: true,
        secret_valid: true,
        rtt_ms: winner.rttMs,
        status: winner.status,
        base_url: winner.baseUrl,
        node_id: typeof winner.info?.node_id === "string" ? winner.info.node_id : null,
        hostname: typeof winner.info?.hostname === "string" ? winner.info.hostname : null,
        version: typeof winner.info?.version === "string" ? winner.info.version : null,
        active_threads:
          typeof winner.info?.active_threads === "number" ? winner.info.active_threads : null,
      });
    }
    // All candidates failed: surface the most actionable verdict (an HTTP
    // answer outranks a bare timeout / refusal) instead of the last error.
    const best = attempts.reduce((a, b) =>
      rankPeerProbeErrorKind(b.kind ?? "network") < rankPeerProbeErrorKind(a.kind ?? "network")
        ? b
        : a,
    );
    const attemptDetails = attempts.map((attempt) => ({
      url: attempt.baseUrl,
      status: attempt.status,
      kind: attempt.kind,
      rtt_ms: attempt.rttMs,
      error: attempt.message,
    }));
    const appError = buildFederationProbeError({
      hostname,
      port,
      best,
      attempts: attemptDetails,
    });
    return reply.send({
      ok: false,
      secret_valid: best.status !== null ? best.kind !== "auth" : null,
      rtt_ms: Math.round(performance.now() - startedAt),
      status: best.status,
      error: best.message,
      error_kind: best.kind ?? "network",
      attempts: attemptDetails,
      app_error: appError,
    });
  });
}
