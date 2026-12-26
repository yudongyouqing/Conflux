import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
  clipTail,
  splitModelEffort,
  LIVE_TOOL_OUTPUT_MAX_CHARS,
  type AgentThread,
  type ApprovalMode,
  type CliModelOption,
  type CodexConfigEdit,
  type CodexModelProviderDefaultResponse,
  type CodexModelProviderPatch,
  type CodexModelProviderWriteResponse,
  type CodexModelProvidersResponse,
  type CodexThreadGoalStatus,
  type ElicitationAction,
  type ForkHandoffResult,
  type LiveBackgroundTask,
  type ManagedDeliveryMode,
  type PromptAttachment,
  type ProviderSessionInfoResponse,
  type RuntimeAgentDefinition,
  type RuntimeId,
  type RuntimeMcpPermissionMode,
  type RuntimeMcpServerConfig,
  type SubagentMessage,
  type SubagentSummary,
  type ThreadAccountResponse,
  type ThreadAuthInfoResponse,
  type ThreadAuthLoginResponse,
  type ThreadBackgroundTasksResponse,
  type ThreadCodexConfigResponse,
  type ThreadCodexPluginsResponse,
  type ThreadContextUsage,
  type ThreadContextUsageResponse,
  type ThreadDetailResponse,
  type ThreadElicitation,
  type ThreadEventType,
  type ThreadForkResponse,
  type ThreadGoalClearResponse,
  type ThreadGoalInfo,
  type ThreadGoalResponse,
  type ThreadGuardianApproveResponse,
  type ThreadHooksResponse,
  type ThreadInjectResponse,
  type ThreadLiveFrame,
  type ThreadMcpOauthLoginResponse,
  type ThreadMcpPermissionModeResponse,
  type ThreadMcpResourceResponse,
  type ThreadMcpServerActionResponse,
  type ThreadMcpServersResponse,
  type ThreadMcpSetServersResponse,
  type ThreadMcpToolCallResponse,
  type ThreadOrigin,
  type ThreadOutputStylesResponse,
  type ThreadPromoteWorktreeRequest,
  type ThreadProviderItemsResponse,
  type ThreadProviderTurnsResponse,
  type ThreadRateLimitInfo,
  type ThreadReloadSkillsResponse,
  type ThreadReinitializeResponse,
  type ThreadResetCreditResponse,
  type ThreadReviewResponse,
  type ThreadReviewTarget,
  type ThreadRevertResponse,
  type ThreadRewindFilesResponse,
  type ThreadRun,
  type ThreadRuntimeSkillsResponse,
  type ThreadSdkConfig,
  type ThreadSettingsSource,
  type ThreadSetupUpdateRequest,
  type ThreadShellResponse,
  type ThreadSubagentsResponse,
  type ThreadAgentsResponse,
  type ThreadWindowsSandboxResponse,
  type ThinkingDisplayMode,
  type ToolDescriptor,
  type TurnSkillReference,
  type WorkspaceCreateMode,
} from "@conflux/shared";
import { nowIso, type DB } from "../db.js";
import { logger } from "../../log.js";
import { spawnAppServer } from "../managed-codex/process.js";
import { isApprovalDecision, type ApprovalResponseExtra } from "../managed-codex/approvals.js";
import { mergeFinalText } from "../managed-codex/events.js";
import type { RpcHandlers, RpcOptions } from "../managed-codex/rpc.js";
import type {
  AdapterOfflineSession,
  CanonicalApprovalKind,
  ManagedLaunchConfig,
  ManagedLaunchOptions,
  ManagedProcessLike,
  NormalizedNotification,
  RuntimeAdapter,
  TurnEmbeddedContext,
} from "../managed/adapter.js";
import { codexAdapter, codexInjectTextItems, isUnsupportedCodexRpc } from "../managed-codex/adapter.js";
import { claudeAdapter, isUnsupportedSdkMethod } from "../managed-claude/adapter.js";
import { sanitizeElicitationContent, sanitizeFlagSettings } from "../managed-claude/sdk-connection.js";
import {
  createClaudeOfflineSession,
  logSessionSyncFailure,
  type ClaudeSdkSessionModule,
} from "../managed-claude/sessions.js";
import { upsertRateLimit } from "../managed-claude/usage.js";
import { readOfflineContextUsage, readOfflineMcpServers } from "./offline-telemetry.js";
import { getToolRegistry, toMcpToolName } from "../tools.js";
import { compactAgyConversation, readAgyCliUsage, type AgyCliUsage } from "../managed-acp/agy-usage.js";
import { acpAdapter, antigravityAdapter } from "../managed-acp/adapter.js";
import { resolveRuntimeExecutable, type ThreadLaunchSpec } from "../runtime-env.js";
import { collectIncrementalPinnedMemory, publishContext } from "../context.js";
import { completeLinkedMessageReply } from "../messages.js";
import {
  getDiscoveredDefaultEffort,
  getDiscoveredDefaultModel,
  getDiscoveredModelOptions,
  probeLocalClisAsync,
  recordDiscoveredRuntimeModels,
} from "../cli-probe.js";
import { ensureProjectForDir, getProject } from "../projects.js";
import {
  carryUncommittedChanges,
  checkoutPrWorktree,
  cleanupWorktree,
  countWorktreeDirtyFiles,
  createInvisibleCheckpoint,
  createWorktree,
  deleteThreadCheckpoints,
  getCurrentBranch,
  isGitRepo,
  rollbackToCheckpoint,
  WorktreeDirtyError,
} from "../git-worktree.js";
import { publishLiveEvent } from "../event-bus.js";
import { getDiscoveryCoordinator } from "../discovery/registry.js";
import { getMicaBridge } from "../mica/watcher.js";
import { isTestRun } from "../managed-claude/prewarm.js";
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
  isThinkingDisplayMode,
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
  /** Structured output the runtime returned for the turn (JSON Schema mode); null when none. */
  structuredOutput: unknown;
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
  /** Pending MCP elicitations keyed by their host-visible request id. */
  pendingElicitations: Map<
    string,
    { rpcId: number | string; elicitation: ThreadElicitation; timer: NodeJS.Timeout | null }
  >;
  /** Structured output carried by the active turn's result frame, if any. */
  lastStructuredOutput: unknown;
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
  /** Denied Guardian review payloads keyed by reviewId for one-click C2 approval. */
  guardianDeniedEvents: Map<string, Record<string, unknown>>;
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
  /**
   * Loader for the Claude Agent SDK's top-level session functions
   * (fork/rename/tag/archive/subagent transcripts). Tests inject a fake module
   * here so no real CLI is ever spawned or scanned.
   */
  claudeSessionLoader?: () => Promise<ClaudeSdkSessionModule>;
  /**
   * Override user home directory when reading offline CLI transcripts and local
   * MCP configs. Defaults to `os.homedir()`; tests pass a temp dir to isolate
   * from host-level CLI configs.
   */
  homeDir?: string | null;
  /**
   * Reader for the Antigravity CLI's `agy usage --json` snapshot (used by
   * stopped/local threads). Defaults to the real CLI runner behind a 30s TTL
   * cache; tests inject a fake so no `agy` binary is ever spawned.
   */
  agyUsageReader?: (opts?: { executable?: string; force?: boolean }) => Promise<AgyCliUsage | null>;
  /**
   * Runner for `agy conversations compact --yes <id>` (used by idle AND stopped
   * Antigravity threads). Defaults to the real CLI helper; tests inject a fake
   * so no `agy` binary is ever spawned.
   */
  agyCompactRunner?: (
    conversationId: string,
    opts?: { executable?: string },
  ) => Promise<{ ok: boolean; message: string }>;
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

/**
 * Strictly validate one `PUT /threads/:id/codex/model-providers` body against
 * the official `ProviderSettingsPatch` union: only known keys survive, every
 * nullable field must be string-or-null, `base_url` must be http(s) when set,
 * and Bedrock/GCP accept exactly their fixed provider ids. Key presence (not
 * value) decides what travels to the app-server: absent = preserve, null = clear.
 */
function validateCodexProviderPatch(raw: unknown): CodexModelProviderPatch {
  const body = raw as Record<string, unknown> | null | undefined;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw errorWithStatus("settings 必须为对象", 400);
  }
  for (const key of Object.keys(body)) {
    if (!["type", "provider_id", "name", "base_url", "env_key", "profile", "region", "credential_file", "location", "project_id"].includes(key)) {
      throw errorWithStatus(`未知的模型提供商配置字段：${key}`, 400);
    }
  }
  // `undefined` = key absent (preserve); null = explicit clear; string = value.
  const optStr = (key: string, maxLen: number): string | null | undefined => {
    const v = body[key];
    if (v === undefined) return undefined;
    if (v === null) return null;
    if (typeof v !== "string") throw errorWithStatus(`${key} 必须为字符串或 null`, 400);
    if (v.length > maxLen) throw errorWithStatus(`${key} 过长（最多 ${maxLen} 字符）`, 400);
    return v;
  };
  // Non-nullable optional string (`name` on the official patch schema).
  const optStrNotNull = (key: string, maxLen: number): string | undefined => {
    const v = body[key];
    if (v === undefined) return undefined;
    if (typeof v !== "string") throw errorWithStatus(`${key} 必须为字符串`, 400);
    if (v.length > maxLen) throw errorWithStatus(`${key} 过长（最多 ${maxLen} 字符）`, 400);
    return v;
  };
  const type = body.type;
  if (type === "customGateway") {
    const providerId = optStr("provider_id", 128);
    if (providerId !== undefined && providerId !== null && !providerId.trim()) {
      throw errorWithStatus("provider_id 不能为空字符串（新建议改为 null）", 400);
    }
    const name = optStrNotNull("name", 200);
    if (name !== undefined && !name.trim()) {
      throw errorWithStatus("name 不能为空字符串", 400);
    }
    const baseUrl = optStr("base_url", 2048);
    if (baseUrl !== null && baseUrl !== undefined && !/^https?:\/\//i.test(baseUrl)) {
      throw errorWithStatus("base_url 必须以 http:// 或 https:// 开头（清空请传 null）", 400);
    }
    const envKey = optStr("env_key", 256);
    if (envKey !== null && envKey !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(envKey)) {
      throw errorWithStatus("env_key 必须是环境变量名（仅字母数字下划线，清空请传 null）", 400);
    }
    return {
      type: "customGateway",
      ...(providerId !== undefined ? { provider_id: providerId } : {}),
      ...(name !== undefined ? { name } : {}),
      ...(baseUrl !== undefined ? { base_url: baseUrl } : {}),
      ...(envKey !== undefined ? { env_key: envKey } : {}),
    };
  }
  if (type === "bedrock") {
    const providerId = optStr("provider_id", 64);
    if (providerId !== "amazon-bedrock" && providerId !== "amazon-bedrock-runtime") {
      throw errorWithStatus("bedrock 的 provider_id 必须是 amazon-bedrock 或 amazon-bedrock-runtime", 400);
    }
    const profile = optStr("profile", 256);
    const region = optStr("region", 128);
    return {
      type: "bedrock",
      provider_id: providerId,
      ...(profile !== undefined ? { profile } : {}),
      ...(region !== undefined ? { region } : {}),
    };
  }
  if (type === "gcp") {
    const providerId = optStr("provider_id", 64);
    if (providerId !== "gcp") {
      throw errorWithStatus("gcp 的 provider_id 必须是 gcp", 400);
    }
    const credentialFile = optStr("credential_file", 1024);
    const location = optStr("location", 128);
    const projectId = optStr("project_id", 256);
    return {
      type: "gcp",
      provider_id: "gcp",
      ...(credentialFile !== undefined ? { credential_file: credentialFile } : {}),
      ...(location !== undefined ? { location } : {}),
      ...(projectId !== undefined ? { project_id: projectId } : {}),
    };
  }
  throw errorWithStatus("settings.type 必须是 customGateway | bedrock | gcp", 400);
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
    agent: thread.agent ?? null,
    agents: thread.agents ?? null,
    max_budget_usd: thread.max_budget_usd ?? null,
    max_turns: thread.max_turns ?? null,
    fallback_model: thread.fallback_model ?? null,
    thinking_display: thread.thinking_display ?? null,
    additional_directories: thread.additional_dirs ?? null,
    sandbox_enabled: thread.sandbox_enabled === true,
    output_schema: thread.output_schema ?? null,
    approval_mode: thread.approval_mode ?? null,
    sdk_config: thread.sdk_config ?? null,
  };
}

/**
 * Resolve `@path` mentions in a prompt to safe, confined in-workdir text
 * resources for ACP runtimes advertising `promptCapabilities.embeddedContext` (D2).
 */
