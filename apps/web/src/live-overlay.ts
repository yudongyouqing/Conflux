import type { ThreadContextUsage, ThreadEvent, ThreadLiveFrame } from "@conflux/shared";
import { clipTail, LIVE_TOOL_OUTPUT_MAX_CHARS } from "@conflux/shared";

/**
 * Client-side view over a thread's ephemeral live frames.
 *
 * The persisted event log is the timeline; live frames (token deltas, command
 * output, tool ticks, task progress, usage) are a transient layer on top of
 * its tail. Each frame is anchored to the `seq` of the persisted event it
 * follows, which is what keeps the two layers in order without ever writing a
 * high-frequency row to disk or letting streamed text duplicate the completed
 * block that replaces it.
 */

/** Longest streamed block kept for one turn. */
const STREAM_MAX_CHARS = 256 * 1024;
/** Maximum number of stream segments retained per thread overlay. */
const STREAM_CACHE_LIMIT = 16;
/** Completed tools whose output stays viewable in the timeline for this page session. */
const TOOL_OUTPUT_CACHE_LIMIT = 64;
const TOOL_PROGRESS_CACHE_LIMIT = 64;
const TASK_FRAME_CACHE_LIMIT = 64;
/** Bounded list of transient observability notices (hooks, retries, guardian...). */
const NOTICE_CACHE_LIMIT = 8;
/** Longest single notice / suggestion / diff text kept in the overlay. */
const NOTICE_TEXT_CAP = 600;
const DIFF_CAP = 64 * 1024;

/** One transient observability notice rendered as a compact chip. */
export interface LiveNotice {
  id: string;
  phase: string;
  text: string;
  at: number;
  /** Present on denied Codex Guardian review notices so the UI can offer one-click approval (C2). */
  reviewId?: string;
  canApprove?: boolean;
}

/** A text or thinking block still being streamed; replaced by its complete persisted block. */
export interface LiveStreamItem {
  kind: "text" | "thinking";
  runId: number | null;
  text: string;
  truncated: boolean;
  /** `seq` of the persisted event this stream follows. */
  afterSeq: number;
  /** Unique negative id for the synthetic event this stream materializes as. */
  seq: number;
}

export interface LiveToolProgress {
  elapsedSeconds: number | null;
  name: string | null;
  taskId: string | null;
}

export interface LiveThreadOverlay {
  /** Streams in arrival order; at most the last one is still growing. */
  streams: LiveStreamItem[];
  /** Bounded tail of each tool's streamed output, keyed by the runtime's tool id. */
  toolOutputs: Map<string, { output: string; truncated: boolean }>;
  toolProgress: Map<string, LiveToolProgress>;
  /** Latest ephemeral task frame per task id (progress ticks, patch notices). */
  taskFrames: Map<string, ThreadEvent>;
  usage: ThreadContextUsage | null;
  /** Latest predicted next prompt; cleared when the user starts a new turn. */
  promptSuggestion: string | null;
  /** Transient observability notices, newest last, bounded. */
  notices: LiveNotice[];
  /** Latest streamed turn-level diff snapshot (Codex turn/diff/updated). */
  diff: { text: string; truncated: boolean } | null;
  seqCounter: number;
}

export function emptyLiveOverlay(): LiveThreadOverlay {
  return {
    streams: [],
    toolOutputs: new Map(),
    toolProgress: new Map(),
    taskFrames: new Map(),
    usage: null,
    promptSuggestion: null,
    notices: [],
    diff: null,
    seqCounter: 0,
  };
}

/** Observability phases that render as a compact notice chip. */
const NOTICE_PHASES = new Set([
  "hook",
  "api_retry",
  "memory_recall",
  "files_persisted",
  "model_notice",
  "guardian_warning",
  "auto_approval_review",
  "elicitation_complete",
  "plan_delta",
  "permission_denied",
  "runtime_notice",
  "local_command_output",
  "conversation_reset",
  "auth_status",
  "session_writes_lost",
  "mcp_status",
  "tool_use_summary",
]);

