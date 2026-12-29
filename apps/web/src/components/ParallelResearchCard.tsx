import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  BookOpen,
  Check,
  ChevronDown,
  FileSearch,
  GitBranch,
  Loader2,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Square,
} from "lucide-react";
import type {
  AgentThread,
  LiveBackgroundTask,
  Message,
  SubagentSummary,
  ThreadContextUsage,
  ThreadEvent,
  UiResearchAuditResponse,
} from "@conflux/shared";
import { api } from "../api";
import { useThreadContextUsage, useThreadEvents } from "../hooks";
import { activeStreams, useLiveOverlay, type LiveThreadOverlay } from "../live-overlay";
import { useLiveEventsConnected } from "../use-live-events";
import { ResearchGroundingAudit } from "./ResearchGroundingAudit";
import type { OverviewSubagentItem } from "./WorkspaceOverviewPane";

export type ResearchStepKind = "search" | "read" | "extract" | "rate_limit" | "retried";

export interface ResearchStepItem {
  id: string;
  kind: ResearchStepKind;
  label: string;
  active: boolean;
}

export interface ResearchAgentNode {
  id: string;
  title: string;
  status: "running" | "retrying" | "done" | "stopped";
  elapsedSec: number;
  /** Wall-clock start anchor for live agents; the leaf timer derives the ticking text. */
  startedAtMs?: number;
  steps: ResearchStepItem[];
  summary?: string;
  threadId?: string;
}

export type ExecutionPhase = "idle" | "planning" | "working" | "writing" | "done" | "stopped";

export interface RealtimeExecutionModel {
  question: string;
  /** 触发本轮运行的完整用户提示词（供锚定核验等下游消费，未截断）。 */
  promptText: string;
  phase: ExecutionPhase;
  workingCount: number;
  planDone: boolean;
  agents: ResearchAgentNode[];
  writingStarted: boolean;
  writingDone: boolean;
  answerIntro: string;
  answerTakeaways: string[];
  sources: number;
  tokens: number;
  elapsedMs: number;
  /** Total-run stopwatch anchors; `elapsedEndMs === null` while still active. */
  elapsedStartMs: number | null;
  elapsedEndMs: number | null;
  stoppableTaskIds: string[];
  canInterruptThread: boolean;
  /** 本轮已完成的多 Agent 研究产出（后台任务总结 / 委派回执），供锚定核验。 */
  researchOutputs: Array<{ id: string; label: string; text: string }>;
}

export interface ParallelResearchCardProps {
  open: boolean;
  cardRef?: RefObject<HTMLDivElement>;
  thread?: AgentThread;
  subagents?: OverviewSubagentItem[];
  backgroundTasks?: LiveBackgroundTask[];
  peerCalls?: Message[];
  onStopTask?: (taskId: string) => void | Promise<void>;
  onInterruptThread?: (threadId: string) => void | Promise<void>;
  onSelectThread?: (threadId: string) => void;
  onClose?: () => void;
  /** Optional explicit overrides for deterministic unit tests (otherwise live queries/SSE). */
  eventsOverride?: ThreadEvent[];
  contextUsageOverride?: ThreadContextUsage | null;
  sdkSubagentsOverride?: SubagentSummary[];
  auditOverride?: UiResearchAuditResponse | null;
  /** Render inline instead of fixed bottom-right portal (useful for isolated tests). */
  inline?: boolean;
}

function formatTokens(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "0";
  if (count < 1000) return `${Math.round(count)}`;
  return `${(count / 1000).toFixed(1)}k`;
}