export function resolveSafeEmbeddedContext(workdir: string, prompt: string): TurnEmbeddedContext[] {
  if (!workdir || !prompt.includes("@")) return [];
  let rootReal: string;
  try {
    rootReal = realpathSync(resolve(workdir));
  } catch {
    return [];
  }
  const rootPrefix = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`;
  const matches = prompt.matchAll(/(?:^|[\s([{"'])@([A-Za-z0-9_./-]{1,256})/g);
  const seen = new Set<string>();
  const out: TurnEmbeddedContext[] = [];
  for (const m of matches) {
    if (out.length >= 6) break;
    const rel = m[1];
    if (!rel || rel.includes("..") || isAbsolute(rel)) continue;
    let real: string;
    let st: ReturnType<typeof statSync>;
    try {
      real = realpathSync(resolve(rootReal, rel));
      if (!real.startsWith(rootPrefix)) continue;
      if (seen.has(real)) continue;
      st = statSync(real);
      if (!st.isFile() || st.size === 0 || st.size > 32 * 1024) continue;
    } catch {
      continue;
    }
    try {
      const buf = readFileSync(real);
      // Skip binary files containing null bytes.
      if (buf.includes(0)) continue;
      seen.add(real);
      out.push({
        uri: pathToFileURL(real).href,
        mimeType: "text/plain",
        text: buf.toString("utf8"),
      });
    } catch {
      continue;
    }
  }
  return out;
}

/** Agent definition names the runtime accepts (letters, digits, dashes, dots). */
const AGENT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_. -]{0,127}$/;
/** Tool name / pattern allowlist for Claude `allowedTools` / `disallowedTools`. */
const TOOL_PATTERN_RE = /^[A-Za-z0-9_.:/*() -]{1,128}$/;
/** Skill identifier allowlist for Claude `options.skills`. */
const SKILL_NAME_RE = /^[A-Za-z0-9_.:/@-]{1,128}$/;
/** Allowed Claude SDK beta flags (B1). */
const ALLOWED_CLAUDE_BETAS = new Set(["context-1m-2025-08-07"]);
/** Write/exec tools blocked by default on read-only delegated Claude threads (B2). */
const READ_ONLY_DISALLOWED_TOOLS = ["Edit", "Write", "NotebookEdit", "Bash"];

function sanitizeSdkConfig(
  raw: unknown,
  opts: { readOnly?: boolean; runtime?: RuntimeId } = {},
): ThreadSdkConfig | null {
  const bad = (field: string, msg: string) => errorWithStatus(`sdk_config.${field} ${msg}`, 400);
  const out: ThreadSdkConfig = {};
  if (raw !== null && raw !== undefined) {
    if (typeof raw !== "object" || Array.isArray(raw)) {
      throw errorWithStatus("sdk_config 必须为对象", 400);
    }
    const rec = raw as Record<string, unknown>;
    if (rec.betas !== undefined && rec.betas !== null) {
      if (!Array.isArray(rec.betas) || rec.betas.length > 8) {
        throw bad("betas", "必须为不超过 8 项的数组");
      }
      const betas: string[] = [];
      for (const b of rec.betas) {
        if (typeof b !== "string" || !ALLOWED_CLAUDE_BETAS.has(b)) {
          throw bad("betas", `不支持的 beta 标识：${String(b)}`);
        }
        if (!betas.includes(b)) betas.push(b);
      }
      if (betas.length > 0) out.betas = betas;
    }
    for (const key of ["allowed_tools", "disallowed_tools"] as const) {
      const val = rec[key];
      if (val === undefined || val === null) continue;
      if (!Array.isArray(val) || val.length > 128) {
        throw bad(key, "必须为不超过 128 项的工具名数组");
      }
      const cleaned: string[] = [];
      for (const item of val) {
        if (typeof item !== "string" || !TOOL_PATTERN_RE.test(item.trim())) {
          throw bad(key, `包含无效工具名：${String(item)}`);
        }
        const t = item.trim();
        if (!cleaned.includes(t)) cleaned.push(t);
      }
      if (cleaned.length > 0) out[key] = cleaned;
    }
    if (rec.task_budget_tokens !== undefined && rec.task_budget_tokens !== null) {
      if (
        typeof rec.task_budget_tokens !== "number" ||
        !Number.isInteger(rec.task_budget_tokens) ||
        rec.task_budget_tokens < 1000 ||
        rec.task_budget_tokens > 10_000_000
      ) {
        throw bad("task_budget_tokens", "必须为 1000 至 10000000 的整数");
      }
      out.task_budget_tokens = rec.task_budget_tokens;
    }
    if (rec.plan_mode_instructions !== undefined && rec.plan_mode_instructions !== null) {
      if (typeof rec.plan_mode_instructions !== "string" || rec.plan_mode_instructions.length > 8000) {
        throw bad("plan_mode_instructions", "必须为不超过 8000 字符的字符串");
      }
      const trimmed = rec.plan_mode_instructions.trim();
      if (trimmed) out.plan_mode_instructions = trimmed;
    }
    if (rec.plugin_dirs !== undefined && rec.plugin_dirs !== null) {
      if (!Array.isArray(rec.plugin_dirs) || rec.plugin_dirs.length > 16) {
        throw bad("plugin_dirs", "必须为不超过 16 条的目录数组");
      }
      const dirs: string[] = [];
      for (const d of rec.plugin_dirs) {
        if (typeof d !== "string" || !d.trim() || d.includes("\0") || d.length > 1024) {
          throw bad("plugin_dirs", "包含无效插件目录路径");
        }
        const trimmed = d.trim();
        if (!isAbsolute(trimmed) || /^[a-zA-Z]:(?![\\/])/.test(trimmed)) {
          throw bad("plugin_dirs", `必须为绝对路径：${trimmed}`);
        }
        let real: string;
        try {
          real = realpathSync(resolve(trimmed));
          if (!statSync(real).isDirectory()) throw new Error("not dir");
        } catch {
          throw bad("plugin_dirs", `目录不存在：${trimmed}`);
        }
        if (!dirs.includes(real)) dirs.push(real);
      }
      if (dirs.length > 0) out.plugin_dirs = dirs;
    }
    if (rec.skills !== undefined && rec.skills !== null) {
      if (!Array.isArray(rec.skills) || rec.skills.length > 64) {
        throw bad("skills", "必须为不超过 64 项的技能名数组");
      }
      const skills: string[] = [];
      for (const s of rec.skills) {
        if (typeof s !== "string" || !SKILL_NAME_RE.test(s.trim())) {
          throw bad("skills", `包含无效技能名：${String(s)}`);
        }
        const trimmed = s.trim();
        if (!skills.includes(trimmed)) skills.push(trimmed);
      }
      if (skills.length > 0) out.skills = skills;
    }
    if (rec.permission_profile !== undefined && rec.permission_profile !== null) {
      if (typeof rec.permission_profile !== "string") {
        throw bad("permission_profile", "必须为字符串");
      }
      const trimmed = rec.permission_profile.trim();
      if (trimmed) {
        if (!RUNTIME_ID_RE.test(trimmed)) {
          throw bad("permission_profile", `无效的权限预设名：${trimmed}`);
        }
        out.permission_profile = trimmed;
      }
    }
    // Persisted runtime tuning: applied on the next session start/resume so
    // edits made while the session is stopped are never lost.
    if (rec.max_thinking_tokens !== undefined && rec.max_thinking_tokens !== null) {
      if (
        typeof rec.max_thinking_tokens !== "number" ||
        !Number.isInteger(rec.max_thinking_tokens) ||
        rec.max_thinking_tokens < 0 ||
        rec.max_thinking_tokens > 1_000_000
      ) {
        throw bad("max_thinking_tokens", "必须为 0-1000000 之间的整数");
      }
      out.max_thinking_tokens = rec.max_thinking_tokens;
    }
    if (rec.fast_mode !== undefined && rec.fast_mode !== null) {
      if (typeof rec.fast_mode !== "boolean") {
        throw bad("fast_mode", "必须为布尔值");
      }
      out.fast_mode = rec.fast_mode;
    }
    if (rec.output_style !== undefined && rec.output_style !== null) {
      if (typeof rec.output_style !== "string" || rec.output_style.length > 64) {
        throw bad("output_style", "必须为不超过 64 字符的字符串");
      }
      const trimmed = rec.output_style.trim();
      if (trimmed) out.output_style = trimmed;
    }
  }
  // B2: Protocol-level read-only enforcement for delegated read-only Claude threads.
  if (opts.readOnly === true && opts.runtime === "claude" && !out.allowed_tools) {
    out.disallowed_tools = [...new Set([...(out.disallowed_tools ?? []), ...READ_ONLY_DISALLOWED_TOOLS])];
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** Host-side ceiling for an unanswered elicitation; the MCP server usually times out first. */
const ELICITATION_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Validate optional session guardrails shared by Items 10/11. Throws a 400
 * error carrying the offending field; a `null`/absent value passes untouched.
 */
function sanitizeGuardrails(input: {
  max_budget_usd?: number | null;
  max_turns?: number | null;
  fallback_model?: string | null;
  thinking_display?: string | null;
  additional_dirs?: string[] | null;
  sandbox_enabled?: boolean;
}): {
  maxBudgetUsd: number | null;
  maxTurns: number | null;
  fallbackModel: string | null;
  thinkingDisplay: ThinkingDisplayMode | null;
  additionalDirs: string[] | null;
  sandboxEnabled: boolean;
} {
  const bad = (field: string, reason: string) =>
    errorWithStatus(`无效的 ${field}：${reason}`, 400);
  if (
    input.max_budget_usd !== null &&
    input.max_budget_usd !== undefined &&
    (typeof input.max_budget_usd !== "number" ||
      !Number.isFinite(input.max_budget_usd) ||
      input.max_budget_usd <= 0 ||
      input.max_budget_usd > 10_000)
  ) {
    throw bad("max_budget_usd", "必须为 0-10000 之间的数值");
  }
  if (
    input.max_turns !== null &&
    input.max_turns !== undefined &&
    (typeof input.max_turns !== "number" ||
      !Number.isInteger(input.max_turns) ||
      input.max_turns < 1 ||
      input.max_turns > 1000)
  ) {
    throw bad("max_turns", "必须为 1-1000 之间的整数");
  }
  if (
    input.fallback_model !== null &&
    input.fallback_model !== undefined &&
    (typeof input.fallback_model !== "string" || input.fallback_model.trim().length > 128)
  ) {
    throw bad("fallback_model", "必须为不超过 128 字符的模型名");
  }
  if (
    input.thinking_display !== null &&
    input.thinking_display !== undefined &&
    !isThinkingDisplayMode(input.thinking_display)
  ) {
    throw bad("thinking_display", "必须为 summarized | omitted | highlights");
  }
  let additionalDirs: string[] | null = null;
  if (input.additional_dirs !== null && input.additional_dirs !== undefined) {
    if (!Array.isArray(input.additional_dirs) || input.additional_dirs.length > 16) {
      throw bad("additional_dirs", "必须为不超过 16 条的目录数组");
    }
    const seen = new Set<string>();
    const dirs: string[] = [];
    for (const raw of input.additional_dirs) {
      if (typeof raw !== "string" || !raw.trim()) throw bad("additional_dirs", "目录不能为空");
      const dir = raw.trim();
      if (dir.includes("\0")) throw bad("additional_dirs", "目录不能包含空字节");
      if (dir.length > 1024) throw bad("additional_dirs", "单个目录路径过长");
      if (!isAbsolute(dir) || /^[a-zA-Z]:(?![\\/])/.test(dir)) {
        throw bad("additional_dirs", `必须为绝对路径：${dir}`);
      }
      // Existing directories only, canonicalized via realpathSync so symlinks
      // cannot hide the true target directory.
      const resolved = resolve(dir);
      let real: string;
      let stat: ReturnType<typeof statSync>;
      try {
        real = realpathSync(resolved);
        stat = statSync(real);
      } catch {
        throw bad("additional_dirs", `目录不存在：${dir}`);
      }
      if (!stat.isDirectory()) throw bad("additional_dirs", `不是目录：${dir}`);
      if (!seen.has(real)) {
        seen.add(real);
        dirs.push(real);
      }
    }
    additionalDirs = dirs.length > 0 ? dirs : null;
  }
  if (input.sandbox_enabled !== undefined && typeof input.sandbox_enabled !== "boolean") {
    throw bad("sandbox_enabled", "必须为布尔值");
  }
  return {
    maxBudgetUsd: input.max_budget_usd ?? null,
    maxTurns: input.max_turns ?? null,
    fallbackModel:
      typeof input.fallback_model === "string" ? input.fallback_model.trim() || null : null,
    thinkingDisplay: isThinkingDisplayMode(input.thinking_display) ? input.thinking_display : null,
    additionalDirs,
    sandboxEnabled: input.sandbox_enabled === true,
  };
}

const MAX_OUTPUT_SCHEMA_BYTES = 32 * 1024;

/** Validate an optional JSON Schema object (plain JSON, object-shaped, <= 32 KB). */
function sanitizeOutputSchema(raw: unknown): Record<string, unknown> | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw errorWithStatus("无效的 output_schema：必须为 JSON 对象", 400);
  }
  try {
    const serialized = JSON.stringify(raw);
    if (Buffer.byteLength(serialized, "utf8") > MAX_OUTPUT_SCHEMA_BYTES) {
      throw errorWithStatus("无效的 output_schema：序列化体积超过 32 KB 上限", 400);
    }
    // Round-trip guards against non-JSON values (undefined, functions, ...).
    const roundtripped = JSON.parse(serialized) as Record<string, unknown>;
    return typeof roundtripped === "object" && roundtripped !== null && !Array.isArray(roundtripped)
      ? roundtripped
      : null;
  } catch (err) {
    if (err instanceof Error && (err as { statusCode?: number }).statusCode === 400) throw err;
    throw errorWithStatus("无效的 output_schema：必须为可序列化的 JSON 对象", 400);
  }
}

/** Validate and cap inbound subagent definitions; returns null when none survive. */
function sanitizeAgentDefinitions(
  input: Record<string, RuntimeAgentDefinition> | null | undefined,
): Record<string, RuntimeAgentDefinition> | null {
  if (!input || typeof input !== "object") return null;
  const out: Record<string, RuntimeAgentDefinition> = {};
  for (const [name, def] of Object.entries(input).slice(0, 32)) {
    if (!AGENT_NAME_RE.test(name)) continue;
    if (!def || typeof def !== "object") continue;
    const description = typeof def.description === "string" ? def.description.trim().slice(0, 2000) : "";
    const prompt = typeof def.prompt === "string" ? def.prompt.slice(0, 100_000) : "";
    if (!description || !prompt) continue;
    out[name] = {
      description,
      prompt,
      ...(Array.isArray(def.tools)
        ? {
            tools: def.tools
              .filter((t): t is string => typeof t === "string" && t.length > 0 && t.length <= 256)
              .slice(0, 256),
          }
        : {}),
      ...(typeof def.model === "string" && def.model.trim() ? { model: def.model.trim().slice(0, 128) } : {}),
    };
  }
  return Object.keys(out).length > 0 ? out : null;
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
  private claudeOfflineCache: AdapterOfflineSession | null = null;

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

  /**
   * Claude disk-level session operations. Honors the test seam first: an
   * injected `claudeSessionLoader` wins over the adapter's default so unit
   * tests never touch the real CLI's session store.
   */
  private claudeOffline(): AdapterOfflineSession | null {
    if (this.opts.claudeSessionLoader) {
      this.claudeOfflineCache ??= createClaudeOfflineSession(this.opts.claudeSessionLoader);
      return this.claudeOfflineCache;
    }
    try {
      return this.adapters.claude?.offlineSession ?? null;
    } catch {
      return null;
    }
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
    const micaDomainLock = getMicaBridge(this.db)?.getDomainDisconnectLock(thread.mica_pane_id) ?? null;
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

  listDecoratedThreads(
    opts: { project_id?: number; kind?: "managed" | "external"; includeArchived?: boolean } = {},
  ): AgentThread[] {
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
      // Pending MCP elicitations of the live session (in-memory only).
      ...(live && live.pendingElicitations.size > 0
        ? { pending_elicitations: [...live.pendingElicitations.values()].map((e) => e.elicitation) }
        : {}),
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
    /** Main agent to run the session as (Claude `--agent`, Antigravity `--agent`). */
    agent?: string | null;
    /** Extra subagent definitions (Claude `options.agents`); transient, not persisted. */
    agents?: Record<string, RuntimeAgentDefinition> | null;
    /**
     * Read-only delegated workers skip the single-writer directory lock in
     * direct mode: they cannot write, so they may share cwd with the
     * orchestrator that spawned them.
     */
    read_only?: boolean;
    /** Session guardrails (Claude options / ACP flags). */
    max_budget_usd?: number | null;
    max_turns?: number | null;
    fallback_model?: string | null;
    thinking_display?: string | null;
    additional_dirs?: string[] | null;
    sandbox_enabled?: boolean;
    /** Optional JSON Schema constraining the agent's structured output. */
    output_schema?: Record<string, unknown> | null;
    /** Optional runtime-specific SDK configuration (betas, tool lists, task budget, etc.). */
    sdk_config?: ThreadSdkConfig | null;
  }): Promise<AgentThread> {
    if (!isValidRuntime(input.runtime)) {
      throw Object.assign(new Error(`unsupported runtime: ${input.runtime}`), { statusCode: 400 });
    }
    const rawAgent = typeof input.agent === "string" ? input.agent.trim() : "";
    if (rawAgent && !AGENT_NAME_RE.test(rawAgent)) {
      throw errorWithStatus("无效的主 Agent 名称", 400);
    }
    const agent = rawAgent || null;
    const agents = sanitizeAgentDefinitions(input.agents);
    const guardrails = sanitizeGuardrails(input);
    const outputSchema = sanitizeOutputSchema(input.output_schema);
    const sdkConfig = sanitizeSdkConfig(input.sdk_config, {
      readOnly: input.read_only === true,
      runtime: input.runtime,
    });
    let project = input.project_id ? getProject(this.db, input.project_id) : null;
    if (input.project_id && !project) {
      throw Object.assign(new Error("project not found"), { statusCode: 404 });
    }
    const baseDir = resolve(input.workdir?.trim() || project?.root_path || process.cwd());
    if (!project) {
      project = await ensureProjectForDir(this.db, baseDir);
    }

    const name =
      input.name?.trim() || `${input.runtime}-${basename(baseDir)}-${randomUUID().slice(0, 4)}`;

    let workdir = baseDir;
    let worktreePath: string | null = null;
    let worktreeBranch: string | null = null;
    let baseBranch: string | null = (await isGitRepo(baseDir)) ? await getCurrentBranch(baseDir) : null;
    let prUrl: string | null = null;

    const mode: WorkspaceCreateMode =
      input.workspace_mode ?? (input.use_worktree ? "worktree" : "direct");

    if (mode === "pr") {
      if (!input.pr_number) {
        throw Object.assign(new Error("检出 PR 模式必须提供 pr_number"), { statusCode: 400 });
      }
      const wt = await checkoutPrWorktree(project?.root_path ?? baseDir, input.pr_number);
      workdir = wt.worktreePath;
      worktreePath = wt.worktreePath;
      worktreeBranch = wt.branch;
      baseBranch = wt.baseBranch;
      prUrl = wt.prUrl;
    } else if (mode === "worktree") {
      const wt = await createWorktree(project?.root_path ?? baseDir, name, input.branch_name);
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
      agent,
      parent_thread_id: input.parent_thread_id ?? null,
      origin: input.origin ?? "managed",
      max_budget_usd: guardrails.maxBudgetUsd,
      max_turns: guardrails.maxTurns,
      fallback_model: guardrails.fallbackModel,
      thinking_display: guardrails.thinkingDisplay,
      additional_dirs: guardrails.additionalDirs,
      sandbox_enabled: guardrails.sandboxEnabled,
      output_schema: outputSchema,
      sdk_config: sdkConfig,
    });
    // Subagent definitions travel with the launch spec only; keeping them on
    // the in-memory row hands them to spawnAndAttach without a schema change.
    if (agents) thread.agents = agents;

    try {
      await this.spawnAndAttach(thread, false);
    } catch (err) {
      updateThread(this.db, thread.id, { state: "error" });
      if (worktreePath && project?.root_path) {
        await cleanupWorktree(project.root_path, worktreePath, worktreeBranch, true);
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
      // Cancel elicitations while this connection still owns the thread, so
      // the runtime gets its response and listeners see the resolved event.
      this.clearPendingElicitations(live, "thread stopped");
      this.live.delete(threadId);
      const inFlightId = live.activeTurn?.runId ?? live.submittingRunId;
      if (inFlightId !== null) {
        this.settleRunAbnormally(live, inFlightId, "interrupted", "stopped by user");
      }
      expireThreadApprovals(this.db, threadId);
      live.tasks.clear();
      live.activeTurn = null;
      live.submitting = false;
      live.submittingRunId = null;
      live.liveApprovals.clear();
      if (live.adapter.closeSession) {
        try {
          await live.adapter.closeSession(live.proc.conn, live.providerThreadId);
        } catch {
          // Best-effort graceful close before SIGTERM.
        }
      }
      live.proc.kill();
      // Flip the row to stopped synchronously right after the kill, before
      // awaiting reaping: an `enqueuePrompt` auto-resume landing during that
      // wait installs a fresh live entry and rewrites the row itself, so a
      // late update here could clobber a live thread back to stopped.
      if (!this.live.has(threadId)) {
        const stoppedRow = updateThread(this.db, threadId, {
          state: "stopped",
          active_turn_id: null,
          pid: null,
        });
        if (stoppedRow) {
          publishLiveEvent({
            type: "thread.updated",
            project_id: stoppedRow.project_id,
            thread_id: stoppedRow.id,
            payload: { action: "stopped", thread: this.decorateThread(stoppedRow) },
          });
        }
      }
      await live.proc.exited;
      return this.decorateThread(getThread(this.db, threadId)!);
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
    this.syncProviderSessionName(thread, trimmed);
    publishLiveEvent({
      type: "thread.updated",
      project_id: updated.project_id,
      thread_id: updated.id,
      payload: { action: "renamed", thread: updated },
    });
    return updated;
  }

  /**
   * Best-effort rename on the provider's own session store: a live connection
   * answers through it (Codex `thread/name/set`), Claude renames its transcript
   * files on disk. Failures only log — the Conflux row is already renamed.
   */
  private syncProviderSessionName(thread: AgentThread, name: string): void {
    const providerId = thread.provider_thread_id;
    if (!providerId) return;
    void (async () => {
      const live = this.live.get(thread.id);
      if (live && live.adapter.renameSession) {
        try {
          await live.adapter.renameSession(live.proc.conn, live.providerThreadId, name);
          return;
        } catch (err) {
          logSessionSyncFailure("rename", thread.id, err);
          return;
        }
      }
      if (thread.runtime === "claude") {
        try {
          await this.claudeOffline()?.rename?.(thread.workdir, providerId, name);
        } catch (err) {
          logSessionSyncFailure("rename", thread.id, err);
        }
      }
    })();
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
      /** Explicit native skill references for runtimes supporting `UserInput { type: "skill" }` (Codex C3). */
      skills?: TurnSkillReference[];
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
    const skills = (input.skills ?? [])
      .filter(
        (s): s is TurnSkillReference =>
          Boolean(s) &&
          typeof s.name === "string" &&
          s.name.trim().length > 0 &&
          s.name.trim().length <= 128 &&
          typeof s.path === "string" &&
          s.path.trim().length > 0 &&
          s.path.trim().length <= 1024 &&
          !s.path.includes("\0"),
      )
      .slice(0, 16)
      .map((s) => ({ name: s.name.trim(), path: s.path.trim() }));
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
        ...(skills.length > 0 ? { skills } : {}),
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
    if (!live || (live.runtime !== "claude" && live.runtime !== "antigravity" && live.runtime !== "acp")) {
      return [];
    }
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
      // `/review <args>` maps its free text onto the protocol's custom target;
      // a bare `/review` reviews the uncommitted changes.
      const target: ThreadReviewTarget = args.trim()
        ? { type: "custom", instructions: args.trim() }
        : { type: "uncommitted" };
      await this.startThreadReview(threadId, target);
      return {
        handled: true,
        mode: "native_rpc",
        message: "已触发 Codex 原生 Review (/review)",
      };
    }

    return { handled: false, mode: "prompt" };
  }

  /**
   * Compact the session's context with the runtime's own mechanism.
   * Codex exposes a control RPC; Claude compacts through its `/compact`
   * command, which has to run as a real turn so the executor keeps exclusive
   * control of the session for as long as the compaction works. Antigravity
   * shrinks the conversation through its own CLI, so idle/live AND
   * stopped/observed threads can all compact.
   */
  async compactThread(threadId: string): Promise<{ supported: boolean; message: string }> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (thread.runtime === "antigravity") {
      return this.compactAgyThread(thread, live ?? null);
    }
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

  /**
   * `agy conversations compact --yes <id>` works on the CLI's own conversation
   * store, so the thread needs no live ACP session — only its conversation id.
   */
  private async compactAgyThread(
    thread: AgentThread,
    live: LiveThreadProcess | null,
  ): Promise<{ supported: boolean; message: string }> {
    if (live && (live.activeTurn || live.submitting)) {
      throw errorWithStatus("当前轮次正在执行中，请先等待完成或中断后再压缩上下文", 409);
    }
    const conversationId = (
      live?.providerThreadId ??
      thread.provider_thread_id ??
      thread.external_session_id ??
      ""
    ).trim();
    if (!conversationId) {
      return { supported: false, message: "当前 Antigravity 会话缺少会话 ID，无法压缩" };
    }
    const runner = this.opts.agyCompactRunner ?? compactAgyConversation;
    let res: { ok: boolean; message: string };
    try {
      res = await runner(conversationId, {
        executable: resolveRuntimeExecutable(this.db, "antigravity"),
      });
    } catch (err) {
      throw errorWithStatus(`触发 Antigravity 会话压缩失败：${errText(err)}`, 409);
    }
    if (!res.ok) {
      throw errorWithStatus(res.message, 409);
    }
    const ev = appendThreadEvent(this.db, {
      threadId: thread.id,
      runId: live?.activeTurn?.runId ?? null,
      type: "status",
      payload: { phase: "compact", text: res.message },
    });
    publishLiveEvent({
      type: "thread.event",
      project_id: live?.projectId ?? thread.project_id,
      thread_id: thread.id,
      payload: { event: ev },
    });
    return { supported: true, message: res.message };
  }

  /**
   * Re-send the live session's initialize request (Claude `Query.reinitialize()`):
   * the CLI re-reads its config/hooks and answers fresh init metadata. Only a
   * live runtime that advertises the control method can answer.
   */
  async reinitializeThread(threadId: string): Promise<ThreadReinitializeResponse> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live) {
      return {
        thread_id: threadId,
        supported: false,
        ok: false,
        message: "会话未运行，无法重载会话配置",
      };
    }
    if (live.activeTurn || live.submitting) {
      throw errorWithStatus("当前轮次正在执行中，请先等待完成或中断后再重载会话", 409);
    }
    if (!live.adapter.reinitialize) {
      return { thread_id: threadId, supported: false, ok: false, message: "当前运行时不支持会话重载" };
    }
    try {
      const res = await live.adapter.reinitialize(live.proc.conn, live.providerThreadId);
      // The init response refreshed the connection's model/option caches; let
      // the executor's discovery layer pick them up (context windows included).
      if (res.ok) void this.refreshDiscoveredModels(live);
      return {
        thread_id: threadId,
        supported: true,
        ok: res.ok,
        ...(res.message ? { message: res.message } : {}),
      };
    } catch (err) {
      throw errorWithStatus(`重载会话失败：${errText(err)}`, 409);
    }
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

  /** Latest context usage; asks the live runtime when available, else reads the local CLI transcript on disk. */
  async getContextUsage(threadId: string): Promise<ThreadContextUsageResponse> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (live) {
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
      if (live.contextUsage !== null) {
        return {
          thread_id: threadId,
          supported: true,
          usage: live.contextUsage,
        };
      }
    }
    const offline = readOfflineContextUsage(thread, { homeDir: this.opts.homeDir });
    if (offline) {
      return {
        thread_id: threadId,
        supported: true,
        usage: offline,
        source: "local",
      };
    }
    return { thread_id: threadId, supported: false, usage: null };
  }

  /**
   * Account summary and plan rate limits. A live session asks its runtime;
   * stopped/local threads still answer from local sources — the AGY CLI for
   * Antigravity, the last rate limits recorded in a Claude/Codex transcript.
   */
  async getThreadAccount(threadId: string): Promise<ThreadAccountResponse> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live || !live.adapter.getAccountInfo) {
      return this.getOfflineThreadAccount(thread);
    }
    try {
      const res = await live.adapter.getAccountInfo(live.proc.conn, live.providerThreadId);
      if (!res || this.live.get(threadId) !== live) {
        return this.getOfflineThreadAccount(thread);
      }
      // Fold freshly reported rate limits into the live usage snapshot so the
      // usage popover and the account panel agree.
      if (res.rate_limits.length > 0) {
        this.applyRateLimits(live, res.rate_limits);
        this.publishUsageFrame(live);
      }
      return { thread_id: threadId, ...res };
    } catch (err) {
      if (isUnsupportedSdkMethod(err)) {
        return this.getOfflineThreadAccount(thread);
      }
      throw err;
    }
  }

  /** Stopped/local fallback: CLI quota snapshot (AGY) or transcript rate limits. */
  private async getOfflineThreadAccount(thread: AgentThread): Promise<ThreadAccountResponse> {
    if (thread.runtime === "antigravity") {
      try {
        const cli = await (this.opts.agyUsageReader ?? readAgyCliUsage)({
          executable: resolveRuntimeExecutable(this.db, "antigravity"),
        });
        if (cli && (cli.account || cli.rate_limits.length > 0 || cli.usage)) {
          return {
            thread_id: thread.id,
            supported: true,
            account: cli.account,
            rate_limits: cli.rate_limits,
            usage: cli.usage,
            ...(cli.credits ? { credits: cli.credits } : {}),
          };
        }
      } catch {
        // best-effort: fall through to the unsupported answer
      }
    } else if (thread.runtime === "codex" || thread.runtime === "claude") {
      const offline = readOfflineContextUsage(thread, { homeDir: this.opts.homeDir });
      if (offline?.rate_limits && offline.rate_limits.length > 0) {
        return {
          thread_id: thread.id,
          supported: true,
          account: null,
          rate_limits: offline.rate_limits,
          usage: null,
        };
      }
    }
    return {
      thread_id: thread.id,
      supported: false,
      account: null,
      rate_limits: [],
      usage: null,
    };
  }

  /** Consume one Codex rate-limit reset credit (one-click plan-limit extension). */
  async consumeThreadResetCredit(threadId: string): Promise<ThreadResetCreditResponse> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live || live.runtime !== "codex" || !live.adapter.consumeResetCredit) {
      return {
        thread_id: threadId,
        supported: false,
        ok: false,
        message: "仅运行中的 Codex 会话支持消耗重置额度",
      };
    }
    try {
      const res = await live.adapter.consumeResetCredit(live.proc.conn, live.providerThreadId);
      return {
        thread_id: threadId,
        supported: true,
        ok: res.ok,
        ...(res.outcome ? { outcome: res.outcome } : {}),
        ...(res.message ? { message: res.message } : {}),
      };
    } catch (err) {
      throw errorWithStatus(`消耗重置额度失败：${errText(err)}`, 409);
    }
  }

  /** Start a native code review on a live Codex thread. */
  async startThreadReview(
    threadId: string,
    target: ThreadReviewTarget,
  ): Promise<ThreadReviewResponse> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live || live.runtime !== "codex" || !live.adapter.startReview) {
      throw errorWithStatus("仅运行中的 Codex 会话支持原生代码评审", 409);
    }
    if (live.activeTurn || live.submitting) {
      throw errorWithStatus("当前轮次正在执行中，请先等待完成或中断后再触发评审", 409);
    }
    let res: { turnId: string | null; reviewThreadId: string | null };
    try {
      res = await live.adapter.startReview(live.proc.conn, live.providerThreadId, target);
    } catch (err) {
      throw errorWithStatus(`触发评审失败：${errText(err)}`, 409);
    }
    const label =
      target.type === "uncommitted"
        ? "未提交变更"
        : target.type === "base_branch"
          ? `基准分支 ${target.branch}`
          : target.type === "commit"
            ? `提交 ${target.sha.slice(0, 12)}`
            : "自定义指令";
    const run = createThreadRun(this.db, {
      threadId,
      prompt: `/review ${label}`,
    });
    if (res.turnId) {
      updateThreadRun(this.db, run.id, { state: "running", turn_id: res.turnId });
      updateThread(this.db, threadId, { state: "running", active_turn_id: res.turnId });
      live.activeTurn = {
        runId: run.id,
        turnId: res.turnId,
      };
    }
    const ev = appendThreadEvent(this.db, {
      threadId,
      runId: run.id,
      type: "status",
      payload: {
        phase: "review",
        text: `已触发 Codex 原生评审：${label}`,
        ...(res.turnId ? { turnId: res.turnId } : {}),
      },
    });
    publishLiveEvent({
      type: "thread.event",
      project_id: live.projectId,
      thread_id: threadId,
      payload: { event: ev },
    });
    return {
      thread_id: threadId,
      turn_id: res.turnId,
      review_thread_id: res.reviewThreadId,
      ok: true,
      supported: true,
    };
  }

  /** Adjust thinking budget and/or display mode on a live Claude session. */
  async setThreadThinking(
    threadId: string,
    opts: {
      max_thinking_tokens?: number | null;
      thinking_display?: ThinkingDisplayMode | null;
    },
  ): Promise<{ ok: boolean; supported: boolean; thread: AgentThread }> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const touchTokens = opts.max_thinking_tokens !== undefined;
    const touchDisplay = opts.thinking_display !== undefined;
    if (!touchTokens && !touchDisplay) {
      throw errorWithStatus("至少提供 max_thinking_tokens 或 thinking_display 之一", 400);
    }
    if (
      touchTokens &&
      opts.max_thinking_tokens !== null &&
      (typeof opts.max_thinking_tokens !== "number" ||
        !Number.isInteger(opts.max_thinking_tokens) ||
        opts.max_thinking_tokens < 0 ||
        opts.max_thinking_tokens > 1_000_000)
    ) {
      throw errorWithStatus("max_thinking_tokens 必须为 0-1000000 之间的整数或 null", 400);
    }
    if (
      touchDisplay &&
      opts.thinking_display !== null &&
      !isThinkingDisplayMode(opts.thinking_display)
    ) {
      throw errorWithStatus("thinking_display 必须为 summarized | omitted | highlights 或 null", 400);
    }
    // Persist the display choice so resumes and reloads keep it; the token
    // budget rides sdk_config so tuning a stopped session applies on next start.
    const updated =
      updateThread(this.db, threadId, {
        ...(touchDisplay ? { thinking_display: opts.thinking_display ?? null } : {}),
        ...(touchTokens
          ? {
              sdk_config: sanitizeSdkConfig(
                { ...(thread.sdk_config ?? {}), max_thinking_tokens: opts.max_thinking_tokens ?? null },
                { readOnly: isReadOnlyDelegatedThread(this.db, thread), runtime: thread.runtime },
              ),
            }
          : {}),
      }) ?? thread;
    const live = this.live.get(threadId);
    if (!live) {
      // Offline tuning: saved now, applied automatically once the session starts.
      publishLiveEvent({
        type: "thread.updated",
        project_id: updated.project_id,
        thread_id: threadId,
        payload: { action: "thinking_updated", thread: this.decorateThread(updated) },
      });
      return { ok: true, supported: true, thread: this.decorateThread(updated) };
    }
    if (!live.adapter.setThinking) {
      return { ok: false, supported: false, thread: this.decorateThread(updated) };
    }
    let applied: boolean;
    try {
      applied = await live.adapter.setThinking(live.proc.conn, live.providerThreadId, {
        maxThinkingTokens: opts.max_thinking_tokens ?? null,
        thinkingDisplay: opts.thinking_display ?? null,
        touchTokens,
        touchDisplay,
      });
    } catch (err) {
      throw errorWithStatus(`设置思考显示失败：${errText(err)}`, 409);
    }
    const ev = appendThreadEvent(this.db, {
      threadId,
      runId: live.activeTurn?.runId ?? null,
      type: "status",
      payload: {
        phase: "thinking_updated",
        ...(touchTokens ? { maxThinkingTokens: opts.max_thinking_tokens ?? null } : {}),
        ...(touchDisplay ? { thinkingDisplay: opts.thinking_display ?? null } : {}),
      },
    });
    publishLiveEvent({
      type: "thread.event",
      project_id: live.projectId,
      thread_id: threadId,
      payload: { event: ev },
    });
    publishLiveEvent({
      type: "thread.updated",
      project_id: live.projectId,
      thread_id: threadId,
      payload: { action: "thinking_updated", thread: this.decorateThread(updated) },
    });
    return { ok: applied, supported: true, thread: this.decorateThread(updated) };
  }

  /**
   * Merge settings into the flag-settings layer of a live Claude session.
   * `fastMode` / `outputStyle` are also persisted onto the thread so edits made
   * while the session is stopped apply automatically on the next start.
   */
  async applyThreadFlagSettings(
    threadId: string,
    settings: Record<string, unknown>,
  ): Promise<{ ok: boolean; supported: boolean; deferred?: boolean }> {
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
      throw errorWithStatus("settings 必须为对象", 400);
    }
    const safeSettings = sanitizeFlagSettings(settings);
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const tunables = safeSettings as { fastMode?: unknown; outputStyle?: unknown };
    if (tunables.fastMode !== undefined || tunables.outputStyle !== undefined) {
      const persisted = updateThread(this.db, threadId, {
        sdk_config: sanitizeSdkConfig(
          {
            ...(thread.sdk_config ?? {}),
            ...(tunables.fastMode !== undefined
              ? { fast_mode: tunables.fastMode === true }
              : {}),
            ...(tunables.outputStyle !== undefined
              ? { output_style: typeof tunables.outputStyle === "string" ? tunables.outputStyle : null }
              : {}),
          },
          { readOnly: isReadOnlyDelegatedThread(this.db, thread), runtime: thread.runtime },
        ),
      });
      if (persisted) {
        const decorated = this.decorateThread(persisted);
        publishLiveEvent({
          type: "thread.updated",
          project_id: decorated.project_id,
          thread_id: threadId,
          payload: { action: "sdk_config_updated", thread: decorated },
        });
      }
    }
    const live = this.live.get(threadId);
    if (!live) {
      // Offline tuning: saved now, applied automatically once the session starts.
      return { ok: true, supported: thread.runtime === "claude", deferred: true };
    }
    if (!live.adapter.applyFlagSettings) {
      return { ok: false, supported: false };
    }
    let applied: boolean;
    try {
      applied = await live.adapter.applyFlagSettings(live.proc.conn, live.providerThreadId, safeSettings);
    } catch (err) {
      throw errorWithStatus(`应用设置失败：${errText(err)}`, 409);
    }
    const ev = appendThreadEvent(this.db, {
      threadId,
      runId: live.activeTurn?.runId ?? null,
      type: "status",
      payload: { phase: "flag_settings_applied", keys: Object.keys(safeSettings).slice(0, 32) },
    });
    publishLiveEvent({
      type: "thread.event",
      project_id: live.projectId,
      thread_id: threadId,
      payload: { event: ev },
    });
    return { ok: applied, supported: true };
  }

  /** Query available and active output styles on a live runtime (Claude `initializationResult`). */
  async getThreadOutputStyles(threadId: string): Promise<ThreadOutputStylesResponse> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live || !live.adapter.getOutputStyles) {
      return { thread_id: threadId, supported: false, current_style: null, available_styles: [] };
    }
    const res = await live.adapter.getOutputStyles(live.proc.conn, live.providerThreadId);
    if (!res) {
      return { thread_id: threadId, supported: false, current_style: null, available_styles: [] };
    }
    return {
      thread_id: threadId,
      supported: true,
      current_style: res.currentStyle,
      available_styles: res.availableStyles,
    };
  }

  /** Reload output styles from disk on a live runtime and return the refreshed list. */
  async reloadThreadOutputStyles(threadId: string): Promise<ThreadOutputStylesResponse & { ok: boolean }> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live || !live.adapter.reloadOutputStyles) {
      return { thread_id: threadId, ok: false, supported: false, current_style: null, available_styles: [] };
    }
    const ok = await live.adapter.reloadOutputStyles(live.proc.conn, live.providerThreadId);
    const refreshed = await this.getThreadOutputStyles(threadId);
    return { ...refreshed, ok };
  }

  /** Persist allowlisted settings to Claude's localSettings or userSettings file (B5). */
  async updateThreadRuntimeSettings(
    threadId: string,
    source: ThreadSettingsSource,
    settings: Record<string, unknown>,
  ): Promise<{ ok: boolean; supported: boolean }> {
    if (source !== "localSettings" && source !== "userSettings") {
      throw errorWithStatus("source 必须为 localSettings 或 userSettings", 400);
    }
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
      throw errorWithStatus("settings 必须为对象", 400);
    }
    const safeSettings = sanitizeFlagSettings(settings);
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live || !live.adapter.updateSettings) {
      return { ok: false, supported: false };
    }
    let applied: boolean;
    try {
      applied = await live.adapter.updateSettings(live.proc.conn, live.providerThreadId, source, safeSettings);
    } catch (err) {
      throw errorWithStatus(`持久化保存设置失败：${errText(err)}`, 409);
    }
    return { ok: applied, supported: true };
  }

  /** Fetch authoritative provider-store session metadata (and optional messages) via official SDK helpers (B7/D4). */
  async getProviderSessionInfo(
    threadId: string,
    opts: { includeMessages?: boolean; limit?: number } = {},
  ): Promise<ProviderSessionInfoResponse> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (live && live.adapter.listProviderSessions) {
      const sessions = await live.adapter.listProviderSessions(live.proc.conn, thread.workdir);
      if (sessions !== null) {
        const info = sessions.find((s) => s.session_id === thread.provider_thread_id) ?? null;
        return { thread_id: threadId, supported: true, info, sessions };
      }
    }
    // Live Codex sessions answer through thread/read (+ best-effort thread/list)
    // instead of an offline SDK store; null means the vintage cannot answer.
    if (live && live.adapter.getProviderSessionInfo) {
      try {
        const res = await live.adapter.getProviderSessionInfo(
          live.proc.conn,
          live.providerThreadId,
          { cwd: thread.workdir },
        );
        if (res) {
          return {
            thread_id: threadId,
            supported: true,
            info: res.info,
            ...(res.sessions ? { sessions: res.sessions } : {}),
          };
        }
      } catch {
        // fall through to the unsupported answer below
      }
    }
    const providerId = thread.provider_thread_id;
    if (!providerId || thread.runtime !== "claude") {
      return { thread_id: threadId, supported: false, info: null };
    }
    const offline = this.claudeOffline();
    if (!offline?.getSessionInfo) {
      return { thread_id: threadId, supported: false, info: null };
    }
    try {
      const info = await offline.getSessionInfo(thread.workdir, providerId);
      const messages =
        opts.includeMessages && offline.getSessionMessages
          ? await offline.getSessionMessages(thread.workdir, providerId, opts.limit ?? 200)
          : undefined;
      return {
        thread_id: threadId,
        supported: true,
        info,
        ...(messages !== undefined ? { messages } : {}),
      };
    } catch {
      return { thread_id: threadId, supported: false, info: null };
    }
  }

  /** Query runtime auth methods & logout capability (ACP D1). */
  async getThreadAuthInfo(threadId: string): Promise<ThreadAuthInfoResponse> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live || !live.adapter.getAuthInfo) {
      return { thread_id: threadId, supported: false, methods: [], can_logout: false };
    }
    const info = await live.adapter.getAuthInfo(live.proc.conn, live.providerThreadId);
    if (!info) {
      return { thread_id: threadId, supported: false, methods: [], can_logout: false };
    }
    return {
      thread_id: threadId,
      supported: true,
      methods: info.methods,
      can_logout: info.canLogout,
    };
  }

  /** Trigger runtime authentication flow (ACP `authenticate` D1 / Codex `account/login/start` C1). */
  async authenticateThread(
    threadId: string,
    methodId: string,
    opts?: { apiKey?: string },
  ): Promise<ThreadAuthLoginResponse> {
    const clean = methodId.trim();
    if (!clean || clean.length > 128) throw errorWithStatus("method_id 无效", 400);
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live || !live.adapter.authenticate) return { ok: false, supported: false };
    try {
      const res = await live.adapter.authenticate(live.proc.conn, live.providerThreadId, clean, opts);
      if (typeof res === "boolean") {
        return { ok: res, supported: true };
      }
      return {
        ok: res.ok,
        supported: true,
        ...(res.authUrl !== undefined ? { auth_url: res.authUrl } : {}),
        ...(res.verificationUrl !== undefined ? { verification_url: res.verificationUrl } : {}),
        ...(res.userCode !== undefined ? { user_code: res.userCode } : {}),
        ...(res.loginId !== undefined ? { login_id: res.loginId } : {}),
      };
    } catch (err) {
      throw errorWithStatus(`触发认证失败：${errText(err)}`, 409);
    }
  }

  /** Cancel an in-progress runtime login flow (Codex `account/login/cancel`, C1). */
  async cancelThreadAuth(threadId: string, loginId: string): Promise<{ ok: boolean; supported: boolean }> {
    const clean = loginId.trim();
    if (!clean || clean.length > 128) throw errorWithStatus("login_id 无效", 400);
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live || !live.adapter.cancelAuth) return { ok: false, supported: false };
    try {
      const ok = await live.adapter.cancelAuth(live.proc.conn, live.providerThreadId, clean);
      return { ok, supported: true };
    } catch (err) {
      throw errorWithStatus(`取消登录失败：${errText(err)}`, 409);
    }
  }

  /** Trigger runtime auth logout (ACP `auth/logout` D1 / Codex `account/logout` C1). */
  async logoutThreadAuth(threadId: string): Promise<{ ok: boolean; supported: boolean }> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live || !live.adapter.logoutAuth) return { ok: false, supported: false };
    const ok = await live.adapter.logoutAuth(live.proc.conn, live.providerThreadId);
    return { ok, supported: true };
  }

  /** Approve a Guardian-denied action on a live Codex thread (C2). */
  async approveGuardianDeniedAction(
    threadId: string,
    opts: { reviewId?: string; event?: Record<string, unknown> },
  ): Promise<ThreadGuardianApproveResponse> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live || !live.adapter.approveGuardianDeniedAction) {
      return { ok: false, supported: false };
    }
    const reviewId = typeof opts.reviewId === "string" && opts.reviewId.trim() ? opts.reviewId.trim() : null;
    const cachedEvent = reviewId ? live.guardianDeniedEvents.get(reviewId) : undefined;
    const payloadEvent =
      opts.event && typeof opts.event === "object" && !Array.isArray(opts.event)
        ? opts.event
        : cachedEvent;
    if (!payloadEvent) {
      throw errorWithStatus("未找到可放行的 Guardian 拒绝事件", 404);
    }
    try {
      const ok = await live.adapter.approveGuardianDeniedAction(
        live.proc.conn,
        live.providerThreadId,
        payloadEvent,
      );
      if (reviewId) live.guardianDeniedEvents.delete(reviewId);
      return { ok, supported: true, review_id: reviewId };
    } catch (err) {
      throw errorWithStatus(`Guardian 放行失败：${errText(err)}`, 409);
    }
  }

  /** List runtime-native skills (Codex `skills/list`, C3). */
  async listThreadRuntimeSkills(
    threadId: string,
    forceReload = false,
  ): Promise<ThreadRuntimeSkillsResponse> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live || !live.adapter.listRuntimeSkills) {
      return { thread_id: threadId, supported: false, skills: [] };
    }
    const res = await live.adapter.listRuntimeSkills(live.proc.conn, thread.workdir, forceReload);
    if (!res) {
      return { thread_id: threadId, supported: false, skills: [] };
    }
    return {
      thread_id: threadId,
      supported: true,
      skills: res.skills,
      ...(res.errors.length > 0 ? { errors: res.errors } : {}),
    };
  }

  /** Enable or disable a runtime-native skill (Codex `skills/config/write`, C3). */
  async setThreadRuntimeSkillEnabled(
    threadId: string,
    opts: { path?: string; name?: string; enabled: boolean },
  ): Promise<{ ok: boolean; supported: boolean }> {
    const path = typeof opts.path === "string" && opts.path.trim() ? opts.path.trim() : undefined;
    const name = typeof opts.name === "string" && opts.name.trim() ? opts.name.trim() : undefined;
    if (!path && !name) throw errorWithStatus("path 或 name 至少提供一个", 400);
    if (path && (path.includes("\0") || path.length > 1024)) throw errorWithStatus("path 无效", 400);
    if (name && !SKILL_NAME_RE.test(name)) throw errorWithStatus("name 无效", 400);
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live || !live.adapter.setRuntimeSkillEnabled) {
      return { ok: false, supported: false };
    }
    try {
      const ok = await live.adapter.setRuntimeSkillEnabled(live.proc.conn, {
        ...(path ? { path } : {}),
        ...(name ? { name } : {}),
        enabled: opts.enabled,
      });
      return { ok, supported: true };
    } catch (err) {
      throw errorWithStatus(`切换运行时技能失败：${errText(err)}`, 409);
    }
  }

  /** Paginated provider turns (Codex `thread/turns/list`, C4). */
  async listThreadProviderTurns(
    threadId: string,
    opts: { cursor?: string | null; limit?: number; sortDirection?: "asc" | "desc" } = {},
  ): Promise<ThreadProviderTurnsResponse> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live || !live.adapter.listProviderTurns) {
      return { thread_id: threadId, supported: false, turns: [], next_cursor: null, backwards_cursor: null };
    }
    const res = await live.adapter.listProviderTurns(live.proc.conn, live.providerThreadId, opts);
    if (!res) {
      return { thread_id: threadId, supported: false, turns: [], next_cursor: null, backwards_cursor: null };
    }
    return {
      thread_id: threadId,
      supported: true,
      turns: res.turns,
      next_cursor: res.nextCursor,
      backwards_cursor: res.backwardsCursor,
    };
  }

  /** Paginated provider turn items (Codex `thread/items/list`, C4). */
  async listThreadProviderItems(
    threadId: string,
    opts: { turnId?: string | null; cursor?: string | null; limit?: number; sortDirection?: "asc" | "desc" } = {},
  ): Promise<ThreadProviderItemsResponse> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live || !live.adapter.listProviderTurnItems) {
      return { thread_id: threadId, supported: false, items: [], next_cursor: null, backwards_cursor: null };
    }
    const res = await live.adapter.listProviderTurnItems(live.proc.conn, live.providerThreadId, opts);
    if (!res) {
      return { thread_id: threadId, supported: false, items: [], next_cursor: null, backwards_cursor: null };
    }
    return {
      thread_id: threadId,
      supported: true,
      items: res.items,
      next_cursor: res.nextCursor,
      backwards_cursor: res.backwardsCursor,
    };
  }

  /** Read Codex config, experimental features, and permission profiles (C5). */
  async readThreadCodexConfig(threadId: string): Promise<ThreadCodexConfigResponse> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live || !live.adapter.readCodexConfig) {
      return {
        thread_id: threadId,
        supported: false,
        config: null,
        experimental_features: [],
        permission_profiles: [],
      };
    }
    const res = await live.adapter.readCodexConfig(live.proc.conn, live.providerThreadId, thread.workdir);
    if (!res) {
      return {
        thread_id: threadId,
        supported: false,
        config: null,
        experimental_features: [],
        permission_profiles: [],
      };
    }
    return {
      thread_id: threadId,
      supported: true,
      config: res.config,
      experimental_features: res.experimentalFeatures,
      permission_profiles: res.permissionProfiles,
    };
  }

  /** Write Codex config value(s) with strict key-path validation (C5). */
  async writeThreadCodexConfig(
    threadId: string,
    edits: CodexConfigEdit[],
    reloadUserConfig = true,
  ): Promise<{ ok: boolean; supported: boolean }> {
    if (!Array.isArray(edits) || edits.length === 0 || edits.length > 32) {
      throw errorWithStatus("edits 必须为 1-32 条的非空数组", 400);
    }
    const safeEdits: CodexConfigEdit[] = [];
    for (const e of edits) {
      const keyPath = typeof e?.key_path === "string" ? e.key_path.trim() : "";
      if (
        !keyPath ||
        !/^[A-Za-z0-9_.-]{1,128}$/.test(keyPath) ||
        keyPath.split(".").some((seg) => !seg || seg === "__proto__" || seg === "constructor" || seg === "prototype")
      ) {
        throw errorWithStatus(`无效的 key_path：${String(e?.key_path)}`, 400);
      }
      const strategy = e.merge_strategy === "upsert" ? "upsert" : "replace";
      safeEdits.push({ key_path: keyPath, value: e.value, merge_strategy: strategy });
    }
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live || !live.adapter.writeCodexConfig) {
      return { ok: false, supported: false };
    }
    try {
      const ok = await live.adapter.writeCodexConfig(live.proc.conn, safeEdits, reloadUserConfig);
      return { ok, supported: true };
    } catch (err) {
      throw errorWithStatus(`写入 Codex 配置失败：${errText(err)}`, 409);
    }
  }

  /** Toggle Codex experimental features (`experimentalFeature/enablement/set`, C5). */
  async setThreadExperimentalFeatures(
    threadId: string,
    enablement: Record<string, boolean>,
  ): Promise<{ ok: boolean; supported: boolean }> {
    const entries = Object.entries(enablement);
    if (entries.length === 0 || entries.length > 64) {
      throw errorWithStatus("enablement 必须包含 1-64 个特性项", 400);
    }
    const clean: Record<string, boolean> = {};
    for (const [k, v] of entries) {
      if (!/^[A-Za-z0-9_.-]{1,128}$/.test(k) || typeof v !== "boolean") {
        throw errorWithStatus(`无效的实验特性项：${k}`, 400);
      }
      clean[k] = v;
    }
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live || !live.adapter.setExperimentalFeatures) {
      return { ok: false, supported: false };
    }
    try {
      const ok = await live.adapter.setExperimentalFeatures(live.proc.conn, clean);
      return { ok, supported: true };
    } catch (err) {
      throw errorWithStatus(`更新实验特性失败：${errText(err)}`, 409);
    }
  }

  /** Query Windows sandbox readiness (`windowsSandbox/readiness`, C6). */
  async getThreadWindowsSandbox(threadId: string): Promise<ThreadWindowsSandboxResponse> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live || !live.adapter.getWindowsSandboxReadiness) {
      return { thread_id: threadId, supported: false, status: null };
    }
    const status = await live.adapter.getWindowsSandboxReadiness(live.proc.conn);
    return { thread_id: threadId, supported: status !== null, status };
  }

  /** Trigger Windows sandbox setup (`windowsSandbox/setupStart`, C6). */
  async startThreadWindowsSandboxSetup(
    threadId: string,
    mode: "elevated" | "unelevated",
  ): Promise<{ ok: boolean; supported: boolean }> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live || !live.adapter.startWindowsSandboxSetup) {
      return { ok: false, supported: false };
    }
    try {
      const ok = await live.adapter.startWindowsSandboxSetup(live.proc.conn, mode, thread.workdir);
      return { ok, supported: true };
    } catch (err) {
      throw errorWithStatus(`启动 Windows 沙箱初始化失败：${errText(err)}`, 409);
    }
  }

  /** Call an MCP server tool directly on a live Codex session (`mcpServer/tool/call`, C7). */
  async callThreadMcpTool(
    threadId: string,
    server: string,
    tool: string,
    args?: unknown,
  ): Promise<ThreadMcpToolCallResponse> {
    if (!MCP_SERVER_NAME_RE.test(server)) throw errorWithStatus("无效的 MCP 服务器名称", 400);
    // eslint-disable-next-line no-control-regex -- rejecting control characters is the point of this check
    if (!tool || tool.length > 256 || /[\u0000-\u001f\u007f]/.test(tool)) {
      throw errorWithStatus("无效的 MCP 工具名称", 400);
    }
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live || !live.adapter.callMcpTool) {
      return { ok: false, supported: false };
    }
    try {
      const res = await live.adapter.callMcpTool(live.proc.conn, live.providerThreadId, server, tool, args);
      if (!res) return { ok: false, supported: false };
      return {
        ok: !res.isError,
        supported: true,
        is_error: res.isError,
        content: res.content,
        ...(res.structuredContent !== undefined ? { structured_content: res.structuredContent } : {}),
      };
    } catch (err) {
      throw errorWithStatus(`调用 MCP 工具失败：${errText(err)}`, 409);
    }
  }

  /** List runtime hooks (`hooks/list`, C7). */
  async listThreadHooks(threadId: string): Promise<ThreadHooksResponse> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live || !live.adapter.listHooks) {
      return { thread_id: threadId, supported: false, entries: [] };
    }
    const entries = await live.adapter.listHooks(live.proc.conn, live.providerThreadId, thread.workdir);
    return {
      thread_id: threadId,
      supported: entries !== null,
      entries: entries ?? [],
    };
  }

  /** List Codex native plugins & apps (C8). */
  async listThreadCodexPlugins(
    threadId: string,
    forceRefetch = false,
  ): Promise<ThreadCodexPluginsResponse> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live || !live.adapter.listCodexPlugins) {
      return { thread_id: threadId, supported: false, plugins: [], apps: [] };
    }
    const res = await live.adapter.listCodexPlugins(
      live.proc.conn,
      live.providerThreadId,
      thread.workdir,
      forceRefetch,
    );
    if (!res) {
      return { thread_id: threadId, supported: false, plugins: [], apps: [] };
    }
    return {
      thread_id: threadId,
      supported: true,
      plugins: res.plugins,
      apps: res.apps,
    };
  }

  /** Install a Codex native plugin (`plugin/install`, C8). */
  async installThreadCodexPlugin(
    threadId: string,
    opts: { pluginName: string; marketplacePath?: string | null; remoteMarketplaceName?: string | null },
  ): Promise<{ ok: boolean; supported: boolean }> {
    const pluginName = opts.pluginName.trim();
    if (!pluginName || pluginName.length > 128) throw errorWithStatus("plugin_name 无效", 400);
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live || !live.adapter.installCodexPlugin) {
      return { ok: false, supported: false };
    }
    try {
      const ok = await live.adapter.installCodexPlugin(live.proc.conn, {
        pluginName,
        marketplacePath: opts.marketplacePath ?? null,
        remoteMarketplaceName: opts.remoteMarketplaceName ?? null,
      });
      return { ok, supported: true };
    } catch (err) {
      throw errorWithStatus(`安装 Codex 插件失败：${errText(err)}`, 409);
    }
  }

  /** Uninstall a Codex native plugin (`plugin/uninstall`, C8). */
  async uninstallThreadCodexPlugin(
    threadId: string,
    pluginId: string,
  ): Promise<{ ok: boolean; supported: boolean }> {
    const clean = pluginId.trim();
    if (!clean || clean.length > 128) throw errorWithStatus("plugin_id 无效", 400);
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live || !live.adapter.uninstallCodexPlugin) {
      return { ok: false, supported: false };
    }
    try {
      const ok = await live.adapter.uninstallCodexPlugin(live.proc.conn, clean);
      return { ok, supported: true };
    } catch (err) {
      throw errorWithStatus(`卸载 Codex 插件失败：${errText(err)}`, 409);
    }
  }

  /** Update additional workspace directories dynamically on a thread (ACP D5). */
  async setThreadAdditionalDirectories(
    threadId: string,
    directories: string[],
  ): Promise<{ ok: boolean; applied_live: boolean; thread: AgentThread }> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const validated = sanitizeGuardrails({ additional_dirs: directories }).additionalDirs ?? [];
    const updated = updateThread(this.db, threadId, { additional_dirs: validated })!;
    const live = this.live.get(threadId);
    let appliedLive = false;
    if (live && live.adapter.setAdditionalDirectories) {
      try {
        appliedLive = await live.adapter.setAdditionalDirectories(
          live.proc.conn,
          live.providerThreadId,
          validated,
        );
      } catch {
        appliedLive = false;
      }
    }
    const decorated = this.decorateThread(updated);
    publishLiveEvent({
      type: "thread.updated",
      project_id: decorated.project_id,
      thread_id: threadId,
      payload: { action: "additional_dirs_updated", thread: decorated },
    });
    return { ok: true, applied_live: appliedLive, thread: decorated };
  }

  /** Merge & persist runtime SDK config fields (e.g. Claude 1M context beta) on a thread. */
  updateThreadSdkConfig(
    threadId: string,
    patch: Partial<ThreadSdkConfig>,
  ): { ok: true; thread: AgentThread } {
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const merged: Record<string, unknown> = { ...(thread.sdk_config ?? {}), ...(patch ?? {}) };
    const validated = sanitizeSdkConfig(merged, {
      readOnly: isReadOnlyDelegatedThread(this.db, thread),
      runtime: thread.runtime,
    });
    const updated = updateThread(this.db, threadId, { sdk_config: validated })!;
    const decorated = this.decorateThread(updated);
    publishLiveEvent({
      type: "thread.updated",
      project_id: decorated.project_id,
      thread_id: threadId,
      payload: { action: "sdk_config_updated", thread: decorated },
    });
    return { ok: true, thread: decorated };
  }

  /** MCP server connection states of the live session, or locally configured servers when offline. Never returns secrets. */
  async getRuntimeMcpServers(threadId: string): Promise<ThreadMcpServersResponse> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (live && live.adapter.mcpStatus) {
      try {
        const servers = await live.adapter.mcpStatus(live.proc.conn, live.providerThreadId);
        if (servers !== null) {
          return {
            thread_id: threadId,
            supported: true,
            servers,
          };
        }
      } catch (err) {
        if (!isUnsupportedSdkMethod(err)) {
          // The surface exists but the runtime could not answer: say so rather
          // than pretending the session has no servers.
          return { thread_id: threadId, supported: true, servers: [], error: errText(err) };
        }
      }
    }
    const offlineServers = readOfflineMcpServers(thread, { homeDir: this.opts.homeDir });
    if (offlineServers.length > 0) {
      return {
        thread_id: threadId,
        supported: true,
        servers: offlineServers,
        source: "local",
      };
    }
    return { thread_id: threadId, supported: false, servers: [] };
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
    if (!live.adapter.mcpReconnect) {
      throw errorWithStatus("当前会话不支持重连 MCP 服务器", 409);
    }
    try {
      await live.adapter.mcpReconnect(live.proc.conn, live.providerThreadId, serverName);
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
    if (!live.adapter.mcpToggle) {
      throw errorWithStatus("当前会话不支持启用/禁用单个 MCP 服务器", 409);
    }
    try {
      await live.adapter.mcpToggle(live.proc.conn, live.providerThreadId, serverName, enabled);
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
    if (!live || !live.adapter.mcpStatus) {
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

  /**
   * One-click backgrounding of the live session's foreground tasks (the SDK's
   * Ctrl+B): each blocking tool call returns immediately with a
   * "running in the background" result and the turn continues.
   */
  async backgroundThreadTasks(
    threadId: string,
    toolUseId?: string,
  ): Promise<ThreadBackgroundTasksResponse> {
    const id = typeof toolUseId === "string" ? toolUseId : "";
    if (id && !RUNTIME_ID_RE.test(id)) throw errorWithStatus("无效的工具调用 ID", 400);
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live || !live.adapter.backgroundTasks) {
      throw errorWithStatus("当前会话不支持转后台", 409);
    }
    let backgrounded: boolean;
    try {
      backgrounded = await live.adapter.backgroundTasks(
        live.proc.conn,
        live.providerThreadId,
        id || undefined,
      );
    } catch (err) {
      throw errorWithStatus(`转后台失败：${errText(err)}`, 409);
    }
    if (backgrounded) {
      const ev = appendThreadEvent(this.db, {
        threadId,
        runId: live.activeTurn?.runId ?? null,
        type: "status",
        payload: { phase: "tasks_backgrounded", ...(id ? { toolUseId: id } : {}) },
      });
      publishLiveEvent({
        type: "thread.event",
        project_id: live.projectId,
        thread_id: threadId,
        payload: { event: ev },
      });
    }
    publishLiveEvent({
      type: "thread.updated",
      project_id: live.projectId,
      thread_id: threadId,
      payload: { action: "tasks_backgrounded", backgrounded },
    });
    return { thread_id: threadId, supported: true, backgrounded };
  }

  /** Subagent types the live session can invoke (Claude `supportedAgents`). */
  async listThreadAgents(threadId: string): Promise<ThreadAgentsResponse> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live || !live.adapter.listAgents) {
      return { thread_id: threadId, supported: false, agents: [] };
    }
    try {
      const agents = await live.adapter.listAgents(live.proc.conn, live.providerThreadId);
      return { thread_id: threadId, supported: agents !== null, agents: agents ?? [] };
    } catch (err) {
      if (isUnsupportedSdkMethod(err)) {
        return { thread_id: threadId, supported: false, agents: [] };
      }
      throw err;
    }
  }

  /**
   * Subagents recorded for the session: live ones from the task tracker,
   * historical ones from the CLI's own subagent transcript directory.
   */
  async listThreadSubagents(threadId: string): Promise<ThreadSubagentsResponse> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    if (thread.runtime !== "claude" || !thread.provider_thread_id) {
      return { thread_id: threadId, supported: false, subagents: [] };
    }
    const store = this.claudeOffline();
    if (!store?.listSubagents) {
      return { thread_id: threadId, supported: false, subagents: [] };
    }
    let ids: string[];
    try {
      ids = await store.listSubagents(thread.workdir, thread.provider_thread_id);
    } catch (err) {
      // The session's transcript directory may not exist yet (no subagent ran).
      logSessionSyncFailure("listSubagents", threadId, err);
      return { thread_id: threadId, supported: true, subagents: [] };
    }
    const live = this.live.get(threadId);
    const seen = new Set<string>();
    const subagents: SubagentSummary[] = [];
    // Include running/tracked live subagents even before their transcript hits disk.
    if (live) {
      for (const task of live.tasks.values()) {
        if (task.task_type && task.task_type !== "subagent" && task.task_type !== "agent" && !task.subagent_type) {
          continue;
        }
        seen.add(task.task_id);
        subagents.push({
          agent_id: task.task_id,
          status: task.status,
          ...(task.subagent_type ? { agent_type: task.subagent_type } : {}),
          ...(task.description ? { description: task.description } : {}),
          ...(task.summary ? { summary: task.summary } : {}),
          ...(task.last_tool_name ? { last_tool_name: task.last_tool_name } : {}),
          ...(task.started_at_ms !== null && task.started_at_ms !== undefined
            ? { started_at_ms: task.started_at_ms }
            : {}),
        });
      }
    }
    for (const agentId of ids) {
      if (seen.has(agentId)) continue;
      seen.add(agentId);
      const task = live?.tasks.get(agentId);
      subagents.push({
        agent_id: agentId,
        status: task ? task.status : null,
        ...(task?.subagent_type ? { agent_type: task.subagent_type } : {}),
        ...(task?.description ? { description: task.description } : {}),
        ...(task?.summary ? { summary: task.summary } : {}),
        ...(task?.last_tool_name ? { last_tool_name: task.last_tool_name } : {}),
        ...(task?.started_at_ms !== null && task?.started_at_ms !== undefined
          ? { started_at_ms: task.started_at_ms }
          : {}),
      });
    }
    return { thread_id: threadId, supported: true, subagents };
  }

  /** One subagent's transcript, capped and projected for display. */
  async getThreadSubagentMessages(
    threadId: string,
    agentId: string,
  ): Promise<{ thread_id: string; agent_id: string; messages: SubagentMessage[] }> {
    const id = typeof agentId === "string" ? agentId : "";
    if (!RUNTIME_ID_RE.test(id)) throw errorWithStatus("无效的子 Agent ID", 400);
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    if (thread.runtime !== "claude" || !thread.provider_thread_id) {
      throw errorWithStatus("当前会话不支持读取子 Agent 消息", 409);
    }
    const store = this.claudeOffline();
    if (!store?.getSubagentMessages) {
      throw errorWithStatus("当前会话不支持读取子 Agent 消息", 409);
    }
    let raw: unknown[];
    try {
      raw = await store.getSubagentMessages(thread.workdir, thread.provider_thread_id, id);
    } catch (err) {
      throw errorWithStatus(`读取子 Agent 消息失败：${errText(err)}`, 409);
    }
    const messages: SubagentMessage[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const type = rec.type === "assistant" || rec.type === "system" ? rec.type : "user";
      const uuid = typeof rec.uuid === "string" ? rec.uuid.slice(0, 128) : "";
      if (!uuid) continue;
      messages.push({ type, uuid, message: rec.message ?? null });
    }
    return { thread_id: threadId, agent_id: id, messages };
  }

  /** Replace the session's dynamically-managed MCP servers (Claude `setMcpServers`). */
  async setRuntimeMcpServers(
    threadId: string,
    servers: Record<string, RuntimeMcpServerConfig>,
  ): Promise<ThreadMcpSetServersResponse> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const entries = Object.entries(servers ?? {}).slice(0, 64);
    for (const [name] of entries) {
      if (!MCP_SERVER_NAME_RE.test(name)) throw errorWithStatus("无效的 MCP 服务器名称", 400);
    }
    const live = this.live.get(threadId);
    if (!live || !live.adapter.mcpSetServers) {
      throw errorWithStatus("当前会话不支持动态设置 MCP 服务器", 409);
    }
    let res: { added: string[]; removed: string[]; errors: Record<string, string> } | null;
    try {
      res = await live.adapter.mcpSetServers(
        live.proc.conn,
        live.providerThreadId,
        Object.fromEntries(entries),
      );
    } catch (err) {
      if (isUnsupportedSdkMethod(err)) {
        return {
          thread_id: threadId,
          supported: false,
          ok: false,
          added: [],
          removed: [],
          errors: {},
        };
      }
      throw errorWithStatus(`设置 MCP 服务器失败：${errText(err)}`, 409);
    }
    if (!res) {
      return { thread_id: threadId, supported: false, ok: false, added: [], removed: [], errors: {} };
    }
    this.announceRuntimeMcpChange(live);
    return {
      thread_id: threadId,
      supported: true,
      ok: Object.keys(res.errors).length === 0,
      added: res.added,
      removed: res.removed,
      errors: res.errors,
    };
  }

  /** Pin (or clear) one server's permission-mode override on the live session. */
  async setRuntimeMcpPermissionMode(
    threadId: string,
    serverName: string,
    mode: RuntimeMcpPermissionMode,
  ): Promise<ThreadMcpPermissionModeResponse> {
    const live = await this.requireRuntimeMcpServer(threadId, serverName);
    if (!live.adapter.mcpSetPermissionMode) {
      throw errorWithStatus("当前会话不支持按服务器设置权限模式", 409);
    }
    let res: { warning?: string } | null;
    try {
      res = await live.adapter.mcpSetPermissionMode(
        live.proc.conn,
        live.providerThreadId,
        serverName,
        mode,
      );
    } catch (err) {
      if (isUnsupportedSdkMethod(err)) return { ok: false, supported: false };
      throw errorWithStatus(`设置权限模式失败：${errText(err)}`, 409);
    }
    if (!res) return { ok: false, supported: false };
    this.announceRuntimeMcpChange(live);
    return {
      ok: true,
      supported: true,
      ...(res.warning ? { warning: res.warning } : {}),
    };
  }

  /** Start an OAuth login flow for one server; the user finishes it in a browser. */
  async runtimeMcpOauthLogin(
    threadId: string,
    serverName: string,
  ): Promise<ThreadMcpOauthLoginResponse> {
    const live = await this.requireRuntimeMcpServer(threadId, serverName);
    if (!live.adapter.mcpOauthLogin) {
      throw errorWithStatus("当前会话不支持 MCP OAuth 登录", 409);
    }
    try {
      const res = await live.adapter.mcpOauthLogin(
        live.proc.conn,
        live.providerThreadId,
        serverName,
      );
      if (!res) return { ok: false, supported: false };
      let safeAuthUrl: string | null = null;
      if (typeof res.authorizationUrl === "string" && res.authorizationUrl.trim()) {
        try {
          const parsed = new URL(res.authorizationUrl.trim());
          if (parsed.protocol === "https:" || parsed.protocol === "http:") {
            safeAuthUrl = parsed.href;
          }
        } catch {
          safeAuthUrl = null;
        }
      }
      return {
        ok: true,
        supported: true,
        authorization_url: safeAuthUrl,
        login_id: res.loginId,
      };
    } catch (err) {
      if (isUnsupportedSdkMethod(err)) return { ok: false, supported: false };
      throw errorWithStatus(`OAuth 登录失败：${errText(err)}`, 409);
    }
  }

  /** Read one MCP resource (file or UI widget) from a connected server. */
  async readRuntimeMcpResource(
    threadId: string,
    serverName: string,
    uri: string,
  ): Promise<ThreadMcpResourceResponse> {
    const resourceUri = typeof uri === "string" ? uri.trim() : "";
    const hasControlChar = [...resourceUri].some((ch) => {
      const code = ch.charCodeAt(0);
      return code < 0x20 || code === 0x7f;
    });
    if (!resourceUri || resourceUri.length > 2048 || hasControlChar) {
      throw errorWithStatus("无效的资源 URI", 400);
    }
    const live = await this.requireRuntimeMcpServer(threadId, serverName);
    if (!live.adapter.mcpReadResource) {
      throw errorWithStatus("当前会话不支持读取 MCP 资源", 409);
    }
    try {
      const contents = await live.adapter.mcpReadResource(
        live.proc.conn,
        live.providerThreadId,
        serverName,
        resourceUri,
      );
      return { ok: true, supported: true, contents: contents ?? [] };
    } catch (err) {
      if (isUnsupportedSdkMethod(err)) return { ok: false, supported: false, contents: [] };
      throw errorWithStatus(`读取 MCP 资源失败：${errText(err)}`, 409);
    }
  }

  /** Tag (or untag, with null) a thread; syncs best-effort to the Claude session. */
  async tagThread(threadId: string, tag: string | null): Promise<AgentThread> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const next = tag === null ? null : tag.trim().slice(0, 64) || null;
    const updated = this.decorateThread(updateThread(this.db, threadId, { tag: next })!);
    if (thread.provider_thread_id && thread.runtime === "claude") {
      void this.claudeOffline()
        ?.tag?.(thread.workdir, thread.provider_thread_id, next)
        .catch((err: unknown) => logSessionSyncFailure("tag", threadId, err));
    }
    publishLiveEvent({
      type: "thread.updated",
      project_id: updated.project_id,
      thread_id: updated.id,
      payload: { action: "tagged", thread: updated },
    });
    return updated;
  }

  /** Archive or unarchive a thread; syncs best-effort to the provider session. */
  async setThreadArchived(threadId: string, archived: boolean): Promise<AgentThread> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    // Sync archive/unarchive on a live provider connection BEFORE stopThread
    // tears down the transport (Codex thread/archive requires a live RPC pipe).
    // Boolean-returning archive methods report an unsupported vintage as `false`
    // instead of throwing, so the Conflux DB archive below never fails on it.
    const liveBeforeStop = this.live.get(threadId);
    let syncedOnLive = false;
    if (liveBeforeStop) {
      const archiveRpc = archived
        ? liveBeforeStop.adapter.archiveProviderSession
        : liveBeforeStop.adapter.unarchiveProviderSession;
      if (archiveRpc) {
        syncedOnLive = true;
        try {
          const ok = await archiveRpc.call(
            liveBeforeStop.adapter,
            liveBeforeStop.proc.conn,
            liveBeforeStop.providerThreadId,
          );
          if (!ok) {
            logSessionSyncFailure(
              "archive",
              threadId,
              new Error(`provider ${archived ? "archive" : "unarchive"} rpc unsupported`),
            );
          }
        } catch (err) {
          logSessionSyncFailure("archive", threadId, err);
        }
      } else if (liveBeforeStop.adapter.setSessionArchived) {
        syncedOnLive = true;
        try {
          await liveBeforeStop.adapter.setSessionArchived(
            liveBeforeStop.proc.conn,
            liveBeforeStop.providerThreadId,
            archived,
          );
        } catch (err) {
          logSessionSyncFailure("archive", threadId, err);
        }
      }
    }
    if (archived && this.live.has(threadId)) {
      await this.stopThread(threadId);
    }
    const updated = this.decorateThread(updateThread(this.db, threadId, { archived })!);
    if (!syncedOnLive && thread.provider_thread_id && thread.runtime === "claude") {
      void (async () => {
        try {
          await this.claudeOffline()?.setArchived?.(
            thread.workdir,
            thread.provider_thread_id!,
            archived,
          );
        } catch (err) {
          logSessionSyncFailure("archive", threadId, err);
        }
      })();
    }
    publishLiveEvent({
      type: "thread.updated",
      project_id: updated.project_id,
      thread_id: updated.id,
      payload: { action: archived ? "archived" : "unarchived", thread: updated },
    });
    return updated;
  }

  /**
   * Codex-native turn revert: replaces the persisted conversation with the
   * prefix before the N newest turns. Local file changes are not reverted.
   */
  async revertThreadTurns(threadId: string, numTurns: number): Promise<ThreadRevertResponse> {
    const count = Math.floor(numTurns);
    if (!Number.isFinite(count) || count < 1 || count > 100) {
      throw errorWithStatus("num_turns 必须为 1-100 之间的整数", 400);
    }
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live || live.runtime !== "codex" || !live.adapter.revertThread || !live.adapter.listTurns) {
      throw errorWithStatus("仅运行中的 Codex 会话支持原生撤回轮次", 409);
    }
    if (live.activeTurn || live.submitting) {
      throw errorWithStatus("当前轮次正在执行中，请先等待完成或中断后再撤回", 409);
    }
    let turnIds: string[] | null;
    try {
      turnIds = await live.adapter.listTurns(live.proc.conn, live.providerThreadId);
    } catch (err) {
      throw errorWithStatus(`读取轮次失败：${errText(err)}`, 409);
    }
    // Newest first; reverting N turns anchors on the oldest of the dropped ones.
    const beforeTurnId = turnIds?.[count - 1] ?? null;
    if (!beforeTurnId) {
      throw errorWithStatus("没有足够的轮次可撤回", 409);
    }
    try {
      await live.adapter.revertThread(live.proc.conn, live.providerThreadId, beforeTurnId);
    } catch (err) {
      throw errorWithStatus(`撤回失败：${errText(err)}`, 409);
    }
    const ev = appendThreadEvent(this.db, {
      threadId,
      runId: null,
      type: "status",
      payload: { phase: "turns_reverted", revertedTurns: count, beforeTurnId },
    });
    publishLiveEvent({
      type: "thread.event",
      thread_id: threadId,
      payload: { event: ev },
    });
    publishLiveEvent({
      type: "thread.updated",
      thread_id: threadId,
      payload: { action: "turns_reverted", reverted_turns: count },
    });
    return { ok: true, supported: true, reverted_turns: count };
  }

  /** Read the native Codex thread goal (`thread/goal/get`). */
  async getThreadGoal(threadId: string): Promise<ThreadGoalResponse> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live || live.runtime !== "codex" || !live.adapter.getGoal) {
      return { thread_id: threadId, supported: false, goal: null };
    }
    try {
      const goal = await live.adapter.getGoal(live.proc.conn, live.providerThreadId);
      return { thread_id: threadId, supported: true, goal };
    } catch (err) {
      if (isUnsupportedCodexRpc(err)) {
        return { thread_id: threadId, supported: false, goal: null };
      }
      throw errorWithStatus(`读取会话目标失败：${errText(err)}`, 409);
    }
  }

  /**
   * Set or update the native Codex thread goal (`thread/goal/set`). The adapter
   * stamps the mandatory `origin: "user"` provenance on the wire request.
   */
  async setThreadGoal(
    threadId: string,
    input: { objective?: string | null; status?: CodexThreadGoalStatus | null; token_budget?: number | null },
  ): Promise<ThreadGoalResponse> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const objective =
      input.objective === undefined ? undefined : input.objective === null ? null : input.objective.trim();
    if (objective !== undefined && objective !== null && !objective) {
      throw errorWithStatus("objective 不能为空字符串", 400);
    }
    if (objective !== undefined && objective !== null && objective.length > 2000) {
      throw errorWithStatus("objective 过长（最多 2000 字符）", 400);
    }
    const budget = input.token_budget;
    if (
      budget !== undefined &&
      budget !== null &&
      (typeof budget !== "number" || !Number.isInteger(budget) || budget < 0)
    ) {
      throw errorWithStatus("token_budget 必须为非负整数或 null", 400);
    }
    if (objective === undefined && input.status === undefined && budget === undefined) {
      throw errorWithStatus("至少提供 objective、status 或 token_budget 之一", 400);
    }
    const live = this.live.get(threadId);
    if (!live || live.runtime !== "codex" || !live.adapter.setGoal) {
      return { thread_id: threadId, supported: false, goal: null };
    }
    let goal: ThreadGoalInfo;
    try {
      goal = await live.adapter.setGoal(live.proc.conn, live.providerThreadId, {
        ...(objective !== undefined ? { objective } : {}),
        ...(input.status ? { status: input.status } : {}),
        ...(budget !== undefined ? { tokenBudget: budget } : {}),
      });
    } catch (err) {
      if (isUnsupportedCodexRpc(err)) {
        return { thread_id: threadId, supported: false, goal: null };
      }
      throw errorWithStatus(`保存会话目标失败：${errText(err)}`, 409);
    }
    return { thread_id: threadId, supported: true, goal };
  }

  /** Clear the native Codex thread goal (`thread/goal/clear`). */
  async clearThreadGoal(threadId: string): Promise<ThreadGoalClearResponse> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live || live.runtime !== "codex" || !live.adapter.clearGoal) {
      return { thread_id: threadId, supported: false, cleared: false };
    }
    try {
      const cleared = await live.adapter.clearGoal(live.proc.conn, live.providerThreadId);
      return { thread_id: threadId, supported: true, cleared };
    } catch (err) {
      if (isUnsupportedCodexRpc(err)) {
        return { thread_id: threadId, supported: false, cleared: false };
      }
      throw errorWithStatus(`清除会话目标失败：${errText(err)}`, 409);
    }
  }

  /**
   * Inject live context text into the running Codex thread
   * (`thread/inject_items`): the text rides the next model request without
   * starting a turn. A persisted `inject` status event keeps the audit trail.
   */
  async injectThreadContext(threadId: string, text: string): Promise<ThreadInjectResponse> {
    const clean = typeof text === "string" ? text.trim() : "";
    if (!clean) throw errorWithStatus("text is required", 400);
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live || live.runtime !== "codex" || !live.adapter.injectItems) {
      return { thread_id: threadId, supported: false, ok: false };
    }
    try {
      await live.adapter.injectItems(
        live.proc.conn,
        live.providerThreadId,
        codexInjectTextItems(clean),
      );
    } catch (err) {
      if (isUnsupportedCodexRpc(err)) {
        return { thread_id: threadId, supported: false, ok: false };
      }
      throw errorWithStatus(`注入上下文失败：${errText(err)}`, 409);
    }
    const ev = appendThreadEvent(this.db, {
      threadId,
      runId: live.activeTurn?.runId ?? null,
      type: "status",
      payload: {
        phase: "inject",
        text: `已注入上下文（${clean.length} 字符）：${clipTail(clean, 200).text}`,
      },
    });
    publishLiveEvent({
      type: "thread.event",
      thread_id: threadId,
      payload: { event: ev },
    });
    return { thread_id: threadId, supported: true, ok: true };
  }

  // ---- Codex model providers (modelProvider/list | default/set | config/write) ----

  /** List Codex model providers and the active provider's capabilities. */
  async getCodexModelProviders(threadId: string): Promise<CodexModelProvidersResponse> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live || live.runtime !== "codex" || !live.adapter.listModelProviders) {
      return {
        thread_id: threadId,
        supported: false,
        default_provider_id: null,
        can_change_default: false,
        providers: [],
        capabilities: null,
      };
    }
    try {
      const res = await live.adapter.listModelProviders(live.proc.conn);
      return {
        thread_id: threadId,
        supported: true,
        default_provider_id: res.defaultProviderId || null,
        can_change_default: res.canChangeDefault,
        providers: res.providers,
        capabilities: res.capabilities,
      };
    } catch (err) {
      if (isUnsupportedCodexRpc(err)) {
        return {
          thread_id: threadId,
          supported: false,
          default_provider_id: null,
          can_change_default: false,
          providers: [],
          capabilities: null,
        };
      }
      throw errorWithStatus(`读取模型提供商失败：${errText(err)}`, 409);
    }
  }

  /** Switch the session's default model provider (`modelProvider/default/set`). */
  async setCodexDefaultModelProvider(
    threadId: string,
    providerId: string,
  ): Promise<CodexModelProviderDefaultResponse> {
    const clean = typeof providerId === "string" ? providerId.trim() : "";
    if (!clean || clean.length > 128) throw errorWithStatus("provider_id 不能为空", 400);
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live || live.runtime !== "codex" || !live.adapter.setDefaultModelProvider) {
      return { thread_id: threadId, supported: false, ok: false, default_provider_id: null };
    }
    try {
      await live.adapter.setDefaultModelProvider(live.proc.conn, clean);
    } catch (err) {
      if (isUnsupportedCodexRpc(err)) {
        return { thread_id: threadId, supported: false, ok: false, default_provider_id: null };
      }
      throw errorWithStatus(`切换默认模型提供商失败：${errText(err)}`, 409);
    }
    const ev = appendThreadEvent(this.db, {
      threadId,
      runId: live.activeTurn?.runId ?? null,
      type: "status",
      payload: { phase: "model_provider_default", providerId: clean },
    });
    publishLiveEvent({
      type: "thread.event",
      thread_id: threadId,
      payload: { event: ev },
    });
    return { thread_id: threadId, supported: true, ok: true, default_provider_id: clean };
  }

  /** Create or update one model provider config (`modelProvider/config/write`). */
  async writeCodexModelProviderConfig(
    threadId: string,
    settings: unknown,
  ): Promise<CodexModelProviderWriteResponse> {
    const patch = validateCodexProviderPatch(settings);
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live || live.runtime !== "codex" || !live.adapter.writeModelProviderConfig) {
      return { thread_id: threadId, supported: false, provider: null };
    }
    let provider;
    try {
      provider = await live.adapter.writeModelProviderConfig(live.proc.conn, patch);
    } catch (err) {
      if (isUnsupportedCodexRpc(err)) {
        return { thread_id: threadId, supported: false, provider: null };
      }
      throw errorWithStatus(`写入模型提供商配置失败：${errText(err)}`, 409);
    }
    const ev = appendThreadEvent(this.db, {
      threadId,
      runId: live.activeTurn?.runId ?? null,
      type: "status",
      payload: { phase: "model_provider_written", providerId: provider.id },
    });
    publishLiveEvent({
      type: "thread.event",
      thread_id: threadId,
      payload: { event: ev },
    });
    return { thread_id: threadId, supported: true, provider };
  }

  /** Run a shell command through the provider thread's own shell (Codex). */
  async threadShellCommand(
    threadId: string,
    command: string,
    timeoutMs?: number | null,
  ): Promise<ThreadShellResponse> {
    const cmd = typeof command === "string" ? command.trim() : "";
    if (!cmd || cmd.length > 8000) throw errorWithStatus("command is required", 400);
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    const live = this.live.get(threadId);
    if (!live || !live.adapter.shellCommand) {
      throw errorWithStatus("仅运行中的 Codex 会话支持原生 Shell 命令", 409);
    }
    try {
      await live.adapter.shellCommand(
        live.proc.conn,
        live.providerThreadId,
        cmd,
        timeoutMs ?? null,
      );
    } catch (err) {
      throw errorWithStatus(`Shell 命令失败：${errText(err)}`, 409);
    }
    const ev = appendThreadEvent(this.db, {
      threadId,
      runId: live.activeTurn?.runId ?? null,
      type: "status",
      payload: { phase: "shell_command", command: cmd.slice(0, 500) },
    });
    publishLiveEvent({
      type: "thread.event",
      thread_id: threadId,
      payload: { event: ev },
    });
    return { ok: true, supported: true };
  }

  /**
   * Fork a thread into a new one sharing the same workdir/worktree. With
   * `native_fork`, the provider's own session fork carries the conversation
   * (Claude `forkSession`, Codex `thread/fork` through the live connection);
   * otherwise the new thread starts a fresh session.
   */
  async forkThread(
    threadId: string,
    opts: { native_fork?: boolean; up_to_message_id?: string | null; name?: string | null } = {},
  ): Promise<ThreadForkResponse> {
    const source = getThread(this.db, threadId);
    if (!source) throw errorWithStatus("source thread not found", 404);
    if (source.kind !== "managed") {
      throw errorWithStatus("外部终端会话不支持分叉", 400);
    }
    const upTo = typeof opts.up_to_message_id === "string" ? opts.up_to_message_id.trim() : "";
    if (upTo && !RUNTIME_ID_RE.test(upTo)) throw errorWithStatus("无效的消息 ID", 400);

    // The fork needs its own writable directory: copy the source's isolation
    // mode. A worktree-backed source yields a fresh worktree for the fork; a
    // direct-mode fork shares the project root and therefore honours the
    // single-writer lock — the source must be stopped (or isolated) first,
    // exactly like any other second writer of that directory. Checked BEFORE
    // forking the provider session, so a refused fork cannot orphan one.
    const nextName =
      opts.name?.trim().slice(0, 120) || `${source.name} (fork)`.slice(0, 120);
    const liveSource = this.live.get(threadId) ?? null;
    // A live direct-mode Codex or ACP/Antigravity source holds the single-writer
    // lock on the shared workdir, yet its provider session can only be forked
    // through that same live connection — "stop the source first" would make a
    // native fork impossible. Fork while live, then park the fork stopped (no
    // spawn): it only becomes a writer — and re-checks the lock — when resumed.
    const parkedDirectLiveFork =
      !source.worktree_path &&
      source.runtime !== "claude" &&
      opts.native_fork !== false &&
      Boolean(source.provider_thread_id) &&
      liveSource !== null &&
      typeof liveSource.adapter.forkProviderSession === "function";
    let workdir = source.workdir;
    let worktreePath: string | null = null;
    let worktreeBranch: string | null = null;
    let baseBranch = source.base_branch;
    if (source.worktree_path) {
      const project = source.project_id ? getProject(this.db, source.project_id) : null;
      const root = project?.root_path ?? source.workdir;
      const wt = await createWorktree(root, nextName, null);
      workdir = wt.worktreePath;
      worktreePath = wt.worktreePath;
      worktreeBranch = wt.branch;
      baseBranch = wt.baseBranch;
    } else if (!parkedDirectLiveFork) {
      assertDirectoryWritable(this.db, workdir, { liveThreadIds: this.getLiveThreadIds() });
    }

    // Only with a directory to write to does the provider session get forked:
    // Claude's own session store on disk, or Codex through the live connection.
    let forkedProviderId: string | null = null;
    if (opts.native_fork !== false && source.provider_thread_id) {
      if (source.runtime === "claude") {
        try {
          const forked = await this.claudeOffline()?.fork?.(source.workdir, source.provider_thread_id, {
            ...(upTo ? { upToMessageId: upTo } : {}),
            ...(opts.name?.trim() ? { title: opts.name.trim().slice(0, 120) } : {}),
          });
          forkedProviderId = forked?.sessionId ?? null;
        } catch (err) {
          logSessionSyncFailure("fork", source.id, err);
        }
      } else if (liveSource?.adapter.forkProviderSession) {
        // Codex `thread/fork` and ACP `session/fork` both need the live
        // connection; the ACP fork also carries cwd + the Conflux MCP servers
        // so the forked session keeps the same tools instead of falling back
        // to process.cwd() with an empty server list.
        try {
          forkedProviderId = await liveSource.adapter.forkProviderSession(
            liveSource.proc.conn,
            liveSource.providerThreadId,
            upTo || null,
            {
              cwd: workdir,
              ctx: {
                db: this.db,
                threadId: source.id,
                httpBaseUrl: process.env.CONFLUX_HTTP_URL?.trim() || null,
              },
            },
          );
        } catch (err) {
          logSessionSyncFailure("fork", source.id, err);
        }
      }
    }

    const forked = insertThread(this.db, {
      project_id: source.project_id,
      name: nextName,
      kind: "managed",
      runtime: source.runtime,
      // A parked direct-mode fork stays stopped: spawning it would take the
      // very writer lock the still-live source holds.
      state: parkedDirectLiveFork ? "stopped" : "idle",
      approval_mode: source.approval_mode,
      workdir,
      worktree_path: worktreePath,
      worktree_branch: worktreeBranch,
      base_branch: baseBranch,
      model: source.model,
      instructions: source.instructions,
      extra_env: source.extra_env,
      agent: source.agent ?? null,
      max_budget_usd: source.max_budget_usd ?? null,
      max_turns: source.max_turns ?? null,
      fallback_model: source.fallback_model ?? null,
      thinking_display: source.thinking_display ?? null,
      additional_dirs: source.additional_dirs ?? null,
      sandbox_enabled: source.sandbox_enabled === true,
      output_schema: source.output_schema ?? null,
      sdk_config: source.sdk_config ?? null,
      ...(forkedProviderId ? { provider_thread_id: forkedProviderId } : {}),
      parent_thread_id: source.id,
    });

    if (parkedDirectLiveFork) {
      // Deliberately not spawned: the fork resumes (and takes the directory
      // lock) only when the user resumes it after stopping the source.
      logger.info(
        {
          threadId: forked.id,
          sourceThreadId: source.id,
          runtime: source.runtime,
          providerThreadId: forkedProviderId,
        },
        "direct-mode live fork parked stopped (source still live)",
      );
    } else {
      try {
        // A native fork resumes the forked provider session; a fresh thread starts one.
        await this.spawnAndAttach(forked, Boolean(forkedProviderId));
      } catch (err) {
        updateThread(this.db, forked.id, { state: "error" });
        if (worktreePath) {
          const project = source.project_id ? getProject(this.db, source.project_id) : null;
          if (project?.root_path) {
            await cleanupWorktree(project.root_path, worktreePath, worktreeBranch, true);
          }
        }
        throw err;
      }
    }

    const updated = this.decorateThread(getThread(this.db, forked.id)!);
    publishLiveEvent({
      type: "thread.updated",
      project_id: updated.project_id,
      thread_id: updated.id,
      payload: {
        action: "forked",
        source_thread_id: source.id,
        native: Boolean(forkedProviderId),
        thread: updated,
      },
    });
    return { thread: updated, native: Boolean(forkedProviderId) };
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

  // ---- MCP elicitation (server-initiated structured user input) ----

  /** Register one elicitation: in-memory state + SSE broadcast + timeout guard. */
  private registerElicitation(
    live: LiveThreadProcess,
    rpcId: number | string,
    elicitation: ThreadElicitation,
  ): void {
    if (!this.db.open || this.live.get(live.threadId) !== live) return;
    const requestId = String(rpcId);
    const entry = {
      rpcId,
      elicitation: { ...elicitation, request_id: requestId },
      timer: null as NodeJS.Timeout | null,
    };
    const timer = setTimeout(() => {
      // The MCP server usually times the request out first; this catches a
      // runtime that never follows up, so state cannot leak across turns.
      this.settleElicitation(live, requestId, "cancel", undefined, "timeout");
    }, ELICITATION_TIMEOUT_MS);
    timer.unref?.();
    entry.timer = timer;
    live.pendingElicitations.set(requestId, entry);
    logger.info(
      { threadId: live.threadId, requestId, server: elicitation.server_name },
      "mcp elicitation requested",
    );
    publishLiveEvent({
      type: "thread.elicitation.requested",
      project_id: live.projectId,
      thread_id: live.threadId,
      payload: { elicitation: entry.elicitation },
    });
  }

  /** Answer one pending elicitation from the host (user action or timeout/stop). */
  async respondElicitation(
    threadId: string,
    requestId: string,
    action: ElicitationAction,
    content?: Record<string, unknown>,
  ): Promise<{ ok: true } | { ok: false; status: number; reason: string }> {
    if (action !== "accept" && action !== "decline" && action !== "cancel") {
      return { ok: false, status: 400, reason: "action must be accept | decline | cancel" };
    }
    const live = this.live.get(threadId);
    if (!live) return { ok: false, status: 409, reason: "thread is not live" };
    const entry = live.pendingElicitations.get(requestId);
    if (!entry) return { ok: false, status: 404, reason: "elicitation not found" };
    const schemaProps =
      entry.elicitation.requested_schema &&
      typeof entry.elicitation.requested_schema === "object" &&
      typeof (entry.elicitation.requested_schema as Record<string, unknown>).properties === "object" &&
      (entry.elicitation.requested_schema as Record<string, unknown>).properties !== null
        ? Object.keys((entry.elicitation.requested_schema as Record<string, unknown>).properties as Record<string, unknown>)
        : [];
    if (action === "accept" && entry.elicitation.mode === "form" && schemaProps.length > 0 && !content) {
      return { ok: false, status: 400, reason: "accept 需要提供 content 表单内容" };
    }
    const safeContent =
      action === "accept" && content ? sanitizeElicitationContent(content) : undefined;
    return this.settleElicitation(live, requestId, action, safeContent);
  }

  private settleElicitation(
    live: LiveThreadProcess,
    requestId: string,
    action: ElicitationAction,
    content: Record<string, unknown> | undefined,
    reason?: string,
    teardown = false,
  ): { ok: true } | { ok: false; status: number; reason: string } {
    const entry = live.pendingElicitations.get(requestId);
    if (!entry) return { ok: false, status: 404, reason: "elicitation not found" };
    if (!teardown && this.live.get(live.threadId) !== live) {
      return { ok: false, status: 409, reason: "thread connection changed" };
    }
    if (entry.timer) clearTimeout(entry.timer);
    live.pendingElicitations.delete(requestId);
    const safeContent =
      action === "accept" && content ? sanitizeElicitationContent(content) : undefined;
    const wire = live.adapter.formatElicitationResponse
      ? live.adapter.formatElicitationResponse(action, safeContent)
      : { action, ...(safeContent ? { content: safeContent } : {}) };
    let respondFailed = false;
    try {
      live.adapter.respond(live.proc.conn, entry.rpcId, wire);
    } catch {
      respondFailed = true;
    }
    // Never broadcast cleartext elicitation form values (may hold API keys/PII)
    // over the global SSE bus; always notify so the UI dismisses the card.
    publishLiveEvent({
      type: "thread.elicitation.resolved",
      project_id: live.projectId,
      thread_id: live.threadId,
      payload: {
        request_id: requestId,
        action,
        ...(reason ? { reason } : {}),
      },
    });
    if (respondFailed && !teardown) {
      return { ok: false, status: 409, reason: "thread connection closed" };
    }
    return { ok: true };
  }

  /** Cancel every pending elicitation (thread stop / process death / shutdown). */
  private clearPendingElicitations(live: LiveThreadProcess, reason: string): void {
    for (const requestId of [...live.pendingElicitations.keys()]) {
      this.settleElicitation(live, requestId, "cancel", undefined, reason, true);
    }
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
    // Codex `thread/revert` only truncates persisted conversation history — it
    // does NOT restore local working-tree files. Always restore files from the
    // Git checkpoint snapshot, and also revert Codex's dialogue best-effort.
    await rollbackToCheckpoint(thread.workdir, cp.ref_name);
    let revertedDialogue = false;
    if (live?.runtime === "codex" && live.adapter.revertThread && cp.run_id !== null) {
      const run = listThreadRuns(this.db, threadId, 200).find((r) => r.id === cp.run_id);
      if (run?.turn_id) {
        try {
          await live.adapter.revertThread(live.proc.conn, live.providerThreadId, run.turn_id);
          revertedDialogue = true;
        } catch (err) {
          logger.warn(
            { err: errText(err), threadId, checkpointId },
            "codex thread/revert failed during rollbackCheckpoint (files already restored via git)",
          );
        }
      }
    }
    const mode = revertedDialogue ? "native" : "git";
    this.recordRestore(thread, cp.id, cp.run_id, { mode });
    return { ok: true, checkpoint_id: cp.id, mode };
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
    // Best-effort live provider-side deletion MUST run before stopThread tears
    // down the live transport (Codex thread/delete requires the active RPC pipe).
    const liveBeforeDelete = this.live.get(threadId);
    let deletedOnLive = false;
    if (liveBeforeDelete && liveBeforeDelete.adapter.deleteSession) {
      deletedOnLive = true;
      try {
        await liveBeforeDelete.adapter.deleteSession(
          liveBeforeDelete.proc.conn,
          liveBeforeDelete.providerThreadId,
        );
      } catch (err) {
        logSessionSyncFailure("delete", threadId, err);
      }
    }
    if (this.live.has(threadId)) {
      await this.stopThread(threadId);
    }
    if (!deletedOnLive && thread.provider_thread_id) {
      await this.deleteProviderSessionQuietly(thread);
    }
    await deleteThreadCheckpoints(thread.workdir, threadId);
    deleteThreadAttachments(this.resolveDataDir(), threadId);
    if (opts.removeWorktree && thread.worktree_path) {
      const project = thread.project_id ? getProject(this.db, thread.project_id) : null;
      if (project?.root_path) {
        await cleanupWorktree(project.root_path, thread.worktree_path, thread.worktree_branch, true);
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

  /** Provider-side session deletion; every failure is logged, never surfaced. */
  private async deleteProviderSessionQuietly(thread: AgentThread): Promise<void> {
    const live = this.live.get(thread.id);
    if (live && live.adapter.deleteSession) {
      try {
        await live.adapter.deleteSession(live.proc.conn, live.providerThreadId);
        return;
      } catch (err) {
        logSessionSyncFailure("delete", thread.id, err);
        return;
      }
    }
    if (thread.runtime === "claude") {
      try {
        await this.claudeOffline()?.remove?.(thread.workdir, thread.provider_thread_id!);
      } catch (err) {
        logSessionSyncFailure("delete", thread.id, err);
      }
    }
  }

  /**
   * Clean up worktree after ensuring thread is stopped. Refuses with
   * `WorktreeDirtyError` (409 WORKTREE_DIRTY) while the worktree holds
   * uncommitted changes and `force` was not explicitly requested; checkpoints
   * are only deleted after the worktree removal succeeded, so a refusal or a
   * failed cleanup always leaves both files and recovery refs intact.
   */
  async cleanupThreadWorktree(threadId: string, opts: { force?: boolean } = {}): Promise<AgentThread> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw Object.assign(new Error("thread not found"), { statusCode: 404 });
    if (!thread.worktree_path) {
      throw Object.assign(new Error("该 Agent 未绑定独立 Worktree"), { statusCode: 400 });
    }
    if (this.live.has(threadId)) {
      await this.stopThread(threadId);
    }
    if (opts.force !== true) {
      const dirtyCount = await countWorktreeDirtyFiles(thread.worktree_path);
      if (dirtyCount > 0) throw new WorktreeDirtyError(dirtyCount);
    }
    const project = thread.project_id ? getProject(this.db, thread.project_id) : null;
    if (!project) {
      throw Object.assign(new Error("找不到所属项目，无法清理 Worktree"), { statusCode: 400 });
    }
    await cleanupWorktree(project.root_path, thread.worktree_path, thread.worktree_branch, true);
    // Checkpoint refs live in the repo-wide shared ref store and `thread.workdir`
    // (the worktree itself) no longer exists here, so prune them from the
    // project root only after the removal succeeded.
    await deleteThreadCheckpoints(project.root_path, threadId);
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

  // Patch runtime/model/workspace_mode on a prompt-less managed thread and reset any idle process.
  async updateThreadSetup(threadId: string, input: ThreadSetupUpdateRequest): Promise<AgentThread> {
    const thread = this.requireSetupEditableThread(threadId);
    if (input.runtime !== undefined && !isValidRuntime(input.runtime)) {
      throw errorWithStatus(`unsupported runtime: ${input.runtime}`, 400);
    }
    const mode = input.workspace_mode;
    if (mode !== undefined && mode !== "direct" && mode !== "worktree") {
      throw errorWithStatus("workspace_mode 必须为 direct 或 worktree", 400);
    }
    if (input.runtime === undefined && mode === undefined && input.model === undefined) {
      throw errorWithStatus("至少提供 runtime 或 workspace_mode 之一", 400);
    }

    const project = thread.project_id ? getProject(this.db, thread.project_id) : null;
    const patch: Parameters<typeof updateThread>[2] = {};
    const runtimeChanged = input.runtime !== undefined && input.runtime !== thread.runtime;
    let stoppedForRespawn = false;

    if (mode === "worktree" && !thread.worktree_path) {
      const wt = await createWorktree(project?.root_path ?? thread.workdir, thread.name, input.branch_name ?? null);
      await this.stopLiveForRespawn(threadId);
      stoppedForRespawn = true;
      Object.assign(patch, {
        workdir: wt.worktreePath,
        worktree_path: wt.worktreePath,
        worktree_branch: wt.branch,
        base_branch: wt.baseBranch,
        provider_thread_id: null,
      });
    } else if (mode === "direct" && thread.worktree_path) {
      const dirtyCount = await countWorktreeDirtyFiles(thread.worktree_path);
      if (dirtyCount > 0) throw new WorktreeDirtyError(dirtyCount);
      const rootPath = project?.root_path ?? resolve(thread.worktree_path, "..", "..");
      await this.stopLiveForRespawn(threadId);
      stoppedForRespawn = true;
      await cleanupWorktree(rootPath, thread.worktree_path, thread.worktree_branch, true);
      Object.assign(patch, {
        workdir: rootPath,
        worktree_path: null,
        worktree_branch: null,
        provider_thread_id: null,
      });
    }
    if (runtimeChanged || input.model !== undefined) {
      if (!stoppedForRespawn) await this.stopLiveForRespawn(threadId);
      if (runtimeChanged) patch.runtime = input.runtime;
      patch.model = runtimeChanged && input.model === undefined ? null : (input.model?.trim() || null);
      patch.provider_thread_id = null;
    }

    const updated = this.decorateThread(updateThread(this.db, threadId, patch)!);
    appendThreadEvent(this.db, {
      threadId,
      type: "status",
      payload: {
        phase: "setup_updated",
        ...(input.runtime ? { runtime: input.runtime } : {}),
        ...(mode ? { workspace_mode: mode } : {}),
      },
    });
    publishLiveEvent({
      type: "thread.updated",
      project_id: updated.project_id,
      thread_id: updated.id,
      payload: { action: "setup_updated", thread: updated },
    });
    return updated;
  }

  // Promote a managed direct-mode thread in place into an isolated git worktree.
  async promoteThreadWorktree(
    threadId: string,
    input: ThreadPromoteWorktreeRequest,
  ): Promise<AgentThread> {
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    if (thread.kind !== "managed") {
      throw errorWithStatus("外部会话不能移入 Worktree，请新建托管会话或使用接管", 409);
    }
    if (thread.worktree_path) {
      throw errorWithStatus("该会话已在独立 Worktree 中，无需重复移入", 409);
    }
    const live = this.live.get(threadId);
    if (thread.state === "running" || thread.state === "waiting_approval" || live?.activeTurn || live?.submitting) {
      throw errorWithStatus("会话正在执行中，请等待本轮结束或先中断再移入 Worktree", 409);
    }
    if (!(await isGitRepo(thread.workdir))) {
      throw errorWithStatus("当前项目目录不是 Git 仓库，无法移入 Worktree", 400);
    }
    let dirtyCount: number;
    try {
      dirtyCount = await countWorktreeDirtyFiles(thread.workdir);
    } catch (err) {
      if (err instanceof WorktreeDirtyError) {
        throw errorWithStatus("无法确认工作区是否有未提交改动，请先提交后再移入 Worktree", 409);
      }
      throw err;
    }
    if (dirtyCount > 0 && input.carry_changes !== true) {
      throw errorWithStatus(
        `工作区有 ${dirtyCount} 个文件未提交。请先提交，或勾选「携带未提交改动」后重试`,
        409,
      );
    }
    const project = thread.project_id ? getProject(this.db, thread.project_id) : null;
    const rootPath = project?.root_path ?? thread.workdir;
    const wt = await createWorktree(rootPath, thread.name, input.branch_name ?? null);
    let carried = 0;
    if (dirtyCount > 0 && input.carry_changes === true) {
      try {
        carried = await carryUncommittedChanges(thread.workdir, wt.worktreePath);
      } catch (err) {
        await cleanupWorktree(rootPath, wt.worktreePath, wt.branch, true);
        throw err;
      }
    }
    await this.stopLiveForRespawn(threadId);
    const updated = this.decorateThread(
      updateThread(this.db, threadId, {
        workdir: wt.worktreePath,
        worktree_path: wt.worktreePath,
        worktree_branch: wt.branch,
        base_branch: wt.baseBranch,
      })!,
    );
    appendThreadEvent(this.db, {
      threadId,
      type: "status",
      payload: { phase: "worktree_promoted", branch: wt.branch, carried_changes: carried },
    });
    publishLiveEvent({
      type: "thread.updated",
      project_id: updated.project_id,
      thread_id: updated.id,
      payload: { action: "worktree_promoted", thread: updated },
    });
    return updated;
  }

  // Guard setup mutations: managed, prompt-less, and idle.
  private requireSetupEditableThread(threadId: string): AgentThread {
    const thread = getThread(this.db, threadId);
    if (!thread) throw errorWithStatus("thread not found", 404);
    if (thread.kind !== "managed") {
      throw errorWithStatus("外部会话不支持修改启动配置，请新建托管会话后再试", 409);
    }
    if (listThreadRuns(this.db, threadId, 1).length > 0) {
      throw errorWithStatus(
        "会话已发送过消息，不能再修改运行时或工作区模式；如需隔离请使用「移入 Worktree」",
        409,
      );
    }
    const live = this.live.get(threadId);
    if (
      thread.state === "running" ||
      thread.state === "waiting_approval" ||
      live?.activeTurn ||
      live?.submitting
    ) {
      throw errorWithStatus("会话正在执行中，请等待本轮结束或先中断再修改启动配置", 409);
    }
    return thread;
  }

  // Stop an idle live process so the next prompt re-spawns under updated settings.
  private async stopLiveForRespawn(threadId: string): Promise<void> {
    if (this.live.has(threadId)) await this.stopThread(threadId);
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
        if (inFlightId !== null) {
          this.settleRunAbnormally(live, inFlightId, "interrupted", "server shutdown");
        }
        expireThreadApprovals(this.db, live.threadId);
        updateThread(this.db, live.threadId, { state: "stopped", active_turn_id: null, pid: null });
      }
      this.clearPendingElicitations(live, "server shutdown");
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
      pendingElicitations: new Map(),
      lastStructuredOutput: null,
      projectId: thread.project_id,
      liveSeq: 0,
      stream: emptyStream(),
      toolOutputs: new Map(),
      contextUsage: null,
      tasks: new Map(),
      guardianDeniedEvents: new Map(),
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
      // Adapters may want the CLI's own version in their initialize handshake
      // (Antigravity reports it as clientInfo.runtimeVersion). Only the ACP
      // family reads it, so only they pay the (cached, async) CLI probe —
      // and never under tests, where subprocess probes would slow every spawn.
      let runtimeVersion: string | null = null;
      if (
        (thread.runtime === "antigravity" || thread.runtime === "acp") &&
        !isTestRun()
      ) {
        try {
          runtimeVersion =
            (await probeLocalClisAsync(this.db)).find((p) => p.runtime === thread.runtime)
              ?.version ?? null;
        } catch {
          runtimeVersion = null;
        }
      }
      await adapter.initialize(proc.conn, runtimeVersion ? { runtimeVersion } : undefined);
      const sessionCtx = {
        db: this.db,
        threadId: thread.id,
        httpBaseUrl: process.env.CONFLUX_HTTP_URL?.trim() || null,
      };
      if (isResume && thread.provider_thread_id) {
        const resumed = await adapter.resumeThread(proc.conn, spec, thread.provider_thread_id, sessionCtx);
        live.providerThreadId = resumed.threadId;
      } else {
        live.providerThreadId = await adapter.startThread(proc.conn, spec, thread.workdir, sessionCtx);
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

    // Hold the submitting slot from claim time onward: the invisible Git
    // checkpoint below awaits real subprocesses now, and a second pump, a
    // stopThread, a child death, or a shutdown must never interleave with the
    // claimed run. Frames arriving while awaiting defer until the turn starts
    // (the submitting flag routes them into live.deferred), so nothing is lost.
    live.submitting = true;
    live.submittingRunId = claimed.id;
    live.agentTexts = [];
    live.lastStructuredOutput = null;
    live.deferred = [];
    // Each turn starts with clean live-state accumulators.
    this.clearPendingStreamFlush(live);
    live.stream = emptyStream();
    live.toolOutputs.clear();

    // 1. Pre-turn invisible Git checkpoint (zero pollution to staging/log/stash).
    const cpSnap = await createInvisibleCheckpoint(thread.workdir, threadId, claimed.id);
    // A stop / child death / shutdown that fired while the checkpoint was in
    // flight already settled this claimed run (via submittingRunId) and
    // detached the live entry; the turn must not start on a dead connection.
    // The defensive settle is a no-op for already-settled runs (fromStates
    // guard) and only covers detach paths that do not settle on their own.
    if (this.live.get(threadId) !== live) {
      if (this.db.open) {
        try {
          this.settleRunAbnormally(live, claimed.id, "interrupted", "thread detached before turn start");
        } catch (err) {
          logger.warn(
            { err, threadId, runId: claimed.id },
            "post-checkpoint defensive settle failed; run may need manual settlement",
          );
        }
      }
      return;
    }

    // Everything from here through the turn submission is guarded: a throw in
    // the checkpoint-row recording or pinned-memory writes must release the
    // submitting slot and settle the claimed run, never wedge the thread.
    let checkpointId: number | null = claimed.checkpoint_id ?? null;
    try {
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

      const turnAttachments = this.claimedAttachments(thread, claimed.id);
      const turnSkills = this.claimedSkills(thread, claimed.id);
      const embeddedContext =
        live.runtime === "antigravity" || live.runtime === "acp"
          ? resolveSafeEmbeddedContext(thread.workdir, effectivePrompt)
          : [];
      const turnId = await live.adapter.startTurn(live.proc.conn, live.providerThreadId, {
        text: effectivePrompt,
        clientMessageId: claimed.id,
        ...(turnAttachments.length > 0 ? { attachments: turnAttachments } : {}),
        ...(embeddedContext.length > 0 ? { embeddedContext } : {}),
        ...(turnSkills.length > 0 ? { skills: turnSkills } : {}),
        model: thread.model,
        approvalMode: thread.approval_mode,
        ...(thread.output_schema ? { outputSchema: thread.output_schema } : {}),
        ...(thread.sandbox_enabled ? { sandboxEnabled: true } : {}),
        ...(thread.additional_dirs && thread.additional_dirs.length > 0
          ? { additionalDirectories: thread.additional_dirs }
          : {}),
        ...(thread.sdk_config?.permission_profile
          ? { permissionProfile: thread.sdk_config.permission_profile }
          : {}),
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
      this.settleRunAbnormally(live, claimed.id, "failed", message);
      // A stop/child-death that raced this submission already tore the live
      // process down and settled the thread row: only a still-owned thread
      // goes back to idle here.
      if (this.live.get(threadId) === live) {
        updateThread(this.db, threadId, { state: "idle", active_turn_id: null });
      }
      appendThreadEvent(this.db, {
        threadId,
        runId: claimed.id,
        type: "error",
        payload: { phase: "submit_failed", error: message.slice(0, 500) },
      });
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

    if (cls.kind === "elicitation") {
      this.registerElicitation(live, rpcId, cls.elicitation);
      return;
    }

    if (cls.kind === "tool_call") {
      // The registry round-trip (approval waits included) is async and slow;
      // the frame pump must never block or leak an unhandled rejection on it.
      this.handleDynamicToolCall(live, rpcId, cls.toolCall).catch((err) => {
        logger.error({ err, threadId: live.threadId }, "dynamic tool call dispatch failed");
      });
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

  /**
   * Resolve one inbound Codex `item/tool/call` ServerRequest against the
   * Conflux ToolRegistry: policy-gated dispatch (`enabled && expose_to_mcp`),
   * invocation through the gateway with `callerKind: "mcp"`, a strictly-shaped
   * `DynamicToolCallResponse` reply, and a persisted `dynamic_tool_call` status
   * event for timeline auditability. Every failure path answers the RPC with
   * `{ errorMessage, success: false }` — the runtime must never hang on us.
   */
  private async handleDynamicToolCall(
    live: LiveThreadProcess,
    rpcId: number | string,
    toolCall: {
      callId: string;
      tool: string;
      namespace: string | null;
      arguments: Record<string, unknown>;
      turnId: string | null;
      supportedResultFormat: "structuredContent" | null;
    },
  ): Promise<void> {
    let descriptor: ToolDescriptor | null = null;
    let wireReply:
      | { errorMessage: string; success: false }
      | {
          structuredContent?: unknown;
          contentItems?: Array<{ type: "inputText"; text: string }>;
          success: true;
        };
    try {
      const registry = getToolRegistry();
      if (!registry) {
        wireReply = { errorMessage: "Conflux tool registry is unavailable", success: false };
      } else {
        // Accept the bare name, the MCP-mirrored name, and (when the runtime
        // namespaces the call) the namespaced dotted form of either.
        const namespaced = toolCall.namespace ? `${toolCall.namespace}.${toolCall.tool}` : null;
        descriptor =
          registry
            .listTools()
            .find(
              (t) =>
                t.name === toolCall.tool ||
                t.mcp_name === toolCall.tool ||
                (namespaced !== null &&
                  (t.name === namespaced || t.mcp_name === toMcpToolName(namespaced))),
            ) ?? null;
        if (!descriptor || !descriptor.enabled || !descriptor.expose_to_mcp) {
          const display = toolCall.namespace ? `${toolCall.namespace}.${toolCall.tool}` : toolCall.tool;
          wireReply = {
            errorMessage: descriptor
              ? `Conflux tool not available (disabled or not exposed to MCP): ${descriptor.name}`
              : `Conflux tool not found or not exposed: ${display}`,
            success: false,
          };
        } else {
          const res = await registry.invoke(descriptor.name, toolCall.arguments, {
            callerKind: "mcp",
            threadId: live.threadId,
          });
          if (res.status === "succeeded") {
            wireReply =
              toolCall.supportedResultFormat === "structuredContent"
                ? { structuredContent: res.output ?? null, success: true }
                : {
                    contentItems: [
                      {
                        type: "inputText",
                        text:
                          typeof res.output === "string"
                            ? res.output
                            : JSON.stringify(res.output ?? null),
                      },
                    ],
                    success: true,
                  };
          } else {
            wireReply = {
              errorMessage: res.error_message || `Tool ${descriptor.name} ${res.status}`,
              success: false,
            };
          }
        }
      }
    } catch (err) {
      wireReply = {
        errorMessage: err instanceof Error ? err.message : String(err),
        success: false,
      };
    }

    // Durable audit trail; a logging failure must never block the protocol reply.
    try {
      const ev = appendThreadEvent(this.db, {
        threadId: live.threadId,
        runId: live.activeTurn?.runId ?? null,
        type: "status",
        payload: {
          phase: "dynamic_tool_call",
          tool: descriptor?.name ?? toolCall.tool,
          callId: toolCall.callId,
          success: wireReply.success,
          text: wireReply.success
            ? `动态工具调用成功：${descriptor?.name ?? toolCall.tool}`
            : `动态工具调用失败：${wireReply.errorMessage}`,
        },
      });
      publishLiveEvent({
        type: "thread.event",
        thread_id: live.threadId,
        payload: { event: ev },
      });
    } catch (err) {
      logger.warn({ err, threadId: live.threadId }, "dynamic tool call audit event failed");
    }

    // The registry round-trip can outlive the session: only a still-registered
    // live process may write to its connection.
    if (this.live.get(live.threadId) === live) {
      try {
        live.adapter.respond(live.proc.conn, rpcId, wireReply);
      } catch (err) {
        logger.warn({ err, threadId: live.threadId }, "dynamic tool call reply failed");
      }
    }
  }

  private handleNotification(live: LiveThreadProcess, method: string, params: unknown): void {
    // C2: Cache denied Guardian review payloads server-side so the UI can approve
    // by reviewId without round-tripping raw protocol objects through the client.
    if (
      method === "item/autoApprovalReview/completed" &&
      params &&
      typeof params === "object" &&
      !Array.isArray(params)
    ) {
      const rec = params as { reviewId?: unknown; review?: { status?: unknown } };
      if (typeof rec.reviewId === "string" && rec.reviewId && rec.review?.status === "denied") {
        live.guardianDeniedEvents.delete(rec.reviewId);
        live.guardianDeniedEvents.set(rec.reviewId, params as Record<string, unknown>);
        while (live.guardianDeniedEvents.size > 16) {
          const oldest = live.guardianDeniedEvents.keys().next().value;
          if (oldest === undefined) break;
          live.guardianDeniedEvents.delete(oldest);
        }
      }
    }

    // C7: Mirror provider-side thread rename back into Conflux DB & SSE.
    if (
      method === "thread/name/updated" &&
      params &&
      typeof params === "object" &&
      !Array.isArray(params) &&
      this.db.open
    ) {
      const nextName =
        typeof (params as { threadName?: unknown }).threadName === "string"
          ? (params as { threadName: string }).threadName.trim().slice(0, 200)
          : "";
      if (nextName) {
        const current = getThread(this.db, live.threadId);
        if (current && current.name !== nextName) {
          const updated = updateThread(this.db, live.threadId, { name: nextName });
          if (updated) {
            publishLiveEvent({
              type: "thread.updated",
              project_id: updated.project_id,
              thread_id: updated.id,
              payload: { action: "renamed", thread: this.decorateThread(updated) },
            });
          }
        }
      }
    }

    // ACP `session_info_update` titles are the same provider-side rename: the
    // ephemeral status frame still streams to the timeline, but the title also
    // persists to the thread row (matching Codex thread/name/updated).
    if (method === "acp/session_update" && this.db.open) {
      const update =
        params && typeof params === "object" && !Array.isArray(params)
          ? (params as { update?: unknown }).update
          : null;
      const rec = update && typeof update === "object" && !Array.isArray(update)
        ? (update as Record<string, unknown>)
        : null;
      if (rec?.sessionUpdate === "session_info_update") {
        const nextName = typeof rec.title === "string" ? rec.title.trim().slice(0, 200) : "";
        if (nextName) {
          const current = getThread(this.db, live.threadId);
          if (current && current.name !== nextName) {
            const updated = updateThread(this.db, live.threadId, { name: nextName });
            if (updated) {
              publishLiveEvent({
                type: "thread.updated",
                project_id: updated.project_id,
                thread_id: updated.id,
                payload: { action: "renamed", thread: this.decorateThread(updated) },
              });
            }
          }
        }
      }
    }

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

    // A structured-output turn carries its JSON on the result frame; keep the
    // latest for the run's finalized listeners (workflow steps persist it).
    if (normalized.turnCompleted && normalized.payload.structuredOutput !== undefined) {
      live.lastStructuredOutput = normalized.payload.structuredOutput;
    }

    if (normalized.type === "tool") this.settleToolOutput(live, payload, runId);
    if (normalized.type === "status") {
      this.trackTaskEvent(live, payload);
      if (payload.phase === "compacted" && live.contextUsage) {
        live.contextUsage = { ...live.contextUsage, categories: [], updated_at: nowIso() };
        this.publishUsageFrame(live);
      }
      if (payload.phase === "conversation_reset" && live.contextUsage) {
        live.contextUsage = {
          ...live.contextUsage,
          total_tokens: 0,
          percent_used: live.contextUsage.context_window ? 0 : null,
          categories: [],
          updated_at: nowIso(),
        };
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
    if (normalized.type === "status" && phase === "elicitation_complete") {
      // Auto-clear matching pending URL elicitations when the runtime signals completion.
      const serverName = typeof payload.serverName === "string" ? payload.serverName : "";
      for (const [reqId, entry] of [...live.pendingElicitations.entries()]) {
        if (entry.elicitation.mode === "url" && (!serverName || entry.elicitation.server_name === serverName)) {
          this.settleElicitation(live, reqId, "accept", undefined, "elicitation_complete", true);
        }
      }
    }
    if (normalized.type === "status" && (phase === "task_progress" || phase === "task_updated")) {
      this.updateTrackedTask(live, payload);
    }
    if (normalized.type === "status" && phase === "background_tasks_changed") {
      this.reconcileBackgroundTasks(live, payload.tasks);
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
        subagent_type: strField(payload, "subagentType") ?? null,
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

  /**
   * Level-triggered reconciliation from Claude's `background_tasks_changed`:
   * preserves foreground tasks, drops stale background entries missing from the
   * authoritative snapshot, and adds newly registered background tasks.
   */
  private reconcileBackgroundTasks(live: LiveThreadProcess, rawTasks: unknown): void {
    if (!Array.isArray(rawTasks)) return;
    const seen = new Set<string>();
    const now = Date.now();
    for (const entry of rawTasks) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as Record<string, unknown>;
      const taskId = strField(rec, "taskId");
      if (!taskId) continue;
      seen.add(taskId);
      const existing = live.tasks.get(taskId);
      if (existing) {
        existing.is_background = true;
        if (typeof rec.description === "string" && rec.description) {
          existing.description = rec.description;
        }
        if (typeof rec.subagentType === "string" && rec.subagentType) {
          existing.subagent_type = rec.subagentType;
        }
      } else {
        live.tasks.set(taskId, {
          task_id: taskId,
          description: typeof rec.description === "string" ? rec.description : "",
          task_type: strField(rec, "taskType") ?? null,
          subagent_type: strField(rec, "subagentType") ?? null,
          status: "running",
          started_at_ms: now,
          last_tool_name: null,
          summary: null,
          usage: null,
          tool_use_id: null,
          is_background: true,
        });
      }
    }
    for (const [id, task] of [...live.tasks.entries()]) {
      if (task.is_background && !seen.has(id)) {
        live.tasks.delete(id);
      }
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
    if (next.model == null && prev?.model != null) {
      merged.model = prev.model;
    }
    if (next.context_window == null && prev?.context_window != null) {
      // "null" means the frame did not know the window, not that it shrank to
      // zero: a previously known window stays so a later lone occupancy frame
      // can still be gauged against it.
      merged.context_window = prev.context_window;
    }
    if (
      next.total_tokens === 0 &&
      next.percent_used == null &&
      prev &&
      prev.total_tokens > 0
    ) {
      // A partial frame with no per-request occupancy (window- or
      // cumulative-only) reports 0 because the field is required, not because
      // the context emptied: keep the last real occupancy and its counters so
      // the regauge below reads prev tokens against the merged window.
      merged.total_tokens = prev.total_tokens;
      if (prev.input_tokens !== undefined) merged.input_tokens = prev.input_tokens;
      if (prev.output_tokens !== undefined) merged.output_tokens = prev.output_tokens;
      if (prev.cache_read_tokens !== undefined) merged.cache_read_tokens = prev.cache_read_tokens;
      if (prev.cache_creation_tokens !== undefined) {
        merged.cache_creation_tokens = prev.cache_creation_tokens;
      }
    }
    if (next.percent_used == null) {
      // The window and the occupancy can arrive in separate partial updates:
      // once the merged pair is complete the gauge is recomputed so a lone
      // update never strands a null percentage from an incomplete pair.
      const window = merged.context_window;
      merged.percent_used =
        window && window > 0
          ? Math.min(999, Math.round((merged.total_tokens / window) * 1000) / 10)
          : null;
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

  /** Native skill references attached to a queued run (`UserInput { type: "skill" }`, C3). */
  private claimedSkills(thread: AgentThread, runId: number): TurnSkillReference[] {
    const row = this.db
      .prepare(
        `SELECT payload_json FROM thread_events
         WHERE thread_id = ? AND run_id = ? AND type = 'user'
         ORDER BY seq ASC LIMIT 1`,
      )
      .get(thread.id, runId) as { payload_json: string } | undefined;
    if (!row) return [];
    try {
      const parsed = JSON.parse(row.payload_json) as { skills?: unknown } | null;
      if (!Array.isArray(parsed?.skills)) return [];
      return parsed.skills
        .filter(
          (s): s is TurnSkillReference =>
            Boolean(s) &&
            typeof (s as TurnSkillReference).name === "string" &&
            typeof (s as TurnSkillReference).path === "string",
        )
        .slice(0, 16);
    } catch {
      return [];
    }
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

    const structuredOutput =
      state === "completed" && live.lastStructuredOutput !== undefined
        ? live.lastStructuredOutput
        : null;

    live.activeTurn = null;
    live.liveApprovals.clear();
    live.agentTexts = [];
    live.lastStructuredOutput = null;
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
        completeLinkedMessageReply(this.db, updatedRun.message_id, reply);
      }
      this.notifyFinalized(updatedRun, state, finalText, errorCode, structuredOutput);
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
    structuredOutput: unknown = null,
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
          structuredOutput,
        });
      } catch (err) {
        logger.warn({ err, runId: run.id }, "turn finalized listener error");
      }
    }
  }

  /**
   * Settle an in-flight run that ended without a provider turn result — user
   * stop, child process death, or turn submission failure: record the partial
   * stream, terminalize the `thread_runs` row, reply the linked cross-thread /
   * room message, and notify finalized listeners. Idempotent: a run already in
   * a terminal state is left untouched (returns null), so a stop followed by
   * the child's exit can never double-settle the same run or message.
   */
  private settleRunAbnormally(
    live: LiveThreadProcess,
    runId: number,
    state: "interrupted" | "failed" | "unknown",
    errorCode: string,
  ): ThreadRun | null {
    // Whatever streamed before the abnormal exit is the only record of the reply.
    this.flushPartialStream(live, runId);
    const code = errorCode.slice(0, 500);
    const updated = updateThreadRun(
      this.db,
      runId,
      { state, error_code: code },
      ["queued", "submitting", "running", "waiting_approval"],
    );
    if (!updated) return null;
    // A child that died mid-turn surfaces to finalized listeners as a failure.
    const listenerState = state === "unknown" ? "failed" : state;
    if (updated.message_id !== null) {
      completeLinkedMessageReply(
        this.db,
        updated.message_id,
        replyTextFor(listenerState, null, code),
      );
    }
    this.notifyFinalized(updated, listenerState, null, code);
    return updated;
  }

  private handleChildDeath(live: LiveThreadProcess): void {
    this.live.delete(live.threadId);
    if (!this.db.open) return;
    const inFlightId = live.activeTurn?.runId ?? live.submittingRunId;
    if (inFlightId !== null) {
      this.settleRunAbnormally(live, inFlightId, "unknown", "provider process exited unexpectedly");
    }
    expireThreadApprovals(this.db, live.threadId);
    live.activeTurn = null;
    live.submitting = false;
    live.submittingRunId = null;
    live.liveApprovals.clear();
    this.clearPendingElicitations(live, "process exited");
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
