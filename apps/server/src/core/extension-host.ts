import { execFile, fork, type ChildProcess } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type {
  LiveEventEnvelope,
  PluginDeclarativeViewModel,
  PluginHookEvent,
  PluginManifest,
  PluginScope,
  PluginSettingDefinition,
  PluginToolContribution,
  ResolvedPluginBackdrop,
  ResolvedPluginSkin,
  ResolvedPluginTheme,
} from "@conflux/shared";
import {
  PLUGIN_APPEARANCE_PERMISSIONS,
  PLUGIN_HOOK_EVENT_ALLOWLIST,
  validateThemeKit,
} from "@conflux/shared";
import type { DB } from "./db.js";
import { nowIso } from "./db.js";
import { publishLiveEvent, subscribeLiveEvents } from "./event-bus.js";
import { logger } from "../log.js";
import {
  findDiscoveredPlugin,
  isPathInside,
  listDiscoveredPlugins,
  pluginActivationEligible,
  pluginBackdropAssetUrl,
  sanitizePluginCss,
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

const execFileAsync = promisify(execFile);

const ACTIVATE_TIMEOUT_MS = 60_000;
const TOOL_INVOKE_TIMEOUT_MS = 10 * 60_000;
const COMMAND_INVOKE_TIMEOUT_MS = 5 * 60_000;
const VIEW_RENDER_TIMEOUT_MS = 60_000;
const HTTP_FETCH_TIMEOUT_MS = 30_000;
const HTTP_MAX_BODY_BYTES = 2 * 1024 * 1024;
const HTTP_MAX_REDIRECTS = 5;
const DISPOSE_GRACE_MS = 1_500;
const MAX_BACKOFF_MS = 30_000;
const ALLOWED_HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]);
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const HOST_PROBE_KEY = "__host_probe__";
const WORKER_ENV_ALLOWLIST = [
  "PATH",
  "Path",
  "PATHEXT",
  "HOME",
  "HOMEDRIVE",
  "HOMEPATH",
  "USERPROFILE",
  "USER",
  "USERNAME",
  "LANG",
  "LC_ALL",
  "TZ",
  "TMPDIR",
  "TEMP",
  "TMP",
  "NODE_ENV",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "APPDATA",
  "LOCALAPPDATA",
] as const;

function buildSafeWorkerEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of WORKER_ENV_ALLOWLIST) {
    const val = process.env[key];
    if (val !== undefined) env[key] = val;
  }
  return env;
}

// Stream a Fetch response body with a strict byte ceiling (cancels reader early).
async function readBoundedResponseText(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - total;
      if (value.byteLength >= remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        try {
          await reader.cancel();
        } catch { /* ignore */ }
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    try {
      reader.releaseLock();
    } catch { /* ignore */ }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(merged);
}

function stripCrossOriginHeaders(headers: Record<string, string>): Record<string, string> {
  const next: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (lower === "authorization" || lower === "cookie" || lower === "proxy-authorization") {
      continue;
    }
    next[k] = v;
  }
  return next;
}

function stripBodyHeaders(headers: Record<string, string>): Record<string, string> {
  const next: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (lower === "content-length" || lower === "content-type") continue;
    next[k] = v;
  }
  return next;
}

export interface ExtensionHostOptions {
  db: DB;
  toolRegistry: ToolRegistry;
  secrets: PluginSecretsStore;
  homeDir?: string;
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

// Parse a git remote URL into `owner/repo`. Handles https, ssh, and scp-like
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

// Normalize `network:<prefix>` permission strings for prefix matching.
function normalizeNetworkPrefix(prefix: string): string {
  return prefix.replace(/\/+$/, "");
}

function urlMatchesPrefix(href: string, prefix: string): boolean {
  const base = normalizeNetworkPrefix(prefix);
  return href === base || href.startsWith(`${base}/`);
}

// 运行时外观贡献（activate() 里经 ctx.appearance.register* 注册，
// 已在宿主侧核过权限、套件契约与 CSS 消毒）。
interface ActiveAppearanceState {
  themes: ResolvedPluginTheme[];
  skins: ResolvedPluginSkin[];
  backdrops: ResolvedPluginBackdrop[];
  /** 资产路由可服务的相对资源路径白名单（背景贡献逐条记录）。 */
  backdropAssets: Set<string>;
}

interface ActivePluginState {
  tools: string[];
  manifest: PluginManifest;
  hookEvents: Set<string>;
  scope: PluginScope;
  projectId: number | null;
  appearance: ActiveAppearanceState;
}

interface WorkerSlot {
  slotKey: string;
  child: ChildProcess | null;
  peer: RpcPeer | null;
  spawnPromise: Promise<void> | null;
  expectingExit: boolean;
}

interface CrashBackoffState {
  lastCrashAt: number;
  consecutiveFailures: number;
}

// Filter a manifest's hook events down to the delivery allowlist.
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

