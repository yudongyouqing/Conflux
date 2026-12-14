import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type {
  Options as ClaudeSdkOptions,
  PermissionResult,
  Query as ClaudeSdkQuery,
  SDKMessage,
  SDKUserMessage,
  SlashCommand,
} from "@anthropic-ai/claude-agent-sdk" with { "resolution-mode": "import" };
import { splitModelEffort } from "@conflux/shared";
import type { ManagedConnection, ManagedLaunchConfig, ManagedProcessLike } from "../managed/adapter.js";
import { parseClaudeSdkModelList, type ClaudeSdkModelItem } from "../cli-probe.js";
import { RpcClosedError, type RpcHandlers } from "../managed-codex/rpc.js";

/**
 * Official `@anthropic-ai/claude-agent-sdk` bridge implementing Conflux's
 * ManagedConnection & ManagedProcessLike contracts.
 *
 * Reuses the user's local Claude CLI authentication (via `settingSources` and
 * `pathToClaudeCodeExecutable`) with zero separate API key requirement, while
 * exposing native `canUseTool` (for `AskUserQuestion` & tool approvals),
 * `interrupt()`, `setModel()`, and `supportedCommands()`.
 */

export type ClaudeSdkQueryFn = (params: {
  prompt: string | AsyncIterable<SDKUserMessage>;
  options?: ClaudeSdkOptions;
}) => ClaudeSdkQuery;

interface PendingToolApproval {
  originalInput: Record<string, unknown>;
  resolve: (result: PermissionResult) => void;
}

class AsyncMessageChannel<T> implements AsyncIterable<T> {
  private queue: T[] = [];
  private waiters: Array<(res: IteratorResult<T>) => void> = [];
  private closed = false;

  push(item: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: item, done: false });
    } else {
      this.queue.push(item);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length > 0) {
      this.waiters.shift()!({ value: undefined as unknown as T, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (this.queue.length > 0) {
          return Promise.resolve({ value: this.queue.shift()!, done: false });
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined as unknown as T, done: true });
        }
        return new Promise((resolve) => {
          this.waiters.push(resolve);
        });
      },
    };
  }
}

export function normalizeClaudeAnswers(
  answers: Record<string, string | string[]> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!answers) return out;
  for (const [key, val] of Object.entries(answers)) {
    if (Array.isArray(val)) {
      out[key] = val.map(String).filter(Boolean).join(", ");
    } else if (typeof val === "string") {
      out[key] = val;
    }
  }
  return out;
}

let sdkGenCounter = 0;

function readMcpServersFromConfig(configPath?: string | null): ClaudeSdkOptions["mcpServers"] | undefined {
  if (!configPath) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(configPath, "utf8")) as {
      mcpServers?: ClaudeSdkOptions["mcpServers"];
    };
    return parsed?.mcpServers;
  } catch {
    return undefined;
  }
}

export class ClaudeSdkConnection implements ManagedConnection {
  readonly generation = ++sdkGenCounter;

  private readonly launch: ManagedLaunchConfig;
  private readonly handlers: RpcHandlers;
  private readonly queryLoader: () => Promise<ClaudeSdkQueryFn>;
  private readonly inputChannel = new AsyncMessageChannel<SDKUserMessage>();

  private sdkQuery: ClaudeSdkQuery | null = null;
  private closed = false;
  private seq = 0;
  private observedSessionId: string | null;
  private observedModel: string | null = null;
  private activeTurnId: string | null = null;
  private interruptRequested = false;
  private cachedCommands: SlashCommand[] = [];
  private cachedModels: string[] = [];
  private stderrChunks: string[] = [];
  private pendingApprovals = new Map<string, PendingToolApproval>();

  private resolveExited!: (res: { code: number | null; signal: NodeJS.Signals | null }) => void;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;

