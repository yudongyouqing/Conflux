import type {
  CliModelOption,
  PromptAttachmentMimeType,
  RuntimeId,
  RuntimeMcpServerStatus,
  ThreadContextUsage,
  ThreadRewindFilesResponse,
} from "@conflux/shared";
import type { ThreadLaunchSpec } from "../runtime-env.js";
import type { RpcHandlers, RpcOptions, RpcTransport } from "../managed-codex/rpc.js";
import type { ApprovalDecision, ApprovalKind, ApprovalResponseExtra } from "../managed-codex/approvals.js";

/**
 * Runtime protocol contract driven by the unified ThreadManager (`core/threads/executor.ts`).
 * Codex app-server, Claude stream-json, and ACP (Antigravity `agy acp` + generic ACP)
 * all implement this single interface.
 */

export interface AdapterConnection {
  request(method: string, params?: unknown): Promise<unknown>;
  notify?(method: string, params?: unknown): void;
  respond(id: number | string, result: unknown): void;
  respondError?(id: number | string, code: number, message: string, data?: unknown): void;
}

export interface ManagedConnection extends AdapterConnection {
  readonly generation: number;
  handleChunk(chunk: string): void;
  handleEnd(): void;
  close(error?: Error): void;
}

export interface ManagedLaunchOptions {
  resumeThreadId?: string;
}

export interface ManagedLaunchConfig {
  executable: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** Optional metadata for SDK-backed adapters (e.g. Claude Agent SDK). */
  sdkOptions?: {
    model?: string | null;
    effort?: string | null;
    appendSystemPrompt?: string | null;
    resumeSessionId?: string | null;
    mcpConfigPath?: string | null;
  };
}

export interface ManagedProcessLike {
  child: { pid?: number };
  conn: ManagedConnection;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  stderrTail: () => string;
  kill: () => void;
}

export interface NormalizedHistoryTurn {
  turnId: string;
  status: "completed" | "failed" | "interrupted" | string;
  errorMessage: string | null;
  finalText: string | null;
}

export type ManagedEventType = "text" | "thinking" | "tool" | "approval" | "status" | "error";

/** Image attachment handed to a runtime, resolved to a trusted absolute path by the server. */
export interface TurnAttachment {
  path: string;
  mime_type: PromptAttachmentMimeType;
  name: string;
}

export interface NormalizedNotification {
  type: ManagedEventType;
  payload: Record<string, unknown>;
  turnId: string | null;
  agentText: string | null;
  turnCompleted: {
    turnId: string | null;
    status: string;
    errorMessage: string | null;
  } | null;
  /**
   * High-frequency progress (token deltas, command output, tool ticks). The
   * executor publishes it over live SSE only and never writes it to the
   * persisted event log: the complete block or result that follows is the
   * durable record, so streaming cannot bloat `thread_events` or duplicate text.
   */
  ephemeral?: boolean;
  /** Latest context usage when this notification carries one. */
  usage?: ThreadContextUsage;
}

export type CanonicalApprovalKind = ApprovalKind;
export type { ApprovalDecision, ApprovalResponseExtra, ThreadLaunchSpec };

export type ServerRequestClassification =
  | {
      kind: "approval";
      approvalKind: CanonicalApprovalKind;
      sanitized: Record<string, unknown>;
      turnId: string | null;
    }
  | { kind: "refuse"; reason: string };

export interface ManagedSessionContext {
  db?: unknown;
  threadId?: string;
}

export interface DiscoveredModels {
  models: string[];
  modelOptions?: CliModelOption[];
  activeModel?: string | null;
  activeEffort?: string | null;
}

export interface RuntimeAdapter {
  readonly runtime: RuntimeId;
  readonly label: string;

  defaultLaunch(db: unknown, spec: ThreadLaunchSpec, opts?: ManagedLaunchOptions): ManagedLaunchConfig;

  createConnection?(
    transport: RpcTransport,
    handlers: RpcHandlers,
    options?: RpcOptions,
  ): ManagedConnection;

  /** Optional custom process/SDK launcher (used by Claude Agent SDK when not overridden by a mock). */
  spawnProcess?(
    launch: ManagedLaunchConfig,
    handlers: RpcHandlers,
    rpcOptions?: RpcOptions,
  ): ManagedProcessLike;

