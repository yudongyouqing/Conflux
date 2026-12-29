export const EXTENSION_HOST_PROTOCOL_VERSION = 1;

export interface RpcRequest {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

export interface RpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: Record<string, unknown>;
}

export interface RpcSuccess {
  jsonrpc: "2.0";
  id: number;
  result: unknown;
}

export interface RpcFailure {
  jsonrpc: "2.0";
  id: number;
  error: { code: number; message: string; data?: unknown };
}

export type RpcMessage = RpcRequest | RpcNotification | RpcSuccess | RpcFailure;

export const RPC_ERROR_CODES = {
  methodNotFound: -32601,
  internal: -32603,
  timeout: -32000,
  peerClosed: -32001,
} as const;

export type HostRequestMethod =
  | "host.ping"
  | "plugin.activate"
  | "plugin.deactivate"
  | "tool.invoke"
  | "command.invoke"
  | "view.render";

export type HostNotificationMethod = "hook.event";

export type SdkRequestMethod =
  | "sdk.secrets.get"
  | "sdk.settings.get"
  | "sdk.workspace.getGitRemoteRepo"
  | "sdk.http.fetch";

export type SdkNotificationMethod = "sdk.log";

export interface HostPingResult {
  ok: true;
  pid: number;
}

export interface PluginActivateParams {
  pluginId: string;
  entryPath: string;
  cacheBuster: string;
  manifest: Record<string, unknown>;
}

export interface PluginActivateResult {
  registeredTools: string[];
  /** activate() 里经 ctx.appearance.register* 注册的外观贡献（已过基本校验）。 */
  appearance?: {
    themes: RuntimeAppearanceThemeInput[];
    skins: RuntimeAppearanceSkinInput[];
    backdrops: RuntimeAppearanceBackdropInput[];
  };
}

/** 运行时注册的主题套件：colors 在 worker 侧按套件契约校验后才上报。 */
export interface RuntimeAppearanceThemeInput {
  id: string;
  label: string;
  appearance: "dark" | "light";
  colors: Record<string, unknown>;
  css?: string | null;
}

/** 运行时注册的会话皮肤：style 必须是 data-cfx-skin 标识符。 */
export interface RuntimeAppearanceSkinInput {
  id: string;
  label: string;
  style: string;
  bubbleRadius?: "sharp" | "default" | "round" | null;
  css?: string | null;
}

/** 运行时注册的背景资源：asset 必须是插件目录内的相对路径。 */
export interface RuntimeAppearanceBackdropInput {
  id: string;
  label: string;
  asset: string;
  kind: "image" | "video";
  mime: string;
  fit?: "cover" | "contain" | null;
  scrimOpacity?: number | null;
  mediaBlur?: number | null;
}

export interface PluginDeactivateParams {
  pluginId: string;
}

export interface ToolInvokeParams {
  pluginId: string;
  toolName: string;
  input: Record<string, unknown>;
  context: {
    workdir: string | null;
    callerKind: string;
  };
}

export interface ToolInvokeResult {
  output?: unknown;
  textSummary?: string;
  error?: string;
}

export interface CommandInvokeParams {
  pluginId: string;
  commandName: string;
  args: string;
  context: {
    workdir: string | null;
    threadId: string | null;
  };
}

export interface CommandInvokeResult {
  output?: unknown;
  message?: string;
  error?: string;
}

export interface ViewRenderParams {
  pluginId: string;
  viewId: string;
  context: {
    workdir: string | null;
  };
}

export interface ViewRenderResult {
  model: Record<string, unknown> | null;
  error?: string;
}

export interface HookEventParams {
  pluginId: string;
  event: string;
  payload: Record<string, unknown>;
}

export interface SdkSecretsGetParams {
  pluginId: string;
  key: string;
}

export interface SdkSecretsGetResult {
  value: string | null;
}

export interface SdkSettingsGetParams {
  pluginId: string;
  key: string;
}

export interface SdkSettingsGetResult {
  value: unknown;
}

export interface SdkWorkspaceGetGitRemoteRepoParams {
  pluginId: string;
  workdir: string | null;
}

export interface SdkWorkspaceGetGitRemoteRepoResult {
  repo: string | null;
}

export interface SdkHttpFetchParams {
  pluginId: string;
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

export interface SdkHttpFetchResult {
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  bodyText: string;
}

export interface SdkLogParams {
  pluginId: string;
  level: "debug" | "info" | "warn" | "error";
  message: string;
}

type PendingEntry = {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export interface RpcPeerHandlers {
  onRequest?: (
    method: string,
    params: Record<string, unknown> | undefined,
  ) => unknown | Promise<unknown>;
  onNotification?: (method: string, params: Record<string, unknown> | undefined) => void;
}

export class RpcPeer {
  private nextId = 1;
  private readonly pending = new Map<number, PendingEntry>();
  private readonly handlers: RpcPeerHandlers;
  private readonly send: (msg: RpcMessage) => void;

  constructor(send: (msg: RpcMessage) => void, handlers: RpcPeerHandlers = {}) {
    this.send = send;
    this.handlers = handlers;
  }

  request(method: string, params?: Record<string, unknown>, timeoutMs = 60_000): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC_TIMEOUT: ${method} 超过 ${timeoutMs} 毫秒未响应`));
      }, Math.max(1, timeoutMs));
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.send({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.send({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) });
  }

  // Feed one inbound channel message; unknown shapes are ignored.
  handleMessage(raw: unknown): void {
    if (typeof raw !== "object" || raw === null) return;
    const msg = raw as Record<string, unknown>;
    if (msg.jsonrpc !== "2.0") return;
    if (typeof msg.id === "number" && typeof msg.method === "string") {
      void this.dispatchRequest(
        msg.id,
        msg.method,
        typeof msg.params === "object" && msg.params !== null
          ? (msg.params as Record<string, unknown>)
          : undefined,
      );
      return;
    }
    if (typeof msg.id === "number" && msg.method === undefined) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      const failure = msg.error as { message?: unknown } | undefined;
      if (failure !== null && typeof failure === "object" && typeof failure.message === "string") {
        entry.reject(new Error(failure.message));
      } else {
        entry.resolve(msg.result ?? null);
      }
      return;
    }
    if (msg.id === undefined && typeof msg.method === "string") {
      try {
        this.handlers.onNotification?.(
          msg.method,
          typeof msg.params === "object" && msg.params !== null
            ? (msg.params as Record<string, unknown>)
            : undefined,
        );
      } catch { /* ignore */ }
    }
  }

  private async dispatchRequest(
    id: number,
    method: string,
    params: Record<string, unknown> | undefined,
  ): Promise<void> {
    if (!this.handlers.onRequest) {
      this.send({ jsonrpc: "2.0", id, error: { code: RPC_ERROR_CODES.methodNotFound, message: `未知方法：${method}` } });
      return;
    }
    try {
      const result = await this.handlers.onRequest(method, params);
      this.send({ jsonrpc: "2.0", id, result: result ?? null });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err ?? "");
      this.send({
        jsonrpc: "2.0",
        id,
        error: { code: RPC_ERROR_CODES.internal, message },
      });
    }
  }

  // Fail every pending request (channel closed / worker died).
  failAll(prefix: string): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`${prefix}: RPC_PEER_CLOSED`));
    }
    this.pending.clear();
  }
}