  constructor(
    launch: ManagedLaunchConfig,
    handlers: RpcHandlers = {},
    queryLoader?: () => Promise<ClaudeSdkQueryFn>,
  ) {
    this.launch = launch;
    this.handlers = handlers;
    this.observedSessionId = launch.sdkOptions?.resumeSessionId ?? null;
    this.queryLoader =
      queryLoader ??
      (async () => {
        const mod = await import("@anthropic-ai/claude-agent-sdk");
        return mod.query as ClaudeSdkQueryFn;
      });
    this.exited = new Promise((resolve) => {
      this.resolveExited = resolve;
    });
  }

  stderrTail(): string {
    return this.stderrChunks.join("");
  }

  private async ensureQueryStarted(): Promise<ClaudeSdkQuery> {
    if (this.sdkQuery) return this.sdkQuery;
    const queryFn = await this.queryLoader();
    const mcpServers = readMcpServersFromConfig(this.launch.sdkOptions?.mcpConfigPath);

    const options: ClaudeSdkOptions = {
      cwd: this.launch.cwd,
      env: this.launch.env,
      settingSources: ["user", "project", "local"],
      ...(this.launch.executable ? { pathToClaudeCodeExecutable: this.launch.executable } : {}),
      ...(this.launch.sdkOptions?.model ? { model: this.launch.sdkOptions.model } : {}),
      ...(this.launch.sdkOptions?.effort
        ? { effort: this.launch.sdkOptions.effort as ClaudeSdkOptions["effort"] }
        : {}),
      ...(this.launch.sdkOptions?.resumeSessionId
        ? { resume: this.launch.sdkOptions.resumeSessionId }
        : {}),
      ...(this.launch.sdkOptions?.appendSystemPrompt
        ? {
            systemPrompt: {
              type: "preset",
              preset: "claude_code",
              append: this.launch.sdkOptions.appendSystemPrompt,
            },
          }
        : {}),
      ...(mcpServers ? { mcpServers } : {}),
      stderr: (data: string) => {
        this.stderrChunks.push(data);
        if (this.stderrChunks.length > 40) this.stderrChunks.shift();
      },
      canUseTool: async (toolName, input, opts): Promise<PermissionResult> => {
        if (this.closed) {
          return { behavior: "deny", message: "Claude SDK session closed" };
        }
        const reqId = `cfx_sdk_req_${++this.seq}_${randomUUID().slice(0, 8)}`;
        const rawInput =
          input && typeof input === "object" && !Array.isArray(input)
            ? (input as Record<string, unknown>)
            : {};

        return new Promise<PermissionResult>((resolve) => {
          const onAbort = () => {
            if (this.pendingApprovals.delete(reqId)) {
              resolve({ behavior: "deny", message: "Cancelled by signal" });
            }
          };
          opts.signal?.addEventListener("abort", onAbort, { once: true });

          this.pendingApprovals.set(reqId, {
            originalInput: rawInput,
            resolve: (result) => {
              opts.signal?.removeEventListener("abort", onAbort);
              resolve(result);
            },
          });

          this.handlers.onServerRequest?.(reqId, "claude/can_use_tool", {
            subtype: "can_use_tool",
            tool_name: toolName,
            input: rawInput,
            threadId: this.observedSessionId ?? undefined,
            turnId: this.activeTurnId ?? undefined,
          });
        });
      },
    };

    const q = queryFn({ prompt: this.inputChannel, options });
    this.sdkQuery = q;
    void this.consumeStream(q);
    return q;
  }

  private async consumeStream(q: ClaudeSdkQuery): Promise<void> {
    try {
      for await (const raw of q) {
        if (this.closed) break;
        this.handleSdkMessage(raw);
      }
      this.finishExit(0, null);
    } catch (err) {
      if (!this.closed) {
        const message = err instanceof Error ? err.message : String(err);
        this.stderrChunks.push(`${message}\n`);
        this.handlers.onProtocolError?.(message);
      }
      this.finishExit(1, null);
    }
  }

