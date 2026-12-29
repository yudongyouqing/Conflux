import type {
  AgentThread,
  ArchivedSessionSummary,
  RemoteNodeWorkspaceResponse,
  RuntimeId,
  TakeoverFallbackKind,
  TakeoverMode,
  ThreadTranscriptResponse,
} from "@conflux/shared";
import type { DB } from "../db.js";
import { logger } from "../../log.js";
import { publishLiveEvent } from "../event-bus.js";
import {
  syncMirroredRemoteMessage,
  terminalizeRemoteDelegationMessages,
  type RemoteDelegationStatus,
} from "../messages.js";
import { isUnsafePathFragment } from "../path-confine.js";
import {
  isAllowedRemoteThreadSubpath,
  rewriteRemoteThreadPayload,
} from "./proxy-policy.js";
import {
  getFederationSettings,
  getOrCreateFederationNodeId,
  parseRemoteThreadId,
  remoteThreadId,
} from "./types.js";
import { PeerProber, type DiscoveredFederationNode } from "./peer-prober.js";
import type { TailscaleDetector } from "../tailscale/detector.js";

const RECONNECT_BACKOFF_MS = [1000, 2000, 5000, 15_000];

const PENDING_FRAMES_LIMIT = 1000;

const DEFAULT_SSE_HANDSHAKE_MS = 10_000;

const DEFAULT_MAX_SSE_BUFFER_BYTES = 2 * 1024 * 1024;

const DEFAULT_SNAPSHOT_TIMEOUT_MS = 8_000;
const MAX_SNAPSHOT_TIMEOUT_MS = 120_000;

const SNAPSHOT_RETRY_BACKOFF_MS = [400, 800];
const MAX_CONSECUTIVE_SNAPSHOT_FAILURES = 3;

const REMOTE_DELEGATION_VERDICT_LIMIT = 128;
const REMOTE_DELEGATION_VERDICT_TTL_MS = 10 * 60_000;
const REMOTE_AGENT_TEXT_LIMIT = 256;
const SNAPSHOT_IDLE_DELEGATION_SETTLE_MS = 60_000;

// Narrow a remote `thread.event` SSE payload into the executor's inner
function parseThreadEventFrame(
  payload: Record<string, unknown>,
): { type: string; payload: Record<string, unknown> } | null {
  const event = payload.event;
  if (!event || typeof event !== "object") return null;
  const rec = event as { type?: unknown; payload?: unknown };
  if (typeof rec.type !== "string") return null;
  return {
    type: rec.type,
    payload:
      rec.payload && typeof rec.payload === "object"
        ? (rec.payload as Record<string, unknown>)
        : {},
  };
}

// Map a remote turn's terminal status onto the local delegation verdict.
function mapTerminalTurnStatus(raw: string | undefined): RemoteDelegationStatus | null {
  switch (raw) {
    case "completed":
    case "success":
      return "replied";
    case "interrupted":
    case "cancelled":
    case "canceled":
      return "cancelled";
    case "failed":
    case "error":
    case "unknown":
      return "failed";
    default:
      return null;
  }
}

