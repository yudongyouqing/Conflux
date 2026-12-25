import {
  WEB_CONSOLE_ID,
  type AgentTemplate,
  type AgentThread,
  type ApprovalDecision,
  type ApprovalMode,
  type ArchivedSessionSummary,
  type BackdropMediaListResponse,
  type DeleteBackdropMediaResponse,
  type UploadBackdropMediaResponse,
  type CliProbeEntry,
  type CodexModelProviderDefaultResponse,
  type CodexModelProviderPatch,
  type CodexModelProviderWriteResponse,
  type CodexModelProvidersResponse,
  type ContextEntry,
  type ContextKind,
  type DeploySkillRequest,
  type DiscoveredProjectCandidate,
  type FederationSettings,
  type ForkHandoffResult,
  type GitActionResult,
  type GitCommitResult,
  type GitCreatePrResult,
  type GitDiffResponse,
  type GitMergeResult,
  type GitPushResult,
  type GitReviewScope,
  type GitStatusResponse,
  type Graph,
  type HandoffResult,
  type IncomingCallMode,
  type RuntimeAgentDefinition,
  type RuntimeMcpPermissionMode,
  type RuntimeMcpServerConfig,
  type RuntimePrewarmResponse,
  type ManagedDeliveryMode,
  type Message,
  type MicaBadgeState,
  type PromptAttachment,
  type PromptAttachmentMimeType,
  type MicaDomainInfo,
  type MicaOpenMode,
  type MicaPaneInfo,
  type MicaPaneSignal,
  type MicaReadResult,
  type MicaSplitDirection,
  type MicaStatusResponse,
  type OpenSystemTerminalResponse,
  type PrDetailResponse,
  type PrListResponse,
  type PrSummary,
  type PrMergeResult,
  type Project,
  type ProjectFileMatch,
  type RemoteNodeWorkspaceResponse,
  type CreatePluginThemeRequest,
  type CreatePluginThemeResponse,
  type DeletePluginResponse,
  type PluginInventoryResponse,
  type PluginScopeSelection,
  type PluginCommandRunRequest,
  type PluginCommandRunResponse,
  type PluginCommandsResponse,
  type PluginSettingsResponse,
  type PluginViewRenderResponse,
  type PluginViewsResponse,
  type ReloadPluginResponse,
  type TogglePluginRequest,
  type TogglePluginResponse,
  type TrustPluginRequest,
  type TrustPluginResponse,
  type UpdatePluginSettingsRequest,
  type UpdatePluginThemeRequest,
  type UpdatePluginThemeResponse,
  type Room,
  type RoomTask,
  type RuntimeId,
  type RuntimeSettings,
  type SkillContentResponse,
  type SkillInventoryResponse,
  type SystemNetworkInfo,
  type TakeoverMode,
  type ThreadTakeoverResponse,
  type ToolApprovalDecision,
  type ToolApprovalDecideResponse,
  type ToolInvokeRequest,
  type ToolInvokeResponse,
  type ToolInvocationsResponse,
  type ToolInventoryResponse,
  type PendingToolApproval,
  type ToolPolicyUpdateRequest,
  type ToolPolicyUpdateResponse,
  type ThreadApproval,
  type ThreadAgentsResponse,
  type ThreadBackgroundTasksResponse,
  type ThreadCompactResponse,
  type ThreadAccountResponse,
  type ThreadCommandExecuteRequest,
  type ThreadCommandExecuteResponse,
  type ThreadCommandsResponse,
  type ThreadContextUsageResponse,
  type ThreadDetailResponse,
  type ThreadAttachmentUploadResponse,
  type ThreadEvent,
  type ThreadExportResponse,
  type ThreadForkResponse,
  type ThreadGoalClearResponse,
  type ThreadGoalResponse,
  type ThreadInjectResponse,
  type ThreadMcpOauthLoginResponse,
  type ThreadMcpPermissionModeResponse,
  type ThreadMcpResourceResponse,
  type ThreadMcpServerActionResponse,
  type ThreadMcpSetServersResponse,
  type ThreadRevertResponse,
  type ThreadReinitializeResponse,
  type ThreadReviewResponse,
  type ThreadOutputStylesResponse,
  type ThreadSdkConfig,
  type ThreadSettingsSource,
  type ThreadAuthInfoResponse,
  type TurnSkillReference,
  type ThreadAuthLoginResponse,
  type ThreadCodexConfigResponse,
  type ThreadCodexPluginsResponse,
  type ThreadGuardianApproveResponse,
  type ThreadHooksResponse,
  type ThreadMcpToolCallResponse,
  type ThreadProviderItemsResponse,
  type ThreadProviderTurnsResponse,
  type ThreadResetCreditResponse,
  type ThreadRuntimeSkillsResponse,
  type CodexThreadGoalStatus,
  type ThreadWindowsSandboxResponse,
  type CodexConfigEdit,
  type ProviderSessionInfoResponse,
  type ThreadShellResponse,
  type ThreadSubagentsResponse,
  type ThreadMcpServersResponse,
  type ThreadReloadSkillsResponse,
  type ThreadRewindFilesRequest,
  type ThreadRewindFilesResponse,
  type ThreadRun,
  type ThreadSideQuestionResponse,
  type ThreadStopTaskResponse,
  type ThreadTranscriptResponse,
  type SubagentMessagesResponse,
  type ToggleSkillRequest,
  type TranscriptSearchResponse,
  type WorkflowDefinition,
  type WorkflowRun,
  type WorkflowStepDefinition,
  type WorkspaceCreateMode,
  type WorkspaceFileContent,
  type WorkspaceFileEntry,
  type WorkspaceTerminalRunResult,
  type WorkspaceTreeResponse,
} from "@conflux/shared";

const BASE = (import.meta.env as { VITE_API_BASE?: string } | undefined)?.VITE_API_BASE || "";

const CONSOLE_FEDERATION_SECRET_KEY = "conflux.console-federation-secret";

/**
 * Remote-console bootstrap: when the server is bound to the LAN / Tailnet,
 * console-only mutations require the federation shared secret. Opening the
 * workspace once with `?conflux_secret=<secret>` stashes it for this browser
 * (and scrubs it from the address bar) so every API call carries it.
 */
function readConsoleFederationSecret(): string {
  if (typeof window === "undefined") return "";
  try {
    const fromUrl = new URLSearchParams(window.location.search).get("conflux_secret");
    if (fromUrl) {
      // Server-side secrets are printable ASCII only; anything else is a
      // crafted or mangled link and must never reach request headers (an
      // invalid header value would break every subsequent API call).
      if (/^[\x20-\x7e]+$/.test(fromUrl)) {
        window.localStorage.setItem(CONSOLE_FEDERATION_SECRET_KEY, fromUrl);
      }
      const cleaned = new URL(window.location.href);
      cleaned.searchParams.delete("conflux_secret");
      window.history.replaceState(null, "", cleaned);
    }
    return window.localStorage.getItem(CONSOLE_FEDERATION_SECRET_KEY) ?? "";
  } catch {
    return "";
  }
}

const consoleFederationSecret = readConsoleFederationSecret();

/** Events requested per `/threads/:id/events` page (a full page may mean more remain). */
export const THREAD_EVENTS_PAGE_SIZE = 500;

