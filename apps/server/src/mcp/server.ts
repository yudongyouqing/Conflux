import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { basename, resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import type { IncomingCallMode, RuntimeId } from "@conflux/shared";
import { resolveConfig, type Scope } from "../config.js";
import { APP_VERSION } from "../version.js";
import { openDb, stopWalCheckpoint, type DB } from "../core/db.js";
import { createToolRegistry, getToolRegistry, type ToolRegistry } from "../core/tools.js";
import { findExistingProjectForDir } from "../core/projects.js";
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
  recordRemoteDelegationEdge,
  replyMessage,
  waitForMessageOutcome,
} from "../core/messages.js";
import { onWorkflowStepMessageCompleted } from "../core/workflows.js";
import { publishLiveEvent } from "../core/event-bus.js";
import {
  assertDelegationDepthAllowed,
  assertRemoteDelegationAllowed,
  buildDelegatedPrompt,
  cancelDelegation,
  delegateTask,
  getDelegationResult,
} from "../core/delegation.js";
import { getFederationAggregator } from "../core/federation/registry.js";
import { computeThreadLive } from "../core/threads/live.js";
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

/** True when `host` names THIS machine (local-origin thread, F8-01 boundary). */
export function isLocalHostName(host: string | null | undefined): boolean {
  const normalized = host?.trim().toLowerCase();
  // `localhost` is the schema default / legacy backfill for "this machine",
  // so it must judge as local too — otherwise remote callers could bind or
  // spoof those rows.
  return normalized === LOCAL_HOST.toLowerCase() || normalized === "localhost";
}

