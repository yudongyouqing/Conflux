import type { FastifyInstance } from "fastify";
import type {
  AgentThread,
  MicaBadgeState,
  MicaOpenMode,
  MicaPaneInfo,
  MicaPaneSignal,
  MicaScreenFrame,
  MicaSplitDirection,
} from "@conflux/shared";
import { publishLiveEvent } from "../../core/event-bus.js";
import { logger } from "../../log.js";
import { resolveMicaExecutable } from "../../core/runtime-env.js";
import { getThread, updateThread } from "../../core/threads/store.js";
import {
  createDefaultMicaRunner,
  createMicaClient,
  MicaCliError,
  type MicaClient,
} from "../../core/mica/client.js";
import { isRemoteThread, isRemoteThreadId } from "../../core/mica/pane-matcher.js";
import { getMicaBridge, unbindMicaPane } from "../../core/mica/watcher.js";
import type { ServerContext } from "../context.js";

const VALID_BADGE_STATES = new Set<MicaBadgeState>(["none", "idle", "running", "attention"]);
const VALID_OPEN_MODES = new Set<MicaOpenMode>(["tab", "window", "split", "headless"]);
const VALID_SPLIT_DIRECTIONS = new Set<MicaSplitDirection>(["right", "down"]);
const VALID_SIGNALS = new Set<MicaPaneSignal>(["SIGINT", "SIGTERM", "EOF"]);

function micaHttpError(err: MicaCliError): { statusCode: number; message: string } {
  switch (err.code) {
    case "spawn_failed":
    case "not_running":
      return { statusCode: 503, message: err.message };
    case "timeout":
      return { statusCode: 504, message: err.message };
    default:
      return { statusCode: 500, message: err.message };
  }
}

function isMicaCliError(err: unknown): err is MicaCliError {
  return err instanceof MicaCliError;
}

