import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type {
  AgentDefinition as ClaudeAgentDefinition,
  ElicitationResult,
  Options as ClaudeSdkOptions,
  PermissionResult,
  Query as ClaudeSdkQuery,
  SDKMessage,
  SDKUserMessage,
  SdkBeta,
  SlashCommand,
  UserDialogResult,
} from "@anthropic-ai/claude-agent-sdk" with { "resolution-mode": "import" };
import {
  splitModelEffort,
  type CliModelOption,
  type RuntimeAgentInfo,
  type RuntimeMcpPermissionMode,
  type RuntimeMcpResourceContent,
  type RuntimeMcpServerConfig,
  type RuntimeMcpServerState,
  type RuntimeMcpServerStatus,
  type ThreadContextUsage,
} from "@conflux/shared";
import { nowIso } from "../db.js";
import type {
  ManagedConnection,
  ManagedLaunchConfig,
  ManagedProcessLike,
  TurnAttachment,
} from "../managed/adapter.js";
import type { TunableClaudeSdkOptions } from "./adapter.js";
import { parseClaudeSdkModelList, type ClaudeSdkModelItem } from "../cli-probe.js";
import { RpcClosedError, type RpcHandlers } from "../managed-codex/rpc.js";
import { getToolRegistry } from "../tools.js";
import { logger } from "../../log.js";
import { claimPrewarmedClaude } from "./prewarm.js";
import {
  CONFLUX_SDK_MCP_SERVER_NAME,
  createConfluxSdkMcpServer,
} from "./sdk-mcp-bridge.js";
import {
  contextUsageFromResult,
  contextUsageFromSdkQuery,
  contextUsageFromStreamEvent,
} from "./usage.js";
import { readAttachmentBase64 } from "../threads/attachments.js";

/**
 * Official `@anthropic-ai/claude-agent-sdk` bridge implementing Conflux's
 * ManagedConnection & ManagedProcessLike contracts.
 *
 * Reuses the user's local Claude CLI authentication (via `settingSources` and
 * `pathToClaudeCodeExecutable`) with zero separate API key requirement, while
 * exposing native `canUseTool` (for `AskUserQuestion` & tool approvals),
 * `interrupt()`, `setModel()`, and `supportedCommands()`.
 */

export type ClaudeSdkQueryFn = (params: {
  prompt: string | AsyncIterable<SDKUserMessage>;
  options?: ClaudeSdkOptions;
}) => ClaudeSdkQuery;

type ClaudeContentBlock = Exclude<SDKUserMessage["message"]["content"], string>[number];

/** Upper bound for control calls that should answer promptly; a hung CLI must not wedge a route. */
const SDK_CALL_TIMEOUT_MS = 8_000;
/** Reconnecting an MCP server spawns its process, so it legitimately takes longer. */
const MCP_RECONNECT_TIMEOUT_MS = 30_000;
/** Rewind anchors kept per session; the checkpoint list shown to users is far shorter. */
const TURN_ID_CACHE_LIMIT = 500;

