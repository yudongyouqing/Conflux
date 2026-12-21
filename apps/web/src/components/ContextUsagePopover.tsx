import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ProviderSessionInfoResponse,
  ThreadAuthInfoResponse,
  ThreadContextUsageCategory,
  ThreadRateLimitInfo,
} from "@conflux/shared";
import { AlertTriangle, KeyRound, LogOut, Minimize2, RefreshCw } from "lucide-react";
import { api } from "../api";
import { useThreadAccount, useThreadContextUsage } from "../hooks";
import { AnchoredPopover } from "./AnchoredPopover";

export type ContextUsageTone = "default" | "warning" | "danger";

/** Share of the context window that counts as "nearly full". */
const WARNING_PERCENT = 75;
const DANGER_PERCENT = 90;
const RING_CIRCUMFERENCE = 2 * Math.PI * 7;
/** Orca-style hover intent timing: long enough that crossing the ring doesn't flash, short enough to feel instant. */
const HOVER_OPEN_DELAY_MS = 150;
const HOVER_CLOSE_DELAY_MS = 100;

/** Ring color by how close the window is to full; the number beside it carries the same fact. */
export function contextUsageTone(percent: number | null): ContextUsageTone {
  if (percent === null || !Number.isFinite(percent)) return "default";
  if (percent > DANGER_PERCENT) return "danger";
  if (percent > WARNING_PERCENT) return "warning";
  return "default";
}

export function formatTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens)) return "—";
  if (tokens < 1000) return String(Math.round(tokens));
  if (tokens < 10_000) return `${(tokens / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  if (tokens < 1_000_000) return `${Math.round(tokens / 1000)}k`;
  return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, "")}m`;
}

/** Session cost as the runtime estimates it; tiny spends read as under a cent. */
export function formatSessionCost(usd: number): string {
  if (!Number.isFinite(usd)) return "—";
  if (usd > 0 && usd < 0.005) return "<$0.01";
  return `$${usd.toFixed(2)}`;
}

const RATE_LIMIT_LABELS: Record<string, string> = {
  five_hour: "5 小时限额",
  seven_day: "7 天限额",
  seven_day_opus: "7 天 Opus 限额",
  seven_day_sonnet: "7 天 Sonnet 限额",
  seven_day_sonnet_only: "7 天 Sonnet 限额",
  seven_day_oauth_apps: "7 天 OAuth 应用限额",
  seven_day_overage_included: "7 天含超额限额",
  overage: "超额额度",
  primary: "套餐限额",
  individual_primary: "个人限额",
  codex_primary: "Codex 主限额",
  codex_secondary: "Codex 次限额",
};

export function rateLimitLabel(rateLimitType: string): string {
  if (rateLimitType.startsWith("model_scoped:")) {
    const model = rateLimitType.slice("model_scoped:".length).replace(/_/g, " ").trim();
    return model ? `模型限额 · ${model}` : "模型限额";
  }
  return RATE_LIMIT_LABELS[rateLimitType] ?? "套餐限额";
}

