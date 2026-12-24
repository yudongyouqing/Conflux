import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type {
  AgentThread,
  RuntimeId,
  RuntimeMcpServerStatus,
  ThreadContextUsage,
  ThreadRateLimitInfo,
} from "@conflux/shared";
import { splitModelEffort } from "@conflux/shared";
import { getDiscoveredModelContextWindow } from "../cli-probe.js";
import { rateLimitFromClaudeEvent } from "../managed-claude/usage.js";
import { normalizeCodexRateLimitSnapshot } from "../managed-codex/rate-limits.js";

const TAIL_READ_BYTES = 256 * 1024;
const MAX_CONFIG_FILE_BYTES = 2 * 1024 * 1024;

type Rec = Record<string, unknown>;

export interface OfflineTelemetryOptions {
  /** Override user home directory (used by tests to isolate from host configs). */
  homeDir?: string | null;
}

function isRec(v: unknown): v is Rec {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
}

/** Read at most the trailing `maxBytes` of a file without loading multi-MB transcripts into memory. */
function readTailLines(filePath: string, maxBytes = TAIL_READ_BYTES): string[] {
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size === 0) return [];
    const start = Math.max(0, st.size - maxBytes);
    const len = st.size - start;
    const buf = Buffer.allocUnsafe(len);
    const fd = openSync(filePath, "r");
    try {
      readSync(fd, buf, 0, len, start);
    } finally {
      closeSync(fd);
    }
    const text = buf.toString("utf8");
    const lines = text.split(/\r?\n/);
    // Drop possibly truncated first line when we sought into the middle of a file.
    if (start > 0 && lines.length > 0) lines.shift();
    return lines;
  } catch {
    return [];
  }
}