const MCP_SERVER_STATES: ReadonlySet<string> = new Set([
  "connected",
  "failed",
  "needs-auth",
  "pending",
  "disabled",
]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function cappedText(v: unknown, cap: number): string | undefined {
  return typeof v === "string" && v.trim() ? v.slice(0, cap) : undefined;
}

/**
 * Project the SDK's MCP status onto the shared wire shape. The SDK entry also
 * carries the server `config`, which can embed env vars with credentials, so
 * only connection facts are copied out — never the configuration itself.
 */
export function normalizeMcpStatus(list: unknown): RuntimeMcpServerStatus[] {
  if (!Array.isArray(list)) return [];
  const out: RuntimeMcpServerStatus[] = [];
  for (const raw of list) {
    if (!isRecord(raw)) continue;
    const name = cappedText(raw.name, 128);
    if (!name) continue;
    const status = (MCP_SERVER_STATES.has(String(raw.status)) ? raw.status : "pending") as RuntimeMcpServerState;
    const serverInfo = isRecord(raw.serverInfo) ? raw.serverInfo : null;
    const tools = Array.isArray(raw.tools)
      ? raw.tools
          .filter(isRecord)
          .map((t) => cappedText(t.name, 128))
          .filter((n): n is string => n !== undefined)
          .slice(0, 200)
      : undefined;
    out.push({
      name,
      status,
      ...(cappedText(raw.error, 500) ? { error: cappedText(raw.error, 500) } : {}),
      ...(cappedText(raw.scope, 64) ? { scope: cappedText(raw.scope, 64) } : {}),
      ...(cappedText(raw.source, 64) ? { source: cappedText(raw.source, 64) } : {}),
      server_version: cappedText(serverInfo?.version, 64) ?? null,
      ...(tools && tools.length > 0 ? { tools } : {}),
    });
  }
  return out;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

/** Project the SDK's `supportedAgents()` list onto the shared wire shape. */
export function normalizeAgentInfo(list: unknown): RuntimeAgentInfo[] {
  if (!Array.isArray(list)) return [];
  const out: RuntimeAgentInfo[] = [];
  for (const raw of list) {
    if (!isRecord(raw)) continue;
    const name = cappedText(raw.name, 128);
    if (!name) continue;
    out.push({
      name,
      ...(cappedText(raw.description, 500) ? { description: cappedText(raw.description, 500) } : {}),
      ...(cappedText(raw.model, 128) ? { model: cappedText(raw.model, 128) } : {}),
    });
  }
  return out;
}

/** Longest resource text/blob carried per item: resources are display payloads, not file transfers. */
const MCP_RESOURCE_TEXT_CAP = 64 * 1024;
const MCP_RESOURCE_BLOB_CAP = 256 * 1024;

/** Project a resource-read response, dropping credentials-shaped metadata and capping payloads. */
export function normalizeMcpResource(res: unknown): RuntimeMcpResourceContent[] {
  const rec = isRecord(res) ? res : {};
  const rawContents = Array.isArray(rec.contents) ? rec.contents : [];
  const out: RuntimeMcpResourceContent[] = [];
  for (const item of rawContents.slice(0, 50)) {
    if (!isRecord(item)) continue;
    const uri = cappedText(item.uri, 2048);
    if (!uri) continue;
    const text = cappedText(item.text, MCP_RESOURCE_TEXT_CAP);
    const blob = cappedText(item.blob, MCP_RESOURCE_BLOB_CAP);
    out.push({
      uri,
      ...(cappedText(item.mimeType, 128) ? { mime_type: cappedText(item.mimeType, 128) } : {}),
      ...(text ? { text } : {}),
      // An empty string is a legitimate empty resource; only absent stays absent.
      ...(typeof item.text === "string" && !text ? { text: "" } : {}),
      ...(blob ? { blob } : {}),
    });
  }
  return out;
}

/**
 * Validate an inbound dynamic MCP server config and project it onto the SDK's
 * `McpServerConfig` shape. Unknown keys are dropped so a request can never
 * smuggle arbitrary options into the CLI's server launcher.
 */
/** Explicit allowlist of non-privileged session settings accepted by `applyFlagSettings`. */
export const SAFE_FLAG_SETTINGS_KEYS = new Set([
  "outputStyle",
  "effortLevel",
  "fastMode",
  "model",
  "language",
  "alwaysThinkingEnabled",
  "thinkingDisplay",
  "showTurnDuration",
  "spinnerTipsEnabled",
]);

/**
 * Filter/validate flag settings against the safe allowlist so a caller can
 * never smuggle executable helpers (`apiKeyHelper`, `processWrapper`), `hooks`,
 * `permissions`, `sandbox`, or `env` overrides into a live Claude session.
 */
export function sanitizeFlagSettings(
  raw: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const entries = Object.entries(raw);
  if (entries.length === 0) {
    throw Object.assign(new Error("settings 不能为空"), { statusCode: 400 });
  }
  for (const [key, val] of entries.slice(0, 32)) {
    if (!SAFE_FLAG_SETTINGS_KEYS.has(key)) {
      throw Object.assign(new Error(`不允许通过 flag-settings 修改敏感或未知配置项：${key}`), {
        statusCode: 400,
      });
    }
    if (
      val !== null &&
      typeof val !== "string" &&
      typeof val !== "boolean" &&
      typeof val !== "number"
    ) {
      throw Object.assign(new Error(`配置项 ${key} 的值必须为标量或 null`), { statusCode: 400 });
    }
    out[key] = val;
  }
  return { ...out };
}

const DANGEROUS_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** Sanitize MCP elicitation content into a clean primitive/string[] record. */
export function sanitizeElicitationContent(
  raw: Record<string, unknown>,
): Record<string, string | number | boolean | string[]> {
  const out: Record<string, string | number | boolean | string[]> = {};
  for (const [key, value] of Object.entries(raw).slice(0, 128)) {
    if (!key || key.length > 256 || DANGEROUS_OBJECT_KEYS.has(key)) continue;
    if (typeof value === "string") {
      out[key] = value.slice(0, 16 * 1024);
    } else if (typeof value === "number" && Number.isFinite(value)) {
      out[key] = value;
    } else if (typeof value === "boolean") {
      out[key] = value;
    } else if (Array.isArray(value)) {
      out[key] = value
        .filter((v): v is string => typeof v === "string")
        .slice(0, 128)
        .map((v) => v.slice(0, 4096));
    }
  }
  return out;
}

export function toSdkMcpServerConfig(
  config: RuntimeMcpServerConfig,
): NonNullable<ClaudeSdkOptions["mcpServers"]>[string] | null {
  if (!isRecord(config)) return null;
  const type = config.type === "sse" || config.type === "http" ? config.type : "stdio";
  if (type === "stdio") {
    const command = typeof config.command === "string" ? config.command.trim() : "";
    if (!command || command.length > 512) return null;
    const args = Array.isArray(config.args)
      ? config.args.filter((a): a is string => typeof a === "string" && a.length <= 4096).slice(0, 128)
      : [];
    const env: Record<string, string> = {};
    if (isRecord(config.env)) {
      for (const [k, v] of Object.entries(config.env).slice(0, 64)) {
        if (typeof v === "string" && k.length > 0 && k.length <= 256 && v.length <= 16 * 1024) {
          env[k] = v;
        }
      }
    }
    return { type: "stdio", command, args, ...(Object.keys(env).length > 0 ? { env } : {}) };
  }
  const url = typeof config.url === "string" ? config.url.trim() : "";
  if (!url || !/^https?:\/\//i.test(url) || url.length > 2048) return null;
  const headers: Record<string, string> = {};
  if (isRecord(config.headers)) {
    for (const [k, v] of Object.entries(config.headers).slice(0, 64)) {
      if (typeof v === "string" && k.length > 0 && k.length <= 256 && v.length <= 16 * 1024) {
        headers[k] = v;
      }
    }
  }
  return { type, url, ...(Object.keys(headers).length > 0 ? { headers } : {}) };
}

/**
 * Multi-block user content: validated images first, then the text. A text-only
 * turn keeps the plain string form so existing transcripts stay byte-identical.
 */
export function buildClaudeUserContent(
  text: string,
  attachments: TurnAttachment[],
): SDKUserMessage["message"]["content"] {
  if (attachments.length === 0) return text;
  const blocks: ClaudeContentBlock[] = attachments.map(
    (att): ClaudeContentBlock => ({
      type: "image",
      source: {
        type: "base64",
        media_type: att.mime_type,
        data: readAttachmentBase64(att),
      },
    }),
  );
  blocks.push({ type: "text", text });
  return blocks;
}

interface PendingToolApproval {
  originalInput: Record<string, unknown>;
  resolve: (result: PermissionResult) => void;
}

/**
 * One MCP elicitation suspended on a host-managed promise. The SDK's
 * `onElicitation` callback stays pending until the host answers through
 * `respond()` (or the abort signal / session teardown cancels it).
 */
interface PendingElicitation {
  resolve: (result: ElicitationResult) => void;
}

class AsyncMessageChannel<T> implements AsyncIterable<T> {
  private queue: T[] = [];
  private waiters: Array<(res: IteratorResult<T>) => void> = [];
  private closed = false;

  push(item: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: item, done: false });
    } else {
      this.queue.push(item);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length > 0) {
      this.waiters.shift()!({ value: undefined as unknown as T, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (this.queue.length > 0) {
          return Promise.resolve({ value: this.queue.shift()!, done: false });
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined as unknown as T, done: true });
        }
        return new Promise((resolve) => {
          this.waiters.push(resolve);
        });
      },
    };
  }
}

export function normalizeClaudeAnswers(
  answers: Record<string, string | string[]> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!answers) return out;
  for (const [key, val] of Object.entries(answers)) {
    if (Array.isArray(val)) {
      out[key] = val.map(String).filter(Boolean).join(", ");
    } else if (typeof val === "string") {
      out[key] = val;
    }
  }
  return out;
}

/**
 * Split a mixed-block `assistant` message (e.g. `[thinking, text, tool_use]`)
 * into ordered per-category frames so `claudeAdapter.normalizeNotification`
 * preserves every thinking, text, and tool block instead of dropping trailing
 * categories when text is present. Single-category and subagent messages stay
 * untouched as a single frame.
 */
export function splitAssistantNotificationFrames(
  rec: Record<string, unknown>,
  turnId: string | null,
): Array<Record<string, unknown>> {
  if (typeof rec.parent_tool_use_id === "string" && rec.parent_tool_use_id) {
    return [{ ...rec, turnId }];
  }
  const message = isRecord(rec.message) ? rec.message : null;
  const blocks = Array.isArray(message?.content) ? (message.content as unknown[]) : null;
  if (!message || !blocks || blocks.length <= 1) {
    return [{ ...rec, turnId }];
  }
  const thoughts: unknown[] = [];
  const texts: unknown[] = [];
  const tools: unknown[] = [];
  for (const b of blocks) {
    if (!isRecord(b)) continue;
    if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim()) {
      thoughts.push(b);
    } else if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
      texts.push(b);
    } else if (b.type === "tool_use" && typeof b.name === "string") {
      tools.push(b);
    }
  }
  const groups = [thoughts, texts, tools].filter((g) => g.length > 0);
  if (groups.length <= 1) {
    return [{ ...rec, turnId }];
  }
  return groups.map((group) => ({
    ...rec,
    message: { ...message, content: group },
    turnId,
  }));
}

let sdkGenCounter = 0;

function readMcpServersFromConfig(configPath?: string | null): ClaudeSdkOptions["mcpServers"] | undefined {
  if (!configPath) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(configPath, "utf8")) as {
      mcpServers?: ClaudeSdkOptions["mcpServers"];
    };
    return parsed?.mcpServers;
  } catch {
    return undefined;
  }
}

export class ClaudeSdkConnection implements ManagedConnection {
  readonly generation = ++sdkGenCounter;

  private readonly launch: ManagedLaunchConfig;
  private readonly handlers: RpcHandlers;
  private readonly queryLoader: () => Promise<ClaudeSdkQueryFn>;
  private readonly usesDefaultSdk: boolean;
  private readonly inputChannel = new AsyncMessageChannel<SDKUserMessage>();

