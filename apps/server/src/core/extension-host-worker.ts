import { pathToFileURL } from "node:url";
import type {
  CommandInvokeParams,
  CommandInvokeResult,
  HookEventParams,
  PluginActivateParams,
  PluginActivateResult,
  RuntimeAppearanceBackdropInput,
  RuntimeAppearanceSkinInput,
  RuntimeAppearanceThemeInput,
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
import { validateThemeKit } from "@conflux/shared";

const REQUEST_TIMEOUT_MS = 15_000;
const HTTP_FETCH_TIMEOUT_MS = 60_000;

const HOOK_EVENT_ALLOWLIST = new Set([
  "thread.updated",
  "workflow.run.created",
  "workflow.run.updated",
  "workflow.step.updated",
  "tool.executed",
  "plugin.updated",
]);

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
  appearance: {
    themes: Map<string, RuntimeAppearanceThemeInput>;
    skins: Map<string, RuntimeAppearanceSkinInput>;
    backdrops: Map<string, RuntimeAppearanceBackdropInput>;
  };
  deactivate?: () => void | Promise<void>;
}

const APPEARANCE_ITEM_ID_RE = /^[a-z0-9][a-z0-9._-]*$/i;

// 运行时外观注册的 worker 侧校验：主题色板过套件契约、皮肤 style 过标识符规则，
// 背景 asset 过扩展名白名单 + mime 一致性；css 超过字节上限的注册被拒绝。
function sanitizeAppearanceTheme(
  pluginId: string,
  raw: unknown,
): RuntimeAppearanceThemeInput | null {
  if (!raw || typeof raw !== "object") {
    logToHost(pluginId, "warn", "appearance.registerTheme 参数必须是对象");
    return null;
  }
  const src = raw as Record<string, unknown>;
  const id = typeof src.id === "string" ? src.id.trim() : "";
  if (!APPEARANCE_ITEM_ID_RE.test(id)) {
    logToHost(pluginId, "warn", `appearance.registerTheme id 非法：${String(src.id ?? null)}`);
    return null;
  }
  if (typeof src.label !== "string" || !src.label.trim()) {
    logToHost(pluginId, "warn", `appearance.registerTheme ${id} 缺少 label`);
    return null;
  }
  if (src.appearance !== "dark" && src.appearance !== "light") {
    logToHost(pluginId, "warn", `appearance.registerTheme ${id} 的 appearance 必须是 dark 或 light`);
    return null;
  }
  const kit = validateThemeKit(src.colors);
  if (!kit.ok) {
    logToHost(pluginId, "warn", `appearance.registerTheme ${id} 的 colors 不符合主题套件契约`);
    return null;
  }
  let css: string | null = null;
  if (typeof src.css === "string" && src.css.length > 0) {
    css = src.css.length <= 128 * 1024 ? src.css : null;
  }
  if (typeof src.css === "string" && src.css.length > 0 && css === null) {
    logToHost(pluginId, "warn", `appearance.registerTheme ${id} 的 css 超过 128 KB 上限`);
  }
  return {
    id,
    label: src.label.trim(),
    appearance: src.appearance,
    colors: src.colors as Record<string, unknown>,
    css,
  };
}

function sanitizeAppearanceSkin(
  pluginId: string,
  raw: unknown,
): RuntimeAppearanceSkinInput | null {
  if (!raw || typeof raw !== "object") {
    logToHost(pluginId, "warn", "appearance.registerSkin 参数必须是对象");
    return null;
  }
  const src = raw as Record<string, unknown>;
  const id = typeof src.id === "string" ? src.id.trim() : "";
  if (!APPEARANCE_ITEM_ID_RE.test(id)) {
    logToHost(pluginId, "warn", `appearance.registerSkin id 非法：${String(src.id ?? null)}`);
    return null;
  }
  if (typeof src.label !== "string" || !src.label.trim()) {
    logToHost(pluginId, "warn", `appearance.registerSkin ${id} 缺少 label`);
    return null;
  }
  const style = typeof src.style === "string" ? src.style.trim() : "";
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(style)) {
    logToHost(pluginId, "warn", `appearance.registerSkin ${id} 的 style 必须是小写字母开头的短横线标识符`);
    return null;
  }
  if (
    src.bubbleRadius !== undefined &&
    src.bubbleRadius !== "sharp" &&
    src.bubbleRadius !== "default" &&
    src.bubbleRadius !== "round"
  ) {
    logToHost(pluginId, "warn", `appearance.registerSkin ${id} 的 bubbleRadius 必须是 sharp/default/round`);
    return null;
  }
  let css: string | null = null;
  if (typeof src.css === "string" && src.css.length > 0) {
    css = src.css.length <= 128 * 1024 ? src.css : null;
  }
  if (typeof src.css === "string" && src.css.length > 0 && css === null) {
    logToHost(pluginId, "warn", `appearance.registerSkin ${id} 的 css 超过 128 KB 上限`);
  }
  return {
    id,
    label: src.label.trim(),
    style,
    ...(src.bubbleRadius !== undefined ? { bubbleRadius: src.bubbleRadius } : {}),
    css,
  };
}

