import { execFile, spawn, spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { splitModelEffort } from "@conflux/shared";
import type { CliModeOption, CliModelOption, CliProbeEntry, RuntimeId } from "@conflux/shared";
import { buildCliSpawnPlan, killWindowsProcessTree, type CliSpawnPlan } from "./cli-launch.js";
import type { DB } from "./db.js";
import { publishLiveEvent } from "./event-bus.js";
import { getRuntimeSettings } from "./runtime-env.js";
import { logger } from "../log.js";

const execFileAsync = promisify(execFile);

const MODEL_CATALOG: Record<RuntimeId, string[]> = {
  claude: ["claude-sonnet-4-6", "claude-opus-4-6", "claude-haiku-4-5"],
  codex: ["gpt-5.4", "gpt-5.3-codex", "o3"],
  antigravity: ["gemini-3.1-pro", "gemini-2.5-pro", "claude-sonnet-4-6"],
  acp: [],
};

const DEFAULT_RUNTIME_MODES: Record<RuntimeId, { defaultMode: string; modes: CliModeOption[] }> = {
  antigravity: {
    defaultMode: "default",
    modes: [
      { id: "default", name: "Default", description: "编辑和执行命令前询问" },
      { id: "accept-edits", name: "Accept Edits", description: "自动允许文件编辑" },
      { id: "auto", name: "Auto", description: "自动允许编辑与安全命令" },
      { id: "plan", name: "Plan", description: "先规划方案再执行" },
    ],
  },
  claude: {
    defaultMode: "default",
    modes: [
      { id: "default", name: "Default", description: "默认权限模式，敏感操作前询问" },
      { id: "acceptEdits", name: "Accept Edits", description: "自动允许文件编辑" },
      { id: "plan", name: "Plan", description: "只读规划模式，不直接修改代码" },
      { id: "auto", name: "Auto", description: "自动放行安全操作" },
      { id: "bypassPermissions", name: "Bypass", description: "跳过全部权限确认" },
    ],
  },
  codex: {
    defaultMode: "ask",
    modes: [
      { id: "ask", name: "Ask", description: "工作区写入，敏感操作询问" },
      { id: "auto", name: "Full Auto", description: "工作区沙箱内自动放行" },
      { id: "read-only", name: "Read-only", description: "只读分析 / 规划模式" },
      { id: "full-access", name: "Full Access", description: "完全访问权限，跳过审批" },
    ],
  },
  acp: {
    defaultMode: "default",
    modes: [
      { id: "default", name: "Default", description: "默认权限模式" },
      { id: "auto", name: "Auto", description: "自动放行" },
    ],
  },
};

const discoveredRuntimeModels = new Map<RuntimeId, string[]>();
const discoveredRuntimeModelOptions = new Map<RuntimeId, CliModelOption[]>();
const discoveredRuntimeDefaultModel = new Map<RuntimeId, string>();
const discoveredRuntimeDefaultEffort = new Map<RuntimeId, string>();
const discoveredRuntimeModes = new Map<RuntimeId, CliModeOption[]>();
const discoveredRuntimeDefaultMode = new Map<RuntimeId, string>();
const sdkModelProbeAt = new Map<RuntimeId, number>();
const inFlightSdkModelProbes = new Map<RuntimeId, Promise<void>>();
// Generation fence: bumped by clearCliProbeCache() so a probe that was in
// flight across an invalidation cannot repopulate the wiped state with
// results from the old binary path.
let probeEpoch = 0;
const SDK_MODEL_PROBE_TTL_MS = 10 * 60_000;
const SDK_MODEL_PROBE_TIMEOUT_MS = 8_000;

export interface ClaudeSdkModelItem {
  value?: string;
  id?: string;
  model?: string;
  displayName?: string;
  resolvedModel?: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: string[];
  contextWindow?: number;
  context_window?: number;
}

/**
 * Pick the context window a runtime advertised on one model row (camel/snake).
 * Never fabricates: anything but a positive finite number answers null.
 */
export function modelContextWindow(raw: { contextWindow?: unknown; context_window?: unknown }): number | null {
  for (const v of [raw?.contextWindow, raw?.context_window]) {
    if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
  }
  return null;
}

export interface ParsedSdkModels {
  models: string[];
  modelOptions: CliModelOption[];
  defaultModel: string | null;
  defaultEffort: string | null;
  modes?: CliModeOption[];
  defaultMode?: string | null;
}

export function parseClaudeSdkModelList(list: ClaudeSdkModelItem[]): ParsedSdkModels {
  let defaultModel: string | null = null;
  let defaultEffortLevels: string[] = [];
  const models: string[] = [];
  const modelOptions: CliModelOption[] = [];
  const seenLower = new Set<string>();
  for (const item of list) {
    const value = (item?.value ?? item?.id ?? item?.model ?? "").trim();
    const resolved = (item?.resolvedModel ?? "").trim();
    const efforts =
      item?.supportsEffort !== false && Array.isArray(item?.supportedEffortLevels)
        ? item.supportedEffortLevels.filter((e): e is string => typeof e === "string" && e.trim().length > 0)
        : [];
    if (value.toLowerCase() === "default") {
      if (resolved) defaultModel = resolved;
      if (efforts.length > 0) defaultEffortLevels = efforts;
      continue;
    }
    const label = resolved || value;
    if (!label) continue;
    const key = label.toLowerCase();
    if (seenLower.has(key)) continue;
    seenLower.add(key);
    models.push(label);
    const contextWindow = modelContextWindow(item);
    modelOptions.push({
      id: label,
      ...(!resolved && item?.displayName?.trim() ? { name: item.displayName.trim() } : {}),
      ...(efforts.length > 0 ? { efforts } : defaultEffortLevels.length > 0 ? { efforts: defaultEffortLevels } : {}),
      ...(contextWindow !== null ? { context_window: contextWindow } : {}),
    });
  }
  return { models, modelOptions, defaultModel, defaultEffort: null };
}

function shouldRunLiveSdkModelProbe(): boolean {
  if (process.env.CONFLUX_SKIP_SDK_MODEL_PROBE === "1") return false;
  if (process.env.NODE_ENV === "test") return false;
  if (process.execArgv.some((a) => a === "--test")) return false;
  if (process.argv.some((a) => a === "--test" || a.includes(".test."))) return false;
  return true;
}

// Unlaunchable executables refuse the probe with a null plan; the refusal
// must be observable, not just a silent "no models" — log once per path so
// repeated probe rounds do not spam.
const warnedUnlaunchable = new Set<string>();

function planCliLaunch(executable: string, args: string[]): CliSpawnPlan | null {
  const plan = buildCliSpawnPlan(executable, args);
  if (plan || warnedUnlaunchable.has(executable)) return plan;
  warnedUnlaunchable.add(executable);
  const reason = process.platform === "win32" && executable.trim().toLowerCase().endsWith(".ps1")
    ? "PowerShell scripts need a PowerShell host and are not probed"
    : "path carries cmd.exe metacharacters that cannot be quoted safely";
  logger.warn({ executable, reason }, "CLI executable cannot be launched — version/model probes return no data for it");
  return null;
}

/**
 * Spawn a CLI over stdio JSON-RPC and resolve the first response matching
 * `targetId`. Windows `.cmd`/`.bat` shims (and POSIX `.js` entries without
 * the exec bit) cannot be spawned bare — the launch is planned first (node
 * script, exe, or strictly quoted cmd.exe wrapper) so the probe never dies
 * of a silent `EINVAL`. Exported for regression tests.
 */
export function probeJsonRpcStdout(
  executable: string,
  args: string[],
  requests: Array<Record<string, unknown>>,
  targetId: number,
  timeoutMs = SDK_MODEL_PROBE_TIMEOUT_MS,
): Promise<Record<string, unknown> | null> {
  return new Promise((resolvePromise) => {
    const plan = planCliLaunch(executable, args);
    if (!plan) {
      resolvePromise(null);
      return;
    }
    let settled = false;
    const finish = (val: Record<string, unknown> | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // A cmd.exe wrapper only hosts the real CLI: tree-kill so the process
      // it launched cannot outlive the probe (answer or timeout). Only
      // while the wrapper is still alive — a dead wrapper's tree is already
      // unreachable, and its PID may have been recycled to an unrelated
      // process by now.
      if (
        plan.killTree &&
        child.pid &&
        child.exitCode === null &&
        child.signalCode === null
      ) {
        killWindowsProcessTree(child.pid);
      }
      try {
        child.kill();
      } catch {
        // ignore
      }
      resolvePromise(val);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(plan.command, plan.args, {
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
        ...(plan.verbatimArgs ? { windowsVerbatimArguments: true } : {}),
      });
    } catch {
      resolvePromise(null);
      return;
    }
    const timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref?.();
    let buf = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (parsed.id === targetId) {
            finish(parsed);
            return;
          }
        } catch {
          // ignore non-JSON output lines
        }
      }
    });
    child.stdout?.on("error", () => finish(null));
    // "close" (not "exit"): short-lived CLIs answer and exit immediately —
    // buffered stdout must flush before the probe gives up on them. The
    // unterminated tail can be the very answer we waited for (a CLI may
    // answer without a trailing newline), so parse it before settling.
    child.on("close", () => {
      const tail = buf.trim();
      if (tail) {
        try {
          const parsed = JSON.parse(tail) as Record<string, unknown>;
          if (parsed.id === targetId) {
            finish(parsed);
            return;
          }
        } catch {
          // incomplete/non-JSON tail — give up below
        }
      }
      finish(null);
    });
    child.on("error", () => finish(null));
    // EPIPE when the child exited before draining the request writes.
    child.stdin?.on("error", () => finish(null));
    try {
      for (const req of requests) {
        child.stdin?.write(`${JSON.stringify(req)}\n`);
      }
    } catch {
      finish(null);
    }
  });
}