export function apiUrl(path: string): string {
  return `${BASE}${path}`;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = {
    "X-Session-Id": WEB_CONSOLE_ID,
    ...(consoleFederationSecret ? { "X-Conflux-Federation-Secret": consoleFederationSecret } : {}),
    ...(init.headers as Record<string, string> | undefined),
  };
  if (init.body !== undefined && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json";
  }
  const res = await fetch(apiUrl(path), { ...init, headers });
  const text = await res.text();
  let payload: unknown = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = text;
    }
  }
  if (!res.ok) {
    const msg =
      (payload && typeof payload === "object" && "message" in payload
        ? String((payload as { message?: unknown }).message)
        : null) ||
      (payload && typeof payload === "object" && "error" in payload
        ? String((payload as { error?: unknown }).error)
        : null) ||
      `HTTP ${res.status}`;
    const err = new Error(msg) as Error & { status?: number; payload?: unknown };
    err.status = res.status;
    err.payload = payload;
    throw err;
  }
  return payload as T;
}

/**
 * Parsed 409 WORKTREE_DIRTY refusal (thrown by `request` when the server
 * blocks worktree cleanup). `count` is null when the server could not verify
 * dirtiness (crashed git state) — both shapes offer the same force escape.
 */
export interface WorktreeDirtyRefusal {
  count: number | null;
}

export function readWorktreeDirtyRefusal(err: unknown): WorktreeDirtyRefusal | null {
  if (!(err instanceof Error)) return null;
  const { status, payload } = err as Error & { status?: unknown; payload?: unknown };
  if (status !== 409 || !payload || typeof payload !== "object") return null;
  const body = payload as { code?: unknown; dirty_count?: unknown };
  if (body.code !== "WORKTREE_DIRTY") return null;
  return {
    count:
      typeof body.dirty_count === "number" && Number.isFinite(body.dirty_count)
        ? body.dirty_count
        : null,
  };
}

