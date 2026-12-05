import type { AgentThread } from "@conflux/shared";

const DEFAULT_EXTERNAL_LIVE_TTL_MS = 120_000;

/** Minimal surface of ThreadManager the liveness judge needs. */
export interface ThreadLiveManager {
  isLive(threadId: string): boolean;
}

/**
 * The single liveness verdict shared by the graph, the workbench decoration
 * and the MCP peer list.
 *
 * Online means "a trusted component vouched this session is alive":
 * - `stopped` always wins (explicitly closed sessions never show online);
 * - managed threads trust the owning executor's in-memory table when it is
 *   reachable; processes without that table (stdio MCP is a separate process
 *   from the HTTP server) fall back to the heartbeat the executor's queue
 *   polling keeps fresh;
 * - external threads are online only within the heartbeat TTL — transcript
 *   activity or plain enumeration never counts. Legacy rows without any
 *   recorded heartbeat stay browsable history until a real heartbeat arrives.
 */
export function computeThreadLive(
  thread: AgentThread,
  opts: { manager?: ThreadLiveManager | null; nowMs?: number } = {},
): boolean {
  if (thread.state === "stopped") return false;
  const nowMs = opts.nowMs ?? Date.now();
  if (thread.kind === "managed" && opts.manager) {
    return (
      opts.manager.isLive(thread.id) ||
      thread.state === "running" ||
      thread.state === "waiting_approval"
    );
  }
  return heartbeatFresh(thread, nowMs);
}

function heartbeatFresh(thread: AgentThread, nowMs: number): boolean {
  const hb = Date.parse(thread.heartbeat_at ?? "");
  if (!Number.isFinite(hb)) return false;
  const ttlMs = Number(process.env.CONFLUX_PEER_TTL_MS || DEFAULT_EXTERNAL_LIVE_TTL_MS);
  return nowMs - hb <= ttlMs;
}
