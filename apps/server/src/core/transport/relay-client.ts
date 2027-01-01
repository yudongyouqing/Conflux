import { randomUUID } from "node:crypto";
import type {
  RelayConnectionState,
  RelayWireMessage,
} from "@conflux/shared";
import { logger } from "../../log.js";
import { AppError } from "../errors/index.js";
import {
  acceptClientHandshake,
  beginClientHandshake,
  type E2eeSession,
  type LocalDeviceIdentity,
} from "./crypto-e2ee.js";
import type { PeerIdentityProvider, RelayTicketIssuer } from "./auth-boundary.js";

export interface MultiplexedRpcRequest {
  stream_id: string;
  kind: "rpc_req";
  method: string;
  path: string;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface MultiplexedRpcResponse {
  stream_id: string;
  kind: "rpc_res";
  status: number;
  body: unknown;
}

export interface MultiplexedSignalMessage {
  stream_id: string;
  kind: "signal";
  signal: Record<string, unknown>;
}

export type MultiplexedMessage =
  | MultiplexedRpcRequest
  | MultiplexedRpcResponse
  | MultiplexedSignalMessage;

export function normalizeRelayWsUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  if (trimmed.startsWith("wss://") || trimmed.startsWith("ws://")) {
    return trimmed.endsWith("/ws") ? trimmed : `${trimmed}/ws`;
  }
  if (trimmed.startsWith("https://")) {
    const ws = `wss://${trimmed.slice("https://".length)}`;
    return ws.endsWith("/ws") ? ws : `${ws}/ws`;
  }
  if (trimmed.startsWith("http://")) {
    const ws = `ws://${trimmed.slice("http://".length)}`;
    return ws.endsWith("/ws") ? ws : `${ws}/ws`;
  }
  return `wss://${trimmed}/ws`;
}

export interface DaemonRelayAgentOptions {
  relayUrl: string;
  identityProvider: PeerIdentityProvider;
  ticketIssuer?: RelayTicketIssuer;
  onRpcRequest: (req: MultiplexedRpcRequest) => Promise<{ status: number; body: unknown }>;
  onSignal?: (sessionId: string, signal: Record<string, unknown>) => Promise<Record<string, unknown> | null> | Record<string, unknown> | null;
  onSessionClosed?: (sessionId: string, reason: string) => void;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  keepaliveIntervalMs?: number;
}

interface ActiveDaemonSession {
  sessionId: string;
  deviceId: string;
  session: E2eeSession;
}

export class DaemonRelayAgent {
  private ws: WebSocket | null = null;
  private stopped = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private keepaliveTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;
  private state: RelayConnectionState = "disabled";
  private connectedSince: string | null = null;
  private lastError: string | null = null;
  private readonly sessions = new Map<string, ActiveDaemonSession>();
  private readonly readyWaiters = new Set<{ resolve: () => void; reject: (err: Error) => void }>();

  constructor(private readonly opts: DaemonRelayAgentOptions) {}

