import { randomUUID } from "node:crypto";
import { splitModelEffort } from "@conflux/shared";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { logger } from "../../log.js";
import type { DB } from "../db.js";
import {
  buildThreadEnv,
  cleanSpawnEnv,
  ensureClaudeMcpConfig,
  pinnedMcpLaunch,
  resolveRuntimeExecutable,
  type ThreadLaunchSpec,
} from "../runtime-env.js";
import type {
  AdapterConnection,
  CanonicalApprovalKind,
  ManagedLaunchConfig,
  ManagedLaunchOptions,
  NormalizedHistoryTurn,
  NormalizedNotification,
  RuntimeAdapter,
  ServerRequestClassification,
} from "../managed/adapter.js";
import { ClaudeStreamConnection } from "./stream-connection.js";
import { spawnClaudeSdkProcess } from "./sdk-connection.js";

/**
 * The Claude Code managed adapter: translates Claude Code's native NDJSON
 * stream-json + SDK control protocol into the runtime-agnostic RuntimeAdapter
 * contract driven by core/managed/executor.ts.
 */

const COMMAND_TOOLS = new Set(["Bash", "Shell", "Terminal", "KillShell", "bash", "shell"]);
const USER_INPUT_TOOLS = new Set(["AskUserQuestion", "ask_user_question", "ask_user"]);
const TEXT_CAP = 2000;

function trimCap(value: unknown, cap = TEXT_CAP): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.length > cap ? `${value.slice(0, cap)}…` : value;
}

function sanitizeClaudeApproval(
  kind: CanonicalApprovalKind,
  toolName: string,
  input: Record<string, unknown>,
): Record<string, unknown> {
  if (kind === "userInput") {
    return {
      toolName,
      ...(Array.isArray(input.questions) ? { questions: input.questions } : {}),
      ...(trimCap(input.question) ? { question: trimCap(input.question) } : {}),
      ...(trimCap(input.prompt) ? { prompt: trimCap(input.prompt) } : {}),
    };
  }
  if (kind === "commandExecution") {
    return {
      toolName,
      ...(trimCap(input.command) ? { command: trimCap(input.command) } : {}),
      ...(trimCap(input.description, 400) ? { description: trimCap(input.description, 400) } : {}),
      ...(trimCap(input.cwd, 500) ? { cwd: trimCap(input.cwd, 500) } : {}),
    };
  }
  const filePath =
    trimCap(input.file_path, 500) ??
    trimCap(input.path, 500) ??
    trimCap(input.notebook_path, 500);
  return {
    toolName,
    ...(filePath ? { filePath } : {}),
    ...(trimCap(input.description, 400) ? { description: trimCap(input.description, 400) } : {}),
  };
}

/** Encode a project cwd into Claude Code's ~/.claude/projects/<dir> folder name. */
export function encodeClaudeProjectDir(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9-]/g, "-");
}

/** Read Claude Code's local JSONL transcript for best-effort crash reconciliation. */
export function readClaudeTranscriptTurns(
  sessionId: string,
  cwd: string,
  claudeHome: string = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"),
): NormalizedHistoryTurn[] {
  const transcriptPath = join(
    claudeHome,
    "projects",
    encodeClaudeProjectDir(cwd),
    `${sessionId}.jsonl`,
  );
  if (!existsSync(transcriptPath)) return [];
  try {
    const lines = readFileSync(transcriptPath, "utf8").split(/\r?\n/);
    const turns: NormalizedHistoryTurn[] = [];
    for (const raw of lines) {
      if (!raw.trim()) continue;
      try {
        const entry = JSON.parse(raw) as Record<string, unknown>;
        if (entry.type === "result" && typeof entry.result === "string") {
          turns.push({
            turnId: typeof entry.uuid === "string" ? entry.uuid : `transcript-${turns.length + 1}`,
            status: entry.is_error ? "failed" : "completed",
            errorMessage: entry.is_error ? String(entry.result) : null,
            finalText: entry.is_error ? null : entry.result,
          });
        }
      } catch {
        // skip malformed transcript lines
      }
    }
    return turns;
  } catch {
    return [];
  }
}

