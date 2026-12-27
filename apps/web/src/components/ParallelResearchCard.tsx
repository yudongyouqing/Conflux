import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  BookOpen,
  Check,
  ChevronDown,
  FileSearch,
  GitBranch,
  Loader2,
  RotateCcw,
  Search,
  Sparkles,
  Square,
} from "lucide-react";
import type { AgentThread, LiveBackgroundTask, Message } from "@conflux/shared";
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
  steps: ResearchStepItem[];
  summary?: string;
  threadId?: string;
}

export interface ParallelResearchCardProps {
  open: boolean;
  cardRef?: RefObject<HTMLDivElement>;
  thread?: AgentThread;
  subagents?: OverviewSubagentItem[];
  backgroundTasks?: LiveBackgroundTask[];
  peerCalls?: Message[];
  onStopTask?: (taskId: string) => void | Promise<void>;
  onSelectThread?: (threadId: string) => void;
  onClose?: () => void;
  /** Optional speed multiplier for deterministic tests (default 1 = real time). */
  speedMultiplier?: number;
  /** Render inline instead of fixed bottom-right portal (useful for isolated tests). */
  inline?: boolean;
}

interface DemoStepSpec {
  id: string;
  atMs: number;
  kind: ResearchStepKind;
  label: string;
  /** Optional state mutation after `resolveAtMs` (used for rate-limit retry). */
  resolveAtMs?: number;
  resolvedKind?: ResearchStepKind;
  resolvedLabel?: string;
  sourcesDelta: number;
  tokensDelta: number;
}

interface DemoAgentSpec {
  id: string;
  title: string;
  startMs: number;
  doneMs: number;
  summary: string;
  steps: DemoStepSpec[];
}

const DEMO_QUESTION = "Which e-bike under $2,000 suits a 15 km hilly commute?";
const DEMO_PLAN_DONE_MS = 1000;
const DEMO_WRITE_START_MS = 8000;
const DEMO_TOTAL_MS = 11900;
const DEMO_TOTAL_SOURCES = 15;
const DEMO_TOTAL_TOKENS = 17600;

const DEMO_ANSWER_INTRO =
  "For a 15 km hilly commute under $2,000, prioritize high-torque mid-drive or torque-sensor hubs with hydraulic disc brakes:";

const DEMO_TAKEAWAYS = [
  "Ride1UP Prodigy v2 ($1,995) — 90 Nm Brose mid-drive climbs steep grades effortlessly.",
  "Aventon Level.2 ($1,799) — Torque sensor, 672 Wh UL battery & broad dealer support.",
  "Priority Current ($1,999 promo) — Quiet belt drive built for low-maintenance all-weather rides.",
];

