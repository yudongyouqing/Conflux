/**
 * Bidirectional JSON-RPC 2.0 contract between the Extension Host parent and
 * its forked worker. Pure logic — no Node APIs — so both sides import it
 * freely without dragging heavy core modules into the worker.
 */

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

/** Host → Worker methods. */
export type HostRequestMethod =
  | "host.ping"
  | "plugin.activate"
  | "plugin.deactivate"
  | "tool.invoke"
  | "command.invoke"
  | "view.render";

/** Host → Worker notifications (fire-and-forget). */
export type HostNotificationMethod = "hook.event";

/** Worker → Host methods. */
export type SdkRequestMethod =
  | "sdk.secrets.get"
  | "sdk.settings.get"
  | "sdk.workspace.getGitRemoteRepo"
  | "sdk.http.fetch";

/** Worker → Host notifications (fire-and-forget). */
export type SdkNotificationMethod = "sdk.log";

// -- params & results ---------------------------------------------------------

export interface HostPingResult {
  ok: true;
  pid: number;
}

export interface PluginActivateParams {
  pluginId: string;
  /** Absolute, host-validated ESM entry file path. */
  entryPath: string;
  /** Query-string cache buster so hot reloads bypass the ESM module cache. */
  cacheBuster: string;
  manifest: Record<string, unknown>;
}

export interface PluginActivateResult {
  registeredTools: string[];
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
  /** Raw argument text typed after the command name. */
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

/** Non-blocking event delivery to plugins with matching hook subscriptions. */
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

// -- minimal peer -------------------------------------------------------------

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

/**
 * Minimal JSON-RPC 2.0 peer over any message channel (Node IPC objects).
 * Requests carry an optional timeout; peer teardown fails all pending calls.
 */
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

  /** Feed one inbound channel message; unknown shapes are ignored. */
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
      } catch {
        // Notifications must never break the channel.
      }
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

  /** Fail every pending request (channel closed / worker died). */
  failAll(prefix: string): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`${prefix}: RPC_PEER_CLOSED`));
    }
    this.pending.clear();
  }
}
