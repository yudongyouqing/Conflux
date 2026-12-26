import { useEffect, useMemo, useRef, useState } from "react";
import type {
  LiveBackgroundTask,
  RuntimeId,
  ThreadEvent,
  ThreadRun,
  TranscriptItem,
} from "@conflux/shared";
import {
  Activity,
  ArrowRightCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  Copy,
  Loader2,
  ChevronRight,
  Circle,
  GitCompare,
  MinusCircle,
  RefreshCw,
  ShieldAlert,
  Square,
  Terminal,
  XCircle,
} from "lucide-react";
import { api } from "../api";
import { emptyLiveOverlay, overlayStateEvents, useLiveOverlaySelector } from "../live-overlay";

export type LivePlanStatus = "pending" | "in_progress" | "completed" | "failed" | "skipped";

export interface LivePlanStep {
  content: string;
  status: LivePlanStatus;
}

export interface LiveRunningActivity {
  label: string;
  command?: string | null;
  startedAtMs: number;
  /** Bounded tail of the command's streamed output while it runs. */
  output?: string | null;
  outputTruncated?: boolean;
}

export interface DerivedLiveActivity {
  steps: LivePlanStep[];
  activeTool: LiveRunningActivity | null;
  focusLabel: string | null;
  runStartedAtMs: number | null;
  /** Background tasks (subagents, background shells) of the live session that have not finished. */
  tasks: LiveBackgroundTask[];
}

const EMPTY_OVERLAY = emptyLiveOverlay();

const TASK_TYPE_LABELS: Record<string, string> = {
  local_agent: "子 Agent",
  local_bash: "后台命令",
  local_workflow: "工作流",
  mcp_task: "MCP 任务",
  monitor: "监视器",
};

/** Runtime tool id of a tool event, whichever name the runtime uses for it. */
function toolEventId(payload: Record<string, unknown>): string | null {
  for (const field of ["itemId", "toolCallId", "toolUseId"]) {
    const v = payload[field];
    if (typeof v === "string" && v) return v;
  }
  return null;
}

/** Token/tool/duration totals a background task reports as it runs. */
function parseTaskUsage(raw: unknown): LiveBackgroundTask["usage"] {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.total_tokens !== "number" || typeof rec.tool_uses !== "number") return null;
  return {
    total_tokens: rec.total_tokens,
    tool_uses: rec.tool_uses,
    duration_ms: typeof rec.duration_ms === "number" ? rec.duration_ms : 0,
  };
}

/** True when the turn itself has come to an end (foreground tasks end with it). */
function isTurnEnd(payload: Record<string, unknown>, phase: string): boolean {
  return (
    phase === "turn_completed" ||
    payload.status === "completed" ||
    payload.status === "failed" ||
    payload.status === "interrupted"
  );
}

const PLAN_TOOL_NAMES = new Set([
  "TodoWrite",
  "todowrite",
  "update_plan",
  "update_steps",
  "default_api:update_steps",
]);

const FOCUS_TOOL_NAMES = new Set([
  "update_focus",
  "default_api:update_focus",
]);

function normalizePlanStatus(raw: unknown): LivePlanStatus {
  const s = typeof raw === "string" ? raw.toLowerCase().replace(/[^a-z]/g, "") : "";
  if (s === "completed" || s === "done" || s === "complete") return "completed";
  if (s === "inprogress" || s === "running" || s === "active") return "in_progress";
  if (s === "failed" || s === "error") return "failed";
  if (s === "skipped" || s === "cancelled" || s === "canceled") return "skipped";
  return "pending";
}

function parsePlanEntries(raw: unknown): LivePlanStep[] {
  if (!Array.isArray(raw)) return [];
  const out: LivePlanStep[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const status = normalizePlanStatus(rec.status);
    const content =
      status === "in_progress" && typeof rec.activeForm === "string" && rec.activeForm.trim()
        ? rec.activeForm.trim()
        : typeof rec.content === "string" && rec.content.trim()
          ? rec.content.trim()
          : typeof rec.title === "string" && rec.title.trim()
            ? rec.title.trim()
            : typeof rec.step === "string" && rec.step.trim()
              ? rec.step.trim()
              : "";
    if (content) out.push({ content, status });
  }
  return out;
}