export function defaultClaudeLaunch(
  db: DB,
  spec: ThreadLaunchSpec,
  opts?: ManagedLaunchOptions,
): ManagedLaunchConfig {
  const executable = resolveRuntimeExecutable(db, "claude");
  const env = buildThreadEnv(spec, cleanSpawnEnv());
  if (db.name && db.name !== ":memory:") env.CONFLUX_HOME = dirname(db.name);

  const args = [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-prompts",
    "host",
  ];
  if (opts?.resumeThreadId) {
    args.push("--resume", opts.resumeThreadId);
  } else {
    args.push("--session-id", randomUUID());
  }
  const { model: baseModel, effort } = splitModelEffort(spec.model);
  if (baseModel) {
    args.push("--model", baseModel);
  }
  if (effort) {
    args.push("--effort", effort);
  }
  if (spec.instructions?.trim()) {
    args.push("--append-system-prompt", spec.instructions.trim());
  }
  let mcpConfigPath: string | null = null;
  if (db.name && db.name !== ":memory:") {
    try {
      const dataDir = dirname(db.name);
      mcpConfigPath = ensureClaudeMcpConfig(dataDir, spec.id, pinnedMcpLaunch(dataDir));
      args.push("--mcp-config", mcpConfigPath);
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        "managed claude: failed to write pinned MCP config",
      );
    }
  }

  return {
    executable,
    args,
    env,
    cwd: spec.workdir || process.cwd(),
    sdkOptions: {
      model: baseModel || null,
      effort: effort || null,
      appendSystemPrompt: spec.instructions?.trim() || null,
      resumeSessionId: opts?.resumeThreadId ?? null,
      mcpConfigPath,
    },
  };
}

