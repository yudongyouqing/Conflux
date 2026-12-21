import { randomUUID } from "node:crypto";
import {
  splitModelEffort,
  type CliModelOption,
  type ElicitationAction,
  type RuntimeMcpResourceContent,
  type ThreadAccountResponse,
  type ThreadAccountSummary,
  type ThreadContextUsage,
  type ThreadElicitation,
  type ThreadReviewTarget,
  type ThreadRewindFilesResponse,
} from "@conflux/shared";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { logger } from "../../log.js";
import type { DB } from "../db.js";
import {
  buildThreadEnv,
  cleanSpawnEnv,
  ensureClaudeMcpConfig,
  pinnedMcpLaunch,
  resolveRuntimeExecutable,
  type ThreadLaunchSpec,
} from "../runtime-env.js";
import type {
  AdapterConnection,
  CanonicalApprovalKind,
  ManagedLaunchConfig,
  ManagedLaunchOptions,
  NormalizedHistoryTurn,
  NormalizedNotification,
  RuntimeAdapter,
  ServerRequestClassification,
} from "../managed/adapter.js";
import { ClaudeStreamConnection } from "./stream-connection.js";
import {
  normalizeAgentInfo,
  normalizeMcpStatus,
  spawnClaudeSdkProcess,
} from "./sdk-connection.js";
import { isThreadContextUsage, normalizeClaudeUsageResponse, rateLimitFromClaudeEvent } from "./usage.js";
import { claudeOfflineSession } from "./sessions.js";

/**
 * The Claude Code managed adapter: translates Claude Code's native NDJSON
 * stream-json + SDK control protocol into the runtime-agnostic RuntimeAdapter
 * contract driven by core/managed/executor.ts.
 */

const COMMAND_TOOLS = new Set(["Bash", "Shell", "Terminal", "KillShell", "bash", "shell"]);
const USER_INPUT_TOOLS = new Set(["AskUserQuestion", "ask_user_question", "ask_user"]);
const TEXT_CAP = 2000;

function trimCap(value: unknown, cap = TEXT_CAP): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.length > cap ? `${value.slice(0, cap)}…` : value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Token/tool/duration totals a subagent or background shell reports as it runs. */
function taskUsage(value: unknown): { total_tokens: number; tool_uses: number; duration_ms: number } | null {
  if (!isRecord(value)) return null;
  const totalTokens = finiteCount(value.total_tokens);
  const toolUses = finiteCount(value.tool_uses);
  const durationMs = finiteCount(value.duration_ms);
  if (totalTokens === undefined && toolUses === undefined && durationMs === undefined) return null;
  return {
    total_tokens: totalTokens ?? 0,
    tool_uses: toolUses ?? 0,
    duration_ms: durationMs ?? 0,
  };
}

function sanitizeClaudeApproval(
  kind: CanonicalApprovalKind,
  toolName: string,
  input: Record<string, unknown>,
): Record<string, unknown> {
  if (kind === "userInput") {
    return {
      toolName,
      ...(Array.isArray(input.questions) ? { questions: input.questions } : {}),
      ...(trimCap(input.question) ? { question: trimCap(input.question) } : {}),
      ...(trimCap(input.prompt) ? { prompt: trimCap(input.prompt) } : {}),
    };
  }
  if (kind === "commandExecution") {
    return {
      toolName,
      ...(trimCap(input.command) ? { command: trimCap(input.command) } : {}),
      ...(trimCap(input.description, 400) ? { description: trimCap(input.description, 400) } : {}),
      ...(trimCap(input.cwd, 500) ? { cwd: trimCap(input.cwd, 500) } : {}),
    };
  }
  const filePath =
    trimCap(input.file_path, 500) ??
    trimCap(input.path, 500) ??
    trimCap(input.notebook_path, 500);
  return {
    toolName,
    ...(filePath ? { filePath } : {}),
    ...(trimCap(input.description, 400) ? { description: trimCap(input.description, 400) } : {}),
  };
}

/** True for rejections that mean "this CLI build has no such control method". */
export function isUnsupportedSdkMethod(err: unknown): boolean {
  if (err instanceof Error) {
    if ((err as Error & { code?: string }).code === "SDK_UNSUPPORTED") return true;
    if (err.message.startsWith("unsupported claude stream method")) return true;
    if (err.message.startsWith("unsupported claude sdk method")) return true;
  }
  return false;
}

/** Encode a project cwd into Claude Code's ~/.claude/projects/<dir> folder name. */
export function encodeClaudeProjectDir(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9-]/g, "-");
}

/** Read Claude Code's local JSONL transcript for best-effort crash reconciliation. */
export function readClaudeTranscriptTurns(
  sessionId: string,
  cwd: string,
  claudeHome: string = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"),
): NormalizedHistoryTurn[] {
  const transcriptPath = join(
    claudeHome,
    "projects",
    encodeClaudeProjectDir(cwd),
    `${sessionId}.jsonl`,
  );
  if (!existsSync(transcriptPath)) return [];
  try {
    const lines = readFileSync(transcriptPath, "utf8").split(/\r?\n/);
    const turns: NormalizedHistoryTurn[] = [];
    for (const raw of lines) {
      if (!raw.trim()) continue;
      try {
        const entry = JSON.parse(raw) as Record<string, unknown>;
        if (entry.type === "result" && typeof entry.result === "string") {
          turns.push({
            turnId: typeof entry.uuid === "string" ? entry.uuid : `transcript-${turns.length + 1}`,
            status: entry.is_error ? "failed" : "completed",
            errorMessage: entry.is_error ? String(entry.result) : null,
            finalText: entry.is_error ? null : entry.result,
          });
        }
      } catch {
        // skip malformed transcript lines
      }
    }
    return turns;
  } catch {
    return [];
  }
}

function claudeLaunchPermissionMode(mode: string | null | undefined): string | null {
  const m = typeof mode === "string" ? mode.trim() : "";
  if (!m || m === "ask" || m === "default") return null;
  if (m === "accept-edits" || m === "acceptEdits") return "acceptEdits";
  if (m === "auto" || m === "full-access" || m === "bypassPermissions") return "bypassPermissions";
  if (m === "plan" || m === "dontAsk") return m;
  return null;
}

/**
 * Launch options widened with the persisted runtime tuning carried from
 * `ThreadSdkConfig` (set while the session was stopped): the thinking budget
 * seeds the SDK's `maxThinkingTokens`, and fast mode / output style ride the
 * initial flag-settings overlay so they are in force before the first prompt.
 */
export type TunableClaudeSdkOptions = NonNullable<ManagedLaunchConfig["sdkOptions"]> & {
  maxThinkingTokens?: number | null;
  fastMode?: boolean | null;
  outputStyle?: string | null;
};

