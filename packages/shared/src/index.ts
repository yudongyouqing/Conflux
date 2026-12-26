/**
 * Shared TypeScript contracts for Conflux v2 (Project -> Agent Thread architecture).
 *
 * Single source of truth consumed by apps/server, apps/web, and MCP/CLI surfaces.
 */

export const WEB_CONSOLE_ID = "web-console";
export const WEB_CONSOLE_NAME = "Web 控制台";
export const WEB_CONSOLE_DESCRIPTION = "Conflux 桌面 / Web 控制台";

export type RuntimeId = "claude" | "codex" | "antigravity" | "acp";

export type ThreadKind = "managed" | "external";

export type ThreadState = "idle" | "running" | "waiting_approval" | "stopped" | "error";

export type ApprovalMode =
  | "ask"
  | "auto"
  | "default"
  | "accept-edits"
  | "acceptEdits"
  | "plan"
  | "bypassPermissions"
  | "read-only"
  | "full-access"
  | (string & {});

export interface CliModeOption {
  id: string;
  name: string;
  description?: string;
}

export type IncomingCallMode = "auto" | "ask" | "dnd";

export type WorkspaceCreateMode = "direct" | "worktree" | "pr";

export type ManagedDeliveryMode = "queue" | "steer" | "interrupt";

export type ManagedApprovalKind = "commandExecution" | "fileChange" | "userInput" | "toolCall";

export type ApprovalDecision = "accept" | "decline" | "cancel";

export type ApprovalState = "pending" | "resolved" | "auto_approved" | "expired";

export type ThreadRunState =
  | "queued"
  | "submitting"
  | "running"
  | "waiting_approval"
  | "completed"
  | "failed"
  | "interrupted"
  | "unknown";

export type ThreadEventType =
  | "user"
  | "text"
  | "thinking"
  | "tool"
  | "approval"
  | "status"
  | "error";

export type ContextKind = "note" | "decision" | "artifact" | "summary" | "handoff";

export type MessageStatus =
  | "pending"
  | "awaiting_approval"
  | "seen"
  | "replied"
  | "read"
  | "cancelled";

export type RoomTaskStatus = "pending" | "running" | "done" | "failed";

export type WorkflowStepKind = "agent" | "human_gate" | "tool";

export type WorkflowRunStatus =
  | "pending"
  | "running"
  | "waiting_human"
  | "completed"
  | "failed"
  | "cancelled";

export type WorkflowStepStatus =
  | "pending"
  | "ready"
  | "running"
  | "waiting_human"
  | "done"
  | "failed"
  | "skipped";

export type LiveEventType =
  | "project.updated"
  | "thread.updated"
  | "thread.event"
  | "approval.updated"
  | "peer.message"
  | "room.message"
  | "room.task"
  | "workflow.updated"
  | "workflow.run.created"
  | "workflow.run.updated"
  | "workflow.step.updated"
  | "context.updated"
  | "git.dirty"
  | "mica.updated"
  | "mica.screen_frame"
  | "session.lock_changed"
  | "transcript.delta"
  | "federation.updated"
  | "plugin.updated"
  | "tool.updated"
  | "tool.approval.requested"
  | "tool.approval.resolved"
  | "tool.executed"
  | "thread.elicitation.requested"
  | "thread.elicitation.resolved";

export interface Project {
  id: number;
  name: string;
  root_path: string;
  default_branch: string | null;
  is_git_repo: boolean;
  created_at: string;
  updated_at: string;
}

export interface DiscoveredProjectCandidate {
  root_path: string;
  name: string;
  is_git_repo: boolean;
  default_branch: string | null;
  project_id: number | null;
  runtimes: RuntimeId[];
  session_count: number;
  recent_session_count: number;
  last_activity_at: string | null;
}

export interface ProjectFileMatch {
  path: string;
  name: string;
}

export interface AgentThread {
  id: string;
  project_id: number | null;
  name: string;
  kind: ThreadKind;
  runtime: RuntimeId;
  state: ThreadState;
  approval_mode: ApprovalMode;
  incoming_call_mode: IncomingCallMode;
  host: string;
  workdir: string;
  worktree_path: string | null;
  worktree_branch: string | null;
  base_branch: string | null;
  pr_url?: string | null;
  preview_url?: string | null;
  external_session_id?: string | null;
  model: string | null;
  instructions: string | null;
  extra_env: string | null;
  provider_thread_id: string | null;
  active_turn_id: string | null;
  pid: number | null;
  parent_thread_id: string | null;
  last_synced_context_id: number;
  last_seen_at: string;
  /**
   * Last time a trusted component (MCP client call, hook, message activity,
   * executor poll, scanner-verified process) vouched this session is alive.
   * Null on legacy rows and transcript-only observations — those stay
   * browsable history but never count as online.
   */
  heartbeat_at?: string | null;
  /**
   * Registration generation token of the connection that most recently
   * registered this session; only that connection's close may stop it.
   */
  presence_owner?: string | null;
  created_at: string;
  updated_at: string;
  /** Bound external Mica terminal pane, if any. */
  mica_pane_id?: number | null;
  /** How this thread became known to Conflux. */
  origin?: ThreadOrigin;
  /** When the user explicitly imported this session via the archive import flow. */
  imported_at?: string | null;
  /** Absolute path of the on-disk transcript for observed external sessions. */
  transcript_path?: string | null;
  /** Distinguishes variants of one runtime (e.g. antigravity-cli vs antigravity-ide). */
  source_variant?: string | null;
  /** True when a readable transcript file backs this thread. */
  transcript_available?: boolean;
  /** Unified execution lock: input must stay read-only while locked. */
  lock?: SessionLockState;
  /** Populated for threads aggregated from a remote federation node. */
  remote_node_id?: string | null;
  remote_thread_id?: string | null;
  /** Derived runtime metadata populated by list/detail queries. */
  live?: boolean;
  supports_steer?: boolean;
  pending_approvals?: number;
  project_name?: string | null;
  room_ids?: number[];
  /**
   * Main agent the thread runs as, when the runtime supports one (Claude
   * `options.agent`, Antigravity `agy acp --agent`). Null uses the runtime default.
   */
  agent?: string | null;
  /**
   * Extra subagent definitions handed to the runtime at session creation
   * (Claude `options.agents`). Transient: present on creation responses, not
   * persisted per turn.
   */
  agents?: Record<string, RuntimeAgentDefinition> | null;
  /** Free-form user tag shown as a badge; null means untagged. */
  tag?: string | null;
  /** Soft archive flag: archived threads stay on disk but hide from lists. */
  archived?: boolean;
  /**
   * Session guardrails (Claude `options.maxBudgetUsd` etc.). Null means the
   * guardrail is off; the runtime's own defaults apply.
   */
  max_budget_usd?: number | null;
  max_turns?: number | null;
  fallback_model?: string | null;
  /** How the runtime renders thinking blocks; `highlights` applies mid-session only. */
  thinking_display?: ThinkingDisplayMode | null;
  /** Extra workspace directories the runtime may access beyond `workdir`. */
  additional_dirs?: string[] | null;
  /** Runtime-level sandboxing (Claude `options.sandbox.enabled`). */
  sandbox_enabled?: boolean;
  /** Optional JSON Schema the runtime constrains final output to (Claude outputFormat). */
  output_schema?: Record<string, unknown> | null;
  /** Optional runtime-specific SDK launch options (betas, tool allow/deny lists, task budget, etc.). */
  sdk_config?: ThreadSdkConfig | null;
}

/** Validated runtime SDK configuration persisted on a thread (B1/B2/B6/B8). */
export interface ThreadSdkConfig {
  /** Opt-in beta feature flags (e.g. `["context-1m-2025-08-07"]`). */
  betas?: string[];
  /** Protocol-level tool allowlist (Claude `options.allowedTools`). */
  allowed_tools?: string[];
  /** Protocol-level tool denylist (Claude `options.disallowedTools`). */
  disallowed_tools?: string[];
  /** Per-task token budget (Claude `options.taskBudget.total`). */
  task_budget_tokens?: number | null;
  /** Custom instructions injected in Plan mode (Claude `options.planModeInstructions`). */
  plan_mode_instructions?: string | null;
  /** Extra local Claude CLI plugin directories (`options.plugins`). */
  plugin_dirs?: string[];
  /** Skill names preloaded into the agent (`options.skills`). */
  skills?: string[];
  /** Named Codex permission profile id (`permissions`, mutually exclusive with `sandbox`). */
  permission_profile?: string | null;
  /**
   * Persisted thinking token budget; applied on session start/resume so
   * tuning done while the session is stopped takes effect automatically.
   */
  max_thinking_tokens?: number | null;
  /** Persisted Fast Mode flag applied on session start/resume. */
  fast_mode?: boolean | null;
  /** Persisted output style id applied on session start/resume. */
  output_style?: string | null;
}

export type ThreadSettingsSource = "localSettings" | "userSettings";

export interface ProviderSessionSummary {
  session_id: string;
  summary: string;
  last_modified: number;
  custom_title?: string;
  first_prompt?: string;
  git_branch?: string;
  cwd?: string;
  tag?: string;
}

export interface ProviderSessionInfoResponse {
  thread_id: string;
  supported: boolean;
  info: ProviderSessionSummary | null;
  messages?: unknown[];
  sessions?: ProviderSessionSummary[];
}

export interface ThreadAuthMethodInfo {
  id: string;
  name: string;
  description?: string;
  /** True when this method expects a pasted API key instead of a browser flow. */
  apiKey?: boolean;
}

export interface ThreadAuthInfoResponse {
  thread_id: string;
  supported: boolean;
  methods: ThreadAuthMethodInfo[];
  can_logout: boolean;
}

