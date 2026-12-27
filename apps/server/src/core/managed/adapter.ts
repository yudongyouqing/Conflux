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
  sdkOptions?: {
    model?: string | null;
    effort?: string | null;
    appendSystemPrompt?: string | null;
    resumeSessionId?: string | null;
    resumeSessionAt?: string | null;
    agent?: string | null;
    agents?: Record<string, RuntimeAgentDefinition> | null;
    mcpConfigPath?: string | null;
    maxBudgetUsd?: number | null;
    maxTurns?: number | null;
    fallbackModel?: string | null;
    thinkingDisplay?: "summarized" | "omitted" | null;
    additionalDirectories?: string[] | null;
    sandboxEnabled?: boolean;
    outputSchema?: Record<string, unknown> | null;
    permissionMode?: string | null;
    betas?: string[] | null;
    allowedTools?: string[] | null;
    disallowedTools?: string[] | null;
    taskBudgetTokens?: number | null;
    planModeInstructions?: string | null;
    title?: string | null;
    pluginDirs?: string[] | null;
    skills?: string[] | null;
    confluxThreadId?: string | null;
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
  ephemeral?: boolean;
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
      elicitation: ThreadElicitation;
    }
  | {
      kind: "tool_call";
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
  httpBaseUrl?: string | null;
}

