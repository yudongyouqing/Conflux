import { pathToFileURL } from "node:url";
import type {
  CommandInvokeParams,
  CommandInvokeResult,
  HookEventParams,
  PluginActivateParams,
  PluginActivateResult,
  SdkHttpFetchParams,
  SdkHttpFetchResult,
  SdkLogParams,
  SdkSecretsGetParams,
  SdkSecretsGetResult,
  SdkSettingsGetParams,
  SdkSettingsGetResult,
  SdkWorkspaceGetGitRemoteRepoParams,
  SdkWorkspaceGetGitRemoteRepoResult,
  ToolInvokeParams,
  ToolInvokeResult,
  ViewRenderParams,
  ViewRenderResult,
} from "./extension-host-protocol.js";
import { RpcPeer } from "./extension-host-protocol.js";

/**
 * Extension Host worker entrypoint.
 *
 * Forked with `stdio: ["ignore", "pipe", "pipe", "ipc"]`; every log line goes
 * back over IPC (`sdk.log`) because this process may inherit pipes that must
 * never leak into the MCP stdout channel. Plugin ESM modules are imported with
 * a query-string cache buster so hot reloads re-evaluate the entry file.
 */

const REQUEST_TIMEOUT_MS = 15_000;
const HTTP_FETCH_TIMEOUT_MS = 60_000;

/** Read-only hook events the worker accepts (mirrors the manifest allowlist). */
const HOOK_EVENT_ALLOWLIST = new Set([
  "thread.updated",
  "workflow.run.created",
  "workflow.run.updated",
  "workflow.step.updated",
  "tool.executed",
  "plugin.updated",
]);

/** Shape of a plugin module's default export (mirrors @conflux/plugin-sdk). */
interface WorkerPluginTool {
  name: string;
  handler: (input: Record<string, unknown>, ctx: unknown) => unknown | Promise<unknown>;
}

interface WorkerCommand {
  name: string;
  handler: (args: string, ctx: unknown) => unknown | Promise<unknown>;
}

interface WorkerView {
  id: string;
  render: (ctx: { workdir: string | null }, pluginCtx: unknown) => unknown | Promise<unknown>;
}

interface WorkerHookHandler {
  (hook: { event: string; payload: Record<string, unknown> }): void;
}

interface WorkerPluginDefinition {
  id?: unknown;
  activate?: (ctx: unknown) => void | Promise<void>;
  deactivate?: () => void | Promise<void>;
  tools?: unknown;
}

interface ActivePluginRecord {
  pluginId: string;
  tools: Map<string, WorkerPluginTool>;
  commands: Map<string, WorkerCommand>;
  views: Map<string, WorkerView>;
  hooks: Map<string, Set<WorkerHookHandler>>;
  deactivate?: () => void | Promise<void>;
}

const activePlugins = new Map<string, ActivePluginRecord>();
/** Workdir of the invocation currently being served (null outside one). */
let currentWorkdir: string | null = null;

/**
 * Native dynamic import through the global scope so TypeScript/esbuild cannot
 * rewrite it into a `require()` call — required to load ESM plugin entries
 * from this CommonJS-compiled worker.
 */
const nativeImport = new Function("specifier", "return import(specifier);") as (
  specifier: string,
) => Promise<unknown>;

const peer = new RpcPeer(
  (msg) => {
    if (!process.send) {
      // Channel closed: nothing more can be reported anywhere.
      process.exit(0);
    }
    process.send(msg);
  },
  { onRequest: handleHostRequest, onNotification: handleHostNotification },
);

