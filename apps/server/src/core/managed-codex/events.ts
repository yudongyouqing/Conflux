import { clipTail, type ThreadGoalInfo, type ThreadRateLimitInfo } from "@conflux/shared";
import type { ManagedEventType } from "../managed/adapter.js";
import { normalizeCodexRateLimitSnapshot } from "./rate-limits.js";

/** Upper bound for one streamed command-output chunk carried in a live frame. */
const OUTPUT_DELTA_MAX_CHARS = 16 * 1024;
/** Upper bound for one streamed turn-level diff snapshot. */
const DIFF_MAX_CHARS = 64 * 1024;
/** Upper bound for one streamed plan delta. */
const PLAN_DELTA_MAX_CHARS = 16 * 1024;

/**
 * Normalize official app-server notifications into Conflux's replayable
 * event vocabulary. Pure functions — the manager owns state and effects.
 *
 * Terminal semantics: only `turn/completed` is terminal for a run. The
 * final text is the LAST completed agentMessage ITEM by item id — deltas are
 * progress display only and never concatenated onto the final text (the
 * completed item already contains the whole message; concatenating both
 * would duplicate it).
 */

type EventBody = {
  type: ManagedEventType;
  payload: Record<string, unknown>;
  /** High-frequency progress: published live only, never persisted. */
  ephemeral?: true;
};

function finiteCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const GOAL_STATUSES = new Set([
  "active",
  "paused",
  "blocked",
  "usageLimited",
  "budgetLimited",
  "complete",
]);

/**
 * Project the app-server's `ThreadGoal` onto the shared wire shape. An
 * unreadable or goal-less payload yields null (callers render "no goal set").
 */
export function normalizeCodexThreadGoal(raw: unknown): ThreadGoalInfo | null {
  if (!isRecord(raw)) return null;
  const objective = typeof raw.objective === "string" ? raw.objective.trim().slice(0, 2000) : "";
  if (!objective) return null;
  const rawStatus = typeof raw.status === "string" ? raw.status : "";
  const status: ThreadGoalInfo["status"] = GOAL_STATUSES.has(rawStatus)
    ? (rawStatus as ThreadGoalInfo["status"])
    : "active";
  const tokenBudget = finiteCount(raw.tokenBudget);
  return {
    objective,
    status,
    token_budget: tokenBudget !== undefined ? Math.floor(tokenBudget) : null,
    tokens_used: finiteCount(raw.tokensUsed) ?? 0,
    time_used_seconds: finiteCount(raw.timeUsedSeconds) ?? 0,
    created_at: finiteCount(raw.createdAt) ?? 0,
    updated_at: finiteCount(raw.updatedAt) ?? 0,
  };
}

/**
 * Map one `RateLimitSnapshot` onto the shared rate-limit rows. The snapshot's
 * two windows (primary/secondary) become separate entries keyed by the limit
 * id (or, when the window length is known, the semantic 5h/7d bucket name) so
 * the UI can label them; a snapshot reporting `rateLimitReachedType` reads as
 * rejected, a high utilization as allowed_warning.
 */
function rateLimitsFromSnapshot(params: unknown): ThreadRateLimitInfo[] | null {
  const p = (params ?? {}) as {
    rateLimits?: unknown;
  };
  const snap = isRecord(p.rateLimits) ? p.rateLimits : isRecord(params) ? (params as Record<string, unknown>) : null;
  if (!snap) return null;
  const out = normalizeCodexRateLimitSnapshot(snap);
  return out.length > 0 ? out : null;
}