/** One row of Codex `model/list` (`Model` in the app-server protocol schema). */
export interface CodexModelListEntry {
  id?: string;
  model?: string;
  slug?: string;
  displayName?: string;
  isDefault?: boolean;
  hidden?: boolean;
  defaultReasoningEffort?: string;
  supportedReasoningEfforts?: Array<{ reasoningEffort?: string } | string>;
  contextWindow?: number;
  context_window?: number;
}

/** Project Codex `model/list` rows onto models + per-model options. */
export function parseCodexModelList(raw: CodexModelListEntry[]): {
  models: string[];
  modelOptions: CliModelOption[];
  defaultModel: string | null;
  defaultEffort: string | null;
} {
  const models: string[] = [];
  const modelOptions: CliModelOption[] = [];
  let defaultModel: string | null = null;
  let defaultEffort: string | null = null;
  for (const item of raw) {
    if (item?.hidden) continue;
    const id = (item?.model ?? item?.id ?? item?.slug ?? "").trim();
    if (!id) continue;
    const efforts = Array.isArray(item.supportedReasoningEfforts)
      ? item.supportedReasoningEfforts
          .map((e) => (typeof e === "string" ? e : (e?.reasoningEffort ?? "")).trim())
          .filter(Boolean)
      : [];
    const itemDefaultEffort =
      typeof item.defaultReasoningEffort === "string" && item.defaultReasoningEffort.trim()
        ? item.defaultReasoningEffort.trim()
        : null;
    const contextWindow = modelContextWindow(item);
    models.push(id);
    modelOptions.push({
      id,
      ...(item.displayName?.trim() ? { name: item.displayName.trim() } : {}),
      ...(efforts.length > 0 ? { efforts } : {}),
      ...(itemDefaultEffort ? { default_effort: itemDefaultEffort } : {}),
      ...(contextWindow !== null ? { context_window: contextWindow } : {}),
    });
    if (item.isDefault && !defaultModel) {
      defaultModel = id;
      if (itemDefaultEffort) defaultEffort = itemDefaultEffort;
    }
  }
  return { models, modelOptions, defaultModel, defaultEffort };
}