function noticeText(phase: string, payload: Record<string, unknown>): string {
  const raw = typeof payload.text === "string" ? payload.text : "";
  if (raw) return raw.slice(0, NOTICE_TEXT_CAP);
  switch (phase) {
    case "memory_recall":
      return `已召回 ${typeof payload.count === "number" ? payload.count : 0} 条记忆`;
    case "files_persisted":
      return `已持久化 ${typeof payload.count === "number" ? payload.count : 0} 个文件`;
    case "plan_delta":
      return "计划更新中…";
    case "hook":
      return `Hook ${typeof payload.hookName === "string" ? payload.hookName : ""} ${
        payload.hookPhase === "completed" ? "完成" : "运行中"
      }`;
    case "permission_denied":
      return `${typeof payload.toolName === "string" ? payload.toolName : "工具"} 权限被拒绝`;
    case "conversation_reset":
      return "会话上下文已重置";
    case "session_writes_lost":
      return "磁盘空间或配额不足，部分会话记录未保存";
    default:
      return phase;
  }
}

function toolIdOf(payload: Record<string, unknown>): string | null {
  for (const field of ["itemId", "toolCallId", "toolUseId"]) {
    const v = payload[field];
    if (typeof v === "string" && v) return v;
  }
  return null;
}

/**
 * Fold one live frame into the overlay. Pure: returns the same object when the
 * frame changes nothing, otherwise a new overlay (copied only where changed).
 */
export function reduceLiveFrame(overlay: LiveThreadOverlay, frame: ThreadLiveFrame): LiveThreadOverlay {
  const payload = frame.payload && typeof frame.payload === "object" ? frame.payload : {};
  const phase = typeof payload.phase === "string" ? payload.phase : "";

  if (frame.type === "status" && phase === "token_usage") {
    const usage = payload.usage as ThreadContextUsage | undefined;
    if (!usage || typeof usage !== "object" || typeof usage.total_tokens !== "number") return overlay;
    return { ...overlay, usage };
  }

  if (frame.type === "text" && phase === "delta") {
    const delta = typeof payload.delta === "string" ? payload.delta : "";
    if (!delta) return overlay;
    // The first streamed delta opens a new turn: the previous suggestion is
    // stale the moment the user's prompt is being answered.
    return appendStream(
      overlay.promptSuggestion === null ? overlay : { ...overlay, promptSuggestion: null },
      "text",
      delta,
      frame,
    );
  }
  if (frame.type === "thinking" && payload.delta === true) {
    const delta = typeof payload.text === "string" ? payload.text : "";
    if (!delta) return overlay;
    return appendStream(overlay, "thinking", delta, frame);
  }

  if (frame.type === "tool" && phase === "output_delta") {
    const id = toolIdOf(payload);
    const output = typeof payload.output === "string" ? payload.output : "";
    if (!id || !output) return overlay;
    const toolOutputs = new Map(overlay.toolOutputs);
    toolOutputs.delete(id);
    toolOutputs.set(id, {
      output: clipTail(output, LIVE_TOOL_OUTPUT_MAX_CHARS).text,
      truncated: payload.outputTruncated === true,
    });
    while (toolOutputs.size > TOOL_OUTPUT_CACHE_LIMIT) {
      const oldest = toolOutputs.keys().next().value;
      if (oldest === undefined) break;
      toolOutputs.delete(oldest);
    }
    return { ...overlay, toolOutputs };
  }

  if (frame.type === "tool" && phase === "progress") {
    const id = toolIdOf(payload);
    if (!id) return overlay;
    const elapsed = typeof payload.elapsedSeconds === "number" ? payload.elapsedSeconds : null;
    const toolProgress = new Map(overlay.toolProgress);
    toolProgress.delete(id);
    toolProgress.set(id, {
      elapsedSeconds: elapsed,
      name: typeof payload.name === "string" ? payload.name : null,
      taskId: typeof payload.taskId === "string" ? payload.taskId : null,
    });
    while (toolProgress.size > TOOL_PROGRESS_CACHE_LIMIT) {
      const oldest = toolProgress.keys().next().value;
      if (oldest === undefined) break;
      toolProgress.delete(oldest);
    }
    return { ...overlay, toolProgress };
  }

  if (
    frame.type === "status" &&
    (phase === "task_progress" || phase === "task_updated") &&
    typeof payload.taskId === "string"
  ) {
    const taskFrames = new Map(overlay.taskFrames);
    taskFrames.delete(payload.taskId);
    taskFrames.set(payload.taskId, {
      seq: -(overlay.seqCounter + 1),
      thread_id: frame.thread_id,
      run_id: frame.run_id,
      type: "status",
      payload,
      created_at: frame.created_at,
    });
    while (taskFrames.size > TASK_FRAME_CACHE_LIMIT) {
      const oldest = taskFrames.keys().next().value;
      if (oldest === undefined) break;
      taskFrames.delete(oldest);
    }
    return { ...overlay, taskFrames, seqCounter: overlay.seqCounter + 1 };
  }

  if (frame.type === "status" && phase === "prompt_suggestion") {
    const suggestion = typeof payload.suggestion === "string" ? payload.suggestion.trim() : "";
    if (!suggestion) return overlay;
    return { ...overlay, promptSuggestion: suggestion.slice(0, 500) };
  }

  if (frame.type === "status" && NOTICE_PHASES.has(phase)) {
    const text = noticeText(phase, payload);
    if (!text) return overlay;
    const id = `${frame.seq}`;
    const reviewId = typeof payload.reviewId === "string" && payload.reviewId ? payload.reviewId : undefined;
    const canApprove = payload.canApprove === true && Boolean(reviewId);
    const notices = overlay.notices.filter((n) => n.id !== id);
    notices.push({
      id,
      phase,
      text,
      at: Date.now(),
      ...(reviewId ? { reviewId } : {}),
      ...(canApprove ? { canApprove: true } : {}),
    });
    return { ...overlay, notices: notices.slice(-NOTICE_CACHE_LIMIT) };
  }

  if (frame.type === "tool" && (phase === "diff" || phase === "patch_updated")) {
    const diff = typeof payload.diff === "string" ? payload.diff : "";
    if (!diff) return overlay;
    return {
      ...overlay,
      diff: { text: clipTail(diff, DIFF_CAP).text, truncated: payload.diffTruncated === true },
    };
  }

  return overlay;
}