  getState(): {
    state: RelayConnectionState;
    connected_since: string | null;
    last_error: string | null;
    active_sessions: number;
  } {
    return {
      state: this.state,
      connected_since: this.connectedSince,
      last_error: this.lastError,
      active_sessions: this.sessions.size,
    };
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  waitUntilConnected(timeoutMs = 5000): Promise<void> {
    if (this.state === "connected") return Promise.resolve();
    return new Promise<void>((resolveReady, rejectReady) => {
      const waiter = {
        resolve: () => {
          clearTimeout(timer);
          this.readyWaiters.delete(waiter);
          resolveReady();
        },
        reject: (err: Error) => {
          clearTimeout(timer);
          this.readyWaiters.delete(waiter);
          rejectReady(err);
        },
      };
      const timer = setTimeout(() => {
        waiter.reject(
          new AppError(
            {
              code: "RELAY_UNREACHABLE",
              title: "中继服务连接超时",
              message: `无法在 ${timeoutMs}ms 内连接到中继服务 ${this.opts.relayUrl}`,
              severity: "modal",
              retryable: true,
            },
            503,
          ),
        );
      }, timeoutMs);
      timer.unref();
      this.readyWaiters.add(waiter);
    });
  }

  revokeDeviceSessions(deviceId: string): number {
    let closedCount = 0;
    for (const [sid, active] of [...this.sessions.entries()]) {
      if (active.deviceId === deviceId) {
        this.sessions.delete(sid);
        this.opts.onSessionClosed?.(sid, "device_revoked");
        this.send({
          type: "error",
          code: "DEVICE_REVOKED",
          message: "该设备授权已被目标主机吊销",
          session_id: sid,
        });
        closedCount += 1;
      }
    }
    return closedCount;
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    for (const sid of [...this.sessions.keys()]) {
      this.sessions.delete(sid);
      this.opts.onSessionClosed?.(sid, "daemon_stopping");
    }
    for (const waiter of [...this.readyWaiters]) {
      waiter.reject(new Error("relay agent stopped"));
    }
    this.readyWaiters.clear();
    if (this.ws) {
      const oldWs = this.ws;
      this.ws = null;
      try {
        oldWs.close(1000, "daemon_stopping");
      } catch { /* ignore */ }
    }
    this.state = "disabled";
    this.connectedSince = null;
  }

  private send(msg: RelayWireMessage): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify(msg));
  }

  private connect(): void {
    if (this.stopped) return;
    const wsUrl = normalizeRelayWsUrl(this.opts.relayUrl);
    this.state = this.reconnectAttempts > 0 ? "reconnecting" : "connecting";

    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    ws.addEventListener("open", () => {
      if (this.stopped || this.ws !== ws) return;
      const identity = this.opts.identityProvider.getLocalIdentity();
      const ticket = this.opts.ticketIssuer?.issueTicket({
        nodeId: identity.node_id,
        role: "daemon",
      });
      this.send({
        type: "register_node",
        node_id: identity.node_id,
        ...(ticket ? { ticket } : {}),
      });
    });

    ws.addEventListener("message", (event) => {
      if (this.stopped || this.ws !== ws) return;
      const raw = typeof event.data === "string" ? event.data : String(event.data);
      void this.handleMessage(raw).catch((err) => {
        logger.warn({ err }, "relay daemon message handler failed");
      });
    });

    ws.addEventListener("error", () => {
      if (this.stopped || this.ws !== ws) return;
      this.lastError = `中继连接异常（${wsUrl}）`;
      this.state = "error";
    });

    ws.addEventListener("close", () => {
      // Ignore delayed close events from superseded or already-stopped sockets.
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.keepaliveTimer) {
        clearInterval(this.keepaliveTimer);
        this.keepaliveTimer = null;
      }
      for (const sid of [...this.sessions.keys()]) {
        this.sessions.delete(sid);
        this.opts.onSessionClosed?.(sid, "relay_disconnected");
      }
      this.connectedSince = null;
      if (this.stopped) {
        this.state = "disabled";
        return;
      }
      this.state = "reconnecting";
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const base = this.opts.reconnectBaseMs ?? 500;
    const max = this.opts.reconnectMaxMs ?? 15_000;
    const delay = Math.min(max, base * 2 ** Math.min(this.reconnectAttempts, 6));
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
    this.reconnectTimer.unref();
  }

  private async handleMessage(raw: string): Promise<void> {
    let msg: RelayWireMessage;
    try {
      msg = JSON.parse(raw) as RelayWireMessage;
    } catch {
      return;
    }

    if (msg.type === "registered") {
      this.state = "connected";
      this.connectedSince = new Date().toISOString();
      this.lastError = null;
      this.reconnectAttempts = 0;
      if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
      const keepaliveMs = this.opts.keepaliveIntervalMs ?? 25_000;
      if (keepaliveMs > 0) {
        this.keepaliveTimer = setInterval(() => {
          this.send({ type: "ping", ts: Date.now() });
        }, keepaliveMs);
        this.keepaliveTimer.unref();
      }
      for (const waiter of [...this.readyWaiters]) {
        waiter.resolve();
      }
      return;
    }

    if (msg.type === "peer_status" && msg.session_id && !msg.online) {
      if (this.sessions.delete(msg.session_id)) {
        this.opts.onSessionClosed?.(msg.session_id, msg.reason ?? "peer_offline");
      }
      return;
    }

    if (msg.type === "error") {
      this.lastError = `${msg.code}: ${msg.message}`;
      if (msg.code === "RELAY_TICKET_INVALID") {
        this.state = "error";
      }
      return;
    }

    if (msg.type !== "relay_frame") return;

    const { session_id: sessionId, frame } = msg;
    if (frame.kind === "handshake_init") {
      try {
        const accepted = acceptClientHandshake({
          serverIdentity: this.opts.identityProvider.getLocalIdentity(),
          init: frame,
        });
        const auth = this.opts.identityProvider.verifyAndAuthorizePeer({
          x25519PublicKey: frame.client_x25519_pub,
          ed25519PublicKey: frame.client_ed25519_pub,
          label: frame.client_label,
          pairingToken: accepted.pairingToken,
        });
        this.sessions.set(sessionId, {
          sessionId,
          deviceId: auth.device.device_id,
          session: accepted.session,
        });
        this.send({
          type: "relay_frame",
          session_id: sessionId,
          frame: accepted.ack,
        });
      } catch (err) {
        const code = err instanceof AppError ? err.payload.code : "E2EE_HANDSHAKE_FAILED";
        const message = err instanceof Error ? err.message : String(err);
        this.send({ type: "error", code, message, session_id: sessionId });
      }
      return;
    }

    if (frame.kind === "data") {
      const active = this.sessions.get(sessionId);
      if (!active) {
        this.send({
          type: "error",
          code: "E2EE_HANDSHAKE_FAILED",
          message: "加密会话不存在，请重新握手",
          session_id: sessionId,
        });
        return;
      }
      let decrypted: MultiplexedMessage;
      try {
        decrypted = active.session.decrypt<MultiplexedMessage>(frame);
      } catch (err) {
        this.sessions.delete(sessionId);
        const code = err instanceof AppError ? err.payload.code : "E2EE_HANDSHAKE_FAILED";
        this.send({
          type: "error",
          code,
          message: err instanceof Error ? err.message : String(err),
          session_id: sessionId,
        });
        return;
      }

      if (decrypted.kind === "rpc_req") {
        try {
          const res = await this.opts.onRpcRequest(decrypted);
          // Re-verify session was not revoked or closed while RPC was in-flight.
          if (this.sessions.get(sessionId) !== active) return;
          const responseFrame = active.session.encrypt({
            stream_id: decrypted.stream_id,
            kind: "rpc_res",
            status: res.status,
            body: res.body,
          } satisfies MultiplexedRpcResponse);
          this.send({
            type: "relay_frame",
            session_id: sessionId,
            frame: responseFrame,
          });
        } catch (err) {
          logger.warn({ err, path: decrypted.path }, "relay rpc dispatch failed");
          if (this.sessions.get(sessionId) !== active) return;
          const responseFrame = active.session.encrypt({
            stream_id: decrypted.stream_id,
            kind: "rpc_res",
            status: 500,
            body: { code: "INTERNAL_ERROR", message: err instanceof Error ? err.message : String(err) },
          } satisfies MultiplexedRpcResponse);
          this.send({
            type: "relay_frame",
            session_id: sessionId,
            frame: responseFrame,
          });
        }
        return;
      }

      if (decrypted.kind === "signal" && this.opts.onSignal) {
        try {
          const replySignal = await this.opts.onSignal(sessionId, decrypted.signal);
          if (this.sessions.get(sessionId) !== active) return;
          if (replySignal) {
            const frameOut = active.session.encrypt({
              stream_id: decrypted.stream_id,
              kind: "signal",
              signal: replySignal,
            } satisfies MultiplexedSignalMessage);
            this.send({
              type: "relay_frame",
              session_id: sessionId,
              frame: frameOut,
            });
          }
        } catch (err) {
          logger.warn({ err, sessionId }, "relay signal handler failed");
        }
      }
    }
  }
}

