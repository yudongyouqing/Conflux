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
  presenceOwner: string;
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

// Undo the eager registration side effects of an initialize attempt that never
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
      db.prepare(
        `UPDATE agent_threads SET presence_owner = ?, updated_at = ?
         WHERE id = ? AND presence_owner = ?`,
      ).run(active.presenceOwner, nowIso(), peerId, presenceOwner);
      return;
    }
    if (before) {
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
    logger.warn({ err, peerId }, "mcp failed-initialize rollback error");
  }
}

// Remote Streamable HTTP MCP endpoint (`/mcp`) with zero-token access by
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
    } catch { /* ignore */ }
  };

  app.addHook("onClose", async () => {
    for (const [sid, entry] of sessions.entries()) {
      sessions.delete(sid);
      try {
        await entry.transport.close();
      } catch { /* ignore */ }
    }
  });

  const handleMcp = async (req: FastifyRequest, reply: FastifyReply) => {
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

    const threadBefore = getThread(db, threadId);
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