  initialize(conn: AdapterConnection): Promise<void>;

  startThread(
    conn: AdapterConnection,
    spec: ThreadLaunchSpec,
    cwd: string,
    ctx?: ManagedSessionContext,
  ): Promise<string>;

  resumeThread(
    conn: AdapterConnection,
    spec: ThreadLaunchSpec,
    providerThreadId: string,
    ctx?: ManagedSessionContext,
  ): Promise<{ threadId: string; turns: NormalizedHistoryTurn[] }>;

  startTurn(
    conn: AdapterConnection,
    providerThreadId: string,
    input: {
      text: string;
      clientMessageId?: string | number;
      /** Validated image files already persisted server-side; paths are absolute and trusted. */
      attachments?: TurnAttachment[];
    },
  ): Promise<string>;

  /**
   * Runtime-assigned id of the user message behind a turn. Only runtimes that
   * expose one implement this; it anchors native file-level rewind.
   */
  turnUserMessageId?(
    conn: AdapterConnection,
    providerThreadId: string,
    turnId: string,
  ): Promise<string | null>;

  steerTurn?(
    conn: AdapterConnection,
    providerThreadId: string,
    turnId: string,
    input: { text: string; clientMessageId?: string | number },
  ): Promise<{ accepted: boolean; reason?: string }>;

  /** Optional live same-engine model switch without restarting the child process. */
  setModel?(conn: AdapterConnection, providerThreadId: string, model: string): Promise<boolean>;

  /** Optional live execution/permission mode switch without restarting the child process. */
  setMode?(conn: AdapterConnection, providerThreadId: string, mode: string): Promise<boolean>;

  /** Optional live SDK model discovery (available models + active default model). */
  discoverModels?(
    conn: AdapterConnection,
    providerThreadId: string,
  ): Promise<DiscoveredModels | null>;

  /** Live context-window usage, cost and rate limits; null when unavailable. */
  getContextUsage?(
    conn: AdapterConnection,
    providerThreadId: string,
  ): Promise<ThreadContextUsage | null>;

  /** MCP server connection states of the live session; null when unavailable. */
  mcpStatus?(
    conn: AdapterConnection,
    providerThreadId: string,
  ): Promise<RuntimeMcpServerStatus[] | null>;

  /** Reconnect one MCP server. Resolves on success, rejects with a reason otherwise. */
  mcpReconnect?(conn: AdapterConnection, providerThreadId: string, serverName: string): Promise<void>;

  /** Enable or disable one MCP server. Resolves on success, rejects with a reason otherwise. */
  mcpToggle?(
    conn: AdapterConnection,
    providerThreadId: string,
    serverName: string,
    enabled: boolean,
  ): Promise<void>;

  /**
   * Reload skills (and plugins where supported) from disk in the running session.
   * `idle` is false while a turn runs: then only skills are reloaded, because
   * swapping the tool list mid-turn invalidates the prompt cache.
   */
  reloadSkills?(
    conn: AdapterConnection,
    providerThreadId: string,
    idle?: boolean,
  ): Promise<{
    skills: string[];
    commands: Array<{ name: string; description?: string; argumentHint?: string }>;
    pluginsReloaded: boolean;
  } | null>;

  /** Restore tracked files to their state at a user message. */
  rewindFiles?(
    conn: AdapterConnection,
    providerThreadId: string,
    userMessageId: string,
    dryRun: boolean,
  ): Promise<ThreadRewindFilesResponse | null>;

  /** Stop one background task (subagent or background shell). */
  stopTask?(conn: AdapterConnection, providerThreadId: string, taskId: string): Promise<void>;

  interrupt(conn: AdapterConnection, providerThreadId: string, turnId: string): Promise<void>;

  formatApprovalResponse?(
    decision: ApprovalDecision,
    extra?: ApprovalResponseExtra,
    kind?: CanonicalApprovalKind,
  ): unknown;

  respond(conn: AdapterConnection, rpcId: number | string, result: unknown): void;

  classifyServerRequest(
    method: string,
    params: unknown,
    ctx: { threadId: string; activeTurnId: string | null },
  ): ServerRequestClassification;

  normalizeNotification(method: string, params: unknown): NormalizedNotification | null;
}