export interface ThreadAuthLoginResponse {
  ok: boolean;
  supported: boolean;
  auth_url?: string | null;
  verification_url?: string | null;
  user_code?: string | null;
  login_id?: string | null;
  error?: string;
}

export interface ThreadGuardianApproveResponse {
  ok: boolean;
  supported: boolean;
  review_id?: string | null;
  error?: string;
}

/** Explicit skill invocation reference sent on a turn (`UserInput { type: "skill" }`). */
export interface TurnSkillReference {
  name: string;
  path: string;
}

/** Native runtime skill entry reported by Codex `skills/list`. */
export interface RuntimeSkillInfo {
  name: string;
  description: string;
  path: string;
  scope: string;
  enabled: boolean;
  plugin_id?: string | null;
}

export interface ThreadRuntimeSkillsResponse {
  thread_id: string;
  supported: boolean;
  skills: RuntimeSkillInfo[];
  errors?: string[];
}

/** One paginated turn summary returned by Codex `thread/turns/list` (C4). */
export interface ProviderTurnSummary {
  id: string;
  status: string;
  error_message: string | null;
  final_text: string | null;
  item_count: number;
  started_at?: number | null;
  completed_at?: number | null;
  duration_ms?: number | null;
}

export interface ThreadProviderTurnsResponse {
  thread_id: string;
  supported: boolean;
  turns: ProviderTurnSummary[];
  next_cursor: string | null;
  backwards_cursor: string | null;
}

export interface ProviderTurnItemEntry {
  turn_id: string;
  item: Record<string, unknown>;
  output_deferred?: boolean;
  started_at_ms?: number | null;
  completed_at_ms?: number | null;
}

export interface ThreadProviderItemsResponse {
  thread_id: string;
  supported: boolean;
  items: ProviderTurnItemEntry[];
  next_cursor: string | null;
  backwards_cursor: string | null;
}

export interface CodexExperimentalFeature {
  name: string;
  stage: string;
  display_name: string | null;
  description: string | null;
  enabled: boolean;
  default_enabled: boolean;
}

export interface CodexPermissionProfile {
  id: string;
  description: string | null;
  allowed: boolean;
}

export interface CodexConfigEdit {
  key_path: string;
  value: unknown;
  merge_strategy?: "replace" | "upsert";
}

export interface ThreadCodexConfigResponse {
  thread_id: string;
  supported: boolean;
  config: Record<string, unknown> | null;
  experimental_features: CodexExperimentalFeature[];
  permission_profiles: CodexPermissionProfile[];
}

export type WindowsSandboxReadinessState = "ready" | "notConfigured" | "updateRequired";

export interface ThreadWindowsSandboxResponse {
  thread_id: string;
  supported: boolean;
  status: WindowsSandboxReadinessState | null;
}

export interface ThreadMcpToolCallResponse {
  ok: boolean;
  supported: boolean;
  is_error?: boolean;
  content?: unknown[];
  structured_content?: unknown;
  error?: string;
}

export interface RuntimeHookEntry {
  cwd: string;
  hooks: Array<Record<string, unknown>>;
  warnings?: string[];
  errors?: string[];
}

export interface ThreadHooksResponse {
  thread_id: string;
  supported: boolean;
  entries: RuntimeHookEntry[];
}

export interface CodexPluginSummary {
  id: string;
  name: string;
  description?: string | null;
  version?: string | null;
  installed: boolean;
  enabled?: boolean;
  marketplace_name?: string | null;
  marketplace_path?: string | null;
}

export interface CodexAppSummary {
  id: string;
  name: string;
  description?: string | null;
  is_accessible: boolean;
  is_enabled: boolean;
  installed?: boolean;
}

export interface ThreadCodexPluginsResponse {
  thread_id: string;
  supported: boolean;
  plugins: CodexPluginSummary[];
  apps: CodexAppSummary[];
}

// ---- Local session discovery, transcript sync & unified execution lock ----

export type TakeoverMode = "resume_wait" | "worktree_fork";

export type TakeoverFallbackKind = "managed_handoff";

export interface ThreadTakeoverResponse {
  ok: true;
  mode: TakeoverMode;
  thread: AgentThread;
  pid?: number | null;
  /** Set when in-place resume is unsupported for this variant (e.g. antigravity-ide) and Conflux fell back cleanly. */
  fallback?: TakeoverFallbackKind;
  fallback_reason?: string;
}

export type ThreadOrigin = "managed" | "observed" | "hook_mcp" | "remote" | "delegated";

// ---- Native multi-agent delegation (orchestrator -> worker threads) ----

export type DelegationMode = "implement" | "read_only";

export type DelegationStatus =
  | "queued"
  | "running"
  | "waiting_approval"
  | "completed"
  | "failed"
  | "cancelled";

/** Full outcome snapshot of one delegated run, returned by `get_delegation_result`. */
export interface DelegationResult {
  thread_id: string;
  run_id: number | null;
  parent_thread_id: string | null;
  runtime: RuntimeId;
  cwd: string;
  worktree_path: string | null;
  worktree_branch: string | null;
  mode: DelegationMode;
  approval_mode: ApprovalMode;
  use_worktree: boolean;
  status: DelegationStatus;
  final_message: string | null;
  touched_files: string[];
  diff_stat: string | null;
  diff: string | null;
  diff_truncated: boolean;
  read_only_violation: boolean;
  unexpected_files: string[];
  error_code: string | null;
  created_at: string | null;
  finished_at: string | null;
}

export type SessionLockReason =
  | "running_turn"
  | "managed_executing"
  | "external_busy"
  | "waiting_user_input"
  | "remote_running"
  | "remote_disconnected";

export type SessionLockSource =
  | "local_scanner"
  | "managed_executor"
  | "hook"
  | "remote_federation";

export interface SessionLockState {
  locked: boolean;
  reason: SessionLockReason | null;
  source: SessionLockSource;
  host: string;
  updated_at: string;
}

export type TranscriptRole = "user" | "assistant" | "tool" | "system";

export type TranscriptItemKind =
  | "text"
  | "thinking"
  | "tool_use"
  | "tool_result"
  | "summary"
  | "error";

export interface TranscriptItem {
  id: string;
  role: TranscriptRole;
  kind: TranscriptItemKind;
  text: string;
  tool_name?: string | null;
  tool_input?: string | null;
  /** True when the runtime flagged this tool result as an error. */
  is_error?: boolean;
  timestamp: string;
  raw_offset: number;
}

export interface ThreadTranscriptResponse {
  thread_id: string;
  runtime: RuntimeId;
  available: boolean;
  items: TranscriptItem[];
  /** Byte offset for incremental polling / SSE sync. */
  next_cursor: number;
  has_more_before: boolean;
  /** Earliest byte offset among returned items (pass to `?before=` to paginate backward). */
  oldest_offset?: number;
}

export type CanonicalEventKind =
  | "user"
  | "text"
  | "thinking"
  | "tool_use"
  | "tool_result"
  | "approval"
  | "summary"
  | "status"
  | "error";

/** Unified event model bridging managed `ThreadEvent`s and external `TranscriptItem`s. */
export interface CanonicalSessionEvent {
  id: string;
  source: "managed" | "transcript";
  role: TranscriptRole;
  kind: CanonicalEventKind;
  text: string;
  tool_name?: string | null;
  tool_input?: string | null;
  is_error?: boolean;
  timestamp: string;
  raw_offset?: number;
  seq?: number;
  run_id?: number | null;
}

export interface TranscriptSearchHit {
  thread_id: string;
  thread_name: string;
  runtime: RuntimeId;
  source_variant?: string | null;
  workdir: string;
  role: TranscriptRole;
  kind: TranscriptItemKind;
  snippet: string;
  timestamp: string;
  raw_offset: number;
}

export interface TranscriptSearchResponse {
  query: string;
  hits: TranscriptSearchHit[];
}

export interface ThreadExportResponse {
  thread_id: string;
  title: string;
  runtime: RuntimeId;
  format: "markdown";
  markdown: string;
  item_count: number;
}

export interface ArchivedSessionSummary {
  runtime: RuntimeId;
  external_session_id: string;
  cwd: string;
  title: string;
  transcript_path: string | null;
  last_activity_at: string;
  source_variant?: string | null;
  already_imported?: boolean;
  online?: boolean;
}

export interface AgentTemplate {
  id: number;
  name: string;
  runtime: RuntimeId;
  model: string | null;
  instructions: string | null;
  extra_env: string | null;
  approval_mode: ApprovalMode;
  use_worktree: boolean;
  created_at: string;
  updated_at: string;
}

export interface ThreadRun {
  id: number;
  thread_id: string;
  message_id: number | null;
  room_id: number | null;
  prompt: string;
  state: ThreadRunState;
  turn_id: string | null;
  final_text: string | null;
  error_code: string | null;
  checkpoint_id: number | null;
  created_at: string;
  updated_at: string;
}

export interface ThreadEvent {
  seq: number;
  thread_id: string;
  run_id: number | null;
  type: ThreadEventType;
  payload: Record<string, unknown>;
  created_at: string;
}

export interface ThreadApproval {
  id: number;
  thread_id: string;
  run_id: number;
  kind: ManagedApprovalKind;
  payload: Record<string, unknown>;
  state: ApprovalState;
  decision: ApprovalDecision | null;
  response_json: string | null;
  created_at: string;
  resolved_at: string | null;
  thread_name?: string;
  runtime?: RuntimeId;
  project_id?: number | null;
  room_id?: number | null;
}

export interface ThreadCheckpoint {
  id: number;
  thread_id: string;
  run_id: number | null;
  ref_name: string;
  tree_sha: string;
  commit_sha: string;
  summary: string | null;
  created_at: string;
  /**
   * Runtime-assigned id of the user message that opened the checkpointed turn.
   * Present only when the live runtime exposes one; it anchors file-level rewind.
   */
  provider_message_id?: string | null;
}