function formatSeconds(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0.0s";
  return `${(ms / 1000).toFixed(1)}s`;
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function shouldAnimateExit(): boolean {
  if (typeof window === "undefined" || typeof navigator === "undefined") return false;
  if (/jsdom/i.test(navigator.userAgent)) return false;
  return !prefersReducedMotion();
}

function parseTimestampMs(iso: string | null | undefined, fallback: number): number {
  if (!iso) return fallback;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function clipText(raw: string, maxLen: number): string {
  const single = raw.replace(/\s+/g, " ").trim();
  if (single.length <= maxLen) return single;
  return `${single.slice(0, maxLen - 1)}…`;
}

function classifyToolKind(toolName: string): ResearchStepKind {
  const base = toolName.includes(":")
    ? toolName.slice(toolName.lastIndexOf(":") + 1).toLowerCase()
    : toolName.toLowerCase();
  if (/search|grep|glob|find|query|web/.test(base)) return "search";
  if (/read|view|fetch|cat|list|ls|get|inspect|status|diff|log/.test(base)) return "read";
  return "extract";
}

function describeToolEvent(ev: ThreadEvent): {
  id: string;
  taskId: string | null;
  name: string;
  label: string;
  done: boolean;
  failed: boolean;
} {
  const p = ev.payload ?? {};
  const id =
    (typeof p.toolCallId === "string" && p.toolCallId) ||
    (typeof p.toolUseId === "string" && p.toolUseId) ||
    (typeof p.itemId === "string" && p.itemId) ||
    `tool-${ev.seq}`;
  const taskId =
    (typeof p.taskId === "string" && p.taskId) ||
    (typeof p.task_id === "string" && p.task_id) ||
    null;
  const name =
    (typeof p.name === "string" && p.name) ||
    (typeof p.toolName === "string" && p.toolName) ||
    (typeof p.tool === "string" && p.tool) ||
    "Tool";
  const detail =
    (typeof p.title === "string" && p.title) ||
    (typeof p.summary === "string" && p.summary) ||
    (typeof p.command === "string" && p.command) ||
    (typeof p.path === "string" && p.path) ||
    (typeof p.query === "string" && p.query) ||
    (typeof p.description === "string" && p.description) ||
    "";
  const label = detail ? `${name}: ${clipText(detail, 48)}` : name;
  const status = typeof p.status === "string" ? p.status.toLowerCase() : "";
  const phase = typeof p.phase === "string" ? p.phase.toLowerCase() : "";
  const failed =
    status === "failed" ||
    status === "error" ||
    p.isError === true ||
    p.is_error === true ||
    (typeof p.exitCode === "number" && p.exitCode !== 0);
  const done =
    failed ||
    status === "completed" ||
    status === "done" ||
    status === "ok" ||
    phase === "result" ||
    phase === "completed" ||
    p.output !== undefined ||
    p.result !== undefined;

  return { id, taskId, name, label, done, failed };
}

function parseAnswerPreview(raw: string): { intro: string; takeaways: string[] } {
  const trimmed = raw.trim();
  if (!trimmed) return { intro: "", takeaways: [] };

  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const takeaways: string[] = [];
  const introParts: string[] = [];

  for (const line of lines) {
    const bulletMatch = line.match(/^(?:[-*•]|\d+[.)])\s+(.+)$/);
    if (bulletMatch && takeaways.length < 3) {
      takeaways.push(clipText(bulletMatch[1].replace(/\*\*/g, ""), 110));
    } else if (takeaways.length === 0 && introParts.length < 2) {
      introParts.push(line.replace(/\*\*/g, ""));
    }
  }

  const intro = clipText(introParts.join(" "), 180);
  if (!intro && takeaways.length === 0) {
    return { intro: clipText(trimmed.replace(/\*\*/g, ""), 200), takeaways: [] };
  }
  return { intro, takeaways };
}

function StepIcon({ kind }: { kind: ResearchStepKind }) {
  switch (kind) {
    case "search":
      return <Search className="h-3 w-3 shrink-0 text-ink-faint" aria-hidden="true" />;
    case "read":
      return <BookOpen className="h-3 w-3 shrink-0 text-ink-faint" aria-hidden="true" />;
    case "extract":
      return <FileSearch className="h-3 w-3 shrink-0 text-ink-faint" aria-hidden="true" />;
    case "rate_limit":
      return <AlertTriangle className="h-3 w-3 shrink-0 text-danger" aria-hidden="true" />;
    case "retried":
      return <RotateCcw className="h-3 w-3 shrink-0 text-ink-faint" aria-hidden="true" />;
  }
}

function DoneCheckBadge({ size = "sm" }: { size?: "xs" | "sm" }) {
  const cls = size === "xs" ? "h-3.5 w-3.5" : "h-4 w-4";
  return (
    <span
      className={`inline-flex ${cls} shrink-0 items-center justify-center rounded-full bg-success text-on-accent`}
      aria-hidden="true"
    >
      <Check className="h-2.5 w-2.5" strokeWidth={3} />
    </span>
  );
}

export interface BuildRealtimeExecutionInput {
  thread?: AgentThread;
  events: ThreadEvent[];
  overlay: LiveThreadOverlay;
  subagents: OverviewSubagentItem[];
  sdkSubagents: SubagentSummary[];
  backgroundTasks: LiveBackgroundTask[];
  peerCalls: Message[];
  contextUsage?: ThreadContextUsage | null;
  /** Reference time for elapsed/retry windows; defaults to Date.now(). */
  nowMs?: number;
}

export function buildRealtimeExecutionModel(
  input: BuildRealtimeExecutionInput,
): RealtimeExecutionModel {
  const {
    thread,
    events,
    overlay,
    subagents,
    sdkSubagents,
    backgroundTasks,
    peerCalls,
    contextUsage,
  } = input;
  const nowMs = input.nowMs ?? Date.now();

  // Slice persisted events to the latest user turn so the card reflects the live/current run
  let lastUserIdx = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].type === "user") {
      lastUserIdx = i;
      break;
    }
  }
  const turnEvents = lastUserIdx >= 0 ? events.slice(lastUserIdx) : events.slice(-40);
  const lastUserEvent = lastUserIdx >= 0 ? events[lastUserIdx] : undefined;
  const userPromptText =
    typeof lastUserEvent?.payload?.text === "string"
      ? lastUserEvent.payload.text
      : typeof lastUserEvent?.payload?.message === "string"
        ? lastUserEvent.payload.message
        : "";

  const question = userPromptText
    ? clipText(userPromptText, 120)
    : thread?.name || "当前会话";

  const lastPersistedSeq = events.length > 0 ? events[events.length - 1].seq : 0;
  const liveStreams = activeStreams(overlay, lastPersistedSeq);
  const liveThinkingText = liveStreams
    .filter((s) => s.kind === "thinking")
    .map((s) => s.text)
    .join("");
  const liveAssistantText = liveStreams
    .filter((s) => s.kind === "text")
    .map((s) => s.text)
    .join("");

  const persistedAssistantText = turnEvents
    .filter((ev) => ev.type === "text")
    .map((ev) =>
      typeof ev.payload.text === "string"
        ? ev.payload.text
        : typeof ev.payload.delta === "string"
          ? ev.payload.delta
          : "",
    )
    .filter(Boolean)
    .join("\n");

  const combinedAnswer = liveAssistantText || persistedAssistantText;
  const threadRunning = thread?.state === "running";
  // While streaming, the preview only needs the head of the answer; scanning
  // the first ~4KB per rebuild keeps regex cost flat even for very long runs.
  const { intro: answerIntro, takeaways: answerTakeaways } = parseAnswerPreview(
    threadRunning ? combinedAnswer.slice(0, 4096) : combinedAnswer,
  );

  // Collect real persisted tool calls keyed by tool id (latest state wins)
  const toolMap = new Map<
    string,
    {
      id: string;
      taskId: string | null;
      name: string;
      label: string;
      done: boolean;
      failed: boolean;
      createdAtMs: number;
    }
  >();

  for (const ev of turnEvents) {
    if (ev.type !== "tool") continue;
    const desc = describeToolEvent(ev);
    const prev = toolMap.get(desc.id);
    toolMap.set(desc.id, {
      id: desc.id,
      taskId: desc.taskId ?? prev?.taskId ?? null,
      name: desc.name !== "Tool" ? desc.name : prev?.name ?? desc.name,
      label: desc.label !== "Tool" ? desc.label : prev?.label ?? desc.label,
      done: desc.done || Boolean(prev?.done),
      failed: desc.failed || Boolean(prev?.failed),
      createdAtMs: prev?.createdAtMs ?? parseTimestampMs(ev.created_at, nowMs),
    });
  }

  // Fold real SSE toolProgress frames
  const liveToolsByTask = new Map<string, ResearchStepItem[]>();
  const mainLiveTools: ResearchStepItem[] = [];
  for (const [toolId, prog] of overlay.toolProgress) {
    const toolName = prog.name || toolMap.get(toolId)?.name || "Tool";
    const step: ResearchStepItem = {
      id: `live-tool:${toolId}`,
      kind: classifyToolKind(toolName),
      label: prog.elapsedSeconds !== null ? `${toolName} (${prog.elapsedSeconds.toFixed(1)}s)` : toolName,
      active: threadRunning,
    };
    if (prog.taskId) {
      const list = liveToolsByTask.get(prog.taskId) ?? [];
      list.push(step);
      liveToolsByTask.set(prog.taskId, list);
    } else {
      mainLiveTools.push(step);
    }
  }

  // Real API retry / rate-limit notices from SSE overlay
  const retryNotices = overlay.notices.filter((n) => n.phase === "api_retry");
  const latestRetry = retryNotices.length > 0 ? retryNotices[retryNotices.length - 1] : null;
  const retryActive =
    Boolean(latestRetry) &&
    threadRunning &&
    !liveAssistantText &&
    nowMs - (latestRetry?.at ?? 0) < 15_000;

  // Build real parallel agent nodes
  const agents: ResearchAgentNode[] = [];
  const seenAgentIds = new Set<string>();
  const stoppableTaskIds: string[] = [];
  let taskTokensSum = 0;
  let taskToolUsesSum = 0;
  let earliestStartMs = lastUserEvent
    ? parseTimestampMs(lastUserEvent.created_at, nowMs)
    : Number.POSITIVE_INFINITY;
  let latestEventMs = lastUserEvent
    ? parseTimestampMs(lastUserEvent.created_at, nowMs)
    : 0;

  for (const ev of turnEvents) {
    const ts = parseTimestampMs(ev.created_at, 0);
    if (ts > 0) {
      if (ts < earliestStartMs) earliestStartMs = ts;
      if (ts > latestEventMs) latestEventMs = ts;
    }
  }

  // 1. Live Background Tasks (Claude/Codex subagents & background tasks) + overlay taskFrames
  const taskFrameById = new Map<string, Record<string, unknown>>();
  for (const [tid, frameEv] of overlay.taskFrames) {
    taskFrameById.set(tid, frameEv.payload);
  }

  for (const task of backgroundTasks) {
    seenAgentIds.add(task.task_id);
    const framePayload = taskFrameById.get(task.task_id);
    const isRunning = task.status === "running";
    if (isRunning) stoppableTaskIds.push(task.task_id);

    const usageObj =
      (framePayload?.usage as { total_tokens?: number; tool_uses?: number; duration_ms?: number } | undefined) ??
      task.usage ??
      null;
    if (typeof usageObj?.total_tokens === "number") taskTokensSum += usageObj.total_tokens;
    if (typeof usageObj?.tool_uses === "number") taskToolUsesSum += usageObj.tool_uses;

    const startMs = task.started_at_ms ?? (Number.isFinite(earliestStartMs) ? earliestStartMs : nowMs);
    if (startMs < earliestStartMs) earliestStartMs = startMs;

    const elapsedSec =
      !isRunning && typeof usageObj?.duration_ms === "number" && usageObj.duration_ms > 0
        ? usageObj.duration_ms / 1000
        : Math.max(0.1, (nowMs - startMs) / 1000);

    const steps: ResearchStepItem[] = [];
    for (const tool of toolMap.values()) {
      if (tool.taskId !== task.task_id) continue;
      steps.push({
        id: `t:${task.task_id}:${tool.id}`,
        kind: tool.failed ? "rate_limit" : classifyToolKind(tool.name),
        label: tool.label,
        active: isRunning && !tool.done,
      });
    }
    for (const liveStep of liveToolsByTask.get(task.task_id) ?? []) {
      steps.push(liveStep);
    }

    const lastTool =
      (typeof framePayload?.lastToolName === "string" && framePayload.lastToolName) ||
      task.last_tool_name ||
      null;
    if (steps.length === 0 && lastTool) {
      steps.push({
        id: `task-last-tool:${task.task_id}`,
        kind: classifyToolKind(lastTool),
        label: lastTool,
        active: isRunning,
      });
    }
    if (steps.length === 0) {
      const desc =
        (typeof framePayload?.description === "string" && framePayload.description) ||
        task.description ||
        task.subagent_type ||
        task.task_id;
      steps.push({
        id: `task-desc:${task.task_id}`,
        kind: task.status === "failed" ? "rate_limit" : isRunning ? "read" : "extract",
        label: clipText(desc, 68),
        active: isRunning,
      });
    }

    const title = task.description || task.subagent_type || task.last_tool_name || task.task_id;
    const summaryText =
      (typeof framePayload?.summary === "string" && framePayload.summary) ||
      task.summary ||
      undefined;

    agents.push({
      id: `task:${task.task_id}`,
      title: clipText(title, 64),
      status: isRunning
        ? "running"
        : task.status === "failed" || task.status === "stopped"
          ? "stopped"
          : "done",
      elapsedSec,
      ...(isRunning ? { startedAtMs: startMs } : {}),
      steps: steps.slice(-6),
      summary: !isRunning ? clipText(summaryText || (task.status === "failed" ? "执行失败" : "已完成"), 96) : undefined,
    });
  }

  // 2. SDK Subagents not already listed in backgroundTasks
  for (const sub of sdkSubagents) {
    if (seenAgentIds.has(sub.agent_id)) continue;
    seenAgentIds.add(sub.agent_id);
    const isRunning = sub.status === "running";
    const startMs = sub.started_at_ms ?? (Number.isFinite(earliestStartMs) ? earliestStartMs : nowMs);
    if (startMs < earliestStartMs) earliestStartMs = startMs;
    const elapsedSec = Math.max(0.1, (nowMs - startMs) / 1000);
    const steps: ResearchStepItem[] = [];
    if (sub.last_tool_name) {
      steps.push({
        id: `sdk-tool:${sub.agent_id}`,
        kind: classifyToolKind(sub.last_tool_name),
        label: sub.last_tool_name,
        active: isRunning,
      });
    }
    agents.push({
      id: `sdk:${sub.agent_id}`,
      title: clipText(sub.description || sub.agent_type || sub.agent_id, 64),
      status: isRunning
        ? "running"
        : sub.status === "failed" || sub.status === "stopped"
          ? "stopped"
          : "done",
      elapsedSec,
      ...(isRunning ? { startedAtMs: startMs } : {}),
      steps,
      summary: !isRunning ? clipText(sub.summary || "已完成", 96) : undefined,
    });
  }

  // 3. Delegated child threads & MCP mesh peer calls
  const callsByPartner = new Map<string, Message[]>();
  for (const call of peerCalls) {
    if (thread && call.from_session !== thread.id && call.to_session !== thread.id) continue;
    const partner = thread && call.from_session === thread.id ? call.to_session : call.from_session;
    const list = callsByPartner.get(partner) ?? [];
    list.push(call);
    callsByPartner.set(partner, list);
  }

  for (const sub of subagents) {
    if (sub.threadId && seenAgentIds.has(sub.threadId)) continue;
    if (sub.threadId) seenAgentIds.add(sub.threadId);
    const isRunning = sub.status === "running" || sub.status === "waiting";
    const relatedCalls = sub.threadId ? (callsByPartner.get(sub.threadId) ?? []) : [];
    const latestCall = relatedCalls[0];
    const startMs = parseTimestampMs(
      latestCall?.created_at,
      Number.isFinite(earliestStartMs) ? earliestStartMs : nowMs,
    );
    if (startMs < earliestStartMs) earliestStartMs = startMs;
    const endMs =
      !isRunning && latestCall?.created_at
        ? Math.max(startMs + 100, parseTimestampMs(latestCall.created_at, startMs + 1000))
        : nowMs;
    const elapsedSec = Math.max(0.1, (endMs - startMs) / 1000);

    const steps: ResearchStepItem[] = [];
    if (latestCall?.question) {
      steps.push({
        id: `call-q:${sub.id}`,
        kind: "search",
        label: clipText(latestCall.question, 68),
        active: isRunning,
      });
    } else {
      steps.push({
        id: `call-state:${sub.id}`,
        kind: isRunning ? "read" : "extract",
        label: sub.status === "waiting" ? "等待审批" : isRunning ? "执行委派任务中" : "已返回结果",
        active: isRunning,
      });
    }

    agents.push({
      id: sub.id,
      title: clipText(sub.name, 64),
      status: isRunning ? "running" : "done",
      elapsedSec,
      ...(isRunning ? { startedAtMs: startMs } : {}),
      steps,
      summary: !isRunning ? clipText(latestCall?.reply || "已完成", 96) : undefined,
      threadId: sub.threadId,
    });
  }

  // 4. Main thread direct tool steps (when the main agent executes tools directly)
  const directPersistedTools = Array.from(toolMap.values()).filter((t) => !t.taskId);
  const hasDirectSteps =
    directPersistedTools.length > 0 || mainLiveTools.length > 0 || Boolean(latestRetry);
  if (hasDirectSteps) {
    const steps: ResearchStepItem[] = directPersistedTools.slice(-5).map((tool) => ({
      id: `main-tool:${tool.id}`,
      kind: tool.failed ? "rate_limit" : classifyToolKind(tool.name),
      label: tool.label,
      active: threadRunning && !tool.done,
    }));

    for (const liveStep of mainLiveTools) {
      if (!steps.some((s) => s.label === liveStep.label)) {
        steps.push(liveStep);
      }
    }

    if (latestRetry) {
      steps.push({
        id: `retry:${latestRetry.id}`,
        kind: retryActive ? "rate_limit" : "retried",
        label: retryActive
          ? clipText(latestRetry.text || "Rate limited, retrying", 68)
          : "Retried after API limit",
        active: retryActive,
      });
    }

    const firstToolMs = directPersistedTools[0]?.createdAtMs ?? earliestStartMs;
    const validStart = Number.isFinite(firstToolMs) ? firstToolMs : nowMs;
    const endMs = threadRunning ? nowMs : Math.max(validStart + 100, latestEventMs || validStart);
    const mainDone = !threadRunning && (Boolean(combinedAnswer) || directPersistedTools.every((t) => t.done));

    agents.unshift({
      id: `main:${thread?.id ?? "session"}`,
      title: clipText(thread?.name || "主会话执行", 64),
      status: retryActive ? "retrying" : threadRunning && !mainDone ? "running" : "done",
      elapsedSec: Math.max(0.1, (endMs - validStart) / 1000),
      ...(retryActive || (threadRunning && !mainDone) ? { startedAtMs: validStart } : {}),
      steps: steps.slice(-6),
      summary: mainDone
        ? clipText(
            answerTakeaways[0] ||
              answerIntro ||
              `已完成 ${directPersistedTools.length} 个工具步骤`,
            96,
          )
        : undefined,
    });
  }

  const workingCount = agents.filter(
    (a) => a.status === "running" || a.status === "retrying",
  ).length;

  const writingStarted = Boolean(combinedAnswer);
  const writingDone = Boolean(combinedAnswer) && !threadRunning && workingCount === 0;

  // Determine real execution phase
  let phase: ExecutionPhase;
  if (threadRunning || workingCount > 0) {
    if (liveAssistantText && workingCount === 0) phase = "writing";
    else if (agents.length === 0 && (liveThinkingText || threadRunning)) phase = "planning";
    else phase = "working";
  } else if (agents.length > 0 || writingDone) {
    phase = agents.some((a) => a.status === "stopped") && !writingDone ? "stopped" : "done";
  } else {
    phase = "idle";
  }

  const planDone = agents.length > 0 || writingStarted || phase === "done";

  // Real Sources & Tokens
  const sources = Math.max(
    directPersistedTools.length + overlay.toolProgress.size,
    taskToolUsesSum + directPersistedTools.length + peerCalls.filter((c) => !thread || c.from_session === thread.id || c.to_session === thread.id).length,
  );
  const tokens =
    overlay.usage?.total_tokens ??
    contextUsage?.total_tokens ??
    taskTokensSum;

  const isActive = phase === "planning" || phase === "working" || phase === "writing";
  const elapsedMs = Number.isFinite(earliestStartMs)
    ? Math.max(0, (isActive ? nowMs : Math.max(latestEventMs, earliestStartMs)) - earliestStartMs)
    : 0;

  // 已完成产出（用于界面精修研究的锚定核验）：本轮后台任务总结 + 委派回执。
  const researchOutputs: Array<{ id: string; label: string; text: string }> = [];
  for (const task of backgroundTasks) {
    if (!task.summary || (task.status !== "completed" && task.status !== "failed")) continue;
    researchOutputs.push({
      id: `task:${task.task_id}`,
      label: task.description || task.subagent_type || task.task_id,
      text: task.summary,
    });
  }
  for (const sub of sdkSubagents) {
    if (sub.status === "running" || !sub.summary) continue;
    researchOutputs.push({
      id: `sdk:${sub.agent_id}`,
      label: sub.description || sub.agent_type || sub.agent_id,
      text: sub.summary,
    });
  }
  const turnStartIso = lastUserEvent?.created_at ?? null;
  for (const call of peerCalls) {
    if (!thread || call.status !== "replied" || !call.reply) continue;
    const isOutgoing = call.from_session === thread.id;
    const isIncoming = call.to_session === thread.id;
    if (!isOutgoing && !isIncoming) continue;
    if (turnStartIso && call.created_at && call.created_at < turnStartIso) continue;
    const label = isOutgoing
      ? call.to_name || call.to_session
      : call.from_name || call.from_session;
    researchOutputs.push({
      id: `call:${call.id}`,
      label,
      text: call.reply,
    });
  }

  return {
    question,
    promptText: userPromptText,
    phase,
    workingCount,
    planDone,
    agents,
    writingStarted,
    writingDone,
    answerIntro,
    answerTakeaways,
    sources,
    tokens,
    elapsedMs,
    elapsedStartMs: Number.isFinite(earliestStartMs) ? earliestStartMs : null,
    elapsedEndMs: Number.isFinite(earliestStartMs) ? (isActive ? null : Math.max(latestEventMs, earliestStartMs)) : null,
    stoppableTaskIds,
    canInterruptThread: Boolean(thread && thread.kind === "managed" && thread.state === "running"),
    researchOutputs,
  };
}

