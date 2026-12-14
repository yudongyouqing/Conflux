import { execFile, fork, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type {
  LiveEventEnvelope,
  PluginDeclarativeViewModel,
  PluginHookEvent,
  PluginManifest,
  PluginSettingDefinition,
  PluginToolContribution,
} from "@conflux/shared";
import { PLUGIN_HOOK_EVENT_ALLOWLIST } from "@conflux/shared";
import type { DB } from "./db.js";
import { nowIso } from "./db.js";
import { publishLiveEvent, subscribeLiveEvents } from "./event-bus.js";
import { logger } from "../log.js";
import {
  findDiscoveredPlugin,
  isPathInside,
  listDiscoveredPlugins,
  pluginActivationEligible,
  type DiscoveredPlugin,
  type PluginManagerOptions,
} from "./plugins.js";
import type { PluginSecretsStore } from "./plugin-secrets.js";
import type { ToolRegistry } from "./tools.js";
import {
  RpcPeer,
  type CommandInvokeParams,
  type CommandInvokeResult,
  type PluginActivateParams,
  type PluginActivateResult,
  type RpcMessage,
  type SdkHttpFetchParams,
  type SdkHttpFetchResult,
  type SdkLogParams,
  type SdkSecretsGetParams,
  type SdkSettingsGetParams,
  type SdkWorkspaceGetGitRemoteRepoParams,
  type ToolInvokeParams,
  type ToolInvokeResult,
  type ViewRenderParams,
  type ViewRenderResult,
} from "./extension-host-protocol.js";

/**
 * Isolated Node.js Extension Host.
 *
 * Owns one lazily-forked worker child (`child_process.fork`, `shell: false`,
 * `stdio: ["ignore", "pipe", "pipe", "ipc"]`) and speaks bidirectional
 * JSON-RPC 2.0 with it. Activated executable plugins contribute tools that
 * are bridged straight into the owning ToolRegistry (unregistering triggers
 * MCP `sendToolListChanged` through the registry change listeners). Worker
 * stdout/stderr are piped into the pino stderr logger — never stdout, which
 * belongs to the MCP JSON-RPC channel.
 */

const execFileAsync = promisify(execFile);

const ACTIVATE_TIMEOUT_MS = 60_000;
const TOOL_INVOKE_TIMEOUT_MS = 10 * 60_000;
const COMMAND_INVOKE_TIMEOUT_MS = 5 * 60_000;
const VIEW_RENDER_TIMEOUT_MS = 60_000;
const HTTP_FETCH_TIMEOUT_MS = 30_000;
const HTTP_MAX_BODY_BYTES = 2 * 1024 * 1024;
const DISPOSE_GRACE_MS = 1_500;
const MAX_BACKOFF_MS = 30_000;
const ALLOWED_HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]);

export interface ExtensionHostOptions {
  db: DB;
  toolRegistry: ToolRegistry;
  secrets: PluginSecretsStore;
  /** Override user home directory for plugin discovery (used by tests). */
  homeDir?: string;
  /** Base respawn cooldown after a crash (doubles per consecutive failure). */
  crashBackoffMs?: number;
}

function makeErr(
  message: string,
  opts: { statusCode?: number; errorCode?: string } = {},
): Error & { statusCode?: number; errorCode?: string } {
  return Object.assign(
    new Error(message),
    opts.statusCode !== undefined ? { statusCode: opts.statusCode } : {},
    opts.errorCode !== undefined ? { errorCode: opts.errorCode } : {},
  );
}

/**
 * Parse a git remote URL into `owner/repo`. Handles https, ssh, and scp-like
 * forms; returns null when fewer than two path segments remain.
 */
