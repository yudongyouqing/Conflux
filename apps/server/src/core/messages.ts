import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import {
  WEB_CONSOLE_ID,
  WEB_CONSOLE_NAME,
  type ManagedDeliveryMode,
  type Message,
  type MessageStatus,
} from "@conflux/shared";
import { nowIso, type DB } from "./db.js";
import { getRuntimeSettings } from "./runtime-env.js";
import { getThread, heartbeatThread } from "./threads/store.js";
import { getThreadManager, type ThreadManager } from "./threads/executor.js";
import { failRoomTasksForMessage } from "./rooms.js";
import { publishLiveEvent } from "./event-bus.js";
import { parseRemoteThreadId } from "./federation/types.js";
import { getFederationAggregator } from "./federation/registry.js";

const LOCAL_HOST = hostname() || "localhost";

interface MessageRow {
  id: number;
  edge_id: number | null;
  from_thread: string;
  to_thread: string;
  question: string;
  context: string | null;
  reply: string | null;
  status: string;
  room_id: number | null;
  trace_id: string | null;
  hop_count: number;
  remote_node_id: string | null;
  remote_message_id: number | null;
  remote_from_name?: string | null;
  remote_from_host?: string | null;
  remote_to_name?: string | null;
  remote_to_host?: string | null;
  created_at: string;
  replied_at: string | null;
  from_name?: string | null;
  to_name?: string | null;
  from_host?: string | null;
  to_host?: string | null;
}

interface PendingRemoteUpdate {
  status: MessageStatus;
  reply: string | null;
  replied_at: string | null;
  expiresAt: number;
}

const PENDING_REMOTE_UPDATES_MAX = 64;
const PENDING_REMOTE_UPDATE_TTL_MS = 30_000;
const pendingRemoteMessageUpdates = new Map<string, PendingRemoteUpdate>();

function remoteMsgKey(nodeId: string, remoteMessageId: number): string {
  return `${nodeId}:${remoteMessageId}`;
}

function bufferRemoteMessageUpdate(
  nodeId: string,
  remoteMessageId: number,
  update: Omit<PendingRemoteUpdate, "expiresAt">,
): void {
  const now = Date.now();
  for (const [k, v] of pendingRemoteMessageUpdates.entries()) {
    if (v.expiresAt <= now) pendingRemoteMessageUpdates.delete(k);
  }
  while (pendingRemoteMessageUpdates.size >= PENDING_REMOTE_UPDATES_MAX) {
    const oldest = pendingRemoteMessageUpdates.keys().next().value;
    if (oldest === undefined) break;
    pendingRemoteMessageUpdates.delete(oldest);
  }
  pendingRemoteMessageUpdates.set(remoteMsgKey(nodeId, remoteMessageId), {
    ...update,
    expiresAt: now + PENDING_REMOTE_UPDATE_TTL_MS,
  });
}

function takeBufferedRemoteMessageUpdate(
  nodeId: string,
  remoteMessageId: number,
): PendingRemoteUpdate | null {
  const key = remoteMsgKey(nodeId, remoteMessageId);
  const entry = pendingRemoteMessageUpdates.get(key);
  if (!entry) return null;
  pendingRemoteMessageUpdates.delete(key);
  return entry.expiresAt > Date.now() ? entry : null;
}

const messageWaiters = new Map<number, Set<(msg: Message) => void>>();

function notifyMessageWaiters(msg: Message): void {
  const listeners = messageWaiters.get(msg.id);
  if (!listeners || listeners.size === 0) return;
  messageWaiters.delete(msg.id);
  for (const resolve of listeners) {
    try {
      resolve(msg);
    } catch {
      // ignore waiter errors
    }
  }
}

export function waitForMessageOutcome(
  db: DB,
  messageId: number,
  waitSeconds: number,
): Promise<{ message: Message; timed_out: boolean }> {
  const existing = getMessage(db, messageId);
  if (existing && (existing.status === "replied" || existing.status === "cancelled")) {
    return Promise.resolve({ message: existing, timed_out: false });
  }
  const boundedMs = Math.max(1, Math.min(waitSeconds, 60)) * 1000;
  return new Promise((resolve) => {
    let settled = false;
    const onResolved = (msg: Message) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ message: msg, timed_out: false });
    };
    let set = messageWaiters.get(messageId);
    if (!set) {
      set = new Set();
      messageWaiters.set(messageId, set);
    }
    set.add(onResolved);

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      messageWaiters.get(messageId)?.delete(onResolved);
      if (messageWaiters.get(messageId)?.size === 0) {
        messageWaiters.delete(messageId);
      }
      const latest = getMessage(db, messageId) ?? existing!;
      resolve({ message: latest, timed_out: true });
    }, boundedMs);
    timer.unref?.();
  });
}

