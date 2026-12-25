import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AgentThread, RuntimeId } from "@conflux/shared";
import {
  createMcpServer,
  disposeMcpToolBridge,
  ensureMcpThread,
  isLocalHostName,
} from "../../mcp/server.js";
import { parseMicaPaneId } from "../../core/mica/pane-id.js";
import { getFederationSettings } from "../../core/federation/types.js";
import {
  getThread,
  isValidRuntime,
  stopThreadIfPresenceOwner,
} from "../../core/threads/store.js";
import { getThreadManager } from "../../core/threads/executor.js";
import { publishLiveEvent } from "../../core/event-bus.js";
import { logger } from "../../log.js";
import { callerIp, isLoopbackCaller, mcpHttpAdmission } from "../admission.js";
import type { ServerContext } from "../context.js";
import { nowIso, type DB } from "../../core/db.js";

interface ActiveMcpHttpSession {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
  peerId: string;
  /** Registration generation token; only this connection's close may stop it. */
  presenceOwner: string;
  /** Source address the session was established from (takeover guard). */
  remoteIp: string;
}

function headerStr(req: FastifyRequest, key: string): string | undefined {
  const val = req.headers[key.toLowerCase()];
  if (typeof val !== "string" || !val.trim()) return undefined;
  const trimmed = val.trim();
  try {
    return trimmed.includes("%") ? decodeURIComponent(trimmed) : trimmed;
  } catch {
    return trimmed;
  }
}

/**
 * Undo the eager registration side effects of an initialize attempt that never
 * established a transport session (missing Accept header, rejected batch, …):
 * a row minted by this very request is deleted outright, while a pre-existing
 * row gets every column the registration may have patched restored, so the
 * previous owner's close semantics and identity keep holding (F8-06).
 *
 * Both writes stay conditional on this attempt's registration generation —
 * the same discipline as `stopThreadIfPresenceOwner` — and while another live
 * transport session still runs on the thread the row survives with its
 * generation handed back to that session, so a racing concurrent registration
 * is never clobbered by our rollback.
 */
function rollbackFailedRegistration(
  db: DB,
  before: AgentThread | null,
  peerId: string,
  presenceOwner: string,
  findActiveSession: (peerId: string) => ActiveMcpHttpSession | undefined,
): void {
  try {
    if (!db.open) return;
    const active = findActiveSession(peerId);
    if (active) {
      // Another live transport still runs on this thread, so the row must
      // survive — but the generation this failed attempt stole belongs to
      // nobody: hand it back so the active session's close can still stop it.
      db.prepare(
        `UPDATE agent_threads SET presence_owner = ?, updated_at = ?
         WHERE id = ? AND presence_owner = ?`,
      ).run(active.presenceOwner, nowIso(), peerId, presenceOwner);
      return;
    }
    if (before) {
      // Restore every column the eager registration may have patched (see
      // ensureMcpThread's registerExisting): a failed initialize must leave
      // no residue — not the generation, not the identity metadata.
      const restored = db
        .prepare(
          `UPDATE agent_threads
           SET presence_owner = ?, state = ?, name = ?, host = ?, workdir = ?,
               external_session_id = ?, mica_pane_id = ?, incoming_call_mode = ?,
               project_id = ?, updated_at = ?
           WHERE id = ? AND presence_owner = ?`,
        )
        .run(
          before.presence_owner,
          before.state,
          before.name,
          before.host,
          before.workdir,
          before.external_session_id,
          before.mica_pane_id,
          before.incoming_call_mode,
          before.project_id,
          nowIso(),
          peerId,
          presenceOwner,
        );
      // Only the stopped -> idle revival is user-visible; a lone presence
      // generation restore needs no event (liveness never changed).
      if (restored.changes > 0 && before.state === "stopped") {
        const thread = getThread(db, peerId);
        if (thread) {
          publishLiveEvent({
            type: "thread.updated",
            project_id: thread.project_id,
            thread_id: thread.id,
            payload: { action: "offline", thread },
          });
        }
      }
      return;
    }
    const deleted = db
      .prepare(`DELETE FROM agent_threads WHERE id = ? AND presence_owner = ?`)
      .run(peerId, presenceOwner);
    if (deleted.changes > 0) {
      publishLiveEvent({
        type: "thread.updated",
        thread_id: peerId,
        payload: { action: "deleted", thread_id: peerId },
      });
    }
  } catch (err) {
    // The db.open guard covers shutdown; anything left (lock contention, I/O)
    // must at least leave a trace — a silent no-op here is the leak itself.
    logger.warn({ err, peerId }, "mcp failed-initialize rollback error");
  }
}

