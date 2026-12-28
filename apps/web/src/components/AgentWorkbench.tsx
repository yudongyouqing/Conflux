import {
  memo,
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import {
  joinModelEffort,
  splitModelEffort,
  type AgentThread,
  type ApprovalMode,
  type CliModelOption,
  type CliProbeEntry,
  type ManagedDeliveryMode,
  type Message,
  type ProjectFileMatch,
  type PromptAttachment,
  type RuntimeId,
  type SlashCommandItem,
  type ThreadApproval,
  type ThreadCheckpoint,
  type ThreadDetailResponse,
  type ThreadEvent,
  type ThreadRewindFilesResponse,
  type ThreadWorkspaceMode,
  type ThreadTranscriptResponse,
  type TranscriptItem,
  type WorkspaceTreeResponse,
} from "@conflux/shared";
import {
  AlertTriangle,
  ArrowDown,
  ArrowRightLeft,
  ArrowUp,
  ArrowUpRight,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  FileCode2,
  FileSearch,
  GitBranch,
  History,
  Import,
  Loader2,
  Lock,
  Maximize2,
  Minimize2,
  Paperclip,
  PhoneOff,
  Quote,
  RotateCcw,
  Shield,
  Sparkles,
  Square,
  Terminal,
  Undo2,
  Wrench,
  X,
  XCircle,
  Zap,
} from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import {
  buildCodexSkillOptions,
  collectCodexTurnSkills,
  extractDollarSkillTrigger,
  filterCodexSkillOptions,
  insertDollarSkillToken,
} from "../codex-skills";
import {
  activeStreams,
  clearPromptSuggestion,
  useLiveOverlay,
  useLiveOverlaySelector,
} from "../live-overlay";
import {
  useTakeoverSettings,
  useThreadCommands,
  useThreadDetail,
  useThreadEvents,
  useThreadTranscript,
} from "../hooks";
import { AnchoredPopover } from "./AnchoredPopover";
import { ModalShell } from "./ModalShell";
import { ApprovalCard, type ResolveApprovalParams } from "./ApprovalCard";
import { ElicitationCard } from "./ElicitationCard";
import {
  acceptAttachmentFiles,
  AttachmentStrip,
  attachmentFileName,
  fileToBase64,
  imageMimeForFile,
  revokePreviewUrl,
  sentAttachments,
  UserAttachmentThumbs,
  type PendingAttachment,
} from "./ComposerAttachments";
import { CodexProviderHistoryPanel } from "./CodexProviderHistoryPanel";
import { ComposerControlHub, type ComposerHubTab } from "./ComposerControlHub";
import { ContextUsagePopover } from "./ContextUsagePopover";
import { HoverTooltip } from "./HoverTooltip";
import { LiveActivityDock } from "./LiveActivityDock";
import { PeerReplyDock } from "./PeerReplyDock";
import { RuntimeMcpPopover } from "./RuntimeMcpPopover";
import { SubagentsPopover } from "./SubagentsPopover";
import { MarkdownText } from "./MarkdownText";
import { ModelEffortSelect } from "./ModelEffortSelect";
import { PillSelect } from "./PillSelect";
import { RuntimeGlyph, runtimeBaseLabel } from "./brand-icons";

interface AgentWorkbenchProps {
  threadId: string;
  cliProbes: CliProbeEntry[];
  allThreads: AgentThread[];
  peerCalls?: Message[];
  onResolveApproval: (params: ResolveApprovalParams) => Promise<unknown> | void;
  onSelectThread: (threadId: string) => void;
  onOpenGraph?: () => void;
  forkModalOpen: boolean;
  onSetForkModalOpen: (open: boolean) => void;
  onCheckpointRollback?: (checkpointId: number) => Promise<void>;
  onAskSideQuestion?: (question: string) => void;
  composerTopSlot?: React.ReactNode;
  hidden?: boolean;
}

interface TimelineItem {
  key: string;
  kind: "user" | "text" | "thinking" | "tool" | "approval" | "status" | "error";
  runId: number | null;
  createdAt: string;
  text?: string;
  payload: Record<string, unknown>;
  streaming?: boolean;
}

// True for a streamed fragment, false for the complete block that finalizes it.
function isStreamChunk(payload: Record<string, unknown>): boolean {
  if (payload.phase === "delta" || payload.delta === true) return true;
  return typeof payload.delta === "string" && typeof payload.text !== "string";
}

const SILENT_SETUP_STATUS_PHASES = new Set([
  "setup_updated",
  "model_switched",
  "thinking_updated",
  "flag_settings_applied",
  "skills_reloaded",
  "worktree_promoted",
  "worktree_cleaned",
]);

function isSilentSetupStatusEvent(ev: ThreadEvent): boolean {
  if (ev.type !== "status") return false;
  const phase = typeof ev.payload.phase === "string" ? ev.payload.phase : "";
  if (!SILENT_SETUP_STATUS_PHASES.has(phase)) return false;
  return (
    typeof ev.payload.text !== "string" &&
    typeof ev.payload.message !== "string" &&
    typeof ev.payload.status !== "string" &&
    ev.payload.structuredOutput == null
  );
}

function buildTimeline(events: ThreadEvent[]): TimelineItem[] {
  const items: TimelineItem[] = [];
  for (const ev of events) {
    if (isSilentSetupStatusEvent(ev)) continue;
    if (ev.type === "text" || ev.type === "thinking") {
      const chunk =
        typeof ev.payload.text === "string"
          ? ev.payload.text
          : typeof ev.payload.delta === "string"
            ? ev.payload.delta
            : "";
      if (!chunk) continue;
      const streaming = isStreamChunk(ev.payload);
      const last = items[items.length - 1];
      if (last && last.kind === ev.type && last.runId === ev.run_id) {
        if (streaming && last.streaming) {
          last.text = (last.text ?? "") + chunk;
        } else if (!streaming && !last.streaming) {
          last.text = `${last.text ?? ""}\n\n${chunk}`;
        } else if (!streaming) {
          last.text = chunk;
          last.streaming = false;
        } else {
          items.push({
            key: `ev-${ev.seq}`,
            kind: ev.type,
            runId: ev.run_id,
            createdAt: ev.created_at,
            text: chunk,
            payload: ev.payload,
            streaming: true,
          });
          continue;
        }
        last.payload = ev.payload;
        continue;
      }
      items.push({
        key: `ev-${ev.seq}`,
        kind: ev.type,
        runId: ev.run_id,
        createdAt: ev.created_at,
        text: chunk,
        payload: ev.payload,
        streaming,
      });
      continue;
    }

    items.push({
      key: `ev-${ev.seq}`,
      kind: ev.type,
      runId: ev.run_id,
      createdAt: ev.created_at,
      text:
        typeof ev.payload.text === "string"
          ? ev.payload.text
          : typeof ev.payload.message === "string"
            ? ev.payload.message
            : undefined,
      payload: ev.payload,
    });
  }
  return items;
}

const READONLY_TOOL_NAMES = new Set([
  "read",
  "grep",
  "glob",
  "ls",
  "search",
  "find",
  "listdir",
  "viewfile",
  "read_file",
  "grep_search",
  "find_by_name",
  "list_dir",
]);

// Base name of a tool call, ignoring runtime prefixes like "server:tool".
function toolBaseName(raw: string): string {
  const trimmed = raw.trim();
  const base = trimmed.includes(":") ? trimmed.slice(trimmed.lastIndexOf(":") + 1) : trimmed;
  return base.trim().toLowerCase();
}

// True for read-only exploration tools that never mutate the workspace.
function isReadonlyExplorationName(name?: string | null): boolean {
  if (!name || !name.trim()) return false;
  return READONLY_TOOL_NAMES.has(toolBaseName(name));
}

// True when a tool step ended in failure (errored status or non-zero exit).
function isFailedToolPayload(payload: Record<string, unknown>): boolean {
  const status = typeof payload.status === "string" ? payload.status : null;
  const exitCode =
    typeof payload.exitCode === "number"
      ? payload.exitCode
      : typeof payload.exit_code === "number"
        ? payload.exit_code
        : null;
  return (
    status === "failed" ||
    status === "error" ||
    payload.isError === true ||
    payload.is_error === true ||
    (exitCode !== null && exitCode !== 0)
  );
}

// Eligible for quiet grouping: a read-only exploration tool that succeeded.
function isQuietReadonlyTool(payload: Record<string, unknown>): boolean {
  if (typeof payload.command === "string" && payload.command.trim()) return false;
  if (isFailedToolPayload(payload)) return false;
  for (const field of ["name", "toolName", "title"]) {
    const v = payload[field];
    if (typeof v === "string" && v.trim()) return isReadonlyExplorationName(v);
  }
  return false;
}

type TimelineSegment =
  | { type: "item"; item: TimelineItem }
  | { type: "process"; items: TimelineItem[] }
  | { type: "readonly"; items: TimelineItem[] };

// Collapse runs of intermediate reasoning/tool steps between conversational
function buildTimelineSegments(items: TimelineItem[]): TimelineSegment[] {
  const segments: TimelineSegment[] = [];
  let run: TimelineItem[] = [];
  const flushRun = () => {
    if (run.length === 0) return;
    const thinkingCount = run.filter((i) => i.kind === "thinking").length;
    const toolCount = run.length - thinkingCount;
    if (thinkingCount >= 1 || toolCount >= 3) {
      segments.push({ type: "process", items: run });
    } else {
      let streak: TimelineItem[] = [];
      const flushStreak = () => {
        if (streak.length === 0) return;
        if (streak.length >= 2) {
          segments.push({ type: "readonly", items: streak });
        } else {
          for (const item of streak) segments.push({ type: "item", item });
        }
        streak = [];
      };
      for (const item of run) {
        if (item.kind === "tool" && isQuietReadonlyTool(item.payload)) {
          streak.push(item);
        } else {
          flushStreak();
          segments.push({ type: "item", item });
        }
      }
      flushStreak();
    }
    run = [];
  };
  for (const item of items) {
    if (item.kind === "thinking" || item.kind === "tool") {
      run.push(item);
    } else {
      flushRun();
      segments.push({ type: "item", item });
    }
  }
  flushRun();
  return segments;
}

function extractInlineDiff(payload: Record<string, unknown>): {
  path?: string;
  oldText?: string;
  newText?: string;
  unified?: string;
} | null {
  const diffObj = payload.diff;
  if (diffObj && typeof diffObj === "object") {
    const rec = diffObj as Record<string, unknown>;
    const oldText =
      typeof rec.oldText === "string"
        ? rec.oldText
        : typeof rec.old === "string"
          ? rec.old
          : undefined;
    const newText =
      typeof rec.newText === "string"
        ? rec.newText
        : typeof rec.new === "string"
          ? rec.new
          : undefined;
    const path =
      typeof rec.path === "string"
        ? rec.path
        : typeof payload.path === "string"
          ? payload.path
          : undefined;
    if (oldText !== undefined || newText !== undefined) {
      return { path, oldText, newText };
    }
  }
  if (typeof diffObj === "string" && diffObj.trim()) {
    return {
      path: typeof payload.path === "string" ? payload.path : undefined,
      unified: diffObj,
    };
  }
  const input = payload.input;
  if (input && typeof input === "object") {
    const rec = input as Record<string, unknown>;
    const oldText =
      typeof rec.old_string === "string"
        ? rec.old_string
        : typeof rec.oldText === "string"
          ? rec.oldText
          : undefined;
    const newText =
      typeof rec.new_string === "string"
        ? rec.new_string
        : typeof rec.newText === "string"
          ? rec.newText
          : undefined;
    if (oldText !== undefined || newText !== undefined) {
      return {
        path:
          typeof rec.file_path === "string"
            ? rec.file_path
            : typeof rec.path === "string"
              ? rec.path
              : undefined,
        oldText,
        newText,
      };
    }
  }
  return null;
}

function InlineToolDiff({ diff }: { diff: NonNullable<ReturnType<typeof extractInlineDiff>> }) {
  if (diff.unified) {
    return (
      <div
        data-testid="inline-tool-diff"
        className="mt-1.5 overflow-x-auto rounded-md border border-line bg-paper font-mono text-2xs leading-relaxed"
      >
        {diff.path && (
          <div className="border-b border-line bg-tile px-2.5 py-1 text-ink">{diff.path}</div>
        )}
        {diff.unified.split(/\r?\n/).map((line, i) => {
          const cls =
            line.startsWith("+") && !line.startsWith("+++")
              ? "bg-success-soft/80 text-success"
              : line.startsWith("-") && !line.startsWith("---")
                ? "bg-danger-soft/80 text-danger"
                : "text-ink-muted";
          return (
            <div key={i} className={`whitespace-pre px-2.5 py-0.2 ${cls}`}>
              {line || " "}
            </div>
          );
        })}
      </div>
    );
  }

  const oldLines = diff.oldText ? diff.oldText.split(/\r?\n/) : [];
  const newLines = diff.newText ? diff.newText.split(/\r?\n/) : [];
  return (
    <div
      data-testid="inline-tool-diff"
      className="mt-1.5 overflow-x-auto rounded-md border border-line bg-paper font-mono text-2xs leading-relaxed"
    >
      {diff.path && (
        <div className="border-b border-line bg-tile px-2.5 py-1 text-ink">{diff.path}</div>
      )}
      {oldLines.map((line, i) => (
        <div key={`old-${i}`} className="whitespace-pre bg-danger-soft/80 px-2.5 py-0.2 text-danger">
          - {line}
        </div>
      ))}
      {newLines.map((line, i) => (
        <div key={`new-${i}`} className="whitespace-pre bg-success-soft/80 px-2.5 py-0.2 text-success">
          + {line}
        </div>
      ))}
    </div>
  );
}

// Runtime tool id of a timeline tool event, whichever name the runtime uses.
function timelineToolId(payload: Record<string, unknown>): string | null {
  for (const field of ["itemId", "toolCallId", "toolUseId"]) {
    const v = payload[field];
    if (typeof v === "string" && v) return v;
  }
  return null;
}

// Streamed output of one tool, read from the live layer. Mounted only while the
function LiveToolOutput({ threadId, toolId }: { threadId: string; toolId: string | null }) {
  const entry = useLiveOverlaySelector(threadId, (o) =>
    toolId ? o.toolOutputs.get(toolId) : undefined,
  );
  if (!entry || !entry.output) return null;
  return (
    <pre
      data-testid="timeline-tool-output"
      className="max-h-48 overflow-auto rounded-md bg-tile px-2.5 py-1.5 font-mono text-2xs text-ink-muted whitespace-pre-wrap break-all"
    >
      {entry.output}
      {entry.truncated ? "\n… (仅显示最后 8KB)" : ""}
    </pre>
  );
}

function ToolRow({ item, threadId }: { item: TimelineItem; threadId: string | null }) {
  const inlineDiff = extractInlineDiff(item.payload);
  const title =
    typeof item.payload.title === "string"
      ? item.payload.title
      : typeof item.payload.name === "string"
        ? item.payload.name
        : typeof item.payload.toolName === "string"
          ? item.payload.toolName
          : "工具调用";
  const status = typeof item.payload.status === "string" ? item.payload.status : null;
  const exitCode =
    typeof item.payload.exitCode === "number"
      ? item.payload.exitCode
      : typeof item.payload.exit_code === "number"
        ? item.payload.exit_code
        : null;
  const isFailed = isFailedToolPayload(item.payload);
  const isPassed =
    !isFailed &&
    (status === "completed" || status === "succeeded" || status === "ok" || exitCode === 0);
  const output =
    typeof item.payload.output === "string"
      ? item.payload.output
      : typeof item.payload.result === "string"
        ? item.payload.result
        : null;
  const command = typeof item.payload.command === "string" ? item.payload.command : null;
  const durationMs =
    typeof item.payload.durationMs === "number"
      ? item.payload.durationMs
      : typeof item.payload.duration_ms === "number"
        ? item.payload.duration_ms
        : null;
  const durationLabel =
    durationMs !== null && Number.isFinite(durationMs)
      ? durationMs >= 1000
        ? `${(durationMs / 1000).toFixed(1)}s`
        : `${Math.round(durationMs)}ms`
      : null;

  const [expanded, setExpanded] = useState(Boolean(inlineDiff) || isFailed);
  const [copiedErr, setCopiedErr] = useState(false);

  const handleCopyError = (e: React.MouseEvent) => {
    e.stopPropagation();
    const errText = [command ? `$ ${command}` : null, output].filter(Boolean).join("\n");
    if (!errText) return;
    void navigator.clipboard?.writeText(errText).then(() => {
      setCopiedErr(true);
      window.setTimeout(() => setCopiedErr(false), 1500);
    });
  };

  return (
    <div
      data-testid="timeline-tool-card"
      data-failed={isFailed ? "true" : undefined}
      className={
        isFailed
          ? "rounded-lg border border-danger/45 bg-danger-soft/20 px-3 py-1.5"
          : "border-l-2 border-line pl-3"
      }
    >
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md py-1 text-left text-xs text-ink-muted hover:text-ink transition-colors"
        >
          {expanded ? (
            <ChevronDown className="h-3 w-3 shrink-0 text-ink-faint" />
          ) : (
            <ChevronRight className="h-3 w-3 shrink-0 text-ink-faint" />
          )}
          {isFailed ? (
            <XCircle className="h-3.5 w-3.5 shrink-0 text-danger" />
          ) : command && isPassed ? (
            <Check className="h-3.5 w-3.5 shrink-0 text-success" />
          ) : command ? (
            <Terminal className="h-3 w-3 shrink-0 text-ink-faint" />
          ) : (
            <Wrench className="h-3 w-3 shrink-0 text-ink-faint" />
          )}
          {command ? (
            <span
              className={`truncate font-mono text-2xs font-medium ${isFailed ? "text-danger" : "text-ink"}`}
              title={command}
            >
              $ {command}
            </span>
          ) : (
            <span className={`truncate font-mono text-2xs font-medium ${isFailed ? "text-danger" : "text-ink"}`}>
              {title}
            </span>
          )}
          {durationLabel && (
            <span className="ml-auto shrink-0 font-mono text-2xs tabular-nums text-ink-faint">
              {durationLabel}
            </span>
          )}
          {!durationLabel && status && !command && (
            <span className="ml-auto shrink-0 font-mono text-2xs text-ink-faint">{status}</span>
          )}
        </button>
        {isFailed && (output || command) && (
          <button
            type="button"
            data-testid="tool-copy-error-btn"
            onClick={handleCopyError}
            className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-danger/35 bg-surface px-2 text-2xs font-medium text-danger transition-colors hover:bg-danger-soft"
          >
            {copiedErr ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
            <span>{copiedErr ? "已复制" : "复制报错"}</span>
          </button>
        )}
      </div>
      {expanded && (
        <div className="mt-1 space-y-1.5 pb-1">
          {command && !isFailed && (
            <pre className="overflow-x-auto rounded-md bg-tile px-2.5 py-1.5 font-mono text-2xs text-ink">
              $ {command}
            </pre>
          )}
          {inlineDiff && <InlineToolDiff diff={inlineDiff} />}
          {threadId && <LiveToolOutput threadId={threadId} toolId={timelineToolId(item.payload)} />}
          {output && (
            <pre
              className={`max-h-48 overflow-auto overscroll-contain rounded-md px-2.5 py-1.5 font-mono text-2xs whitespace-pre-wrap ${
                isFailed ? "bg-danger-soft/50 text-danger" : "bg-tile text-ink-muted"
              }`}
            >
              {output}
            </pre>
          )}
          {!command && !inlineDiff && !output && (
            <pre className="max-h-40 overflow-auto overscroll-contain rounded-md bg-tile px-2.5 py-1.5 font-mono text-2xs text-ink-muted">
              {JSON.stringify(item.payload, null, 2)}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

// Structured (JSON) result a completed turn reported, rendered read-only.
function StructuredOutputCard({ value }: { value: unknown }) {
  let rendered: string;
  try {
    rendered = JSON.stringify(value, null, 2) ?? "null";
  } catch {
    rendered = String(value);
  }
  return (
    <div
      data-testid="timeline-structured-output"
      className="rounded-lg border border-line bg-paper px-3 py-2"
    >
      <div className="mb-1 text-2xs font-medium text-ink-muted">结构化输出</div>
      <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all font-mono text-2xs text-ink">
        {rendered}
      </pre>
    </div>
  );
}

function ThinkingRow({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="border-l-2 border-line pl-3">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex items-center gap-1 py-0.5 text-2xs text-ink-faint hover:text-ink transition-colors"
      >
        {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
        <span>思考过程（{text.length} 字）</span>
      </button>
      {open && (
        <div className="mt-1 whitespace-pre-wrap pb-1 text-xs leading-relaxed text-ink-muted">
          {text}
        </div>
      )}
    </div>
  );
}

function processGroupSummary(thinkingCount: number, toolCount: number): string {
  if (thinkingCount > 0 && toolCount > 0) {
    return `思考与执行过程（${thinkingCount} 段思考 · ${toolCount} 次工具调用）`;
  }
  if (thinkingCount > 0) {
    return `思考过程（${thinkingCount} 段思考）`;
  }
  return `执行过程（${toolCount} 次工具调用）`;
}

// One default-collapsed disclosure row covering a run of thinking + tool timeline steps.
function TimelineProcessGroup({ items, threadId }: { items: TimelineItem[]; threadId: string | null }) {
  const [open, setOpen] = useState(false);
  const thinkingCount = items.filter((i) => i.kind === "thinking").length;
  const toolCount = items.length - thinkingCount;
  return (
    <div data-testid="thinking-process-group" className="rounded-lg border border-line bg-paper/60">
      <button
        type="button"
        data-testid="thinking-process-group-toggle"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-xs text-ink-muted hover:text-ink transition-colors"
      >
        {open ? (
          <ChevronDown className="h-3 w-3 shrink-0 text-ink-faint" />
        ) : (
          <ChevronRight className="h-3 w-3 shrink-0 text-ink-faint" />
        )}
        <Brain className="h-3 w-3 shrink-0 text-ink-faint" />
        <span className="truncate font-medium">
          {processGroupSummary(thinkingCount, toolCount)}
        </span>
      </button>
      {open && (
        <div className="space-y-1.5 border-t border-line px-3 py-2">
          {renderWithReadonlyGroups(
            items,
            (item) => item.kind === "tool" && isQuietReadonlyTool(item.payload),
            (item) => item.key,
            (item) =>
              item.kind === "thinking" ? (
                <ThinkingRow key={item.key} text={item.text ?? ""} />
              ) : (
                <ToolRow key={item.key} item={item} threadId={threadId} />
              ),
          )}
        </div>
      )}
    </div>
  );
}

// Quiet, default-collapsed summary covering a run of consecutive read-only exploration steps.
function ReadonlyToolGroup({
  count,
  autoExpand = false,
  children,
}: {
  count: number;
  autoExpand?: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const expanded = open || autoExpand;
  return (
    <div
      data-testid="readonly-tool-group"
      data-open={expanded ? "true" : "false"}
      className="cfx-acc-group border-l-2 border-line pl-3"
    >
      <button
        type="button"
        data-testid="readonly-tool-group-toggle"
        aria-expanded={expanded}
        onClick={() => setOpen((v) => !v)}
        className="cfx-acc-head flex items-center gap-1 py-0.5 text-2xs text-ink-faint transition-colors hover:text-ink"
      >
        <ChevronDown className="cfx-acc-chevron h-3 w-3 shrink-0" aria-hidden="true" />
        <FileSearch className="h-3 w-3 shrink-0" aria-hidden="true" />
        <span className="font-medium">已查阅 {count} 步</span>
      </button>
      <div className="cfx-acc-body" aria-hidden={!expanded}>
        <div className="cfx-acc-inner">
          <div className="space-y-1.5 py-1">{children}</div>
        </div>
      </div>
    </div>
  );
}

// Chunks consecutive quiet read-only entries into nested expandable summaries.
function renderWithReadonlyGroups<T>(
  entries: T[],
  isQuiet: (entry: T) => boolean,
  keyOf: (entry: T) => string,
  render: (entry: T) => React.ReactNode,
  autoExpand = false,
): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  let streak: T[] = [];
  const flushStreak = () => {
    if (streak.length === 0) return;
    if (streak.length >= 2) {
      out.push(
        <ReadonlyToolGroup key={`ro-${keyOf(streak[0])}`} count={streak.length} autoExpand={autoExpand}>
          {streak.map(render)}
        </ReadonlyToolGroup>,
      );
    } else {
      for (const entry of streak) out.push(render(entry));
    }
    streak = [];
  };
  for (const entry of entries) {
    if (isQuiet(entry)) {
      streak.push(entry);
    } else {
      flushStreak();
      out.push(render(entry));
    }
  }
  flushStreak();
  return out;
}

const LOCK_SOURCE_LABELS: Record<string, string> = {
  local_scanner: "本机探测",
  managed_executor: "受管执行",
  hook: "Hook 上报",
  remote_federation: "远程节点",
};

function TranscriptToolRow({ item }: { item: TranscriptItem }) {
  const [expanded, setExpanded] = useState(false);
  const isResult = item.kind === "tool_result";
  return (
    <div className="border-l-2 border-line pl-3">
      <button
        type="button"
        data-testid="transcript-tool-row"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center gap-1.5 rounded-md py-1 text-left text-xs text-ink-muted hover:text-ink transition-colors"
      >
        {expanded ? (
          <ChevronDown className="h-3 w-3 shrink-0 text-ink-faint" />
        ) : (
          <ChevronRight className="h-3 w-3 shrink-0 text-ink-faint" />
        )}
        <Wrench className="h-3 w-3 shrink-0 text-ink-faint" />
        <span className="truncate font-mono text-2xs font-medium text-ink">
          {isResult ? `${item.tool_name ?? "工具"} · 结果` : (item.tool_name ?? "工具调用")}
        </span>
      </button>
      {expanded && (
        <div className="mt-1 space-y-1.5 pb-1">
          {item.tool_input && (
            <pre className="max-h-40 overflow-auto rounded-md bg-tile px-2.5 py-1.5 font-mono text-2xs text-ink whitespace-pre-wrap">
              {item.tool_input}
            </pre>
          )}
          {item.text && (
            <pre className="max-h-48 overflow-auto rounded-md bg-tile px-2.5 py-1.5 font-mono text-2xs text-ink-muted whitespace-pre-wrap">
              {item.text}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

const TRANSCRIPT_USER_INPUT_TOOLS = new Set([
  "askuserquestion",
  "ask_user_question",
  "ask_user",
  "ask_question",
  "request_user_input",
  "requestuserinput",
]);

function isTranscriptUserInputTool(name?: string | null): boolean {
  if (!name) return false;
  const trimmed = name.trim();
  if (!trimmed) return false;
  const base = trimmed.includes(":") ? trimmed.slice(trimmed.lastIndexOf(":") + 1) : trimmed;
  return TRANSCRIPT_USER_INPUT_TOOLS.has(base.toLowerCase());
}

interface ParsedTranscriptQuestion {
  header?: string;
  question: string;
  multiSelect?: boolean;
  options: Array<{ label: string; description?: string }>;
}

function parseTranscriptQuestions(rawInput?: string | null): ParsedTranscriptQuestion[] {
  if (!rawInput) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawInput);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const rec = parsed as Record<string, unknown>;
  const rawList = Array.isArray(rec.questions) ? rec.questions : rec.question ? [rec] : [];
  const out: ParsedTranscriptQuestion[] = [];
  for (const entry of rawList) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const q = entry as Record<string, unknown>;
    const text =
      typeof q.question === "string"
        ? q.question
        : typeof q.prompt === "string"
          ? q.prompt
          : "";
    if (!text.trim()) continue;
    const opts = Array.isArray(q.options)
      ? q.options
          .map((o) => {
            if (typeof o === "string") return { label: o };
            if (!o || typeof o !== "object") return null;
            const oRec = o as Record<string, unknown>;
            const label =
              typeof oRec.label === "string"
                ? oRec.label
                : typeof oRec.value === "string"
                  ? oRec.value
                  : "";
            if (!label) return null;
            return {
              label,
              description: typeof oRec.description === "string" ? oRec.description : undefined,
            };
          })
          .filter((v): v is { label: string; description?: string } => v !== null)
      : [];
    out.push({
      header: typeof q.header === "string" ? q.header : undefined,
      question: text,
      multiSelect: q.multiSelect === true || q.is_multi_select === true,
      options: opts,
    });
  }
  return out;
}

// Structured read-only card for interactive choice prompts inside external transcripts.
function TranscriptChoiceCard({
  use,
  result,
}: {
  use: TranscriptItem;
  result: TranscriptItem | null;
}) {
  const questions = parseTranscriptQuestions(use.tool_input);
  const answered = Boolean(result);
  return (
    <div
      data-testid="transcript-choice-card"
      className={`rounded-lg border px-3.5 py-3 ${
        answered
          ? "border-line bg-paper"
          : "border-warning/45 bg-warning-soft/25"
      }`}
    >
      <div className="flex items-center justify-between gap-2 text-2xs">
        <span className="font-medium text-ink">
          {answered ? "交互式选择（已回答）" : "等待你在原端做出选择"}
        </span>
        <span
          className={`rounded px-1.5 py-0.5 font-mono ${
            answered ? "bg-success-soft text-success" : "bg-warning-soft text-warning"
          }`}
        >
          {answered ? "已选择" : "等待选择"}
        </span>
      </div>
      {questions.length > 0 ? (
        <div className="mt-2 space-y-2.5">
          {questions.map((q, qi) => (
            <div key={qi} className="space-y-1.5">
              <div className="text-xs font-medium text-ink">
                {q.header ? `${q.header} · ` : ""}
                {q.question}
                {q.multiSelect && (
                  <span className="ml-1.5 rounded bg-elev px-1 py-0.2 text-2xs text-ink-faint">
                    可多选
                  </span>
                )}
              </div>
              {q.options.length > 0 && (
                <div className="grid gap-1 sm:grid-cols-2">
                  {q.options.map((opt, oi) => (
                    <div
                      key={oi}
                      className="rounded-md border border-line bg-surface px-2.5 py-1.5 text-2xs"
                    >
                      <div className="font-medium text-ink">
                        <span className="mr-1.5 font-mono text-ink-faint">{oi + 1}.</span>
                        {opt.label}
                      </div>
                      {opt.description && (
                        <div className="mt-0.5 text-ink-faint">{opt.description}</div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      ) : use.tool_input ? (
        <pre className="mt-2 max-h-36 overflow-auto rounded-md bg-tile px-2.5 py-1.5 font-mono text-2xs text-ink whitespace-pre-wrap">
          {use.tool_input}
        </pre>
      ) : null}
      {result?.text && (
        <div className="mt-2 border-t border-line pt-2 text-2xs text-ink-muted">
          <span className="font-medium text-ink">已提交回答：</span>
          <span className="whitespace-pre-wrap">{result.text}</span>
        </div>
      )}
    </div>
  );
}

// A tool_use and its trailing tool_result collapse into one paired card.
function TranscriptToolPairCard({
  use,
  result,
  onCopy,
}: {
  use: TranscriptItem;
  result: TranscriptItem | null;
  onCopy: (text: string) => void;
}) {
  const errored = result?.is_error === true;
  const [expanded, setExpanded] = useState(false);
  const [copiedErr, setCopiedErr] = useState(false);
  return (
    <div
      className={
        errored
          ? "rounded-lg border border-danger/45 bg-danger-soft/20 px-3 py-1.5"
          : "border-l-2 border-line pl-3"
      }
      data-testid="transcript-tool-pair-card"
    >
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md py-1 text-left text-xs text-ink-muted hover:text-ink transition-colors"
        >
          {expanded ? (
            <ChevronDown className="h-3 w-3 shrink-0 text-ink-faint" />
          ) : (
            <ChevronRight className="h-3 w-3 shrink-0 text-ink-faint" />
          )}
          {errored ? (
            <XCircle className="h-3.5 w-3.5 shrink-0 text-danger" />
          ) : (
            <Wrench className="h-3 w-3 shrink-0 text-ink-faint" />
          )}
          <span className={`truncate font-mono text-2xs font-medium ${errored ? "text-danger" : "text-ink"}`}>
            {use.tool_name ?? "工具调用"}
          </span>
          <span
            className={`shrink-0 rounded px-1 font-mono text-2xs ${
              errored
                ? "bg-danger-soft text-danger"
                : result
                  ? "bg-success-soft text-success"
                  : "bg-tile text-ink-faint"
            }`}
          >
            {errored ? "出错" : result ? "已返回" : "执行中"}
          </span>
        </button>
        {errored && result?.text && (
          <button
            type="button"
            data-testid="transcript-copy-error-btn"
            onClick={() => {
              onCopy(result.text);
              setCopiedErr(true);
              window.setTimeout(() => setCopiedErr(false), 1500);
            }}
            className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-danger/35 bg-surface px-2 text-2xs font-medium text-danger transition-colors hover:bg-danger-soft"
          >
            {copiedErr ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
            <span>{copiedErr ? "已复制" : "复制报错"}</span>
          </button>
        )}
      </div>
      {expanded && (
        <div className="mt-1 space-y-1.5 pb-1">
          {use.tool_input && (
            <div className="group/copy relative">
              <div className="mb-0.5 font-mono text-2xs text-ink-faint">输入</div>
              <pre className="max-h-40 overflow-auto rounded-md bg-tile px-2.5 py-1.5 font-mono text-2xs text-ink whitespace-pre-wrap">
                {use.tool_input}
              </pre>
              <button
                type="button"
                title="复制输入"
                onClick={() => onCopy(use.tool_input ?? "")}
                className="absolute right-1 top-5 rounded bg-elev p-0.5 text-ink-faint opacity-0 transition-opacity hover:text-ink group-hover/copy:opacity-100"
              >
                <Copy className="h-3 w-3" />
              </button>
            </div>
          )}
          {result?.text && (
            <div className="group/copy relative">
              <div
                className={`mb-0.5 font-mono text-2xs ${errored ? "text-danger" : "text-ink-faint"}`}
              >
                输出
              </div>
              <pre
                className={`max-h-48 overflow-auto rounded-md px-2.5 py-1.5 font-mono text-2xs whitespace-pre-wrap ${
                  errored ? "bg-danger-soft/60 text-danger" : "bg-tile text-ink-muted"
                }`}
              >
                {result.text}
              </pre>
              <button
                type="button"
                title="复制输出"
                onClick={() => onCopy(result.text)}
                className="absolute right-1 top-5 rounded bg-elev p-0.5 text-ink-faint opacity-0 transition-opacity hover:text-ink group-hover/copy:opacity-100"
              >
                <Copy className="h-3 w-3" />
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

type TranscriptBlock =
  | { type: "item"; item: TranscriptItem }
  | { type: "tool_pair"; use: TranscriptItem; result: TranscriptItem | null };

// Merge each tool_use with the tool_result that directly follows it.
function groupTranscriptBlocks(items: TranscriptItem[]): TranscriptBlock[] {
  const blocks: TranscriptBlock[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.kind === "tool_use") {
      const next = items[i + 1];
      blocks.push({
        type: "tool_pair",
        use: item,
        result: next && next.kind === "tool_result" ? next : null,
      });
      if (next && next.kind === "tool_result") i += 1;
      continue;
    }
    if (item.kind === "tool_result") {
      blocks.push({ type: "item", item });
      continue;
    }
    blocks.push({ type: "item", item });
  }
  return blocks;
}

type TranscriptSegment =
  | { type: "block"; block: TranscriptBlock }
  | { type: "process"; blocks: TranscriptBlock[] }
  | { type: "readonly"; blocks: TranscriptBlock[] };

// True for intermediate reasoning/tool steps eligible for process grouping.
function isTranscriptProcessStep(block: TranscriptBlock): boolean {
  if (block.type === "item") {
    return (
      block.item.kind === "thinking" ||
      block.item.kind === "tool_use" ||
      block.item.kind === "tool_result"
    );
  }
  return !isTranscriptUserInputTool(block.use.tool_name);
}

// Paired read-only exploration tool step whose result did not error.
function isReadonlyToolPairBlock(block: TranscriptBlock): boolean {
  return (
    block.type === "tool_pair" &&
    block.result?.is_error !== true &&
    !isTranscriptUserInputTool(block.use.tool_name) &&
    isReadonlyExplorationName(block.use.tool_name)
  );
}

// Collapse runs of thinking + non-choice tool steps between conversational
function buildTranscriptSegments(blocks: TranscriptBlock[]): TranscriptSegment[] {
  const segments: TranscriptSegment[] = [];
  let run: TranscriptBlock[] = [];
  const flushRun = () => {
    if (run.length === 0) return;
    const thinkingCount = run.filter(
      (b) => b.type === "item" && b.item.kind === "thinking",
    ).length;
    const toolCount = run.length - thinkingCount;
    if (thinkingCount >= 1 || toolCount >= 3) {
      segments.push({ type: "process", blocks: run });
    } else {
      let streak: TranscriptBlock[] = [];
      const flushStreak = () => {
        if (streak.length === 0) return;
        if (streak.length >= 2) {
          segments.push({ type: "readonly", blocks: streak });
        } else {
          for (const block of streak) segments.push({ type: "block", block });
        }
        streak = [];
      };
      for (const block of run) {
        if (isReadonlyToolPairBlock(block)) {
          streak.push(block);
        } else {
          flushStreak();
          segments.push({ type: "block", block });
        }
      }
      flushStreak();
    }
    run = [];
  };
  for (const block of blocks) {
    if (isTranscriptProcessStep(block)) {
      run.push(block);
    } else {
      flushRun();
      segments.push({ type: "block", block });
    }
  }
  flushRun();
  return segments;
}

const INITIAL_VISIBLE_SEGMENTS = 24;

const SEGMENT_CONTAINMENT_STYLE = {
  contentVisibility: "auto",
  containIntrinsicSize: "auto 120px",
} as const;

// True when any text surface of a block matches the lowercased needle.
function transcriptBlockMatches(block: TranscriptBlock, needle: string): boolean {
  if (block.type === "tool_pair") {
    return [
      block.use.text,
      block.use.tool_name ?? "",
      block.use.tool_input ?? "",
      block.result?.text ?? "",
    ].some((hay) => hay.toLowerCase().includes(needle));
  }
  return (
    block.item.text.toLowerCase().includes(needle) ||
    (block.item.tool_name ?? "").toLowerCase().includes(needle) ||
    (block.item.tool_input ?? "").toLowerCase().includes(needle)
  );
}

// A process or read-only group matches when any of its inner blocks does.
function segmentMatchesNeedle(segment: TranscriptSegment, needle: string): boolean {
  if (segment.type === "process" || segment.type === "readonly") {
    return segment.blocks.some((b) => transcriptBlockMatches(b, needle));
  }
  return transcriptBlockMatches(segment.block, needle);
}

function transcriptSegmentKey(segment: TranscriptSegment): string {
  if (segment.type === "process" || segment.type === "readonly") {
    const first = segment.blocks[0];
    return `${segment.type}-${first.type === "item" ? first.item.id : first.use.id}`;
  }
  const block = segment.block;
  return block.type === "tool_pair" ? block.use.id : block.item.id;
}

// Collapsed disclosure covering a run of transcript thinking + tool steps.
function ThinkingProcessGroup({
  blocks,
  autoExpand,
  onCopyItem,
}: {
  blocks: TranscriptBlock[];
  autoExpand: boolean;
  onCopyItem: (text: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const expanded = open || autoExpand;
  const thinkingCount = blocks.filter(
    (b) => b.type === "item" && b.item.kind === "thinking",
  ).length;
  const toolCount = blocks.length - thinkingCount;
  return (
    <div data-testid="thinking-process-group" className="rounded-xl border border-line/60 bg-paper/70">
      <button
        type="button"
        data-testid="thinking-process-group-toggle"
        aria-expanded={expanded}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-ink-muted hover:text-ink transition-colors"
      >
        {expanded ? (
          <ChevronDown className="h-3 w-3 shrink-0 text-ink-faint" />
        ) : (
          <ChevronRight className="h-3 w-3 shrink-0 text-ink-faint" />
        )}
        <Brain className="h-3 w-3 shrink-0 text-ink-faint" />
        <span className="truncate font-medium">
          {processGroupSummary(thinkingCount, toolCount)}
        </span>
      </button>
      {expanded && (
        <div className="space-y-1.5 border-t border-line px-3 py-2">
          {renderWithReadonlyGroups(
            blocks,
            (block) => isReadonlyToolPairBlock(block),
            (block) => (block.type === "tool_pair" ? block.use.id : block.item.id),
            (block) => {
              if (block.type === "tool_pair") {
                return (
                  <TranscriptToolPairCard
                    key={block.use.id}
                    use={block.use}
                    result={block.result}
                    onCopy={onCopyItem}
                  />
                );
              }
              if (block.item.kind === "thinking") {
                return <ThinkingRow key={block.item.id} text={block.item.text} />;
              }
              return <TranscriptToolRow key={block.item.id} item={block.item} />;
            },
            autoExpand,
          )}
        </div>
      )}
    </div>
  );
}

function CopyableTextRow({
  text,
  children,
  onCopy,
  onQuote,
}: {
  text: string;
  children: React.ReactNode;
  onCopy: (text: string) => void;
  onQuote?: (text: string) => void;
}) {
  return (
    <div className="group/copy relative">
      {children}
      <div className="absolute right-0 top-0 flex items-center gap-0.5 rounded-md bg-elev/95 p-0.5 opacity-0 transition-opacity group-hover/copy:opacity-100 focus-within:opacity-100">
        {onQuote && (
          <button
            type="button"
            data-testid="msg-quote-btn"
            title="引用到输入框"
            onClick={() => onQuote(text)}
            className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-2xs text-ink-muted hover:bg-tile-hover hover:text-ink"
          >
            <Quote className="h-3 w-3" />
            <span>引用</span>
          </button>
        )}
        <button
          type="button"
          data-testid="transcript-item-copy-btn"
          title="复制本条"
          onClick={() => onCopy(text)}
          className="inline-flex h-6 w-6 items-center justify-center rounded text-ink-faint hover:bg-tile-hover hover:text-ink"
        >
          <Copy className="h-3 w-3" />
        </button>
      </div>
    </div>
  );
}

// Read-only stream of an externally observed session's on-disk transcript.
const TranscriptView = memo(function TranscriptView({
  items,
  runtime,
  filterText,
  onCopyItem,
  onQuoteItem,
  scrollContainerRef,
}: {
  items: TranscriptItem[];
  runtime: RuntimeId;
  filterText: string;
  onCopyItem: (text: string) => void;
  onQuoteItem?: (text: string) => void;
  scrollContainerRef?: React.RefObject<HTMLDivElement | null>;
}) {
  const needle = filterText.trim().toLowerCase();
  const groupedSegments = useMemo(
    () => buildTranscriptSegments(groupTranscriptBlocks(items)),
    [items],
  );
  const visibleSegments = useMemo(
    () => (needle ? groupedSegments.filter((s) => segmentMatchesNeedle(s, needle)) : groupedSegments),
    [groupedSegments, needle],
  );

  const totalSegments = visibleSegments.length;
  const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE_SEGMENTS);
  const scrollAnchorRef = useRef<{ height: number; top: number } | null>(null);
  const firstItemId = items[0]?.id ?? "";
  useEffect(() => {
    scrollAnchorRef.current = null;
    setVisibleCount(INITIAL_VISIBLE_SEGMENTS);
  }, [firstItemId, needle]);
  useEffect(() => {
    if (needle || visibleCount >= totalSegments) return;
    const step = () => {
      const container = scrollContainerRef?.current;
      if (container) {
        scrollAnchorRef.current = {
          height: container.scrollHeight,
          top: container.scrollTop,
        };
      }
      startTransition(() => {
        setVisibleCount((prev) => Math.min(totalSegments, prev + 16));
      });
    };
    const w = window as unknown as {
      requestIdleCallback?: (cb: () => void, opts?: { timeout?: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (typeof w.requestIdleCallback === "function") {
      const id = w.requestIdleCallback(step, { timeout: 220 });
      return () => w.cancelIdleCallback?.(id);
    }
    const timer = window.setTimeout(step, 32);
    return () => window.clearTimeout(timer);
  }, [needle, visibleCount, totalSegments, scrollContainerRef]);
  useLayoutEffect(() => {
    const snap = scrollAnchorRef.current;
    const container = scrollContainerRef?.current;
    if (!snap || !container) return;
    scrollAnchorRef.current = null;
    const delta = container.scrollHeight - snap.height;
    if (delta > 0) {
      container.scrollTop = snap.top + delta;
    }
  }, [visibleCount, scrollContainerRef]);
  const renderedSegments =
    !needle && visibleCount < totalSegments
      ? visibleSegments.slice(-visibleCount)
      : visibleSegments;

  if (items.length === 0) {
    return (
      <div data-testid="transcript-empty" className="py-12 text-center text-xs text-ink-faint">
        还没有对话记录
      </div>
    );
  }
  if (visibleSegments.length === 0) {
    return (
      <div data-testid="transcript-filter-empty" className="py-10 text-center text-xs text-ink-faint">
        没有匹配「{filterText.trim()}」的记录。
      </div>
    );
  }
  const renderSegment = (segment: TranscriptSegment) => {
    if (segment.type === "process") {
      return (
        <ThinkingProcessGroup
          blocks={segment.blocks}
          autoExpand={Boolean(needle)}
          onCopyItem={onCopyItem}
        />
      );
    }
    if (segment.type === "readonly") {
      return (
        <ReadonlyToolGroup count={segment.blocks.length} autoExpand={Boolean(needle)}>
          {segment.blocks.map((block) =>
            block.type === "tool_pair" ? (
              <TranscriptToolPairCard
                key={block.use.id}
                use={block.use}
                result={block.result}
                onCopy={onCopyItem}
              />
            ) : null,
          )}
        </ReadonlyToolGroup>
      );
    }
    const block = segment.block;
    if (block.type === "tool_pair") {
      if (isTranscriptUserInputTool(block.use.tool_name)) {
        return (
          <TranscriptChoiceCard
            use={block.use}
            result={block.result}
          />
        );
      }
      return (
        <TranscriptToolPairCard
          key={block.use.id}
          use={block.use}
          result={block.result}
          onCopy={onCopyItem}
        />
      );
    }
    const item = block.item;
    if (item.kind === "thinking") {
      return <ThinkingRow text={item.text} />;
    }
    if (item.kind === "tool_use" || item.kind === "tool_result") {
      return <TranscriptToolRow item={item} />;
    }
    if (item.kind === "summary") {
      return <div className="font-mono text-2xs text-ink-faint">{item.text}</div>;
    }
    if (item.role === "user") {
      return (
        <CopyableTextRow text={item.text} onCopy={onCopyItem}>
          <div className="flex justify-end">
            <div className="cfx-skin-msg-user max-w-[82%] rounded-[20px] bg-elev px-4 py-2.5 text-[14px] leading-relaxed text-ink">
              <MarkdownText>{item.text}</MarkdownText>
            </div>
          </div>
        </CopyableTextRow>
      );
    }
    return (
      <CopyableTextRow text={item.text} onCopy={onCopyItem} onQuote={onQuoteItem}>
        <div className="cfx-skin-msg-assistant space-y-1.5">
          <div className="flex items-center gap-1.5 text-2xs text-ink-faint">
            <RuntimeGlyph runtime={runtime} size={13} />
            <span className="font-medium text-ink-muted">{runtimeBaseLabel(runtime)}</span>
          </div>
          <div className="text-[14.5px] leading-[1.7] text-ink">
            <MarkdownText>{item.text}</MarkdownText>
          </div>
        </div>
      </CopyableTextRow>
    );
  };
  return (
    <div data-testid="thread-transcript-view" className="space-y-4">
      {renderedSegments.map((segment) => (
        <div key={transcriptSegmentKey(segment)} style={SEGMENT_CONTAINMENT_STYLE}>
          {renderSegment(segment)}
        </div>
      ))}
    </div>
  );
});

function PeerCallCard({
  call,
  selfThreadId,
  allThreads,
  onSelectThread,
  onOpenGraph,
  onChanged,
}: {
  call: Message;
  selfThreadId: string;
  allThreads: AgentThread[];
  onSelectThread: (threadId: string) => void;
  onOpenGraph?: () => void;
  onChanged: () => void;
}) {
  const [expanded, setExpanded] = useState(
    call.status === "awaiting_approval" || call.status === "pending" || Boolean(call.reply),
  );
  const [busy, setBusy] = useState(false);
  const isOutgoing = call.from_session === selfThreadId;
  const partnerId = isOutgoing ? call.to_session : call.from_session;
  const partnerThread = allThreads.find((t) => t.id === partnerId);
  const partnerName = isOutgoing
    ? call.to_name || partnerThread?.name || partnerId.slice(0, 8)
    : call.from_name || partnerThread?.name || partnerId.slice(0, 8);
  const partnerRuntime: RuntimeId = partnerThread?.runtime ?? "claude";
  const statusBadge =
    call.status === "replied"
      ? { text: "已回复", cls: "text-success" }
      : call.status === "awaiting_approval"
        ? { text: "待放行", cls: "text-warning" }
        : call.status === "cancelled"
          ? { text: "已挂断", cls: "text-danger" }
          : { text: "通话中", cls: "text-info" };

  return (
    <div
      data-testid={`peer-call-card-${call.id}`}
      className="group overflow-hidden rounded-lg border border-line bg-elev"
    >
      <div className="flex items-center justify-between gap-2 px-3 py-2">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left text-xs"
        >
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-ink-faint" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-ink-faint" />
          )}
          <RuntimeGlyph runtime={partnerRuntime} size={13} className="shrink-0 text-ink-muted" />
          <span className="truncate text-ink-muted">
            {isOutgoing ? "呼叫同伴" : "收到来电"}{" "}
            <strong className="font-semibold text-ink">{partnerName}</strong>
          </span>
        </button>

        <div className="flex shrink-0 items-center gap-2">
          <span className={`font-mono text-2xs ${statusBadge.cls}`}>{statusBadge.text}</span>
          {partnerThread && (
            <button
              type="button"
              data-testid={`peer-call-jump-${call.id}`}
              aria-label={`跳转到 ${partnerName}`}
              title={`跳转到 ${partnerName}`}
              onClick={() => onSelectThread(partnerId)}
              className="inline-flex h-6 w-6 items-center justify-center rounded text-ink-muted opacity-70 transition-opacity hover:bg-tile-hover hover:text-ink group-hover:opacity-100 focus:opacity-100"
            >
              <ArrowUpRight className="h-3 w-3" />
            </button>
          )}
          {onOpenGraph && (
            <button
              type="button"
              onClick={onOpenGraph}
              className="inline-flex h-6 items-center rounded px-1.5 text-2xs text-ink-muted opacity-70 transition-opacity hover:bg-tile-hover hover:text-ink group-hover:opacity-100 focus:opacity-100"
            >
              图谱
            </button>
          )}
        </div>
      </div>

      {expanded && (
        <div className="space-y-2 border-t border-line bg-surface px-3 py-3 text-xs leading-relaxed">
          <div className="whitespace-pre-wrap text-ink">{call.question}</div>
          {call.context && (
            <pre className="max-h-32 overflow-auto rounded-md bg-rail p-2 font-mono text-2xs text-ink-muted">
              {call.context}
            </pre>
          )}
          {call.reply && (
            <div className="rounded-md border-l-2 border-success bg-elev px-2.5 py-1.5 text-ink">
              {call.reply}
            </div>
          )}
          {call.status === "awaiting_approval" && (
            <div className="flex items-center justify-end gap-1.5 pt-1">
              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await api.hangupMeshCall(call.id);
                    onChanged();
                  } finally {
                    setBusy(false);
                  }
                }}
                className="inline-flex h-6 items-center gap-1 rounded px-2 text-2xs text-ink-muted hover:bg-tile-hover hover:text-ink"
              >
                <PhoneOff className="h-3 w-3" />
                <span>挂断</span>
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await api.approveMeshCall(call.id);
                    onChanged();
                  } finally {
                    setBusy(false);
                  }
                }}
                className="inline-flex h-6 items-center gap-1 rounded bg-accent px-2.5 text-2xs font-semibold text-on-accent hover:bg-accent-deep"
              >
                <Check className="h-3 w-3" />
                <span>放行来电</span>
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// The reply still being streamed, rendered after the persisted timeline. It
function LiveStreamTail({
  threadId,
  threadName,
  runtime,
  lastPersistedSeq,
  autoScroll,
  scrollEndRef,
}: {
  threadId: string;
  threadName: string;
  runtime: RuntimeId;
  lastPersistedSeq: number;
  autoScroll: boolean;
  scrollEndRef: RefObject<HTMLDivElement | null>;
}) {
  const overlay = useLiveOverlay(threadId);
  const streams = activeStreams(overlay, lastPersistedSeq);
  const newestLength = streams.length > 0 ? streams[streams.length - 1].text.length : 0;

  useEffect(() => {
    if (!autoScroll || newestLength === 0) return;
    const el = scrollEndRef.current;
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ behavior: "auto", block: "end" });
    }
  }, [newestLength, streams.length, autoScroll, scrollEndRef]);

  if (streams.length === 0) return null;
  return (
    <>
      {streams.map((stream) =>
        stream.kind === "thinking" ? (
          <ThinkingRow key={`live-${stream.seq}`} text={stream.text} />
        ) : (
          <div
            key={`live-${stream.seq}`}
            data-testid="live-stream-text"
            className="space-y-1.5"
          >
            <div className="flex items-center gap-1.5 text-2xs text-ink-faint">
              <RuntimeGlyph runtime={runtime} size={13} />
              <span className="font-medium text-ink-muted">{threadName}</span>
            </div>
            <div className="text-[14.5px] leading-[1.7] text-ink">
              <MarkdownText>{stream.text}</MarkdownText>
            </div>
          </div>
        ),
      )}
    </>
  );
}

// File-level rewind to a checkpointed user message through the runtime's own
function RewindFilesControl({
  threadId,
  checkpointId,
  userMessageId,
  disabled,
  onDone,
}: {
  threadId: string;
  checkpointId: number;
  userMessageId: string;
  disabled: boolean;
  onDone: (notice: string) => void;
}) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<"preview" | "ready" | "applying" | "failed">("preview");
  const [preview, setPreview] = useState<ThreadRewindFilesResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const close = useCallback(() => setOpen(false), []);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setPhase("preview");
    setPreview(null);
    setError(null);
    void api
      .rewindThreadFiles(threadId, { user_message_id: userMessageId, dry_run: true })
      .then(
        (res) => {
          if (cancelled) return;
          setPreview(res);
          setPhase(res.supported && res.can_rewind ? "ready" : "failed");
        },
        (err) => {
          if (cancelled) return;
          setError(err instanceof Error ? err.message : String(err));
          setPhase("failed");
        },
      );
    return () => {
      cancelled = true;
    };
  }, [open, threadId, userMessageId]);

  const confirm = async () => {
    setPhase("applying");
    setError(null);
    try {
      const res = await api.rewindThreadFiles(threadId, {
        user_message_id: userMessageId,
        dry_run: false,
      });
      if (res.can_rewind) {
        onDone(
          `已将文件回滚到快照 #${checkpointId} 之前${
            res.files_changed && res.files_changed.length > 0 ? `（${res.files_changed.length} 个文件）` : ""
          }`,
        );
        setOpen(false);
      } else {
        setError(res.error ?? "运行时拒绝了此次回滚");
        setPhase("failed");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPhase("failed");
    }
  };

  const files = preview?.files_changed ?? [];
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-testid={`checkpoint-rewind-files-${checkpointId}`}
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        title="把这次消息之后改动的文件恢复到发送前的版本（对话不变）"
        onClick={() => setOpen((v) => !v)}
        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-ink-muted transition-colors hover:bg-tile-hover hover:text-warning disabled:opacity-45"
      >
        <Undo2 className="h-3 w-3" />
        回滚文件
      </button>

      <AnchoredPopover
        open={open}
        onClose={close}
        anchorRef={triggerRef}
        ariaLabel="回滚文件"
        testId={`checkpoint-rewind-popover-${checkpointId}`}
        placement="bottom"
        width={320}
      >
        <div className="text-[13.5px] font-semibold text-ink">回滚文件到快照 #{checkpointId} 之前</div>
        <p className="mt-1 text-2xs leading-relaxed text-ink-muted">
          恢复此次消息之后修改的文件，对话保留不变。
        </p>

        {phase === "preview" && (
          <div className="mt-2.5 flex items-center gap-1.5 text-2xs text-ink-muted">
            <Loader2 className="h-3 w-3 animate-spin" />
            正在预览改动…
          </div>
        )}

        {phase === "ready" && preview && (
          <>
            <div data-testid="rewind-preview-summary" className="mt-2.5 text-xs text-ink">
              将改动 <strong className="font-semibold">{files.length}</strong> 个文件
              {preview.insertions !== undefined && (
                <span className="ml-2 text-success">+{preview.insertions}</span>
              )}
              {preview.deletions !== undefined && (
                <span className="ml-1.5 text-danger">−{preview.deletions}</span>
              )}
            </div>
            {files.length > 0 && (
              <ul
                className="mt-2 max-h-28 space-y-0.5 overflow-y-auto overscroll-contain"
                data-testid="rewind-preview-files"
              >
                {files.slice(0, 8).map((file) => (
                  <li key={file} className="truncate font-mono text-2xs text-ink-muted" title={file}>
                    {file}
                  </li>
                ))}
                {files.length > 8 && (
                  <li className="text-2xs text-ink-faint">另有 {files.length - 8} 个文件</li>
                )}
              </ul>
            )}
            <div className="mt-3 flex justify-end gap-2">
              <button
                type="button"
                onClick={close}
                className="rounded-full px-3 py-1.5 text-xs text-ink-muted transition-colors hover:bg-tile-hover"
              >
                取消
              </button>
              <button
                type="button"
                data-testid={`rewind-confirm-${checkpointId}`}
                onClick={() => void confirm()}
                className="inline-flex items-center gap-1 rounded-full bg-danger px-3.5 py-1.5 text-xs font-medium text-on-accent transition-colors hover:opacity-90"
              >
                <Undo2 className="h-3.5 w-3.5" />
                确认回滚文件
              </button>
            </div>
          </>
        )}

        {phase === "applying" && (
          <div className="mt-2.5 flex items-center gap-1.5 text-2xs text-ink-muted">
            <Loader2 className="h-3 w-3 animate-spin" />
            正在回滚文件…
          </div>
        )}

        {phase === "failed" && (
          <div role="alert" className="mt-2.5 rounded-lg bg-danger-soft px-2.5 py-1.5 text-2xs text-danger">
            无法回滚文件：{error ?? preview?.error ?? "当前会话不支持文件级回滚"}
          </div>
        )}
      </AnchoredPopover>
    </>
  );
}

const pendingThreadNotices = new Map<string, string>();

const PRE_TURN_RUNTIME_LABELS: Record<RuntimeId, string> = {
  claude: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
  acp: "ACP",
};

function PreTurnSetupSwitcher({
  thread,
  runtimeChoices,
  busy,
  onApply,
}: {
  thread: AgentThread;
  runtimeChoices: RuntimeId[];
  busy: boolean;
  onApply: (patch: { runtime?: RuntimeId; workspace_mode?: ThreadWorkspaceMode }) => void;
}) {
  const currentMode: ThreadWorkspaceMode = thread.worktree_path ? "worktree" : "direct";
  return (
    <div
      data-testid="pre-turn-setup"
      className="mt-5 flex flex-wrap items-center justify-center gap-2.5"
    >
      <div className="inline-flex items-center gap-0.5 rounded-full border border-line bg-elev p-0.5">
        {runtimeChoices.map((runtime) => {
          const active = runtime === thread.runtime;
          return (
            <button
              key={runtime}
              type="button"
              data-testid={`pre-turn-runtime-${runtime}`}
              disabled={busy || active}
              aria-pressed={active}
              onClick={() => onApply({ runtime })}
              className={`h-6 rounded-full px-2.5 text-2xs font-medium transition-colors ${
                active
                  ? "bg-tile-active font-semibold text-ink"
                  : "text-ink-muted hover:bg-tile-hover hover:text-ink disabled:opacity-45"
              }`}
            >
              {PRE_TURN_RUNTIME_LABELS[runtime]}
            </button>
          );
        })}
      </div>
      <span className="h-4 w-px bg-line" />
      <div className="inline-flex items-center gap-0.5 rounded-full border border-line bg-elev p-0.5">
        {(["direct", "worktree"] as const).map((mode) => {
          const active = mode === currentMode;
          return (
            <button
              key={mode}
              type="button"
              data-testid={`pre-turn-mode-${mode}`}
              disabled={busy || active}
              aria-pressed={active}
              onClick={() => onApply({ workspace_mode: mode })}
              className={`h-6 rounded-full px-2.5 text-2xs font-medium transition-colors ${
                active
                  ? "bg-tile-active font-semibold text-ink"
                  : "text-ink-muted hover:bg-tile-hover hover:text-ink disabled:opacity-45"
              }`}
            >
              {mode === "direct" ? "本地目录" : "Worktree"}
            </button>
          );
        })}
      </div>
    </div>
  );
}

const PRIMARY_FORK_RUNTIMES: RuntimeId[] = ["antigravity", "claude", "codex"];

export function AgentWorkbench({
  threadId,
  cliProbes,
  allThreads,
  peerCalls = [],
  onResolveApproval,
  onSelectThread,
  onOpenGraph,
  forkModalOpen,
  onSetForkModalOpen,
  onAskSideQuestion,
  composerTopSlot,
  hidden = false,
}: AgentWorkbenchProps) {
  const qc = useQueryClient();
  const detailQuery = useThreadDetail(threadId);
  const eventsQuery = useThreadEvents(threadId);
  const commandsQuery = useThreadCommands(threadId, !hidden);
  const takeoverQuery = useTakeoverSettings();

  const [prompt, setPrompt] = useState("");
  const [sending, setSending] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  const [pendingAttachments, setPendingAttachments] = useState<PendingAttachment[]>([]);
  const [dragActive, setDragActive] = useState(false);
  const attachInputRef = useRef<HTMLInputElement>(null);
  const pendingAttachmentsRef = useRef<PendingAttachment[]>([]);
  useEffect(() => {
    pendingAttachmentsRef.current = pendingAttachments;
  }, [pendingAttachments]);

  const [atQuery, setAtQuery] = useState<string | null>(null);
  const [atMatches, setAtMatches] = useState<ProjectFileMatch[]>([]);
  const [atActiveIdx, setAtActiveIdx] = useState(0);
  const [peerTargetId, setPeerTargetId] = useState<string | null>(null);
  const [attachPeerDiff, setAttachPeerDiff] = useState(false);

  const [slashQuery, setSlashQuery] = useState<string | null>(null);
  const [slashActiveIdx, setSlashActiveIdx] = useState(0);

  const [dollarSkillQuery, setDollarSkillQuery] = useState<string | null>(null);
  const [dollarSkillActiveIdx, setDollarSkillActiveIdx] = useState(0);

  const [forkRuntime, setForkRuntime] = useState<RuntimeId>("claude");
  const [forkModel, setForkModel] = useState("");
  const [forkName, setForkName] = useState("");
  const [forkPrompt, setForkPrompt] = useState("");
  const [forkBusy, setForkBusy] = useState(false);

  const [transcriptFilter, setTranscriptFilter] = useState("");
  const [autoScroll, setAutoScroll] = useState(true);
  const [copiedNotice, setCopiedNotice] = useState(false);

  const [pastedTexts, setPastedTexts] = useState<
    Array<{ id: string; label: string; content: string; bytes: number; lines: number }>
  >([]);
  const [quotedMessage, setQuotedMessage] = useState<{ author: string; excerpt: string } | null>(
    null,
  );
  const [composerExpanded, setComposerExpanded] = useState(false);
  const [hubOpenReq, setHubOpenReq] = useState<{ tab: ComposerHubTab; seq: number } | null>(null);
  const openControlHub = useCallback((tab: ComposerHubTab) => {
    setHubOpenReq((prev) => ({ tab, seq: (prev?.seq ?? 0) + 1 }));
  }, []);

  useEffect(() => {
    setPrompt("");
    setPastedTexts([]);
    setQuotedMessage(null);
    setComposerExpanded(false);
    setHubOpenReq(null);
    setActionError(null);
    const pendingNotice = pendingThreadNotices.get(threadId);
    if (pendingNotice) {
      pendingThreadNotices.delete(threadId);
      setActionNotice(pendingNotice);
    } else {
      setActionNotice(null);
    }
    setSlashQuery(null);
    setDollarSkillQuery(null);
    setDollarSkillActiveIdx(0);
    setAtQuery(null);
    setPeerTargetId(null);
    setAttachPeerDiff(false);
  }, [threadId]);

  const copyTranscriptText = useCallback((text: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedNotice(true);
      setTimeout(() => setCopiedNotice(false), 1400);
    });
  }, []);

  const handleQuoteMessage = useCallback((author: string, text: string) => {
    const collapsed = text
      .replace(/```[\s\S]*?```/g, "[代码块]")
      .replace(/\s+/g, " ")
      .trim();
    if (!collapsed) return;
    const excerpt = collapsed.length > 160 ? `${collapsed.slice(0, 160)}…` : collapsed;
    setQuotedMessage({ author, excerpt });
    textareaRef.current?.focus();
  }, []);

  const quoteTranscriptText = useCallback(
    (text: string) => {
      handleQuoteMessage("引用消息", text);
    },
    [handleQuoteMessage],
  );

  const scrollEndRef = useRef<HTMLDivElement>(null);
  const initialScrollDoneRef = useRef(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const timelineRef = useRef<HTMLDivElement>(null);
  const modelSelectRef = useRef<HTMLButtonElement>(null);
  const slashPopoverRef = useRef<HTMLDivElement>(null);
  const dollarSkillPopoverRef = useRef<HTMLDivElement>(null);
  const atPopoverRef = useRef<HTMLDivElement>(null);

  const fallbackThread = useMemo(
    () => allThreads.find((t) => t.id === threadId) ?? null,
    [allThreads, threadId],
  );
  const thread = detailQuery.data?.thread ?? fallbackThread;
  const runs = detailQuery.data?.runs ?? [];
  const pendingApprovals: ThreadApproval[] = detailQuery.data?.pending_approvals ?? [];
  const pendingActionApprovals = pendingApprovals.filter((ap) => ap.kind !== "userInput");
  const pendingChoiceApprovals = pendingApprovals.filter((ap) => ap.kind === "userInput");
  const pendingElicitations = detailQuery.data?.pending_elicitations ?? [];
  const promptSuggestion = useLiveOverlaySelector(threadId, (o) => o.promptSuggestion);
  const checkpoints: ThreadCheckpoint[] = detailQuery.data?.checkpoints ?? [];
  const events = eventsQuery.data?.events ?? [];

  const showTranscript = Boolean(
    thread && thread.kind === "external" && thread.transcript_available,
  );
  const transcriptQuery = useThreadTranscript(threadId, showTranscript);
  const transcriptItems = transcriptQuery.data?.items ?? [];
  const sessionLocked = thread?.lock?.locked === true;
  const composerLocked = sessionLocked;

  const timeline = useMemo(() => buildTimeline(events), [events]);
  const timelineSegments = useMemo(() => buildTimelineSegments(timeline), [timeline]);

  const checkpointByRun = useMemo(() => {
    const map = new Map<number, ThreadCheckpoint>();
    for (const cp of checkpoints) {
      if (cp.run_id !== null) map.set(cp.run_id, cp);
    }
    return map;
  }, [checkpoints]);

  useEffect(() => {
    setTranscriptFilter("");
    setAutoScroll(true);
    initialScrollDoneRef.current = false;
  }, [threadId]);

  useEffect(() => {
    setPendingAttachments([]);
    setDragActive(false);
    return () => {
      for (const item of pendingAttachmentsRef.current) revokePreviewUrl(item.previewUrl);
      pendingAttachmentsRef.current = [];
    };
  }, [threadId]);

  useEffect(() => {
    if (slashQuery === null) return;
    const active = slashPopoverRef.current?.querySelector<HTMLElement>('[data-active="true"]');
    active?.scrollIntoView?.({ block: "nearest" });
  }, [slashQuery, slashActiveIdx]);

  useEffect(() => {
    if (dollarSkillQuery === null) return;
    const active = dollarSkillPopoverRef.current?.querySelector<HTMLElement>('[data-active="true"]');
    active?.scrollIntoView?.({ block: "nearest" });
  }, [dollarSkillQuery, dollarSkillActiveIdx]);

  useEffect(() => {
    if (atQuery === null) return;
    const active = atPopoverRef.current?.querySelector<HTMLElement>('[data-active="true"]');
    active?.scrollIntoView?.({ block: "nearest" });
  }, [atQuery, atActiveIdx]);

  useEffect(() => {
    if (!autoScroll) return;
    const hasContent =
      timeline.length > 0 || pendingApprovals.length > 0 || transcriptItems.length > 0;
    if (!hasContent) return;
    const behavior: ScrollBehavior = initialScrollDoneRef.current ? "smooth" : "auto";
    initialScrollDoneRef.current = true;
    scrollEndRef.current?.scrollIntoView({ behavior, block: "end" });
  }, [threadId, timeline.length, pendingApprovals.length, transcriptItems.length, autoScroll]);

  const [loadingOlder, setLoadingOlder] = useState(false);
  const [exportingMd, setExportingMd] = useState(false);
  const [setupBusy, setSetupBusy] = useState(false);

  const handleLoadOlderTranscript = async () => {
    const current = transcriptQuery.data;
    if (!current || loadingOlder) return;
    const before =
      current.oldest_offset ??
      (current.items.length > 0 ? current.items[0].raw_offset : 0);
    if (!before || before <= 0) return;
    const cursorAtFetch = current.next_cursor;
    const el = timelineRef.current;
    const prevScrollHeight = el?.scrollHeight ?? 0;
    const prevScrollTop = el?.scrollTop ?? 0;
    setAutoScroll(false);
    setLoadingOlder(true);
    try {
      const older = await api.getThreadTranscriptBefore(threadId, before, 200);
      qc.setQueryData<ThreadTranscriptResponse>(["thread-transcript", threadId], (prev) => {
        if (!prev) return older;
        if (prev.next_cursor < cursorAtFetch) return prev;
        const seen = new Set(prev.items.map((i) => i.id));
        const prepended = older.items.filter((i) => !seen.has(i.id));
        return {
          ...prev,
          items: [...prepended, ...prev.items],
          has_more_before: older.has_more_before,
          oldest_offset: older.oldest_offset ?? prev.oldest_offset,
        };
      });
      if (el) {
        requestAnimationFrame(() => {
          const delta = el.scrollHeight - prevScrollHeight;
          if (delta > 0) el.scrollTop = prevScrollTop + delta;
        });
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingOlder(false);
    }
  };

  const handleExportMarkdown = async () => {
    if (exportingMd) return;
    setExportingMd(true);
    setActionError(null);
    try {
      const res = await api.exportThreadMarkdown(threadId);
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(res.markdown);
        setActionNotice(`已复制 Markdown 交接文档（${res.item_count} 条记录）`);
      } else {
        setActionNotice(`已生成 Markdown 交接文档（${res.item_count} 条记录）`);
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setExportingMd(false);
    }
  };

  const handleTimelineScroll = () => {
    const el = timelineRef.current;
    if (!el) return;
    setAutoScroll(el.scrollHeight - el.scrollTop - el.clientHeight < 140);
    if (
      showTranscript &&
      el.scrollTop < 120 &&
      transcriptQuery.data?.has_more_before &&
      !loadingOlder
    ) {
      void handleLoadOlderTranscript();
    }
  };

  const scrollTimelineBy = (deltaY: number) => {
    const el = timelineRef.current;
    if (!el) return;
    if (typeof el.scrollBy === "function") {
      el.scrollBy({ top: deltaY, behavior: "smooth" });
    } else {
      el.scrollTop += deltaY;
    }
  };

  const jumpToLatest = () => {
    setAutoScroll(true);
    scrollEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  };

  const acpProbe = cliProbes.find((p) => p.runtime === "acp");
  const forkChoices: RuntimeId[] = acpProbe?.available
    ? [...PRIMARY_FORK_RUNTIMES, "acp"]
    : PRIMARY_FORK_RUNTIMES;

  useEffect(() => {
    if (!forkModalOpen || !thread) return;
    const alt =
      cliProbes.find(
        (p) => PRIMARY_FORK_RUNTIMES.includes(p.runtime) && p.available && p.runtime !== thread.runtime,
      )?.runtime ??
      PRIMARY_FORK_RUNTIMES.find((r) => r !== thread.runtime) ??
      "claude";
    setForkRuntime(alt);
    setForkModel("");
    setForkName("");
    setForkPrompt("");
  }, [forkModalOpen, thread, cliProbes]);

  useEffect(() => {
    if (atQuery === null) {
      setAtMatches([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void api
        .searchThreadFiles(threadId, atQuery)
        .then((res) => {
          if (!cancelled) {
            setAtMatches(res.files);
            setAtActiveIdx(0);
          }
        })
        .catch(() => {
          if (!cancelled) setAtMatches([]);
        });
    }, 120);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [atQuery, threadId]);

  const invalidateThread = () => {
    void qc.invalidateQueries({ queryKey: ["thread-detail", threadId] });
    void qc.invalidateQueries({ queryKey: ["thread-events", threadId] });
    void qc.invalidateQueries({ queryKey: ["workspace-tree"] });
    void qc.invalidateQueries({ queryKey: ["thread-git-status", threadId] });
    void qc.invalidateQueries({ queryKey: ["thread-git-diff", threadId] });
  };

  const slashMatches = useMemo(() => {
    if (slashQuery === null) return [];
    const rawList = commandsQuery.data?.commands ?? [];
    const hasBtw = rawList.some((c) => c.name.toLowerCase() === "btw");
    const list =
      onAskSideQuestion && !hasBtw
        ? [
            {
              name: "btw",
              description: "只读旁路提问（不打断当前回合，不写入主对话）",
              argument_hint: "<问题>",
              source: "host" as const,
            },
            ...rawList,
          ]
        : rawList;
    const needle = slashQuery.trim().toLowerCase();
    if (!needle) return list;
    const rank = (cmd: (typeof list)[number]) => {
      const name = cmd.name.toLowerCase();
      if (name === needle) return 0;
      if (name.startsWith(needle)) return 1;
      if (name.includes(needle)) return 2;
      if ((cmd.description ?? "").toLowerCase().includes(needle)) return 3;
      return 99;
    };
    return list
      .map((cmd) => ({ cmd, score: rank(cmd) }))
      .filter((entry) => entry.score < 99)
      .sort((a, b) => a.score - b.score)
      .map((entry) => entry.cmd);
  }, [commandsQuery.data?.commands, onAskSideQuestion, slashQuery]);

  const codexSkillOptions = useMemo(
    () =>
      thread?.runtime === "codex"
        ? buildCodexSkillOptions(commandsQuery.data?.commands ?? [])
        : [],
    [commandsQuery.data?.commands, thread?.runtime],
  );

  const dollarSkillMatches = useMemo(() => {
    if (dollarSkillQuery === null || thread?.runtime !== "codex") return [];
    return filterCodexSkillOptions(codexSkillOptions, dollarSkillQuery);
  }, [codexSkillOptions, dollarSkillQuery, thread?.runtime]);

  useEffect(() => {
    if (dollarSkillActiveIdx >= dollarSkillMatches.length) {
      setDollarSkillActiveIdx(0);
    }
  }, [dollarSkillActiveIdx, dollarSkillMatches.length]);

  const handlePromptChange = (val: string) => {
    setPrompt(val);
    const slashMatch = /^\/([^\s]*)$/.exec(val);
    if (slashMatch) {
      setSlashQuery(slashMatch[1]);
      setSlashActiveIdx(0);
      setDollarSkillQuery(null);
      setAtQuery(null);
      return;
    }
    setSlashQuery(null);
    if (thread?.runtime === "codex") {
      const dollarMatch = extractDollarSkillTrigger(val);
      if (dollarMatch !== null) {
        setDollarSkillQuery(dollarMatch);
        setDollarSkillActiveIdx(0);
        setAtQuery(null);
        return;
      }
    }
    setDollarSkillQuery(null);
    const match = /(?:^|\s)@([^\s@]*)$/.exec(val);
    if (match) {
      setAtQuery(match[1]);
    } else {
      setAtQuery(null);
    }
  };

  const insertSlashCommand = (cmd: Pick<SlashCommandItem, "name" | "source" | "skill_path">) => {
    const prefix =
      thread?.runtime === "codex" && cmd.source === "skill" && cmd.skill_path ? "$" : "/";
    setPrompt(`${prefix}${cmd.name} `);
    setSlashQuery(null);
    setSlashActiveIdx(0);
    textareaRef.current?.focus();
  };

  const insertDollarSkill = (skillName: string) => {
    setPrompt((prev) => insertDollarSkillToken(prev, skillName));
    setDollarSkillQuery(null);
    setDollarSkillActiveIdx(0);
    textareaRef.current?.focus();
  };

  const onlinePeers = useMemo(
    () =>
      allThreads.filter(
        (t) =>
          t.id !== threadId &&
          t.live === true &&
          t.state !== "stopped" &&
          t.lock?.reason !== "remote_disconnected",
      ),
    [allThreads, threadId],
  );

  const peerTarget = useMemo(
    () => (peerTargetId ? (allThreads.find((t) => t.id === peerTargetId) ?? null) : null),
    [allThreads, peerTargetId],
  );

  const atPeerMatches = useMemo(() => {
    if (atQuery === null) return [];
    const needle = atQuery.trim().toLowerCase();
    const matched = needle
      ? onlinePeers.filter(
          (p) =>
            p.name.toLowerCase().includes(needle) ||
            (p.host ?? "").toLowerCase().includes(needle) ||
            p.runtime.toLowerCase().includes(needle) ||
            (p.worktree_branch ?? "").toLowerCase().includes(needle),
        )
      : onlinePeers;
    return matched.slice(0, 6);
  }, [atQuery, onlinePeers]);

  const atItems = useMemo(
    () => [
      ...atPeerMatches.map((peer) => ({ kind: "peer" as const, peer })),
      ...atMatches.map((file, fileIdx) => ({ kind: "file" as const, file, fileIdx })),
    ],
    [atPeerMatches, atMatches],
  );

  useEffect(() => {
    if (atActiveIdx >= atItems.length) {
      setAtActiveIdx(0);
    }
  }, [atActiveIdx, atItems.length]);

  const selectAtPeer = (peer: AgentThread) => {
    setPrompt((prev) => prev.replace(/(^|\s)@([^\s@]*)$/, "$1"));
    setPeerTargetId(peer.id);
    setAtQuery(null);
    setAtMatches([]);
    setAtActiveIdx(0);
    textareaRef.current?.focus();
  };

  const insertAtFile = (filePath: string) => {
    setPrompt((prev) => prev.replace(/(^|\s)@([^\s@]*)$/, `$1@${filePath} `));
    setAtQuery(null);
    setAtMatches([]);
    setAtActiveIdx(0);
    textareaRef.current?.focus();
  };

  const formatPeerReplyForPrompt = (call: Message, partnerName: string) =>
    `[同伴 @${partnerName} 的回复]\n原问题：${call.question}\n\n${call.reply ?? ""}`;

  const handleInjectPeerReplyDirect = async (call: Message, partnerName: string) => {
    setActionError(null);
    try {
      const formatted = formatPeerReplyForPrompt(call, partnerName);
      await api.sendPrompt(threadId, { prompt: formatted, delivery_mode: "queue" });
      setActionNotice(`已将 @${partnerName} 的回复投入对话`);
      invalidateThread();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleFillPeerReply = (call: Message, partnerName: string) => {
    const formatted = formatPeerReplyForPrompt(call, partnerName);
    setPrompt((prev) => (prev.trim() ? `${prev.trim()}\n\n${formatted}` : formatted));
    textareaRef.current?.focus();
  };

  const handleApprovePeerCall = async (callId: number) => {
    setActionError(null);
    try {
      await api.approveMeshCall(callId);
      void qc.invalidateQueries({ queryKey: ["mesh-calls"] });
      void qc.invalidateQueries({ queryKey: ["graph"] });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleHangupPeerCall = async (callId: number) => {
    setActionError(null);
    try {
      await api.hangupMeshCall(callId);
      void qc.invalidateQueries({ queryKey: ["mesh-calls"] });
      void qc.invalidateQueries({ queryKey: ["graph"] });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const addAttachmentFiles = (files: File[]) => {
    if (!thread || thread.kind !== "managed") {
      setActionError("外部终端会话不支持图片附件");
      return;
    }
    const { accepted, errors } = acceptAttachmentFiles(files, pendingAttachments.length);
    if (errors.length > 0) setActionError(errors[0]);
    if (accepted.length > 0) {
      setPendingAttachments((prev) => [...prev, ...accepted]);
      textareaRef.current?.focus();
    }
  };

  const removeAttachment = (localId: string) => {
    const target = pendingAttachments.find((item) => item.localId === localId);
    if (target) revokePreviewUrl(target.previewUrl);
    setPendingAttachments((prev) => prev.filter((item) => item.localId !== localId));
  };

  const hasFileDrag = (e: React.DragEvent) =>
    Array.from(e.dataTransfer?.types ?? []).includes("Files");

  const activeThreadIdRef = useRef(threadId);
  activeThreadIdRef.current = threadId;

  const handleSend = async (deliveryMode: ManagedDeliveryMode = "queue") => {
    if (sending) return;
    const targetThreadId = threadId;
    const attachmentsToSend = pendingAttachments;
    const pastedToSend = pastedTexts;
    const quoteToSend = quotedMessage;
    const rawTrimmed = prompt.trim();
    const quotePrefix = quoteToSend ? `> ${quoteToSend.excerpt}` : null;
    const trimmed = [quotePrefix, ...pastedToSend.map((p) => p.content), rawTrimmed]
      .filter(Boolean)
      .join("\n\n");
    if (!trimmed && attachmentsToSend.length === 0) return;
    if (attachmentsToSend.length > 0 && thread?.kind !== "managed") {
      setActionError("外部终端会话不支持图片附件");
      return;
    }
    const mode: ManagedDeliveryMode = attachmentsToSend.length > 0 ? "queue" : deliveryMode;
    clearPromptSuggestion(targetThreadId);
    setSending(true);
    setActionError(null);
    try {
      if (peerTarget) {
        let contextPayload: string | null = null;
        if (attachPeerDiff) {
          try {
            const diffRes = await api.getGitDiff(targetThreadId);
            const rawDiff = (diffRes.diff ?? "").trim();
            if (rawDiff) {
              contextPayload = rawDiff.length > 16_000 ? `${rawDiff.slice(0, 16_000)}\n... [truncated]` : rawDiff;
            }
          } catch { /* ignore */ }
        }
        const callRes = await api.createMeshCall({
          from_thread: targetThreadId,
          to_thread: peerTarget.id,
          question: trimmed,
          context: contextPayload,
        });
        if (activeThreadIdRef.current === targetThreadId) {
          setPastedTexts([]);
          setQuotedMessage(null);
          setPrompt("");
          setDollarSkillQuery(null);
          setAtQuery(null);
          setPeerTargetId(null);
          setAttachPeerDiff(false);
        }
        void qc.invalidateQueries({ queryKey: ["mesh-calls"] });
        void qc.invalidateQueries({ queryKey: ["graph"] });
        void qc.invalidateQueries({ queryKey: ["workspace-tree"] });
        setActionNotice(
          callRes.message.status === "awaiting_approval"
            ? `已直连呼叫 @${peerTarget.name}，等待放行`
            : `已直连呼叫 @${peerTarget.name}，边数据流已建立`,
        );
        return;
      }

      const slashExec = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
      if (slashExec) {
        const cmdName = slashExec[1].toLowerCase();
        const cmdArgs = (slashExec[2] ?? "").trim();
        if (cmdName === "btw" && onAskSideQuestion) {
          setPrompt("");
          setSlashQuery(null);
          onAskSideQuestion(cmdArgs);
          return;
        }
        if (cmdName === "export") {
          setPrompt("");
          setSlashQuery(null);
          await handleExportMarkdown();
          return;
        }
        if (cmdName === "fork") {
          setPrompt("");
          setSlashQuery(null);
          onSetForkModalOpen(true);
          return;
        }
        if (cmdName === "model") {
          setPrompt("");
          setSlashQuery(null);
          if (cmdArgs) {
            await handleModelSwitch(cmdArgs);
          } else {
            modelSelectRef.current?.focus();
            setActionNotice("请在左下角选择模型，或输入 /model <模型名>");
          }
          return;
        }
        if (cmdName === "clear") {
          setPrompt("");
          setSlashQuery(null);
          setPastedTexts([]);
          if (thread?.kind === "managed" && thread.runtime === "claude" && thread.live === true) {
            await api.sendPrompt(threadId, { prompt: "/clear", delivery_mode: "queue" });
            setActionNotice("已发送 /clear，运行时将重置对话上下文");
            invalidateThread();
            return;
          }
          setActionNotice("已清空当前输入；如需全新上下文请点击左侧「+ 新建」");
          return;
        }
        if (
          thread?.kind === "managed" &&
          thread.runtime === "codex" &&
          (cmdName === "compact" || cmdName === "review")
        ) {
          if (thread.live !== true) {
            await api.resumeThread(threadId);
            invalidateThread();
          }
          const execRes = await api.executeThreadCommand(threadId, {
            command: cmdName,
            args: cmdArgs,
          });
          if (execRes.handled) {
            setPrompt("");
            setSlashQuery(null);
            setActionNotice(execRes.message ?? `已执行 /${cmdName}`);
            invalidateThread();
            return;
          }
        }
        const pluginCommand = (commandsQuery.data?.commands ?? []).find(
          (c) => c.source === "plugin" && c.name.toLowerCase() === cmdName,
        );
        if (pluginCommand?.plugin_id) {
          setPrompt("");
          setSlashQuery(null);
          const runRes = await api.runPluginCommand(pluginCommand.plugin_id, cmdName, {
            args: cmdArgs,
            thread_id: threadId,
          });
          setActionNotice(
            runRes.ok ? (runRes.message ?? `已执行插件命令 /${cmdName}`) : (runRes.message ?? "插件命令执行失败"),
          );
          return;
        }
      }

      const deliverQueuedTurn = async (queueMode: ManagedDeliveryMode) => {
        const turnSkills =
          thread?.runtime === "codex"
            ? collectCodexTurnSkills(trimmed, codexSkillOptions)
            : [];
        if (attachmentsToSend.length > 0) {
          const uploaded: PromptAttachment[] = [];
          try {
            for (const item of attachmentsToSend) {
              const dataBase64 = await fileToBase64(item.file);
              const res = await api.uploadThreadAttachment(targetThreadId, {
                name: item.name,
                mime_type: item.mimeType,
                data_base64: dataBase64,
              });
              uploaded.push(...res.attachments);
            }
            await api.sendPrompt(targetThreadId, {
              prompt: trimmed,
              delivery_mode: queueMode,
              attachments: uploaded,
              ...(turnSkills.length > 0 ? { skills: turnSkills } : {}),
            });
          } catch (err) {
            for (const att of uploaded) {
              const file = attachmentFileName(att.url);
              if (file) void api.deleteThreadAttachment(targetThreadId, file).catch(() => {});
            }
            throw err;
          }
        } else {
          await api.sendPrompt(targetThreadId, {
            prompt: trimmed,
            delivery_mode: queueMode,
            ...(turnSkills.length > 0 ? { skills: turnSkills } : {}),
          });
        }
      };

      if (thread?.kind === "external") {
        const shouldAutoTakeover =
          thread.origin === "observed" ||
          (thread.origin === "hook_mcp" && thread.live !== true);
        if (shouldAutoTakeover) {
          const res = await api.takeoverThread(threadId, {
            prompt: trimmed,
            mode: takeoverQuery.data?.takeover_mode ?? "resume_wait",
          });
          const switchedToNewThread = res.mode === "worktree_fork" || res.thread.id !== threadId;
          const notice = res.fallback_reason
            ? res.fallback_reason
            : res.mode === "worktree_fork"
              ? `已在独立 Worktree 创建新会话「${res.thread.name}」`
              : switchedToNewThread
                ? `已切换为托管会话「${res.thread.name}」继续执行`
                : "已在原目录恢复原会话执行，执行期间保持锁定";
          if (switchedToNewThread) {
            pendingThreadNotices.set(res.thread.id, notice);
            qc.setQueryData<WorkspaceTreeResponse>(["workspace-tree"], (prev) => {
              if (!prev) return prev;
              if (prev.threads.some((t) => t.id === res.thread.id)) return prev;
              return { ...prev, threads: [res.thread, ...prev.threads] };
            });
            void qc.invalidateQueries({ queryKey: ["workspace-tree"] });
            onSelectThread(res.thread.id);
          } else {
            setActionNotice(notice);
          }
        } else {
          await api.createMeshCall({ to_thread: threadId, question: trimmed });
          setActionNotice("已发送到外部终端 MCP 收件箱（将在原目录 Hook 唤醒回复）");
        }
      } else if (mode === "steer") {
        const steerRes = await api.steerThread(targetThreadId, trimmed);
        if (!steerRes.accepted) {
          await deliverQueuedTurn("queue");
          setActionNotice("本轮已结束，消息已加入下一轮队列");
        }
      } else {
        await deliverQueuedTurn(mode);
      }
      const sentIds = new Set(attachmentsToSend.map((item) => item.localId));
      for (const item of attachmentsToSend) revokePreviewUrl(item.previewUrl);
      if (activeThreadIdRef.current === targetThreadId) {
        setPendingAttachments((prev) => prev.filter((item) => !sentIds.has(item.localId)));
        setPastedTexts([]);
        setQuotedMessage(null);
        setPrompt("");
        setDollarSkillQuery(null);
        setAtQuery(null);
      }
      invalidateThread();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  const handleWorktreeFork = async () => {
    if (!thread) return;
    setActionError(null);
    try {
      const res = await api.takeoverThread(threadId, {
        prompt: prompt.trim(),
        mode: "worktree_fork",
      });
      setPrompt("");
      setActionNotice(`已在独立 Worktree 创建新会话「${res.thread.name}」（原会话不受干扰）`);
      void qc.invalidateQueries({ queryKey: ["workspace-tree"] });
      onSelectThread(res.thread.id);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  // One-click structured takeover of a busy external terminal session: no
  // prompt needed, the handoff carries recent context into a managed session.
  const handleTakeoverExternal = async () => {
    if (!thread || sending) return;
    setActionError(null);
    setSending(true);
    try {
      const res = await api.takeoverThread(thread.id, { prompt: "" });
      const notice = res.fallback_reason ?? `已接管为托管会话「${res.thread.name}」`;
      pendingThreadNotices.set(res.thread.id, notice);
      qc.setQueryData<WorkspaceTreeResponse>(["workspace-tree"], (prev) => {
        if (!prev) return prev;
        if (prev.threads.some((t) => t.id === res.thread.id)) return prev;
        return { ...prev, threads: [res.thread, ...prev.threads] };
      });
      void qc.invalidateQueries({ queryKey: ["workspace-tree"] });
      onSelectThread(res.thread.id);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  const handleStopTask = async (taskId: string) => {
    setActionError(null);
    try {
      await api.stopThreadTask(threadId, taskId);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleBackgroundTasks = async (toolUseId?: string) => {
    setActionError(null);
    try {
      const res = await api.backgroundThreadTasks(threadId, toolUseId);
      if (!res.backgrounded) {
        setActionNotice("没有可转后台的前台任务");
      }
      void qc.invalidateQueries({ queryKey: ["thread-detail", threadId] });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleInterrupt = async () => {
    setActionError(null);
    try {
      await api.interruptThread(threadId);
      invalidateThread();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleModelSwitch = async (nextCombined: string) => {
    if (!thread) return;
    setActionError(null);
    try {
      const res = await api.switchThreadModel(thread.id, nextCombined);
      const parsed = splitModelEffort(nextCombined);
      const desc = parsed.model
        ? parsed.effort
          ? `${parsed.model} (${parsed.effort})`
          : parsed.model
        : parsed.effort
          ? `默认模型 (${parsed.effort})`
          : "默认模型";
      setActionNotice(
        res.hotSwitched ? `已切换为 ${desc}` : `已更新为 ${desc}（下一轮生效）`,
      );
      invalidateThread();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleApprovalModeToggle = async (nextMode: ApprovalMode) => {
    if (!thread || thread.approval_mode === nextMode) return;
    setActionError(null);
    try {
      await api.setApprovalMode(thread.id, nextMode);
      invalidateThread();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const handlePreTurnSetup = async (patch: {
    runtime?: RuntimeId;
    workspace_mode?: ThreadWorkspaceMode;
  }) => {
    if (!thread || setupBusy) return;
    setSetupBusy(true);
    setActionError(null);
    try {
      const res = await api.updateThreadSetup(thread.id, patch);
      qc.setQueryData<ThreadDetailResponse>(["thread", thread.id], (prev) =>
        prev ? { ...prev, thread: res.thread } : prev,
      );
      setActionNotice(
        patch.workspace_mode === "worktree"
          ? `已切换为 Worktree（分支 ${res.thread.worktree_branch ?? "自动生成"}）`
          : patch.workspace_mode === "direct"
            ? "已切换为本地目录模式"
            : `已切换运行时为 ${PRE_TURN_RUNTIME_LABELS[patch.runtime ?? thread.runtime]}`,
      );
      invalidateThread();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setSetupBusy(false);
    }
  };

  const handleRollback = async (checkpointId: number) => {
    setActionError(null);
    try {
      await api.rollbackCheckpoint(threadId, checkpointId);
      setActionNotice(`已回滚工作区到快照 #${checkpointId}`);
      invalidateThread();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleForkSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!thread) return;
    setForkBusy(true);
    setActionError(null);
    try {
      const res = await api.forkAndHandoff(thread.id, {
        target_runtime: forkRuntime,
        model: forkModel || null,
        name: forkName.trim() || undefined,
        prompt: forkPrompt.trim() || undefined,
      });
      onSetForkModalOpen(false);
      void qc.invalidateQueries({ queryKey: ["workspace-tree"] });
      onSelectThread(res.target_thread.id);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setForkBusy(false);
    }
  };

  const relatedPeerCalls = useMemo(
    () =>
      peerCalls
        .filter((c) => c.from_session === threadId || c.to_session === threadId)
        .slice(0, 6),
    [peerCalls, threadId],
  );

  if (!thread && detailQuery.isLoading) {
    return hidden ? null : (
      <div className="flex flex-1 items-center justify-center bg-surface text-xs text-ink-faint">
        加载工作台...
      </div>
    );
  }

  if (!thread) {
    return hidden ? null : (
      <div className="flex flex-1 items-center justify-center bg-surface text-xs text-danger">
        找不到该 Agent 线程
      </div>
    );
  }

  const probe = cliProbes.find((p) => p.runtime === thread.runtime);
  const { model: selectedBaseModel, effort: selectedEffort } = splitModelEffort(thread.model);
  const liveModels = detailQuery.data?.available_models;
  const baseModels = liveModels && liveModels.length > 0 ? liveModels : (probe?.models ?? []);
  const models =
    selectedBaseModel && !baseModels.includes(selectedBaseModel)
      ? [selectedBaseModel, ...baseModels]
      : baseModels;
  const modelOptions: CliModelOption[] =
    detailQuery.data?.model_options && detailQuery.data.model_options.length > 0
      ? detailQuery.data.model_options
      : (probe?.model_options ?? []);
  const modelOptionById = new Map(modelOptions.map((o) => [o.id, o]));
  const activeModel = detailQuery.data?.active_model ?? probe?.default_model ?? null;
  const effectiveModelId = selectedBaseModel || activeModel || models[0] || "";
  const effectiveModelOption = effectiveModelId ? modelOptionById.get(effectiveModelId) : undefined;
  const effortLevels = effectiveModelOption?.efforts ?? [];
  const defaultEffort =
    effectiveModelOption?.default_effort ??
    detailQuery.data?.active_effort ??
    probe?.default_effort ??
    null;
  const effectiveEffort =
    selectedEffort ||
    (defaultEffort && effortLevels.includes(defaultEffort) ? defaultEffort : (effortLevels[0] ?? ""));
  const supportsComposerControls = thread.kind === "managed" || thread.origin === "observed";
  const runtimeModes =
    probe?.modes && probe.modes.length > 0
      ? probe.modes
      : [
          { id: "ask", name: "Ask" },
          { id: "auto", name: "Auto" },
        ];
  const fallbackMode = probe?.default_mode ?? runtimeModes[0]?.id ?? "ask";
  const currentMode = runtimeModes.some((m) => m.id === thread.approval_mode)
    ? thread.approval_mode
    : thread.approval_mode === "ask" && runtimeModes.some((m) => m.id === "default")
      ? "default"
      : fallbackMode;
  const planModeEntry = runtimeModes.find((m) => m.id.toLowerCase() === "plan") ?? null;
  const nonPlanDefaultMode =
    runtimeModes.find((m) => m.id === fallbackMode && m.id.toLowerCase() !== "plan")?.id ??
    runtimeModes.find((m) => m.id.toLowerCase() !== "plan")?.id ??
    fallbackMode;
  const isPlanMode = currentMode.toLowerCase() === "plan";
  const isElevatedMode =
    currentMode === "auto" ||
    currentMode === "bypassPermissions" ||
    currentMode === "full-access";
  const isBusy = thread.state === "running" || thread.state === "waiting_approval";
  const managedLive = thread.kind === "managed" && thread.live === true;
  const canAttach = thread.kind === "managed";
  // A hook_mcp external session that is currently alive/running in an external
  // terminal shows a quiet status + one-click takeover while keeping live delivery.
  const externalTerminalBusy =
    thread.kind === "external" &&
    thread.origin === "hook_mcp" &&
    (thread.live === true || thread.state === "running" || thread.lock?.locked === true);
  const preFirstTurn =
    Boolean(detailQuery.data) &&
    thread.kind === "managed" &&
    runs.length === 0 &&
    timeline.length === 0 &&
    !isBusy &&
    thread.archived !== true;
  const preTurnRuntimeChoices = (["claude", "codex", "antigravity", "acp"] as RuntimeId[]).filter(
    (r) => r === thread.runtime || !cliProbes.some((p) => p.runtime === r && !p.available),
  );
  let lastPersistedSeq = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    const phase = typeof ev.payload?.phase === "string" ? ev.payload.phase : "";
    const status = typeof ev.payload?.status === "string" ? ev.payload.status : "";
    const retiresStream =
      (ev.type === "text" && typeof ev.payload?.text === "string") ||
      (ev.type === "thinking" && typeof ev.payload?.text === "string") ||
      ev.type === "user" ||
      ev.type === "error" ||
      (ev.type === "status" &&
        (phase === "turn_completed" ||
          status === "completed" ||
          status === "failed" ||
          status === "interrupted"));
    if (retiresStream) {
      lastPersistedSeq = ev.seq;
      break;
    }
  }
  const forkProbe = cliProbes.find((p) => p.runtime === forkRuntime);

  return (
    <>
      <div
        data-testid="agent-workbench"
        className={hidden ? "hidden" : "cfx-skin-workbench flex min-h-0 min-w-0 flex-1 flex-col bg-surface"}
      >
      {(actionError || actionNotice) && (
        <div
          className={`flex items-center justify-between border-b border-line px-5 py-2 text-xs ${
            actionError ? "bg-danger-soft text-danger" : "bg-info-soft text-info"
          }`}
        >
          <span>{actionError ?? actionNotice}</span>
          <button
            type="button"
            onClick={() => {
              setActionError(null);
              setActionNotice(null);
            }}
            className="rounded p-0.5 hover:bg-tile"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={timelineRef}
        tabIndex={0}
        onScroll={handleTimelineScroll}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === "ArrowDown") {
            e.preventDefault();
            scrollTimelineBy(80);
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            scrollTimelineBy(-80);
          } else if (e.key === "PageDown") {
            e.preventDefault();
            scrollTimelineBy((timelineRef.current?.clientHeight ?? 400) * 0.85);
          } else if (e.key === "PageUp") {
            e.preventDefault();
            scrollTimelineBy(-((timelineRef.current?.clientHeight ?? 400) * 0.85));
          }
        }}
        data-testid="workbench-timeline"
        className="relative flex-1 overflow-y-auto px-4 py-6 focus:outline-none lg:px-8"
      >
        <div className="mx-auto max-w-[760px] space-y-6">
          {showTranscript && (
            <>
              {loadingOlder && (
                <div
                  data-testid="transcript-loading-older"
                  className="flex items-center justify-center gap-1.5 py-2 text-2xs text-ink-faint"
                >
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  <span>正在加载更早历史...</span>
                </div>
              )}
              <div className="flex flex-wrap items-center gap-2 text-2xs text-ink-faint">
                <button
                  type="button"
                  data-testid="export-markdown-btn"
                  disabled={exportingMd}
                  onClick={() => void handleExportMarkdown()}
                  className="inline-flex h-7 items-center gap-1.5 rounded-full bg-elev/70 px-2.5 text-ink-muted hover:bg-tile-hover hover:text-ink disabled:opacity-50 transition-colors"
                >
                  <Copy className="h-3 w-3" />
                  <span>{exportingMd ? "导出中..." : "导出 MD"}</span>
                </button>
                {copiedNotice && <span className="text-success">已复制</span>}
                <input
                  type="text"
                  data-testid="transcript-filter-input"
                  value={transcriptFilter}
                  onChange={(e) => setTranscriptFilter(e.target.value)}
                  placeholder="过滤关键字…"
                  className="ml-auto h-7 w-40 rounded-full border border-transparent bg-elev/70 px-3 font-sans text-2xs text-ink placeholder:text-ink-faint focus:border-line-strong focus:bg-elev focus:outline-none"
                />
              </div>
              {transcriptQuery.isLoading && transcriptItems.length === 0 ? (
                <div
                  data-testid="transcript-initial-loading"
                  className="flex items-center justify-center gap-2 py-12 text-xs text-ink-faint"
                >
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>正在加载对话记录...</span>
                </div>
              ) : (
                <TranscriptView
                  items={transcriptItems}
                  runtime={thread.runtime}
                  filterText={transcriptFilter}
                  onCopyItem={copyTranscriptText}
                  onQuoteItem={quoteTranscriptText}
                  scrollContainerRef={timelineRef}
                />
              )}
            </>
          )}
          {relatedPeerCalls.length > 0 && (
            <div data-testid="workbench-peer-calls" className="space-y-2">
              {relatedPeerCalls.map((call) => (
                <PeerCallCard
                  key={call.id}
                  call={call}
                  selfThreadId={thread.id}
                  allThreads={allThreads}
                  onSelectThread={onSelectThread}
                  onOpenGraph={onOpenGraph}
                  onChanged={() => {
                    void qc.invalidateQueries({ queryKey: ["mesh-calls"] });
                    void qc.invalidateQueries({ queryKey: ["graph"] });
                  }}
                />
              ))}
            </div>
          )}

          {timeline.length === 0 &&
            pendingApprovals.length === 0 &&
            relatedPeerCalls.length === 0 &&
            !showTranscript && (
            <div data-testid="workbench-empty-session" className="py-16 text-center">
              <div className="mx-auto inline-flex h-11 w-11 items-center justify-center rounded-2xl bg-elev text-ink shadow-card">
                <RuntimeGlyph runtime={thread.runtime} size={20} />
              </div>
              <h2 className="mt-3.5 text-base font-semibold tracking-tight text-ink">{thread.name}</h2>
              <p className="mt-1 font-mono text-2xs text-ink-faint">
                {thread.workdir}
                {thread.worktree_branch ? ` · ${thread.worktree_branch}` : ""}
              </p>
              <p className="mt-2 text-2xs text-ink-faint">
                输入 <span className="font-mono text-ink-muted">@</span> 引用文件 ·{" "}
                <span className="font-mono text-ink-muted">/</span> 调用命令
                {planModeEntry && (
                  <>
                    {" "}· <span className="font-mono text-ink-muted">Shift+Tab</span> 切换 Plan
                  </>
                )}
              </p>
              {preFirstTurn && (
                <PreTurnSetupSwitcher
                  thread={thread}
                  runtimeChoices={preTurnRuntimeChoices}
                  busy={setupBusy}
                  onApply={(patch) => void handlePreTurnSetup(patch)}
                />
              )}
              {!composerLocked && (
                <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                  {[
                    "梳理当前项目结构与入口",
                    "检查最近改动并跑一遍测试",
                    "先做方案拆解再动手修改",
                  ].map((starter) => (
                    <button
                      key={starter}
                      type="button"
                      onClick={() => {
                        setPrompt(starter);
                        textareaRef.current?.focus();
                      }}
                      className="rounded-full border border-line bg-elev/80 px-3 py-1 text-2xs text-ink-muted transition-colors hover:border-line-strong hover:bg-tile-hover hover:text-ink"
                    >
                      {starter}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {thread.runtime === "codex" && Boolean(thread.provider_thread_id) && managedLive && (
            <CodexProviderHistoryPanel key={`codex-hist-${thread.id}`} threadId={thread.id} />
          )}

          {!showTranscript && timeline.length > 0 && (
            <div className="flex flex-wrap items-center justify-end gap-2 text-2xs text-ink-faint">
              <button
                type="button"
                data-testid="export-markdown-btn"
                disabled={exportingMd}
                onClick={() => void handleExportMarkdown()}
                className="inline-flex items-center gap-1 rounded border border-line bg-elev px-1.5 py-0.5 hover:bg-tile-hover hover:text-ink disabled:opacity-50"
              >
                <Copy className="h-3 w-3" />
                <span>{exportingMd ? "导出中..." : "导出 MD"}</span>
              </button>
            </div>
          )}

          {timelineSegments.map((segment) => {
            if (segment.type === "process") {
              return (
                <TimelineProcessGroup
                  key={`process-${segment.items[0].key}`}
                  items={segment.items}
                  threadId={thread.id}
                />
              );
            }
            if (segment.type === "readonly") {
              return (
                <ReadonlyToolGroup
                  key={`readonly-${segment.items[0].key}`}
                  count={segment.items.length}
                >
                  {segment.items.map((item) => (
                    <ToolRow key={item.key} item={item} threadId={thread.id} />
                  ))}
                </ReadonlyToolGroup>
              );
            }
            const item = segment.item;
            if (item.kind === "user") {
              const cp = item.runId !== null ? checkpointByRun.get(item.runId) : undefined;
              const isSteer = Boolean(item.payload.steer) || item.payload.phase === "steered";
              return (
                <div key={item.key} className="space-y-2">
                  {cp && (
                    <div className="flex items-center gap-2 text-2xs text-ink-faint">
                      <div className="h-px flex-1 bg-line" />
                      <span className="inline-flex items-center gap-1 font-mono">
                        <History className="h-3 w-3" />
                        快照 #{cp.id}
                      </span>
                      <button
                        type="button"
                        data-testid={`checkpoint-rollback-${cp.id}`}
                        onClick={() => void handleRollback(cp.id)}
                        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-ink-muted hover:bg-tile-hover hover:text-warning transition-colors"
                      >
                        <RotateCcw className="h-3 w-3" />
                        回滚到此轮前
                      </button>
                      {cp.provider_message_id && thread.runtime === "claude" && thread.live ? (
                        <RewindFilesControl
                          threadId={thread.id}
                          checkpointId={cp.id}
                          userMessageId={cp.provider_message_id}
                          disabled={isBusy}
                          onDone={(notice) => {
                            setActionError(null);
                            setActionNotice(notice);
                            invalidateThread();
                          }}
                        />
                      ) : null}
                      <div className="h-px flex-1 bg-line" />
                    </div>
                  )}
                  <div className="ml-auto flex max-w-[82%] flex-col items-end" data-testid="timeline-user-bubble">
                    {!isSteer && <UserAttachmentThumbs attachments={sentAttachments(item.payload)} />}
                    <div className="cfx-skin-msg-user rounded-[20px] bg-elev px-4 py-2.5 text-[14px] leading-relaxed text-ink">
                      {isSteer && (
                        <div className="mb-1 text-2xs font-medium text-warning">Steer 实时纠偏</div>
                      )}
                      <MarkdownText>{item.text ?? ""}</MarkdownText>
                    </div>
                  </div>
                </div>
              );
            }

            if (item.kind === "thinking") {
              return <ThinkingRow key={item.key} text={item.text ?? ""} />;
            }

            if (item.kind === "tool") {
              return <ToolRow key={item.key} item={item} threadId={thread.id} />;
            }

            if (item.kind === "text") {
              const msgText = item.text ?? "";
              return (
                <div key={item.key} className="group/msg cfx-skin-msg-assistant relative space-y-1.5">
                  <div className="flex items-center justify-between gap-2 text-2xs text-ink-faint">
                    <div className="flex items-center gap-1.5">
                      <RuntimeGlyph runtime={thread.runtime} size={13} />
                      <span className="font-medium text-ink-muted">{thread.name}</span>
                    </div>
                    {msgText && (
                      <div className="flex items-center gap-0.5 opacity-0 transition-opacity group-hover/msg:opacity-100 focus-within:opacity-100">
                        <button
                          type="button"
                          data-testid="msg-quote-btn"
                          title="引用到输入框"
                          onClick={() => handleQuoteMessage(thread.name, msgText)}
                          className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-2xs text-ink-muted transition-colors hover:bg-tile-hover hover:text-ink"
                        >
                          <Quote className="h-3 w-3" />
                          <span>引用</span>
                        </button>
                        <button
                          type="button"
                          data-testid="msg-copy-btn"
                          title="复制回复"
                          onClick={() => copyTranscriptText(msgText)}
                          className="inline-flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition-colors hover:bg-tile-hover hover:text-ink"
                        >
                          <Copy className="h-3 w-3" />
                        </button>
                      </div>
                    )}
                  </div>
                  <div className="text-[14.5px] leading-[1.7] text-ink">
                    <MarkdownText>{msgText}</MarkdownText>
                  </div>
                </div>
              );
            }

            if (item.kind === "error") {
              return (
                <div
                  key={item.key}
                  className="flex items-start gap-2 rounded-lg bg-danger-soft px-3.5 py-2.5 text-xs text-danger"
                >
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span className="whitespace-pre-wrap">
                    {item.text ?? JSON.stringify(item.payload)}
                  </span>
                </div>
              );
            }

            if (
              item.kind === "approval" &&
              (item.payload.phase === "auto_approved" || Boolean(item.payload.autoApproved))
            ) {
              return (
                <div
                  key={item.key}
                  className="inline-flex items-center gap-1.5 rounded-md bg-info-soft/60 px-2 py-0.5 text-2xs text-info"
                >
                  <Zap className="h-3 w-3" />
                  <span>Auto 自动放行</span>
                </div>
              );
            }

            if (item.kind === "status") {
              if (
                item.payload.phase === "checkpoint" ||
                item.payload.phase === "plan" ||
                item.payload.status === "completed"
              ) {
                if (
                  item.payload.status === "completed" &&
                  item.payload.structuredOutput !== undefined &&
                  item.payload.structuredOutput !== null
                ) {
                  return <StructuredOutputCard key={item.key} value={item.payload.structuredOutput} />;
                }
                return null;
              }
              const label =
                item.text ??
                (item.payload.phase === "checkpoint_restored"
                  ? `已回滚到快照 #${String(item.payload.checkpointId ?? "")}`
                  : typeof item.payload.status === "string"
                    ? item.payload.status
                    : null);
              if (!label) return null;
              return (
                <div key={item.key} className="font-mono text-2xs text-ink-faint">
                  {label}
                </div>
              );
            }

            return null;
          })}

          <LiveStreamTail
            threadId={thread.id}
            threadName={thread.name}
            runtime={thread.runtime}
            lastPersistedSeq={lastPersistedSeq}
            autoScroll={autoScroll}
            scrollEndRef={scrollEndRef}
          />

          {isBusy && (
            <div className="flex items-center gap-2 text-xs text-ink-muted">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-accent" />
              <span>执行中</span>
              <span className="smooth-caret" />
            </div>
          )}

          {timeline.length === 0 && runs.length > 0 && (
            <div className="text-center text-2xs text-ink-faint">
              共 {runs.length} 次历史执行记录
            </div>
          )}

          <div ref={scrollEndRef} />
        </div>

        {!autoScroll && (timeline.length > 0 || transcriptItems.length > 0) && (
          <div className="pointer-events-none sticky bottom-3 z-10 flex justify-center">
            <button
              type="button"
              data-testid="timeline-jump-latest-btn"
              aria-label="跳到最新"
              onClick={jumpToLatest}
              className="cfx-glass-overlay pointer-events-auto inline-flex h-8 w-8 items-center justify-center rounded-full border border-line-strong/80 text-ink-muted shadow-raised transition-colors hover:bg-tile-hover hover:text-ink"
            >
              <ArrowDown className="h-4 w-4" />
            </button>
          </div>
        )}
      </div>

      <PeerReplyDock
        threadId={threadId}
        peerCalls={peerCalls}
        allThreads={allThreads}
        canInjectDirect={Boolean(thread && thread.kind === "managed" && !composerLocked)}
        onInjectDirect={handleInjectPeerReplyDirect}
        onFillComposer={handleFillPeerReply}
        onSelectThread={onSelectThread}
        onOpenGraph={onOpenGraph}
        onApproveCall={handleApprovePeerCall}
        onHangupCall={handleHangupPeerCall}
      />
      </div>

      {sessionLocked && thread && (
        <div
          data-testid="session-lock-banner"
          className="shrink-0 border-t border-line/70 bg-paper/90 px-4 py-1.5 lg:px-8"
        >
          <div className="mx-auto flex max-w-[760px] items-center gap-2">
            <Lock
              className={`h-3 w-3 shrink-0 ${
                thread.lock?.reason === "remote_disconnected" ? "text-warning" : "text-ink-faint"
              }`}
            />
            <span className="min-w-0 flex-1 truncate text-2xs text-ink-muted">
              {thread.lock?.reason === "remote_disconnected"
                ? "远程节点已断线，当前为只读锁定"
                : thread.lock?.reason === "waiting_user_input"
                  ? `${thread.lock?.host || thread.host} 上等待你的选项/输入（已锁定）`
                  : `${thread.lock?.host || thread.host} 上运行中（已锁定）`}
              {thread.lock?.source && (
                <span className="ml-1.5 rounded bg-tile px-1.5 py-0.5 font-mono text-2xs text-ink-faint">
                  {LOCK_SOURCE_LABELS[thread.lock.source] ?? thread.lock.source}
                </span>
              )}
            </span>
            {thread.lock?.reason !== "remote_disconnected" && (
              <button
                type="button"
                data-testid="lock-worktree-fork-btn"
                disabled={sending}
                onClick={() => void handleWorktreeFork()}
                className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full border border-line/70 bg-elev/80 px-2 text-2xs font-medium text-ink-muted transition-colors hover:bg-tile-hover hover:text-ink disabled:opacity-50"
              >
                <GitBranch className="h-3 w-3" />
                Worktree 分叉
              </button>
            )}
          </div>
        </div>
      )}

      {pendingChoiceApprovals.length > 0 && (
        <div
          data-testid="workbench-choice-dock"
          className="shrink-0 border-t border-accent/30 bg-elev/70 px-5 py-3 lg:px-8"
        >
          <div className="mx-auto max-w-[840px] space-y-2.5">
            {pendingChoiceApprovals.map((ap) => (
              <ApprovalCard
                key={ap.id}
                approval={ap}
                variant="dock"
                enableShortcuts={!hidden}
                onResolve={onResolveApproval}
              />
            ))}
          </div>
        </div>
      )}

      {pendingElicitations.length > 0 && (
        <div
          data-testid="workbench-elicitation-dock"
          className="shrink-0 border-t border-accent/30 bg-elev/70 px-5 py-3 lg:px-8"
        >
          <div className="mx-auto max-w-[840px] space-y-2.5">
            {pendingElicitations.map((el) => (
              <ElicitationCard
                key={el.request_id}
                threadId={threadId}
                elicitation={el}
                onResolved={() => void qc.invalidateQueries({ queryKey: ["thread-detail", threadId] })}
              />
            ))}
          </div>
        </div>
      )}

      <LiveActivityDock
        key={`dock-${thread.id}`}
        threadId={thread.id}
        events={events}
        transcriptItems={transcriptItems}
        runs={runs}
        isBusy={isBusy}
        sessionLocked={sessionLocked}
        threadLive={thread.live === true}
        backgroundTasks={detailQuery.data?.background_tasks}
        onStopTask={thread.kind === "managed" ? handleStopTask : undefined}
        runtime={thread.runtime}
        onBackgroundTasks={
          thread.kind === "managed" && thread.runtime === "claude" && thread.live === true
            ? handleBackgroundTasks
            : undefined
        }
      />

      <div className="cfx-skin-composer-dock shrink-0 bg-surface px-4 pb-4 pt-2 lg:px-8">
        <div className="mx-auto max-w-[760px]">
          {composerTopSlot}

          {pendingActionApprovals.length > 0 && (
            <div data-testid="workbench-approval-dock" className="mb-2 space-y-1.5">
              {pendingActionApprovals.map((ap) => (
                <ApprovalCard
                  key={ap.id}
                  approval={ap}
                  variant="row"
                  onResolve={onResolveApproval}
                />
              ))}
            </div>
          )}
          {promptSuggestion && !composerLocked && (
            <div className="mb-1.5 flex items-center gap-1.5" data-testid="prompt-suggestion-row">
              <button
                type="button"
                data-testid="prompt-suggestion-pill"
                title="点击填入输入框后可直接编辑发送"
                onClick={() => {
                  setPrompt(promptSuggestion);
                  textareaRef.current?.focus();
                }}
                className="inline-flex max-w-full items-center gap-1.5 truncate rounded-full border border-accent/35 bg-accent-soft/60 px-2.5 py-1 text-left text-2xs text-ink-muted transition-colors hover:bg-accent-soft hover:text-ink"
              >
                <Sparkles className="h-3 w-3 shrink-0 text-accent" />
                <span className="truncate">{promptSuggestion}</span>
              </button>
            </div>
          )}
          {slashQuery !== null && slashMatches.length > 0 && (
            <div
              ref={slashPopoverRef}
              data-testid="slash-command-popover"
              className="cfx-glass mb-1.5 max-h-56 overflow-y-auto overscroll-contain rounded-lg border border-line-strong p-1"
            >
              {slashMatches.map((cmd, idx) => (
                <button
                  key={`${cmd.source}-${cmd.name}`}
                  type="button"
                  data-testid={`slash-cmd-option-${cmd.name}`}
                  data-active={idx === slashActiveIdx ? "true" : undefined}
                  onClick={() => insertSlashCommand(cmd)}
                  className={`flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors ${
                    idx === slashActiveIdx
                      ? "bg-tile-active text-ink"
                      : "text-ink-muted hover:bg-tile-hover hover:text-ink"
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 font-mono">
                      <span className="font-semibold text-ink">
                        {thread.runtime === "codex" && cmd.source === "skill" && cmd.skill_path
                          ? `$${cmd.name}`
                          : `/${cmd.name}`}
                      </span>
                      {cmd.argument_hint && (
                        <span className="text-2xs text-ink-faint">{cmd.argument_hint}</span>
                      )}
                    </div>
                    <div className="truncate text-2xs text-ink-faint">{cmd.description}</div>
                  </div>
                  <span
                    className={`shrink-0 rounded px-1.5 py-0.2 font-mono text-2xs ${
                      cmd.source === "host"
                        ? "bg-accent-soft text-accent"
                        : cmd.source === "skill"
                          ? "bg-info-soft text-info"
                          : cmd.source === "plugin"
                            ? "bg-success-soft text-success"
                            : "bg-elev text-ink-muted"
                    }`}
                  >
                    {cmd.source === "host"
                      ? "Conflux"
                      : cmd.source === "skill"
                        ? cmd.scope === "project"
                          ? "项目 Skill"
                          : "Skill"
                        : cmd.source === "plugin"
                          ? "插件"
                          : "原生"}
                  </span>
                </button>
              ))}
            </div>
          )}

          {dollarSkillQuery !== null && dollarSkillMatches.length > 0 && (
            <div
              ref={dollarSkillPopoverRef}
              data-testid="codex-skill-popover"
              className="cfx-glass mb-1.5 max-h-56 overflow-y-auto overscroll-contain rounded-lg border border-line-strong p-1"
            >
              {dollarSkillMatches.map((skill, idx) => (
                <button
                  key={`${skill.name}-${skill.path}`}
                  type="button"
                  data-testid={`codex-skill-option-${skill.name}`}
                  data-active={idx === dollarSkillActiveIdx ? "true" : undefined}
                  onClick={() => insertDollarSkill(skill.name)}
                  className={`flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors ${
                    idx === dollarSkillActiveIdx
                      ? "bg-tile-active text-ink"
                      : "text-ink-muted hover:bg-tile-hover hover:text-ink"
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 font-mono">
                      <span className="font-semibold text-ink">${skill.name}</span>
                    </div>
                    <div className="truncate text-2xs text-ink-faint">{skill.description}</div>
                  </div>
                  <span className="shrink-0 rounded bg-info-soft px-1.5 py-0.2 font-mono text-2xs text-info">
                    {skill.scope === "project" ? "项目 Skill" : "Skill"}
                  </span>
                </button>
              ))}
            </div>
          )}

          {atQuery !== null && atItems.length > 0 && (
            <div
              ref={atPopoverRef}
              data-testid="at-file-popover"
              className="cfx-glass mb-1.5 max-h-56 overflow-y-auto overscroll-contain rounded-lg border border-line-strong p-1"
            >
              {atPeerMatches.length > 0 && (
                <div>
                  <div className="px-2 py-1 text-2xs font-semibold text-ink-faint">
                    在线 Agent（直连建边）
                  </div>
                  {atPeerMatches.map((peer, idx) => {
                    const isRemote = Boolean(peer.remote_node_id || peer.id.startsWith("remote::"));
                    const active = idx === atActiveIdx;
                    return (
                      <button
                        key={peer.id}
                        type="button"
                        data-testid={`at-peer-option-${peer.id}`}
                        data-active={active ? "true" : undefined}
                        onClick={() => selectAtPeer(peer)}
                        className={`flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors ${
                          active ? "bg-tile-active text-ink" : "text-ink-muted hover:bg-tile-hover hover:text-ink"
                        }`}
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <RuntimeGlyph runtime={peer.runtime} size={13} className="shrink-0" />
                          <span className="truncate font-medium text-ink">@{peer.name}</span>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          {peer.incoming_call_mode === "dnd" && (
                            <span className="rounded bg-danger-soft px-1.5 py-0.2 text-2xs text-danger">
                              免打扰
                            </span>
                          )}
                          {peer.incoming_call_mode === "ask" && (
                            <span className="rounded bg-warning-soft px-1.5 py-0.2 text-2xs text-warning">
                              需放行
                            </span>
                          )}
                          <span
                            className={`rounded px-1.5 py-0.2 font-mono text-2xs ${
                              isRemote ? "bg-info-soft text-info" : "bg-tile text-ink-faint"
                            }`}
                          >
                            {isRemote ? `远程 · ${peer.host}` : "本机"}
                          </span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}

              {atMatches.length > 0 && (
                <div className={atPeerMatches.length > 0 ? "mt-1 border-t border-line pt-1" : ""}>
                  {atPeerMatches.length > 0 && (
                    <div className="px-2 py-1 text-2xs font-semibold text-ink-faint">项目文件</div>
                  )}
                  {atMatches.map((file, idx) => {
                    const globalIdx = atPeerMatches.length + idx;
                    const active = globalIdx === atActiveIdx;
                    return (
                      <button
                        key={file.path}
                        type="button"
                        data-testid={`at-file-option-${idx}`}
                        data-active={active ? "true" : undefined}
                        onClick={() => insertAtFile(file.path)}
                        className={`flex w-full items-center gap-2 rounded-md px-2 py-1 text-left font-mono text-xs transition-colors ${
                          active
                            ? "bg-tile-active text-ink"
                            : "text-ink-muted hover:bg-tile-hover"
                        }`}
                      >
                        <FileCode2 className="h-3.5 w-3.5 shrink-0 text-ink-faint" />
                        <span className="truncate">{file.path}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {supportsComposerControls && (() => {
            const has1m = Boolean(thread.sdk_config?.betas?.includes("context-1m-2025-08-07"));
            const extraDirCount = thread.additional_dirs?.length ?? 0;
            const showStrip =
              has1m ||
              thread.sandbox_enabled === true ||
              extraDirCount > 0 ||
              Boolean(thread.tag) ||
              thread.archived === true ||
              (thread.runtime === "claude" && (managedLive || Boolean(thread.provider_thread_id)));
            if (!showStrip) return null;
            return (
              <div
                data-testid="composer-status-strip"
                className="mb-1.5 flex flex-wrap items-center gap-1.5 px-1 text-2xs"
              >
                {has1m && (
                  <button
                    type="button"
                    data-testid="status-chip-1m"
                    onClick={() => openControlHub("tuning")}
                    className="inline-flex h-5 items-center rounded-full bg-accent/15 px-2 font-mono font-semibold text-accent hover:bg-accent/25"
                  >
                    1M
                  </button>
                )}
                {thread.sandbox_enabled === true && (
                  <span
                    data-testid="status-chip-sandbox"
                    className="inline-flex h-5 items-center gap-1 rounded-full bg-success-soft/75 px-2 font-medium text-success"
                  >
                    <Shield className="h-2.5 w-2.5" />
                    沙箱
                  </span>
                )}
                {extraDirCount > 0 && (
                  <button
                    type="button"
                    data-testid="status-chip-dirs"
                    onClick={() => openControlHub("dirs")}
                    className="inline-flex h-5 items-center rounded-full border border-line bg-elev px-2 text-ink-muted hover:text-ink"
                  >
                    +{extraDirCount} 目录
                  </button>
                )}
                {thread.tag && (
                  <button
                    type="button"
                    data-testid="status-chip-tag"
                    onClick={() => openControlHub("session")}
                    className="inline-flex h-5 max-w-36 items-center truncate rounded-full bg-info-soft/75 px-2 text-info hover:bg-info-soft"
                  >
                    #{thread.tag}
                  </button>
                )}
                {thread.archived === true && (
                  <button
                    type="button"
                    data-testid="status-chip-archived"
                    onClick={() => openControlHub("session")}
                    className="inline-flex h-5 items-center rounded-full bg-warning-soft/75 px-2 text-warning"
                  >
                    已归档
                  </button>
                )}
                {thread.runtime === "claude" && (
                  <SubagentsPopover
                    key={`subs-${thread.id}`}
                    threadId={thread.id}
                    enabled={managedLive || Boolean(thread.provider_thread_id)}
                    live={managedLive}
                  />
                )}
              </div>
            );
          })()}

          <div
            data-testid="composer-card"
            data-mode={currentMode}
            data-expanded={composerExpanded ? "true" : "false"}
            onDragOver={(e) => {
              if (!canAttach || composerLocked || sending || !hasFileDrag(e)) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = "copy";
              setDragActive(true);
            }}
            onDragLeave={(e) => {
              if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
              setDragActive(false);
            }}
            onDrop={(e) => {
              if (!canAttach || composerLocked || sending) return;
              e.preventDefault();
              setDragActive(false);
              addAttachmentFiles(Array.from(e.dataTransfer?.files ?? []));
            }}
            className={`cfx-skin-composer rounded-[22px] border bg-elev/90 shadow-raised transition-[border-color,background-color,box-shadow] duration-150 ease-out focus-within:bg-elev focus-within:ring-2 ${
              dragActive
                ? "border-accent focus-within:border-accent focus-within:ring-accent/15"
                : isPlanMode
                  ? "border-info/55 focus-within:border-info/80 focus-within:ring-info/15"
                  : "border-line-strong/75 focus-within:border-ink/25 focus-within:ring-ink/10"
            }`}
          >
            {quotedMessage && (
              <div
                data-testid="composer-quote-lip"
                className="flex items-center gap-2 border-b border-line/70 px-3.5 py-2 text-2xs text-ink-muted"
              >
                <Quote className="h-3 w-3 shrink-0 text-accent" />
                <span className="min-w-0 flex-1 truncate">{quotedMessage.excerpt}</span>
                <button
                  type="button"
                  aria-label="移除引用"
                  data-testid="composer-quote-clear"
                  onClick={() => setQuotedMessage(null)}
                  className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-ink-faint transition-colors hover:bg-tile-hover hover:text-ink"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            )}
            {dragActive && (
              <div
                data-testid="composer-drop-hint"
                className="px-4 pt-3 text-2xs font-medium text-accent"
              >
                松开鼠标，把图片附加到这条消息
              </div>
            )}
            {canAttach && (
              <AttachmentStrip items={pendingAttachments} onRemove={removeAttachment} />
            )}
            {pastedTexts.length > 0 && (
              <div
                data-testid="composer-pasted-strip"
                className="flex flex-wrap items-center gap-1.5 px-3.5 pt-2.5"
              >
                {pastedTexts.map((chip) => (
                  <div
                    key={chip.id}
                    data-testid={`pasted-chip-${chip.id}`}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-line-strong bg-surface px-2 py-1 text-2xs text-ink"
                  >
                    <FileCode2 className="h-3 w-3 shrink-0 text-accent" />
                    <span className="font-mono font-medium">{chip.label}</span>
                    <span className="font-mono text-ink-faint">
                      {chip.bytes >= 1024 ? `${(chip.bytes / 1024).toFixed(1)} KB` : `${chip.bytes} B`} · {chip.lines} 行
                    </span>
                    <button
                      type="button"
                      data-testid={`pasted-expand-${chip.id}`}
                      onClick={() => {
                        setPrompt((prev) => (prev ? `${prev}\n${chip.content}` : chip.content));
                        setPastedTexts((prev) => prev.filter((x) => x.id !== chip.id));
                      }}
                      className="rounded px-1 text-ink-muted hover:bg-tile-hover hover:text-ink"
                    >
                      展开
                    </button>
                    <button
                      type="button"
                      aria-label={`移除 ${chip.label}`}
                      data-testid={`pasted-remove-${chip.id}`}
                      onClick={() => setPastedTexts((prev) => prev.filter((x) => x.id !== chip.id))}
                      className="text-ink-faint hover:text-danger"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                ))}
              </div>
            )}
            {peerTarget && (
              <div
                data-testid="composer-peer-target-chip"
                className="flex flex-wrap items-center justify-between gap-2 border-b border-line/70 px-3.5 py-2 text-2xs"
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  <RuntimeGlyph runtime={peerTarget.runtime} size={13} className="shrink-0 text-info" />
                  <span className="truncate font-semibold text-ink">直连 @{peerTarget.name}</span>
                  <span
                    className={`shrink-0 rounded px-1.5 py-0.2 font-mono text-2xs ${
                      peerTarget.remote_node_id || peerTarget.id.startsWith("remote::")
                        ? "bg-info-soft text-info"
                        : "bg-tile text-ink-faint"
                    }`}
                  >
                    {peerTarget.remote_node_id || peerTarget.id.startsWith("remote::")
                      ? `远程 · ${peerTarget.host}`
                      : "本机"}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    data-testid="composer-peer-diff-toggle"
                    aria-pressed={attachPeerDiff}
                    onClick={() => setAttachPeerDiff((v) => !v)}
                    className={`inline-flex h-5 items-center gap-1 rounded-full px-2 font-medium transition-colors ${
                      attachPeerDiff
                        ? "bg-info-soft text-info"
                        : "bg-tile text-ink-muted hover:bg-tile-hover hover:text-ink"
                    }`}
                  >
                    <GitBranch className="h-2.5 w-2.5" />
                    <span>{attachPeerDiff ? "已附带 Diff" : "附带 Diff"}</span>
                  </button>
                  <button
                    type="button"
                    aria-label="取消直连同伴"
                    data-testid="composer-peer-target-clear"
                    onClick={() => {
                      setPeerTargetId(null);
                      setAttachPeerDiff(false);
                    }}
                    className="rounded p-0.5 text-ink-faint transition-colors hover:bg-tile-hover hover:text-ink"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              </div>
            )}
            <div className="relative">
            <textarea
              ref={textareaRef}
              aria-label="编码指令输入框"
              data-testid="workbench-composer-input"
              rows={composerExpanded ? 8 : 2}
              value={prompt}
              disabled={composerLocked}
              onChange={(e) => handlePromptChange(e.target.value)}
              onPaste={(e) => {
                if (composerLocked || sending) return;
                if (canAttach) {
                  const files = Array.from(e.clipboardData?.files ?? []).filter((file) =>
                    imageMimeForFile(file),
                  );
                  if (files.length > 0) {
                    addAttachmentFiles(files);
                    if (!e.clipboardData.getData("text/plain")) e.preventDefault();
                    return;
                  }
                }
                const pasted = e.clipboardData?.getData("text/plain") ?? "";
                const byteLen = new TextEncoder().encode(pasted).length;
                const lineCount = pasted ? pasted.split(/\r?\n/).length : 0;
                if (byteLen >= 16_384 || lineCount >= 300) {
                  e.preventDefault();
                  setPastedTexts((prev) => [
                    ...prev,
                    {
                      id: `paste-${Date.now()}-${prev.length + 1}`,
                      label: `pasted-${prev.length + 1}.txt`,
                      content: pasted,
                      bytes: byteLen,
                      lines: lineCount,
                    },
                  ]);
                }
              }}
              onKeyDown={(e) => {
                if (slashQuery !== null && slashMatches.length > 0) {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    setSlashActiveIdx((i) => (i + 1) % slashMatches.length);
                    return;
                  }
                  if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setSlashActiveIdx((i) => (i - 1 + slashMatches.length) % slashMatches.length);
                    return;
                  }
                  if (e.key === "Enter" || e.key === "Tab") {
                    e.preventDefault();
                    const picked = slashMatches[Math.min(slashActiveIdx, slashMatches.length - 1)];
                    if (picked) insertSlashCommand(picked);
                    return;
                  }
                  if (e.key === "Escape") {
                    setSlashQuery(null);
                    return;
                  }
                }
                if (dollarSkillQuery !== null && dollarSkillMatches.length > 0) {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    setDollarSkillActiveIdx((i) => (i + 1) % dollarSkillMatches.length);
                    return;
                  }
                  if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setDollarSkillActiveIdx(
                      (i) => (i - 1 + dollarSkillMatches.length) % dollarSkillMatches.length,
                    );
                    return;
                  }
                  if (e.key === "Enter" || e.key === "Tab") {
                    e.preventDefault();
                    const picked =
                      dollarSkillMatches[Math.min(dollarSkillActiveIdx, dollarSkillMatches.length - 1)];
                    if (picked) insertDollarSkill(picked.name);
                    return;
                  }
                  if (e.key === "Escape") {
                    setDollarSkillQuery(null);
                    return;
                  }
                }
                if (atQuery !== null && atItems.length > 0) {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    setAtActiveIdx((i) => (i + 1) % atItems.length);
                    return;
                  }
                  if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setAtActiveIdx((i) => (i - 1 + atItems.length) % atItems.length);
                    return;
                  }
                  if (e.key === "Enter" || e.key === "Tab") {
                    e.preventDefault();
                    const picked = atItems[Math.min(atActiveIdx, atItems.length - 1)];
                    if (picked?.kind === "peer") {
                      selectAtPeer(picked.peer);
                    } else if (picked?.kind === "file") {
                      insertAtFile(picked.file.path);
                    }
                    return;
                  }
                  if (e.key === "Escape") {
                    setAtQuery(null);
                    return;
                  }
                }
                if (e.key === "Tab" && e.shiftKey && supportsComposerControls && planModeEntry) {
                  e.preventDefault();
                  const nextMode = isPlanMode ? nonPlanDefaultMode : planModeEntry.id;
                  void handleApprovalModeToggle(nextMode as ApprovalMode);
                  return;
                }
                if (!prompt && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
                  e.preventDefault();
                  scrollTimelineBy(e.key === "ArrowDown" ? 80 : -80);
                  return;
                }
                if (composerExpanded) {
                  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                    e.preventDefault();
                    void handleSend(isBusy && thread.supports_steer ? "steer" : "queue");
                  }
                  return;
                }
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void handleSend(isBusy && thread.supports_steer ? "steer" : "queue");
                }
              }}
              placeholder={
                composerLocked
                  ? "会话运行中已锁定…"
                  : peerTarget
                    ? `给 @${peerTarget.name} 发消息…`
                    : isBusy
                      ? "输入纠偏或排队消息…"
                      : "输入消息…"
              }
              className={`w-full resize-none bg-transparent pl-4 pr-10 pt-3.5 pb-1.5 text-[14px] leading-relaxed text-ink placeholder:text-ink-faint focus:outline-none ${
                composerExpanded ? "min-h-[200px]" : ""
              }`}
            />
            <button
              type="button"
              data-testid="composer-expand-btn"
              aria-pressed={composerExpanded}
              aria-label={composerExpanded ? "收起输入框" : "展开输入框"}
              title={composerExpanded ? "收起输入框（Enter 发送）" : "展开输入框（Ctrl/⌘+Enter 发送）"}
              onClick={() => {
                setComposerExpanded((v) => !v);
                textareaRef.current?.focus();
              }}
              className="absolute right-2.5 top-2.5 inline-flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition-colors hover:bg-tile-hover hover:text-ink"
            >
              {composerExpanded ? (
                <Minimize2 className="h-3.5 w-3.5" />
              ) : (
                <Maximize2 className="h-3.5 w-3.5" />
              )}
            </button>
            </div>
            <div className="flex flex-nowrap items-center justify-between gap-2 px-3 pb-2.5 pt-1">
              <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
                {canAttach && (
                  <>
                    <input
                      ref={attachInputRef}
                      type="file"
                      accept="image/png,image/jpeg,image/webp,image/gif"
                      multiple
                      data-testid="composer-attach-input"
                      className="hidden"
                      onChange={(e) => {
                        addAttachmentFiles(Array.from(e.target.files ?? []));
                        e.target.value = "";
                      }}
                    />
                    <HoverTooltip label="附加图片" detail="粘贴、拖入或选择（最多 4 张）" align="left">
                      <button
                        type="button"
                        data-testid="composer-attach-btn"
                        aria-label="附加图片"
                        disabled={composerLocked || sending}
                        onClick={() => attachInputRef.current?.click()}
                        className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-muted transition-colors hover:bg-tile-hover hover:text-ink disabled:opacity-45"
                      >
                        <Paperclip className="h-3.5 w-3.5" />
                      </button>
                    </HoverTooltip>
                  </>
                )}
                {supportsComposerControls && models.length > 0 && (() => {
                  const fallbackDefaultEffort =
                    detailQuery.data?.active_effort ?? probe?.default_effort ?? null;
                  const toOption = (m: string) => {
                    const opt = modelOptionById.get(m);
                    return {
                      value: m,
                      label: opt?.name ?? m,
                      efforts: opt?.efforts,
                      defaultEffort: opt?.default_effort ?? fallbackDefaultEffort,
                    };
                  };
                  const items = [
                    ...(!models.includes(effectiveModelId) && effectiveModelId
                      ? [toOption(effectiveModelId)]
                      : []),
                    ...models.map(toOption),
                  ];
                  return (
                    <ModelEffortSelect
                      buttonRef={modelSelectRef}
                      testId="workbench-model-select"
                      ariaLabel="切换模型与思考强度"
                      icon={<Cpu className="h-3.5 w-3.5" />}
                      options={items}
                      modelValue={effectiveModelId}
                      effortValue={effectiveEffort}
                      onChange={(nextBase, nextEffort) => {
                        void handleModelSwitch(joinModelEffort(nextBase, nextEffort));
                      }}
                    />
                  );
                })()}

                {supportsComposerControls && (
                  <span data-testid="approval-mode-toggle" className="inline-flex">
                    <PillSelect
                      testId="workbench-mode-select"
                      ariaLabel="执行权限模式"
                      tone={isElevatedMode ? "warning" : "default"}
                      icon={
                        isElevatedMode ? (
                          <Zap className="h-3.5 w-3.5" />
                        ) : (
                          <Shield className="h-3.5 w-3.5" />
                        )
                      }
                      options={runtimeModes.map((m) => ({
                        value: m.id,
                        label: m.name,
                        description: m.description,
                      }))}
                      value={currentMode}
                      onChange={(nextMode) => void handleApprovalModeToggle(nextMode as ApprovalMode)}
                    />
                  </span>
                )}

                {externalTerminalBusy ? (
                  <>
                    <span
                      data-testid="workbench-external-running"
                      className="shrink-0 text-2xs text-ink-faint"
                    >
                      外部终端运行中
                    </span>
                    <button
                      type="button"
                      data-testid="workbench-takeover-external-btn"
                      aria-label="接管到 Conflux"
                      title="把该会话接管为 Conflux 托管会话继续"
                      disabled={sending}
                      onClick={() => void handleTakeoverExternal()}
                      className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full border border-line/70 bg-elev/80 px-2 text-2xs font-medium text-ink-muted transition-colors hover:bg-tile-hover hover:text-ink disabled:opacity-50"
                    >
                      <Import className="h-3 w-3" />
                      接管到 Conflux
                    </button>
                  </>
                ) : thread.kind === "external" &&
                  thread.origin !== "observed" &&
                  thread.origin !== "hook_mcp" ? (
                  <span className="text-2xs text-ink-faint">外部终端（审批在本地终端完成）</span>
                ) : null}
              </div>

              <div className="flex shrink-0 items-center gap-1">
                {supportsComposerControls && (
                  <div className="flex items-center gap-0.5">
                    <ContextUsagePopover
                      key={`ctx-${thread.id}`}
                      threadId={thread.id}
                      enabled={supportsComposerControls}
                      live={managedLive}
                      canActivate={thread.kind === "managed" && !managedLive}
                      onActivate={async () => {
                        await api.resumeThread(thread.id);
                        await qc.invalidateQueries({ queryKey: ["thread-detail", thread.id] });
                        await qc.invalidateQueries({ queryKey: ["workspace-tree"] });
                      }}
                      runtime={thread.runtime}
                      compactDisabled={isBusy}
                    />
                    <RuntimeMcpPopover
                      key={`mcp-${thread.id}`}
                      threadId={thread.id}
                      enabled={supportsComposerControls}
                      live={managedLive}
                      canActivate={thread.kind === "managed" && !managedLive}
                      onActivate={async () => {
                        await api.resumeThread(thread.id);
                        await qc.invalidateQueries({ queryKey: ["thread-detail", thread.id] });
                        await qc.invalidateQueries({ queryKey: ["workspace-tree"] });
                        await qc.invalidateQueries({ queryKey: ["thread-mcp-servers", thread.id] });
                      }}
                      runtime={thread.runtime}
                    />
                    <ComposerControlHub
                      key={`hub-${thread.id}`}
                      thread={thread}
                      live={managedLive}
                      canActivate={thread.kind === "managed" && !managedLive}
                      onActivate={async () => {
                        await api.resumeThread(thread.id);
                        await qc.invalidateQueries({ queryKey: ["thread-detail", thread.id] });
                        await qc.invalidateQueries({ queryKey: ["workspace-tree"] });
                      }}
                      onSelectThread={onSelectThread}
                      openRequest={hubOpenReq}
                    />
                  </div>
                )}

                {(() => {
                  const hasDraft = Boolean(prompt.trim() || pastedTexts.length > 0 || pendingAttachments.length > 0);
                  if (isBusy && thread.kind === "managed" && !hasDraft) {
                    return (
                      <HoverTooltip label="中断当前轮次" detail="停止生成" align="right">
                        <button
                          type="button"
                          data-testid="composer-interrupt-btn"
                          aria-label="中断"
                          onClick={() => void handleInterrupt()}
                          className="cfx-tactile-primary inline-flex h-8 w-8 items-center justify-center rounded-full bg-danger text-on-accent transition-[transform,opacity,background-color] duration-150 hover:opacity-90"
                        >
                          <Square className="h-3.5 w-3.5 fill-current" />
                        </button>
                      </HoverTooltip>
                    );
                  }
                  return (
                    <>
                      {isBusy && thread.kind === "managed" && (
                        <HoverTooltip label="中断当前轮次" align="right">
                          <button
                            type="button"
                            data-testid="composer-interrupt-btn"
                            aria-label="中断"
                            onClick={() => void handleInterrupt()}
                            className="inline-flex h-7 w-7 items-center justify-center rounded-full text-danger transition-colors hover:bg-danger-soft"
                          >
                            <Square className="h-3 w-3 fill-current" />
                          </button>
                        </HoverTooltip>
                      )}
                      <HoverTooltip
                        label={
                          composerLocked
                            ? "会话执行中已锁定"
                            : peerTarget
                              ? `直连发送给 @${peerTarget.name}`
                              : isBusy && thread.supports_steer
                                ? "Steer 插话引导"
                                : isBusy
                                  ? "加入下一轮队列"
                                  : "发送消息"
                        }
                        detail={composerLocked ? undefined : "Enter 发送 · Shift+Enter 换行"}
                        align="right"
                        disabled={composerLocked || sending || !hasDraft}
                      >
                        <button
                          type="button"
                          disabled={composerLocked || sending || !hasDraft}
                          data-testid="composer-send-btn"
                          aria-label={
                            composerLocked
                              ? "已锁定"
                              : peerTarget
                                ? `发送给 ${peerTarget.name}`
                                : isBusy
                                  ? "排队"
                                  : "发送"
                          }
                          onClick={() => void handleSend(isBusy && thread.supports_steer ? "steer" : "queue")}
                          className={`cfx-tactile-primary inline-flex h-8 w-8 items-center justify-center rounded-full transition-[transform,opacity,background-color] duration-150 disabled:opacity-30 ${
                            peerTarget
                              ? "bg-info text-on-accent hover:opacity-90"
                              : isBusy && thread.supports_steer
                                ? "bg-warning text-on-accent hover:opacity-90"
                                : "bg-accent text-on-accent hover:bg-accent-deep"
                          }`}
                        >
                          {composerLocked ? (
                            <Lock className="h-3.5 w-3.5" />
                          ) : (
                            <ArrowUp className="h-4 w-4 stroke-[2.25]" />
                          )}
                        </button>
                      </HoverTooltip>
                    </>
                  );
                })()}
              </div>
            </div>
          </div>
        </div>
      </div>
      </div>

      <ModalShell
        open={forkModalOpen}
        onClose={() => onSetForkModalOpen(false)}
        testId="fork-handoff-modal"
        ariaLabel="切换引擎继续"
        panelClassName="w-full max-w-md rounded-xl p-4"
      >
            <div className="flex items-center justify-between">
              <h3 className="text-[13.5px] font-semibold text-ink">切换引擎继续</h3>
              <button
                type="button"
                aria-label="关闭"
                onClick={() => onSetForkModalOpen(false)}
                className="rounded-md p-1 text-ink-muted hover:bg-tile-hover"
              >
                <X aria-hidden="true" className="h-4 w-4" />
              </button>
            </div>
            <p className="mt-1.5 text-xs text-ink-muted">
              停止 <span className="font-medium text-ink">{thread.name}</span>，带上下文在同目录启动目标引擎。
            </p>
            <form onSubmit={(e) => void handleForkSubmit(e)} className="mt-3.5 space-y-3">
              <div className={`grid gap-1.5 ${forkChoices.length === 4 ? "grid-cols-4" : "grid-cols-3"}`}>
                {forkChoices.map((rid) => (
                  <button
                    key={rid}
                    type="button"
                    onClick={() => {
                      setForkRuntime(rid);
                      setForkModel("");
                    }}
                    className={`flex flex-col items-center gap-1 rounded-lg border py-2 text-2xs font-medium transition-colors ${
                      forkRuntime === rid
                        ? "border-accent bg-accent-soft text-accent"
                        : "border-line bg-paper/60 text-ink-muted hover:bg-tile-hover"
                    }`}
                  >
                    <RuntimeGlyph runtime={rid} size={14} />
                    {rid}
                  </button>
                ))}
              </div>

              {(forkProbe?.models?.length ?? 0) > 0 && (() => {
                const forkOpts = new Map((forkProbe?.model_options ?? []).map((o) => [o.id, o]));
                const parsedFork = splitModelEffort(forkModel);
                const forkBaseValue =
                  parsedFork.model || forkProbe?.default_model || forkProbe?.models[0] || "";
                const forkOpt = forkBaseValue ? forkOpts.get(forkBaseValue) : undefined;
                const forkEfforts = forkOpt?.efforts ?? [];
                const forkDefaultEffort =
                  forkOpt?.default_effort ?? forkProbe?.default_effort ?? null;
                const forkEffortValue =
                  parsedFork.effort ||
                  (forkDefaultEffort && forkEfforts.includes(forkDefaultEffort)
                    ? forkDefaultEffort
                    : (forkEfforts[0] ?? ""));
                return (
                  <ModelEffortSelect
                    ariaLabel="目标引擎模型与思考强度"
                    placement="bottom"
                    fullWidth
                    icon={<Cpu className="h-3.5 w-3.5" />}
                    options={(forkProbe?.models ?? []).map((m) => {
                      const opt = forkOpts.get(m);
                      return {
                        value: m,
                        label: opt?.name ?? m,
                        efforts: opt?.efforts,
                        defaultEffort: opt?.default_effort ?? forkProbe?.default_effort ?? null,
                      };
                    })}
                    modelValue={forkBaseValue}
                    effortValue={forkEffortValue}
                    onChange={(nextBase, nextEffort) =>
                      setForkModel(joinModelEffort(nextBase, nextEffort))
                    }
                  />
                );
              })()}

              <input
                type="text"
                value={forkName}
                onChange={(e) => setForkName(e.target.value)}
                placeholder={`新线程名称（默认：${thread.name} → ${forkRuntime}）`}
                className="w-full rounded-md border border-line bg-paper/60 px-2.5 py-1.5 text-xs text-ink"
              />

              {peerTarget && (
              <div
                data-testid="composer-peer-target-chip"
                className="flex flex-wrap items-center justify-between gap-2 border-b border-line/70 px-3.5 py-2 text-2xs"
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  <RuntimeGlyph runtime={peerTarget.runtime} size={13} className="shrink-0 text-info" />
                  <span className="truncate font-semibold text-ink">直连 @{peerTarget.name}</span>
                  <span
                    className={`shrink-0 rounded px-1.5 py-0.2 font-mono text-2xs ${
                      peerTarget.remote_node_id || peerTarget.id.startsWith("remote::")
                        ? "bg-info-soft text-info"
                        : "bg-tile text-ink-faint"
                    }`}
                  >
                    {peerTarget.remote_node_id || peerTarget.id.startsWith("remote::")
                      ? `远程 · ${peerTarget.host}`
                      : "本机"}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    data-testid="composer-peer-diff-toggle"
                    aria-pressed={attachPeerDiff}
                    onClick={() => setAttachPeerDiff((v) => !v)}
                    className={`inline-flex h-5 items-center gap-1 rounded-full px-2 font-medium transition-colors ${
                      attachPeerDiff
                        ? "bg-info-soft text-info"
                        : "bg-tile text-ink-muted hover:bg-tile-hover hover:text-ink"
                    }`}
                  >
                    <GitBranch className="h-2.5 w-2.5" />
                    <span>{attachPeerDiff ? "已附带 Diff" : "附带 Diff"}</span>
                  </button>
                  <button
                    type="button"
                    aria-label="取消直连同伴"
                    data-testid="composer-peer-target-clear"
                    onClick={() => {
                      setPeerTargetId(null);
                      setAttachPeerDiff(false);
                    }}
                    className="rounded p-0.5 text-ink-faint transition-colors hover:bg-tile-hover hover:text-ink"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              </div>
            )}
            <textarea
                rows={2}
                value={forkPrompt}
                onChange={(e) => setForkPrompt(e.target.value)}
                placeholder="给下一位 Agent 的指令（可选）…"
                className="w-full rounded-md border border-line bg-paper/60 px-2.5 py-1.5 text-xs text-ink"
              />

              <div className="flex justify-end gap-2 border-t border-line pt-3">
                <button
                  type="button"
                  onClick={() => onSetForkModalOpen(false)}
                  className="rounded-md px-3 py-1.5 text-xs text-ink-muted hover:bg-tile-hover"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={forkBusy}
                  data-testid="fork-handoff-submit-btn"
                  className="inline-flex items-center gap-1 rounded-md bg-accent px-3.5 py-1.5 text-xs font-medium text-on-accent hover:bg-accent-deep disabled:opacity-50"
                >
                  <ArrowRightLeft className="h-3.5 w-3.5" />
                  {forkBusy ? "切换中…" : "确认切换"}
                </button>
              </div>
            </form>
      </ModalShell>
    </>
  );
}