const BACKDROP_ASSET_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "avif", "svg", "mp4", "webm"]);

function sanitizeAppearanceBackdrop(
  pluginId: string,
  raw: unknown,
): RuntimeAppearanceBackdropInput | null {
  if (!raw || typeof raw !== "object") {
    logToHost(pluginId, "warn", "appearance.registerBackdrop 参数必须是对象");
    return null;
  }
  const src = raw as Record<string, unknown>;
  const id = typeof src.id === "string" ? src.id.trim() : "";
  if (!APPEARANCE_ITEM_ID_RE.test(id)) {
    logToHost(pluginId, "warn", `appearance.registerBackdrop id 非法：${String(src.id ?? null)}`);
    return null;
  }
  if (typeof src.label !== "string" || !src.label.trim()) {
    logToHost(pluginId, "warn", `appearance.registerBackdrop ${id} 缺少 label`);
    return null;
  }
  const asset = typeof src.asset === "string" ? src.asset.trim() : "";
  const relative =
    asset &&
    !asset.startsWith("/") &&
    !asset.startsWith("\\") &&
    !/^[a-zA-Z]:[\\/]/.test(asset) &&
    asset.split(/[\\/]+/).every((seg) => seg !== "" && seg !== "." && seg !== "..");
  if (!relative) {
    logToHost(pluginId, "warn", `appearance.registerBackdrop ${id} 的 asset 必须是插件目录内的安全相对路径`);
    return null;
  }
  const ext = asset.slice(asset.lastIndexOf(".") + 1).toLowerCase();
  if (!BACKDROP_ASSET_EXTS.has(ext)) {
    logToHost(pluginId, "warn", `appearance.registerBackdrop ${id} 的 asset 扩展名不在白名单内`);
    return null;
  }
  if (src.kind !== "image" && src.kind !== "video") {
    logToHost(pluginId, "warn", `appearance.registerBackdrop ${id} 的 kind 必须是 image 或 video`);
    return null;
  }
  if (typeof src.mime !== "string" || !src.mime.trim()) {
    logToHost(pluginId, "warn", `appearance.registerBackdrop ${id} 缺少 mime`);
    return null;
  }
  if (src.fit !== undefined && src.fit !== "cover" && src.fit !== "contain") {
    logToHost(pluginId, "warn", `appearance.registerBackdrop ${id} 的 fit 必须是 cover 或 contain`);
    return null;
  }
  if (
    (src.scrimOpacity !== undefined && src.scrimOpacity !== null &&
      (typeof src.scrimOpacity !== "number" || !Number.isFinite(src.scrimOpacity))) ||
    (typeof src.scrimOpacity === "number" && (src.scrimOpacity < 0 || src.scrimOpacity > 90))
  ) {
    logToHost(pluginId, "warn", `appearance.registerBackdrop ${id} 的 scrimOpacity 必须是 0-90`);
    return null;
  }
  if (
    (src.mediaBlur !== undefined && src.mediaBlur !== null &&
      (typeof src.mediaBlur !== "number" || !Number.isFinite(src.mediaBlur))) ||
    (typeof src.mediaBlur === "number" && (src.mediaBlur < 0 || src.mediaBlur > 16))
  ) {
    logToHost(pluginId, "warn", `appearance.registerBackdrop ${id} 的 mediaBlur 必须是 0-16`);
    return null;
  }
  return {
    id,
    label: src.label.trim(),
    asset,
    kind: src.kind,
    mime: src.mime.trim(),
    ...(src.fit !== undefined && src.fit !== null ? { fit: src.fit } : {}),
    ...(typeof src.scrimOpacity === "number" ? { scrimOpacity: src.scrimOpacity } : {}),
    ...(typeof src.mediaBlur === "number" ? { mediaBlur: src.mediaBlur } : {}),
  };
}

const activePlugins = new Map<string, ActivePluginRecord>();

const nativeImport = new Function("specifier", "return import(specifier);") as (
  specifier: string,
) => Promise<unknown>;

const peer = new RpcPeer(
  (msg) => {
    if (!process.send) {
      process.exit(0);
    }
    process.send(msg);
  },
  { onRequest: handleHostRequest, onNotification: handleHostNotification },
);