async function probeCodexSdkModels(resolvedPath: string): Promise<ParsedSdkModels | null> {
  const resp = await probeJsonRpcStdout(
    resolvedPath,
    ["app-server"],
    [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { clientInfo: { name: "conflux", version: "0.4.0" }, capabilities: {} },
      },
      { jsonrpc: "2.0", id: 2, method: "model/list", params: {} },
    ],
    2,
  );
  const result = resp?.result as
    | { data?: CodexModelListEntry[]; models?: CodexModelListEntry[] }
    | undefined;
  const raw = Array.isArray(result?.data) ? result.data : Array.isArray(result?.models) ? result.models : [];
  const parsed = parseCodexModelList(raw);
  if (parsed.models.length === 0 && !parsed.defaultModel) return null;
  return parsed;
}

export function parseAcpSessionModels(result: Record<string, unknown> | undefined): ParsedSdkModels | null {
  if (!result) return null;
  const configOptions = result.configOptions as
    | Array<{
        id?: string;
        category?: string;
        currentValue?: string;
        options?: Array<{
          value?: string;
          name?: string;
          description?: string;
          contextWindow?: number;
          context_window?: number;
        }>;
      }>
    | undefined;
  const modesField = result.modes as
    | {
        currentModeId?: string;
        availableModes?: Array<{ id?: string; name?: string; description?: string }>;
      }
    | undefined;
  const modelsField = result.models as
    | {
        currentModelId?: string;
        availableModels?: Array<{
          modelId?: string;
          id?: string;
          name?: string;
          contextWindow?: number;
          context_window?: number;
        }>;
      }
    | undefined;

  const modeOpt = Array.isArray(configOptions)
    ? configOptions.find((o) => o?.id === "mode" || o?.category === "mode")
    : undefined;
  const parsedModes: CliModeOption[] = [];
  let parsedDefaultMode: string | null = null;
  if (modeOpt && Array.isArray(modeOpt.options) && modeOpt.options.length > 0) {
    if (typeof modeOpt.currentValue === "string" && modeOpt.currentValue.trim()) {
      parsedDefaultMode = modeOpt.currentValue.trim();
    }
    for (const opt of modeOpt.options) {
      const id = (opt?.value ?? "").trim();
      if (!id) continue;
      parsedModes.push({
        id,
        name: opt?.name?.trim() || id,
        ...(opt?.description?.trim() ? { description: opt.description.trim() } : {}),
      });
    }
  } else if (modesField && Array.isArray(modesField.availableModes) && modesField.availableModes.length > 0) {
    if (typeof modesField.currentModeId === "string" && modesField.currentModeId.trim()) {
      parsedDefaultMode = modesField.currentModeId.trim();
    }
    for (const m of modesField.availableModes) {
      const id = (m?.id ?? "").trim();
      if (!id) continue;
      parsedModes.push({
        id,
        name: m?.name?.trim() || id,
        ...(m?.description?.trim() ? { description: m.description.trim() } : {}),
      });
    }
  }

  const thoughtOpt = Array.isArray(configOptions)
    ? configOptions.find((o) => o?.id === "thought_level" || o?.category === "thought_level")
    : undefined;
  const globalEfforts = Array.isArray(thoughtOpt?.options)
    ? thoughtOpt.options.map((o) => (o?.value ?? "").trim()).filter(Boolean)
    : [];
  const defaultEffort =
    typeof thoughtOpt?.currentValue === "string" && thoughtOpt.currentValue.trim()
      ? thoughtOpt.currentValue.trim()
      : null;

  // Prefer structured `configOptions` (separate `model` + `thought_level`) over
  // the flat `models.availableModels` cartesian product (`model-low`, `model-high`, ...).
  const modelOpt = Array.isArray(configOptions)
    ? configOptions.find((o) => o?.id === "model" || o?.category === "model")
    : undefined;
  if (modelOpt && Array.isArray(modelOpt.options) && modelOpt.options.length > 0) {
    const flatIds = new Set(
      (modelsField?.availableModels ?? [])
        .map((m) => (m?.modelId ?? m?.id ?? "").trim())
        .filter(Boolean),
    );
    const models: string[] = [];
    const modelOptions: CliModelOption[] = [];
    for (const opt of modelOpt.options) {
      const id = (opt?.value ?? "").trim();
      if (!id) continue;
      models.push(id);
      // Narrow per-model efforts using `availableModels` when present (e.g.
      // `gemini-4-carbon` supports low/medium/high whereas `gemini-4-neon` also supports xhigh,
      // and orchestrator models don't take a thinking level).
      let perModelEfforts: string[] = [];
      if (flatIds.size > 0 && globalEfforts.length > 0) {
        const matched = globalEfforts.filter((lvl) => flatIds.has(`${id}-${lvl}`));
        if (matched.length > 0) {
          perModelEfforts = matched;
        } else if (!flatIds.has(id)) {
          perModelEfforts = globalEfforts;
        }
      } else if (globalEfforts.length > 0) {
        perModelEfforts = globalEfforts;
      }
      const configWindow = modelContextWindow(opt);
      modelOptions.push({
        id,
        ...(opt?.name?.trim() ? { name: opt.name.trim() } : {}),
        ...(perModelEfforts.length > 0 ? { efforts: perModelEfforts } : {}),
        ...(defaultEffort && perModelEfforts.includes(defaultEffort)
          ? { default_effort: defaultEffort }
          : {}),
        ...(configWindow !== null ? { context_window: configWindow } : {}),
      });
    }
    const defaultModel =
      typeof modelOpt.currentValue === "string" && modelOpt.currentValue.trim()
        ? modelOpt.currentValue.trim()
        : null;
    if (models.length > 0 || defaultModel) {
      return {
        models,
        modelOptions,
        defaultModel,
        defaultEffort,
        ...(parsedModes.length > 0 ? { modes: parsedModes } : {}),
        ...(parsedDefaultMode ? { defaultMode: parsedDefaultMode } : {}),
      };
    }
  }

  // Fallback for ACP agents that only expose `models.availableModels`.
  const models: string[] = [];
  const modelOptions: CliModelOption[] = [];
  let defaultModel: string | null = null;
  if (modelsField) {
    if (typeof modelsField.currentModelId === "string" && modelsField.currentModelId.trim()) {
      defaultModel = modelsField.currentModelId.trim();
    }
    if (Array.isArray(modelsField.availableModels)) {
      const seen = new Set<string>();
      for (const item of modelsField.availableModels) {
        const id = (item?.modelId ?? item?.id ?? "").trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        models.push(id);
        const itemWindow = modelContextWindow(item);
        modelOptions.push({
          id,
          ...(item?.name?.trim() ? { name: item.name.trim() } : {}),
          ...(itemWindow !== null ? { context_window: itemWindow } : {}),
        });
      }
    }
  }
  if (models.length === 0 && !defaultModel) return null;
  return {
    models,
    modelOptions,
    defaultModel,
    defaultEffort,
    ...(parsedModes.length > 0 ? { modes: parsedModes } : {}),
    ...(parsedDefaultMode ? { defaultMode: parsedDefaultMode } : {}),
  };
}