function toMessage(row: MessageRow): Message {
  return {
    id: row.id,
    edge_id: row.edge_id,
    from_session: row.from_thread,
    to_session: row.to_thread,
    ...(row.from_name ? { from_name: row.from_name } : {}),
    ...(row.to_name ? { to_name: row.to_name } : {}),
    ...(row.from_host ? { from_host: row.from_host } : {}),
    ...(row.to_host ? { to_host: row.to_host } : {}),
    question: row.question,
    context: row.context ?? null,
    reply: row.reply,
    status: row.status as Message["status"],
    room_id: row.room_id,
    trace_id: row.trace_id ?? null,
    hop_count: row.hop_count ?? 0,
    ...(row.remote_node_id ? { remote_node_id: row.remote_node_id } : {}),
    ...(row.remote_message_id != null ? { remote_message_id: row.remote_message_id } : {}),
    created_at: row.created_at,
    replied_at: row.replied_at,
  };
}

function displayNameFor(db: DB, id: string): string {
  if (id === WEB_CONSOLE_ID) return WEB_CONSOLE_NAME;
  return getThread(db, id)?.name ?? id.slice(0, 8);
}

/**
 * Autonomous cross-agent loop guardrail:
 *  - Human (`web-console`) initiates at hop 0 and is exempt from cooldown.
 *  - Agent-to-agent calls inherit upstream trace_id + hop depth + 1, capped at `max_autonomous_hops` (default 5).
 *  - Repeated calls between the exact same pair within `pair_cooldown_ms` are blocked with 429.
 */
export function enforceAutonomousGuardrails(
  db: DB,
  fromThread: string,
  toThread: string,
  explicitHopCount?: number,
): number {
  return resolveCallTraceAndHop(db, fromThread, toThread, explicitHopCount).hopCount;
}

function resolveCallTraceAndHop(
  db: DB,
  fromThread: string,
  toThread: string,
  explicitHopCount?: number,
  explicitTraceId?: string | null,
): { hopCount: number; traceId: string } {
  if (fromThread === WEB_CONSOLE_ID) {
    return { hopCount: 0, traceId: explicitTraceId?.trim() || `tr_${randomUUID().slice(0, 8)}` };
  }
  const settings = getRuntimeSettings(db);
  const recentCutoff = new Date(Date.now() - 5 * 60_000).toISOString();
  const upstream = db
    .prepare(
      `SELECT hop_count, trace_id FROM messages
       WHERE to_thread = ? AND created_at >= ? AND status != 'cancelled'
       ORDER BY id DESC LIMIT 1`,
    )
    .get(fromThread, recentCutoff) as { hop_count: number; trace_id: string | null } | undefined;

  const nextHop =
    typeof explicitHopCount === "number" && Number.isFinite(explicitHopCount)
      ? explicitHopCount
      : (upstream?.hop_count ?? 0) + 1;
  const traceId =
    explicitTraceId?.trim() || upstream?.trace_id?.trim() || `tr_${randomUUID().slice(0, 8)}`;

  if (nextHop > settings.max_autonomous_hops) {
    throw Object.assign(
      new Error(
        `自主协作跳数已达上限（${nextHop} > ${settings.max_autonomous_hops}），已自动暂停以防死循环，请由人工介入确认`,
      ),
      { statusCode: 429 },
    );
  }

  if (settings.pair_cooldown_ms > 0) {
    const lastPair = db
      .prepare(
        `SELECT created_at FROM messages
         WHERE ((from_thread = ? AND to_thread = ?) OR (from_thread = ? AND to_thread = ?))
           AND status != 'cancelled'
         ORDER BY id DESC LIMIT 1`,
      )
      .get(fromThread, toThread, toThread, fromThread) as { created_at: string } | undefined;
    if (lastPair) {
      const elapsed = Date.now() - Date.parse(lastPair.created_at);
      if (Number.isFinite(elapsed) && elapsed >= 0 && elapsed < settings.pair_cooldown_ms) {
        throw Object.assign(
          new Error(
            `同对 Agent 自主互调触发冷却护栏（距上次仅 ${elapsed}ms < ${settings.pair_cooldown_ms}ms），请稍后再试`,
          ),
          { statusCode: 429 },
        );
      }
    }
  }
  return { hopCount: nextHop, traceId };
}

const SELECT_MESSAGE_SQL = `
  SELECT m.*,
    COALESCE(tf.name, m.remote_from_name, CASE WHEN m.from_thread = ? THEN ? ELSE NULL END) AS from_name,
    COALESCE(tt.name, m.remote_to_name, CASE WHEN m.to_thread = ? THEN ? ELSE NULL END) AS to_name,
    COALESCE(tf.host, m.remote_from_host) AS from_host,
    COALESCE(tt.host, m.remote_to_host) AS to_host
  FROM messages m
  LEFT JOIN agent_threads tf ON tf.id = m.from_thread
  LEFT JOIN agent_threads tt ON tt.id = m.to_thread
`;

export function getMessage(db: DB, id: number): Message | null {
  const row = db
    .prepare(`${SELECT_MESSAGE_SQL} WHERE m.id = ?`)
    .get(WEB_CONSOLE_ID, WEB_CONSOLE_NAME, WEB_CONSOLE_ID, WEB_CONSOLE_NAME, id) as
    | MessageRow
    | undefined;
  return row ? toMessage(row) : null;
}

