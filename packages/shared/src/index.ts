export const WEB_CONSOLE_ID = "web-console";
export const WEB_CONSOLE_NAME = "Web 控制台";
export const WEB_CONSOLE_DESCRIPTION = "Conflux 桌面 / Web 控制台";

import type { UiGroundingVerdict, UiResearchContextPreview } from "./ui-research.js";
import type { AppErrorPayload, TailscaleServePortMismatch } from "./errors.js";

export * from "./ui-research.js";
export * from "./errors.js";
export * from "./daemon.js";
export * from "./transport.js";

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
  | "thread.elicitation.resolved"
  | "session_lease_revoke";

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
  heartbeat_at?: string | null;
  presence_owner?: string | null;
  created_at: string;
  updated_at: string;
  mica_pane_id?: number | null;
  origin?: ThreadOrigin;
  imported_at?: string | null;
  transcript_path?: string | null;
  source_variant?: string | null;
  transcript_available?: boolean;
  lock?: SessionLockState;
  remote_node_id?: string | null;
  remote_thread_id?: string | null;
  live?: boolean;
  supports_steer?: boolean;
  pending_approvals?: number;
  project_name?: string | null;
  room_ids?: number[];
  agent?: string | null;
  agents?: Record<string, RuntimeAgentDefinition> | null;
  tag?: string | null;
  archived?: boolean;
  max_budget_usd?: number | null;
  max_turns?: number | null;
  fallback_model?: string | null;
  thinking_display?: ThinkingDisplayMode | null;
  additional_dirs?: string[] | null;
  sandbox_enabled?: boolean;
  output_schema?: Record<string, unknown> | null;
  sdk_config?: ThreadSdkConfig | null;
}

export interface ThreadSdkConfig {
  betas?: string[];
  allowed_tools?: string[];
  disallowed_tools?: string[];
  task_budget_tokens?: number | null;
  plan_mode_instructions?: string | null;
  plugin_dirs?: string[];
  skills?: string[];
  permission_profile?: string | null;
  max_thinking_tokens?: number | null;
  fast_mode?: boolean | null;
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

export interface TurnSkillReference {
  name: string;
  path: string;
}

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

export type TakeoverMode = "resume_wait" | "worktree_fork";

export type TakeoverFallbackKind = "managed_handoff";

export interface ThreadTakeoverResponse {
  ok: true;
  mode: TakeoverMode;
  thread: AgentThread;
  pid?: number | null;
  fallback?: TakeoverFallbackKind;
  fallback_reason?: string;
}

export type ThreadOrigin = "managed" | "observed" | "hook_mcp" | "remote" | "delegated";

export type DelegationMode = "implement" | "read_only";

export type DelegationStatus =
  | "queued"
  | "running"
  | "waiting_approval"
  | "completed"
  | "failed"
  | "cancelled";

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
  /** UI 研究任务自动注入的仓库上下文元数据（非 UI 任务为 null）。 */
  ui_context?: UiResearchContextPreview | null;
  /** UI 研究产出锚定审计结论（非 UI 任务或尚无最终产出时为 null）。 */
  ui_grounding?: UiGroundingVerdict | null;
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
  is_error?: boolean;
  timestamp: string;
  raw_offset: number;
}

export interface ThreadTranscriptResponse {
  thread_id: string;
  runtime: RuntimeId;
  available: boolean;
  items: TranscriptItem[];
  next_cursor: number;
  has_more_before: boolean;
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
  provider_message_id?: string | null;
}

export interface CliModelOption {
  id: string;
  name?: string;
  efforts?: string[];
  default_effort?: string | null;
  context_window?: number | null;
}

// Split a persisted `model` string (`"gemini-4-neon@high"` or `"@high"` or `"gpt-6.3-astra"`)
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

// Combine an optional base model id and optional reasoning/thinking effort into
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
  available_models?: string[];
  model_options?: CliModelOption[];
  active_model?: string | null;
  active_effort?: string | null;
  background_tasks?: LiveBackgroundTask[];
  pending_elicitations?: ThreadElicitation[];
}

