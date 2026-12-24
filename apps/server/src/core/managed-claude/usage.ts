import type {
  ThreadContextUsage,
  ThreadContextUsageCategory,
  ThreadRateLimitInfo,
} from "@conflux/shared";

/**
 * Pure normalizers that fold Claude Agent SDK usage-bearing frames (result,
 * stream `message_start` / `message_delta`, rate-limit events, the
 * `getContextUsage` control reply) into the shared `ThreadContextUsage` shape.
 *
 * Every fold is additive: a frame only overwrites the counters it actually
 * carries, so a stream frame without cost keeps the session cost the last
 * result reported.
 */

type Rec = Record<string, unknown>;

interface TokenCounters {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheCreation?: number;
}

function count(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
}

function isRec(v: unknown): v is Rec {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Read the Anthropic usage counters from any object shaped like `Usage`. */
function readCounters(source: unknown): TokenCounters | null {
  if (!isRec(source)) return null;
  const counters: TokenCounters = {
    input: count(source.input_tokens),
    output: count(source.output_tokens),
    cacheRead: count(source.cache_read_input_tokens),
    cacheCreation: count(source.cache_creation_input_tokens),
  };
  return Object.values(counters).some((v) => v !== undefined) ? counters : null;
}

/** Structural check for a usage object crossing an RPC boundary. */
export function isThreadContextUsage(v: unknown): v is ThreadContextUsage {
  return (
    isRec(v) &&
    typeof v.total_tokens === "number" &&
    Number.isFinite(v.total_tokens) &&
    typeof v.updated_at === "string"
  );
}

function sumCounters(c: TokenCounters): number {
  return (c.input ?? 0) + (c.output ?? 0) + (c.cacheRead ?? 0) + (c.cacheCreation ?? 0);
}

/** Context window of the main-loop model, falling back to the largest advertised window. */
export function claudeContextWindow(modelUsage: unknown, model: string | null): number | null {
  if (!isRec(modelUsage)) return null;
  let widest: number | null = null;
  let matched: number | null = null;
  for (const [key, raw] of Object.entries(modelUsage)) {
    if (!isRec(raw)) continue;
    const window = count(raw.contextWindow);
    if (window === undefined || window <= 0) continue;
    if (widest === null || window > widest) widest = window;
    if (model && (key === model || key.startsWith(`${model}@`) || model.startsWith(key))) {
      matched = matched === null ? window : matched;
    }
  }
  return matched ?? widest;
}

function percentUsed(totalTokens: number, contextWindow: number | null): number | null {
  if (!contextWindow || contextWindow <= 0) return null;
  return Math.min(999, Math.round((totalTokens / contextWindow) * 1000) / 10);
}

/** Classify a usage row on its `kind`; an unknown value counts as window occupancy. */
function categoryKind(raw: unknown): ThreadContextUsageCategory["kind"] {
  return raw === "free" || raw === "buffer" || raw === "deferred" ? raw : "used";
}

/** Fold a partial update over the previous snapshot into a new immutable snapshot. */
export function mergeContextUsage(
  prev: ThreadContextUsage | null,
  patch: {
    counters?: TokenCounters | null;
    total_tokens?: number;
    context_window?: number | null;
    total_cost_usd?: number;
    categories?: ThreadContextUsageCategory[];
    model?: string | null;
  },
  now: string,
): ThreadContextUsage {
  const counters: TokenCounters = {
    input: patch.counters?.input ?? prev?.input_tokens,
    output: patch.counters?.output ?? prev?.output_tokens,
    cacheRead: patch.counters?.cacheRead ?? prev?.cache_read_tokens,
    cacheCreation: patch.counters?.cacheCreation ?? prev?.cache_creation_tokens,
  };
  const contextWindow =
    patch.context_window !== undefined ? patch.context_window : (prev?.context_window ?? null);
  const totalTokens =
    patch.total_tokens ??
    (sumCounters(counters) > 0
      ? sumCounters(counters)
      : (prev?.total_tokens ?? 0));
  return {
    total_tokens: totalTokens,
    context_window: contextWindow,
    percent_used: percentUsed(totalTokens, contextWindow),
    ...(counters.input !== undefined ? { input_tokens: counters.input } : {}),
    ...(counters.output !== undefined ? { output_tokens: counters.output } : {}),
    ...(counters.cacheRead !== undefined ? { cache_read_tokens: counters.cacheRead } : {}),
    ...(counters.cacheCreation !== undefined
      ? { cache_creation_tokens: counters.cacheCreation }
      : {}),
    ...(patch.total_cost_usd !== undefined
      ? { total_cost_usd: patch.total_cost_usd }
      : prev?.total_cost_usd !== undefined
        ? { total_cost_usd: prev.total_cost_usd }
        : {}),
    categories: patch.categories ?? prev?.categories ?? [],
    rate_limits: prev?.rate_limits ?? [],
    model: patch.model !== undefined ? patch.model : (prev?.model ?? null),
    updated_at: now,
  };
}

/**
 * Usage from a `result` frame. `usage` is the last main-loop request and
 * `total_cost_usd` the running session total, so the latest result wins.
 * Startup-error results can carry all-zero counters; those never overwrite a
 * real snapshot taken earlier in the session.
 *
 * With `preserveRequestOccupancy` (a multi-call tool-loop turn) `usage` is the
 * SUM of that turn's requests, not window occupancy: keep the streamed
 * per-request occupancy, refresh only window/cost/model, and accumulate the
 * turn's total into `cumulative_tokens` across turns.
 */
export function contextUsageFromResult(
  rec: Rec,
  prev: ThreadContextUsage | null,
  model: string | null,
  now: string,
  opts?: { preserveRequestOccupancy?: boolean },
): ThreadContextUsage | null {
  const counters = readCounters(rec.usage);
  const cost = count(rec.total_cost_usd);
  if (!counters && cost === undefined) return null;
  const window = claudeContextWindow(rec.modelUsage, model) ?? prev?.context_window ?? null;
  if (opts?.preserveRequestOccupancy && prev) {
    const turnTotal = counters ? sumCounters(counters) : undefined;
    const merged = mergeContextUsage(
      prev,
      {
        total_tokens: prev.total_tokens,
        context_window: window,
        ...(cost !== undefined && cost > 0 ? { total_cost_usd: cost } : {}),
        model,
      },
      now,
    );
    // `usage` is this turn's total (streaming-input sessions), so the session
    // cumulative accumulates turn over turn rather than maxing.
    const cumulative =
      turnTotal !== undefined ? (prev.cumulative_tokens ?? 0) + turnTotal : prev.cumulative_tokens;
    return cumulative !== undefined ? { ...merged, cumulative_tokens: cumulative } : merged;
  }
  if (counters && sumCounters(counters) === 0 && (prev?.total_tokens ?? 0) > 0) {
    // Zeroed usage frame: only the cost and window are trustworthy.
    return mergeContextUsage(
      prev,
      {
        context_window: window,
        ...(cost !== undefined && cost > 0 ? { total_cost_usd: cost } : {}),
        model,
      },
      now,
    );
  }
  return mergeContextUsage(
    prev,
    {
      ...(counters ? { counters, total_tokens: sumCounters(counters) } : {}),
      context_window: window,
      ...(cost !== undefined ? { total_cost_usd: cost } : {}),
      model,
    },
    now,
  );
}

/**
 * Live occupancy while a response streams: `message_start` carries the full
 * prompt-side counters of the request, `message_delta` the running output total.
 */
export function contextUsageFromStreamEvent(
  event: unknown,
  prev: ThreadContextUsage | null,
  now: string,
): ThreadContextUsage | null {
  if (!isRec(event)) return null;
  if (event.type === "message_start") {
    const counters = readCounters(isRec(event.message) ? event.message.usage : null);
    if (!counters || sumCounters(counters) === 0) return null;
    return mergeContextUsage(
      prev,
      { counters, total_tokens: sumCounters(counters), context_window: prev?.context_window ?? null },
      now,
    );
  }
  if (event.type === "message_delta") {
    const counters = readCounters(event.usage);
    const output = counters?.output;
    if (output === undefined) return null;
    const merged: TokenCounters = {
      input: counters?.input ?? prev?.input_tokens,
      output,
      cacheRead: counters?.cacheRead ?? prev?.cache_read_tokens,
      cacheCreation: counters?.cacheCreation ?? prev?.cache_creation_tokens,
    };
    const total = sumCounters(merged);
    if (total === 0) return null;
    return mergeContextUsage(
      prev,
      { counters: merged, total_tokens: total, context_window: prev?.context_window ?? null },
      now,
    );
  }
  return null;
}

/** Usage from the `getContextUsage` control reply (the `/context` report's data). */
export function contextUsageFromSdkQuery(
  res: unknown,
  prev: ThreadContextUsage | null,
  now: string,
): ThreadContextUsage | null {
  if (!isRec(res)) return null;
  const totalTokens = count(res.totalTokens);
  const rawWindow = count(res.maxTokens) ?? count(res.rawMaxTokens) ?? null;
  const categories: ThreadContextUsageCategory[] = [];
  if (Array.isArray(res.categories)) {
    for (const c of res.categories) {
      if (!isRec(c) || typeof c.name !== "string" || !c.name.trim()) continue;
      categories.push({
        ...(typeof c.id === "string" && c.id ? { id: c.id.slice(0, 64) } : {}),
        name: c.name.slice(0, 80),
        tokens: count(c.tokens) ?? 0,
        kind: categoryKind(c.kind),
      });
    }
  }
  const apiUsage = readCounters(res.apiUsage);
  if (totalTokens === undefined && categories.length === 0) return null;
  const merged = mergeContextUsage(
    prev,
    {
      ...(totalTokens !== undefined ? { total_tokens: totalTokens } : {}),
      ...(rawWindow !== null && rawWindow > 0 ? { context_window: rawWindow } : {}),
      ...(apiUsage ? { counters: apiUsage } : {}),
      ...(categories.length > 0 ? { categories } : {}),
      ...(typeof res.model === "string" && res.model ? { model: res.model } : {}),
    },
    now,
  );
  // The runtime's own figure is authoritative: `maxTokens` can differ from the
  // window it measured the occupancy against.
  if (
    typeof res.percentage === "number" &&
    Number.isFinite(res.percentage) &&
    res.percentage >= 0
  ) {
    return { ...merged, percent_used: Math.min(999, Math.round(res.percentage * 10) / 10) };
  }
  return merged;
}

/**
 * Normalize one `rate_limit_info` payload; null when it carries no usable status.
 *
 * `utilization` has been observed both as a 0-100 figure and as a 0..1
 * fraction depending on CLI build: a value strictly between 0 and 1 reads as a
 * fraction and is scaled to percent (1 decimal), while 0 and values >= 1 stay
 * untouched so integer percentages never shift.
 */
export function rateLimitFromClaudeEvent(info: unknown): ThreadRateLimitInfo | null {
  if (!isRec(info)) return null;
  const status =
    info.status === "allowed" || info.status === "allowed_warning" || info.status === "rejected"
      ? info.status
      : null;
  if (!status) return null;
  const utilization = count(info.utilization);
  const resetsAt = count(info.resetsAt);
  const resetsAtMs =
    resetsAt !== undefined && resetsAt > 0
      ? resetsAt < 1e12
        ? resetsAt * 1000
        : resetsAt
      : null;
  const scaledUtilization =
    utilization !== undefined
      ? utilization > 0 && utilization < 1
        ? Math.min(100, Math.round(utilization * 1000) / 10)
        : Math.min(100, utilization)
      : null;
  return {
    status,
    rate_limit_type:
      typeof info.rateLimitType === "string" && info.rateLimitType
        ? info.rateLimitType
        : "primary",
    utilization: scaledUtilization,
    resets_at: resetsAtMs,
  };
}

/** Replace (or append) one rate-limit window in the tracked list, keeping a sane cap. */
export function upsertRateLimit(
  list: ThreadRateLimitInfo[] | undefined,
  next: ThreadRateLimitInfo,
): ThreadRateLimitInfo[] {
  const kept = (list ?? []).filter((r) => r.rate_limit_type !== next.rate_limit_type);
  return [...kept, next].slice(-8);
}

/** Plan rate-limit facts extracted from a `usage_EXPERIMENTAL...` response. */
export interface ClaudeUsageSummary {
  rate_limits: ThreadRateLimitInfo[];
  extra_usage: {
    is_enabled: boolean;
    monthly_limit: number | null;
    used_credits: number | null;
    utilization: number | null;
    currency?: string | null;
  } | null;
  session_diff: { lines_added: number; lines_removed: number } | null;
  /** claude.ai subscription type (`pro`, `max`, ...); null for API-key sessions. */
  subscription_type: string | null;
}

/** Window length of each named rate-limit bucket the usage response reports. */
const USAGE_WINDOW_MINS: Record<string, number> = {
  five_hour: 300,
  seven_day: 10080,
  seven_day_sonnet: 10080,
  seven_day_opus: 10080,
  seven_day_oauth_apps: 10080,
};

function usageWindowStatus(utilization: number | null): ThreadRateLimitInfo["status"] {
  if (utilization !== null && utilization >= 100) return "rejected";
  if (utilization !== null && utilization >= 80) return "allowed_warning";
  return "allowed";
}

/** ISO or epoch resets timestamp → epoch milliseconds; null when unparseable. */
function usageResetsAt(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function slugifyModelBucket(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return slug || "model";
}

/**
 * Pure projection of one `SDKControlGetUsageResponse` (the CLI's experimental
 * `/usage` data) onto the shared account shapes. Null when the response carries
 * none of the plan-usage facts; every sub-extraction is independently optional.
 */
export function normalizeClaudeUsageResponse(raw: unknown): ClaudeUsageSummary | null {
  if (!isRec(raw)) return null;
  const limits = isRec(raw.rate_limits) ? raw.rate_limits : null;
  const rateLimits: ThreadRateLimitInfo[] = [];
  if (limits) {
    for (const [bucket, windowMins] of Object.entries(USAGE_WINDOW_MINS)) {
      const win = isRec(limits[bucket]) ? limits[bucket] : null;
      if (!win) continue;
      const utilization = count(win.utilization_precise ?? win.utilization) ?? null;
      if (utilization === null && usageResetsAt(win.resets_at) === null) continue;
      rateLimits.push({
        status: usageWindowStatus(utilization),
        rate_limit_type: bucket,
        utilization,
        resets_at: usageResetsAt(win.resets_at),
        window_duration_mins: windowMins,
      });
    }
    const scoped = Array.isArray(limits.model_scoped) ? limits.model_scoped : [];
    for (const entry of scoped.slice(0, 16)) {
      if (!isRec(entry)) continue;
      const displayName =
        typeof entry.display_name === "string" && entry.display_name.trim()
          ? entry.display_name.trim().slice(0, 80)
          : "";
      if (!displayName) continue;
      const utilization = count(entry.utilization_precise ?? entry.utilization) ?? null;
      if (utilization === null && usageResetsAt(entry.resets_at) === null) continue;
      rateLimits.push({
        status: usageWindowStatus(utilization),
        rate_limit_type: `model_scoped:${slugifyModelBucket(displayName)}`,
        utilization,
        resets_at: usageResetsAt(entry.resets_at),
        window_duration_mins: 10080,
        label: displayName,
      });
    }
  }

  let extraUsage: ClaudeUsageSummary["extra_usage"] = null;
  const extra = limits && isRec(limits.extra_usage) ? limits.extra_usage : null;
  if (extra) {
    extraUsage = {
      is_enabled: extra.is_enabled === true,
      monthly_limit: count(extra.monthly_limit) ?? null,
      used_credits: count(extra.used_credits) ?? null,
      utilization: count(extra.utilization) ?? null,
      ...(typeof extra.currency === "string" && extra.currency
        ? { currency: extra.currency.slice(0, 8) }
        : {}),
    };
  }

  let sessionDiff: ClaudeUsageSummary["session_diff"] = null;
  const session = isRec(raw.session) ? raw.session : null;
  const added = session ? count(session.total_lines_added) : undefined;
  const removed = session ? count(session.total_lines_removed) : undefined;
  if (added !== undefined || removed !== undefined) {
    sessionDiff = { lines_added: added ?? 0, lines_removed: removed ?? 0 };
  }

  const subscriptionType =
    typeof raw.subscription_type === "string" && raw.subscription_type.trim()
      ? raw.subscription_type.trim().slice(0, 32)
      : null;

  if (
    rateLimits.length === 0 &&
    !extraUsage &&
    !sessionDiff &&
    subscriptionType === null
  ) {
    return null;
  }
  return {
    rate_limits: rateLimits,
    extra_usage: extraUsage,
    session_diff: sessionDiff,
    subscription_type: subscriptionType,
  };
}