async function probeAcpSdkModels(
  runtime: "antigravity" | "acp",
  resolvedPath: string,
): Promise<ParsedSdkModels | null> {
  const args = runtime === "antigravity" ? ["acp"] : [];
  const resp = await probeJsonRpcStdout(
    resolvedPath,
    args,
    [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: 1,
          clientInfo: { name: "conflux", version: "0.4.0" },
          clientCapabilities: {},
        },
      },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "session/new",
        params: { cwd: process.cwd(), mcpServers: [] },
      },
    ],
    2,
  );
  return parseAcpSessionModels(resp?.result as Record<string, unknown> | undefined);
}

async function probeClaudeSdkModels(executable?: string): Promise<ParsedSdkModels | null> {
  let q: { supportedModels?: () => Promise<ClaudeSdkModelItem[]>; close?: () => void } | null = null;
  try {
    const mod = await import("@anthropic-ai/claude-agent-sdk");
    const queryFn = mod.query as unknown as (params: {
      prompt: AsyncIterable<unknown>;
      options: Record<string, unknown>;
    }) => { supportedModels?: () => Promise<ClaudeSdkModelItem[]>; close?: () => void };
    if (typeof queryFn !== "function") return null;
    const neverPrompt: AsyncIterable<unknown> = {
      [Symbol.asyncIterator]() {
        return { next: () => new Promise<IteratorResult<unknown>>(() => {}) };
      },
    };
    q = queryFn({
      prompt: neverPrompt,
      options: {
        cwd: process.cwd(),
        settingSources: ["user", "project", "local"],
        ...(executable ? { pathToClaudeCodeExecutable: executable } : {}),
      },
    });
    if (typeof q?.supportedModels !== "function") return null;
    const list = await Promise.race([
      q.supportedModels(),
      new Promise<null>((resolvePromise) => {
        const t = setTimeout(() => resolvePromise(null), SDK_MODEL_PROBE_TIMEOUT_MS);
        t.unref?.();
      }),
    ]);
    if (!Array.isArray(list)) return null;
    const parsed = parseClaudeSdkModelList(list);
    if (parsed.models.length === 0 && !parsed.defaultModel) return null;
    return parsed;
  } catch {
    return null;
  } finally {
    try {
      q?.close?.();
    } catch {
      // ignore
    }
  }
}