export interface CliModelOption {
  id: string;
  name?: string;
  efforts?: string[];
  default_effort?: string | null;
  /** Context window the runtime itself advertised for this model; null/absent when it did not. */
  context_window?: number | null;
}

/**
 * Split a persisted `model` string (`"gemini-4-neon@high"` or `"@high"` or `"gpt-6.3-astra"`)
 * into its base model id and optional reasoning/thinking effort level.
 */
export function splitModelEffort(raw: string | null | undefined): {
  model: string;
  effort: string;
} {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return { model: "", effort: "" };
  const idx = trimmed.lastIndexOf("@");
  if (idx < 0) return { model: trimmed, effort: "" };
  return {
    model: trimmed.slice(0, idx).trim(),
    effort: trimmed.slice(idx + 1).trim(),
  };
}

/**
 * Combine an optional base model id and optional reasoning/thinking effort into
 * the single persisted `thread.model` string (empty string means runtime default).
 */
export function joinModelEffort(model: string | null | undefined, effort: string | null | undefined): string {
  const m = (model ?? "").trim();
  const e = (effort ?? "").trim();
  if (!m && !e) return "";
  if (!e) return m;
  return `${m}@${e}`;
}

export type ThreadWorkspaceMode = "direct" | "worktree";

export interface ThreadSetupUpdateRequest {
  runtime?: RuntimeId;
  model?: string | null;
  workspace_mode?: ThreadWorkspaceMode;
  branch_name?: string | null;
}

export interface ThreadPromoteWorktreeRequest {
  branch_name?: string | null;
  carry_changes?: boolean;
}

export interface ThreadDetailResponse {
  thread: AgentThread;
  runs: ThreadRun[];
  pending_approvals: ThreadApproval[];
  checkpoints: ThreadCheckpoint[];
  queued_run_ids: number[];
  /** Live model list reported by the runtime SDK (falls back to CLI probe catalog when absent). */
  available_models?: string[];
  /** Per-model metadata including supported reasoning/thinking effort levels. */
  model_options?: CliModelOption[];
  /** Active/default model reported by the runtime SDK when thread.model is unset. */
  active_model?: string | null;
  /** Active/default reasoning/thinking effort reported by the runtime SDK. */
  active_effort?: string | null;
  /** Background tasks (subagents, background shells) still running in the live session. */
  background_tasks?: LiveBackgroundTask[];
  /** Pending MCP elicitations awaiting user input on the live session. */
  pending_elicitations?: ThreadElicitation[];
}

// ---- Context window usage, session cost & plan rate limits ----

/** One row of the runtime's context-usage breakdown (system prompt, tools, messages, ...). */
export interface ThreadContextUsageCategory {
  /** Stable row id where the runtime provides one (`system_prompt`, `mcp_tools`, `messages`, `free_space`, ...). */
  id?: string;
  /** Display label as the runtime renders it. */
  name: string;
  tokens: number;
  kind: "used" | "free" | "buffer" | "deferred";
}

/** Latest known state of one plan rate-limit window. */
export interface ThreadRateLimitInfo {
  status: "allowed" | "allowed_warning" | "rejected";
  /** Which meter the window belongs to (`five_hour`, `seven_day`, ...). */
  rate_limit_type: string;
  /** Share of the window used, 0-100; null when the runtime did not report it. */
  utilization: number | null;
  /** Epoch milliseconds when the window resets; null when unknown. */
  resets_at: number | null;
  /** Window length in minutes when the runtime reports it (300 = 5h, 10080 = 7d). */
  window_duration_mins?: number | null;
  /** Server-supplied display name (per-model buckets, named Codex limit ids). */
  label?: string | null;
}

/** Latest context-window occupancy, token counters and session cost for a thread. */
export interface ThreadContextUsage {
  /** Tokens currently occupying the context window (the last request's context). */
  total_tokens: number;
  /** Tokens consumed across the whole session, when the runtime reports a running total. */
  cumulative_tokens?: number;
  /** Model context window the occupancy is measured against; null when unknown. */
  context_window: number | null;
  /** `total_tokens / context_window * 100`; null when the window is unknown. */
  percent_used: number | null;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_creation_tokens?: number;
  /** Running session cost in USD as estimated by the runtime. */
  total_cost_usd?: number;
  /** Category breakdown, when the runtime reports one. */
  categories?: ThreadContextUsageCategory[];
  /** Plan rate-limit windows, most recently reported. */
  rate_limits?: ThreadRateLimitInfo[];
  /** Model the usage was computed for. */
  model?: string | null;
  updated_at: string;
}

/** Longest live tool/command output kept in memory and in event payloads (tail is kept). */
export const LIVE_TOOL_OUTPUT_MAX_CHARS = 8 * 1024;

/** Keep the last `max` characters of a streaming buffer so unbounded output stays bounded. */
export function clipTail(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  return { text: text.slice(text.length - max), truncated: true };
}

export interface ThreadContextUsageResponse {
  thread_id: string;
  /** False when neither the live runtime nor local session transcripts report usage yet. */
  supported: boolean;
  usage: ThreadContextUsage | null;
  /** Whether the snapshot came from a live runtime or was read offline from local transcripts. */
  source?: "live" | "local";
}

// ---- MCP elicitation, account info & native review ----

/** How a runtime renders thinking blocks to the host. */
export type ThinkingDisplayMode = "summarized" | "omitted" | "highlights";

/** One pending MCP elicitation (structured user-input request) on a live session. */
export interface ThreadElicitation {
  request_id: string;
  runtime: RuntimeId;
  server_name: string;
  message: string;
  /** `form` asks for structured input; `url` asks the user to finish a flow in a browser. */
  mode: "form" | "url";
  url?: string | null;
  /** JSON Schema of the requested input (form mode only). */
  requested_schema?: Record<string, unknown> | null;
  turn_id?: string | null;
  created_at: string;
}

/** Action taken on a pending elicitation. */
export type ElicitationAction = "accept" | "decline" | "cancel";

/** Authenticated account summary, normalized across runtimes. */
export interface ThreadAccountSummary {
  email?: string | null;
  organization?: string | null;
  /** Plan / subscription label as the runtime reports it (`pro`, `free`, ChatGPT planType, ...). */
  plan?: string | null;
  /** How the session authenticated (`apiKey`, `chatgpt`, OAuth token source, ...). */
  auth_mode?: string | null;
  /** Claude API backend (`firstParty`, `bedrock`, `vertex`, ...). */
  api_provider?: string | null;
  /** Codex workspace display name, when the account reports one. */
  workspace?: string | null;
}

export interface ThreadAccountResponse {
  thread_id: string;
  /** False when the runtime cannot report account info (stopped thread, unsupported engine). */
  supported: boolean;
  account: ThreadAccountSummary | null;
  /** Plan rate-limit windows as the runtime last reported them. */
  rate_limits: ThreadRateLimitInfo[];
  /** Codex token usage summary, when the runtime reports one. */
  usage?: Record<string, unknown> | null;
  /** Credits balance (Claude credits / AGY quota credits), when reported. */
  credits?: { has_credits: boolean; unlimited: boolean; balance: string | null } | null;
  /** Claude extra usage (pay-as-you-go beyond the plan allowance). */
  extra_usage?: {
    is_enabled: boolean;
    monthly_limit: number | null;
    used_credits: number | null;
    utilization: number | null;
    currency?: string | null;
  } | null;
  /** Codex rate-limit reset credits available for one-click limit extension. */
  reset_credits?: { available: number; redeemable?: boolean } | null;
  /** Session line diff counters (Claude usage_EXPERIMENTAL session totals). */
  session_diff?: { lines_added: number; lines_removed: number } | null;
}

/** Result of consuming one Codex rate-limit reset credit (`POST /threads/:id/account/reset-credit`). */
export interface ThreadResetCreditResponse {
  thread_id: string;
  supported: boolean;
  ok: boolean;
  /** Runtime-supplied outcome token (e.g. `reset_applied`), when reported. */
  outcome?: string | null;
  message?: string | null;
}

/** Target of a native Codex code review. */
export type ThreadReviewTarget =
  | { type: "uncommitted" }
  | { type: "base_branch"; branch: string }
  | { type: "commit"; sha: string }
  | { type: "custom"; instructions: string };

export interface ThreadReviewResponse {
  thread_id: string;
  turn_id: string | null;
  /** Provider thread that runs the review; inline reviews reuse the source thread. */
  review_thread_id: string | null;
  ok: boolean;
  supported: boolean;
  message?: string;
}

export interface ThreadOutputStylesResponse {
  thread_id: string;
  supported: boolean;
  current_style: string | null;
  available_styles: string[];
}

export interface ThreadCompactResponse {
  /** False when the runtime has no native compact command; `message` says why. */
  supported: boolean;
  message?: string;
}

/** Result of re-sending a live session's initialize request (`POST /threads/:id/reinitialize`). */
export interface ThreadReinitializeResponse {
  thread_id: string;
  supported: boolean;
  ok: boolean;
  message?: string | null;
}

/** Lifecycle status of a Codex native thread goal (`ThreadGoal.status`). */
export type CodexThreadGoalStatus =
  | "active"
  | "paused"
  | "blocked"
  | "usageLimited"
  | "budgetLimited"
  | "complete";

/** Native Codex thread goal (`thread/goal/get|set|clear`) on the shared wire shape. */
export interface ThreadGoalInfo {
  objective: string;
  status: CodexThreadGoalStatus;
  token_budget: number | null;
  tokens_used: number;
  time_used_seconds: number;
  created_at: number;
  updated_at: number;
}

/** Result of reading one thread's native goal (`GET /threads/:id/goal`). */
export interface ThreadGoalResponse {
  thread_id: string;
  supported: boolean;
  goal: ThreadGoalInfo | null;
}