  private sdkQuery: ClaudeSdkQuery | null = null;
  private closed = false;
  private seq = 0;
  private observedSessionId: string | null;
  private observedModel: string | null = null;
  private activeTurnId: string | null = null;
  private interruptRequested = false;
  private cachedCommands: SlashCommand[] = [];
  private cachedModels: string[] = [];
  private cachedModelOptions: CliModelOption[] = [];
  private stderrChunks: string[] = [];
  private pendingApprovals = new Map<string, PendingToolApproval>();
  private pendingElicitations = new Map<string, PendingElicitation>();
  private pendingDialogs = new Map<
    string,
    { dialogKind: string; resolve: (result: UserDialogResult) => void }
  >();
  /** Latest context usage seen on result / stream frames; answers `session/contextUsage` when the CLI cannot. */
  private contextUsage: ThreadContextUsage | null = null;
  /** True once this turn's main loop streamed per-request usage (message_start / message_delta). */
  private sawStreamUsageInTurn = false;
  /** Runtime-assigned user message uuid per turn, the anchor `rewindFiles` needs. */
  private userMessageByTurn = new Map<string, string>();
  /** Teardown callback of the in-process SDK MCP tool bridge, when attached. */
  private disposeSdkToolBridge: (() => void) | null = null;

  private resolveExited!: (res: { code: number | null; signal: NodeJS.Signals | null }) => void;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;

  constructor(
    launch: ManagedLaunchConfig,
    handlers: RpcHandlers = {},
    queryLoader?: () => Promise<ClaudeSdkQueryFn>,
  ) {
    this.launch = launch;
    this.handlers = handlers;
    this.observedSessionId = launch.sdkOptions?.resumeSessionId ?? null;
    this.usesDefaultSdk = queryLoader === undefined;
    this.queryLoader =
      queryLoader ??
      (async () => {
        const mod = await import("@anthropic-ai/claude-agent-sdk");
        return mod.query as ClaudeSdkQueryFn;
      });
    this.exited = new Promise((resolve) => {
      this.resolveExited = resolve;
    });
  }

  stderrTail(): string {
    return this.stderrChunks.join("");
  }

  /**
   * Merge the in-process Conflux ToolRegistry bridge (`conflux_sdk_tools`,
   * created via `createSdkMcpServer`) into the session's MCP server map so
   * `enabled && expose_to_mcp` tools are callable without an external MCP hop.
   * A user-defined server of the same name always wins, and any bridge failure
   * only logs a warning — session startup must never break on the bridge.
   */
  private async mergeInProcessToolBridge(
    mcpServers: ClaudeSdkOptions["mcpServers"],
  ): Promise<ClaudeSdkOptions["mcpServers"]> {
    if (this.launch.sdkOptions?.disableInProcessTools === true) return mcpServers;
    const registry = getToolRegistry();
    if (!registry) return mcpServers;
    const merged: NonNullable<ClaudeSdkOptions["mcpServers"]> = { ...(mcpServers ?? {}) };
    if (merged[CONFLUX_SDK_MCP_SERVER_NAME]) return mcpServers;
    try {
      const { config, dispose } = await createConfluxSdkMcpServer(registry, () =>
        this.launch.sdkOptions?.confluxThreadId ?? this.observedSessionId ?? "claude-sdk",
      );
      if (this.closed) {
        dispose();
        return mcpServers;
      }
      this.teardownToolBridge();
      merged[CONFLUX_SDK_MCP_SERVER_NAME] = config;
      this.disposeSdkToolBridge = dispose;
      return merged;
    } catch (err) {
      logger.warn({ err }, "claude sdk: failed to attach in-process tool bridge");
      return mcpServers;
    }
  }

  /** Detach the in-process tool bridge's registry listeners (idempotent). */
  private teardownToolBridge(): void {
    const dispose = this.disposeSdkToolBridge;
    this.disposeSdkToolBridge = null;
    try {
      dispose?.();
    } catch {
      // ignore teardown errors
    }
  }