export interface ThreadContextUsageCategory {
  id?: string;
  name: string;
  tokens: number;
  kind: "used" | "free" | "buffer" | "deferred";
}

export interface ThreadRateLimitInfo {
  status: "allowed" | "allowed_warning" | "rejected";
  rate_limit_type: string;
  utilization: number | null;
  resets_at: number | null;
  window_duration_mins?: number | null;
  label?: string | null;
}

export interface ThreadContextUsage {
  total_tokens: number;
  cumulative_tokens?: number;
  context_window: number | null;
  percent_used: number | null;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_creation_tokens?: number;
  total_cost_usd?: number;
  categories?: ThreadContextUsageCategory[];
  rate_limits?: ThreadRateLimitInfo[];
  model?: string | null;
  updated_at: string;
}

export const LIVE_TOOL_OUTPUT_MAX_CHARS = 8 * 1024;

// Keep the last `max` characters of a streaming buffer so unbounded output stays bounded.
export function clipTail(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  return { text: text.slice(text.length - max), truncated: true };
}

export interface ThreadContextUsageResponse {
  thread_id: string;
  supported: boolean;
  usage: ThreadContextUsage | null;
  source?: "live" | "local";
}

export type ThinkingDisplayMode = "summarized" | "omitted" | "highlights";

export interface ThreadElicitation {
  request_id: string;
  runtime: RuntimeId;
  server_name: string;
  message: string;
  mode: "form" | "url";
  url?: string | null;
  requested_schema?: Record<string, unknown> | null;
  turn_id?: string | null;
  created_at: string;
}

export type ElicitationAction = "accept" | "decline" | "cancel";

export interface ThreadAccountSummary {
  email?: string | null;
  organization?: string | null;
  plan?: string | null;
  auth_mode?: string | null;
  api_provider?: string | null;
  workspace?: string | null;
}

export interface ThreadAccountResponse {
  thread_id: string;
  supported: boolean;
  account: ThreadAccountSummary | null;
  rate_limits: ThreadRateLimitInfo[];
  usage?: Record<string, unknown> | null;
  credits?: { has_credits: boolean; unlimited: boolean; balance: string | null } | null;
  extra_usage?: {
    is_enabled: boolean;
    monthly_limit: number | null;
    used_credits: number | null;
    utilization: number | null;
    currency?: string | null;
  } | null;
  reset_credits?: { available: number; redeemable?: boolean } | null;
  session_diff?: { lines_added: number; lines_removed: number } | null;
}

export interface ThreadResetCreditResponse {
  thread_id: string;
  supported: boolean;
  ok: boolean;
  outcome?: string | null;
  message?: string | null;
}

export type ThreadReviewTarget =
  | { type: "uncommitted" }
  | { type: "base_branch"; branch: string }
  | { type: "commit"; sha: string }
  | { type: "custom"; instructions: string };

export interface ThreadReviewResponse {
  thread_id: string;
  turn_id: string | null;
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
  supported: boolean;
  message?: string;
}

export interface ThreadReinitializeResponse {
  thread_id: string;
  supported: boolean;
  ok: boolean;
  message?: string | null;
}

export type CodexThreadGoalStatus =
  | "active"
  | "paused"
  | "blocked"
  | "usageLimited"
  | "budgetLimited"
  | "complete";

export interface ThreadGoalInfo {
  objective: string;
  status: CodexThreadGoalStatus;
  token_budget: number | null;
  tokens_used: number;
  time_used_seconds: number;
  created_at: number;
  updated_at: number;
}

export interface ThreadGoalResponse {
  thread_id: string;
  supported: boolean;
  goal: ThreadGoalInfo | null;
}

export interface ThreadGoalClearResponse {
  thread_id: string;
  supported: boolean;
  cleared: boolean;
}

export interface ThreadInjectResponse {
  thread_id: string;
  supported: boolean;
  ok: boolean;
  message?: string | null;
}