function logToHost(pluginId: string, level: SdkLogParams["level"], message: string): void {
  try {
    peer.notify("sdk.log", { pluginId, level, message });
  } catch {
    // Host gone: nothing to do.
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Build the host-mediated PluginContext handed to plugin code. */
function buildPluginContext(pluginId: string): Record<string, unknown> {
  const callHost = peer.request.bind(peer);
  return {
    pluginId,
    log: {
      debug: (message: string) => logToHost(pluginId, "debug", message),
      info: (message: string) => logToHost(pluginId, "info", message),
      warn: (message: string) => logToHost(pluginId, "warn", message),
      error: (message: string) => logToHost(pluginId, "error", message),
    },
    secrets: {
      get: async (key: string): Promise<string | null> => {
        const res = (await callHost(
          "sdk.secrets.get",
          { pluginId, key } satisfies SdkSecretsGetParams,
          REQUEST_TIMEOUT_MS,
        )) as SdkSecretsGetResult;
        return res.value ?? null;
      },
    },
    settings: {
      get: async <T,>(key: string): Promise<T | undefined> => {
        const res = (await callHost(
          "sdk.settings.get",
          { pluginId, key } satisfies SdkSettingsGetParams,
          REQUEST_TIMEOUT_MS,
        )) as SdkSettingsGetResult;
        return (res.value as T | undefined) ?? undefined;
      },
    },
    workspace: {
      getGitRemoteRepo: async (workdir?: string): Promise<string | null> => {
        const res = (await callHost(
          "sdk.workspace.getGitRemoteRepo",
          {
            pluginId,
            workdir: workdir ?? currentWorkdir ?? null,
          } satisfies SdkWorkspaceGetGitRemoteRepoParams,
          REQUEST_TIMEOUT_MS,
        )) as SdkWorkspaceGetGitRemoteRepoResult;
        return res.repo ?? null;
      },
    },
    http: {
      fetch: async (
        url: string,
        init?: { method?: string; headers?: Record<string, string>; body?: string },
      ): Promise<SdkHttpFetchResult> => {
        const params: SdkHttpFetchParams = {
          pluginId,
          url,
          ...(init?.method !== undefined ? { method: init.method } : {}),
          ...(init?.headers !== undefined ? { headers: init.headers } : {}),
          ...(init?.body !== undefined ? { body: init.body } : {}),
        };
        return (await callHost("sdk.http.fetch", { ...params }, HTTP_FETCH_TIMEOUT_MS)) as SdkHttpFetchResult;
      },
    },
    commands: {
      register: (name: string, handler: (args: string, ctx: unknown) => unknown | Promise<unknown>): void => {
        const clean = typeof name === "string" ? name.trim() : "";
        if (!clean || typeof handler !== "function") {
          logToHost(pluginId, "warn", `commands.register 参数非法：${String(name)}`);
          return;
        }
        const record = activePlugins.get(pluginId);
        if (!record) {
          logToHost(pluginId, "warn", `commands.register 在插件激活之外被调用：${clean}`);
          return;
        }
        record.commands.set(clean, { name: clean, handler });
      },
    },
    views: {
      register: (
        viewId: string,
        render: (ctx: { workdir: string | null }, pluginCtx: unknown) => unknown | Promise<unknown>,
      ): void => {
        const clean = typeof viewId === "string" ? viewId.trim() : "";
        if (!clean || typeof render !== "function") {
          logToHost(pluginId, "warn", `views.register 参数非法：${String(viewId)}`);
          return;
        }
        const record = activePlugins.get(pluginId);
        if (!record) {
          logToHost(pluginId, "warn", `views.register 在插件激活之外被调用：${clean}`);
          return;
        }
        record.views.set(clean, { id: clean, render });
      },
    },
    hooks: {
      on: (eventType: string, handler: WorkerHookHandler): void => {
        if (!HOOK_EVENT_ALLOWLIST.has(eventType) || typeof handler !== "function") {
          logToHost(pluginId, "warn", `hooks.on 拒绝非法订阅：${String(eventType)}`);
          return;
        }
        const record = activePlugins.get(pluginId);
        if (!record) {
          logToHost(pluginId, "warn", `hooks.on 在插件激活之外被调用：${eventType}`);
          return;
        }
        const set = record.hooks.get(eventType) ?? new Set<WorkerHookHandler>();
        set.add(handler);
        record.hooks.set(eventType, set);
      },
    },
  };
}

function collectPluginTools(def: WorkerPluginDefinition): Map<string, WorkerPluginTool> {
  const tools = new Map<string, WorkerPluginTool>();
  if (!Array.isArray(def.tools)) return tools;
  for (const raw of def.tools) {
    const tool = asRecord(raw);
    const name = typeof tool.name === "string" ? tool.name.trim() : "";
    if (!name || typeof tool.handler !== "function") continue;
    const handler = tool.handler as WorkerPluginTool["handler"];
    tools.set(name, { name, handler });
  }
  return tools;
}

async function handleHostRequest(
  method: string,
  rawParams: Record<string, unknown> | undefined,
): Promise<unknown> {
  const params = rawParams ?? {};
  if (method === "host.ping") {
    return { ok: true, pid: process.pid };
  }

  if (method === "plugin.activate") {
    const p = params as unknown as PluginActivateParams;
    if (!p?.pluginId || !p?.entryPath) throw new Error("plugin.activate 缺少 pluginId 或 entryPath");
    // Replace any previous activation of the same plugin id first.
    const previous = activePlugins.get(p.pluginId);
    if (previous) {
      await runDeactivate(previous);
      activePlugins.delete(p.pluginId);
    }
    const url = `${pathToFileURL(p.entryPath).href}?v=${encodeURIComponent(p.cacheBuster ?? String(Date.now()))}`;
    const mod = (await nativeImport(url)) as { default?: unknown };
    const def = mod?.default;
    if (typeof def !== "object" || def === null) {
      throw new Error(`插件入口缺少 default 导出（PluginDefinition）：${p.entryPath}`);
    }
    const definition = def as WorkerPluginDefinition;
    if (definition.id !== undefined && definition.id !== p.pluginId) {
      throw new Error(
        `插件定义 id（${String(definition.id)}）与清单 id（${p.pluginId}）不一致`,
      );
    }
    const tools = collectPluginTools(definition);
    // Register the record BEFORE activate so ctx.commands/views/hooks
    // registration inside activate lands on the live record.
    activePlugins.set(p.pluginId, {
      pluginId: p.pluginId,
      tools,
      commands: new Map(),
      views: new Map(),
      hooks: new Map(),
      ...(typeof definition.deactivate === "function" ? { deactivate: definition.deactivate } : {}),
    });
    if (typeof definition.activate === "function") {
      try {
        await definition.activate(buildPluginContext(p.pluginId));
      } catch (err) {
        activePlugins.delete(p.pluginId);
        throw err;
      }
    }
    const result: PluginActivateResult = { registeredTools: [...tools.keys()] };
    return result;
  }

  if (method === "plugin.deactivate") {
    const p = params as unknown as { pluginId: string };
    const record = p?.pluginId ? activePlugins.get(p.pluginId) : undefined;
    if (record) {
      await runDeactivate(record);
      activePlugins.delete(p.pluginId);
    }
    return { ok: true };
  }

  if (method === "tool.invoke") {
    const p = params as unknown as ToolInvokeParams;
    const record = p?.pluginId ? activePlugins.get(p.pluginId) : undefined;
    if (!record) throw new Error(`PLUGIN_NOT_ACTIVE: 插件未激活：${p?.pluginId}`);
    const tool = p.toolName ? record.tools.get(p.toolName) : undefined;
    if (!tool) throw new Error(`TOOL_NOT_FOUND: 插件 ${p.pluginId} 未提供工具：${p?.toolName}`);
    const ctx = buildPluginContext(p.pluginId);
    const previousWorkdir = currentWorkdir;
    currentWorkdir = p.context?.workdir ?? null;
    try {
      const raw = await tool.handler(asRecord(p.input), ctx);
      return normalizeToolResult(raw);
    } finally {
      currentWorkdir = previousWorkdir;
    }
  }

  if (method === "command.invoke") {
    const p = params as unknown as CommandInvokeParams;
    const record = p?.pluginId ? activePlugins.get(p.pluginId) : undefined;
    if (!record) throw new Error(`PLUGIN_NOT_ACTIVE: 插件未激活：${p?.pluginId}`);
    const command = p.commandName ? record.commands.get(p.commandName) : undefined;
    if (!command) throw new Error(`COMMAND_NOT_FOUND: 插件 ${p.pluginId} 未注册命令：${p?.commandName}`);
    const ctx = buildPluginContext(p.pluginId);
    const previousWorkdir = currentWorkdir;
    currentWorkdir = p.context?.workdir ?? null;
    try {
      const raw = await command.handler(String(p.args ?? ""), ctx);
      return normalizeCommandResult(raw);
    } finally {
      currentWorkdir = previousWorkdir;
    }
  }

  if (method === "view.render") {
    const p = params as unknown as ViewRenderParams;
    const record = p?.pluginId ? activePlugins.get(p.pluginId) : undefined;
    if (!record) throw new Error(`PLUGIN_NOT_ACTIVE: 插件未激活：${p?.pluginId}`);
    const view = p.viewId ? record.views.get(p.viewId) : undefined;
    if (!view) throw new Error(`VIEW_NOT_FOUND: 插件 ${p.pluginId} 未注册视图：${p?.viewId}`);
    const ctx = buildPluginContext(p.pluginId);
    const previousWorkdir = currentWorkdir;
    currentWorkdir = p.context?.workdir ?? null;
    try {
      const model = await view.render({ workdir: p.context?.workdir ?? null }, ctx);
      return { model: asRecord(model) } satisfies ViewRenderResult;
    } finally {
      currentWorkdir = previousWorkdir;
    }
  }

  throw new Error(`未知方法：${method}`);
}

/**
 * Non-blocking host notifications. `hook.event` fans out to the plugin's
 * registered handlers; every handler error is isolated and logged back to the
 * host so one bad subscriber can never break the channel.
 */
function handleHostNotification(method: string, params: Record<string, unknown> | undefined): void {
  if (method !== "hook.event") return;
  const p = (params ?? {}) as unknown as HookEventParams;
  const record = p?.pluginId ? activePlugins.get(p.pluginId) : undefined;
  if (!record) return;
  const handlers = record.hooks.get(String(p.event ?? ""));
  if (!handlers) return;
  const hook = { event: String(p.event ?? ""), payload: asRecord(p.payload) };
  for (const handler of handlers) {
    try {
      handler(hook);
    } catch (err) {
      logToHost(
        record.pluginId,
        "warn",
        `hook ${hook.event} 处理失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

function normalizeCommandResult(raw: unknown): CommandInvokeResult {
  if (raw === null || raw === undefined) return { output: null };
  if (typeof raw === "object" && !Array.isArray(raw) && ("message" in raw || "output" in raw || "error" in raw)) {
    const src = raw as { message?: unknown; output?: unknown; error?: unknown };
    const result: CommandInvokeResult = {};
    if ("output" in src) result.output = src.output ?? null;
    if (typeof src.message === "string") result.message = src.message;
    if (typeof src.error === "string") result.error = src.error;
    return result;
  }
  return { output: raw };
}

function normalizeToolResult(raw: unknown): ToolInvokeResult {
  if (raw === null || raw === undefined) return { output: null };
  if (
    typeof raw === "object" &&
    !Array.isArray(raw) &&
    ("output" in raw || "textSummary" in raw || "error" in raw)
  ) {
    const src = raw as { output?: unknown; textSummary?: unknown; error?: unknown };
    const result: ToolInvokeResult = {};
    if ("output" in src) result.output = src.output ?? null;
    if (typeof src.textSummary === "string") result.textSummary = src.textSummary;
    if (typeof src.error === "string") result.error = src.error;
    return result;
  }
  return { output: raw };
}

async function runDeactivate(record: ActivePluginRecord): Promise<void> {
  try {
    await record.deactivate?.();
  } catch (err) {
    logToHost(record.pluginId, "warn", `deactivate 钩子执行失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

process.on("message", (msg: unknown) => {
  peer.handleMessage(msg);
});

process.on("disconnect", () => {
  // Host closed the channel (dispose): exit immediately, no cleanup needed.
  process.exit(0);
});

process.on("uncaughtException", (err) => {
  logToHost("worker", "error", `uncaught exception: ${err instanceof Error ? err.message : String(err)}`);
});

logToHost("worker", "debug", `extension host worker ready (pid ${process.pid})`);