export function defaultClaudeLaunch(
  db: DB,
  spec: ThreadLaunchSpec,
  opts?: ManagedLaunchOptions,
): ManagedLaunchConfig {
  const executable = resolveRuntimeExecutable(db, "claude");
  const env = buildThreadEnv(spec, cleanSpawnEnv());
  if (db.name && db.name !== ":memory:") env.CONFLUX_HOME = dirname(db.name);

  const args = [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--include-partial-messages",
    "--verbose",
    "--permission-prompts",
    "host",
  ];
  if (opts?.resumeThreadId) {
    args.push("--resume", opts.resumeThreadId);
  } else {
    args.push("--session-id", randomUUID());
  }
  const { model: baseModel, effort } = splitModelEffort(spec.model);
  if (baseModel) {
    args.push("--model", baseModel);
  }
  if (effort) {
    args.push("--effort", effort);
  }
  if (spec.agent?.trim()) {
    args.push("--agent", spec.agent.trim());
  }
  if (spec.instructions?.trim()) {
    args.push("--append-system-prompt", spec.instructions.trim());
  }
  let mcpConfigPath: string | null = null;
  if (db.name && db.name !== ":memory:") {
    try {
      const dataDir = dirname(db.name);
      mcpConfigPath = ensureClaudeMcpConfig(dataDir, spec.id, pinnedMcpLaunch(dataDir));
      args.push("--mcp-config", mcpConfigPath);
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        "managed claude: failed to write pinned MCP config",
      );
    }
  }

  const sdkOptions: TunableClaudeSdkOptions = {
    model: baseModel || null,
    effort: effort || null,
    appendSystemPrompt: spec.instructions?.trim() || null,
    resumeSessionId: opts?.resumeThreadId ?? null,
    agent: spec.agent?.trim() || null,
    agents: spec.agents && Object.keys(spec.agents).length > 0 ? spec.agents : null,
    mcpConfigPath,
    maxBudgetUsd: spec.max_budget_usd ?? null,
    maxTurns: spec.max_turns ?? null,
    fallbackModel: spec.fallback_model ?? null,
    // 'highlights' is a mid-session-only mode; at launch the SDK's thinking
    // config accepts 'summarized' | 'omitted', so it reads as summarized.
    thinkingDisplay: spec.thinking_display
      ? spec.thinking_display === "omitted"
        ? "omitted"
        : "summarized"
      : null,
    additionalDirectories:
      spec.additional_directories && spec.additional_directories.length > 0
        ? spec.additional_directories
        : null,
    sandboxEnabled: spec.sandbox_enabled === true,
    outputSchema: spec.output_schema ?? null,
    permissionMode: claudeLaunchPermissionMode(spec.approval_mode),
    betas: spec.sdk_config?.betas ?? null,
    allowedTools: spec.sdk_config?.allowed_tools ?? null,
    disallowedTools: spec.sdk_config?.disallowed_tools ?? null,
    taskBudgetTokens: spec.sdk_config?.task_budget_tokens ?? null,
    planModeInstructions: spec.sdk_config?.plan_mode_instructions ?? null,
    title: spec.name?.trim() || null,
    pluginDirs: spec.sdk_config?.plugin_dirs ?? null,
    skills: spec.sdk_config?.skills ?? null,
    // Persisted tuning edited while the session was stopped.
    maxThinkingTokens: spec.sdk_config?.max_thinking_tokens ?? null,
    fastMode: spec.sdk_config?.fast_mode ?? null,
    outputStyle: spec.sdk_config?.output_style ?? null,
    // Anchors the in-process SDK MCP bridge's tool invocations to this thread.
    confluxThreadId: spec.id,
  };

  return {
    executable,
    args,
    env,
    cwd: spec.workdir || process.cwd(),
    sdkOptions,
  };
}

/**
 * Normalize the SDK's background-task bookends and progress ticks (subagents,
 * background shells). Start and completion are low-frequency and become the
 * durable record; progress ticks and patch notices are ephemeral.
 */
function taskEvent(
  p: Record<string, unknown>,
  subtype: string,
  turnId: string | null,
): NormalizedNotification | null {
  const taskId = typeof p.task_id === "string" ? p.task_id : "";
  if (!taskId || taskId.length > 128) return null;
  // Housekeeping tasks are explicitly not activity; never surface them.
  if (p.ambient === true) return null;
  const description = trimCap(p.description, 500);
  const summary = trimCap(p.summary, 500);
  const usage = taskUsage(p.usage);

  if (subtype === "task_started") {
    return {
      type: "status",
      payload: {
        phase: "task_started",
        taskId,
        description: description ?? "",
        ...(typeof p.task_type === "string" && p.task_type ? { taskType: p.task_type.slice(0, 64) } : {}),
        ...(typeof p.tool_use_id === "string" && p.tool_use_id ? { toolUseId: p.tool_use_id } : {}),
        ...(typeof p.subagent_type === "string" && p.subagent_type
          ? { subagentType: p.subagent_type.slice(0, 120) }
          : {}),
        ...(typeof p.parent_task_id === "string" && p.parent_task_id
          ? { parentTaskId: p.parent_task_id }
          : {}),
        ...(p.is_backgrounded === false ? { foreground: true } : {}),
      },
      turnId,
      agentText: null,
      turnCompleted: null,
    };
  }

  if (subtype === "task_progress") {
    return {
      type: "status",
      payload: {
        phase: "task_progress",
        taskId,
        ...(trimCap(p.last_tool_name, 120) ? { lastToolName: trimCap(p.last_tool_name, 120) } : {}),
        ...(summary ? { summary } : {}),
        ...(usage ? { usage } : {}),
      },
      turnId,
      agentText: null,
      turnCompleted: null,
      ephemeral: true,
    };
  }

  if (subtype === "task_notification") {
    const taskStatus =
      p.status === "failed" || p.status === "stopped" ? p.status : "completed";
    return {
      type: "status",
      payload: {
        phase: "task_completed",
        taskId,
        taskStatus,
        ...(description ? { description } : {}),
        ...(summary ? { summary } : {}),
        ...(usage ? { usage } : {}),
      },
      turnId,
      agentText: null,
      turnCompleted: null,
    };
  }

  const patch = isRecord(p.patch) ? p.patch : {};
  return {
    type: "status",
    payload: {
      phase: "task_updated",
      taskId,
      ...(trimCap(patch.description, 500) ? { description: trimCap(patch.description, 500) } : {}),
      ...(typeof patch.is_backgrounded === "boolean"
        ? { isBackground: patch.is_backgrounded }
        : {}),
    },
    turnId,
    agentText: null,
    turnCompleted: null,
    ephemeral: true,
  };
}