export function registerMicaTerminalRoutes(app: FastifyInstance, ctx: ServerContext): void {
  const { db, sendHttpError, write } = ctx;

  // The bridge owns the runner (and thus test shims); fall back to a direct
  // default-runner client only when the bridge was never mounted. Lookup is
  // DB-scoped so co-hosted servers never borrow each other's bridge.
  const client = (): MicaClient =>
    getMicaBridge(db)?.client() ?? createMicaClient(createDefaultMicaRunner(resolveMicaExecutable(db)));

  const decorate = (thread: AgentThread): AgentThread => {
    // The owning manager travels with the context: the module-global slot
    // cannot disambiguate two servers living in one process.
    const manager = ctx.threadManager;
    return manager ? manager.decorateThread(thread) : thread;
  };

  const publishThreadUpdated = (thread: AgentThread, action: string, extra: Record<string, unknown> = {}) => {
    publishLiveEvent({
      type: "thread.updated",
      project_id: thread.project_id,
      thread_id: thread.id,
      payload: { action, thread, ...extra },
    });
  };

  // Bind-time tab title sync: the Conflux thread name IS the terminal's
  // identity for the user — mirror it onto the Mica tab so it stops competing
  // with the 32-char badge text. Best-effort: a vanished pane just means the
  // binding is already stale.
  const syncMicaTabTitle = async (thread: AgentThread): Promise<void> => {
    if (thread.mica_pane_id == null || isRemoteThread(thread)) return;
    const name = thread.name.trim().slice(0, 64);
    if (!name) return;
    try {
      await client().setTitle(thread.mica_pane_id, { set: name });
    } catch (err) {
      if (!isMicaCliError(err) || err.code !== "bad_target") {
        logger.warn({ err, paneId: thread.mica_pane_id }, "mica title sync failed");
      }
    }
  };

  // A pane disappeared underneath us: drop the binding, tell the client why.
  const handleBadTarget = (reply: Parameters<ServerContext["sendHttpError"]>[0], thread: AgentThread): void => {
    unbindMicaPane(db, thread.mica_pane_id!, "bad_target");
    getMicaBridge(db)?.notifyBindingChanged();
    sendHttpError(reply, 404, "绑定的 Mica pane 已关闭，已自动解除绑定，请重新打开或绑定其他 Pane");
  };

  // Local Mica panes only make sense for locally running sessions; a thread
  // federated from a remote node must never bind, focus, or type into this
  // machine's terminals. Check the `remote::` prefix before local DB lookup
  // because remote threads live in federation memory, not local SQLite.
  const rejectRemoteThreadId = (
    reply: Parameters<ServerContext["sendHttpError"]>[0],
    threadId: string,
  ): boolean => {
    if (!isRemoteThreadId(threadId)) return false;
    sendHttpError(reply, 400, "远程节点会话不支持绑定本机 Mica 终端");
    return true;
  };

  const rejectRemoteThread = (reply: Parameters<ServerContext["sendHttpError"]>[0], thread: AgentThread): boolean => {
    if (!isRemoteThread(thread)) return false;
    sendHttpError(reply, 400, "远程节点会话不支持绑定本机 Mica 终端");
    return true;
  };

  app.get("/mica/status", async (_req, reply) => {
    const executable = resolveMicaExecutable(db);
    try {
      const result = await client().list();
      // Local stdio MCP can update the shared DB from another process.
      if (result.running) getMicaBridge(db)?.ensureWatching();
      return reply.send({
        available: true,
        running: result.running,
        executable,
        panes: result.panes,
        ...(result.protocol_version !== undefined ? { protocol_version: result.protocol_version } : {}),
        ...(result.transport !== undefined ? { transport: result.transport } : {}),
        ...(result.gui_attached !== undefined ? { gui_attached: result.gui_attached } : {}),
        ...(result.domains !== undefined ? { domains: result.domains } : {}),
      });
    } catch (err) {
      if (isMicaCliError(err) && err.code === "spawn_failed") {
        return reply.send({ available: false, running: false, executable, panes: [] });
      }
      throw isMicaCliError(err) ? Object.assign(new Error(err.message), micaHttpError(err)) : err;
    }
  });

  app.get("/mica/panes", async (_req, reply) => {
    try {
      const { running, panes } = await client().list();
      return reply.send({ running, panes });
    } catch (err) {
      if (isMicaCliError(err) && err.code === "spawn_failed") {
        return reply.send({ running: false, panes: [] });
      }
      throw isMicaCliError(err) ? Object.assign(new Error(err.message), micaHttpError(err)) : err;
    }
  });

  app.get("/mica/domains", async (_req, reply) => {
    try {
      const { running, domains } = await client().list();
      return reply.send({ running, domains: domains ?? [] });
    } catch (err) {
      if (isMicaCliError(err) && err.code === "spawn_failed") {
        return reply.send({ running: false, domains: [] });
      }
      throw isMicaCliError(err) ? Object.assign(new Error(err.message), micaHttpError(err)) : err;
    }
  });

  app.post<{ Body: { domain_id?: string } }>("/mica/domains/reconnect", async (req, reply) => {
    const domainId = req.body?.domain_id?.trim();
    if (!domainId) {
      return sendHttpError(reply, 400, "domain_id is required");
    }
    try {
      const domain = await client().reconnectDomain(domainId);
      return reply.send({ domain });
    } catch (err) {
      if (isMicaCliError(err) && err.code === "bad_target") {
        return sendHttpError(reply, 404, `未知的 Mica Domain：${domainId}`);
      }
      if (isMicaCliError(err)) throw Object.assign(new Error(err.message), micaHttpError(err));
      throw err;
    }
  });

  /**
   * Open a Mica terminal pane directly on a specified WSL / SSH domain (used
   * both for lightweight remote sessions and Federation-to-Mica SSH jump without
   * creating local SQLite thread bindings for remote federated threads).
   */
  app.post<{
    Body: {
      domain_id?: string;
      cwd?: string;
      mode?: MicaOpenMode;
      direction?: MicaSplitDirection;
      command?: string;
      argv?: string[];
      title?: string;
    };
  }>("/mica/domains/open", async (req, reply) => {
    const domainId = req.body?.domain_id?.trim();
    if (!domainId) {
      return sendHttpError(reply, 400, "domain_id is required");
    }
    const mode = VALID_OPEN_MODES.has(req.body?.mode as MicaOpenMode)
      ? (req.body!.mode as MicaOpenMode)
      : "tab";
    const direction =
      mode === "split" && VALID_SPLIT_DIRECTIONS.has(req.body?.direction as MicaSplitDirection)
        ? (req.body!.direction as MicaSplitDirection)
        : "right";
    const cwd = req.body?.cwd?.trim() || "";
    const command = req.body?.command?.trim();
    const argv = Array.isArray(req.body?.argv)
      ? req.body.argv.filter((s): s is string => typeof s === "string" && s.length > 0)
      : undefined;
    try {
      const common = {
        cwd,
        domainId,
        ...(command ? { command } : {}),
        ...(argv && argv.length > 0 ? { argv } : {}),
        owner: "conflux" as const,
      };
      const pane =
        mode === "split"
          ? await client().splitPane({ direction, ...common })
          : await client().openPane({ mode, ...common });
      const title = req.body?.title?.trim().slice(0, 64);
      if (title) {
        try {
          await client().setTitle(pane.pane_id, { set: title });
        } catch (err) {
          logger.debug({ err, paneId: pane.pane_id }, "mica domain open title sync failed");
        }
      }
      return reply.send({ pane });
    } catch (err) {
      if (isMicaCliError(err) && err.code === "bad_target") {
        return sendHttpError(reply, 404, `Mica Domain 不可用：${domainId}`);
      }
      if (isMicaCliError(err)) throw Object.assign(new Error(err.message), micaHttpError(err));
      throw err;
    }
  });

  app.post<{
    Params: { id: string };
    Body: {
      mode?: MicaOpenMode;
      direction?: MicaSplitDirection;
      command?: string;
      argv?: string[];
      domain_id?: string;
      cwd?: string;
      force_new?: boolean;
    };
  }>("/threads/:id/mica/open", async (req, reply) => {
    if (rejectRemoteThreadId(reply, req.params.id)) return;
    const thread = getThread(db, req.params.id);
    if (!thread) return sendHttpError(reply, 404, "thread not found");
    if (rejectRemoteThread(reply, thread)) return;
    const mode = VALID_OPEN_MODES.has(req.body?.mode as MicaOpenMode) ? (req.body!.mode as MicaOpenMode) : "tab";
    const direction =
      mode === "split" && VALID_SPLIT_DIRECTIONS.has(req.body?.direction as MicaSplitDirection)
        ? (req.body!.direction as MicaSplitDirection)
        : "right";
    const forceNew = Boolean(req.body?.force_new);
    const domainId = req.body?.domain_id?.trim() || undefined;
    const effectiveCwd = req.body?.cwd?.trim() || (domainId && domainId !== "local" ? "" : thread.workdir);
    const argv = Array.isArray(req.body?.argv)
      ? req.body.argv.filter((s): s is string => typeof s === "string" && s.length > 0)
      : undefined;

    try {
      if (mode !== "split" && !forceNew && !domainId && thread.mica_pane_id != null) {
        const { running, panes } = await client().list();
        const existing = panes.find((p) => p.pane_id === thread.mica_pane_id);
        if (running && existing) {
          if (mode !== "headless") {
            await client().focus(existing.pane_id, { attachGui: true });
          }
          return reply.send({ pane: existing, thread: decorate(thread), reused: true });
        }
        // Stale binding: fall through and replace it with a fresh pane.
      }

      // Split anchors next to the current binding (or the focused pane when
      // unbound) and always materializes a new pane, so reuse is meaningless.
      const command = req.body?.command?.trim();
      const spawnPane = async (): Promise<MicaPaneInfo> => {
        const env = {
          CONFLUX_SESSION_ID: thread.id,
          CONFLUX_THREAD_NAME: thread.name,
        };
        const metadata = {
          "conflux.thread_id": thread.id,
        };
        const common = {
          cwd: effectiveCwd,
          ...(domainId ? { domainId } : {}),
          ...(command ? { command } : {}),
          ...(argv && argv.length > 0 ? { argv } : {}),
          env,
          owner: "conflux" as const,
          metadata,
        };
        const openTabFallback = () => client().openPane({ mode: "tab", ...common });
        if (mode !== "split") {
          return client().openPane({
            mode,
            ...common,
          });
        }
        const runSplit = (targetPaneId?: number) =>
          client().splitPane({
            ...(targetPaneId != null ? { targetPaneId } : {}),
            direction,
            ...common,
          });
        const isNoInstance = (err: unknown) =>
          isMicaCliError(err) && err.code === "cli_error" && err.stderr.includes("no_instance");
        try {
          return await runSplit(thread.mica_pane_id ?? undefined);
        } catch (err) {
          if (isMicaCliError(err) && err.code === "bad_target" && thread.mica_pane_id != null) {
            // Stale bound pane: retry splitting from the active focused pane.
            try {
              return await runSplit(undefined);
            } catch (retryErr) {
              if (isNoInstance(retryErr)) return openTabFallback();
              throw retryErr;
            }
          }
          // Split anchors to a live instance; when Mica is not running yet a
          // plain tab open is the closest degrade path.
          if (isNoInstance(err)) return openTabFallback();
          throw err;
        }
      };
      const pane = await spawnPane();
      const updated = await write(() => updateThread(db, thread.id, { mica_pane_id: pane.pane_id }));
      if (!updated) return sendHttpError(reply, 404, "thread not found");
      const decorated = decorate(updated);
      publishThreadUpdated(decorated, "mica_bound", { pane_id: pane.pane_id });
      getMicaBridge(db)?.notifyBindingChanged();
      await syncMicaTabTitle(decorated);
      return reply.send({ pane, thread: decorated, reused: false });
    } catch (err) {
      if (isMicaCliError(err)) throw Object.assign(new Error(err.message), micaHttpError(err));
      throw err;
    }
  });

  app.post<{ Params: { id: string }; Body: { pane_id?: number } }>(
    "/threads/:id/mica/attach",
    async (req, reply) => {
      if (rejectRemoteThreadId(reply, req.params.id)) return;
      const thread = getThread(db, req.params.id);
      if (!thread) return sendHttpError(reply, 404, "thread not found");
      if (rejectRemoteThread(reply, thread)) return;
      const paneId = Number(req.body?.pane_id);
      if (!Number.isSafeInteger(paneId) || paneId <= 0) {
        return sendHttpError(reply, 400, "pane_id must be a positive integer");
      }
      try {
        const { running, panes } = await client().list();
        const pane: MicaPaneInfo | undefined = panes.find((p) => p.pane_id === paneId);
        if (!running || !pane) {
          return sendHttpError(reply, 404, `Mica pane #${paneId} 不存在或已关闭`);
        }
        const updated = await write(() => updateThread(db, thread.id, { mica_pane_id: paneId }));
        if (!updated) return sendHttpError(reply, 404, "thread not found");
        try {
          await client().setMetadata(paneId, { "conflux.thread_id": thread.id });
        } catch (err) {
          logger.debug({ err, paneId }, "mica setMetadata on attach failed");
        }
        const decorated = decorate(updated);
        publishThreadUpdated(decorated, "mica_bound", { pane_id: paneId });
        getMicaBridge(db)?.notifyBindingChanged();
        await syncMicaTabTitle(decorated);
        return reply.send({ pane, thread: decorated });
      } catch (err) {
        if (isMicaCliError(err)) throw Object.assign(new Error(err.message), micaHttpError(err));
        throw err;
      }
    },
  );

  app.delete<{ Params: { id: string }; Querystring: { close_pane?: string } }>(
    "/threads/:id/mica",
    async (req, reply) => {
      if (rejectRemoteThreadId(reply, req.params.id)) return;
      const thread = getThread(db, req.params.id);
      if (!thread) return sendHttpError(reply, 404, "thread not found");
      if (rejectRemoteThread(reply, thread)) return;
      const prevPaneId = thread.mica_pane_id ?? null;
      const closePane =
        (req.query.close_pane === "1" || req.query.close_pane === "true") && prevPaneId != null;
      const paneToClose = closePane ? prevPaneId : null;
      const updated = await write(() => updateThread(db, thread.id, { mica_pane_id: null }));
      if (!updated) return sendHttpError(reply, 404, "thread not found");
      let paneClosed = false;
      if (paneToClose != null) {
        try {
          await client().closePane(paneToClose);
          paneClosed = true;
        } catch (err) {
          if (!isMicaCliError(err) || err.code !== "bad_target") {
            logger.warn({ err, paneId: paneToClose }, "mica close on unbind failed");
          }
        }
      } else if (prevPaneId != null) {
        try {
          await client().setMetadata(prevPaneId, { "conflux.thread_id": null });
        } catch (err) {
          logger.debug({ err, paneId: prevPaneId }, "mica clear metadata on unbind failed");
        }
      }
      const decorated = decorate(updated);
      publishThreadUpdated(decorated, "mica_unbound", { reason: closePane ? "user_closed_pane" : "user" });
      getMicaBridge(db)?.notifyBindingChanged();
      return reply.send({ thread: decorated, ...(paneClosed ? { pane_closed: true } : {}) });
    },
  );

  app.post<{ Params: { id: string }; Body?: { attach_gui?: boolean } }>(
    "/threads/:id/mica/focus",
    async (req, reply) => {
      if (rejectRemoteThreadId(reply, req.params.id)) return;
      const thread = getThread(db, req.params.id);
      if (!thread) return sendHttpError(reply, 404, "thread not found");
      if (rejectRemoteThread(reply, thread)) return;
      if (thread.mica_pane_id == null) {
        return sendHttpError(reply, 400, "该线程未绑定 Mica pane，请先「在 Mica 中打开」或绑定已有 Pane");
      }
      const attachGui = req.body?.attach_gui !== false;
      try {
        await client().focus(thread.mica_pane_id, { attachGui });
        return reply.send({ ok: true });
      } catch (err) {
        if (isMicaCliError(err) && err.code === "bad_target") return handleBadTarget(reply, thread);
        if (isMicaCliError(err)) throw Object.assign(new Error(err.message), micaHttpError(err));
        throw err;
      }
    },
  );

  app.post<{ Params: { id: string }; Body?: { signal?: MicaPaneSignal } }>(
    "/threads/:id/mica/signal",
    async (req, reply) => {
      if (rejectRemoteThreadId(reply, req.params.id)) return;
      const thread = getThread(db, req.params.id);
      if (!thread) return sendHttpError(reply, 404, "thread not found");
      if (rejectRemoteThread(reply, thread)) return;
      if (thread.mica_pane_id == null) {
        return sendHttpError(reply, 400, "该线程未绑定 Mica pane，请先「在 Mica 中打开」或绑定已有 Pane");
      }
      const sig = (req.body?.signal ?? "SIGINT") as MicaPaneSignal;
      if (!VALID_SIGNALS.has(sig)) {
        return sendHttpError(reply, 400, "signal must be one of SIGINT | SIGTERM | EOF");
      }
      try {
        await client().signal(thread.mica_pane_id, sig);
        return reply.send({ ok: true, signal: sig });
      } catch (err) {
        if (isMicaCliError(err) && err.code === "bad_target") return handleBadTarget(reply, thread);
        if (isMicaCliError(err)) throw Object.assign(new Error(err.message), micaHttpError(err));
        throw err;
      }
    },
  );

  app.get<{
    Params: { id: string };
    Querystring: { throttle_ms?: string; scrollback_lines?: string; max_bytes?: string };
  }>("/threads/:id/mica/screen/stream", async (req, reply) => {
    if (rejectRemoteThreadId(reply, req.params.id)) return;
    const thread = getThread(db, req.params.id);
    if (!thread) return sendHttpError(reply, 404, "thread not found");
    if (rejectRemoteThread(reply, thread)) return;
    if (thread.mica_pane_id == null) {
      return sendHttpError(reply, 400, "该线程未绑定 Mica pane，请先「在 Mica 中打开」或绑定已有 Pane");
    }
    const bridge = getMicaBridge(db);
    if (!bridge) {
      return sendHttpError(reply, 503, "Mica 桥接服务未启动");
    }

    const throttleMs = req.query.throttle_ms ? Number(req.query.throttle_ms) : undefined;
    const scrollbackLines = req.query.scrollback_lines ? Number(req.query.scrollback_lines) : undefined;
    const maxBytes = req.query.max_bytes ? Number(req.query.max_bytes) : undefined;

    let streamReady = false;
    let closed = false;
    const buffered: MicaScreenFrame[] = [];
    let release: (() => void) | null = null;
    let heartbeat: NodeJS.Timeout | undefined;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (heartbeat) clearInterval(heartbeat);
      heartbeat = undefined;
      const fn = release;
      release = null;
      fn?.();
    };

    const writeFrame = (frame: MicaScreenFrame) => {
      if (closed || reply.raw.writableEnded) return;
      try {
        reply.raw.write(`event: screen_frame\ndata: ${JSON.stringify(frame)}\n\n`);
      } catch {
        cleanup();
      }
    };

    try {
      release = await bridge.acquireScreenStream(
        thread.mica_pane_id,
        (frame) => {
          if (!streamReady) buffered.push(frame);
          else writeFrame(frame);
        },
        {
          ...(Number.isFinite(throttleMs) && throttleMs! > 0 ? { throttle_ms: Math.floor(throttleMs!) } : {}),
          ...(Number.isFinite(scrollbackLines) && scrollbackLines! >= 0
            ? { scrollback_lines: Math.floor(scrollbackLines!) }
            : {}),
          ...(Number.isFinite(maxBytes) && maxBytes! > 0 ? { max_bytes: Math.floor(maxBytes!) } : {}),
        },
      );
    } catch (err) {
      if (isMicaCliError(err) && err.code === "bad_target") return handleBadTarget(reply, thread);
      if (isMicaCliError(err)) throw Object.assign(new Error(err.message), micaHttpError(err));
      throw err;
    }

    for (const [k, v] of Object.entries(reply.getHeaders())) {
      if (v !== undefined) reply.raw.setHeader(k, v);
    }
    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    reply.raw.flushHeaders?.();
    reply.raw.write(": connected\n\n");

    streamReady = true;
    for (const frame of buffered) writeFrame(frame);
    buffered.length = 0;

    if (!closed) {
      heartbeat = setInterval(() => {
        try {
          reply.raw.write(": ping\n\n");
        } catch {
          cleanup();
        }
      }, 15_000);
      heartbeat.unref?.();
      reply.raw.on("close", cleanup);
      req.raw.on("close", cleanup);
    }
    await Promise.resolve();
  });

  app.post<{
    Params: { id: string };
    Body: { text?: string; submit?: boolean; literal?: boolean };
  }>("/threads/:id/mica/send", async (req, reply) => {
    if (rejectRemoteThreadId(reply, req.params.id)) return;
    const thread = getThread(db, req.params.id);
    if (!thread) return sendHttpError(reply, 404, "thread not found");
    if (rejectRemoteThread(reply, thread)) return;
    if (thread.mica_pane_id == null) {
      return sendHttpError(reply, 400, "该线程未绑定 Mica pane，请先「在 Mica 中打开」或绑定已有 Pane");
    }
    const text = req.body?.text;
    if (typeof text !== "string" || text.length === 0) {
      return sendHttpError(reply, 400, "text is required");
    }
    const submit = Boolean(req.body?.submit);
    const literal = Boolean(req.body?.literal);
    try {
      if (literal) {
        // Raw text first, then a separate Enter via the default escape mode.
        await client().send(thread.mica_pane_id, text, { literal: true });
        if (submit) await client().send(thread.mica_pane_id, "\\r");
      } else {
        // Default mode interprets the two-char \r escape as Enter.
        await client().send(thread.mica_pane_id, submit ? `${text}\\r` : text);
      }
      return reply.send({ ok: true });
    } catch (err) {
      if (isMicaCliError(err) && err.code === "bad_target") return handleBadTarget(reply, thread);
      if (isMicaCliError(err)) throw Object.assign(new Error(err.message), micaHttpError(err));
      throw err;
    }
  });

  app.get<{ Params: { id: string }; Querystring: { scrollback?: string; lines?: string } }>(
    "/threads/:id/mica/read",
    async (req, reply) => {
      if (rejectRemoteThreadId(reply, req.params.id)) return;
      const thread = getThread(db, req.params.id);
      if (!thread) return sendHttpError(reply, 404, "thread not found");
      if (rejectRemoteThread(reply, thread)) return;
      if (thread.mica_pane_id == null) {
        return sendHttpError(reply, 400, "该线程未绑定 Mica pane，请先「在 Mica 中打开」或绑定已有 Pane");
      }
      const scrollback = req.query.scrollback === "1" || req.query.scrollback === "true";
      const lines = req.query.lines ? Number(req.query.lines) : undefined;
      try {
        const result = await client().read(thread.mica_pane_id, {
          scrollback,
          ...(Number.isFinite(lines) && lines ? { lines } : {}),
        });
        return reply.send(result);
      } catch (err) {
        if (isMicaCliError(err) && err.code === "bad_target") return handleBadTarget(reply, thread);
        if (isMicaCliError(err)) throw Object.assign(new Error(err.message), micaHttpError(err));
        throw err;
      }
    },
  );

  app.post<{
    Params: { id: string };
    Body: { state?: MicaBadgeState; text?: string; sticky?: boolean };
  }>("/threads/:id/mica/badge", async (req, reply) => {
    if (rejectRemoteThreadId(reply, req.params.id)) return;
    const thread = getThread(db, req.params.id);
    if (!thread) return sendHttpError(reply, 404, "thread not found");
    if (rejectRemoteThread(reply, thread)) return;
    if (thread.mica_pane_id == null) {
      return sendHttpError(reply, 400, "该线程未绑定 Mica pane，请先「在 Mica 中打开」或绑定已有 Pane");
    }
    const state = req.body?.state;
    if (!state || !VALID_BADGE_STATES.has(state)) {
      return sendHttpError(reply, 400, "state must be one of none | idle | running | attention");
    }
    try {
      await client().setBadge(thread.mica_pane_id, {
        state,
        ...(req.body?.text ? { text: req.body.text.slice(0, 32) } : {}),
        sticky: Boolean(req.body?.sticky),
      });
      // Explicit writes win over the thread-state mirror: sticky badges hold
      // until cleared/unbound, others get a grace window. A manual "none"
      // releases the hold immediately so auto-syncing resumes.
      if (state === "none") getMicaBridge(db)?.clearManualBadge(thread.mica_pane_id);
      else getMicaBridge(db)?.markManualBadge(thread.mica_pane_id, Boolean(req.body?.sticky));
      return reply.send({ ok: true });
    } catch (err) {
      if (isMicaCliError(err) && err.code === "bad_target") return handleBadTarget(reply, thread);
      if (isMicaCliError(err)) throw Object.assign(new Error(err.message), micaHttpError(err));
      throw err;
    }
  });
}