export interface RelayE2eeClientOptions {
  relayUrl: string;
  targetNodeId: string;
  serverX25519Pub: string;
  serverEd25519Pub: string;
  clientIdentity: LocalDeviceIdentity;
  clientLabel?: string;
  pairingToken?: string;
  ticket?: string;
  connectTimeoutMs?: number;
}

export class RelayE2eeClient {
  private ws: WebSocket | null = null;
  private session: E2eeSession | null = null;
  private readonly sessionId = randomUUID();
  private readonly pendingStreams = new Map<
    string,
    { resolve: (msg: MultiplexedMessage) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();
  private readonly peerStatusListeners = new Set<(online: boolean, reason?: string) => void>();
  private peerOnline = false;

  constructor(private readonly opts: RelayE2eeClientOptions) {}

  get isPeerOnline(): boolean {
    return this.peerOnline;
  }

  onPeerStatus(listener: (online: boolean, reason?: string) => void): () => void {
    this.peerStatusListeners.add(listener);
    return () => this.peerStatusListeners.delete(listener);
  }

  async connect(): Promise<void> {
    const wsUrl = normalizeRelayWsUrl(this.opts.relayUrl);
    const timeoutMs = this.opts.connectTimeoutMs ?? 8000;

    return new Promise<void>((resolveConnect, rejectConnect) => {
      let settled = false;
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.close();
        rejectConnect(err);
      };
      const succeed = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveConnect();
      };
      const timer = setTimeout(() => {
        fail(
          new AppError(
            {
              code: "RELAY_UNREACHABLE",
              title: "连接中继或对端握手超时",
              message: `未能在 ${timeoutMs}ms 内完成端到端加密握手。`,
              severity: "modal",
              retryable: true,
            },
            504,
          ),
        );
      }, timeoutMs);

      // Build handshake before allocating the WebSocket so invalid pinned keys
      // fail fast without leaking an open socket or timer.
      let handshake: ReturnType<typeof beginClientHandshake>;
      try {
        handshake = beginClientHandshake({
          clientIdentity: this.opts.clientIdentity,
          clientLabel: this.opts.clientLabel ?? "Remote Client",
          serverX25519Pub: this.opts.serverX25519Pub,
          serverEd25519Pub: this.opts.serverEd25519Pub,
          pairingToken: this.opts.pairingToken,
        });
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      timer.unref();
      const ws = new WebSocket(wsUrl);
      this.ws = ws;

      ws.addEventListener("open", () => {
        ws.send(
          JSON.stringify({
            type: "connect_peer",
            session_id: this.sessionId,
            target_node_id: this.opts.targetNodeId,
            ...(this.opts.ticket ? { ticket: this.opts.ticket } : {}),
          } satisfies RelayWireMessage),
        );
      });

      ws.addEventListener("message", (event) => {
        let msg: RelayWireMessage;
        try {
          msg = JSON.parse(typeof event.data === "string" ? event.data : String(event.data)) as RelayWireMessage;
        } catch {
          return;
        }

        if (msg.type === "error") {
          const err = new AppError(
            {
              code: (msg.code as AppError["payload"]["code"]) || "E2EE_HANDSHAKE_FAILED",
              title: msg.message,
              message: msg.message,
              severity: "modal",
              retryable: msg.code === "RELAY_UNREACHABLE" || msg.code === "PEER_OFFLINE",
            },
            403,
          );
          if (!settled) {
            fail(err);
          } else {
            this.rejectAllPending(err);
          }
          return;
        }

        if (msg.type === "peer_status") {
          this.peerOnline = msg.online;
          for (const listener of this.peerStatusListeners) {
            listener(msg.online, msg.reason);
          }
          if (!settled) {
            if (!msg.online) {
              fail(
                new AppError(
                  {
                    code: "PEER_OFFLINE",
                    title: "目标设备当前离线",
                    message: "目标开发机的后台守护进程未在线，请待对方启动后重试。",
                    severity: "modal",
                    retryable: true,
                  },
                  503,
                ),
              );
              return;
            }
            ws.send(
              JSON.stringify({
                type: "relay_frame",
                session_id: this.sessionId,
                frame: handshake.frame,
              } satisfies RelayWireMessage),
            );
          } else if (!msg.online) {
            this.rejectAllPending(
              new AppError(
                {
                  code: "PEER_OFFLINE",
                  title: "目标设备已离线",
                  message: `目标开发机已断开连接（${msg.reason ?? "offline"}）。`,
                  severity: "modal",
                  retryable: true,
                },
                503,
              ),
            );
          }
          return;
        }

        if (msg.type === "relay_frame") {
          if (msg.frame.kind === "handshake_ack" && !settled) {
            try {
              this.session = handshake.complete(msg.frame);
              succeed();
            } catch (err) {
              fail(err instanceof Error ? err : new Error(String(err)));
            }
            return;
          }
          if (msg.frame.kind === "data" && this.session) {
            try {
              const plain = this.session.decrypt<MultiplexedMessage>(msg.frame);
              const pending = this.pendingStreams.get(plain.stream_id);
              if (pending) {
                clearTimeout(pending.timer);
                this.pendingStreams.delete(plain.stream_id);
                pending.resolve(plain);
              }
            } catch (err) {
              const e = err instanceof Error ? err : new Error(String(err));
              this.rejectAllPending(e);
              this.close();
            }
          }
        }
      });

      ws.addEventListener("error", () => {
        fail(
          new AppError(
            {
              code: "RELAY_UNREACHABLE",
              title: "无法连接到中继服务",
              message: `中继地址 ${wsUrl} 不可达`,
              severity: "modal",
              retryable: true,
            },
            503,
          ),
        );
      });

      ws.addEventListener("close", () => {
        this.peerOnline = false;
        if (!settled) {
          fail(
            new AppError(
              {
                code: "RELAY_UNREACHABLE",
                title: "中继连接提前关闭",
                message: "加密握手完成前连接已关闭。",
                severity: "modal",
                retryable: true,
              },
              503,
            ),
          );
        } else {
          this.rejectAllPending(new Error("relay connection closed"));
        }
      });
    });
  }

