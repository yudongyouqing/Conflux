import { useEffect, useSyncExternalStore } from "react";
import { useQueryClient, type QueryClient, type QueryKey } from "@tanstack/react-query";
import type {
  AgentThread,
  Graph,
  LiveEventEnvelope,
  SessionLockState,
  ThreadContextUsageResponse,
  ThreadDetailResponse,
  ThreadLiveFrame,
  ThreadTranscriptResponse,
  TranscriptItem,
  WorkspaceTreeResponse,
} from "@conflux/shared";
import { api, apiUrl } from "./api";
import { clearAllLiveOverlays, clearLiveOverlay, dispatchLiveFrame } from "./live-overlay";
import { clearThreadEphemeralState } from "./thread-ephemeral-store";

const COALESCE_INVALIDATE_MS = 150;
/** Page size for post-reconnect transcript catch-up (server clamps to 1000). */
const RECONCILE_TRANSCRIPT_LIMIT = 1000;
/** Bound catch-up work per cached transcript per reconnect (8 × 1000 items). */
const RECONCILE_TRANSCRIPT_MAX_PAGES = 8;
/**
 * One delayed retry when a reconcile fetch fails or the response is an
 * ambiguous empty read. Without it, a rotated transcript + a single transient
 * read error would wedge the cached cursor above the new file's offsets:
 * every later delta reports a smaller cursor and is dropped, freezing the
 * view until the next SSE flap.
 */
const RECONCILE_TRANSCRIPT_RETRY_MS = 2500;

let liveConnected = false;
const connectionListeners = new Set<() => void>();

function setLiveConnected(next: boolean): void {
  if (liveConnected === next) return;
  liveConnected = next;
  for (const listener of connectionListeners) listener();
}

function subscribeConnection(listener: () => void): () => void {
  connectionListeners.add(listener);
  return () => {
    connectionListeners.delete(listener);
  };
}

function getConnectionSnapshot(): boolean {
  return liveConnected;
}

/** Reactive SSE connection status so polling hooks can back off when SSE is live. */
export function useLiveEventsConnected(): boolean {
  return useSyncExternalStore(subscribeConnection, getConnectionSnapshot, () => false);
}

/** Test hook to reset/drive SSE connection status deterministically. */
export function setLiveEventsConnectedForTest(connected: boolean): void {
  setLiveConnected(connected);
}

function isAgentThread(v: unknown): v is AgentThread {
  return (
    typeof v === "object" &&
    v !== null &&
    typeof (v as AgentThread).id === "string" &&
    typeof (v as AgentThread).runtime === "string" &&
    typeof (v as AgentThread).state === "string"
  );
}

function isSessionLock(v: unknown): v is SessionLockState {
  return typeof v === "object" && v !== null && typeof (v as SessionLockState).locked === "boolean";
}

function mergeThreadInTree(
  tree: WorkspaceTreeResponse | undefined,
  incoming: AgentThread,
): WorkspaceTreeResponse | undefined {
  if (!tree) return tree;
  const idx = tree.threads.findIndex((t) => t.id === incoming.id);
  if (idx >= 0) {
    const nextThreads = tree.threads.slice();
    nextThreads[idx] = { ...nextThreads[idx], ...incoming };
    return { ...tree, threads: nextThreads };
  }
  return { ...tree, threads: [incoming, ...tree.threads] };
}

function removeThreadFromGraph(graph: Graph | undefined, threadId: string): Graph | undefined {
  if (!graph) return graph;
  const hadNode = graph.nodes.some((n) => n.id === threadId);
  if (!hadNode) return graph;
  return {
    nodes: graph.nodes.filter((n) => n.id !== threadId),
    edges: graph.edges.filter((e) => e.from !== threadId && e.to !== threadId),
  };
}

/**
 * Monotonic incremental merge for transcript pages: appends only items the
 * cache does not already hold and never regresses `next_cursor`. Shared by
 * the `transcript.delta` handler and the reconnect reconcile so replays are
 * idempotent and concurrent writers can never clobber each other's cursor.
 * Older pages prepended by "load older" (`has_more_before` / `oldest_offset`)
 * pass through untouched — a forward merge only ever appends at the tail.
 */
