import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { basename, resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { IncomingCallMode, RuntimeId } from "@conflux/shared";
import { resolveConfig, type Scope } from "../config.js";
import { APP_VERSION } from "../version.js";
import { openDb, stopWalCheckpoint, type DB } from "../core/db.js";
import { createToolRegistry, getToolRegistry, type ToolRegistry } from "../core/tools.js";
import { ensureProjectForDir } from "../core/projects.js";
import {
  getThread,
  heartbeatThread,
  insertThread,
  isValidIncomingCallMode,
  isValidRuntime,
  listThreads,
  stopThreadIfPresenceOwner,
  updateThread,
} from "../core/threads/store.js";
import {
  getThreadManager,
  ThreadManager,
} from "../core/threads/executor.js";
import { isThreadCurrentlyLive } from "../core/graph.js";
import {
  askThread,
  checkInbox,
  replyMessage,
  waitForMessageOutcome,
} from "../core/messages.js";
import { onWorkflowStepMessageCompleted } from "../core/workflows.js";
import { publishLiveEvent } from "../core/event-bus.js";
import {
  cancelDelegation,
  delegateTask,
  getDelegationResult,
} from "../core/delegation.js";
import { resolveMicaExecutable } from "../core/runtime-env.js";
import {
  createDefaultMicaRunner,
  createMicaClient,
  MicaCliError,
} from "../core/mica/client.js";
import { parseMicaPaneId } from "../core/mica/pane-id.js";
import { getMicaBridge, unbindMicaPane } from "../core/mica/watcher.js";
import { logger } from "../log.js";

const LOCAL_HOST = hostname() || "localhost";

function ok(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function fail(err: unknown) {
  const msg = err instanceof Error ? err.message : String(err);
  return { content: [{ type: "text" as const, text: `Error: ${msg}` }], isError: true };
}

function detectExternalRuntime(): RuntimeId {
  const explicit = process.env.CONFLUX_AGENT_RUNTIME?.trim().toLowerCase();
  if (isValidRuntime(explicit)) return explicit;
  if (process.env.CODEX_THREAD_ID || process.env.CODEX_CI) return "codex";
  if (process.env.CLAUDE_PROJECT_DIR || process.env.CLAUDECODE) return "claude";
  return "claude";
}

function dirLeaf(dirPath: string): string {
  const cleaned = dirPath.replace(/[\\/]+$/, "");
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || basename(cleaned) || "workspace";
}

/**
 * Ensure an external MCP caller (local stdio or remote Streamable HTTP over LAN/Tailscale)
 * is mapped 1:1 to `agent_threads` by its real `session_id` + `cwd` + `host`.
 */
export function ensureMcpThread(
  db: DB,
  opts: {
    id?: string;
    name?: string;
    project_dir?: string;
    host?: string;
    runtime?: RuntimeId;
    external_session_id?: string;
    incoming_call_mode?: IncomingCallMode;
    mica_pane_id?: number | null;
    /** Registration generation token; its connection alone may stop the session. */
    presence_owner?: string;
  } = {},
): string {
  const externalSessionId =
    opts.external_session_id?.trim() ||
    process.env.CONFLUX_EXTERNAL_SESSION_ID?.trim() ||
    opts.id?.trim() ||
    null;

  const id =
    opts.id?.trim() ||
    process.env.CONFLUX_THREAD_ID?.trim() ||
    process.env.CONFLUX_SESSION_ID?.trim() ||
    `ext-${randomUUID().slice(0, 12)}`;

  const existing = getThread(db, id);
  const host = opts.host?.trim() || existing?.host || process.env.CONFLUX_HOST_NAME?.trim() || LOCAL_HOST;
  const isRemoteHost = host.toLowerCase() !== LOCAL_HOST.toLowerCase();
  const rawDir = opts.project_dir?.trim() || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const workdir = isRemoteHost ? rawDir : resolve(rawDir);
  const project = isRemoteHost ? null : ensureProjectForDir(db, workdir);
  // Pane IDs address the Mica instance on this machine. Only stdio callers
  // that omit the option may inherit their own shell's environment.
  const paneId = isRemoteHost
    ? null
    : parseMicaPaneId(
        opts.mica_pane_id === undefined
          ? process.env.MICA_PANE_ID ?? process.env.mica_pane_id
          : opts.mica_pane_id,
      );

  if (existing) {
    // Heartbeat, generation takeover and stopped-state restoration share one
    // IMMEDIATE write transaction: a close committed by the previous owner
    // between the outer read and this point is observed on the in-transaction
    // re-read and undone atomically with the ownership switch. Split
    // statements could strand the new owner on a stopped row (owner=new,
    // state=stopped, offline despite a live connection).
    const registerExisting = db.transaction((): ReturnType<typeof getThread> => {
      const fresh = getThread(db, existing.id);
      if (!fresh) return null;
      heartbeatThread(db, fresh.id);
      const patch: Parameters<typeof updateThread>[2] = {
        ...(fresh.state === "stopped" ? { state: "idle" } : {}),
        ...(paneId !== null && paneId !== fresh.mica_pane_id ? { mica_pane_id: paneId } : {}),
        ...(host && host !== fresh.host ? { host } : {}),
        ...(opts.project_dir?.trim() && workdir !== fresh.workdir ? { workdir } : {}),
        ...(project?.id && fresh.project_id !== project.id ? { project_id: project.id } : {}),
        ...(externalSessionId && !fresh.external_session_id
          ? { external_session_id: externalSessionId }
          : {}),
        ...(opts.name?.trim() && opts.name.trim() !== fresh.name && fresh.kind === "external"
          ? { name: opts.name.trim() }
          : {}),
        ...(opts.incoming_call_mode && isValidIncomingCallMode(opts.incoming_call_mode)
          ? { incoming_call_mode: opts.incoming_call_mode }
          : {}),
        ...(opts.presence_owner && opts.presence_owner !== fresh.presence_owner
          ? { presence_owner: opts.presence_owner }
          : {}),
      };
      return Object.keys(patch).length > 0 ? updateThread(db, fresh.id, patch) : fresh;
    });
    const registered = registerExisting.immediate();
    if (registered) {
      if (registered.mica_pane_id !== existing.mica_pane_id) {
        getMicaBridge()?.notifyBindingChanged();
      }
      publishLiveEvent({
        type: "thread.updated",
        project_id: registered.project_id,
        thread_id: registered.id,
        payload: { action: "heartbeat", thread: registered },
      });
      return existing.id;
    }
    // The row vanished mid-registration (deleted concurrently): fall through
    // and recreate it under the same id.
  }

  const runtime = opts.runtime && isValidRuntime(opts.runtime) ? opts.runtime : detectExternalRuntime();
  const name = opts.name?.trim() || `${runtime}-${dirLeaf(workdir)}`;
  const created = insertThread(db, {
    id,
    project_id: project?.id ?? null,
    name,
    kind: "external",
    runtime,
    state: "idle",
    approval_mode: "ask",
    incoming_call_mode: opts.incoming_call_mode ?? "auto",
    host,
    workdir,
    external_session_id: externalSessionId ?? id,
    pid: isRemoteHost ? null : process.ppid || null,
    mica_pane_id: paneId,
    presence_owner: opts.presence_owner ?? null,
  });
  if (created.mica_pane_id != null) getMicaBridge()?.notifyBindingChanged();
  // A client just registered: that connection itself vouches liveness, so the
  // session enters the online set immediately instead of waiting for its
  // first tool call.
  heartbeatThread(db, created.id);
  publishLiveEvent({
    type: "thread.updated",
    project_id: created.project_id,
    thread_id: created.id,
    payload: { action: "registered", thread: getThread(db, id) ?? created },
  });
  return id;
}

function resolvePeerTarget(db: DB, rawTarget: string): string {
  const key = rawTarget.trim();
  const direct = getThread(db, key);
  if (direct) return direct.id;

  const all = listThreads(db);
  const byExtId = all.find((t) => t.external_session_id === key);
  if (byExtId) return byExtId.id;

  const lower = key.toLowerCase();
  const byName = all.filter((t) => t.name.toLowerCase() === lower && isThreadCurrentlyLive(t));
  if (byName.length === 1) return byName[0].id;
  const anyByName = all.filter((t) => t.name.toLowerCase() === lower);
  if (anyByName.length === 1) return anyByName[0].id;

  return key;
}

// ---------------------------------------------------------------------------
// Dynamic Tool Registry -> MCP bridge
// ---------------------------------------------------------------------------

/** Per-server teardown callbacks (subscription + registered tool handles). */
const mcpToolBridges = new WeakMap<McpServer, () => void>();

/** Detach one server's dynamic tool exposure (idempotent). */
export function disposeMcpToolBridge(server: McpServer): void {
  const dispose = mcpToolBridges.get(server);
  if (!dispose) return;
  mcpToolBridges.delete(server);
  try {
    dispose();
  } catch (err) {
    logger.warn({ err }, "mcp tool bridge dispose failed");
  }
}

/** Translate one JSON Schema property into an equivalent zod type for MCP. */
function jsonSchemaPropToZod(prop: Record<string, unknown>): z.ZodType {
  if (
    Array.isArray(prop.enum) &&
    prop.enum.length > 0 &&
    prop.enum.every((v) => typeof v === "string")
  ) {
    return z.enum(prop.enum as [string, ...string[]]);
  }
  switch (prop.type) {
    case "string": {
      let schema = z.string();
      if (typeof prop.minLength === "number") schema = schema.min(prop.minLength);
      if (typeof prop.maxLength === "number") schema = schema.max(prop.maxLength);
      return schema;
    }
    case "integer":
    case "number": {
      let schema = prop.type === "integer" ? z.number().int() : z.number();
      if (typeof prop.minimum === "number") schema = schema.min(prop.minimum);
      if (typeof prop.maximum === "number") schema = schema.max(prop.maximum);
      return schema;
    }
    case "boolean":
      return z.boolean();
    case "array":
      return z.array(z.unknown());
    case "object":
      return z.record(z.string(), z.unknown());
    default:
      // Unknown/untyped properties stay permissive: the gateway's own JSON
      // Schema validator rejects bad input before the handler ever runs.
      return z.unknown();
  }
}

/** Build the MCP parameters shape from a tool descriptor's JSON Schema. */
function jsonSchemaToZodShape(schema: Record<string, unknown>): Record<string, z.ZodType> {
  const rawProps = schema.properties;
  if (!rawProps || typeof rawProps !== "object" || Array.isArray(rawProps)) return {};
  const props = rawProps as Record<string, unknown>;
  const required = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((k): k is string => typeof k === "string")
      : [],
  );
  const shape: Record<string, z.ZodType> = {};
  for (const [key, rawProp] of Object.entries(props)) {
    if (!rawProp || typeof rawProp !== "object" || Array.isArray(rawProp)) continue;
    const base = jsonSchemaPropToZod(rawProp as Record<string, unknown>);
    shape[key] = required.has(key) ? base : base.optional();
  }
  return shape;
}

/**
 * Mirror every `enabled && expose_to_mcp` registry tool onto this MCP server
 * under the `conflux_tool__` namespace and keep the mirror in sync (register /
 * update / remove + `sendToolListChanged`) whenever tools or policies change.
 * MCP invocations execute through `ToolRegistry.invoke()` with
 * `callerKind: "mcp"` and the calling peer's thread id.
 */
function attachToolRegistryToMcpServer(
  server: McpServer,
  registry: ToolRegistry,
  currentThreadId: () => string,
): void {
  const handles = new Map<string, RegisteredTool>();

  const sync = () => {
    const exposed = registry.listTools().filter((t) => t.enabled && t.expose_to_mcp);
    const exposedNames = new Set(exposed.map((t) => t.name));

    for (const [name, handle] of handles) {
      if (exposedNames.has(name)) continue;
      handles.delete(name);
      try {
        handle.remove();
      } catch (err) {
        logger.warn({ err, tool: name }, "failed to remove mcp tool handle");
      }
    }

    for (const descriptor of exposed) {
      const existing = handles.get(descriptor.name);
      if (existing) {
        try {
          existing.update({
            title: descriptor.title,
            description: descriptor.description,
            paramsSchema: jsonSchemaToZodShape(descriptor.input_schema),
          });
        } catch (err) {
          logger.warn({ err, tool: descriptor.name }, "failed to update mcp tool handle");
        }
        continue;
      }
      try {
        const handle = server.registerTool(
          descriptor.mcp_name,
          {
            title: descriptor.title,
            description: descriptor.description,
            inputSchema: jsonSchemaToZodShape(descriptor.input_schema),
          },
          async (args) => {
            try {
              const result = await registry.invoke(
                descriptor.name,
                (args ?? {}) as Record<string, unknown>,
                { callerKind: "mcp", threadId: currentThreadId() },
              );
              return ok(result);
            } catch (err) {
              return fail(err);
            }
          },
        );
        handles.set(descriptor.name, handle);
      } catch (err) {
        logger.warn({ err, tool: descriptor.name }, "failed to expose tool over mcp");
      }
    }
  };

  const unsubscribe = registry.onToolsChanged(sync);
  sync();
  mcpToolBridges.set(server, () => {
    unsubscribe();
    for (const handle of handles.values()) {
      try {
        handle.remove();
      } catch {
        // server already closed
      }
    }
    handles.clear();
  });
}

export function createMcpServer(
  db: DB,
  defaultThreadId?: string,
  peerMeta: {
    host?: string;
    project_dir?: string;
    runtime?: RuntimeId;
    name?: string;
    allowMicaEnv?: boolean;
  } = {},
  opts: { threadManager?: ThreadManager | null; toolRegistry?: ToolRegistry | null } = {},
): McpServer {
  let currentThreadId =
    defaultThreadId ||
    ensureMcpThread(db, {
      host: peerMeta.host,
      project_dir: peerMeta.project_dir,
      runtime: peerMeta.runtime,
      name: peerMeta.name,
      mica_pane_id: peerMeta.allowMicaEnv === false ? null : undefined,
    });

  const server = new McpServer({
    name: "conflux",
    version: APP_VERSION,
  });

  // Every liveness voucher this server writes goes through one helper so the
  // self-beat policy stays uniform across tools.
  const touchHeartbeat = () => {
    heartbeatThread(db, currentThreadId);
  };

  // Delegation tools drive the local ThreadManager: prefer the explicitly
  // injected owner (multi-instance HTTP tests / production), else the global.
  const resolveThreadManager = (): ThreadManager => {
    const manager = opts.threadManager ?? getThreadManager();
    if (!manager) {
      throw Object.assign(
        new Error("ThreadManager 不可用：Conflux 执行器未运行，无法委派任务"),
        { statusCode: 503 },
      );
    }
    return manager;
  };

  // ---- 4 Golden Inter-Agent Mesh Tools ----

  server.tool(
    "list_peers",
    "List currently online peer Agents across local and LAN/Tailscale machines (strict 1:1 session_id + cwd + host).",
    {
      include_offline: z.boolean().optional(),
      host: z.string().optional(),
    },
    async (args) => {
      try {
        touchHeartbeat();
        const nowMs = Date.now();
        let peers = listThreads(db).map((t) => ({
          id: t.id,
          name: t.name,
          host: t.host,
          workdir: t.workdir,
          runtime: t.runtime,
          kind: t.kind,
          state: t.state,
          incoming_call_mode: t.incoming_call_mode,
          external_session_id: t.external_session_id ?? null,
          mica_pane_id: t.mica_pane_id ?? null,
          live: isThreadCurrentlyLive(t, nowMs),
          is_self: t.id === currentThreadId,
        }));
        if (!args.include_offline) {
          peers = peers.filter((p) => p.live);
        }
        if (args.host?.trim()) {
          const targetHost = args.host.trim().toLowerCase();
          peers = peers.filter((p) => p.host.toLowerCase() === targetHost);
        }
        return ok({ self_id: currentThreadId, peers });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "ask_peer",
    "Ask another online peer Agent a question, optionally attaching code/diff context and waiting synchronously for a reply.",
    {
      to: z.string().min(1).describe("Target peer id, external_session_id, or unique name"),
      question: z.string().min(1).describe("Concise question or request for the peer"),
      context: z
        .string()
        .max(40_000)
        .optional()
        .describe("Optional code snippet or git diff for cross-machine peers"),
      wait_seconds: z
        .number()
        .int()
        .min(0)
        .max(60)
        .optional()
        .describe("Optional seconds to wait synchronously for reply_peer (0 = fire-and-forget)"),
    },
    async (args) => {
      try {
        const targetId = resolvePeerTarget(db, args.to);
        const res = await askThread(db, {
          from_thread: currentThreadId,
          to_thread: targetId,
          question: args.question,
          context: args.context ?? null,
        });
        if (args.wait_seconds && args.wait_seconds > 0) {
          const outcome = await waitForMessageOutcome(db, res.message.id, args.wait_seconds);
          return ok({
            ...res,
            message: outcome.message,
            reply: outcome.message.reply,
            timed_out: outcome.timed_out,
          });
        }
        return ok(res);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "check_inbox",
    "Heartbeat this peer and read pending incoming questions addressed to it (including any attached diff context).",
    {},
    async () => {
      try {
        return ok({ self_id: currentThreadId, messages: checkInbox(db, currentThreadId) });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "reply_peer",
    "Reply to a pending message addressed to this peer, waking any caller waiting on ask_peer.",
    {
      message_id: z.number().int().positive(),
      reply: z.string().min(1),
    },
    async (args) => {
      try {
        const msg = replyMessage(db, args.message_id, currentThreadId, args.reply);
        await onWorkflowStepMessageCompleted(db, args.message_id, { ok: true, output: args.reply });
        return ok({ message: msg });
      } catch (err) {
        return fail(err);
      }
    },
  );

  // Optional identity helper for remote sessions to declare explicit name / cwd / host / incoming policy
  server.tool(
    "register_peer",
    "Declare or update this peer's display name, original working directory, hostname, and incoming-call policy.",
    {
      name: z.string().min(1).max(120),
      cwd: z.string().optional(),
      host: z.string().optional(),
      runtime: z.enum(["claude", "codex", "antigravity", "acp"]).optional(),
      session_id: z.string().optional(),
      incoming_call_mode: z.enum(["auto", "ask", "dnd"]).optional(),
    },
    async (args) => {
      try {
        currentThreadId = ensureMcpThread(db, {
          id: args.session_id?.trim() || currentThreadId,
          name: args.name,
          project_dir: args.cwd,
          host: args.host ?? getThread(db, currentThreadId)?.host,
          runtime: args.runtime,
          external_session_id: args.session_id,
          incoming_call_mode: args.incoming_call_mode,
          mica_pane_id: peerMeta.allowMicaEnv === false ? null : undefined,
        });
        return ok({ peer: getThread(db, currentThreadId) });
      } catch (err) {
        return fail(err);
      }
    },
  );

  // Read-only thin adapter over the core Mica bridge so agents can inspect
  // terminal output without stealing focus or altering scrollback state.
  server.tool(
    "read_mica_snapshot",
    "Read a side-effect-free plain-text snapshot (screen and optional scrollback) from a bound Mica terminal pane.",
    {
      thread_id: z
        .string()
        .min(1)
        .optional()
        .describe("Target thread id, external_session_id, or unique peer name (defaults to caller thread)"),
      pane_id: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Explicit Mica pane_id (overrides thread_id lookup when provided)"),
      scrollback: z
        .boolean()
        .optional()
        .describe("Include scrollback history above the visible viewport (default: true)"),
      lines: z
        .number()
        .int()
        .min(1)
        .max(2000)
        .optional()
        .describe("Maximum physical lines to return from the tail (default: 80)"),
    },
    async (args) => {
      try {
        touchHeartbeat();
        let paneId: number;
        let resolvedThreadId: string | null = null;
        if (args.pane_id != null) {
          paneId = args.pane_id;
        } else {
          const targetId = args.thread_id ? resolvePeerTarget(db, args.thread_id) : currentThreadId;
          const thread = getThread(db, targetId);
          if (!thread) {
            throw new Error(`thread not found: ${args.thread_id ?? currentThreadId}`);
          }
          if (thread.mica_pane_id == null) {
            throw new Error(`thread "${thread.name}" is not bound to a Mica pane`);
          }
          paneId = thread.mica_pane_id;
          resolvedThreadId = thread.id;
        }

        const micaClient =
          getMicaBridge()?.client() ??
          createMicaClient(createDefaultMicaRunner(resolveMicaExecutable(db)));
        try {
          const snapshot = await micaClient.read(paneId, {
            scrollback: args.scrollback ?? true,
            lines: args.lines ?? 80,
          });
          return ok({ thread_id: resolvedThreadId, ...snapshot });
        } catch (err) {
          if (err instanceof MicaCliError && err.code === "bad_target") {
            unbindMicaPane(db, paneId, "mcp_read_bad_target");
            getMicaBridge()?.notifyBindingChanged();
            throw new Error(
              `Mica pane #${paneId} is closed or no longer exists; stale binding cleared`,
              { cause: err },
            );
          }
          throw err;
        }
      } catch (err) {
        return fail(err);
      }
    },
  );

  // ---- Native Delegation Tools (orchestrator -> managed worker threads) ----

  server.tool(
    "delegate_task",
    "Delegate a bounded coding or read-only audit task to a managed worker Agent thread (optionally in an isolated git worktree), with strict no-commit/no-push guardrails. Reuse a previous worker via thread_id for delta rework.",
    {
      runtime: z.enum(["claude", "codex", "antigravity", "acp"]).describe("Worker engine runtime"),
      cwd: z.string().min(1).describe("Absolute working directory for the worker"),
      brief: z.string().min(1).describe("Task brief handed to the worker (wrapped in delegation guardrails)"),
      mode: z
        .enum(["implement", "read_only"])
        .optional()
        .describe("implement = may edit files (uncommitted); read_only = strict audit, no mutations (default: implement)"),
      use_worktree: z
        .boolean()
        .optional()
        .describe("Create an isolated git worktree for same-repo parallel writes (default: false; requires a git repo)"),
      approval_mode: z
        .enum(["ask", "auto"])
        .optional()
        .describe("Worker approval mode (default: inherit this caller thread's mode, else ask)"),
      thread_id: z
        .string()
        .optional()
        .describe("Existing delegated worker thread id to send a delta rework prompt to"),
      name: z.string().max(120).optional().describe("Optional display name for the worker thread"),
      model: z.string().max(200).optional().describe("Optional model override for the worker"),
      wait_seconds: z
        .number()
        .int()
        .min(0)
        .max(300)
        .optional()
        .describe("Seconds to wait synchronously for completion / waiting_approval / failure (0 = fire-and-forget)"),
    },
    async (args) => {
      try {
        touchHeartbeat();
        const manager = resolveThreadManager();
        const res = await delegateTask(db, manager, currentThreadId, {
          runtime: args.runtime,
          cwd: args.cwd,
          brief: args.brief,
          ...(args.mode ? { mode: args.mode } : {}),
          ...(args.use_worktree !== undefined ? { use_worktree: args.use_worktree } : {}),
          ...(args.approval_mode ? { approval_mode: args.approval_mode } : {}),
          ...(args.thread_id ? { thread_id: args.thread_id } : {}),
          ...(args.name ? { name: args.name } : {}),
          ...(args.model ? { model: args.model } : {}),
          ...(args.wait_seconds !== undefined ? { wait_seconds: args.wait_seconds } : {}),
        });
        return ok(res);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "get_delegation_result",
    "Inspect a delegated task's live outcome: status, final message, touched files, diff stat, unified diff, and read-only violations.",
    {
      thread_id: z.string().min(1).describe("Delegated worker thread id"),
      run_id: z.number().int().positive().optional().describe("Specific run id (defaults to the latest run)"),
      include_diff: z.boolean().optional().describe("Include the unified diff payload (default: true)"),
    },
    async (args) => {
      try {
        touchHeartbeat();
        const manager = resolveThreadManager();
        const res = getDelegationResult(db, manager, {
          thread_id: args.thread_id,
          ...(args.run_id !== undefined ? { run_id: args.run_id } : {}),
          ...(args.include_diff !== undefined ? { include_diff: args.include_diff } : {}),
        });
        return ok(res);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "cancel_delegation",
    "Abort an active delegated task. Never deletes files or reverts the git working tree — the orchestrator keeps review ownership.",
    {
      thread_id: z.string().min(1).describe("Delegated worker thread id"),
      run_id: z.number().int().positive().optional().describe("Specific run id to abort (defaults to the latest run)"),
    },
    async (args) => {
      try {
        touchHeartbeat();
        const manager = resolveThreadManager();
        const res = await cancelDelegation(db, manager, {
          thread_id: args.thread_id,
          ...(args.run_id !== undefined ? { run_id: args.run_id } : {}),
        });
        return ok(res);
      } catch (err) {
        return fail(err);
      }
    },
  );

  // ---- Dynamic Tool Registry exposure (conflux_tool__ namespaced) ----
  // All Conflux tools registered in the unified ToolRegistry with
  // enabled && expose_to_mcp are mirrored onto this MCP server and kept in
  // sync (add/remove/update + sendToolListChanged) as policies change.
  const toolRegistry = opts.toolRegistry ?? getToolRegistry() ?? createToolRegistry(db);
  attachToolRegistryToMcpServer(server, toolRegistry, () => currentThreadId);

  return server;
}

export async function startMcpServer(opts: { scope?: Scope; overrideDataDir?: string } = {}): Promise<void> {
  const config = resolveConfig(opts.scope ?? "global", opts.overrideDataDir);
  const db = openDb(config);
  // Each registration mints its own generation token: only this connection's
  // close may stop the session, so a reconnect that supersedes us turns our
  // late close into an atomic conditional no-op.
  const presenceOwner = randomUUID();
  const threadId = ensureMcpThread(db, { presence_owner: presenceOwner });
  // stdio runs in its own process: when no shared executor exists, own a local
  // ThreadManager so delegation tools still work; tear it down with the transport.
  const sharedManager = getThreadManager();
  const localManager = sharedManager ?? new ThreadManager(db);
  if (!sharedManager) {
    // Keep stdio-spawned workers heartbeating (graph liveness in the HTTP
    // server process depends on it) and re-pump after transient failures.
    localManager.startQueuePolling();
  }
  const server = createMcpServer(db, threadId, {}, { threadManager: localManager });
  const transport = new StdioServerTransport();

  const beat = setInterval(() => {
    try {
      if (db.open) heartbeatThread(db, threadId);
    } catch {
      // ignore transient lock
    }
  }, 30_000);
  beat.unref();

  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    clearInterval(beat);
    disposeMcpToolBridge(server);
    try {
      if (db.open) stopThreadIfPresenceOwner(db, threadId, presenceOwner);
    } catch {
      // ignore on exit
    }
    if (!sharedManager) {
      try {
        await localManager.shutdown();
      } catch {
        // ignore teardown races on exit
      }
    }
    stopWalCheckpoint(db);
    if (db.open) db.close();
  };
  process.once("SIGINT", cleanup);
  process.once("SIGTERM", cleanup);
  // Graceful stdio close (parent CLI exited without a signal) must also take
  // the session offline in time instead of waiting for TTL convergence.
  transport.onclose = cleanup;

  logger.info({ threadId, dbPath: config.dbPath }, "conflux mcp mesh server starting on stdio");
  await server.connect(transport);
}
