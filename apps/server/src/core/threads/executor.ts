import { randomUUID } from "node:crypto";
import { basename, dirname, resolve } from "node:path";
import {
  clipTail,
  splitModelEffort,
  LIVE_TOOL_OUTPUT_MAX_CHARS,
  type AgentThread,
  type ApprovalMode,
  type CliModelOption,
  type ForkHandoffResult,
  type LiveBackgroundTask,
  type ManagedDeliveryMode,
  type PromptAttachment,
  type RuntimeId,
  type ThreadContextUsage,
  type ThreadContextUsageResponse,
  type ThreadDetailResponse,
  type ThreadEventType,
  type ThreadLiveFrame,
  type ThreadMcpServerActionResponse,
  type ThreadMcpServersResponse,
  type ThreadOrigin,
  type ThreadRateLimitInfo,
  type ThreadReloadSkillsResponse,
  type ThreadRewindFilesResponse,
  type ThreadRun,
  type WorkspaceCreateMode,
} from "@conflux/shared";
import { nowIso, type DB } from "../db.js";
import { logger } from "../../log.js";
import { spawnAppServer } from "../managed-codex/process.js";
import { isApprovalDecision, type ApprovalResponseExtra } from "../managed-codex/approvals.js";
import { mergeFinalText } from "../managed-codex/events.js";
import type { RpcHandlers, RpcOptions } from "../managed-codex/rpc.js";
import type {
  CanonicalApprovalKind,
  ManagedLaunchConfig,
  ManagedLaunchOptions,
  ManagedProcessLike,
  NormalizedNotification,
  RuntimeAdapter,
} from "../managed/adapter.js";
import { codexAdapter } from "../managed-codex/adapter.js";
import { claudeAdapter, isUnsupportedSdkMethod } from "../managed-claude/adapter.js";
import { upsertRateLimit } from "../managed-claude/usage.js";
import { acpAdapter, antigravityAdapter } from "../managed-acp/adapter.js";
import type { ThreadLaunchSpec } from "../runtime-env.js";
import { collectIncrementalPinnedMemory, publishContext } from "../context.js";
import {
  getDiscoveredDefaultEffort,
  getDiscoveredDefaultModel,
  getDiscoveredModelOptions,
  recordDiscoveredRuntimeModels,
} from "../cli-probe.js";
import { ensureProjectForDir, getProject } from "../projects.js";
import {
  checkoutPrWorktree,
  cleanupWorktree,
  createInvisibleCheckpoint,
  createWorktree,
  deleteThreadCheckpoints,
  getCurrentBranch,
  isGitRepo,
  rollbackToCheckpoint,
} from "../git-worktree.js";
import { publishLiveEvent } from "../event-bus.js";
import { getDiscoveryCoordinator } from "../discovery/registry.js";
import { getMicaBridge } from "../mica/watcher.js";
import { computeThreadLive } from "./live.js";
import {
  appendThreadEvent,
  assertDirectoryWritable,
  claimNextQueuedRun,
  createThreadRun,
  deleteThreadRow,
  expireThreadApprovals,
  findThreadCheckpointByProviderMessage,
  getThread,
  getThreadApproval,
  getThreadCheckpoint,
  heartbeatThread,
  insertThread,
  isReadOnlyDelegatedThread,
  isValidRuntime,
  listPendingThreadApprovals,
  listQueuedRunIds,
  listThreadCheckpoints,
  listThreadRuns,
  listThreads,
  recordThreadApproval,
  recordThreadCheckpoint,
  resolveThreadApprovalRow,
  setThreadCheckpointProviderMessage,
  updateThread,
  updateThreadRun,
} from "./store.js";
import {
  deleteThreadAttachments,
  deleteUnreferencedAttachment,
  pruneUnreferencedAttachments,
  toTurnAttachments,
} from "./attachments.js";

export type TurnFinalizedListener = (info: {
  db: DB;
  threadId: string;
  runId: number;
  messageId: number | null;
  roomId: number | null;
  state: "completed" | "failed" | "interrupted";
  finalText: string | null;
  errorCode: string | null;
}) => void;

const turnFinalizedListeners = new Set<TurnFinalizedListener>();

export function onThreadTurnFinalized(fn: TurnFinalizedListener): () => void {
  turnFinalizedListeners.add(fn);
  return () => {
    turnFinalizedListeners.delete(fn);
  };
}

interface RawFrame {
  kind: "notification" | "server_request";
  id?: number | string;
  method: string;
  params: unknown;
}

/** Bounded accumulators for the text streamed by the active turn. */
interface LiveStreamBuffers {
  text: string;
  thinking: string;
  textTruncated: boolean;
  thinkingTruncated: boolean;
}

/** Tail of a running tool's streamed output; dropped as soon as the tool completes. */
interface LiveToolOutput {
  output: string;
  truncated: boolean;
}

interface LiveThreadProcess {
  threadId: string;
  runtime: RuntimeId;
  adapter: RuntimeAdapter;
  ownerToken: string;
  providerThreadId: string;
  proc: ManagedProcessLike;
  activeTurn: { runId: number; turnId: string } | null;
  submitting: boolean;
  submittingRunId: number | null;
  deferred: RawFrame[];
  agentTexts: string[];
  liveApprovals: Map<number, number | string>;
  discoveredModels?: string[];
  discoveredModelOptions?: CliModelOption[];
  activeModel?: string | null;
  activeEffort?: string | null;
  projectId: number | null;
  /** Counter for ephemeral frames; only ever surfaces as a negative, non-persistent `seq`. */
  liveSeq: number;
  stream: LiveStreamBuffers;
  toolOutputs: Map<string, LiveToolOutput>;
  contextUsage: ThreadContextUsage | null;
  /** Background tasks (subagents, background shells) still running in this process. */
  tasks: Map<string, LiveBackgroundTask>;
  lastTextFrameAt: number;
  lastThinkingFrameAt: number;
  pendingTextDelta: string;
  pendingThinkingDelta: string;
  pendingTextRunId: number | null;
  pendingThinkingRunId: number | null;
  textFlushTimer: ReturnType<typeof setTimeout> | null;
  thinkingFlushTimer: ReturnType<typeof setTimeout> | null;
}

export interface ThreadManagerOptions {
  adapters?: Partial<Record<RuntimeId, RuntimeAdapter>>;
  resolveLaunch?: (
    runtime: RuntimeId,
    spec: ThreadLaunchSpec,
    opts?: ManagedLaunchOptions,
  ) => ManagedLaunchConfig;
  rpcOptions?: RpcOptions;
  /** Directory holding `attachments/`; defaults to the database file's directory. */
  dataDir?: string | null;
  /**
   * Minimum gap between two streamed text (or thinking) frames of one turn.
   * Deltas arriving sooner are folded into the next published frame's buffer.
   * `0` publishes every delta.
   */
  liveFrameIntervalMs?: number;
}

/** Longest streamed reply kept in memory for a partial-reply record. */
const STREAM_BUFFER_MAX_CHARS = 128 * 1024;
const DEFAULT_LIVE_FRAME_INTERVAL_MS = 50;
/** MCP server names come from the runtime's own list; this only bounds what reaches logs and the SDK. */
// eslint-disable-next-line no-control-regex -- rejecting control characters is the point of this check
const MCP_SERVER_NAME_RE = /^[^\u0000-\u001f\u007f/\\%]{1,128}$/;
/** Runtime-assigned ids are opaque tokens: no separators or control characters. */
const RUNTIME_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

function emptyStream(): LiveStreamBuffers {
  return { text: "", thinking: "", textTruncated: false, thinkingTruncated: false };
}

/** Strip inline image bytes: timeline events carry attachment metadata only. */
function attachmentMeta(att: PromptAttachment): PromptAttachment {
  return {
    type: "image",
    ...(att.id ? { id: att.id } : {}),
    ...(att.name ? { name: att.name } : {}),
    mime_type: att.mime_type,
    ...(att.url ? { url: att.url } : {}),
    ...(typeof att.size_bytes === "number" ? { size_bytes: att.size_bytes } : {}),
  };
}

function strField(payload: Record<string, unknown>, key: string): string | undefined {
  const v = payload[key];
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function isToolTerminalPhase(phase: string): boolean {
  return (
    phase === "completed" ||
    phase === "failed" ||
    phase === "cancelled" ||
    phase === "canceled" ||
    phase === "result"
  );
}

function errorWithStatus(message: string, statusCode: number): Error {
  return Object.assign(new Error(message), { statusCode });
}

/** Prompt sent when images are attached without any typed text. */
function promptWithAttachments(prompt: string, attachmentCount: number): string {
  const trimmed = prompt.trim();
  if (trimmed || attachmentCount === 0) return prompt;
  return attachmentCount > 1 ? "请查看这些图片。" : "请查看这张图片。";
}

function errText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 300);
}

function defaultAdapters(): Record<RuntimeId, RuntimeAdapter> {
  return {
    codex: codexAdapter,
    claude: claudeAdapter,
    antigravity: antigravityAdapter,
    acp: acpAdapter,
  };
}

function toLaunchSpec(thread: AgentThread): ThreadLaunchSpec {
  return {
    id: thread.id,
    name: thread.name,
    runtime: thread.runtime,
    workdir: thread.workdir,
    model: thread.model,
    instructions: thread.instructions,
    extra_env: thread.extra_env,
  };
}

function replyTextFor(
  state: "completed" | "failed" | "interrupted",
  finalText: string | null,
  errorCode: string | null,
): string {
  if (state === "completed") return finalText?.trim() || "（任务完成，无文本输出）";
  if (state === "interrupted") return "任务被中断";
  return errorCode ? `任务失败：${errorCode}` : "任务执行失败";
}

export class ThreadManager {
  readonly db: DB;
  private readonly adapters: Record<RuntimeId, RuntimeAdapter>;
  private readonly opts: ThreadManagerOptions;
  private readonly liveFrameIntervalMs: number;
  private readonly live = new Map<string, LiveThreadProcess>();
  private pollTimer: NodeJS.Timeout | null = null;
  private latestSeqStmt: ReturnType<DB["prepare"]> | null = null;

  constructor(db: DB, opts: ThreadManagerOptions = {}) {
    this.db = db;
    this.opts = opts;
    this.liveFrameIntervalMs = Math.max(
      0,
      opts.liveFrameIntervalMs ?? DEFAULT_LIVE_FRAME_INTERVAL_MS,
    );
    this.adapters = {
      ...defaultAdapters(),
      ...(opts.adapters ?? {}),
    };
  }

  /** Directory holding `attachments/`; null for an in-memory database, which cannot store files. */
  private resolveDataDir(): string | null {
    if (this.opts.dataDir !== undefined) return this.opts.dataDir;
    return this.db.name && this.db.name !== ":memory:" ? dirname(this.db.name) : null;
  }

  /** `seq` of the newest persisted event of a thread — the ordering anchor for live frames. */
  private latestEventSeq(threadId: string): number {
    if (!this.latestSeqStmt) {
      this.latestSeqStmt = this.db.prepare(
        `SELECT seq FROM thread_events WHERE thread_id = ? ORDER BY seq DESC LIMIT 1`,
      );
    }
    const row = this.latestSeqStmt.get(threadId) as { seq: number } | undefined;
    return row?.seq ?? 0;
  }

  getLiveThreadIds(): Set<string> {
    return new Set(this.live.keys());
  }

  isLive(threadId: string): boolean {
    return this.live.has(threadId);
  }

  getAdapter(runtime: RuntimeId): RuntimeAdapter {
    const adapter = this.adapters[runtime];
    if (!adapter) throw Object.assign(new Error(`unsupported runtime: ${runtime}`), { statusCode: 400 });
    return adapter;
  }

  decorateThread(thread: AgentThread): AgentThread {
    const adapter = this.adapters[thread.runtime];
    const coordinator = getDiscoveryCoordinator(this.db);
    const micaDomainLock = getMicaBridge()?.getDomainDisconnectLock(thread.mica_pane_id) ?? null;
    const baseLock = coordinator ? coordinator.computeEffectiveLock(thread) : undefined;
    const effectiveLock = micaDomainLock ?? baseLock;
    return {
      ...thread,
      live: computeThreadLive(thread, { manager: this }),
      supports_steer: thread.kind === "managed" && typeof adapter?.steerTurn === "function",
      ...(effectiveLock ? { lock: effectiveLock } : {}),
      ...(coordinator
        ? {
            transcript_available: coordinator.isTranscriptAvailable(thread),
          }
        : {}),
    };
  }

