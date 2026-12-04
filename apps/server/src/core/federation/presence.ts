import { publishLiveEvent } from "../event-bus.js";
import type { DB } from "../db.js";
import type { AgentThread } from "@conflux/shared";
import { listThreads } from "../threads/store.js";
import { computeThreadLive, type ThreadLiveManager } from "../threads/live.js";

export const DEFAULT_PRESENCE_SWEEP_MS = 15_000;

/** The sweep needs the manager's decoration in addition to its liveness vote. */
type SweepingManager = ThreadLiveManager & {
  decorateThread(thread: AgentThread): AgentThread;
};

/**
 * Periodic presence sweep for the serving side of the federation.
 *
 * Liveness is derived (heartbeat TTL), so a node cannot emit "offline" at the
 * exact moment a session dies — crashes and killed clients simply stop
 * heartbeating. This sweep recomputes the online set on a fixed cadence and
 * publishes transition events only (no per-tick replay of history):
 *
 * - `presence_online` when a session re-enters the online set;
 * - `presence_offline` when a session left it (TTL expiry, stop, death).
 *
 * Both are plain `thread.updated` actions so remote aggregators treat them
 * like any other lifecycle event, and repeated delivery is idempotent.
 */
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
    const decorated = threads.map((t) => (manager ? manager.decorateThread(t) : t));
    const next = new Set<string>();
    for (const thread of decorated) {
      if (!computeThreadLive(thread, { manager })) continue;
      next.add(thread.id);
      if (seeded && !online.has(thread.id)) {
        publishLiveEvent({
          type: "thread.updated",
          project_id: thread.project_id,
          thread_id: thread.id,
          payload: { action: "presence_online", thread },
        });
      }
    }
    if (seeded) {
      for (const id of online) {
        if (next.has(id)) continue;
        const thread = decorated.find((t) => t.id === id);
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