export type CodexGatewayAuth =
  | { mode: "none" }
  | { mode: "environmentVariable"; env_key: string }
  | { mode: "externallyConfigured"; env_key?: string | null };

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

export interface CodexModelProviderSummary {
  id: string;
  name: string;
  base_url: string | null;
  can_edit: boolean;
  settings: CodexProviderSettings;
}

export interface CodexModelProviderCapabilities {
  image_generation: boolean;
  web_search: boolean;
}

export interface CodexModelProvidersResponse {
  thread_id: string;
  supported: boolean;
  default_provider_id: string | null;
  can_change_default: boolean;
  providers: CodexModelProviderSummary[];
  capabilities: CodexModelProviderCapabilities | null;
}

export type CodexModelProviderPatch =
  | {
      type: "customGateway";
      provider_id?: string | null;
      name?: string;
      base_url?: string | null;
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

export interface CodexModelProviderDefaultResponse {
  thread_id: string;
  supported: boolean;
  ok: boolean;
  default_provider_id: string | null;
}

export interface CodexModelProviderWriteResponse {
  thread_id: string;
  supported: boolean;
  provider: CodexModelProviderSummary | null;
}

export interface ThreadLiveFrame extends ThreadEvent {
  ephemeral: true;
  seq: number;
  after_seq: number;
}

export type RuntimeMcpServerState =
  | "connected"
  | "configured"
  | "failed"
  | "needs-auth"
  | "pending"
  | "disabled";

export interface RuntimeMcpServerStatus {
  name: string;
  status: RuntimeMcpServerState;
  error?: string;
  scope?: string;
  source?: string;
  server_version?: string | null;
  tools?: string[];
}

export interface RuntimeMcpServerConfig {
  type?: "stdio" | "sse" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

export interface ThreadMcpServersResponse {
  thread_id: string;
  supported: boolean;
  servers: RuntimeMcpServerStatus[];
  error?: string;
  source?: "live" | "local";
}

export interface ThreadMcpServerActionResponse {
  ok: boolean;
  supported: boolean;
}

export interface ThreadMcpSetServersResponse {
  thread_id: string;
  supported: boolean;
  ok: boolean;
  added: string[];
  removed: string[];
  errors: Record<string, string>;
  error?: string;
}

export type RuntimeMcpPermissionMode = "default" | "auto" | null;

export interface ThreadMcpPermissionModeResponse {
  ok: boolean;
  supported: boolean;
  warning?: string;
}

export interface ThreadMcpOauthLoginResponse {
  ok: boolean;
  supported: boolean;
  authorization_url?: string | null;
  login_id?: string | null;
  error?: string;
}

export interface RuntimeMcpResourceContent {
  uri: string;
  mime_type?: string | null;
  text?: string | null;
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
  plugins_reloaded?: boolean;
  error?: string;
}

export interface LiveBackgroundTask {
  task_id: string;
  description: string;
  task_type?: string | null;
  subagent_type?: string | null;
  status: "running" | "completed" | "failed" | "stopped";
  started_at_ms: number | null;
  last_tool_name?: string | null;
  summary?: string | null;
  usage?: { total_tokens: number; tool_uses: number; duration_ms: number } | null;
  tool_use_id?: string | null;
  is_background?: boolean | null;
}

export interface ThreadStopTaskResponse {
  ok: boolean;
  supported: boolean;
}

export interface ThreadBackgroundTasksResponse {
  thread_id: string;
  supported: boolean;
  backgrounded: boolean;
}

export interface RuntimeAgentInfo {
  name: string;
  description?: string;
  model?: string | null;
}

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

export interface SubagentSummary {
  agent_id: string;
  agent_type?: string | null;
  description?: string | null;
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

export interface SubagentMessage {
  type: "user" | "assistant" | "system";
  uuid: string;
  message: unknown;
}

export interface SubagentMessagesResponse {
  thread_id: string;
  agent_id: string;
  messages: SubagentMessage[];
}

export interface ThreadRevertResponse {
  ok: boolean;
  supported: boolean;
  reverted_turns?: number;
  error?: string;
}

export interface ThreadShellResponse {
  ok: boolean;
  supported: boolean;
  error?: string;
}

export interface ThreadForkRequest {
  native_fork?: boolean;
  up_to_message_id?: string | null;
  name?: string | null;
}

export interface ThreadForkResponse {
  thread: AgentThread;
  native: boolean;
}

export interface RuntimePrewarmResponse {
  ok: boolean;
  prewarmed: boolean;
  reason?: string;
}

export interface ThreadRewindFilesRequest {
  user_message_id: string;
  dry_run?: boolean;
}

export interface ThreadRewindFilesResponse {
  supported: boolean;
  can_rewind: boolean;
  dry_run: boolean;
  files_changed?: string[];
  insertions?: number;
  deletions?: number;
  skipped_links?: number;
  error?: string;
}

export const PROMPT_ATTACHMENT_MIME_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;

export type PromptAttachmentMimeType = (typeof PROMPT_ATTACHMENT_MIME_TYPES)[number];

export const PROMPT_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;

export const PROMPT_ATTACHMENT_MAX_COUNT = 4;

export interface PromptAttachment {
  type: "image";
  id?: string;
  name?: string;
  mime_type: string;
  data_base64?: string;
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
  timed_out?: boolean;
}

export interface OpenSystemTerminalResponse {
  ok: boolean;
  terminal: string;
  cwd: string;
  message: string;
}

// Unified single-session terminal handoff: the same provider session resumes
// in a native OS terminal (claude --resume / codex resume / agy --resume).
export interface TerminalResumeSessionResponse {
  ok: boolean;
  launched: boolean;
  terminal: string;
  command: string;
  runtime: RuntimeId;
  provider_session_id: string | null;
  workdir: string;
  handed_off_to_terminal: boolean;
  fallback_reason?: string | null;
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
  /** false = 当前进程已知无权修改 serve 配置（Windows 非管理员）；null = 未知或不适用 */
  can_manage_serve?: boolean | null;
  /** 当 443 Serve 代理指向了与当前 Conflux 监听端口不同的本地端口时给出诊断 */
  serve_port_mismatch?: TailscaleServePortMismatch | null;
  peers: TailscalePeerInfo[];
}

export interface TailscaleServeActionResult {
  ok: boolean;
  enabled: boolean;
  https_url: string | null;
  message: string;
  /** true = 修改 serve 配置需要操作系统管理员权限，一键开关必然失败 */
  requires_admin?: boolean;
  /** 用户可自行在管理员终端执行的一次性命令 */
  suggested_command?: string | null;
  /** 原始 CLI 报错文本（诊断用），供悬停展示 */
  raw_error?: string | null;
  /** 结构化错误契约，供前端统一错误层展示弹窗与诊断信息 */
  app_error?: AppErrorPayload | null;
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
  model_options?: CliModelOption[];
  default_model?: string | null;
  default_effort?: string | null;
  modes?: CliModeOption[];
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
  tool_name?: string | null;
  tool_input_json?: string | null;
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
  remote_node_id?: string | null;
  origin?: ThreadOrigin;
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

export type MicaBadgeState = "none" | "idle" | "running" | "attention";

export type MicaOpenMode = "tab" | "window" | "split" | "headless";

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

export type SlashCommandSource = "runtime" | "skill" | "host" | "plugin";

export interface SlashCommandItem {
  name: string;
  description: string;
  argument_hint?: string;
  source: SlashCommandSource;
  scope?: SkillScope | null;
  skill_path?: string | null;
  native_rpc?: boolean;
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

export type PluginScope = "builtin" | "global" | "project";

export type PluginKind = "declarative" | "executable";

/** 主题套件（Theme Kit）契约：一套主题必须一次性带全部分类，缺任何一类即不合规。
 *  与 `apps/web/src/index.css` 的主题化令牌一一对应：
 *  - 墨色阶 ink（tile / ink-muted / ink-faint 由 ink 按透明度派生）
 *  - 纸面与磁贴底色 rail / paper / surface / elev
 *  - 分割线 line / lineStrong
 *  - 语义色：accent 三键 + success / warning / danger / info / neutral 各两键
 *  on-accent 按对比度计算、scrim 跟随明暗基线，均为派生值，不进契约。 */
export interface ThemeKitColors {
  ink: string;
  rail: string;
  paper: string;
  surface: string;
  elev: string;
  line: string;
  lineStrong: string;
  accent: string;
  accentDeep: string;
  accentSoft: string;
  success: string;
  successSoft: string;
  warning: string;
  warningSoft: string;
  danger: string;
  dangerSoft: string;
  info: string;
  infoSoft: string;
  neutral: string;
  neutralSoft: string;
}

export type ThemeKitColorKey = keyof ThemeKitColors;

export type ThemeKitCategoryId =
  | "ink"
  | "surface"
  | "line"
  | "accent"
  | "success"
  | "warning"
  | "danger"
  | "info"
  | "neutral";

export interface ThemeKitCategorySpec {
  id: ThemeKitCategoryId;
  /** 展示给用户的分类名（校验错误按此措辞） */
  label: string;
  keys: readonly ThemeKitColorKey[];
}

/** 契约分类清单：运行时校验、错误文案与 `check:tokens` 静态检查共用这一份真相源。 */
export const THEME_KIT_CATEGORIES: readonly ThemeKitCategorySpec[] = [
  { id: "ink", label: "墨色阶", keys: ["ink"] },
  { id: "surface", label: "纸面与磁贴底色", keys: ["rail", "paper", "surface", "elev"] },
  { id: "line", label: "分割线", keys: ["line", "lineStrong"] },
  { id: "accent", label: "语义色（强调）", keys: ["accent", "accentDeep", "accentSoft"] },
  { id: "success", label: "语义色（成功）", keys: ["success", "successSoft"] },
  { id: "warning", label: "语义色（警告）", keys: ["warning", "warningSoft"] },
  { id: "danger", label: "语义色（危险）", keys: ["danger", "dangerSoft"] },
  { id: "info", label: "语义色（信息）", keys: ["info", "infoSoft"] },
  { id: "neutral", label: "语义色（中性）", keys: ["neutral", "neutralSoft"] },
];

export const THEME_KIT_COLOR_KEYS: readonly ThemeKitColorKey[] = THEME_KIT_CATEGORIES.flatMap(
  (category) => category.keys,
);

export interface ThemeKitDiagnostic {
  category: ThemeKitCategoryId;
  label: string;
  missing: ThemeKitColorKey[];
  invalid: ThemeKitColorKey[];
}

export type ThemeKitValidation =
  | {
      ok: true;
      /** 通过校验时的规范化（去空白、小写）完整色板 */
      colors: ThemeKitColors;
      diagnostics: [];
    }
  | {
      ok: false;
      /** 失败时不给色板，绝不猜默认值 */
      colors: null;
      diagnostics: ThemeKitDiagnostic[];
    };

const THEME_KIT_HEX_RE = /^#[0-9a-f]{6}$/i;

/** 逐类逐键校验主题套件：任何分类缺键或色值非法都会定位到分类与键名，不做静默补全。 */
export function validateThemeKit(value: unknown): ThemeKitValidation {
  const src =
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const diagnostics: ThemeKitDiagnostic[] = [];
  const colors: Partial<Record<ThemeKitColorKey, string>> = {};
  for (const category of THEME_KIT_CATEGORIES) {
    const missing: ThemeKitColorKey[] = [];
    const invalid: ThemeKitColorKey[] = [];
    for (const key of category.keys) {
      const raw = src[key];
      if (typeof raw !== "string" || raw.trim() === "") {
        missing.push(key);
        continue;
      }
      if (!THEME_KIT_HEX_RE.test(raw.trim())) {
        invalid.push(key);
        continue;
      }
      colors[key] = raw.trim().toLowerCase();
    }
    if (missing.length > 0 || invalid.length > 0) {
      diagnostics.push({ category: category.id, label: category.label, missing, invalid });
    }
  }
  if (diagnostics.length > 0) return { ok: false, colors: null, diagnostics };
  return { ok: true, colors: colors as ThemeKitColors, diagnostics: [] };
}

/** 把诊断拼成一句人话：「语义色（危险）缺少 danger、dangerSoft；分割线的 lineStrong 不是 #rrggbb 色值」 */
export function formatThemeKitDiagnostics(diagnostics: readonly ThemeKitDiagnostic[]): string {
  return diagnostics
    .map((diagnostic) => {
      const parts: string[] = [];
      if (diagnostic.missing.length > 0) parts.push(`缺少 ${diagnostic.missing.join("、")}`);
      if (diagnostic.invalid.length > 0) parts.push(`${diagnostic.invalid.join("、")} 不是 #rrggbb 色值`);
      return `${diagnostic.label}${parts.join("，")}`;
    })
    .join("；");
}

export type PluginThemePalette = ThemeKitColors;

export interface PluginThemeContribution {
  id: string;
  label: string;
  appearance: "dark" | "light";
  colors: PluginThemePalette;
  cssFile?: string;
}

/** 外观扩展点权限：提供主题/皮肤/背景任一类外观资源都必须在 manifest permissions
 *  里声明对应权限，缺声明按无效处理并给出人话诊断。 */
export const PLUGIN_APPEARANCE_PERMISSIONS = {
  themes: "appearance:themes",
  skins: "appearance:skins",
  backdrops: "appearance:backdrops",
} as const;

export type PluginAppearancePermission =
  (typeof PLUGIN_APPEARANCE_PERMISSIONS)[keyof typeof PLUGIN_APPEARANCE_PERMISSIONS];

/** 外观资源限制（manifest 校验、运行时校验与界面展示共用的单一真相源） */
export const PLUGIN_APPEARANCE_MAX_ITEMS_PER_KIND = 32;
export const PLUGIN_APPEARANCE_MAX_CSS_BYTES = 128 * 1024;
export const PLUGIN_BACKDROP_MAX_ASSET_BYTES = 20 * 1024 * 1024;
export const PLUGIN_BACKDROP_ALLOWED_EXTENSIONS = [
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "avif",
  "svg",
  "mp4",
  "webm",
] as const;
export type PluginBackdropAssetExtension = (typeof PLUGIN_BACKDROP_ALLOWED_EXTENSIONS)[number];
export const PLUGIN_BACKDROP_EXT_TO_MIME: Record<PluginBackdropAssetExtension, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
  svg: "image/svg+xml",
  mp4: "video/mp4",
  webm: "video/webm",
};
/** 皮肤样式标识（写入 html[data-cfx-skin]）：小写字母开头的短横线标识符。 */
export const PLUGIN_SKIN_STYLE_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;

/** 会话皮肤贡献：style 落到 html[data-cfx-skin]，可选圆角预设与消毒后的自定义 CSS。 */
export interface PluginSkinContribution {
  id: string;
  label: string;
  style: string;
  bubbleRadius?: WorkspaceBubbleRadius;
  cssFile?: string;
}

/** 背景贡献：插件目录内捆绑的图片/视频/SVG 背景资源，带填充与遮罩预设。 */
export interface PluginBackdropContribution {
  id: string;
  label: string;
  asset: string;
  kind: BackdropMediaKind;
  mime: string;
  fit?: BackdropFit;
  scrimOpacity?: number;
  mediaBlur?: number;
}

export interface PluginSettingDefinition {
  key: string;
  label?: string;
  type: "string" | "number" | "boolean" | "secret";
  description?: string;
  required?: boolean;
  default?: unknown;
  envFallback?: string;
  extendsNetworkPermission?: boolean;
}

export interface PluginToolContribution {
  name: string;
  title: string;
  description: string;
  riskLevel: ToolRiskLevel;
  exposeToMcp?: boolean;
  inputSchema: Record<string, unknown>;
  timeoutMs?: number;
}

export const PLUGIN_HOOK_EVENT_ALLOWLIST = [
  "thread.updated",
  "workflow.run.created",
  "workflow.run.updated",
  "workflow.step.updated",
  "tool.executed",
  "plugin.updated",
] as const;

export type PluginHookEvent = (typeof PLUGIN_HOOK_EVENT_ALLOWLIST)[number];

export interface PluginCommandContribution {
  name: string;
  title: string;
  description?: string;
  argumentHint?: string;
  slashCommand?: boolean;
  toolName?: string;
}

export type PluginViewLocation = "right-inspector" | "plugins-panel";

export type PluginViewRendererKind = "declarative" | "web-component";

export interface PluginViewContribution {
  id: string;
  title: string;
  location: PluginViewLocation;
  renderer: PluginViewRendererKind;
  uiFile?: string;
  tagName?: string;
  icon?: string;
}

export interface PluginHooksContribution {
  events: PluginHookEvent[];
}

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

export interface PluginViewAction {
  id: string;
  label: string;
  command?: string;
  tool?: string;
  input?: Record<string, unknown>;
}

export interface PluginDeclarativeViewModel {
  title?: string;
  subtitle?: string;
  sections: PluginViewSection[];
  actions?: PluginViewAction[];
}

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
  args?: string;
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

export type PluginCategory =
  | "theme"
  | "skin"
  | "backdrop"
  | "tool"
  | "view"
  | "automation"
  | "general";

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  description?: string;
  author?: string;
  kind: PluginKind;
  category?: PluginCategory;
  main?: string;
  permissions?: string[];
  activationEvents?: string[];
  contributes?: {
    themes?: PluginThemeContribution[];
    skins?: PluginSkinContribution[];
    backdrops?: PluginBackdropContribution[];
    settings?: PluginSettingDefinition[];
    tools?: PluginToolContribution[];
    commands?: PluginCommandContribution[];
    views?: PluginViewContribution[];
    hooks?: PluginHooksContribution;
  };
}

export interface PluginValidationIssue {
  code:
    | "MANIFEST_PARSE"
    | "MANIFEST_INVALID"
    | "THEME_INVALID"
    | "SKINS_INVALID"
    | "BACKDROPS_INVALID"
    | "ASSET_INVALID"
    | "ASSET_UNSAFE"
    | "ASSET_TOO_LARGE"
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

export interface PluginTrustToolSummary {
  name: string;
  title: string;
  risk_level: ToolRiskLevel;
}

export interface PluginTrustViewSummary {
  id: string;
  title: string;
  renderer: PluginViewRendererKind;
  ui_file: string | null;
}

export interface PluginInventoryEntry {
  id: string;
  name: string;
  version: string;
  description: string | null;
  author: string | null;
  kind: PluginKind;
  category: PluginCategory;
  scope: PluginScope;
  project_id: number | null;
  project_name: string | null;
  dir: string;
  manifest_path: string;
  main: string | null;
  enabled: boolean;
  valid: boolean;
  issues: PluginValidationIssue[];
  theme_count: number;
  skin_count: number;
  backdrop_count: number;
  tool_count: number;
  settings_count: number;
  command_count: number;
  view_count: number;
  permissions: string[];
  env_fallbacks: string[];
  tools: PluginTrustToolSummary[];
  views: PluginTrustViewSummary[];
  trusted: boolean;
  trust_required: boolean;
  last_error: string | null;
  writable: boolean;
  /** 出厂预装包：经插件市场分发，可禁用、卸载与恢复安装 */
  preinstalled: boolean;
}

export interface ResolvedPluginTheme {
  id: string;
  theme_id: string;
  plugin_id: string;
  plugin_scope: PluginScope;
  label: string;
  appearance: "dark" | "light";
  colors: PluginThemePalette;
  css: string | null;
  css_issues: PluginValidationIssue[];
}

export interface ResolvedPluginSkin {
  id: string;
  skin_id: string;
  plugin_id: string;
  plugin_scope: PluginScope;
  label: string;
  style: string;
  bubble_radius: WorkspaceBubbleRadius | null;
  css: string | null;
  css_issues: PluginValidationIssue[];
}

export interface ResolvedPluginBackdrop {
  id: string;
  backdrop_id: string;
  plugin_id: string;
  plugin_scope: PluginScope;
  label: string;
  kind: BackdropMediaKind;
  mime: string;
  /** 插件目录内背景资源的 HTTP 地址（/plugins/:id/assets/:asset） */
  asset_url: string;
  fit: BackdropFit;
  scrim_opacity: number;
  media_blur: number;
}

export interface PluginInventoryResponse {
  plugins: PluginInventoryEntry[];
  themes: ResolvedPluginTheme[];
  skins: ResolvedPluginSkin[];
  backdrops: ResolvedPluginBackdrop[];
  scanned_at: string;
}

/** 插件市场目录条目：预装外观包（主题包/皮肤包/背景包）的安装与恢复入口。 */
export interface PluginMarketplaceEntry {
  id: string;
  name: string;
  version: string;
  description: string | null;
  author: string | null;
  category: PluginCategory;
  preinstalled: true;
  permissions: string[];
  theme_count: number;
  skin_count: number;
  backdrop_count: number;
  size_bytes: number;
  installed: boolean;
  enabled: boolean;
}

export interface PluginMarketplaceResponse {
  entries: PluginMarketplaceEntry[];
  listed_at: string;
}

export interface InstallPluginFromMarketplaceResponse {
  plugin: PluginInventoryEntry;
}

export interface PluginScopeSelection {
  scope?: PluginScope;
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

export interface ReloadPluginResponse {
  plugin: PluginInventoryEntry;
  reloaded: boolean;
  registered_tools: string[];
}

export interface PluginSettingView {
  key: string;
  label: string;
  type: PluginSettingDefinition["type"];
  description: string | null;
  required: boolean;
  default?: unknown;
  env_fallback: string | null;
  extends_network_permission: boolean;
  value?: unknown;
  configured?: boolean;
  source?: "stored" | "env" | "none" | "blocked";
  blocked_reason?: string | null;
}

export interface PluginSettingsResponse {
  plugin_id: string;
  settings: PluginSettingView[];
}

export interface UpdatePluginSettingsRequest {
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

export interface ToolDescriptor {
  name: string;
  mcp_name: string;
  title: string;
  description: string;
  source: ToolSource;
  plugin_id?: string | null;
  risk_level: ToolRiskLevel;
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
  thread_id?: string | null;
  async_approval?: boolean;
}

export interface ToolInvokeResponse {
  invocation_id: number;
  tool_name: string;
  mcp_name: string;
  status: ToolInvocationStatus;
  caller_kind: ToolCallerKind;
  thread_id: string | null;
  decision: ToolApprovalDecision | null;
  output: unknown;
  output_summary: string | null;
  truncated: boolean;
  error_code: string | null;
  error_message: string | null;
  duration_ms: number;
  created_at: string;
  completed_at: string | null;
  approval: PendingToolApproval | null;
}

export interface ToolApprovalDecideRequest {
  decision: ToolApprovalDecision;
}

export interface ToolApprovalDecideResponse {
  invocation_id: number;
  tool_name: string;
  decision: ToolApprovalDecision;
  status: ToolInvocationStatus;
}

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
  scrimOpacity: number;
  mediaBlur: number;
  surfaceOpacity: number;
  fit: BackdropFit;
  /** 皮肤样式标识：基线为 default，插件皮肤包可贡献新的短横线标识符。 */
  skinStyle: string;
  bubbleRadius: WorkspaceBubbleRadius;
  pauseVideoOnBlur: boolean;
  lowPowerStatic: boolean;
}