export const claudeAdapter: RuntimeAdapter = {
  runtime: "claude",
  label: "Claude Code",

  defaultLaunch(db, agent, opts) {
    return defaultClaudeLaunch(db as DB, agent, opts);
  },

  createConnection(transport, handlers, options) {
    return new ClaudeStreamConnection(transport, handlers, options);
  },

  spawnProcess(launch, handlers) {
    return spawnClaudeSdkProcess(launch, handlers);
  },

  async setModel(conn, _providerThreadId, model) {
    try {
      const res = (await conn.request("session/setModel", { model })) as { ok?: boolean };
      return res?.ok === true;
    } catch {
      return false;
    }
  },

  async setMode(conn, _providerThreadId, mode) {
    try {
      const res = (await conn.request("session/setMode", { mode })) as { ok?: boolean };
      return res?.ok === true;
    } catch {
      return false;
    }
  },

  async discoverModels(conn) {
    try {
      const res = (await conn.request("session/models")) as {
        models?: string[];
        activeModel?: string | null;
      };
      const models = Array.isArray(res?.models)
        ? res.models.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
        : [];
      const activeModel =
        typeof res?.activeModel === "string" && res.activeModel.trim()
          ? res.activeModel.trim()
          : null;
      if (models.length === 0 && !activeModel) return null;
      return { models, activeModel };
    } catch {
      return null;
    }
  },

  async initialize(conn) {
    const init = (await conn.request("initialize")) as { pid?: number; session_id?: string | null };
    logger.info(
      { pid: init?.pid ?? null, sessionId: init?.session_id ?? null },
      "managed claude stream-json session initialized",
    );
  },

  async startThread(conn) {
    const started = (await conn.request("session/start")) as { session_id?: string };
    const threadId = started?.session_id;
    if (!threadId) throw new Error("claude session/start returned no session id");
    return threadId;
  },

  async resumeThread(conn, agent, threadId) {
    const resumed = (await conn.request("session/resume", { threadId })) as {
      session_id?: string;
      turns?: NormalizedHistoryTurn[];
    };
    const resolvedId = resumed?.session_id ?? threadId;
    if (resolvedId !== threadId) {
      throw new Error(`claude session/resume returned a different session: ${resolvedId}`);
    }
    const turns =
      Array.isArray(resumed?.turns) && resumed.turns.length > 0
        ? resumed.turns
        : readClaudeTranscriptTurns(resolvedId, agent.workdir || process.cwd());
    return { threadId: resolvedId, turns };
  },

  async startTurn(conn, threadId, input) {
    const started = (await conn.request("turn/start", {
      threadId,
      text: input.text,
      clientMessageId: input.clientMessageId,
    })) as { turnId?: string };
    const turnId = started?.turnId;
    if (!turnId) throw new Error("claude turn/start returned no turn id");
    return turnId;
  },

  async steerTurn(conn, threadId, turnId, input) {
    const res = (await conn.request("turn/steer", {
      threadId,
      turnId,
      text: input.text,
      clientMessageId: input.clientMessageId,
    })) as { accepted?: boolean; reason?: string };
    return { accepted: res?.accepted === true, reason: res?.reason };
  },

  async interrupt(conn, threadId, turnId) {
    await conn.request("turn/interrupt", { threadId, turnId });
  },

  respond(conn: AdapterConnection, rpcId, result) {
    conn.respond(rpcId, result);
  },

  classifyServerRequest(method, params, ctx): ServerRequestClassification {
    if (method !== "claude/can_use_tool") {
      logger.warn({ method }, "unhandled claude control request declined");
      return { kind: "refuse", reason: `conflux does not handle ${method}` };
    }
    const p = (params ?? {}) as Record<string, unknown>;
    if (typeof p.threadId === "string" && p.threadId !== ctx.threadId) {
      return { kind: "refuse", reason: "session mismatch" };
    }
    if (!ctx.activeTurnId || (typeof p.turnId === "string" && p.turnId !== ctx.activeTurnId)) {
      return { kind: "refuse", reason: "no matching active turn" };
    }
    const toolName = typeof p.tool_name === "string" && p.tool_name ? p.tool_name : "Tool";
    const rawInput =
      p.input && typeof p.input === "object" && !Array.isArray(p.input)
        ? (p.input as Record<string, unknown>)
        : {};
    const approvalKind: CanonicalApprovalKind = USER_INPUT_TOOLS.has(toolName)
      ? "userInput"
      : COMMAND_TOOLS.has(toolName)
        ? "commandExecution"
        : "fileChange";
    return {
      kind: "approval",
      approvalKind,
      sanitized: sanitizeClaudeApproval(approvalKind, toolName, rawInput),
      turnId: typeof p.turnId === "string" ? p.turnId : ctx.activeTurnId,
    };
  },

  normalizeNotification(method, params): NormalizedNotification | null {
    const p = (params ?? {}) as Record<string, unknown>;
    const turnId = typeof p.turnId === "string" ? p.turnId : null;

    if (method === "claude/assistant") {
      const message = p.message as { content?: Array<Record<string, unknown>> } | undefined;
      const blocks = Array.isArray(message?.content) ? message.content : [];
      const texts: string[] = [];
      const thoughts: string[] = [];
      const tools: Array<Record<string, unknown>> = [];
      let planEntries: Array<{ content: string; status: string }> | null = null;
      for (const b of blocks) {
        if (b?.type === "text" && typeof b.text === "string" && b.text.trim()) {
          texts.push(b.text);
        } else if (b?.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim()) {
          thoughts.push(b.thinking);
        } else if (b?.type === "tool_use" && typeof b.name === "string") {
          const inp =
            b.input && typeof b.input === "object" && !Array.isArray(b.input)
              ? (b.input as Record<string, unknown>)
              : {};
          if (b.name === "TodoWrite" && Array.isArray(inp.todos)) {
            const parsed = inp.todos
              .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === "object"))
              .map((t) => ({
                content:
                  typeof t.activeForm === "string" && t.status === "in_progress" && t.activeForm.trim()
                    ? t.activeForm.trim()
                    : typeof t.content === "string"
                      ? t.content.trim()
                      : "",
                status: typeof t.status === "string" ? t.status : "pending",
              }))
              .filter((t) => t.content.length > 0);
            if (parsed.length > 0) planEntries = parsed;
          }
          const filePath =
            trimCap(inp.file_path, 400) ?? trimCap(inp.path, 400);
          const description = trimCap(inp.description, 200);
          const oldStr = trimCap(inp.old_string, 4000);
          const newStr = trimCap(inp.new_string, 4000) ?? trimCap(inp.content, 4000);
          tools.push({
            name: b.name,
            ...(typeof b.id === "string" ? { id: b.id } : {}),
            ...(description ? { description } : {}),
            ...(trimCap(inp.command, 500) ? { command: trimCap(inp.command, 500) } : {}),
            ...(filePath ? { filePath } : {}),
            ...(oldStr !== undefined || newStr !== undefined
              ? { diff: { filePath: filePath ?? "", oldText: oldStr ?? "", newText: newStr ?? "" } }
              : {}),
          });
        }
      }
      if (texts.length > 0) {
        const merged = texts.join("\n");
        return {
          type: "text",
          payload: {
            text: merged,
            ...(planEntries ? { planEntries } : {}),
          },
          turnId,
          agentText: merged,
          turnCompleted: null,
        };
      }
      if (planEntries && tools.length === 1 && tools[0].name === "TodoWrite") {
        return {
          type: "status",
          payload: { phase: "plan", entries: planEntries },
          turnId,
          agentText: null,
          turnCompleted: null,
        };
      }
      if (tools.length > 0) {
        return {
          type: "tool",
          payload: {
            phase: "start",
            tools,
            ...(planEntries ? { planEntries } : {}),
          },
          turnId,
          agentText: null,
          turnCompleted: null,
        };
      }
      if (thoughts.length > 0) {
        return {
          type: "thinking",
          payload: { text: thoughts.join("\n") },
          turnId,
          agentText: null,
          turnCompleted: null,
        };
      }
      return null;
    }

    if (method === "claude/user") {
      const message = p.message as { content?: Array<Record<string, unknown>> } | undefined;
      const blocks = Array.isArray(message?.content) ? message.content : [];
      const resultBlocks = blocks.filter((b) => b?.type === "tool_result");
      if (resultBlocks.length === 0) return null;
      const toolUseIds = resultBlocks
        .map((b) => (typeof b.tool_use_id === "string" ? b.tool_use_id : null))
        .filter((id): id is string => id !== null);
      return {
        type: "tool",
        payload: {
          phase: "result",
          count: resultBlocks.length,
          ...(toolUseIds.length > 0 ? { toolUseIds } : {}),
        },
        turnId,
        agentText: null,
        turnCompleted: null,
      };
    }

    if (method === "claude/result") {
      const subtype = typeof p.subtype === "string" ? p.subtype : "";
      const isError = p.is_error === true || subtype.startsWith("error");
      const interrupted = p.interrupted === true || subtype === "interrupted";
      const status = interrupted ? "interrupted" : isError ? "failed" : "completed";
      const resultText = typeof p.result === "string" && p.result.trim() ? p.result : null;
      const errorMessage = isError
        ? resultText ?? (typeof p.error === "string" ? p.error : subtype || "claude turn failed")
        : null;
      return {
        type: status === "failed" ? "error" : "status",
        payload: {
          status,
          ...(resultText ? { result: trimCap(resultText, 500) } : {}),
          ...(errorMessage ? { error: errorMessage } : {}),
        },
        turnId,
        agentText: !isError && !interrupted ? resultText : null,
        turnCompleted: {
          turnId,
          status,
          errorMessage,
        },
      };
    }

    if (method === "claude/system") {
      const subtype = typeof p.subtype === "string" ? p.subtype : "";
      if (subtype === "api_retry") {
        const attempt = typeof p.attempt === "number" ? p.attempt : null;
        const maxRetries = typeof p.max_retries === "number" ? p.max_retries : null;
        const errStatus = typeof p.error_status === "number" ? p.error_status : null;
        const errLabel = typeof p.error === "string" ? p.error : "retry";
        return {
          type: "status",
          payload: {
            phase: "api_retry",
            text: `上游 API 暂不可用 (${errStatus ?? errLabel})，正在重试${attempt && maxRetries ? ` (${attempt}/${maxRetries})` : ""}...`,
            attempt,
            maxRetries,
            errorStatus: errStatus,
          },
          turnId,
          agentText: null,
          turnCompleted: null,
        };
      }
      if (subtype === "status" && typeof p.status === "string" && p.status.trim()) {
        return {
          type: "status",
          payload: {
            phase: p.status.trim(),
            text: p.status === "compacting" ? "正在压缩上下文..." : p.status.trim(),
          },
          turnId,
          agentText: null,
          turnCompleted: null,
        };
      }
      if (subtype === "compact_boundary") {
        return {
          type: "status",
          payload: {
            phase: "compacted",
            text: "上下文已完成压缩",
          },
          turnId,
          agentText: null,
          turnCompleted: null,
        };
      }
      return null;
    }

    return null;
  },
};
