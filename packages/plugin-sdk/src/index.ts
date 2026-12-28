export type PluginRiskLevel = "read" | "write" | "destructive";

// ---- Appearance contract re-exported from @conflux/shared --------------------
// 外观权限与资源限制的单一真相源在 @conflux/shared；此处再导出给插件作者，
// 便于插件进程直接复用同一份契约类型与常量。
import type {
  BackdropFit,
  PluginAppearancePermission,
  PluginBackdropAssetExtension,
  PluginBackdropContribution,
  PluginSkinContribution,
  ThemeKitColors,
  WorkspaceBubbleRadius,
} from "@conflux/shared";
export {
  PLUGIN_APPEARANCE_PERMISSIONS,
  PLUGIN_APPEARANCE_MAX_CSS_BYTES,
  PLUGIN_APPEARANCE_MAX_ITEMS_PER_KIND,
  PLUGIN_BACKDROP_ALLOWED_EXTENSIONS,
  PLUGIN_BACKDROP_MAX_ASSET_BYTES,
  PLUGIN_SKIN_STYLE_ID_RE,
} from "@conflux/shared";
export type {
  BackdropFit,
  PluginAppearancePermission,
  PluginBackdropAssetExtension,
  PluginBackdropContribution,
  PluginSkinContribution,
  ThemeKitColors,
  WorkspaceBubbleRadius,
};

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

/** 运行时注册的主题套件：色板必须带全 @conflux/shared 主题套件契约的全部键。 */
export interface PluginAppearanceTheme {
  id: string;
  label: string;
  appearance: "dark" | "light";
  colors: ThemeKitColors;
  css?: string;
}

/** 运行时注册的会话皮肤：style 是写入 html[data-cfx-skin] 的标识符。 */
export interface PluginAppearanceSkin {
  id: string;
  label: string;
  style: string;
  bubbleRadius?: "sharp" | "default" | "round";
  css?: string;
}

/** 运行时注册的背景资源：asset 必须是插件目录内的相对路径。 */
export interface PluginAppearanceBackdrop {
  id: string;
  label: string;
  asset: string;
  kind: "image" | "video";
  mime: string;
  fit?: "cover" | "contain";
  scrimOpacity?: number;
  mediaBlur?: number;
}

/** 外观扩展点：activate() 里注册主题套件 / 会话皮肤 / 背景资源，
 *  生效前提是 manifest permissions 声明了对应的 appearance:* 权限。 */
export interface PluginAppearanceApi {
  registerTheme(theme: PluginAppearanceTheme): void;
  registerSkin(skin: PluginAppearanceSkin): void;
  registerBackdrop(backdrop: PluginAppearanceBackdrop): void;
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
  appearance: PluginAppearanceApi;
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
