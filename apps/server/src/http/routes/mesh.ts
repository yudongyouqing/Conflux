import type { FastifyInstance } from "fastify";
import type { IncomingCallMode, RuntimeId } from "@conflux/shared";
import { detectLocalNetworkInfo } from "../../core/hooks.js";
import { parseMicaPaneId } from "../../core/mica/pane-id.js";
import { ensureMcpThread } from "../../mcp/server.js";
import {
  approvePendingCall,
  askThread,
  checkInbox,
  hangupCallAsync,
  listMessages,
  replyMessage,
} from "../../core/messages.js";
import {
  getThread,
  isValidIncomingCallMode,
  isValidRuntime,
  updateThread,
} from "../../core/threads/store.js";
import { getThreadManager } from "../../core/threads/executor.js";
import { publishLiveEvent } from "../../core/event-bus.js";
import { getSharedTailscaleDetector, type TailscaleDetector } from "../../core/tailscale/detector.js";
import {
  disableTailscaleServe,
  enableTailscaleServe,
  getSharedTailscaleServeCapability,
  getTailscaleServeStatus,
} from "../../core/tailscale/serve.js";
import {
  daemonLockPath,
  getDaemonAutostartStatus,
  installDaemonAutostart,
  readRuntimeInfo,
  runtimeInfoPath,
  uninstallDaemonAutostart,
} from "../../core/daemon.js";
import { APP_VERSION } from "../../version.js";
import { decorateTailnetPeer } from "../../core/federation/peer-prober.js";
import { getFederationAggregator } from "../../core/federation/registry.js";
import { rejectNonLoopback } from "../loopback-guard.js";
import { resourceId, WEB_CONSOLE_ID, type ServerContext } from "../context.js";
import {
  consoleMutationAdmission,
  explicitSessionId,
  isConsoleImpersonation,
} from "../console-guard.js";