  listDecoratedThreads(opts: { project_id?: number; kind?: "managed" | "external" } = {}): AgentThread[] {
    return listThreads(this.db, opts).map((t) => this.decorateThread(t));
  }

  getThreadDetail(threadId: string): ThreadDetailResponse | null {
    const thread = getThread(this.db, threadId);
    if (!thread) return null;
    const live = this.live.get(threadId);
    const parsed = splitModelEffort(thread.model);
    const activeModel =
      live?.activeModel ?? (parsed.model || getDiscoveredDefaultModel(thread.runtime));
    const activeEffort =
      live?.activeEffort ?? (parsed.effort || getDiscoveredDefaultEffort(thread.runtime));
    const modelOptions =
      live?.discoveredModelOptions && live.discoveredModelOptions.length > 0
        ? live.discoveredModelOptions
        : getDiscoveredModelOptions(thread.runtime);
    return {
      thread: this.decorateThread(thread),
      runs: listThreadRuns(this.db, threadId, 30),
      pending_approvals: listPendingThreadApprovals(this.db, { threadId }),
      checkpoints: listThreadCheckpoints(this.db, threadId, 30),
      queued_run_ids: listQueuedRunIds(this.db, threadId),
      ...(live?.discoveredModels && live.discoveredModels.length > 0
        ? { available_models: live.discoveredModels }
        : {}),
      // Recovered on reload so background work started earlier is still stoppable.
      ...(live && live.tasks.size > 0 ? { background_tasks: [...live.tasks.values()] } : {}),
      ...(modelOptions && modelOptions.length > 0 ? { model_options: modelOptions } : {}),
      ...(activeModel ? { active_model: activeModel } : {}),
      ...(activeEffort ? { active_effort: activeEffort } : {}),
    };
  }

  /**
   * One-step zero-ceremony Agent creation: optional isolated git worktree,
   * strict single-writer directory lock for non-worktree dirs, insert `agent_threads`,
   * spawn native child process with Conflux MCP injected, and publish live event.
   */
  async createAndStartThread(input: {
    project_id?: number | null;
    workdir?: string;
    name?: string;
    runtime: RuntimeId;
    model?: string | null;
    instructions?: string | null;
    extra_env?: string | null;
    approval_mode?: ApprovalMode;
    use_worktree?: boolean;
    workspace_mode?: WorkspaceCreateMode;
    branch_name?: string | null;
    pr_number?: number | string | null;
    parent_thread_id?: string | null;
    initial_prompt?: string | null;
    /** Provenance tag for the new thread row (defaults to `managed`). */
    origin?: ThreadOrigin;
    /**
     * Read-only delegated workers skip the single-writer directory lock in
     * direct mode: they cannot write, so they may share cwd with the
     * orchestrator that spawned them.
     */
    read_only?: boolean;
  }): Promise<AgentThread> {
    if (!isValidRuntime(input.runtime)) {
      throw Object.assign(new Error(`unsupported runtime: ${input.runtime}`), { statusCode: 400 });
    }
    let project = input.project_id ? getProject(this.db, input.project_id) : null;
    if (input.project_id && !project) {
      throw Object.assign(new Error("project not found"), { statusCode: 404 });
    }
    const baseDir = resolve(input.workdir?.trim() || project?.root_path || process.cwd());
    if (!project) {
      project = ensureProjectForDir(this.db, baseDir);
    }

    const name =
      input.name?.trim() || `${input.runtime}-${basename(baseDir)}-${randomUUID().slice(0, 4)}`;

    let workdir = baseDir;
    let worktreePath: string | null = null;
    let worktreeBranch: string | null = null;
    let baseBranch: string | null = isGitRepo(baseDir) ? getCurrentBranch(baseDir) : null;
    let prUrl: string | null = null;

    const mode: WorkspaceCreateMode =
      input.workspace_mode ?? (input.use_worktree ? "worktree" : "direct");

    if (mode === "pr") {
      if (!input.pr_number) {
        throw Object.assign(new Error("检出 PR 模式必须提供 pr_number"), { statusCode: 400 });
      }
      const wt = checkoutPrWorktree(project?.root_path ?? baseDir, input.pr_number);
      workdir = wt.worktreePath;
      worktreePath = wt.worktreePath;
      worktreeBranch = wt.branch;
      baseBranch = wt.baseBranch;
      prUrl = wt.prUrl;
    } else if (mode === "worktree") {
      const wt = createWorktree(project?.root_path ?? baseDir, name, input.branch_name);
      workdir = wt.worktreePath;
      worktreePath = wt.worktreePath;
      worktreeBranch = wt.branch;
      baseBranch = wt.baseBranch;
    } else {
      // Direct mode: read-only delegated audit workers may share the caller's
      // cwd; every other writer still takes the single-writer lock.
      if (input.read_only !== true) {
        assertDirectoryWritable(this.db, workdir, { liveThreadIds: this.getLiveThreadIds() });
      }
    }

    const thread = insertThread(this.db, {
      project_id: project?.id ?? null,
      name,
      kind: "managed",
      runtime: input.runtime,
      state: "idle",
      approval_mode: input.approval_mode ?? "ask",
      workdir,
      worktree_path: worktreePath,
      worktree_branch: worktreeBranch,
      base_branch: baseBranch,
      pr_url: prUrl,
      model: input.model ?? null,
      instructions: input.instructions ?? null,
      extra_env: input.extra_env ?? null,
      parent_thread_id: input.parent_thread_id ?? null,
      origin: input.origin ?? "managed",
    });

    try {
      await this.spawnAndAttach(thread, false);
    } catch (err) {
      updateThread(this.db, thread.id, { state: "error" });
      if (worktreePath && project?.root_path) {
        cleanupWorktree(project.root_path, worktreePath, worktreeBranch, true);
      }
      throw err;
    }

    const liveThread = this.decorateThread(getThread(this.db, thread.id)!);
    publishLiveEvent({
      type: "thread.updated",
      project_id: liveThread.project_id,
      thread_id: liveThread.id,
      payload: { action: "started", thread: liveThread },
    });

    if (input.initial_prompt?.trim()) {
      await this.enqueuePrompt(liveThread.id, { prompt: input.initial_prompt.trim() });
    }
    return this.decorateThread(getThread(this.db, thread.id)!);
  }