function appendStream(
  overlay: LiveThreadOverlay,
  kind: "text" | "thinking",
  delta: string,
  frame: ThreadLiveFrame,
): LiveThreadOverlay {
  const last = overlay.streams[overlay.streams.length - 1];
  // Extend the previous stream only when nothing was persisted since its last
  // frame: once a persisted event sits in between, that stream is closed and
  // its complete block is (or is about to be) in the event log.
  if (last && last.kind === kind && last.runId === frame.run_id && last.afterSeq === frame.after_seq) {
    const clipped = clipTail(last.text + delta, STREAM_MAX_CHARS);
    const streams = overlay.streams.slice(0, -1);
    streams.push({
      ...last,
      text: clipped.text,
      truncated: last.truncated || clipped.truncated,
    });
    return { ...overlay, streams };
  }
  const clipped = clipTail(delta, STREAM_MAX_CHARS);
  const seq = -(overlay.seqCounter + 1);
  const nextStreams = [
    ...overlay.streams,
    { kind, runId: frame.run_id, text: clipped.text, truncated: clipped.truncated, afterSeq: frame.after_seq, seq },
  ];
  return {
    ...overlay,
    seqCounter: overlay.seqCounter + 1,
    streams: nextStreams.length > STREAM_CACHE_LIMIT ? nextStreams.slice(-STREAM_CACHE_LIMIT) : nextStreams,
  };
}

/**
 * Streams that still belong at the tail of the timeline. A stream is
 * superseded once the event log has moved past its anchor: the persisted
 * block that follows it is the authoritative copy of the same text.
 */
export function activeStreams(overlay: LiveThreadOverlay, lastPersistedSeq: number): LiveStreamItem[] {
  return overlay.streams.filter((s) => s.afterSeq >= lastPersistedSeq);
}