export function mergeTranscriptPage(
  current: ThreadTranscriptResponse,
  items: TranscriptItem[],
  nextCursor: number,
): ThreadTranscriptResponse {
  if (nextCursor <= current.next_cursor) return current;
  const seen = new Set(current.items.map((i) => i.id));
  const merged = current.items.slice();
  for (const it of items) {
    // Tolerate a malformed element (proxy garbage) instead of throwing from
    // inside the setQueryData updater, which would reject the whole reconcile.
    if (!it || typeof it.id !== "string") continue;
    if (seen.has(it.id)) continue;
    seen.add(it.id);
    merged.push(it);
  }
  return { ...current, items: merged, next_cursor: nextCursor };
}

export interface TranscriptReconcileOptions {
  /** Items requested per incremental fetch (server clamps to 1000). */
  limit?: number;
  /** Maximum incremental pages consumed per cached transcript per reconnect. */
  maxPages?: number;
  /** Delay before the single failure retry (tests shrink it). */
  retryDelayMs?: number;
}

/** Resolved per-pass settings shared by every reconcile entry point. */
interface TranscriptPassConfig {
  limit: number;
  maxPages: number;
  retryDelayMs: number;
}

/**
 * Incremental transcript catch-up after an SSE outage.
 *
 * A plain `invalidateQueries` would re-run the tail-first queryFn
 * (`cursor=0`) and REPLACE the cache with the newest window, throwing away
 * pages the reader prepended via "load older". Instead page forward from each
 * cached entry's own `next_cursor`, appending only unseen items. A response
 * cursor BELOW the cached one means the transcript file was rotated or
 * truncated (the server re-tails from the new file): replace the entry with
 * that fresh window, since old byte offsets no longer map to the new file.
 */
export async function reconcileThreadTranscripts(
  qc: QueryClient,
  opts: TranscriptReconcileOptions = {},
): Promise<void> {
  const cfg: TranscriptPassConfig = {
    limit: Math.max(1, Math.min(opts.limit ?? RECONCILE_TRANSCRIPT_LIMIT, 1000)),
    maxPages: Math.max(1, opts.maxPages ?? RECONCILE_TRANSCRIPT_MAX_PAGES),
    retryDelayMs: Math.max(0, opts.retryDelayMs ?? RECONCILE_TRANSCRIPT_RETRY_MS),
  };
  const entries = qc.getQueriesData<ThreadTranscriptResponse>({ queryKey: ["thread-transcript"] });
  await Promise.all(
    entries.map(async ([queryKey, cached]) => {
      const threadId = typeof queryKey[1] === "string" ? queryKey[1] : "";
      if (!threadId) return;
      if (!cached) {
        // Nothing to preserve: let the query fetch the tail once.
        void qc.invalidateQueries({ queryKey });
        return;
      }
      await reconcileTranscriptEntry(qc, queryKey, threadId, cfg, 0);
    }),
  );
}