  /**
   * Stop a managed thread's child process while preserving full history,
   * checkpoints, worktree, and `provider_thread_id` for one-click resume.
   */
  async stopThread(threadId: string): Promise<AgentThread> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw Object.assign(new Error("thread not found"), { statusCode: 404 });
    const live = this.live.get(threadId);
    if (live) {
      this.live.delete(threadId);
      const inFlightId = live.activeTurn?.runId ?? live.submittingRunId;
      if (inFlightId !== null) {
        // Whatever streamed before the stop is the only record of the reply.
        this.flushPartialStream(live, inFlightId);
        updateThreadRun(this.db, inFlightId, {
          state: "interrupted",
          error_code: "stopped by user",
        });
      }
      expireThreadApprovals(this.db, threadId);
      live.tasks.clear();
      live.activeTurn = null;
      live.submitting = false;
      live.submittingRunId = null;
      live.liveApprovals.clear();
      live.proc.kill();
      await live.proc.exited;
    }
    const updated = this.decorateThread(
      updateThread(this.db, threadId, {
        state: "stopped",
        active_turn_id: null,
        pid: null,
      })!,
    );
    publishLiveEvent({
      type: "thread.updated",
      project_id: updated.project_id,
      thread_id: updated.id,
      payload: { action: "stopped", thread: updated },
    });
    return updated;
  }

  /**
   * Resume a stopped managed thread on a fresh child process, rejoining its saved
   * `provider_thread_id` while enforcing the single-writer directory lock.
   */
  async resumeThread(threadId: string): Promise<AgentThread> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw Object.assign(new Error("thread not found"), { statusCode: 404 });
    if (thread.kind !== "managed") {
      throw Object.assign(new Error("外部终端会话无法由 Conflux 直接唤醒"), { statusCode: 400 });
    }
    if (this.live.has(threadId)) {
      return this.decorateThread(thread);
    }
    if (!thread.worktree_path && !isReadOnlyDelegatedThread(this.db, thread)) {
      assertDirectoryWritable(this.db, thread.workdir, {
        excludeThreadId: thread.id,
        liveThreadIds: this.getLiveThreadIds(),
      });
    }
    await this.spawnAndAttach(thread, Boolean(thread.provider_thread_id));
    await this.pump(threadId);
    const updated = this.decorateThread(getThread(this.db, threadId)!);
    publishLiveEvent({
      type: "thread.updated",
      project_id: updated.project_id,
      thread_id: updated.id,
      payload: { action: "resumed", thread: updated },
    });
    return updated;
  }

  /**
   * Same-engine / same-series model switch without breaking context prefixes:
   * uses native live `setModel` when supported (ACP), otherwise transparently
   * stops & resumes on the exact same `provider_thread_id` with the new model.
   */
  async switchModel(threadId: string, model: string): Promise<{ thread: AgentThread; hotSwitched: boolean }> {
    const nextModel = model.trim();
    const thread = getThread(this.db, threadId);
    if (!thread) throw Object.assign(new Error("thread not found"), { statusCode: 404 });
    if (thread.kind !== "managed" && thread.origin !== "observed") {
      throw Object.assign(new Error("外部终端会话不支持切换模型"), { statusCode: 400 });
    }
    const live = this.live.get(threadId);
    if (live?.activeTurn || live?.submitting) {
      throw Object.assign(new Error("当前轮次执行中，请等待完成或中断后再切换模型"), {
        statusCode: 409,
      });
    }

    updateThread(this.db, threadId, { model: nextModel || null });
    let hotSwitched = false;
    if (live && thread.kind === "managed") {
      if (live.adapter.setModel && nextModel) {
        try {
          hotSwitched = await live.adapter.setModel(live.proc.conn, live.providerThreadId, nextModel);
          if (hotSwitched) {
            const parsed = splitModelEffort(nextModel);
            if (parsed.model) live.activeModel = parsed.model;
            if (parsed.effort) live.activeEffort = parsed.effort;
          }
        } catch {
          hotSwitched = false;
        }
      }
      if (!hotSwitched) {
        await this.stopThread(threadId);
        await this.resumeThread(threadId);
      }
    }

    const updated = this.decorateThread(getThread(this.db, threadId)!);
    appendThreadEvent(this.db, {
      threadId,
      type: "status",
      payload: { phase: "model_switched", model: nextModel || "default", hotSwitched },
    });
    publishLiveEvent({
      type: "thread.updated",
      project_id: updated.project_id,
      thread_id: updated.id,
      payload: { action: "model_switched", thread: updated },
    });
    return { thread: updated, hotSwitched };
  }

  /** Toggle per-agent approval mode (`ask` | `auto`) live. */
  setApprovalMode(threadId: string, mode: ApprovalMode): AgentThread {
    const thread = getThread(this.db, threadId);
    if (!thread) throw Object.assign(new Error("thread not found"), { statusCode: 404 });
    const next: ApprovalMode = (typeof mode === "string" && mode.trim() ? mode.trim() : "ask") as ApprovalMode;
    const updated = this.decorateThread(updateThread(this.db, threadId, { approval_mode: next })!);
    const live = this.live.get(threadId);
    if (live?.adapter.setMode) {
      const wireMode = next === "ask" ? "default" : next;
      void live.adapter.setMode(live.proc.conn, live.providerThreadId, wireMode).catch(() => {});
    }
    publishLiveEvent({
      type: "thread.updated",
      project_id: updated.project_id,
      thread_id: updated.id,
      payload: { action: "approval_mode_updated", thread: updated },
    });
    return updated;
  }

  renameThread(threadId: string, name: string): AgentThread {
    const trimmed = name.trim().slice(0, 120);
    if (!trimmed) throw Object.assign(new Error("name is required"), { statusCode: 400 });
    const thread = getThread(this.db, threadId);
    if (!thread) throw Object.assign(new Error("thread not found"), { statusCode: 404 });
    const updated = this.decorateThread(updateThread(this.db, threadId, { name: trimmed })!);
    publishLiveEvent({
      type: "thread.updated",
      project_id: updated.project_id,
      thread_id: updated.id,
      payload: { action: "renamed", thread: updated },
    });
    return updated;
  }

  /**
   * Deliver a user or room/workflow prompt to a managed thread with delivery mode:
   *  - `steer`: inject into active turn if running (falls back to queue if idle)
   *  - `interrupt`: cancel active turn then enqueue the new prompt
   *  - `queue` (default): FIFO queue + immediate pump
   */
  async enqueuePrompt(
    threadId: string,
    input: {
      prompt: string;
      messageId?: number | null;
      roomId?: number | null;
      deliveryMode?: ManagedDeliveryMode;
      senderLabel?: string;
      /** Already validated and persisted image attachments (metadata only). */
      attachments?: PromptAttachment[];
    },
  ): Promise<{ run: ThreadRun | null; steered?: boolean }> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw Object.assign(new Error("thread not found"), { statusCode: 404 });
    if (thread.kind !== "managed") {
      throw Object.assign(new Error("外部终端会话由外部 CLI 自主消费消息"), { statusCode: 400 });
    }
    if (input.attachments && input.attachments.length > 0 && !this.resolveDataDir()) {
      throw errorWithStatus("当前数据目录不支持附件", 400);
    }
    if (!this.live.has(threadId)) {
      await this.resumeThread(threadId);
    }

    const mode = input.deliveryMode ?? "queue";
    const live = this.live.get(threadId);
    if (mode === "steer" && live?.activeTurn && (input.attachments?.length ?? 0) === 0) {
      const steerRes = await this.steer(threadId, input.prompt);
      if (steerRes.accepted) return { run: null, steered: true };
    }
    if (mode === "interrupt" && live?.activeTurn) {
      await this.interrupt(threadId);
    }

    const attachments = input.attachments ?? [];
    const prompt = promptWithAttachments(input.prompt, attachments.length);
    const run = createThreadRun(this.db, {
      threadId,
      prompt,
      messageId: input.messageId ?? null,
      roomId: input.roomId ?? null,
    });
    const ev = appendThreadEvent(this.db, {
      threadId,
      runId: run.id,
      type: "user",
      payload: {
        text: prompt,
        ...(attachments.length > 0 ? { attachments: attachments.map(attachmentMeta) } : {}),
        ...(input.roomId ? { roomId: input.roomId } : {}),
        ...(input.senderLabel ? { sender: input.senderLabel } : {}),
      },
    });
    publishLiveEvent({
      type: "thread.event",
      project_id: thread.project_id,
      thread_id: threadId,
      room_id: input.roomId ?? null,
      payload: { event: ev },
    });

    await this.pump(threadId);
    return { run };
  }

  async steer(threadId: string, text: string): Promise<{ accepted: boolean; reason?: string }> {
    const live = this.live.get(threadId);
    if (!live) throw Object.assign(new Error("thread is not running"), { statusCode: 409 });
    if (!live.activeTurn) return { accepted: false, reason: "no active turn" };
    if (!live.adapter.steerTurn) {
      return { accepted: false, reason: `${live.runtime} does not support live steering` };
    }
    const res = await live.adapter.steerTurn(
      live.proc.conn,
      live.providerThreadId,
      live.activeTurn.turnId,
      { text },
    );
    if (res.accepted) {
      const ev = appendThreadEvent(this.db, {
        threadId,
        runId: live.activeTurn.runId,
        type: "user",
        payload: { text, phase: "steered" },
      });
      publishLiveEvent({
        type: "thread.event",
        thread_id: threadId,
        payload: { event: ev },
      });
    }
    return res;
  }

  async interrupt(threadId: string): Promise<{ accepted: boolean; reason?: string }> {
    const live = this.live.get(threadId);
    if (!live) throw Object.assign(new Error("thread is not running"), { statusCode: 409 });
    if (!live.activeTurn) return { accepted: false, reason: "no active turn" };
    await live.adapter.interrupt(live.proc.conn, live.providerThreadId, live.activeTurn.turnId);
    return { accepted: true };
  }

  /** Query live SDK-reported slash commands when the active connection supports `commands/list`. */
  async listLiveRuntimeCommands(
    threadId: string,
  ): Promise<Array<{ name: string; description?: string; argumentHint?: string }>> {
    const live = this.live.get(threadId);
    if (!live || live.runtime !== "claude") return [];
    try {
      const res = (await live.proc.conn.request("commands/list")) as {
        commands?: Array<{ name?: string; description?: string; argumentHint?: string }>;
      } | null;
      return (res?.commands ?? [])
        .filter((c): c is { name: string; description?: string; argumentHint?: string } =>
          typeof c?.name === "string" && c.name.trim().length > 0,
        );
    } catch {
      return [];
    }
  }

  /**
   * Execute a native runtime RPC slash command on a live managed thread
   * (e.g. Codex `thread/compact/start` for `/compact`, `review/start` for `/review`).
   * Returns `handled: false` when the command should instead be sent as a normal turn prompt.
   */
  async executeNativeSlashCommand(
    threadId: string,
    rawCommand: string,
    rawArgs = "",
  ): Promise<{ handled: boolean; mode: "native_rpc" | "prompt"; message?: string }> {
    const command = rawCommand.replace(/^\/+/, "").trim().toLowerCase();
    const args = rawArgs.trim();
    const live = this.live.get(threadId);
    if (!live || live.runtime !== "codex") {
      return { handled: false, mode: "prompt" };
    }

    if (command === "compact") {
      const message = await this.compactCodexThread(live);
      return { handled: true, mode: "native_rpc", message };
    }

    if (command === "review") {
      await live.proc.conn.request("review/start", {
        threadId: live.providerThreadId,
        ...(args ? { instructions: args } : {}),
      });
      const ev = appendThreadEvent(this.db, {
        threadId,
        runId: live.activeTurn?.runId ?? null,
        type: "status",
        payload: {
          phase: "review",
          text: args ? `已触发 Codex 原生 Review: ${args}` : "已触发 Codex 原生 Review (/review)",
        },
      });
      publishLiveEvent({
        type: "thread.event",
        thread_id: threadId,
        payload: { event: ev },
      });
      return {
        handled: true,
        mode: "native_rpc",
        message: "已触发 Codex 原生 Review (/review)",
      };
    }

    return { handled: false, mode: "prompt" };
  }

  /**
   * Compact the live session's context with the runtime's own mechanism.
   * Codex exposes a control RPC; Claude compacts through its `/compact`
   * command, which has to run as a real turn so the executor keeps exclusive
   * control of the session for as long as the compaction works.
   */
  async compactThread(threadId: string): Promise<{ supported: boolean; message: string }> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live) throw errorWithStatus("会话未运行，无法压缩上下文", 409);
    if (live.activeTurn || live.submitting) {
      throw errorWithStatus("当前轮次正在执行中，请先等待完成或中断后再压缩上下文", 409);
    }
    if (live.runtime === "codex") {
      return { supported: true, message: await this.compactCodexThread(live) };
    }
    if (live.runtime === "claude") {
      await this.enqueuePrompt(threadId, { prompt: "/compact" });
      return { supported: true, message: "已触发 Claude 原生上下文压缩 (/compact)" };
    }
    throw errorWithStatus("当前运行时不支持原生上下文压缩", 409);
  }

  private async compactCodexThread(live: LiveThreadProcess): Promise<string> {
    await live.proc.conn.request("thread/compact/start", {
      threadId: live.providerThreadId,
    });
    const ev = appendThreadEvent(this.db, {
      threadId: live.threadId,
      runId: live.activeTurn?.runId ?? null,
      type: "status",
      payload: { phase: "compact", text: "已触发 Codex 原生上下文压缩 (/compact)" },
    });
    publishLiveEvent({
      type: "thread.event",
      thread_id: live.threadId,
      payload: { event: ev },
    });
    return "已触发 Codex 原生上下文压缩 (/compact)";
  }

  /** Latest context usage; asks the runtime when it can answer, else reports what notifications carried. */
  async getContextUsage(threadId: string): Promise<ThreadContextUsageResponse> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live) return { thread_id: threadId, supported: false, usage: null };
    if (live.adapter.getContextUsage) {
      const queried = await live.adapter
        .getContextUsage(live.proc.conn, live.providerThreadId)
        .catch(() => null);
      if (queried && this.live.get(threadId) === live) {
        const before = JSON.stringify(live.contextUsage);
        this.applyContextUsage(live, queried);
        if (JSON.stringify(live.contextUsage) !== before) {
          this.publishUsageFrame(live);
        }
      }
    }
    return {
      thread_id: threadId,
      supported: live.contextUsage !== null,
      usage: live.contextUsage,
    };
  }

  /** MCP server connection states of the live session; the config (with its secrets) never leaves the runtime. */
  async getRuntimeMcpServers(threadId: string): Promise<ThreadMcpServersResponse> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live || !live.adapter.mcpStatus) {
      return { thread_id: threadId, supported: false, servers: [] };
    }
    try {
      const servers = await live.adapter.mcpStatus(live.proc.conn, live.providerThreadId);
      return {
        thread_id: threadId,
        supported: servers !== null,
        servers: servers ?? [],
      };
    } catch (err) {
      if (isUnsupportedSdkMethod(err)) {
        return { thread_id: threadId, supported: false, servers: [] };
      }
      // The surface exists but the runtime could not answer: say so rather
      // than pretending the session has no servers.
      return { thread_id: threadId, supported: true, servers: [], error: errText(err) };
    }
  }

  private attachmentReferenced(threadId: string): (file: string) => boolean {
    const stmt = this.db.prepare(
      `SELECT 1 FROM thread_events
       WHERE thread_id = ? AND type = 'user' AND payload_json LIKE ?
       LIMIT 1`,
    );
    // File names are UUID-based, so they contain none of LIKE's wildcards.
    return (file) => Boolean(stmt.get(threadId, `%${file}%`));
  }

  /** Drop uploads older than the grace period that never became part of a message. */
  pruneOrphanAttachments(threadId: string): number {
    const dataDir = this.resolveDataDir();
    if (!dataDir) return 0;
    return pruneUnreferencedAttachments(dataDir, threadId, this.attachmentReferenced(threadId));
  }

  /** Remove one upload that was never sent; an image that is part of history is kept. */
  deleteUnsentAttachment(threadId: string, file: string): boolean {
    const dataDir = this.resolveDataDir();
    if (!dataDir) return false;
    return deleteUnreferencedAttachment(dataDir, threadId, file, this.attachmentReferenced(threadId));
  }

  async reconnectRuntimeMcpServer(
    threadId: string,
    serverName: string,
  ): Promise<ThreadMcpServerActionResponse> {
    const live = await this.requireRuntimeMcpServer(threadId, serverName);
    try {
      await live.adapter.mcpReconnect!(live.proc.conn, live.providerThreadId, serverName);
    } catch (err) {
      throw errorWithStatus(`MCP 重连失败：${errText(err)}`, 409);
    }
    this.announceRuntimeMcpChange(live);
    return { ok: true, supported: true };
  }

  async toggleRuntimeMcpServer(
    threadId: string,
    serverName: string,
    enabled: boolean,
  ): Promise<ThreadMcpServerActionResponse> {
    const live = await this.requireRuntimeMcpServer(threadId, serverName);
    try {
      await live.adapter.mcpToggle!(live.proc.conn, live.providerThreadId, serverName, enabled);
    } catch (err) {
      throw errorWithStatus(`MCP 切换失败：${errText(err)}`, 409);
    }
    this.announceRuntimeMcpChange(live);
    return { ok: true, supported: true };
  }

  async reloadRuntimeSkills(threadId: string): Promise<ThreadReloadSkillsResponse> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live || !live.adapter.reloadSkills) {
      return { supported: false, ok: false, skills: [], commands: [] };
    }
    let res: Awaited<ReturnType<NonNullable<RuntimeAdapter["reloadSkills"]>>>;
    try {
      // Reloading plugins swaps the session's tool list, so it only happens
      // between turns; skills are inert files and reload at any time.
      res = await live.adapter.reloadSkills(live.proc.conn, live.providerThreadId, !live.activeTurn);
    } catch (err) {
      throw errorWithStatus(`重载 Skills 失败：${errText(err)}`, 409);
    }
    if (!res) return { supported: false, ok: false, skills: [], commands: [] };
    const ev = appendThreadEvent(this.db, {
      threadId,
      runId: live.activeTurn?.runId ?? null,
      type: "status",
      payload: { phase: "skills_reloaded", skillCount: res.skills.length },
    });
    publishLiveEvent({
      type: "thread.event",
      thread_id: threadId,
      payload: { event: ev },
    });
    publishLiveEvent({
      type: "thread.updated",
      project_id: thread.project_id,
      thread_id: threadId,
      payload: { action: "runtime_skills_reloaded" },
    });
    return {
      supported: true,
      ok: true,
      skills: res.skills,
      commands: res.commands,
      plugins_reloaded: res.pluginsReloaded,
    };
  }

  /**
   * Resolve one MCP server of a live session. The name is checked against the
   * runtime's own reported list, so only servers that really exist in this
   * session can be reconnected or toggled.
   */
  private async requireRuntimeMcpServer(
    threadId: string,
    serverName: string,
  ): Promise<LiveThreadProcess> {
    const name = typeof serverName === "string" ? serverName : "";
    if (!MCP_SERVER_NAME_RE.test(name)) {
      throw errorWithStatus("无效的 MCP 服务器名称", 400);
    }
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live || !live.adapter.mcpStatus || !live.adapter.mcpReconnect || !live.adapter.mcpToggle) {
      throw errorWithStatus("当前会话不支持运行时 MCP 管理", 409);
    }
    const servers = await live.adapter.mcpStatus(live.proc.conn, live.providerThreadId);
    if (servers === null) throw errorWithStatus("当前会话不支持运行时 MCP 管理", 409);
    if (!servers.some((s) => s.name === name)) {
      throw errorWithStatus("MCP 服务器不存在", 404);
    }
    if (this.live.get(threadId) !== live) throw errorWithStatus("会话连接已变化，请重试", 409);
    return live;
  }

  private announceRuntimeMcpChange(live: LiveThreadProcess): void {
    publishLiveEvent({
      type: "thread.updated",
      project_id: live.projectId,
      thread_id: live.threadId,
      payload: { action: "runtime_mcp_updated" },
    });
  }

  /** Stop one background task (subagent or background shell) of the live session. */
  async stopBackgroundTask(
    threadId: string,
    taskId: string,
  ): Promise<{ ok: boolean; supported: boolean }> {
    const id = typeof taskId === "string" ? taskId : "";
    if (!RUNTIME_ID_RE.test(id)) throw errorWithStatus("无效的任务 ID", 400);
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live || !live.adapter.stopTask) {
      throw errorWithStatus("当前会话不支持单独停止后台任务", 409);
    }
    if (!live.tasks.has(id)) throw errorWithStatus("任务不存在或已结束", 404);
    try {
      await live.adapter.stopTask(live.proc.conn, live.providerThreadId, id);
    } catch (err) {
      throw errorWithStatus(`停止任务失败：${errText(err)}`, 409);
    }
    // The runtime follows up with a task_notification; drop it now so it cannot be stopped twice.
    live.tasks.delete(id);
    publishLiveEvent({
      type: "thread.updated",
      project_id: live.projectId,
      thread_id: live.threadId,
      payload: { action: "task_stopped", task_id: id },
    });
    return { ok: true, supported: true };
  }

  async resolveApproval(
    threadId: string,
    approvalId: number,
    decision: unknown,
    extra?: ApprovalResponseExtra,
  ): Promise<{ ok: true } | { ok: false; status: number; reason: string }> {
    if (!isApprovalDecision(decision)) {
      return { ok: false, status: 400, reason: "decision must be accept | decline | cancel" };
    }
    const live = this.live.get(threadId);
    if (!live) return { ok: false, status: 409, reason: "thread is not live" };
    const existing = getThreadApproval(this.db, approvalId);
    if (!existing || existing.thread_id !== threadId) {
      return { ok: false, status: 404, reason: "approval not found" };
    }
    if (existing.state !== "pending") {
      return { ok: false, status: 409, reason: `approval already ${existing.state}` };
    }
    const rpcId = live.liveApprovals.get(approvalId);
    if (rpcId === undefined) {
      return { ok: false, status: 409, reason: "approval is not answerable on this connection" };
    }

    const approvalKind = existing.kind as CanonicalApprovalKind;
    const wireResponse = live.adapter.formatApprovalResponse
      ? live.adapter.formatApprovalResponse(decision, extra, approvalKind)
      : {
          decision,
          ...(extra?.optionId ? { optionId: extra.optionId } : {}),
          ...(extra?.answers ? { answers: extra.answers } : {}),
        };
    try {
      live.adapter.respond(live.proc.conn, rpcId, wireResponse);
    } catch {
      return { ok: false, status: 409, reason: "thread connection closed" };
    }

    // Redact answers to `isSecret` questions before persisting to SQLite/events.
    const secretIds = new Set<string>();
    const rawQuestions = Array.isArray(existing.payload?.questions)
      ? existing.payload.questions
      : [];
    for (const q of rawQuestions) {
      if (q && typeof q === "object") {
        const rec = q as Record<string, unknown>;
        if (rec.isSecret === true && typeof rec.id === "string") {
          secretIds.add(rec.id);
        }
      }
    }
    const persistedExtra: ApprovalResponseExtra | undefined = extra
      ? {
          ...extra,
          ...(extra.answers && secretIds.size > 0
            ? {
                answers: Object.fromEntries(
                  Object.entries(extra.answers).map(([k, v]) => [
                    k,
                    secretIds.has(k) ? "[REDACTED]" : v,
                  ]),
                ),
              }
            : {}),
        }
      : undefined;

    const outcome = resolveThreadApprovalRow(this.db, {
      approvalId,
      decision,
      extra: persistedExtra,
    });
    if (!outcome.ok) return outcome;
    live.liveApprovals.delete(approvalId);

    const stillPending = listPendingThreadApprovals(this.db, { threadId });
    if (stillPending.length === 0) {
      updateThreadRun(this.db, existing.run_id, { state: "running" }, ["waiting_approval"]);
      updateThread(this.db, threadId, { state: "running" });
    }

    const thread = getThread(this.db, threadId);
    const ev = appendThreadEvent(this.db, {
      threadId,
      runId: existing.run_id,
      type: "approval",
      payload: {
        phase: "resolved",
        approvalId,
        decision,
        ...(persistedExtra?.optionId ? { optionId: persistedExtra.optionId } : {}),
        ...(persistedExtra?.answers ? { answers: persistedExtra.answers } : {}),
      },
    });
    publishLiveEvent({
      type: "thread.event",
      project_id: thread?.project_id ?? null,
      thread_id: threadId,
      room_id: existing.room_id ?? null,
      payload: { event: ev },
    });
    publishLiveEvent({
      type: "approval.updated",
      project_id: thread?.project_id ?? null,
      thread_id: threadId,
      room_id: existing.room_id ?? null,
      payload: { action: "resolved", approval: outcome.row },
    });
    if (thread) {
      publishLiveEvent({
        type: "thread.updated",
        project_id: thread.project_id,
        thread_id: threadId,
        payload: { action: "approval_resolved", thread: this.decorateThread(thread) },
      });
    }
    return { ok: true };
  }

  /**
   * Restore tracked files to their state at a user message through the live
   * runtime's own file checkpointing. Resolves to null when the session offers
   * no file-level rewind; a rewind the runtime refuses comes back as
   * `can_rewind: false` with its reason.
   */
  async rewindFiles(
    threadId: string,
    userMessageId: string,
    dryRun: boolean,
  ): Promise<ThreadRewindFilesResponse> {
    const id = typeof userMessageId === "string" ? userMessageId : "";
    if (!RUNTIME_ID_RE.test(id)) throw errorWithStatus("无效的消息 ID", 400);
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    // Only messages that opened a turn of this thread are rewind anchors;
    // an id belonging to any other conversation is simply not found.
    const cp = findThreadCheckpointByProviderMessage(this.db, threadId, id);
    if (!cp) throw errorWithStatus("该消息没有可回滚的检查点", 404);
    const live = this.live.get(threadId);
    if (live?.activeTurn || live?.submitting) {
      throw errorWithStatus("当前轮次正在执行中，请先等待完成或中断后再回滚文件", 409);
    }
    const native = await this.tryNativeRewind(live, id, dryRun);
    if (!native) {
      if (!dryRun) {
        throw errorWithStatus("仅运行中的 Claude 会话支持文件级回滚", 409);
      }
      return {
        supported: false,
        can_rewind: false,
        dry_run: true,
        error: "仅运行中的 Claude 会话支持文件级回滚",
      };
    }
    if (!dryRun && native.can_rewind) {
      this.recordRestore(thread, cp.id, cp.run_id, {
        mode: "native",
        filesChanged: native.files_changed?.length ?? 0,
        insertions: native.insertions ?? null,
        deletions: native.deletions ?? null,
      });
    }
    return native;
  }

  /**
   * Roll a thread's working directory back to a previously captured checkpoint.
   * A live Claude SDK session restores files through its own checkpointing
   * (the exact per-file state at that message); every other session, and any
   * rewind the runtime refuses, falls back to the invisible Git snapshot.
   */
  async rollbackCheckpoint(
    threadId: string,
    checkpointId: number,
  ): Promise<{ ok: true; checkpoint_id: number; mode: "native" | "git" }> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw Object.assign(new Error("thread not found"), { statusCode: 404 });
    const live = this.live.get(threadId);
    if (live?.activeTurn || live?.submitting) {
      throw Object.assign(new Error("当前轮次正在执行中，请先等待完成或中断后再回滚快照"), {
        statusCode: 409,
      });
    }
    const cp = getThreadCheckpoint(this.db, checkpointId);
    if (!cp || cp.thread_id !== threadId) {
      throw Object.assign(new Error("checkpoint not found"), { statusCode: 404 });
    }
    if (cp.provider_message_id) {
      try {
        const native = await this.tryNativeRewind(live, cp.provider_message_id, false);
        if (native?.can_rewind) {
          this.recordRestore(thread, cp.id, cp.run_id, {
            mode: "native",
            filesChanged: native.files_changed?.length ?? 0,
            insertions: native.insertions ?? null,
            deletions: native.deletions ?? null,
          });
          return { ok: true, checkpoint_id: cp.id, mode: "native" };
        }
      } catch (err) {
        logger.warn(
          { err: errText(err), threadId, checkpointId },
          "native rewindFiles failed during rollbackCheckpoint; falling back to git snapshot",
        );
      }
    }
    rollbackToCheckpoint(thread.workdir, cp.ref_name);
    this.recordRestore(thread, cp.id, cp.run_id, { mode: "git" });
    return { ok: true, checkpoint_id: cp.id, mode: "git" };
  }

  /** Run the native rewind; null when unavailable, never throws for a refused rewind. */
  private async tryNativeRewind(
    live: LiveThreadProcess | null | undefined,
    userMessageId: string,
    dryRun: boolean,
  ): Promise<ThreadRewindFilesResponse | null> {
    if (!live || live.runtime !== "claude" || !live.adapter.rewindFiles) return null;
    try {
      const res = await live.adapter.rewindFiles(
        live.proc.conn,
        live.providerThreadId,
        userMessageId,
        dryRun,
      );
      return res ?? null;
    } catch (err) {
      if (!dryRun) {
        throw errorWithStatus(
          `文件回滚失败：${err instanceof Error ? err.message : String(err)}`,
          409,
        );
      }
      return {
        supported: true,
        can_rewind: false,
        dry_run: true,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private recordRestore(
    thread: AgentThread,
    checkpointId: number,
    runId: number | null,
    detail: { mode: "native" | "git"; filesChanged?: number; insertions?: number | null; deletions?: number | null },
  ): void {
    const ev = appendThreadEvent(this.db, {
      threadId: thread.id,
      runId,
      type: "status",
      payload: {
        phase: "checkpoint_restored",
        checkpointId,
        mode: detail.mode,
        ...(detail.filesChanged !== undefined ? { filesChanged: detail.filesChanged } : {}),
        ...(detail.insertions !== undefined && detail.insertions !== null
          ? { insertions: detail.insertions }
          : {}),
        ...(detail.deletions !== undefined && detail.deletions !== null
          ? { deletions: detail.deletions }
          : {}),
      },
    });
    publishLiveEvent({
      type: "thread.event",
      project_id: thread.project_id,
      thread_id: thread.id,
      payload: { event: ev },
    });
    publishLiveEvent({
      type: "git.dirty",
      project_id: thread.project_id,
      thread_id: thread.id,
      payload: { reason: "checkpoint_restored", checkpointId },
    });
  }

  /**
   * In-place Fork & Handoff: stop and archive the source thread, package its
   * recent outputs + pinned project/room memories into a `handoff` context entry,
   * and launch a fresh Agent Thread on the target runtime inheriting the exact
   * same workdir / worktree so work continues without corrupting heterogeneous caches.
   */
  async forkAndHandoff(
    sourceThreadId: string,
    input: {
      target_runtime: RuntimeId;
      model?: string | null;
      name?: string;
      prompt?: string;
      approval_mode?: ApprovalMode;
      summary_override?: string;
    },
  ): Promise<ForkHandoffResult> {
    if (!isValidRuntime(input.target_runtime)) {
      throw Object.assign(new Error(`unsupported runtime: ${input.target_runtime}`), { statusCode: 400 });
    }
    const source = getThread(this.db, sourceThreadId);
    if (!source) throw Object.assign(new Error("source thread not found"), { statusCode: 404 });

    // Archive source thread first so it releases the single-writer lock on the workdir.
    if (this.live.has(sourceThreadId)) {
      await this.stopThread(sourceThreadId);
    }

    const recentRuns = listThreadRuns(this.db, sourceThreadId, 8).reverse();
    const runBlocks = recentRuns
      .filter((r) => r.final_text || r.prompt)
      .map(
        (r, i) =>
          `### 轮次 ${i + 1} (${r.state})\n- 提问：${r.prompt.slice(0, 400)}\n- 产出：${(r.final_text ?? r.error_code ?? "").slice(0, 1000)}`,
      );
    const pinnedRows = this.db
      .prepare(
        `SELECT title, kind, content FROM context_entries
         WHERE pinned = 1 AND (project_id = ? OR thread_id = ?)
         ORDER BY id DESC LIMIT 12`,
      )
      .all(source.project_id ?? -1, source.id) as Array<{
      title: string;
      kind: string;
      content: string;
    }>;

    const summary =
      input.summary_override?.trim() ||
      [
        `# 原地接力交接包：${source.name} (${source.runtime}) → ${input.target_runtime}`,
        `- 工作目录：${source.workdir}`,
        ...(source.worktree_branch ? [`- Worktree 分支：${source.worktree_branch}`] : []),
        ...(pinnedRows.length > 0
          ? [
              `\n## 置顶共享记忆`,
              ...pinnedRows.map((p) => `- [${p.kind}] **${p.title}**：${p.content.slice(0, 400)}`),
            ]
          : []),
        ...(runBlocks.length > 0 ? [`\n## 前序关键进展`, ...runBlocks] : []),
      ].join("\n");

    const contextEntry = publishContext(this.db, {
      thread_id: source.id,
      project_id: source.project_id,
      room_id: source.room_ids?.[0] ?? null,
      kind: "handoff",
      pinned: false,
      title: `原地接力：${source.name} (${source.runtime} → ${input.target_runtime})`,
      content: summary,
      tags: ["fork-handoff", `from:${source.runtime}`, `to:${input.target_runtime}`],
    });

    // Inherit workdir & worktree metadata onto the newly forked thread.
    const nextName = input.name?.trim() || `${source.name} → ${input.target_runtime}`;
    const forked = insertThread(this.db, {
      project_id: source.project_id,
      name: nextName,
      kind: "managed",
      runtime: input.target_runtime,
      state: "idle",
      approval_mode: input.approval_mode ?? source.approval_mode,
      workdir: source.workdir,
      worktree_path: source.worktree_path,
      worktree_branch: source.worktree_branch,
      base_branch: source.base_branch,
      model: input.model ?? null,
      instructions: source.instructions,
      extra_env: source.extra_env,
      parent_thread_id: source.id,
      last_synced_context_id: contextEntry.id,
    });

    // Detach worktree ownership from the archived source thread so cleanup belongs to the successor.
    if (source.worktree_path) {
      updateThread(this.db, source.id, {
        worktree_path: null,
        worktree_branch: null,
      });
    }

    await this.spawnAndAttach(forked, false);

    const handoffPrompt = [
      `[原地接力 #${contextEntry.id}] 你正在同一工作区接手前序 Agent「${source.name} (${source.runtime})」的任务。`,
      input.prompt?.trim() ? `\n**接下来需要你完成**：\n${input.prompt.trim()}` : "",
      `\n---\n${summary}`,
    ]
      .filter(Boolean)
      .join("\n");

    const { run } = await this.enqueuePrompt(forked.id, { prompt: handoffPrompt });
    const updatedSource = this.decorateThread(getThread(this.db, source.id)!);
    const updatedTarget = this.decorateThread(getThread(this.db, forked.id)!);

    publishLiveEvent({
      type: "thread.updated",
      project_id: updatedTarget.project_id,
      thread_id: updatedTarget.id,
      payload: { action: "forked", source_thread_id: updatedSource.id, thread: updatedTarget },
    });

    return {
      source_thread: updatedSource,
      target_thread: updatedTarget,
      context_entry: contextEntry,
      run,
      summary_chars: summary.length,
    };
  }

  /** Delete a thread, stop any child process, recycle invisible checkpoints, and optionally remove worktree. */
  async deleteThread(
    threadId: string,
    opts: { removeWorktree?: boolean } = {},
  ): Promise<boolean> {
    const thread = getThread(this.db, threadId);
    if (!thread) return false;
    if (this.live.has(threadId)) {
      await this.stopThread(threadId);
    }
    deleteThreadCheckpoints(thread.workdir, threadId);
    deleteThreadAttachments(this.resolveDataDir(), threadId);
    if (opts.removeWorktree && thread.worktree_path) {
      const project = thread.project_id ? getProject(this.db, thread.project_id) : null;
      if (project?.root_path) {
        cleanupWorktree(project.root_path, thread.worktree_path, thread.worktree_branch, true);
      }
    }
    const deleted = deleteThreadRow(this.db, threadId);
    if (deleted) {
      publishLiveEvent({
        type: "thread.updated",
        project_id: thread.project_id,
        thread_id: threadId,
        payload: { action: "deleted", thread_id: threadId },
      });
    }
    return deleted;
  }

  /** Clean up worktree after ensuring thread is stopped. */
  async cleanupThreadWorktree(threadId: string): Promise<AgentThread> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw Object.assign(new Error("thread not found"), { statusCode: 404 });
    if (!thread.worktree_path) {
      throw Object.assign(new Error("该 Agent 未绑定独立 Worktree"), { statusCode: 400 });
    }
    if (this.live.has(threadId)) {
      await this.stopThread(threadId);
    }
    deleteThreadCheckpoints(thread.workdir, threadId);
    const project = thread.project_id ? getProject(this.db, thread.project_id) : null;
    if (!project) {
      throw Object.assign(new Error("找不到所属项目，无法清理 Worktree"), { statusCode: 400 });
    }
    cleanupWorktree(project.root_path, thread.worktree_path, thread.worktree_branch, true);
    const updated = this.decorateThread(
      updateThread(this.db, threadId, {
        workdir: project.root_path,
        worktree_path: null,
        worktree_branch: null,
      })!,
    );
    publishLiveEvent({
      type: "thread.updated",
      project_id: updated.project_id,
      thread_id: updated.id,
      payload: { action: "worktree_cleaned", thread: updated },
    });
    return updated;
  }

  startQueuePolling(intervalMs = 2000): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      if (!this.db.open) return;
      for (const [threadId, live] of this.live) {
        try {
          heartbeatThread(this.db, threadId);
          if (!live.activeTurn && !live.submitting) {
            void this.pump(threadId);
          }
        } catch {
          // ignore transient lock
        }
      }
    }, intervalMs);
    this.pollTimer.unref?.();
  }

  stopQueuePolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  async shutdown(): Promise<void> {
    this.stopQueuePolling();
    const active = [...this.live.values()];
    this.live.clear();
    for (const live of active) {
      if (this.db.open) {
        const inFlightId = live.activeTurn?.runId ?? live.submittingRunId;
        if (inFlightId !== null) this.flushPartialStream(live, inFlightId);
        expireThreadApprovals(this.db, live.threadId);
        updateThread(this.db, live.threadId, { state: "stopped", active_turn_id: null, pid: null });
      }
      live.tasks.clear();
      live.proc.kill();
    }
    await Promise.all(active.map((l) => l.proc.exited));
  }

  // ---- Internal lifecycle & protocol pump ----

  private makeRouter(): { router: { live: LiveThreadProcess | null }; handlers: RpcHandlers } {
    const router: { live: LiveThreadProcess | null } = { live: null };
    const handlers: RpcHandlers = {
      onNotification: (method, params) => {
        const live = router.live;
        if (!live) return;
        if (live.submitting) {
          live.deferred.push({ kind: "notification", method, params });
          return;
        }
        this.dispatchFrame(live, { kind: "notification", method, params });
      },
      onServerRequest: (id, method, params) => {
        const live = router.live;
        if (!live) return;
        if (live.submitting) {
          live.deferred.push({ kind: "server_request", id, method, params });
          return;
        }
        this.dispatchFrame(live, { kind: "server_request", id, method, params });
      },
      onProtocolError: (message) => {
        const live = router.live;
        if (!live || !this.db.open) return;
        appendThreadEvent(this.db, {
          threadId: live.threadId,
          runId: live.activeTurn?.runId ?? null,
          type: "error",
          payload: { phase: "protocol", message },
        });
      },
    };
    return { router, handlers };
  }

  private async spawnAndAttach(thread: AgentThread, isResume: boolean): Promise<void> {
    const adapter = this.getAdapter(thread.runtime);
    const spec = toLaunchSpec(thread);
    const launchOpts: ManagedLaunchOptions =
      isResume && thread.provider_thread_id ? { resumeThreadId: thread.provider_thread_id } : {};
    const launch = this.opts.resolveLaunch
      ? this.opts.resolveLaunch(thread.runtime, spec, launchOpts)
      : adapter.defaultLaunch(this.db, spec, launchOpts);

    const { router, handlers } = this.makeRouter();
    const rpcOptions = this.opts.rpcOptions ?? { requestTimeoutMs: 30_000 };
    const useCustomLauncher = !this.opts.resolveLaunch && typeof adapter.spawnProcess === "function";
    const proc: ManagedProcessLike = useCustomLauncher
      ? adapter.spawnProcess!(launch, handlers, rpcOptions)
      : spawnAppServer({
          executable: launch.executable,
          args: launch.args,
          cwd: launch.cwd,
          env: launch.env,
          handlers,
          rpcOptions,
          createConnection: adapter.createConnection,
        });

    const ownerToken = randomUUID();
    const live: LiveThreadProcess = {
      threadId: thread.id,
      runtime: thread.runtime,
      adapter,
      ownerToken,
      providerThreadId: thread.provider_thread_id ?? "",
      proc,
      activeTurn: null,
      submitting: false,
      submittingRunId: null,
      deferred: [],
      agentTexts: [],
      liveApprovals: new Map(),
      projectId: thread.project_id,
      liveSeq: 0,
      stream: emptyStream(),
      toolOutputs: new Map(),
      contextUsage: null,
      tasks: new Map(),
      lastTextFrameAt: 0,
      lastThinkingFrameAt: 0,
      pendingTextDelta: "",
      pendingThinkingDelta: "",
      pendingTextRunId: null,
      pendingThinkingRunId: null,
      textFlushTimer: null,
      thinkingFlushTimer: null,
    };

    try {
      await adapter.initialize(proc.conn);
      if (isResume && thread.provider_thread_id) {
        const resumed = await adapter.resumeThread(proc.conn, spec, thread.provider_thread_id, {
          db: this.db,
          threadId: thread.id,
        });
        live.providerThreadId = resumed.threadId;
      } else {
        live.providerThreadId = await adapter.startThread(proc.conn, spec, thread.workdir, {
          db: this.db,
          threadId: thread.id,
        });
      }

      updateThread(this.db, thread.id, {
        state: "idle",
        provider_thread_id: live.providerThreadId,
        owner_token: ownerToken,
        active_turn_id: null,
        pid: proc.child.pid ?? null,
        last_seen_at: nowIso(),
      });

      router.live = live;
      this.live.set(thread.id, live);
      void this.refreshDiscoveredModels(live);
      void proc.exited.then(() => {
        if (this.live.get(thread.id) === live) {
          this.handleChildDeath(live);
        }
      });
      logger.info(
        { threadId: thread.id, runtime: thread.runtime, providerThreadId: live.providerThreadId },
        "v2 agent thread live",
      );
    } catch (err) {
      this.live.delete(thread.id);
      proc.kill();
      throw err;
    }
  }

  private async refreshDiscoveredModels(live: LiveThreadProcess): Promise<void> {
    if (!live.adapter.discoverModels) return;
    try {
      const discovered = await live.adapter.discoverModels(live.proc.conn, live.providerThreadId);
      if (!discovered || this.live.get(live.threadId) !== live) return;
      if (discovered.models.length > 0) {
        live.discoveredModels = discovered.models;
      }
      if (discovered.modelOptions && discovered.modelOptions.length > 0) {
        live.discoveredModelOptions = discovered.modelOptions;
      }
      if (discovered.activeModel) {
        live.activeModel = discovered.activeModel;
      }
      if (discovered.activeEffort) {
        live.activeEffort = discovered.activeEffort;
      }
      recordDiscoveredRuntimeModels(
        live.runtime,
        discovered.models,
        discovered.activeModel,
        discovered.modelOptions,
        discovered.activeEffort,
      );
      publishLiveEvent({
        type: "thread.updated",
        thread_id: live.threadId,
        payload: { action: "models_discovered" },
      });
      publishLiveEvent({
        type: "project.updated",
        payload: { action: "cli_models_discovered", runtime: live.runtime },
      });
    } catch {
      // Best-effort discovery; never interrupt live session startup.
    }
  }

  private async pump(threadId: string): Promise<void> {
    const live = this.live.get(threadId);
    if (!live || live.activeTurn || live.submitting) return;
    const claimed = claimNextQueuedRun(this.db, threadId);
    if (!claimed) return;

    const thread = getThread(this.db, threadId);
    if (!thread) return;

    // 1. Pre-turn invisible Git checkpoint (zero pollution to staging/log/stash).
    const cpSnap = createInvisibleCheckpoint(thread.workdir, threadId, claimed.id);
    let checkpointId: number | null = claimed.checkpoint_id ?? null;
    if (cpSnap) {
      const cpRow = recordThreadCheckpoint(this.db, {
        threadId,
        runId: claimed.id,
        refName: cpSnap.refName,
        treeSha: cpSnap.treeSha,
        commitSha: cpSnap.commitSha,
        summary: claimed.prompt.slice(0, 120),
      });
      updateThreadRun(this.db, claimed.id, { checkpoint_id: cpRow.id });
      checkpointId = cpRow.id;
      const ev = appendThreadEvent(this.db, {
        threadId,
        runId: claimed.id,
        type: "status",
        payload: { phase: "checkpoint", checkpointId: cpRow.id, refName: cpRow.ref_name },
      });
      publishLiveEvent({
        type: "thread.event",
        project_id: thread.project_id,
        thread_id: threadId,
        payload: { event: ev },
      });
    }

    // 2. Prompt-Cache-friendly incremental pinned memory append. A bare slash
    //    command must reach the runtime verbatim (Claude only recognizes a
    //    command when the whole message is the command), so the suffix waits
    //    for the next ordinary turn instead of being folded in here.
    const inc = collectIncrementalPinnedMemory(this.db, {
      projectId: thread.project_id,
      roomId: claimed.room_id,
      afterId: thread.last_synced_context_id,
    });
    const isBareCommand = /^\/[\w:-]+$/.test(claimed.prompt.trim());
    const effectivePrompt =
      inc.suffix && !isBareCommand ? `${claimed.prompt}${inc.suffix}` : claimed.prompt;
    if (inc.count > 0 && inc.maxId > thread.last_synced_context_id && !isBareCommand) {
      updateThread(this.db, threadId, { last_synced_context_id: inc.maxId });
    }

    live.submitting = true;
    live.submittingRunId = claimed.id;
    live.agentTexts = [];
    live.deferred = [];
    // Each turn starts with clean live-state accumulators.
    this.clearPendingStreamFlush(live);
    live.stream = emptyStream();
    live.toolOutputs.clear();

    try {
      const turnAttachments = this.claimedAttachments(thread, claimed.id);
      const turnId = await live.adapter.startTurn(live.proc.conn, live.providerThreadId, {
        text: effectivePrompt,
        clientMessageId: claimed.id,
        ...(turnAttachments.length > 0 ? { attachments: turnAttachments } : {}),
      });
      live.submitting = false;
      live.submittingRunId = null;
      live.activeTurn = { runId: claimed.id, turnId };
      this.recordProviderMessageId(live, turnId, checkpointId);
      updateThreadRun(this.db, claimed.id, { state: "running", turn_id: turnId }, ["submitting"]);
      updateThread(this.db, threadId, { state: "running", active_turn_id: turnId });
      publishLiveEvent({
        type: "thread.updated",
        project_id: thread.project_id,
        thread_id: threadId,
        room_id: claimed.room_id,
        payload: { action: "turn_started", thread: this.decorateThread(getThread(this.db, threadId)!) },
      });
      this.flushDeferred(live);
    } catch (err) {
      live.submitting = false;
      live.submittingRunId = null;
      live.deferred = [];
      const message = err instanceof Error ? err.message : String(err);
      updateThreadRun(this.db, claimed.id, { state: "failed", error_code: message.slice(0, 500) });
      updateThread(this.db, threadId, { state: "idle", active_turn_id: null });
      appendThreadEvent(this.db, {
        threadId,
        runId: claimed.id,
        type: "error",
        payload: { phase: "submit_failed", error: message.slice(0, 500) },
      });
      this.notifyFinalized(claimed, "failed", null, message.slice(0, 500));
      await this.pump(threadId);
    }
  }

  private dispatchFrame(live: LiveThreadProcess, frame: RawFrame): void {
    try {
      if (frame.kind === "notification") {
        this.handleNotification(live, frame.method, frame.params);
      } else {
        this.handleServerRequest(live, frame.id!, frame.method, frame.params);
      }
    } catch (err) {
      logger.error({ threadId: live.threadId, err }, "v2 thread frame handler error");
    }
  }

  private flushDeferred(live: LiveThreadProcess): void {
    for (let guard = 0; guard < 1000 && live.deferred.length > 0; guard++) {
      const batch = live.deferred.splice(0, live.deferred.length);
      for (const f of batch) this.dispatchFrame(live, f);
    }
  }

  private handleServerRequest(
    live: LiveThreadProcess,
    rpcId: number | string,
    method: string,
    params: unknown,
  ): void {
    const cls = live.adapter.classifyServerRequest(method, params, {
      threadId: live.providerThreadId,
      activeTurnId: live.activeTurn?.turnId ?? null,
    });
    if (cls.kind === "refuse") {
      if (live.proc.conn.respondError) {
        live.proc.conn.respondError(rpcId, -32601, cls.reason);
      } else {
        live.adapter.respond(live.proc.conn, rpcId, { error: cls.reason });
      }
      return;
    }

    const active = live.activeTurn;
    if (!active) return;
    const thread = getThread(this.db, live.threadId);
    const run = this.db.prepare(`SELECT room_id FROM thread_runs WHERE id = ?`).get(active.runId) as
      | { room_id: number | null }
      | undefined;

    // Auto-approve non-userInput requests when the session is in an auto/bypass mode,
    // or file edits when in accept-edits / acceptEdits mode.
    const mode = thread?.approval_mode ?? "ask";
    const autoApproveAll =
      mode === "auto" || mode === "bypassPermissions" || mode === "full-access";
    const autoApproveEdits =
      (mode === "accept-edits" || mode === "acceptEdits") && cls.approvalKind === "fileChange";
    if (thread && (autoApproveAll || autoApproveEdits) && cls.approvalKind !== "userInput") {
      const options = Array.isArray(cls.sanitized.options)
        ? (cls.sanitized.options as Array<{ optionId?: string; kind?: string }>)
        : [];
      const firstAllowOpt =
        options.find((o) => o.kind === "allow_once")?.optionId ??
        options.find((o) => o.kind?.startsWith("allow"))?.optionId ??
        options[0]?.optionId;
      const wireResponse = live.adapter.formatApprovalResponse
        ? live.adapter.formatApprovalResponse("accept", firstAllowOpt ? { optionId: firstAllowOpt } : undefined)
        : { decision: "accept", ...(firstAllowOpt ? { optionId: firstAllowOpt } : {}) };
      live.adapter.respond(live.proc.conn, rpcId, wireResponse);

      const approvalRow = recordThreadApproval(this.db, {
        threadId: live.threadId,
        runId: active.runId,
        rpcRequestId: JSON.stringify(rpcId),
        kind: cls.approvalKind,
        payload: cls.sanitized,
        state: "auto_approved",
        decision: "accept",
        response: { decision: "accept", ...(firstAllowOpt ? { optionId: firstAllowOpt } : {}), auto: true },
      });
      const ev = appendThreadEvent(this.db, {
        threadId: live.threadId,
        runId: active.runId,
        type: "approval",
        payload: {
          ...cls.sanitized,
          phase: "auto_approved",
          approvalId: approvalRow.id,
          kind: cls.approvalKind,
        },
      });
      publishLiveEvent({
        type: "thread.event",
        project_id: thread.project_id,
        thread_id: live.threadId,
        room_id: run?.room_id ?? null,
        payload: { event: ev },
      });
      publishLiveEvent({
        type: "approval.updated",
        project_id: thread.project_id,
        thread_id: live.threadId,
        room_id: run?.room_id ?? null,
        payload: { action: "auto_approved", approval: approvalRow },
      });
      return;
    }

    const row = recordThreadApproval(this.db, {
      threadId: live.threadId,
      runId: active.runId,
      rpcRequestId: JSON.stringify(rpcId),
      kind: cls.approvalKind,
      payload: cls.sanitized,
      state: "pending",
    });
    live.liveApprovals.set(row.id, rpcId);
    updateThreadRun(this.db, active.runId, { state: "waiting_approval" }, ["running"]);
    updateThread(this.db, live.threadId, { state: "waiting_approval" });

    const ev = appendThreadEvent(this.db, {
      threadId: live.threadId,
      runId: active.runId,
      type: "approval",
      payload: { ...cls.sanitized, phase: "requested", approvalId: row.id, kind: cls.approvalKind },
    });
    publishLiveEvent({
      type: "thread.event",
      project_id: thread?.project_id ?? null,
      thread_id: live.threadId,
      room_id: run?.room_id ?? null,
      payload: { event: ev },
    });
    publishLiveEvent({
      type: "approval.updated",
      project_id: thread?.project_id ?? null,
      thread_id: live.threadId,
      room_id: run?.room_id ?? null,
      payload: { action: "requested", approval: row },
    });
    if (thread) {
      publishLiveEvent({
        type: "thread.updated",
        project_id: thread.project_id,
        thread_id: live.threadId,
        room_id: run?.room_id ?? null,
        payload: { action: "waiting_approval", thread: this.decorateThread(getThread(this.db, live.threadId)!) },
      });
    }
  }

  private handleNotification(live: LiveThreadProcess, method: string, params: unknown): void {
    const normalized = live.adapter.normalizeNotification(method, params);
    if (!normalized) return;

    // Usage snapshots are state, not timeline rows: fold them in and stream the
    // merged snapshot, whichever way the notification itself is handled.
    if (normalized.usage) {
      this.applyContextUsage(live, normalized.usage);
      if (!normalized.ephemeral) this.publishUsageFrame(live);
    }

    if (normalized.ephemeral) {
      this.handleEphemeralNotification(live, normalized);
      return;
    }

    const matchesActive =
      live.activeTurn !== null &&
      (normalized.turnId === null || normalized.turnId === live.activeTurn.turnId);
    const turnId = normalized.turnId ?? (matchesActive ? live.activeTurn!.turnId : null);
    const runId = matchesActive ? live.activeTurn!.runId : null;
    const thread = getThread(this.db, live.threadId);
    const payload: Record<string, unknown> = {
      ...normalized.payload,
      ...(turnId ? { turnId } : {}),
    };

    // The complete block supersedes whatever was streamed for it, so its
    // buffer must not be mistaken for an unanswered reply later on. A block
    // that carries no text (an "item started" notice) finalizes nothing.
    if (normalized.type === "text" && typeof normalized.payload.text === "string") {
      this.clearPendingStreamFlush(live, "text");
      live.stream.text = "";
      live.stream.textTruncated = false;
    } else if (normalized.type === "thinking" && typeof normalized.payload.text === "string") {
      this.clearPendingStreamFlush(live, "thinking");
      live.stream.thinking = "";
      live.stream.thinkingTruncated = false;
    }

    // A turn cut short keeps what streamed so far as a partial reply, recorded
    // before the terminal row so the reply stays above it in the timeline.
    if (normalized.turnCompleted && normalized.turnCompleted.status !== "completed") {
      this.flushPartialStream(live, runId);
    }

    if (normalized.type === "tool") this.settleToolOutput(live, payload, runId);
    if (normalized.type === "status") {
      this.trackTaskEvent(live, payload);
      if (payload.phase === "compacted" && live.contextUsage) {
        live.contextUsage = { ...live.contextUsage, categories: [], updated_at: nowIso() };
        this.publishUsageFrame(live);
      }
    }

    const ev = appendThreadEvent(this.db, {
      threadId: live.threadId,
      runId,
      type: normalized.type,
      payload,
    });
    publishLiveEvent({
      type: "thread.event",
      project_id: thread?.project_id ?? live.projectId,
      thread_id: live.threadId,
      payload: { event: ev },
    });

    if (normalized.agentText !== null && matchesActive) {
      live.agentTexts.push(normalized.agentText);
    }
    if (normalized.turnCompleted) {
      this.finalizeTurn(live, normalized.turnCompleted);
    }
  }

  /**
   * Stream a high-frequency notification to live subscribers without writing
   * it to the event log. Text and thinking go out as deltas (throttled so a
   * burst coalesces into the next frame); command output goes out as the
   * bounded tail accumulated so far, which makes it safe to apply more than
   * once and self-healing after a reconnect.
   */
  private handleEphemeralNotification(live: LiveThreadProcess, normalized: NormalizedNotification): void {
    const payload = normalized.payload;
    const phase = typeof payload.phase === "string" ? payload.phase : "";
    const runId =
      live.activeTurn &&
      (normalized.turnId === null || normalized.turnId === live.activeTurn.turnId)
        ? live.activeTurn.runId
        : null;

    if (normalized.type === "status" && phase === "token_usage") {
      this.publishUsageFrame(live);
      return;
    }
    if (normalized.type === "status" && phase === "rate_limit") {
      this.applyRateLimits(live, payload.rate_limits);
      this.publishUsageFrame(live);
      return;
    }
    if (normalized.type === "status" && (phase === "task_progress" || phase === "task_updated")) {
      this.updateTrackedTask(live, payload);
    }

    if (normalized.type === "text" && phase === "delta") {
      const delta = typeof payload.delta === "string" ? payload.delta : "";
      if (!delta) return;
      this.appendStream(live, "text", delta);
      this.queueCoalescedStreamDelta(live, "text", delta, runId);
      return;
    } else if (normalized.type === "thinking" && payload.delta === true) {
      const delta = typeof payload.text === "string" ? payload.text : "";
      if (!delta) return;
      this.appendStream(live, "thinking", delta);
      this.queueCoalescedStreamDelta(live, "thinking", delta, runId);
      return;
    }

    if (normalized.type === "tool" && typeof payload.output === "string") {
      const frame = this.toolOutputFrame(payload);
      if (frame) {
        this.publishLiveFrame(live, { type: "tool", payload: frame, runId });
        return;
      }
    }

    if (normalized.type === "tool" && phase === "output_delta") {
      const key = this.toolOutputKey(payload);
      const delta = typeof payload.delta === "string" ? payload.delta : "";
      if (!key || !delta) return;
      const prev = live.toolOutputs.get(key.id) ?? { output: "", truncated: false };
      const clipped = clipTail(prev.output + delta, LIVE_TOOL_OUTPUT_MAX_CHARS);
      const next: LiveToolOutput = {
        output: clipped.text,
        truncated: prev.truncated || clipped.truncated,
      };
      live.toolOutputs.set(key.id, next);
      this.publishLiveFrame(live, {
        type: "tool",
        payload: {
          phase: "output_delta",
          [key.field]: key.id,
          output: next.output,
          ...(next.truncated ? { outputTruncated: true } : {}),
        },
        runId,
      });
      return;
    }

    this.publishLiveFrame(live, { type: normalized.type, payload, runId });
  }

  /**
   * Leading+trailing coalescing throttle: publish the first delta of a burst
   * immediately, buffer deltas arriving inside `liveFrameIntervalMs`, and flush
   * the full coalesced buffer once the window expires so zero tokens are lost.
   */
  private queueCoalescedStreamDelta(
    live: LiveThreadProcess,
    kind: "text" | "thinking",
    delta: string,
    runId: number | null,
  ): void {
    if (kind === "text") {
      live.pendingTextDelta += delta;
      live.pendingTextRunId = runId;
    } else {
      live.pendingThinkingDelta += delta;
      live.pendingThinkingRunId = runId;
    }
    const now = Date.now();
    const last = kind === "text" ? live.lastTextFrameAt : live.lastThinkingFrameAt;
    const elapsed = now - last;
    if (this.liveFrameIntervalMs <= 0 || elapsed >= this.liveFrameIntervalMs) {
      this.flushPendingStreamDelta(live, kind);
      return;
    }
    const existingTimer = kind === "text" ? live.textFlushTimer : live.thinkingFlushTimer;
    if (existingTimer) return;
    const waitMs = Math.max(1, this.liveFrameIntervalMs - elapsed);
    const timer = setTimeout(() => {
      if (kind === "text") live.textFlushTimer = null;
      else live.thinkingFlushTimer = null;
      this.flushPendingStreamDelta(live, kind);
    }, waitMs);
    timer.unref?.();
    if (kind === "text") live.textFlushTimer = timer;
    else live.thinkingFlushTimer = timer;
  }

  private flushPendingStreamDelta(live: LiveThreadProcess, kind: "text" | "thinking"): void {
    if (kind === "text") {
      if (live.textFlushTimer) {
        clearTimeout(live.textFlushTimer);
        live.textFlushTimer = null;
      }
      const chunk = live.pendingTextDelta;
      const runId = live.pendingTextRunId;
      live.pendingTextDelta = "";
      if (!chunk) return;
      live.lastTextFrameAt = Date.now();
      this.publishLiveFrame(live, {
        type: "text",
        payload: { phase: "delta", delta: chunk },
        runId,
      });
    } else {
      if (live.thinkingFlushTimer) {
        clearTimeout(live.thinkingFlushTimer);
        live.thinkingFlushTimer = null;
      }
      const chunk = live.pendingThinkingDelta;
      const runId = live.pendingThinkingRunId;
      live.pendingThinkingDelta = "";
      if (!chunk) return;
      live.lastThinkingFrameAt = Date.now();
      this.publishLiveFrame(live, {
        type: "thinking",
        payload: { text: chunk, delta: true },
        runId,
      });
    }
  }

  private clearPendingStreamFlush(live: LiveThreadProcess, kind?: "text" | "thinking"): void {
    if (!kind || kind === "text") {
      if (live.textFlushTimer) {
        clearTimeout(live.textFlushTimer);
        live.textFlushTimer = null;
      }
      live.pendingTextDelta = "";
      live.pendingTextRunId = null;
    }
    if (!kind || kind === "thinking") {
      if (live.thinkingFlushTimer) {
        clearTimeout(live.thinkingFlushTimer);
        live.thinkingFlushTimer = null;
      }
      live.pendingThinkingDelta = "";
      live.pendingThinkingRunId = null;
    }
  }

  private appendStream(live: LiveThreadProcess, kind: "text" | "thinking", delta: string): void {
    const current = kind === "text" ? live.stream.text : live.stream.thinking;
    const clipped = clipTail(current + delta, STREAM_BUFFER_MAX_CHARS);
    if (kind === "text") {
      live.stream.text = clipped.text;
      if (clipped.truncated) live.stream.textTruncated = true;
    } else {
      live.stream.thinking = clipped.text;
      if (clipped.truncated) live.stream.thinkingTruncated = true;
    }
  }

  /**
   * A tool notification that completes (or carries) streamed output. Output
   * never enters the event log: a persisted row carrying some has it lifted
   * into a live frame, and the per-tool accumulator is dropped once the tool
   * is terminal so a long session cannot grow without bound.
   */
  private settleToolOutput(
    live: LiveThreadProcess,
    payload: Record<string, unknown>,
    runId: number | null,
  ): void {
    if (typeof payload.output === "string") {
      const output = payload.output;
      const truncated = payload.outputTruncated === true;
      delete payload.output;
      delete payload.outputTruncated;
      const frame = this.toolOutputFrame({ ...payload, output, outputTruncated: truncated });
      if (frame && output) {
        this.publishLiveFrame(live, { type: "tool", payload: frame, runId });
      }
    }
    const phase = typeof payload.phase === "string" ? payload.phase : "";
    if (!isToolTerminalPhase(phase)) return;
    const ids = [
      strField(payload, "itemId"),
      strField(payload, "toolCallId"),
      ...(Array.isArray(payload.toolUseIds)
        ? payload.toolUseIds.filter((v): v is string => typeof v === "string")
        : []),
    ].filter((id): id is string => Boolean(id));
    if (ids.length === 0) {
      live.toolOutputs.clear();
      return;
    }
    for (const id of ids) live.toolOutputs.delete(id);
  }

  /** Shape a tool notification into the bounded output snapshot clients accumulate by tool id. */
  private toolOutputKey(payload: Record<string, unknown>): { id: string; field: string } | null {
    for (const field of ["itemId", "toolCallId", "toolUseId"] as const) {
      const id = strField(payload, field);
      if (id) return { id, field };
    }
    return null;
  }

  private toolOutputFrame(payload: Record<string, unknown>): Record<string, unknown> | null {
    const key = this.toolOutputKey(payload);
    if (!key) return null;
    const output = typeof payload.output === "string" ? payload.output : "";
    return {
      phase: "output_delta",
      [key.field]: key.id,
      output: clipTail(output, LIVE_TOOL_OUTPUT_MAX_CHARS).text,
      ...(payload.outputTruncated === true || output.length > LIVE_TOOL_OUTPUT_MAX_CHARS
        ? { outputTruncated: true }
        : {}),
    };
  }

  private trackTaskEvent(live: LiveThreadProcess, payload: Record<string, unknown>): void {
    const phase = typeof payload.phase === "string" ? payload.phase : "";
    const taskId = strField(payload, "taskId");
    if (!taskId) return;
    if (phase === "task_started") {
      const startedAt = Date.now();
      live.tasks.set(taskId, {
        task_id: taskId,
        description: typeof payload.description === "string" ? payload.description : "",
        task_type: strField(payload, "taskType") ?? null,
        status: "running",
        started_at_ms: startedAt,
        last_tool_name: null,
        summary: null,
        usage: null,
        tool_use_id: strField(payload, "toolUseId") ?? null,
        // A task registered in the foreground blocks the turn and ends with it.
        is_background: payload.foreground !== true,
      });
    } else if (phase === "task_completed") {
      live.tasks.delete(taskId);
    }
  }

  private updateTrackedTask(live: LiveThreadProcess, payload: Record<string, unknown>): void {
    const taskId = strField(payload, "taskId");
    const task = taskId ? live.tasks.get(taskId) : undefined;
    if (!task) return;
    const phase = typeof payload.phase === "string" ? payload.phase : "";
    if (phase === "task_updated") {
      if (typeof payload.description === "string" && payload.description) {
        task.description = payload.description;
      }
      if (typeof payload.isBackground === "boolean") task.is_background = payload.isBackground;
      return;
    }
    const lastTool = strField(payload, "lastToolName");
    if (lastTool) task.last_tool_name = lastTool;
    if (typeof payload.summary === "string" && payload.summary) task.summary = payload.summary;
    const usage = payload.usage as { total_tokens?: unknown; tool_uses?: unknown; duration_ms?: unknown } | undefined;
    if (
      usage &&
      typeof usage === "object" &&
      typeof usage.total_tokens === "number" &&
      typeof usage.tool_uses === "number" &&
      typeof usage.duration_ms === "number"
    ) {
      task.usage = {
        total_tokens: usage.total_tokens,
        tool_uses: usage.tool_uses,
        duration_ms: usage.duration_ms,
      };
    }
  }

  /** Fold a usage snapshot over the previous one; fields a frame omits keep their last known value. */
  private applyContextUsage(live: LiveThreadProcess, next: ThreadContextUsage): void {
    const prev = live.contextUsage;
    const merged: ThreadContextUsage = { ...(prev ?? {}), ...next };
    if (next.total_cost_usd === undefined && prev?.total_cost_usd !== undefined) {
      merged.total_cost_usd = prev.total_cost_usd;
    }
    if (next.cumulative_tokens === undefined && prev?.cumulative_tokens !== undefined) {
      merged.cumulative_tokens = prev.cumulative_tokens;
    }
    if (!(next.rate_limits && next.rate_limits.length > 0) && prev?.rate_limits) {
      merged.rate_limits = prev.rate_limits;
    }
    if (!(next.categories && next.categories.length > 0) && prev?.categories) {
      merged.categories = prev.categories;
    }
    live.contextUsage = merged;
  }

  private applyRateLimits(live: LiveThreadProcess, raw: unknown): void {
    if (!Array.isArray(raw)) return;
    // A plan limit can be reported before a single token was counted (or right
    // after a resume): that is still usage information worth showing.
    if (!live.contextUsage) {
      live.contextUsage = {
        total_tokens: 0,
        context_window: null,
        percent_used: null,
        categories: [],
        rate_limits: [],
        model: null,
        updated_at: nowIso(),
      };
    }
    let list = live.contextUsage.rate_limits ?? [];
    for (const info of raw) {
      if (
        typeof info !== "object" ||
        info === null ||
        typeof (info as ThreadRateLimitInfo).rate_limit_type !== "string" ||
        !["allowed", "allowed_warning", "rejected"].includes((info as ThreadRateLimitInfo).status)
      ) {
        continue;
      }
      list = upsertRateLimit(list, info as ThreadRateLimitInfo);
    }
    live.contextUsage = { ...live.contextUsage, rate_limits: list, updated_at: nowIso() };
  }

  private publishUsageFrame(live: LiveThreadProcess): void {
    if (!live.contextUsage) return;
    this.publishLiveFrame(live, {
      type: "status",
      payload: { phase: "token_usage", usage: live.contextUsage },
    });
  }

  /**
   * Publish one ephemeral frame. It never touches `thread_events` and is not
   * replayed: clients treat it as a transient view over the persisted tail,
   * anchored by `after_seq` so it can never sort ahead of an event it follows.
   */
  private publishLiveFrame(
    live: LiveThreadProcess,
    input: { type: ThreadEventType; payload: Record<string, unknown>; runId?: number | null },
  ): void {
    if (!this.db.open || this.live.get(live.threadId) !== live) return;
    const afterSeq = this.latestEventSeq(live.threadId);
    live.liveSeq += 1;
    const frame: ThreadLiveFrame = {
      seq: -live.liveSeq,
      thread_id: live.threadId,
      run_id: input.runId ?? null,
      type: input.type,
      payload: input.payload,
      created_at: nowIso(),
      ephemeral: true,
      after_seq: afterSeq,
    };
    publishLiveEvent({
      type: "thread.event",
      project_id: live.projectId,
      thread_id: live.threadId,
      payload: { event: frame, ephemeral: true },
      transient: true,
    });
  }

  /** Record what streamed before a turn was cut short; clears the buffers. */
  private flushPartialStream(live: LiveThreadProcess, runId: number | null): void {
    this.clearPendingStreamFlush(live);
    const { text, thinking, textTruncated, thinkingTruncated } = live.stream;
    live.stream = emptyStream();
    const partials: Array<{ type: ThreadEventType; payload: Record<string, unknown> }> = [];
    if (text.trim()) {
      partials.push({
        type: "text",
        payload: { text, phase: "partial", ...(textTruncated ? { truncated: true } : {}) },
      });
    }
    if (thinking.trim()) {
      partials.push({
        type: "thinking",
        payload: { text: thinking, phase: "partial", ...(thinkingTruncated ? { truncated: true } : {}) },
      });
    }
    for (const partial of partials) {
      const ev = appendThreadEvent(this.db, {
        threadId: live.threadId,
        runId,
        type: partial.type,
        payload: partial.payload,
      });
      publishLiveEvent({
        type: "thread.event",
        project_id: live.projectId,
        thread_id: live.threadId,
        payload: { event: ev },
      });
    }
  }

  /** Images attached to a queued run, re-validated from disk when the turn is submitted. */
  private claimedAttachments(thread: AgentThread, runId: number): ReturnType<typeof toTurnAttachments> {
    const row = this.db
      .prepare(
        `SELECT payload_json FROM thread_events
         WHERE thread_id = ? AND run_id = ? AND type = 'user'
         ORDER BY seq ASC LIMIT 1`,
      )
      .get(thread.id, runId) as { payload_json: string } | undefined;
    if (!row) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.payload_json);
    } catch {
      return [];
    }
    const stored = (parsed as { attachments?: unknown } | null)?.attachments;
    if (!Array.isArray(stored) || stored.length === 0) return [];
    const dataDir = this.resolveDataDir();
    if (!dataDir) throw errorWithStatus("当前数据目录不支持附件", 400);
    return toTurnAttachments(
      dataDir,
      thread.id,
      stored.map((att) => ({
        type: "image" as const,
        ...(typeof (att as PromptAttachment).id === "string" ? { id: (att as PromptAttachment).id } : {}),
        ...(typeof (att as PromptAttachment).url === "string" ? { url: (att as PromptAttachment).url } : {}),
        ...(typeof (att as PromptAttachment).name === "string" ? { name: (att as PromptAttachment).name } : {}),
      })),
    );
  }

  /** Remember the runtime's user-message id for the checkpoint so files can later be rewound to it. */
  private recordProviderMessageId(
    live: LiveThreadProcess,
    turnId: string,
    checkpointId: number | null,
  ): void {
    if (checkpointId === null || !live.adapter.turnUserMessageId) return;
    void live.adapter
      .turnUserMessageId(live.proc.conn, live.providerThreadId, turnId)
      .then((userMessageId) => {
        if (userMessageId && this.live.get(live.threadId) === live && this.db.open) {
          setThreadCheckpointProviderMessage(this.db, checkpointId, userMessageId);
        }
      })
      .catch(() => {
        // The anchor is optional: without it the Git snapshot remains the rollback path.
      });
  }

  private finalizeTurn(
    live: LiveThreadProcess,
    completed: { turnId: string | null; status: string; errorMessage: string | null },
  ): void {
    const active = live.activeTurn;
    const turnId = completed.turnId ?? active?.turnId ?? null;
    if (!active || turnId !== active.turnId) return;

    let finalText: string | null = null;
    let state: "completed" | "failed" | "interrupted";
    let errorCode: string | null = null;
    if (completed.status === "completed") {
      state = "completed";
      finalText = mergeFinalText(live.agentTexts);
    } else if (completed.status === "interrupted") {
      state = "interrupted";
    } else {
      state = "failed";
      errorCode = completed.errorMessage?.slice(0, 500) ?? "turn failed";
    }

    const updatedRun = updateThreadRun(
      this.db,
      active.runId,
      {
        state,
        final_text: finalText ?? undefined,
        error_code: errorCode ?? undefined,
      },
      ["running", "waiting_approval"],
    );

    live.activeTurn = null;
    live.liveApprovals.clear();
    live.agentTexts = [];
    // Foreground tasks (blocking subagents, foreground shells) end with the
    // turn that spawned them; backgrounded ones keep running across turns.
    for (const [taskId, task] of live.tasks) {
      if (task.is_background !== true) live.tasks.delete(taskId);
    }
    expireThreadApprovals(this.db, live.threadId);
    updateThread(this.db, live.threadId, { state: "idle", active_turn_id: null });

    const thread = getThread(this.db, live.threadId);
    if (updatedRun) {
      // Reply linked message if this run came from a cross-thread ask, room summon, or workflow step.
      if (updatedRun.message_id !== null) {
        const reply = replyTextFor(state, finalText, errorCode);
        this.db
          .prepare(
            `UPDATE messages SET reply = ?, status = 'replied', replied_at = ?
             WHERE id = ? AND status IN ('pending', 'seen')`,
          )
          .run(reply, nowIso(), updatedRun.message_id);
      }
      this.notifyFinalized(updatedRun, state, finalText, errorCode);
    }

    if (thread) {
      publishLiveEvent({
        type: "thread.updated",
        project_id: thread.project_id,
        thread_id: live.threadId,
        room_id: updatedRun?.room_id ?? null,
        payload: { action: "turn_finished", state, thread: this.decorateThread(thread) },
      });
      publishLiveEvent({
        type: "git.dirty",
        project_id: thread.project_id,
        thread_id: live.threadId,
        payload: { reason: "turn_finished", runId: active.runId },
      });
    }

    void this.pump(live.threadId);
  }

  private notifyFinalized(
    run: ThreadRun,
    state: "completed" | "failed" | "interrupted",
    finalText: string | null,
    errorCode: string | null,
  ): void {
    for (const fn of turnFinalizedListeners) {
      try {
        fn({
          db: this.db,
          threadId: run.thread_id,
          runId: run.id,
          messageId: run.message_id,
          roomId: run.room_id,
          state,
          finalText,
          errorCode,
        });
      } catch (err) {
        logger.warn({ err, runId: run.id }, "turn finalized listener error");
      }
    }
  }

  private handleChildDeath(live: LiveThreadProcess): void {
    this.live.delete(live.threadId);
    if (!this.db.open) return;
    const inFlightId = live.activeTurn?.runId ?? live.submittingRunId;
    if (inFlightId !== null) {
      this.flushPartialStream(live, inFlightId);
      updateThreadRun(this.db, inFlightId, {
        state: "unknown",
        error_code: "provider process exited unexpectedly",
      });
    }
    expireThreadApprovals(this.db, live.threadId);
    live.activeTurn = null;
    live.submitting = false;
    live.submittingRunId = null;
    live.liveApprovals.clear();
    live.tasks.clear();
    live.toolOutputs.clear();
    this.clearPendingStreamFlush(live);
    live.stream = emptyStream();
    const updated = updateThread(this.db, live.threadId, {
      state: "stopped",
      active_turn_id: null,
      pid: null,
    });
    if (updated) {
      publishLiveEvent({
        type: "thread.updated",
        project_id: updated.project_id,
        thread_id: live.threadId,
        payload: { action: "process_exited", thread: this.decorateThread(updated) },
      });
    }
  }
}

let activeThreadManager: ThreadManager | null = null;

export function getThreadManager(): ThreadManager | null {
  return activeThreadManager;
}

export function setThreadManager(manager: ThreadManager | null): void {
  activeThreadManager = manager;
}