  private readonly workers = new Map<string, WorkerSlot>();
  private readonly crashStates = new Map<string, CrashBackoffState>();
  private readonly activePlugins = new Map<string, ActivePluginState>();
  private disposed = false;
  private readonly unsubscribeEvents: () => void;

  constructor(opts: ExtensionHostOptions) {
    this.db = opts.db;
    this.registry = opts.toolRegistry;
    this.secrets = opts.secrets;
    this.pluginOpts = opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {};
    this.baseBackoffMs = Math.max(0, opts.crashBackoffMs ?? 1_000);
    this.unsubscribeEvents = subscribeLiveEvents((ev) => this.dispatchEventToPlugins(ev));
  }

  private dispatchEventToPlugins(ev: LiveEventEnvelope): void {
    if (this.disposed || this.activePlugins.size === 0) return;
    for (const [pluginId, state] of this.activePlugins) {
      if (!state.hookEvents.has(ev.type)) continue;
      const slot = this.workers.get(pluginId);
      if (!slot?.peer || !slot.child?.connected) continue;
      try {
        slot.peer.notify("hook.event", {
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

  private workerEntryPath(): string {
    const ext = __filename.endsWith(".ts") ? ".ts" : ".js";
    const sibling = join(__dirname, `extension-host-worker${ext}`);
    if (existsSync(sibling)) return sibling;
    return join(__dirname, "core", `extension-host-worker${ext}`);
  }

  private currentBackoffMs(slotKey: string): number {
    const state = this.crashStates.get(slotKey);
    if (!state || state.consecutiveFailures <= 0) return 0;
    return Math.min(this.baseBackoffMs * 2 ** (state.consecutiveFailures - 1), MAX_BACKOFF_MS);
  }

  private recordCrash(slotKey: string): void {
    const prev = this.crashStates.get(slotKey);
    this.crashStates.set(slotKey, {
      lastCrashAt: Date.now(),
      consecutiveFailures: (prev?.consecutiveFailures ?? 0) + 1,
    });
  }

  private resetCrashState(slotKey: string): void {
    const prev = this.crashStates.get(slotKey);
    if (prev) prev.consecutiveFailures = 0;
  }

  private logWorkerLine(slotKey: string, level: "debug" | "warn", line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (level === "warn") {
      logger.warn({ module: "extension-host-worker", plugin: slotKey }, trimmed);
    } else {
      logger.debug({ module: "extension-host-worker", plugin: slotKey }, trimmed);
    }
  }

  private pipeWorkerStream(
    slotKey: string,
    stream: NodeJS.ReadableStream | null | undefined,
    level: "debug" | "warn",
  ): void {
    if (!stream) return;
    let buffer = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      buffer += chunk;
      let idx = buffer.indexOf("\n");
      while (idx >= 0) {
        this.logWorkerLine(slotKey, level, buffer.slice(0, idx).replace(/\r$/, ""));
        buffer = buffer.slice(idx + 1);
        idx = buffer.indexOf("\n");
      }
      if (buffer.length > 8192) {
        this.logWorkerLine(slotKey, level, buffer);
        buffer = "";
      }
    });
    stream.on("end", () => {
      if (buffer.trim()) this.logWorkerLine(slotKey, level, buffer);
    });
  }

  private createWorkerRequestHandler(boundPluginId: string) {
    return async (
      method: string,
      params: Record<string, unknown> | undefined,
    ): Promise<unknown> => {
      if (boundPluginId === HOST_PROBE_KEY) {
        throw makeErr("PLUGIN_IDENTITY_MISMATCH: 探针进程禁止调用插件 SDK", {
          errorCode: "PLUGIN_IDENTITY_MISMATCH",
        });
      }
      const claimed = params?.pluginId;
      if (claimed !== undefined && claimed !== boundPluginId) {
        throw makeErr(
          `PLUGIN_IDENTITY_MISMATCH: 插件进程 ${boundPluginId} 越权伪造身份 ${String(claimed)}`,
          { errorCode: "PLUGIN_IDENTITY_MISMATCH" },
        );
      }
      const scopedParams = { ...(params ?? {}), pluginId: boundPluginId };
      switch (method) {
        case "sdk.secrets.get":
          return this.handleSdkSecretsGet(scopedParams as unknown as SdkSecretsGetParams);
        case "sdk.settings.get":
          return this.handleSdkSettingsGet(scopedParams as unknown as SdkSettingsGetParams);
        case "sdk.workspace.getGitRemoteRepo":
          return this.handleSdkGetGitRemoteRepo(
            scopedParams as unknown as SdkWorkspaceGetGitRemoteRepoParams,
          );
        case "sdk.http.fetch":
          return this.handleSdkHttpFetch(scopedParams as unknown as SdkHttpFetchParams);
        default:
          throw makeErr(`未知 sdk 方法：${method}`);
      }
    };
  }

  private createWorkerNotificationHandler(boundPluginId: string) {
    return (method: string, params: Record<string, unknown> | undefined): void => {
      if (method !== "sdk.log") return;
      const p = (params ?? {}) as unknown as SdkLogParams;
      const message = String(p?.message ?? "");
      const bound = { module: "extension-host-plugin", plugin: boundPluginId };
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
  }

  // Fork a per-plugin worker for crash/env mediation — not an OS sandbox; Workspace Trust gates activation before this.
  private async ensureWorkerFor(slotKey: string): Promise<WorkerSlot> {
    if (this.disposed) throw makeErr("EXTENSION_HOST_DISPOSED: 扩展宿主已关闭");
    let slot = this.workers.get(slotKey);
    if (slot?.child && slot.child.connected && slot.peer) return slot;
    if (slot?.spawnPromise) {
      await slot.spawnPromise;
      const ready = this.workers.get(slotKey);
      if (!ready?.child || !ready.peer) {
        throw makeErr(`EXTENSION_HOST_SPAWN_FAILED: worker 启动失败（${slotKey}）`);
      }
      return ready;
    }

    const crash = this.crashStates.get(slotKey);
    const backoff = this.currentBackoffMs(slotKey);
    const sinceCrash = crash ? Date.now() - crash.lastCrashAt : Infinity;
    if (crash && crash.lastCrashAt > 0 && sinceCrash < backoff) {
      throw makeErr(
        `EXTENSION_HOST_BACKOFF: 工作进程刚崩溃，${Math.ceil((backoff - sinceCrash) / 100) / 10} 秒后可重试`,
      );
    }

    if (!slot) {
      slot = { slotKey, child: null, peer: null, spawnPromise: null, expectingExit: false };
      this.workers.set(slotKey, slot);
    } else {
      this.workers.delete(slotKey);
      this.workers.set(slotKey, slot);
    }

    const currentSlot = slot;
    currentSlot.spawnPromise = (async () => {
      const entry = this.workerEntryPath();
      if (!existsSync(entry)) {
        throw makeErr(`EXTENSION_HOST_ENTRY_MISSING: 找不到 worker 入口：${entry}`);
      }
      currentSlot.expectingExit = false;
      const worker = fork(entry, [], {
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        env: buildSafeWorkerEnv(),
      });
      currentSlot.child = worker;
      const peer = new RpcPeer(
        (msg: RpcMessage) => {
          if (!worker.connected) throw makeErr("RPC_PEER_CLOSED: worker 通道已关闭");
          worker.send(msg);
        },
        {
          onRequest: this.createWorkerRequestHandler(slotKey),
          onNotification: this.createWorkerNotificationHandler(slotKey),
        },
      );
      currentSlot.peer = peer;
      worker.on("message", (msg: unknown) => peer.handleMessage(msg));
      worker.on("error", (err) => {
        logger.error({ err, plugin: slotKey }, "extension host worker process error");
      });
      worker.on("exit", (code, signal) => {
        if (currentSlot.child !== worker) return;
        if (this.disposed || currentSlot.expectingExit) return;
        this.handleUnexpectedExit(slotKey, currentSlot, code, signal);
      });
      this.pipeWorkerStream(slotKey, worker.stdout, "debug");
      this.pipeWorkerStream(slotKey, worker.stderr, "warn");
      try {
        await peer.request("host.ping", {}, 30_000);
        this.resetCrashState(slotKey);
        logger.info({ pid: worker.pid, plugin: slotKey }, "extension host worker spawned");
      } catch (err) {
        this.teardownSlotSync(currentSlot);
        this.workers.delete(slotKey);
        this.recordCrash(slotKey);
        throw err instanceof Error ? err : makeErr(String(err));
      }
    })();

    try {
      await currentSlot.spawnPromise;
      return currentSlot;
    } finally {
      currentSlot.spawnPromise = null;
    }
  }

  private teardownSlotSync(slot: WorkerSlot): ChildProcess | null {
    const child = slot.child;
    slot.child = null;
    slot.peer?.failAll("extension host worker closed");
    slot.peer = null;
    if (child && child.connected) {
      try {
        child.disconnect();
      } catch { /* ignore */ }
    }
    return child;
  }

  private async killSlot(slot: WorkerSlot): Promise<void> {
    slot.expectingExit = true;
    const child = this.teardownSlotSync(slot);
    if (!child) return;
    if (child.exitCode === null && !child.killed) {
      await new Promise<void>((resolveDispose) => {
        const timer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch { /* ignore */ }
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
    logger.info({ pid: child.pid, plugin: slot.slotKey }, "extension host worker disposed");
  }

  private handleUnexpectedExit(
    slotKey: string,
    slot: WorkerSlot,
    code: number | null,
    signal: string | null,
  ): void {
    const reason = `extension host worker 意外退出（code=${code ?? "null"} signal=${signal ?? "null"}）`;
    logger.warn({ code, signal, plugin: slotKey }, reason);
    this.teardownSlotSync(slot);
    this.workers.delete(slotKey);
    this.recordCrash(slotKey);
    if (slotKey === HOST_PROBE_KEY) return;
    const state = this.activePlugins.get(slotKey);
    if (!state) return;
    for (const name of state.tools) {
      try {
        this.registry.unregister(name);
      } catch { /* ignore */ }
    }
    this.activePlugins.delete(slotKey);
    this.setPluginError(slotKey, reason, { scope: state.scope, projectId: state.projectId });
    publishLiveEvent({
      type: "plugin.updated",
      payload: { plugin_id: slotKey, action: "host_crashed", error: reason },
    });
  }

  // Record an activation/crash error on the plugin's own composite state slot.
  private setPluginError(
    pluginId: string,
    message: string,
    loc: { scope: PluginScope; projectId: number | null },
  ): void {
    const { scope, projectId } = loc;
    const selectRow = (whereScope: string, whereProjectId: number) =>
      this.db
        .prepare(
          `SELECT enabled, trusted, last_error FROM plugin_states WHERE plugin_id = ? AND scope = ? AND project_id = ?`,
        )
        .get(pluginId, whereScope, whereProjectId) as
        | { enabled: number; trusted: number; last_error: string | null }
        | undefined;
    const row = selectRow(scope, projectId ?? 0) ?? selectRow("", 0);
    if (row?.last_error === message) return;
    this.db
      .prepare(
        `INSERT INTO plugin_states (plugin_id, scope, project_id, enabled, trusted, last_error, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(plugin_id, scope, project_id) DO UPDATE SET
           last_error = excluded.last_error,
           updated_at = excluded.updated_at`,
      )
      .run(pluginId, scope, projectId ?? 0, row?.enabled ?? 1, row?.trusted ?? 0, message, nowIso());
  }

  private clearPluginError(pluginId: string): void {
    const active = this.activePlugins.get(pluginId);
    const scope = active?.scope ?? "";
    const projectId = active?.projectId ?? null;
    const selectError = (whereScope: string, whereProjectId: number) =>
      this.db
        .prepare(
          `SELECT last_error FROM plugin_states WHERE plugin_id = ? AND scope = ? AND project_id = ?`,
        )
        .get(pluginId, whereScope, whereProjectId) as { last_error: string | null } | undefined;
    const exact = selectError(scope, projectId ?? 0);
    const legacy = selectError("", 0);
    if ((!exact || exact.last_error === null) && (!legacy || legacy.last_error === null)) return;
    const clear = (whereScope: string, whereProjectId: number) =>
      this.db
        .prepare(
          `UPDATE plugin_states SET last_error = NULL, updated_at = ? WHERE plugin_id = ? AND scope = ? AND project_id = ?`,
        )
        .run(nowIso(), pluginId, whereScope, whereProjectId);
    if (exact && exact.last_error !== null) clear(scope, projectId ?? 0);
    if (legacy && legacy.last_error !== null) clear("", 0);
  }

  // Discovery slot of the currently active worker for this plugin id, if any.
  activePluginSlot(pluginId: string): { scope: PluginScope; projectId: number | null } | null {
    const state = this.activePlugins.get(pluginId);
    return state ? { scope: state.scope, projectId: state.projectId } : null;
  }

  async ping(): Promise<{ ok: true; pid: number }> {
    const existing = [...this.workers.values()].reverse().find((s) => s.child?.connected && s.peer);
    const slot = existing ?? (await this.ensureWorkerFor(HOST_PROBE_KEY));
    const res = (await slot.peer!.request("host.ping", {}, 15_000)) as { ok: true; pid: number };
    return res;
  }

  workerPid(pluginId?: string): number | null {
    if (pluginId !== undefined) {
      return this.workers.get(pluginId)?.child?.pid ?? null;
    }
    for (const slot of [...this.workers.values()].reverse()) {
      if (slot.child?.pid) return slot.child.pid;
    }
    return null;
  }

  isPluginActive(pluginId: string): boolean {
    return this.activePlugins.has(pluginId);
  }

  activePluginIds(): string[] {
    return [...this.activePlugins.keys()];
  }

  // Resolve + confine (lexically AND via realpath) the ESM entry of an executable plugin.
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
    let dirReal: string;
    let entryReal: string;
    try {
      dirReal = realpathSync(plugin.entry.dir);
      entryReal = realpathSync(entryPath);
    } catch {
      throw makeErr(`PLUGIN_ENTRY_INVALID: 插件入口无法解析：${manifest.main ?? ""}`);
    }
    if (!isPathInside(entryReal, dirReal)) {
      throw makeErr(
        `PLUGIN_ENTRY_INVALID: 插件入口符号链接越出插件目录：${manifest.main ?? ""}`,
      );
    }
    return entryReal;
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
    const slot = await this.ensureWorkerFor(plugin.entry.id);
    const params: PluginActivateParams = {
      pluginId: plugin.entry.id,
      entryPath,
      cacheBuster: String(Date.now()),
      manifest: manifest as unknown as Record<string, unknown>,
    };
    let result: PluginActivateResult;
    try {
      result = (await slot.peer!.request(
        "plugin.activate",
        params as unknown as Record<string, unknown>,
        ACTIVATE_TIMEOUT_MS,
      )) as PluginActivateResult;
    } catch (err) {
      const message = `插件激活失败：${plugin.entry.id}：${err instanceof Error ? err.message : String(err)}`;
      this.setPluginError(plugin.entry.id, message, {
        scope: plugin.entry.scope,
        projectId: plugin.entry.project_id,
      });
      publishLiveEvent({
        type: "plugin.updated",
        payload: { plugin_id: plugin.entry.id, action: "activation_failed", error: message },
      });
      const failedSlot = this.workers.get(plugin.entry.id);
      if (failedSlot) {
        this.workers.delete(plugin.entry.id);
        await this.killSlot(failedSlot);
      }
      throw makeErr(message);
    }
    const registered = this.registerPluginTools(plugin, new Set(result.registeredTools ?? []));
    this.activePlugins.set(plugin.entry.id, {
      tools: registered,
      manifest,
      hookEvents: declaredHookEvents(manifest),
      scope: plugin.entry.scope,
      projectId: plugin.entry.project_id,
      appearance: this.collectRuntimeAppearance(plugin, result.appearance),
    });
    this.clearPluginError(plugin.entry.id);
    publishLiveEvent({
      type: "plugin.updated",
      payload: { plugin_id: plugin.entry.id, action: "activated", tools: registered },
    });
    logger.info({ plugin: plugin.entry.id, tools: registered }, "executable plugin activated");
    return registered;
  }

  // Bridge manifest-declared tools (that the plugin provides handlers for) into the ToolRegistry.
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

  // 运行时外观注册的宿主侧合并：manifest 必须声明对应 appearance:* 权限，
  // 缺权限的贡献直接丢弃并告警；主题色板再过一遍套件契约，css 再过消毒器。
  private collectRuntimeAppearance(
    plugin: DiscoveredPlugin,
    reported: PluginActivateResult["appearance"],
  ): ActiveAppearanceState {
    const manifest = plugin.manifest!;
    const permissions = new Set(manifest.permissions ?? []);
    const themes: ResolvedPluginTheme[] = [];
    const skins: ResolvedPluginSkin[] = [];
    const backdrops: ResolvedPluginBackdrop[] = [];
    const backdropAssets = new Set<string>();
    for (const theme of reported?.themes ?? []) {
      if (!permissions.has(PLUGIN_APPEARANCE_PERMISSIONS.themes)) {
        logger.warn(
          { plugin: plugin.entry.id },
          "运行时注册的主题缺少 appearance:themes 权限，已丢弃",
        );
        continue;
      }
      const kit = validateThemeKit(theme.colors);
      if (!kit.ok) {
        logger.warn(
          { plugin: plugin.entry.id, theme: theme.id },
          "运行时注册的主题色板不符合套件契约，已丢弃",
        );
        continue;
      }
      const guard =
        typeof theme.css === "string" ? sanitizePluginCss(theme.css) : { css: null, issues: [] };
      if (guard.css === null && typeof theme.css === "string") {
        logger.warn(
          { plugin: plugin.entry.id, theme: theme.id },
          "运行时注册的主题 CSS 未通过消毒，样式已被丢弃",
        );
      }
      themes.push({
        id: `${plugin.entry.id}:${theme.id}`,
        theme_id: theme.id,
        plugin_id: plugin.entry.id,
        plugin_scope: plugin.entry.scope,
        label: theme.label,
        appearance: theme.appearance,
        colors: kit.colors,
        css: guard.css,
        css_issues: guard.issues,
      });
    }
    for (const skin of reported?.skins ?? []) {
      if (!permissions.has(PLUGIN_APPEARANCE_PERMISSIONS.skins)) {
        logger.warn({ plugin: plugin.entry.id }, "运行时注册的皮肤缺少 appearance:skins 权限，已丢弃");
        continue;
      }
      const guard =
        typeof skin.css === "string" ? sanitizePluginCss(skin.css) : { css: null, issues: [] };
      if (guard.css === null && typeof skin.css === "string") {
        logger.warn(
          { plugin: plugin.entry.id, skin: skin.id },
          "运行时注册的皮肤 CSS 未通过消毒，样式已被丢弃",
        );
      }
      skins.push({
        id: `${plugin.entry.id}:${skin.id}`,
        skin_id: skin.id,
        plugin_id: plugin.entry.id,
        plugin_scope: plugin.entry.scope,
        label: skin.label,
        style: skin.style,
        bubble_radius: skin.bubbleRadius ?? null,
        css: guard.css,
        css_issues: guard.issues,
      });
    }
    for (const backdrop of reported?.backdrops ?? []) {
      if (!permissions.has(PLUGIN_APPEARANCE_PERMISSIONS.backdrops)) {
        logger.warn(
          { plugin: plugin.entry.id },
          "运行时注册的背景缺少 appearance:backdrops 权限，已丢弃",
        );
        continue;
      }
      backdrops.push({
        id: `${plugin.entry.id}:${backdrop.id}`,
        backdrop_id: backdrop.id,
        plugin_id: plugin.entry.id,
        plugin_scope: plugin.entry.scope,
        label: backdrop.label,
        kind: backdrop.kind,
        mime: backdrop.mime,
        asset_url: pluginBackdropAssetUrl(plugin.entry.id, backdrop.asset),
        fit: backdrop.fit ?? "cover",
        scrim_opacity: typeof backdrop.scrimOpacity === "number" ? backdrop.scrimOpacity : 58,
        media_blur: typeof backdrop.mediaBlur === "number" ? backdrop.mediaBlur : 0,
      });
      backdropAssets.add(backdrop.asset);
    }
    return { themes, skins, backdrops, backdropAssets };
  }

  // 运行时注册的外观贡献（激活中的可执行插件；目录合并进 /plugins 响应）。
  activeAppearanceThemes(): ResolvedPluginTheme[] {
    return [...this.activePlugins.values()].flatMap((state) => state.appearance.themes);
  }

  activeAppearanceSkins(): ResolvedPluginSkin[] {
    return [...this.activePlugins.values()].flatMap((state) => state.appearance.skins);
  }

  activeAppearanceBackdrops(): ResolvedPluginBackdrop[] {
    return [...this.activePlugins.values()].flatMap((state) => state.appearance.backdrops);
  }

  // 某插件激活期间经运行时注册的背景资源相对路径（资产路由的服务白名单）。
  activeAppearanceBackdropAssets(pluginId: string): string[] {
    const state = this.activePlugins.get(pluginId);
    if (!state) return [];
    return [...state.appearance.backdropAssets];
  }

  private unregisterPluginTools(pluginId: string): void {
    const state = this.activePlugins.get(pluginId);
    if (!state) return;
    for (const name of state.tools) {
      try {
        this.registry.unregister(name);
      } catch { /* ignore */ }
    }
  }

  async deactivatePlugin(pluginId: string): Promise<void> {
    const wasActive = this.activePlugins.has(pluginId);
    const slot = this.workers.get(pluginId);
    if (!wasActive && !slot) return;
    if (slot?.peer && slot.child?.connected) {
      try {
        await slot.peer.request("plugin.deactivate", { pluginId }, 10_000);
      } catch (err) {
        logger.warn({ err, pluginId }, "plugin.deactivate rpc failed; continuing local cleanup");
      }
    }
    if (wasActive) {
      this.unregisterPluginTools(pluginId);
      this.activePlugins.delete(pluginId);
    }
    if (slot) {
      this.workers.delete(pluginId);
      await this.killSlot(slot);
    }
    if (wasActive) {
      publishLiveEvent({
        type: "plugin.updated",
        payload: { plugin_id: pluginId, action: "deactivated" },
      });
    }
  }

  // Execute one plugin tool in its worker process; the worker mediates env/secrets/network but is not a sandbox.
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
    const slot = await this.ensureWorkerFor(pluginId);
    const params: ToolInvokeParams = {
      pluginId,
      toolName,
      input,
      context: { workdir, callerKind: "plugin" },
    };
    const result = (await slot.peer!.request(
      "tool.invoke",
      params as unknown as Record<string, unknown>,
      TOOL_INVOKE_TIMEOUT_MS,
    )) as ToolInvokeResult;
    if (typeof result?.error === "string" && result.error) {
      throw makeErr(`PLUGIN_TOOL_FAILED: ${toolName}：${result.error}`, {
        errorCode: "PLUGIN_TOOL_FAILED",
      });
    }
    return result?.output ?? null;
  }

  // Execute one plugin command handler registered via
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
    const slot = await this.ensureWorkerFor(pluginId);
    const params: CommandInvokeParams = {
      pluginId,
      commandName,
      args: args ?? "",
      context: { workdir: context.workdir, threadId: context.threadId },
    };
    return (await slot.peer!.request(
      "command.invoke",
      params as unknown as Record<string, unknown>,
      COMMAND_INVOKE_TIMEOUT_MS,
    )) as CommandInvokeResult;
  }

  // Render one declarative view model via the plugin's registered handler.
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
    const slot = await this.ensureWorkerFor(pluginId);
    const params: ViewRenderParams = { pluginId, viewId, context: { workdir: context.workdir } };
    const result = (await slot.peer!.request(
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

  private findDiscovered(pluginId: string): DiscoveredPlugin | null {
    return findDiscoveredPlugin(this.db, pluginId, this.pluginOpts);
  }

  // Bring one plugin's activation state in line with its inventory row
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
      const active = this.activePlugins.get(pluginId);
      const slotMatchesWinner =
        active !== undefined &&
        active.scope === found.entry.scope &&
        (active.projectId ?? null) === (found.entry.project_id ?? null);
      if (active !== undefined && !slotMatchesWinner) {
        await this.deactivatePlugin(pluginId);
      }
      if (!this.activePlugins.has(pluginId)) {
        try {
          await this.activatePlugin(found);
        } catch (err) {
          if (active !== undefined && !slotMatchesWinner) {
            const previous = findDiscoveredPlugin(this.db, pluginId, this.pluginOpts, {
              scope: active.scope,
              ...(active.scope === "project" && active.projectId !== null
                ? { project_id: active.projectId }
                : {}),
            });
            if (previous && pluginActivationEligible(previous)) {
              await this.activatePlugin(previous).catch((reactivateErr) => {
                logger.warn(
                  { err: reactivateErr, pluginId },
                  "fallback reactivation of the previous slot failed",
                );
              });
            }
          }
          throw err;
        }
      }
      return;
    }
    await this.deactivatePlugin(pluginId);
  }

  // Sync every discovered executable plugin (startup + crash recovery).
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

  // Hot reload: deactivate, re-import the ESM entry with a fresh cache buster, re-activate.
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
    const resolved = this.secrets.resolveSecret(this.db, params.pluginId, def, {
      scope: this.activePlugins.get(params.pluginId)?.scope,
    });
    return { value: resolved.value };
  }

  private handleSdkSettingsGet(params: SdkSettingsGetParams): { value: unknown } {
    const manifest = this.pluginManifestOrThrow(params.pluginId);
    const def = this.settingDefs(manifest).find((d) => d.key === params.key);
    if (!def) return { value: undefined };
    if (def.type === "secret") {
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
    prefixes.push(
      ...this.secrets.networkGrantedSettingPrefixes(this.db, pluginId, this.settingDefs(manifest)),
    );
    return prefixes;
  }

  private async handleSdkHttpFetch(params: SdkHttpFetchParams): Promise<SdkHttpFetchResult> {
    const manifest = this.pluginManifestOrThrow(params.pluginId);
    let currentUrl: URL;
    try {
      currentUrl = new URL(params.url);
    } catch {
      throw makeErr(`PLUGIN_HTTP_URL_INVALID: 非法 URL：${params.url}`);
    }
    if (currentUrl.protocol !== "http:" && currentUrl.protocol !== "https:") {
      throw makeErr(`PLUGIN_HTTP_URL_INVALID: 仅允许 http(s) URL：${currentUrl.protocol}`);
    }
    let method = (params.method ?? "GET").toUpperCase();
    if (!ALLOWED_HTTP_METHODS.has(method)) {
      throw makeErr(`PLUGIN_HTTP_METHOD_INVALID: 不允许的 HTTP 方法：${method}`);
    }
    const allowed = this.allowedNetworkPrefixes(params.pluginId, manifest);
    const assertAllowed = (url: URL, isRedirect: boolean) => {
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw makeErr(`PLUGIN_HTTP_URL_INVALID: 仅允许 http(s) URL：${url.protocol}`);
      }
      if (!allowed.some((prefix) => urlMatchesPrefix(url.href, prefix))) {
        throw makeErr(
          `PLUGIN_PERMISSION_DENIED: ${isRedirect ? "重定向目标" : "目标"} ${url.origin} 不在插件声明的 network 权限内（${allowed.join("、") || "无"}）`,
        );
      }
    };
    assertAllowed(currentUrl, false);

    let headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(params.headers ?? {})) {
      if (typeof value === "string") headers[key] = value;
    }
    let body = params.body;
    const deadline = Date.now() + HTTP_FETCH_TIMEOUT_MS;
    let res: Response;

    for (let redirects = 0; ; redirects += 1) {
      const remainingMs = Math.max(1, deadline - Date.now());
      res = await fetch(currentUrl.href, {
        method,
        redirect: "manual",
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
        ...(body !== undefined && method !== "GET" && method !== "HEAD" ? { body } : {}),
        signal: AbortSignal.timeout(remainingMs),
      });
      if (!REDIRECT_STATUS_CODES.has(res.status)) break;
      const location = res.headers.get("location");
      if (!location) break;
      try {
        await res.body?.cancel();
      } catch { /* ignore */ }
      if (redirects >= HTTP_MAX_REDIRECTS) {
        throw makeErr(`PLUGIN_HTTP_REDIRECT_LIMIT: 重定向次数超过上限（${HTTP_MAX_REDIRECTS}）`);
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl.href);
      } catch {
        throw makeErr(`PLUGIN_HTTP_URL_INVALID: 重定向目标 URL 非法：${location}`);
      }
      assertAllowed(nextUrl, true);
      if (nextUrl.origin !== currentUrl.origin) {
        headers = stripCrossOriginHeaders(headers);
      }
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
        method = "GET";
        body = undefined;
        headers = stripBodyHeaders(headers);
      }
      currentUrl = nextUrl;
    }

    const bodyText = await readBoundedResponseText(res, HTTP_MAX_BODY_BYTES);
    const responseHeaders: Record<string, string> = {};
    res.headers.forEach((value, key) => {
      responseHeaders[key] = value;
    });
    return { status: res.status, ok: res.ok, headers: responseHeaders, bodyText };
  }

  // Stop all active plugin workers and clear runtime state while keeping the host reusable.
  async resetAll(): Promise<void> {
    if (this.disposed) return;
    for (const pluginId of [...this.activePlugins.keys()]) {
      this.unregisterPluginTools(pluginId);
      this.activePlugins.delete(pluginId);
    }
    this.crashStates.clear();
    const slots = [...this.workers.values()];
    this.workers.clear();
    await Promise.all(slots.map((slot) => this.killSlot(slot)));
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribeEvents();
    for (const pluginId of [...this.activePlugins.keys()]) {
      this.unregisterPluginTools(pluginId);
      this.activePlugins.delete(pluginId);
    }
    const slots = [...this.workers.values()];
    this.workers.clear();
    await Promise.all(slots.map((slot) => this.killSlot(slot)));
  }
}