/**
 * Synthetic events for the state-like part of the overlay (command output,
 * tool ticks, task progress) so existing reducers can consume it unchanged.
 * Text streams are deliberately left out: they are rendered by their own tail,
 * and keeping them apart means token deltas never re-render the activity dock.
 */
export function overlayStateEvents(overlay: LiveThreadOverlay): ThreadEvent[] {
  const events: ThreadEvent[] = [];
  const now = new Date().toISOString();
  let n = 0;
  for (const [id, entry] of overlay.toolOutputs) {
    events.push({
      seq: -(1_000_000 + n++),
      thread_id: "",
      run_id: null,
      type: "tool",
      payload: {
        phase: "output_delta",
        itemId: id,
        output: entry.output,
        outputTruncated: entry.truncated,
      },
      created_at: now,
    });
  }
  for (const [id, progress] of overlay.toolProgress) {
    events.push({
      seq: -(2_000_000 + n++),
      thread_id: "",
      run_id: null,
      type: "tool",
      payload: {
        phase: "progress",
        toolUseId: id,
        elapsedSeconds: progress.elapsedSeconds,
        name: progress.name,
        taskId: progress.taskId,
      },
      created_at: now,
    });
  }
  for (const frame of overlay.taskFrames.values()) {
    events.push(frame);
  }
  return events;
}

// ---- Module-level store (fed from the SSE handler, read via useSyncExternalStore) ----

const overlays = new Map<string, LiveThreadOverlay>();
const listeners = new Set<() => void>();
const EMPTY = emptyLiveOverlay();

function emit(): void {
  for (const listener of listeners) listener();
}

/** Feed one ephemeral frame to its thread's overlay. */
export function dispatchLiveFrame(threadId: string, frame: ThreadLiveFrame): void {
  const current = overlays.get(threadId) ?? EMPTY;
  const next = reduceLiveFrame(current, frame);
  if (next === current) return;
  overlays.set(threadId, next);
  emit();
}

/** Drop the transient layer of one thread (switching away, remounting). */
export function clearLiveOverlay(threadId: string): void {
  if (!overlays.delete(threadId)) return;
  emit();
}

/** Drop just the pending prompt suggestion (the user sent their own prompt). */
export function clearPromptSuggestion(threadId: string): void {
  const current = overlays.get(threadId);
  if (!current || current.promptSuggestion === null) return;
  overlays.set(threadId, { ...current, promptSuggestion: null });
  emit();
}

/**
 * Drop every overlay. Frames are never replayed, so after a transport gap the
 * accumulated text is known-incomplete; it is safer to show nothing until the
 * next frame or the persisted block arrives than a half-assembled reply.
 */
export function clearAllLiveOverlays(): void {
  if (overlays.size === 0) return;
  overlays.clear();
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(threadId: string): () => LiveThreadOverlay {
  return () => overlays.get(threadId) ?? EMPTY;
}

export const subscribeLiveOverlay = subscribe;
export const getLiveOverlaySnapshot = getSnapshot;

// ---- React binding ----

import { useCallback, useMemo, useRef, useSyncExternalStore } from "react";

/** Reactive view of one thread's transient layer; re-renders only when that layer changes. */
export function useLiveOverlay(threadId: string): LiveThreadOverlay {
  const getSnapshot = useMemo(() => getLiveOverlaySnapshot(threadId), [threadId]);
  return useSyncExternalStore(subscribeLiveOverlay, getSnapshot, getSnapshot);
}

/**
 * One slice of a thread's transient layer. The component re-renders only when
 * `selector` returns a different value, so a surface that only cares about,
 * say, tool output stays still while text streams in.
 */
export function useLiveOverlaySelector<T>(
  threadId: string,
  selector: (overlay: LiveThreadOverlay) => T,
): T {
  const selectorRef = useRef(selector);
  selectorRef.current = selector;
  const getSnapshot = useCallback(
    () => selectorRef.current(overlays.get(threadId) ?? EMPTY),
    [threadId],
  );
  return useSyncExternalStore(subscribeLiveOverlay, getSnapshot, getSnapshot);
}
