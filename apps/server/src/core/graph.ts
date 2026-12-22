import {
  WEB_CONSOLE_ID,
  WEB_CONSOLE_NAME,
  type AgentThread,
  type Graph,
  type GraphEdge,
  type GraphNode,
  type MessageStatus,
} from "@conflux/shared";
import type Database from "better-sqlite3";
import { hostname } from "node:os";
import type { DB } from "./db.js";
import { listThreads } from "./threads/store.js";
import { getThreadManager, type ThreadManager } from "./threads/executor.js";
import { computeThreadLive } from "./threads/live.js";

const LOCAL_HOST = hostname() || "localhost";

interface GraphStatements {
  ctxCounts: Database.Statement<[]>;
  edgesWithLastMessage: Database.Statement<[]>;
}

const graphStmtCache = new WeakMap<DB, GraphStatements>();

function getGraphStmts(db: DB): GraphStatements {
  let cached = graphStmtCache.get(db);
  if (!cached) {
    cached = {
      ctxCounts: db.prepare<[]>(
        `SELECT thread_id, COUNT(*) AS n FROM context_entries GROUP BY thread_id`,
      ),
      // O(1) PK join via edges.last_message_id; falls back to single indexed MAX(id)
      // lookup via idx_messages_pair_id only if a row was inserted without last_message_id.
      edgesWithLastMessage: db.prepare<[]>(
        `SELECT e.rowid AS id, e.from_thread AS "from", e.to_thread AS "to",
                e.weight, e.last_interact_at,
                m.question AS last_message,
                m.id AS last_message_id,
                m.status AS last_status,
                m.trace_id AS trace_id,
                m.hop_count AS hop_count
         FROM edges e
         LEFT JOIN messages m
           ON m.id = COALESCE(
             e.last_message_id,
             (SELECT m2.id FROM messages m2
              WHERE m2.from_thread = e.from_thread AND m2.to_thread = e.to_thread
              ORDER BY m2.id DESC LIMIT 1)
           )
         ORDER BY e.last_interact_at DESC`,
      ),
    };
    graphStmtCache.set(db, cached);
  }
  return cached;
}

export function isThreadCurrentlyLive(thread: AgentThread, nowMs = Date.now()): boolean {
  return computeThreadLive(thread, { manager: getThreadManager(), nowMs });
}

interface RawGraphEdgeRow {
  id: number;
  from: string;
  to: string;
  weight: number;
  last_interact_at: string;
  last_message: string | null;
  last_message_id: number | null;
  last_status: string | null;
  trace_id: string | null;
  hop_count: number | null;
}

export const DEFAULT_GRAPH_EDGE_MAX_IDLE_MS = 30 * 60_000;

const ACTIVE_EDGE_STATUSES = new Set<string>(["pending", "awaiting_approval", "seen"]);

