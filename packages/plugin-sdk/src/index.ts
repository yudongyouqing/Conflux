/**
 * @conflux/plugin-sdk — authoring kit for executable Conflux plugins.
 *
 * Executable plugins are pre-bundled standard ESM modules (`dist/index.mjs`)
 * loaded inside the isolated Node.js Extension Host child process. The default
 * export of a plugin module is a {@link PluginDefinition}, typically created
 * with the {@link definePlugin} helper for full type inference.
 *
 * Zero runtime dependencies: everything the plugin needs at runtime (secrets,
 * settings, network access, git remotes, logging) arrives through the
 * host-mediated {@link PluginContext}, never from ambient process state.
 */

/** Execution risk tier used by the Conflux approval gateway. */
export type PluginRiskLevel = "read" | "write" | "destructive";

/** Host-mediated HTTP response envelope (never a raw Response object). */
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

/**
 * Tool result envelope. `output` is the machine-readable value forwarded
 * through the ToolRegistry gateway; `textSummary` is an optional human
 * summary; `error` marks the invocation as failed.
 */
export interface PluginToolResult {
  output?: unknown;
  textSummary?: string;
  error?: string;
}

export interface PluginSecretsApi {
  /**
   * Resolve a secret: encrypted plugin settings first, then the manifest
   * `envFallback` environment variable. Null when neither is configured.
   */
  get(key: string): Promise<string | null>;
}

export interface PluginSettingsApi {
  /** Current persisted value for a declared setting key (undefined when unset). */
  get<T = unknown>(key: string): Promise<T | undefined>;
}

export interface PluginWorkspaceApi {
  /**
   * `owner/repo` of the `origin` git remote for the calling workspace (or the
   * explicitly passed workdir). Null when no parsable remote exists.
   */
  getGitRemoteRepo(workdir?: string): Promise<string | null>;
}

export interface PluginHttpApi {
  /**
   * Host-mediated fetch. The Extension Host enforces the manifest
   * `network:<origin-prefix>` permissions before performing the request.
   */
  fetch(url: string, init?: PluginHttpRequestInit): Promise<PluginHttpResponse>;
}

export interface PluginLogApi {
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

/** Runtime capability surface handed to plugin code by the Extension Host. */
export interface PluginContext {
  pluginId: string;
  log: PluginLogApi;
  secrets: PluginSecretsApi;
  settings: PluginSettingsApi;
  workspace: PluginWorkspaceApi;
  http: PluginHttpApi;
}

/**
 * Tool handler. May return a {@link PluginToolResult} envelope or any plain
 * JSON value (which is wrapped as `{ output: value }` automatically).
 */
export type PluginToolHandler = (
  input: Record<string, unknown>,
  ctx: PluginContext,
) =>
  | PluginToolResult
  | Promise<PluginToolResult>
  | unknown
  | Promise<unknown>;

export interface PluginToolDefinition {
  /** Dotted namespaced identifier, e.g. "github.list_prs". */
  name: string;
  title: string;
  description: string;
  riskLevel: PluginRiskLevel;
  /** Mirrors the manifest `contributes.tools[].exposeToMcp` default. */
  exposeToMcp?: boolean;
  /** JSON Schema (object) describing the tool input. */
  inputSchema: Record<string, unknown>;
  /** Per-tool execution timeout override in milliseconds. */
  timeoutMs?: number;
  handler: PluginToolHandler;
}

export interface PluginDefinition {
  /** Must match the `conflux-plugin.json` manifest id. */
  id: string;
  name: string;
  version: string;
  description?: string;
  /**
   * Declared capabilities; must be a subset of the manifest `permissions`.
   * The host refuses undeclared capability use at runtime.
   */
  permissions?: string[];
  /** Optional lifecycle hook invoked once after the module is loaded. */
  activate?(ctx: PluginContext): void | Promise<void>;
  /** Optional lifecycle hook invoked before the plugin is discarded. */
  deactivate?(): void | Promise<void>;
  tools?: PluginToolDefinition[];
}

/**
 * Identity helper giving plugin authors full `PluginDefinition` type checking
 * and inference. Returns the definition unchanged.
 */
export function definePlugin<T extends PluginDefinition>(definition: T): T {
  return definition;
}