export function listMessages(
  db: DB,
  opts: {
    from?: string;
    to?: string;
    room_id?: number;
    status?: string;
    statuses?: string[];
    limit?: number;
  } = {},
): Message[] {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (opts.from) {
    clauses.push("m.from_thread = ?");
    params.push(opts.from);
  }
  if (opts.to) {
    clauses.push("m.to_thread = ?");
    params.push(opts.to);
  }
  if (opts.room_id !== undefined) {
    clauses.push("m.room_id = ?");
    params.push(opts.room_id);
  }
  if (opts.status) {
    clauses.push("m.status = ?");
    params.push(opts.status);
  }
  if (opts.statuses && opts.statuses.length > 0) {
    clauses.push(`m.status IN (${opts.statuses.map(() => "?").join(",")})`);
    params.push(...opts.statuses);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const limit = Math.max(1, Math.min(opts.limit ?? 100, 500));
  const order = opts.room_id !== undefined ? "ORDER BY m.id ASC" : "ORDER BY m.id DESC";
  const rows = db
    .prepare(`${SELECT_MESSAGE_SQL} ${where} ${order} LIMIT ?`)
    .all(WEB_CONSOLE_ID, WEB_CONSOLE_NAME, WEB_CONSOLE_ID, WEB_CONSOLE_NAME, ...params, limit) as MessageRow[];
  return rows.map(toMessage);
}

export function checkInbox(db: DB, threadId: string): Message[] {
  heartbeatThread(db, threadId);
  const rows = db
    .prepare(
      `${SELECT_MESSAGE_SQL}
       WHERE m.to_thread = ? AND m.status IN ('pending', 'seen')
       ORDER BY m.id ASC`,
    )
    .all(WEB_CONSOLE_ID, WEB_CONSOLE_NAME, WEB_CONSOLE_ID, WEB_CONSOLE_NAME, threadId) as MessageRow[];
  if (rows.length > 0) {
    db.prepare(`UPDATE messages SET status = 'seen' WHERE to_thread = ? AND status = 'pending'`).run(
      threadId,
    );
  }
  return rows.map(toMessage);
}

async function dispatchToManagedIfApplicable(
  db: DB,
  msg: Message,
  deliveryMode: ManagedDeliveryMode = "queue",
  explicitManager?: ThreadManager | null,
): Promise<{ delivered: boolean; delivery_method: string }> {
  const target = getThread(db, msg.to_session);
  if (!target) {
    return { delivered: false, delivery_method: "missing-target" };
  }
  const manager = explicitManager ?? getThreadManager();
  if (target.kind === "managed" && manager) {
    const senderLabel = displayNameFor(db, msg.from_session);
    const fullPrompt = msg.context?.trim()
      ? `${msg.question}\n\n---\n[附带上下文 / Diff]\n${msg.context.trim()}`
      : msg.question;
    const { steered } = await manager.enqueuePrompt(target.id, {
      prompt: fullPrompt,
      messageId: msg.id,
      roomId: msg.room_id ?? null,
      deliveryMode,
      senderLabel,
    });
    return {
      delivered: true,
      delivery_method: steered
        ? `managed-${target.runtime}:steered`
        : `managed-${target.runtime}:${target.id}`,
    };
  }
  return {
    delivered: false,
    delivery_method: target.kind === "external" ? "external-mcp-inbox" : "queued",
  };
}

/**
 * Send a cross-thread question, enforce autonomous loop guardrails + target
 * incoming-call policy (auto / ask / dnd — never blocking outbound calls),
 * update the live communication graph edge, broadcast SSE, and dispatch.
 */
export async function askThread(
  db: DB,
  input: {
    from_thread: string;
    to_thread: string;
    question: string;
    context?: string | null;
    room_id?: number | null;
    delivery_mode?: ManagedDeliveryMode;
    hop_count?: number;
    trace_id?: string | null;
    from_name?: string | null;
    from_host?: string | null;
    threadManager?: ThreadManager | null;
  },
): Promise<{
  message: Message;
  delivered: boolean;
  delivery_method: string;
}> {
  if (input.from_thread === input.to_thread) {
    throw Object.assign(new Error("cannot ask yourself"), { statusCode: 400 });
  }
  const question = input.question?.trim();
  if (!question) {
    throw Object.assign(new Error("question is required"), { statusCode: 400 });
  }

  // Cross-machine federation target (`remote::<nodeId>::<rawThreadId>`):
  // enforce local loop guardrails, forward to the owning peer, and persist a
  // local mirrored message + edge so `/graph`, `/mesh/calls`, and `ask_peer`
  // waiters track the live cross-machine dataflow uniformly.
  if (input.to_thread.startsWith("remote::")) {
    const parsedRemote = parseRemoteThreadId(input.to_thread);
    if (!parsedRemote) {
      throw Object.assign(new Error(`invalid remote thread id: ${input.to_thread}`), {
        statusCode: 400,
      });
    }
    const aggregator = getFederationAggregator(db);
    if (!aggregator) {
      throw Object.assign(new Error("联邦服务未启用，无法发起跨机呼叫"), { statusCode: 503 });
    }
    const resolved = aggregator.resolveRemoteThread(input.to_thread);
    if (!resolved) {
      throw Object.assign(new Error(`remote target thread not found: ${input.to_thread}`), {
        statusCode: 404,
      });
    }
    if (!resolved.session.connected) {
      throw Object.assign(
        new Error(`远程节点「${resolved.session.hostname}」已断线，无法发起跨机呼叫`),
        { statusCode: 503 },
      );
    }
    if (
      input.from_thread !== WEB_CONSOLE_ID &&
      resolved.thread.incoming_call_mode === "dnd"
    ) {
      throw Object.assign(
        new Error(`远程节点「${resolved.thread.name}」当前处于免打扰（DND）状态，已拒绝来电`),
        { statusCode: 403 },
      );
    }
    const { hopCount, traceId } = resolveCallTraceAndHop(
      db,
      input.from_thread,
      input.to_thread,
      input.hop_count,
      input.trace_id,
    );
    const localSender =
      input.from_thread === WEB_CONSOLE_ID ? null : getThread(db, input.from_thread);
    const senderName =
      input.from_name?.trim() ||
      (input.from_thread === WEB_CONSOLE_ID ? WEB_CONSOLE_NAME : localSender?.name || input.from_thread.slice(0, 8));
    const senderHost = input.from_host?.trim() || localSender?.host || LOCAL_HOST;
    const contextText = input.context?.trim() || null;

    const forwarded = await aggregator.forwardMeshCall(input.to_thread, {
      from_thread: input.from_thread,
      from_name: senderName,
      from_host: senderHost,
      question,
      context: contextText,
      trace_id: traceId,
      hop_count: hopCount,
    });
    if (!forwarded.ok) {
      throw Object.assign(
        new Error(forwarded.reason || "远程呼叫转发失败"),
        { statusCode: forwarded.status || 502 },
      );
    }

    const remoteMsg = forwarded.message;
    const remoteMsgId = typeof remoteMsg?.id === "number" ? remoteMsg.id : null;
    const buffered =
      remoteMsgId != null
        ? takeBufferedRemoteMessageUpdate(parsedRemote.node_id, remoteMsgId)
        : null;
    const finalStatus: MessageStatus =
      buffered?.status ??
      (typeof remoteMsg?.status === "string" ? (remoteMsg.status as MessageStatus) : "pending");
    const finalReply = buffered?.reply ?? (typeof remoteMsg?.reply === "string" ? remoteMsg.reply : null);
    const finalRepliedAt =
      buffered?.replied_at ??
      (typeof remoteMsg?.replied_at === "string" ? remoteMsg.replied_at : null);

    const localMsg = db
      .transaction(() => {
        const now = nowIso();
        db.prepare(
          `INSERT INTO edges (from_thread, to_thread, weight, last_interact_at)
           VALUES (?, ?, 1, ?)
           ON CONFLICT(from_thread, to_thread)
           DO UPDATE SET weight = weight + 1, last_interact_at = excluded.last_interact_at`,
        ).run(input.from_thread, input.to_thread, now);
        const edgeRow = db
          .prepare(`SELECT rowid AS id FROM edges WHERE from_thread = ? AND to_thread = ?`)
          .get(input.from_thread, input.to_thread) as { id: number };
        const res = db
          .prepare(
            `INSERT INTO messages
             (edge_id, from_thread, to_thread, question, context, reply, status, room_id, trace_id, hop_count,
              remote_node_id, remote_message_id, remote_from_name, remote_from_host, remote_to_name, remote_to_host,
              created_at, replied_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            edgeRow.id,
            input.from_thread,
            input.to_thread,
            question,
            contextText,
            finalReply,
            finalStatus,
            input.room_id ?? null,
            (typeof remoteMsg?.trace_id === "string" ? remoteMsg.trace_id : null) ?? traceId,
            typeof remoteMsg?.hop_count === "number" ? remoteMsg.hop_count : hopCount,
            parsedRemote.node_id,
            remoteMsgId,
            senderName,
            senderHost,
            resolved.thread.name,
            resolved.thread.host || resolved.session.hostname,
            now,
            finalRepliedAt,
          );
        const msgId = Number(res.lastInsertRowid);
        db.prepare(`UPDATE edges SET last_message_id = ? WHERE rowid = ?`).run(msgId, edgeRow.id);
        return getMessage(db, msgId)!;
      })
      .immediate();

    publishLiveEvent({
      type: "peer.message",
      project_id: localSender?.project_id ?? null,
      thread_id: input.to_thread,
      room_id: input.room_id ?? null,
      payload: {
        phase:
          localMsg.status === "awaiting_approval"
            ? "awaiting_approval"
            : localMsg.status === "replied"
              ? "replied"
              : "asked",
        message: localMsg,
      },
    });
    if (localMsg.status === "replied" || localMsg.status === "cancelled") {
      notifyMessageWaiters(localMsg);
    }
    return {
      message: localMsg,
      delivered: forwarded.delivered ?? finalStatus !== "awaiting_approval",
      delivery_method: forwarded.delivery_method || `remote-federation:${parsedRemote.node_id}`,
    };
  }

  const target = getThread(db, input.to_thread);
  if (!target) {
    throw Object.assign(new Error(`target thread not found: ${input.to_thread}`), { statusCode: 404 });
  }

  // Incoming-call policy governs incoming peer calls only; outbound calls are never blocked.
  if (input.from_thread !== WEB_CONSOLE_ID && target.incoming_call_mode === "dnd") {
    throw Object.assign(
      new Error(`节点「${target.name}」当前处于免打扰（DND）状态，已拒绝来电`),
      { statusCode: 403 },
    );
  }

  const { hopCount, traceId } = resolveCallTraceAndHop(
    db,
    input.from_thread,
    input.to_thread,
    input.hop_count,
    input.trace_id,
  );
  const needsHumanApproval =
    input.from_thread !== WEB_CONSOLE_ID && target.incoming_call_mode === "ask";
  const initialStatus = needsHumanApproval ? "awaiting_approval" : "pending";
  const contextText = input.context?.trim() || null;
  const remoteFromName = input.from_name?.trim() || null;
  const remoteFromHost = input.from_host?.trim() || null;

  const msg = db
    .transaction(() => {
      const now = nowIso();
      db.prepare(
        `INSERT INTO edges (from_thread, to_thread, weight, last_interact_at)
         VALUES (?, ?, 1, ?)
         ON CONFLICT(from_thread, to_thread)
         DO UPDATE SET weight = weight + 1, last_interact_at = excluded.last_interact_at`,
      ).run(input.from_thread, input.to_thread, now);
      const edgeRow = db
        .prepare(`SELECT rowid AS id FROM edges WHERE from_thread = ? AND to_thread = ?`)
        .get(input.from_thread, input.to_thread) as { id: number };
      const res = db
        .prepare(
          `INSERT INTO messages
           (edge_id, from_thread, to_thread, question, context, status, room_id, trace_id, hop_count,
            remote_from_name, remote_from_host, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          edgeRow.id,
          input.from_thread,
          input.to_thread,
          question,
          contextText,
          initialStatus,
          input.room_id ?? null,
          traceId,
          hopCount,
          remoteFromName,
          remoteFromHost,
          now,
        );
      const msgId = Number(res.lastInsertRowid);
      db.prepare(`UPDATE edges SET last_message_id = ? WHERE rowid = ?`).run(msgId, edgeRow.id);
      return getMessage(db, msgId)!;
    })
    .immediate();

  publishLiveEvent({
    type: "peer.message",
    project_id: target.project_id,
    thread_id: target.id,
    room_id: input.room_id ?? null,
    payload: { phase: needsHumanApproval ? "awaiting_approval" : "asked", message: msg },
  });

  if (input.room_id) {
    publishLiveEvent({
      type: "room.message",
      project_id: target.project_id,
      thread_id: target.id,
      room_id: input.room_id,
      payload: { phase: "asked", message: msg },
    });
  }

  if (needsHumanApproval) {
    return {
      message: msg,
      delivered: false,
      delivery_method: "awaiting-human-approval",
    };
  }

  const dispatched = await dispatchToManagedIfApplicable(
    db,
    msg,
    input.delivery_mode ?? "queue",
    input.threadManager,
  );
  return {
    message: msg,
    ...dispatched,
  };
}

/**
 * Sync an incoming remote `peer.message` SSE update back onto the local
 * mirrored message & edge row, waking any `ask_peer(wait_seconds)` caller.
 */
export function syncMirroredRemoteMessage(
  db: DB,
  remoteNodeId: string,
  remoteMsg: {
    id?: number;
    status?: string;
    reply?: string | null;
    replied_at?: string | null;
  },
): Message | null {
  if (typeof remoteMsg?.id !== "number" || !Number.isInteger(remoteMsg.id)) return null;
  const status = (remoteMsg.status as MessageStatus | undefined) ?? "pending";
  const reply = typeof remoteMsg.reply === "string" ? remoteMsg.reply : null;
  const repliedAt = typeof remoteMsg.replied_at === "string" ? remoteMsg.replied_at : null;

  const existing = db
    .prepare(
      `SELECT id, edge_id, status, reply, replied_at FROM messages
       WHERE remote_node_id = ? AND remote_message_id = ?
       ORDER BY id DESC LIMIT 1`,
    )
    .get(remoteNodeId, remoteMsg.id) as
    | { id: number; edge_id: number | null; status: string; reply: string | null; replied_at: string | null }
    | undefined;

  if (!existing) {
    bufferRemoteMessageUpdate(remoteNodeId, remoteMsg.id, {
      status,
      reply,
      replied_at: repliedAt,
    });
    return null;
  }

  if (
    existing.status === status &&
    existing.reply === reply &&
    existing.replied_at === repliedAt
  ) {
    return getMessage(db, existing.id);
  }

  const now = nowIso();
  db.prepare(
    `UPDATE messages
     SET status = ?, reply = COALESCE(?, reply), replied_at = COALESCE(?, replied_at)
     WHERE id = ?`,
  ).run(status, reply, repliedAt ?? (status === "replied" || status === "cancelled" ? now : null), existing.id);
  if (existing.edge_id != null) {
    db.prepare(`UPDATE edges SET last_interact_at = ? WHERE rowid = ?`).run(now, existing.edge_id);
  }

  const updated = getMessage(db, existing.id);
  if (!updated) return null;

  if (updated.status === "replied" || updated.status === "cancelled") {
    notifyMessageWaiters(updated);
  }
  const phase =
    updated.status === "replied"
      ? "replied"
      : updated.status === "cancelled"
        ? "cancelled"
        : updated.status === "awaiting_approval"
          ? "awaiting_approval"
          : "approved";
  publishLiveEvent({
    type: "peer.message",
    thread_id: updated.to_session,
    room_id: updated.room_id,
    payload: { phase, message: updated },
  });
  return updated;
}

/**
 * Record an orchestrator -> remote delegated worker edge + initial message so
 * `/graph` immediately links the local caller to the remote delegated worker.
 */
export function recordRemoteDelegationEdge(
  db: DB,
  input: {
    from_thread: string;
    to_thread: string;
    remote_node_id: string;
    remote_to_name: string;
    remote_to_host: string;
    brief: string;
  },
): Message {
  const localSender =
    input.from_thread === WEB_CONSOLE_ID ? null : getThread(db, input.from_thread);
  const msg = db
    .transaction(() => {
      const now = nowIso();
      db.prepare(
        `INSERT INTO edges (from_thread, to_thread, weight, last_interact_at)
         VALUES (?, ?, 1, ?)
         ON CONFLICT(from_thread, to_thread)
         DO UPDATE SET weight = weight + 1, last_interact_at = excluded.last_interact_at`,
      ).run(input.from_thread, input.to_thread, now);
      const edgeRow = db
        .prepare(`SELECT rowid AS id FROM edges WHERE from_thread = ? AND to_thread = ?`)
        .get(input.from_thread, input.to_thread) as { id: number };
      const res = db
        .prepare(
          `INSERT INTO messages
           (edge_id, from_thread, to_thread, question, status, trace_id, hop_count,
            remote_node_id, remote_to_name, remote_to_host, created_at)
           VALUES (?, ?, ?, ?, 'pending', ?, 0, ?, ?, ?, ?)`,
        )
        .run(
          edgeRow.id,
          input.from_thread,
          input.to_thread,
          input.brief.slice(0, 4000),
          `del_${randomUUID().slice(0, 8)}`,
          input.remote_node_id,
          input.remote_to_name,
          input.remote_to_host,
          now,
        );
      const msgId = Number(res.lastInsertRowid);
      db.prepare(`UPDATE edges SET last_message_id = ? WHERE rowid = ?`).run(msgId, edgeRow.id);
      return getMessage(db, msgId)!;
    })
    .immediate();

  publishLiveEvent({
    type: "peer.message",
    project_id: localSender?.project_id ?? null,
    thread_id: input.to_thread,
    payload: { phase: "asked", message: msg },
  });
  // The remote worker's terminal signal can win the race against this local
  // insert (a fast remote turn settles while the create-response is still in
  // flight): consume the aggregator's buffered verdict so the fresh edge can
  // never strand as permanently pending. The optional call keeps older
  // aggregator shapes (and test seams) that predate the verdict buffer.
  const verdict = getFederationAggregator(db)?.takeRemoteDelegationVerdict?.(input.to_thread);
  if (verdict) {
    terminalizeRemoteDelegationMessages(db, input.to_thread, {
      status: verdict.status,
      reply: verdict.reply,
    });
  }
  return msg;
}

/**
 * Terminal outcome of a remote delegation edge — the contract between the
 * federation aggregator (which produces verdicts from remote lifecycle
 * signals) and `terminalizeRemoteDelegationMessages` (which persists them).
 */
export type RemoteDelegationStatus = "replied" | "failed" | "cancelled";

/** Concise fallback reply for a remote delegation edge that settles without a worker summary. */
function remoteDelegationFallbackReply(status: RemoteDelegationStatus): string {
  if (status === "failed") return "远程委派任务失败：未知错误";
  if (status === "cancelled") return "远程委派任务已取消";
  return "（远程委派任务完成，无文本输出）";
}

/**
 * Terminalize the local `pending`/`seen` remote delegation edges pointing at
 * `toThread` (`remote::<node>::<worker>`) once that remote worker completed,
 * stopped, or failed. Matches ONLY message rows created by
 * `recordRemoteDelegationEdge` (`remote_node_id` set, `remote_message_id`
 * NULL, `del_*` trace), so regular cross-machine `ask_peer` mirrors — which
 * carry the peer's own message id and settle via `syncMirroredRemoteMessage`
 * — and any already-terminal row are never touched. A failed outcome persists
 * as `replied` with a failure summary, exactly like the local
 * `terminalizeDelegationMessage` flow (`failed` is not a legal MessageStatus
 * anywhere in the UI).
 */
export function terminalizeRemoteDelegationMessages(
  db: DB,
  toThread: string,
  input: { status: RemoteDelegationStatus; reply?: string | null },
): Message[] {
  const trimmedReply = typeof input.reply === "string" ? input.reply.trim() : "";
  const reply = trimmedReply ? trimmedReply.slice(0, 2000) : remoteDelegationFallbackReply(input.status);
  const msgStatus: Message["status"] = input.status === "cancelled" ? "cancelled" : "replied";
  const now = nowIso();
  const rows = db
    .prepare(
      `SELECT id, edge_id FROM messages
       WHERE to_thread = ? AND remote_node_id IS NOT NULL AND remote_message_id IS NULL
         AND trace_id LIKE 'del\\_%' ESCAPE '\\'
         AND status IN ('pending', 'seen')`,
    )
    .all(toThread) as Array<{ id: number; edge_id: number | null }>;
  if (rows.length === 0) return [];

  const settled: Message[] = [];
  db.transaction(() => {
    const settle = db.prepare(
      `UPDATE messages SET status = ?, reply = ?, replied_at = ?
       WHERE id = ? AND status IN ('pending', 'seen')`,
    );
    const touchEdge = db.prepare(`UPDATE edges SET last_interact_at = ? WHERE rowid = ?`);
    for (const row of rows) {
      const res = settle.run(msgStatus, reply, now, row.id);
      if (res.changes === 0) continue;
      const updated = getMessage(db, row.id);
      if (!updated) continue;
      if (row.edge_id != null) touchEdge.run(now, row.edge_id);
      settled.push(updated);
    }
  }).immediate();

  for (const updated of settled) {
    notifyMessageWaiters(updated);
    const sender =
      updated.from_session === WEB_CONSOLE_ID ? null : getThread(db, updated.from_session);
    publishLiveEvent({
      type: "peer.message",
      project_id: sender?.project_id ?? null,
      thread_id: toThread,
      room_id: updated.room_id,
      payload: { phase: msgStatus, message: updated },
    });
  }
  return settled;
}

export async function approvePendingCall(
  db: DB,
  messageId: number,
  opts: { threadManager?: ThreadManager | null } = {},
): Promise<{ message: Message; delivered: boolean; delivery_method: string }> {
  const existing = getMessage(db, messageId);
  if (!existing) throw Object.assign(new Error("message not found"), { statusCode: 404 });
  if (existing.status !== "awaiting_approval") {
    throw Object.assign(new Error(`call is not awaiting approval (status=${existing.status})`), {
      statusCode: 409,
    });
  }
  if (existing.remote_node_id && existing.remote_message_id != null) {
    const aggregator = getFederationAggregator(db);
    if (!aggregator) {
      throw Object.assign(new Error("联邦服务未启用，无法放行远程来电"), { statusCode: 503 });
    }
    const forwarded = await aggregator.forwardMeshCallAction(
      existing.remote_node_id,
      existing.remote_message_id,
      "approve",
    );
    if (!forwarded.ok) {
      throw Object.assign(
        new Error(forwarded.reason || "远程来电放行失败"),
        { statusCode: forwarded.status || 502 },
      );
    }
    const nextStatus =
      typeof forwarded.message?.status === "string"
        ? (forwarded.message.status as MessageStatus)
        : "pending";
    db.prepare(`UPDATE messages SET status = ? WHERE id = ? AND status = 'awaiting_approval'`).run(
      nextStatus,
      messageId,
    );
    const updated = getMessage(db, messageId)!;
    publishLiveEvent({
      type: "peer.message",
      thread_id: updated.to_session,
      payload: { phase: "approved", message: updated },
    });
    return {
      message: updated,
      delivered: forwarded.delivered ?? true,
      delivery_method: forwarded.delivery_method || `remote-federation:${existing.remote_node_id}`,
    };
  }
  db.prepare(`UPDATE messages SET status = 'pending' WHERE id = ? AND status = 'awaiting_approval'`).run(
    messageId,
  );
  const updated = getMessage(db, messageId)!;
  const target = getThread(db, updated.to_session);
  publishLiveEvent({
    type: "peer.message",
    project_id: target?.project_id ?? null,
    thread_id: updated.to_session,
    payload: { phase: "approved", message: updated },
  });
  const dispatched = await dispatchToManagedIfApplicable(db, updated, "queue", opts.threadManager);
  return { message: updated, ...dispatched };
}

export async function hangupCallAsync(
  db: DB,
  messageId: number,
  reason = "已由用户手动挂断",
): Promise<Message> {
  const existing = getMessage(db, messageId);
  if (!existing) throw Object.assign(new Error("message not found"), { statusCode: 404 });
  if (existing.remote_node_id && existing.remote_message_id != null) {
    const aggregator = getFederationAggregator(db);
    if (aggregator) {
      // Best-effort remote cancellation: even if the peer is already offline,
      // cancel locally so the user can always clear a stuck cross-machine call.
      await aggregator
        .forwardMeshCallAction(existing.remote_node_id, existing.remote_message_id, "hangup", reason)
        .catch(() => {});
    }
  }
  return hangupCall(db, messageId, reason);
}

export function hangupCall(db: DB, messageId: number, reason = "已由用户手动挂断"): Message {
  const existing = getMessage(db, messageId);
  if (!existing) throw Object.assign(new Error("message not found"), { statusCode: 404 });
  if (existing.status === "replied" || existing.status === "cancelled") {
    return existing;
  }
  db.prepare(
    `UPDATE messages SET status = 'cancelled', reply = COALESCE(reply, ?), replied_at = ? WHERE id = ?`,
  ).run(reason, nowIso(), messageId);
  const updated = getMessage(db, messageId)!;
  // The call can never complete now: fail room tasks still linked to this
  // message (they would otherwise hang as pending/running forever), and a
  // later turn completion can no longer resurrect them (audit F7-06).
  failRoomTasksForMessage(db, messageId, `呼叫已挂断：${reason}`);
  notifyMessageWaiters(updated);
  const target = getThread(db, updated.to_session);
  publishLiveEvent({
    type: "peer.message",
    project_id: target?.project_id ?? null,
    thread_id: updated.to_session,
    payload: { phase: "cancelled", message: updated },
  });
  return updated;
}

export function replyMessage(
  db: DB,
  messageId: number,
  replierThreadId: string,
  replyText: string,
): Message {
  const existing = getMessage(db, messageId);
  if (!existing) throw Object.assign(new Error("message not found"), { statusCode: 404 });
  if (existing.to_session !== replierThreadId && replierThreadId !== WEB_CONSOLE_ID) {
    throw Object.assign(new Error("not the addressee of this message"), { statusCode: 403 });
  }
  // Only pending/seen calls are replyable (audit F7-02): a call parked in
  // awaiting_approval must go through human approval first, and a cancelled or
  // already-replied call can never be flipped back to replied by a late write.
  const res = db
    .prepare(
      `UPDATE messages SET reply = ?, status = 'replied', replied_at = ?
       WHERE id = ? AND status IN ('pending', 'seen')`,
    )
    .run(replyText, nowIso(), messageId);
  if (res.changes === 0) {
    const status = getMessage(db, messageId)?.status ?? existing.status;
    if (status === "awaiting_approval") {
      throw Object.assign(
        new Error("call is awaiting human approval; approve it before replying"),
        { statusCode: 409 },
      );
    }
    if (status === "cancelled") {
      throw Object.assign(new Error("call was cancelled and can no longer be replied"), {
        statusCode: 409,
      });
    }
    if (status === "replied") {
      // Most often a retry whose first response was lost: point the caller at
      // verification instead of implying their reply never landed.
      throw Object.assign(
        new Error("call was already replied; fetch the message to verify before retrying"),
        { statusCode: 409 },
      );
    }
    throw Object.assign(new Error(`call is not replyable (status=${status})`), { statusCode: 409 });
  }
  heartbeatThread(db, replierThreadId);
  const updated = getMessage(db, messageId)!;
  notifyMessageWaiters(updated);
  const target = getThread(db, replierThreadId);
  publishLiveEvent({
    type: "peer.message",
    project_id: target?.project_id ?? null,
    thread_id: replierThreadId,
    room_id: updated.room_id,
    payload: { phase: "replied", message: updated },
  });
  if (updated.room_id) {
    publishLiveEvent({
      type: "room.message",
      thread_id: replierThreadId,
      room_id: updated.room_id,
      payload: { phase: "replied", message: updated },
    });
  }
  return updated;
}

/**
 * Mark a message-linked managed turn as replied, wake any synchronous waiters,
 * and broadcast `peer.message` so local UI and remote federation peers receive
 * the reply immediately.
 */
export function completeLinkedMessageReply(
  db: DB,
  messageId: number,
  replyText: string,
): Message | null {
  const now = nowIso();
  const res = db
    .prepare(
      `UPDATE messages SET reply = ?, status = 'replied', replied_at = ?
       WHERE id = ? AND status IN ('pending', 'seen')`,
    )
    .run(replyText, now, messageId);
  if (res.changes === 0) return null;
  const updated = getMessage(db, messageId);
  if (!updated) return null;
  if (updated.edge_id != null) {
    db.prepare(`UPDATE edges SET last_interact_at = ? WHERE rowid = ?`).run(now, updated.edge_id);
  }
  notifyMessageWaiters(updated);
  const target = getThread(db, updated.to_session);
  publishLiveEvent({
    type: "peer.message",
    project_id: target?.project_id ?? null,
    thread_id: updated.to_session,
    room_id: updated.room_id,
    payload: { phase: "replied", message: updated },
  });
  return updated;
}
