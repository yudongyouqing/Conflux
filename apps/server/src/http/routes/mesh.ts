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
import { isLoopbackAddress } from "../../core/federation/types.js";
import { getSharedTailscaleDetector } from "../../core/tailscale/detector.js";
import {
  disableTailscaleServe,
  enableTailscaleServe,
  getTailscaleServeStatus,
} from "../../core/tailscale/serve.js";
import { resourceId, WEB_CONSOLE_ID, type ServerContext } from "../context.js";
import {
  consoleMutationAdmission,
  explicitSessionId,
  isConsoleImpersonation,
} from "../console-guard.js";

export function registerMeshRoutes(app: FastifyInstance, ctx: ServerContext): void {
  const { db, sendHttpError, write, port } = ctx;

  const NETWORK_INFO_TTL_MS = 10_000;
  let cachedLocalNet: { value: ReturnType<typeof detectLocalNetworkInfo>; expiresAt: number } | null = null;

  app.get<{ Querystring: { refresh?: string } }>("/system/network", async (req, reply) => {
    const refresh = req.query.refresh === "1" || req.query.refresh === "true";
    const now = Date.now();
    if (refresh || !cachedLocalNet || now >= cachedLocalNet.expiresAt) {
      cachedLocalNet = { value: detectLocalNetworkInfo(port), expiresAt: now + NETWORK_INFO_TTL_MS };
    }
    const base = cachedLocalNet.value;
    // LAN-scan fallback stays intact; the real Tailscale snapshot rides along.
    const snapshot = await getSharedTailscaleDetector().status(refresh);
    const serveState = snapshot.running
      ? await getTailscaleServeStatus(port, { force: refresh })
      : null;
    return reply.send({
      ...base,
      tailscale: {
        ...snapshot,
        https_url: serveState?.enabled ? (serveState.https_url ?? snapshot.https_url) : null,
      },
    });
  });

  app.post<{ Body: { enabled?: boolean } }>("/system/tailscale/serve", async (req, reply) => {
    // Mutating the machine's Tailscale serve config is a local-console-only
    // action; remote LAN/Tailnet callers get refused.
    if (!isLoopbackAddress(req.socket.remoteAddress ?? "")) {
      return sendHttpError(reply, 403, "tailscale serve 开关仅允许本机操作");
    }
    if (typeof req.body?.enabled !== "boolean") {
      return sendHttpError(reply, 400, "enabled (boolean) is required");
    }
    // Explicit user action only: we never mutate Tailscale config on startup.
    const result = req.body.enabled
      ? await enableTailscaleServe(port)
      : await disableTailscaleServe(port);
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
    // An explicitly identified agent session may not claim the web-console
    // identity — that would bypass DND, approval, hop and cooldown guardrails.
    const headerSession = explicitSessionId(req);
    if (isConsoleImpersonation(headerSession, req.body?.from_thread)) {
      return sendHttpError(reply, 403, "agent 会话不能伪装为 web-console 发起呼叫");
    }
    const from = req.body?.from_thread?.trim() || ctx.requireSession(req);
    // Calls placed AS the console are a human action: machine-local only, or a
    // remote caller holding the federation shared secret.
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
      // Replying AS the console (explicitly or by missing-header default)
      // settles any pending call on the human's behalf: machine-local only, or
      // a remote caller holding the federation shared secret.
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

  /**
   * 1:1 external CLI hook heartbeat + inbox poll in a single round-trip.
   * Called by `conflux hook check` from Stop / UserPromptSubmit / SessionStart.
   */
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
        // The hub process can run in a different pane than the Hook caller.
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
      // Changing a thread's incoming-call policy is a human console decision:
      // loopback only, or a remote caller holding the federation shared secret.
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
