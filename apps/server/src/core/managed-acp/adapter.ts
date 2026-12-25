import { dirname } from "node:path";
import {
  clipTail,
  LIVE_TOOL_OUTPUT_MAX_CHARS,
  type CliModelOption,
  type ProviderSessionSummary,
  type ThreadAccountResponse,
  type ThreadAccountSummary,
  type ThreadAuthMethodInfo,
  type ThreadContextUsage,
  type ThreadRateLimitInfo,
} from "@conflux/shared";
import { logger } from "../../log.js";
import type { DB } from "../db.js";
import {
  buildThreadEnv,
  cleanSpawnEnv,
  pinnedMcpLaunch,
  resolveRuntimeExecutable,
  type ThreadLaunchSpec,
} from "../runtime-env.js";
import { readAgyCliUsage } from "./agy-usage.js";
import type {
  AdapterConnection,
  CanonicalApprovalKind,
  ManagedLaunchConfig,
  ManagedSessionContext,
  NormalizedNotification,
  RuntimeAdapter,
  ServerRequestClassification,
} from "../managed/adapter.js";
import { AcpStreamConnection, extractUpdateText, type AcpPermissionOption } from "./connection.js";

const TEXT_CAP = 2000;

function trimCap(value: unknown, cap = TEXT_CAP): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.length > cap ? `${value.slice(0, cap)}…` : value;
}

function buildAcpMcpServers(
  ctx?: ManagedSessionContext,
  opts: { preferHttp?: boolean } = {},
): Array<
  | {
      type: "http";
      name: string;
      url: string;
      headers: Array<{ name: string; value: string }>;
    }
  | {
      name: string;
      command: string;
      args: string[];
      env: Array<{ name: string; value: string }>;
    }
> {
  // D3: When the ACP agent advertises `mcpCapabilities.http: true` and Conflux
  // knows its own HTTP base URL, prefer native Streamable HTTP MCP mounting.
  if (opts.preferHttp && ctx?.httpBaseUrl) {
    const base = ctx.httpBaseUrl.replace(/\/+$/, "");
    const headers: Array<{ name: string; value: string }> = ctx.threadId
      ? [{ name: "X-Session-Id", value: ctx.threadId }]
      : [];
    return [{ type: "http", name: "conflux", url: `${base}/mcp`, headers }];
  }
  const db = ctx?.db as DB | undefined;
  if (!db?.name || db.name === ":memory:") return [];
  try {
    const dataDir = dirname(db.name);
    const launch = pinnedMcpLaunch(dataDir);
    const envPairs: Array<{ name: string; value: string }> = [
      { name: "CONFLUX_HOME", value: dataDir },
      ...(ctx?.threadId
        ? [
            { name: "CONFLUX_THREAD_ID", value: ctx.threadId },
            { name: "CONFLUX_SESSION_ID", value: ctx.threadId },
          ]
        : []),
      ...Object.entries(launch.env ?? {}).map(([name, value]) => ({ name, value })),
    ];
    return [
      {
        name: "conflux",
        command: launch.command,
        args: launch.args,
        env: envPairs,
      },
    ];
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "managed acp: failed to build pinned MCP server entry",
    );
    return [];
  }
}

/**
 * Text and terminal output attached to a tool call (ACP `content` blocks plus
 * the terminal blocks Antigravity emits), bounded to the tail.
 */
export function extractToolOutput(contentBlocks: unknown): { text: string; truncated: boolean } | null {
  if (!Array.isArray(contentBlocks)) return null;
  const parts: string[] = [];
  for (const block of contentBlocks) {
    if (!block || typeof block !== "object" || Array.isArray(block)) continue;
    const rec = block as Record<string, unknown>;
    if (rec.type === "content" && rec.content && typeof rec.content === "object" && !Array.isArray(rec.content)) {
      const inner = rec.content as Record<string, unknown>;
      if (inner.type === "text" && typeof inner.text === "string" && inner.text) parts.push(inner.text);
      continue;
    }
    if (typeof rec.output === "string" && rec.output) {
      parts.push(rec.output);
    } else if (typeof rec.text === "string" && rec.text && rec.type !== "diff") {
      parts.push(rec.text);
    }
  }
  if (parts.length === 0) return null;
  return clipTail(parts.join("\n"), LIVE_TOOL_OUTPUT_MAX_CHARS);
}

function finiteCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Normalize ACP `usage_update` or Antigravity `_meta.antigravity.turnUsage`
 * onto Conflux's shared `ThreadContextUsage` shape.
 */