const EMPTY_EXECUTION_MODEL: RealtimeExecutionModel = {
  question: "",
  promptText: "",
  phase: "idle",
  workingCount: 0,
  planDone: false,
  agents: [],
  writingStarted: false,
  writingDone: false,
  answerIntro: "",
  answerTakeaways: [],
  sources: 0,
  tokens: 0,
  elapsedMs: 0,
  elapsedStartMs: null,
  elapsedEndMs: null,
  stoppableTaskIds: [],
  canInterruptThread: false,
  researchOutputs: [],
};

/**
 * Leaf stopwatch: it ticks on its own 100ms interval and re-renders only this
 * text node, never the whole card or the realtime model behind it.
 */
function LiveElapsedTimer({
  startMs,
  endMs,
  className,
}: {
  startMs: number;
  endMs?: number | null;
  className?: string;
}) {
  const [, setTick] = useState(0);
  const running = endMs === null || endMs === undefined;
  useEffect(() => {
    if (!running) return;
    const interval = window.setInterval(() => setTick((t) => (t + 1) % 1_000_000), 100);
    return () => window.clearInterval(interval);
  }, [running]);
  const end = running ? Date.now() : (endMs ?? startMs);
  return <span className={className}>{formatSeconds(Math.max(0, end - startMs))}</span>;
}

