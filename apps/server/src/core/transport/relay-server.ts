import { createServer, type Server as HttpServer } from "node:http";
import type { RelayWireMessage } from "@conflux/shared";
import { SharedSecretRelayTicketIssuer, type RelayTicketIssuer } from "./auth-boundary.js";
import { attachMinimalWsServer, type MinimalWsConnection } from "./ws-minimal.js";

const DEFAULT_MAX_NODES = 4096;
const DEFAULT_MAX_SESSIONS = 8192;
const DEFAULT_MAX_SESSIONS_PER_CLIENT = 64;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;

export interface RelayServerOptions {
  host?: string;
  port?: number;
  ticketSecret?: string | null;
  ticketIssuer?: RelayTicketIssuer;
  maxMessageBytes?: number;
  maxNodes?: number;
  maxSessions?: number;
  maxSessionsPerClient?: number;
  heartbeatIntervalMs?: number;
  /** Optional observer hook (used by zero-knowledge audit tests to inspect forwarded wire messages). */
  onWireMessage?: (msg: RelayWireMessage) => void;
}

export interface RunningRelayServer {
  host: string;
  port: number;
  wsUrl: string;
  httpUrl: string;
  onlineNodeCount(): number;
  activeSessionCount(): number;
  close(): Promise<void>;
}

interface RelaySession {
  sessionId: string;
  nodeId: string;
  client: MinimalWsConnection;
  daemon: MinimalWsConnection;
  clientOwnedSessions: Set<string>;
}

function isValidIdentifier(value: unknown, minLen = 4, maxLen = 128): value is string {
  return (
    typeof value === "string" &&
    value.length >= minLen &&
    value.length <= maxLen &&
    !/[\s\r\n\0]/.test(value)
  );
}

