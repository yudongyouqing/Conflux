import type { DB } from "../db.js";
import { dirname } from "node:path";
import {
  splitModelEffort,
  type RuntimeMcpResourceContent,
  type RuntimeMcpServerState,
  type RuntimeMcpServerStatus,
  type ThreadContextUsage,
} from "@conflux/shared";
import { logger } from "../../log.js";
import { nowIso } from "../db.js";
import {
  buildCodexManagedMcpArgs,
  buildThreadEnv,
  cleanSpawnEnv,
  resolveRuntimeExecutable,
  type ThreadLaunchSpec,
} from "../runtime-env.js";
import type {
  AdapterConnection,
  ManagedLaunchConfig,
  NormalizedHistoryTurn,
  NormalizedNotification,
  RuntimeAdapter,
  ServerRequestClassification,
} from "../managed/adapter.js";
import { normalizeNotification as normalizeCodexNotification, mergeFinalText } from "./events.js";
import { sanitizeApprovalPayload, type ApprovalKind } from "./approvals.js";

const CLIENT_INFO = {
  clientInfo: { name: "conflux", title: "Conflux v2 Thread Executor", version: "2.0.0" },
  capabilities: null,
};

function developerInstructions(spec: ThreadLaunchSpec): string | null {
  return spec.instructions?.trim() ? spec.instructions.trim() : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cappedText(value: unknown, cap: number): string | undefined {
  return typeof value === "string" && value.trim() ? value.slice(0, cap) : undefined;
}

/** Map the app-server's connection state onto the shared runtime-neutral one. */
function codexMcpState(runtimeStatus: unknown): RuntimeMcpServerState {
  switch (runtimeStatus) {
    case "connected":
      return "connected";
    case "failed":
      return "failed";
    case "authenticationRequired":
      return "needs-auth";
    case "disabled":
      return "disabled";
    default:
      // notStarted | starting | cancelled | unknown all read as not-yet-connected.
      return "pending";
  }
}

/**
 * Project one page of `mcpServerStatus/list` onto the shared wire shape. The
 * app-server entry never carries credentials, but only connection facts are
 * copied out anyway — config stays server-side.
 */
export function normalizeCodexMcpStatus(list: unknown): RuntimeMcpServerStatus[] {
  if (!Array.isArray(list)) return [];
  const out: RuntimeMcpServerStatus[] = [];
  for (const raw of list) {
    if (!isRecord(raw)) continue;
    const name = cappedText(raw.name, 128);
    if (!name) continue;
    const serverInfo = isRecord(raw.serverInfo) ? raw.serverInfo : null;
    const tools = isRecord(raw.tools)
      ? Object.keys(raw.tools)
          .filter((t) => typeof t === "string" && t.length > 0)
          .slice(0, 200)
      : undefined;
    out.push({
      name,
      status: codexMcpState(raw.runtimeStatus),
      ...(cappedText(raw.toolDiscoveryError, 500)
        ? { error: cappedText(raw.toolDiscoveryError, 500) }
        : {}),
      ...(cappedText(raw.environmentId, 64) ? { scope: cappedText(raw.environmentId, 64) } : {}),
      ...(raw.pluginId && typeof raw.pluginId === "string"
        ? { source: `plugin:${raw.pluginId.slice(0, 48)}` }
        : {}),
      server_version: cappedText(serverInfo?.version, 64) ?? null,
      ...(tools && tools.length > 0 ? { tools } : {}),
    });
  }
  return out;
}

/** Project one `mcpServer/resource/read` response; payloads are capped for display. */
export function normalizeCodexMcpResource(res: unknown): RuntimeMcpResourceContent[] {
  const rec = isRecord(res) ? res : {};
  const rawContents = Array.isArray(rec.contents) ? rec.contents : [];
  const out: RuntimeMcpResourceContent[] = [];
  for (const item of rawContents.slice(0, 50)) {
    if (!isRecord(item)) continue;
    const uri = cappedText(item.uri, 2048);
    if (!uri) continue;
    const text = cappedText(item.text, 64 * 1024);
    const blob = cappedText(item.blob, 256 * 1024);
    out.push({
      uri,
      ...(cappedText(item.mimeType, 128) ? { mime_type: cappedText(item.mimeType, 128) } : {}),
      ...(text ? { text } : {}),
      ...(typeof item.text === "string" && !text ? { text: "" } : {}),
      ...(blob ? { blob } : {}),
    });
  }
  return out;
}

export function defaultCodexLaunch(db: DB, spec: ThreadLaunchSpec): ManagedLaunchConfig {
  const executable = resolveRuntimeExecutable(db, "codex");
  const env = buildThreadEnv(spec, cleanSpawnEnv());
  const args = ["app-server"];
  if (db.name && db.name !== ":memory:") {
    env.CONFLUX_HOME = dirname(db.name);
    args.push(...buildCodexManagedMcpArgs(env, db));
  }
  return {
    executable,
    args,
    env,
    cwd: spec.workdir || process.cwd(),
  };
}

export const codexAdapter: RuntimeAdapter = {
  runtime: "codex",
  label: "Codex",

  defaultLaunch(db, agent) {
    return defaultCodexLaunch(db as DB, agent);
  },

  async initialize(conn) {
    const init = (await conn.request("initialize", CLIENT_INFO)) as { userAgent?: string };
    logger.info({ userAgent: init?.userAgent ?? null }, "managed codex app-server initialized");
  },

  async discoverModels(conn) {
    try {
      const res = (await conn.request("model/list", {})) as {
        data?: Array<{ id?: string; model?: string; slug?: string; isDefault?: boolean; hidden?: boolean }>;
        models?: Array<{ id?: string; model?: string; slug?: string; isDefault?: boolean; hidden?: boolean }>;
      };
      const raw = Array.isArray(res?.data) ? res.data : Array.isArray(res?.models) ? res.models : [];
      const models: string[] = [];
      let activeModel: string | null = null;
      for (const item of raw) {
        if (item?.hidden) continue;
        const id = (item?.model ?? item?.id ?? item?.slug ?? "").trim();
        if (!id) continue;
        models.push(id);
        if (item.isDefault && !activeModel) activeModel = id;
      }
      if (models.length === 0 && !activeModel) return null;
      return { models, activeModel };
    } catch {
      return null;
    }
  },

  async startThread(conn, agent, cwd) {
    // Preset instructions ride the protocol's developer-instructions slot
    // (the analog of claude's --append-system-prompt); terminal codex has
    // no CLI flag for this, managed mode must not lose it.
    const instructions = developerInstructions(agent);
    const { model: baseModel, effort } = splitModelEffort(agent.model);
    const started = (await conn.request("thread/start", {
      cwd,
      ...(baseModel ? { model: baseModel } : {}),
      ...(effort ? { reasoningEffort: effort } : {}),
      ...(instructions ? { developerInstructions: instructions } : {}),
    })) as { thread?: { id?: string } };
    const threadId = started?.thread?.id;
    if (!threadId) throw new Error("thread/start returned no thread id");
    return threadId;
  },

  async resumeThread(conn, agent, threadId) {
    // Re-attach the CURRENT preset instructions, like the terminal
    // launcher re-appends them on every resume: editing the preset between
    // crash and recovery takes effect on the resumed thread.
    const instructions = developerInstructions(agent);
    const resumed = (await conn.request("thread/resume", {
      threadId,
      ...(instructions ? { developerInstructions: instructions } : {}),
    })) as {
      thread?: {
        id?: string;
        turns?: Array<{
          id: string;
          status: string;
          error?: { message?: string } | null;
          items?: Array<{ type?: string; text?: string }>;
        }>;
      };
    };
    if (resumed?.thread?.id && resumed.thread.id !== threadId) {
      throw new Error(`thread/resume returned a different thread: ${resumed.thread.id}`);
    }
    const turns: NormalizedHistoryTurn[] = (resumed?.thread?.turns ?? []).map((t) => ({
      turnId: t.id,
      status: t.status,
      errorMessage: t.error?.message ?? null,
      finalText: mergeFinalText(
        (t.items ?? [])
          .filter((i) => i.type === "agentMessage" && typeof i.text === "string")
          .map((i) => i.text as string),
      ),
    }));
    return { threadId: resumed?.thread?.id ?? threadId, turns };
  },

  async startTurn(conn, threadId, input) {
    const turn = (await conn.request("turn/start", {
      threadId,
      input: [
        { type: "text", text: input.text, text_elements: [] },
        // Images already live on disk under their validated names; the
        // app-server reads them by path.
        ...(input.attachments ?? []).map((att) => ({ type: "localImage", path: att.path })),
      ],
      ...(input.clientMessageId !== undefined
        ? { clientUserMessageId: String(input.clientMessageId) }
        : {}),
    })) as { turn?: { id?: string } };
    const turnId = turn?.turn?.id;
    if (!turnId) throw new Error("turn/start returned no turn id");
    return turnId;
  },

  async steerTurn(conn, threadId, turnId, input) {
    try {
      await conn.request("turn/steer", {
        threadId,
        expectedTurnId: turnId,
        input: [{ type: "text", text: input.text, text_elements: [] }],
        ...(input.clientMessageId !== undefined
          ? { clientUserMessageId: String(input.clientMessageId) }
          : {}),
      });
      return { accepted: true };
    } catch (err) {
      return { accepted: false, reason: err instanceof Error ? err.message : String(err) };
    }
  },

  async interrupt(conn, threadId, turnId) {
    await conn.request("turn/interrupt", { threadId, turnId });
  },

  async mcpStatus(conn, threadId) {
    try {
      // The app-server paginates its MCP inventory; a generous page keeps one
      // round trip the common case, and a next cursor triggers another fetch.
      const first = (await conn.request("mcpServerStatus/list", {
        threadId,
        limit: 200,
      })) as { data?: unknown; nextCursor?: string | null };
      const servers = normalizeCodexMcpStatus(first?.data);
      let cursor = typeof first?.nextCursor === "string" ? first.nextCursor : null;
      for (let page = 0; cursor && page < 4; page++) {
        const next = (await conn.request("mcpServerStatus/list", {
          threadId,
          limit: 200,
          cursor,
        })) as { data?: unknown; nextCursor?: string | null };
        servers.push(...normalizeCodexMcpStatus(next?.data));
        cursor = typeof next?.nextCursor === "string" ? next.nextCursor : null;
      }
      return servers;
    } catch (err) {
      // Older app-servers predate the inventory route; that reads as "unsupported".
      if (err instanceof Error && /mcpServerStatus\/list|unknown method|not found/i.test(err.message)) {
        return null;
      }
      throw err;
    }
  },

  async mcpReconnect(conn, _threadId, _serverName) {
    // The app-server has no per-server reconnect; it reloads the whole MCP
    // configuration, which re-evaluates every server's connection.
    await conn.request("config/mcpServer/reload", undefined);
  },

  async mcpOauthLogin(conn, threadId, serverName) {
    const res = (await conn.request("mcpServer/oauth/login", {
      name: serverName,
      threadId,
    })) as { authorizationUrl?: string; loginId?: string };
    return {
      authorizationUrl: typeof res?.authorizationUrl === "string" ? res.authorizationUrl : null,
      loginId: typeof res?.loginId === "string" ? res.loginId : null,
    };
  },

  async mcpReadResource(conn, threadId, serverName, uri) {
    const res = (await conn.request("mcpServer/resource/read", {
      server: serverName,
      uri,
      threadId,
    })) as unknown;
    return normalizeCodexMcpResource(res);
  },

  async renameSession(conn, threadId, name) {
    await conn.request("thread/name/set", { threadId, name });
  },

  async setSessionArchived(conn, threadId, archived) {
    await conn.request(archived ? "thread/archive" : "thread/unarchive", { threadId });
  },

  async deleteSession(conn, threadId) {
    await conn.request("thread/delete", { threadId });
  },

  async revertThread(conn, threadId, beforeTurnId) {
    await conn.request("thread/revert", { threadId, beforeTurnId });
  },

  async listTurns(conn, threadId) {
    const res = (await conn.request("thread/turns/list", {
      threadId,
      sortDirection: "desc",
      limit: 200,
    })) as { data?: Array<{ id?: string }> };
    if (!Array.isArray(res?.data)) return null;
    return res.data
      .map((t) => (typeof t?.id === "string" ? t.id : null))
      .filter((id): id is string => id !== null);
  },

  async shellCommand(conn, threadId, command, timeoutMs) {
    await conn.request("thread/shellCommand", {
      threadId,
      command,
      ...(typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs >= 0
        ? { timeoutMs: Math.min(Math.floor(timeoutMs), 24 * 3600 * 1000) }
        : {}),
    });
  },

  async forkProviderSession(conn, threadId, upToId) {
    const res = (await conn.request("thread/fork", {
      threadId,
      // Forking through one turn is inclusive; the app-server keeps every
      // earlier turn, and turns after it are omitted.
      ...(upToId ? { lastTurnId: upToId } : {}),
      // History hydrates through thread/turns/list on demand; skip copying it
      // into the fork response we never read.
      excludeTurns: true,
    })) as { thread?: { id?: string } };
    const forkedId = res?.thread?.id;
    return typeof forkedId === "string" && forkedId ? forkedId : null;
  },

  formatApprovalResponse(decision, extra, kind) {
    if (kind === "userInput") {
      if (decision !== "accept") {
        return { answers: {} };
      }
      const formatted: Record<string, { answers: string[] }> = {};
      for (const [qId, val] of Object.entries(extra?.answers ?? {})) {
        if (Array.isArray(val)) {
          formatted[qId] = { answers: val.map(String).filter((s) => s.length > 0) };
        } else if (typeof val === "string" && val.length > 0) {
          formatted[qId] = { answers: [val] };
        } else {
          formatted[qId] = { answers: [] };
        }
      }
      return { answers: formatted };
    }
    return { decision };
  },

  respond(conn: AdapterConnection, rpcId, result) {
    conn.respond(rpcId, result);
  },

  classifyServerRequest(method, params, ctx): ServerRequestClassification {
    const kind: ApprovalKind | null =
      method === "item/commandExecution/requestApproval" ||
      method === "item/permissions/requestApproval"
        ? "commandExecution"
        : method === "item/fileChange/requestApproval"
          ? "fileChange"
          : method === "item/tool/requestUserInput" ||
              method === "item/userInput/request" ||
              method === "requestUserInput"
            ? "userInput"
            : null;
    if (!kind) {
      logger.warn({ method }, "unhandled app-server request declined");
      return { kind: "refuse", reason: `conflux does not handle ${method}` };
    }
    const p = (params ?? {}) as Record<string, unknown>;
    if (typeof p.threadId === "string" && p.threadId !== ctx.threadId) {
      return { kind: "refuse", reason: "thread mismatch" };
    }
    if (!ctx.activeTurnId || (typeof p.turnId === "string" && p.turnId !== ctx.activeTurnId)) {
      return { kind: "refuse", reason: "no matching active turn" };
    }
    return {
      kind: "approval",
      approvalKind: kind,
      sanitized: sanitizeApprovalPayload(kind, p),
      turnId: typeof p.turnId === "string" ? p.turnId : null,
    };
  },

  normalizeNotification(method, params): NormalizedNotification | null {
    const normalized = normalizeCodexNotification(method, params);
    if (!normalized) return null;
    const ids = (params ?? {}) as { threadId?: string; turnId?: string; item?: unknown; turn?: unknown };
    let agentText: string | null = null;
    if (
      method === "item/completed" &&
      typeof ids.item === "object" &&
      ids.item !== null &&
      (ids.item as { type?: string }).type === "agentMessage" &&
      typeof (ids.item as { text?: unknown }).text === "string"
    ) {
      agentText = (ids.item as { text: string }).text;
    }
    // A token-usage notification is a complete snapshot on its own, so no
    // previous state is needed to shape it; cost and rate limits (which Codex
    // never reports) are merged back in by the executor.
    let usage: ThreadContextUsage | undefined;
    if (normalized.payload.phase === "token_usage") {
      const num = (v: unknown): number | undefined =>
        typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
      const totalTokens = num(normalized.payload.totalTokens);
      const contextWindow = num(normalized.payload.contextWindow) ?? null;
      usage = {
        total_tokens: totalTokens ?? 0,
        ...(num(normalized.payload.cumulativeTokens) !== undefined
          ? { cumulative_tokens: num(normalized.payload.cumulativeTokens) }
          : {}),
        context_window: contextWindow,
        percent_used:
          totalTokens !== undefined && contextWindow
            ? Math.min(999, Math.round((totalTokens / contextWindow) * 1000) / 10)
            : null,
        ...(num(normalized.payload.inputTokens) !== undefined
          ? { input_tokens: num(normalized.payload.inputTokens) }
          : {}),
        ...(num(normalized.payload.outputTokens) !== undefined
          ? { output_tokens: num(normalized.payload.outputTokens) }
          : {}),
        ...(num(normalized.payload.cachedInputTokens) !== undefined
          ? { cache_read_tokens: num(normalized.payload.cachedInputTokens) }
          : {}),
        categories: [],
        rate_limits: [],
        model: null,
        updated_at: nowIso(),
      };
    }
    let turnCompleted: NormalizedNotification["turnCompleted"] = null;
    if (method === "turn/completed") {
      const turn = (params as { turn?: { id?: string; status?: string; error?: { message?: string } | null } })
        .turn;
      turnCompleted = {
        turnId: turn?.id ?? null,
        status: turn?.status ?? "",
        errorMessage: turn?.error?.message ?? null,
      };
    }
    const nestedTurnId =
      typeof ids.turn === "object" && ids.turn !== null && typeof (ids.turn as { id?: unknown }).id === "string"
        ? (ids.turn as { id: string }).id
        : null;
    return {
      type: normalized.type,
      payload: normalized.payload,
      turnId: typeof ids.turnId === "string" ? ids.turnId : nestedTurnId,
      agentText,
      turnCompleted,
      ...(normalized.ephemeral ? { ephemeral: true } : {}),
      ...(usage ? { usage } : {}),
    };
  },
};