function sseHandshakeTimeoutMs(): number {
  const raw = Number(process.env.CONFLUX_FEDERATION_SSE_HANDSHAKE_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_SSE_HANDSHAKE_MS;
}

function maxSseBufferBytes(): number {
  const raw = Number(process.env.CONFLUX_FEDERATION_SSE_BUFFER_BYTES);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_SSE_BUFFER_BYTES;
}

function snapshotTimeoutMs(): number {
  const raw = Number(process.env.CONFLUX_FEDERATION_SNAPSHOT_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0
    ? Math.min(raw, MAX_SNAPSHOT_TIMEOUT_MS)
    : DEFAULT_SNAPSHOT_TIMEOUT_MS;
}

function reconnectBackoffMs(idx: number): number {
  const raw = Number(process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS);
  if (Number.isFinite(raw) && raw > 0) return raw;
  return RECONNECT_BACKOFF_MS[Math.min(idx, RECONNECT_BACKOFF_MS.length - 1)];
}

function snapshotIdleDelegationSettleMs(): number {
  const raw = Number(process.env.CONFLUX_FEDERATION_DELEGATION_IDLE_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : SNAPSHOT_IDLE_DELEGATION_SETTLE_MS;
}

export interface FederationAggregatorOptions {
  port: number;
  detector?: TailscaleDetector | null;
  probeIntervalMs?: number;
  fetchImpl?: typeof fetch;
}

interface NodeSession {
  nodeId: string;
  baseUrl: string;
  hostname: string;
  origin: "manual" | "tailscale";
  secret: string;
  threads: Map<string, AgentThread>;
  connected: boolean;
  abort: AbortController | null;
  reconnectTimer: NodeJS.Timeout | null;
  backoffIdx: number;
  appliedSeq: number;
  pendingFrames: string[];
  snapshotInstalled: boolean;
  framesDropped: boolean;
  snapshotAttempt: number;
  snapshotRetryTimer: NodeJS.Timeout | null;
  snapshotFailures: number;
  disconnectAnnounced: boolean;
}

export class FederationAggregator {
  readonly db: DB;
  private readonly opts: FederationAggregatorOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly sessions = new Map<string, NodeSession>();
  private readonly remoteDelegationVerdicts = new Map<
    string,
    { status: RemoteDelegationStatus; reply: string | null; expiresAt: number }
  >();
  private readonly remoteAgentTexts = new Map<string, string>();
  private prober: PeerProber | null = null;
  private stopped = false;

  constructor(db: DB, opts: FederationAggregatorOptions) {
    this.db = db;
    this.opts = opts;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  start(): void {
    if (this.prober || this.stopped) return;
    this.prober = new PeerProber({
      manualPeers: () => getFederationSettings(this.db).manual_peers,
      detector: this.opts.detector ?? null,
      autoDiscovery: () => getFederationSettings(this.db).auto_discovery,
      authHeaders: () => this.authHeaders(),
      intervalMs: this.opts.probeIntervalMs,
      selfNodeId: () => getOrCreateFederationNodeId(this.db),
      ownPort: () => this.opts.port,
      fetchImpl: this.fetchImpl,
      onNodeFound: (node) => this.connectNode(node),
      onNodeLost: (nodeId) => this.markNodeDisconnected(nodeId, "probe lost"),
    });
    this.prober.start();
  }

  stop(): void {
    this.stopped = true;
    this.prober?.stop();
    this.prober = null;
    for (const session of this.sessions.values()) {
      this.teardownSession(session);
    }
    this.sessions.clear();
  }

  // Restart peer probing cleanly after settings and DB state are wiped.
  restart(): void {
    this.stop();
    this.stopped = false;
    this.start();
  }

  refreshDiscovery(): void {
    this.pruneRemovedPeers();
    this.prober?.refreshNow();
  }

  // Drop manual-peer sessions whose base URL was removed from settings.
  private pruneRemovedPeers(): void {
    const keep = new Set(getFederationSettings(this.db).manual_peers.map((p) => p.trim().replace(/\/+$/, "")));
    for (const [nodeId, session] of [...this.sessions.entries()]) {
      if (session.origin !== "manual" || keep.has(session.baseUrl)) continue;
      this.teardownSession(session);
      this.sessions.delete(nodeId);
      publishLiveEvent({ type: "federation.updated", payload: { action: "node_removed", node_id: nodeId } });
    }
  }

  listDiscoveredNodes(): Array<{
    node_id: string;
    base_url: string;
    hostname: string;
    connected: boolean;
    thread_count: number;
  }> {
    return [...this.sessions.values()].map((s) => ({
      node_id: s.nodeId,
      base_url: s.baseUrl,
      hostname: s.hostname,
      connected: s.connected,
      thread_count: s.threads.size,
    }));
  }

  // Hostname -> Conflux base URL the peer prober actually reached. Lets
  // /system/network annotate Tailscale peers with honest conflux_detected
  // state instead of always defaulting to "not detected".
  tailnetConfluxUrls(): Map<string, string> {
    return this.prober?.knownUrlByHost() ?? new Map<string, string>();
  }

  private secret(): string {
    return getFederationSettings(this.db).federation_secret;
  }

  private authHeaders(): Record<string, string> {
    const secret = this.secret();
    return secret ? { "X-Conflux-Federation-Secret": secret } : {};
  }

  private connectNode(node: DiscoveredFederationNode): void {
    logger.info({ nodeId: node.info.node_id, baseUrl: node.base_url }, "federation node attach");
    const existing = this.sessions.get(node.info.node_id);
    if (existing) {
      if (existing.baseUrl !== node.base_url) existing.baseUrl = node.base_url;
      return;
    }
    const session: NodeSession = {
      nodeId: node.info.node_id,
      baseUrl: node.base_url,
      hostname: node.info.hostname || node.base_url,
      origin: getFederationSettings(this.db).manual_peers.some(
        (p) => p.trim().replace(/\/+$/, "") === node.base_url,
      )
        ? "manual"
        : "tailscale",
      secret: this.secret(),
      threads: new Map(),
      appliedSeq: 0,
      pendingFrames: [],
      snapshotInstalled: false,
      framesDropped: false,
      snapshotAttempt: 0,
      snapshotRetryTimer: null,
      snapshotFailures: 0,
      disconnectAnnounced: false,
      connected: false,
      abort: null,
      reconnectTimer: null,
      backoffIdx: 0,
    };
    this.sessions.set(session.nodeId, session);
    this.attachNode(session);
  }

  // Subscribe first, snapshot second — on first connect and on every
  private attachNode(session: NodeSession): void {
    void this.consumeEvents(session, {
      onSubscribed: () => {
        void this.syncThreadSnapshot(session).then((ok) => {
          if (ok) {
            session.backoffIdx = 0;
          } else {
            this.handleSnapshotFailure(session);
          }
        });
      },
    });
  }

  // A failed snapshot no longer tears down a healthy SSE stream: frames keep
  private handleSnapshotFailure(session: NodeSession): void {
    if (this.stopped) return;
    if (!session.connected || session.abort?.signal.aborted) {
      this.scheduleReconnect(session);
      return;
    }
    session.snapshotFailures += 1;
    if (session.snapshotFailures >= MAX_CONSECUTIVE_SNAPSHOT_FAILURES) {
      this.markNodeDisconnected(session.nodeId, "snapshot keeps failing");
      return;
    }
    if (session.snapshotRetryTimer) return;
    const delay =
      SNAPSHOT_RETRY_BACKOFF_MS[Math.min(session.snapshotFailures - 1, SNAPSHOT_RETRY_BACKOFF_MS.length - 1)];
    session.snapshotRetryTimer = setTimeout(() => {
      session.snapshotRetryTimer = null;
      if (this.stopped || !session.connected) return;
      void this.syncThreadSnapshot(session).then((ok) => {
        if (ok) {
          session.backoffIdx = 0;
        } else {
          this.handleSnapshotFailure(session);
        }
      });
    }, delay);
    session.snapshotRetryTimer.unref?.();
  }

  // One healthy peer contact resets both failure-tracking flags: the offline
  private markSessionHealthy(session: NodeSession): void {
    session.connected = true;
    session.disconnectAnnounced = false;
    session.snapshotFailures = 0;
    if (session.snapshotRetryTimer) {
      clearTimeout(session.snapshotRetryTimer);
      session.snapshotRetryTimer = null;
    }
  }

  private teardownSession(session: NodeSession): void {
    session.abort?.abort();
    session.abort = null;
    if (session.reconnectTimer) {
      clearTimeout(session.reconnectTimer);
      session.reconnectTimer = null;
    }
    if (session.snapshotRetryTimer) {
      clearTimeout(session.snapshotRetryTimer);
      session.snapshotRetryTimer = null;
    }
  }

  private markNodeDisconnected(nodeId: string, reason: string): void {
    const session = this.sessions.get(nodeId);
    if (!session) return;
    if (!session.connected && session.threads.size === 0) {
      this.scheduleReconnect(session);
      return;
    }
    logger.info({ nodeId, reason }, "federation node disconnected");
    session.connected = false;
    if (session.disconnectAnnounced) {
      this.teardownSession(session);
      this.scheduleReconnect(session);
      return;
    }
    session.disconnectAnnounced = true;
    this.teardownSession(session);
    const now = new Date().toISOString();
    for (const thread of session.threads.values()) {
      thread.live = false;
      thread.lock = {
        locked: true,
        reason: "remote_disconnected",
        source: "remote_federation",
        host: thread.host,
        updated_at: now,
      };
      publishLiveEvent({
        type: "thread.updated",
        thread_id: thread.id,
        payload: { action: "remote_disconnected", thread },
      });
      publishLiveEvent({
        type: "session.lock_changed",
        thread_id: thread.id,
        payload: { lock: thread.lock },
      });
    }
    publishLiveEvent({ type: "federation.updated", payload: { action: "node_disconnected", node_id: nodeId } });
    this.scheduleReconnect(session);
  }

  private scheduleReconnect(session: NodeSession): void {
    if (this.stopped || session.reconnectTimer) return;
    const delay = reconnectBackoffMs(session.backoffIdx);
    session.backoffIdx += 1;
    session.reconnectTimer = setTimeout(() => {
      session.reconnectTimer = null;
      this.attachNode(session);
    }, delay);
    session.reconnectTimer.unref?.();
  }

  private isPersistedRemoteThread(thread: AgentThread): boolean {
    return thread.kind === "managed" || Boolean(thread.imported_at);
  }

  private toRemoteThread(session: NodeSession, thread: AgentThread): AgentThread {
    const lock = thread.lock
      ? { ...thread.lock, ...(thread.lock.locked ? { source: "remote_federation" as const } : {}) }
      : undefined;
    const live =
      typeof thread.live === "boolean"
        ? thread.live
        : thread.state !== "stopped" && thread.state !== "error" && thread.archived !== true;
    return {
      ...thread,
      id: remoteThreadId(session.nodeId, thread.id),
      host: session.hostname,
      ...(lock ? { lock } : {}),
      live,
      remote_node_id: session.nodeId,
      remote_thread_id: thread.id,
      mica_pane_id: null,
      project_id: thread.project_id ?? null,
      project_name: thread.project_name ?? null,
      room_ids: [],
    };
  }

  // Terminalize the local pending remote delegation edges of one remote
  private terminalizeRemoteDelegation(
    namespacedThreadId: string,
    status: RemoteDelegationStatus,
    reply: string | null,
  ): void {
    if (this.stopped || !this.db.open) return;
    const effectiveReply = reply ?? this.takeRemoteAgentText(namespacedThreadId);
    const settled = terminalizeRemoteDelegationMessages(this.db, namespacedThreadId, {
      status,
      reply: effectiveReply,
    });
    if (settled.length > 0) {
      logger.info(
        { threadId: namespacedThreadId, status, count: settled.length },
        "remote delegation edge settled",
      );
      return;
    }
    if (this.remoteDelegationVerdicts.has(namespacedThreadId)) return;
    const now = Date.now();
    for (const [key, verdict] of this.remoteDelegationVerdicts) {
      if (verdict.expiresAt <= now) this.remoteDelegationVerdicts.delete(key);
    }
    while (this.remoteDelegationVerdicts.size >= REMOTE_DELEGATION_VERDICT_LIMIT) {
      const oldest = this.remoteDelegationVerdicts.keys().next().value;
      if (oldest === undefined) break;
      this.remoteDelegationVerdicts.delete(oldest);
      logger.info(
        { threadId: oldest },
        "remote delegation verdict buffer cap reached, oldest verdict evicted",
      );
    }
    this.remoteDelegationVerdicts.set(namespacedThreadId, {
      status,
      reply: effectiveReply,
      expiresAt: now + REMOTE_DELEGATION_VERDICT_TTL_MS,
    });
  }

  // Track the last complete agent text a remote worker streamed (delegation reply fallback).
  private trackRemoteAgentText(
    namespacedThreadId: string,
    payload: Record<string, unknown>,
  ): void {
    const frame = parseThreadEventFrame(payload);
    if (!frame || frame.type !== "text") return;
    const text = typeof frame.payload.text === "string" ? frame.payload.text.trim() : "";
    if (!text) return;
    while (this.remoteAgentTexts.size >= REMOTE_AGENT_TEXT_LIMIT) {
      const oldest = this.remoteAgentTexts.keys().next().value;
      if (oldest === undefined) break;
      this.remoteAgentTexts.delete(oldest);
    }
    this.remoteAgentTexts.set(namespacedThreadId, text.slice(0, 2000));
  }

  private takeRemoteAgentText(namespacedThreadId: string): string | null {
    const text = this.remoteAgentTexts.get(namespacedThreadId);
    if (text === undefined) return null;
    this.remoteAgentTexts.delete(namespacedThreadId);
    return text;
  }

  // Consume the buffered terminal verdict for a brand-new remote delegation
  takeRemoteDelegationVerdict(
    namespacedThreadId: string,
  ): { status: RemoteDelegationStatus; reply: string | null } | null {
    const verdict = this.remoteDelegationVerdicts.get(namespacedThreadId);
    if (!verdict) return null;
    this.remoteDelegationVerdicts.delete(namespacedThreadId);
    return { status: verdict.status, reply: verdict.reply };
  }

  // Terminal status frames a remote worker emits at turn end (verified against
  private maybeTerminalizeFromThreadEvent(
    namespacedThreadId: string,
    payload: Record<string, unknown>,
  ): void {
    const frame = parseThreadEventFrame(payload);
    if (!frame || (frame.type !== "status" && frame.type !== "error")) return;
    const p = frame.payload;
    let rawStatus: string | undefined;
    let reply: string | null = null;
    if (p.phase === "turn_completed") {
      rawStatus = typeof p.turnStatus === "string" ? p.turnStatus : undefined;
      if (typeof p.error === "string" && p.error) reply = p.error;
    } else if (p.phase === "submit_failed") {
      rawStatus = "failed";
      if (typeof p.error === "string" && p.error) reply = p.error;
    } else if (p.phase === undefined && typeof p.status === "string") {
      rawStatus = p.status;
      if (typeof p.result === "string" && p.result.trim()) reply = p.result;
      else if (typeof p.error === "string" && p.error) reply = p.error;
    }
    const status = mapTerminalTurnStatus(rawStatus);
    if (!status) return;
    this.terminalizeRemoteDelegation(namespacedThreadId, status, reply);
  }

  // Settle pending remote delegation edges from a remote `thread.updated`
  private maybeTerminalizeFromThreadUpsert(
    namespacedThreadId: string,
    action: unknown,
    payloadState: unknown,
    prev: AgentThread | undefined,
    next: AgentThread,
  ): void {
    if (action === "turn_finished" && typeof payloadState === "string") {
      const status = mapTerminalTurnStatus(payloadState);
      if (status) {
        this.terminalizeRemoteDelegation(namespacedThreadId, status, null);
      } else {
        logger.info(
          { threadId: namespacedThreadId, state: payloadState },
          "turn_finished carried an unmapped state; delegation edge left pending",
        );
      }
      return;
    }
    if (action === "process_exited") {
      this.terminalizeRemoteDelegation(namespacedThreadId, "failed", "远程会话进程意外退出");
      return;
    }
    if (action === "stopped") {
      this.terminalizeRemoteDelegation(namespacedThreadId, "cancelled", null);
      return;
    }
    const wasRunningTurn = prev?.state === "running" && prev.active_turn_id != null;
    if (!wasRunningTurn || next.active_turn_id != null) return;
    const prevUpdated = Date.parse(prev!.updated_at ?? "");
    const nextUpdated = Date.parse(next.updated_at ?? "");
    if (!Number.isFinite(prevUpdated) || !Number.isFinite(nextUpdated) || nextUpdated <= prevUpdated) {
      return;
    }
    if (next.state === "idle") {
      this.terminalizeRemoteDelegation(namespacedThreadId, "replied", null);
    } else if (next.state === "stopped") {
      this.terminalizeRemoteDelegation(namespacedThreadId, "cancelled", null);
    } else if (next.state === "error") {
      this.terminalizeRemoteDelegation(namespacedThreadId, "failed", null);
    }
  }

  // Snapshot reconciliation: after installing an authoritative thread
  private reconcileRemoteDelegationSnapshot(
    session: NodeSession,
    nextThreads: Map<string, AgentThread>,
  ): void {
    if (this.stopped || !this.db.open) return;
    const rows = this.db
      .prepare(
        `SELECT to_thread, created_at FROM messages
         WHERE remote_node_id = ? AND remote_message_id IS NULL
           AND trace_id LIKE 'del\\_%' ESCAPE '\\'
           AND status IN ('pending', 'seen')`,
      )
      .all(session.nodeId) as Array<{ to_thread: string; created_at: string }>;
    for (const row of rows) {
      const parsed = parseRemoteThreadId(row.to_thread);
      if (!parsed || parsed.node_id !== session.nodeId) continue;
      const next = nextThreads.get(parsed.thread_id);
      if (!next) {
        this.terminalizeRemoteDelegation(row.to_thread, "cancelled", null);
        continue;
      }
      if (next.state === "stopped" || next.state === "error") {
        this.terminalizeRemoteDelegation(
          row.to_thread,
          next.state === "error" ? "failed" : "cancelled",
          null,
        );
        continue;
      }
      if (next.state !== "idle") continue;
      const createdMs = Date.parse(row.created_at);
      if (Number.isFinite(createdMs) && Date.now() - createdMs >= snapshotIdleDelegationSettleMs()) {
        this.terminalizeRemoteDelegation(row.to_thread, "replied", null);
      }
    }
  }

  private async syncThreadSnapshot(session: NodeSession): Promise<boolean> {
    const attempt = ++session.snapshotAttempt;
    session.snapshotInstalled = false;
    try {
      const res = await this.fetchImpl(`${session.baseUrl}/api/federation/threads`, {
        signal: AbortSignal.timeout(snapshotTimeoutMs()),
        headers: { ...this.authHeaders(), Accept: "application/json" },
      });
      if (!res.ok) {
        logger.info(
          { nodeId: session.nodeId, status: res.status, attempt },
          "federation snapshot rejected",
        );
        return false;
      }
      const body = (await res.json()) as { threads?: AgentThread[]; seq?: unknown };
      if (attempt !== session.snapshotAttempt) return true;
      if (!session.abort || session.abort.signal.aborted) return false;
      logger.info(
        { nodeId: session.nodeId, threads: body.threads?.length ?? 0, seq: body.seq ?? 0, attempt },
        "federation snapshot installed",
      );
      const nextThreads = new Map<string, AgentThread>();
      for (const thread of body.threads ?? []) {
        nextThreads.set(thread.id, this.toRemoteThread(session, thread));
      }
      session.threads = nextThreads;
      if (typeof body.seq === "number" && body.seq > 0) {
        session.appliedSeq = body.seq;
      }
      session.snapshotInstalled = true;
      this.markSessionHealthy(session);
      publishLiveEvent({ type: "federation.updated", payload: { action: "node_synced", node_id: session.nodeId } });
      for (const thread of nextThreads.values()) {
        publishLiveEvent({
          type: "thread.updated",
          thread_id: thread.id,
          payload: { action: "remote_synced", thread },
        });
      }
      const backlog = session.pendingFrames.splice(0);
      for (const frame of backlog) {
        this.handleRemoteFrame(session, frame);
      }
      this.reconcileRemoteDelegationSnapshot(session, nextThreads);
      if (session.framesDropped) {
        session.framesDropped = false;
        void this.syncThreadSnapshot(session).then((ok) => {
          if (!ok) this.handleSnapshotFailure(session);
        });
      }
      return true;
    } catch (err) {
      logger.info(
        {
          nodeId: session.nodeId,
          attempt,
          message: err instanceof Error ? err.message : String(err),
        },
        "federation snapshot fetch failed",
      );
      return false;
    }
  }

  private async consumeEvents(
    session: NodeSession,
    opts: { onSubscribed?: () => void } = {},
  ): Promise<void> {
    if (this.stopped) return;
    session.abort?.abort();
    const abort = new AbortController();
    session.abort = abort;
    const handshake = new AbortController();
    const handshakeTimer = setTimeout(
      () => handshake.abort(new Error("federation sse handshake timeout")),
      sseHandshakeTimeoutMs(),
    );
    handshakeTimer.unref?.();
    try {
      const res = await this.fetchImpl(`${session.baseUrl}/api/federation/events`, {
        signal: AbortSignal.any([abort.signal, handshake.signal]),
        headers: { ...this.authHeaders(), Accept: "text/event-stream" },
      });
      clearTimeout(handshakeTimer);
      if (!res.ok || !res.body) {
        this.scheduleReconnect(session);
        return;
      }
      this.markSessionHealthy(session);
      opts.onSubscribed?.();
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        if (Buffer.byteLength(buffer, "utf8") > maxSseBufferBytes()) {
          this.markNodeDisconnected(session.nodeId, "sse frame overflow");
          return;
        }
        let sep = buffer.indexOf("\n\n");
        while (sep >= 0) {
          const frame = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          this.handleRemoteFrame(session, frame);
          sep = buffer.indexOf("\n\n");
        }
      }
      this.markNodeDisconnected(session.nodeId, "sse eof");
    } catch (err) {
      clearTimeout(handshakeTimer);
      if (abort.signal.aborted || this.stopped) return;
      logger.info(
        {
          nodeId: session.nodeId,
          message: err instanceof Error ? err.message : String(err),
          cause: err instanceof Error && err.cause ? String(err.cause) : undefined,
          code: (err as { code?: string }).code,
        },
        "federation sse dropped",
      );
      this.markNodeDisconnected(session.nodeId, "sse error");
    }
  }

  private handleRemoteFrame(session: NodeSession, frame: string): void {
    if (!session.snapshotInstalled) {
      session.pendingFrames.push(frame);
      if (session.pendingFrames.length > PENDING_FRAMES_LIMIT) {
        session.pendingFrames.shift();
        session.framesDropped = true;
      }
      return;
    }
    let envelope: {
      id?: unknown;
      type?: string;
      thread_id?: string | null;
      payload?: Record<string, unknown>;
    } | null = null;
    for (const line of frame.split("\n")) {
      if (!line.startsWith("data:")) continue;
      try {
        envelope = JSON.parse(line.slice(5).trim());
      } catch {
        return;
      }
    }
    if (!envelope?.type) return;
    const rawThreadId = typeof envelope.thread_id === "string" ? envelope.thread_id : null;
    switch (envelope.type) {
      case "thread.updated": {
        const action = envelope.payload?.action;
        if (action === "delegation_cancelled") {
          if (!rawThreadId || rawThreadId.startsWith("remote::")) return;
          if (
            typeof envelope?.id === "number" &&
            session.appliedSeq > 0 &&
            envelope.id <= session.appliedSeq
          ) {
            return;
          }
          this.terminalizeRemoteDelegation(
            remoteThreadId(session.nodeId, rawThreadId),
            "cancelled",
            null,
          );
          return;
        }
        if (
          action === "deleted" ||
          action === "presence_offline" ||
          action === "offline" ||
          action === "dismissed" ||
          action === "archived"
        ) {
          if (!rawThreadId || rawThreadId.startsWith("remote::")) return;
          if (
            typeof envelope?.id === "number" &&
            session.appliedSeq > 0 &&
            envelope.id <= session.appliedSeq
          ) {
            return;
          }
          if (action === "deleted" || action === "dismissed" || action === "archived") {
            this.terminalizeRemoteDelegation(
              remoteThreadId(session.nodeId, rawThreadId),
              "cancelled",
              null,
            );
          }
          const removed = session.threads.get(rawThreadId);
          if (!removed) return;
          if (
            (action === "offline" || action === "presence_offline") &&
            this.isPersistedRemoteThread(removed)
          ) {
            const updated = { ...removed, live: false };
            session.threads.set(rawThreadId, updated);
            if (typeof envelope?.id === "number" && envelope.id > session.appliedSeq) {
              session.appliedSeq = envelope.id;
            }
            publishLiveEvent({
              type: "thread.updated",
              thread_id: updated.id,
              payload: { action: "remote_updated", thread: updated },
            });
            return;
          }
          session.threads.delete(rawThreadId);
          publishLiveEvent({
            type: "thread.updated",
            thread_id: removed.id,
            payload: { action: "remote_removed", thread_id: removed.id, node_id: session.nodeId },
          });
          return;
        }
        const thread = envelope.payload?.thread as AgentThread | undefined;
        if (!thread?.id) return;
        if (thread.id.startsWith("remote::")) return;
        const prev = session.threads.get(thread.id);
        if (
          !prev &&
          typeof envelope?.id === "number" &&
          session.appliedSeq > 0 &&
          envelope.id <= session.appliedSeq
        ) {
          return;
        }
        const next = this.toRemoteThread(session, thread);
        const staleVsSnapshot =
          typeof envelope?.id === "number" &&
          session.appliedSeq > 0 &&
          envelope.id <= session.appliedSeq;
        if (!staleVsSnapshot) {
          this.maybeTerminalizeFromThreadUpsert(
            next.id,
            action,
            envelope.payload?.state,
            prev,
            next,
          );
        } else if (
          action === "turn_finished" ||
          action === "process_exited" ||
          action === "stopped"
        ) {
          logger.info(
            { threadId: next.id, action, frameSeq: envelope?.id, appliedSeq: session.appliedSeq },
            "terminal upsert older than the installed snapshot skipped",
          );
        }
        if (
          action !== "remote_disconnected" &&
          action !== "imported" &&
          action !== "archive_imported" &&
          (thread.archived === true || (thread.live === false && !this.isPersistedRemoteThread(thread)))
        ) {
          if (staleVsSnapshot) return;
          if (!prev) return;
          session.threads.delete(thread.id);
          if (thread.archived === true) {
            this.terminalizeRemoteDelegation(prev.id, "cancelled", null);
          }
          publishLiveEvent({
            type: "thread.updated",
            thread_id: prev.id,
            payload: { action: "remote_removed", thread_id: prev.id, node_id: session.nodeId },
          });
          return;
        }
        if (!next.lock && prev?.lock) next.lock = prev.lock;
        session.threads.set(thread.id, next);
        publishLiveEvent({
          type: "thread.updated",
          thread_id: remoteThreadId(session.nodeId, thread.id),
          payload: { action: "remote_updated", thread: next },
        });
        return;
      }
      case "session.lock_changed": {
        if (!rawThreadId) return;
        if (rawThreadId.startsWith("remote::")) return;
        const remote = session.threads.get(rawThreadId);
        const lock = (envelope.payload?.lock ?? undefined) as
          | AgentThread["lock"]
          | undefined;
        if (!remote) return;
        remote.lock = lock
          ? { ...lock, ...(lock.locked ? { source: "remote_federation" as const } : {}) }
          : undefined;
        remote.state = remote.lock?.locked ? "running" : remote.state === "running" ? "idle" : remote.state;
        publishLiveEvent({
          type: "session.lock_changed",
          thread_id: remote.id,
          payload: { lock: remote.lock },
        });
        return;
      }
      case "transcript.delta": {
        if (!rawThreadId || rawThreadId.startsWith("remote::")) return;
        const remote = session.threads.get(rawThreadId);
        if (!remote) return;
        publishLiveEvent({
          type: "transcript.delta",
          thread_id: remote.id,
          payload: envelope.payload ?? {},
          // Same storm protection as local deltas: live subscribers receive
          // the full payload, the replay ring buffer keeps nothing.
          transient: true,
        });
        return;
      }
      case "thread.event":
      case "approval.updated":
      case "thread.elicitation.requested":
      case "thread.elicitation.resolved":
      case "git.dirty": {
        if (!rawThreadId || rawThreadId.startsWith("remote::")) return;
        const namespacedId = remoteThreadId(session.nodeId, rawThreadId);
        if (envelope.type === "thread.event") {
          this.trackRemoteAgentText(namespacedId, envelope.payload ?? {});
          this.maybeTerminalizeFromThreadEvent(namespacedId, envelope.payload ?? {});
        }
        const rewrittenPayload = rewriteRemoteThreadPayload(
          envelope.payload ?? {},
          session.nodeId,
          rawThreadId,
          session.hostname,
        ) as Record<string, unknown>;
        publishLiveEvent({
          type: envelope.type,
          thread_id: namespacedId,
          payload: rewrittenPayload,
        });
        return;
      }
      case "peer.message": {
        const remoteMsg = envelope.payload?.message as
          | { id?: number; status?: string; reply?: string | null; replied_at?: string | null }
          | undefined;
        if (remoteMsg && typeof remoteMsg.id === "number") {
          syncMirroredRemoteMessage(this.db, session.nodeId, remoteMsg);
        }
        return;
      }
      default:
        return;
    }
  }

  getRemoteThreads(): AgentThread[] {
    const out: AgentThread[] = [];
    for (const session of this.sessions.values()) {
      out.push(...session.threads.values());
    }
    return out;
  }

  resolveRemoteThread(id: string): { session: NodeSession; thread: AgentThread } | null {
    const parsed = parseRemoteThreadId(id);
    if (!parsed) return null;
    const session = this.sessions.get(parsed.node_id);
    if (!session) return null;
    const thread = session.threads.get(parsed.thread_id);
    if (!thread) return null;
    return { session, thread };
  }

  async fetchRemoteTranscript(
    id: string,
    cursor: number,
    limit: number,
  ): Promise<ThreadTranscriptResponse | null> {
    const resolved = this.resolveRemoteThread(id);
    if (!resolved) return null;
    try {
      const res = await this.fetchImpl(
        `${resolved.session.baseUrl}/api/federation/threads/${encodeURIComponent(
          resolved.thread.remote_thread_id ?? id,
        )}/transcript?cursor=${cursor}&limit=${limit}`,
        {
          signal: AbortSignal.timeout(3000),
          headers: { ...this.authHeaders(), Accept: "application/json" },
        },
      );
      if (!res.ok) return null;
      const body = (await res.json()) as ThreadTranscriptResponse;
      return { ...body, thread_id: id };
    } catch {
      return null;
    }
  }

  async remoteTakeover(
    id: string,
    input: { prompt: string; mode?: TakeoverMode },
  ): Promise<
    | {
        ok: true;
        mode: TakeoverMode;
        thread: AgentThread;
        pid?: number | null;
        fallback?: TakeoverFallbackKind;
        fallback_reason?: string;
      }
    | { ok: false; status: number; reason: string; lock?: AgentThread["lock"] }
  > {
    const resolved = this.resolveRemoteThread(id);
    if (!resolved) return { ok: false, status: 404, reason: "remote thread not found" };
    try {
      const res = await this.fetchImpl(
        `${resolved.session.baseUrl}/api/federation/threads/${encodeURIComponent(
          resolved.thread.remote_thread_id ?? id,
        )}/takeover`,
        {
          method: "POST",
          signal: AbortSignal.timeout(15_000),
          headers: { ...this.authHeaders(), "Content-Type": "application/json" },
          body: JSON.stringify(input),
        },
      );
      const body = (await res.json()) as {
        ok?: boolean;
        mode?: TakeoverMode;
        thread?: AgentThread;
        pid?: number | null;
        fallback?: TakeoverFallbackKind;
        fallback_reason?: string;
        reason?: string;
        lock?: AgentThread["lock"];
      };
      if (!res.ok || !body.ok) {
        return {
          ok: false,
          status: res.status,
          reason: body.reason ?? `remote takeover failed (${res.status})`,
          ...(body.lock ? { lock: body.lock } : {}),
        };
      }
      const rawThread = body.thread ?? resolved.thread;
      const localId =
        body.thread?.id ?? parseRemoteThreadId(id)?.thread_id ?? rawThread.id;
      const remoteThread = this.toRemoteThread(resolved.session, { ...rawThread, id: localId });
      if (body.thread?.id) {
        resolved.session.threads.set(body.thread.id, remoteThread);
      }
      return {
        ok: true,
        mode: body.mode ?? input.mode ?? "resume_wait",
        thread: remoteThread,
        ...(body.pid !== undefined ? { pid: body.pid } : {}),
        ...(body.fallback ? { fallback: body.fallback } : {}),
        ...(body.fallback_reason ? { fallback_reason: body.fallback_reason } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        status: 502,
        reason: `远程节点不可达：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async fetchRemoteWorkspace(nodeId: string): Promise<RemoteNodeWorkspaceResponse | null> {
    const session = this.sessions.get(nodeId);
    if (!session) return null;
    if (!session.connected) {
      return {
        node_id: session.nodeId,
        hostname: session.hostname,
        connected: false,
        projects: [],
        cli_probes: [],
      };
    }
    try {
      const res = await this.fetchImpl(`${session.baseUrl}/api/federation/workspace`, {
        signal: AbortSignal.timeout(8000),
        headers: { ...this.authHeaders(), Accept: "application/json" },
      });
      if (!res.ok) {
        return {
          node_id: session.nodeId,
          hostname: session.hostname,
          connected: session.connected,
          projects: [],
          cli_probes: [],
        };
      }
      const body = (await res.json()) as Partial<RemoteNodeWorkspaceResponse>;
      return {
        node_id: session.nodeId,
        hostname: typeof body.hostname === "string" && body.hostname ? body.hostname : session.hostname,
        connected: true,
        projects: Array.isArray(body.projects) ? body.projects : [],
        cli_probes: Array.isArray(body.cli_probes) ? body.cli_probes : [],
      };
    } catch {
      return {
        node_id: session.nodeId,
        hostname: session.hostname,
        connected: false,
        projects: [],
        cli_probes: [],
      };
    }
  }

  async createRemoteThread(
    nodeId: string,
    input: Record<string, unknown>,
  ): Promise<
    | { ok: true; thread: AgentThread }
    | { ok: false; status: number; message: string }
  > {
    const session = this.sessions.get(nodeId);
    if (!session) {
      return { ok: false, status: 404, message: "未找到指定的远程节点" };
    }
    if (!session.connected) {
      return {
        ok: false,
        status: 503,
        message: `${session.hostname} 已断线，无法新建远程会话`,
      };
    }
    const forwardBody: Record<string, unknown> = { ...input };
    delete forwardBody.remote_node_id;
    try {
      const res = await this.fetchImpl(`${session.baseUrl}/api/federation/threads`, {
        method: "POST",
        signal: AbortSignal.timeout(30_000),
        headers: {
          ...this.authHeaders(),
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(forwardBody),
      });
      const text = await res.text();
      let body: Record<string, unknown> = {};
      if (text) {
        try {
          body = JSON.parse(text) as Record<string, unknown>;
        } catch {
          body = { message: text };
        }
      }
      if (!res.ok) {
        return {
          ok: false,
          status: res.status,
          message:
            (typeof body.message === "string" && body.message) ||
            (typeof body.error === "string" && body.error) ||
            `远程新建会话失败 (${res.status})`,
        };
      }
      const rawThread = body.thread as AgentThread | undefined;
      if (!rawThread?.id) {
        return { ok: false, status: 502, message: "远程节点未返回有效会话对象" };
      }
      const remoteThread = this.toRemoteThread(session, rawThread);
      session.threads.set(rawThread.id, remoteThread);
      publishLiveEvent({
        type: "thread.updated",
        thread_id: remoteThread.id,
        payload: { action: "remote_updated", thread: remoteThread },
      });
      return { ok: true, thread: remoteThread };
    } catch (err) {
      return {
        ok: false,
        status: 502,
        message: `远程节点不可达：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  // Browse the peer's archived CLI sessions (loopback console proxy).
  async fetchRemoteArchive(
    nodeId: string,
    queryString: string,
  ): Promise<
    | { ok: true; sessions: ArchivedSessionSummary[]; has_more: boolean }
    | { ok: false; status: number; message: string }
  > {
    const session = this.sessions.get(nodeId);
    if (!session) {
      return { ok: false, status: 404, message: "未找到指定的远程节点" };
    }
    if (!session.connected) {
      return { ok: false, status: 503, message: `${session.hostname} 已断线，无法读取会话归档` };
    }
    try {
      const res = await this.fetchImpl(`${session.baseUrl}/api/federation/archive${queryString}`, {
        signal: AbortSignal.timeout(15_000),
        headers: { ...this.authHeaders(), Accept: "application/json" },
      });
      if (!res.ok) {
        return { ok: false, status: res.status, message: `远程归档读取失败 (${res.status})` };
      }
      const body = (await res.json()) as { sessions?: ArchivedSessionSummary[]; has_more?: boolean };
      return {
        ok: true,
        sessions: Array.isArray(body.sessions) ? body.sessions : [],
        has_more: body.has_more === true,
      };
    } catch (err) {
      return {
        ok: false,
        status: 502,
        message: `远程节点不可达：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  // Import an archived session ON the peer, then cache the returned thread
  async importRemoteArchivedSession(
    nodeId: string,
    input: { runtime: RuntimeId; external_session_id: string; ensure_project?: boolean },
  ): Promise<
    { ok: true; thread: AgentThread } | { ok: false; status: number; message: string }
  > {
    const session = this.sessions.get(nodeId);
    if (!session) {
      return { ok: false, status: 404, message: "未找到指定的远程节点" };
    }
    if (!session.connected) {
      return { ok: false, status: 503, message: `${session.hostname} 已断线，无法导入会话` };
    }
    try {
      const res = await this.fetchImpl(`${session.baseUrl}/api/federation/archive/import`, {
        method: "POST",
        signal: AbortSignal.timeout(30_000),
        headers: {
          ...this.authHeaders(),
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(input),
      });
      const body = (await res.json().catch(() => ({}))) as {
        thread?: AgentThread;
        message?: string;
      };
      if (!res.ok) {
        return {
          ok: false,
          status: res.status,
          message: body.message || `远程导入会话失败 (${res.status})`,
        };
      }
      const rawThread = body.thread;
      if (
        typeof rawThread?.id !== "string" ||
        rawThread.id.length === 0 ||
        rawThread.id.startsWith("remote::")
      ) {
        return { ok: false, status: 502, message: "Invalid remote thread payload from peer" };
      }
      const remoteThread = this.toRemoteThread(session, rawThread);
      session.threads.set(rawThread.id, remoteThread);
      publishLiveEvent({
        type: "thread.updated",
        thread_id: remoteThread.id,
        payload: { action: "remote_updated", thread: remoteThread },
      });
      return { ok: true, thread: remoteThread };
    } catch (err) {
      return {
        ok: false,
        status: 502,
        message: `远程节点不可达：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async proxyRemoteThreadRequest(
    id: string,
    input: {
      method: string;
      subPath: string;
      queryString?: string;
      body?: unknown;
      contentType?: string;
    },
  ): Promise<{
    status: number;
    contentType: string;
    body: Buffer | Record<string, unknown> | unknown[] | string;
    isJson: boolean;
  }> {
    const parsed = parseRemoteThreadId(id);
    if (!parsed) {
      return {
        status: 404,
        contentType: "application/json; charset=utf-8",
        body: { code: "NOT_FOUND", message: "remote thread not found" },
        isJson: true,
      };
    }
    const verdict = isAllowedRemoteThreadSubpath(input.method, input.subPath);
    if (!verdict.allowed) {
      return {
        status: 400,
        contentType: "application/json; charset=utf-8",
        body: { code: "BAD_REQUEST", message: verdict.reason ?? "远程操作不被允许" },
        isJson: true,
      };
    }
    const rawQs = input.queryString ?? "";
    const forwardedPathParams = new URLSearchParams(
      rawQs.startsWith("?") ? rawQs.slice(1) : rawQs,
    ).getAll("path");
    if (forwardedPathParams.some((p) => isUnsafePathFragment(p))) {
      return {
        status: 400,
        contentType: "application/json; charset=utf-8",
        body: { code: "BAD_REQUEST", message: "非法的远程文件路径" },
        isJson: true,
      };
    }
    const session = this.sessions.get(parsed.node_id);
    if (!session) {
      return {
        status: 404,
        contentType: "application/json; charset=utf-8",
        body: { code: "NOT_FOUND", message: "远程节点不存在或已断开" },
        isJson: true,
      };
    }
    const upperMethod = input.method.toUpperCase();
    const cleanSubPath = input.subPath.replace(/\/+$/, "");
    if (!session.connected) {
      if (upperMethod === "GET" && cleanSubPath === "") {
        const cached = session.threads.get(parsed.thread_id);
        if (cached) {
          return {
            status: 200,
            contentType: "application/json; charset=utf-8",
            body: {
              thread: cached,
              runs: [],
              pending_approvals: [],
              checkpoints: [],
              queued_run_ids: [],
            },
            isJson: true,
          };
        }
      }
      return {
        status: 503,
        contentType: "application/json; charset=utf-8",
        body: {
          code: "REMOTE_DISCONNECTED",
          message: `${session.hostname} 已断线，只读锁定`,
        },
        isJson: true,
      };
    }

    const qs = input.queryString ?? "";
    const targetUrl = `${session.baseUrl}/api/federation/proxy/threads/${encodeURIComponent(
      parsed.thread_id,
    )}${cleanSubPath}${qs}`;
    const timeoutMs =
      upperMethod === "GET" && !cleanSubPath.startsWith("/git/") ? 12_000 : 30_000;
    const headers: Record<string, string> = {
      ...this.authHeaders(),
      Accept: "application/json, */*",
    };
    let forwardPayload: string | undefined;
    if (upperMethod !== "GET" && upperMethod !== "HEAD" && input.body !== undefined) {
      headers["Content-Type"] = input.contentType || "application/json";
      forwardPayload =
        typeof input.body === "string" ? input.body : JSON.stringify(input.body);
    }

    try {
      const res = await this.fetchImpl(targetUrl, {
        method: upperMethod,
        signal: AbortSignal.timeout(timeoutMs),
        headers,
        ...(forwardPayload !== undefined ? { body: forwardPayload } : {}),
      });
      const resContentType = res.headers.get("content-type") || "application/json; charset=utf-8";
      if (resContentType.includes("application/json")) {
        const text = await res.text();
        let parsedJson: unknown = {};
        if (text) {
          try {
            parsedJson = JSON.parse(text);
          } catch {
            return { status: res.status, contentType: "text/plain; charset=utf-8", body: text, isJson: false };
          }
        }
        const rewritten = rewriteRemoteThreadPayload(
          parsedJson,
          session.nodeId,
          parsed.thread_id,
          session.hostname,
        );
        if (res.ok && upperMethod === "DELETE" && cleanSubPath === "") {
          session.threads.delete(parsed.thread_id);
          publishLiveEvent({
            type: "thread.updated",
            thread_id: id,
            payload: { action: "deleted", thread_id: id, node_id: session.nodeId },
          });
        } else if (
          res.ok &&
          rewritten &&
          typeof rewritten === "object" &&
          !Array.isArray(rewritten) &&
          "thread" in rewritten
        ) {
          const maybeThread = (rewritten as { thread?: AgentThread }).thread;
          if (maybeThread?.id === id) {
            session.threads.set(parsed.thread_id, maybeThread);
          }
        }
        return {
          status: res.status,
          contentType: "application/json; charset=utf-8",
          body: rewritten as Record<string, unknown> | unknown[],
          isJson: true,
        };
      }
      const rawBuf = Buffer.from(await res.arrayBuffer());
      return {
        status: res.status,
        contentType: resContentType,
        body: rawBuf,
        isJson: false,
      };
    } catch (err) {
      return {
        status: 502,
        contentType: "application/json; charset=utf-8",
        body: {
          code: "REMOTE_UNREACHABLE",
          message: `远程节点不可达：${err instanceof Error ? err.message : String(err)}`,
        },
        isJson: true,
      };
    }
  }

  async forwardMeshCall(
    id: string,
    input: {
      from_thread: string;
      from_name?: string | null;
      from_host?: string | null;
      question: string;
      context?: string | null;
      trace_id?: string | null;
      hop_count?: number;
    },
  ): Promise<{
    ok: boolean;
    status: number;
    message: {
      id?: number;
      status?: string;
      reply?: string | null;
      replied_at?: string | null;
      trace_id?: string | null;
      hop_count?: number;
    } | null;
    delivered?: boolean;
    delivery_method?: string;
    reason?: string;
  }> {
    const parsed = parseRemoteThreadId(id);
    const session = parsed ? this.sessions.get(parsed.node_id) : null;
    if (!session || !parsed) {
      return { ok: false, status: 404, message: null, reason: "remote node not found" };
    }
    if (!session.connected) {
      return {
        ok: false,
        status: 503,
        message: null,
        reason: `远程节点「${session.hostname}」已断线`,
      };
    }
    try {
      const res = await this.fetchImpl(`${session.baseUrl}/api/federation/mesh/calls`, {
        method: "POST",
        signal: AbortSignal.timeout(10_000),
        headers: { ...this.authHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify({ ...input, to_thread: parsed.thread_id }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        message?: {
          id?: number;
          status?: string;
          reply?: string | null;
          replied_at?: string | null;
          trace_id?: string | null;
          hop_count?: number;
        } | string;
        delivered?: boolean;
        delivery_method?: string;
      };
      if (!res.ok) {
        return {
          ok: false,
          status: res.status,
          message: null,
          reason: typeof body.message === "string" ? body.message : `远程呼叫被拒绝 (${res.status})`,
        };
      }
      const msgObj =
        body.message && typeof body.message === "object" ? body.message : null;
      return {
        ok: true,
        status: res.status,
        message: msgObj,
        delivered: body.delivered,
        delivery_method: body.delivery_method,
      };
    } catch (err) {
      return {
        ok: false,
        status: 502,
        message: null,
        reason: `远程节点不可达：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async forwardMeshCallAction(
    nodeId: string,
    remoteMessageId: number,
    action: "approve" | "hangup",
    reason?: string,
  ): Promise<{
    ok: boolean;
    status: number;
    message: { id?: number; status?: string; reply?: string | null } | null;
    delivered?: boolean;
    delivery_method?: string;
    reason?: string;
  }> {
    const session = this.sessions.get(nodeId);
    if (!session) {
      return { ok: false, status: 404, message: null, reason: "remote node not found" };
    }
    if (!session.connected) {
      return {
        ok: false,
        status: 503,
        message: null,
        reason: `远程节点「${session.hostname}」已断线`,
      };
    }
    try {
      const res = await this.fetchImpl(
        `${session.baseUrl}/api/federation/mesh/calls/${remoteMessageId}/${action}`,
        {
          method: "POST",
          signal: AbortSignal.timeout(10_000),
          headers: { ...this.authHeaders(), "Content-Type": "application/json" },
          body: JSON.stringify(reason ? { reason } : {}),
        },
      );
      const body = (await res.json().catch(() => ({}))) as {
        message?: { id?: number; status?: string; reply?: string | null } | string;
        delivered?: boolean;
        delivery_method?: string;
      };
      if (!res.ok) {
        return {
          ok: false,
          status: res.status,
          message: null,
          reason:
            typeof body.message === "string"
              ? body.message
              : `远程通话操作失败 (${res.status})`,
        };
      }
      return {
        ok: true,
        status: res.status,
        message: body.message && typeof body.message === "object" ? body.message : null,
        delivered: body.delivered,
        delivery_method: body.delivery_method,
      };
    } catch (err) {
      return {
        ok: false,
        status: 502,
        message: null,
        reason: `远程节点不可达：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
}