  private async ensureQueryStarted(): Promise<ClaudeSdkQuery> {
    if (this.sdkQuery) return this.sdkQuery;
    const queryFn = await this.queryLoader();
    const mcpServers = await this.mergeInProcessToolBridge(
      readMcpServersFromConfig(this.launch.sdkOptions?.mcpConfigPath),
    );
    // Persisted tuning edited while the session was stopped: the thinking
    // budget seeds the SDK option; fast mode / output style ride the initial
    // flag-settings overlay so they are in force before the first prompt.
    const tuning = this.launch.sdkOptions as TunableClaudeSdkOptions | undefined;
    const initialSettings: Record<string, unknown> = {
      ...(tuning?.fastMode != null ? { fastMode: tuning.fastMode } : {}),
      ...(tuning?.outputStyle ? { outputStyle: tuning.outputStyle } : {}),
    };

    const options: ClaudeSdkOptions = {
      cwd: this.launch.cwd,
      env: this.launch.env,
      settingSources: ["user", "project", "local"],
      // Token-level text/thinking deltas for live streaming; the complete
      // assistant message still follows and stays the durable record.
      includePartialMessages: true,
      // Lets `rewindFiles` restore files to the state at a user message.
      enableFileCheckpointing: true,
      ...(this.launch.executable ? { pathToClaudeCodeExecutable: this.launch.executable } : {}),
      ...(this.launch.sdkOptions?.model ? { model: this.launch.sdkOptions.model } : {}),
      ...(this.launch.sdkOptions?.effort
        ? { effort: this.launch.sdkOptions.effort as ClaudeSdkOptions["effort"] }
        : {}),
      ...(this.launch.sdkOptions?.resumeSessionId
        ? { resume: this.launch.sdkOptions.resumeSessionId }
        : {}),
      ...(this.launch.sdkOptions?.resumeSessionAt
        ? { resumeSessionAt: this.launch.sdkOptions.resumeSessionAt }
        : {}),
      ...(this.launch.sdkOptions?.agent
        ? { agent: this.launch.sdkOptions.agent }
        : {}),
      ...(this.launch.sdkOptions?.agents && Object.keys(this.launch.sdkOptions.agents).length > 0
        ? {
            agents: Object.fromEntries(
              Object.entries(this.launch.sdkOptions.agents).map(([name, def]) => [
                name,
                {
                  description: def.description,
                  prompt: def.prompt,
                  ...(Array.isArray(def.tools) ? { tools: def.tools.slice(0, 256) } : {}),
                  ...(def.model ? { model: def.model } : {}),
                } satisfies ClaudeAgentDefinition,
              ]),
            ) as ClaudeSdkOptions["agents"],
          }
        : {}),
      // One-line present-tense digests for running subagents (task_progress summaries).
      agentProgressSummaries: true,
      // Forward subagent assistant messages so Conflux can surface live subagent digests (B4).
      forwardSubagentText: true,
      // Conflux renders per-task stop controls wired to stopTask, so interrupting
      // the main turn should spare running background agents (B4).
      perTaskStopAffordance: true,
      // Predicted next prompt after each turn; surfaces as an ephemeral frame.
      promptSuggestions: true,
      // Hook lifecycle / observability frames (hook_started, hook_response, ...).
      includeHookEvents: true,
      ...(this.launch.sdkOptions?.betas && this.launch.sdkOptions.betas.length > 0
        ? { betas: this.launch.sdkOptions.betas as SdkBeta[] }
        : {}),
      ...(this.launch.sdkOptions?.allowedTools && this.launch.sdkOptions.allowedTools.length > 0
        ? { allowedTools: this.launch.sdkOptions.allowedTools.slice(0, 128) }
        : {}),
      ...(this.launch.sdkOptions?.disallowedTools && this.launch.sdkOptions.disallowedTools.length > 0
        ? { disallowedTools: this.launch.sdkOptions.disallowedTools.slice(0, 128) }
        : {}),
      ...(typeof this.launch.sdkOptions?.taskBudgetTokens === "number" &&
      this.launch.sdkOptions.taskBudgetTokens > 0
        ? { taskBudget: { total: Math.floor(this.launch.sdkOptions.taskBudgetTokens) } }
        : {}),
      ...(this.launch.sdkOptions?.planModeInstructions
        ? { planModeInstructions: this.launch.sdkOptions.planModeInstructions }
        : {}),
      ...(this.launch.sdkOptions?.title ? { title: this.launch.sdkOptions.title.slice(0, 120) } : {}),
      ...(this.launch.sdkOptions?.pluginDirs && this.launch.sdkOptions.pluginDirs.length > 0
        ? {
            plugins: this.launch.sdkOptions.pluginDirs
              .slice(0, 16)
              .map((path) => ({ type: "local" as const, path })),
          }
        : {}),
      ...(this.launch.sdkOptions?.skills && this.launch.sdkOptions.skills.length > 0
        ? { skills: this.launch.sdkOptions.skills.slice(0, 64) }
        : {}),
      supportedDialogKinds: ["refusal_fallback_prompt"],
      onUserDialog: async (request, opts): Promise<UserDialogResult> => {
        if (this.closed) return { behavior: "cancelled" };
        const dialogKind = typeof request.dialogKind === "string" ? request.dialogKind.slice(0, 128) : "";
        if (dialogKind !== "refusal_fallback_prompt") {
          return { behavior: "cancelled" };
        }
        const reqId = `cfx_sdk_dlg_${++this.seq}_${randomUUID().slice(0, 8)}`;
        const payload =
          request.payload && typeof request.payload === "object" && !Array.isArray(request.payload)
            ? request.payload
            : {};
        return new Promise<UserDialogResult>((resolve) => {
          const onAbort = () => {
            if (this.pendingDialogs.delete(reqId)) {
              resolve({ behavior: "cancelled" });
            }
          };
          opts.signal?.addEventListener("abort", onAbort, { once: true });
          this.pendingDialogs.set(reqId, {
            dialogKind,
            resolve: (res) => {
              opts.signal?.removeEventListener("abort", onAbort);
              resolve(res);
            },
          });
          this.handlers.onServerRequest?.(reqId, "claude/user_dialog", {
            dialogKind,
            payload,
            ...(typeof request.toolUseID === "string" ? { toolUseId: request.toolUseID } : {}),
            threadId: this.observedSessionId ?? undefined,
            turnId: this.activeTurnId ?? undefined,
          });
        });
      },
      // Session guardrails from the thread's persisted launch configuration.
      ...(this.launch.sdkOptions?.maxBudgetUsd !== null &&
      this.launch.sdkOptions?.maxBudgetUsd !== undefined
        ? { maxBudgetUsd: this.launch.sdkOptions.maxBudgetUsd }
        : {}),
      ...(this.launch.sdkOptions?.maxTurns ? { maxTurns: this.launch.sdkOptions.maxTurns } : {}),
      ...(this.launch.sdkOptions?.fallbackModel
        ? { fallbackModel: this.launch.sdkOptions.fallbackModel }
        : {}),
      ...(this.launch.sdkOptions?.additionalDirectories &&
      this.launch.sdkOptions.additionalDirectories.length > 0
        ? { additionalDirectories: this.launch.sdkOptions.additionalDirectories.slice(0, 16) }
        : {}),
      ...(this.launch.sdkOptions?.sandboxEnabled === true
        ? { sandbox: { enabled: true } as ClaudeSdkOptions["sandbox"] }
        : {}),
      ...(this.launch.sdkOptions?.thinkingDisplay
        ? {
            // 'highlights' is only honored mid-session (setMaxThinkingTokens);
            // at launch the SDK accepts 'summarized' | 'omitted'.
            thinking: {
              type: "adaptive",
              display:
                this.launch.sdkOptions.thinkingDisplay === "omitted" ? "omitted" : "summarized",
            } as ClaudeSdkOptions["thinking"],
          }
        : {}),
      ...(tuning?.maxThinkingTokens != null && Number.isFinite(tuning.maxThinkingTokens)
        ? { maxThinkingTokens: Math.max(0, Math.floor(tuning.maxThinkingTokens)) }
        : {}),
      ...(Object.keys(initialSettings).length > 0
        ? { settings: initialSettings as ClaudeSdkOptions["settings"] }
        : {}),
      ...(this.launch.sdkOptions?.outputSchema
        ? {
            outputFormat: {
              type: "json_schema" as const,
              schema: this.launch.sdkOptions.outputSchema,
            },
          }
        : {}),
      ...(this.launch.sdkOptions?.permissionMode
        ? {
            permissionMode: this.launch.sdkOptions.permissionMode as ClaudeSdkOptions["permissionMode"],
            ...(this.launch.sdkOptions.permissionMode === "bypassPermissions"
              ? { allowDangerouslySkipPermissions: true }
              : {}),
          }
        : {}),
      ...(this.launch.sdkOptions?.appendSystemPrompt
        ? {
            systemPrompt: {
              type: "preset",
              preset: "claude_code",
              append: this.launch.sdkOptions.appendSystemPrompt,
            },
          }
        : {}),
      ...(mcpServers ? { mcpServers } : {}),
      stderr: (data: string) => {
        this.stderrChunks.push(data);
        if (this.stderrChunks.length > 40) this.stderrChunks.shift();
      },
      canUseTool: async (toolName, input, opts): Promise<PermissionResult> => {
        if (this.closed) {
          return { behavior: "deny", message: "Claude SDK session closed" };
        }
        const reqId = `cfx_sdk_req_${++this.seq}_${randomUUID().slice(0, 8)}`;
        const rawInput =
          input && typeof input === "object" && !Array.isArray(input)
            ? (input as Record<string, unknown>)
            : {};

        return new Promise<PermissionResult>((resolve) => {
          const onAbort = () => {
            if (this.pendingApprovals.delete(reqId)) {
              resolve({ behavior: "deny", message: "Cancelled by signal" });
            }
          };
          opts.signal?.addEventListener("abort", onAbort, { once: true });

          this.pendingApprovals.set(reqId, {
            originalInput: rawInput,
            resolve: (result) => {
              opts.signal?.removeEventListener("abort", onAbort);
              resolve(result);
            },
          });

          this.handlers.onServerRequest?.(reqId, "claude/can_use_tool", {
            subtype: "can_use_tool",
            tool_name: toolName,
            input: rawInput,
            threadId: this.observedSessionId ?? undefined,
            turnId: this.activeTurnId ?? undefined,
          });
        });
      },
      onElicitation: async (request, opts): Promise<ElicitationResult | null> => {
        if (this.closed) return { action: "cancel" };
        const reqId = `cfx_sdk_elic_${++this.seq}_${randomUUID().slice(0, 8)}`;
        const serverName = typeof request.serverName === "string" ? request.serverName.slice(0, 128) : "";
        const message = typeof request.message === "string" ? request.message.slice(0, 2000) : "";
        const mode = request.mode === "url" ? "url" : "form";
        // A URL notice must never smuggle a non-http(s) scheme into the host UI.
        const url =
          mode === "url" && typeof request.url === "string" && /^https?:\/\//i.test(request.url)
            ? request.url.slice(0, 2048)
            : null;

        return new Promise<ElicitationResult>((resolve) => {
          const onAbort = () => {
            if (this.pendingElicitations.delete(reqId)) {
              resolve({ action: "cancel" });
            }
          };
          opts.signal?.addEventListener("abort", onAbort, { once: true });

          this.pendingElicitations.set(reqId, {
            resolve: (result) => {
              opts.signal?.removeEventListener("abort", onAbort);
              resolve(result);
            },
          });

          this.handlers.onServerRequest?.(reqId, "claude/elicitation", {
            subtype: "elicitation",
            serverName,
            message,
            mode,
            ...(typeof request.elicitationId === "string" && request.elicitationId
              ? { elicitationId: request.elicitationId.slice(0, 256) }
              : {}),
            ...(url ? { url } : {}),
            ...(mode === "form" && request.requestedSchema && typeof request.requestedSchema === "object"
              ? { requestedSchema: request.requestedSchema }
              : {}),
            threadId: this.observedSessionId ?? undefined,
            turnId: this.activeTurnId ?? undefined,
          });
        });
      },
    };

    let q: ClaudeSdkQuery;
    try {
      q =
        (this.usesDefaultSdk
          ? claimPrewarmedClaude({ prompt: this.inputChannel, options })
          : null) ?? queryFn({ prompt: this.inputChannel, options });
    } catch (err) {
      this.teardownToolBridge();
      throw err;
    }
    this.sdkQuery = q;
    void this.consumeStream(q);
    return q;
  }

