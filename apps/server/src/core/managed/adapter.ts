import type {
  CliModelOption,
  CodexAppSummary,
  CodexConfigEdit,
  CodexExperimentalFeature,
  CodexModelProviderCapabilities,
  CodexModelProviderPatch,
  CodexModelProviderSummary,
  CodexPermissionProfile,
  CodexPluginSummary,
  CodexThreadGoalStatus,
  ElicitationAction,
  PromptAttachmentMimeType,
  ProviderTurnItemEntry,
  ProviderTurnSummary,
  RuntimeAgentDefinition,
  RuntimeAgentInfo,
  RuntimeHookEntry,
  RuntimeId,
  RuntimeMcpPermissionMode,
  RuntimeMcpResourceContent,
  RuntimeMcpServerConfig,
  RuntimeMcpServerStatus,
  RuntimeSkillInfo,
  ThreadAccountResponse,
  ThreadAuthMethodInfo,
  ThreadContextUsage,
  ThreadElicitation,
  ThreadGoalInfo,
  ThreadReviewTarget,
  ThreadRewindFilesResponse,
  ThreadSettingsSource,
  TurnSkillReference,
  WindowsSandboxReadinessState,
  ProviderSessionSummary,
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
    /** Truncating resume: only replay messages up to (and including) this one. */
    resumeSessionAt?: string | null;
    /** Main agent to run the session as (Claude `options.agent`). */
    agent?: string | null;
    /** Extra subagent definitions (Claude `options.agents`). */
    agents?: Record<string, RuntimeAgentDefinition> | null;
    mcpConfigPath?: string | null;
    maxBudgetUsd?: number | null;
    maxTurns?: number | null;
    fallbackModel?: string | null;
    thinkingDisplay?: "summarized" | "omitted" | null;
    additionalDirectories?: string[] | null;
    sandboxEnabled?: boolean;
    outputSchema?: Record<string, unknown> | null;
    /** Initial permission mode (Claude `options.permissionMode`). */
    permissionMode?: string | null;
    /** Opt-in beta feature flags (Claude `options.betas`). */
    betas?: string[] | null;
    /** Protocol-level tool allowlist (Claude `options.allowedTools`). */
    allowedTools?: string[] | null;
    /** Protocol-level tool denylist (Claude `options.disallowedTools`). */
    disallowedTools?: string[] | null;
    /** Per-task token budget (Claude `options.taskBudget.total`). */
    taskBudgetTokens?: number | null;
    /** Custom plan-mode instructions (Claude `options.planModeInstructions`). */
    planModeInstructions?: string | null;
    /** Native session title (Claude `options.title`). */
    title?: string | null;
    /** Extra local Claude CLI plugin directories (`options.plugins`). */
    pluginDirs?: string[] | null;
    /** Preloaded skill names (`options.skills`). */
    skills?: string[] | null;
    /** Owning Conflux thread id; anchors the in-process SDK MCP tool bridge. */
    confluxThreadId?: string | null;
    /** Opt out of the in-process SDK MCP tool bridge (`conflux_sdk_tools`). */
    disableInProcessTools?: boolean;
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
  | {
      kind: "elicitation";
      /** Normalized elicitation the host renders as an input form / URL notice. */
      elicitation: ThreadElicitation;
    }
  | {
      kind: "tool_call";
      /**
       * Inbound dynamic tool call (Codex `item/tool/call`): the runtime asks the
       * host to execute a Conflux ToolRegistry tool inside the active turn.
       */
      toolCall: {
        callId: string;
        tool: string;
        namespace: string | null;
        arguments: Record<string, unknown>;
        turnId: string | null;
        supportedResultFormat: "structuredContent" | null;
      };
    }
  | { kind: "refuse"; reason: string };

export interface TurnEmbeddedContext {
  uri: string;
  text: string;
  mimeType?: string;
}

export interface ManagedSessionContext {
  db?: unknown;
  threadId?: string;
  /** Optional local Conflux HTTP base URL (e.g. `http://127.0.0.1:9527`) for HTTP MCP runtimes. */
  httpBaseUrl?: string | null;
}

export interface DiscoveredModels {
  models: string[];
  modelOptions?: CliModelOption[];
  activeModel?: string | null;
  activeEffort?: string | null;
}

/**
 * SDK-level session operations that work on the provider's own session store
 * (transcript files on disk) and therefore need no live connection. Used for
 * best-effort metadata sync (rename/tag/archive) and native forks of stopped
 * sessions. `workdir` narrows the store lookup the same way the SDK's
 * `{ dir }` option does.
 */
export interface AdapterOfflineSession {
  fork?(
    workdir: string,
    providerThreadId: string,
    opts?: { upToMessageId?: string | null; title?: string },
  ): Promise<{ sessionId: string } | null>;
  rename?(workdir: string, providerThreadId: string, title: string): Promise<void>;
  tag?(workdir: string, providerThreadId: string, tag: string | null): Promise<void>;
  setArchived?(workdir: string, providerThreadId: string, archived: boolean): Promise<void>;
  remove?(workdir: string, providerThreadId: string): Promise<void>;
  /** Subagent transcript ids recorded for one session. */
  listSubagents?(workdir: string, providerThreadId: string): Promise<string[]>;
  /** One subagent's transcript, capped by the implementation. */
  getSubagentMessages?(
    workdir: string,
    providerThreadId: string,
    agentId: string,
  ): Promise<unknown[]>;
  /** List provider sessions for a directory via official SDK helpers (B7). */
  listSessions?(workdir: string, limit?: number): Promise<ProviderSessionSummary[]>;
  /** Fetch authoritative session metadata via official SDK helper (B7). */
  getSessionInfo?(workdir: string, providerThreadId: string): Promise<ProviderSessionSummary | null>;
  /** Fetch session transcript messages via official SDK helper (B7). */
  getSessionMessages?(workdir: string, providerThreadId: string, limit?: number): Promise<unknown[]>;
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

  initialize(
    conn: AdapterConnection,
    ctx?: { runtimeVersion?: string | null },
  ): Promise<void>;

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
      /** Safe in-workdir text resources embedded natively for runtimes advertising `embeddedContext` (D2). */
      embeddedContext?: TurnEmbeddedContext[];
      /** Explicit native skill references for runtimes supporting `UserInput { type: "skill" }` (Codex C3). */
      skills?: TurnSkillReference[];
      /** Current thread model/effort/policy overrides for runtimes that accept per-turn params (e.g. Codex). */
      model?: string | null;
      effort?: string | null;
      approvalMode?: string | null;
      outputSchema?: Record<string, unknown> | null;
      sandboxEnabled?: boolean;
      additionalDirectories?: string[] | null;
      /** Named Codex permission profile id (mutually exclusive with sandbox). */
      permissionProfile?: string | null;
    },
  ): Promise<string>;

  /** Best-effort graceful session close before terminating the child process (e.g. ACP `session/close`). */
  closeSession?(conn: AdapterConnection, providerThreadId: string): Promise<void>;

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

  /**
   * Background the live session's foreground tasks (Ctrl+B semantics). With a
   * `toolUseId`, targets the single task that tool_use block started.
   */
  backgroundTasks?(
    conn: AdapterConnection,
    providerThreadId: string,
    toolUseId?: string,
  ): Promise<boolean>;

  /** Subagent types the live session can invoke; null when the runtime cannot answer. */
  listAgents?(
    conn: AdapterConnection,
    providerThreadId: string,
  ): Promise<RuntimeAgentInfo[] | null>;

  /** Replace the session's dynamically-managed MCP servers. */
  mcpSetServers?(
    conn: AdapterConnection,
    providerThreadId: string,
    servers: Record<string, RuntimeMcpServerConfig>,
  ): Promise<{ added: string[]; removed: string[]; errors: Record<string, string> } | null>;

  /** Pin (or clear) a per-server permission-mode override on the live session. */
  mcpSetPermissionMode?(
    conn: AdapterConnection,
    providerThreadId: string,
    serverName: string,
    mode: RuntimeMcpPermissionMode,
  ): Promise<{ warning?: string } | null>;

  /** Start an OAuth login flow for one MCP server; returns the authorization URL. */
  mcpOauthLogin?(
    conn: AdapterConnection,
    providerThreadId: string,
    serverName: string,
  ): Promise<{ authorizationUrl: string | null; loginId: string | null } | null>;

  /** Read one MCP resource from a connected server. */
  mcpReadResource?(
    conn: AdapterConnection,
    providerThreadId: string,
    serverName: string,
    uri: string,
  ): Promise<RuntimeMcpResourceContent[] | null>;

  /** Account summary and plan rate limits of the live session; null when unsupported. */
  getAccountInfo?(
    conn: AdapterConnection,
    providerThreadId: string,
  ): Promise<Omit<ThreadAccountResponse, "thread_id"> | null>;

  /** Consume one rate-limit reset credit (Codex `account/rateLimitResetCredit/consume`). */
  consumeResetCredit?(
    conn: AdapterConnection,
    providerThreadId: string,
  ): Promise<{ ok: boolean; outcome?: string | null; message?: string | null }>;

  /** Start a native code review on the live session (Codex `review/start`). */
  startReview?(
    conn: AdapterConnection,
    providerThreadId: string,
    target: ThreadReviewTarget,
  ): Promise<{ turnId: string | null; reviewThreadId: string | null }>;

  /** Answer a pending elicitation with the runtime's own wire response shape. */
  formatElicitationResponse?(
    action: ElicitationAction,
    content: Record<string, unknown> | undefined,
  ): unknown;

  /** Adjust thinking budget / display mid-session (Claude `setMaxThinkingTokens`). */
  setThinking?(
    conn: AdapterConnection,
    providerThreadId: string,
    opts: {
      maxThinkingTokens?: number | null;
      thinkingDisplay?: "summarized" | "omitted" | "highlights" | null;
      /** Which params the request actually carries (omitted ones stay untouched). */
      touchTokens: boolean;
      touchDisplay: boolean;
    },
  ): Promise<boolean>;

  /** Merge settings into the runtime's flag-settings layer (Claude `applyFlagSettings`). */
  applyFlagSettings?(
    conn: AdapterConnection,
    providerThreadId: string,
    settings: Record<string, unknown>,
  ): Promise<boolean>;

  /** Persist allowlisted settings to Claude's localSettings / userSettings (B5). */
  updateSettings?(
    conn: AdapterConnection,
    providerThreadId: string,
    source: ThreadSettingsSource,
    settings: Record<string, unknown>,
  ): Promise<boolean>;

  /** Discover available and active output styles (Claude `initializationResult()`). */
  getOutputStyles?(
    conn: AdapterConnection,
    providerThreadId: string,
  ): Promise<{ currentStyle: string | null; availableStyles: string[] } | null>;

  /** Reload output styles from disk (Claude `reloadOutputStyles()`). */
  reloadOutputStyles?(conn: AdapterConnection, providerThreadId: string): Promise<boolean>;

  /**
   * Re-send the session's initialize request on the live connection (Claude
   * `Query.reinitialize()`): re-reads CLI config/hooks and refreshes init
   * metadata. `ok: false` means the runtime advertised the call but refused it
   * (e.g. an older CLI without the control method).
   */
  reinitialize?(
    conn: AdapterConnection,
    providerThreadId: string,
  ): Promise<{ ok: boolean; message?: string }>;

  /** Runtime auth methods & logout capability (ACP D1 / Codex C1). */
  getAuthInfo?(
    conn: AdapterConnection,
    providerThreadId: string,
  ): Promise<{ methods: ThreadAuthMethodInfo[]; canLogout: boolean } | null>;

  /** Trigger runtime authentication flow for a declared method id (ACP D1 / Codex C1). */
  authenticate?(
    conn: AdapterConnection,
    providerThreadId: string,
    methodId: string,
    opts?: { apiKey?: string },
  ): Promise<
    | boolean
    | {
        ok: boolean;
        authUrl?: string | null;
        verificationUrl?: string | null;
        userCode?: string | null;
        loginId?: string | null;
      }
  >;

  /** Cancel an in-progress login flow (Codex `account/login/cancel`, C1). */
  cancelAuth?(conn: AdapterConnection, providerThreadId: string, loginId: string): Promise<boolean>;

  /** Trigger runtime auth logout (ACP `auth/logout` / Codex `account/logout`, D1/C1). */
  logoutAuth?(conn: AdapterConnection, providerThreadId: string): Promise<boolean>;

  /** Approve a Guardian-denied action on a Codex thread (`thread/approveGuardianDeniedAction`, C2). */
  approveGuardianDeniedAction?(
    conn: AdapterConnection,
    providerThreadId: string,
    event: Record<string, unknown>,
  ): Promise<boolean>;

  /** Native runtime skills listing (Codex `skills/list`, C3). */
  listRuntimeSkills?(
    conn: AdapterConnection,
    cwd: string,
    forceReload?: boolean,
  ): Promise<{ skills: RuntimeSkillInfo[]; errors: string[] } | null>;

  /** Toggle a runtime skill via protocol (`skills/config/write`, C3). */
  setRuntimeSkillEnabled?(
    conn: AdapterConnection,
    opts: { path?: string; name?: string; enabled: boolean },
  ): Promise<boolean>;

  /** Paginated provider turns (Codex `thread/turns/list`, C4). */
  listProviderTurns?(
    conn: AdapterConnection,
    providerThreadId: string,
    opts?: { cursor?: string | null; limit?: number; sortDirection?: "asc" | "desc" },
  ): Promise<{
    turns: ProviderTurnSummary[];
    nextCursor: string | null;
    backwardsCursor: string | null;
  } | null>;

  /** Paginated provider turn items (Codex `thread/items/list`, C4). */
  listProviderTurnItems?(
    conn: AdapterConnection,
    providerThreadId: string,
    opts?: { turnId?: string | null; cursor?: string | null; limit?: number; sortDirection?: "asc" | "desc" },
  ): Promise<{
    items: ProviderTurnItemEntry[];
    nextCursor: string | null;
    backwardsCursor: string | null;
  } | null>;

  /** Read Codex config, experimental features, and permission profiles (C5). */
  readCodexConfig?(
    conn: AdapterConnection,
    providerThreadId: string,
    cwd: string,
  ): Promise<{
    config: Record<string, unknown> | null;
    experimentalFeatures: CodexExperimentalFeature[];
    permissionProfiles: CodexPermissionProfile[];
  } | null>;

  /** Write Codex config value(s) via `config/value/write` or `config/batchWrite` (C5). */
  writeCodexConfig?(
    conn: AdapterConnection,
    edits: CodexConfigEdit[],
    reloadUserConfig?: boolean,
  ): Promise<boolean>;

  /** Toggle Codex experimental features (`experimentalFeature/enablement/set`, C5). */
  setExperimentalFeatures?(
    conn: AdapterConnection,
    enablement: Record<string, boolean>,
  ): Promise<boolean>;

  /** Query Windows sandbox readiness (`windowsSandbox/readiness`, C6). */
  getWindowsSandboxReadiness?(conn: AdapterConnection): Promise<WindowsSandboxReadinessState | null>;

  /** Start Windows sandbox setup (`windowsSandbox/setupStart`, C6). */
  startWindowsSandboxSetup?(
    conn: AdapterConnection,
    mode: "elevated" | "unelevated",
    cwd: string,
  ): Promise<boolean>;

  /** Invoke an MCP server tool directly (`mcpServer/tool/call`, C7). */
  callMcpTool?(
    conn: AdapterConnection,
    providerThreadId: string,
    server: string,
    tool: string,
    args?: unknown,
  ): Promise<{ isError: boolean; content: unknown[]; structuredContent?: unknown } | null>;

  /** List runtime hooks (`hooks/list`, C7). */
  listHooks?(
    conn: AdapterConnection,
    providerThreadId: string,
    cwd: string,
  ): Promise<RuntimeHookEntry[] | null>;

  /** List Codex native plugins and apps (`plugin/list|installed`, `app/list|installed`, C8). */
  listCodexPlugins?(
    conn: AdapterConnection,
    providerThreadId: string,
    cwd: string,
    forceRefetch?: boolean,
  ): Promise<{ plugins: CodexPluginSummary[]; apps: CodexAppSummary[] } | null>;

  /** Install a Codex native plugin (`plugin/install`, C8). */
  installCodexPlugin?(
    conn: AdapterConnection,
    opts: { pluginName: string; marketplacePath?: string | null; remoteMarketplaceName?: string | null },
  ): Promise<boolean>;

  /** Uninstall a Codex native plugin (`plugin/uninstall`, C8). */
  uninstallCodexPlugin?(conn: AdapterConnection, pluginId: string): Promise<boolean>;

  /**
   * List Codex model providers plus the best-effort capabilities of the active
   * provider (`modelProvider/list` + `modelProvider/capabilities/read`).
   */
  listModelProviders?(
    conn: AdapterConnection,
  ): Promise<{
    defaultProviderId: string;
    canChangeDefault: boolean;
    providers: CodexModelProviderSummary[];
    capabilities: CodexModelProviderCapabilities | null;
  }>;

  /** Set the default model provider (`modelProvider/default/set`). */
  setDefaultModelProvider?(conn: AdapterConnection, providerId: string): Promise<void>;

  /**
   * Write a model-provider config patch (`modelProvider/config/write`). The
   * adapter converts the snake_case patch to the exact camelCase
   * `ProviderSettingsPatch` wire shape (unknown keys strictly omitted).
   */
  writeModelProviderConfig?(
    conn: AdapterConnection,
    patch: CodexModelProviderPatch,
  ): Promise<CodexModelProviderSummary>;

  /** List live provider sessions (ACP `session/list`, D4). */
  listProviderSessions?(
    conn: AdapterConnection,
    workdir: string,
  ): Promise<ProviderSessionSummary[] | null>;

  /** Dynamically update additional workspace directories on a live session (ACP D5). */
  setAdditionalDirectories?(
    conn: AdapterConnection,
    providerThreadId: string,
    directories: string[],
  ): Promise<boolean>;

  /** Rename the provider-side session/thread through the live connection. */
  renameSession?(conn: AdapterConnection, providerThreadId: string, name: string): Promise<void>;

  /** Archive or unarchive the provider-side thread through the live connection. */
  setSessionArchived?(conn: AdapterConnection, providerThreadId: string, archived: boolean): Promise<void>;

  /**
   * Archive the provider-side thread natively (Codex `thread/archive`). True on
   * success; false when the app-server build predates the RPC so the caller can
   * degrade without treating it as a hard failure.
   */
  archiveProviderSession?(conn: AdapterConnection, providerThreadId: string): Promise<boolean>;

  /** Unarchive the provider-side thread natively (Codex `thread/unarchive`); see `archiveProviderSession`. */
  unarchiveProviderSession?(conn: AdapterConnection, providerThreadId: string): Promise<boolean>;

  /**
   * Authoritative session metadata for one provider thread through the live
   * connection (Codex `thread/read` + best-effort `thread/list`). Null when the
   * runtime cannot answer (unsupported RPC vintage).
   */
  getProviderSessionInfo?(
    conn: AdapterConnection,
    providerThreadId: string,
    opts?: { cwd?: string },
  ): Promise<{ info: ProviderSessionSummary | null; sessions?: ProviderSessionSummary[] } | null>;

  /** Delete the provider-side session/thread through the live connection. */
  deleteSession?(conn: AdapterConnection, providerThreadId: string): Promise<void>;

  /**
   * Revert the persisted conversation history to the prefix before one turn
   * (Codex `thread/revert`). Does not revert local file changes.
   */
  revertThread?(conn: AdapterConnection, providerThreadId: string, beforeTurnId: string): Promise<void>;

  /** Read the thread's native goal (Codex `thread/goal/get`); null when none is set. */
  getGoal?(conn: AdapterConnection, providerThreadId: string): Promise<ThreadGoalInfo | null>;

  /**
   * Set or update the thread's native goal (Codex `thread/goal/set`). The
   * adapter is responsible for stamping the mandatory `origin: "user"`
   * provenance on the wire request.
   */
  setGoal?(
    conn: AdapterConnection,
    providerThreadId: string,
    input: {
      objective?: string | null;
      status?: CodexThreadGoalStatus | null;
      tokenBudget?: number | null;
    },
  ): Promise<ThreadGoalInfo>;

  /** Clear the thread's native goal (Codex `thread/goal/clear`, `origin: "user"`). */
  clearGoal?(conn: AdapterConnection, providerThreadId: string): Promise<boolean>;

  /** Inject context items into the live thread's next request (Codex `thread/inject_items`). */
  injectItems?(
    conn: AdapterConnection,
    providerThreadId: string,
    items: Array<Record<string, unknown>>,
  ): Promise<void>;

  /** Turn ids of the provider thread, newest first; used to anchor reverts. */
  listTurns?(conn: AdapterConnection, providerThreadId: string): Promise<string[] | null>;

  /** Run a shell command through the provider thread's own shell (unsandboxed). */
  shellCommand?(
    conn: AdapterConnection,
    providerThreadId: string,
    command: string,
    timeoutMs?: number | null,
  ): Promise<void>;

  /** Fork the provider-side session and return the new provider session id. */
  forkProviderSession?(
    conn: AdapterConnection,
    providerThreadId: string,
    upToId?: string | null,
    opts?: {
      /** Working directory the forked session should bind to (defaults to process cwd). */
      cwd?: string;
      /** Session context used to rebuild runtime MCP servers for the fork (ACP). */
      ctx?: ManagedSessionContext;
    },
  ): Promise<string | null>;

  interrupt(conn: AdapterConnection, providerThreadId: string, turnId: string): Promise<void>;

  /** Disk/SDK-level session operations that need no live connection (Claude Agent SDK). */
  offlineSession?: AdapterOfflineSession;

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