async function reconcileTranscriptEntry(
  qc: QueryClient,
  queryKey: readonly unknown[],
  threadId: string,
  cfg: TranscriptPassConfig,
  attempt: number,
): Promise<void> {
  const retryOnce = () => {
    if (attempt > 0) return;
    scheduleTranscriptPass(qc, queryKey, threadId, cfg, attempt + 1);
  };
  for (let page = 0; page < cfg.maxPages; page++) {
    const current = qc.getQueryData<ThreadTranscriptResponse>(queryKey);
    if (!current) {
      // Cache was cleared underneath us; fall back to a tail load.
      void qc.invalidateQueries({ queryKey });
      return;
    }
    let resp: ThreadTranscriptResponse;
    try {
      resp = await api.getThreadTranscript(threadId, current.next_cursor, cfg.limit);
    } catch {
      // Keep the cached view; one delayed retry covers transient failures so
      // a rotated transcript cannot wedge the cursor without a heal path.
      retryOnce();
      return;
    }
    // A null body or wrong shape gets the same single retry as a failed
    // fetch; after that, keep the cached view rather than crash the pass.
    if (!resp || !Array.isArray(resp.items) || typeof resp.next_cursor !== "number") {
      retryOnce();
      return;
    }
    if (resp.next_cursor > current.next_cursor) {
      qc.setQueryData<ThreadTranscriptResponse>(queryKey, (prev) =>
        prev ? mergeTranscriptPage(prev, resp.items, resp.next_cursor) : prev,
      );
      const after = qc.getQueryData<ThreadTranscriptResponse>(queryKey);
      if (!after || after.next_cursor <= current.next_cursor) return;
      // A full page means more may have accumulated during the outage.
      if (resp.items.length < cfg.limit) return;
      continue;
    }
    if (resp.next_cursor < current.next_cursor) {
      if (resp.next_cursor === 0 && resp.items.length === 0) {
        // Indistinguishable from a transient read error — keep the cached
        // view rather than wiping visible history, but retry once: if the
        // file really rotated, the retry brings the fresh re-tailed window.
        retryOnce();
        return;
      }
      // Rotated/truncated file: adopt the fresh re-tailed window.
      qc.setQueryData<ThreadTranscriptResponse>(queryKey, resp);
    }
    return; // equal cursor: nothing new
  }
  // Falling out of the loop means `maxPages` consecutive FULL pages: the
  // outage accumulated more than one pass can consume. Keep paging in the
  // background (each pass re-anchors at the live cursor) instead of leaving
  // a silent gap in the middle of the transcript.
  scheduleTranscriptPass(qc, queryKey, threadId, cfg, 0);
}

function scheduleTranscriptPass(
  qc: QueryClient,
  queryKey: readonly unknown[],
  threadId: string,
  cfg: TranscriptPassConfig,
  attempt: number,
): void {
  const timer = setTimeout(() => {
    void reconcileTranscriptEntry(qc, queryKey, threadId, cfg, attempt);
  }, cfg.retryDelayMs) as unknown as { unref?: () => void };
  // Never hold a Node process (test runner) open just for the retry
  // (browsers get a plain number handle and simply ignore this).
  timer.unref?.();
}

/** Threads with a rotation-heal reconcile already in flight. */
const inflightTranscriptHeals = new Set<string>();

/**
 * Rotation self-heal kicked from a live `transcript.delta`: a delta whose
 * cursor is BELOW the cached one proves the file was rotated underneath the
 * client (new byte offsets restart near zero). Without this, every future
 * delta of the new generation would be silently dropped by the monotonic
 * merge guard, freezing the view with no recovery path while SSE stays up.
 */
function kickTranscriptRotationHeal(qc: QueryClient, threadId: string): void {
  if (inflightTranscriptHeals.has(threadId)) return;
  inflightTranscriptHeals.add(threadId);
  void reconcileTranscriptEntry(
    qc,
    ["thread-transcript", threadId],
    threadId,
    {
      limit: RECONCILE_TRANSCRIPT_LIMIT,
      maxPages: RECONCILE_TRANSCRIPT_MAX_PAGES,
      retryDelayMs: RECONCILE_TRANSCRIPT_RETRY_MS,
    },
    0,
  ).finally(() => {
    inflightTranscriptHeals.delete(threadId);
  });
}

/**
 * Full-first, then incremental cache updater for `/live/events`.
 *
 * Initial screen load fetches full snapshots via React Query; subsequent
 * `thread.updated`, `session.lock_changed`, and `transcript.delta` events patch
 * the cached `workspace-tree`, `thread-detail`, `graph`, and `thread-transcript`
 * entries directly in memory instead of triggering full HTTP refetches.
 */