/**
 * Remote Streamable HTTP MCP endpoint (`/mcp`) with zero-token access by
 * default for loopback and trusted LAN / Tailscale setups. Each MCP client
 * session maps 1:1 to a live peer in `agent_threads` and leaves the live graph
 * when the session closes.
 *
 * Boundary rules (audit F8-01 / F8-06):
 * - loopback callers keep zero-token ergonomics; non-loopback callers pass the
 *   shared federation network + secret admission before anything else;
 * - only a valid `initialize` request may mint a server, a ToolRegistry
 *   subscription and an `agent_threads` row — probes and malformed POSTs are
 *   rejected before any allocation, and a failed initialize is rolled back;
 * - non-loopback connections may never bind `managed` or local-origin threads.
 */
export function registerMcpHttpRoutes(app: FastifyInstance, ctx: ServerContext): void {
  const { db } = ctx;
  const sessions = new Map<string, ActiveMcpHttpSession>();

  const closeSession = (sessionId: string) => {
    const entry = sessions.get(sessionId);
    if (!entry) return;
    sessions.delete(sessionId);
    disposeMcpToolBridge(entry.server);
    try {
      if (db.open) {
        // Conditional stop keyed on the registration generation: a reconnect
        // that minted a newer token makes this late close an atomic no-op.
        if (!stopThreadIfPresenceOwner(db, entry.peerId, entry.presenceOwner)) return;
        const stopped = getThread(db, entry.peerId);
        if (stopped) {
          publishLiveEvent({
            type: "thread.updated",
            project_id: stopped.project_id,
            thread_id: stopped.id,
            payload: { action: "offline", thread: stopped },
          });
        }
      }
    } catch {
      // ignore shutdown race
    }
  };

  app.addHook("onClose", async () => {
    for (const [sid, entry] of sessions.entries()) {
      sessions.delete(sid);
      try {
        await entry.transport.close();
      } catch {
        // ignore
      }
    }
  });

  const handleMcp = async (req: FastifyRequest, reply: FastifyReply) => {
    // F8-01: admission guards every /mcp request — even a replayed valid
    // session id must not be answerable from an untrusted source address.
    const rejected = mcpHttpAdmission(req, reply, getFederationSettings(db).federation_secret);
    if (rejected) return rejected;

    const sourceIp = callerIp(req);
    const callerLoopback = isLoopbackCaller(sourceIp);
    const existingSid = headerStr(req, "mcp-session-id");

    if (existingSid) {
      const active = sessions.get(existingSid);
      if (!active) {
        return reply.code(404).send({
          jsonrpc: "2.0",
          error: { code: -32000, message: "Unknown or expired MCP session" },
          id: null,
        });
      }
      reply.hijack();
      await active.transport.handleRequest(req.raw, reply.raw, req.body);
      if (req.method === "DELETE") {
        closeSession(existingSid);
      }
      return;
    }

    if (req.method !== "POST") {
      return reply.code(400).send({
        jsonrpc: "2.0",
        error: { code: -32000, message: "MCP session ID required for GET/DELETE" },
        id: null,
      });
    }

    // F8-06: nothing may be allocated before we know this POST carries the
    // session-establishing initialize request — invalid probes must not mint
    // MCP servers, ToolRegistry subscriptions or orphan `mcp-*` thread rows.
    const bodyMessages = Array.isArray(req.body) ? req.body : [req.body];
    if (!bodyMessages.some((msg) => isInitializeRequest(msg))) {
      return reply.code(400).send({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Bad Request: Mcp-Session-Id header is required" },
        id: null,
      });
    }

    const rawRuntime = headerStr(req, "x-conflux-runtime")?.toLowerCase();
    const runtime: RuntimeId | undefined = isValidRuntime(rawRuntime) ? rawRuntime : undefined;
    const presenceOwner = randomUUID();
    const requestedId = headerStr(req, "x-conflux-session-id");
    const threadId = requestedId || `mcp-${randomUUID().slice(0, 10)}`;

    // The row as it exists BEFORE this registration — both the F8-01 bind
    // guard's input and the F8-06 rollback baseline.
    const threadBefore = getThread(db, threadId);
    // F8-01: a non-loopback connection may only (re)bind threads that are
    // themselves remote-origin — never a locally managed executor thread and
    // never a thread recorded on this machine's hostname.
    if (!callerLoopback) {
      if (threadBefore && (threadBefore.kind === "managed" || isLocalHostName(threadBefore.host))) {
        return reply.code(403).send({
          jsonrpc: "2.0",
          error: {
            code: -32000,
            message: "Forbidden: remote sessions cannot bind managed or local threads",
          },
          id: null,
        });
      }
      // A thread currently held by a live session from ANOTHER source address
      // must not be taken over: same-address rebinds stay legal (reconnects,
      // NAT peers share one address), cross-address ones are hijacks.
      const holder = [...sessions.values()].find(
        (entry) => entry.peerId === threadId && entry.remoteIp !== sourceIp,
      );
      if (holder) {
        return reply.code(409).send({
          jsonrpc: "2.0",
          error: {
            code: -32000,
            message: "Conflict: thread is held by a live session from another address",
          },
          id: null,
        });
      }
    }

    // A remote caller may not claim this machine's hostname: local-host claims
    // fall back to the observed source address so the row (new or rebinding)
    // keeps remote semantics — no local project auto-registration, no pane.
    let claimedHost = headerStr(req, "x-conflux-host");
    if (!callerLoopback) {
      const keepExistingRemoteHost =
        !!threadBefore?.host && !isLocalHostName(threadBefore.host) && !claimedHost;
      if (!keepExistingRemoteHost && (!claimedHost || isLocalHostName(claimedHost))) {
        claimedHost = sourceIp;
      }
    }
    const peerId = await ensureMcpThread(db, {
      id: threadId,
      external_session_id: requestedId,
      host: claimedHost,
      project_dir: headerStr(req, "x-conflux-cwd"),
      name: headerStr(req, "x-conflux-name"),
      runtime,
      mica_pane_id: parseMicaPaneId(req.headers["x-conflux-mica-pane-id"]),
      presence_owner: presenceOwner,
      ...(!callerLoopback ? { force_remote: true } : {}),
    });

    // Streamable HTTP /mcp always shares THIS server's ThreadManager so
    // delegation tools spawn workers on the owning executor — critical when
    // several servers live in one process (tests, tooling). Same reasoning
    // for the ToolRegistry: /mcp tool invocations audit into this server's db.
    const server = await createMcpServer(
      db,
      peerId,
      { allowMicaEnv: false },
      {
        threadManager: ctx.threadManager ?? getThreadManager(),
        toolRegistry: ctx.toolRegistry,
        ...(!callerLoopback ? { remoteAddress: sourceIp } : {}),
      },
    );
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sid) => {
        sessions.set(sid, { transport, server, peerId, presenceOwner, remoteIp: sourceIp });
        logger.info({ sid, peerId }, "remote streamable http mcp peer connected");
      },
    });
    transport.onclose = () => {
      if (transport.sessionId) closeSession(transport.sessionId);
    };

    try {
      await server.connect(transport);
      reply.hijack();
      await transport.handleRequest(req.raw, reply.raw, req.body);
    } finally {
      // F8-06: `onsessioninitialized` fires as soon as the initialize is
      // accepted, so an unset session id here means the transport rejected
      // the request — tear the eager registration back down.
      if (!transport.sessionId) {
        disposeMcpToolBridge(server);
        try {
          await transport.close();
        } catch (err) {
          logger.debug({ err }, "mcp unestablished transport close error");
        }
        rollbackFailedRegistration(
          db,
          threadBefore,
          peerId,
          presenceOwner,
          (pid) => [...sessions.values()].find((entry) => entry.peerId === pid),
        );
      }
    }
  };

  app.post("/mcp", handleMcp);
  app.get("/mcp", handleMcp);
  app.delete("/mcp", handleMcp);
}
