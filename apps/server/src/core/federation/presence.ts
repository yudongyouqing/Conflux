import { publishLiveEvent } from "../event-bus.js";
import type { DB } from "../db.js";
import type { AgentThread } from "@conflux/shared";
import { listThreads } from "../threads/store.js";
import { computeThreadLive, type ThreadLiveManager } from "../threads/live.js";

export const DEFAULT_PRESENCE_SWEEP_MS = 15_000;

type SweepingManager = ThreadLiveManager & {
  decorateThread(thread: AgentThread): AgentThread;
};

// Periodic presence sweep for the serving side of the federation.
export function startPresenceSweep(
  db: DB,
  manager: SweepingManager | null,
  intervalMs: number = sweepIntervalFromEnv(),
): () => void {
  let online = new Set<string>();
  let seeded = false;
  const timer = setInterval(() => {
    if (!db.open) return;
    let threads: AgentThread[];
    try {
      threads = listThreads(db).filter((t) => !t.id.startsWith("remote::"));
    } catch {
      return;
    }
    const byId = new Map<string, AgentThread>();
    const next = new Set<string>();
    const nowMs = Date.now();
    for (const thread of threads) {
      byId.set(thread.id, thread);
      if (thread.imported_at) continue;
      if (!computeThreadLive(thread, { manager, nowMs })) continue;
      next.add(thread.id);
      if (seeded && !online.has(thread.id)) {
        const decorated = manager ? manager.decorateThread(thread) : thread;
        publishLiveEvent({
          type: "thread.updated",
          project_id: decorated.project_id,
          thread_id: decorated.id,
          payload: { action: "presence_online", thread: decorated },
        });
      }
    }
    if (seeded) {
      for (const id of online) {
        if (next.has(id)) continue;
        const thread = byId.get(id);
        if (thread?.imported_at) continue;
        publishLiveEvent({
          type: "thread.updated",
          project_id: thread?.project_id ?? null,
          thread_id: id,
          payload: { action: "presence_offline", thread_id: id },
        });
      }
    }
    online = next;
    seeded = true;
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

function sweepIntervalFromEnv(): number {
  const raw = Number(process.env.CONFLUX_FEDERATION_PRESENCE_SWEEP_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_PRESENCE_SWEEP_MS;
}