const DEMO_AGENTS: DemoAgentSpec[] = [
  {
    id: "agent-torque",
    title: "Compare mid-drive & hub hill torque",
    startMs: 1050,
    doneMs: 5750,
    summary: "Prodigy v2 (90 Nm) & Level.2 lead steep-grade climbs under $2k.",
    steps: [
      {
        id: "a1-s1",
        atMs: 1150,
        kind: "search",
        label: "Searching commuter e-bikes under $2,000",
        sourcesDelta: 2,
        tokensDelta: 1100,
      },
      {
        id: "a1-s2",
        atMs: 2550,
        kind: "read",
        label: "Reading hill-climb torque & motor specs",
        sourcesDelta: 2,
        tokensDelta: 1600,
      },
      {
        id: "a1-s3",
        atMs: 4100,
        kind: "extract",
        label: "Extracting peak torque & gear ratios",
        sourcesDelta: 1,
        tokensDelta: 1400,
      },
    ],
  },
  {
    id: "agent-battery",
    title: "Verify real-world range & battery life",
    startMs: 1120,
    doneMs: 7900,
    summary: "48V 500–672 Wh UL packs hold 55–75 km with 400 m elevation gain.",
    steps: [
      {
        id: "a2-s1",
        atMs: 1300,
        kind: "search",
        label: "Searching 15 km hilly range benchmarks",
        sourcesDelta: 2,
        tokensDelta: 1200,
      },
      {
        id: "a2-s2",
        atMs: 2900,
        kind: "rate_limit",
        label: "Rate limited, retrying",
        resolveAtMs: 3900,
        resolvedKind: "retried",
        resolvedLabel: "Retried after rate limit",
        sourcesDelta: 0,
        tokensDelta: 300,
      },
      {
        id: "a2-s3",
        atMs: 4400,
        kind: "read",
        label: "Reading UL-2849 endurance & charge logs",
        sourcesDelta: 2,
        tokensDelta: 1900,
      },
      {
        id: "a2-s4",
        atMs: 6150,
        kind: "extract",
        label: "Extracting cold-weather hill range margins",
        sourcesDelta: 1,
        tokensDelta: 1700,
      },
    ],
  },
  {
    id: "agent-commute",
    title: "Check brakes, curb weight & warranty",
    startMs: 1200,
    doneMs: 6850,
    summary: "Hydraulic discs + 2-year warranty standard; 22–25 kg curb weight.",
    steps: [
      {
        id: "a3-s1",
        atMs: 1450,
        kind: "search",
        label: "Searching hydraulic disc commuter builds",
        sourcesDelta: 2,
        tokensDelta: 1100,
      },
      {
        id: "a3-s2",
        atMs: 3200,
        kind: "read",
        label: "Reading rider reviews & warranty terms",
        sourcesDelta: 2,
        tokensDelta: 1500,
      },
      {
        id: "a3-s3",
        atMs: 5050,
        kind: "extract",
        label: "Extracting weight & local service coverage",
        sourcesDelta: 1,
        tokensDelta: 1400,
      },
    ],
  },
];

function formatTokens(count: number): string {
  if (count <= 0) return "0";
  if (count < 1000) return `${Math.round(count)}`;
  return `${(count / 1000).toFixed(1)}k`;
}

function formatSeconds(ms: number): string {
  return `${Math.max(0, ms / 1000).toFixed(1)}s`;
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
  const iconCls = size === "xs" ? "h-2.5 w-2.5" : "h-2.5 w-2.5";
  return (
    <span
      className={`inline-flex ${cls} shrink-0 items-center justify-center rounded-full bg-success text-on-accent`}
      aria-hidden="true"
    >
      <Check className={iconCls} strokeWidth={3} />
    </span>
  );
}

interface ComputedDemoState {
  phase: "planning" | "working" | "writing" | "done" | "stopped";
  workingCount: number;
  planDone: boolean;
  agents: ResearchAgentNode[];
  writingStarted: boolean;
  writingDone: boolean;
  streamedIntro: string;
  streamedTakeaways: string[];
  sources: number;
  tokens: number;
  elapsedMs: number;
}