/** Result of clearing one thread's native goal (`DELETE /threads/:id/goal`). */
export interface ThreadGoalClearResponse {
  thread_id: string;
  supported: boolean;
  cleared: boolean;
}

/** Result of injecting live context into a thread (`POST /threads/:id/inject`). */
export interface ThreadInjectResponse {
  thread_id: string;
  supported: boolean;
  ok: boolean;
  message?: string | null;
}

// ---- Codex model providers (modelProvider/list | default/set | config/write) ----

/**
 * Custom gateway auth declared by a Codex provider. `env_key` is the NAME of an
 * environment variable the gateway reads its credential from — never a raw
 * secret, which Conflux refuses to accept, persist, or echo anywhere.
 */
export type CodexGatewayAuth =
  | { mode: "none" }
  | { mode: "environmentVariable"; env_key: string }
  | { mode: "externallyConfigured"; env_key?: string | null };

/** snake_case mirror of Codex `ProviderSettings` (discriminated union on `type`). */
export type CodexProviderSettings =
  | { type: "openai" }
  | { type: "customGateway"; auth?: CodexGatewayAuth }
  | { type: "bedrock"; profile?: string | null; region?: string | null }
  | {
      type: "gcp";
      credential_file?: string | null;
      location?: string | null;
      project_id?: string | null;
    };

/** One provider row of Codex `modelProvider/list`. */
export interface CodexModelProviderSummary {
  id: string;
  name: string;
  base_url: string | null;
  can_edit: boolean;
  settings: CodexProviderSettings;
}

/** Capabilities the active default provider reports (`modelProvider/capabilities/read`). */
export interface CodexModelProviderCapabilities {
  image_generation: boolean;
  web_search: boolean;
}

/** Result of `GET /threads/:id/codex/model-providers`. */
export interface CodexModelProvidersResponse {
  thread_id: string;
  supported: boolean;
  default_provider_id: string | null;
  can_change_default: boolean;
  providers: CodexModelProviderSummary[];
  capabilities: CodexModelProviderCapabilities | null;
}

/**
 * snake_case mirror of Codex `ProviderSettingsPatch`. The official schema is
 * `additionalProperties: false` with omitted-fields-preserve semantics: absent
 * keys are never sent, and an explicit `null` clears a nullable field.
 */
export type CodexModelProviderPatch =
  | {
      type: "customGateway";
      /** Omit or pass null to create a new custom provider. */
      provider_id?: string | null;
      name?: string;
      base_url?: string | null;
      /** Environment variable NAME only — never a raw secret. */
      env_key?: string | null;
    }
  | {
      type: "bedrock";
      provider_id: "amazon-bedrock" | "amazon-bedrock-runtime";
      profile?: string | null;
      region?: string | null;
    }
  | {
      type: "gcp";
      provider_id: "gcp";
      credential_file?: string | null;
      location?: string | null;
      project_id?: string | null;
    };

/** Result of `PUT /threads/:id/codex/model-providers/default`. */
export interface CodexModelProviderDefaultResponse {
  thread_id: string;
  supported: boolean;
  ok: boolean;
  default_provider_id: string | null;
}

/** Result of `PUT /threads/:id/codex/model-providers`. */
export interface CodexModelProviderWriteResponse {
  thread_id: string;
  supported: boolean;
  provider: CodexModelProviderSummary | null;
}

/**
 * High-frequency progress frame (token deltas, command output, tool ticks) that
 * travels over live SSE only and is never written to the persisted event log —
 * the complete block or result that follows it is the durable record. Carried
 * on `thread.event` envelopes as `payload.event` with `payload.ephemeral === true`.
 * Frames are not replayed after a reconnect.
 */
export interface ThreadLiveFrame extends ThreadEvent {
  ephemeral: true;
  /**
   * Negative, unique and decreasing per thread: never the id of a persisted row.
   * `seq` of the newest persisted event this frame follows is in `after_seq`.
   */
  seq: number;
  /** `seq` of the persisted event this frame follows (0 when it follows none). */
  after_seq: number;
}

// ---- Runtime MCP servers & hot reload ----

export type RuntimeMcpServerState =
  | "connected"
  | "configured"
  | "failed"
  | "needs-auth"
  | "pending"
  | "disabled";

/** Connection state of one MCP server as reported by the live runtime. Never carries its config. */
export interface RuntimeMcpServerStatus {
  name: string;
  status: RuntimeMcpServerState;
  error?: string;
  scope?: string;
  source?: string;
  server_version?: string | null;
  tools?: string[];
}

/** Inbound configuration for one dynamically-managed MCP server. Secrets flow in, never back out. */
export interface RuntimeMcpServerConfig {
  type?: "stdio" | "sse" | "http";
  /** stdio only: executable to launch. */
  command?: string;
  /** stdio only: arguments for the executable. */
  args?: string[];
  /** stdio only: extra environment for the child process. */
  env?: Record<string, string>;
  /** sse/http only: endpoint URL. */
  url?: string;
  /** sse/http only: request headers (may carry credentials). */
  headers?: Record<string, string>;
}

export interface ThreadMcpServersResponse {
  thread_id: string;
  /** False when neither the live runtime nor local CLI configs expose MCP servers. */
  supported: boolean;
  servers: RuntimeMcpServerStatus[];
  /** Set when the runtime supports MCP status but could not be queried right now. */
  error?: string;
  /** Whether server entries came from a live runtime or were read offline from local config files. */
  source?: "live" | "local";
}

export interface ThreadMcpServerActionResponse {
  ok: boolean;
  supported: boolean;
}

/** Result of a dynamic `setMcpServers` call: what the runtime actually added and removed. */
export interface ThreadMcpSetServersResponse {
  thread_id: string;
  supported: boolean;
  ok: boolean;
  added: string[];
  removed: string[];
  /** Per-server connection errors, keyed by server name. */
  errors: Record<string, string>;
  error?: string;
}

/** Per-server permission-mode override pinned on the live session ("default" | "auto" | null = inherit). */
export type RuntimeMcpPermissionMode = "default" | "auto" | null;

export interface ThreadMcpPermissionModeResponse {
  ok: boolean;
  supported: boolean;
  /** Informational warning, e.g. the server name matches nothing the runtime knows. */
  warning?: string;
}

export interface ThreadMcpOauthLoginResponse {
  ok: boolean;
  supported: boolean;
  /** URL the user must open in a browser to finish the OAuth flow. */
  authorization_url?: string | null;
  /** Identifies this login attempt across the response and its completion notification. */
  login_id?: string | null;
  error?: string;
}

/** One MCP resource content item; the blob stays base64 exactly as the server sent it. */
export interface RuntimeMcpResourceContent {
  uri: string;
  mime_type?: string | null;
  text?: string | null;
  /** Base64 payload for binary items. */
  blob?: string | null;
}

export interface ThreadMcpResourceResponse {
  ok: boolean;
  supported: boolean;
  contents: RuntimeMcpResourceContent[];
  error?: string;
}

export interface ThreadReloadSkillsResponse {
  supported: boolean;
  ok: boolean;
  skills: string[];
  commands: Array<{ name: string; description?: string; argumentHint?: string }>;
  /** True when the runtime also reloaded plugins in the same call. */
  plugins_reloaded?: boolean;
  error?: string;
}

// ---- Background tasks (subagents, background shells) ----

export interface LiveBackgroundTask {
  task_id: string;
  description: string;
  task_type?: string | null;
  subagent_type?: string | null;
  status: "running" | "completed" | "failed" | "stopped";
  /** Epoch milliseconds when the task registered; null when unknown. */
  started_at_ms: number | null;
  last_tool_name?: string | null;
  summary?: string | null;
  usage?: { total_tokens: number; tool_uses: number; duration_ms: number } | null;
  tool_use_id?: string | null;
  is_background?: boolean | null;
}

export interface ThreadStopTaskResponse {
  ok: boolean;
  /** False when the runtime cannot stop individual tasks. */
  supported: boolean;
}

/** One-click backgrounding of the live session's foreground tasks (Ctrl+B semantics). */
export interface ThreadBackgroundTasksResponse {
  thread_id: string;
  supported: boolean;
  /** True when at least one task was backgrounded. */
  backgrounded: boolean;
}

// ---- Subagents (definitions, live progress and transcripts) ----

/** A subagent type the live runtime can invoke via its Task/Agent tool. */
export interface RuntimeAgentInfo {
  name: string;
  description?: string;
  /** Model alias, full id, or "inherit". */
  model?: string | null;
}

/**
 * A subagent definition handed to the runtime at session creation. Mirrors the
 * subset of the Claude Agent SDK `AgentDefinition` Conflux accepts from users.
 */
export interface RuntimeAgentDefinition {
  description: string;
  prompt: string;
  tools?: string[];
  model?: string | null;
}

export interface ThreadAgentsResponse {
  thread_id: string;
  supported: boolean;
  agents: RuntimeAgentInfo[];
}

/** One subagent run of a session, joined with what the live task tracker knows about it. */
export interface SubagentSummary {
  agent_id: string;
  /** Subagent type name (e.g. "general-purpose"), when known. */
  agent_type?: string | null;
  description?: string | null;
  /** Live status when the subagent still runs in the current process; null for historical ones. */
  status?: "running" | "completed" | "failed" | "stopped" | null;
  summary?: string | null;
  last_tool_name?: string | null;
  started_at_ms?: number | null;
}

export interface ThreadSubagentsResponse {
  thread_id: string;
  supported: boolean;
  subagents: SubagentSummary[];
}

/** One user/assistant message of a subagent transcript, projected for display. */
export interface SubagentMessage {
  type: "user" | "assistant" | "system";
  uuid: string;
  /** The runtime's own message object; contents are capped server-side. */
  message: unknown;
}