function triggerBackgroundSdkModelProbes(entries: CliProbeEntry[], force = false): void {
  if (!shouldRunLiveSdkModelProbe()) return;
  const now = Date.now();
  for (const entry of entries) {
    if (!entry.available || !entry.resolved_path) continue;
    const runtime = entry.runtime;
    if (!force && sdkModelProbeAt.has(runtime) && now - (sdkModelProbeAt.get(runtime) ?? 0) < SDK_MODEL_PROBE_TTL_MS) {
      continue;
    }
    if (inFlightSdkModelProbes.has(runtime)) continue;
    const resolvedPath = entry.resolved_path;
    const epoch = probeEpoch;
    const task = (async () => {
      try {
        let result: ParsedSdkModels | null = null;
        if (runtime === "codex") {
          result = await probeCodexSdkModels(resolvedPath);
        } else if (runtime === "antigravity" || runtime === "acp") {
          result = await probeAcpSdkModels(runtime, resolvedPath);
        } else if (runtime === "claude") {
          result = await probeClaudeSdkModels(resolvedPath);
        }
        commitSdkProbeResult(runtime, epoch, result);
      } catch {
        // Non-fatal: static fallback remains intact.
      } finally {
        // When a clearCliProbeCache() intervened the map was already wiped
        // (and a newer probe may have re-registered) — leave it alone;
        // otherwise no other task could have registered for this runtime,
        // so the entry is necessarily ours.
        if (epoch === probeEpoch) inFlightSdkModelProbes.delete(runtime);
      }
    })();
    inFlightSdkModelProbes.set(runtime, task);
  }
}

function commitSdkProbeResult(
  runtime: RuntimeId,
  epoch: number,
  result: ParsedSdkModels | null,
): void {
  // A probe that was in flight across a clearCliProbeCache() must not
  // repopulate maps or timestamps the clear just wiped — its results come
  // from whatever binary was configured before the invalidation.
  if (epoch !== probeEpoch) return;
  sdkModelProbeAt.set(runtime, Date.now());
  if (
    result &&
    (result.models.length > 0 ||
      result.defaultModel ||
      result.defaultEffort ||
      (result.modes?.length ?? 0) > 0)
  ) {
    recordDiscoveredRuntimeModels(
      runtime,
      result.models,
      result.defaultModel,
      result.modelOptions,
      result.defaultEffort,
      result.modes,
      result.defaultMode,
    );
    publishLiveEvent({
      type: "project.updated",
      payload: { action: "cli_models_discovered", runtime },
    });
  }
}