export function computeDemoSnapshot(elapsedMs: number, stopped: boolean): ComputedDemoState {
  const clamped = Math.min(elapsedMs, DEMO_TOTAL_MS);
  const planDone = clamped >= DEMO_PLAN_DONE_MS;

  const agents: ResearchAgentNode[] = [];
  let sources = 0;
  let tokens = 0;

  if (planDone) {
    tokens += 600;
    for (const spec of DEMO_AGENTS) {
      if (clamped < spec.startMs) continue;
      const done = clamped >= spec.doneMs;
      const agentElapsedMs = Math.max(0, Math.min(clamped, spec.doneMs) - spec.startMs);

      const steps: ResearchStepItem[] = [];
      let retrying = false;

      for (let i = 0; i < spec.steps.length; i++) {
        const s = spec.steps[i];
        if (clamped < s.atMs) continue;
        const nextAt = i + 1 < spec.steps.length ? spec.steps[i + 1].atMs : spec.doneMs;
        const isResolved = s.resolveAtMs !== undefined && clamped >= s.resolveAtMs;
        const kind: ResearchStepKind = isResolved && s.resolvedKind ? s.resolvedKind : s.kind;
        const label = isResolved && s.resolvedLabel ? s.resolvedLabel : s.label;
        const stepActive = !done && !stopped && clamped < nextAt;
        if (kind === "rate_limit" && !isResolved) retrying = true;

        steps.push({ id: s.id, kind, label, active: stepActive });

        const span = Math.max(1, nextAt - s.atMs);
        const progress = Math.min(1, Math.max(0, (clamped - s.atMs) / span));
        sources += Math.floor(s.sourcesDelta * progress + (progress >= 0.85 ? 0.15 : 0));
        tokens += Math.round(s.tokensDelta * progress);
      }

      const status: ResearchAgentNode["status"] = done
        ? "done"
        : stopped
          ? "stopped"
          : retrying
            ? "retrying"
            : "running";

      agents.push({
        id: spec.id,
        title: spec.title,
        status,
        elapsedSec: agentElapsedMs / 1000,
        steps,
        summary: done ? spec.summary : undefined,
      });
    }
  } else {
    tokens += Math.round((clamped / DEMO_PLAN_DONE_MS) * 600);
  }

  const writingStarted = clamped >= DEMO_WRITE_START_MS;
  const writingDone = clamped >= DEMO_TOTAL_MS;

  let streamedIntro = "";
  const streamedTakeaways: string[] = [];

  if (writingStarted) {
    const writeSpan = DEMO_TOTAL_MS - DEMO_WRITE_START_MS;
    const writeProgress = Math.min(1, Math.max(0, (clamped - DEMO_WRITE_START_MS) / writeSpan));
    const fullChars =
      DEMO_ANSWER_INTRO.length + DEMO_TAKEAWAYS.reduce((acc, item) => acc + item.length, 0);
    let remainingChars = Math.round(fullChars * writeProgress);

    streamedIntro = DEMO_ANSWER_INTRO.slice(0, remainingChars);
    remainingChars = Math.max(0, remainingChars - DEMO_ANSWER_INTRO.length);

    for (const item of DEMO_TAKEAWAYS) {
      if (remainingChars <= 0) break;
      streamedTakeaways.push(item.slice(0, remainingChars));
      remainingChars = Math.max(0, remainingChars - item.length);
    }

    const remainingTokens = Math.max(0, DEMO_TOTAL_TOKENS - tokens);
    tokens += Math.round(remainingTokens * writeProgress);
  }

  const finalSources = writingDone ? DEMO_TOTAL_SOURCES : Math.min(DEMO_TOTAL_SOURCES, sources);
  const finalTokens = writingDone ? DEMO_TOTAL_TOKENS : Math.min(DEMO_TOTAL_TOKENS, tokens);
  const workingCount = agents.filter((a) => a.status === "running" || a.status === "retrying").length;

  let phase: ComputedDemoState["phase"];
  if (writingDone) phase = "done";
  else if (stopped) phase = "stopped";
  else if (writingStarted) phase = "writing";
  else if (!planDone) phase = "planning";
  else phase = "working";

  return {
    phase,
    workingCount,
    planDone,
    agents,
    writingStarted,
    writingDone,
    streamedIntro,
    streamedTakeaways,
    sources: finalSources,
    tokens: finalTokens,
    elapsedMs: clamped,
  };
}

interface LiveResearchSnapshot {
  question: string;
  phase: "working" | "done";
  workingCount: number;
  agents: ResearchAgentNode[];
  sources: number;
  tokensLabel: string;
  elapsedMs: number;
  stoppableTaskIds: string[];
}