export function parseGitRemoteRepo(rawUrl: string): string | null {
  let url = rawUrl.trim();
  if (!url) return null;
  url = url.replace(/^git\+/i, "");
  let path: string | null = null;
  const scheme = url.match(/^[a-z][a-z0-9+.-]*:\/\/(?:[^@/?#]+@)?([^/?#]+)\/+(.+)$/i);
  if (scheme) {
    path = `${scheme[1]}/${scheme[2]}`;
  } else {
    const scp = url.match(/^[^@/]+@([^:/]+):(.+)$/);
    if (scp) {
      path = `${scp[1]}/${scp[2]}`;
    } else if (!url.includes("://") && !url.includes("@") && url.includes("/")) {
      path = url;
    }
  }
  if (!path) return null;
  path = path.replace(/\.git$/i, "").replace(/\/+$/, "");
  const segments = path.split("/").filter(Boolean);
  if (segments.length < 2) return null;
  return `${segments[segments.length - 2]}/${segments[segments.length - 1]}`;
}

/** Normalize `network:<prefix>` permission strings for prefix matching. */
function normalizeNetworkPrefix(prefix: string): string {
  return prefix.replace(/\/+$/, "");
}

function urlMatchesPrefix(href: string, prefix: string): boolean {
  const base = normalizeNetworkPrefix(prefix);
  return href === base || href.startsWith(`${base}/`);
}

interface ActivePluginState {
  tools: string[];
  manifest: PluginManifest;
  /** Allowlisted events the manifest declared via contributes.hooks.events. */
  hookEvents: Set<string>;
}

/** Filter a manifest's hook events down to the delivery allowlist. */
function declaredHookEvents(manifest: PluginManifest): Set<string> {
  const events = manifest.contributes?.hooks?.events ?? [];
  return new Set(events.filter((ev): ev is PluginHookEvent => (PLUGIN_HOOK_EVENT_ALLOWLIST as readonly string[]).includes(ev)));
}

export class ExtensionHost {
  readonly db: DB;
  private readonly registry: ToolRegistry;
  private readonly secrets: PluginSecretsStore;
  private readonly pluginOpts: PluginManagerOptions;
  private readonly baseBackoffMs: number;

  private child: ChildProcess | null = null;
  private peer: RpcPeer | null = null;
  private spawnPromise: Promise<void> | null = null;
  private readonly activePlugins = new Map<string, ActivePluginState>();
  private disposed = false;
  private expectingExit = false;
  private lastCrashAt = 0;
  private consecutiveFailures = 0;
  private readonly unsubscribeEvents: () => void;

  constructor(opts: ExtensionHostOptions) {
    this.db = opts.db;
    this.registry = opts.toolRegistry;
    this.secrets = opts.secrets;
    this.pluginOpts = opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {};
    this.baseBackoffMs = Math.max(0, opts.crashBackoffMs ?? 1_000);
    // Read-only event hooks: dispatch matching allowlisted events as
    // non-blocking JSON-RPC notifications to active plugins that declared
    // them. Every failure is isolated so publishLiveEvent never breaks.
    this.unsubscribeEvents = subscribeLiveEvents((ev) => this.dispatchEventToPlugins(ev));
  }

  private dispatchEventToPlugins(ev: LiveEventEnvelope): void {
    if (this.disposed || this.activePlugins.size === 0 || !this.peer) return;
    for (const [pluginId, state] of this.activePlugins) {
      if (!state.hookEvents.has(ev.type)) continue;
      try {
        this.peer.notify("hook.event", {
          pluginId,
          event: ev.type,
          payload: ev.payload,
        });
      } catch (err) {
        logger.debug(
          { err, plugin: pluginId, event: ev.type },
          "plugin hook delivery failed (isolated)",
        );
      }
    }
  }

  // -- worker lifecycle --------------------------------------------------------

  private workerEntryPath(): string {
    const ext = __filename.endsWith(".ts") ? ".ts" : ".js";
    return join(__dirname, `extension-host-worker${ext}`);
  }

  private currentBackoffMs(): number {
    if (this.consecutiveFailures <= 0) return 0;
    return Math.min(this.baseBackoffMs * 2 ** (this.consecutiveFailures - 1), MAX_BACKOFF_MS);
  }

  private logWorkerLine(level: "debug" | "warn", line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (level === "warn") {
      logger.warn({ module: "extension-host-worker" }, trimmed);
    } else {
      logger.debug({ module: "extension-host-worker" }, trimmed);
    }
  }

  private pipeWorkerStream(stream: NodeJS.ReadableStream | null | undefined, level: "debug" | "warn"): void {
    if (!stream) return;
    let buffer = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      buffer += chunk;
      let idx = buffer.indexOf("\n");
      while (idx >= 0) {
        this.logWorkerLine(level, buffer.slice(0, idx).replace(/\r$/, ""));
        buffer = buffer.slice(idx + 1);
        idx = buffer.indexOf("\n");
      }
      if (buffer.length > 8192) {
        this.logWorkerLine(level, buffer);
        buffer = "";
      }
    });
    stream.on("end", () => {
      if (buffer.trim()) this.logWorkerLine(level, buffer);
    });
  }

  private handleWorkerRequest = async (
    method: string,
    params: Record<string, unknown> | undefined,
  ): Promise<unknown> => {
    switch (method) {
      case "sdk.secrets.get":
        return this.handleSdkSecretsGet((params ?? {}) as unknown as SdkSecretsGetParams);
      case "sdk.settings.get":
        return this.handleSdkSettingsGet((params ?? {}) as unknown as SdkSettingsGetParams);
      case "sdk.workspace.getGitRemoteRepo":
        return this.handleSdkGetGitRemoteRepo(
          (params ?? {}) as unknown as SdkWorkspaceGetGitRemoteRepoParams,
        );
      case "sdk.http.fetch":
        return this.handleSdkHttpFetch((params ?? {}) as unknown as SdkHttpFetchParams);
      default:
        throw makeErr(`未知 sdk 方法：${method}`);
    }
  };

  private handleWorkerNotification = (method: string, params: Record<string, unknown> | undefined): void => {
    if (method !== "sdk.log") return;
    const p = (params ?? {}) as unknown as SdkLogParams;
    const message = String(p?.message ?? "");
    const bound = { module: "extension-host-plugin", plugin: p?.pluginId ?? "unknown" };
    switch (p?.level) {
      case "error":
        logger.error(bound, message);
        break;
      case "warn":
        logger.warn(bound, message);
        break;
      case "info":
        logger.info(bound, message);
        break;
      default:
        logger.debug(bound, message);
    }
  };

  /** Fork the worker (lazily, once) and handshake with `host.ping`. */
  private async ensureWorker(): Promise<void> {
    if (this.disposed) throw makeErr("EXTENSION_HOST_DISPOSED: 扩展宿主已关闭");
    if (this.child && this.child.connected && this.peer) return;
    if (this.spawnPromise) {
      await this.spawnPromise;
      return;
    }
    const sinceCrash = Date.now() - this.lastCrashAt;
    const backoff = this.currentBackoffMs();
    if (this.lastCrashAt > 0 && sinceCrash < backoff) {
      throw makeErr(
        `EXTENSION_HOST_BACKOFF: 工作进程刚崩溃，${Math.ceil((backoff - sinceCrash) / 100) / 10} 秒后可重试`,
      );
    }

    this.spawnPromise = (async () => {
      const entry = this.workerEntryPath();
      if (!existsSync(entry)) {
        throw makeErr(`EXTENSION_HOST_ENTRY_MISSING: 找不到 worker 入口：${entry}`);
      }
      this.expectingExit = false;
      // fork() never spawns through a shell; stdio keeps MCP stdout clean.
      const worker = fork(entry, [], {
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      });
      this.child = worker;
      const peer = new RpcPeer(
        (msg: RpcMessage) => {
          if (!worker.connected) throw makeErr("RPC_PEER_CLOSED: worker 通道已关闭");
          worker.send(msg);
        },
        { onRequest: this.handleWorkerRequest, onNotification: this.handleWorkerNotification },
      );
      this.peer = peer;
      worker.on("message", (msg: unknown) => peer.handleMessage(msg));
      worker.on("error", (err) => {
        logger.error({ err }, "extension host worker process error");
      });
      worker.on("exit", (code, signal) => {
        // Stale exit from a worker this host already replaced: ignore, the
        // current child owns the registry/tool state now.
        if (this.child !== worker) return;
        if (this.disposed || this.expectingExit) return;
        this.handleUnexpectedExit(code, signal);
      });
      this.pipeWorkerStream(worker.stdout, "debug");
      this.pipeWorkerStream(worker.stderr, "warn");
      try {
        await peer.request("host.ping", {}, 30_000);
        this.consecutiveFailures = 0;
        logger.info({ pid: worker.pid }, "extension host worker spawned");
      } catch (err) {
        this.teardownChild();
        this.consecutiveFailures += 1;
        this.lastCrashAt = Date.now();
        throw err instanceof Error ? err : makeErr(String(err));
      }
    })();

    try {
      await this.spawnPromise;
    } finally {
      this.spawnPromise = null;
    }
  }

  private teardownChild(): void {
    const child = this.child;
    this.child = null;
    this.peer?.failAll("extension host worker closed");
    this.peer = null;
    if (child && child.connected) {
      try {
        child.disconnect();
      } catch {
        // already disconnected
      }
    }
  }

  private handleUnexpectedExit(code: number | null, signal: string | null): void {
    const reason = `extension host worker 意外退出（code=${code ?? "null"} signal=${signal ?? "null"}）`;
    logger.warn({ code, signal }, reason);
    this.teardownChild();
    this.consecutiveFailures += 1;
    this.lastCrashAt = Date.now();
    for (const [pluginId, state] of [...this.activePlugins]) {
      // Tools were backed by the dead worker: drop them from the registry so
      // the MCP tool list shrinks immediately (sendToolListChanged fires).
      for (const name of state.tools) {
        try {
          this.registry.unregister(name);
        } catch {
          // already gone
        }
      }
      this.activePlugins.delete(pluginId);
      this.setPluginError(pluginId, reason);
      publishLiveEvent({
        type: "plugin.updated",
        payload: { plugin_id: pluginId, action: "host_crashed", error: reason },
      });
    }
  }

  private setPluginError(pluginId: string, message: string): void {
    const row = this.db
      .prepare(`SELECT scope, project_id, enabled, trusted, last_error FROM plugin_states WHERE plugin_id = ?`)
      .get(pluginId) as
      | { scope: string; project_id: number | null; enabled: number; trusted: number; last_error: string | null }
      | undefined;
    if (row?.last_error === message) return;
    this.db
      .prepare(
        `INSERT INTO plugin_states (plugin_id, scope, project_id, enabled, trusted, last_error, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(plugin_id) DO UPDATE SET
           last_error = excluded.last_error,
           updated_at = excluded.updated_at`,
      )
      .run(
        pluginId,
        row?.scope ?? "",
        row?.project_id ?? null,
        row?.enabled ?? 1,
        row?.trusted ?? 0,
        message,
        nowIso(),
      );
  }

  private clearPluginError(pluginId: string): void {
    const row = this.db
      .prepare(`SELECT last_error FROM plugin_states WHERE plugin_id = ?`)
      .get(pluginId) as { last_error: string | null } | undefined;
    if (!row || row.last_error === null) return;
    this.db
      .prepare(`UPDATE plugin_states SET last_error = NULL, updated_at = ? WHERE plugin_id = ?`)
      .run(nowIso(), pluginId);
  }

  // -- public host API -----------------------------------------------------------

  async ping(): Promise<{ ok: true; pid: number }> {
    await this.ensureWorker();
    const res = (await this.peer!.request("host.ping", {}, 15_000)) as { ok: true; pid: number };
    return res;
  }

  workerPid(): number | null {
    return this.child?.pid ?? null;
  }

  isPluginActive(pluginId: string): boolean {
    return this.activePlugins.has(pluginId);
  }

  activePluginIds(): string[] {
    return [...this.activePlugins.keys()];
  }

  /** Resolve + confine the ESM entry of an executable plugin. */
  private resolveEntryPath(plugin: DiscoveredPlugin): string {
    const manifest = plugin.manifest!;
    const entryPath = resolve(plugin.entry.dir, manifest.main ?? "");
    if (
      !plugin.entry.dir ||
      !isPathInside(entryPath, plugin.entry.dir) ||
      !existsSync(entryPath)
    ) {
      throw makeErr(
        `PLUGIN_ENTRY_INVALID: 插件入口不存在或越出插件目录：${manifest.main ?? ""}`,
      );
    }
    return entryPath;
  }

  async activatePlugin(plugin: DiscoveredPlugin): Promise<string[]> {
    if (!pluginActivationEligible(plugin)) {
      throw makeErr(`PLUGIN_NOT_ACTIVATABLE: 插件不可激活（禁用、未信任或清单无效）：${plugin.entry.id}`);
    }
    if (this.activePlugins.has(plugin.entry.id)) {
      return this.activePlugins.get(plugin.entry.id)!.tools;
    }
    const manifest = plugin.manifest!;
    const entryPath = this.resolveEntryPath(plugin);
    await this.ensureWorker();
    const params: PluginActivateParams = {
      pluginId: plugin.entry.id,
      entryPath,
      cacheBuster: String(Date.now()),
      manifest: manifest as unknown as Record<string, unknown>,
    };
    let result: PluginActivateResult;
    try {
      result = (await this.peer!.request(
        "plugin.activate",
        params as unknown as Record<string, unknown>,
        ACTIVATE_TIMEOUT_MS,
      )) as PluginActivateResult;
    } catch (err) {
      const message = `插件激活失败：${plugin.entry.id}：${err instanceof Error ? err.message : String(err)}`;
      this.setPluginError(plugin.entry.id, message);
      publishLiveEvent({
        type: "plugin.updated",
        payload: { plugin_id: plugin.entry.id, action: "activation_failed", error: message },
      });
      throw makeErr(message);
    }
    const registered = this.registerPluginTools(plugin, new Set(result.registeredTools ?? []));
    this.activePlugins.set(plugin.entry.id, {
      tools: registered,
      manifest,
      hookEvents: declaredHookEvents(manifest),
    });
    this.clearPluginError(plugin.entry.id);
    publishLiveEvent({
      type: "plugin.updated",
      payload: { plugin_id: plugin.entry.id, action: "activated", tools: registered },
    });
    logger.info({ plugin: plugin.entry.id, tools: registered }, "executable plugin activated");
    return registered;
  }

  /** Bridge manifest-declared tools (that the plugin provides handlers for) into the ToolRegistry. */
  private registerPluginTools(plugin: DiscoveredPlugin, reported: Set<string>): string[] {
    const manifest = plugin.manifest!;
    const declared: PluginToolContribution[] = manifest.contributes?.tools ?? [];
    const registered: string[] = [];
    for (const tool of declared) {
      if (!reported.has(tool.name)) {
        logger.warn(
          { plugin: plugin.entry.id, tool: tool.name },
          "manifest 声明的工具在插件定义中缺少 handler，跳过注册",
        );
        continue;
      }
      const pluginId = plugin.entry.id;
      try {
        this.registry.register({
          name: tool.name,
          title: tool.title,
          description: tool.description,
          risk_level: tool.riskLevel,
          input_schema: tool.inputSchema,
          source: "plugin",
          plugin_id: pluginId,
          defaults: { enabled: true, expose_to_mcp: tool.exposeToMcp !== false },
          ...(tool.timeoutMs !== undefined ? { timeoutMs: tool.timeoutMs } : {}),
          handler: (input, ctx) =>
            this.invokeTool(pluginId, tool.name, input, ctx.workdir) as unknown,
        });
        registered.push(tool.name);
      } catch (err) {
        logger.warn(
          { err, plugin: plugin.entry.id, tool: tool.name },
          "插件工具注册失败（可能重名）",
        );
      }
    }
    return registered;
  }

  private unregisterPluginTools(pluginId: string): void {
    const state = this.activePlugins.get(pluginId);
    if (!state) return;
    for (const name of state.tools) {
      try {
        this.registry.unregister(name);
      } catch {
        // already gone (e.g. registry reset)
      }
    }
  }

  async deactivatePlugin(pluginId: string): Promise<void> {
    const wasActive = this.activePlugins.has(pluginId);
    if (!wasActive) return;
    if (this.peer && this.child?.connected) {
      try {
        await this.peer.request("plugin.deactivate", { pluginId }, 10_000);
      } catch (err) {
        logger.warn({ err, pluginId }, "plugin.deactivate rpc failed; continuing local cleanup");
      }
    }
    this.unregisterPluginTools(pluginId);
    this.activePlugins.delete(pluginId);
    publishLiveEvent({
      type: "plugin.updated",
      payload: { plugin_id: pluginId, action: "deactivated" },
    });
  }

  /** Execute one plugin tool inside the worker; throws on plugin errors. */
  async invokeTool(
    pluginId: string,
    toolName: string,
    input: Record<string, unknown>,
    workdir: string | null,
  ): Promise<unknown> {
    if (!this.activePlugins.has(pluginId)) {
      throw makeErr(`PLUGIN_NOT_ACTIVE: 插件未激活：${pluginId}`, {
        errorCode: "PLUGIN_NOT_ACTIVE",
      });
    }
    await this.ensureWorker();
    const params: ToolInvokeParams = {
      pluginId,
      toolName,
      input,
      context: { workdir, callerKind: "plugin" },
    };
    const result = (await this.peer!.request(
      "tool.invoke",
      params as unknown as Record<string, unknown>,
      TOOL_INVOKE_TIMEOUT_MS,
    )) as ToolInvokeResult;
    if (typeof result?.error === "string" && result.error) {
      throw makeErr(`PLUGIN_TOOL_FAILED: ${toolName}：${result.error}`, {
        errorCode: "PLUGIN_TOOL_FAILED",
      });
    }
    // Raw output only: the gateway derives its own audit summary. The worker
    // contract keeps textSummary for richer envelopes in later phases.
    return result?.output ?? null;
  }

  /**
   * Execute one plugin command handler registered via
   * `ctx.commands.register(name, fn)` inside the worker.
   */
  async invokeCommand(
    pluginId: string,
    commandName: string,
    args: string,
    context: { workdir: string | null; threadId: string | null },
  ): Promise<CommandInvokeResult> {
    if (!this.activePlugins.has(pluginId)) {
      throw makeErr(`PLUGIN_NOT_ACTIVE: 插件未激活：${pluginId}`, {
        statusCode: 409,
        errorCode: "PLUGIN_NOT_ACTIVE",
      });
    }
    await this.ensureWorker();
    const params: CommandInvokeParams = {
      pluginId,
      commandName,
      args: args ?? "",
      context: { workdir: context.workdir, threadId: context.threadId },
    };
    return (await this.peer!.request(
      "command.invoke",
      params as unknown as Record<string, unknown>,
      COMMAND_INVOKE_TIMEOUT_MS,
    )) as CommandInvokeResult;
  }

  /** Render one declarative view model via the plugin's registered handler. */
  async renderView(
    pluginId: string,
    viewId: string,
    context: { workdir: string | null },
  ): Promise<PluginDeclarativeViewModel | null> {
    if (!this.activePlugins.has(pluginId)) {
      throw makeErr(`PLUGIN_NOT_ACTIVE: 插件未激活：${pluginId}`, {
        statusCode: 409,
        errorCode: "PLUGIN_NOT_ACTIVE",
      });
    }
    await this.ensureWorker();
    const params: ViewRenderParams = { pluginId, viewId, context: { workdir: context.workdir } };
    const result = (await this.peer!.request(
      "view.render",
      params as unknown as Record<string, unknown>,
      VIEW_RENDER_TIMEOUT_MS,
    )) as ViewRenderResult;
    if (typeof result?.error === "string" && result.error) {
      throw makeErr(`PLUGIN_VIEW_FAILED: ${viewId}：${result.error}`, {
        errorCode: "PLUGIN_VIEW_FAILED",
      });
    }
    return (result?.model ?? null) as PluginDeclarativeViewModel | null;
  }

  // -- inventory sync ------------------------------------------------------------

  private findDiscovered(pluginId: string): DiscoveredPlugin | null {
    return findDiscoveredPlugin(this.db, pluginId, this.pluginOpts);
  }

  /**
   * Bring one plugin's activation state in line with its inventory row
   * (enabled / trusted / valid). Explicit user actions call this directly;
   * startup scans go through syncAll which additionally honors
   * `activationEvents`.
   */
  async syncPlugin(pluginId: string, opts: { respectActivationEvents?: boolean } = {}): Promise<void> {
    const found = this.findDiscovered(pluginId);
    if (!found) {
      await this.deactivatePlugin(pluginId);
      return;
    }
    if (opts.respectActivationEvents) {
      const events = found.manifest?.activationEvents;
      if (events !== undefined && events.length > 0 && !events.includes("onStartup")) {
        return;
      }
    }
    if (pluginActivationEligible(found)) {
      if (!this.activePlugins.has(pluginId)) {
        await this.activatePlugin(found);
      }
      return;
    }
    await this.deactivatePlugin(pluginId);
  }

  /** Sync every discovered executable plugin (startup + crash recovery). */
  async syncAll(): Promise<void> {
    if (this.disposed) return;
    const all = listDiscoveredPlugins(this.db, this.pluginOpts);
    for (const plugin of all) {
      if (plugin.entry.kind !== "executable") continue;
      try {
        await this.syncPlugin(plugin.entry.id, { respectActivationEvents: true });
      } catch (err) {
        logger.warn(
          { err, plugin: plugin.entry.id },
          "startup plugin activation failed (recorded as last_error)",
        );
      }
    }
  }

  /** Hot reload: deactivate, re-import the ESM entry with a fresh cache buster, re-activate. */
  async reloadPlugin(pluginId: string): Promise<{ reloaded: boolean; registered_tools: string[] }> {
    const found = this.findDiscovered(pluginId);
    if (!found) throw makeErr(`PLUGIN_NOT_FOUND: 未找到插件：${pluginId}`, { statusCode: 404 });
    if (found.entry.kind !== "executable" || !found.manifest) {
      throw makeErr(`PLUGIN_NOT_RELOADABLE: 仅可执行插件支持热重载：${pluginId}`, { statusCode: 400 });
    }
    await this.deactivatePlugin(pluginId);
    if (!pluginActivationEligible(found)) {
      publishLiveEvent({
        type: "plugin.updated",
        payload: { plugin_id: pluginId, action: "reload_skipped" },
      });
      return { reloaded: false, registered_tools: [] };
    }
    const tools = await this.activatePlugin(found);
    return { reloaded: true, registered_tools: tools };
  }

  // -- worker → host sdk handlers ---------------------------------------------------

  private pluginManifestOrThrow(pluginId: string): PluginManifest {
    const state = this.activePlugins.get(pluginId);
    if (!state) {
      throw makeErr(`PLUGIN_NOT_ACTIVE: 插件未激活：${pluginId}`);
    }
    return state.manifest;
  }

  private settingDefs(manifest: PluginManifest): PluginSettingDefinition[] {
    return manifest.contributes?.settings ?? [];
  }

  private hasPermission(manifest: PluginManifest, permission: string): boolean {
    return (manifest.permissions ?? []).includes(permission);
  }

  private async handleSdkSecretsGet(params: SdkSecretsGetParams): Promise<{ value: string | null }> {
    const manifest = this.pluginManifestOrThrow(params.pluginId);
    if (!this.hasPermission(manifest, "secrets:read")) {
      throw makeErr("PLUGIN_PERMISSION_DENIED: 插件未声明 secrets:read 权限");
    }
    const def = this.settingDefs(manifest).find((d) => d.key === params.key && d.type === "secret");
    const resolved = this.secrets.resolveSecret(this.db, params.pluginId, def);
    return { value: resolved.value };
  }

  private handleSdkSettingsGet(params: SdkSettingsGetParams): { value: unknown } {
    const manifest = this.pluginManifestOrThrow(params.pluginId);
    const def = this.settingDefs(manifest).find((d) => d.key === params.key);
    if (!def) return { value: undefined };
    if (def.type === "secret") {
      // Secrets never travel through settings.get; plugins must use secrets.get.
      return { value: undefined };
    }
    const { value, exists } = this.secrets.getSetting(this.db, params.pluginId, def.key);
    return { value: exists ? value : def.default };
  }

  private async handleSdkGetGitRemoteRepo(
    params: SdkWorkspaceGetGitRemoteRepoParams,
  ): Promise<{ repo: string | null }> {
    const manifest = this.pluginManifestOrThrow(params.pluginId ?? "");
    if (!this.hasPermission(manifest, "workspace:git-remote")) {
      throw makeErr("PLUGIN_PERMISSION_DENIED: 插件未声明 workspace:git-remote 权限");
    }
    const workdir = typeof params.workdir === "string" && params.workdir.trim() ? params.workdir : null;
    if (!workdir || !existsSync(workdir)) return { repo: null };
    try {
      const { stdout } = await execFileAsync("git", ["remote", "get-url", "origin"], {
        cwd: workdir,
        shell: false,
        timeout: 5_000,
        windowsHide: true,
      });
      return { repo: parseGitRemoteRepo(stdout) };
    } catch {
      return { repo: null };
    }
  }

  private allowedNetworkPrefixes(pluginId: string, manifest: PluginManifest): string[] {
    const prefixes = (manifest.permissions ?? [])
      .filter((p) => p.startsWith("network:"))
      .map((p) => p.slice("network:".length));
    // User-configured base URLs (e.g. GitHub Enterprise apiBaseUrl) extend the
    // granted prefixes only when the setting declares extendsNetworkPermission.
    prefixes.push(
      ...this.secrets.networkGrantedSettingPrefixes(this.db, pluginId, this.settingDefs(manifest)),
    );
    return prefixes;
  }

  private async handleSdkHttpFetch(params: SdkHttpFetchParams): Promise<SdkHttpFetchResult> {
    const manifest = this.pluginManifestOrThrow(params.pluginId);
    let target: URL;
    try {
      target = new URL(params.url);
    } catch {
      throw makeErr(`PLUGIN_HTTP_URL_INVALID: 非法 URL：${params.url}`);
    }
    if (target.protocol !== "http:" && target.protocol !== "https:") {
      throw makeErr(`PLUGIN_HTTP_URL_INVALID: 仅允许 http(s) URL：${target.protocol}`);
    }
    const method = (params.method ?? "GET").toUpperCase();
    if (!ALLOWED_HTTP_METHODS.has(method)) {
      throw makeErr(`PLUGIN_HTTP_METHOD_INVALID: 不允许的 HTTP 方法：${method}`);
    }
    const allowed = this.allowedNetworkPrefixes(params.pluginId, manifest);
    const granted = allowed.some((prefix) => urlMatchesPrefix(target.href, prefix));
    if (!granted) {
      throw makeErr(
        `PLUGIN_PERMISSION_DENIED: 目标 ${target.origin} 不在插件声明的 network 权限内（${allowed.join("、") || "无"}）`,
      );
    }
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(params.headers ?? {})) {
      if (typeof value === "string") headers[key] = value;
    }
    const res = await fetch(target.href, {
      method,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(params.body !== undefined && method !== "GET" && method !== "HEAD"
        ? { body: params.body }
        : {}),
      signal: AbortSignal.timeout(HTTP_FETCH_TIMEOUT_MS),
    });
    const bodyText = (await res.text()).slice(0, HTTP_MAX_BODY_BYTES);
    const responseHeaders: Record<string, string> = {};
    res.headers.forEach((value, key) => {
      responseHeaders[key] = value;
    });
    return { status: res.status, ok: res.ok, headers: responseHeaders, bodyText };
  }

  // -- teardown ------------------------------------------------------------------

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribeEvents();
    const child = this.child;
    for (const pluginId of [...this.activePlugins.keys()]) {
      this.unregisterPluginTools(pluginId);
      this.activePlugins.delete(pluginId);
    }
    if (!child) return;
    this.expectingExit = true;
    this.teardownChild();
    if (child.exitCode === null && !child.killed) {
      await new Promise<void>((resolveDispose) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolveDispose();
        }, DISPOSE_GRACE_MS);
        child.once("exit", () => {
          clearTimeout(timer);
          resolveDispose();
        });
        try {
          child.kill();
        } catch {
          clearTimeout(timer);
          resolveDispose();
        }
      });
    }
    logger.info({ pid: child.pid }, "extension host worker disposed");
  }
}