  private handleSdkMessage(msg: SDKMessage): void {
    const rec = msg as unknown as Record<string, unknown>;
    if (typeof rec.session_id === "string" && rec.session_id) {
      this.observedSessionId = rec.session_id;
    }

    if (rec.type === "system") {
      if (rec.subtype === "init") {
        if (typeof rec.model === "string" && rec.model.trim()) {
          this.observedModel = rec.model.trim();
        }
        if (Array.isArray(rec.slash_commands)) {
          const names = rec.slash_commands.filter((v): v is string => typeof v === "string");
          if (names.length > 0 && this.cachedCommands.length === 0) {
            this.cachedCommands = names.map((name) => ({
              name,
              description: "",
              argumentHint: "",
            }));
          }
        }
      }
      this.handlers.onNotification?.("claude/system", {
        ...rec,
        turnId: this.activeTurnId,
      });
      return;
    }

    if (rec.type === "assistant") {
      this.handlers.onNotification?.("claude/assistant", {
        ...rec,
        turnId: this.activeTurnId,
      });
      return;
    }

    if (rec.type === "user") {
      this.handlers.onNotification?.("claude/user", {
        ...rec,
        turnId: this.activeTurnId,
      });
      return;
    }

    if (rec.type === "result") {
      const turnId = this.activeTurnId;
      const interrupted = this.interruptRequested;
      this.activeTurnId = null;
      this.interruptRequested = false;
      this.handlers.onNotification?.("claude/result", {
        ...rec,
        turnId,
        interrupted,
      });
    }
  }