export function normalizeAcpUsage(raw: unknown, updatedAt = new Date().toISOString()): ThreadContextUsage | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const inputTokens = finiteCount(rec.inputTokens ?? rec.input_tokens ?? rec.promptTokens ?? rec.prompt_tokens);
  const outputTokens = finiteCount(rec.outputTokens ?? rec.output_tokens ?? rec.completionTokens ?? rec.completion_tokens);
  const cachedTokens = finiteCount(rec.cachedReadTokens ?? rec.cachedInputTokens ?? rec.cached_tokens);
  const used = finiteCount(rec.used ?? rec.totalTokens ?? rec.total_tokens);
  const totalTokens =
    used ??
    (inputTokens !== undefined || outputTokens !== undefined
      ? (inputTokens ?? 0) + (outputTokens ?? 0) + (cachedTokens ?? 0)
      : undefined);
  const contextWindow = finiteCount(rec.size ?? rec.contextWindow ?? rec.context_window ?? rec.maxTokens);
  if (totalTokens === undefined && contextWindow === undefined) return null;
  const total = totalTokens ?? 0;
  const max = contextWindow && contextWindow > 0 ? contextWindow : null;
  const percentUsed =
    max !== null ? Math.min(100, Math.round((total / max) * 1000) / 10) : null;
  const costObj = rec.cost && typeof rec.cost === "object" ? (rec.cost as Record<string, unknown>) : null;
  const costUsd = finiteCount(costObj?.amount ?? rec.costUsd ?? rec.total_cost_usd);
  return {
    total_tokens: total,
    context_window: max,
    percent_used: percentUsed,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_read_tokens: cachedTokens,
    total_cost_usd: costUsd,
    categories: [],
    updated_at: updatedAt,
  };
}

export function defaultAcpLaunch(
  db: DB,
  spec: ThreadLaunchSpec,
  defaultArgs: string[] = ["acp"],
): ManagedLaunchConfig {
  const env = buildThreadEnv(spec, cleanSpawnEnv());
  if (db.name && db.name !== ":memory:") env.CONFLUX_HOME = dirname(db.name);

  const executable = env.ACP_COMMAND || resolveRuntimeExecutable(db, spec.runtime);
  let args = [...defaultArgs];
  if (env.ACP_ARGS) {
    try {
      const parsed = JSON.parse(env.ACP_ARGS) as unknown;
      if (Array.isArray(parsed) && parsed.every((a) => typeof a === "string")) {
        args = parsed;
      }
    } catch {
      args = env.ACP_ARGS.split(/\s+/).filter(Boolean);
    }
  }
  // Antigravity selects its main agent with a CLI flag; enforce identifier safety
  // so a leading `-` can never inject arbitrary CLI flags.
  const agent = spec.agent?.trim();
  if (agent && /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$/.test(agent)) {
    args = [...args, "--agent", agent];
  }
  // Extra workspace directories: repeatable flag pairs, bounded and deduped.
  const extraDirs = [...new Set((spec.additional_directories ?? []).map((d) => d.trim()).filter(Boolean))].slice(0, 16);
  for (const dir of extraDirs) {
    args = [...args, "--add-dir", dir.slice(0, 1024)];
  }
  if (spec.sandbox_enabled === true) {
    args = [...args, "--sandbox"];
  }
  // Note: `agy acp` does not accept `--json-schema` (root `agy` print-mode only);
  // passing it makes `agy acp` reject the flag and exit immediately.

  return {
    executable,
    args,
    env,
    cwd: spec.workdir || process.cwd(),
  };
}