function ok(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function fail(err: unknown) {
  const msg = err instanceof Error ? err.message : String(err);
  // Surface structured refusals' HTTP-style status (e.g. [429] depth cap) so
  // MCP tool callers see the same code HTTP callers would.
  const status = (err as { statusCode?: number } | null)?.statusCode;
  const text = typeof status === "number" ? `Error: [${status}] ${msg}` : `Error: ${msg}`;
  return { content: [{ type: "text" as const, text }], isError: true };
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
export async function ensureMcpThread(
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
    /**
     * Non-loopback HTTP registration: apply remote semantics (no local project
     * auto-registration, no pane binding, unresolved workdir) even when the
     * claimed host string collides with this machine's hostname (F8-01).
     */
    force_remote?: boolean;
  } = {},
): Promise<string> {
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
  const isRemoteHost =
    opts.force_remote === true || host.toLowerCase() !== LOCAL_HOST.toLowerCase();
  const rawDir = opts.project_dir?.trim() || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const workdir = isRemoteHost ? rawDir : resolve(rawDir);
  // External MCP/hook sessions attach only to projects the user already registered;
  // never auto-mint junk project rows for ad-hoc directories or temporary worktrees.
  const project = isRemoteHost ? null : findExistingProjectForDir(db, workdir);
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
        // force_remote promises "no pane binding": a stale binding on the row
        // must not survive the remote rebind either.
        ...(opts.force_remote === true && fresh.mica_pane_id != null ? { mica_pane_id: null } : {}),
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
        getMicaBridge(db)?.notifyBindingChanged();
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
  if (created.mica_pane_id != null) getMicaBridge(db)?.notifyBindingChanged();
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

  const aggregator = getFederationAggregator(db);
  const remoteThreads = aggregator ? aggregator.getRemoteThreads() : [];
  const directRemote = remoteThreads.find((t) => t.id === key);
  if (directRemote) return directRemote.id;

  const allLocal = listThreads(db);
  const byExtId = allLocal.find((t) => t.external_session_id === key);
  if (byExtId) return byExtId.id;
  const byRemoteRaw = remoteThreads.filter(
    (t) => t.remote_thread_id === key || t.external_session_id === key,
  );
  if (byRemoteRaw.length === 1) return byRemoteRaw[0].id;

  const lower = key.toLowerCase();
  const combinedLive = [
    ...allLocal.filter((t) => isThreadCurrentlyLive(t)),
    ...remoteThreads.filter((t) => t.live ?? computeThreadLive(t)),
  ];
  const byLiveName = combinedLive.filter((t) => t.name.toLowerCase() === lower);
  if (byLiveName.length === 1) return byLiveName[0].id;

  const anyByName = [...allLocal, ...remoteThreads].filter((t) => t.name.toLowerCase() === lower);
  if (anyByName.length === 1) return anyByName[0].id;

  return key;
}

// ---------------------------------------------------------------------------
// Dynamic Tool Registry -> MCP bridge
// ---------------------------------------------------------------------------
// The schema/sync/policy mirroring lives in core (`core/mcp-tool-bridge.ts`)
// so the Claude SDK in-process bridge reuses the exact same implementation;
// both names stay re-exported here for existing importers.

export {
  attachToolRegistryToMcpServer,
  disposeMcpToolBridge,
} from "../core/mcp-tool-bridge.js";
import { attachToolRegistryToMcpServer, disposeMcpToolBridge } from "../core/mcp-tool-bridge.js";

export async function createMcpServer(
  db: DB,
  defaultThreadId?: string,
  peerMeta: {
    host?: string;
    project_dir?: string;
    runtime?: RuntimeId;
    name?: string;
    allowMicaEnv?: boolean;
  } = {},
  opts: {
    threadManager?: ThreadManager | null;
    toolRegistry?: ToolRegistry | null;
    /**
     * Source address of a non-loopback Streamable HTTP caller (F8-01). Absent
     * (stdio, in-process bridges, loopback HTTP) = fully trusted local session;
     * present = remote posture for identity binding, pane reads and delegation.
     */
    remoteAddress?: string;
  } = {},
): Promise<McpServer> {
  const isRemoteCaller = Boolean(opts.remoteAddress);
  let currentThreadId =
    defaultThreadId ||
    (await ensureMcpThread(db, {
      host: peerMeta.host,
      project_dir: peerMeta.project_dir,
      runtime: peerMeta.runtime,
      name: peerMeta.name,
      mica_pane_id: peerMeta.allowMicaEnv === false ? null : undefined,
    }));
  // F7-03: the delegation depth cap binds to the identity this connection
  // STARTED as, not just the current one — re-registering as a fresh
  // session_id mid-connection must not reset a worker's recursion budget.
  // Residual, accepted: the cap is an anti-runaway guard over self-declared
  // identity chains, not a sandbox — loopback is fully trusted (F8-01), so a
  // deliberately adversarial local process could still mint a fresh root
  // session per connection (or spawn a CLI directly), just as it could before.
  const sessionOriginThreadId = currentThreadId;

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

  /**
   * F8-01 identity guard for mid-session rebinding (`register_peer`): a
   * connection may declare a fresh/offline thread as itself, but never steal a
   * thread that another live connection or managed process currently owns.
   * Remote callers additionally may not claim managed or local-origin threads.
   */
  const assertPeerRebindAllowed = (targetId: string): void => {
    if (targetId === currentThreadId) return;
    const target = getThread(db, targetId);
    if (!target) return;
    if (isRemoteCaller && (target.kind === "managed" || isLocalHostName(target.host))) {
      throw Object.assign(
        new Error(
          `远程会话不能绑定本机线程 ${target.id}（managed 或本机主机名）`,
        ),
        { statusCode: 403 },
      );
    }
    if (
      isThreadCurrentlyLive(target) &&
      (target.kind === "managed" || target.presence_owner)
    ) {
      throw Object.assign(
        new Error(
          `线程 ${target.id} 正被另一个活跃会话持有，拒绝身份抢占；请使用新的 session_id`,
        ),
        { statusCode: 409 },
      );
    }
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
        const localPeers = listThreads(db).map((t) => ({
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
          remote_node_id: null as string | null,
          live: isThreadCurrentlyLive(t, nowMs),
          is_self: t.id === currentThreadId,
        }));
        const aggregator = getFederationAggregator(db);
        const remotePeers = (aggregator ? aggregator.getRemoteThreads() : []).map((t) => ({
          id: t.id,
          name: t.name,
          host: t.host,
          workdir: t.workdir,
          runtime: t.runtime,
          kind: t.kind,
          state: t.state,
          incoming_call_mode: t.incoming_call_mode,
          external_session_id: t.external_session_id ?? null,
          mica_pane_id: null,
          remote_node_id: t.remote_node_id ?? null,
          live: t.live ?? computeThreadLive(t, { nowMs }),
          is_self: false,
        }));
        let peers = [...localPeers, ...remotePeers];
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
        const targetId = args.session_id?.trim() || currentThreadId;
        assertPeerRebindAllowed(targetId);
        // A remote caller may never claim this machine's hostname: fall back
        // to its observed source address so the row stays remote-origin.
        let host = args.host?.trim() || getThread(db, currentThreadId)?.host;
        if (isRemoteCaller && (!host || isLocalHostName(host))) host = opts.remoteAddress;
        currentThreadId = await ensureMcpThread(db, {
          id: targetId,
          name: args.name,
          project_dir: args.cwd,
          host,
          runtime: args.runtime,
          external_session_id: args.session_id,
          incoming_call_mode: args.incoming_call_mode,
          mica_pane_id: peerMeta.allowMicaEnv === false ? null : undefined,
          ...(isRemoteCaller ? { force_remote: true } : {}),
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
          // F8-01: a raw pane_id bypasses thread attribution, so it must
          // address a pane THIS session owns — read other peers' terminals
          // through their thread_id instead.
          const caller = getThread(db, currentThreadId);
          if (caller?.mica_pane_id !== args.pane_id) {
            throw Object.assign(
              new Error(
                `pane_id ${args.pane_id} 未绑定到当前会话；请通过 thread_id 读取对应会话的终端`,
              ),
              { statusCode: 403 },
            );
          }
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
          // Panes are local-machine resources: a non-loopback session may
          // never read another thread's local terminal through this server.
          if (isRemoteCaller && thread.id !== currentThreadId) {
            throw Object.assign(
              new Error("远程会话只能读取自身会话的终端，不允许跨线程读取本机 pane"),
              { statusCode: 403 },
            );
          }
          paneId = thread.mica_pane_id;
          resolvedThreadId = thread.id;
        }

        const micaClient =
          getMicaBridge(db)?.client() ??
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
            getMicaBridge(db)?.notifyBindingChanged();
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
    "Delegate a bounded coding or read-only audit task to a managed worker Agent thread (optionally in an isolated git worktree), with strict no-commit/no-push guardrails. Reuse a previous worker via thread_id for delta rework. Delegation nests at most 2 levels deep; remote_node_id dispatch is root-session-only.",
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
      remote_node_id: z
        .string()
        .max(120)
        .optional()
        .describe("Optional connected Tailscale/LAN federation node_id to spawn the delegated worker on a remote host"),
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
        // F8-01: a non-loopback session may only run auto-approval workers —
        // explicitly requested OR inherited from its thread's mode — inside
        // directories already registered as projects on this machine;
        // everywhere else the ask-mode approval flow stays mandatory.
        const effectiveApproval =
          args.approval_mode ?? getThread(db, currentThreadId)?.approval_mode ?? "ask";
        if (
          isRemoteCaller &&
          effectiveApproval === "auto" &&
          !findExistingProjectForDir(db, args.cwd)
        ) {
          throw Object.assign(
            new Error("远程会话仅在已注册的项目目录内允许 auto 审批委派"),
            { statusCode: 403 },
          );
        }
        const remoteNodeId = args.remote_node_id?.trim();
        if (remoteNodeId) {
          // F7-03: cross-node dispatch is root-only AND bound to this
          // connection's original identity — depth cannot propagate across
          // federation nodes, so a delegated worker (or a session re-registered
          // as a fresh id) must not chain unbounded remote hops. Checked
          // BEFORE any remote dispatch.
          assertRemoteDelegationAllowed(db, currentThreadId);
          assertRemoteDelegationAllowed(db, sessionOriginThreadId);
          const aggregator = getFederationAggregator(db);
          if (!aggregator) {
            throw Object.assign(new Error("联邦服务未启用，无法委派到远程节点"), { statusCode: 503 });
          }
          const caller = getThread(db, currentThreadId);
          const mode = args.mode ?? "implement";
          const approvalMode = args.approval_mode ?? caller?.approval_mode ?? "ask";
          const guardedPrompt = buildDelegatedPrompt(
            args.brief,
            mode,
            caller?.name || currentThreadId,
          );
          const created = await aggregator.createRemoteThread(remoteNodeId, {
            runtime: args.runtime,
            workdir: args.cwd,
            name: args.name,
            model: args.model,
            use_worktree: args.use_worktree ?? false,
            approval_mode: approvalMode,
            initial_prompt: guardedPrompt,
            origin: "delegated",
            read_only: mode === "read_only",
          });
          if (!created.ok) {
            throw Object.assign(
              new Error(created.message || "在远程节点创建委派 Worker 失败"),
              { statusCode: created.status || 502 },
            );
          }
          const edgeMsg = recordRemoteDelegationEdge(db, {
            from_thread: currentThreadId,
            to_thread: created.thread.id,
            remote_node_id: remoteNodeId,
            remote_to_name: created.thread.name,
            remote_to_host: created.thread.host,
            brief: args.brief,
          });
          return ok({
            thread_id: created.thread.id,
            run_id: null,
            status: "running",
            worktree_path: created.thread.worktree_path,
            worktree_branch: created.thread.worktree_branch,
            mode,
            approval_mode: approvalMode,
            message_id: edgeMsg.id,
            remote_node_id: remoteNodeId,
          });
        }
        // Local path: delegateTask asserts the depth cap on the CURRENT
        // identity; the connection's original identity is asserted here so a
        // mid-session register_peer swap cannot reset it.
        assertDelegationDepthAllowed(db, sessionOriginThreadId);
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
        const res = await getDelegationResult(db, manager, {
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
  const threadId = await ensureMcpThread(db, { presence_owner: presenceOwner });
  // stdio runs in its own process: when no shared executor exists, own a local
  // ThreadManager so delegation tools still work; tear it down with the transport.
  const sharedManager = getThreadManager();
  const localManager = sharedManager ?? new ThreadManager(db);
  if (!sharedManager) {
    // Keep stdio-spawned workers heartbeating (graph liveness in the HTTP
    // server process depends on it) and re-pump after transient failures.
    localManager.startQueuePolling();
  }
  const server = await createMcpServer(db, threadId, {}, { threadManager: localManager });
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
