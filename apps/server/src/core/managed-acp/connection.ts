import { randomUUID } from "node:crypto";
import { splitModelEffort, type CliModelOption, type ThreadAuthMethodInfo } from "@conflux/shared";
import { parseAcpSessionModels } from "../cli-probe.js";
import type { ManagedConnection, TurnAttachment, TurnEmbeddedContext } from "../managed/adapter.js";
import { readAttachmentBase64 } from "../threads/attachments.js";
import {
  ManagedRpcConnection,
  RpcClosedError,
  type RpcHandlers,
  type RpcOptions,
  type RpcTransport,
} from "../managed-codex/rpc.js";

/**
 * Bidirectional JSON-RPC 2.0 connection adapter for ACP (Agent Client Protocol)
 * CLIs such as Antigravity (`agy acp`), GitHub Copilot (`copilot --acp`),
 * Cursor, and Kiro.
 *
 * ACP's `session/prompt` is a long-running RPC that resolves when the turn
 * completes while `session/update` notifications stream in the meantime.
 * This connection bridges ACP onto Conflux's non-blocking `ManagedConnection`
 * contract (`turn/start` returns a turn id immediately, and prompt settlement
 * emits a synthetic `acp/turn_completed` notification).
 */

export interface AcpPermissionOption {
  optionId: string;
  name?: string;
  kind?: string;
}

/**
 * Longest streamed text/thought buffer kept per turn, as UTF-8 bytes (the tail
 * is kept). Runaway streams must never grow a connection without bound.
 */
const MAX_TURN_TEXT_BYTES = 256 * 1024;
/**
 * Slack left after a cap clip: once the buffer sits at the cap, further chunks
 * append cheaply into the slack instead of re-clipping on every single token.
 */
const TURN_TEXT_CLIP_HEADROOM_BYTES = 32 * 1024;

/**
 * Keep the tail of a turn buffer within the byte cap. The cut is advanced past
 * UTF-8 continuation bytes so the result never starts mid-character (which
 * would also split a surrogate pair) and always decodes back cleanly.
 */
function clipTurnTail(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return { text, truncated: false };
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1;
  return { text: buf.subarray(start).toString("utf8"), truncated: true };
}

/**
 * Turn-scoped text accumulator capped to the last `MAX_TURN_TEXT_BYTES`. The
 * running byte size is tracked so the under-cap path never rescans or re-copies
 * the accumulated text (a chunk-per-token stream would otherwise be quadratic).
 */
class TailCappedText {
  text = "";
  truncated = false;
  /** Stamp of when this run began streaming (0 = not started), so a boundary
   *  that closes several runs emits them in the order they began. */
  startedAt = 0;
  private bytes = 0;

  append(chunk: string): void {
    const chunkBytes = Buffer.byteLength(chunk, "utf8");
    if (chunkBytes === 0) return;
    if (this.bytes + chunkBytes <= MAX_TURN_TEXT_BYTES) {
      this.bytes += chunkBytes;
      this.text += chunk;
      return;
    }
    // Clip below the cap to leave append headroom: one clip then amortizes a
    // full headroom of cheap appends instead of running per chunk.
    const clipped = clipTurnTail(this.text + chunk, MAX_TURN_TEXT_BYTES - TURN_TEXT_CLIP_HEADROOM_BYTES);
    this.text = clipped.text;
    this.bytes = Buffer.byteLength(this.text, "utf8");
    this.truncated = true;
  }

  /** Empty the accumulator, returning what it held. */
  take(): { text: string; truncated: boolean; startedAt: number } {
    const out = { text: this.text, truncated: this.truncated, startedAt: this.startedAt };
    this.reset();
    return out;
  }

  reset(): void {
    this.text = "";
    this.bytes = 0;
    this.truncated = false;
    this.startedAt = 0;
  }
}

/** Text carried by one `session/update` frame, in any of the shapes ACP agents use. */
export function extractUpdateText(update: Record<string, unknown>): string | null {
  const content = update.content;
  if (typeof content === "string" && content.length > 0) return content;
  if (content && typeof content === "object" && !Array.isArray(content)) {
    const c = content as Record<string, unknown>;
    if (c.type === "text" && typeof c.text === "string" && c.text.length > 0) return c.text;
  }
  if (typeof update.text === "string" && update.text.length > 0) return update.text;
  return null;
}