export function recordDiscoveredRuntimeModels(
  runtime: RuntimeId,
  models: string[],
  defaultModel?: string | null,
  modelOptions?: CliModelOption[],
  defaultEffort?: string | null,
  modes?: CliModeOption[],
  defaultMode?: string | null,
): void {
  const cleaned = [...new Set(models.map((m) => m.trim()).filter(Boolean))];
  if (cleaned.length > 0) {
    discoveredRuntimeModels.set(runtime, cleaned);
  }
  if (Array.isArray(modelOptions) && modelOptions.length > 0) {
    discoveredRuntimeModelOptions.set(runtime, modelOptions);
  }
  if (defaultModel && defaultModel.trim()) {
    discoveredRuntimeDefaultModel.set(runtime, defaultModel.trim());
  }
  if (defaultEffort && defaultEffort.trim()) {
    discoveredRuntimeDefaultEffort.set(runtime, defaultEffort.trim());
  }
  if (Array.isArray(modes) && modes.length > 0) {
    discoveredRuntimeModes.set(runtime, modes);
  }
  if (defaultMode && defaultMode.trim()) {
    discoveredRuntimeDefaultMode.set(runtime, defaultMode.trim());
  }
  if (cachedProbes) {
    cachedProbes = {
      ...cachedProbes,
      entries: cachedProbes.entries.map((entry) =>
        entry.runtime === runtime
          ? {
              ...entry,
              models: getSameSeriesModels(runtime),
              model_options: getDiscoveredModelOptions(runtime),
              default_model: getDiscoveredDefaultModel(runtime),
              default_effort: getDiscoveredDefaultEffort(runtime),
              modes: getRuntimeModes(runtime),
              default_mode: getRuntimeDefaultMode(runtime),
            }
          : entry,
      ),
    };
  }
}

export function getDiscoveredDefaultModel(runtime: RuntimeId): string | null {
  return discoveredRuntimeDefaultModel.get(runtime) ?? null;
}

export function getDiscoveredDefaultEffort(runtime: RuntimeId): string | null {
  return discoveredRuntimeDefaultEffort.get(runtime) ?? null;
}

export function getDiscoveredModelOptions(runtime: RuntimeId): CliModelOption[] | undefined {
  return discoveredRuntimeModelOptions.get(runtime);
}

/**
 * Context window the runtime itself advertised for one model (matched by the
 * base id — `splitModelEffort` strips the `@effort` suffix first). Null when
 * nothing was discovered for that model: callers keep their own fallback.
 */
export function getDiscoveredModelContextWindow(
  runtime: RuntimeId,
  model: string | null | undefined,
): number | null {
  const base = splitModelEffort(model).model.trim().toLowerCase();
  if (!base) return null;
  const options = discoveredRuntimeModelOptions.get(runtime);
  if (!options || options.length === 0) return null;
  for (const opt of options) {
    if (opt?.id?.trim().toLowerCase() !== base) continue;
    const window = opt.context_window;
    return typeof window === "number" && Number.isFinite(window) && window > 0 ? window : null;
  }
  return null;
}

export function getRuntimeModes(runtime: RuntimeId): CliModeOption[] {
  const live = discoveredRuntimeModes.get(runtime);
  if (live && live.length > 0) return live;
  return DEFAULT_RUNTIME_MODES[runtime]?.modes ?? DEFAULT_RUNTIME_MODES.acp.modes;
}

export function getRuntimeDefaultMode(runtime: RuntimeId): string {
  return (
    discoveredRuntimeDefaultMode.get(runtime) ??
    DEFAULT_RUNTIME_MODES[runtime]?.defaultMode ??
    "default"
  );
}

const LABELS: Record<RuntimeId, string> = {
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  acp: "自定义 ACP",
};

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

