export type PluginRiskLevel = "read" | "write" | "destructive";

export interface PluginHttpResponse {
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  bodyText: string;
}

export interface PluginHttpRequestInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

export interface PluginToolResult {
  output?: unknown;
  textSummary?: string;
  error?: string;
}

export interface PluginSecretsApi {
  get(key: string): Promise<string | null>;
}

export interface PluginSettingsApi {
  get<T = unknown>(key: string): Promise<T | undefined>;
}

export interface PluginWorkspaceApi {
  getGitRemoteRepo(workdir?: string): Promise<string | null>;
}

export interface PluginHttpApi {
  fetch(url: string, init?: PluginHttpRequestInit): Promise<PluginHttpResponse>;
}

export interface PluginLogApi {
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export type PluginHookEvent =
  | "thread.updated"
  | "workflow.run.created"
  | "workflow.run.updated"
  | "workflow.step.updated"
  | "tool.executed"
  | "plugin.updated";

export interface PluginHookPayload {
  event: PluginHookEvent;
  payload: Record<string, unknown>;
}

export type PluginHookHandler = (hook: PluginHookPayload) => void;

export interface PluginHooksApi {
  on(eventType: PluginHookEvent, handler: PluginHookHandler): void;
}

export interface PluginCommandResult {
  message?: string;
  output?: unknown;
  error?: string;
}

export type PluginCommandHandler = (
  args: string,
  ctx: PluginContext,
) => PluginCommandResult | Promise<PluginCommandResult> | unknown | Promise<unknown>;

export interface PluginCommandsApi {
  register(name: string, handler: PluginCommandHandler): void;
}

export interface PluginViewRenderContext {
  workdir: string | null;
}

export interface PluginDeclarativeViewModel {
  title?: string;
  subtitle?: string;
  sections: Array<Record<string, unknown>>;
  actions?: Array<{ id: string; label: string; command?: string; tool?: string; input?: Record<string, unknown> }>;
}

export type PluginViewRenderHandler = (
  ctx: PluginViewRenderContext,
  pluginCtx: PluginContext,
) => PluginDeclarativeViewModel | Promise<PluginDeclarativeViewModel>;

export interface PluginViewsApi {
  register(viewId: string, render: PluginViewRenderHandler): void;
}

export interface PluginContext {
  pluginId: string;
  log: PluginLogApi;
  secrets: PluginSecretsApi;
  settings: PluginSettingsApi;
  workspace: PluginWorkspaceApi;
  http: PluginHttpApi;
  commands: PluginCommandsApi;
  views: PluginViewsApi;
  hooks: PluginHooksApi;
}

export type PluginToolHandler = (
  input: Record<string, unknown>,
  ctx: PluginContext,
) =>
  | PluginToolResult
  | Promise<PluginToolResult>
  | unknown
  | Promise<unknown>;

export interface PluginToolDefinition {
  name: string;
  title: string;
  description: string;
  riskLevel: PluginRiskLevel;
  exposeToMcp?: boolean;
  inputSchema: Record<string, unknown>;
  timeoutMs?: number;
  handler: PluginToolHandler;
}

export interface PluginDefinition {
  id: string;
  name: string;
  version: string;
  description?: string;
  permissions?: string[];
  activate?(ctx: PluginContext): void | Promise<void>;
  deactivate?(): void | Promise<void>;
  tools?: PluginToolDefinition[];
}

// Identity helper giving plugin authors full `PluginDefinition` type checking
export function definePlugin<T extends PluginDefinition>(definition: T): T {
  return definition;
}