function safeParseJsonObject(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw || !raw.trim().startsWith("{")) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function parseTimestampMs(raw: string | null | undefined): number {
  if (!raw) return Date.now();
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function summarizeToolInput(toolName: string, inputObj: Record<string, unknown> | null): {
  label: string;
  command?: string | null;
} {
  const shortName = toolName.includes(":") ? toolName.slice(toolName.lastIndexOf(":") + 1) : toolName;
  if (inputObj) {
    const summary =
      typeof inputObj.toolSummary === "string" && inputObj.toolSummary.trim()
        ? inputObj.toolSummary.trim()
        : typeof inputObj.description === "string" && inputObj.description.trim()
          ? inputObj.description.trim()
          : null;
    const cmd =
      typeof inputObj.command === "string" && inputObj.command.trim()
        ? inputObj.command.trim()
        : typeof inputObj.CommandLine === "string" && inputObj.CommandLine.trim()
          ? inputObj.CommandLine.trim()
          : typeof inputObj.cmd === "string" && inputObj.cmd.trim()
            ? inputObj.cmd.trim()
            : null;
    if (summary) return { label: summary, command: cmd };
    if (cmd) return { label: `运行命令 ${cmd.slice(0, 72)}`, command: cmd };
    const path =
      typeof inputObj.file_path === "string"
        ? inputObj.file_path
        : typeof inputObj.Path === "string"
          ? inputObj.Path
          : typeof inputObj.path === "string"
            ? inputObj.path
            : null;
    if (path) {
      const base = path.split(/[\\/]/).filter(Boolean).pop() ?? path;
      return { label: `${shortName} · ${base}` };
    }
  }
  return { label: `执行 ${shortName}` };
}

/**
 * Pure derivation of the live execution checklist, the currently running
 * tool/command and the active background tasks across managed ThreadEvents
 * (Antigravity ACP, Codex app-server, Claude SDK) and externally observed JSONL
 * transcripts. Streamed frames (command output, tool ticks, task progress) are
 * folded in as synthetic events at the tail of `events`.
 */
export function deriveLiveActivity({
  events,
  transcriptItems,
  isBusy,
  sessionLocked,
  runs,
  threadLive = true,
  backgroundTasks = [],
}: {
  events: ThreadEvent[];
  transcriptItems: TranscriptItem[];
  isBusy: boolean;
  sessionLocked: boolean;
  runs: ThreadRun[];
  /** False for a stopped session: nothing can still be running in it. */
  threadLive?: boolean;
  /** Snapshot of live tasks from `GET /threads/:id` so tasks survive page reload. */
  backgroundTasks?: LiveBackgroundTask[];
}): DerivedLiveActivity {
  let steps: LivePlanStep[] = [];
  let focusLabel: string | null = null;
  const openManagedTools = new Map<string, LiveRunningActivity>();
  let latestManagedToolOrder: string[] = [];
  const tasks = new Map<string, LiveBackgroundTask>();
  if (threadLive && backgroundTasks.length > 0) {
    for (const t of backgroundTasks) {
      tasks.set(t.task_id, { ...t });
    }
  }

  for (const ev of events) {
    const payload = ev.payload && typeof ev.payload === "object" ? ev.payload : {};

    const evTs = parseTimestampMs(ev.created_at);
    const phase = typeof payload.phase === "string" ? payload.phase : "";

    // Unified Plan entries (ACP `plan`, Codex `turn/plan/updated`, Claude `TodoWrite`)
    if (ev.type === "status" && phase === "plan") {
      const parsed = parsePlanEntries(payload.entries);
      if (parsed.length > 0) steps = parsed;
      continue;
    }
    if (Array.isArray(payload.planEntries)) {
      const parsed = parsePlanEntries(payload.planEntries);
      if (parsed.length > 0) steps = parsed;
    }

    // Background tasks: start and completion are persisted bookends; progress
    // ticks and patch notices arrive as streamed frames.
    const taskId = typeof payload.taskId === "string" ? payload.taskId : null;
    if (ev.type === "status" && taskId) {
      const task = tasks.get(taskId);
      if (phase === "task_started") {
        const startedAt =
          typeof payload.startedAtMs === "number" && Number.isFinite(payload.startedAtMs)
            ? payload.startedAtMs
            : evTs;
        tasks.set(taskId, {
          task_id: taskId,
          description: typeof payload.description === "string" ? payload.description : "",
          task_type: typeof payload.taskType === "string" ? payload.taskType : null,
          status: "running",
          started_at_ms: startedAt,
          last_tool_name: null,
          summary: null,
          usage: null,
          is_background: payload.foreground === true ? false : true,
          ...(typeof payload.toolUseId === "string" ? { tool_use_id: payload.toolUseId } : {}),
        });
      } else if (phase === "task_completed") {
        tasks.delete(taskId);
      } else if ((phase === "task_progress" || phase === "task_updated") && task) {
        // The runtime's normalized payload uses `lastToolName`; `last_tool_name` is accepted for symmetry.
        const lastTool = payload.lastToolName ?? payload.last_tool_name;
        if (typeof lastTool === "string" && lastTool) task.last_tool_name = lastTool;
        if (typeof payload.summary === "string" && payload.summary) task.summary = payload.summary;
        if (typeof payload.description === "string" && payload.description) {
          task.description = payload.description;
        }
        if (typeof payload.isBackground === "boolean") task.is_background = payload.isBackground;
        const usage = parseTaskUsage(payload.usage);
        if (usage) task.usage = usage;
      }
    }

    if (ev.type === "status" && isTurnEnd(payload, phase)) {
      openManagedTools.clear();
      latestManagedToolOrder = [];
      // Foreground tasks end with the turn that spawned them; backgrounded ones carry on.
      for (const [id, task] of tasks) {
        if (task.is_background !== true) tasks.delete(id);
      }
      continue;
    }

    if (ev.type === "tool") {
      // Streamed command output and tool progress ticks: they decorate the
      // running tool and never open or close one. Must run before the ACP
      // `toolCallId` check so ACP `output_delta` frames enrich instead of overwrite.
      if (phase === "output_delta" || phase === "progress") {
        const id = toolEventId(payload);
        const open = id ? openManagedTools.get(id) : undefined;
        if (open && phase === "output_delta" && typeof payload.output === "string") {
          open.output = payload.output;
          open.outputTruncated = payload.outputTruncated === true;
        }
        continue;
      }

      // ACP tool_call / tool_call_update
      if (typeof payload.toolCallId === "string") {
        const id = payload.toolCallId;
        if (phase === "completed" || phase === "failed" || phase === "cancelled" || phase === "canceled") {
          openManagedTools.delete(id);
          latestManagedToolOrder = latestManagedToolOrder.filter((k) => k !== id);
        } else {
          const title =
            typeof payload.title === "string" && payload.title.trim()
              ? payload.title.trim()
              : typeof payload.kind === "string" && payload.kind.trim()
                ? payload.kind.trim()
                : "执行工具";
          const prev = openManagedTools.get(id);
          openManagedTools.set(id, {
            label: title,
            command: typeof payload.command === "string" ? payload.command : prev?.command ?? null,
            startedAtMs: prev?.startedAtMs ?? evTs,
            ...(prev?.output !== undefined ? { output: prev.output, outputTruncated: prev.outputTruncated } : {}),
          });
          latestManagedToolOrder = [...latestManagedToolOrder.filter((k) => k !== id), id];
        }
        continue;
      }

      // Codex item/started & item/completed (commandExecution, fileChange, mcpToolCall)
      if (typeof payload.itemId === "string") {
        const id = payload.itemId;
        if (phase === "completed") {
          openManagedTools.delete(id);
          latestManagedToolOrder = latestManagedToolOrder.filter((k) => k !== id);
        } else if (phase === "started") {
          const command = typeof payload.command === "string" && payload.command.trim() ? payload.command.trim() : null;
          const label = command
            ? `运行命令 ${command.slice(0, 72)}`
            : typeof payload.name === "string" && payload.name.trim()
              ? `调用 ${payload.name.trim()}`
              : typeof payload.tool === "string" && payload.tool.trim()
                ? payload.tool === "fileChange"
                  ? "修改文件"
                  : payload.tool
                : "执行中";
          openManagedTools.set(id, { label, command, startedAtMs: evTs });
          latestManagedToolOrder = [...latestManagedToolOrder.filter((k) => k !== id), id];
        }
        continue;
      }

      // Claude SDK batched tools (`phase: "start"`, `tools: [...]`) & `phase: "result"`
      if (phase === "start" && Array.isArray(payload.tools)) {
        for (let idx = 0; idx < payload.tools.length; idx++) {
          const t = payload.tools[idx];
          if (!t || typeof t !== "object") continue;
          const rec = t as Record<string, unknown>;
          const name = typeof rec.name === "string" ? rec.name : "工具";
          if (PLAN_TOOL_NAMES.has(name) || FOCUS_TOOL_NAMES.has(name)) continue;
          const id = typeof rec.id === "string" ? rec.id : `claude-${ev.seq}-${idx}`;
          const command = typeof rec.command === "string" && rec.command.trim() ? rec.command.trim() : null;
          const desc = typeof rec.description === "string" && rec.description.trim() ? rec.description.trim() : null;
          const filePath = typeof rec.filePath === "string" && rec.filePath.trim() ? rec.filePath.trim() : null;
          const label = desc
            ? desc
            : command
              ? `运行命令 ${command.slice(0, 72)}`
              : filePath
                ? `${name} · ${filePath.split(/[\\/]/).filter(Boolean).pop() ?? filePath}`
                : `执行 ${name}`;
          openManagedTools.set(id, { label, command, startedAtMs: evTs });
          latestManagedToolOrder = [...latestManagedToolOrder.filter((k) => k !== id), id];
        }
        continue;
      }

      if (phase === "result") {
        const ids = Array.isArray(payload.toolUseIds)
          ? payload.toolUseIds.filter((v): v is string => typeof v === "string")
          : [];
        if (ids.length > 0) {
          for (const id of ids) {
            openManagedTools.delete(id);
            latestManagedToolOrder = latestManagedToolOrder.filter((k) => k !== id);
          }
        } else {
          openManagedTools.clear();
          latestManagedToolOrder = [];
        }
      }
    }
  }

  // External observed transcripts: parse TodoWrite / update_plan / update_steps / update_focus
  // and detect trailing unpaired tool_use when the session is actively running.
  let openTranscriptTool: LiveRunningActivity | null = null;
  if (transcriptItems.length > 0) {
    const pendingToolQueue: LiveRunningActivity[] = [];
    for (const item of transcriptItems) {
      if (item.kind === "tool_use" && item.tool_name) {
        const inputObj = safeParseJsonObject(item.tool_input);
        if (PLAN_TOOL_NAMES.has(item.tool_name) && inputObj) {
          const parsed = parsePlanEntries(inputObj.todos ?? inputObj.plan ?? inputObj.steps);
          if (parsed.length > 0) steps = parsed;
          continue;
        }
        if (FOCUS_TOOL_NAMES.has(item.tool_name) && inputObj && typeof inputObj.focus === "string" && inputObj.focus.trim()) {
          focusLabel = inputObj.focus.trim();
          continue;
        }
        const summary = summarizeToolInput(item.tool_name, inputObj);
        pendingToolQueue.push({
          label: summary.label,
          command: summary.command,
          startedAtMs: parseTimestampMs(item.timestamp),
        });
      } else if (item.kind === "tool_result") {
        pendingToolQueue.shift();
      } else if (item.kind === "text" && item.role === "assistant") {
        // An assistant final text message after tool uses clears stale unpaired tool entries
        // (some runtimes don't emit explicit tool_result lines for every tool).
        pendingToolQueue.length = 0;
      }
    }
    if ((isBusy || sessionLocked) && pendingToolQueue.length > 0) {
      openTranscriptTool = pendingToolQueue[pendingToolQueue.length - 1];
    }
  }

  const running = isBusy || sessionLocked;
  let activeTool: LiveRunningActivity | null = null;
  if (running) {
    const latestId = latestManagedToolOrder[latestManagedToolOrder.length - 1];
    activeTool = (latestId ? openManagedTools.get(latestId) : null) ?? openTranscriptTool;
  }

  // Determine run start time for elapsed timer fallback
  const activeRun =
    runs.find((r) => r.state === "running" || r.state === "waiting_approval") ?? runs[runs.length - 1];
  const runStartedAtMs = running
    ? activeTool?.startedAtMs ?? (activeRun?.created_at ? parseTimestampMs(activeRun.created_at) : null)
    : null;

  return {
    steps,
    activeTool,
    focusLabel,
    runStartedAtMs,
    tasks: threadLive ? [...tasks.values()] : [],
  };
}

/** One-line status under a task's description: what it is doing right now. */
export function describeTaskProgress(task: LiveBackgroundTask, nowMs: number): string {
  const parts: string[] = [];
  const typeLabel = task.task_type ? (TASK_TYPE_LABELS[task.task_type] ?? task.task_type) : null;
  if (typeLabel) parts.push(typeLabel);
  if (task.summary) parts.push(task.summary);
  else if (task.last_tool_name) parts.push(`正在使用 ${task.last_tool_name}`);
  if (task.usage) parts.push(`${task.usage.total_tokens.toLocaleString()} tokens`);
  const elapsed = task.started_at_ms !== null ? formatElapsedDuration(nowMs - task.started_at_ms) : null;
  if (elapsed) parts.push(elapsed);
  return parts.join("，");
}

export function formatElapsedDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return `${minutes}m ${seconds}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

function StepIcon({ status }: { status: LivePlanStatus }) {
  if (status === "completed") {
    return <CheckCircle2 className="mt-[2px] h-3.5 w-3.5 shrink-0 text-ink-faint" />;
  }
  if (status === "in_progress") {
    return (
      <span
        aria-hidden="true"
        className="mt-[3px] grid h-3 w-3 shrink-0 grid-cols-2 gap-[2px]"
      >
        <span className="h-[4px] w-[4px] animate-pulse rounded-full bg-ink" />
        <span className="h-[4px] w-[4px] animate-pulse rounded-full bg-ink/70" />
        <span className="h-[4px] w-[4px] animate-pulse rounded-full bg-ink/70" />
        <span className="h-[4px] w-[4px] animate-pulse rounded-full bg-ink" />
      </span>
    );
  }
  if (status === "failed") {
    return <XCircle className="mt-[2px] h-3.5 w-3.5 shrink-0 text-danger" />;
  }
  if (status === "skipped") {
    return <MinusCircle className="mt-[2px] h-3.5 w-3.5 shrink-0 text-ink-faint/60" />;
  }
  return <Circle className="mt-[2px] h-3.5 w-3.5 shrink-0 text-ink-faint/70" />;
}

interface LiveActivityDockProps {
  threadId: string;
  events: ThreadEvent[];
  transcriptItems: TranscriptItem[];
  runs: ThreadRun[];
  isBusy: boolean;
  sessionLocked: boolean;
  /** False for a stopped session; background tasks cannot outlive their process. */
  threadLive?: boolean;
  /** Snapshot of running background tasks from thread detail (survives reloads). */
  backgroundTasks?: LiveBackgroundTask[];
  onStopTask?: (taskId: string) => Promise<void> | void;
  /** Runtime of the thread; only Claude supports one-click backgrounding today. */
  runtime?: RuntimeId | null;
  /** Ctrl+B semantics: background the whole turn or one foreground task by tool id. */
  onBackgroundTasks?: (toolUseId?: string) => Promise<boolean | void>;
}

export function LiveActivityDock({
  threadId,
  events,
  transcriptItems,
  runs,
  isBusy,
  sessionLocked,
  threadLive = true,
  backgroundTasks,
  onStopTask,
  runtime,
  onBackgroundTasks,
}: LiveActivityDockProps) {
  // The dock reads the streamed layer itself (not the workbench), and only the
  // slices it draws: token and thinking deltas never re-run this derivation.
  const toolOutputs = useLiveOverlaySelector(threadId, (o) => o.toolOutputs);
  const taskFrames = useLiveOverlaySelector(threadId, (o) => o.taskFrames);
  const notices = useLiveOverlaySelector(threadId, (o) => o.notices);
  const liveDiff = useLiveOverlaySelector(threadId, (o) => o.diff);
  const mergedEvents = useMemo(
    () => [
      ...events,
      ...overlayStateEvents({ ...EMPTY_OVERLAY, toolOutputs, taskFrames }),
    ],
    [events, toolOutputs, taskFrames],
  );
  const derived = useMemo(
    () =>
      deriveLiveActivity({
        events: mergedEvents,
        transcriptItems,
        isBusy,
        sessionLocked,
        runs,
        threadLive,
        backgroundTasks,
      }),
    [mergedEvents, transcriptItems, isBusy, sessionLocked, runs, threadLive, backgroundTasks],
  );

  const running = isBusy || sessionLocked;
  const hasTasks = derived.tasks.length > 0;
  const [stoppingTaskId, setStoppingTaskId] = useState<string | null>(null);
  const [backgroundingKey, setBackgroundingKey] = useState<string | null>(null);
  const [outputOpen, setOutputOpen] = useState(false);
  const [diffOpen, setDiffOpen] = useState(false);
  const [diffCopied, setDiffCopied] = useState(false);
  const [approvingReviewId, setApprovingReviewId] = useState<string | null>(null);
  const [approvedReviewIds, setApprovedReviewIds] = useState<Record<string, boolean>>({});
  const [guardianError, setGuardianError] = useState<string | null>(null);
  // Disclosure/approval state belongs to one thread: switching resets it even
  // when the dock instance is reused (AgentWorkbench also keys it by thread id).
  useEffect(() => {
    setDiffOpen(false);
    setApprovingReviewId(null);
    setApprovedReviewIds({});
    setGuardianError(null);
  }, [threadId]);
  const diffStats = useMemo(() => {
    if (!liveDiff?.text) return null;
    const lines = liveDiff.text.split("\n");
    let added = 0;
    let removed = 0;
    const files = new Set<string>();
    for (const line of lines) {
      if (line.startsWith("+++ ")) {
        const p = line.slice(4).trim().replace(/^b\//, "");
        if (p && p !== "/dev/null") files.add(p);
      } else if (line.startsWith("+") && !line.startsWith("+++")) {
        added += 1;
      } else if (line.startsWith("-") && !line.startsWith("---")) {
        removed += 1;
      }
    }
    return { lines, added, removed, fileCount: files.size };
  }, [liveDiff]);
  const outputRef = useRef<HTMLPreElement>(null);
  // Only Claude exposes the SDK's Ctrl+B backgrounding; other runtimes hide it.
  const canBackground = runtime === "claude" && typeof onBackgroundTasks === "function";

  const handleBackgroundTasks = async (toolUseId?: string) => {
    if (!onBackgroundTasks || backgroundingKey !== null) return;
    const key = toolUseId ?? "__all__";
    setBackgroundingKey(key);
    try {
      await onBackgroundTasks(toolUseId);
    } finally {
      setBackgroundingKey(null);
    }
  };

  const handleStopTask = async (taskId: string) => {
    if (!onStopTask || stoppingTaskId !== null) return;
    setStoppingTaskId(taskId);
    try {
      await onStopTask(taskId);
    } finally {
      setStoppingTaskId(null);
    }
  };
  const hasSteps = derived.steps.length > 0;
  const completedCount = derived.steps.filter((s) => s.status === "completed").length;
  const allCompleted = hasSteps && completedCount === derived.steps.length;
  const hasInProgressStep = derived.steps.some((s) => s.status === "in_progress");

  // Auto-open the checklist card while actively progressing; auto-collapse once finished & idle.
  const [userExpanded, setUserExpanded] = useState<boolean | null>(null);
  useEffect(() => {
    setUserExpanded(null);
  }, [threadId]);

  const checklistExpanded =
    userExpanded !== null ? userExpanded : running || (hasSteps && !allCompleted);

  // Live 1-second timer only while the session is actively running
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [fallbackStartMs, setFallbackStartMs] = useState(() => Date.now());
  useEffect(() => {
    if (running) setFallbackStartMs(Date.now());
  }, [running, threadId]);
  const startedAtMs = derived.activeTool?.startedAtMs ?? derived.runStartedAtMs ?? fallbackStartMs;

  // Keep a streamed preview pinned to its newest line.
  const activeOutput = derived.activeTool?.output ?? "";
  useEffect(() => {
    if (!outputOpen || !outputRef.current) return;
    outputRef.current.scrollTop = outputRef.current.scrollHeight;
  }, [outputOpen, activeOutput]);

  // The clock runs while the turn is active and while any background task is alive.
  const clockActive = running || hasTasks;
  useEffect(() => {
    if (!clockActive) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [clockActive, startedAtMs]);

  useEffect(() => {
    setOutputOpen(false);
  }, [derived.activeTool?.command, derived.activeTool?.label]);

  // Observability notices decay: only the last 10 minutes stay on screen, so a
  // finished turn's retry/hook blips disappear without a manual clear.
  const freshNotices = notices.filter((n) => Date.now() - n.at < 10 * 60 * 1000).slice(-4);

  if (!running && !hasSteps && !hasTasks && freshNotices.length === 0 && !liveDiff && !guardianError) {
    return null;
  }

  const activeStep = derived.steps.find((s) => s.status === "in_progress");
  const statusLabel = running
    ? derived.activeTool?.label ?? derived.focusLabel ?? activeStep?.content ?? "思考与执行中..."
    : hasTasks
      ? "后台任务进行中"
      : allCompleted
        ? `已完成 ${completedCount}/${derived.steps.length} 个步骤`
        : `执行计划 · ${completedCount}/${derived.steps.length}`;

  const elapsedText = running ? formatElapsedDuration(nowMs - startedAtMs) : null;
  const hasLiveOutput = Boolean(activeOutput);
  const activeCommand = running ? derived.activeTool?.command?.trim() || null : null;
  const liveTailText = (() => {
    if (!activeOutput) return "";
    const lines = activeOutput.replace(/\r\n/g, "\n").split("\n");
    while (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
    return lines.slice(-4).join("\n");
  })();

  return (
    <div
      data-testid="live-activity-dock"
      className="shrink-0 bg-surface px-4 pt-1.5 lg:px-8"
    >
      <div className="mx-auto max-w-[760px] space-y-1.5">
        {hasSteps && checklistExpanded && (
          <div
            data-testid="live-plan-card"
            className="rounded-2xl border border-line/80 bg-paper/90 px-3.5 py-2.5 shadow-card"
          >
            <ul className="space-y-1.5">
              {derived.steps.map((step, idx) => (
                <li
                  key={`${idx}-${step.content}`}
                  data-step-status={step.status}
                  className="flex items-start gap-2.5 text-[13px] leading-snug"
                >
                  <StepIcon status={step.status} />
                  <span
                    className={
                      step.status === "in_progress"
                        ? "font-semibold text-ink"
                        : step.status === "completed"
                          ? "text-ink-faint"
                          : step.status === "failed"
                            ? "text-danger"
                            : step.status === "skipped"
                              ? "text-ink-faint line-through"
                              : "text-ink-muted"
                    }
                  >
                    {step.content}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {hasTasks && (
          <div
            data-testid="live-tasks-card"
            className="rounded-2xl border border-line/80 bg-paper/90 px-3 py-2.5 shadow-card"
          >
            <ul className="space-y-2">
              {derived.tasks.map((task) => (
                <li
                  key={task.task_id}
                  data-testid={`live-task-${task.task_id}`}
                  className="flex items-start gap-2.5"
                >
                  <span className="mt-[7px] h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-accent" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13px] leading-snug text-ink" title={task.description}>
                      {task.description || "后台任务"}
                    </div>
                    <div
                      data-testid={`live-task-progress-${task.task_id}`}
                      className="truncate text-2xs text-ink-faint"
                    >
                      {describeTaskProgress(task, nowMs)}
                    </div>
                  </div>
                  {onStopTask && (
                    <button
                      type="button"
                      data-testid={`live-task-stop-${task.task_id}`}
                      disabled={stoppingTaskId !== null}
                      aria-label={`停止任务 ${task.description || task.task_id}`}
                      onClick={() => void handleStopTask(task.task_id)}
                      className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full border border-line-strong px-2 text-2xs font-medium text-danger transition-colors hover:bg-danger-soft disabled:opacity-45"
                    >
                      {stoppingTaskId === task.task_id ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Square className="h-3 w-3" />
                      )}
                      停止
                    </button>
                  )}
                  {canBackground && running && task.tool_use_id && task.is_background === false && (
                    <button
                      type="button"
                      data-testid={`live-task-background-${task.task_id}`}
                      disabled={backgroundingKey !== null}
                      aria-label={`转后台 ${task.description || task.task_id}`}
                      onClick={() => void handleBackgroundTasks(task.tool_use_id!)}
                      className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full border border-line-strong px-2 text-2xs font-medium text-ink transition-colors hover:bg-tile-hover disabled:opacity-45"
                    >
                      {backgroundingKey === task.tool_use_id ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <ArrowRightCircle className="h-3 w-3" />
                      )}
                      转后台
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* Compact observability chips: running hooks, API retries, memory
            recall, model fallback/reroute, guardian warnings. */}
        {freshNotices.length > 0 && (
          <div
            data-testid="live-observability-chips"
            className="flex flex-wrap items-center gap-1.5 px-1"
          >
            {freshNotices.map((notice) => (
              <span
                key={notice.id}
                data-testid="live-observability-chip"
                data-phase={notice.phase}
                title={notice.text}
                className={`inline-flex max-w-full items-center gap-1 truncate rounded-full px-2 py-0.5 text-2xs ${
                  notice.phase === "guardian_warning" || notice.canApprove
                    ? "bg-warning-soft/70 text-warning"
                    : notice.phase === "model_notice"
                      ? "bg-info-soft/60 text-info"
                      : "bg-elev/80 text-ink-faint"
                }`}
              >
                {notice.phase === "api_retry" ? (
                  <RefreshCw className="h-3 w-3 shrink-0 animate-spin" />
                ) : notice.phase === "guardian_warning" || notice.canApprove ? (
                  <ShieldAlert className="h-3 w-3 shrink-0" />
                ) : (
                  <Activity className="h-3 w-3 shrink-0" />
                )}
                <span className="truncate">{notice.text}</span>
                {notice.canApprove && notice.reviewId && !approvedReviewIds[notice.reviewId] && (
                  <button
                    type="button"
                    data-testid={`guardian-approve-${notice.reviewId}`}
                    disabled={approvingReviewId !== null}
                    onClick={() => {
                      const rid = notice.reviewId!;
                      setApprovingReviewId(rid);
                      setGuardianError(null);
                      void api
                        .approveGuardianDeniedAction(threadId, rid)
                        .then((r) => {
                          if (r.ok) {
                            setApprovedReviewIds((prev) => ({ ...prev, [rid]: true }));
                          } else {
                            setGuardianError(r.error ?? "放行失败，请重试");
                          }
                        })
                        .catch((err) => {
                          setGuardianError(err instanceof Error ? err.message : String(err));
                        })
                        .finally(() => setApprovingReviewId(null));
                    }}
                    className="ml-1 shrink-0 rounded-full border border-warning/40 bg-paper px-1.5 py-0.5 text-2xs font-medium text-warning transition-colors hover:bg-warning-soft disabled:opacity-45"
                  >
                    {approvingReviewId === notice.reviewId ? "放行中…" : "放行操作"}
                  </button>
                )}
                {notice.reviewId && approvedReviewIds[notice.reviewId] && (
                  <span className="ml-1 shrink-0 text-2xs text-success">已放行</span>
                )}
              </span>
            ))}
          </div>
        )}

        {guardianError && (
          <div
            role="alert"
            data-testid="guardian-approve-error"
            className="rounded-lg bg-danger-soft px-2.5 py-1.5 text-2xs text-danger"
          >
            放行失败：{guardianError}
          </div>
        )}

        {/* Latest streamed turn-level diff (Codex turn/diff/updated / fileChange patchUpdated). */}
        {liveDiff && diffStats && (
          <div
            data-testid="live-diff-card"
            className="rounded-2xl border border-line/80 bg-paper/90 px-3.5 py-2.5 shadow-card"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex flex-wrap items-center gap-1.5 text-2xs font-medium text-ink-muted">
                <GitCompare className="h-3 w-3 text-accent" />
                <span>本轮实时 Diff</span>
                {diffStats.fileCount > 0 && (
                  <span className="rounded bg-elev px-1.5 py-0.5 font-mono text-2xs text-ink-faint">
                    {diffStats.fileCount} 文件
                  </span>
                )}
                <span data-testid="live-diff-stats" className="inline-flex items-center gap-1 font-mono tabular-nums">
                  <span className="text-success">+{diffStats.added}</span>
                  <span className="text-danger">-{diffStats.removed}</span>
                </span>
                {liveDiff.truncated && <span className="text-ink-faint">（仅显示末尾）</span>}
              </span>
              <div className="inline-flex items-center gap-1">
                <button
                  type="button"
                  data-testid="live-diff-copy"
                  title="复制当前实时 Diff"
                  onClick={() => {
                    void navigator.clipboard?.writeText(liveDiff.text).then(() => {
                      setDiffCopied(true);
                      window.setTimeout(() => setDiffCopied(false), 1500);
                    });
                  }}
                  className="inline-flex h-6 items-center gap-1 rounded-full border border-line px-2 text-2xs text-ink-muted transition-colors hover:bg-tile-hover hover:text-ink"
                >
                  {diffCopied ? <Check className="h-3 w-3 text-success" /> : <Copy className="h-3 w-3" />}
                  {diffCopied ? "已复制" : "复制"}
                </button>
                <button
                  type="button"
                  data-testid="live-diff-toggle"
                  aria-expanded={diffOpen}
                  onClick={() => setDiffOpen((v) => !v)}
                  className="inline-flex h-6 items-center gap-1 rounded-full border border-line-strong px-2 text-2xs font-medium text-ink transition-colors hover:bg-tile-hover"
                >
                  {diffOpen ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                  {diffOpen ? "收起" : "展开"}
                </button>
              </div>
            </div>
            {diffOpen && (
              <div
                data-testid="live-diff-body"
                className="mt-2 max-h-72 overflow-auto rounded-xl border border-line/60 bg-tile py-1.5 font-mono text-2xs leading-relaxed"
              >
                {diffStats.lines.map((line, i) => {
                  const tone = line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff --git")
                    ? "bg-elev/60 font-semibold text-ink"
                    : line.startsWith("@@")
                      ? "bg-info-soft/40 text-info"
                      : line.startsWith("+")
                        ? "bg-success-soft/35 text-success"
                        : line.startsWith("-")
                          ? "bg-danger-soft/35 text-danger"
                          : "text-ink-muted";
                  return (
                    <div key={i} className={`whitespace-pre-wrap break-all px-3 ${tone}`}>
                      {line || " "}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {activeCommand ? (
          <div
            data-testid="live-command-card"
            className="overflow-hidden rounded-xl border border-line/80 bg-paper/90"
          >
            <div className="flex items-center gap-2 px-3 py-1.5 text-xs">
              <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-warning" />
              <span
                className="min-w-0 flex-1 truncate font-mono text-2xs font-medium text-ink"
                title={activeCommand}
              >
                $ {activeCommand}
              </span>
              {elapsedText && (
                <span
                  data-testid="live-activity-elapsed"
                  className="shrink-0 font-mono text-2xs tabular-nums text-ink-faint"
                >
                  {elapsedText}
                </span>
              )}
              {hasSteps && (
                <button
                  type="button"
                  data-testid="live-activity-toggle"
                  onClick={() => setUserExpanded(!checklistExpanded)}
                  title={statusLabel}
                  className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full border border-line px-2 text-2xs text-ink-muted transition-colors hover:bg-tile-hover hover:text-ink"
                >
                  <span>
                    {completedCount}/{derived.steps.length}
                  </span>
                  {checklistExpanded ? (
                    <ChevronDown className="h-3 w-3" />
                  ) : (
                    <ChevronRight className="h-3 w-3" />
                  )}
                </button>
              )}
              {canBackground && (
                <button
                  type="button"
                  data-testid="live-background-tasks-btn"
                  disabled={backgroundingKey !== null}
                  title="将当前轮次的前台任务转入后台（Ctrl+B 语义），轮次立即继续"
                  onClick={() => void handleBackgroundTasks()}
                  className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full border border-line-strong px-2 text-2xs font-medium text-ink transition-colors hover:bg-tile-hover disabled:opacity-45"
                >
                  {backgroundingKey === "__all__" ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <ArrowRightCircle className="h-3 w-3" />
                  )}
                  转后台
                </button>
              )}
              {hasLiveOutput && (
                <button
                  type="button"
                  data-testid="live-tool-output-toggle"
                  aria-expanded={outputOpen}
                  aria-label={outputOpen ? "收起实时输出" : "展开实时输出"}
                  onClick={() => setOutputOpen((v) => !v)}
                  className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full border border-line-strong px-2 text-2xs font-medium text-ink transition-colors hover:bg-tile-hover"
                >
                  <span>{outputOpen ? "收起" : "展开"}</span>
                  {outputOpen ? (
                    <ChevronDown className="h-3 w-3" />
                  ) : (
                    <ChevronRight className="h-3 w-3" />
                  )}
                </button>
              )}
            </div>

            {hasLiveOutput && !outputOpen && (
              <div
                role="button"
                tabIndex={0}
                data-testid="live-tool-output-tail"
                aria-label="点击展开完整实时输出"
                onClick={() => setOutputOpen(true)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    setOutputOpen(true);
                  }
                }}
                className="cfx-live-tail-mask max-h-[84px] cursor-pointer overflow-hidden border-t border-line/60 bg-tile/75 px-3 py-1.5 font-mono text-2xs leading-[1.45] whitespace-pre-wrap break-all text-ink-muted transition-colors hover:bg-tile"
              >
                {liveTailText}
              </div>
            )}

            {outputOpen && hasLiveOutput && (
              <pre
                ref={outputRef}
                data-testid="live-tool-output"
                className="max-h-56 overflow-auto overscroll-contain border-t border-line/60 bg-tile px-3 py-2 font-mono text-2xs leading-relaxed whitespace-pre-wrap break-all text-ink"
              >
                {activeOutput}
                {derived.activeTool?.outputTruncated ? "\n… (仅显示最后 8KB)" : ""}
              </pre>
            )}
          </div>
        ) : (
          <>
            <div className="flex items-center gap-2 px-1.5 py-0.5 text-xs text-ink-muted">
              {running ? (
                <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-accent" />
              ) : hasTasks ? (
                <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-accent" />
              ) : (
                <CheckCircle2
                  className={`h-3.5 w-3.5 shrink-0 ${
                    allCompleted ? "text-success" : hasInProgressStep ? "text-accent" : "text-ink-faint"
                  }`}
                />
              )}

              {hasLiveOutput && running && (
                <button
                  type="button"
                  data-testid="live-tool-output-toggle"
                  aria-expanded={outputOpen}
                  aria-label={outputOpen ? "收起实时输出" : "展开实时输出"}
                  onClick={() => setOutputOpen((v) => !v)}
                  className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full border border-line-strong px-2 text-2xs font-medium text-ink transition-colors hover:bg-tile-hover"
                >
                  <Terminal className="h-3 w-3" />
                  实时输出
                  {outputOpen ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                </button>
              )}

              {canBackground && running && (
                <button
                  type="button"
                  data-testid="live-background-tasks-btn"
                  disabled={backgroundingKey !== null}
                  title="将当前轮次的前台任务转入后台（Ctrl+B 语义），轮次立即继续"
                  onClick={() => void handleBackgroundTasks()}
                  className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full border border-line-strong px-2 text-2xs font-medium text-ink transition-colors hover:bg-tile-hover disabled:opacity-45"
                >
                  {backgroundingKey === "__all__" ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <ArrowRightCircle className="h-3 w-3" />
                  )}
                  转后台
                </button>
              )}

              {hasSteps ? (
                <button
                  type="button"
                  data-testid="live-activity-toggle"
                  onClick={() => setUserExpanded(!checklistExpanded)}
                  title={derived.activeTool?.command ?? statusLabel}
                  className="flex min-w-0 items-center gap-2 text-left transition-colors hover:text-ink"
                >
                  <span className="truncate">{statusLabel}</span>
                  {elapsedText && (
                    <span
                      data-testid="live-activity-elapsed"
                      className="shrink-0 font-mono text-2xs tabular-nums text-ink-faint"
                    >
                      {elapsedText}
                    </span>
                  )}
                  {checklistExpanded ? (
                    <ChevronDown className="h-3.5 w-3.5 shrink-0 text-ink-faint" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5 shrink-0 text-ink-faint" />
                  )}
                </button>
              ) : (
                <div
                  className="flex min-w-0 flex-1 items-center gap-2"
                  title={derived.activeTool?.command ?? statusLabel}
                >
                  <span className="truncate">{statusLabel}</span>
                  {elapsedText && (
                    <span
                      data-testid="live-activity-elapsed"
                      className="shrink-0 font-mono text-2xs tabular-nums text-ink-faint"
                    >
                      {elapsedText}
                    </span>
                  )}
                </div>
              )}
            </div>

            {outputOpen && hasLiveOutput && (
              <pre
                ref={outputRef}
                data-testid="live-tool-output"
                className="max-h-40 overflow-auto overscroll-contain rounded-xl bg-tile px-3 py-2 font-mono text-2xs leading-relaxed whitespace-pre-wrap break-all text-ink"
              >
                {activeOutput}
                {derived.activeTool?.outputTruncated ? "\n… (仅显示最后 8KB)" : ""}
              </pre>
            )}
          </>
        )}
      </div>
    </div>
  );
}
 