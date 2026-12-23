import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  RuntimeAgentDefinition,
  RuntimeId,
  RuntimeSettings,
  ThinkingDisplayMode,
  ThreadSdkConfig,
} from "@conflux/shared";
import type { DB } from "./db.js";

const SETTINGS_KEY = "runtime_settings";

/**
 * Guardrail numeric bounds — the server-side source of truth.
 * `apps/web/src/components/SettingsView.tsx` mirrors these constants for its
 * input min/max and clamping; a server test pins the two copies together.
 */
export const MIN_AUTONOMOUS_HOPS = 1;
export const MAX_AUTONOMOUS_HOPS = 20;
export const MIN_PAIR_COOLDOWN_MS = 0;
export const MAX_PAIR_COOLDOWN_MS = 60_000;

export const DEFAULT_RUNTIME_SETTINGS: RuntimeSettings = {
  claude_path: "claude",
  codex_path: "codex",
  antigravity_path: "agy",
  acp_path: "",
  mica_path: "mica",
  max_autonomous_hops: 5,
  pair_cooldown_ms: 2000,
};

export function getSetting(db: DB, key: string): string | null {
  const row = db.prepare(`SELECT value FROM app_settings WHERE key = ?`).get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

export function setSetting(db: DB, key: string, value: string): void {
  db.prepare(
    `INSERT INTO app_settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(key, value);
}

/** Stored hops values must already be integers inside the guardrail bounds. */
function isValidHops(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_AUTONOMOUS_HOPS &&
    value <= MAX_AUTONOMOUS_HOPS
  );
}

/** Stored cooldown values may be any finite number in range (floored on commit). */
function isValidCooldown(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= MIN_PAIR_COOLDOWN_MS &&
    value <= MAX_PAIR_COOLDOWN_MS
  );
}

/**
 * A present-but-invalid guardrail number in a save patch is a caller error,
 * not a silent fallback to the previous value: without this check a client
 * saving 30 hops would read back the old setting with zero explanation.
 */
function rejectInvalidGuardrailPatch(patch: Partial<RuntimeSettings>): void {
  const hops = patch.max_autonomous_hops;
  if (hops !== undefined && hops !== null && !isValidHops(hops)) {
    throw Object.assign(
      new Error(`最大互调跳数需为 ${MIN_AUTONOMOUS_HOPS}-${MAX_AUTONOMOUS_HOPS} 之间的整数`),
      { statusCode: 400 },
    );
  }
  const cooldown = patch.pair_cooldown_ms;
  if (cooldown !== undefined && cooldown !== null && !isValidCooldown(cooldown)) {
    throw Object.assign(
      new Error(`互调冷却需为 ${MIN_PAIR_COOLDOWN_MS}-${MAX_PAIR_COOLDOWN_MS} 之间的毫秒数`),
      { statusCode: 400 },
    );
  }
}

export function getRuntimeSettings(db: DB): RuntimeSettings {
  const raw = getSetting(db, SETTINGS_KEY);
  if (!raw) return { ...DEFAULT_RUNTIME_SETTINGS };
  try {
    const parsed = JSON.parse(raw) as Partial<RuntimeSettings>;
    return {
      claude_path: parsed.claude_path?.trim() || DEFAULT_RUNTIME_SETTINGS.claude_path,
      codex_path: parsed.codex_path?.trim() || DEFAULT_RUNTIME_SETTINGS.codex_path,
      antigravity_path: parsed.antigravity_path?.trim() || DEFAULT_RUNTIME_SETTINGS.antigravity_path,
      acp_path: typeof parsed.acp_path === "string" ? parsed.acp_path.trim() : DEFAULT_RUNTIME_SETTINGS.acp_path,
      mica_path: parsed.mica_path?.trim() || DEFAULT_RUNTIME_SETTINGS.mica_path,
      max_autonomous_hops: isValidHops(parsed.max_autonomous_hops)
        ? parsed.max_autonomous_hops
        : DEFAULT_RUNTIME_SETTINGS.max_autonomous_hops,
      pair_cooldown_ms: isValidCooldown(parsed.pair_cooldown_ms)
        ? Math.floor(parsed.pair_cooldown_ms)
        : DEFAULT_RUNTIME_SETTINGS.pair_cooldown_ms,
    };
  } catch {
    return { ...DEFAULT_RUNTIME_SETTINGS };
  }
}

export function saveRuntimeSettings(
  db: DB,
  patch: Partial<RuntimeSettings>,
): RuntimeSettings {
  rejectInvalidGuardrailPatch(patch);
  const cur = getRuntimeSettings(db);
  const next: RuntimeSettings = {
    claude_path:
      typeof patch.claude_path === "string"
        ? patch.claude_path.trim() || DEFAULT_RUNTIME_SETTINGS.claude_path
        : cur.claude_path,
    codex_path:
      typeof patch.codex_path === "string"
        ? patch.codex_path.trim() || DEFAULT_RUNTIME_SETTINGS.codex_path
        : cur.codex_path,
    antigravity_path:
      typeof patch.antigravity_path === "string"
        ? patch.antigravity_path.trim() || DEFAULT_RUNTIME_SETTINGS.antigravity_path
        : cur.antigravity_path,
    acp_path:
      typeof patch.acp_path === "string"
        ? patch.acp_path.trim()
        : cur.acp_path,
    mica_path:
      typeof patch.mica_path === "string"
        ? patch.mica_path.trim() || DEFAULT_RUNTIME_SETTINGS.mica_path
        : cur.mica_path,
    max_autonomous_hops: isValidHops(patch.max_autonomous_hops)
      ? patch.max_autonomous_hops
      : cur.max_autonomous_hops,
    pair_cooldown_ms: isValidCooldown(patch.pair_cooldown_ms)
      ? Math.floor(patch.pair_cooldown_ms)
      : cur.pair_cooldown_ms,
  };
  setSetting(db, SETTINGS_KEY, JSON.stringify(next));
  return next;
}

export function resolveRuntimeExecutable(db: DB, runtime: RuntimeId): string {
  const settings = getRuntimeSettings(db);
  switch (runtime) {
    case "claude":
      return process.env.CLAUDE_PATH || settings.claude_path || "claude";
    case "codex":
      return process.env.CODEX_PATH || settings.codex_path || "codex";
    case "antigravity":
      return process.env.ANTIGRAVITY_PATH || settings.antigravity_path || "agy";
    case "acp": {
      const custom = process.env.ACP_AGENT_PATH?.trim() || settings.acp_path.trim();
      if (!custom) {
        throw Object.assign(new Error("请先在设置中配置自定义 ACP CLI 路径，或直接使用 Antigravity (agy)"), {
          statusCode: 400,
        });
      }
      return custom;
    }
  }
}

/** Resolve the Mica CLI to invoke; env override wins so tests can pin a shim. */
export function resolveMicaExecutable(db: DB): string {
  const settings = getRuntimeSettings(db);
  return process.env.MICA_PATH?.trim() || settings.mica_path || "mica";
}

/** Strip host-specific vars that cause nested CLI collisions (e.g. CLAUDECODE). */
export function cleanSpawnEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

export interface ThreadLaunchSpec {
  id: string;
  name: string;
  runtime: RuntimeId;
  workdir: string;
  model: string | null;
  instructions: string | null;
  extra_env: string | null;
  /** Session approval/permission mode forwarded on launch (Claude `permissionMode`, Codex `approvalPolicy`). */
  approval_mode?: string | null;
  /** Main agent to run as (Claude `options.agent`, Antigravity `agy acp --agent`). */
  agent?: string | null;
  /** Extra subagent definitions for the runtime (Claude `options.agents`). */
  agents?: Record<string, RuntimeAgentDefinition> | null;
  /** Session guardrails (Claude `options.maxBudgetUsd` / `maxTurns` / `fallbackModel`). */
  max_budget_usd?: number | null;
  max_turns?: number | null;
  fallback_model?: string | null;
  /** Thinking display mode requested at launch (Claude `options.thinking.display`). */
  thinking_display?: ThinkingDisplayMode | null;
  /** Extra workspace directories (Claude `options.additionalDirectories`, ACP `--add-dir`). */
  additional_directories?: string[] | null;
  /** Runtime-level sandboxing (Claude `options.sandbox.enabled`, ACP `--sandbox`). */
  sandbox_enabled?: boolean;
  /** JSON Schema constraining final output (Claude `options.outputFormat`, Codex `turn/start.outputSchema`). */
  output_schema?: Record<string, unknown> | null;
  /** Optional runtime-specific SDK configuration (betas, tool allow/deny lists, task budget, etc.). */
  sdk_config?: ThreadSdkConfig | null;
}

export function buildThreadEnv(
  spec: ThreadLaunchSpec,
  baseEnv: NodeJS.ProcessEnv = cleanSpawnEnv(),
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  if (spec.extra_env) {
    try {
      const parsed = JSON.parse(spec.extra_env) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "string") env[k] = v;
        }
      }
    } catch {
      // ignore malformed extra_env JSON
    }
  }
  env.CONFLUX_SESSION_ID = spec.id;
  env.CONFLUX_THREAD_ID = spec.id;
  env.CONFLUX_AGENT_RUNTIME = spec.runtime;
  return env;
}

function defaultServerEntry(): string {
  const parentDistEntry = resolve(__dirname, "../index.js");
  if (existsSync(parentDistEntry)) return parentDistEntry;
  const bundledDistEntry = resolve(__dirname, "index.js");
  if (existsSync(bundledDistEntry)) return bundledDistEntry;
  return resolve(__dirname, "../index.ts");
}

/** Build a pinned MCP server launch command bound strictly to one Conflux dataDir. */
export function pinnedMcpLaunch(dataDir: string): {
  command: string;
  args: string[];
  env?: Record<string, string>;
} {
  const entry = defaultServerEntry();
  return {
    command: process.execPath,
    args: [
      ...(entry.endsWith(".ts") ? ["--import", pathToFileURL(require.resolve("tsx")).href] : []),
      entry,
      "--data-dir",
      dataDir,
      "mcp",
    ],
    ...(process.versions.electron ? { env: { ELECTRON_RUN_AS_NODE: "1" } } : {}),
  };
}

/** Write an idempotent Claude `--mcp-config` file bound to this server's database. */
export function ensureClaudeMcpConfig(
  dataDir: string,
  threadId?: string,
  launch = pinnedMcpLaunch(dataDir),
): string {
  mkdirSync(dataDir, { recursive: true });
  const suffix = threadId ? `-${threadId.slice(0, 8)}` : "";
  const filePath = join(dataDir, `managed-mcp${suffix}.json`);
  const env = {
    ...(launch.env ?? {}),
    CONFLUX_HOME: dataDir,
    ...(threadId ? { CONFLUX_SESSION_ID: threadId, CONFLUX_THREAD_ID: threadId } : {}),
  };
  writeFileSync(
    filePath,
    JSON.stringify({
      mcpServers: {
        conflux: {
          command: launch.command,
          args: launch.args,
          env,
        },
      },
    }),
    "utf8",
  );
  return filePath;
}

/** Build Codex `-c` overrides pinning the mounted Conflux MCP server to this database. */
export function buildCodexManagedMcpArgs(env: NodeJS.ProcessEnv, db: DB): string[] {
  if (!db.name || db.name === ":memory:") return [];
  const dataDir = dirname(db.name);
  const literal = (value: string) => (value.includes("'") ? `'''${value}'''` : `'${value}'`);
  const launch = pinnedMcpLaunch(dataDir);
  const args: string[] = [
    "-c",
    `mcp_servers.conflux.command=${literal(launch.command)}`,
    "-c",
    `mcp_servers.conflux.args=[${launch.args.map(literal).join(",")}]`,
    "-c",
    `mcp_servers.conflux.env.CONFLUX_HOME=${literal(dataDir)}`,
  ];
  for (const key of ["CONFLUX_SESSION_ID", "CONFLUX_THREAD_ID", "CONFLUX_AGENT_RUNTIME"]) {
    if (env[key]) {
      args.push("-c", `mcp_servers.conflux.env.${key}=${literal(env[key]!)}`);
    }
  }
  if (process.versions.electron) {
    args.push("-c", "mcp_servers.conflux.env.ELECTRON_RUN_AS_NODE='1'");
  }
  return args;
}