export function ParallelResearchCard({
  open,
  cardRef,
  thread,
  subagents = [],
  backgroundTasks = [],
  peerCalls = [],
  onStopTask,
  onInterruptThread,
  onSelectThread,
  onClose,
  eventsOverride,
  contextUsageOverride,
  sdkSubagentsOverride,
  auditOverride,
  inline = false,
}: ParallelResearchCardProps) {
  const internalRef = useRef<HTMLDivElement>(null);
  const resolvedRef = cardRef ?? internalRef;
  const threadId = thread?.id ?? null;

  const qc = useQueryClient();
  const sseConnected = useLiveEventsConnected();
  const overlay = useLiveOverlay(threadId ?? "");

  const eventsQuery = useThreadEvents(eventsOverride === undefined && open ? threadId : null);
  const contextUsageQuery = useThreadContextUsage(
    contextUsageOverride === undefined ? threadId : null,
    open && contextUsageOverride === undefined,
  );
  const sdkSubagentsQuery = useQuery({
    queryKey: ["thread-subagents", threadId],
    queryFn: () => api.getThreadSubagents(threadId!),
    enabled:
      open &&
      sdkSubagentsOverride === undefined &&
      Boolean(threadId) &&
      thread?.kind === "managed",
    staleTime: 10_000,
    refetchInterval: thread?.state === "running" ? 4_000 : false,
    retry: false,
  });

  const events = eventsOverride ?? eventsQuery.data?.events ?? [];
  const contextUsage =
    contextUsageOverride !== undefined
      ? contextUsageOverride
      : (contextUsageQuery.data?.usage ?? null);
  const sdkSubagents =
    sdkSubagentsOverride ?? sdkSubagentsQuery.data?.subagents ?? [];

  const [rendered, setRendered] = useState(open);
  const [exiting, setExiting] = useState(false);
  const [manualOpenById, setManualOpenById] = useState<Record<string, boolean>>({});
  // Cheap re-render anchors: manual refresh clicks, and a slow 1s cadence that
  // only runs while the card shows a transient retry state (its 15s window
  // must expire even when no further events arrive).
  const [refreshEpoch, setRefreshEpoch] = useState(0);
  const [retryTick, setRetryTick] = useState(0);
  const scrollBodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (open) {
      setRendered(true);
      setExiting(false);
      return;
    }
    if (!rendered) return;
    if (!shouldAnimateExit()) {
      setRendered(false);
      setExiting(false);
      return;
    }
    setExiting(true);
    const timer = window.setTimeout(() => {
      setRendered(false);
      setExiting(false);
    }, 120);
    return () => window.clearTimeout(timer);
  }, [open, rendered]);

  // Reset manual expand overrides when switching thread
  useEffect(() => {
    setManualOpenById({});
  }, [threadId]);

  // The full realtime model is only built while the card is actually on
  // screen; a closed card must not rebuild agents/steps on every SSE delta.
  const model = useMemo(
    () =>
      open || rendered
        ? buildRealtimeExecutionModel({
            thread,
            events,
            overlay,
            subagents,
            sdkSubagents,
            backgroundTasks,
            peerCalls,
            contextUsage,
          })
        : EMPTY_EXECUTION_MODEL,
    [thread, events, overlay, subagents, sdkSubagents, backgroundTasks, peerCalls, contextUsage, open, rendered, refreshEpoch, retryTick],
  );

  const isRunning =
    model.phase === "planning" || model.phase === "working" || model.phase === "writing";

  // Let a lingering retry badge age out of its 15s window without any event.
  const retrying = model.agents.some((a) => a.status === "retrying");
  useEffect(() => {
    if (!open || !retrying) return;
    const interval = window.setInterval(() => setRetryTick((v) => v + 1), 1000);
    return () => window.clearInterval(interval);
  }, [open, retrying]);

  // Keep streaming answer in view as SSE deltas arrive
  useEffect(() => {
    if (!open || !model.writingStarted || model.writingDone) return;
    const el = scrollBodyRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [open, model.writingStarted, model.writingDone, model.answerIntro.length, model.answerTakeaways.length]);

  if ((!open && !rendered) || typeof document === "undefined") return null;

  const agentCount = model.agents.length;
  const subtitle =
    agentCount > 1
      ? `${agentCount} agents in parallel`
      : agentCount === 1
        ? "1 agent active"
        : sseConnected
          ? "Live stream ready"
          : "Connecting stream";

  const handleToggleAgent = (agentId: string, currentlyOpen: boolean) => {
    setManualOpenById((prev) => ({ ...prev, [agentId]: !currentlyOpen }));
  };

  const handleStop = () => {
    if (model.stoppableTaskIds.length > 0 && onStopTask) {
      for (const taskId of model.stoppableTaskIds) {
        void onStopTask(taskId);
      }
    }
    if (model.canInterruptThread && threadId && onInterruptThread) {
      void onInterruptThread(threadId);
    }
  };

  const handleRefresh = () => {
    setRefreshEpoch((e) => e + 1);
    if (!threadId) return;
    void qc.invalidateQueries({ queryKey: ["thread-detail", threadId] });
    void qc.invalidateQueries({ queryKey: ["thread-events", threadId] });
    void qc.invalidateQueries({ queryKey: ["thread-context-usage", threadId] });
    void qc.invalidateQueries({ queryKey: ["thread-subagents", threadId] });
  };

  const statusBadge = (() => {
    switch (model.phase) {
      case "planning":
        return (
          <span
            data-testid="research-status-pill"
            className="inline-flex items-center gap-1.5 rounded-full bg-info-soft px-2 py-0.5 text-2xs font-medium text-info"
          >
            <span className="cfx-pulse-dot h-1.5 w-1.5 rounded-full bg-info" aria-hidden="true" />
            Planning
          </span>
        );
      case "working":
        return (
          <span
            data-testid="research-status-pill"
            className="inline-flex items-center gap-1.5 rounded-full bg-info-soft px-2 py-0.5 text-2xs font-medium text-info tabular-nums"
          >
            <span className="cfx-pulse-dot h-1.5 w-1.5 rounded-full bg-info" aria-hidden="true" />
            {Math.max(1, model.workingCount)} working
          </span>
        );
      case "writing":
        return (
          <span
            data-testid="research-status-pill"
            className="inline-flex items-center gap-1.5 rounded-full bg-info-soft px-2 py-0.5 text-2xs font-medium text-info"
          >
            <span className="cfx-pulse-dot h-1.5 w-1.5 rounded-full bg-info" aria-hidden="true" />
            Writing
          </span>
        );
      case "done":
        return (
          <span
            data-testid="research-status-pill"
            className="inline-flex items-center gap-1 rounded-full bg-success-soft px-2 py-0.5 text-2xs font-medium text-success"
          >
            <Check className="h-3 w-3" strokeWidth={2.5} aria-hidden="true" />
            Done
          </span>
        );
      case "stopped":
        return (
          <span
            data-testid="research-status-pill"
            className="inline-flex items-center gap-1 rounded-full bg-tile px-2 py-0.5 text-2xs font-medium text-ink-muted"
          >
            Stopped
          </span>
        );
      case "idle":
        return (
          <span
            data-testid="research-status-pill"
            className="inline-flex items-center gap-1.5 rounded-full bg-tile px-2 py-0.5 text-2xs font-medium text-ink-muted"
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${sseConnected ? "bg-success" : "bg-ink-faint"}`}
              aria-hidden="true"
            />
            Idle
          </span>
        );
    }
  })();

  const cardBody = (
    <div
      ref={resolvedRef}
      role="region"
      aria-label="Multi-Agent Parallel Execution Stream"
      data-testid="parallel-research-card"
      data-mode="live"
      data-phase={model.phase}
      style={
        inline
          ? undefined
          : {
              transformOrigin: "right bottom",
              ["--cfx-pop-y" as string]: "8px",
            }
      }
      className={`${
        inline
          ? "w-[348px]"
          : "fixed bottom-9 right-4 z-[70] w-[348px] max-w-[calc(100vw-24px)]"
      } flex max-h-[min(50vh,416px)] flex-col overflow-hidden rounded-2xl border border-line-strong/80 bg-paper p-2.5 text-xs text-ink shadow-overlay ${
        exiting ? "cfx-popover-exit" : "cfx-popover-enter"
      }`}
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-2 px-1 pb-2">
        <div className="flex min-w-0 items-center gap-2">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-accent text-on-accent shadow-card">
            <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <div className="truncate text-xs font-semibold leading-tight text-ink">
              Execution run
            </div>
            <div className="truncate text-2xs text-ink-faint">{subtitle}</div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">{statusBadge}</div>
      </div>

      {/* Main White/Surface Tree Container */}
      <div
        ref={scrollBodyRef}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain rounded-xl border border-line bg-surface px-3 py-2.5"
      >
        {/* Root Question Node */}
        <div className="flex items-start gap-2">
          <span
            className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-accent"
            aria-hidden="true"
          />
          <p className="min-w-0 flex-1 text-xs font-medium leading-snug text-ink">
            {model.question}
          </p>
        </div>

        {model.phase === "idle" ? (
          <div
            data-testid="research-idle-hint"
            className="ml-[3.5px] mt-1.5 border-l border-line-strong/70 pl-3.5 pt-1 text-2xs leading-relaxed text-ink-faint"
          >
            等待实时执行流。发送消息、调用工具或启动并行子 Agent 后将在此实时展开。
          </div>
        ) : (
          <div className="ml-[3.5px] mt-1.5 space-y-2 border-l border-line-strong/70 pl-3.5">
            {/* Planning / Split Node */}
            <div className="relative flex items-center gap-1.5 pt-0.5">
              <span
                className="pointer-events-none absolute -left-[15px] top-0 h-3 w-3 rounded-bl-lg border-b border-l border-line-strong/70"
                aria-hidden="true"
              />
              {model.planDone ? (
                <div className="cfx-research-node-in flex items-center gap-1.5 text-2xs font-medium text-ink-muted">
                  <GitBranch className="h-3 w-3 shrink-0 text-ink-faint" aria-hidden="true" />
                  <span>
                    {agentCount > 1
                      ? `Split into ${agentCount} parallel tasks`
                      : "Running active execution"}
                  </span>
                </div>
              ) : (
                <div className="flex items-center gap-1.5 text-2xs font-medium">
                  <Loader2 className="h-3 w-3 shrink-0 animate-spin text-info" aria-hidden="true" />
                  <span className="cfx-shimmer-text">Planning tasks</span>
                </div>
              )}
            </div>

            {/* Parallel Agent / Subagent Nodes */}
            {model.agents.length > 0 && (
              <div className="space-y-1.5">
                {model.agents.map((agent) => {
                  const defaultOpen = agent.status !== "done";
                  const isExpanded =
                    manualOpenById[agent.id] !== undefined
                      ? manualOpenById[agent.id]
                      : defaultOpen;

                  return (
                    <div
                      key={agent.id}
                      data-testid={`research-agent-${agent.id}`}
                      data-status={agent.status}
                      data-open={isExpanded ? "true" : "false"}
                      className="cfx-acc-group cfx-research-node-in relative"
                    >
                      <span
                        className="pointer-events-none absolute -left-[15px] top-0 h-3.5 w-3 rounded-bl-lg border-b border-l border-line-strong/70"
                        aria-hidden="true"
                      />

                      <button
                        type="button"
                        data-testid={`research-agent-toggle-${agent.id}`}
                        aria-expanded={isExpanded}
                        onClick={() => handleToggleAgent(agent.id, isExpanded)}
                        className="cfx-acc-head flex w-full items-center gap-1.5 rounded-lg py-1 pr-1 text-left transition-colors hover:bg-tile"
                      >
                        {agent.status === "done" ? (
                          <DoneCheckBadge size="xs" />
                        ) : agent.status === "stopped" ? (
                          <span
                            className="h-3.5 w-3.5 shrink-0 rounded-full border border-line-strong bg-tile"
                            aria-hidden="true"
                          />
                        ) : (
                          <Loader2
                            className={`h-3.5 w-3.5 shrink-0 animate-spin ${
                              agent.status === "retrying" ? "text-danger" : "text-info"
                            }`}
                            aria-hidden="true"
                          />
                        )}

                        <span
                          className="min-w-0 flex-1 truncate text-xs font-medium text-ink"
                          title={agent.title}
                        >
                          {agent.title}
                        </span>

                        {agent.status === "running" || agent.status === "retrying" ? (
                          <LiveElapsedTimer
                            startMs={agent.startedAtMs ?? Date.now() - agent.elapsedSec * 1000}
                            className="shrink-0 font-mono text-2xs tabular-nums text-ink-faint"
                          />
                        ) : (
                          <span className="shrink-0 font-mono text-2xs tabular-nums text-ink-faint">
                            {agent.elapsedSec.toFixed(1)}s
                          </span>
                        )}

                        <ChevronDown
                          className="cfx-acc-chevron h-3.5 w-3.5 shrink-0 text-ink-faint"
                          aria-hidden="true"
                        />
                      </button>

                      {/* Collapsible Real Tool / Progress Steps */}
                      {agent.steps.length > 0 && (
                        <div className="cfx-acc-body" aria-hidden={!isExpanded}>
                          <div className="cfx-acc-inner">
                            <div className="ml-[6.5px] mt-0.5 space-y-1 border-l border-line pl-3 pb-1">
                              {agent.steps.map((step) => {
                                const isRateLimited = step.kind === "rate_limit";
                                return (
                                  <div
                                    key={step.id}
                                    data-testid={`research-step-${step.id}`}
                                    data-step-kind={step.kind}
                                    className="cfx-research-node-in flex items-center gap-1.5 text-2xs leading-snug"
                                  >
                                    <StepIcon kind={step.kind} />
                                    <span
                                      className={
                                        isRateLimited
                                          ? "font-medium text-danger"
                                          : step.active
                                            ? "cfx-shimmer-text font-medium"
                                            : "text-ink-muted"
                                      }
                                    >
                                      {step.label}
                                    </span>
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        </div>
                      )}

                      {/* Completed Summary Line */}
                      {agent.summary && (
                        <div
                          data-testid={`research-agent-summary-${agent.id}`}
                          className="cfx-research-node-in ml-[6.5px] mt-0.5 flex items-start gap-1.5 border-l border-line pl-3 pb-0.5 text-2xs leading-snug text-ink-muted"
                        >
                          <Check
                            className="mt-0.5 h-3 w-3 shrink-0 text-success"
                            strokeWidth={2.5}
                            aria-hidden="true"
                          />
                          {agent.threadId && onSelectThread ? (
                            <button
                              type="button"
                              onClick={() => {
                                onClose?.();
                                onSelectThread(agent.threadId!);
                              }}
                              className="min-w-0 flex-1 text-left transition-colors hover:text-ink"
                            >
                              {agent.summary}
                            </button>
                          ) : (
                            <span className="min-w-0 flex-1">{agent.summary}</span>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {/* Real Streaming Answer Stage */}
            {model.writingStarted && (
              <div
                data-testid="research-answer-section"
                className="cfx-research-node-in relative pt-1"
              >
                <span
                  className="pointer-events-none absolute -left-[15px] top-0 h-4 w-3 rounded-bl-lg border-b border-l border-line-strong/70"
                  aria-hidden="true"
                />
                <div className="flex items-center gap-1.5">
                  {model.writingDone ? (
                    <DoneCheckBadge size="xs" />
                  ) : (
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-info" aria-hidden="true" />
                  )}
                  <span
                    data-testid="research-answer-heading"
                    className={
                      model.writingDone
                        ? "text-xs font-semibold text-ink"
                        : "cfx-shimmer-text text-xs font-medium"
                    }
                  >
                    {model.writingDone ? "Answer" : "Writing answer"}
                  </span>
                </div>

                <div className="ml-[6.5px] mt-1.5 space-y-1.5 border-l border-line pl-3 text-2xs leading-relaxed text-ink-muted">
                  {model.answerIntro && <p>{model.answerIntro}</p>}
                  {model.answerTakeaways.length > 0 && (
                    <ol className="space-y-1">
                      {model.answerTakeaways.map((line, idx) => (
                        <li key={idx} className="cfx-research-node-in flex items-start gap-1.5">
                          <span className="mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-md bg-accent-soft font-mono text-2xs font-semibold tabular-nums text-ink">
                            {idx + 1}
                          </span>
                          <span className="min-w-0 flex-1 text-ink">{line}</span>
                        </li>
                      ))}
                    </ol>
                  )}
                </div>
              </div>
            )}

            {/* Grounding audit: only rendered after the run settles on a UI research task */}
            {(model.phase === "done" || model.phase === "stopped") && (
              <ResearchGroundingAudit
                thread={thread}
                prompt={model.promptText}
                outputs={model.researchOutputs}
                auditOverride={auditOverride}
              />
            )}
          </div>
        )}
      </div>

      {/* Footer */}
      <div className="flex items-center justify-between gap-2 px-1 pt-2">
        <div className="flex items-center gap-3.5">
          <div>
            <div className="text-2xs text-ink-faint">Time</div>
            <div
              data-testid="research-stat-time"
              className="font-mono text-xs font-semibold tabular-nums text-ink"
            >
              {model.elapsedStartMs !== null ? (
                <LiveElapsedTimer startMs={model.elapsedStartMs} endMs={model.elapsedEndMs} />
              ) : (
                formatSeconds(model.elapsedMs)
              )}
            </div>
          </div>
          <div>
            <div className="text-2xs text-ink-faint">Sources</div>
            <div
              data-testid="research-stat-sources"
              className="font-mono text-xs font-semibold tabular-nums text-ink"
            >
              {model.sources}
            </div>
          </div>
          <div>
            <div className="text-2xs text-ink-faint">Tokens</div>
            <div
              data-testid="research-stat-tokens"
              className="font-mono text-xs font-semibold tabular-nums text-ink"
            >
              {formatTokens(model.tokens)}
            </div>
          </div>
        </div>

        {isRunning && (model.stoppableTaskIds.length > 0 || model.canInterruptThread) ? (
          <button
            type="button"
            data-testid="research-action-btn"
            onClick={handleStop}
            className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full bg-accent px-3 text-2xs font-medium text-on-accent shadow-card transition-[transform,opacity] duration-150 hover:opacity-90"
          >
            <Square className="h-2.5 w-2.5 fill-current" aria-hidden="true" />
            Stop
          </button>
        ) : (
          <button
            type="button"
            data-testid="research-action-btn"
            onClick={handleRefresh}
            className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full bg-accent px-3 text-2xs font-medium text-on-accent shadow-card transition-[transform,opacity] duration-150 hover:opacity-90"
          >
            <RefreshCw className="h-3 w-3" aria-hidden="true" />
            刷新
          </button>
        )}
      </div>
    </div>
  );

  if (inline) return cardBody;
  return createPortal(cardBody, document.body);
}