export const claudeAdapter: RuntimeAdapter = {
  runtime: "claude",
  label: "Claude Code",

  // Disk-level session operations (rename/tag/archive/fork/subagent transcripts)
  // backed by the SDK's top-level functions; they need no live connection.
  offlineSession: claudeOfflineSession,

  defaultLaunch(db, agent, opts) {
    return defaultClaudeLaunch(db as DB, agent, opts);
  },

  createConnection(transport, handlers, options) {
    return new ClaudeStreamConnection(transport, handlers, options);
  },

  spawnProcess(launch, handlers) {
    return spawnClaudeSdkProcess(launch, handlers);
  },

  async setModel(conn, _providerThreadId, model) {
    try {
      const res = (await conn.request("session/setModel", { model })) as { ok?: boolean };
      return res?.ok === true;
    } catch {
      return false;
    }
  },

  async setMode(conn, _providerThreadId, mode) {
    try {
      const res = (await conn.request("session/setMode", { mode })) as { ok?: boolean };
      return res?.ok === true;
    } catch {
      return false;
    }
  },

  async discoverModels(conn) {
    try {
      const res = (await conn.request("session/models")) as {
        models?: string[];
        modelOptions?: CliModelOption[];
        activeModel?: string | null;
      };
      const models = Array.isArray(res?.models)
        ? res.models.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
        : [];
      const modelOptions = Array.isArray(res?.modelOptions)
        ? res.modelOptions.filter((o): o is CliModelOption => Boolean(o && typeof o.id === "string" && o.id.trim()))
        : undefined;
      const activeModel =
        typeof res?.activeModel === "string" && res.activeModel.trim()
          ? res.activeModel.trim()
          : null;
      if (models.length === 0 && !activeModel) return null;
      return {
        models,
        ...(modelOptions && modelOptions.length > 0 ? { modelOptions } : {}),
        activeModel,
      };
    } catch {
      return null;
    }
  },

  async reinitialize(conn, _providerThreadId) {
    try {
      const res = (await conn.request("session/reinitialize")) as { ok?: boolean };
      if (res?.ok !== true) return { ok: false, message: "Claude 会话重载未完成" };
      return { ok: true, message: "已重载 Claude 会话配置（reinitialize）" };
    } catch (err) {
      if (isUnsupportedSdkMethod(err)) {
        return { ok: false, message: "当前 Claude CLI 不支持会话重载（reinitialize），请升级 CLI 后重试" };
      }
      throw err;
    }
  },

  async initialize(conn) {
    const init = (await conn.request("initialize")) as { pid?: number; session_id?: string | null };
    logger.info(
      { pid: init?.pid ?? null, sessionId: init?.session_id ?? null },
      "managed claude stream-json session initialized",
    );
  },

  async startThread(conn) {
    const started = (await conn.request("session/start")) as { session_id?: string };
    const threadId = started?.session_id;
    if (!threadId) throw new Error("claude session/start returned no session id");
    return threadId;
  },

  async resumeThread(conn, agent, threadId) {
    const resumed = (await conn.request("session/resume", { threadId })) as {
      session_id?: string;
      turns?: NormalizedHistoryTurn[];
    };
    const resolvedId = resumed?.session_id ?? threadId;
    if (resolvedId !== threadId) {
      throw new Error(`claude session/resume returned a different session: ${resolvedId}`);
    }
    const turns =
      Array.isArray(resumed?.turns) && resumed.turns.length > 0
        ? resumed.turns
        : readClaudeTranscriptTurns(resolvedId, agent.workdir || process.cwd());
    return { threadId: resolvedId, turns };
  },

  async startTurn(conn, threadId, input) {
    const started = (await conn.request("turn/start", {
      threadId,
      text: input.text,
      clientMessageId: input.clientMessageId,
      ...(input.attachments && input.attachments.length > 0
        ? { attachments: input.attachments }
        : {}),
    })) as { turnId?: string };
    const turnId = started?.turnId;
    if (!turnId) throw new Error("claude turn/start returned no turn id");
    return turnId;
  },

  async turnUserMessageId(conn, _threadId, turnId) {
    try {
      const res = (await conn.request("session/turnUserMessageId", { turnId })) as {
        userMessageId?: string | null;
      };
      return typeof res?.userMessageId === "string" && res.userMessageId ? res.userMessageId : null;
    } catch {
      return null;
    }
  },

  async getContextUsage(conn) {
    try {
      const res = (await conn.request("session/contextUsage")) as {
        supported?: boolean;
        usage?: ThreadContextUsage | null;
      };
      return res?.usage ?? null;
    } catch {
      return null;
    }
  },

  async mcpStatus(conn) {
    try {
      const res = (await conn.request("session/mcpStatus")) as { servers?: unknown };
      return normalizeMcpStatus(res?.servers);
    } catch (err) {
      // Only "this runtime has no MCP status API" means unsupported; a query
      // that failed for another reason must surface as an error, not as "no servers".
      if (isUnsupportedSdkMethod(err)) return null;
      throw err;
    }
  },

  async mcpReconnect(conn, _threadId, serverName) {
    await conn.request("session/mcpReconnect", { serverName });
  },

  async mcpToggle(conn, _threadId, serverName, enabled) {
    await conn.request("session/mcpToggle", { serverName, enabled });
  },

  async reloadSkills(conn, _threadId, idle = true) {
    try {
      const res = (await conn.request("session/reloadSkills", { idle })) as {
        skills?: string[];
        commands?: Array<{ name: string; description?: string; argumentHint?: string }>;
        pluginsReloaded?: boolean;
      };
      return {
        skills: Array.isArray(res?.skills) ? res.skills.filter((n) => typeof n === "string") : [],
        commands: Array.isArray(res?.commands) ? res.commands : [],
        pluginsReloaded: res?.pluginsReloaded === true,
      };
    } catch (err) {
      if (isUnsupportedSdkMethod(err)) return null;
      throw err;
    }
  },

  async rewindFiles(conn, _threadId, userMessageId, dryRun): Promise<ThreadRewindFilesResponse | null> {
    // Translate the SDK's camelCase result onto the shared wire shape.
    let res: {
      supported?: boolean;
      canRewind?: boolean;
      error?: string;
      filesChanged?: string[];
      insertions?: number;
      deletions?: number;
      skippedLinks?: number;
    } | null;
    try {
      res = (await conn.request("session/rewindFiles", { userMessageId, dryRun })) as typeof res;
    } catch (err) {
      if (isUnsupportedSdkMethod(err)) return null;
      throw err;
    }
    if (!res || typeof res !== "object") return null;
    const count = (v: unknown): number | undefined =>
      typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
    return {
      supported: res.supported !== false,
      can_rewind: res.canRewind === true,
      dry_run: dryRun,
      ...(typeof res.error === "string" && res.error ? { error: res.error.slice(0, 500) } : {}),
      ...(Array.isArray(res.filesChanged)
        ? {
            files_changed: res.filesChanged
              .filter((f): f is string => typeof f === "string")
              .slice(0, 500),
          }
        : {}),
      ...(count(res.insertions) !== undefined ? { insertions: count(res.insertions) } : {}),
      ...(count(res.deletions) !== undefined ? { deletions: count(res.deletions) } : {}),
      ...(count(res.skippedLinks) !== undefined ? { skipped_links: count(res.skippedLinks) } : {}),
    };
  },

  async stopTask(conn, _threadId, taskId) {
    await conn.request("session/stopTask", { taskId });
  },

  async backgroundTasks(conn, _threadId, toolUseId) {
    try {
      const res = (await conn.request("session/backgroundTasks", {
        ...(toolUseId ? { toolUseId } : {}),
      })) as { backgrounded?: boolean };
      return res?.backgrounded === true;
    } catch (err) {
      if (isUnsupportedSdkMethod(err)) return false;
      throw err;
    }
  },

  async listAgents(conn, _threadId) {
    try {
      const res = (await conn.request("session/agents")) as { agents?: unknown };
      return normalizeAgentInfo(res?.agents);
    } catch (err) {
      if (isUnsupportedSdkMethod(err)) return null;
      throw err;
    }
  },

  async mcpSetServers(conn, _threadId, servers) {
    const res = (await conn.request("session/mcpSetServers", { servers })) as {
      added?: string[];
      removed?: string[];
      errors?: Record<string, string>;
    } | null;
    if (!res || typeof res !== "object") return null;
    return {
      added: Array.isArray(res.added) ? res.added : [],
      removed: Array.isArray(res.removed) ? res.removed : [],
      errors: res.errors && typeof res.errors === "object" ? res.errors : {},
    };
  },

  async mcpSetPermissionMode(conn, _threadId, serverName, mode) {
    try {
      const res = (await conn.request("session/mcpPermissionMode", {
        serverName,
        mode,
      })) as { warning?: string };
      return { ...(typeof res?.warning === "string" && res.warning ? { warning: res.warning } : {}) };
    } catch (err) {
      if (isUnsupportedSdkMethod(err)) return null;
      throw err;
    }
  },

  async mcpReadResource(conn, _threadId, serverName, uri) {
    const res = (await conn.request("session/mcpReadResource", {
      serverName,
      uri,
    })) as { contents?: RuntimeMcpResourceContent[] } | null;
    return Array.isArray(res?.contents) ? res!.contents! : [];
  },

  async getAccountInfo(conn): Promise<Omit<ThreadAccountResponse, "thread_id"> | null> {
    try {
      const res = (await conn.request("session/accountInfo")) as {
        account?: {
          email?: string;
          organization?: string;
          subscriptionType?: string;
          tokenSource?: string;
          apiKeySource?: string;
          apiProvider?: string;
        } | null;
      };
      const raw = res?.account ?? null;
      let account: ThreadAccountSummary | null = raw
        ? {
            ...(typeof raw.email === "string" && raw.email ? { email: raw.email } : {}),
            ...(typeof raw.organization === "string" && raw.organization
              ? { organization: raw.organization }
              : {}),
            ...(typeof raw.subscriptionType === "string" && raw.subscriptionType
              ? { plan: raw.subscriptionType }
              : {}),
            ...(typeof (raw.tokenSource ?? raw.apiKeySource) === "string"
              ? { auth_mode: (raw.tokenSource ?? raw.apiKeySource) as string }
              : {}),
            ...(typeof raw.apiProvider === "string" && raw.apiProvider
              ? { api_provider: raw.apiProvider }
              : {}),
          }
        : null;

      // Best-effort `/usage` snapshot: 5h/7d/per-model windows, extra usage and
      // the session diff ride here; older CLIs answer `{ usage: null }`.
      let usage: ReturnType<typeof normalizeClaudeUsageResponse> = null;
      try {
        const usageRes = (await conn.request("session/usage")) as { usage?: unknown } | null;
        usage = normalizeClaudeUsageResponse(usageRes?.usage);
      } catch {
        // Older stream-json CLIs reject the method outright.
      }
      if (account && !account.plan && usage?.subscription_type) {
        account = { ...account, plan: usage.subscription_type };
      }
      return {
        supported: true,
        account,
        rate_limits: usage?.rate_limits ?? [],
        usage: null,
        ...(usage?.extra_usage ? { extra_usage: usage.extra_usage } : {}),
        ...(usage?.session_diff ? { session_diff: usage.session_diff } : {}),
      };
    } catch (err) {
      if (isUnsupportedSdkMethod(err)) return null;
      throw err;
    }
  },

  async setThinking(conn, _threadId, opts) {
    try {
      const res = (await conn.request("session/setThinking", {
        ...(opts.touchTokens
          ? { maxThinkingTokens: opts.maxThinkingTokens ?? null }
          : {}),
        ...(opts.touchDisplay ? { thinkingDisplay: opts.thinkingDisplay ?? null } : {}),
        touchTokens: opts.touchTokens,
        touchDisplay: opts.touchDisplay,
      })) as { ok?: boolean };
      return res?.ok !== false;
    } catch {
      return false;
    }
  },

  async applyFlagSettings(conn, _threadId, settings) {
    try {
      const res = (await conn.request("session/applyFlagSettings", { settings })) as {
        ok?: boolean;
      };
      return res?.ok !== false;
    } catch {
      return false;
    }
  },

  async updateSettings(conn, _threadId, source, settings) {
    try {
      const res = (await conn.request("session/updateSettings", { source, settings })) as {
        ok?: boolean;
      };
      return res?.ok !== false;
    } catch {
      return false;
    }
  },

  async getOutputStyles(conn) {
    try {
      const res = (await conn.request("session/initResult")) as {
        outputStyle?: string | null;
        availableOutputStyles?: string[];
      };
      return {
        currentStyle: typeof res?.outputStyle === "string" && res.outputStyle ? res.outputStyle : null,
        availableStyles: Array.isArray(res?.availableOutputStyles)
          ? res.availableOutputStyles.filter((s): s is string => typeof s === "string" && s.length > 0).slice(0, 64)
          : [],
      };
    } catch (err) {
      if (isUnsupportedSdkMethod(err)) return null;
      return null;
    }
  },

  async reloadOutputStyles(conn) {
    try {
      const res = (await conn.request("session/reloadOutputStyles")) as { ok?: boolean };
      return res?.ok !== false;
    } catch {
      return false;
    }
  },

  formatElicitationResponse(action: ElicitationAction, content) {
    // Claude's ElicitationResult: accept carries the form content; decline and
    // cancel are bare.
    if (action === "accept") {
      return { action, ...(content ? { content } : {}) };
    }
    return { action };
  },

  async startReview(
    _conn: AdapterConnection,
    _providerThreadId: string,
    _target: ThreadReviewTarget,
  ): Promise<{ turnId: string | null; reviewThreadId: string | null }> {
    // Claude reviews run as ordinary prompt turns; no native review RPC exists.
    throw Object.assign(new Error("仅运行中的 Codex 会话支持原生代码评审"), { statusCode: 409 });
  },

  async steerTurn(conn, threadId, turnId, input) {
    const res = (await conn.request("turn/steer", {
      threadId,
      turnId,
      text: input.text,
      clientMessageId: input.clientMessageId,
    })) as { accepted?: boolean; reason?: string };
    return { accepted: res?.accepted === true, reason: res?.reason };
  },

  async interrupt(conn, threadId, turnId) {
    await conn.request("turn/interrupt", { threadId, turnId });
  },

  respond(conn: AdapterConnection, rpcId, result) {
    conn.respond(rpcId, result);
  },

  classifyServerRequest(method, params, ctx): ServerRequestClassification {
    if (method === "claude/elicitation") {
      const p = (params ?? {}) as Record<string, unknown>;
      const serverName =
        typeof p.serverName === "string" && p.serverName ? p.serverName.slice(0, 128) : "";
      const message = typeof p.message === "string" ? p.message.slice(0, 2000) : "";
      const mode = p.mode === "url" ? "url" : "form";
      // Only http(s) URLs may reach the host UI; anything else reads as form-less.
      const url =
        mode === "url" && typeof p.url === "string" && /^https?:\/\//i.test(p.url)
          ? p.url.slice(0, 2048)
          : null;
      const requestedSchema =
        p.requestedSchema && typeof p.requestedSchema === "object" && !Array.isArray(p.requestedSchema)
          ? (p.requestedSchema as Record<string, unknown>)
          : null;
      const elicitation: ThreadElicitation = {
        request_id: "",
        runtime: "claude",
        server_name: serverName || "mcp",
        message: message || "MCP 服务器请求补充信息",
        mode,
        ...(url ? { url } : {}),
        ...(mode === "form" && requestedSchema ? { requested_schema: requestedSchema } : {}),
        turn_id: typeof p.turnId === "string" ? p.turnId : null,
        created_at: new Date().toISOString(),
      };
      // Elicitations may arrive without an active turn (server-initiated), so
      // unlike approvals they are accepted whenever the session matches.
      if (typeof p.threadId === "string" && p.threadId && p.threadId !== ctx.threadId) {
        return { kind: "refuse", reason: "session mismatch" };
      }
      return { kind: "elicitation", elicitation };
    }
    if (method === "claude/user_dialog") {
      const p = (params ?? {}) as Record<string, unknown>;
      if (typeof p.threadId === "string" && p.threadId && p.threadId !== ctx.threadId) {
        return { kind: "refuse", reason: "session mismatch" };
      }
      if (!ctx.activeTurnId || (typeof p.turnId === "string" && p.turnId !== ctx.activeTurnId)) {
        return { kind: "refuse", reason: "no matching active turn" };
      }
      const dialogKind = trimCap(p.dialogKind, 128) ?? "user_dialog";
      const payload = isRecord(p.payload) ? p.payload : {};
      const title =
        trimCap(payload.title, 200) ??
        (dialogKind === "refusal_fallback_prompt" ? "模型拒绝响应，是否切换回退模型重试？" : `交互确认：${dialogKind}`);
      const description = trimCap(payload.message ?? payload.description ?? payload.explanation, 500);
      return {
        kind: "approval",
        approvalKind: "userInput",
        sanitized: {
          toolName: dialogKind,
          title,
          ...(description ? { description } : {}),
          options: [
            { optionId: "confirm", name: "确认继续", kind: "allow_once" },
            { optionId: "cancel", name: "取消", kind: "reject_once" },
          ],
        },
        turnId: typeof p.turnId === "string" ? p.turnId : ctx.activeTurnId,
      };
    }
    if (method !== "claude/can_use_tool") {
      logger.warn({ method }, "unhandled claude control request declined");
      return { kind: "refuse", reason: `conflux does not handle ${method}` };
    }
    const p = (params ?? {}) as Record<string, unknown>;
    if (typeof p.threadId === "string" && p.threadId !== ctx.threadId) {
      return { kind: "refuse", reason: "session mismatch" };
    }
    if (!ctx.activeTurnId || (typeof p.turnId === "string" && p.turnId !== ctx.activeTurnId)) {
      return { kind: "refuse", reason: "no matching active turn" };
    }
    const toolName = typeof p.tool_name === "string" && p.tool_name ? p.tool_name : "Tool";
    const rawInput =
      p.input && typeof p.input === "object" && !Array.isArray(p.input)
        ? (p.input as Record<string, unknown>)
        : {};
    const approvalKind: CanonicalApprovalKind = USER_INPUT_TOOLS.has(toolName)
      ? "userInput"
      : COMMAND_TOOLS.has(toolName)
        ? "commandExecution"
        : "fileChange";
    return {
      kind: "approval",
      approvalKind,
      sanitized: sanitizeClaudeApproval(approvalKind, toolName, rawInput),
      turnId: typeof p.turnId === "string" ? p.turnId : ctx.activeTurnId,
    };
  },

  normalizeNotification(method, params): NormalizedNotification | null {
    const p = (params ?? {}) as Record<string, unknown>;
    const turnId = typeof p.turnId === "string" ? p.turnId : null;

    if (method === "claude/assistant") {
      const parentToolUseId =
        typeof p.parent_tool_use_id === "string" && p.parent_tool_use_id ? p.parent_tool_use_id : null;
      const message = p.message as { content?: Array<Record<string, unknown>> } | undefined;
      const blocks = Array.isArray(message?.content) ? message.content : [];
      if (parentToolUseId) {
        // Subagent assistant text forwarded via `forwardSubagentText`: surface
        // as an ephemeral digest without polluting the main session transcript.
        const snippet = blocks
          .filter((b) => b?.type === "text" && typeof b.text === "string" && b.text.trim())
          .map((b) => String(b.text).trim())
          .join(" ")
          .trim();
        if (!snippet) return null;
        return {
          type: "status",
          payload: {
            phase: "runtime_notice",
            parentToolUseId,
            text: `子代理：${trimCap(snippet, 300)}`,
          },
          turnId,
          agentText: null,
          turnCompleted: null,
          ephemeral: true,
        };
      }
      const texts: string[] = [];
      const thoughts: string[] = [];
      const tools: Array<Record<string, unknown>> = [];
      let planEntries: Array<{ content: string; status: string }> | null = null;
      for (const b of blocks) {
        if (b?.type === "text" && typeof b.text === "string" && b.text.trim()) {
          texts.push(b.text);
        } else if (b?.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim()) {
          thoughts.push(b.thinking);
        } else if (b?.type === "tool_use" && typeof b.name === "string") {
          const inp =
            b.input && typeof b.input === "object" && !Array.isArray(b.input)
              ? (b.input as Record<string, unknown>)
              : {};
          if (b.name === "TodoWrite" && Array.isArray(inp.todos)) {
            const parsed = inp.todos
              .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === "object"))
              .map((t) => ({
                content:
                  typeof t.activeForm === "string" && t.status === "in_progress" && t.activeForm.trim()
                    ? t.activeForm.trim()
                    : typeof t.content === "string"
                      ? t.content.trim()
                      : "",
                status: typeof t.status === "string" ? t.status : "pending",
              }))
              .filter((t) => t.content.length > 0);
            if (parsed.length > 0) planEntries = parsed;
          }
          const filePath =
            trimCap(inp.file_path, 400) ?? trimCap(inp.path, 400);
          const description = trimCap(inp.description, 200);
          const oldStr = trimCap(inp.old_string, 4000);
          const newStr = trimCap(inp.new_string, 4000) ?? trimCap(inp.content, 4000);
          tools.push({
            name: b.name,
            ...(typeof b.id === "string" ? { id: b.id } : {}),
            ...(description ? { description } : {}),
            ...(trimCap(inp.command, 500) ? { command: trimCap(inp.command, 500) } : {}),
            ...(filePath ? { filePath } : {}),
            ...(oldStr !== undefined || newStr !== undefined
              ? { diff: { filePath: filePath ?? "", oldText: oldStr ?? "", newText: newStr ?? "" } }
              : {}),
          });
        }
      }
      if (texts.length > 0) {
        const merged = texts.join("\n");
        return {
          type: "text",
          payload: {
            text: merged,
            ...(planEntries ? { planEntries } : {}),
          },
          turnId,
          agentText: merged,
          turnCompleted: null,
        };
      }
      if (planEntries && tools.length === 1 && tools[0].name === "TodoWrite") {
        return {
          type: "status",
          payload: { phase: "plan", entries: planEntries },
          turnId,
          agentText: null,
          turnCompleted: null,
        };
      }
      if (tools.length > 0) {
        return {
          type: "tool",
          payload: {
            phase: "start",
            tools,
            ...(planEntries ? { planEntries } : {}),
          },
          turnId,
          agentText: null,
          turnCompleted: null,
        };
      }
      if (thoughts.length > 0) {
        return {
          type: "thinking",
          payload: { text: thoughts.join("\n") },
          turnId,
          agentText: null,
          turnCompleted: null,
        };
      }
      return null;
    }

    if (method === "claude/user") {
      const message = p.message as { content?: Array<Record<string, unknown>> } | undefined;
      const blocks = Array.isArray(message?.content) ? message.content : [];
      const resultBlocks = blocks.filter((b) => b?.type === "tool_result");
      if (resultBlocks.length === 0) return null;
      const toolUseIds = resultBlocks
        .map((b) => (typeof b.tool_use_id === "string" ? b.tool_use_id : null))
        .filter((id): id is string => id !== null);
      return {
        type: "tool",
        payload: {
          phase: "result",
          count: resultBlocks.length,
          ...(toolUseIds.length > 0 ? { toolUseIds } : {}),
        },
        turnId,
        agentText: null,
        turnCompleted: null,
      };
    }

    if (method === "claude/result") {
      const subtype = typeof p.subtype === "string" ? p.subtype : "";
      const isError = p.is_error === true || subtype.startsWith("error");
      const interrupted = p.interrupted === true || subtype === "interrupted";
      const status = interrupted ? "interrupted" : isError ? "failed" : "completed";
      const resultText = typeof p.result === "string" && p.result.trim() ? p.result : null;
      const errorMessage = isError
        ? resultText ?? (typeof p.error === "string" ? p.error : subtype || "claude turn failed")
        : null;
      const structuredOutput =
        p.structured_output !== undefined && p.structured_output !== null
          ? p.structured_output
          : undefined;
      return {
        type: status === "failed" ? "error" : "status",
        payload: {
          status,
          ...(resultText ? { result: trimCap(resultText, 500) } : {}),
          ...(errorMessage ? { error: errorMessage } : {}),
          ...(structuredOutput !== undefined ? { structuredOutput } : {}),
        },
        turnId,
        agentText: !isError && !interrupted ? resultText : null,
        turnCompleted: {
          turnId,
          status,
          errorMessage,
        },
        ...(isThreadContextUsage(p.context_usage) ? { usage: p.context_usage } : {}),
      };
    }

    if (method === "claude/prompt_suggestion") {
      const suggestion = typeof p.suggestion === "string" ? p.suggestion.trim() : "";
      if (!suggestion) return null;
      // Ephemeral: a suggestion seeds the composer's next prompt and must never
      // pollute the persisted timeline or the DB history.
      return {
        type: "status",
        payload: { phase: "prompt_suggestion", suggestion: suggestion.slice(0, 500) },
        turnId,
        agentText: null,
        turnCompleted: null,
        ephemeral: true,
      };
    }

    if (method === "claude/conversation_reset") {
      const trigger = trimCap(p.trigger, 64);
      const newConversationId = trimCap(p.new_conversation_id, 128);
      return {
        type: "status",
        payload: {
          phase: "conversation_reset",
          text: "会话上下文已重置",
          ...(trigger ? { trigger } : {}),
          ...(newConversationId ? { newConversationId } : {}),
        },
        turnId,
        agentText: null,
        turnCompleted: null,
      };
    }

    if (method === "claude/auth_status") {
      const errText = trimCap(p.error, 400);
      const lines = Array.isArray(p.output)
        ? p.output.filter((v): v is string => typeof v === "string" && v.trim().length > 0).slice(-3)
        : [];
      const text = errText
        ? `认证异常：${errText}`
        : p.isAuthenticating === true
          ? lines[0]?.slice(0, 300) || "正在进行 Claude 认证…"
          : lines[0]?.slice(0, 300) || "";
      if (!text) return null;
      return {
        type: "status",
        payload: {
          phase: "auth_status",
          isAuthenticating: p.isAuthenticating === true,
          text,
        },
        turnId,
        agentText: null,
        turnCompleted: null,
        ephemeral: true,
      };
    }

    if (method === "claude/tool_use_summary") {
      const summary = trimCap(p.summary, 400);
      if (!summary) return null;
      return {
        type: "status",
        payload: { phase: "tool_use_summary", text: summary },
        turnId,
        agentText: null,
        turnCompleted: null,
        ephemeral: true,
      };
    }

    if (method === "claude/context_usage") {
      // Occupancy read from message_start / message_delta while the reply streams.
      if (!isThreadContextUsage(p.usage)) return null;
      return {
        type: "status",
        payload: { phase: "token_usage" },
        turnId,
        agentText: null,
        turnCompleted: null,
        ephemeral: true,
        usage: p.usage,
      };
    }

    if (method === "claude/rate_limit") {
      const info = rateLimitFromClaudeEvent(p.rate_limit_info);
      if (!info) return null;
      return {
        type: "status",
        payload: { phase: "rate_limit", rate_limits: [info] },
        turnId,
        agentText: null,
        turnCompleted: null,
        ephemeral: true,
      };
    }

    if (method === "claude/stream_event") {
      // Frames from inside a subagent belong to that subagent's own transcript,
      // not the main reply: streaming them here would interleave two voices.
      if (typeof p.parentToolUseId === "string" && p.parentToolUseId) return null;
      if (typeof p.parent_tool_use_id === "string" && p.parent_tool_use_id) return null;
      const event = isRecord(p.event) ? p.event : null;
      if (!event || event.type !== "content_block_delta") return null;
      const delta = isRecord(event.delta) ? event.delta : null;
      if (!delta) return null;
      if (delta.type === "text_delta") {
        const text = typeof delta.text === "string" ? delta.text : "";
        if (!text) return null;
        return {
          type: "text",
          payload: { phase: "delta", delta: text },
          turnId,
          // Deltas are display-only: the complete assistant message that follows
          // is what counts toward the turn's final text.
          agentText: null,
          turnCompleted: null,
          ephemeral: true,
        };
      }
      if (delta.type === "thinking_delta") {
        const thinking = typeof delta.thinking === "string" ? delta.thinking : "";
        if (!thinking) return null;
        return {
          type: "thinking",
          payload: { text: thinking, delta: true },
          turnId,
          agentText: null,
          turnCompleted: null,
          ephemeral: true,
        };
      }
      return null;
    }

    if (method === "claude/tool_progress") {
      const toolUseId = typeof p.tool_use_id === "string" ? p.tool_use_id : "";
      if (!toolUseId) return null;
      const elapsed = finiteCount(p.elapsed_time_seconds);
      return {
        type: "tool",
        payload: {
          phase: "progress",
          toolUseId,
          ...(typeof p.tool_name === "string" && p.tool_name ? { name: p.tool_name.slice(0, 120) } : {}),
          ...(elapsed !== undefined ? { elapsedSeconds: elapsed } : {}),
          ...(typeof p.task_id === "string" && p.task_id ? { taskId: p.task_id } : {}),
        },
        turnId,
        agentText: null,
        turnCompleted: null,
        ephemeral: true,
      };
    }

    if (method === "claude/system") {
      const subtype = typeof p.subtype === "string" ? p.subtype : "";
      if (subtype === "api_retry") {
        const attempt = typeof p.attempt === "number" ? p.attempt : null;
        const maxRetries = typeof p.max_retries === "number" ? p.max_retries : null;
        const errStatus = typeof p.error_status === "number" ? p.error_status : null;
        const errLabel = typeof p.error === "string" ? p.error : "retry";
        const delayMs = typeof p.retry_delay_ms === "number" ? p.retry_delay_ms : null;
        // Transient by nature: the retried turn's own result is the record.
        return {
          type: "status",
          payload: {
            phase: "api_retry",
            text: `上游 API 暂不可用 (${errStatus ?? errLabel})，正在重试${attempt && maxRetries ? ` (${attempt}/${maxRetries})` : ""}...`,
            attempt,
            maxRetries,
            errorStatus: errStatus,
            ...(delayMs !== null ? { retryDelayMs: delayMs } : {}),
          },
          turnId,
          agentText: null,
          turnCompleted: null,
          ephemeral: true,
        };
      }
      if (
        subtype === "hook_started" ||
        subtype === "hook_progress" ||
        subtype === "hook_response"
      ) {
        const hookId = typeof p.hook_id === "string" ? p.hook_id : "";
        const hookName = trimCap(p.hook_name, 120) ?? "";
        const hookEvent = trimCap(p.hook_event, 64) ?? "";
        if (!hookId && !hookName) return null;
        const payload: Record<string, unknown> = {
          phase: "hook",
          hookPhase: subtype === "hook_started" ? "started" : subtype === "hook_progress" ? "progress" : "completed",
          ...(hookId ? { hookId } : {}),
          ...(hookName ? { hookName } : {}),
          ...(hookEvent ? { hookEvent } : {}),
        };
        if (subtype === "hook_response") {
          payload.outcome = typeof p.outcome === "string" ? p.outcome : "success";
          const output = trimCap(p.output, 600);
          if (output) payload.text = output;
        } else if (subtype === "hook_progress") {
          const out = trimCap(p.output, 600);
          if (out) payload.text = out;
        }
        return {
          type: "status",
          payload,
          turnId,
          agentText: null,
          turnCompleted: null,
          ephemeral: true,
        };
      }
      if (subtype === "memory_recall") {
        const memories = Array.isArray(p.memories) ? p.memories : [];
        return {
          type: "status",
          payload: {
            phase: "memory_recall",
            count: memories.length,
            mode: p.mode === "synthesize" ? "synthesize" : "select",
          },
          turnId,
          agentText: null,
          turnCompleted: null,
          ephemeral: true,
        };
      }
      if (subtype === "files_persisted") {
        const files = Array.isArray(p.files) ? p.files : [];
        const failed = Array.isArray(p.failed) ? p.failed : [];
        return {
          type: "status",
          payload: {
            phase: "files_persisted",
            count: files.length,
            ...(failed.length > 0 ? { failedCount: failed.length } : {}),
          },
          turnId,
          agentText: null,
          turnCompleted: null,
          ephemeral: true,
        };
      }
      if (subtype === "model_refusal_fallback" || subtype === "model_refusal_no_fallback") {
        const from = trimCap(p.original_model ?? p.model, 128) ?? "";
        const to = trimCap(p.fallback_model, 128) ?? "";
        const noFallback = subtype === "model_refusal_no_fallback";
        return {
          type: "status",
          payload: {
            phase: "model_notice",
            noticeType: noFallback ? "refusal_no_fallback" : "refusal_fallback",
            text: noFallback
              ? from
                ? `模型 ${from} 拒绝响应且无可用回退模型`
                : "模型拒绝响应且无可用回退模型"
              : from && to
                ? `模型 ${from} 触发拒绝回退，已切换到 ${to}`
                : "模型已自动回退",
            ...(from ? { fromModel: from } : {}),
            ...(to ? { toModel: to } : {}),
          },
          turnId,
          agentText: null,
          turnCompleted: null,
          ephemeral: true,
        };
      }
      if (subtype === "elicitation_complete") {
        const elicitationId = trimCap(p.elicitation_id, 256);
        return {
          type: "status",
          payload: {
            phase: "elicitation_complete",
            serverName: trimCap(p.mcp_server_name, 128) ?? "",
            ...(elicitationId ? { elicitationId } : {}),
          },
          turnId,
          agentText: null,
          turnCompleted: null,
          ephemeral: true,
        };
      }
      if (subtype === "status" && typeof p.status === "string" && p.status.trim()) {
        return {
          type: "status",
          payload: {
            phase: p.status.trim(),
            text: p.status === "compacting" ? "正在压缩上下文..." : p.status.trim(),
          },
          turnId,
          agentText: null,
          turnCompleted: null,
        };
      }
      if (subtype === "compact_boundary") {
        return {
          type: "status",
          payload: {
            phase: "compacted",
            text: "上下文已完成压缩",
          },
          turnId,
          agentText: null,
          turnCompleted: null,
        };
      }
      if (
        subtype === "task_started" ||
        subtype === "task_progress" ||
        subtype === "task_notification" ||
        subtype === "task_updated"
      ) {
        return taskEvent(p, subtype, turnId);
      }
      if (subtype === "commands_changed") {
        const count = Array.isArray(p.commands) ? p.commands.length : 0;
        return {
          type: "status",
          payload: { phase: "commands_changed", count },
          turnId,
          agentText: null,
          turnCompleted: null,
          ephemeral: true,
        };
      }
      if (subtype === "background_tasks_changed") {
        const rawTasks = Array.isArray(p.tasks) ? p.tasks : [];
        const tasks = rawTasks
          .filter(
            (t): t is Record<string, unknown> =>
              isRecord(t) && t.ambient !== true && typeof t.task_id === "string" && t.task_id.length > 0,
          )
          .slice(0, 64)
          .map((t) => ({
            taskId: String(t.task_id).slice(0, 128),
            taskType: typeof t.task_type === "string" ? t.task_type.slice(0, 64) : "background",
            description: trimCap(t.description, 500) ?? "",
            ...(typeof t.subagent_type === "string" && t.subagent_type
              ? { subagentType: t.subagent_type.slice(0, 120) }
              : {}),
            ...(typeof t.parent_task_id === "string" && t.parent_task_id
              ? { parentTaskId: t.parent_task_id.slice(0, 128) }
              : {}),
          }));
        return {
          type: "status",
          payload: { phase: "background_tasks_changed", tasks },
          turnId,
          agentText: null,
          turnCompleted: null,
          ephemeral: true,
        };
      }
      if (subtype === "session_state_changed" && typeof p.state === "string" && p.state) {
        return {
          type: "status",
          payload: { phase: "session_state", state: p.state.slice(0, 32) },
          turnId,
          agentText: null,
          turnCompleted: null,
          ephemeral: true,
        };
      }
      if (subtype === "permission_denied") {
        const toolName = trimCap(p.tool_name, 120) ?? "tool";
        const reason = trimCap(p.decision_reason ?? p.message, 400);
        const reasonType = trimCap(p.decision_reason_type, 64);
        return {
          type: "status",
          payload: {
            phase: "permission_denied",
            toolName,
            ...(typeof p.tool_use_id === "string" ? { toolUseId: p.tool_use_id } : {}),
            ...(reasonType ? { decisionReasonType: reasonType } : {}),
            text: reason ? `${toolName} 被拒绝：${reason}` : `${toolName} 权限被拒绝`,
          },
          turnId,
          agentText: null,
          turnCompleted: null,
          ephemeral: true,
        };
      }
      if (subtype === "informational") {
        const content = trimCap(p.content, 600);
        if (!content) return null;
        return {
          type: "status",
          payload: {
            phase: "runtime_notice",
            level: typeof p.level === "string" ? p.level.slice(0, 32) : "info",
            ...(p.prevent_continuation === true ? { preventContinuation: true } : {}),
            text: content,
          },
          turnId,
          agentText: null,
          turnCompleted: null,
          ephemeral: true,
        };
      }
      if (subtype === "local_command_output") {
        const content = trimCap(p.content, 1200);
        if (!content) return null;
        return {
          type: "status",
          payload: { phase: "local_command_output", text: content },
          turnId,
          agentText: null,
          turnCompleted: null,
          ephemeral: true,
        };
      }
      if (subtype === "notification") {
        const text = trimCap(p.text, 600);
        if (!text) return null;
        return {
          type: "status",
          payload: {
            phase: "runtime_notice",
            priority: typeof p.priority === "string" ? p.priority.slice(0, 32) : "medium",
            text,
          },
          turnId,
          agentText: null,
          turnCompleted: null,
          ephemeral: true,
        };
      }
      if (subtype === "session_writes_lost") {
        const errorCode = trimCap(p.error_code, 32) ?? "ENOSPC";
        const lost = Array.isArray(p.lost)
          ? p.lost.filter((v): v is string => typeof v === "string").slice(0, 8)
          : [];
        return {
          type: "status",
          payload: {
            phase: "session_writes_lost",
            errorCode,
            lost,
            text: `磁盘空间或配额不足 (${errorCode})，部分会话记录未保存`,
          },
          turnId,
          agentText: null,
          turnCompleted: null,
          ephemeral: true,
        };
      }
      if (subtype === "thinking_tokens") {
        const estimated = finiteCount(p.estimated_tokens);
        const delta = finiteCount(p.estimated_tokens_delta);
        if (estimated === undefined && delta === undefined) return null;
        return {
          type: "status",
          payload: {
            phase: "thinking_tokens",
            ...(estimated !== undefined ? { estimatedTokens: estimated } : {}),
            ...(delta !== undefined ? { estimatedTokensDelta: delta } : {}),
          },
          turnId,
          agentText: null,
          turnCompleted: null,
          ephemeral: true,
        };
      }
      return null;
    }

    return null;
  },
};