  private async consumeStream(q: ClaudeSdkQuery): Promise<void> {
    try {
      for await (const raw of q) {
        if (this.closed) break;
        this.handleSdkMessage(raw);
      }
      this.finishExit(0, null);
    } catch (err) {
      if (!this.closed) {
        const message = err instanceof Error ? err.message : String(err);
        this.stderrChunks.push(`${message}\n`);
        this.handlers.onProtocolError?.(message);
      }
      this.finishExit(1, null);
    }
  }

  private handleSdkMessage(msg: SDKMessage): void {
    const rec = msg as unknown as Record<string, unknown>;
    if (typeof rec.session_id === "string" && rec.session_id) {
      this.observedSessionId = rec.session_id;
    }

    if (rec.type === "stream_event") {
      // message_start / message_delta carry the request's token counters: the
      // earliest accurate read on context occupancy, published while streaming.
      // Ignore subagent stream events (`parent_tool_use_id != null`) so a
      // subagent's smaller fresh context never overwrites the main session's gauge.
      if (!rec.parent_tool_use_id) {
        const usage = contextUsageFromStreamEvent(rec.event, this.contextUsage, nowIso());
        if (usage) {
          this.contextUsage = usage;
          this.sawStreamUsageInTurn = true;
          this.handlers.onNotification?.("claude/context_usage", { usage, turnId: this.activeTurnId });
        }
      }
      this.handlers.onNotification?.("claude/stream_event", {
        event: rec.event,
        parentToolUseId: rec.parent_tool_use_id ?? null,
        turnId: this.activeTurnId,
      });
      return;
    }

    if (rec.type === "tool_progress") {
      this.handlers.onNotification?.("claude/tool_progress", { ...rec, turnId: this.activeTurnId });
      return;
    }

    if (rec.type === "rate_limit_event") {
      this.handlers.onNotification?.("claude/rate_limit", {
        rate_limit_info: rec.rate_limit_info,
        turnId: this.activeTurnId,
      });
      return;
    }

    if (rec.type === "prompt_suggestion") {
      // Ephemeral by design: the suggestion belongs to the composer's next
      // prompt, never to the persisted timeline.
      const suggestion = typeof rec.suggestion === "string" ? rec.suggestion : "";
      if (suggestion) {
        this.handlers.onNotification?.("claude/prompt_suggestion", {
          suggestion: suggestion.slice(0, 500),
          turnId: this.activeTurnId,
        });
      }
      return;
    }

    if (rec.type === "conversation_reset") {
      if (this.contextUsage) {
        this.contextUsage = {
          ...this.contextUsage,
          total_tokens: 0,
          percent_used: this.contextUsage.context_window ? 0 : null,
          categories: [],
          updated_at: nowIso(),
        };
      }
      this.handlers.onNotification?.("claude/conversation_reset", {
        ...rec,
        turnId: this.activeTurnId,
      });
      return;
    }

    if (rec.type === "auth_status") {
      this.handlers.onNotification?.("claude/auth_status", {
        ...rec,
        turnId: this.activeTurnId,
      });
      return;
    }

    if (rec.type === "tool_use_summary") {
      this.handlers.onNotification?.("claude/tool_use_summary", {
        ...rec,
        turnId: this.activeTurnId,
      });
      return;
    }

    if (rec.type === "system") {
      if (rec.subtype === "init") {
        if (typeof rec.model === "string" && rec.model.trim()) {
          this.observedModel = rec.model.trim();
        }
        if (Array.isArray(rec.slash_commands)) {
          const names = rec.slash_commands.filter((v): v is string => typeof v === "string");
          if (names.length > 0 && this.cachedCommands.length === 0) {
            this.cachedCommands = names.map((name) => ({
              name,
              description: "",
              argumentHint: "",
            }));
          }
        }
      }
      if (rec.subtype === "commands_changed" && Array.isArray(rec.commands)) {
        const next = rec.commands.filter(
          (c): c is SlashCommand =>
            Boolean(c && typeof c === "object" && typeof (c as { name?: unknown }).name === "string"),
        );
        this.cachedCommands = next;
      }
      if (rec.subtype === "compact_boundary" && this.contextUsage) {
        this.contextUsage = { ...this.contextUsage, categories: [], updated_at: nowIso() };
      }
      this.handlers.onNotification?.("claude/system", {
        ...rec,
        turnId: this.activeTurnId,
      });
      return;
    }

    if (rec.type === "assistant") {
      for (const frame of splitAssistantNotificationFrames(rec, this.activeTurnId)) {
        this.handlers.onNotification?.("claude/assistant", frame);
      }
      return;
    }

    if (rec.type === "user") {
      this.handlers.onNotification?.("claude/user", {
        ...rec,
        turnId: this.activeTurnId,
      });
      return;
    }

    if (rec.type === "result") {
      const turnId = this.activeTurnId;
      const interrupted = this.interruptRequested;
      this.activeTurnId = null;
      this.interruptRequested = false;
      // A multi-call result's `usage` is the SUM across the turn's tool loop,
      // not window occupancy: preserve the per-request figures this turn
      // streamed (or a prior real snapshot) instead of spiking the gauge.
      const preserveRequestOccupancy =
        this.sawStreamUsageInTurn ||
        (typeof rec.num_turns === "number" &&
          rec.num_turns > 1 &&
          (this.contextUsage?.total_tokens ?? 0) > 0);
      this.sawStreamUsageInTurn = false;
      const usage = contextUsageFromResult(rec, this.contextUsage, this.observedModel, nowIso(), {
        preserveRequestOccupancy,
      });
      if (usage) this.contextUsage = usage;
      this.handlers.onNotification?.("claude/result", {
        ...rec,
        turnId,
        interrupted,
        ...(usage ? { context_usage: usage } : {}),
      });
    }
  }

