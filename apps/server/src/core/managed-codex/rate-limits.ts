import type { ThreadRateLimitInfo } from "@conflux/shared";

type Rec = Record<string, unknown>;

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

// Which semantic bucket a window length (minutes) belongs to, if any.
function semanticWindow(windowDurationMins: number): "five_hour" | "seven_day" | null {
  if (windowDurationMins >= 240 && windowDurationMins <= 360) return "five_hour";
  if (windowDurationMins >= 9000 && windowDurationMins <= 11000) return "seven_day";
  return null;
}

export interface CodexRateLimitWindowContext {
  limitId: string;
  limitName?: string | null;
  slot: "primary" | "secondary";
  reachedType?: string | null;
  usageBlocked?: boolean;
}

// Normalize one rate-limit window record. Field readers tolerate the live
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

// Normalize one `RateLimitSnapshot` (primary + secondary windows) onto shared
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

// Rate-limit rows of a full `account/rateLimits/read` response: the primary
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