export interface SubagentMessagesResponse {
  thread_id: string;
  agent_id: string;
  messages: SubagentMessage[];
}

// ---- SDK-native session operations (tag, archive, revert, shell, native fork) ----

/** Codex-native turn revert: replaces persisted history with the prefix before a turn. */
export interface ThreadRevertResponse {
  ok: boolean;
  supported: boolean;
  /** Number of turns the runtime actually dropped. */
  reverted_turns?: number;
  error?: string;
}

export interface ThreadShellResponse {
  ok: boolean;
  supported: boolean;
  error?: string;
}

export interface ThreadForkRequest {
  /** Use the provider's native fork (Claude forkSession / Codex thread/fork) instead of a fresh session. */
  native_fork?: boolean;
  /** Claude message uuid / Codex turn id to fork up to (inclusive); null copies everything. */
  up_to_message_id?: string | null;
  name?: string | null;
}

export interface ThreadForkResponse {
  thread: AgentThread;
  /** True when the provider session itself was forked; false means a fresh session was started. */
  native: boolean;
}

// ---- Claude idle process prewarm ----

export interface RuntimePrewarmResponse {
  ok: boolean;
  /** True when a spare CLI process is (already) parked and ready to claim. */
  prewarmed: boolean;
  reason?: string;
}

// ---- File-level rewind to a user message ----

export interface ThreadRewindFilesRequest {
  user_message_id: string;
  dry_run?: boolean;
}

export interface ThreadRewindFilesResponse {
  /** False when the live runtime offers no file-level rewind. */
  supported: boolean;
  can_rewind: boolean;
  dry_run: boolean;
  files_changed?: string[];
  insertions?: number;
  deletions?: number;
  skipped_links?: number;
  error?: string;
}

// ---- Multimodal image attachments ----

/** Image MIME types accepted as prompt attachments. */
export const PROMPT_ATTACHMENT_MIME_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;

export type PromptAttachmentMimeType = (typeof PROMPT_ATTACHMENT_MIME_TYPES)[number];

/** Maximum decoded size of one image attachment. */
export const PROMPT_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;

/** Maximum number of image attachments per prompt. */
export const PROMPT_ATTACHMENT_MAX_COUNT = 4;

export interface PromptAttachment {
  type: "image";
  /** Server-assigned id (the UUID stem of the stored file). */
  id?: string;
  name?: string;
  mime_type: string;
  /** Inbound only: raw base64 image bytes. Never stored in timeline events. */
  data_base64?: string;
  /** Server-assigned URL of the stored image. */
  url?: string;
  size_bytes?: number;
}

export interface ThreadAttachmentUploadResponse {
  attachments: PromptAttachment[];
}

export type GitReviewScope = "uncommitted" | "branch" | "agent";

export interface GitFileChange {
  path: string;
  status: "modified" | "added" | "deleted" | "renamed" | "untracked" | "conflicted";
  staged: boolean;
  additions?: number;
  deletions?: number;
}

export interface GitStatusResponse {
  is_git_repo: boolean;
  branch: string | null;
  base_branch: string | null;
  worktree_path: string | null;
  dirty: boolean;
  files: GitFileChange[];
  scope?: GitReviewScope;
  compare_base?: string | null;
  total_additions?: number;
  total_deletions?: number;
  ahead?: number;
  behind?: number;
  gh_available?: boolean;
}

export interface GitDiffResponse {
  path: string | null;
  diff: string;
  truncated: boolean;
  scope?: GitReviewScope;
}

export interface ThreadSideQuestionRequest {
  question: string;
}

export interface ThreadSideQuestionResponse {
  ok: boolean;
  thread_id: string;
  runtime: RuntimeId;
  question: string;
  answer: string;
  duration_ms: number;
  model?: string | null;
}

export interface GitMergeResult {
  ok: boolean;
  merged_branch: string;
  target_branch: string;
  conflicts?: string[];
  message: string;
}

export interface GitCreatePrResult {
  ok: boolean;
  branch: string;
  base_branch: string;
  pr_url: string | null;
  existing?: boolean;
  message: string;
}

export interface GitCommitResult {
  ok: boolean;
  commit_sha: string | null;
  message: string;
}

export interface GitPushResult {
  ok: boolean;
  branch: string | null;
  message: string;
}

export interface GitHunkActionRequest {
  patch: string;
  unstage?: boolean;
}

export interface GitRevertFileRequest {
  path: string;
}

export interface GitActionResult {
  ok: boolean;
  message: string;
  status?: GitStatusResponse;
}

export interface PrCheckItem {
  name: string;
  status: "pass" | "fail" | "pending";
  duration?: string | null;
  url?: string | null;
  description?: string | null;
}

export interface PrReviewComment {
  id: string;
  author: string;
  path?: string | null;
  line?: number | null;
  body: string;
  created_at?: string | null;
  url?: string | null;
}

export interface PrSummary {
  number: number;
  title: string;
  state: string;
  url: string;
  headRefName: string;
  baseRefName: string;
  isDraft: boolean;
  updatedAt: string;
  workspaceId?: string;
}

export interface PrListResponse {
  directory: string;
  pulls: PrSummary[];
  more: boolean;
}

export interface PrDetailInfo {
  number: number;
  title: string;
  state: string;
  url: string;
  head_branch: string;
  base_branch: string;
  is_draft: boolean;
  checks: PrCheckItem[];
  comments: PrReviewComment[];
}

export interface PrDetailResponse {
  gh_available: boolean;
  pr: PrDetailInfo | null;
  message?: string | null;
}

export interface PrMergeResult {
  ok: boolean;
  message: string;
  pr_number?: number | null;
}

export interface WorkspaceTerminalRunResult {
  ok: boolean;
  command: string;
  cwd: string;
  stdout: string;
  stderr: string;
  exit_code: number | null;
  duration_ms: number;
  /** Command hit the execution timeout and its whole process tree was killed. */
  timed_out?: boolean;
}

export interface OpenSystemTerminalResponse {
  ok: boolean;
  terminal: string;
  cwd: string;
  message: string;
}

export interface WorkspaceFileEntry {
  name: string;
  path: string;
  kind: "file" | "dir";
  size?: number;
}

export interface WorkspaceFileContent {
  path: string;
  content: string;
  size: number;
  truncated: boolean;
  binary: boolean;
}

export interface SystemNetworkInfo {
  hostname: string;
  addresses: string[];
  preferred_ip: string;
  port: number;
  mcp_http_url: string;
  hub_url: string;
  /** Real Tailscale state when the CLI / LocalAPI could be probed. */
  tailscale?: TailscaleStatusSnapshot;
}

export interface TailscalePeerInfo {
  id: string;
  hostname: string;
  dns_name: string | null;
  tailscale_ip: string;
  online: boolean;
  os: string | null;
  conflux_detected: boolean;
  conflux_url: string | null;
  conflux_version?: string | null;
}

export interface TailscaleStatusSnapshot {
  installed: boolean;
  running: boolean;
  backend_state: string | null;
  binary_path: string | null;
  self_ip: string | null;
  magic_dns: string | null;
  https_url: string | null;
  peers: TailscalePeerInfo[];
}

export interface FederationNodeInfo {
  node_id: string;
  hostname: string;
  platform: string;
  version: string;
  port: number;
  active_threads: number;
  locked_threads: number;
}

export interface FederationSettings {
  manual_peers: string[];
  auto_discovery: boolean;
  /** True when a shared secret is configured; the secret itself never echoes. */
  has_secret: boolean;
}

export interface RemoteNodeWorkspaceResponse {
  node_id: string;
  hostname: string;
  connected: boolean;
  projects: Project[];
  cli_probes: CliProbeEntry[];
}

export interface CliProbeEntry {
  runtime: RuntimeId;
  label: string;
  executable: string;
  available: boolean;
  resolved_path: string | null;
  version: string | null;
  models: string[];
  /** Per-model metadata including display name and supported reasoning/thinking effort levels. */
  model_options?: CliModelOption[];
  /** Actual default model reported by the runtime SDK when no explicit model is chosen. */
  default_model?: string | null;
  /** Actual default reasoning/thinking effort reported by the runtime SDK. */
  default_effort?: string | null;
  /** Native execution/permission modes supported by this runtime (e.g. Default / Accept Edits / Plan / Auto). */
  modes?: CliModeOption[];
  /** Default execution/permission mode reported by the runtime SDK. */
  default_mode?: string | null;
  supports_steer: boolean;
}

export interface RuntimeSettings {
  claude_path: string;
  codex_path: string;
  antigravity_path: string;
  acp_path: string;
  mica_path: string;
  max_autonomous_hops: number;
  pair_cooldown_ms: number;
}

export interface Room {
  id: number;
  project_id: number | null;
  name: string;
  description: string | null;
  members: string[];
  created_at: string;
  updated_at: string;
}

export interface RoomTask {
  id: number;
  room_id: number;
  initiator_thread_id: string;
  executor_thread_id: string;
  prompt: string;
  status: RoomTaskStatus;
  summary: string | null;
  message_id: number | null;
  created_at: string;
  updated_at: string;
}

export interface Message {
  id: number;
  edge_id: number | null;
  from_session: string;
  to_session: string;
  from_name?: string;
  to_name?: string;
  from_host?: string;
  to_host?: string;
  question: string;
  context?: string | null;
  reply: string | null;
  status: MessageStatus;
  room_id: number | null;
  trace_id?: string | null;
  hop_count: number;
  remote_node_id?: string | null;
  remote_message_id?: number | null;
  created_at: string;
  replied_at: string | null;
}