export function buildLiveResearchSnapshot(
  thread: AgentThread | undefined,
  subagents: OverviewSubagentItem[],
  backgroundTasks: LiveBackgroundTask[],
  peerCalls: Message[],
  nowMs: number,
  liveStartedAtMs: number,
): LiveResearchSnapshot | null {
  if (subagents.length === 0 && backgroundTasks.length === 0) return null;

  const callsByPartner = new Map<string, Message[]>();
  for (const call of peerCalls) {
    const key = thread && call.from_session === thread.id ? call.to_session : call.from_session;
    const list = callsByPartner.get(key) ?? [];
    list.push(call);
    callsByPartner.set(key, list);
  }

  const agents: ResearchAgentNode[] = [];
  const stoppableTaskIds: string[] = [];
  let totalTokens = 0;
  let totalToolUses = 0;
  let earliestStartMs = liveStartedAtMs;

  for (const sub of subagents) {
    const isRunning = sub.status === "running" || sub.status === "waiting";
    const relatedCalls = sub.threadId ? (callsByPartner.get(sub.threadId) ?? []) : [];
    const latestCall = relatedCalls[0];
    const startedAt = latestCall?.created_at ? Date.parse(latestCall.created_at) : liveStartedAtMs;
    const validStart = Number.isFinite(startedAt) ? startedAt : liveStartedAtMs;
    if (validStart < earliestStartMs) earliestStartMs = validStart;
    const elapsedSec = Math.max(0.1, (nowMs - validStart) / 1000);

    const steps: ResearchStepItem[] = [];
    if (sub.subtitle) {
      steps.push({
        id: `${sub.id}-origin`,
        kind: "search",
        label: sub.subtitle === "委派" ? "Delegated sub-agent session" : `Mesh ${sub.subtitle}`,
        active: false,
      });
    }
    if (latestCall?.question) {
      steps.push({
        id: `${sub.id}-msg`,
        kind: isRunning ? "read" : "extract",
        label: latestCall.question.slice(0, 72),
        active: isRunning,
      });
    } else {
      steps.push({
        id: `${sub.id}-state`,
        kind: isRunning ? "read" : "extract",
        label:
          sub.status === "waiting"
            ? "Awaiting approval"
            : isRunning
              ? "Executing assigned task"
              : "Task finished",
        active: isRunning,
      });
    }

    agents.push({
      id: sub.id,
      title: sub.name,
      status: isRunning ? "running" : "done",
      elapsedSec,
      steps,
      summary: isRunning ? undefined : latestCall?.reply?.slice(0, 88) || "Completed",
      threadId: sub.threadId,
    });
  }

  for (const task of backgroundTasks) {
    const isRunning = task.status === "running";
    if (isRunning) stoppableTaskIds.push(task.task_id);
    if (task.usage?.total_tokens) totalTokens += task.usage.total_tokens;
    if (task.usage?.tool_uses) totalToolUses += task.usage.tool_uses;
    const startMs = task.started_at_ms ?? liveStartedAtMs;
    if (startMs < earliestStartMs) earliestStartMs = startMs;
    const elapsedSec = task.usage?.duration_ms
      ? Math.max(0.1, task.usage.duration_ms / 1000)
      : Math.max(0.1, (nowMs - startMs) / 1000);
    const label = task.description || task.summary || task.last_tool_name || task.task_id;
    agents.push({
      id: `task:${task.task_id}`,
      title: label,
      status: isRunning
        ? "running"
        : task.status === "failed" || task.status === "stopped"
          ? "stopped"
          : "done",
      elapsedSec,
      steps: [
        {
          id: `task-step:${task.task_id}`,
          kind: task.status === "failed" ? "rate_limit" : isRunning ? "read" : "extract",
          label: task.last_tool_name ? `Running ${task.last_tool_name}` : label,
          active: isRunning,
        },
      ],
      summary: isRunning
        ? undefined
        : task.summary || (task.status === "failed" ? "Stopped with error" : "Completed"),
    });
  }

  const workingCount = agents.filter((a) => a.status === "running").length;

  return {
    question: thread?.name || "Parallel agent execution",
    phase: workingCount > 0 ? "working" : "done",
    workingCount,
    agents,
    sources: Math.max(agents.length, totalToolUses || peerCalls.length + backgroundTasks.length),
    tokensLabel: totalTokens > 0 ? formatTokens(totalTokens) : "—",
    elapsedMs: Math.max(100, nowMs - earliestStartMs),
    stoppableTaskIds,
  };
}