export function resolveExecutableOnPath(command: string): string | null {
  const trimmed = command.trim();
  if (!trimmed) return null;
  if (/[\\/]/.test(trimmed)) {
    const abs = resolve(trimmed);
    if (isFile(abs)) return abs;
    if (process.platform === "win32") {
      // Only extensions we can actually launch — a `.ps1` hit would report
      // the CLI as available while every version/model probe silently fails.
      for (const ext of [".exe", ".cmd", ".bat"]) {
        if (isFile(`${abs}${ext}`)) return `${abs}${ext}`;
      }
    }
    return null;
  }
  const dirs = (process.env.PATH ?? "").split(process.platform === "win32" ? ";" : ":");
  const exts =
    process.platform === "win32"
      ? [".exe", ".cmd", ".bat", ".com"]
      : [""];
  for (const dir of dirs) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = resolve(dir, `${trimmed}${ext}`);
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

/** First non-empty trimmed stdout line, capped for display — the `--version` answer. */
function firstNonEmptyLine(stdout: string | null): string | null {
  const first = (stdout ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  return first ? first.slice(0, 120) : null;
}

function readCliVersion(resolvedPath: string): string | null {
  try {
    // npm shims resolve to `node <script> --version` (timeout kills the
    // node process directly); only unparseable batch files fall back to the
    // quoted cmd.exe wrapper, whose grandchild a spawn timeout cannot
    // reach — accepted for this rare path since `--version` answers or
    // exits promptly. The async twin below shares this caveat.
    const plan = planCliLaunch(resolvedPath, ["--version"]);
    if (!plan) return null;
    const res = spawnSync(plan.command, plan.args, {
      encoding: "utf8",
      timeout: 8000,
      windowsHide: true,
      ...(plan.verbatimArgs ? { windowsVerbatimArguments: true } : {}),
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (res.status !== 0) return null;
    return firstNonEmptyLine(res.stdout);
  } catch {
    return null;
  }
}

async function readCliVersionAsync(resolvedPath: string): Promise<string | null> {
  try {
    const plan = planCliLaunch(resolvedPath, ["--version"]);
    if (!plan) return null;
    const { stdout } = await execFileAsync(plan.command, plan.args, {
      encoding: "utf8",
      timeout: 8000,
      windowsHide: true,
      ...(plan.verbatimArgs ? { windowsVerbatimArguments: true } : {}),
      shell: false,
    });
    return firstNonEmptyLine(stdout);
  } catch {
    return null;
  }
}

let cachedProbes: { at: number; entries: CliProbeEntry[] } | null = null;
let inFlightProbe: Promise<CliProbeEntry[]> | null = null;
// Installed CLI binaries and versions rarely change mid-session; 10 minutes
// avoids running `--version` subprocesses repeatedly (manual refresh & settings
// save still invalidate at once — clearCliProbeCache covers this cache, the
// SDK model probe timestamps, and the discovered model/mode state together).
const PROBE_TTL_MS = 10 * 60_000;

/**
 * Non-blocking parallel CLI probe: runs `--version` checks concurrently via
 * async `execFile` with single-flight coalescing so `/workspace/tree` never
 * blocks the HTTP event loop for >1s on cold startup.
 */
export async function probeLocalClisAsync(
  db?: DB,
  opts: { force?: boolean } = {},
): Promise<CliProbeEntry[]> {
  if (!opts.force && cachedProbes && Date.now() - cachedProbes.at < PROBE_TTL_MS) {
    return cachedProbes.entries;
  }
  if (!opts.force && inFlightProbe) {
    return inFlightProbe;
  }
  const run = (async (): Promise<CliProbeEntry[]> => {
    const epoch = probeEpoch;
    const settings = db ? getRuntimeSettings(db) : null;
    const specs: Array<{ runtime: RuntimeId; executable: string }> = [
      { runtime: "antigravity", executable: process.env.ANTIGRAVITY_PATH || settings?.antigravity_path || "agy" },
      { runtime: "claude", executable: process.env.CLAUDE_PATH || settings?.claude_path || "claude" },
      { runtime: "codex", executable: process.env.CODEX_PATH || settings?.codex_path || "codex" },
      { runtime: "acp", executable: process.env.ACP_AGENT_PATH?.trim() || settings?.acp_path?.trim() || "" },
    ];

    const resolvedList = specs.map(({ runtime, executable }) => {
      const resolved = !executable
        ? null
        : existsSync(executable) && isFile(executable)
          ? resolve(executable)
          : resolveExecutableOnPath(executable);
      return { runtime, executable, resolved };
    });

    const uniquePaths = [...new Set(resolvedList.map((r) => r.resolved).filter((p): p is string => Boolean(p)))];
    const versions = new Map<string, string | null>();
    await Promise.all(
      uniquePaths.map(async (p) => {
        versions.set(p, await readCliVersionAsync(p));
      }),
    );

    const entries: CliProbeEntry[] = resolvedList.map(({ runtime, executable, resolved }) => ({
      runtime,
      label: LABELS[runtime],
      executable,
      resolved_path: resolved,
      available: resolved !== null,
      version: resolved ? (versions.get(resolved) ?? null) : null,
      models: getSameSeriesModels(runtime),
      model_options: getDiscoveredModelOptions(runtime),
      default_model: getDiscoveredDefaultModel(runtime),
      default_effort: getDiscoveredDefaultEffort(runtime),
      modes: getRuntimeModes(runtime),
      default_mode: getRuntimeDefaultMode(runtime),
      supports_steer: true,
    }));

    // A settings save / reset-all during this probe bumped the generation:
    // these entries reflect pre-invalidation executable paths, so neither
    // cache them nor spawn SDK probes against them — the next call
    // re-probes fresh.
    if (epoch === probeEpoch) {
      cachedProbes = { at: Date.now(), entries };
      triggerBackgroundSdkModelProbes(entries, opts.force);
    }
    return entries;
  })();

  inFlightProbe = run;
  try {
    return await run;
  } finally {
    if (inFlightProbe === run) inFlightProbe = null;
  }
}

export function probeLocalClis(db?: DB, opts: { force?: boolean } = {}): CliProbeEntry[] {
  if (!opts.force && cachedProbes && Date.now() - cachedProbes.at < PROBE_TTL_MS) {
    return cachedProbes.entries;
  }
  // Mirrors the async run's epoch fence: correct today only because this
  // function never awaits, and the guard keeps it correct if that changes.
  const epoch = probeEpoch;
  const settings = db ? getRuntimeSettings(db) : null;
  const specs: Array<{ runtime: RuntimeId; executable: string }> = [
    { runtime: "antigravity", executable: process.env.ANTIGRAVITY_PATH || settings?.antigravity_path || "agy" },
    { runtime: "claude", executable: process.env.CLAUDE_PATH || settings?.claude_path || "claude" },
    { runtime: "codex", executable: process.env.CODEX_PATH || settings?.codex_path || "codex" },
    { runtime: "acp", executable: process.env.ACP_AGENT_PATH?.trim() || settings?.acp_path?.trim() || "" },
  ];

  const versionCache = new Map<string, string | null>();
  const entries: CliProbeEntry[] = specs.map(({ runtime, executable }) => {
    const resolved = !executable
      ? null
      : existsSync(executable) && isFile(executable)
        ? resolve(executable)
        : resolveExecutableOnPath(executable);
    let version: string | null = null;
    if (resolved) {
      if (versionCache.has(resolved)) {
        version = versionCache.get(resolved) ?? null;
      } else {
        version = readCliVersion(resolved);
        versionCache.set(resolved, version);
      }
    }
    return {
      runtime,
      label: LABELS[runtime],
      executable,
      available: resolved !== null,
      resolved_path: resolved,
      version,
      models: getSameSeriesModels(runtime),
      model_options: getDiscoveredModelOptions(runtime),
      default_model: getDiscoveredDefaultModel(runtime),
      default_effort: getDiscoveredDefaultEffort(runtime),
      modes: getRuntimeModes(runtime),
      default_mode: getRuntimeDefaultMode(runtime),
      supports_steer: true,
    };
  });

  if (epoch === probeEpoch) {
    cachedProbes = { at: Date.now(), entries };
  }
  return entries;
}

/**
 * Invalidate cached CLI probe results. Always drops the `--version` entry
 * cache and the SDK model-probe timestamps, so the next probe re-runs at
 * once — a settings save must never keep serving entries from the old
 * binary path for another 10 minutes. `clearModels` (default) also wipes
 * the discovered models/modes so deleted or repointed CLIs cannot leak
 * stale state, and the generation bump fences out any SDK probe still in
 * flight from repopulating what was just cleared.
 */
export function clearCliProbeCache(options: { clearModels?: boolean } = {}): void {
  const clearModels = options.clearModels !== false;
  probeEpoch += 1;
  cachedProbes = null;
  inFlightProbe = null;
  sdkModelProbeAt.clear();
  inFlightSdkModelProbes.clear();
  if (clearModels) {
    discoveredRuntimeModels.clear();
    discoveredRuntimeModelOptions.clear();
    discoveredRuntimeDefaultModel.clear();
    discoveredRuntimeDefaultEffort.clear();
    discoveredRuntimeModes.clear();
    discoveredRuntimeDefaultMode.clear();
  }
}

/**
 * Test-only access to SDK model-probe bookkeeping. Production writes go
 * through background probes (disabled under the test runner), so regression
 * tests seed and inspect this state directly to prove clearCliProbeCache
 * invalidates it.
 */
export const sdkModelProbeTestHooks = {
  markProbed: (runtime: RuntimeId): void => {
    sdkModelProbeAt.set(runtime, Date.now());
  },
  probeAt: (runtime: RuntimeId): number | null => sdkModelProbeAt.get(runtime) ?? null,
  epoch: (): number => probeEpoch,
  commitSdkProbeResult,
  cachedProbeAt: (): number | null => cachedProbes?.at ?? null,
};

export function getSameSeriesModels(runtime: RuntimeId): string[] {
  const live = discoveredRuntimeModels.get(runtime);
  if (live && live.length > 0) return live;
  return MODEL_CATALOG[runtime] ?? [];
}
