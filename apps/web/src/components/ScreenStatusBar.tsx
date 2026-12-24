import { useMemo, type ReactNode } from "react";
import type {
  AgentThread,
  CliProbeEntry,
  SystemNetworkInfo,
  ThreadAccountResponse,
  ThreadRateLimitInfo,
} from "@conflux/shared";
import type { MainScreen } from "./ActivityRail";
import {
  contextUsageTone,
  formatResetCountdown,
  formatTokenCount,
  rateLimitLabel,
} from "./ContextUsagePopover";
import { useSkillsInventory, useThreadAccount, useThreadContextUsage } from "../hooks";

export interface ScreenStatusBarProps {
  screen: MainScreen;
  activeThread: AgentThread | null;
  /** Workspace git branch (falls back to the thread's worktree/base branch). */
  branch: string | null;
  diffAdded: number;
  diffDeleted: number;
  prChecks: { number: number; passed: number; total: number } | null;
  graph: { nodes: number; edges: number } | null;
  activeCallCount: number;
  network: SystemNetworkInfo | null;
  cliProbes: CliProbeEntry[];
  pluginCounts: { enabled: number; total: number } | null;
}

function isFiveHourWindow(limit: ThreadRateLimitInfo): boolean {
  return limit.rate_limit_type === "five_hour" || limit.window_duration_mins === 300;
}

function isSevenDayWindow(limit: ThreadRateLimitInfo): boolean {
  return limit.rate_limit_type.startsWith("seven_day") || limit.window_duration_mins === 10080;
}

/** Danger when rejected/full, warning when nearing the cap; otherwise inherit. */
function rateLimitToneClass(limit: ThreadRateLimitInfo): string {
  const utilization = limit.utilization ?? 0;
  if (limit.status === "rejected" || utilization >= 100) return "text-danger";
  if (limit.status === "allowed_warning" || utilization >= 80) return "text-warning";
  return "";
}

/** One concise factual line for threads whose engine reported no windows. */
function quietLimitTooltip(
  thread: AgentThread,
  account: ThreadAccountResponse | undefined,
): string {
  if (thread.runtime === "acp") return "当前引擎未提供 5h 限额";
  if (thread.runtime === "antigravity") {
    return account && !account.supported ? "需 agy 登录以读取配额" : "暂无 5h 限额";
  }
  return "暂无 5h 限额（需官方订阅或运行后上报）";
}

function RateLimitChip({ label, limit }: { label: string; limit: ThreadRateLimitInfo }) {
  const tone = rateLimitToneClass(limit);
  const countdown = formatResetCountdown(limit.resets_at, Date.now());
  const title = `${rateLimitLabel(limit.rate_limit_type)} ${
    limit.utilization !== null ? `${Math.round(limit.utilization)}%` : "已限流"
  }${countdown ? ` · ${countdown}` : ""}`;
  return (
    <span className={tone} title={title}>
      {label} {limit.utilization !== null ? `${Math.round(limit.utilization)}%` : "—"}
    </span>
  );
}

/**
 * Bottom status bar, strictly isolated per screen: workspace git/context/quota
 * facts never leak into the graph, skills, plugins or settings screens.
 */