export const api = {
  // Workspace tree, network & system
  getWorkspaceTree: () => request<WorkspaceTreeResponse>("/workspace/tree"),
  getGraph: () => request<Graph>("/graph"),
  getNetworkInfo: () => request<SystemNetworkInfo>("/system/network"),
  setTailscaleServe: (enabled: boolean) =>
    request<{ ok: boolean; enabled: boolean; https_url: string | null; message: string }>(
      "/system/tailscale/serve",
      { method: "POST", body: JSON.stringify({ enabled }) },
    ),
  getFederationNodes: () =>
    request<{
      nodes: Array<{
        node_id: string;
        base_url: string;
        hostname: string;
        connected: boolean;
        thread_count: number;
      }>;
      settings: FederationSettings;
    }>("/federation/nodes"),
  getRemoteNodeWorkspace: (nodeId: string) =>
    request<RemoteNodeWorkspaceResponse>(
      `/federation/nodes/${encodeURIComponent(nodeId)}/workspace`,
    ),
  saveFederationSettings: (
    patch: Partial<Omit<FederationSettings, "has_secret">> & {
      /** Only sent when the user typed/cleared a value; empty string clears. */
      federation_secret?: string;
    },
  ) =>
    request<{ settings: FederationSettings }>("/federation/settings", {
      method: "PUT",
      body: JSON.stringify(patch),
    }),
  refreshFederationDiscovery: () => request<{ ok: boolean }>("/federation/refresh", { method: "POST" }),
  testFederationNode: (baseUrl: string) =>
    request<{
      ok: boolean;
      secret_valid: boolean | null;
      rtt_ms: number;
      status: number | null;
      error?: string;
      node_id?: string | null;
      hostname?: string | null;
      version?: string | null;
      active_threads?: number | null;
    }>("/federation/nodes/test", {
      method: "POST",
      body: JSON.stringify({ base_url: baseUrl }),
    }),
  probeRuntimes: (refresh = false) =>
    request<{ runtimes: CliProbeEntry[] }>(`/runtimes/probe${refresh ? "?refresh=1" : ""}`),
  getSettings: () => request<{ settings: RuntimeSettings }>("/settings"),
  saveSettings: (patch: Partial<RuntimeSettings>) =>
    request<{ settings: RuntimeSettings }>("/settings", {
      method: "PUT",
      body: JSON.stringify(patch),
    }),
  resetAllSettingsAndStorage: () =>
    request<{
      ok: true;
      cleared_tables: number;
      cleared_paths: number;
      /**
       * dataDir entry names locked on disk (EBUSY/EPERM) that could not be
       * deleted. Optional: servers predating this field simply omit it and
       * the UI falls back to the plain reload.
       */
      failed_paths?: string[];
    }>("/settings/reset-all", {
      method: "POST",
      body: JSON.stringify({ confirm: "RESET_ALL" }),
    }),

  // MCP Mesh Calls & Per-node Incoming Policy
  listMeshCalls: (status: "active" | "history" | "all" = "all", limit = 100) =>
    request<{ calls: Message[] }>(`/mesh/calls?status=${status}&limit=${limit}`),
  createMeshCall: (body: {
    from_thread?: string;
    to_thread: string;
    question: string;
    context?: string | null;
  }) =>
    request<{ message: Message; delivered: boolean; delivery_method: string }>("/mesh/calls", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  approveMeshCall: (id: number) =>
    request<{ message: Message; delivered: boolean; delivery_method: string }>(
      `/mesh/calls/${id}/approve`,
      { method: "POST" },
    ),
  hangupMeshCall: (id: number, reason?: string) =>
    request<{ message: Message }>(`/mesh/calls/${id}/hangup`, {
      method: "POST",
      body: JSON.stringify({ ...(reason ? { reason } : {}) }),
    }),
  setIncomingCallMode: (threadId: string, incoming_call_mode: IncomingCallMode) =>
    request<{ thread: AgentThread }>(`/threads/${threadId}/call-mode`, {
      method: "POST",
      body: JSON.stringify({ incoming_call_mode }),
    }),

  // Projects
  listProjects: () => request<{ projects: Project[] }>("/projects"),
  listDiscoveredProjects: () =>
    request<{ projects: DiscoveredProjectCandidate[] }>("/projects/discovered"),
  createProject: (body: { root_path: string; name?: string }) =>
    request<{ project: Project }>("/projects", { method: "POST", body: JSON.stringify(body) }),
  deleteProject: (id: number) => request<{ ok: boolean }>(`/projects/${id}`, { method: "DELETE" }),
  searchProjectFiles: (projectId: number, q: string) =>
    request<{ files: ProjectFileMatch[] }>(
      `/projects/${projectId}/files?q=${encodeURIComponent(q)}&limit=25`,
    ),

  // Templates (legacy compatibility)
  listTemplates: () => request<{ templates: AgentTemplate[] }>("/templates"),

  // Agent Threads (Workspaces)
  createThread: (body: {
    project_id?: number | null;
    workdir?: string;
    name?: string;
    runtime: RuntimeId;
    model?: string | null;
    instructions?: string | null;
    approval_mode?: ApprovalMode;
    use_worktree?: boolean;
    workspace_mode?: WorkspaceCreateMode;
    branch_name?: string | null;
    pr_number?: number | string | null;
    initial_prompt?: string | null;
    agent?: string | null;
    agents?: Record<string, RuntimeAgentDefinition> | null;
    max_budget_usd?: number | null;
    max_turns?: number | null;
    fallback_model?: string | null;
    thinking_display?: string | null;
    additional_dirs?: string[] | null;
    sandbox_enabled?: boolean;
    output_schema?: Record<string, unknown> | null;
    sdk_config?: ThreadSdkConfig | null;
    remote_node_id?: string | null;
  }) =>
    request<{ thread: AgentThread }>("/threads", { method: "POST", body: JSON.stringify(body) }),
  getThreadDetail: (id: string) => request<ThreadDetailResponse>(`/threads/${id}`),
  getThreadAccount: (id: string) => request<ThreadAccountResponse>(`/threads/${id}/account`),
  consumeCodexResetCredit: (id: string) =>
    request<ThreadResetCreditResponse>(`/threads/${id}/account/reset-credit`, { method: "POST" }),
  startThreadReview: (
    id: string,
    target:
      | { type: "uncommitted" }
      | { type: "base_branch"; branch: string }
      | { type: "commit"; sha: string }
      | { type: "custom"; instructions: string },
  ) =>
    request<ThreadReviewResponse>(`/threads/${id}/review`, {
      method: "POST",
      body: JSON.stringify({ target }),
    }),
  getThreadGoal: (id: string) => request<ThreadGoalResponse>(`/threads/${id}/goal`),
  setThreadGoal: (
    id: string,
    body: { objective?: string | null; status?: CodexThreadGoalStatus | null; token_budget?: number | null },
  ) =>
    request<ThreadGoalResponse>(`/threads/${id}/goal`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  clearThreadGoal: (id: string) =>
    request<ThreadGoalClearResponse>(`/threads/${id}/goal`, { method: "DELETE" }),
  injectThreadContext: (id: string, text: string) =>
    request<ThreadInjectResponse>(`/threads/${id}/inject`, {
      method: "POST",
      body: JSON.stringify({ text }),
    }),
  setThreadThinking: (
    id: string,
    body: {
      max_thinking_tokens?: number | null;
      thinking_display?: "summarized" | "omitted" | "highlights" | null;
    },
  ) =>
    request<{ ok: boolean; supported: boolean; thread: AgentThread }>(`/threads/${id}/thinking`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  applyThreadFlagSettings: (id: string, settings: Record<string, unknown>) =>
    request<{ ok: boolean; supported: boolean }>(`/threads/${id}/flag-settings`, {
      method: "POST",
      body: JSON.stringify({ settings }),
    }),
  getThreadOutputStyles: (id: string) =>
    request<ThreadOutputStylesResponse>(`/threads/${id}/output-styles`),
  reloadThreadOutputStyles: (id: string) =>
    request<ThreadOutputStylesResponse & { ok: boolean }>(`/threads/${id}/output-styles/reload`, {
      method: "POST",
    }),
  updateThreadRuntimeSettings: (
    id: string,
    source: ThreadSettingsSource,
    settings: Record<string, unknown>,
  ) =>
    request<{ ok: boolean; supported: boolean }>(`/threads/${id}/settings`, {
      method: "POST",
      body: JSON.stringify({ source, settings }),
    }),
  getProviderSessionInfo: (id: string, includeMessages = false) =>
    request<ProviderSessionInfoResponse>(
      `/threads/${id}/provider-session${includeMessages ? "?messages=1" : ""}`,
    ),
  getThreadAuthInfo: (id: string) => request<ThreadAuthInfoResponse>(`/threads/${id}/auth`),
  authenticateThread: (id: string, methodId: string, apiKey?: string) =>
    request<ThreadAuthLoginResponse>(`/threads/${id}/auth/login`, {
      method: "POST",
      body: JSON.stringify({ method_id: methodId, ...(apiKey ? { api_key: apiKey } : {}) }),
    }),
  cancelThreadAuth: (id: string, loginId: string) =>
    request<{ ok: boolean; supported: boolean }>(`/threads/${id}/auth/cancel`, {
      method: "POST",
      body: JSON.stringify({ login_id: loginId }),
    }),
  logoutThreadAuth: (id: string) =>
    request<{ ok: boolean; supported: boolean }>(`/threads/${id}/auth/logout`, {
      method: "POST",
    }),
  approveGuardianDeniedAction: (id: string, reviewId?: string, event?: Record<string, unknown>) =>
    request<ThreadGuardianApproveResponse>(`/threads/${id}/guardian/approve`, {
      method: "POST",
      body: JSON.stringify({
        ...(reviewId ? { review_id: reviewId } : {}),
        ...(event ? { event } : {}),
      }),
    }),
  listThreadRuntimeSkills: (id: string, forceReload = false) =>
    request<ThreadRuntimeSkillsResponse>(
      `/threads/${id}/runtime-skills${forceReload ? "?force_reload=1" : ""}`,
    ),
  toggleThreadRuntimeSkill: (
    id: string,
    opts: { path?: string; name?: string; enabled: boolean },
  ) =>
    request<{ ok: boolean; supported: boolean }>(`/threads/${id}/runtime-skills/toggle`, {
      method: "POST",
      body: JSON.stringify(opts),
    }),
  listThreadProviderTurns: (
    id: string,
    opts: { cursor?: string; limit?: number; sort?: "asc" | "desc" } = {},
  ) => {
    const qs = new URLSearchParams();
    if (opts.cursor) qs.set("cursor", opts.cursor);
    if (opts.limit) qs.set("limit", String(opts.limit));
    if (opts.sort) qs.set("sort", opts.sort);
    return request<ThreadProviderTurnsResponse>(
      `/threads/${id}/provider-turns${qs.toString() ? `?${qs.toString()}` : ""}`,
    );
  },
  listThreadProviderItems: (
    id: string,
    opts: { turnId?: string; cursor?: string; limit?: number; sort?: "asc" | "desc" } = {},
  ) => {
    const qs = new URLSearchParams();
    if (opts.turnId) qs.set("turn_id", opts.turnId);
    if (opts.cursor) qs.set("cursor", opts.cursor);
    if (opts.limit) qs.set("limit", String(opts.limit));
    if (opts.sort) qs.set("sort", opts.sort);
    return request<ThreadProviderItemsResponse>(
      `/threads/${id}/provider-items${qs.toString() ? `?${qs.toString()}` : ""}`,
    );
  },
  getThreadCodexConfig: (id: string) =>
    request<ThreadCodexConfigResponse>(`/threads/${id}/codex/config`),
  writeThreadCodexConfig: (id: string, edits: CodexConfigEdit[], reloadUserConfig = true) =>
    request<{ ok: boolean; supported: boolean }>(`/threads/${id}/codex/config`, {
      method: "POST",
      body: JSON.stringify({ edits, reload_user_config: reloadUserConfig }),
    }),
  setThreadExperimentalFeatures: (id: string, enablement: Record<string, boolean>) =>
    request<{ ok: boolean; supported: boolean }>(`/threads/${id}/codex/experimental-features`, {
      method: "POST",
      body: JSON.stringify({ enablement }),
    }),
  getThreadWindowsSandbox: (id: string) =>
    request<ThreadWindowsSandboxResponse>(`/threads/${id}/codex/windows-sandbox`),
  startThreadWindowsSandboxSetup: (id: string, mode: "elevated" | "unelevated") =>
    request<{ ok: boolean; supported: boolean }>(`/threads/${id}/codex/windows-sandbox/setup`, {
      method: "POST",
      body: JSON.stringify({ mode }),
    }),
  callThreadMcpTool: (id: string, server: string, tool: string, args?: unknown) =>
    request<ThreadMcpToolCallResponse>(`/threads/${id}/mcp/tools/call`, {
      method: "POST",
      body: JSON.stringify({ server, tool, ...(args !== undefined ? { arguments: args } : {}) }),
    }),
  listThreadHooks: (id: string) => request<ThreadHooksResponse>(`/threads/${id}/hooks`),
  listThreadCodexPlugins: (id: string, forceRefetch = false) =>
    request<ThreadCodexPluginsResponse>(
      `/threads/${id}/codex/plugins${forceRefetch ? "?force_refetch=1" : ""}`,
    ),
  installThreadCodexPlugin: (
    id: string,
    opts: { plugin_name: string; marketplace_path?: string | null; remote_marketplace_name?: string | null },
  ) =>
    request<{ ok: boolean; supported: boolean }>(`/threads/${id}/codex/plugins/install`, {
      method: "POST",
      body: JSON.stringify(opts),
    }),
  uninstallThreadCodexPlugin: (id: string, pluginId: string) =>
    request<{ ok: boolean; supported: boolean }>(`/threads/${id}/codex/plugins/uninstall`, {
      method: "POST",
      body: JSON.stringify({ plugin_id: pluginId }),
    }),
  getCodexModelProviders: (id: string) =>
    request<CodexModelProvidersResponse>(`/threads/${id}/codex/model-providers`),
  setCodexDefaultModelProvider: (id: string, providerId: string) =>
    request<CodexModelProviderDefaultResponse>(`/threads/${id}/codex/model-providers/default`, {
      method: "PUT",
      body: JSON.stringify({ provider_id: providerId }),
    }),
  writeCodexModelProviderConfig: (id: string, settings: CodexModelProviderPatch) =>
    request<CodexModelProviderWriteResponse>(`/threads/${id}/codex/model-providers`, {
      method: "PUT",
      body: JSON.stringify({ settings }),
    }),
  setThreadAdditionalDirs: (id: string, additionalDirs: string[]) =>
    request<{ ok: boolean; applied_live: boolean; thread: AgentThread }>(
      `/threads/${id}/additional-dirs`,
      {
        method: "PUT",
        body: JSON.stringify({ additional_dirs: additionalDirs }),
      },
    ),
  updateThreadSdkConfig: (id: string, sdkConfig: Record<string, unknown>) =>
    request<{ ok: true; thread: AgentThread }>(
      `/threads/${id}/sdk-config`,
      {
        method: "PUT",
        body: JSON.stringify({ sdk_config: sdkConfig }),
      },
    ),
  respondElicitation: (
    threadId: string,
    requestId: string,
    action: "accept" | "decline" | "cancel",
    content?: Record<string, unknown>,
  ) =>
    request<{ ok: true }>(
      `/threads/${threadId}/elicitations/${encodeURIComponent(requestId)}/respond`,
      {
        method: "POST",
        body: JSON.stringify({ action, ...(content ? { content } : {}) }),
      },
    ),
  deleteThread: (id: string, removeWorktree = false) =>
    request<{ ok: boolean }>(`/threads/${id}?remove_worktree=${removeWorktree ? "1" : "0"}`, {
      method: "DELETE",
    }),
  dismissThread: (id: string) =>
    request<{ ok: boolean; id: string }>(`/threads/${id}/dismiss`, { method: "POST" }),
  listThreadEvents: (id: string, after = 0) =>
    request<{ events: ThreadEvent[] }>(`/threads/${id}/events?after=${after}&limit=${THREAD_EVENTS_PAGE_SIZE}`),
  sendPrompt: (
    id: string,
    body: {
      prompt: string;
      delivery_mode?: ManagedDeliveryMode;
      room_id?: number | null;
      /** References to images already uploaded through `uploadThreadAttachment`. */
      attachments?: PromptAttachment[];
      /** Explicit native skill references for runtimes supporting `UserInput { type: "skill" }` (Codex `$skill`). */
      skills?: TurnSkillReference[];
    },
  ) =>
    request<{ run: ThreadRun | null; steered?: boolean }>(`/threads/${id}/prompt`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  steerThread: (id: string, text: string) =>
    request<{ accepted: boolean; reason?: string }>(`/threads/${id}/steer`, {
      method: "POST",
      body: JSON.stringify({ text }),
    }),
  interruptThread: (id: string) =>
    request<{ accepted: boolean; reason?: string }>(`/threads/${id}/interrupt`, { method: "POST" }),
  stopThread: (id: string) =>
    request<{ thread: AgentThread }>(`/threads/${id}/stop`, { method: "POST" }),
  resumeThread: (id: string) =>
    request<{ thread: AgentThread }>(`/threads/${id}/resume`, { method: "POST" }),
  switchThreadModel: (id: string, model: string) =>
    request<{ thread: AgentThread; hotSwitched: boolean }>(`/threads/${id}/model`, {
      method: "POST",
      body: JSON.stringify({ model }),
    }),
  setApprovalMode: (id: string, approval_mode: ApprovalMode) =>
    request<{ thread: AgentThread }>(`/threads/${id}/approval-mode`, {
      method: "POST",
      body: JSON.stringify({ approval_mode }),
    }),
  renameThread: (id: string, name: string) =>
    request<{ thread: AgentThread }>(`/threads/${id}/name`, {
      method: "POST",
      body: JSON.stringify({ name }),
    }),
  forkAndHandoff: (
    id: string,
    body: {
      target_runtime: RuntimeId;
      model?: string | null;
      name?: string;
      prompt?: string;
      approval_mode?: ApprovalMode;
    },
  ) =>
    request<ForkHandoffResult>(`/threads/${id}/fork-handoff`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  resolveApproval: (
    threadId: string,
    approvalId: number,
    body: { decision: ApprovalDecision; option_id?: string; answers?: Record<string, string | string[]> },
  ) =>
    request<{ ok: boolean }>(`/threads/${threadId}/approvals/${approvalId}`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  listPendingApprovals: (roomId?: number) =>
    request<{ approvals: ThreadApproval[] }>(
      `/approvals/pending${roomId !== undefined ? `?room_id=${roomId}` : ""}`,
    ),
  rollbackCheckpoint: (threadId: string, checkpointId: number) =>
    request<{ ok: boolean; checkpoint_id: number }>(
      `/threads/${threadId}/checkpoints/${checkpointId}/rollback`,
      { method: "POST" },
    ),
  searchThreadFiles: (threadId: string, q: string) =>
    request<{ files: ProjectFileMatch[] }>(
      `/threads/${threadId}/files?q=${encodeURIComponent(q)}&limit=25`,
    ),

  // Local session discovery: transcript sync, backward pagination, FTS5 search, export & takeover
  getThreadTranscript: (threadId: string, cursor = 0, limit = 400) =>
    request<ThreadTranscriptResponse>(
      `/threads/${threadId}/transcript?cursor=${cursor}&limit=${limit}`,
    ),
  getThreadTranscriptBefore: (threadId: string, before: number, limit = 200) =>
    request<ThreadTranscriptResponse>(
      `/threads/${threadId}/transcript?before=${before}&limit=${limit}`,
    ),
  searchTranscripts: (
    q: string,
    opts: { thread_id?: string; limit?: number; signal?: AbortSignal } = {},
  ) => {
    const qs = new URLSearchParams({ q });
    if (opts.thread_id) qs.set("thread_id", opts.thread_id);
    if (opts.limit) qs.set("limit", String(opts.limit));
    return request<TranscriptSearchResponse>(`/transcripts/search?${qs.toString()}`, {
      signal: opts.signal,
    });
  },
  exportThreadMarkdown: (
    threadId: string,
    opts: { includeTools?: boolean; includeThinking?: boolean; limit?: number } = {},
  ) => {
    const qs = new URLSearchParams({ format: "markdown" });
    if (opts.includeTools === false) qs.set("include_tools", "0");
    if (opts.includeThinking) qs.set("include_thinking", "1");
    if (opts.limit) qs.set("limit", String(opts.limit));
    return request<ThreadExportResponse>(`/threads/${threadId}/export?${qs.toString()}`);
  },
  searchArchiveSessions: (
    q: string,
    runtime?: string,
    limit = 50,
    opts?: { dir?: string; includeRecent?: boolean; days?: number; catalog?: boolean },
  ) => {
    const qs = new URLSearchParams();
    if (q) qs.set("q", q);
    if (runtime) qs.set("runtime", runtime);
    if (opts?.dir) qs.set("dir", opts.dir);
    if (opts?.catalog) qs.set("catalog", "1");
    if (opts?.includeRecent) qs.set("include_recent", "1");
    if (opts?.days) qs.set("days", String(opts.days));
    qs.set("limit", String(limit));
    return request<{ sessions: ArchivedSessionSummary[]; has_more: boolean }>(
      `/threads/archive?${qs.toString()}`,
    );
  },
  importArchiveSession: (body: {
    runtime: RuntimeId;
    external_session_id: string;
    ensure_project?: boolean;
  }) =>
    request<{ thread: AgentThread }>("/threads/archive/import", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  listRemoteArchivedSessions: (
    nodeId: string,
    opts?: { q?: string; dir?: string; includeRecent?: boolean; days?: number; catalog?: boolean },
    limit = 50,
  ) => {
    const qs = new URLSearchParams();
    if (opts?.q) qs.set("q", opts.q);
    if (opts?.dir) qs.set("dir", opts.dir);
    if (opts?.catalog) qs.set("catalog", "1");
    if (opts?.includeRecent) qs.set("include_recent", "1");
    if (opts?.days) qs.set("days", String(opts.days));
    qs.set("limit", String(limit));
    return request<{ sessions: ArchivedSessionSummary[]; has_more: boolean }>(
      `/federation/nodes/${encodeURIComponent(nodeId)}/archive?${qs.toString()}`,
    );
  },
  importRemoteArchivedSession: (
    nodeId: string,
    body: {
      runtime: RuntimeId;
      external_session_id: string;
      ensure_project?: boolean;
    },
  ) =>
    request<{ thread: AgentThread }>(
      `/federation/nodes/${encodeURIComponent(nodeId)}/archive/import`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  getTakeoverSettings: () => request<{ takeover_mode: TakeoverMode }>("/settings/takeover"),
  saveTakeoverSettings: (takeover_mode: TakeoverMode) =>
    request<{ takeover_mode: TakeoverMode }>("/settings/takeover", {
      method: "PUT",
      body: JSON.stringify({ takeover_mode }),
    }),
  takeoverThread: (threadId: string, body: { prompt: string; mode?: TakeoverMode }) =>
    request<ThreadTakeoverResponse>(
      `/threads/${threadId}/takeover`,
      { method: "POST", body: JSON.stringify(body) },
    ),

  // Workspace Git & PR
  getGitStatus: (threadId: string, scope: GitReviewScope = "uncommitted") =>
    request<GitStatusResponse>(
      `/threads/${threadId}/git/status${scope !== "uncommitted" ? `?scope=${encodeURIComponent(scope)}` : ""}`,
    ),
  getGitDiff: (threadId: string, path?: string | null, scope: GitReviewScope = "uncommitted") => {
    const qs = new URLSearchParams();
    if (path) qs.set("path", path);
    if (scope !== "uncommitted") qs.set("scope", scope);
    const suffix = qs.toString();
    return request<GitDiffResponse>(`/threads/${threadId}/git/diff${suffix ? `?${suffix}` : ""}`);
  },
  askSideQuestion: (threadId: string, question: string) =>
    request<ThreadSideQuestionResponse>(`/threads/${threadId}/side-question`, {
      method: "POST",
      body: JSON.stringify({ question }),
    }),
  stageGitFiles: (threadId: string, body: { paths?: string[]; staged: boolean }) =>
    request<GitStatusResponse>(`/threads/${threadId}/git/stage`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  commitGitChanges: (threadId: string, message: string) =>
    request<GitCommitResult>(`/threads/${threadId}/git/commit`, {
      method: "POST",
      body: JSON.stringify({ message }),
    }),
  pushGitBranch: (threadId: string) =>
    request<GitPushResult>(`/threads/${threadId}/git/push`, { method: "POST" }),
  stageGitHunk: (threadId: string, patch: string, unstage = false) =>
    request<GitActionResult>(`/threads/${threadId}/git/stage-hunk`, {
      method: "POST",
      body: JSON.stringify({ patch, unstage }),
    }),
  revertGitHunk: (threadId: string, patch: string) =>
    request<GitActionResult>(`/threads/${threadId}/git/revert-hunk`, {
      method: "POST",
      body: JSON.stringify({ patch }),
    }),
  revertGitFile: (threadId: string, path: string) =>
    request<GitActionResult>(`/threads/${threadId}/git/revert-file`, {
      method: "POST",
      body: JSON.stringify({ path }),
    }),
  listPulls: (threadId: string, limit: number) =>
    request<PrListResponse>("/threads/" + threadId + "/git/pulls?limit=" + limit),
  projectPull: (projectId: number, number: number) =>
    request<PrSummary>("/projects/" + projectId + "/git/pulls/" + number),
  getPrDetail: (threadId: string, number?: number) =>
    request<PrDetailResponse>(`/threads/${threadId}/git/pr-detail` + (number ? "?number=" + number : "")),
  createWorktreePr: (
    threadId: string,
    body: { title?: string; body?: string; draft?: boolean } = {},
  ) =>
    request<GitCreatePrResult>(`/threads/${threadId}/git/pr`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  mergeGitPr: (
    threadId: string,
    body: {
      method?: "squash" | "merge" | "rebase";
      cleanup_worktree?: boolean;
      force?: boolean;
    } = {},
  ) =>
    request<PrMergeResult>(`/threads/${threadId}/git/pr/merge`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  mergeWorktree: (threadId: string) =>
    request<GitMergeResult>(`/threads/${threadId}/git/merge`, { method: "POST" }),
  cleanupWorktree: (threadId: string, opts: { force?: boolean } = {}) =>
    request<{ thread: AgentThread }>(`/threads/${threadId}/worktree/cleanup`, {
      method: "POST",
      ...(opts.force ? { body: JSON.stringify({ force: true }) } : {}),
    }),

  // Workspace Tools: Embedded Terminal, File Explorer, Live Preview
  execTerminalCommand: (threadId: string, command: string) =>
    request<WorkspaceTerminalRunResult>(`/threads/${threadId}/terminal/exec`, {
      method: "POST",
      body: JSON.stringify({ command }),
    }),
  openSystemTerminal: (threadId: string) =>
    request<OpenSystemTerminalResponse>(`/threads/${threadId}/terminal/open-system`, {
      method: "POST",
    }),
  listWorkspaceFiles: (threadId: string, path = "") =>
    request<{ entries: WorkspaceFileEntry[] }>(
      `/threads/${threadId}/fs/tree${path ? `?path=${encodeURIComponent(path)}` : ""}`,
    ),
  readWorkspaceFile: (threadId: string, path: string) =>
    request<WorkspaceFileContent>(
      `/threads/${threadId}/fs/read?path=${encodeURIComponent(path)}`,
    ),
  savePreviewUrl: (threadId: string, preview_url: string | null) =>
    request<{ thread: AgentThread }>(`/threads/${threadId}/preview`, {
      method: "PUT",
      body: JSON.stringify({ preview_url }),
    }),
  detectPreviewUrls: (threadId: string) =>
    request<{ detected: Array<{ port: number; url: string }>; saved_url: string | null }>(
      `/threads/${threadId}/preview/detect`,
    ),

  // Mica external terminal bridge
  getMicaStatus: () => request<MicaStatusResponse>("/mica/status"),
  listMicaPanes: () => request<{ running: boolean; panes: MicaPaneInfo[] }>("/mica/panes"),
  listMicaDomains: () => request<{ running: boolean; domains: MicaDomainInfo[] }>("/mica/domains"),
  reconnectMicaDomain: (domain_id: string) =>
    request<{ domain: MicaDomainInfo }>("/mica/domains/reconnect", {
      method: "POST",
      body: JSON.stringify({ domain_id }),
    }),
  openMicaDomain: (body: {
    domain_id: string;
    cwd?: string;
    mode?: MicaOpenMode;
    direction?: MicaSplitDirection;
    command?: string;
    argv?: string[];
    title?: string;
  }) =>
    request<{ pane: MicaPaneInfo }>("/mica/domains/open", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  openInMica: (
    threadId: string,
    body: {
      mode?: MicaOpenMode;
      direction?: MicaSplitDirection;
      command?: string;
      argv?: string[];
      domain_id?: string;
      cwd?: string;
      force_new?: boolean;
    } = {},
  ) =>
    request<{ pane: MicaPaneInfo; thread: AgentThread; reused: boolean }>(
      `/threads/${threadId}/mica/open`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  attachMicaPane: (threadId: string, pane_id: number) =>
    request<{ pane: MicaPaneInfo; thread: AgentThread }>(`/threads/${threadId}/mica/attach`, {
      method: "POST",
      body: JSON.stringify({ pane_id }),
    }),
  unbindMica: (threadId: string, opts: { close_pane?: boolean } = {}) =>
    request<{ thread: AgentThread; pane_closed?: boolean }>(
      `/threads/${threadId}/mica${opts.close_pane ? "?close_pane=1" : ""}`,
      { method: "DELETE" },
    ),
  focusMica: (threadId: string, opts?: { attach_gui?: boolean }) =>
    request<{ ok: boolean }>(`/threads/${threadId}/mica/focus`, {
      method: "POST",
      ...(opts ? { body: JSON.stringify(opts) } : {}),
    }),
  sendMicaText: (threadId: string, body: { text: string; submit?: boolean; literal?: boolean }) =>
    request<{ ok: boolean }>(`/threads/${threadId}/mica/send`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  signalMica: (threadId: string, signal: MicaPaneSignal = "SIGINT") =>
    request<{ ok: boolean; signal: MicaPaneSignal }>(`/threads/${threadId}/mica/signal`, {
      method: "POST",
      body: JSON.stringify({ signal }),
    }),
  micaScreenStreamUrl: (
    threadId: string,
    opts: { throttle_ms?: number; scrollback_lines?: number } = {},
  ) => {
    const qs = new URLSearchParams();
    if (opts.throttle_ms) qs.set("throttle_ms", String(opts.throttle_ms));
    if (opts.scrollback_lines !== undefined) qs.set("scrollback_lines", String(opts.scrollback_lines));
    return `/threads/${threadId}/mica/screen/stream${qs.toString() ? `?${qs.toString()}` : ""}`;
  },
  readMicaSnapshot: (threadId: string, opts: { scrollback?: boolean; lines?: number } = {}) => {
    const qs = new URLSearchParams();
    if (opts.scrollback) qs.set("scrollback", "1");
    if (opts.lines) qs.set("lines", String(opts.lines));
    return request<MicaReadResult>(
      `/threads/${threadId}/mica/read${qs.toString() ? `?${qs.toString()}` : ""}`,
    );
  },
  setMicaBadge: (
    threadId: string,
    body: { state: MicaBadgeState; text?: string; sticky?: boolean },
  ) =>
    request<{ ok: boolean }>(`/threads/${threadId}/mica/badge`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  // Legacy room/context/workflow endpoints kept typed for non-breaking migration
  createRoom: (body: { name: string; description?: string; project_id?: number | null; members?: string[] }) =>
    request<{ room: Room }>("/rooms", { method: "POST", body: JSON.stringify(body) }),
  getRoomDetail: (roomId: number) =>
    request<{ room: Room; tasks: RoomTask[]; messages: Message[]; pending_approvals: ThreadApproval[] }>(
      `/rooms/${roomId}`,
    ),
  deleteRoom: (roomId: number) => request<{ ok: boolean }>(`/rooms/${roomId}`, { method: "DELETE" }),
  joinRoom: (roomId: number, thread_id: string) =>
    request<{ room: Room }>(`/rooms/${roomId}/join`, { method: "POST", body: JSON.stringify({ thread_id }) }),
  summonRoom: (roomId: number, body: { executor_thread_id: string; prompt: string; delivery_mode?: ManagedDeliveryMode }) =>
    request<{ task: RoomTask; message_id: number; delivered: boolean; delivery_method: string }>(
      `/rooms/${roomId}/summon`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  broadcastRoom: (roomId: number, prompt: string) =>
    request<{
      room_id: number;
      dispatched: Array<{ thread_id: string; task_id: number }>;
      failed?: Array<{ thread_id: string; error: string }>;
    }>(`/rooms/${roomId}/broadcast`, { method: "POST", body: JSON.stringify({ prompt }) }),
  queryContext: (opts: { project_id?: number; room_id?: number; query?: string } = {}) => {
    const qs = new URLSearchParams();
    if (opts.project_id !== undefined) qs.set("project_id", String(opts.project_id));
    if (opts.room_id !== undefined) qs.set("room_id", String(opts.room_id));
    if (opts.query) qs.set("query", opts.query);
    return request<{ entries: ContextEntry[] }>(`/context${qs.toString() ? `?${qs}` : ""}`);
  },
  publishContext: (body: {
    title: string;
    content: string;
    project_id?: number | null;
    room_id?: number | null;
    kind?: ContextKind;
    pinned?: boolean;
    tags?: string[];
  }) => request<{ entry: ContextEntry }>("/context", { method: "POST", body: JSON.stringify(body) }),
  updateContext: (
    id: number,
    body: { title?: string; content?: string; pinned?: boolean; kind?: ContextKind; expected_version?: number },
  ) => request<{ entry: ContextEntry }>(`/context/${id}`, { method: "PUT", body: JSON.stringify(body) }),
  deleteContext: (id: number) => request<{ ok: boolean }>(`/context/${id}`, { method: "DELETE" }),
  createWorkflow: (body: {
    name: string;
    description?: string | null;
    project_id?: number | null;
    room_id?: number | null;
    steps: WorkflowStepDefinition[];
  }) => request<{ workflow: WorkflowDefinition }>("/workflows", { method: "POST", body: JSON.stringify(body) }),
  deleteWorkflow: (id: number) => request<{ ok: boolean }>(`/workflows/${id}`, { method: "DELETE" }),
  listWorkflowRuns: (opts: { project_id?: number; workflow_id?: number } = {}) => {
    const qs = new URLSearchParams();
    if (opts.project_id !== undefined) qs.set("project_id", String(opts.project_id));
    if (opts.workflow_id !== undefined) qs.set("workflow_id", String(opts.workflow_id));
    return request<{ runs: WorkflowRun[] }>(`/workflow-runs${qs.toString() ? `?${qs}` : ""}`);
  },
  startWorkflowRun: (workflowId: number, body: { input?: string; project_id?: number | null; room_id?: number | null }) =>
    request<{ run: WorkflowRun }>(`/workflows/${workflowId}/runs`, { method: "POST", body: JSON.stringify(body) }),
  approveWorkflowStep: (stepId: number, body: { approved: boolean; comment?: string }) =>
    request<{ run: WorkflowRun }>(`/workflow-steps/${stepId}/approve`, { method: "POST", body: JSON.stringify(body) }),
  handoffContext: (body: {
    from_thread: string;
    to_thread: string;
    project_id?: number | null;
    room_id?: number | null;
    title?: string;
    note?: string;
    prompt?: string;
    delivery_mode?: ManagedDeliveryMode;
  }) => request<HandoffResult>("/handoff", { method: "POST", body: JSON.stringify(body) }),

  // Local Skill Manager (Agent x Global/Project taxonomy)
  listSkills: () => request<SkillInventoryResponse>("/skills"),
  getSkillContent: (path: string) =>
    request<SkillContentResponse>(`/skills/content?path=${encodeURIComponent(path)}`),
  saveSkillContent: (skill_file: string, content: string) =>
    request<SkillContentResponse>("/skills/content", {
      method: "PUT",
      body: JSON.stringify({ skill_file, content }),
    }),
  deploySkill: (body: DeploySkillRequest) =>
    request<{ target_dir: string; target_file: string; overwritten: boolean }>("/skills/deploy", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  toggleSkill: (body: ToggleSkillRequest) =>
    request<{ skill_dir: string; enabled: boolean }>("/skills/toggle", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  deleteSkillDeployment: (skill_dir: string) =>
    request<{ deleted: string }>("/skills/deployment", {
      method: "DELETE",
      body: JSON.stringify({ skill_dir }),
    }),

  // Plugin System: discovery, enable/disable, UI theme create/edit/delete
  listPlugins: () => request<PluginInventoryResponse>("/plugins"),
  rescanPlugins: () => request<PluginInventoryResponse>("/plugins/rescan", { method: "POST" }),
  togglePlugin: (id: string, body: TogglePluginRequest) =>
    request<TogglePluginResponse>(`/plugins/${encodeURIComponent(id)}/toggle`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  createPluginTheme: (body: CreatePluginThemeRequest) =>
    request<CreatePluginThemeResponse>("/plugins/themes/create", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updatePluginTheme: (id: string, body: UpdatePluginThemeRequest) =>
    request<UpdatePluginThemeResponse>(`/plugins/${encodeURIComponent(id)}/theme`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  deletePlugin: (id: string, sel?: PluginScopeSelection) => {
    const params = new URLSearchParams();
    if (sel?.scope) params.set("scope", sel.scope);
    if (sel?.project_id != null) params.set("project_id", String(sel.project_id));
    const qs = params.toString();
    return request<DeletePluginResponse>(`/plugins/${encodeURIComponent(id)}${qs ? `?${qs}` : ""}`, {
      method: "DELETE",
    });
  },
  trustPlugin: (id: string, body: TrustPluginRequest) =>
    request<TrustPluginResponse>(`/plugins/${encodeURIComponent(id)}/trust`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  reloadPlugin: (id: string) =>
    request<ReloadPluginResponse>(`/plugins/${encodeURIComponent(id)}/reload`, { method: "POST" }),
  getPluginSettings: (id: string) =>
    request<PluginSettingsResponse>(`/plugins/${encodeURIComponent(id)}/settings`),
  updatePluginSettings: (id: string, body: UpdatePluginSettingsRequest) =>
    request<PluginSettingsResponse>(`/plugins/${encodeURIComponent(id)}/settings`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),

  // Plugin System: commands & lightweight views
  listPluginCommands: () => request<PluginCommandsResponse>("/plugins/commands"),
  runPluginCommand: (pluginId: string, name: string, body: PluginCommandRunRequest = {}) =>
    request<PluginCommandRunResponse>(
      `/plugins/${encodeURIComponent(pluginId)}/commands/${encodeURIComponent(name)}/run`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  listPluginViews: () => request<PluginViewsResponse>("/plugins/views"),
  getPluginViewRender: (pluginId: string, viewId: string, workdir?: string | null) => {
    const qs = new URLSearchParams();
    if (workdir) qs.set("workdir", workdir);
    return request<PluginViewRenderResponse>(
      `/plugins/${encodeURIComponent(pluginId)}/views/${encodeURIComponent(viewId)}/render${
        qs.toString() ? `?${qs.toString()}` : ""
      }`,
    );
  },
  pluginViewAssetUrl: (pluginId: string, viewId: string) =>
    `/plugins/${encodeURIComponent(pluginId)}/views/${encodeURIComponent(viewId)}/asset`,

  // Tool System: inventory, policy governance, invocation & 3-tier approvals
  listTools: () => request<ToolInventoryResponse>("/tools"),
  updateToolPolicy: (name: string, body: ToolPolicyUpdateRequest) =>
    request<ToolPolicyUpdateResponse>(`/tools/${encodeURIComponent(name)}/policy`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  invokeTool: (name: string, body: ToolInvokeRequest) =>
    request<ToolInvokeResponse>(`/tools/${encodeURIComponent(name)}/invoke`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  listToolInvocations: (
    opts: { tool_name?: string; status?: string; limit?: number } = {},
  ) => {
    const qs = new URLSearchParams();
    if (opts.tool_name !== undefined) qs.set("tool_name", opts.tool_name);
    if (opts.status) qs.set("status", opts.status);
    if (opts.limit !== undefined) qs.set("limit", String(opts.limit));
    return request<ToolInvocationsResponse>(`/tools/invocations${qs.toString() ? `?${qs.toString()}` : ""}`);
  },
  listToolApprovals: () => request<{ approvals: PendingToolApproval[] }>("/tools/approvals"),
  decideToolApproval: (id: number, decision: ToolApprovalDecision) =>
    request<ToolApprovalDecideResponse>(`/tools/approvals/${id}/decide`, {
      method: "POST",
      body: JSON.stringify({ decision }),
    }),

  // Native `/` Slash Commands & Skills discovery / execution
  getThreadCommands: (threadId: string) =>
    request<ThreadCommandsResponse>(`/threads/${threadId}/commands`),
  executeThreadCommand: (threadId: string, body: ThreadCommandExecuteRequest) =>
    request<ThreadCommandExecuteResponse>(`/threads/${threadId}/commands/execute`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  // Context usage, compaction, runtime MCP & skills, background tasks, rewind
  getThreadContextUsage: (id: string) =>
    request<ThreadContextUsageResponse>(`/threads/${id}/context-usage`),
  compactThread: (id: string) =>
    request<ThreadCompactResponse>(`/threads/${id}/compact`, { method: "POST" }),
  reinitializeThread: (id: string) =>
    request<ThreadReinitializeResponse>(`/threads/${id}/reinitialize`, { method: "POST" }),
  getThreadMcpServers: (id: string) =>
    request<ThreadMcpServersResponse>(`/threads/${id}/mcp-servers`),
  reconnectThreadMcpServer: (id: string, name: string) =>
    request<ThreadMcpServerActionResponse>(
      `/threads/${id}/mcp-servers/${encodeURIComponent(name)}/reconnect`,
      { method: "POST" },
    ),
  toggleThreadMcpServer: (id: string, name: string, enabled: boolean) =>
    request<ThreadMcpServerActionResponse>(
      `/threads/${id}/mcp-servers/${encodeURIComponent(name)}/toggle`,
      { method: "POST", body: JSON.stringify({ enabled }) },
    ),
  reloadThreadSkills: (id: string) =>
    request<ThreadReloadSkillsResponse>(`/threads/${id}/reload-skills`, { method: "POST" }),
  stopThreadTask: (id: string, taskId: string) =>
    request<ThreadStopTaskResponse>(`/threads/${id}/tasks/${encodeURIComponent(taskId)}/stop`, {
      method: "POST",
    }),
  /** One-click backgrounding of foreground tasks (Ctrl+B semantics). */
  backgroundThreadTasks: (id: string, toolUseId?: string) =>
    request<ThreadBackgroundTasksResponse>(`/threads/${id}/tasks/background`, {
      method: "POST",
      body: JSON.stringify(toolUseId ? { tool_use_id: toolUseId } : {}),
    }),
  getThreadAgents: (id: string) =>
    request<ThreadAgentsResponse>(`/threads/${id}/agents`),
  getThreadSubagents: (id: string) =>
    request<ThreadSubagentsResponse>(`/threads/${id}/subagents`),
  getThreadSubagentMessages: (id: string, agentId: string) =>
    request<SubagentMessagesResponse>(
      `/threads/${id}/subagents/${encodeURIComponent(agentId)}/messages`,
    ),
  setThreadMcpServers: (id: string, servers: Record<string, RuntimeMcpServerConfig>) =>
    request<ThreadMcpSetServersResponse>(`/threads/${id}/mcp/servers`, {
      method: "PUT",
      body: JSON.stringify({ servers }),
    }),
  setThreadMcpPermissionMode: (
    id: string,
    name: string,
    mode: RuntimeMcpPermissionMode,
  ) =>
    request<ThreadMcpPermissionModeResponse>(
      `/threads/${id}/mcp/servers/${encodeURIComponent(name)}/permission-mode`,
      { method: "POST", body: JSON.stringify({ mode }) },
    ),
  mcpServerOauthLogin: (id: string, name: string) =>
    request<ThreadMcpOauthLoginResponse>(
      `/threads/${id}/mcp/servers/${encodeURIComponent(name)}/oauth-login`,
      { method: "POST" },
    ),
  readThreadMcpResource: (id: string, name: string, uri: string) =>
    request<ThreadMcpResourceResponse>(
      `/threads/${id}/mcp/servers/${encodeURIComponent(name)}/resource?uri=${encodeURIComponent(uri)}`,
    ),
  tagThread: (id: string, tag: string | null) =>
    request<{ thread: AgentThread }>(`/threads/${id}/tag`, {
      method: "POST",
      body: JSON.stringify({ tag }),
    }),
  setThreadArchived: (id: string, archived: boolean) =>
    request<{ thread: AgentThread }>(`/threads/${id}/archive`, {
      method: "POST",
      body: JSON.stringify({ archived }),
    }),
  revertThreadTurns: (id: string, numTurns = 1) =>
    request<ThreadRevertResponse>(`/threads/${id}/revert`, {
      method: "POST",
      body: JSON.stringify({ num_turns: numTurns }),
    }),
  runThreadShell: (id: string, command: string, timeoutMs?: number | null) =>
    request<ThreadShellResponse>(`/threads/${id}/shell`, {
      method: "POST",
      body: JSON.stringify({ command, ...(timeoutMs != null ? { timeout_ms: timeoutMs } : {}) }),
    }),
  forkThread: (
    id: string,
    body: { native_fork?: boolean; up_to_message_id?: string | null; name?: string | null } = {},
  ) =>
    request<ThreadForkResponse>(`/threads/${id}/fork`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  prewarmRuntime: (body: { cwd?: string; model?: string } = {}) =>
    request<RuntimePrewarmResponse>("/runtime/prewarm", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  rewindThreadFiles: (id: string, body: ThreadRewindFilesRequest) =>
    request<ThreadRewindFilesResponse>(`/threads/${id}/rewind-files`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  // Multimodal image attachments
  uploadThreadAttachment: (
    id: string,
    attachment: { name?: string; mime_type: PromptAttachmentMimeType; data_base64: string },
  ) =>
    request<ThreadAttachmentUploadResponse>(`/threads/${id}/attachments`, {
      method: "POST",
      body: JSON.stringify({ attachment: { type: "image", ...attachment } }),
    }),
  /** Release an upload that was never sent. Images already part of history are kept. */
  deleteThreadAttachment: (id: string, file: string) =>
    request<{ ok: boolean; removed: boolean }>(
      `/threads/${id}/attachments/${encodeURIComponent(file)}`,
      { method: "DELETE" },
    ),

  // Workspace backdrop media (local image/video library)
  listBackdropMedia: () => request<BackdropMediaListResponse>("/appearance/media"),
  uploadBackdropMedia: async (file: File | Blob, filename?: string): Promise<UploadBackdropMediaResponse> => {
    const resolvedName = filename ?? ("name" in file && typeof file.name === "string" ? file.name : "backdrop");
    const res = await fetch(apiUrl("/appearance/media"), {
      method: "POST",
      headers: {
        "Content-Type": file.type || "application/octet-stream",
        "X-Conflux-Filename": encodeURIComponent(resolvedName),
        "X-Session-Id": WEB_CONSOLE_ID,
      },
      body: file,
    });
    if (!res.ok) {
      let msg = `${res.status} ${res.statusText}`;
      try {
        const body = (await res.json()) as { error?: string; message?: string };
        if (body.error) msg = body.error;
        else if (body.message) msg = body.message;
      } catch {
        /* ignore non-JSON error body */
      }
      throw new Error(msg);
    }
    return (await res.json()) as UploadBackdropMediaResponse;
  },
  deleteBackdropMedia: (id: string) =>
    request<DeleteBackdropMediaResponse>(`/appearance/media/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
};