function readJsonFile(filePath: string): Rec | null {
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size === 0 || st.size > MAX_CONFIG_FILE_BYTES) return null;
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    return isRec(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readTextFile(filePath: string): string | null {
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size === 0 || st.size > MAX_CONFIG_FILE_BYTES) return null;
    return readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function resolveHome(opts?: OfflineTelemetryOptions): string {
  if (opts?.homeDir) return resolve(opts.homeDir);
  return resolve(homedir());
}

/** Encode a workspace path the same way Claude Code maps projects under `~/.claude/projects/`. */
function claudeProjectSlug(workdir: string): string {
  return resolve(workdir).replace(/[^a-zA-Z0-9]/g, "-");
}

function resolveTranscriptPath(thread: AgentThread, home: string): string | null {
  if (thread.transcript_path && existsSync(thread.transcript_path)) {
    return thread.transcript_path;
  }
  const sid = thread.provider_thread_id || thread.external_session_id;
  if (!sid) return null;

  if (thread.runtime === "claude") {
    const dir = thread.worktree_path || thread.workdir;
    if (dir) {
      const candidate = join(home, ".claude", "projects", claudeProjectSlug(dir), `${sid}.jsonl`);
      if (existsSync(candidate)) return candidate;
    }
  } else if (thread.runtime === "antigravity") {
    const candidate = join(home, ".gemini", "antigravity", "brain", sid, ".system_generated", "logs", "transcript.jsonl");
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function inferContextWindow(
  runtime: RuntimeId,
  model: string | null,
  betas?: string[],
  observedTokens = 0,
): number | null {
  const m = (model ?? "").toLowerCase();
  if (betas?.some((b) => b.includes("context-1m")) || m.includes("[1m]") || m.includes("1m")) {
    return 1_000_000;
  }
  // A window the runtime itself advertised for this model beats every guess;
  // occupancy beyond it still means the real window is larger (1M behind a
  // smaller advertised figure), so the escalation guard stays.
  const discovered = getDiscoveredModelContextWindow(runtime, model);
  if (discovered !== null) {
    return observedTokens > discovered ? 1_000_000 : discovered;
  }
  if (runtime === "claude") {
    // Models like Claude 1M beta or compatible 1M proxies (e.g. GLM-5) exceed 200K.
    if (observedTokens > 200_000) return 1_000_000;
    return 200_000;
  }
  if (runtime === "antigravity") {
    if (m.includes("claude")) return observedTokens > 200_000 ? 1_000_000 : 200_000;
    return 1_000_000;
  }
  if (runtime === "codex") {
    if (observedTokens > 272_000) return 1_000_000;
    if (m.includes("gpt-5") || m.includes("o3") || m.includes("o4") || m.includes("codex")) {
      return 272_000;
    }
    return 200_000;
  }
  return null;
}

function percentUsed(totalTokens: number, contextWindow: number | null): number | null {
  if (!contextWindow || contextWindow <= 0) return null;
  return Math.min(999, Math.round((totalTokens / contextWindow) * 1000) / 10);
}

/**
 * Freshest persisted Claude rate-limit record per window. Rate-limit events
 * land in the transcript as standalone rows without usage counters — often
 * older than the final usage row — so they are scanned independently of the
 * occupancy walk; the newest row per window bucket wins.
 */
function claudeTranscriptRateLimits(lines: string[]): ThreadRateLimitInfo[] {
  const limits: ThreadRateLimitInfo[] = [];
  const seen = new Set<string>();
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i]?.trim();
    if (!raw || raw[0] !== "{") continue;
    let obj: unknown;
    try {
      obj = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!isRec(obj)) continue;
    // Tolerate both persisted shapes: a `rate_limit_event` row wrapping the
    // payload under `rate_limit_info`, and the payload fields inlined on the
    // event row itself.
    const info = isRec(obj.rate_limit_info)
      ? rateLimitFromClaudeEvent(obj.rate_limit_info)
      : obj.type === "rate_limit_event"
        ? rateLimitFromClaudeEvent(obj)
        : null;
    if (!info || seen.has(info.rate_limit_type)) continue;
    seen.add(info.rate_limit_type);
    limits.push(info);
  }
  return limits;
}

function parseClaudeTranscriptUsage(
  lines: string[],
  thread: AgentThread,
): ThreadContextUsage | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i]?.trim();
    if (!raw || raw[0] !== "{") continue;
    let obj: unknown;
    try {
      obj = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!isRec(obj)) continue;
    const msg = isRec(obj.message) ? obj.message : null;
    const usageObj = msg && isRec(msg.usage) ? msg.usage : isRec(obj.usage) ? obj.usage : null;
    if (!usageObj) continue;

    const input = num(usageObj.input_tokens);
    const output = num(usageObj.output_tokens);
    const cacheRead = num(usageObj.cache_read_input_tokens);
    const cacheCreation = num(usageObj.cache_creation_input_tokens);
    if (
      input === undefined &&
      output === undefined &&
      cacheRead === undefined &&
      cacheCreation === undefined
    ) {
      continue;
    }
    const totalTokens = (input ?? 0) + (output ?? 0) + (cacheRead ?? 0) + (cacheCreation ?? 0);
    // All-zero placeholder rows are not real telemetry: keep scanning for the
    // latest row that actually consumed tokens.
    if (totalTokens === 0) continue;
    const model =
      str(msg?.model) ??
      str(obj.model) ??
      (thread.model ? splitModelEffort(thread.model).model || null : null);
    const contextWindow = inferContextWindow(
      "claude",
      model,
      thread.sdk_config?.betas,
      totalTokens,
    );
    const updatedAt = str(obj.timestamp) ?? thread.updated_at ?? new Date().toISOString();
    const rateLimits = claudeTranscriptRateLimits(lines);

    return {
      total_tokens: totalTokens,
      context_window: contextWindow,
      percent_used: percentUsed(totalTokens, contextWindow),
      ...(input !== undefined ? { input_tokens: input } : {}),
      ...(output !== undefined ? { output_tokens: output } : {}),
      ...(cacheRead !== undefined ? { cache_read_tokens: cacheRead } : {}),
      ...(cacheCreation !== undefined ? { cache_creation_tokens: cacheCreation } : {}),
      ...(rateLimits.length > 0 ? { rate_limits: rateLimits } : {}),
      model,
      updated_at: updatedAt,
    };
  }
  return null;
}

/** Rate-limit rows of one `token_count` payload, when it carries any. */
function codexRateLimitsOf(payload: Rec): ThreadRateLimitInfo[] {
  if (!isRec(payload.rate_limits)) return [];
  // Same projection as the live adapters: a reported `window_minutes` maps the
  // row onto the semantic 5h/7d bucket name, otherwise it stays slot-keyed.
  return normalizeCodexRateLimitSnapshot(payload.rate_limits);
}