  /**
   * Invoke a control method on the live query. Older CLIs and early SDK builds
   * lack some of them: a missing method rejects with `SDK_UNSUPPORTED` instead
   * of throwing a TypeError, so callers can degrade to their fallback.
   */
  private callSdk<T>(
    name: string,
    fn: (query: ClaudeSdkQuery) => Promise<T>,
    timeoutMs = SDK_CALL_TIMEOUT_MS,
  ): Promise<T> {
    const query = this.sdkQuery;
    const method = query ? (query as unknown as Record<string, unknown>)[name] : undefined;
    if (typeof method !== "function") {
      return Promise.reject(
        Object.assign(new Error(`claude sdk does not support ${name}`), {
          code: "SDK_UNSUPPORTED",
        }),
      );
    }
    return withTimeout(
      Promise.resolve().then(() => fn(query as ClaudeSdkQuery)),
      timeoutMs,
      name,
    );
  }

  private finishExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (!this.closed) {
      this.closed = true;
      this.inputChannel.close();
      this.teardownToolBridge();
      for (const [, pending] of this.pendingApprovals) {
        pending.resolve({ behavior: "deny", message: "Claude SDK session ended" });
      }
      this.pendingApprovals.clear();
      for (const [, pending] of this.pendingElicitations) {
        pending.resolve({ action: "cancel" });
      }
      this.pendingElicitations.clear();
    }
    this.resolveExited({ code, signal });
  }

  async request(method: string, params?: unknown): Promise<unknown> {
    if (this.closed) throw new RpcClosedError();
    const p = (params ?? {}) as Record<string, unknown>;

    if (method === "initialize") {
      const q = await this.ensureQueryStarted();
      try {
        if (typeof q.supportedCommands === "function") {
          this.cachedCommands = await q.supportedCommands();
        }
      } catch {
        // Non-fatal: system/init frame also supplies slash_commands.
      }
      return {
        session_id: this.observedSessionId,
        commands: this.cachedCommands,
      };
    }

    if (method === "session/start") {
      const configured = typeof p.sessionId === "string" && p.sessionId ? p.sessionId : null;
      const sid = this.observedSessionId ?? configured ?? randomUUID();
      this.observedSessionId = sid;
      return { session_id: sid };
    }

    if (method === "session/resume") {
      const requested = typeof p.threadId === "string" ? p.threadId : "";
      const sid = this.observedSessionId ?? requested;
      if (!sid) throw new Error("claude sdk resume requires a session id");
      this.observedSessionId = sid;
      return { session_id: sid };
    }

    if (method === "turn/start") {
      await this.ensureQueryStarted();
      const text = typeof p.text === "string" ? p.text : "";
      const attachments = Array.isArray(p.attachments) ? (p.attachments as TurnAttachment[]) : [];
      // Read and validate attachments BEFORE mutating turn state so a missing file
      // never strands `this.activeTurnId` on a turn that never started.
      const content = buildClaudeUserContent(text, attachments);
      const turnId = `claude-sdk-turn-${++this.seq}-${randomUUID().slice(0, 8)}`;
      // The client-chosen uuid is what `rewindFiles` later identifies the
      // message by, so it is minted here and handed back to the executor.
      const userMessageId = randomUUID();
      this.activeTurnId = turnId;
      this.interruptRequested = false;
      this.sawStreamUsageInTurn = false;
      this.userMessageByTurn.set(turnId, userMessageId);
      while (this.userMessageByTurn.size > TURN_ID_CACHE_LIMIT) {
        const oldest = this.userMessageByTurn.keys().next().value;
        if (oldest === undefined) break;
        this.userMessageByTurn.delete(oldest);
      }
      this.inputChannel.push({
        type: "user",
        session_id: this.observedSessionId ?? "",
        parent_tool_use_id: null,
        uuid: userMessageId,
        message: {
          role: "user",
          content,
        },
      });
      return { turnId, userMessageId };
    }

    if (method === "turn/steer") {
      if (!this.activeTurnId) {
        return { accepted: false, reason: "no active turn" };
      }
      const text = typeof p.text === "string" ? p.text : "";
      this.inputChannel.push({
        type: "user",
        session_id: this.observedSessionId ?? "",
        parent_tool_use_id: null,
        priority: "next",
        message: { role: "user", content: text },
      });
      return { accepted: true };
    }

    if (method === "turn/interrupt") {
      this.interruptRequested = true;
      await this.sdkQuery?.interrupt();
      return { ok: true };
    }

    if (method === "session/setModel") {
      const raw = typeof p.model === "string" ? p.model : "";
      const { model, effort } = splitModelEffort(raw);
      // Effort changes require restarting the SDK query with the new `effort`
      // option — including clearing it back to the default ("").
      if (effort !== (this.launch.sdkOptions?.effort ?? "")) {
        return { ok: false };
      }
      if (this.sdkQuery && typeof this.sdkQuery.setModel === "function") {
        await this.sdkQuery.setModel(model || undefined);
        if (model) this.observedModel = model;
        return { ok: true };
      }
      return { ok: false };
    }

    if (method === "session/setMode") {
      const mode = typeof p.mode === "string" ? p.mode.trim() : "";
      const q = this.sdkQuery as unknown as {
        setPermissionMode?: (mode: string) => Promise<unknown>;
      } | null;
      if (mode && q && typeof q.setPermissionMode === "function") {
        try {
          await q.setPermissionMode(mode);
          return { ok: true };
        } catch {
          return { ok: false };
        }
      }
      return { ok: false };
    }

    if (method === "session/models") {
      const q = this.sdkQuery as unknown as {
        supportedModels?: () => Promise<ClaudeSdkModelItem[]>;
      } | null;
      if (q && typeof q.supportedModels === "function") {
        try {
          const list = await q.supportedModels();
          if (Array.isArray(list)) {
            const parsed = parseClaudeSdkModelList(list);
            if (parsed.models.length > 0) {
              this.cachedModels = parsed.models;
              this.cachedModelOptions = parsed.modelOptions;
            }
            if (!this.observedModel && parsed.defaultModel) {
              this.observedModel = parsed.defaultModel;
            }
          }
        } catch {
          // non-fatal: fall back to cached models
        }
      }
      return {
        models: this.cachedModels,
        modelOptions: this.cachedModelOptions,
        activeModel: this.observedModel,
      };
    }

    if (method === "session/reinitialize") {
      // A fresh initialize request (`Query.reinitialize()`): the CLI re-reads
      // its config/hooks and answers with a fresh init payload whose model and
      // command lists refresh the caches. The agent list is always fetched
      // live through `session/agents`, so it needs no cache update here.
      const init = await this.callSdk("reinitialize", (q) => q.reinitialize());
      if (Array.isArray(init?.models)) {
        const parsed = parseClaudeSdkModelList(init.models);
        if (parsed.models.length > 0) {
          this.cachedModels = parsed.models;
          this.cachedModelOptions = parsed.modelOptions;
        }
      }
      if (Array.isArray(init?.commands)) {
        const next = init.commands.filter(
          (c): c is SlashCommand =>
            Boolean(c && typeof c === "object" && typeof (c as { name?: unknown }).name === "string"),
        );
        if (next.length > 0) this.cachedCommands = next;
      }
      return { ok: true };
    }

    if (method === "commands/list") {
      if (this.sdkQuery && typeof this.sdkQuery.supportedCommands === "function") {
        try {
          this.cachedCommands = await this.sdkQuery.supportedCommands();
        } catch {
          // fall back to cached commands
        }
      }
      return { commands: this.cachedCommands };
    }

    if (method === "session/turnUserMessageId") {
      const turnId = typeof p.turnId === "string" ? p.turnId : "";
      return { userMessageId: turnId ? (this.userMessageByTurn.get(turnId) ?? null) : null };
    }

    if (method === "session/contextUsage") {
      let supported = false;
      try {
        const res = await this.callSdk("getContextUsage", (q) =>
          q.getContextUsage({ detail: "summary" }),
        );
        const next = contextUsageFromSdkQuery(res, this.contextUsage, nowIso());
        if (next) this.contextUsage = next;
        supported = true;
      } catch {
        // Older CLIs reject or ignore the request: answer from the last result frame.
      }
      return { supported, usage: this.contextUsage };
    }

    if (method === "session/mcpStatus") {
      const servers = normalizeMcpStatus(
        await this.callSdk("mcpServerStatus", (q) => q.mcpServerStatus()),
      );
      return { servers };
    }

    if (method === "session/mcpReconnect") {
      const serverName = typeof p.serverName === "string" ? p.serverName : "";
      if (!serverName) throw Object.assign(new Error("serverName is required"), { statusCode: 400 });
      await this.callSdk(
        "reconnectMcpServer",
        (q) => q.reconnectMcpServer(serverName),
        MCP_RECONNECT_TIMEOUT_MS,
      );
      return { ok: true };
    }

    if (method === "session/mcpToggle") {
      const serverName = typeof p.serverName === "string" ? p.serverName : "";
      if (!serverName) throw Object.assign(new Error("serverName is required"), { statusCode: 400 });
      await this.callSdk("toggleMcpServer", (q) =>
        q.toggleMcpServer(serverName, p.enabled === true),
      );
      return { ok: true };
    }

    if (method === "session/backgroundTasks") {
      const toolUseId = typeof p.toolUseId === "string" && p.toolUseId ? p.toolUseId : undefined;
      const backgrounded = await this.callSdk("backgroundTasks", (q) =>
        q.backgroundTasks(toolUseId),
      );
      return { backgrounded: backgrounded === true };
    }

    if (method === "session/agents") {
      const agents = normalizeAgentInfo(
        await this.callSdk("supportedAgents", (q) => q.supportedAgents()),
      );
      return { agents };
    }

    if (method === "session/accountInfo") {
      const info = await this.callSdk("accountInfo", (q) => q.accountInfo());
      return { account: info ?? null };
    }

    if (method === "session/usage") {
      // Experimental CLI surface: feature-detect instead of callSdk so an older
      // build answers `{ usage: null }` instead of an SDK_UNSUPPORTED rejection,
      // and a rejected/timeout call degrades the same way. Never breaks the
      // account-info answer that follows it.
      try {
        const q = this.sdkQuery as unknown as Record<string, unknown> | null;
        const usageFn = q?.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
        if (typeof usageFn !== "function") return { usage: null };
        const res = await withTimeout(
          Promise.resolve().then(() =>
            (usageFn as (opts?: { skipBehaviors?: boolean }) => Promise<unknown>).call(
              q,
              { skipBehaviors: true },
            ),
          ),
          SDK_CALL_TIMEOUT_MS,
          "usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET",
        );
        return { usage: res ?? null };
      } catch {
        return { usage: null };
      }
    }

    if (method === "session/initResult") {
      const init = await this.callSdk("initializationResult", (q) => q.initializationResult());
      return {
        outputStyle: typeof init?.output_style === "string" ? init.output_style : null,
        availableOutputStyles: Array.isArray(init?.available_output_styles)
          ? init.available_output_styles.filter((s): s is string => typeof s === "string").slice(0, 64)
          : [],
      };
    }

    if (method === "session/reloadOutputStyles") {
      await this.callSdk("reloadOutputStyles", (q) => q.reloadOutputStyles());
      return { ok: true };
    }

    if (method === "session/setThinking") {
      const maxTokens =
        p.maxThinkingTokens === null || p.maxThinkingTokens === undefined
          ? null
          : typeof p.maxThinkingTokens === "number" && Number.isFinite(p.maxThinkingTokens)
            ? Math.max(0, Math.floor(p.maxThinkingTokens))
            : null;
      const display =
        p.thinkingDisplay === "summarized" || p.thinkingDisplay === "omitted" || p.thinkingDisplay === "highlights"
          ? p.thinkingDisplay
          : p.thinkingDisplay === null
            ? null
            : undefined;
      // Omitted params stay untouched server-side: only include what the
      // request actually carries (touchTokens / touchDisplay). `undefined`
      // drops out of the serialized control request, which the CLI reads as
      // "keep the current value" — the typed signature just cannot say so.
      await this.callSdk("setMaxThinkingTokens", (q) =>
        q.setMaxThinkingTokens(
          (p.touchTokens === false ? undefined : maxTokens) as number | null,
          p.touchDisplay === false ? undefined : display,
        ),
      );
      return { ok: true };
    }

    if (method === "session/applyFlagSettings") {
      const settings = sanitizeFlagSettings(isRecord(p.settings) ? p.settings : {});
      await this.callSdk("applyFlagSettings", (q) =>
        q.applyFlagSettings(settings as Parameters<typeof q.applyFlagSettings>[0]),
      );
      return { ok: true };
    }

    if (method === "session/updateSettings") {
      const source = p.source === "userSettings" ? "userSettings" : "localSettings";
      const settings = sanitizeFlagSettings(isRecord(p.settings) ? p.settings : {});
      await this.callSdk("updateSettings", (q) => q.updateSettings(source, settings));
      return { ok: true };
    }

    if (method === "session/mcpSetServers") {
      const raw = isRecord(p.servers) ? p.servers : {};
      const servers: Record<string, NonNullable<ClaudeSdkOptions["mcpServers"]>[string]> = {};
      for (const [name, config] of Object.entries(raw).slice(0, 64)) {
        const mapped = toSdkMcpServerConfig(config as RuntimeMcpServerConfig);
        if (!mapped) {
          throw Object.assign(new Error(`invalid MCP server config: ${name}`), { statusCode: 400 });
        }
        servers[name] = mapped;
      }
      const res = await this.callSdk(
        "setMcpServers",
        (q) => q.setMcpServers(servers),
        MCP_RECONNECT_TIMEOUT_MS,
      );
      return {
        added: Array.isArray(res?.added) ? res.added.filter((n): n is string => typeof n === "string") : [],
        removed: Array.isArray(res?.removed) ? res.removed.filter((n): n is string => typeof n === "string") : [],
        errors: isRecord(res?.errors)
          ? Object.fromEntries(
              Object.entries(res.errors)
                .slice(0, 64)
                .map(([k, v]) => [k, cappedText(v, 500) ?? String(v).slice(0, 500)]),
            )
          : {},
      };
    }

    if (method === "session/mcpPermissionMode") {
      const serverName = typeof p.serverName === "string" ? p.serverName : "";
      if (!serverName) throw Object.assign(new Error("serverName is required"), { statusCode: 400 });
      const mode = p.mode === "default" || p.mode === "auto" ? p.mode : null;
      const res = await this.callSdk("setMcpPermissionModeOverride", (q) =>
        q.setMcpPermissionModeOverride(serverName, mode as RuntimeMcpPermissionMode),
      );
      return { ...(cappedText(res?.warning, 500) ? { warning: cappedText(res?.warning, 500) } : {}) };
    }

    if (method === "session/mcpReadResource") {
      const serverName = typeof p.serverName === "string" ? p.serverName : "";
      const uri = typeof p.uri === "string" ? p.uri : "";
      if (!serverName) throw Object.assign(new Error("serverName is required"), { statusCode: 400 });
      if (!uri) throw Object.assign(new Error("uri is required"), { statusCode: 400 });
      const res = await this.callSdk("readMcpResource", (q) =>
        q.readMcpResource(serverName, uri),
      );
      return { contents: normalizeMcpResource(res) };
    }

    if (method === "session/reloadSkills") {
      const reloaded = await this.callSdk("reloadSkills", (q) => q.reloadSkills());
      const skills = Array.isArray(reloaded?.skills) ? reloaded.skills : [];
      this.cachedCommands = skills.map((s) => ({
        name: s.name,
        description: s.description ?? "",
        argumentHint: s.argumentHint ?? "",
      }));
      const result: {
        skills: string[];
        commands: Array<{ name: string; description?: string; argumentHint?: string }>;
        pluginsReloaded: boolean;
      } = {
        skills: skills.map((s) => s.name).filter(Boolean),
        commands: this.cachedCommands,
        pluginsReloaded: false,
      };
      // Plugin reload is best-effort: older CLIs expose no `reloadPlugins`, and
      // it is skipped while a turn runs (some CLIs ignore `refuseIfBusy`).
      if (p.idle !== false && typeof this.sdkQuery?.reloadPlugins === "function") {
        try {
          const res = await this.callSdk("reloadPlugins", (q) =>
            q.reloadPlugins({ refuseIfBusy: true }),
          );
          result.pluginsReloaded = res?.held !== true;
          if (Array.isArray(res?.commands) && res.commands.length > 0) {
            this.cachedCommands = res.commands.map((c) => ({
              name: c.name,
              description: c.description ?? "",
              argumentHint: c.argumentHint ?? "",
            }));
            result.commands = this.cachedCommands;
          }
        } catch {
          // Skills still reloaded; report plugins as untouched.
        }
      }
      return result;
    }

    if (method === "session/rewindFiles") {
      const userMessageId = typeof p.userMessageId === "string" ? p.userMessageId : "";
      if (!userMessageId) throw Object.assign(new Error("userMessageId is required"), { statusCode: 400 });
      const dryRun = p.dryRun === true;
      const res = await this.callSdk("rewindFiles", (q) => q.rewindFiles(userMessageId, { dryRun }));
      const pick = (v: unknown): number | undefined =>
        typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
      const strings = (v: unknown): string[] | undefined =>
        Array.isArray(v)
          ? v.filter((f): f is string => typeof f === "string").slice(0, 500)
          : undefined;
      // Mirrors the SDK's own result shape; the adapter maps it onto the shared contract.
      return {
        supported: true,
        canRewind: res?.canRewind === true,
        dryRun,
        ...(cappedText(res?.error, 500) ? { error: cappedText(res?.error, 500) } : {}),
        ...(strings(res?.filesChanged) ? { filesChanged: strings(res?.filesChanged) } : {}),
        ...(pick(res?.insertions) !== undefined ? { insertions: pick(res?.insertions) } : {}),
        ...(pick(res?.deletions) !== undefined ? { deletions: pick(res?.deletions) } : {}),
        ...(pick(res?.skippedLinks) !== undefined ? { skippedLinks: pick(res?.skippedLinks) } : {}),
      };
    }

    if (method === "session/stopTask") {
      const taskId = typeof p.taskId === "string" ? p.taskId : "";
      if (!taskId) throw Object.assign(new Error("taskId is required"), { statusCode: 400 });
      await this.callSdk("stopTask", (q) => q.stopTask(taskId));
      return { ok: true };
    }

    throw new Error(`unsupported claude sdk method: ${method}`);
  }

  respond(id: number | string, result: unknown): void {
    const reqId = String(id);
    const elicitation = this.pendingElicitations.get(reqId);
    if (elicitation) {
      this.pendingElicitations.delete(reqId);
      const payload = (result ?? {}) as {
        action?: string;
        content?: Record<string, unknown>;
      };
      if (payload.action === "accept") {
        const content =
          payload.content && typeof payload.content === "object" && !Array.isArray(payload.content)
            ? sanitizeElicitationContent(payload.content)
            : undefined;
        elicitation.resolve({
          action: "accept",
          ...(content ? { content } : {}),
        });
      } else {
        elicitation.resolve({ action: payload.action === "cancel" ? "cancel" : "decline" });
      }
      return;
    }
    const dialog = this.pendingDialogs.get(reqId);
    if (dialog) {
      this.pendingDialogs.delete(reqId);
      const payload = (result ?? {}) as {
        decision?: string;
        answers?: Record<string, string | string[]>;
        optionId?: string;
      };
      if (payload.decision === "accept") {
        dialog.resolve({
          behavior: "completed",
          result: {
            accepted: true,
            ...(payload.optionId ? { optionId: payload.optionId } : {}),
            ...(payload.answers ? { answers: normalizeClaudeAnswers(payload.answers) } : {}),
          },
        });
      } else {
        dialog.resolve({ behavior: "cancelled" });
      }
      return;
    }
    const entry = this.pendingApprovals.get(reqId);
    if (!entry) return;
    this.pendingApprovals.delete(reqId);

    const payload = (result ?? {}) as {
      decision?: string;
      message?: string;
      answers?: Record<string, string | string[]>;
    };

    if (payload.decision === "accept") {
      const normalized = normalizeClaudeAnswers(payload.answers);
      const updatedInput =
        Object.keys(normalized).length > 0
          ? { ...entry.originalInput, answers: normalized }
          : entry.originalInput;
      entry.resolve({ behavior: "allow", updatedInput });
      return;
    }

    entry.resolve({
      behavior: "deny",
      message:
        payload.message ??
        (payload.decision === "cancel"
          ? "Cancelled by user in Conflux"
          : "Declined by user in Conflux"),
    });
  }

  respondError(id: number | string, _code: number, message: string): void {
    const reqId = String(id);
    const elicitation = this.pendingElicitations.get(reqId);
    if (elicitation) {
      this.pendingElicitations.delete(reqId);
      elicitation.resolve({ action: "cancel" });
      return;
    }
    const dialog = this.pendingDialogs.get(reqId);
    if (dialog) {
      this.pendingDialogs.delete(reqId);
      dialog.resolve({ behavior: "cancelled" });
      return;
    }
    const entry = this.pendingApprovals.get(reqId);
    if (!entry) return;
    this.pendingApprovals.delete(reqId);
    entry.resolve({ behavior: "deny", message });
  }

  handleChunk(_chunk: string): void {
    // SDK manages its own child transport stream.
  }

  handleEnd(): void {
    this.close();
  }

  close(_error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.inputChannel.close();
    this.teardownToolBridge();
    for (const [, pending] of this.pendingApprovals) {
      pending.resolve({ behavior: "deny", message: "Claude SDK session closed" });
    }
    this.pendingApprovals.clear();
    for (const [, pending] of this.pendingElicitations) {
      pending.resolve({ action: "cancel" });
    }
    this.pendingElicitations.clear();
    for (const [, pending] of this.pendingDialogs) {
      pending.resolve({ behavior: "cancelled" });
    }
    this.pendingDialogs.clear();
    try {
      this.sdkQuery?.close();
    } catch {
      // ignore teardown errors
    }
    this.resolveExited({ code: 0, signal: "SIGTERM" });
  }
}

export function spawnClaudeSdkProcess(
  launch: ManagedLaunchConfig,
  handlers: RpcHandlers = {},
  queryLoader?: () => Promise<ClaudeSdkQueryFn>,
): ManagedProcessLike {
  const conn = new ClaudeSdkConnection(launch, handlers, queryLoader);
  return {
    child: { pid: undefined },
    conn,
    exited: conn.exited,
    stderrTail: () => conn.stderrTail(),
    kill: () => conn.close(),
  };
}