export function buildGraph(
  db: DB,
  opts: {
    includeOffline?: boolean;
    remoteThreads?: AgentThread[];
    edgeMaxIdleMs?: number;
    includeStaleEdges?: boolean;
    nowMs?: number;
    threadManager?: ThreadManager | null;
  } = {},
): Graph {
  const manager = opts.threadManager !== undefined ? opts.threadManager : getThreadManager();
  const allThreads = manager ? manager.listDecoratedThreads() : listThreads(db);
  const nowMs = opts.nowMs ?? Date.now();
  const isLocalLive = (t: AgentThread) => computeThreadLive(t, { manager, nowMs });
  const liveIds = new Set(
    allThreads.filter((t) => isLocalLive(t)).map((t) => t.id),
  );
  // Delegated workers stay inspectable in the graph while live OR while their
  // orchestrator parent is live, so completed delegations remain visible right
  // next to the thread that spawned them.
  const threads = opts.includeOffline
    ? allThreads
    : allThreads.filter(
        (t) =>
          liveIds.has(t.id) ||
          (t.origin === "delegated" && t.parent_thread_id ? liveIds.has(t.parent_thread_id) : false),
      );

  const stmts = getGraphStmts(db);
  const ctxCounts = new Map<string, number>();
  for (const row of stmts.ctxCounts.all() as Array<{ thread_id: string; n: number }>) {
    ctxCounts.set(row.thread_id, row.n);
  }

  const nodes: GraphNode[] = threads.map((t) => ({
    id: t.id,
    name: t.name,
    kind: t.kind,
    runtime: t.runtime,
    state: t.state,
    host: t.host || LOCAL_HOST,
    incoming_call_mode: t.incoming_call_mode ?? "auto",
    external_session_id: t.external_session_id ?? null,
    project_id: t.project_id,
    project_name: t.project_name ?? null,
    workdir: t.workdir,
    worktree_branch: t.worktree_branch,
    pending_approvals: t.pending_approvals ?? 0,
    context_count: ctxCounts.get(t.id) ?? 0,
    room_ids: t.room_ids ?? [],
    live: isLocalLive(t),
    origin: t.origin ?? "managed",
    parent_thread_id: t.parent_thread_id ?? null,
  }));

  // Remote federation nodes join the topology BEFORE edge filtering so
  // cross-machine edges (`local -> remote::<node>::<id>`) stay attached to
  // their live remote vertices. Offline/stopped/disconnected remote threads
  // are omitted unless includeOffline is explicitly requested.
  for (const thread of opts.remoteThreads ?? []) {
    const isLive = thread.live ?? computeThreadLive(thread, { nowMs });
    if (!opts.includeOffline && !isLive) continue;
    nodes.push({
      id: thread.id,
      name: thread.name,
      kind: thread.kind,
      runtime: thread.runtime,
      state: thread.state,
      host: thread.host,
      incoming_call_mode: thread.incoming_call_mode,
      external_session_id: thread.external_session_id ?? null,
      project_id: null,
      project_name: null,
      workdir: thread.workdir,
      worktree_branch: thread.worktree_branch,
      pending_approvals: 0,
      context_count: 0,
      room_ids: [],
      live: isLive,
      origin: thread.origin ?? "managed",
      parent_thread_id: thread.parent_thread_id ?? null,
      remote_node_id: thread.remote_node_id ?? null,
    });
  }

  const rawEdges = stmts.edgesWithLastMessage.all() as RawGraphEdgeRow[];
  const edgeMaxIdleMs = opts.edgeMaxIdleMs ?? DEFAULT_GRAPH_EDGE_MAX_IDLE_MS;
  const isEdgeFresh = (e: RawGraphEdgeRow): boolean => {
    if (opts.includeStaleEdges || opts.includeOffline) return true;
    if (e.last_status && ACTIVE_EDGE_STATUSES.has(e.last_status)) return true;
    const ts = Date.parse(e.last_interact_at);
    if (!Number.isFinite(ts)) return false;
    return nowMs - ts <= edgeMaxIdleMs;
  };

  const knownIds = new Set(nodes.map((n) => n.id));
  const freshRawEdges = rawEdges.filter(isEdgeFresh);
  if (
    freshRawEdges.some(
      (e) =>
        (e.from === WEB_CONSOLE_ID && knownIds.has(e.to)) ||
        (e.to === WEB_CONSOLE_ID && knownIds.has(e.from)),
    )
  ) {
    nodes.unshift({
      id: WEB_CONSOLE_ID,
      name: WEB_CONSOLE_NAME,
      kind: "console",
      runtime: "web",
      state: "idle",
      host: LOCAL_HOST,
      incoming_call_mode: "auto",
      external_session_id: null,
      project_id: null,
      project_name: null,
      workdir: null,
      worktree_branch: null,
      pending_approvals: 0,
      context_count: ctxCounts.get(WEB_CONSOLE_ID) ?? 0,
      room_ids: [],
      live: true,
    });
    knownIds.add(WEB_CONSOLE_ID);
  }

  const edges: GraphEdge[] = freshRawEdges
    .filter((e) => knownIds.has(e.from) && knownIds.has(e.to))
    .map((e) => ({
      id: e.id,
      from: e.from,
      to: e.to,
      weight: e.weight,
      last_interact_at: e.last_interact_at,
      last_message: e.last_message,
      last_message_id: e.last_message_id,
      last_status: (e.last_status as MessageStatus | null) ?? null,
      trace_id: e.trace_id,
      hop_count: e.hop_count ?? 0,
    }));

  return { nodes, edges };
}