export function ParallelResearchCard({
  open,
  cardRef,
  thread,
  subagents = [],
  backgroundTasks = [],
  peerCalls = [],
  onStopTask,
  onSelectThread,
  onClose,
  speedMultiplier = 1,
  inline = false,
}: ParallelResearchCardProps) {
  const internalRef = useRef<HTMLDivElement>(null);
  const resolvedRef = cardRef ?? internalRef;

  const hasLiveRun = subagents.length > 0 || backgroundTasks.length > 0;
  const [modePreference, setModePreference] = useState<"auto" | "demo">("auto");
  const effectiveMode: "live" | "demo" =
    hasLiveRun && modePreference === "auto" ? "live" : "demo";

  const [rendered, setRendered] = useState(open);
  const [exiting, setExiting] = useState(false);

  // Demo timeline state
  const [runKey, setRunKey] = useState(0);
  const [demoElapsedMs, setDemoElapsedMs] = useState(0);
  const demoElapsedRef = useRef(0);
  const [demoStopped, setDemoStopped] = useState(false);

  const updateDemoElapsed = (next: number) => {
    demoElapsedRef.current = next;
    setDemoElapsedMs(next);
  };

  // Live timer tick
  const liveStartedAtRef = useRef<number>(Date.now());
  const [liveNowMs, setLiveNowMs] = useState<number>(() => Date.now());

  // User manual expand/collapse overrides per agent id
  const [manualOpenById, setManualOpenById] = useState<Record<string, boolean>>({});
  const scrollBodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (open) {
      setRendered(true);
      setExiting(false);
      liveStartedAtRef.current = Date.now();
      setLiveNowMs(Date.now());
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

  // Reset manual overrides when starting a new demo run
  useEffect(() => {
    setManualOpenById({});
  }, [runKey, effectiveMode]);

  // Auto-run demo animation while open in demo mode
  useEffect(() => {
    if (!open || effectiveMode !== "demo" || demoStopped) return;
    if (demoElapsedRef.current >= DEMO_TOTAL_MS) return;

    const startWall = performance.now();
    const startOffset = demoElapsedRef.current;
    const rate = Math.max(0.1, speedMultiplier);

    const interval = window.setInterval(() => {
      const next = Math.min(DEMO_TOTAL_MS, startOffset + (performance.now() - startWall) * rate);
      updateDemoElapsed(next);
      if (next >= DEMO_TOTAL_MS) {
        window.clearInterval(interval);
      }
    }, 50);

    return () => window.clearInterval(interval);
  }, [open, effectiveMode, demoStopped, runKey, speedMultiplier]);

  // Live elapsed clock (ticks only while at least one live agent is running)
  const hasRunningLiveAgent =
    subagents.some((s) => s.status === "running" || s.status === "waiting") ||
    backgroundTasks.some((t) => t.status === "running");

  useEffect(() => {
    if (!open || effectiveMode !== "live" || !hasRunningLiveAgent) return;
    const interval = window.setInterval(() => {
      setLiveNowMs(Date.now());
    }, 250);
    return () => window.clearInterval(interval);
  }, [open, effectiveMode, hasRunningLiveAgent]);

  const demo = useMemo(
    () => computeDemoSnapshot(demoElapsedMs, demoStopped),
    [demoElapsedMs, demoStopped],
  );

  const live = useMemo(
    () =>
      effectiveMode === "live"
        ? buildLiveResearchSnapshot(
            thread,
            subagents,
            backgroundTasks,
            peerCalls,
            liveNowMs,
            liveStartedAtRef.current,
          )
        : null,
    [effectiveMode, thread, subagents, backgroundTasks, peerCalls, liveNowMs],
  );

  // Gently keep the latest streaming output visible in demo mode
  useEffect(() => {
    if (!open || effectiveMode !== "demo" || !demo.writingStarted || demo.writingDone) return;
    const el = scrollBodyRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [open, effectiveMode, demo.writingStarted, demo.writingDone, demo.streamedTakeaways.length]);

  if ((!open && !rendered) || typeof document === "undefined") return null;

  const isLive = effectiveMode === "live" && live !== null;
  const agents = isLive ? live.agents : demo.agents;
  const agentCount = isLive ? live.agents.length : DEMO_AGENTS.length;
  const subtitle =
    agentCount === 1 ? "1 agent active" : `${agentCount} agents in parallel`;

  const statusPhase = isLive ? live.phase : demo.phase;
  const workingCount = isLive ? live.workingCount : demo.workingCount;
  const isRunning =
    statusPhase === "planning" || statusPhase === "working" || statusPhase === "writing";

  const handleToggleAgent = (agentId: string, currentlyOpen: boolean) => {
    setManualOpenById((prev) => ({ ...prev, [agentId]: !currentlyOpen }));
  };

  const handlePrimaryAction = () => {
    if (isLive) {
      if (live.stoppableTaskIds.length > 0 && onStopTask) {
        for (const id of live.stoppableTaskIds) {
          void onStopTask(id);
        }
      } else {
        setModePreference("demo");
        setDemoStopped(false);
        updateDemoElapsed(0);
        setRunKey((k) => k + 1);
      }
      return;
    }

    if (isRunning) {
      setDemoStopped(true);
    } else {
      setDemoStopped(false);
      updateDemoElapsed(0);
      setRunKey((k) => k + 1);
    }
  };

  const statusBadge = (() => {
    switch (statusPhase) {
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
            {Math.max(1, workingCount)} working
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
    }
  })();

  const cardBody = (
    <div
      ref={resolvedRef}
      role="region"
      aria-label="Multi-Agent Parallel Research Execution"
      data-testid="parallel-research-card"
      data-mode={isLive ? "live" : "demo"}
      data-phase={statusPhase}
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
              Research run
            </div>
            <div className="truncate text-2xs text-ink-faint">{subtitle}</div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {statusBadge}
        </div>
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
            {isLive ? live.question : DEMO_QUESTION}
          </p>
        </div>

        {/* Tree Trunk */}
        <div className="ml-[3.5px] mt-1.5 space-y-2 border-l border-line-strong/70 pl-3.5">
          {/* Planning Node */}
          <div className="relative flex items-center gap-1.5 pt-0.5">
            <span
              className="pointer-events-none absolute -left-[15px] top-0 h-3 w-3 rounded-bl-lg border-b border-l border-line-strong/70"
              aria-hidden="true"
            />
            {isLive || demo.planDone ? (
              <div className="cfx-research-node-in flex items-center gap-1.5 text-2xs font-medium text-ink-muted">
                <GitBranch className="h-3 w-3 shrink-0 text-ink-faint" aria-hidden="true" />
                <span>
                  {agentCount === 1
                    ? "Running 1 parallel task"
                    : `Split into ${agentCount} parallel tasks`}
                </span>
              </div>
            ) : (
              <div className="flex items-center gap-1.5 text-2xs font-medium">
                <Loader2 className="h-3 w-3 shrink-0 animate-spin text-info" aria-hidden="true" />
                <span className="cfx-shimmer-text">Planning tasks</span>
              </div>
            )}
          </div>

          {/* Parallel Agent Nodes */}
          {agents.length > 0 && (
            <div className="space-y-1.5">
              {agents.map((agent) => {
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

                      <span className="shrink-0 font-mono text-2xs tabular-nums text-ink-faint">
                        {agent.elapsedSec.toFixed(1)}s
                      </span>

                      <ChevronDown
                        className="cfx-acc-chevron h-3.5 w-3.5 shrink-0 text-ink-faint"
                        aria-hidden="true"
                      />
                    </button>

                    {/* Collapsible Nested Steps */}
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

          {/* Final Synthesized Answer Stage (Demo mode) */}
          {!isLive && demo.writingStarted && (
            <div
              data-testid="research-answer-section"
              className="cfx-research-node-in relative pt-1"
            >
              <span
                className="pointer-events-none absolute -left-[15px] top-0 h-4 w-3 rounded-bl-lg border-b border-l border-line-strong/70"
                aria-hidden="true"
              />
              <div className="flex items-center gap-1.5">
                {demo.writingDone ? (
                  <DoneCheckBadge size="xs" />
                ) : (
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-info" aria-hidden="true" />
                )}
                <span
                  data-testid="research-answer-heading"
                  className={
                    demo.writingDone
                      ? "text-xs font-semibold text-ink"
                      : "cfx-shimmer-text text-xs font-medium"
                  }
                >
                  {demo.writingDone ? "Answer" : "Writing answer"}
                </span>
              </div>

              <div className="ml-[6.5px] mt-1.5 space-y-1.5 border-l border-line pl-3 text-2xs leading-relaxed text-ink-muted">
                {demo.streamedIntro && <p>{demo.streamedIntro}</p>}
                {demo.streamedTakeaways.length > 0 && (
                  <ol className="space-y-1">
                    {demo.streamedTakeaways.map((line, idx) => (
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
        </div>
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
              {formatSeconds(isLive ? live.elapsedMs : demo.elapsedMs)}
            </div>
          </div>
          <div>
            <div className="text-2xs text-ink-faint">Sources</div>
            <div
              data-testid="research-stat-sources"
              className="font-mono text-xs font-semibold tabular-nums text-ink"
            >
              {isLive ? live.sources : demo.sources}
            </div>
          </div>
          <div>
            <div className="text-2xs text-ink-faint">Tokens</div>
            <div
              data-testid="research-stat-tokens"
              className="font-mono text-xs font-semibold tabular-nums text-ink"
            >
              {isLive ? live.tokensLabel : formatTokens(demo.tokens)}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {hasLiveRun && (
            <button
              type="button"
              data-testid="research-mode-toggle"
              onClick={() => {
                if (isLive) {
                  setModePreference("demo");
                  setDemoStopped(false);
                  updateDemoElapsed(0);
                  setRunKey((k) => k + 1);
                } else {
                  setModePreference("auto");
                }
              }}
              className="inline-flex h-7 items-center rounded-full bg-tile px-2.5 text-2xs font-medium text-ink-muted transition-colors hover:bg-tile-hover hover:text-ink"
              title={isLive ? "播放内置多智能体演示" : "返回当前会话实时执行"}
            >
              {isLive ? "演示" : "实时"}
            </button>
          )}
          {(!isLive || (live.stoppableTaskIds.length > 0 && onStopTask)) && (
            <button
              type="button"
              data-testid="research-action-btn"
              onClick={handlePrimaryAction}
              className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full bg-accent px-3 text-2xs font-medium text-on-accent shadow-card transition-[transform,opacity] duration-150 hover:opacity-90"
            >
              {isLive ? (
                <>
                  <Square className="h-2.5 w-2.5 fill-current" aria-hidden="true" />
                  Stop
                </>
              ) : isRunning ? (
                <>
                  <Square className="h-2.5 w-2.5 fill-current" aria-hidden="true" />
                  Stop
                </>
              ) : (
                <>
                  <RotateCcw className="h-3 w-3" aria-hidden="true" />
                  Reset
                </>
              )}
            </button>
          )}
        </div>
      </div>
    </div>
  );

  if (inline) return cardBody;
  return createPortal(cardBody, document.body);
}
