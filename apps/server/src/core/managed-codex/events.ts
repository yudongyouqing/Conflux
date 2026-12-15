import { clipTail } from "@conflux/shared";
import type { ManagedEventType } from "../managed/adapter.js";

/** Upper bound for one streamed command-output chunk carried in a live frame. */
const OUTPUT_DELTA_MAX_CHARS = 16 * 1024;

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

/**
 * `thread/tokenUsage/updated` → token usage snapshot. `lastTokenUsage` is the
 * context of the most recent request (what the window gauge measures) while the
 * top-level total is the running sum across the session.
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
  const last = isRecord(usage.lastTokenUsage)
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
  const breakdown = [inputTokens, outputTokens, cachedInputTokens];
  const totalTokens =
    finiteCount(last?.totalTokens) ??
    finiteCount(last?.total_tokens) ??
    (breakdown.every((v) => v !== undefined)
      ? (inputTokens ?? 0) + (outputTokens ?? 0) + (cachedInputTokens ?? 0)
      : undefined);
  const cumulativeTokens = finiteCount(usage.totalTokens) ?? finiteCount(usage.total_tokens);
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