/** One `HookRunSummary` projected onto the canonical hook frame payload. */
function hookEvent(params: unknown, phase: "started" | "completed"): EventBody | null {
  const p = (params ?? {}) as { run?: unknown; threadId?: unknown; turnId?: unknown };
  const run = isRecord(p.run) ? p.run : null;
  if (!run) return null;
  const hookId = typeof run.id === "string" ? run.id : "";
  const hookName = typeof run.eventName === "string" ? run.eventName : "";
  if (!hookId && !hookName) return null;
  const payload: Record<string, unknown> = {
    phase: "hook",
    hookPhase: phase,
    ...(hookId ? { hookId } : {}),
    ...(hookName ? { hookName } : {}),
  };
  const statusMessage = typeof run.statusMessage === "string" ? run.statusMessage : "";
  if (phase === "completed") {
    if (typeof run.status === "string") payload.outcome = run.status;
    if (statusMessage) payload.text = statusMessage.slice(0, 600);
  } else if (statusMessage) {
    payload.text = statusMessage.slice(0, 600);
  }
  return { type: "status", payload, ephemeral: true };
}

/**
 * `thread/tokenUsage/updated` → token usage snapshot. App-Server v2 nests the
 * per-request breakdown in `usage.last` and the running session total in
 * `usage.total.totalTokens`; older builds use flat `lastTokenUsage` /
 * `totalTokens`. `last` is the context of the most recent request (what the
 * window gauge measures). OpenAI semantics: `inputTokens` already contains
 * `cachedInputTokens`, so a missing per-request total falls back to
 * input+output and never adds the cached share on top.
 */
function tokenUsageEvent(params: unknown): EventBody | null {
  const p = (params ?? {}) as { tokenUsage?: unknown; token_usage?: unknown };
  const usage = isRecord(p.tokenUsage)
    ? p.tokenUsage
    : isRecord(p.token_usage)
      ? p.token_usage
      : isRecord(params)
        ? (params as Record<string, unknown>)
        : null;
  if (!usage) return null;
  const last = isRecord(usage.last)
    ? usage.last
    : isRecord(usage.lastTokenUsage)
      ? usage.lastTokenUsage
      : isRecord(usage.last_token_usage)
        ? usage.last_token_usage
        : null;
  const inputTokens =
    finiteCount(last?.inputTokens) ?? finiteCount(last?.input_tokens);
  const outputTokens =
    finiteCount(last?.outputTokens) ?? finiteCount(last?.output_tokens);
  const cachedInputTokens =
    finiteCount(last?.cachedInputTokens) ?? finiteCount(last?.cached_input_tokens);
  const totalTokens =
    finiteCount(last?.totalTokens) ??
    finiteCount(last?.total_tokens) ??
    (inputTokens !== undefined || cachedInputTokens !== undefined || outputTokens !== undefined
      ? (inputTokens ?? cachedInputTokens ?? 0) + (outputTokens ?? 0)
      : undefined);
  const totalUsage = isRecord(usage.total) ? usage.total : null;
  const cumulativeTokens =
    finiteCount(totalUsage?.totalTokens) ??
    finiteCount(totalUsage?.total_tokens) ??
    finiteCount(usage.totalTokens) ??
    finiteCount(usage.total_tokens);
  const contextWindow =
    finiteCount(usage.modelContextWindow) ??
    finiteCount(usage.model_context_window) ??
    finiteCount(usage.contextWindow);
  if (totalTokens === undefined && cumulativeTokens === undefined && contextWindow === undefined) {
    return null;
  }
  return {
    type: "status",
    payload: {
      phase: "token_usage",
      ...(totalTokens !== undefined ? { totalTokens } : {}),
      ...(cumulativeTokens !== undefined ? { cumulativeTokens } : {}),
      ...(contextWindow !== undefined && contextWindow > 0 ? { contextWindow } : {}),
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    },
    ephemeral: true,
  };
}