/** "03:20" style countdown to a reset time; "即将" when it is about to pass. */
export function formatResetCountdown(resetsAt: number | null, nowMs: number): string | null {
  if (resetsAt === null || !Number.isFinite(resetsAt)) return null;
  const remaining = Math.max(0, resetsAt - nowMs);
  const minutes = Math.floor(remaining / 60_000);
  if (minutes < 1) return "即将重置";
  if (minutes < 60) return `${minutes} 分钟后重置`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} 小时后重置`;
  return `${Math.floor(hours / 24)} 天后重置`;
}

const CATEGORY_LABELS: Record<string, string> = {
  system_prompt: "系统提示",
  system_tools: "内置工具",
  mcp_tools: "MCP 工具",
  mcp_instructions: "MCP 说明",
  mcp_tools_deferred: "MCP 工具（延迟加载）",
  system_tools_deferred: "内置工具（延迟加载）",
  custom_agents: "自定义 Agent",
  memory_files: "记忆文件",
  skills: "Skills",
  messages: "消息",
  autocompact_buffer: "自动压缩预留",
  compact_buffer: "压缩预留",
  free_space: "剩余空间",
};

/** Categories in reading order: what fills the window (largest first), then reserves, then what is left. */
export function orderedCategories(
  categories: ThreadContextUsageCategory[] | undefined,
): ThreadContextUsageCategory[] {
  if (!categories || categories.length === 0) return [];
  const rank = (c: ThreadContextUsageCategory) =>
    c.kind === "used" ? 0 : c.kind === "buffer" ? 1 : c.kind === "deferred" ? 2 : 3;
  return [...categories]
    .filter((c) => c && typeof c.tokens === "number")
    .sort((a, b) => rank(a) - rank(b) || b.tokens - a.tokens);
}

function TokenRow({ label, value }: { label: string; value: number | undefined }) {
  return (
    <>
      <span className="text-2xs text-ink-muted">{label}</span>
      <span className="text-right text-2xs tabular-nums text-ink">
        {value === undefined ? "—" : formatTokenCount(value)}
      </span>
    </>
  );
}

function CategoryBar({ category, contextWindow }: { category: ThreadContextUsageCategory; contextWindow: number | null }) {
  const label = (category.id && CATEGORY_LABELS[category.id]) || category.name || "其他";
  const share =
    contextWindow && contextWindow > 0 ? Math.min(100, (category.tokens / contextWindow) * 100) : 0;
  // Bar length is the magnitude; the label carries identity. Only the window's
  // contents take the accent — reserves and out-of-window rows stay neutral.
  const barClass =
    category.kind === "used" ? "bg-accent" : category.kind === "buffer" ? "bg-ink/30" : "bg-ink/15";
  return (
    <div
      className="flex items-center gap-2.5"
      title={`${label}：${category.tokens.toLocaleString()} tokens`}
    >
      <span className="w-[92px] shrink-0 truncate text-2xs text-ink-muted">{label}</span>
      <span className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-tile">
        <span
          className={`block h-full rounded-full ${barClass}`}
          style={{ width: `${share}%` }}
        />
      </span>
      <span className="w-[46px] shrink-0 text-right text-2xs tabular-nums text-ink">
        {formatTokenCount(category.tokens)}
      </span>
    </div>
  );
}

interface ContextUsagePopoverProps {
  threadId: string;
  /** False hides the pill entirely (e.g. non-interactive external sessions). */
  enabled: boolean;
  /** Whether the runtime process is currently live (defaults to `enabled` for backward compat). */
  live?: boolean;
  /** Whether a stopped managed thread can be woken directly from this popover. */
  canActivate?: boolean;
  /** Wake/resume callback for stopped managed sessions. */
  onActivate?: () => Promise<void>;
  /** Compaction must wait while a turn is running. */
  compactDisabled: boolean;
  /** Runtime of the thread; only Claude/Codex support native compaction. */
  runtime?: string | null;
}

/**
 * Composer pill showing how full the context window is, with a frosted-glass
 * breakdown (token counters, category bars, session cost, rate-limit alerts)
 * and a one-click native compaction action.
 */
export function ContextUsagePopover({
  threadId,
  enabled,
  live,
  canActivate = false,
  onActivate,
  compactDisabled,
  runtime = null,
}: ContextUsagePopoverProps) {
  const isLive = live ?? enabled;
  const usageQuery = useThreadContextUsage(threadId, enabled);
  const usage = usageQuery.data?.usage ?? null;
  const isLocalSnapshot = !isLive || usageQuery.data?.source === "local";
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const hoverTimerRef = useRef<number | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const clearHoverTimer = useCallback(() => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearHoverTimer, [clearHoverTimer]);

  const scheduleHoverOpen = useCallback(
    (next: boolean) => {
      if (pinned) return;
      clearHoverTimer();
      hoverTimerRef.current = window.setTimeout(() => {
        hoverTimerRef.current = null;
        setOpen(next);
      }, next ? HOVER_OPEN_DELAY_MS : HOVER_CLOSE_DELAY_MS);
    },
    [pinned, clearHoverTimer],
  );
  const [compactState, setCompactState] = useState<"idle" | "working">("idle");
  const [compactError, setCompactError] = useState<string | null>(null);
  const [compactNotice, setCompactNotice] = useState<string | null>(null);
  const [reinitState, setReinitState] = useState<"idle" | "working">("idle");
  const [reinitError, setReinitError] = useState<string | null>(null);
  const [reinitNotice, setReinitNotice] = useState<string | null>(null);
  const [activating, setActivating] = useState(false);
  // Account summary & plan rate limits (Codex account/read + Claude accountInfo
  // + offline transcript limits for stopped threads). Lazy-fetch when the
  // popover opens so switching threads never fires extra RPCs — live or not.
  const accountQuery = useThreadAccount(threadId, open, open);
  const account = accountQuery.data?.account ?? null;
  const accountLimits = accountQuery.data?.rate_limits ?? [];
  const accountCredits = accountQuery.data?.credits ?? null;
  const accountExtraUsage = accountQuery.data?.extra_usage ?? null;
  const accountSessionDiff = accountQuery.data?.session_diff ?? null;
  const accountResetCredits = accountQuery.data?.reset_credits ?? null;
  const [resetCreditBusy, setResetCreditBusy] = useState(false);
  const [resetCreditNotice, setResetCreditNotice] = useState<string | null>(null);
  // Reset countdowns while an alert is on screen, so "resets in 3 minutes" does
  // not sit frozen after the panel has been open for a while.
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [authInfo, setAuthInfo] = useState<ThreadAuthInfoResponse | null>(null);
  const [providerSession, setProviderSession] = useState<ProviderSessionInfoResponse | null>(null);
  const [authBusy, setAuthBusy] = useState<string | null>(null);
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [pendingLogin, setPendingLogin] = useState<{
    loginId: string | null;
    authUrl: string | null;
    verificationUrl: string | null;
    userCode: string | null;
  } | null>(null);
  // Drafts for API-key style methods (e.g. Codex `apiKey`): the key is typed
  // here and only submitted with the explicit login click.
  const [apiKeyDraft, setApiKeyDraft] = useState<Record<string, string>>({});
  const alertCount = (usage?.rate_limits ?? []).filter((r) => r.status !== "allowed").length;
  const refetchUsageRef = useRef(usageQuery.refetch);
  refetchUsageRef.current = usageQuery.refetch;
  useEffect(() => {
    setAuthInfo(null);
    setProviderSession(null);
    setAuthNotice(null);
    setPendingLogin(null);
    setApiKeyDraft({});
    setResetCreditNotice(null);
    setReinitError(null);
    setReinitNotice(null);
  }, [threadId]);
  useEffect(() => {
    if (!open) return;
    setNowMs(Date.now());
    void refetchUsageRef.current();
  }, [open, threadId]);
  useEffect(() => {
    if (!open || !isLive) return;
    let cancelled = false;
    void api
      .getThreadAuthInfo(threadId)
      .then((res) => {
        if (!cancelled) setAuthInfo(res);
      })
      .catch(() => {
        // non-fatal
      });
    return () => {
      cancelled = true;
    };
  }, [open, threadId, isLive]);
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void api
      .getProviderSessionInfo(threadId)
      .then((res) => {
        if (!cancelled) setProviderSession(res);
      })
      .catch(() => {
        // non-fatal
      });
    return () => {
      cancelled = true;
    };
  }, [open, threadId]);
  useEffect(() => {
    if (!open) return;
    // Reset countdowns tick while any window is on screen (alerts or the
    // account block's meters), so "2 小时后重置" never sits frozen.
    const limitRowsOnScreen =
      alertCount > 0 || accountLimits.some((l) => l.resets_at !== null);
    if (!limitRowsOnScreen) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [open, alertCount, accountLimits]);

  const close = useCallback(() => {
    clearHoverTimer();
    setPinned(false);
    setOpen(false);
  }, [clearHoverTimer]);

  const percent = usage?.percent_used ?? null;
  const tone = contextUsageTone(percent);

  const handleCompact = async () => {
    if (compactState === "working") return;
    setCompactState("working");
    setCompactError(null);
    setCompactNotice(null);
    try {
      const res = await api.compactThread(threadId);
      if (res.supported) {
        setCompactNotice(res.message ?? "已触发上下文压缩");
      } else {
        setCompactError(res.message ?? "当前运行时不支持压缩上下文");
      }
    } catch (err) {
      setCompactError(err instanceof Error ? err.message : String(err));
    } finally {
      setCompactState("idle");
    }
  };

  /** Claude reinitialize: re-send the session's initialize request on the live CLI. */
  const handleReinitialize = async () => {
    if (reinitState === "working") return;
    setReinitState("working");
    setReinitError(null);
    setReinitNotice(null);
    try {
      const res = await api.reinitializeThread(threadId);
      if (res.ok) {
        setReinitNotice(res.message ?? "已重载会话配置");
      } else {
        setReinitError(res.message ?? "当前会话不支持重载");
      }
    } catch (err) {
      setReinitError(err instanceof Error ? err.message : String(err));
    } finally {
      setReinitState("idle");
    }
  };

  const handleActivate = async () => {
    if (!onActivate || activating) return;
    setActivating(true);
    setCompactError(null);
    try {
      await onActivate();
    } catch (err) {
      setCompactError(err instanceof Error ? err.message : String(err));
    } finally {
      setActivating(false);
    }
  };

  /** One-click Codex plan-limit extension: burn a reset credit and refetch. */
  const handleConsumeResetCredit = async () => {
    if (resetCreditBusy) return;
    setResetCreditBusy(true);
    setResetCreditNotice(null);
    try {
      const res = await api.consumeCodexResetCredit(threadId);
      // The runtime outcome already carries a full sentence; the fallbacks only
      // cover runtimes that answered without one.
      setResetCreditNotice(
        res.ok ? (res.message ?? "已使用重置额度") : (res.message ?? "未能使用重置额度"),
      );
      if (res.ok) void accountQuery.refetch();
    } catch (err) {
      setResetCreditNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setResetCreditBusy(false);
    }
  };

  /** API-key style login: the typed key rides the authenticate request body. */
  const submitApiKeyLogin = (methodId: string, methodName: string, apiKey: string) => {
    if (!apiKey.trim() || authBusy !== null) return;
    setAuthBusy(methodId);
    setAuthNotice(null);
    setPendingLogin(null);
    void api
      .authenticateThread(threadId, methodId, apiKey.trim())
      .then((r) => {
        setApiKeyDraft((prev) => ({ ...prev, [methodId]: "" }));
        setAuthNotice(r.ok ? `已使用 ${methodName} 登录` : "认证未完成");
      })
      .catch((err) => setAuthNotice(err instanceof Error ? err.message : String(err)))
      .finally(() => setAuthBusy(null));
  };

  if (!enabled) return null;

  // Claude and Codex expose a native compaction RPC; Antigravity compacts its
  // own conversations through the CLI (idle/live or stopped). Other ACP
  // agents would only ever see the button error out.
  const supportsNativeCompact =
    runtime == null || runtime === "claude" || runtime === "codex" || runtime === "antigravity";
  // `agy conversations compact` works on the CLI's conversation store, so an
  // Antigravity thread needs neither a live session nor prior usage data.
  const agyCompact = runtime === "antigravity";
  const compactBtn = (
    <button
      type="button"
      data-testid="context-compact-btn"
      disabled={
        compactDisabled ||
        compactState === "working" ||
        (!agyCompact && (!isLive || !usage))
      }
      onClick={() => void handleCompact()}
      className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full bg-accent px-2.5 text-2xs font-medium text-on-accent transition-colors hover:bg-accent-deep disabled:opacity-45"
    >
      <Minimize2 className="h-3 w-3" />
      {compactState === "working" ? "压缩中…" : "压缩上下文"}
    </button>
  );
  const categories = orderedCategories(usage?.categories).slice(0, 10);
  const usageRateLimits = usage?.rate_limits ?? [];
  const accountLimitTypes = new Set(accountLimits.map((l) => l.rate_limit_type));
  // Avoid duplicating rate limits that are already rendered in the account block.
  const rateLimits = usageRateLimits.filter((r) => !accountLimitTypes.has(r.rate_limit_type));
  const alerts = rateLimits.filter((r) => r.status !== "allowed");
  const healthy = rateLimits.filter((r) => r.status === "allowed" && r.utilization !== null);
  // Codex `account/usage/read` numeric summary: a few counters from its
  // `summary` object (falling back to top-level numbers), kept compact so
  // unknown fields still render readably.
  const usageRecord = accountQuery.data?.usage ?? null;
  const usageSummary =
    usageRecord && typeof usageRecord.summary === "object" && usageRecord.summary !== null && !Array.isArray(usageRecord.summary)
      ? (usageRecord.summary as Record<string, unknown>)
      : null;
  const usageNumbers = Object.entries(usageSummary ?? usageRecord ?? {})
    .filter(([, v]) => typeof v === "number" && Number.isFinite(v) && v >= 0)
    .slice(0, 4) as Array<[string, number]>;
  const showAccountBlock =
    Boolean(account) ||
    accountLimits.length > 0 ||
    Boolean(accountCredits?.has_credits) ||
    Boolean(accountExtraUsage?.is_enabled) ||
    Boolean(accountSessionDiff) ||
    usageNumbers.length > 0 ||
    (accountResetCredits?.available ?? 0) > 0;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-testid="context-usage-pill"
        aria-label="上下文用量"
        aria-haspopup="dialog"
        aria-expanded={open}
        onMouseEnter={() => scheduleHoverOpen(true)}
        onMouseLeave={() => scheduleHoverOpen(false)}
        onClick={() => {
          clearHoverTimer();
          setOpen((prev) => {
            const next = pinned ? !prev : true;
            setPinned(next);
            return next;
          });
        }}
        onKeyDown={(e) => {
          if (open) return;
          if (e.key === "ArrowUp" || e.key === "ArrowDown" || e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            clearHoverTimer();
            setPinned(true);
            setOpen(true);
          }
        }}
        className={`inline-flex h-7 items-center justify-center rounded-full text-2xs font-medium transition-colors ${
          percent === null ? "w-7" : "gap-1 px-1.5"
        } ${
          open ? "bg-tile-active text-ink" : "text-ink-muted hover:bg-tile-hover hover:text-ink"
        }`}
      >
        <svg aria-hidden="true" viewBox="0 0 18 18" className="h-4 w-4 shrink-0 -rotate-90">
          <circle cx="9" cy="9" r="7" fill="none" strokeWidth="2" className="stroke-line-strong/80" />
          <circle
            cx="9"
            cy="9"
            r="7"
            fill="none"
            strokeWidth="2"
            strokeLinecap="round"
            strokeDasharray={`${RING_CIRCUMFERENCE}`}
            strokeDashoffset={`${RING_CIRCUMFERENCE * (1 - Math.min(100, Math.max(0, percent ?? 0)) / 100)}`}
            className={
              percent === null
                ? "stroke-ink-faint/40"
                : tone === "danger"
                  ? "stroke-danger"
                  : tone === "warning"
                    ? "stroke-warning"
                    : "stroke-accent"
            }
          />
        </svg>
        {percent !== null && (
          <span
            data-testid="context-usage-percent"
            className={`tabular-nums ${
              tone === "danger"
                ? "text-danger"
                : tone === "warning"
                  ? "text-warning"
                  : "text-ink"
            }`}
          >
            {Math.round(percent)}%
          </span>
        )}
      </button>

      <AnchoredPopover
        open={open}
        onClose={close}
        anchorRef={triggerRef}
        ariaLabel="上下文用量"
        testId="context-usage-popover"
        align="right"
        width={320}
      >
        <div
          onMouseEnter={() => clearHoverTimer()}
          onMouseLeave={() => scheduleHoverOpen(false)}
        >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div
              data-testid="context-usage-headline"
              className={`text-base-plus font-semibold leading-tight tabular-nums ${
                percent === null
                  ? "text-ink"
                  : tone === "danger"
                    ? "text-danger"
                    : tone === "warning"
                      ? "text-warning"
                      : "text-ink"
              }`}
            >
              {percent !== null
                ? `上下文已用 ${Math.round(percent)}%`
                : usage && usage.total_tokens > 0
                  ? `已用 ${formatTokenCount(usage.total_tokens)}`
                  : "上下文用量"}
            </div>
            <div className="mt-0.5 text-2xs tabular-nums text-ink-muted">
              {usage
                ? `${formatTokenCount(usage.total_tokens)}${
                    usage.context_window ? ` / ${formatTokenCount(usage.context_window)}` : ""
                  }${isLocalSnapshot ? " · 本机记录" : ""}`
                : "暂无用量记录"}
            </div>
          </div>
          {!isLive && canActivate && onActivate ? (
            <div className="flex shrink-0 items-center gap-1.5">
              {agyCompact && compactBtn}
              <button
                type="button"
                data-testid="context-activate-btn"
                disabled={activating}
                onClick={() => void handleActivate()}
                className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full bg-accent px-2.5 text-2xs font-medium text-on-accent transition-colors hover:bg-accent-deep disabled:opacity-45"
              >
                {activating ? "连接中…" : "连接会话"}
              </button>
            </div>
          ) : supportsNativeCompact ? (
            <div className="flex shrink-0 items-center gap-1.5">
              {runtime === "claude" && (
                <button
                  type="button"
                  data-testid="claude-reinitialize-btn"
                  disabled={!isLive || reinitState === "working"}
                  title="重新加载 CLI 配置与 Hooks"
                  onClick={() => void handleReinitialize()}
                  className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full border border-line bg-elev px-2.5 text-2xs font-medium text-ink-muted transition-colors hover:text-ink disabled:opacity-45"
                >
                  <RefreshCw className="h-3 w-3" />
                  {reinitState === "working" ? "重载中…" : "重载会话"}
                </button>
              )}
              {compactBtn}
            </div>
          ) : null}
        </div>

        {compactError && (
          <div role="alert" className="mt-2 rounded-lg bg-danger-soft px-2.5 py-1.5 text-2xs text-danger">
            无法压缩：{compactError}
          </div>
        )}
        {compactNotice && !compactError && (
          <div className="mt-2 rounded-lg bg-success-soft px-2.5 py-1.5 text-2xs text-success">
            {compactNotice}
          </div>
        )}
        {reinitError && (
          <div role="alert" className="mt-2 rounded-lg bg-danger-soft px-2.5 py-1.5 text-2xs text-danger">
            无法重载：{reinitError}
          </div>
        )}
        {reinitNotice && !reinitError && (
          <div
            data-testid="claude-reinitialize-notice"
            className="mt-2 rounded-lg bg-success-soft px-2.5 py-1.5 text-2xs text-success"
          >
            {reinitNotice}
          </div>
        )}

        {/* Account summary, plan rate-limit meters and credit surfaces
            (rendered even before first token usage, live or offline). */}
        {showAccountBlock && (
          <div className="mt-3 space-y-1.5 border-t border-line pt-2.5" data-testid="context-account-block">
            <div className="text-2xs font-medium text-ink-muted">账号与套餐</div>
            {account && (
              <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-2xs" data-testid="context-account-summary">
                {account.email && (
                  <span className="truncate text-ink" title={account.email}>
                    {account.email}
                  </span>
                )}
                {account.plan && <span className="rounded bg-elev px-1.5 text-ink-muted">{account.plan}</span>}
                {account.workspace && (
                  <span className="truncate text-ink-faint" title={account.workspace}>
                    {account.workspace}
                  </span>
                )}
                {account.auth_mode && (
                  <span className="font-mono text-ink-faint" title="认证方式">
                    {account.auth_mode}
                  </span>
                )}
                {account.api_provider && (
                  <span className="font-mono text-ink-faint" title="API 通道">
                    {account.api_provider}
                  </span>
                )}
                {!account.email && !account.plan && !account.workspace && !account.auth_mode && (
                  <span className="text-ink-faint">已登录（运行时未提供详情）</span>
                )}
              </div>
            )}
            {accountLimits.length > 0 && (
              <div className="space-y-1" data-testid="context-account-rate-limits">
                {accountLimits.map((limit) => (
                  <RateLimitMeterRow key={limit.rate_limit_type} limit={limit} nowMs={nowMs} />
                ))}
              </div>
            )}
            {(accountCredits?.has_credits || accountExtraUsage?.is_enabled || accountSessionDiff) && (
              <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-2xs text-ink-muted">
                {accountCredits?.has_credits && (
                  <span data-testid="context-account-credits" className="tabular-nums">
                    Credits {accountCredits.unlimited ? "无限" : (accountCredits.balance ?? "—")}
                  </span>
                )}
                {accountExtraUsage?.is_enabled && (
                  <span data-testid="context-account-extra-usage" className="tabular-nums">
                    额外用量
                    {accountExtraUsage.used_credits !== null
                      ? ` ${accountExtraUsage.used_credits}${accountExtraUsage.monthly_limit !== null ? ` / ${accountExtraUsage.monthly_limit}` : ""}${accountExtraUsage.currency ? ` ${accountExtraUsage.currency}` : ""}`
                      : ""}
                    {accountExtraUsage.utilization !== null ? `（${Math.round(accountExtraUsage.utilization)}%）` : ""}
                  </span>
                )}
                {accountSessionDiff && (
                  <span data-testid="context-account-session-diff" className="tabular-nums">
                    会话改动 +{accountSessionDiff.lines_added} / -{accountSessionDiff.lines_removed} 行
                  </span>
                )}
              </div>
            )}
            {usageNumbers.length > 0 && (
              <div
                data-testid="context-account-usage-summary"
                className="flex flex-wrap gap-x-3 gap-y-0.5 text-2xs text-ink-faint"
              >
                {usageNumbers.map(([key, value]) => (
                  <span key={key} className="tabular-nums" title={key}>
                    {key.replace(/_/g, " ")} {value.toLocaleString()}
                  </span>
                ))}
              </div>
            )}
            {(accountResetCredits?.available ?? 0) > 0 && (
              <div className="flex items-center justify-between gap-2 text-2xs">
                <span className="tabular-nums text-ink-muted">
                  可用重置额度 × {accountResetCredits!.available}
                </span>
                <button
                  type="button"
                  data-testid="context-reset-credit-btn"
                  disabled={resetCreditBusy}
                  title="消耗 1 次重置额度，立即解除当前限额"
                  onClick={() => void handleConsumeResetCredit()}
                  className="inline-flex h-5 shrink-0 items-center gap-1 rounded border border-line bg-elev px-1.5 text-2xs text-ink-muted transition-colors hover:text-ink disabled:opacity-45"
                >
                  {resetCreditBusy ? "使用中…" : "使用重置额度"}
                </button>
              </div>
            )}
            {resetCreditNotice && (
              <div className="text-2xs text-ink-faint" data-testid="context-reset-credit-notice">
                {resetCreditNotice}
              </div>
            )}
          </div>
        )}

        {/* Login / logout controls are independent of the account row: a logged-out
            user (account === null, no rate limits) still needs to see them. */}
        {authInfo?.supported && (authInfo.methods.length > 0 || authInfo.can_logout) && (
          <div className="mt-3 space-y-1.5 border-t border-line pt-2.5" data-testid="context-acp-auth-controls">
                <div className="flex flex-wrap items-center gap-1">
                  {authInfo.methods.map((m) =>
                    m.apiKey || m.id === "apiKey" ? (
                      <span
                        key={m.id}
                        className="inline-flex h-5 items-center gap-1"
                        data-testid={`acp-auth-apikey-${m.id}`}
                      >
                        <input
                          type="password"
                          aria-label={`${m.name} 密钥`}
                          value={apiKeyDraft[m.id] ?? ""}
                          onChange={(e) =>
                            setApiKeyDraft((prev) => ({ ...prev, [m.id]: e.target.value }))
                          }
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && (apiKeyDraft[m.id] ?? "").trim()) {
                              e.preventDefault();
                              submitApiKeyLogin(m.id, m.name, (apiKeyDraft[m.id] ?? "").trim());
                            }
                          }}
                          placeholder={m.description ?? "粘贴 API Key"}
                          className="h-5 w-36 rounded border border-line bg-elev px-1.5 font-mono text-2xs text-ink focus:border-ink focus:outline-none"
                        />
                        <button
                          type="button"
                          data-testid={`acp-auth-login-${m.id}`}
                          disabled={authBusy !== null || !(apiKeyDraft[m.id] ?? "").trim()}
                          title={m.description ?? `使用 ${m.name} 认证`}
                          onClick={() => submitApiKeyLogin(m.id, m.name, (apiKeyDraft[m.id] ?? "").trim())}
                          className="inline-flex h-5 items-center gap-1 rounded border border-line bg-elev px-1.5 text-2xs text-ink-muted hover:text-ink disabled:opacity-45"
                        >
                          <KeyRound className="h-2.5 w-2.5" />
                          {m.name}
                        </button>
                      </span>
                    ) : (
                      <button
                        key={m.id}
                        type="button"
                        data-testid={`acp-auth-login-${m.id}`}
                        disabled={authBusy !== null}
                        title={m.description ?? `使用 ${m.name} 认证`}
                        onClick={() => {
                          setAuthBusy(m.id);
                          setAuthNotice(null);
                          setPendingLogin(null);
                          void api
                            .authenticateThread(threadId, m.id)
                            .then((r) => {
                              if (r.auth_url || r.verification_url || r.user_code || r.login_id) {
                                setPendingLogin({
                                  loginId: r.login_id ?? null,
                                  authUrl: r.auth_url ?? null,
                                  verificationUrl: r.verification_url ?? null,
                                  userCode: r.user_code ?? null,
                                });
                                setAuthNotice(r.user_code ? `请在浏览器输入验证码 ${r.user_code}` : `已生成 ${m.name} 登录链接`);
                              } else {
                                setAuthNotice(r.ok ? `已触发 ${m.name} 认证` : "认证未完成");
                              }
                            })
                            .catch((err) => setAuthNotice(err instanceof Error ? err.message : String(err)))
                            .finally(() => setAuthBusy(null));
                        }}
                        className="inline-flex h-5 items-center gap-1 rounded border border-line bg-elev px-1.5 text-2xs text-ink-muted hover:text-ink disabled:opacity-45"
                      >
                        <KeyRound className="h-2.5 w-2.5" />
                        {m.name}
                      </button>
                    ),
                  )}
                  {authInfo.can_logout && (
                    <button
                      type="button"
                      data-testid="acp-auth-logout-btn"
                      disabled={authBusy !== null}
                      onClick={() => {
                        setAuthBusy("logout");
                        setAuthNotice(null);
                        setPendingLogin(null);
                        void api
                          .logoutThreadAuth(threadId)
                          .then((r) => setAuthNotice(r.ok ? "已登出当前运行时账号" : "登出失败"))
                          .catch((err) => setAuthNotice(err instanceof Error ? err.message : String(err)))
                          .finally(() => setAuthBusy(null));
                      }}
                      className="inline-flex h-5 items-center gap-1 rounded border border-line bg-elev px-1.5 text-2xs text-danger/80 hover:text-danger disabled:opacity-45"
                    >
                      <LogOut className="h-2.5 w-2.5" />
                      登出
                    </button>
                  )}
                </div>
                {pendingLogin && (
                  <div
                    data-testid="context-auth-pending"
                    className="flex flex-wrap items-center gap-1.5 rounded-lg border border-line bg-surface px-2 py-1.5 text-2xs"
                  >
                    {(pendingLogin.authUrl || pendingLogin.verificationUrl) && (
                      <a
                        href={pendingLogin.authUrl ?? pendingLogin.verificationUrl ?? undefined}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="font-medium text-accent underline"
                      >
                        打开登录页
                      </a>
                    )}
                    {pendingLogin.userCode && (
                      <code className="rounded bg-elev px-1.5 py-0.5 font-mono font-semibold text-ink">
                        {pendingLogin.userCode}
                      </code>
                    )}
                    {pendingLogin.loginId && (
                      <button
                        type="button"
                        data-testid="auth-login-cancel-btn"
                        disabled={authBusy !== null}
                        onClick={() => {
                          const id = pendingLogin.loginId;
                          if (!id) return;
                          setAuthBusy("cancel");
                          void api
                            .cancelThreadAuth(threadId, id)
                            .then(() => {
                              setPendingLogin(null);
                              setAuthNotice("已取消登录");
                            })
                            .catch((err) => setAuthNotice(err instanceof Error ? err.message : String(err)))
                            .finally(() => setAuthBusy(null));
                        }}
                        className="ml-auto rounded border border-line px-1.5 py-0.5 text-2xs text-ink-muted hover:text-ink disabled:opacity-45"
                      >
                        取消
                      </button>
                    )}
                  </div>
                )}
                {authNotice && <div className="text-2xs text-ink-faint">{authNotice}</div>}
              </div>
        )}

        {usage && (
          <>
            <div className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1">
              <TokenRow label="输入" value={usage.input_tokens} />
              <TokenRow label="输出" value={usage.output_tokens} />
              <TokenRow label="缓存读取" value={usage.cache_read_tokens} />
              <TokenRow label="缓存写入" value={usage.cache_creation_tokens} />
              {usage.cumulative_tokens !== undefined && (
                <TokenRow label="会话累计" value={usage.cumulative_tokens} />
              )}
            </div>

            {categories.length > 0 && (
              <div className="mt-3 space-y-1.5" data-testid="context-usage-categories">
                <div className="text-2xs font-medium text-ink-muted">上下文构成</div>
                {categories.map((category) => (
                  <CategoryBar
                    key={category.id ?? category.name}
                    category={category}
                    contextWindow={usage.context_window}
                  />
                ))}
              </div>
            )}

            {(usage.total_cost_usd !== undefined || rateLimits.length > 0) && (
              <div className="mt-3 space-y-1.5 border-t border-line pt-2.5">
                {usage.total_cost_usd !== undefined && (
                  <div className="flex items-center justify-between text-2xs">
                    <span className="text-ink-muted">本次会话花费</span>
                    <span data-testid="context-session-cost" className="tabular-nums text-ink">
                      {formatSessionCost(usage.total_cost_usd)}
                    </span>
                  </div>
                )}
                {alerts.map((limit) => (
                  <RateLimitAlert key={limit.rate_limit_type} limit={limit} nowMs={nowMs} />
                ))}
                {alerts.length === 0 && healthy.length > 0 && (
                  <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-2xs text-ink-muted">
                    {healthy.map((limit) => (
                      <span key={limit.rate_limit_type} className="tabular-nums">
                        {rateLimitLabel(limit.rate_limit_type)} {Math.round(limit.utilization ?? 0)}%
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}
            {usage.model && (
              <div className="mt-2 truncate text-2xs text-ink-faint" title={usage.model}>
                {usage.model}
              </div>
            )}
          </>
        )}

        {providerSession?.supported && (providerSession.info || (providerSession.sessions?.length ?? 0) > 0) && (
          <div
            data-testid="context-provider-session"
            className="mt-3 space-y-1 border-t border-line pt-2.5 text-2xs text-ink-muted"
          >
            <div className="font-medium text-ink-muted">会话信息</div>
            {providerSession.info && (
              <div className="space-y-0.5">
                {(providerSession.info.custom_title || providerSession.info.summary) && (
                  <div className="truncate text-ink">
                    {providerSession.info.custom_title || providerSession.info.summary}
                  </div>
                )}
                <div className="flex flex-wrap gap-x-2.5 gap-y-0.5 font-mono text-ink-faint">
                  <span>{providerSession.info.session_id.slice(0, 12)}</span>
                  {providerSession.info.git_branch && <span>⎇ {providerSession.info.git_branch}</span>}
                  {providerSession.info.tag && <span>#{providerSession.info.tag}</span>}
                </div>
              </div>
            )}
            {!providerSession.info && providerSession.sessions && providerSession.sessions.length > 0 && (
              <div className="text-ink-faint">发现 {providerSession.sessions.length} 条原会话记录</div>
            )}
          </div>
        )}
        </div>
      </AnchoredPopover>
    </>
  );
}

function RateLimitAlert({ limit, nowMs }: { limit: ThreadRateLimitInfo; nowMs: number }) {
  const rejected = limit.status === "rejected";
  const countdown = formatResetCountdown(limit.resets_at, nowMs);
  const utilization = limit.utilization !== null ? `已用 ${Math.round(limit.utilization)}%` : "";
  return (
    <div
      role="alert"
      data-testid="context-rate-limit-alert"
      className={`flex items-start gap-1.5 rounded-lg px-2 py-1.5 text-2xs ${
        rejected ? "bg-danger-soft text-danger" : "bg-warning-soft text-warning"
      }`}
    >
      <AlertTriangle className="mt-px h-3 w-3 shrink-0" />
      <span className="min-w-0 flex-1">
        {rateLimitLabel(limit.rate_limit_type)}
        {rejected ? "已达上限" : "接近上限"}
        {utilization ? `，${utilization}` : ""}
        {countdown ? `，${countdown}` : ""}
      </span>
    </div>
  );
}

/**
 * One account plan-limit window as a compact meter: label · percent · reset
 * countdown. The countdown renders for healthy windows too — knowing a limit
 * resets in 2 hours matters before it is about to trip.
 */
function RateLimitMeterRow({ limit, nowMs }: { limit: ThreadRateLimitInfo; nowMs: number }) {
  const label = limit.label ?? rateLimitLabel(limit.rate_limit_type);
  const countdown = formatResetCountdown(limit.resets_at, nowMs);
  const utilization = Math.max(0, Math.min(100, limit.utilization ?? 0));
  const toneClass =
    limit.status === "rejected" ? "text-danger" : limit.status === "allowed_warning" ? "text-warning" : "text-ink";
  const barClass =
    limit.status === "rejected" ? "bg-danger" : limit.status === "allowed_warning" ? "bg-warning" : "bg-accent";
  return (
    <div data-testid="context-account-rate-limit">
      <div className="flex items-center gap-2">
        <span className="w-[92px] shrink-0 truncate text-2xs text-ink-muted" title={label}>
          {label}
        </span>
        <span className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-tile">
          <span
            data-testid="context-rate-limit-bar"
            className={`block h-full rounded-full ${barClass}`}
            style={{ width: `${limit.utilization === null ? 0 : utilization}%` }}
          />
        </span>
        <span className={`w-9 shrink-0 text-right text-2xs tabular-nums ${toneClass}`}>
          {limit.utilization === null ? "—" : `${Math.round(utilization)}%`}
        </span>
      </div>
      {countdown && (
        <div className="pl-[104px] text-2xs tabular-nums text-ink-faint" data-testid="context-rate-limit-countdown">
          {countdown}
        </div>
      )}
    </div>
  );
}