function parseCodexTranscriptUsage(
  lines: string[],
  thread: AgentThread,
): ThreadContextUsage | null {
  let latestModel: string | null = thread.model ? splitModelEffort(thread.model).model || null : null;
  // Facts from rows newer than the last row that carries per-request usage:
  // they stay the freshest window / running total / rate-limit figures even
  // though the occupancy itself has to keep scanning backward.
  let freshestWindow: number | null = null;
  let freshestCumulative: number | undefined;
  let freshestRateLimits: ThreadRateLimitInfo[] | null = null;
  let freshestUpdatedAt: string | undefined;
  let sawTokenCountRow = false;

  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i]?.trim();
    if (!raw || raw[0] !== "{") continue;
    let obj: unknown;
    try {
      obj = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!isRec(obj)) continue;
    const payload = isRec(obj.payload) ? obj.payload : null;
    if (!payload) continue;

    if (obj.type === "turn_context" && !latestModel) {
      latestModel = str(payload.model) ?? latestModel;
    }

    if (payload.type !== "token_count") continue;
    const info = isRec(payload.info) ? payload.info : null;
    const last = info && isRec(info.last_token_usage) ? info.last_token_usage : null;
    const total = info && isRec(info.total_token_usage) ? info.total_token_usage : null;

    if (!info || !last) {
      // No per-request usage on this row (some rows even lack `info` while
      // still carrying fresh `rate_limits`): never substitute the cumulative
      // `total_token_usage` as window occupancy (it would read as 250%+), but
      // the row's own figures are still the freshest session facts.
      const rowWindow = num(info?.model_context_window);
      const rowCumulative = total ? num(total.total_tokens) : undefined;
      const rowLimits = codexRateLimitsOf(payload);
      if (rowWindow !== undefined || rowCumulative !== undefined || rowLimits.length > 0) {
        sawTokenCountRow = true;
        if (freshestWindow === null && rowWindow !== undefined) freshestWindow = rowWindow;
        if (freshestCumulative === undefined && rowCumulative !== undefined) {
          freshestCumulative = rowCumulative;
        }
        if (freshestRateLimits === null && rowLimits.length > 0) freshestRateLimits = rowLimits;
        if (freshestUpdatedAt === undefined) freshestUpdatedAt = str(obj.timestamp);
      }
      continue;
    }

    // OpenAI usage semantics: `input_tokens` already contains
    // `cached_input_tokens`, so the fallback must never add the cached share
    // on top of it.
    const input = num(last.input_tokens);
    const output = num(last.output_tokens);
    const cacheRead = num(last.cached_input_tokens);
    const cacheCreation = num(last.cache_write_input_tokens);
    const totalTokens =
      num(last.total_tokens) ?? (input ?? cacheRead ?? 0) + (output ?? 0);
    const cumulativeTokens = freshestCumulative ?? (total ? num(total.total_tokens) : undefined);
    const contextWindow =
      freshestWindow ??
      num(info.model_context_window) ??
      inferContextWindow("codex", latestModel, undefined, totalTokens);

    // The freshest captures come from rows NEWER than this occupancy row, so
    // they win; the row's own figures only fill what newer rows never reported.
    const rowRateLimits = codexRateLimitsOf(payload);
    const rateLimits =
      freshestRateLimits && freshestRateLimits.length > 0 ? freshestRateLimits : rowRateLimits;

    const updatedAt =
      freshestUpdatedAt ?? str(obj.timestamp) ?? thread.updated_at ?? new Date().toISOString();
    return {
      total_tokens: totalTokens,
      context_window: contextWindow,
      percent_used: percentUsed(totalTokens, contextWindow),
      ...(input !== undefined ? { input_tokens: input } : {}),
      ...(output !== undefined ? { output_tokens: output } : {}),
      ...(cacheRead !== undefined ? { cache_read_tokens: cacheRead } : {}),
      ...(cacheCreation !== undefined ? { cache_creation_tokens: cacheCreation } : {}),
      ...(cumulativeTokens !== undefined ? { cumulative_tokens: cumulativeTokens } : {}),
      ...(rateLimits.length > 0 ? { rate_limits: rateLimits } : {}),
      model: latestModel,
      updated_at: updatedAt,
    };
  }
  if (!sawTokenCountRow) return null;
  // Token counts exist but none carries per-request usage: report the session
  // facts without inventing an occupancy figure.
  return {
    total_tokens: 0,
    context_window: freshestWindow,
    percent_used: null,
    ...(freshestCumulative !== undefined ? { cumulative_tokens: freshestCumulative } : {}),
    ...(freshestRateLimits ? { rate_limits: freshestRateLimits } : {}),
    model: latestModel,
    updated_at: freshestUpdatedAt ?? thread.updated_at ?? new Date().toISOString(),
  };
}

