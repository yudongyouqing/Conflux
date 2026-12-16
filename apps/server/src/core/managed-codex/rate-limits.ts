import type { ThreadRateLimitInfo } from "@conflux/shared";

/**
 * Shared projection of Codex `RateLimitSnapshot` / `RateLimitWindow` payloads
 * onto the runtime-neutral `ThreadRateLimitInfo` rows.
 *
 * One normalizer feeds all three sources — the live `account/rateLimits/read`
 * RPC (camelCase), the `account/rateLimits/updated` notification, and offline
 * transcript `token_count` rows (snake_case) — so a window length reported by
 * any of them maps onto the same semantic bucket name the UI labels.
 */

type Rec = Record<string, unknown>;

/** The Codex app-server's primary (unnamed) limit id. */
const DEFAULT_LIMIT_ID = "codex";

function isRec(v: unknown): v is Rec {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
}

/** Which semantic bucket a window length (minutes) belongs to, if any. */
function semanticWindow(windowDurationMins: number): "five_hour" | "seven_day" | null {
  if (windowDurationMins >= 240 && windowDurationMins <= 360) return "five_hour";
  if (windowDurationMins >= 9000 && windowDurationMins <= 11000) return "seven_day";
  return null;
}

export interface CodexRateLimitWindowContext {
  /** Owning limit id; the unnamed primary snapshot reads as `codex`. */
  limitId: string;
  /** Owning limit display name, when the snapshot reports one. */
  limitName?: string | null;
  /** Position of the window inside its snapshot. */
  slot: "primary" | "secondary";
  /** The snapshot's `rateLimitReachedType`, when it reported one. */
  reachedType?: string | null;
  /** True when ordinary usage is blocked (`ordinaryUsageAllowed: false`). */
  usageBlocked?: boolean;
}

/**
 * Normalize one rate-limit window record. Field readers tolerate the live
 * camelCase RPC (`windowDurationMins`) and the offline transcript's snake_case
 * (`window_minutes`); a window reporting neither usage nor a reset is dropped.
 */
export function normalizeCodexRateLimitWindow(
  win: unknown,
  ctx: CodexRateLimitWindowContext,
): ThreadRateLimitInfo | null {
  if (!isRec(win)) return null;
  const usedPercent = num(win.used_percent ?? win.usedPercent);
  const resetsAtRaw = num(win.resets_at ?? win.resetsAt) ?? null;
  const windowDurationMins = num(
    win.window_minutes ?? win.windowDurationMins ?? win.windowDurationMinutes,
  ) ?? null;
  if (usedPercent === undefined && resetsAtRaw === null) return null;

  const utilization =
    usedPercent !== undefined ? Math.max(0, Math.min(100, Math.round(usedPercent * 10) / 10)) : null;
  const resetsAtMs =
    resetsAtRaw !== null && resetsAtRaw > 0 ? (resetsAtRaw < 1e12 ? resetsAtRaw * 1000 : resetsAtRaw) : null;
  const rejected =
    (ctx.reachedType != null && (ctx.reachedType === ctx.slot || (utilization ?? 0) >= 100)) ||
    (ctx.usageBlocked === true && (utilization ?? 0) >= 100);

  // A known window length names the bucket semantically (matching Claude's
  // five_hour / seven_day meters); an unknown length keeps the slot-based id
  // and carries the raw length so the UI can still describe it.
  const semantic = windowDurationMins !== null ? semanticWindow(windowDurationMins) : null;
  const isDefaultBucket = !ctx.limitId || ctx.limitId === DEFAULT_LIMIT_ID;
  let rateLimitType: string;
  let label: string | undefined;
  if (semantic) {
    rateLimitType = isDefaultBucket ? semantic : `${ctx.limitId}_${semantic}`;
    if (!isDefaultBucket) {
      label = `${ctx.limitName || ctx.limitId} ${semantic === "five_hour" ? "5 小时限额" : "7 天限额"}`;
    }
  } else {
    rateLimitType = `${ctx.limitId}_${ctx.slot}`;
    if (ctx.limitName) label = ctx.limitName;
  }

  return {
    status: rejected ? "rejected" : utilization !== null && utilization >= 80 ? "allowed_warning" : "allowed",
    rate_limit_type: rateLimitType,
    utilization,
    resets_at: resetsAtMs,
    ...(windowDurationMins !== null ? { window_duration_mins: windowDurationMins } : {}),
    ...(label ? { label } : {}),
  };
}

/**
 * Normalize one `RateLimitSnapshot` (primary + secondary windows) onto shared
 * rows; an empty array means the snapshot carried nothing usable. `limitId`
 * overrides the snapshot's own id (the by-id map's key is authoritative there).
 */
export function normalizeCodexRateLimitSnapshot(
  snap: unknown,
  opts: { limitId?: string; reachedType?: string | null; usageBlocked?: boolean } = {},
): ThreadRateLimitInfo[] {
  if (!isRec(snap)) return [];
  const limitId = opts.limitId ?? str(snap.limitId ?? snap.limit_id) ?? DEFAULT_LIMIT_ID;
  const limitName = str(snap.limitName ?? snap.limit_name) ?? null;
  const reachedType =
    opts.reachedType !== undefined
      ? opts.reachedType
      : (str(snap.rateLimitReachedType ?? snap.rate_limit_reached_type) ?? null);
  const out: ThreadRateLimitInfo[] = [];
  for (const slot of ["primary", "secondary"] as const) {
    const row = normalizeCodexRateLimitWindow(snap[slot], {
      limitId,
      ...(limitName ? { limitName } : {}),
      slot,
      ...(reachedType !== null ? { reachedType } : {}),
      ...(opts.usageBlocked !== undefined ? { usageBlocked: opts.usageBlocked } : {}),
    });
    if (row) out.push(row);
  }
  return out;
}

/**
 * Rate-limit rows of a full `account/rateLimits/read` response: the primary
 * `rateLimits` snapshot plus any additional `rateLimitsByLimitId` buckets,
 * deduplicated by `rate_limit_type` so the same window never renders twice.
 */
export function normalizeCodexRateLimitsResponse(res: unknown): ThreadRateLimitInfo[] {
  if (!isRec(res)) return [];
  const usageBlocked = res.ordinaryUsageAllowed === false || res.ordinary_usage_allowed === false;
  const out = normalizeCodexRateLimitSnapshot(res.rateLimits ?? res.rate_limits, { usageBlocked });
  const byLimitId = res.rateLimitsByLimitId ?? res.rate_limits_by_limit_id;
  if (isRec(byLimitId)) {
    for (const [limitId, snap] of Object.entries(byLimitId).slice(0, 16)) {
      const rows = normalizeCodexRateLimitSnapshot(snap, {
        limitId: str(limitId) ?? limitId,
        usageBlocked,
      });
      for (const row of rows) {
        if (!out.some((r) => r.rate_limit_type === row.rate_limit_type)) out.push(row);
      }
    }
  }
  return out;
}