export function applyLiveEventToCache(
  qc: QueryClient,
  parsed: LiveEventEnvelope,
  scheduleInvalidate: (queryKey: QueryKey) => void,
): void {
  switch (parsed.type) {
    case "project.updated":
      scheduleInvalidate(["workspace-tree"]);
      break;

    case "thread.updated": {
      const action = typeof parsed.payload.action === "string" ? parsed.payload.action : "";
      const incoming = isAgentThread(parsed.payload.thread) ? parsed.payload.thread : null;
      const tid =
        parsed.thread_id ??
        incoming?.id ??
        (typeof parsed.payload.thread_id === "string" ? parsed.payload.thread_id : null);

      if (action === "deleted" && tid) {
        clearLiveOverlay(tid);
        clearThreadEphemeralState(tid);
        qc.setQueryData<WorkspaceTreeResponse>(["workspace-tree"], (prev) =>
          prev ? { ...prev, threads: prev.threads.filter((t) => t.id !== tid) } : prev,
        );
        qc.setQueryData<Graph>(["graph"], (prev) => removeThreadFromGraph(prev, tid));
        qc.removeQueries({ queryKey: ["thread-detail", tid], exact: true });
        qc.removeQueries({ queryKey: ["thread-context-usage", tid], exact: true });
        qc.removeQueries({ queryKey: ["thread-mcp-servers", tid], exact: true });
        break;
      }

      if (action === "dismissed" && tid) {
        // Soft dismiss mirrors delete on the client: drop the row from the
        // tree/graph caches immediately; the server keeps the transcript.
        clearLiveOverlay(tid);
        clearThreadEphemeralState(tid);
        qc.setQueryData<WorkspaceTreeResponse>(["workspace-tree"], (prev) =>
          prev ? { ...prev, threads: prev.threads.filter((t) => t.id !== tid) } : prev,
        );
        qc.setQueryData<Graph>(["graph"], (prev) => removeThreadFromGraph(prev, tid));
        scheduleInvalidate(["archive-sessions"]);
        break;
      }

      if (action === "imported") {
        // Re-import resurrects a soft-dismissed session: refresh the curated
        // tree and the archive modal (already_imported flips back to true).
        if (incoming) {
          const hasTree = qc.getQueryData<WorkspaceTreeResponse>(["workspace-tree"]) !== undefined;
          if (hasTree) {
            qc.setQueryData<WorkspaceTreeResponse>(["workspace-tree"], (prev) =>
              mergeThreadInTree(prev, incoming),
            );
          } else {
            scheduleInvalidate(["workspace-tree"]);
          }
        } else {
          scheduleInvalidate(["workspace-tree"]);
        }
        scheduleInvalidate(["archive-sessions"]);
        break;
      }

      // Runtime-side changes that only touch one thread's secondary panels:
      // refresh those panels instead of the whole workspace tree.
      if ((action === "runtime_mcp_updated" || action === "runtime_skills_reloaded") && tid) {
        scheduleInvalidate(["thread-mcp-servers", tid]);
        if (action === "runtime_skills_reloaded") scheduleInvalidate(["thread-commands", tid]);
        break;
      }

      if (action === "task_stopped" && tid) {
        scheduleInvalidate(["thread-detail", tid]);
        break;
      }

      if ((action === "stopped" || action === "process_exited") && tid) {
        clearLiveOverlay(tid);
        // Client-only toggles (dynamic MCP servers, fast mode, …) belong to
        // the process lifetime; a stopped thread starts clean next wake.
        clearThreadEphemeralState(tid);
      }

      if (action === "presence_offline" && tid) {
        qc.setQueryData<WorkspaceTreeResponse>(["workspace-tree"], (prev) => {
          if (!prev) return prev;
          const idx = prev.threads.findIndex((t) => t.id === tid);
          if (idx < 0) return prev;
          const nextThreads = prev.threads.slice();
          nextThreads[idx] = { ...nextThreads[idx], live: false };
          return { ...prev, threads: nextThreads };
        });
        qc.setQueryData<ThreadDetailResponse>(["thread-detail", tid], (prev) =>
          prev ? { ...prev, thread: { ...prev.thread, live: false } } : prev,
        );
        qc.setQueryData<Graph>(["graph"], (prev) => removeThreadFromGraph(prev, tid));
        break;
      }

      if (incoming) {
        const hasTree = qc.getQueryData<WorkspaceTreeResponse>(["workspace-tree"]) !== undefined;
        if (hasTree) {
          qc.setQueryData<WorkspaceTreeResponse>(["workspace-tree"], (prev) =>
            mergeThreadInTree(prev, incoming),
          );
        } else {
          scheduleInvalidate(["workspace-tree"]);
        }

        qc.setQueryData<ThreadDetailResponse>(["thread-detail", incoming.id], (prev) =>
          prev ? { ...prev, thread: { ...prev.thread, ...incoming } } : prev,
        );
        if (parsed.payload.action === "archived" || parsed.payload.action === "unarchived") {
          scheduleInvalidate(["archived-threads"]);
        }

        const currentGraph = qc.getQueryData<Graph>(["graph"]);
        if (currentGraph) {
          const isOffline = incoming.live === false || incoming.state === "stopped";
          if (isOffline) {
            qc.setQueryData<Graph>(["graph"], (prev) => removeThreadFromGraph(prev, incoming.id));
          } else {
            const nodeIdx = currentGraph.nodes.findIndex((n) => n.id === incoming.id);
            if (nodeIdx >= 0) {
              qc.setQueryData<Graph>(["graph"], (prev) => {
                if (!prev) return prev;
                const idx = prev.nodes.findIndex((n) => n.id === incoming.id);
                if (idx < 0) return prev;
                const nextNodes = prev.nodes.slice();
                nextNodes[idx] = {
                  ...nextNodes[idx],
                  name: incoming.name,
                  state: incoming.state,
                  host: incoming.host || nextNodes[idx].host,
                  incoming_call_mode: incoming.incoming_call_mode ?? nextNodes[idx].incoming_call_mode,
                  workdir: incoming.workdir,
                  worktree_branch: incoming.worktree_branch,
                  project_id: incoming.project_id,
                  project_name: incoming.project_name ?? nextNodes[idx].project_name,
                  pending_approvals: incoming.pending_approvals ?? nextNodes[idx].pending_approvals,
                  room_ids: incoming.room_ids ?? nextNodes[idx].room_ids,
                  live: incoming.live ?? nextNodes[idx].live,
                };
                return { ...prev, nodes: nextNodes };
              });
            } else if (incoming.live === true) {
              // Newly online node entered the topology: coalesce a graph sync so edges stay exact.
              scheduleInvalidate(["graph"]);
            }
          }
        }
        break;
      }

      // Unknown/legacy payload without a thread snapshot: fall back to coalesced invalidation.
      scheduleInvalidate(["workspace-tree"]);
      scheduleInvalidate(["graph"]);
      if (tid) scheduleInvalidate(["thread-detail", tid]);
      break;
    }

    case "thread.event": {
      const tid = parsed.thread_id;
      if (!tid) break;
      if (parsed.payload.ephemeral === true) {
        // A streamed frame is a transient view over the persisted tail: fold it
        // into the live overlay instead of refetching the event log per delta.
        const frame = parsed.payload.event as ThreadLiveFrame | undefined;
        if (!frame || typeof frame !== "object" || frame.ephemeral !== true) break;
        dispatchLiveFrame(tid, frame);
        if (
          frame.type === "status" &&
          frame.payload?.phase === "token_usage" &&
          qc.getQueryData(["thread-context-usage", tid]) !== undefined
        ) {
          const usage = frame.payload.usage as ThreadContextUsageResponse["usage"];
          qc.setQueryData<ThreadContextUsageResponse>(["thread-context-usage", tid], (prev) =>
            prev ? { ...prev, supported: true, usage } : prev,
          );
        }
        // State-changing ephemeral statuses still refresh the panel they belong
        // to: new runtime commands/skills refresh autocomplete, and background
        // task changes refresh the thread detail that carries the task list.
        if (frame.type === "status") {
          const phase = frame.payload?.phase;
          if (phase === "commands_changed" || phase === "skills_changed") {
            scheduleInvalidate(["thread-commands", tid]);
          } else if (phase === "background_tasks_changed") {
            scheduleInvalidate(["thread-detail", tid]);
          }
        }
        break;
      }
      scheduleInvalidate(["thread-events", tid]);
      scheduleInvalidate(["thread-detail", tid]);
      break;
    }

    case "thread.elicitation.requested":
    case "thread.elicitation.resolved":
      // Pending elicitations ride the thread detail; refresh that panel.
      if (parsed.thread_id) scheduleInvalidate(["thread-detail", parsed.thread_id]);
      break;

    case "approval.updated":
      scheduleInvalidate(["workspace-tree"]);
      if (parsed.thread_id) {
        scheduleInvalidate(["thread-detail", parsed.thread_id]);
        scheduleInvalidate(["thread-events", parsed.thread_id]);
      }
      break;

    case "peer.message":
      scheduleInvalidate(["mesh-calls"]);
      scheduleInvalidate(["graph"]);
      scheduleInvalidate(["workspace-tree"]);
      break;

    case "git.dirty":
      if (parsed.thread_id) {
        scheduleInvalidate(["thread-git-status", parsed.thread_id]);
        scheduleInvalidate(["thread-git-diff", parsed.thread_id]);
        scheduleInvalidate(["thread-pr-detail", parsed.thread_id]);
        scheduleInvalidate(["thread-detail", parsed.thread_id]);
      }
      break;

    case "room.message":
    case "room.task":
      scheduleInvalidate(["workspace-tree"]);
      if (parsed.room_id) {
        scheduleInvalidate(["room-detail", parsed.room_id]);
      }
      break;

    case "workflow.updated":
      scheduleInvalidate(["workspace-tree"]);
      scheduleInvalidate(["workflow-runs"]);
      break;

    case "context.updated":
      scheduleInvalidate(["context"]);
      break;

    case "mica.updated":
      scheduleInvalidate(["mica-status"]);
      scheduleInvalidate(["mica-domains"]);
      scheduleInvalidate(["workspace-tree"]);
      if (parsed.thread_id) {
        scheduleInvalidate(["thread-detail", parsed.thread_id]);
        scheduleInvalidate(["mica-snapshot", parsed.thread_id]);
      }
      break;

    case "session.lock_changed": {
      const lock = isSessionLock(parsed.payload.lock) ? parsed.payload.lock : null;
      if (parsed.thread_id && lock) {
        const tid = parsed.thread_id;
        qc.setQueryData<WorkspaceTreeResponse>(["workspace-tree"], (prev) => {
          if (!prev) return prev;
          const idx = prev.threads.findIndex((t) => t.id === tid);
          if (idx < 0) return prev;
          const nextThreads = prev.threads.slice();
          nextThreads[idx] = { ...nextThreads[idx], lock };
          return { ...prev, threads: nextThreads };
        });
        qc.setQueryData<ThreadDetailResponse>(["thread-detail", tid], (prev) =>
          prev ? { ...prev, thread: { ...prev.thread, lock } } : prev,
        );
        break;
      }
      scheduleInvalidate(["workspace-tree"]);
      if (parsed.thread_id) scheduleInvalidate(["thread-detail", parsed.thread_id]);
      break;
    }

    case "transcript.delta": {
      if (!parsed.thread_id) break;
      const key = ["thread-transcript", parsed.thread_id] as const;
      const current = qc.getQueryData<ThreadTranscriptResponse>(key);
      const nextCursor =
        typeof parsed.payload.next_cursor === "number" ? parsed.payload.next_cursor : null;
      const deltaItems = Array.isArray(parsed.payload.items)
        ? (parsed.payload.items as TranscriptItem[])
        : [];
      if (current && nextCursor !== null) {
        if (nextCursor < current.next_cursor) {
          // Cursor regression on a LIVE delta means the transcript file was
          // rotated underneath us; re-base via reconcile instead of silently
          // dropping every delta of the new file generation.
          kickTranscriptRotationHeal(qc, parsed.thread_id);
          break;
        }
        // Merge the incremental batch straight into the cache (id-deduped,
        // cursor-monotonic, so replays and racing reconnects are no-ops).
        const merged = mergeTranscriptPage(current, deltaItems, nextCursor);
        if (merged !== current) qc.setQueryData(key, merged);
      } else if (!current) {
        // No initial load yet: let the query fetch the tail once.
        void qc.invalidateQueries({ queryKey: key });
      }
      break;
    }

    case "federation.updated":
      scheduleInvalidate(["workspace-tree"]);
      scheduleInvalidate(["graph"]);
      scheduleInvalidate(["federation-nodes"]);
      // Node churn can also change the remote workspace registry (projects
      // registered on that machine), so the cached remote tree follows.
      scheduleInvalidate(["remote-node-workspace"]);
      break;

    case "plugin.updated":
      scheduleInvalidate(["plugins-inventory"]);
      break;

    case "tool.updated":
      scheduleInvalidate(["tools-inventory"]);
      break;

    case "tool.approval.requested":
    case "tool.approval.resolved":
      scheduleInvalidate(["tools-inventory"]);
      scheduleInvalidate(["tool-approvals"]);
      break;

    case "tool.executed":
      scheduleInvalidate(["tools-inventory"]);
      scheduleInvalidate(["tool-approvals"]);
      scheduleInvalidate(["tool-invocations"]);
      break;
  }
}