function parseAgyTranscriptUsage(
  lines: string[],
  thread: AgentThread,
): ThreadContextUsage | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i]?.trim();
    if (!raw || raw[0] !== "{") continue;
    let obj: unknown;
    try {
      obj = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!isRec(obj)) continue;
    const input = num(obj.input_tokens);
    const output = num(obj.output_tokens);
    const cacheRead = num(obj.cache_read_tokens);
    const cacheCreation = num(obj.cache_creation_tokens);
    if (
      input === undefined &&
      output === undefined &&
      cacheRead === undefined &&
      cacheCreation === undefined
    ) {
      continue;
    }
    // Planner responses carry the cached conversation prefix in
    // `cache_read_tokens`; window occupancy is the full request size, not just
    // the fresh input delta. All-zero placeholder rows keep scanning backward.
    const totalTokens =
      (input ?? 0) + (cacheRead ?? 0) + (cacheCreation ?? 0) + (output ?? 0);
    if (totalTokens === 0) continue;

    const model =
      str(obj.model) ??
      (thread.model ? splitModelEffort(thread.model).model || null : null);
    const contextWindow = inferContextWindow("antigravity", model, undefined, totalTokens);
    const updatedAt = str(obj.created_at) ?? thread.updated_at ?? new Date().toISOString();

    return {
      total_tokens: totalTokens,
      context_window: contextWindow,
      percent_used: percentUsed(totalTokens, contextWindow),
      ...(input !== undefined ? { input_tokens: input } : {}),
      ...(output !== undefined ? { output_tokens: output } : {}),
      ...(cacheRead !== undefined ? { cache_read_tokens: cacheRead } : {}),
      ...(cacheCreation !== undefined ? { cache_creation_tokens: cacheCreation } : {}),
      model,
      updated_at: updatedAt,
    };
  }
  return null;
}

/**
 * Read the latest context-window usage for any thread directly from its local
 * CLI transcript on disk — no live runtime subprocess required.
 */
export function readOfflineContextUsage(
  thread: AgentThread,
  opts?: OfflineTelemetryOptions,
): ThreadContextUsage | null {
  const home = resolveHome(opts);
  const transcriptPath = resolveTranscriptPath(thread, home);
  if (!transcriptPath) return null;
  const lines = readTailLines(transcriptPath);
  if (lines.length === 0) return null;

  if (thread.runtime === "claude") return parseClaudeTranscriptUsage(lines, thread);
  if (thread.runtime === "codex") return parseCodexTranscriptUsage(lines, thread);
  if (thread.runtime === "antigravity") return parseAgyTranscriptUsage(lines, thread);
  return null;
}

/**
 * Extract safe MCP server metadata (name, scope, disabled flag, transport source)
 * from a JSON `mcpServers` map. Never reads or returns credentials, env, or headers.
 */
function collectJsonMcpServers(
  target: Map<string, RuntimeMcpServerStatus>,
  rawMap: unknown,
  scope: string,
  disabledNames: Set<string>,
): void {
  if (!isRec(rawMap)) return;
  for (const [name, cfg] of Object.entries(rawMap)) {
    const trimmed = name.trim();
    if (!trimmed || !isRec(cfg)) continue;
    const explicitlyDisabled =
      cfg.disabled === true || cfg.enabled === false || disabledNames.has(trimmed);
    const transport =
      typeof cfg.url === "string" && cfg.url.trim()
        ? cfg.type === "sse"
          ? "sse"
          : "http"
        : typeof cfg.command === "string" && cfg.command.trim()
          ? "stdio"
          : undefined;
    target.set(trimmed, {
      name: trimmed,
      status: explicitlyDisabled ? "disabled" : "configured",
      scope,
      ...(transport ? { source: transport } : {}),
    });
  }
}

function collectStringSet(raw: unknown, out: Set<string>): void {
  if (!Array.isArray(raw)) return;
  for (const item of raw) {
    if (typeof item === "string" && item.trim()) out.add(item.trim());
  }
}

/** Minimal safe parser for `[mcp_servers.<name>]` sections in Codex `config.toml`. */
function collectTomlMcpServers(
  target: Map<string, RuntimeMcpServerStatus>,
  content: string,
  scope: string,
): void {
  let currentName: string | null = null;
  let currentDisabled = false;
  let currentTransport: string | undefined;

  const flush = () => {
    if (!currentName) return;
    target.set(currentName, {
      name: currentName,
      status: currentDisabled ? "disabled" : "configured",
      scope,
      ...(currentTransport ? { source: currentTransport } : {}),
    });
  };

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const sectionMatch = /^\[([^\]]+)\]/.exec(line);
    if (sectionMatch) {
      const header = sectionMatch[1].trim();
      const mcpMatch = /^mcp_servers\.("([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))$/.exec(header);
      if (mcpMatch) {
        flush();
        currentName = mcpMatch[2] ?? mcpMatch[3] ?? mcpMatch[4] ?? null;
        currentDisabled = false;
        currentTransport = undefined;
      } else if (/^mcp_servers\./.test(header)) {
        // Sub-table like `[mcp_servers.foo.env]` — keep current server open, ignore keys inside.
        flush();
        currentName = null;
      } else {
        flush();
        currentName = null;
      }
      continue;
    }
    if (!currentName) continue;
    if (/^enabled\s*=\s*false\b/.test(line) || /^disabled\s*=\s*true\b/.test(line)) {
      currentDisabled = true;
    } else if (/^url\s*=/.test(line)) {
      currentTransport = "http";
    } else if (/^command\s*=/.test(line)) {
      currentTransport = "stdio";
    }
  }
  flush();
}