export function registerMeshRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
  opts: {
    tailscaleDetector?: TailscaleDetector;
    host?: string;
    startedAtIso?: string;
    onGracefulShutdown?: () => void;
  } = {},
): void {
  const { db, sendHttpError, write } = ctx;
  const tailscaleDetector = opts.tailscaleDetector ?? getSharedTailscaleDetector();
  const startedAtIso = opts.startedAtIso ?? new Date().toISOString();
  const bindHost = opts.host ?? "127.0.0.1";

  const NETWORK_INFO_TTL_MS = 10_000;
  let cachedLocalNet: { value: ReturnType<typeof detectLocalNetworkInfo>; expiresAt: number } | null = null;

  app.get("/system/daemon/status", async (_req, reply) => {
    const published = readRuntimeInfo(ctx.dataDir);
    const livePort = ctx.port;
    const runtime = published ?? {
      pid: process.pid,
      version: APP_VERSION,
      host: bindHost,
      port: livePort,
      base_url: `http://127.0.0.1:${livePort}`,
      mcp_http_url: `http://127.0.0.1:${livePort}/mcp`,
      data_dir: ctx.dataDir,
      started_at: startedAtIso,
    };
    const startedMs = Date.parse(runtime.started_at);
    return reply.send({
      running: true,
      stale_cleaned: false,
      runtime_path: runtimeInfoPath(ctx.dataDir),
      lock_path: daemonLockPath(ctx.dataDir),
      runtime,
      uptime_ms: Number.isFinite(startedMs) ? Math.max(0, Date.now() - startedMs) : 0,
      autostart: getDaemonAutostartStatus(),
    });
  });

  app.post<{ Body: { enabled?: boolean } }>("/system/daemon/autostart", async (req, reply) => {
    const denied = rejectNonLoopback(req, reply, "后台自启设置仅允许本机操作");
    if (denied) return denied;
    if (typeof req.body?.enabled !== "boolean") {
      return sendHttpError(reply, 400, "enabled (boolean) is required");
    }
    const autostart = req.body.enabled
      ? installDaemonAutostart({
          dataDir: ctx.dataDir,
          host: bindHost,
          port: ctx.port,
        })
      : uninstallDaemonAutostart();
    return reply.send({ ok: true, autostart });
  });

  app.post<{ Body: { pid?: number } }>("/system/daemon/shutdown", async (req, reply) => {
    const denied = rejectNonLoopback(req, reply, "停止后台服务仅允许本机操作");
    if (denied) return denied;
    const requestedPid = req.body?.pid;
    if (requestedPid !== undefined && requestedPid !== process.pid) {
      return sendHttpError(reply, 409, `PID 不匹配（请求 ${requestedPid}，当前 ${process.pid}）`);
    }
    reply.send({ ok: true, stopping: true, pid: process.pid });
    if (opts.onGracefulShutdown) {
      setTimeout(() => {
        opts.onGracefulShutdown?.();
      }, 20);
    }
    return reply;
  });

  app.get<{ Querystring: { refresh?: string } }>("/system/network", async (req, reply) => {
    const port = ctx.port;
    const refresh = req.query.refresh === "1" || req.query.refresh === "true";
    const now = Date.now();
    if (refresh || !cachedLocalNet || now >= cachedLocalNet.expiresAt) {
      cachedLocalNet = { value: detectLocalNetworkInfo(port), expiresAt: now + NETWORK_INFO_TTL_MS };
    }
    const base = cachedLocalNet.value;
    const snapshot = await tailscaleDetector.status(refresh);
    const serveState = snapshot.running
      ? await getTailscaleServeStatus(port, { force: refresh })
      : null;
    const serveCapability = snapshot.running
      ? await getSharedTailscaleServeCapability().capability(refresh)
      : null;
    // Peers the federation prober actually reached get an honest
    // conflux_detected / conflux_url annotation; the rest stay "not detected".
    const confluxUrlByHost =
      getFederationAggregator(db)?.tailnetConfluxUrls() ?? new Map<string, string>();
    return reply.send({
      ...base,
      tailscale: {
        ...snapshot,
        https_url: serveState?.enabled ? (serveState.https_url ?? snapshot.https_url) : null,
        can_manage_serve: serveCapability?.can_manage_serve ?? null,
        serve_port_mismatch: serveState?.mismatch ?? null,
        peers: snapshot.peers.map((peer) => decorateTailnetPeer(peer, confluxUrlByHost)),
      },
    });
  });

  app.post<{ Body: { enabled?: boolean } }>("/system/tailscale/serve", async (req, reply) => {
    const denied = rejectNonLoopback(req, reply, "tailscale serve 开关仅允许本机操作");
    if (denied) return denied;
    if (typeof req.body?.enabled !== "boolean") {
      return sendHttpError(reply, 400, "enabled (boolean) is required");
    }
    const result = req.body.enabled
      ? await enableTailscaleServe(ctx.port)
      : await disableTailscaleServe(ctx.port);
    return reply.send(result);
  });

  app.get<{ Querystring: { status?: "active" | "history" | "all"; limit?: string } }>(
    "/mesh/calls",
    async (req, reply) => {
      const limit = req.query.limit ? Number(req.query.limit) : 100;
      const mode = req.query.status ?? "all";
      const statuses =
        mode === "active"
          ? ["pending", "awaiting_approval", "seen"]
          : mode === "history"
            ? ["replied", "read", "cancelled"]
            : undefined;
      const calls = listMessages(db, { statuses, limit });
      return reply.send({ calls });
    },
  );

  app.post<{
    Body: {
      from_thread?: string;
      to_thread: string;
      question: string;
      context?: string | null;
    };
  }>("/mesh/calls", async (req, reply) => {
    const headerSession = explicitSessionId(req);
    if (isConsoleImpersonation(headerSession, req.body?.from_thread)) {
      return sendHttpError(reply, 403, "agent 会话不能伪装为 web-console 发起呼叫");
    }
    const from = req.body?.from_thread?.trim() || ctx.requireSession(req);
    if (from === WEB_CONSOLE_ID) {
      const denied = consoleMutationAdmission(db, req);
      if (denied) return sendHttpError(reply, 403, denied);
    }
    const toThread = req.body?.to_thread ?? "";
    const result = await askThread(db, {
      from_thread: from,
      to_thread: toThread,
      question: req.body?.question ?? "",
      context: req.body?.context ?? null,
      threadManager: ctx.threadManager,
    });
    return reply.code(201).send(result);
  });

  app.post<{ Params: { id: string } }>("/mesh/calls/:id/approve", async (req, reply) => {
    const denied = consoleMutationAdmission(db, req);
    if (denied) return sendHttpError(reply, 403, denied);
    const result = await approvePendingCall(db, resourceId(req.params.id), {
      threadManager: ctx.threadManager,
    });
    return reply.send(result);
  });

  app.post<{ Params: { id: string }; Body: { reason?: string } }>(
    "/mesh/calls/:id/hangup",
    async (req, reply) => {
      const denied = consoleMutationAdmission(db, req);
      if (denied) return sendHttpError(reply, 403, denied);
      const message = await hangupCallAsync(
        db,
        resourceId(req.params.id),
        req.body?.reason?.trim() || "已由用户手动挂断",
      );
      return reply.send({ message });
    },
  );

  app.post<{ Params: { id: string }; Body: { reply: string; from_thread?: string } }>(
    "/mesh/calls/:id/reply",
    async (req, reply) => {
      if (!req.body?.reply?.trim()) return sendHttpError(reply, 400, "reply is required");
      if (isConsoleImpersonation(explicitSessionId(req), req.body?.from_thread)) {
        return sendHttpError(reply, 403, "agent 会话不能伪装为 web-console 回复呼叫");
      }
      const replier = req.body.from_thread?.trim() || ctx.requireSession(req);
      if (replier === WEB_CONSOLE_ID) {
        const denied = consoleMutationAdmission(db, req);
        if (denied) return sendHttpError(reply, 403, denied);
      }
      const message = await write(() =>
        replyMessage(db, resourceId(req.params.id), replier, req.body.reply.trim()),
      );
      return reply.send({ message });
    },
  );

  app.post<{
    Body: {
      session_id: string;
      cwd: string;
      host?: string;
      runtime?: RuntimeId;
      name?: string;
      incoming_call_mode?: IncomingCallMode;
      mica_pane_id?: number | null;
    };
  }>("/mesh/peers/heartbeat", async (req, reply) => {
    const sessionId = req.body?.session_id?.trim();
    const cwd = req.body?.cwd?.trim();
    if (!sessionId || !cwd) {
      return sendHttpError(reply, 400, "session_id and cwd are required");
    }
    const runtime = isValidRuntime(req.body.runtime) ? req.body.runtime : "claude";
    const peerId = await write(() =>
      ensureMcpThread(db, {
        id: sessionId,
        external_session_id: sessionId,
        project_dir: cwd,
        host: req.body.host,
        runtime,
        name: req.body.name,
        incoming_call_mode: req.body.incoming_call_mode,
        mica_pane_id: parseMicaPaneId(
          typeof req.body.mica_pane_id === "number" ? req.body.mica_pane_id : null,
        ),
      }),
    );
    const inbox = await write(() => checkInbox(db, peerId));
    return reply.send({ peer: getThread(db, peerId), inbox });
  });

  app.post<{ Body: { session_id: string } }>("/mesh/peers/offline", async (req, reply) => {
    const sessionId = req.body?.session_id?.trim();
    if (!sessionId) return sendHttpError(reply, 400, "session_id is required");
    const updated = await write(() => updateThread(db, sessionId, { state: "stopped" }));
    if (updated) {
      publishLiveEvent({
        type: "thread.updated",
        project_id: updated.project_id,
        thread_id: updated.id,
        payload: { action: "offline", thread: updated },
      });
    }
    return reply.send({ ok: true, peer: updated });
  });

  app.post<{ Params: { id: string }; Body: { incoming_call_mode: IncomingCallMode } }>(
    "/threads/:id/call-mode",
    async (req, reply) => {
      const denied = consoleMutationAdmission(db, req);
      if (denied) return sendHttpError(reply, 403, denied);
      const mode = req.body?.incoming_call_mode;
      if (!isValidIncomingCallMode(mode)) {
        return sendHttpError(reply, 400, "incoming_call_mode must be auto | ask | dnd");
      }
      const existing = getThread(db, req.params.id);
      if (!existing) return sendHttpError(reply, 404, "thread not found");
      const updated = await write(() =>
        updateThread(db, req.params.id, { incoming_call_mode: mode }),
      );
      if (!updated) return sendHttpError(reply, 404, "thread not found");
      const manager = ctx.threadManager ?? getThreadManager();
      const decorated = manager ? manager.decorateThread(updated) : updated;
      publishLiveEvent({
        type: "thread.updated",
        project_id: decorated.project_id,
        thread_id: decorated.id,
        payload: { action: "call_mode_updated", thread: decorated },
      });
      return reply.send({ thread: decorated });
    },
  );
}