/**
 * Subscribe to the unified `/live/events` SSE stream and merge incremental
 * updates into React Query caches across workspaces, locks, peer calls,
 * approvals, live topology graph, and git/PR state.
 */
export function useLiveEvents(enabled = true): void {
  const qc = useQueryClient();

  useEffect(() => {
    if (!enabled || typeof EventSource === "undefined") {
      setLiveConnected(false);
      return;
    }
    let source: EventSource | null = null;
    let hadDisconnect = false;
    const pendingInvalidations = new Map<string, QueryKey>();
    let flushTimer: ReturnType<typeof setTimeout> | null = null;

    const flushInvalidations = () => {
      flushTimer = null;
      const keys = [...pendingInvalidations.values()];
      pendingInvalidations.clear();
      for (const queryKey of keys) {
        void qc.invalidateQueries({ queryKey });
      }
    };

    const scheduleInvalidate = (queryKey: QueryKey) => {
      pendingInvalidations.set(JSON.stringify(queryKey), queryKey);
      if (flushTimer === null) {
        flushTimer = setTimeout(flushInvalidations, COALESCE_INVALIDATE_MS);
      }
    };

    try {
      source = new EventSource(apiUrl("/live/events"));
      source.onopen = () => {
        setLiveConnected(true);
        if (hadDisconnect) {
          hadDisconnect = false;
          // Streamed frames are not replayed, so whatever accumulated before
          // the gap is incomplete; start the transient layer over.
          clearAllLiveOverlays();
          // Reconcile full state once after an SSE outage so missed deltas heal.
          scheduleInvalidate(["workspace-tree"]);
          scheduleInvalidate(["graph"]);
          scheduleInvalidate(["mesh-calls"]);
          scheduleInvalidate(["thread-events"]);
          // Missed elicitation / background-task / runtime-MCP state rides on
          // the thread detail; recover it now instead of waiting for the
          // 45s safety-net poll.
          scheduleInvalidate(["thread-detail"]);
          // Transcripts catch up incrementally from each cached cursor so
          // older pages prepended by "load older" survive the outage (a
          // cursor=0 invalidation would replace them with the tail window).
          void reconcileThreadTranscripts(qc);
        }
      };
      source.onerror = () => {
        hadDisconnect = true;
        setLiveConnected(false);
      };
      source.onmessage = (evt) => {
        setLiveConnected(true);
        try {
          const parsed = JSON.parse(evt.data) as LiveEventEnvelope;
          applyLiveEventToCache(qc, parsed, scheduleInvalidate);
        } catch {
          // ignore non-JSON heartbeat lines
        }
      };
    } catch {
      setLiveConnected(false);
      // EventSource unavailable in non-browser unit test env
    }
    return () => {
      if (flushTimer !== null) clearTimeout(flushTimer);
      pendingInvalidations.clear();
      source?.close();
      setLiveConnected(false);
    };
  }, [enabled, qc]);
}