function logToHost(pluginId: string, level: SdkLogParams["level"], message: string): void {
  try {
    peer.notify("sdk.log", { pluginId, level, message });
  } catch { /* ignore */ }
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

// Build the host-mediated PluginContext handed to plugin code (invocation-scoped workdir).
function buildPluginContext(pluginId: string, invocationWorkdir: string | null = null): Record<string, unknown> {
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
            workdir: workdir ?? invocationWorkdir ?? null,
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
    // 外观扩展点：activate() 里注册主题套件 / 会话皮肤 / 背景资源，
    // 注册值先过 worker 侧校验（套件契约 / 标识符 / 扩展名白名单），宿主侧再核权限。
    appearance: {
      registerTheme: (theme: unknown): void => {
        const clean = sanitizeAppearanceTheme(pluginId, theme);
        if (!clean) return;
        const record = activePlugins.get(pluginId);
        if (!record) {
          logToHost(pluginId, "warn", `appearance.registerTheme 在插件激活之外被调用：${clean.id}`);
          return;
        }
        record.appearance.themes.set(clean.id, clean);
      },
      registerSkin: (skin: unknown): void => {
        const clean = sanitizeAppearanceSkin(pluginId, skin);
        if (!clean) return;
        const record = activePlugins.get(pluginId);
        if (!record) {
          logToHost(pluginId, "warn", `appearance.registerSkin 在插件激活之外被调用：${clean.id}`);
          return;
        }
        record.appearance.skins.set(clean.id, clean);
      },
      registerBackdrop: (backdrop: unknown): void => {
        const clean = sanitizeAppearanceBackdrop(pluginId, backdrop);
        if (!clean) return;
        const record = activePlugins.get(pluginId);
        if (!record) {
          logToHost(pluginId, "warn", `appearance.registerBackdrop 在插件激活之外被调用：${clean.id}`);
          return;
        }
        record.appearance.backdrops.set(clean.id, clean);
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
    activePlugins.set(p.pluginId, {
      pluginId: p.pluginId,
      tools,
      commands: new Map(),
      views: new Map(),
      hooks: new Map(),
      appearance: { themes: new Map(), skins: new Map(), backdrops: new Map() },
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
    // activate() 里经 ctx.appearance.register* 注册的外观贡献随激活结果上报宿主。
    const record = activePlugins.get(p.pluginId);
    const appearance = record
      ? {
          themes: [...record.appearance.themes.values()],
          skins: [...record.appearance.skins.values()],
          backdrops: [...record.appearance.backdrops.values()],
        }
      : undefined;
    const result: PluginActivateResult = {
      registeredTools: [...tools.keys()],
      ...(appearance ? { appearance } : {}),
    };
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
    const ctx = buildPluginContext(p.pluginId, p.context?.workdir ?? null);
    const raw = await tool.handler(asRecord(p.input), ctx);
    return normalizeToolResult(raw);
  }

  if (method === "command.invoke") {
    const p = params as unknown as CommandInvokeParams;
    const record = p?.pluginId ? activePlugins.get(p.pluginId) : undefined;
    if (!record) throw new Error(`PLUGIN_NOT_ACTIVE: 插件未激活：${p?.pluginId}`);
    const command = p.commandName ? record.commands.get(p.commandName) : undefined;
    if (!command) throw new Error(`COMMAND_NOT_FOUND: 插件 ${p.pluginId} 未注册命令：${p?.commandName}`);
    const ctx = buildPluginContext(p.pluginId, p.context?.workdir ?? null);
    const raw = await command.handler(String(p.args ?? ""), ctx);
    return normalizeCommandResult(raw);
  }

  if (method === "view.render") {
    const p = params as unknown as ViewRenderParams;
    const record = p?.pluginId ? activePlugins.get(p.pluginId) : undefined;
    if (!record) throw new Error(`PLUGIN_NOT_ACTIVE: 插件未激活：${p?.pluginId}`);
    const view = p.viewId ? record.views.get(p.viewId) : undefined;
    if (!view) throw new Error(`VIEW_NOT_FOUND: 插件 ${p.pluginId} 未注册视图：${p?.viewId}`);
    const ctx = buildPluginContext(p.pluginId, p.context?.workdir ?? null);
    const model = await view.render({ workdir: p.context?.workdir ?? null }, ctx);
    return { model: asRecord(model) } satisfies ViewRenderResult;
  }

  throw new Error(`未知方法：${method}`);
}

// Non-blocking host notifications. `hook.event` fans out to the plugin's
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
  process.exit(0);
});

process.on("uncaughtException", (err) => {
  logToHost("worker", "error", `uncaught exception: ${err instanceof Error ? err.message : String(err)}`);
});

process.on("unhandledRejection", (reason) => {
  logToHost(
    "worker",
    "error",
    `unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`,
  );
});

logToHost("worker", "debug", `extension host worker ready (pid ${process.pid})`);