/** Return the normalized event for a notification, or null to ignore. */
export function normalizeNotification(method: string, params: unknown): EventBody | null {
  switch (method) {
    case "thread/started":
      return { type: "status", payload: { phase: "thread_started" } };
    case "thread/compacted":
      return { type: "status", payload: { phase: "compacted", text: "上下文已完成压缩" } };
    case "turn/started":
      return { type: "status", payload: { phase: "turn_started" } };
    case "turn/completed":
      return terminalEvent(params);
    case "item/started":
    case "item/completed": {
      const item = itemOf(params);
      if (!item) return null;
      const phase = method === "item/started" ? "started" : "completed";
      if (item.type === "agentMessage") {
        return {
          type: "text",
          payload:
            phase === "completed"
              ? { phase, itemId: item.id, text: item.text }
              : { phase, itemId: item.id },
        };
      }
      if (item.type === "commandExecution") {
        return {
          type: "tool",
          payload: {
            phase,
            itemId: item.id,
            tool: "commandExecution",
            command: item.command,
            exitCode: item.exitCode,
          },
        };
      }
      if (item.type === "fileChange") {
        return { type: "tool", payload: { phase, itemId: item.id, tool: "fileChange" } };
      }
      if (item.type === "mcpToolCall") {
        return {
          type: "tool",
          payload: { phase, itemId: item.id, tool: "mcpToolCall", server: item.server, name: item.tool },
        };
      }
      return { type: "status", payload: { phase, itemId: item.id, itemType: item.type } };
    }
    case "turn/plan/updated": {
      const p = (params ?? {}) as {
        explanation?: unknown;
        plan?: Array<{ step?: unknown; status?: unknown }>;
      };
      const rawPlan = Array.isArray(p.plan) ? p.plan : [];
      const entries = rawPlan
        .filter((item): item is { step: string; status?: unknown } => typeof item?.step === "string" && item.step.trim().length > 0)
        .map((item) => ({
          content: item.step.trim(),
          status: normalizeCodexPlanStatus(item.status),
        }));
      return {
        type: "status",
        payload: {
          phase: "plan",
          entries,
          ...(typeof p.explanation === "string" && p.explanation.trim()
            ? { explanation: p.explanation.trim() }
            : {}),
        },
      };
    }
    case "item/agentMessage/delta": {
      const p = params as { delta?: unknown } | null;
      const delta = typeof p?.delta === "string" ? p.delta : "";
      if (!delta) return null;
      // Display-only: `item/completed` carries the whole message and is persisted.
      return { type: "text", payload: { phase: "delta", delta }, ephemeral: true };
    }
    case "item/commandExecution/outputDelta": {
      const p = (params ?? {}) as { itemId?: unknown; item_id?: unknown; delta?: unknown };
      const itemId = typeof p.itemId === "string" ? p.itemId : typeof p.item_id === "string" ? p.item_id : "";
      const delta = typeof p.delta === "string" ? p.delta : "";
      if (!itemId || !delta) return null;
      return {
        type: "tool",
        payload: {
          phase: "output_delta",
          itemId,
          delta: clipTail(delta, OUTPUT_DELTA_MAX_CHARS).text,
        },
        ephemeral: true,
      };
    }
    case "thread/tokenUsage/updated":
      return tokenUsageEvent(params);
    case "turn/diff/updated": {
      const p = (params ?? {}) as { diff?: unknown };
      const diff = typeof p.diff === "string" ? p.diff : "";
      if (!diff) return null;
      return {
        type: "tool",
        payload: {
          phase: "diff",
          diff: clipTail(diff, DIFF_MAX_CHARS).text,
          ...(diff.length > DIFF_MAX_CHARS ? { diffTruncated: true } : {}),
        },
        ephemeral: true,
      };
    }
    case "item/fileChange/outputDelta": {
      const p = (params ?? {}) as { itemId?: unknown; item_id?: unknown; delta?: unknown };
      const itemId = typeof p.itemId === "string" ? p.itemId : typeof p.item_id === "string" ? p.item_id : "";
      const delta = typeof p.delta === "string" ? p.delta : "";
      if (!itemId || !delta) return null;
      return {
        type: "tool",
        payload: {
          phase: "output_delta",
          itemId,
          delta: clipTail(delta, OUTPUT_DELTA_MAX_CHARS).text,
        },
        ephemeral: true,
      };
    }
    case "item/fileChange/patchUpdated": {
      const p = (params ?? {}) as {
        itemId?: unknown;
        item_id?: unknown;
        changes?: Array<{ path?: unknown; kind?: unknown; diff?: unknown }>;
      };
      const itemId = typeof p.itemId === "string" ? p.itemId : typeof p.item_id === "string" ? p.item_id : "";
      const changes = Array.isArray(p.changes) ? p.changes : [];
      if (!itemId || changes.length === 0) return null;
      const paths = changes
        .filter((c) => typeof c?.path === "string" && c.path)
        .map((c) => (c.path as string).slice(0, 500))
        .slice(0, 100);
      const joinedDiff = changes
        .map((c) => (typeof c?.diff === "string" ? c.diff : ""))
        .filter(Boolean)
        .join("\n");
      return {
        type: "tool",
        payload: {
          phase: "patch_updated",
          itemId,
          ...(paths.length > 0 ? { paths } : {}),
          ...(joinedDiff ? { diff: clipTail(joinedDiff, DIFF_MAX_CHARS).text } : {}),
        },
        ephemeral: true,
      };
    }
    case "item/plan/delta": {
      const p = (params ?? {}) as { itemId?: unknown; item_id?: unknown; delta?: unknown };
      const itemId = typeof p.itemId === "string" ? p.itemId : typeof p.item_id === "string" ? p.item_id : "";
      const delta = typeof p.delta === "string" ? p.delta : "";
      if (!itemId || !delta) return null;
      return {
        type: "status",
        payload: {
          phase: "plan_delta",
          itemId,
          delta: clipTail(delta, PLAN_DELTA_MAX_CHARS).text,
        },
        ephemeral: true,
      };
    }
    case "hook/started":
      return hookEvent(params, "started");
    case "hook/completed":
      return hookEvent(params, "completed");
    case "model/rerouted": {
      const p = (params ?? {}) as { fromModel?: unknown; toModel?: unknown; reason?: unknown };
      const from = typeof p.fromModel === "string" ? p.fromModel : "";
      const to = typeof p.toModel === "string" ? p.toModel : "";
      if (!from && !to) return null;
      return {
        type: "status",
        payload: {
          phase: "model_notice",
          noticeType: "rerouted",
          text: from && to ? `模型已由 ${from} 重路由到 ${to}` : "模型已被服务端重路由",
          ...(from ? { fromModel: from.slice(0, 128) } : {}),
          ...(to ? { toModel: to.slice(0, 128) } : {}),
        },
        ephemeral: true,
      };
    }
    case "guardianWarning": {
      const p = (params ?? {}) as { message?: unknown };
      const message = typeof p.message === "string" ? p.message.trim() : "";
      if (!message) return null;
      return {
        type: "status",
        payload: { phase: "guardian_warning", text: message.slice(0, 600) },
        ephemeral: true,
      };
    }
    case "item/autoApprovalReview/started":
    case "item/autoApprovalReview/completed": {
      const p = (params ?? {}) as {
        reviewId?: unknown;
        decisionSource?: unknown;
        review?: { riskLevel?: unknown; rationale?: unknown; status?: unknown };
      };
      const reviewId = typeof p.reviewId === "string" ? p.reviewId : "";
      if (!reviewId) return null;
      const review = isRecord(p.review) ? p.review : null;
      const riskLevel = typeof review?.riskLevel === "string" ? review.riskLevel : "";
      const rationale = typeof review?.rationale === "string" ? review.rationale : "";
      const reviewStatus = typeof review?.status === "string" ? review.status : "";
      const isCompleted = method === "item/autoApprovalReview/completed";
      const canApprove = isCompleted && reviewStatus === "denied";
      return {
        type: "status",
        payload: {
          phase: "auto_approval_review",
          reviewPhase: isCompleted ? "completed" : "started",
          reviewId,
          ...(reviewStatus ? { reviewStatus: reviewStatus.slice(0, 32) } : {}),
          ...(canApprove ? { canApprove: true } : {}),
          ...(riskLevel ? { riskLevel: riskLevel.slice(0, 32) } : {}),
          ...(rationale
            ? { text: rationale.slice(0, 400) }
            : canApprove
              ? { text: "Guardian 拒绝了一项高风险操作，可一键放行" }
              : {}),
        },
        ephemeral: true,
      };
    }
    case "autoApprovalReview/strictReviewRequired": {
      const p = (params ?? {}) as { message?: unknown; rationale?: unknown };
      const text =
        typeof p.message === "string" && p.message.trim()
          ? p.message.trim()
          : typeof p.rationale === "string" && p.rationale.trim()
            ? p.rationale.trim()
            : "高风险操作需要严格审查确认";
      return {
        type: "status",
        payload: { phase: "auto_approval_review", reviewPhase: "strict_required", text: text.slice(0, 400) },
        ephemeral: true,
      };
    }
    case "item/mcpToolCall/progress": {
      const p = (params ?? {}) as { itemId?: unknown; item_id?: unknown; message?: unknown };
      const itemId = typeof p.itemId === "string" ? p.itemId : typeof p.item_id === "string" ? p.item_id : "";
      const message = typeof p.message === "string" ? p.message.trim() : "";
      if (!itemId || !message) return null;
      return {
        type: "tool",
        payload: { phase: "progress", itemId, name: message.slice(0, 200) },
        ephemeral: true,
      };
    }
    case "mcpServer/oauthLogin/completed": {
      const p = (params ?? {}) as { name?: unknown; success?: unknown; error?: unknown };
      const serverName = typeof p.name === "string" ? p.name.slice(0, 128) : "";
      const success = p.success === true;
      const errText = typeof p.error === "string" && p.error.trim() ? p.error.trim().slice(0, 300) : "";
      return {
        type: "status",
        payload: {
          phase: "elicitation_complete",
          serverName,
          success,
          text: success
            ? `MCP ${serverName || "服务"} OAuth 授权已完成`
            : `MCP ${serverName || "服务"} OAuth 授权失败${errText ? `：${errText}` : ""}`,
        },
        ephemeral: true,
      };
    }
    case "mcpServer/startupStatus/updated": {
      const p = (params ?? {}) as { name?: unknown; status?: unknown; error?: unknown };
      const serverName = typeof p.name === "string" ? p.name.slice(0, 128) : "";
      const status = typeof p.status === "string" ? p.status.slice(0, 64) : "";
      if (!serverName && !status) return null;
      const errText = typeof p.error === "string" && p.error.trim() ? ` (${p.error.trim().slice(0, 200)})` : "";
      return {
        type: "status",
        payload: {
          phase: "mcp_status",
          serverName,
          status,
          text: `MCP ${serverName || "服务"}: ${status || "updated"}${errText}`,
        },
        ephemeral: true,
      };
    }
    case "warning":
    case "configWarning":
    case "deprecationNotice": {
      const p = (params ?? {}) as { message?: unknown; summary?: unknown; details?: unknown };
      const msg =
        (typeof p.message === "string" && p.message.trim()) ||
        (typeof p.summary === "string" && p.summary.trim()) ||
        (typeof p.details === "string" && p.details.trim()) ||
        "";
      if (!msg) return null;
      return {
        type: "status",
        payload: { phase: "runtime_notice", noticeKind: method, text: msg.slice(0, 600) },
        ephemeral: true,
      };
    }
    case "account/updated": {
      const p = (params ?? {}) as { authMode?: unknown; planType?: unknown };
      const authMode = typeof p.authMode === "string" ? p.authMode : "";
      const planType = typeof p.planType === "string" ? p.planType : "";
      return {
        type: "status",
        payload: {
          phase: "runtime_notice",
          noticeKind: "account_updated",
          text: `账号状态已更新${planType ? ` (${planType})` : authMode ? ` (${authMode})` : ""}`,
        },
        ephemeral: true,
      };
    }
    case "account/login/completed": {
      const p = (params ?? {}) as { loginId?: unknown; success?: unknown; error?: unknown };
      const success = p.success === true;
      const loginId = typeof p.loginId === "string" ? p.loginId.slice(0, 128) : null;
      const errText = typeof p.error === "string" && p.error.trim() ? p.error.trim().slice(0, 300) : "";
      return {
        type: "status",
        payload: {
          phase: "auth_status",
          ...(loginId ? { loginId } : {}),
          success,
          ...(errText ? { error: errText } : {}),
          text: success
            ? "Codex 账号登录已完成"
            : `Codex 账号登录失败${errText ? `：${errText}` : ""}`,
        },
        ephemeral: true,
      };
    }
    case "skills/changed":
      return {
        type: "status",
        payload: {
          phase: "runtime_notice",
          noticeKind: "skills_changed",
          text: "Codex 本地技能列表已更新",
        },
        ephemeral: true,
      };
    case "windowsSandbox/setupCompleted": {
      const p = (params ?? {}) as { mode?: unknown; success?: unknown; error?: unknown };
      const mode = typeof p.mode === "string" ? p.mode.slice(0, 32) : "";
      const success = p.success === true;
      const errText = typeof p.error === "string" && p.error.trim() ? p.error.trim().slice(0, 300) : "";
      return {
        type: "status",
        payload: {
          phase: "runtime_notice",
          noticeKind: "windows_sandbox_setup",
          ...(mode ? { mode } : {}),
          success,
          text: success
            ? `Windows 沙箱初始化完成${mode ? ` (${mode})` : ""}`
            : `Windows 沙箱初始化失败${errText ? `：${errText}` : ""}`,
        },
        ephemeral: true,
      };
    }
    case "windows/worldWritableWarning": {
      const p = (params ?? {}) as { samplePaths?: unknown; extraCount?: unknown; failedScan?: unknown };
      const sampleCount = Array.isArray(p.samplePaths) ? p.samplePaths.length : 0;
      const extraCount = typeof p.extraCount === "number" && Number.isFinite(p.extraCount) ? p.extraCount : 0;
      const total = sampleCount + extraCount;
      const text =
        p.failedScan === true
          ? "Windows 沙箱目录权限扫描失败，请检查工作区写入权限"
          : total > 0
            ? `Windows 沙箱警告：检测到 ${total} 个全局可写路径`
            : "Windows 沙箱检测到全局可写目录风险";
      return {
        type: "status",
        payload: { phase: "guardian_warning", noticeKind: "windows_world_writable", text },
        ephemeral: true,
      };
    }
    case "thread/status/changed": {
      const p = (params ?? {}) as { status?: unknown };
      const rawStatus = isRecord(p.status)
        ? typeof p.status.type === "string"
          ? p.status.type
          : ""
        : typeof p.status === "string"
          ? p.status
          : "";
      if (!rawStatus) return null;
      return {
        type: "status",
        payload: {
          phase: "runtime_notice",
          noticeKind: "thread_status_changed",
          threadStatus: rawStatus.slice(0, 64),
          text: `Codex 会话状态变更：${rawStatus.slice(0, 64)}`,
        },
        ephemeral: true,
      };
    }
    case "thread/name/updated": {
      const p = (params ?? {}) as { threadName?: unknown };
      const name = typeof p.threadName === "string" ? p.threadName.trim().slice(0, 200) : "";
      if (!name) return null;
      return {
        type: "status",
        payload: {
          phase: "runtime_notice",
          noticeKind: "thread_name_updated",
          threadName: name,
          text: `会话名称已同步：${name}`,
        },
        ephemeral: true,
      };
    }
    case "thread/reverted":
      return {
        type: "status",
        payload: {
          phase: "runtime_notice",
          noticeKind: "thread_reverted",
          text: "Codex 会话历史已回退",
        },
        ephemeral: true,
      };
    case "thread/archived":
      return {
        type: "status",
        payload: {
          phase: "runtime_notice",
          noticeKind: "thread_archived",
          text: "Codex 会话已归档",
        },
        ephemeral: true,
      };
    case "thread/unarchived":
      return {
        type: "status",
        payload: {
          phase: "runtime_notice",
          noticeKind: "thread_unarchived",
          text: "Codex 会话已取消归档",
        },
        ephemeral: true,
      };
    case "thread/deleted":
      return {
        type: "status",
        payload: {
          phase: "runtime_notice",
          noticeKind: "thread_deleted",
          text: "Codex 会话已被删除",
        },
        ephemeral: true,
      };
    case "thread/goal/updated": {
      const p = (params ?? {}) as { goal?: unknown };
      const goal = normalizeCodexThreadGoal(p.goal);
      if (!goal) return null;
      return {
        type: "status",
        payload: {
          phase: "goal_updated",
          goal,
          text: `会话目标已更新：${goal.objective.slice(0, 120)}`,
        },
      };
    }
    case "thread/goal/cleared":
      return {
        type: "status",
        payload: {
          phase: "goal_cleared",
          text: "会话目标已清除",
        },
      };
    case "app/list/updated":
      return {
        type: "status",
        payload: {
          phase: "runtime_notice",
          noticeKind: "app_list_updated",
          text: "Codex 应用列表已更新",
        },
        ephemeral: true,
      };
    case "account/rateLimits/updated": {
      const limits = rateLimitsFromSnapshot(params);
      if (!limits) return null;
      // The executor folds this into the live usage snapshot like Claude's
      // rate_limit_event frames.
      return {
        type: "status",
        payload: { phase: "rate_limit", rate_limits: limits },
        ephemeral: true,
      };
    }
    case "item/reasoning/summaryTextDelta":
    case "item/reasoning/textDelta":
      // Reasoning stream is deliberately NOT persisted (privacy + replay
      // size); the acknowledgement is live-only too, so a long reasoning pass
      // cannot flood the event log with empty blips.
      return { type: "status", payload: { phase: "reasoning_delta" }, ephemeral: true };
    case "error": {
      const p = params as { error?: { message?: unknown }; willRetry?: unknown } | null;
      return {
        type: "error",
        payload: {
          message: typeof p?.error?.message === "string" ? p.error.message : "unknown error",
          willRetry: p?.willRetry === true,
        },
      };
    }
    default:
      return null;
  }
}