  async request<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs = 10_000,
  ): Promise<{ status: number; body: T }> {
    const res = await this.sendMultiplexed(
      {
        stream_id: randomUUID(),
        kind: "rpc_req",
        method,
        path,
        ...(body !== undefined ? { body } : {}),
      },
      timeoutMs,
    );
    if (res.kind !== "rpc_res") {
      throw new Error(`unexpected multiplexed reply kind: ${res.kind}`);
    }
    return { status: res.status, body: res.body as T };
  }

  async sendSignal(
    signal: Record<string, unknown>,
    timeoutMs = 5_000,
  ): Promise<Record<string, unknown>> {
    const res = await this.sendMultiplexed(
      {
        stream_id: randomUUID(),
        kind: "signal",
        signal,
      },
      timeoutMs,
    );
    if (res.kind !== "signal") {
      throw new Error(`unexpected signal reply kind: ${res.kind}`);
    }
    return res.signal;
  }

  private sendMultiplexed(msg: MultiplexedMessage, timeoutMs: number): Promise<MultiplexedMessage> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.session) {
      return Promise.reject(
        new AppError(
          {
            code: "PEER_OFFLINE",
            title: "加密通道未连接",
            message: "请先建立端到端加密中继会话。",
            severity: "modal",
            retryable: true,
          },
          503,
        ),
      );
    }
    const encrypted = this.session.encrypt(msg);
    return new Promise<MultiplexedMessage>((resolveStream, rejectStream) => {
      const timer = setTimeout(() => {
        this.pendingStreams.delete(msg.stream_id);
        rejectStream(
          new AppError(
            {
              code: "REQUEST_TIMEOUT",
              title: "远程加密请求超时",
              message: `对端未在 ${timeoutMs}ms 内响应。`,
              severity: "modal",
              retryable: true,
            },
            504,
          ),
        );
      }, timeoutMs);
      timer.unref();
      this.pendingStreams.set(msg.stream_id, { resolve: resolveStream, reject: rejectStream, timer });
      try {
        this.ws!.send(
          JSON.stringify({
            type: "relay_frame",
            session_id: this.sessionId,
            frame: encrypted,
          } satisfies RelayWireMessage),
        );
      } catch (err) {
        clearTimeout(timer);
        this.pendingStreams.delete(msg.stream_id);
        rejectStream(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private rejectAllPending(err: Error): void {
    for (const [, pending] of this.pendingStreams) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pendingStreams.clear();
  }

  close(): void {
    this.rejectAllPending(new Error("client closed"));
    if (this.ws) {
      try {
        this.ws.close(1000, "client_closed");
      } catch { /* ignore */ }
      this.ws = null;
    }
    this.session = null;
    this.peerOnline = false;
  }
}