export interface AcpInitializeInfo {
  protocolVersion?: number;
  agentInfo?: { name?: string; title?: string; version?: string };
  agentCapabilities?: Record<string, unknown>;
  authMethods?: Array<{ id?: string; name?: string; description?: string }>;
}

const OPEN_MODEL_ACCESS_VERSION: readonly [number, number, number] = [1, 5, 1];
const PROMPT_STEERING_VERSION: readonly [number, number, number] = [1, 5, 0];

function parseSemverTriple(version: string | null | undefined): [number, number, number] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec((version ?? "").trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareSemverTriple(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

export function antigravitySupportsSystemPromptAppend(init: AcpInitializeInfo | null): boolean {
  const meta = (init?.agentCapabilities as { _meta?: unknown } | undefined)?._meta;
  if (!meta || typeof meta !== "object") return false;
  const agy = (meta as { antigravity?: unknown }).antigravity;
  if (!agy || typeof agy !== "object") return false;
  const sp = (agy as { systemPrompt?: unknown }).systemPrompt;
  return Boolean(sp && typeof sp === "object" && (sp as { append?: unknown }).append === true);
}

export function antigravitySupportsPromptSteering(init: AcpInitializeInfo | null): boolean {
  const ver = parseSemverTriple(init?.agentInfo?.version);
  if (!ver) return false;
  return compareSemverTriple(ver, PROMPT_STEERING_VERSION) >= 0;
}

export function antigravityClientInfo(version?: string | null): {
  name: string;
  title?: string;
  version: string;
} {
  const ver = parseSemverTriple(version);
  if (ver && compareSemverTriple(ver, OPEN_MODEL_ACCESS_VERSION) < 0) {
    // Older agy releases restrict non-Gemini models to allowlisted editor names.
    return { name: "zed", version: "0.0.0" };
  }
  return { name: "conflux", title: "Conflux", version: "0.4.0" };
}

export class AcpStreamConnection implements ManagedConnection {
  readonly generation: number;

  private readonly rpc: ManagedRpcConnection;
  private readonly handlers: RpcHandlers;
  private readonly runtime: string;
  private seq = 0;
  private sessionId: string | null = null;
  private activeTurnId: string | null = null;
  private cancelRequested = false;
  /** Tail-capped accumulators for the active turn's streamed text and thought
   *  chunks. Chunks are published live as ephemeral deltas; these buffers exist
   *  to synthesize the complete block at each segment boundary (tool_call, full
   *  frame, turn settlement) so the durable timeline keeps exactly one row per
   *  segment instead of one row per chunk. Each run's `startedAt` stamp keeps
   *  boundary closes in stream-start order, matching the live view. */
  private turnChunk = new TailCappedText();
  private turnThought = new TailCappedText();
  private turnRunCounter = 0;
  /** Completed message segments of the active turn, total-byte capped; the last
   *  entry is the turn's final text. */
  private turnTextSegments: string[] = [];
  private initInfo: AcpInitializeInfo | null = null;
  private discoveredModels: string[] = [];
  private discoveredModelOptions: CliModelOption[] = [];
  private activeModel: string | null = null;
  private activeEffort: string | null = null;
  private cachedCommands: Array<{ name: string; description?: string; argumentHint?: string }> = [];
  /** Remember native permission options per pending server request id so
   *  simple accept/decline decisions can pick the exact native optionId. */
  private pendingPermissionOptions = new Map<string, AcpPermissionOption[]>();

  constructor(
    transport: RpcTransport,
    handlers: RpcHandlers = {},
    options: RpcOptions = {},
    runtime = "acp",
  ) {
    this.handlers = handlers;
    this.runtime = runtime;
    this.rpc = new ManagedRpcConnection(
      transport,
      {
        onNotification: (method, params) => this.handleInboundNotification(method, params),
        onServerRequest: (id, method, params) => this.handleInboundServerRequest(id, method, params),
        onProtocolError: (msg) => this.handlers.onProtocolError?.(msg),
      },
      options,
    );
    this.generation = this.rpc.generation;
  }

  async request(method: string, params?: unknown): Promise<unknown> {
    const p = (params ?? {}) as Record<string, unknown>;

    if (method === "acp/initialize") {
      const initParams = {
        protocolVersion: 1,
        clientInfo:
          this.runtime === "antigravity"
            ? antigravityClientInfo(typeof p.runtimeVersion === "string" ? p.runtimeVersion : null)
            : { name: "conflux", title: "Conflux", version: "0.4.0" },
        // Keep fs.writeTextFile false: advertising writeTextFile causes agents
        // like agy to replace surgical diffs with full-file client writes.
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
      };
      const res = (await this.rpc.request("initialize", initParams)) as AcpInitializeInfo;
      this.initInfo = res ?? {};
      return this.initInfo;
    }

    if (method === "acp/session_new") {
      const cwd = typeof p.cwd === "string" ? p.cwd : process.cwd();
      const mcpServers = Array.isArray(p.mcpServers) ? p.mcpServers : [];
      const additionalDirectories = Array.isArray(p.additionalDirectories)
        ? p.additionalDirectories.filter((d): d is string => typeof d === "string" && d.length > 0).slice(0, 16)
        : [];
      const supportsAdditionalDirs = Boolean(
        (this.initInfo?.agentCapabilities as { sessionCapabilities?: Record<string, unknown> } | undefined)
          ?.sessionCapabilities &&
          "additionalDirectories" in
            ((this.initInfo?.agentCapabilities as { sessionCapabilities?: Record<string, unknown> })
              .sessionCapabilities ?? {}),
      );
      const systemPrompt = typeof p.systemPrompt === "string" && p.systemPrompt.trim() ? p.systemPrompt.trim() : null;
      const meta =
        systemPrompt && antigravitySupportsSystemPromptAppend(this.initInfo)
          ? { antigravity: { systemPrompt: { append: systemPrompt } } }
          : undefined;
      const res = (await this.rpc.request("session/new", {
        cwd,
        mcpServers,
        ...(supportsAdditionalDirs && additionalDirectories.length > 0
          ? { additionalDirectories }
          : {}),
        ...(meta ? { _meta: meta } : {}),
      })) as {
        sessionId?: string;
        models?: {
          currentModelId?: string;
          availableModels?: Array<{ modelId?: string; id?: string }>;
        };
        configOptions?: Array<{
          id?: string;
          category?: string;
          currentValue?: string;
          options?: Array<{ value?: string }>;
        }>;
      };
      if (!res?.sessionId) throw new Error("ACP session/new returned no sessionId");
      this.sessionId = res.sessionId;
      this.captureSessionModels(res);
      if (typeof p.model === "string" && p.model.trim()) {
        const ok = await this.trySetSessionModel(res.sessionId, p.model.trim());
        if (ok) this.activeModel = p.model.trim();
      }
      return res;
    }

    if (method === "acp/session_load") {
      const requested = typeof p.sessionId === "string" ? p.sessionId : "";
      if (!requested) throw new Error("ACP session/load requires sessionId");
      const cwd = typeof p.cwd === "string" ? p.cwd : process.cwd();
      const mcpServers = Array.isArray(p.mcpServers) ? p.mcpServers : [];
      const canLoad = Boolean(
        (this.initInfo?.agentCapabilities as { loadSession?: unknown } | undefined)?.loadSession === true,
      );
      if (canLoad) {
        const loaded = (await this.rpc.request("session/load", { sessionId: requested, cwd, mcpServers })) as
          | Record<string, unknown>
          | undefined;
        if (loaded) this.captureSessionModels(loaded);
      } else {
        // Agents without loadSession start a fresh runtime bound to the saved id
        // only when session/resume is supported; otherwise fail clearly.
        const resumed = (await this.rpc.request("session/resume", { sessionId: requested, cwd, mcpServers })) as
          | Record<string, unknown>
          | undefined;
        if (resumed) this.captureSessionModels(resumed);
      }
      this.sessionId = requested;
      return { sessionId: requested };
    }

    if (method === "acp/turn_start") {
      const sid = (typeof p.sessionId === "string" && p.sessionId) || this.sessionId;
      if (!sid) throw new Error("ACP turn/start called before session creation");
      const text = typeof p.text === "string" ? p.text : "";
      const supportsEmbeddedContext = Boolean(
        (this.initInfo?.agentCapabilities as { promptCapabilities?: { embeddedContext?: unknown } } | undefined)
          ?.promptCapabilities?.embeddedContext === true,
      );
      const embeddedBlocks =
        supportsEmbeddedContext && Array.isArray(p.embeddedContext)
          ? (p.embeddedContext as TurnEmbeddedContext[]).map((ctxItem) => ({
              type: "resource",
              resource: {
                uri: ctxItem.uri,
                mimeType: ctxItem.mimeType ?? "text/plain",
                text: ctxItem.text,
              },
            }))
          : [];
      const promptBlocks = [
        ...(Array.isArray(p.attachments)
          ? (p.attachments as TurnAttachment[]).map((att) => ({
              type: "image",
              mimeType: att.mime_type,
              data: readAttachmentBase64(att),
            }))
          : []),
        ...embeddedBlocks,
        { type: "text", text },
      ];
      const turnId = `acp-turn-${++this.seq}-${randomUUID().slice(0, 8)}`;
      this.activeTurnId = turnId;
      this.cancelRequested = false;
      this.turnChunk.reset();
      this.turnThought.reset();
      this.turnTextSegments = [];

      // ACP session/prompt stays pending until the entire turn finishes, so we
      // disable the short RPC timeout (0 = wait for turn completion) and emit
      // a normalized terminal notification when it settles.
      void this.rpc
        .request(
          "session/prompt",
          {
            sessionId: sid,
            prompt: promptBlocks,
          },
          { timeoutMs: 0 },
        )
        .then(
          (res) => {
            const out = (res ?? {}) as {
              stopReason?: string;
              usage?: unknown;
              _meta?: { antigravity?: { turnUsage?: unknown }; turnUsage?: unknown };
            };
            const turnUsage = out.usage ?? out._meta?.antigravity?.turnUsage ?? out._meta?.turnUsage ?? null;
            const cancelled = this.cancelRequested || out.stopReason === "cancelled";
            let finalText: string | null = null;
            if (this.activeTurnId === turnId) {
              // Chunks streamed live-only: hand the assembled tail to the executor
              // as one complete block so the timeline persists it exactly once
              // before the terminal status row. A turn cut short by a rejection
              // or a dead process keeps whatever the executor's own partial
              // stream captured instead (its flushPartialStream owns that path).
              this.flushStreamedSegments();
              const lastSegment = this.turnTextSegments[this.turnTextSegments.length - 1];
              finalText = lastSegment ? lastSegment.trim() : null;
              this.turnTextSegments = [];
              this.activeTurnId = null;
              this.cancelRequested = false;
            }
            this.handlers.onNotification?.("acp/turn_completed", {
              turnId,
              status: cancelled ? "interrupted" : "completed",
              stopReason: out.stopReason ?? "end_turn",
              errorMessage: null,
              ...(finalText ? { finalText } : {}),
              ...(turnUsage && typeof turnUsage === "object" ? { usage: turnUsage } : {}),
            });
          },
          (err) => {
            const cancelled = this.cancelRequested;
            if (this.activeTurnId === turnId) {
              this.turnChunk.reset();
              this.turnThought.reset();
              this.turnTextSegments = [];
              this.activeTurnId = null;
              this.cancelRequested = false;
            }
            if (err instanceof RpcClosedError) return;
            this.handlers.onNotification?.("acp/turn_completed", {
              turnId,
              status: cancelled ? "interrupted" : "failed",
              errorMessage: err instanceof Error ? err.message : String(err),
            });
          },
        );

      return { turnId };
    }

    if (method === "acp/turn_steer") {
      const sid = (typeof p.sessionId === "string" && p.sessionId) || this.sessionId;
      if (!sid || !this.activeTurnId) {
        return { accepted: false, reason: "no active turn" };
      }
      const supportsSteer =
        this.runtime === "antigravity"
          ? antigravitySupportsPromptSteering(this.initInfo)
          : Boolean(
              (this.initInfo?.agentCapabilities as { promptSteering?: unknown } | undefined)
                ?.promptSteering === true,
            );
      if (!supportsSteer) {
        return { accepted: false, reason: "ACP agent does not advertise prompt steering" };
      }
      const text = typeof p.text === "string" ? p.text : "";
      // On agy >= 1.5.0, sending a concurrent session/prompt steers the active turn.
      void this.rpc
        .request(
          "session/prompt",
          {
            sessionId: sid,
            prompt: [{ type: "text", text }],
          },
          { timeoutMs: 0 },
        )
        .catch(() => {
          // steer settlement errors are surfaced through normal turn stream
        });
      return { accepted: true };
    }

    if (method === "acp/set_model") {
      const sid = (typeof p.sessionId === "string" && p.sessionId) || this.sessionId;
      const model = typeof p.model === "string" ? p.model.trim() : "";
      if (!sid || !model) return { ok: false };
      const ok = await this.trySetSessionModel(sid, model);
      if (ok) {
        const parsed = splitModelEffort(model);
        if (parsed.model) this.activeModel = parsed.model;
        if (parsed.effort) this.activeEffort = parsed.effort;
      }
      return { ok };
    }

    if (method === "acp/set_mode") {
      const sid = (typeof p.sessionId === "string" && p.sessionId) || this.sessionId;
      const mode = typeof p.mode === "string" ? p.mode.trim() : "";
      if (!sid || !mode) return { ok: false };
      try {
        await this.rpc.request("session/set_config_option", {
          sessionId: sid,
          configId: "mode",
          value: mode,
        });
        return { ok: true };
      } catch {
        try {
          await this.rpc.request("session/set_mode", { sessionId: sid, modeId: mode });
          return { ok: true };
        } catch {
          return { ok: false };
        }
      }
    }

    if (method === "acp/models") {
      return {
        models: this.discoveredModels,
        modelOptions: this.discoveredModelOptions,
        activeModel: this.activeModel,
        activeEffort: this.activeEffort,
      };
    }

    if (method === "commands/list") {
      return { commands: this.cachedCommands };
    }

    if (method === "acp/capabilities") {
      const caps = (this.initInfo?.agentCapabilities ?? {}) as Record<string, unknown>;
      const mcpCaps = (caps.mcpCapabilities ?? {}) as Record<string, unknown>;
      const meta = (caps._meta as { antigravity?: Record<string, unknown> } | undefined)?.antigravity ?? null;
      return {
        httpMcp: mcpCaps.http === true,
        antigravityMeta: meta,
        agentInfo: this.initInfo?.agentInfo ?? null,
      };
    }

    if (method === "acp/auth_info") {
      const rawMethods = Array.isArray(this.initInfo?.authMethods) ? this.initInfo!.authMethods : [];
      const methods: ThreadAuthMethodInfo[] = rawMethods
        .filter((m): m is { id: string; name?: string; description?: string } => typeof m?.id === "string" && m.id.length > 0)
        .map((m) => ({
          id: m.id,
          name: typeof m.name === "string" && m.name ? m.name : m.id,
          ...(typeof m.description === "string" && m.description ? { description: m.description } : {}),
        }));
      const authCaps = (this.initInfo?.agentCapabilities as { auth?: Record<string, unknown> } | undefined)?.auth;
      const canLogout = Boolean(authCaps && "logout" in authCaps);
      return { methods, canLogout };
    }

    if (method === "acp/authenticate") {
      const methodId = typeof p.methodId === "string" ? p.methodId.trim() : "";
      if (!methodId) throw Object.assign(new Error("methodId is required"), { statusCode: 400 });
      await this.rpc.request("authenticate", { methodId });
      return { ok: true };
    }

    if (method === "acp/auth_logout") {
      const authCaps = (this.initInfo?.agentCapabilities as { auth?: Record<string, unknown> } | undefined)?.auth;
      if (!authCaps || !("logout" in authCaps)) return { ok: false };
      await this.rpc.request("auth/logout", {});
      return { ok: true };
    }

    if (method === "acp/session_list") {
      const sessionCaps = (
        this.initInfo?.agentCapabilities as { sessionCapabilities?: Record<string, unknown> } | undefined
      )?.sessionCapabilities;
      if (!sessionCaps || !("list" in sessionCaps)) return { supported: false, sessions: [] };
      const cwd = typeof p.cwd === "string" && p.cwd ? p.cwd : undefined;
      const res = (await this.rpc.request("session/list", cwd ? { cwd } : {})) as {
        sessions?: Array<Record<string, unknown>>;
      } | null;
      return { supported: true, sessions: Array.isArray(res?.sessions) ? res.sessions : [] };
    }

    if (method === "acp/set_additional_dirs") {
      const sid = (typeof p.sessionId === "string" && p.sessionId) || this.sessionId;
      const dirs = Array.isArray(p.directories)
        ? p.directories.filter((d): d is string => typeof d === "string" && d.length > 0).slice(0, 16)
        : [];
      const sessionCaps = (
        this.initInfo?.agentCapabilities as { sessionCapabilities?: Record<string, unknown> } | undefined
      )?.sessionCapabilities;
      if (!sid || !sessionCaps || !("additionalDirectories" in sessionCaps)) return { ok: false };
      try {
        await this.rpc.request("session/set_config_option", {
          sessionId: sid,
          configId: "additionalDirectories",
          value: dirs,
        });
        return { ok: true };
      } catch {
        try {
          await this.rpc.request("session/update_additional_directories", {
            sessionId: sid,
            additionalDirectories: dirs,
          });
          return { ok: true };
        } catch {
          return { ok: false };
        }
      }
    }

    if (method === "acp/session_fork") {
      const sid = (typeof p.sessionId === "string" && p.sessionId) || this.sessionId;
      if (!sid) throw new Error("ACP session/fork requires sessionId");
      const cwd = typeof p.cwd === "string" && p.cwd ? p.cwd : process.cwd();
      const mcpServers = Array.isArray(p.mcpServers) ? p.mcpServers : [];
      const forked = (await this.rpc.request("session/fork", {
        sessionId: sid,
        cwd,
        mcpServers,
      })) as { sessionId?: string } | null;
      return { sessionId: typeof forked?.sessionId === "string" ? forked.sessionId : null };
    }

    if (method === "acp/session_close") {
      const sid = (typeof p.sessionId === "string" && p.sessionId) || this.sessionId;
      const caps = (this.initInfo?.agentCapabilities as { sessionCapabilities?: Record<string, unknown> } | undefined)
        ?.sessionCapabilities;
      if (!sid || !caps || !("close" in caps)) return { ok: false };
      try {
        await this.rpc.request("session/close", { sessionId: sid }, { timeoutMs: 2_000 });
        return { ok: true };
      } catch {
        return { ok: false };
      }
    }

    if (method === "acp/turn_cancel") {
      const sid = (typeof p.sessionId === "string" && p.sessionId) || this.sessionId;
      if (!sid) return { ok: true };
      this.cancelRequested = true;
      this.rpc.notify("session/cancel", { sessionId: sid });
      return { ok: true };
    }

    return this.rpc.request(method, params);
  }

  notify(method: string, params?: unknown): void {
    this.rpc.notify(method, params);
  }

  respond(id: number | string, result: unknown): void {
    const key = String(id);
    const options = this.pendingPermissionOptions.get(key) ?? [];
    this.pendingPermissionOptions.delete(key);

    const payload = (result ?? {}) as {
      outcome?: unknown;
      decision?: string;
      optionId?: string;
    };

    // Already formatted ACP outcome passes through verbatim.
    if (payload.outcome && typeof payload.outcome === "object") {
      this.rpc.respond(id, { outcome: payload.outcome });
      return;
    }

    if (payload.optionId) {
      this.rpc.respond(id, { outcome: { outcome: "selected", optionId: payload.optionId } });
      return;
    }

    const decision = payload.decision;
    if (decision === "cancel") {
      this.rpc.respond(id, { outcome: { outcome: "cancelled" } });
      return;
    }

    const chosen = this.pickPermissionOption(options, decision === "accept");
    if (chosen) {
      this.rpc.respond(id, { outcome: { outcome: "selected", optionId: chosen.optionId } });
    } else {
      this.rpc.respond(id, { outcome: { outcome: "cancelled" } });
    }
  }

  respondError(id: number | string, code: number, message: string, data?: unknown): void {
    this.pendingPermissionOptions.delete(String(id));
    this.rpc.respondError(id, code, message, data);
  }

  handleChunk(chunk: string): void {
    this.rpc.handleChunk(chunk);
  }

  handleEnd(): void {
    this.pendingPermissionOptions.clear();
    this.rpc.handleEnd();
  }

  close(error?: Error): void {
    this.pendingPermissionOptions.clear();
    this.rpc.close(error);
  }

  private captureSessionModels(res: Record<string, unknown>): void {
    const parsed = parseAcpSessionModels(res);
    if (!parsed) return;
    if (parsed.models.length > 0) this.discoveredModels = parsed.models;
    if (parsed.modelOptions.length > 0) this.discoveredModelOptions = parsed.modelOptions;
    if (parsed.defaultModel) this.activeModel = parsed.defaultModel;
    if (parsed.defaultEffort) this.activeEffort = parsed.defaultEffort;
  }

  private async trySetSessionModel(sessionId: string, rawModel: string): Promise<boolean> {
    const { model, effort } = splitModelEffort(rawModel);
    let anyOk = false;
    if (model) {
      let modelOk: boolean;
      try {
        await this.rpc.request("session/set_config_option", {
          sessionId,
          configId: "model",
          value: model,
        });
        modelOk = true;
      } catch {
        try {
          await this.rpc.request("session/set_model", { sessionId, modelId: model });
          modelOk = true;
        } catch {
          modelOk = false;
        }
      }
      if (!modelOk) return false;
      anyOk = true;
    }
    if (effort) {
      try {
        await this.rpc.request("session/set_config_option", {
          sessionId,
          configId: "thought_level",
          value: effort,
        });
        anyOk = true;
      } catch {
        if (!model) return false;
      }
    }
    return anyOk;
  }

  private pickPermissionOption(
    options: AcpPermissionOption[],
    allow: boolean,
  ): AcpPermissionOption | null {
    if (options.length === 0) return null;
    if (allow) {
      return (
        options.find((o) => o.kind === "allow_once") ??
        options.find((o) => o.kind?.startsWith("allow")) ??
        options[0]
      );
    }
    return (
      options.find((o) => o.kind === "reject_once") ??
      options.find((o) => o.kind?.startsWith("reject")) ??
      null
    );
  }

  /** Record one completed message segment; total memory stays byte-capped by
   *  dropping the oldest entries (only the last one feeds the turn's final text). */
  private pushTurnTextSegment(segment: string): void {
    this.turnTextSegments.push(segment);
    let total = 0;
    for (const seg of this.turnTextSegments) total += Buffer.byteLength(seg, "utf8");
    while (this.turnTextSegments.length > 1 && total > MAX_TURN_TEXT_BYTES) {
      total -= Buffer.byteLength(this.turnTextSegments[0], "utf8");
      this.turnTextSegments.shift();
    }
  }

  /**
   * Close the currently streaming text and thought runs: the assembled text is
   * emitted as a synthetic full `agent_message`/`agent_thought` frame (which the
   * executor persists as one complete block and uses to retire the live stream)
   * and recorded for the turn's final text. Whitespace-only runs are dropped.
   */
  private flushStreamedSegments(): void {
    const text = this.turnChunk.take();
    const thought = this.turnThought.take();
    const emitText = (): void => {
      if (text.text.trim()) {
        this.pushTurnTextSegment(text.text);
        this.emitSegmentUpdate("agent_message", text.text, text.truncated);
      }
    };
    const emitThought = (): void => {
      if (thought.text.trim()) {
        this.emitSegmentUpdate("agent_thought", thought.text, thought.truncated);
      }
    };
    // Close both runs in the order they began streaming so the persisted
    // timeline keeps the live chronology (reasoning above the answer it
    // preceded); a run that never started (stamp 0) sorts last.
    if (thought.startedAt !== 0 && (text.startedAt === 0 || thought.startedAt < text.startedAt)) {
      emitThought();
      emitText();
    } else {
      emitText();
      emitThought();
    }
  }

  private emitSegmentUpdate(
    sessionUpdate: "agent_message" | "agent_thought",
    text: string,
    truncated: boolean,
  ): void {
    this.handlers.onNotification?.("acp/session_update", {
      ...(this.sessionId ? { sessionId: this.sessionId } : {}),
      update: {
        sessionUpdate,
        content: { type: "text", text },
        ...(truncated ? { truncated: true } : {}),
      },
      turnId: this.activeTurnId ?? undefined,
    });
  }

  private handleInboundNotification(method: string, params: unknown): void {
    if (method === "session/update") {
      const p = (params && typeof params === "object" ? params : {}) as Record<string, unknown>;
      const update = (p.update && typeof p.update === "object" ? p.update : null) as Record<
        string,
        unknown
      > | null;
      if (update) {
        const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
        if (kind === "available_commands_update" && Array.isArray(update.availableCommands)) {
          this.cachedCommands = update.availableCommands
            .filter(
              (c): c is Record<string, unknown> =>
                Boolean(c && typeof c === "object" && typeof (c as { name?: unknown }).name === "string"),
            )
            .map((c) => {
              const name = String(c.name).trim();
              const description = typeof c.description === "string" ? c.description.trim() : undefined;
              const input = c.input && typeof c.input === "object" ? (c.input as { hint?: unknown }) : null;
              const argumentHint = typeof input?.hint === "string" ? input.hint.trim() : undefined;
              return {
                name,
                ...(description ? { description } : {}),
                ...(argumentHint ? { argumentHint } : {}),
              };
            })
            .filter((c) => c.name.length > 0)
            .slice(0, 200);
        } else if (kind === "config_option_update" && Array.isArray(update.configOptions)) {
          this.captureSessionModels({ configOptions: update.configOptions });
        }
      }
      if (this.activeTurnId && update) {
        const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
        if (kind === "agent_message_chunk") {
          const chunk = extractUpdateText(update);
          if (chunk) {
            if (this.turnChunk.text === "") this.turnChunk.startedAt = ++this.turnRunCounter;
            this.turnChunk.append(chunk);
          }
        } else if (kind === "agent_thought_chunk") {
          const chunk = extractUpdateText(update);
          if (chunk) {
            if (this.turnThought.text === "") this.turnThought.startedAt = ++this.turnRunCounter;
            this.turnThought.append(chunk);
          }
        } else if (kind === "agent_message") {
          // The full frame is the durable record and supersedes the streamed
          // prefix: drop the pending chunk buffer instead of flushing a second
          // copy of the same text alongside it. A frame whose text cannot be
          // extracted (array/non-text/empty content) supersedes nothing — keep
          // the buffer so the boundary flush still records what streamed.
          const full = extractUpdateText(update);
          if (full) {
            this.turnChunk.reset();
            this.pushTurnTextSegment(full);
          }
        } else if (kind === "agent_thought") {
          const fullThought = extractUpdateText(update);
          if (fullThought) this.turnThought.reset();
        } else if (kind === "tool_call") {
          // Separate pre-tool narration (and the pending thought run) from the
          // post-tool final response: each closes as one complete block.
          this.flushStreamedSegments();
        }
      }
      this.handlers.onNotification?.("acp/session_update", {
        ...p,
        turnId: this.activeTurnId,
      });
      return;
    }
    this.handlers.onNotification?.(method, params);
  }

  private handleInboundServerRequest(
    id: number | string,
    method: string,
    params: unknown,
  ): void {
    const p = (params && typeof params === "object" ? params : {}) as Record<string, unknown>;
    if (method === "session/request_permission") {
      const rawOptions = Array.isArray(p.options) ? p.options : [];
      const options: AcpPermissionOption[] = rawOptions
        .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === "object"))
        .map((o) => ({
          optionId: String(o.optionId ?? ""),
          ...(typeof o.name === "string" ? { name: o.name } : {}),
          ...(typeof o.kind === "string" ? { kind: o.kind } : {}),
        }))
        .filter((o) => o.optionId.length > 0);
      this.pendingPermissionOptions.set(String(id), options);
      this.handlers.onServerRequest?.(id, "acp/request_permission", {
        ...p,
        options,
        threadId: typeof p.sessionId === "string" ? p.sessionId : this.sessionId ?? undefined,
        turnId: this.activeTurnId ?? undefined,
      });
      return;
    }
    this.handlers.onServerRequest?.(id, method, params);
  }
}