function normalizeCodexPlanStatus(raw: unknown): "pending" | "in_progress" | "completed" {
  const s = typeof raw === "string" ? raw.toLowerCase().replace(/[^a-z]/g, "") : "";
  if (s === "completed" || s === "done") return "completed";
  if (s === "inprogress" || s === "running" || s === "active") return "in_progress";
  return "pending";
}

function terminalEvent(params: unknown): EventBody {
  const p = (params ?? {}) as { turn?: { status?: unknown; error?: { message?: unknown } | null } };
  const status = typeof p.turn?.status === "string" ? p.turn.status : "unknown";
  const message =
    typeof p.turn?.error?.message === "string" ? p.turn.error.message : undefined;
  return { type: "status", payload: { phase: "turn_completed", turnStatus: status, ...(message ? { error: message } : {}) } };
}

interface ItemShape {
  type: string;
  id: string;
  text?: string;
  command?: string;
  exitCode?: number | null;
  server?: string;
  tool?: string;
}

function itemOf(params: unknown): ItemShape | null {
  const p = params as { item?: unknown } | null;
  const raw = p?.item;
  if (typeof raw !== "object" || raw === null) return null;
  const item = raw as Record<string, unknown>;
  if (typeof item.type !== "string" || typeof item.id !== "string") return null;
  return {
    type: item.type,
    id: item.id,
    text: typeof item.text === "string" ? item.text : undefined,
    command: typeof item.command === "string" ? item.command : undefined,
    exitCode: typeof item.exitCode === "number" ? item.exitCode : null,
    server: typeof item.server === "string" ? item.server : undefined,
    tool: typeof item.tool === "string" ? item.tool : undefined,
  };
}

/**
 * Final text for a turn: the LAST completed agentMessage item wins; deltas
 * are display-only and never concatenated (the completed item already holds
 * the full message — merging both would duplicate it).
 */
export function mergeFinalText(completedAgentTexts: string[]): string | null {
  for (let i = completedAgentTexts.length - 1; i >= 0; i--) {
    if (completedAgentTexts[i].length > 0) return completedAgentTexts[i];
  }
  return null;
}