export interface ContextEntry {
  id: number;
  thread_id: string;
  project_id: number | null;
  room_id: number | null;
  kind: ContextKind;
  pinned: boolean;
  title: string;
  content: string;
  tags: string[] | null;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface WorkflowStepDefinition {
  key: string;
  title: string;
  kind: WorkflowStepKind;
  depends_on: string[];
  target_thread_id?: string | null;
  prompt_template: string;
  include_handoff?: boolean;
  /** Tool step only: dotted namespaced tool invoked through the ToolRegistry. */
  tool_name?: string | null;
  /**
   * Tool step only: JSON object template interpolated with `{{input}}` and
   * `{{steps.<key>.output}}` before invocation. Empty string means `{}`.
   */
  tool_input_json?: string | null;
  /**
   * Agent step only: plain JSON Schema the agent's final output is constrained
   * to (Claude `options.outputFormat`, ACP `--json-schema`). Runtimes without
   * structured-output support ignore it.
   */
  output_schema?: Record<string, unknown> | null;
}

export interface WorkflowDefinition {
  id: number;
  name: string;
  description: string | null;
  project_id: number | null;
  room_id: number | null;
  steps: WorkflowStepDefinition[];
  created_at: string;
  updated_at: string;
}

export interface WorkflowStepState {
  id: number;
  run_id: number;
  step_key: string;
  title: string;
  kind: WorkflowStepKind;
  depends_on: string[];
  target_thread_id: string | null;
  prompt_template: string;
  include_handoff: boolean;
  status: WorkflowStepStatus;
  message_id: number | null;
  output: string | null;
  error: string | null;
  started_at: string | null;
  completed_at: string | null;
  tool_name: string | null;
  tool_input_json: string | null;
  /** JSON Schema this agent step's output is constrained to, when one was set. */
  output_schema?: Record<string, unknown> | null;
}

export interface WorkflowRun {
  id: number;
  workflow_id: number;
  workflow_name?: string;
  project_id: number | null;
  room_id: number | null;
  status: WorkflowRunStatus;
  input: string | null;
  initiated_by: string;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  steps: WorkflowStepState[];
}

export interface HandoffResult {
  context_entry: ContextEntry;
  message_id: number | null;
  delivered: boolean;
  delivery_method: string;
  summary_chars: number;
}

export interface ForkHandoffResult {
  source_thread: AgentThread;
  target_thread: AgentThread;
  context_entry: ContextEntry;
  run: ThreadRun | null;
  summary_chars: number;
}

export interface GraphNode {
  id: string;
  name: string;
  kind: ThreadKind | "console";
  runtime: RuntimeId | "web";
  state: ThreadState;
  host: string;
  incoming_call_mode: IncomingCallMode;
  external_session_id?: string | null;
  project_id: number | null;
  project_name: string | null;
  workdir: string | null;
  worktree_branch: string | null;
  pending_approvals: number;
  context_count: number;
  room_ids: number[];
  live?: boolean;
  /**
   * Origin federation node for remote-aggregated threads — the stable device
   * identity (same-name hosts on different nodes stay distinct). Absent on
   * local threads and on payloads from older versions.
   */
  remote_node_id?: string | null;
  /** How the thread became known to Conflux (delegated = spawned by another local thread). */
  origin?: ThreadOrigin;
  /** Delegating orchestrator thread id; present on delegated worker threads. */
  parent_thread_id?: string | null;
}

export interface GraphEdge {
  id: number;
  from: string;
  to: string;
  weight: number;
  last_interact_at: string;
  last_message?: string | null;
  last_message_id?: number | null;
  last_status?: MessageStatus | null;
  trace_id?: string | null;
  hop_count?: number;
}

export interface Graph {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface LiveEventEnvelope {
  id: number;
  type: LiveEventType;
  project_id?: number | null;
  thread_id?: string | null;
  room_id?: number | null;
  workflow_run_id?: number | null;
  payload: Record<string, unknown>;
  created_at: string;
}

export interface WorkspaceTreeResponse {
  projects: Project[];
  threads: AgentThread[];
  rooms: Room[];
  workflows: WorkflowDefinition[];
  pending_approvals: ThreadApproval[];
  cli_probes: CliProbeEntry[];
}

// ---- Mica external terminal bridge (L1 CLI + v2 mica-mux control-plane) ----

export type MicaBadgeState = "none" | "idle" | "running" | "attention";

/** How `POST /threads/:id/mica/open` materializes the terminal surface. */
export type MicaOpenMode = "tab" | "window" | "split" | "headless";

/** Split anchor direction; Mica also accepts vertical/horizontal aliases. */
export type MicaSplitDirection = "right" | "down";

export type MicaPromptState = "unknown" | "idle" | "running";

export type MicaDomainKind = "local" | "wsl" | "ssh_mux" | "ssh_raw";

export type MicaDomainState = "connected" | "reconnecting" | "disconnected";

export type MicaPathStyle = "windows" | "posix";

export type MicaPaneOwner = "user" | "conflux";

export type MicaProgressKind = "none" | "normal" | "error" | "indeterminate" | "paused";

export type MicaPaneSignal = "SIGINT" | "SIGTERM" | "EOF";

export type MicaPaneCloseReason =
  | "user_closed"
  | "process_exit"
  | "server_shutdown"
  | "domain_lost";

export type MicaScreenFrameMode = "full" | "append";

export interface MicaDomainCapabilities {
  env_injection: boolean;
  lossless_reconnect: boolean;
  kitty_graphics: boolean;
  process_inspect: boolean;
}

export interface MicaDomainInfo {
  domain_id: string;
  kind: MicaDomainKind;
  state: MicaDomainState;
  os: string;
  path_style: MicaPathStyle;
  hostname: string | null;
  rtt_ms: number | null;
  capabilities: MicaDomainCapabilities;
}

export interface MicaProgressState {
  state: MicaProgressKind;
  value: number | null;
}

export interface MicaForegroundProcess {
  pid: number | null;
  name: string | null;
}

export interface MicaEndpointInfo {
  ctl_endpoint: string;
  running: boolean;
  protocol_version: number;
}

export interface MicaScreenCursor {
  row: number;
  col: number;
  visible: boolean;
}

export interface MicaScreenFrame {
  pane_id: number;
  seq: number;
  screen_rev: number;
  mode: MicaScreenFrameMode;
  cols: number;
  rows: number;
  cursor: MicaScreenCursor;
  text: string;
  total_lines: number;
  truncated: boolean;
}

export interface MicaPaneBadge {
  state: MicaBadgeState;
  text: string | null;
  sticky: boolean;
}

export interface MicaPaneInfo {
  window_id: number | null;
  tab_index: number | null;
  pane_id: number;
  pid: number | null;
  cwd: string | null;
  title: string;
  is_active: boolean;
  is_focused: boolean;
  is_quick_terminal: boolean;
  prompt_state: MicaPromptState;
  last_exit_code: number | null;
  badge: MicaPaneBadge | null;
  /** v2 mux fields (omitted when connected via legacy v1 CLI). */
  domain_id?: string;
  domain_kind?: MicaDomainKind;
  domain_state?: MicaDomainState;
  path_style?: MicaPathStyle;
  gui_attached?: boolean;
  workspace_group?: string | null;
  owner?: MicaPaneOwner;
  metadata?: Record<string, string>;
  foreground_process?: MicaForegroundProcess | null;
  host_mapped_cwd?: string | null;
  progress?: MicaProgressState | null;
}

export interface MicaReadResult {
  pane_id: number;
  cols: number;
  rows: number;
  text: string;
  truncated: boolean;
}

export interface MicaStatusResponse {
  available: boolean;
  running: boolean;
  executable: string;
  panes: MicaPaneInfo[];
  protocol_version?: number;
  transport?: "mux_v2" | "cli_v1";
  gui_attached?: boolean;
  domains?: MicaDomainInfo[];
}

export type MicaWatchEventType =
  | "pane_created"
  | "pane_exited"
  | "pane_closed"
  | "cwd_changed"
  | "title_changed"
  | "prompt_state_changed"
  | "badge_changed"
  | "progress_changed"
  | "osc_notification"
  | "domain_state_changed"
  | "gui_attach_changed"
  | "resync_required";

export interface MicaWatchEvent {
  type: MicaWatchEventType;
  seq?: number;
  window_id?: number | null;
  tab_index?: number | null;
  pane_id?: number;
  pid?: number | null;
  cwd?: string | null;
  path_style?: MicaPathStyle;
  host_mapped_cwd?: string | null;
  exit_code?: number | null;
  reason?: MicaPaneCloseReason;
  title?: string;
  body?: string;
  source?: "osc9" | "osc777" | string;
  prompt_state?: MicaPromptState;
  badge?: MicaPaneBadge | null;
  progress?: MicaProgressState | null;
  domain_id?: string;
  state?: MicaDomainState;
  affected_pane_ids?: number[];
  gui_attached?: boolean;
  window_count?: number;
  current_seq?: number;
  pane?: MicaPaneInfo;
}

// ---- Local Skill Manager (Agent x Global/Project taxonomy) ----

export type SkillAgent = "shared" | "claude" | "codex" | "antigravity";

export type SkillScope = "global" | "project";

export type SkillSyncState = "canonical" | "synced" | "customized";

export interface SkillDeployment {
  id: string;
  skill_name: string;
  dir_name: string;
  agent: SkillAgent;
  scope: SkillScope;
  project_id: number | null;
  project_name: string | null;
  project_root: string | null;
  skill_dir: string;
  skill_file: string;
  enabled: boolean;
  is_symlink: boolean;
  content_hash: string;
  sync_state: SkillSyncState;
  updated_at: string;
}

export interface SkillInventoryEntry {
  skill_name: string;
  description: string;
  agents: SkillAgent[];
  scopes: SkillScope[];
  enabled_count: number;
  disabled_count: number;
  deployments: SkillDeployment[];
}

export interface SkillProjectTarget {
  id: number;
  name: string;
  root_path: string;
}

export interface SkillInventoryResponse {
  skills: SkillInventoryEntry[];
  projects: SkillProjectTarget[];
  scanned_at: string;
}

export interface SkillContentResponse {
  skill_file: string;
  content: string;
  content_hash: string;
  updated_at: string;
}

export interface DeploySkillRequest {
  source_dir: string;
  target_agent: SkillAgent;
  target_scope: SkillScope;
  project_id?: number | null;
  overwrite?: boolean;
}

export interface ToggleSkillRequest {
  skill_dir: string;
  agent: SkillAgent;
  enabled: boolean;
}

// ---- Native `/` Slash Commands & Skills Autocomplete ----

export type SlashCommandSource = "runtime" | "skill" | "host" | "plugin";

export interface SlashCommandItem {
  name: string;
  description: string;
  argument_hint?: string;
  source: SlashCommandSource;
  scope?: SkillScope | null;
  /** Absolute SKILL.md path when backed by a local or runtime skill (used by Codex `$skill`). */
  skill_path?: string | null;
  native_rpc?: boolean;
  /** Contributing plugin id (present when source is "plugin"). */
  plugin_id?: string | null;
}

export interface ThreadCommandsResponse {
  thread_id: string;
  runtime: RuntimeId;
  commands: SlashCommandItem[];
}

export interface ThreadCommandExecuteRequest {
  command: string;
  args?: string;
}

export interface ThreadCommandExecuteResponse {
  handled: boolean;
  mode: "native_rpc" | "prompt";
  message?: string;
}

// ---- Plugin System: manifests, inventory & UI theme contributions ----

export type PluginScope = "builtin" | "global" | "project";

export type PluginKind = "declarative" | "executable";

/** 8-key semantic palette, structurally identical to the web ThemeColors contract. */
export interface PluginThemePalette {
  ink: string;
  paper: string;
  surface: string;
  line: string;
  lineStrong: string;
  accent: string;
  accentDeep: string;
  accentSoft: string;
}

export interface PluginThemeContribution {
  id: string;
  label: string;
  appearance: "dark" | "light";
  colors: PluginThemePalette;
  /** Optional relative CSS file inside the plugin directory, e.g. "styles.css". */
  cssFile?: string;
}

/** Declared plugin setting; `type: "secret"` values are encrypted at rest. */
export interface PluginSettingDefinition {
  key: string;
  label?: string;
  type: "string" | "number" | "boolean" | "secret";
  description?: string;
  required?: boolean;
  default?: unknown;
  /** Environment variable consulted when no stored value exists (secrets). */
  envFallback?: string;
  /**
   * When true, the current string value extends the plugin's allowed network
   * prefixes (e.g. a user-configured GitHub Enterprise `apiBaseUrl`).
   */
  extendsNetworkPermission?: boolean;
}

/** Tool contribution declared by an executable plugin manifest. */
export interface PluginToolContribution {
  /** Dotted namespaced identifier, e.g. "github.list_prs". */
  name: string;
  title: string;
  description: string;
  riskLevel: ToolRiskLevel;
  exposeToMcp?: boolean;
  /** JSON Schema (object) validated by the gateway before invocation. */
  inputSchema: Record<string, unknown>;
  /** Per-tool execution timeout override in milliseconds. */
  timeoutMs?: number;
}

// ---- Plugin System: commands, lightweight views & read-only event hooks ----

/** Events executable plugins may subscribe to via `contributes.hooks.events`. */
export const PLUGIN_HOOK_EVENT_ALLOWLIST = [
  "thread.updated",
  "workflow.run.created",
  "workflow.run.updated",
  "workflow.step.updated",
  "tool.executed",
  "plugin.updated",
] as const;

export type PluginHookEvent = (typeof PLUGIN_HOOK_EVENT_ALLOWLIST)[number];

/** Command contribution declared by an executable plugin manifest. */
export interface PluginCommandContribution {
  /** Slash/palette name without the leading slash, e.g. "github-pr". */
  name: string;
  title: string;
  description?: string;
  argumentHint?: string;
  /** Surfaced in `/` slash commands and the palette when not false. */
  slashCommand?: boolean;
  /**
   * Dotted namespaced tool executed through the ToolRegistry
   * (`callerKind: "command"`) when no registered handler exists.
   */
  toolName?: string;
}

/** Where a contributed plugin panel is surfaced. */
export type PluginViewLocation = "right-inspector" | "plugins-panel";

/** How a contributed plugin panel renders. */
export type PluginViewRendererKind = "declarative" | "web-component";

/** Lightweight UI panel contribution declared by an executable plugin manifest. */
export interface PluginViewContribution {
  /** Stable id unique inside the plugin, e.g. "github.prs". */
  id: string;
  title: string;
  location: PluginViewLocation;
  renderer: PluginViewRendererKind;
  /** web-component only: ESM file inside the plugin directory defining the element. */
  uiFile?: string;
  /** web-component only: custom element tag, e.g. "github-prs-panel". */
  tagName?: string;
  icon?: string;
}

/** Read-only event subscriptions declared by an executable plugin manifest. */
export interface PluginHooksContribution {
  events: PluginHookEvent[];
}

/** Declarative view model primitives rendered natively by the web console. */
export interface PluginViewListItem {
  label: string;
  description?: string;
  badge?: string;
  href?: string;
}

export interface PluginListSection {
  type: "list";
  title?: string;
  items: PluginViewListItem[];
}

export interface PluginTableSection {
  type: "table";
  title?: string;
  columns: string[];
  rows: Array<Array<string | number | null>>;
}

export interface PluginKvSection {
  type: "kv";
  title?: string;
  entries: Array<{ key: string; value: string }>;
}

export interface PluginMarkdownSection {
  type: "markdown";
  title?: string;
  markdown: string;
}

export interface PluginEmptySection {
  type: "empty";
  title?: string;
  message: string;
}

export type PluginViewSection =
  | PluginListSection
  | PluginTableSection
  | PluginKvSection
  | PluginMarkdownSection
  | PluginEmptySection;

/** Action button wired to a plugin command or tool invocation. */
export interface PluginViewAction {
  id: string;
  label: string;
  /** Plugin command to run (`POST /plugins/:id/commands/:name/run`). */
  command?: string;
  /** Tool to invoke through the gateway instead of a command. */
  tool?: string;
  input?: Record<string, unknown>;
}

/** Zero-JS view model returned by `view.render` for declarative panels. */
export interface PluginDeclarativeViewModel {
  title?: string;
  subtitle?: string;
  sections: PluginViewSection[];
  actions?: PluginViewAction[];
}

/** One enabled plugin's command as aggregated over HTTP. */
export interface PluginCommandInfo {
  plugin_id: string;
  plugin_name: string;
  name: string;
  title: string;
  description: string | null;
  argument_hint: string | null;
  slash_command: boolean;
  tool_name: string | null;
}

export interface PluginCommandsResponse {
  commands: PluginCommandInfo[];
}

export interface PluginCommandRunRequest {
  /** Raw argument text handed to the handler (or parsed as tool input JSON). */
  args?: string;
  /** Calling thread whose workdir scopes the command execution. */
  thread_id?: string | null;
}

export interface PluginCommandRunResponse {
  plugin_id: string;
  command: string;
  mode: "handler" | "tool";
  ok: boolean;
  output: unknown;
  message: string | null;
}

/** One enabled plugin's view contribution as aggregated over HTTP. */
export interface PluginViewInfo extends PluginViewContribution {
  plugin_id: string;
  plugin_name: string;
}

export interface PluginViewsResponse {
  views: PluginViewInfo[];
}

export interface PluginViewRenderResponse {
  plugin_id: string;
  view_id: string;
  model: PluginDeclarativeViewModel | null;
}

/** Marketplace grouping for a plugin; omitted manifests get an inferred category. */
export type PluginCategory = "theme" | "tool" | "view" | "automation" | "general";

export interface PluginManifest {
  /** kebab/dot id, e.g. "conflux.theme-tokyo-night". */
  id: string;
  name: string;
  version: string;
  description?: string;
  author?: string;
  kind: PluginKind;
  /** Explicit marketplace category; inferred from contributions when omitted. */
  category?: PluginCategory;
  /** Pre-bundled ESM entry inside the plugin directory (executable plugins only). */
  main?: string;
  /**
   * Declared capabilities, e.g. "network:https://api.github.com",
   * "secrets:read", "workspace:git-remote". Enforced by the Extension Host.
   */
  permissions?: string[];
  /** Reserved activation triggers, e.g. "onStartup" (metadata in this phase). */
  activationEvents?: string[];
  contributes?: {
    themes?: PluginThemeContribution[];
    settings?: PluginSettingDefinition[];
    tools?: PluginToolContribution[];
    commands?: PluginCommandContribution[];
    views?: PluginViewContribution[];
    hooks?: PluginHooksContribution;
  };
}

/** Non-fatal issue captured while loading a plugin (manifest or asset problems). */
export interface PluginValidationIssue {
  code:
    | "MANIFEST_PARSE"
    | "MANIFEST_INVALID"
    | "THEME_INVALID"
    | "CSS_FILE_INVALID"
    | "CSS_UNSAFE"
    | "CSS_TOO_LARGE"
    | "PERMISSIONS_INVALID"
    | "SETTINGS_INVALID"
    | "TOOLS_INVALID"
    | "COMMANDS_INVALID"
    | "VIEWS_INVALID"
    | "HOOKS_INVALID";
  message: string;
}

export interface PluginInventoryEntry {
  id: string;
  name: string;
  version: string;
  description: string | null;
  author: string | null;
  kind: PluginKind;
  /** Resolved marketplace category (explicit manifest value or inferred). */
  category: PluginCategory;
  scope: PluginScope;
  project_id: number | null;
  project_name: string | null;
  /** Absolute plugin directory; empty string for virtual built-in plugins. */
  dir: string;
  /** Absolute manifest path; empty string for virtual built-in plugins. */
  manifest_path: string;
  main: string | null;
  enabled: boolean;
  valid: boolean;
  issues: PluginValidationIssue[];
  theme_count: number;
  tool_count: number;
  settings_count: number;
  command_count: number;
  view_count: number;
  /** Declared manifest permissions (informational for the UI). */
  permissions: string[];
  /**
   * Workspace trust flag. Project-local executable plugins default to false
   * and never activate until the user explicitly trusts them.
   */
  trusted: boolean;
  /** True when this plugin is gated behind the workspace trust approval. */
  trust_required: boolean;
  /** Last Extension Host activation/crash error, cleared on success. */
  last_error: string | null;
  /** Theme palette + styles.css editing is allowed (global/project, never builtin). */
  writable: boolean;
}

/** A theme contributed by an enabled plugin, with sanitized CSS ready to mount. */
export interface ResolvedPluginTheme {
  /** Globally unique: "<pluginId>:<themeId>". */
  id: string;
  theme_id: string;
  plugin_id: string;
  plugin_scope: PluginScope;
  label: string;
  appearance: "dark" | "light";
  colors: PluginThemePalette;
  /** Sanitized custom CSS content, or null when absent/blocked (see css_issues). */
  css: string | null;
  css_issues: PluginValidationIssue[];
}

export interface PluginInventoryResponse {
  plugins: PluginInventoryEntry[];
  themes: ResolvedPluginTheme[];
  scanned_at: string;
}

/** Optional scope discriminator so same-id plugins across scopes never clobber each other. */
export interface PluginScopeSelection {
  scope?: PluginScope;
  /** Narrows a `scope: "project"` selection when several projects ship the same plugin id. */
  project_id?: number | null;
}

export interface TogglePluginRequest extends PluginScopeSelection {
  enabled: boolean;
}

export interface TogglePluginResponse {
  plugin: PluginInventoryEntry;
}

export interface TrustPluginRequest extends PluginScopeSelection {
  trusted: boolean;
}

export interface TrustPluginResponse {
  plugin: PluginInventoryEntry;
}

/** Hot-reload outcome: deactivate + re-import the ESM entry with a cache buster. */
export interface ReloadPluginResponse {
  plugin: PluginInventoryEntry;
  reloaded: boolean;
  registered_tools: string[];
}

/**
 * One declared setting as shown over HTTP. Secret keys NEVER carry a value —
 * only `configured` and `source` ("stored" | "env" | "none").
 */
export interface PluginSettingView {
  key: string;
  label: string;
  type: PluginSettingDefinition["type"];
  description: string | null;
  required: boolean;
  default?: unknown;
  env_fallback: string | null;
  extends_network_permission: boolean;
  /** Present for non-secret settings: current persisted or default value. */
  value?: unknown;
  /** Present for secret settings only. */
  configured?: boolean;
  source?: "stored" | "env" | "none" | "blocked";
  /** Present when `source === "blocked"`: why the envFallback was refused by policy. */
  blocked_reason?: string | null;
}

export interface PluginSettingsResponse {
  plugin_id: string;
  settings: PluginSettingView[];
}

export interface UpdatePluginSettingsRequest {
  /** Secret values are encrypted before storage; null/"" clears a key. */
  values: Record<string, unknown>;
}

export interface CreatePluginThemeRequest {
  id: string;
  name: string;
  label: string;
  appearance: "dark" | "light";
  colors: PluginThemePalette;
  css?: string;
}

export interface CreatePluginThemeResponse {
  plugin: PluginInventoryEntry;
  theme: ResolvedPluginTheme;
}

export interface UpdatePluginThemeRequest extends PluginScopeSelection {
  themeId: string;
  label?: string;
  appearance?: "dark" | "light";
  colors?: PluginThemePalette;
  css?: string;
}

export interface UpdatePluginThemeResponse {
  theme: ResolvedPluginTheme;
}

export interface DeletePluginResponse {
  deleted: string;
}

// ---- Tool System: unified registry, 3-tier approval governance & MCP exposure ----

export type ToolSource = "builtin" | "plugin" | "mcp_external";

export type ToolRiskLevel = "read" | "write" | "destructive";

export type ToolCallerKind = "mcp" | "workflow" | "ui" | "command" | "plugin";

export type ToolApprovalDecision = "allow_once" | "allow_session" | "allow_always" | "deny";

export type ToolInvocationStatus =
  | "pending_approval"
  | "running"
  | "succeeded"
  | "failed"
  | "denied"
  | "timed_out";

/** Registry view of one tool: registration defaults merged with persisted policy overrides. */
export interface ToolDescriptor {
  /** Dotted namespaced name, e.g. "conflux.workspace.list_files". */
  name: string;
  /** Namespaced MCP identifier (`conflux_tool__<sanitized>`), stable across renames of external servers. */
  mcp_name: string;
  title: string;
  description: string;
  source: ToolSource;
  plugin_id?: string | null;
  risk_level: ToolRiskLevel;
  /** JSON Schema (object) validated by the zero-dependency gateway validator. */
  input_schema: Record<string, unknown>;
  expose_to_mcp: boolean;
  enabled: boolean;
  always_trusted: boolean;
}

export interface ToolPolicyUpdateRequest {
  enabled?: boolean;
  expose_to_mcp?: boolean;
  always_trusted?: boolean;
}

export interface ToolPolicyUpdateResponse {
  tool: ToolDescriptor;
}

/** A tool invocation currently waiting for a human decision in the Approval Inbox. */
export interface PendingToolApproval {
  invocation_id: number;
  tool_name: string;
  mcp_name: string;
  title: string;
  description: string;
  risk_level: ToolRiskLevel | null;
  caller_kind: ToolCallerKind;
  thread_id: string | null;
  thread_name: string | null;
  input_summary: string | null;
  created_at: string;
}

/** One audited `tool_invocations` row. */
export interface ToolInvocationRecord {
  id: number;
  tool_name: string;
  mcp_name: string;
  caller_kind: ToolCallerKind;
  thread_id: string | null;
  status: ToolInvocationStatus;
  decision: ToolApprovalDecision | null;
  input_summary: string | null;
  output_summary: string | null;
  error_message: string | null;
  error_code: string | null;
  duration_ms: number | null;
  created_at: string;
  completed_at: string | null;
}

export interface ToolInventoryResponse {
  tools: ToolDescriptor[];
  pending_approvals: PendingToolApproval[];
  listed_at: string;
}

export interface ToolInvocationsResponse {
  invocations: ToolInvocationRecord[];
  more: boolean;
}

export interface ToolApprovalsResponse {
  approvals: PendingToolApproval[];
}

export interface ToolInvokeRequest {
  input?: Record<string, unknown>;
  /** Calling thread whose workdir backs the built-in workspace tools and scopes session approvals. */
  thread_id?: string | null;
  /** Return immediately with the pending approval instead of blocking on the 3-tier wait. */
  async_approval?: boolean;
}

/** Final gateway result envelope: succeeded/failed/denied/timed_out, or pending_approval in async mode. */
export interface ToolInvokeResponse {
  invocation_id: number;
  tool_name: string;
  mcp_name: string;
  status: ToolInvocationStatus;
  caller_kind: ToolCallerKind;
  thread_id: string | null;
  decision: ToolApprovalDecision | null;
  /** Raw tool output (JSON value), or the truncated string when the 64 KB cap applied. */
  output: unknown;
  output_summary: string | null;
  truncated: boolean;
  error_code: string | null;
  error_message: string | null;
  duration_ms: number;
  created_at: string;
  completed_at: string | null;
  /** Present only in `async_approval` mode while waiting for a human decision. */
  approval: PendingToolApproval | null;
}

export interface ToolApprovalDecideRequest {
  decision: ToolApprovalDecision;
}

export interface ToolApprovalDecideResponse {
  invocation_id: number;
  tool_name: string;
  decision: ToolApprovalDecision;
  /** Current persisted status right after the decision (denied, or running→…). */
  status: ToolInvocationStatus;
}

// ---- Workspace Appearance: surface skins & local image/video backdrops ----

export type BackdropMediaKind = "image" | "video";

export interface BackdropMediaEntry {
  id: string;
  name: string;
  kind: BackdropMediaKind;
  mime: string;
  size_bytes: number;
  url: string;
  created_at: string;
}

export interface BackdropMediaListResponse {
  items: BackdropMediaEntry[];
}

export interface UploadBackdropMediaResponse {
  item: BackdropMediaEntry;
}

export interface DeleteBackdropMediaResponse {
  deleted: string;
}

export type WorkspaceSkinStyle = "default" | "glass" | "bordered" | "soft";
export type WorkspaceBubbleRadius = "sharp" | "default" | "round";
export type BackdropFit = "cover" | "contain";

export interface WorkspaceAppearanceConfig {
  mediaId: string | null;
  mediaKind: BackdropMediaKind | null;
  mediaUrl: string | null;
  mediaName: string | null;
  /** 0..90: paper-tinted veil opacity over background media for text legibility. */
  scrimOpacity: number;
  /** 0..16 (px): optional blur on background media (0 = sharpest / lowest GPU cost). */
  mediaBlur: number;
  /** 50..100 (%): opacity of primary panels and bubbles when a backdrop is active. */
  surfaceOpacity: number;
  fit: BackdropFit;
  skinStyle: WorkspaceSkinStyle;
  bubbleRadius: WorkspaceBubbleRadius;
  /** Pause background video whenever the tab/window is unfocused or hidden. */
  pauseVideoOnBlur: boolean;
  /** Keep video paused on frame 0 for minimal battery/GPU usage. */
  lowPowerStatic: boolean;
}