// Stateless zero-knowledge E2EE relay: keeps only ephemeral in-memory node and
// session routing tables, never persists data to disk, and never inspects or
// holds decryption keys.
export async function startRelayServer(opts: RelayServerOptions = {}): Promise<RunningRelayServer> {
  const host = opts.host ?? "127.0.0.1";
  const port = opts.port ?? 0;
  const issuer = opts.ticketIssuer ?? new SharedSecretRelayTicketIssuer(opts.ticketSecret);
  const maxNodes = opts.maxNodes ?? DEFAULT_MAX_NODES;
  const maxSessions = opts.maxSessions ?? DEFAULT_MAX_SESSIONS;
  const maxSessionsPerClient = opts.maxSessionsPerClient ?? DEFAULT_MAX_SESSIONS_PER_CLIENT;
  const heartbeatIntervalMs = opts.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;

  const onlineNodes = new Map<string, MinimalWsConnection>();
  const sessions = new Map<string, RelaySession>();
  const aliveByConn = new Map<MinimalWsConnection, boolean>();

  const sendMsg = (conn: MinimalWsConnection, msg: RelayWireMessage) => {
    conn.send(JSON.stringify(msg));
  };

  const removeSession = (sessionId: string): RelaySession | null => {
    const sess = sessions.get(sessionId);
    if (!sess) return null;
    sessions.delete(sessionId);
    sess.clientOwnedSessions.delete(sessionId);
    return sess;
  };

  const httpServer: HttpServer = createServer((req, res) => {
    const urlPath = (req.url ?? "/").split("?")[0];
    if (urlPath === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          service: "conflux-relay",
          online_nodes: onlineNodes.size,
          active_sessions: sessions.size,
        }),
      );
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ code: "NOT_FOUND", message: "relay websocket endpoint is /ws" }));
  });

  const detachWs = attachMinimalWsServer(
    httpServer,
    (conn) => {
      let registeredNodeId: string | null = null;
      const ownedSessions = new Set<string>();
      aliveByConn.set(conn, true);

      conn.onPong(() => {
        aliveByConn.set(conn, true);
      });

      conn.onMessage((raw) => {
        aliveByConn.set(conn, true);
        let msg: RelayWireMessage;
        try {
          msg = JSON.parse(raw) as RelayWireMessage;
        } catch {
          sendMsg(conn, { type: "error", code: "BAD_REQUEST", message: "invalid relay json" });
          return;
        }
        opts.onWireMessage?.(msg);

        if (msg.type === "ping") {
          sendMsg(conn, { type: "pong", ts: msg.ts });
          return;
        }

        if (msg.type === "register_node") {
          const verified = issuer.verifyTicket(msg.ticket, "daemon");
          if (!verified || (issuer.required && verified.node_id && verified.node_id !== msg.node_id)) {
            sendMsg(conn, {
              type: "error",
              code: "RELAY_TICKET_INVALID",
              message: "relay admission ticket rejected",
            });
            conn.close(4001, "invalid ticket");
            return;
          }
          if (!isValidIdentifier(msg.node_id)) {
            sendMsg(conn, { type: "error", code: "BAD_REQUEST", message: "invalid node_id" });
            return;
          }
          const existing = onlineNodes.get(msg.node_id);
          if (existing && existing !== conn) {
            if (!issuer.required) {
              // Without admission tickets, never let a second anonymous socket
              // evict an already-online node slot.
              sendMsg(conn, {
                type: "error",
                code: "CONFLICT",
                message: "node_id is already registered on an active connection",
              });
              return;
            }
            existing.close(4000, "superseded");
          }
          if (!existing && onlineNodes.size >= maxNodes) {
            sendMsg(conn, {
              type: "error",
              code: "TOO_MANY_REQUESTS",
              message: "relay node capacity reached",
            });
            return;
          }
          if (registeredNodeId && registeredNodeId !== msg.node_id) {
            if (onlineNodes.get(registeredNodeId) === conn) {
              onlineNodes.delete(registeredNodeId);
            }
          }
          registeredNodeId = msg.node_id;
          onlineNodes.set(msg.node_id, conn);
          sendMsg(conn, { type: "registered", node_id: msg.node_id });
          return;
        }

        if (msg.type === "connect_peer") {
          const verified = issuer.verifyTicket(msg.ticket, "client");
          if (
            !verified ||
            (issuer.required && verified.node_id && verified.node_id !== msg.target_node_id)
          ) {
            sendMsg(conn, {
              type: "error",
              code: "RELAY_TICKET_INVALID",
              message: "client relay admission ticket rejected",
              session_id: typeof msg.session_id === "string" ? msg.session_id : undefined,
            });
            return;
          }
          if (!isValidIdentifier(msg.session_id) || !isValidIdentifier(msg.target_node_id)) {
            sendMsg(conn, {
              type: "error",
              code: "BAD_REQUEST",
              message: "invalid session_id or target_node_id",
            });
            return;
          }
          if (ownedSessions.size >= maxSessionsPerClient || sessions.size >= maxSessions) {
            sendMsg(conn, {
              type: "error",
              code: "TOO_MANY_REQUESTS",
              message: "relay session limit reached",
              session_id: msg.session_id,
            });
            return;
          }
          const daemon = onlineNodes.get(msg.target_node_id);
          if (!daemon || daemon.closed) {
            sendMsg(conn, {
              type: "peer_status",
              session_id: msg.session_id,
              node_id: msg.target_node_id,
              online: false,
              reason: "daemon_offline",
            });
            return;
          }
          if (sessions.has(msg.session_id)) {
            sendMsg(conn, {
              type: "error",
              code: "CONFLICT",
              message: "duplicate relay session_id",
              session_id: msg.session_id,
            });
            return;
          }
          const session: RelaySession = {
            sessionId: msg.session_id,
            nodeId: msg.target_node_id,
            client: conn,
            daemon,
            clientOwnedSessions: ownedSessions,
          };
          sessions.set(msg.session_id, session);
          ownedSessions.add(msg.session_id);
          sendMsg(conn, {
            type: "peer_status",
            session_id: msg.session_id,
            node_id: msg.target_node_id,
            online: true,
          });
          return;
        }

        if (msg.type === "error" && typeof msg.session_id === "string") {
          const session = sessions.get(msg.session_id);
          if (!session) return;
          if (conn !== session.daemon && conn !== session.client) return;
          const target = conn === session.daemon ? session.client : session.daemon;
          if (!target.closed) {
            sendMsg(target, msg);
          }
          if (msg.code === "DEVICE_REVOKED" || msg.code === "E2EE_HANDSHAKE_FAILED") {
            removeSession(msg.session_id);
          }
          return;
        }

        if (msg.type === "relay_frame") {
          if (typeof msg.session_id !== "string") return;
          const session = sessions.get(msg.session_id);
          if (!session) {
            sendMsg(conn, {
              type: "error",
              code: "PEER_OFFLINE",
              message: "relay session not found or peer disconnected",
              session_id: msg.session_id,
            });
            return;
          }
          // Enforce strict session membership: third-party sockets must never
          // inject frames into another session.
          if (conn !== session.client && conn !== session.daemon) {
            return;
          }
          const target = conn === session.client ? session.daemon : session.client;
          if (target.closed) {
            removeSession(msg.session_id);
            sendMsg(conn, {
              type: "peer_status",
              session_id: msg.session_id,
              node_id: session.nodeId,
              online: false,
              reason: "peer_closed",
            });
            return;
          }
          sendMsg(target, msg);
        }
      });

      conn.onClose(() => {
        aliveByConn.delete(conn);
        if (registeredNodeId && onlineNodes.get(registeredNodeId) === conn) {
          onlineNodes.delete(registeredNodeId);
          // Notify all connected clients immediately so they see clean offline
          // status rather than a stale proxy 502.
          for (const [sid, session] of [...sessions.entries()]) {
            if (session.daemon === conn) {
              removeSession(sid);
              sendMsg(session.client, {
                type: "peer_status",
                session_id: sid,
                node_id: session.nodeId,
                online: false,
                reason: "daemon_disconnected",
              });
            }
          }
        }
        for (const sid of [...ownedSessions]) {
          const session = sessions.get(sid);
          if (session && session.client === conn) {
            removeSession(sid);
            sendMsg(session.daemon, {
              type: "peer_status",
              session_id: sid,
              node_id: session.nodeId,
              online: false,
              reason: "client_disconnected",
            });
          }
        }
        ownedSessions.clear();
      });
    },
    { maxMessageBytes: opts.maxMessageBytes },
  );

  const heartbeatTimer =
    heartbeatIntervalMs > 0
      ? setInterval(() => {
          for (const [conn, alive] of [...aliveByConn.entries()]) {
            if (conn.closed) {
              aliveByConn.delete(conn);
              continue;
            }
            if (!alive) {
              conn.close(1001, "heartbeat timeout");
              aliveByConn.delete(conn);
              continue;
            }
            aliveByConn.set(conn, false);
            conn.ping();
          }
        }, heartbeatIntervalMs)
      : null;
  heartbeatTimer?.unref();

  await new Promise<void>((resolveListen, rejectListen) => {
    httpServer.once("error", rejectListen);
    httpServer.listen(port, host, () => {
      httpServer.off("error", rejectListen);
      resolveListen();
    });
  });

  const addr = httpServer.address();
  const boundPort = typeof addr === "object" && addr ? addr.port : port;
  const displayHost = host === "0.0.0.0" ? "127.0.0.1" : host;

  return {
    host,
    port: boundPort,
    wsUrl: `ws://${displayHost}:${boundPort}/ws`,
    httpUrl: `http://${displayHost}:${boundPort}`,
    onlineNodeCount: () => onlineNodes.size,
    activeSessionCount: () => sessions.size,
    close: async () => {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      detachWs();
      aliveByConn.clear();
      onlineNodes.clear();
      sessions.clear();
      await new Promise<void>((res) => httpServer.close(() => res()));
    },
  };
}
