import type { DB } from "../db.js";
import { dirname } from "node:path";
import { splitModelEffort, type ThreadContextUsage } from "@conflux/shared";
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