export function ScreenStatusBar({
  screen,
  activeThread,
  branch,
  diffAdded,
  diffDeleted,
  prChecks,
  graph,
  activeCallCount,
  network,
  cliProbes,
  pluginCounts,
}: ScreenStatusBarProps) {
  // Workspace-only telemetry: the usage/account queries run solely for the
  // active workspace thread, so other screens never poll thread state.
  const usageThreadId = screen === "workspace" ? (activeThread?.id ?? null) : null;
  const usageQuery = useThreadContextUsage(usageThreadId);
  const accountEnabled = Boolean(
    activeThread && (activeThread.kind === "managed" || activeThread.origin === "observed"),
  );
  const accountQuery = useThreadAccount(usageThreadId, accountEnabled);
  const skillsQuery = useSkillsInventory(screen === "skills");

  const usage = usageQuery.data?.usage ?? null;
  const limits = useMemo(() => {
    const accountLimits = accountQuery.data?.rate_limits ?? [];
    const usageLimits = usage?.rate_limits ?? [];
    if (accountLimits.length === 0 && usageLimits.length === 0) return [];
    const accountTypes = new Set(accountLimits.map((r) => r.rate_limit_type));
    return [...accountLimits, ...usageLimits.filter((r) => !accountTypes.has(r.rate_limit_type))];
  }, [accountQuery.data, usage]);
  const fiveHour = limits.find(isFiveHourWindow) ?? null;
  const sevenDay = limits.find(isSevenDayWindow) ?? null;

  const hostPort = network ? `${network.preferred_ip}:${network.port}` : "localhost:9527";
  const readyRuntimes = cliProbes.filter((p) => p.available);
  const skillTargets = readyRuntimes
    .filter((p) => p.runtime !== "acp")
    .map((p) => p.runtime)
    .join(" · ");

  let left: ReactNode;
  let right: ReactNode;

  if (screen === "workspace") {
    left = (
      <div className="flex items-center gap-3 overflow-hidden">
        <span className="truncate">⎇ {branch ?? "—"}</span>
        {(diffAdded > 0 || diffDeleted > 0) && (
          <span>
            <span className="text-success">+{diffAdded}</span>{" "}
            <span className="text-danger">-{diffDeleted}</span>
          </span>
        )}
        {prChecks && prChecks.total > 0 && (
          <span className={prChecks.passed < prChecks.total ? "text-warning" : "text-success"}>
            PR #{prChecks.number} · {prChecks.passed}/{prChecks.total} checks
          </span>
        )}
      </div>
    );

    const contextText = usage
      ? `${formatTokenCount(usage.total_tokens)}${
          usage.context_window ? ` / ${formatTokenCount(usage.context_window)}` : ""
        }`
      : null;
    const contextTone = contextUsageTone(usage?.percent_used ?? null);
    const quietLimits =
      accountEnabled && !accountQuery.isPending && fiveHour === null && sevenDay === null;

    right = (
      <div className="hidden items-center gap-3 sm:flex">
        {contextText && (
          <span
            data-testid="statusbar-context-usage"
            title={
              usage?.percent_used != null
                ? `上下文已用 ${Math.round(usage.percent_used)}%`
                : "上下文用量"
            }
          >
            context{" "}
            <span
              className={
                contextTone === "danger"
                  ? "text-danger"
                  : contextTone === "warning"
                    ? "text-warning"
                    : ""
              }
            >
              {contextText}
            </span>
          </span>
        )}
        {(fiveHour || sevenDay) && (
          <span data-testid="statusbar-rate-limits" className="inline-flex items-center gap-3">
            {fiveHour && <RateLimitChip label="5h" limit={fiveHour} />}
            {sevenDay && <RateLimitChip label="7d" limit={sevenDay} />}
          </span>
        )}
        {quietLimits && activeThread && (
          <span
            data-testid="statusbar-rate-limits"
            title={quietLimitTooltip(activeThread, accountQuery.data)}
          >
            5h —
          </span>
        )}
        <span className="text-success" title={hostPort}>
          ● MCP 已就绪
        </span>
      </div>
    );
  } else if (screen === "graph") {
    left = (
      <div className="flex items-center gap-3 overflow-hidden">
        <span>
          拓扑 {graph?.nodes ?? 0} 节点 · {graph?.edges ?? 0} 连接
        </span>
        <span>活跃通话 {activeCallCount}</span>
      </div>
    );
    right = (
      <div className="hidden items-center gap-3 sm:flex">
        <span title="本机服务地址">{hostPort}</span>
      </div>
    );
  } else if (screen === "skills") {
    const inventory = skillsQuery.data;
    left = (
      <div className="flex items-center gap-3 overflow-hidden">
        <span>Skills 工作台</span>
        {inventory && (
          <span>
            {inventory.skills.length} 个 Skill · {inventory.projects.length} 个项目
          </span>
        )}
      </div>
    );
    right = (
      <div className="hidden items-center gap-3 sm:flex">
        <span title="可部署的本地运行时">{skillTargets ? `目标 ${skillTargets}` : "暂无可用运行时"}</span>
      </div>
    );
  } else if (screen === "plugins") {
    left = (
      <div className="flex items-center gap-3 overflow-hidden">
        <span>插件系统</span>
        {pluginCounts && (
          <span>
            {pluginCounts.enabled}/{pluginCounts.total} 启用
          </span>
        )}
      </div>
    );
    right = (
      <div className="hidden items-center gap-3 sm:flex">
        <span title="本机 MCP 服务地址">{network?.mcp_http_url ?? `${hostPort}/mcp`}</span>
      </div>
    );
  } else {
    left = (
      <div className="flex items-center gap-3 overflow-hidden">
        <span>
          引擎 {readyRuntimes.length}/{cliProbes.length} 就绪
        </span>
      </div>
    );
    right = (
      <div className="hidden items-center gap-3 sm:flex">
        <span title="本机服务端口">:{network?.port ?? 9527}</span>
      </div>
    );
  }

  return (
    <footer
      data-testid={`${screen}-statusbar`}
      className="cfx-skin-statusbar relative z-10 flex h-6 shrink-0 select-none items-center justify-between gap-4 border-t border-line/40 bg-surface px-3 font-mono text-2xs text-ink-faint/80"
    >
      {left}
      {right}
    </footer>
  );
}