export interface DiscoveredModels {
  models: string[];
  modelOptions?: CliModelOption[];
  activeModel?: string | null;
  activeEffort?: string | null;
}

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
  listSubagents?(workdir: string, providerThreadId: string): Promise<string[]>;
  getSubagentMessages?(
    workdir: string,
    providerThreadId: string,
    agentId: string,
  ): Promise<unknown[]>;
  listSessions?(workdir: string, limit?: number): Promise<ProviderSessionSummary[]>;
  getSessionInfo?(workdir: string, providerThreadId: string): Promise<ProviderSessionSummary | null>;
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
      attachments?: TurnAttachment[];
      embeddedContext?: TurnEmbeddedContext[];
      skills?: TurnSkillReference[];
      model?: string | null;
      effort?: string | null;
      approvalMode?: string | null;
      outputSchema?: Record<string, unknown> | null;
      sandboxEnabled?: boolean;
      additionalDirectories?: string[] | null;
      permissionProfile?: string | null;
    },
  ): Promise<string>;

  closeSession?(conn: AdapterConnection, providerThreadId: string): Promise<void>;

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

  setModel?(conn: AdapterConnection, providerThreadId: string, model: string): Promise<boolean>;

  setMode?(conn: AdapterConnection, providerThreadId: string, mode: string): Promise<boolean>;

  discoverModels?(
    conn: AdapterConnection,
    providerThreadId: string,
  ): Promise<DiscoveredModels | null>;

  getContextUsage?(
    conn: AdapterConnection,
    providerThreadId: string,
  ): Promise<ThreadContextUsage | null>;

  mcpStatus?(
    conn: AdapterConnection,
    providerThreadId: string,
  ): Promise<RuntimeMcpServerStatus[] | null>;

  mcpReconnect?(conn: AdapterConnection, providerThreadId: string, serverName: string): Promise<void>;

  mcpToggle?(
    conn: AdapterConnection,
    providerThreadId: string,
    serverName: string,
    enabled: boolean,
  ): Promise<void>;

  reloadSkills?(
    conn: AdapterConnection,
    providerThreadId: string,
    idle?: boolean,
  ): Promise<{
    skills: string[];
    commands: Array<{ name: string; description?: string; argumentHint?: string }>;
    pluginsReloaded: boolean;
  } | null>;

  rewindFiles?(
    conn: AdapterConnection,
    providerThreadId: string,
    userMessageId: string,
    dryRun: boolean,
  ): Promise<ThreadRewindFilesResponse | null>;

  stopTask?(conn: AdapterConnection, providerThreadId: string, taskId: string): Promise<void>;

  backgroundTasks?(
    conn: AdapterConnection,
    providerThreadId: string,
    toolUseId?: string,
  ): Promise<boolean>;

  listAgents?(
    conn: AdapterConnection,
    providerThreadId: string,
  ): Promise<RuntimeAgentInfo[] | null>;

  mcpSetServers?(
    conn: AdapterConnection,
    providerThreadId: string,
    servers: Record<string, RuntimeMcpServerConfig>,
  ): Promise<{ added: string[]; removed: string[]; errors: Record<string, string> } | null>;

  mcpSetPermissionMode?(
    conn: AdapterConnection,
    providerThreadId: string,
    serverName: string,
    mode: RuntimeMcpPermissionMode,
  ): Promise<{ warning?: string } | null>;

  mcpOauthLogin?(
    conn: AdapterConnection,
    providerThreadId: string,
    serverName: string,
  ): Promise<{ authorizationUrl: string | null; loginId: string | null } | null>;

  mcpReadResource?(
    conn: AdapterConnection,
    providerThreadId: string,
    serverName: string,
    uri: string,
  ): Promise<RuntimeMcpResourceContent[] | null>;

  getAccountInfo?(
    conn: AdapterConnection,
    providerThreadId: string,
  ): Promise<Omit<ThreadAccountResponse, "thread_id"> | null>;

  consumeResetCredit?(
    conn: AdapterConnection,
    providerThreadId: string,
  ): Promise<{ ok: boolean; outcome?: string | null; message?: string | null }>;

  startReview?(
    conn: AdapterConnection,
    providerThreadId: string,
    target: ThreadReviewTarget,
  ): Promise<{ turnId: string | null; reviewThreadId: string | null }>;

  formatElicitationResponse?(
    action: ElicitationAction,
    content: Record<string, unknown> | undefined,
  ): unknown;

  setThinking?(
    conn: AdapterConnection,
    providerThreadId: string,
    opts: {
      maxThinkingTokens?: number | null;
      thinkingDisplay?: "summarized" | "omitted" | "highlights" | null;
      touchTokens: boolean;
      touchDisplay: boolean;
    },
  ): Promise<boolean>;

  applyFlagSettings?(
    conn: AdapterConnection,
    providerThreadId: string,
    settings: Record<string, unknown>,
  ): Promise<boolean>;

  updateSettings?(
    conn: AdapterConnection,
    providerThreadId: string,
    source: ThreadSettingsSource,
    settings: Record<string, unknown>,
  ): Promise<boolean>;

  getOutputStyles?(
    conn: AdapterConnection,
    providerThreadId: string,
  ): Promise<{ currentStyle: string | null; availableStyles: string[] } | null>;

  reloadOutputStyles?(conn: AdapterConnection, providerThreadId: string): Promise<boolean>;

  reinitialize?(
    conn: AdapterConnection,
    providerThreadId: string,
  ): Promise<{ ok: boolean; message?: string }>;

  getAuthInfo?(
    conn: AdapterConnection,
    providerThreadId: string,
  ): Promise<{ methods: ThreadAuthMethodInfo[]; canLogout: boolean } | null>;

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

  cancelAuth?(conn: AdapterConnection, providerThreadId: string, loginId: string): Promise<boolean>;

  logoutAuth?(conn: AdapterConnection, providerThreadId: string): Promise<boolean>;

  approveGuardianDeniedAction?(
    conn: AdapterConnection,
    providerThreadId: string,
    event: Record<string, unknown>,
  ): Promise<boolean>;

  listRuntimeSkills?(
    conn: AdapterConnection,
    cwd: string,
    forceReload?: boolean,
  ): Promise<{ skills: RuntimeSkillInfo[]; errors: string[] } | null>;

  setRuntimeSkillEnabled?(
    conn: AdapterConnection,
    opts: { path?: string; name?: string; enabled: boolean },
  ): Promise<boolean>;

  listProviderTurns?(
    conn: AdapterConnection,
    providerThreadId: string,
    opts?: { cursor?: string | null; limit?: number; sortDirection?: "asc" | "desc" },
  ): Promise<{
    turns: ProviderTurnSummary[];
    nextCursor: string | null;
    backwardsCursor: string | null;
  } | null>;

  listProviderTurnItems?(
    conn: AdapterConnection,
    providerThreadId: string,
    opts?: { turnId?: string | null; cursor?: string | null; limit?: number; sortDirection?: "asc" | "desc" },
  ): Promise<{
    items: ProviderTurnItemEntry[];
    nextCursor: string | null;
    backwardsCursor: string | null;
  } | null>;

  readCodexConfig?(
    conn: AdapterConnection,
    providerThreadId: string,
    cwd: string,
  ): Promise<{
    config: Record<string, unknown> | null;
    experimentalFeatures: CodexExperimentalFeature[];
    permissionProfiles: CodexPermissionProfile[];
  } | null>;

  writeCodexConfig?(
    conn: AdapterConnection,
    edits: CodexConfigEdit[],
    reloadUserConfig?: boolean,
  ): Promise<boolean>;

  setExperimentalFeatures?(
    conn: AdapterConnection,
    enablement: Record<string, boolean>,
  ): Promise<boolean>;

  getWindowsSandboxReadiness?(conn: AdapterConnection): Promise<WindowsSandboxReadinessState | null>;

  startWindowsSandboxSetup?(
    conn: AdapterConnection,
    mode: "elevated" | "unelevated",
    cwd: string,
  ): Promise<boolean>;

  callMcpTool?(
    conn: AdapterConnection,
    providerThreadId: string,
    server: string,
    tool: string,
    args?: unknown,
  ): Promise<{ isError: boolean; content: unknown[]; structuredContent?: unknown } | null>;

  listHooks?(
    conn: AdapterConnection,
    providerThreadId: string,
    cwd: string,
  ): Promise<RuntimeHookEntry[] | null>;

  listCodexPlugins?(
    conn: AdapterConnection,
    providerThreadId: string,
    cwd: string,
    forceRefetch?: boolean,
  ): Promise<{ plugins: CodexPluginSummary[]; apps: CodexAppSummary[] } | null>;

  installCodexPlugin?(
    conn: AdapterConnection,
    opts: { pluginName: string; marketplacePath?: string | null; remoteMarketplaceName?: string | null },
  ): Promise<boolean>;

  uninstallCodexPlugin?(conn: AdapterConnection, pluginId: string): Promise<boolean>;

  listModelProviders?(
    conn: AdapterConnection,
  ): Promise<{
    defaultProviderId: string;
    canChangeDefault: boolean;
    providers: CodexModelProviderSummary[];
    capabilities: CodexModelProviderCapabilities | null;
  }>;

  setDefaultModelProvider?(conn: AdapterConnection, providerId: string): Promise<void>;

  writeModelProviderConfig?(
    conn: AdapterConnection,
    patch: CodexModelProviderPatch,
  ): Promise<CodexModelProviderSummary>;

  listProviderSessions?(
    conn: AdapterConnection,
    workdir: string,
  ): Promise<ProviderSessionSummary[] | null>;

  setAdditionalDirectories?(
    conn: AdapterConnection,
    providerThreadId: string,
    directories: string[],
  ): Promise<boolean>;

  renameSession?(conn: AdapterConnection, providerThreadId: string, name: string): Promise<void>;

  setSessionArchived?(conn: AdapterConnection, providerThreadId: string, archived: boolean): Promise<void>;

  archiveProviderSession?(conn: AdapterConnection, providerThreadId: string): Promise<boolean>;

  unarchiveProviderSession?(conn: AdapterConnection, providerThreadId: string): Promise<boolean>;

  getProviderSessionInfo?(
    conn: AdapterConnection,
    providerThreadId: string,
    opts?: { cwd?: string },
  ): Promise<{ info: ProviderSessionSummary | null; sessions?: ProviderSessionSummary[] } | null>;

  deleteSession?(conn: AdapterConnection, providerThreadId: string): Promise<void>;

  revertThread?(conn: AdapterConnection, providerThreadId: string, beforeTurnId: string): Promise<void>;

  getGoal?(conn: AdapterConnection, providerThreadId: string): Promise<ThreadGoalInfo | null>;

  setGoal?(
    conn: AdapterConnection,
    providerThreadId: string,
    input: {
      objective?: string | null;
      status?: CodexThreadGoalStatus | null;
      tokenBudget?: number | null;
    },
  ): Promise<ThreadGoalInfo>;

  clearGoal?(conn: AdapterConnection, providerThreadId: string): Promise<boolean>;

  injectItems?(
    conn: AdapterConnection,
    providerThreadId: string,
    items: Array<Record<string, unknown>>,
  ): Promise<void>;

  listTurns?(conn: AdapterConnection, providerThreadId: string): Promise<string[] | null>;

  shellCommand?(
    conn: AdapterConnection,
    providerThreadId: string,
    command: string,
    timeoutMs?: number | null,
  ): Promise<void>;

  forkProviderSession?(
    conn: AdapterConnection,
    providerThreadId: string,
    upToId?: string | null,
    opts?: {
      cwd?: string;
      ctx?: ManagedSessionContext;
    },
  ): Promise<string | null>;

  interrupt(conn: AdapterConnection, providerThreadId: string, turnId: string): Promise<void>;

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
