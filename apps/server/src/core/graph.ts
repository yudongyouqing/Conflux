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
import { getThreadManager } from "./threads/executor.js";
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

export function buildGraph(db: DB, opts: { includeOffline?: boolean } = {}): Graph {
  const manager = getThreadManager();
  const allThreads = manager ? manager.listDecoratedThreads() : listThreads(db);
  const nowMs = Date.now();
  const liveIds = new Set(
    allThreads.filter((t) => isThreadCurrentlyLive(t, nowMs)).map((t) => t.id),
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
    live: isThreadCurrentlyLive(t, nowMs),
    origin: t.origin ?? "managed",
    parent_thread_id: t.parent_thread_id ?? null,
  }));

  const rawEdges = stmts.edgesWithLastMessage.all() as RawGraphEdgeRow[];

  const knownIds = new Set(nodes.map((n) => n.id));
  if (
    rawEdges.some(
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

  const edges: GraphEdge[] = rawEdges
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