/**
 * Read locally configured MCP servers for a thread's runtime and workspace
 * directly from CLI configuration files — no live subprocess required and no
 * credentials/env/headers ever returned.
 */
export function readOfflineMcpServers(
  thread: AgentThread,
  opts?: OfflineTelemetryOptions,
): RuntimeMcpServerStatus[] {
  const home = resolveHome(opts);
  const workdir = thread.worktree_path || thread.workdir || null;
  const resolvedWorkdir = workdir ? resolve(workdir) : null;
  const servers = new Map<string, RuntimeMcpServerStatus>();

  if (thread.runtime === "claude") {
    const disabled = new Set<string>();
    const claudeJson = readJsonFile(join(home, ".claude.json"));
    const userSettings = readJsonFile(join(home, ".claude", "settings.json"));
    const projSettings = resolvedWorkdir
      ? readJsonFile(join(resolvedWorkdir, ".claude", "settings.json"))
      : null;
    const projLocalSettings = resolvedWorkdir
      ? readJsonFile(join(resolvedWorkdir, ".claude", "settings.local.json"))
      : null;

    collectStringSet(userSettings?.disabledMcpjsonServers, disabled);
    collectStringSet(projSettings?.disabledMcpjsonServers, disabled);
    collectStringSet(projLocalSettings?.disabledMcpjsonServers, disabled);

    const projectEntry =
      resolvedWorkdir && claudeJson && isRec(claudeJson.projects)
        ? (claudeJson.projects[resolvedWorkdir] as unknown)
        : null;
    if (isRec(projectEntry)) {
      collectStringSet(projectEntry.disabledMcpjsonServers, disabled);
    }

    collectJsonMcpServers(servers, claudeJson?.mcpServers, "user", disabled);
    collectJsonMcpServers(servers, userSettings?.mcpServers, "user", disabled);
    if (resolvedWorkdir) {
      const dotMcp = readJsonFile(join(resolvedWorkdir, ".mcp.json"));
      collectJsonMcpServers(servers, dotMcp?.mcpServers, "project", disabled);
      collectJsonMcpServers(servers, projSettings?.mcpServers, "project", disabled);
      collectJsonMcpServers(servers, projLocalSettings?.mcpServers, "local", disabled);
    }
    if (isRec(projectEntry)) {
      collectJsonMcpServers(servers, projectEntry.mcpServers, "local", disabled);
    }
  } else if (thread.runtime === "codex") {
    const userToml = readTextFile(join(home, ".codex", "config.toml"));
    if (userToml) collectTomlMcpServers(servers, userToml, "user");
    if (resolvedWorkdir) {
      const projToml = readTextFile(join(resolvedWorkdir, ".codex", "config.toml"));
      if (projToml) collectTomlMcpServers(servers, projToml, "project");
    }
  } else if (thread.runtime === "antigravity") {
    const disabled = new Set<string>();
    const agyMcp = readJsonFile(join(home, ".gemini", "antigravity", "mcp_config.json"));
    // Antigravity's canonical global MCP config lives under ~/.gemini/config/.
    const agyGlobalMcp = readJsonFile(join(home, ".gemini", "config", "mcp_config.json"));
    const geminiSettings = readJsonFile(join(home, ".gemini", "settings.json"));
    collectJsonMcpServers(servers, agyMcp?.mcpServers, "user", disabled);
    collectJsonMcpServers(servers, agyGlobalMcp?.mcpServers, "user", disabled);
    collectJsonMcpServers(servers, geminiSettings?.mcpServers, "user", disabled);
    if (resolvedWorkdir) {
      const projGemini = readJsonFile(join(resolvedWorkdir, ".gemini", "settings.json"));
      collectJsonMcpServers(servers, projGemini?.mcpServers, "project", disabled);
    }
  }

  return [...servers.values()].sort((a, b) => a.name.localeCompare(b.name));
}
