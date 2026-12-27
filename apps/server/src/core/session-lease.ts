import { publishLiveEvent } from "./event-bus.js";
import { nowIso } from "./db.js";

// Unified session control plane: which side (daemon UI or a terminal wrapper)
export type SessionLeaseOwner = "daemon" | "terminal";

export interface SessionLease {
  thread_id: string;
  owner: SessionLeaseOwner;
  holder_id: string;
  pid: number | null;
  provider_session_id: string | null;
  acquired_at: string;
  updated_at: string;
  revoke_requested_at: string | null;
  revoke_reason: string | null;
}

export interface AcquireLeaseInput {
  thread_id: string;
  owner: SessionLeaseOwner;
  holder_id: string;
  pid?: number | null;
  provider_session_id?: string | null;
  force?: boolean;
}

export type AcquireLeaseResult =
  | { ok: true; lease: SessionLease }
  | { ok: false; conflict: SessionLease };

export interface SessionLeaseRegistryOptions {
  // A lease whose holder stopped refreshing within this window is treated as
  staleAfterMs?: number;
  // Injectable monotonic clock (epoch ms) so expiry logic stays testable.
  now?: () => number;
}

export const DEFAULT_LEASE_STALE_MS = 10 * 60_000;

export class SessionLeaseRegistry {
  private readonly leases = new Map<string, SessionLease>();
  private readonly staleAfterMs: number;
  private readonly now: () => number;

  constructor(opts: SessionLeaseRegistryOptions = {}) {
    this.staleAfterMs =
      opts.staleAfterMs === undefined ? DEFAULT_LEASE_STALE_MS : opts.staleAfterMs;
    this.now = opts.now ?? (() => Date.now());
  }

  get(threadId: string): SessionLease | null {
    const lease = this.leases.get(threadId);
    if (!lease) return null;
    if (this.isStale(lease)) {
      this.leases.delete(threadId);
      return null;
    }
    return { ...lease };
  }

  list(): SessionLease[] {
    this.sweepStale();
    return [...this.leases.values()].map((lease) => ({ ...lease }));
  }

  acquire(input: AcquireLeaseInput): AcquireLeaseResult {
    const threadId = input.thread_id.trim();
    const holderId = input.holder_id.trim();
    if (!threadId || !holderId) {
      throw new Error("lease acquire requires thread_id and holder_id");
    }

    const existing = this.leases.get(threadId);
    if (existing && !this.isStale(existing)) {
      if (existing.holder_id === holderId) {
        // Idempotent refresh for the current holder: bump liveness and merge
        const refreshed: SessionLease = {
          ...existing,
          owner: input.owner,
          pid: input.pid ?? existing.pid,
          provider_session_id: input.provider_session_id ?? existing.provider_session_id,
          updated_at: nowIso(),
        };
        this.leases.set(threadId, refreshed);
        return { ok: true, lease: { ...refreshed } };
      }
      if (input.force !== true) {
        return { ok: false, conflict: { ...existing } };
      }
      // Forced takeover: tell the displaced holder to yield before the lease
      this.publishRevoke(existing, "forced_takeover", nowIso());
    }

    const lease: SessionLease = {
      thread_id: threadId,
      owner: input.owner,
      holder_id: holderId,
      pid: input.pid ?? null,
      provider_session_id: input.provider_session_id ?? null,
      acquired_at: nowIso(),
      updated_at: nowIso(),
      revoke_requested_at: null,
      revoke_reason: null,
    };
    this.leases.set(threadId, lease);
    return { ok: true, lease: { ...lease } };
  }

  // Drop a lease. With holderId set, a stale holder can never release a lease
  release(threadId: string, holderId?: string): boolean {
    const existing = this.leases.get(threadId);
    if (!existing) return false;
    if (holderId !== undefined && existing.holder_id !== holderId.trim()) return false;
    this.leases.delete(threadId);
    return true;
  }

  // Ask the active terminal holder to yield control. Marks the lease and
  requestRevoke(threadId: string, reason?: string): SessionLease | null {
    const lease = this.leases.get(threadId);
    if (!lease) return null;
    if (this.isStale(lease)) {
      this.leases.delete(threadId);
      return null;
    }
    if (lease.owner !== "terminal") {
      // Daemon-held leases have no external process to signal over SSE.
      return { ...lease };
    }
    const requestedAt = nowIso();
    const updated: SessionLease = {
      ...lease,
      revoke_requested_at: requestedAt,
      revoke_reason: reason?.trim() || null,
    };
    this.leases.set(threadId, updated);
    this.publishRevoke(updated, updated.revoke_reason, requestedAt);
    return { ...updated };
  }

  // Server shutdown safety: leases are process-local by design, so dropping
  dispose(): void {
    this.leases.clear();
  }

  private isStale(lease: SessionLease): boolean {
    if (this.staleAfterMs <= 0) return false;
    const updatedAt = Date.parse(lease.updated_at);
    if (!Number.isFinite(updatedAt)) return true;
    return this.now() - updatedAt > this.staleAfterMs;
  }

  private sweepStale(): void {
    for (const [threadId, lease] of this.leases) {
      if (this.isStale(lease)) this.leases.delete(threadId);
    }
  }

  private publishRevoke(lease: SessionLease, reason: string | null, requestedAt: string): void {
    publishLiveEvent({
      type: "session_lease_revoke",
      thread_id: lease.thread_id,
      // Transient on purpose: a reconnecting client must never replay an old
      transient: true,
      payload: {
        thread_id: lease.thread_id,
        holder_id: lease.holder_id,
        reason,
        requested_at: requestedAt,
      },
    });
  }
}