  private finishExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (!this.closed) {
      this.closed = true;
      this.inputChannel.close();
      for (const [, pending] of this.pendingApprovals) {
        pending.resolve({ behavior: "deny", message: "Claude SDK session ended" });
      }
      this.pendingApprovals.clear();
    }
    this.resolveExited({ code, signal });
  }

  async request(method: string, params?: unknown): Promise<unknown> {
    if (this.closed) throw new RpcClosedError();
    const p = (params ?? {}) as Record<string, unknown>;

    if (method === "initialize") {
      const q = await this.ensureQueryStarted();
      try {
        if (typeof q.supportedCommands === "function") {
          this.cachedCommands = await q.supportedCommands();
        }
      } catch {
        // Non-fatal: system/init frame also supplies slash_commands.
      }
      return {
        session_id: this.observedSessionId,
        commands: this.cachedCommands,
      };
    }

    if (method === "session/start") {
      const configured = typeof p.sessionId === "string" && p.sessionId ? p.sessionId : null;
      const sid = this.observedSessionId ?? configured ?? randomUUID();
      this.observedSessionId = sid;
      return { session_id: sid };
    }

    if (method === "session/resume") {
      const requested = typeof p.threadId === "string" ? p.threadId : "";
      const sid = this.observedSessionId ?? requested;
      if (!sid) throw new Error("claude sdk resume requires a session id");
      this.observedSessionId = sid;
      return { session_id: sid };
    }

    if (method === "turn/start") {
      await this.ensureQueryStarted();
      const text = typeof p.text === "string" ? p.text : "";
      const turnId = `claude-sdk-turn-${++this.seq}-${randomUUID().slice(0, 8)}`;
      this.activeTurnId = turnId;
      this.interruptRequested = false;
      this.inputChannel.push({
        type: "user",
        session_id: this.observedSessionId ?? "",
        parent_tool_use_id: null,
        message: { role: "user", content: text },
      });
      return { turnId };
    }

    if (method === "turn/steer") {
      if (!this.activeTurnId) {
        return { accepted: false, reason: "no active turn" };
      }
      const text = typeof p.text === "string" ? p.text : "";
      this.inputChannel.push({
        type: "user",
        session_id: this.observedSessionId ?? "",
        parent_tool_use_id: null,
        priority: "next",
        message: { role: "user", content: text },
      });
      return { accepted: true };
    }

    if (method === "turn/interrupt") {
      this.interruptRequested = true;
      await this.sdkQuery?.interrupt();
      return { ok: true };
    }

    if (method === "session/setModel") {
      const raw = typeof p.model === "string" ? p.model : "";
      const { model, effort } = splitModelEffort(raw);
      // Effort changes require restarting the SDK query with the new `effort` option.
      if (effort && effort !== (this.launch.sdkOptions?.effort ?? "")) {
        return { ok: false };
      }
      if (this.sdkQuery && typeof this.sdkQuery.setModel === "function") {
        await this.sdkQuery.setModel(model || undefined);
        if (model) this.observedModel = model;
        return { ok: true };
      }
      return { ok: false };
    }

    if (method === "session/setMode") {
      const mode = typeof p.mode === "string" ? p.mode.trim() : "";
      const q = this.sdkQuery as unknown as {
        setPermissionMode?: (mode: string) => Promise<unknown>;
      } | null;
      if (mode && q && typeof q.setPermissionMode === "function") {
        try {
          await q.setPermissionMode(mode);
          return { ok: true };
        } catch {
          return { ok: false };
        }
      }
      return { ok: false };
    }

    if (method === "session/models") {
      const q = this.sdkQuery as unknown as {
        supportedModels?: () => Promise<ClaudeSdkModelItem[]>;
      } | null;
      if (q && typeof q.supportedModels === "function") {
        try {
          const list = await q.supportedModels();
          if (Array.isArray(list)) {
            const parsed = parseClaudeSdkModelList(list);
            if (parsed.models.length > 0) this.cachedModels = parsed.models;
            if (!this.observedModel && parsed.defaultModel) {
              this.observedModel = parsed.defaultModel;
            }
          }
        } catch {
          // non-fatal: fall back to cached models
        }
      }
      return {
        models: this.cachedModels,
        activeModel: this.observedModel,
      };
    }

    if (method === "commands/list") {
      if (this.sdkQuery && typeof this.sdkQuery.supportedCommands === "function") {
        try {
          this.cachedCommands = await this.sdkQuery.supportedCommands();
        } catch {
          // fall back to cached commands
        }
      }
      return { commands: this.cachedCommands };
    }

    throw new Error(`unsupported claude sdk method: ${method}`);
  }

  respond(id: number | string, result: unknown): void {
    const reqId = String(id);
    const entry = this.pendingApprovals.get(reqId);
    if (!entry) return;
    this.pendingApprovals.delete(reqId);

    const payload = (result ?? {}) as {
      decision?: string;
      message?: string;
      answers?: Record<string, string | string[]>;
    };

    if (payload.decision === "accept") {
      const normalized = normalizeClaudeAnswers(payload.answers);
      const updatedInput =
        Object.keys(normalized).length > 0
          ? { ...entry.originalInput, answers: normalized }
          : entry.originalInput;
      entry.resolve({ behavior: "allow", updatedInput });
      return;
    }

    entry.resolve({
      behavior: "deny",
      message:
        payload.message ??
        (payload.decision === "cancel"
          ? "Cancelled by user in Conflux"
          : "Declined by user in Conflux"),
    });
  }

  respondError(id: number | string, _code: number, message: string): void {
    const reqId = String(id);
    const entry = this.pendingApprovals.get(reqId);
    if (!entry) return;
    this.pendingApprovals.delete(reqId);
    entry.resolve({ behavior: "deny", message });
  }

  handleChunk(_chunk: string): void {
    // SDK manages its own child transport stream.
  }

  handleEnd(): void {
    this.close();
  }

  close(_error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.inputChannel.close();
    for (const [, pending] of this.pendingApprovals) {
      pending.resolve({ behavior: "deny", message: "Claude SDK session closed" });
    }
    this.pendingApprovals.clear();
    try {
      this.sdkQuery?.close();
    } catch {
      // ignore teardown errors
    }
    this.resolveExited({ code: 0, signal: "SIGTERM" });
  }
}

export function spawnClaudeSdkProcess(
  launch: ManagedLaunchConfig,
  handlers: RpcHandlers = {},
  queryLoader?: () => Promise<ClaudeSdkQueryFn>,
): ManagedProcessLike {
  const conn = new ClaudeSdkConnection(launch, handlers, queryLoader);
  return {
    child: { pid: undefined },
    conn,
    exited: conn.exited,
    stderrTail: () => conn.stderrTail(),
    kill: () => conn.close(),
  };
}
