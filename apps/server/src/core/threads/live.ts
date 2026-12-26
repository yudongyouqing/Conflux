import type { AgentThread } from "@conflux/shared";

const DEFAULT_EXTERNAL_LIVE_TTL_MS = 120_000;

export interface ThreadLiveManager {
  isLive(threadId: string): boolean;
}

// The single liveness verdict shared by the graph, the workbench decoration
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