export function createAcpAdapter(opts: {
  runtime: "antigravity" | "acp";
  label: string;
  defaultArgs?: string[];
}): RuntimeAdapter {
  const defaultArgs = opts.defaultArgs ?? ["acp"];

  return {
    runtime: opts.runtime,
    label: opts.label,

    defaultLaunch(db, agent) {
      return defaultAcpLaunch(db as DB, agent, defaultArgs);
    },

    createConnection(transport, handlers, options) {
      return new AcpStreamConnection(transport, handlers, options, opts.runtime);
    },

    async initialize(conn, initCtx) {
      const info = (await conn.request("acp/initialize", {
        // The CLI's own version rides along for Antigravity's clientInfo so the
        // agent can adapt to the CLI it is talking to.
        ...(initCtx?.runtimeVersion ? { runtimeVersion: initCtx.runtimeVersion } : {}),
      })) as {
        agentInfo?: { name?: string; version?: string };
      };
      logger.info(
        {
          runtime: opts.runtime,
          agentName: info?.agentInfo?.name ?? null,
          agentVersion: info?.agentInfo?.version ?? null,
        },
        "managed ACP session initialized",
      );
    },

    async startThread(conn, agent, cwd, ctx) {
      let preferHttp = false;
      try {
        const caps = (await conn.request("acp/capabilities")) as { httpMcp?: boolean } | null;
        preferHttp = caps?.httpMcp === true;
      } catch {
        // older ACP shim without capabilities query; fall back to stdio MCP
      }
      const params = {
        cwd,
        model: agent.model ?? undefined,
        systemPrompt: agent.instructions ?? undefined,
        mcpServers: buildAcpMcpServers(ctx, { preferHttp }),
        ...(agent.additional_directories && agent.additional_directories.length > 0
          ? { additionalDirectories: agent.additional_directories }
          : {}),
      };
      let started: { sessionId?: string } | undefined;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          started = (await conn.request("acp/session_new", params)) as { sessionId?: string };
          break;
        } catch (err) {
          const code = (err as { code?: number })?.code;
          if (attempt === 0 && code === -32603) {
            logger.warn(
              { runtime: opts.runtime, err: err instanceof Error ? err.message : String(err) },
              "ACP session/new transient -32603, retrying once",
            );
            await new Promise((r) => setTimeout(r, 1200));
            continue;
          }
          throw err;
        }
      }
      if (!started?.sessionId) throw new Error("ACP session/new returned no sessionId");
      return started.sessionId;
    },

    async resumeThread(conn, agent, threadId, ctx) {
      let preferHttp = false;
      try {
        const caps = (await conn.request("acp/capabilities")) as { httpMcp?: boolean } | null;
        preferHttp = caps?.httpMcp === true;
      } catch {
        // older ACP shim without capabilities query; fall back to stdio MCP
      }
      const resumed = (await conn.request("acp/session_load", {
        sessionId: threadId,
        cwd: agent.workdir || process.cwd(),
        mcpServers: buildAcpMcpServers(ctx, { preferHttp }),
      })) as { sessionId?: string };
      const resolvedId = resumed?.sessionId ?? threadId;
      if (resolvedId !== threadId) {
        throw new Error(`ACP session/load returned a different session: ${resolvedId}`);
      }
      return { threadId: resolvedId, turns: [] };
    },

    async startTurn(conn, threadId, input) {
      const started = (await conn.request("acp/turn_start", {
        sessionId: threadId,
        text: input.text,
        clientMessageId: input.clientMessageId,
        ...(input.attachments && input.attachments.length > 0
          ? { attachments: input.attachments }
          : {}),
        ...(input.embeddedContext && input.embeddedContext.length > 0
          ? { embeddedContext: input.embeddedContext }
          : {}),
      })) as { turnId?: string };
      if (!started?.turnId) throw new Error("ACP turn/start returned no turnId");
      return started.turnId;
    },

    async steerTurn(conn, threadId, turnId, input) {
      const res = (await conn.request("acp/turn_steer", {
        sessionId: threadId,
        turnId,
        text: input.text,
        clientMessageId: input.clientMessageId,
      })) as { accepted?: boolean; reason?: string };
      return { accepted: res?.accepted === true, reason: res?.reason };
    },

    async setModel(conn, threadId, model) {
      const res = (await conn.request("acp/set_model", { sessionId: threadId, model })) as {
        ok?: boolean;
      };
      return res?.ok === true;
    },

    async setMode(conn, threadId, mode) {
      const res = (await conn.request("acp/set_mode", { sessionId: threadId, mode })) as {
        ok?: boolean;
      };
      return res?.ok === true;
    },

    async discoverModels(conn) {
      try {
        const res = (await conn.request("acp/models")) as {
          models?: string[];
          modelOptions?: CliModelOption[];
          activeModel?: string | null;
          activeEffort?: string | null;
        };
        const models = Array.isArray(res?.models)
          ? res.models.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
          : [];
        const modelOptions = Array.isArray(res?.modelOptions) ? res.modelOptions : undefined;
        const activeModel =
          typeof res?.activeModel === "string" && res.activeModel.trim()
            ? res.activeModel.trim()
            : null;
        const activeEffort =
          typeof res?.activeEffort === "string" && res.activeEffort.trim()
            ? res.activeEffort.trim()
            : null;
        if (models.length === 0 && !activeModel && !activeEffort) return null;
        return { models, modelOptions, activeModel, activeEffort };
      } catch {
        return null;
      }
    },

    async interrupt(conn, threadId, turnId) {
      await conn.request("acp/turn_cancel", { sessionId: threadId, turnId });
    },

    async closeSession(conn, threadId) {
      await conn.request("acp/session_close", { sessionId: threadId });
    },

    async forkProviderSession(conn, threadId, _upToId, forkOpts) {
      try {
        const res = (await conn.request("acp/session_fork", {
          sessionId: threadId,
          // An explicit cwd keeps the fork in the thread's workspace instead of
          // whatever directory the server process happened to start in; the
          // Conflux MCP server list travels with the fork.
          cwd: forkOpts?.cwd || process.cwd(),
          mcpServers: buildAcpMcpServers(forkOpts?.ctx),
        })) as {
          sessionId?: string | null;
        } | null;
        return typeof res?.sessionId === "string" && res.sessionId ? res.sessionId : null;
      } catch {
        return null;
      }
    },

    async getAccountInfo(conn) {
      try {
        const caps = (await conn.request("acp/capabilities")) as {
          antigravityMeta?: Record<string, unknown> | null;
          agentInfo?: { name?: string; version?: string } | null;
        } | null;
        const meta = caps?.antigravityMeta;
        if (!meta && !caps?.agentInfo) return null;
        const tierLabel =
          typeof meta?.tier === "string"
            ? meta.tier
            : meta?.tier === true
              ? "antigravity"
              : null;
        const autoReview = meta?.autoReview === true ? "auto-review" : null;
        const planParts = [tierLabel, autoReview].filter(Boolean);
        let account: ThreadAccountSummary = {
          ...(planParts.length > 0 ? { plan: planParts.join(" · ") } : {}),
          auth_mode: "acp",
          ...(caps?.agentInfo?.name
            ? {
                api_provider: caps.agentInfo.version
                  ? `${caps.agentInfo.name} ${caps.agentInfo.version}`
                  : caps.agentInfo.name,
              }
            : {}),
        };

        // Antigravity only: the CLI's own `agy usage --json` carries the quota
        // windows the ACP capabilities handshake does not. Best-effort — a
        // signed-out or missing CLI keeps the capabilities answer intact.
        let rateLimits: ThreadRateLimitInfo[] = [];
        let usage: Record<string, unknown> | null = null;
        let credits: ThreadAccountResponse["credits"] = null;
        if (opts.runtime === "antigravity") {
          try {
            const cli = await readAgyCliUsage();
            if (cli) {
              rateLimits = cli.rate_limits;
              usage = cli.usage;
              credits = cli.credits ?? null;
              account = {
                ...account,
                ...(account.plan ? {} : cli.account?.plan ? { plan: cli.account.plan } : {}),
                ...(account.email ? {} : cli.account?.email ? { email: cli.account.email } : {}),
              };
            }
          } catch {
            // best-effort
          }
        }
        return {
          supported: true,
          account,
          rate_limits: rateLimits,
          usage,
          ...(credits ? { credits } : {}),
        };
      } catch {
        return null;
      }
    },

    async getAuthInfo(conn) {
      try {
        const res = (await conn.request("acp/auth_info")) as {
          methods?: ThreadAuthMethodInfo[];
          canLogout?: boolean;
        } | null;
        if (!res) return null;
        return {
          methods: Array.isArray(res.methods) ? res.methods : [],
          canLogout: res.canLogout === true,
        };
      } catch {
        return null;
      }
    },

    async authenticate(conn, _threadId, methodId) {
      const res = (await conn.request("acp/authenticate", { methodId })) as { ok?: boolean } | null;
      return res?.ok !== false;
    },

    async logoutAuth(conn) {
      const res = (await conn.request("acp/auth_logout")) as { ok?: boolean } | null;
      return res?.ok === true;
    },

    async listProviderSessions(conn, workdir) {
      try {
        const res = (await conn.request("acp/session_list", { cwd: workdir })) as {
          supported?: boolean;
          sessions?: Array<Record<string, unknown>>;
        } | null;
        if (!res?.supported || !Array.isArray(res.sessions)) return null;
        const out: ProviderSessionSummary[] = [];
        for (const raw of res.sessions.slice(0, 100)) {
          const sid = typeof raw.sessionId === "string" ? raw.sessionId : typeof raw.id === "string" ? raw.id : "";
          if (!sid) continue;
          const updated =
            typeof raw.updatedAt === "number"
              ? raw.updatedAt
              : typeof raw.updatedAt === "string"
                ? Date.parse(raw.updatedAt) || 0
                : 0;
          out.push({
            session_id: sid,
            summary: typeof raw.title === "string" ? raw.title.slice(0, 500) : sid,
            last_modified: updated,
            ...(typeof raw.cwd === "string" ? { cwd: raw.cwd.slice(0, 500) } : {}),
          });
        }
        return out;
      } catch {
        return null;
      }
    },

    async setAdditionalDirectories(conn, threadId, directories) {
      const res = (await conn.request("acp/set_additional_dirs", {
        sessionId: threadId,
        directories,
      })) as { ok?: boolean } | null;
      return res?.ok === true;
    },

    formatApprovalResponse(decision, extra) {
      return {
        decision,
        ...(extra?.optionId ? { optionId: extra.optionId } : {}),
      };
    },

    respond(conn: AdapterConnection, rpcId, result) {
      conn.respond(rpcId, result);
    },

    classifyServerRequest(method, params, ctx): ServerRequestClassification {
      if (method !== "acp/request_permission") {
        logger.warn({ method, runtime: opts.runtime }, "unhandled ACP server request declined");
        return { kind: "refuse", reason: `conflux does not handle ${method}` };
      }
      const p = (params ?? {}) as Record<string, unknown>;
      if (typeof p.threadId === "string" && p.threadId !== ctx.threadId) {
        return { kind: "refuse", reason: "session mismatch" };
      }
      if (!ctx.activeTurnId || (typeof p.turnId === "string" && p.turnId !== ctx.activeTurnId)) {
        return { kind: "refuse", reason: "no matching active turn" };
      }
      const toolCall = (p.toolCall && typeof p.toolCall === "object" ? p.toolCall : {}) as Record<
        string,
        unknown
      >;
      const options = Array.isArray(p.options) ? (p.options as AcpPermissionOption[]) : [];
      const toolKind = typeof toolCall.kind === "string" ? toolCall.kind : "";
      const title = trimCap(toolCall.title, 400);
      const allowCount = options.filter((o) => o.kind?.startsWith("allow")).length;
      // Multiple allow options represent an explicit single-choice question card.
      const approvalKind: CanonicalApprovalKind =
        allowCount > 1
          ? "userInput"
          : toolKind === "execute"
            ? "commandExecution"
            : toolKind === "edit" || toolKind === "delete"
              ? "fileChange"
              : "toolCall";
      return {
        kind: "approval",
        approvalKind,
        sanitized: {
          ...(title ? { title, toolName: title } : { toolName: toolKind || "ACP Tool" }),
          ...(toolKind ? { toolKind } : {}),
          ...(typeof toolCall.toolCallId === "string" ? { toolCallId: toolCall.toolCallId } : {}),
          ...(options.length > 0 ? { options } : {}),
        },
        turnId: typeof p.turnId === "string" ? p.turnId : ctx.activeTurnId,
      };
    },

    normalizeNotification(method, params): NormalizedNotification | null {
      const p = (params ?? {}) as Record<string, unknown>;
      const turnId = typeof p.turnId === "string" ? p.turnId : null;

      if (method === "acp/turn_completed") {
        const status = typeof p.status === "string" ? p.status : "completed";
        const errorMessage = typeof p.errorMessage === "string" ? p.errorMessage : null;
        const finalText = typeof p.finalText === "string" && p.finalText.trim() ? p.finalText.trim() : null;
        const usage = normalizeAcpUsage(p.usage);
        return {
          type: status === "failed" ? "error" : "status",
          payload: {
            status,
            ...(typeof p.stopReason === "string" ? { stopReason: p.stopReason } : {}),
            ...(errorMessage ? { error: errorMessage } : {}),
          },
          turnId,
          agentText: finalText,
          turnCompleted: { turnId, status, errorMessage },
          ...(usage ? { usage } : {}),
        };
      }

      if (method === "acp/session_update") {
        const update = (p.update && typeof p.update === "object" ? p.update : {}) as Record<
          string,
          unknown
        >;
        const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";

        if (kind === "agent_message_chunk" || kind === "agent_message") {
          const text = extractUpdateText(update);
          if (!text) return null;
          if (kind === "agent_message_chunk") {
            // Streaming chunks are live-view only: AcpConnection assembles them
            // and emits one complete agent_message at each segment boundary, so
            // the durable timeline holds one row per segment, never per chunk.
            return {
              type: "text",
              payload: { phase: "delta", delta: text },
              turnId,
              agentText: null,
              turnCompleted: null,
              ephemeral: true,
            };
          }
          return {
            type: "text",
            payload: {
              text,
              ...(update.truncated === true ? { truncated: true } : {}),
            },
            turnId,
            // Full frames (real or synthesized at a boundary) are the durable
            // record and count toward the turn's final text.
            agentText: text,
            turnCompleted: null,
          };
        }

        if (kind === "agent_thought_chunk" || kind === "agent_thought") {
          const text = extractUpdateText(update);
          if (!text) return null;
          if (kind === "agent_thought_chunk") {
            return {
              type: "thinking",
              payload: { text, delta: true },
              turnId,
              agentText: null,
              turnCompleted: null,
              ephemeral: true,
            };
          }
          return {
            type: "thinking",
            payload: {
              text,
              ...(update.truncated === true ? { truncated: true } : {}),
            },
            turnId,
            agentText: null,
            turnCompleted: null,
          };
        }

        if (kind === "tool_call" || kind === "tool_call_update") {
          const contentBlocks = Array.isArray(update.content) ? update.content : [];
          const diffBlock = contentBlocks.find(
            (b): b is Record<string, unknown> =>
              Boolean(b && typeof b === "object" && (b as { type?: string }).type === "diff"),
          );
          const output = extractToolOutput(contentBlocks);
          const rawStatus = typeof update.status === "string" ? update.status : "";
          const terminal =
            rawStatus === "completed" ||
            rawStatus === "failed" ||
            rawStatus === "cancelled" ||
            rawStatus === "canceled";
          return {
            type: "tool",
            // Output streamed on a still-running tool is progress: publish it
            // live only. The terminal update carries the final output and persists.
            ...(kind === "tool_call_update" && !terminal && output ? { ephemeral: true } : {}),
            payload: {
              phase: kind === "tool_call" ? "start" : String(update.status ?? "update"),
              ...(typeof update.toolCallId === "string" ? { toolCallId: update.toolCallId } : {}),
              ...(typeof update.title === "string" ? { title: trimCap(update.title, 300) } : {}),
              ...(typeof update.kind === "string" ? { kind: update.kind } : {}),
              ...(output
                ? { output: output.text, ...(output.truncated ? { outputTruncated: true } : {}) }
                : {}),
              ...(diffBlock
                ? {
                    diff: {
                      filePath: typeof diffBlock.path === "string" ? diffBlock.path : "",
                      oldText: trimCap(diffBlock.oldText, 4000) ?? "",
                      newText: trimCap(diffBlock.newText, 4000) ?? "",
                    },
                  }
                : {}),
            },
            turnId,
            agentText: null,
            turnCompleted: null,
          };
        }

        if (kind === "plan") {
          return {
            type: "status",
            payload: {
              phase: "plan",
              entries: Array.isArray(update.entries) ? update.entries : [],
            },
            turnId,
            agentText: null,
            turnCompleted: null,
          };
        }

        if (kind === "usage_update") {
          const usage = normalizeAcpUsage(update);
          if (!usage) return null;
          return {
            type: "status",
            payload: { phase: "token_usage" },
            turnId,
            agentText: null,
            turnCompleted: null,
            ephemeral: true,
            usage,
          };
        }

        if (kind === "current_mode_update" && typeof update.currentModeId === "string" && update.currentModeId) {
          return {
            type: "status",
            payload: {
              phase: "runtime_notice",
              modeId: update.currentModeId.slice(0, 64),
              text: `模式已切换为 ${update.currentModeId.slice(0, 64)}`,
            },
            turnId,
            agentText: null,
            turnCompleted: null,
            ephemeral: true,
          };
        }

        if (kind === "session_info_update") {
          const title = trimCap(update.title, 200);
          if (!title) return null;
          return {
            type: "status",
            payload: {
              phase: "session_info_updated",
              title,
            },
            turnId,
            agentText: null,
            turnCompleted: null,
            ephemeral: true,
          };
        }
      }

      return null;
    },
  };
}

export const antigravityAdapter: RuntimeAdapter = createAcpAdapter({
  runtime: "antigravity",
  label: "Antigravity (agy)",
  defaultArgs: ["acp"],
});

export const acpAdapter: RuntimeAdapter = createAcpAdapter({
  runtime: "acp",
  label: "ACP Agent",
  defaultArgs: ["acp"],
});
