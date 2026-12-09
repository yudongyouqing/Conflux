import { connect, type Socket } from "node:net";
import type {
  MicaDomainInfo,
  MicaEndpointInfo,
  MicaPaneCloseReason,
  MicaPaneInfo,
  MicaPaneOwner,
  MicaPaneSignal,
  MicaProgressState,
  MicaReadResult,
  MicaScreenFrame,
  MicaSplitDirection,
  MicaWatchEvent,
  MicaWatchEventType,
} from "@conflux/shared";
import { APP_VERSION } from "../../version.js";
import { logger } from "../../log.js";
import {
  MICA_TIMEOUTS,
  MicaCliError,
  type MicaBadgeOptions,
  type MicaErrorCode,
  type MicaRunner,
  type MicaTitleOptions,
  type MicaTitleResult,
} from "./client.js";

export const MICA_MUX_PROTOCOL_VERSION = 2;
const MAX_NDJSON_LINE_BYTES = 1024 * 1024;
const PROBE_CONNECT_TIMEOUT_MS = 350;
const DAEMON_START_WAIT_MS = 3_500;
const DAEMON_POLL_STEP_MS = 80;

export interface MicaMuxHelloResult {
  protocol_version: number;
  server_version: string;
  current_seq: number;
  domains: MicaDomainInfo[];
}

export interface MicaMuxSpawnParams {
  domain_id?: string;
  cwd?: string;
  argv?: string[];
  env?: Record<string, string>;
  mode?: "tab" | "window" | "split" | "headless";
  split_from?: number;
  direction?: MicaSplitDirection;
  owner?: MicaPaneOwner;
  metadata?: Record<string, string>;
  workspace_group?: string;
  cols?: number;
  rows?: number;
}

export interface MicaScreenSubscribeOptions {
  throttle_ms?: number;
  scrollback_lines?: number;
  max_bytes?: number;
}

export interface MicaMuxPushFrame {
  event: string;
  seq: number;
  ts: number;
  data: Record<string, unknown>;
}

interface PendingRpc {
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

function mapMuxErrorCode(code: string): MicaErrorCode {
  switch (code) {
    case "bad_target":
      return "bad_target";
    case "spawn_failed":
      return "spawn_failed";
    case "shutdown_in_progress":
    case "domain_disconnected":
      return "not_running";
    default:
      return "cli_error";
  }
}

export function createMuxRpcError(method: string, muxCode: string, message: string): MicaCliError {
  const err = new MicaCliError(
    mapMuxErrorCode(muxCode),
    message || `mica-mux ${method} 失败（${muxCode}）`,
    muxCode,
  );
  (err as MicaCliError & { muxCode?: string }).muxCode = muxCode;
  return err;
}

export function getMuxErrorCode(err: unknown): string | undefined {
  return (err as { muxCode?: string } | null | undefined)?.muxCode;
}

function filterMuxEnv(env?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env ?? {})) {
    if (key.toUpperCase() === "MICA_PANE_ID") continue;
    out[key] = value;
  }
  return out;
}

/**
 * Lightweight socket reachability probe used when an explicit mux socket path
 * is configured via options or environment variable.
 */
export function probeMuxSocketReachable(
  endpoint: string,
  timeoutMs = PROBE_CONNECT_TIMEOUT_MS,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    const socket = connect({ path: endpoint });
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

/**
 * Read-only control-plane endpoint discovery (`mica mux endpoint --json`).
 * Never spawns `mica-mux`. Returns null when the installed binary does not
 * speak the v2 mux protocol so callers can fall back to the legacy CLI.
 */
export async function probeMicaMuxEndpoint(
  runner: MicaRunner,
  opts: { endpointOverride?: string | null } = {},
): Promise<MicaEndpointInfo | null> {
  const override = opts.endpointOverride?.trim() || process.env.MICA_MUX_SOCKET?.trim() || null;
  if (override) {
    const running = await probeMuxSocketReachable(override);
    return {
      ctl_endpoint: override,
      running,
      protocol_version: MICA_MUX_PROTOCOL_VERSION,
    };
  }
  const res = await runner.exec(["mux", "endpoint", "--json"], { timeoutMs: 4_000 });
  if (res.code !== 0) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(res.stdout);
  } catch {
    return null;
  }
  const obj = parsed as Partial<MicaEndpointInfo> | null;
  if (
    !obj ||
    typeof obj.ctl_endpoint !== "string" ||
    !obj.ctl_endpoint.trim() ||
    typeof obj.running !== "boolean" ||
    typeof obj.protocol_version !== "number"
  ) {
    return null;
  }
  if (obj.protocol_version !== MICA_MUX_PROTOCOL_VERSION) {
    return null;
  }
  return {
    ctl_endpoint: obj.ctl_endpoint,
    running: obj.running,
    protocol_version: obj.protocol_version,
  };
}

/**
 * Explicit write-path daemon launcher (`mica mux start --daemon`).
 * Waits until the control socket becomes reachable or the deadline expires.
 */
export async function ensureMicaMuxDaemon(
  runner: MicaRunner,
  endpoint: string,
  opts: { waitMs?: number } = {},
): Promise<boolean> {
  if (await probeMuxSocketReachable(endpoint)) return true;
  const res = await runner.exec(["mux", "start", "--daemon"], { timeoutMs: 8_000 });
  if (res.code !== 0) {
    logger.warn({ code: res.code, stderr: res.stderr.trim() }, "mica mux start --daemon returned non-zero");
  }
  const deadline = Date.now() + (opts.waitMs ?? DAEMON_START_WAIT_MS);
  while (Date.now() < deadline) {
    if (await probeMuxSocketReachable(endpoint)) return true;
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, DAEMON_POLL_STEP_MS);
      t.unref?.();
    });
  }
  return probeMuxSocketReachable(endpoint);
}

const KNOWN_WATCH_EVENTS = new Set<MicaWatchEventType>([
  "pane_created",
  "pane_exited",
  "pane_closed",
  "cwd_changed",
  "title_changed",
  "prompt_state_changed",
  "badge_changed",
  "progress_changed",
  "osc_notification",
  "domain_state_changed",
  "gui_attach_changed",
  "resync_required",
]);

/** Normalize a v2 push frame (`{ event, seq, ts, data }`) to `MicaWatchEvent`. */
export function normalizeMuxEventFrame(frame: MicaMuxPushFrame): MicaWatchEvent | null {
  if (!KNOWN_WATCH_EVENTS.has(frame.event as MicaWatchEventType)) return null;
  const data = frame.data ?? {};
  const pane = data.pane as MicaPaneInfo | undefined;
  const paneId =
    typeof data.pane_id === "number"
      ? data.pane_id
      : typeof pane?.pane_id === "number"
        ? pane.pane_id
        : undefined;
  return {
    type: frame.event as MicaWatchEventType,
    seq: frame.seq,
    ...(paneId !== undefined ? { pane_id: paneId } : {}),
    ...(pane ? { pane } : {}),
    ...(typeof data.window_id === "number" || data.window_id === null
      ? { window_id: data.window_id as number | null }
      : {}),
    ...(typeof data.tab_index === "number" || data.tab_index === null
      ? { tab_index: data.tab_index as number | null }
      : {}),
    ...(typeof data.pid === "number" || data.pid === null ? { pid: data.pid as number | null } : {}),
    ...(typeof data.cwd === "string" || data.cwd === null ? { cwd: data.cwd as string | null } : {}),
    ...(data.path_style === "windows" || data.path_style === "posix"
      ? { path_style: data.path_style }
      : {}),
    ...(typeof data.host_mapped_cwd === "string" || data.host_mapped_cwd === null
      ? { host_mapped_cwd: data.host_mapped_cwd as string | null }
      : {}),
    ...(typeof data.exit_code === "number" || data.exit_code === null
      ? { exit_code: data.exit_code as number | null }
      : {}),
    ...(typeof data.reason === "string" ? { reason: data.reason as MicaPaneCloseReason } : {}),
    ...(typeof data.title === "string" ? { title: data.title } : {}),
    ...(typeof data.body === "string" ? { body: data.body } : {}),
    ...(typeof data.source === "string" ? { source: data.source } : {}),
    ...(data.prompt_state === "unknown" || data.prompt_state === "idle" || data.prompt_state === "running"
      ? { prompt_state: data.prompt_state }
      : {}),
    ...(data.badge !== undefined ? { badge: data.badge as MicaWatchEvent["badge"] } : {}),
    ...(data.progress !== undefined ? { progress: data.progress as MicaProgressState | null } : {}),
    ...(typeof data.domain_id === "string" ? { domain_id: data.domain_id } : {}),
    ...(data.state === "connected" || data.state === "reconnecting" || data.state === "disconnected"
      ? { state: data.state }
      : {}),
    ...(Array.isArray(data.affected_pane_ids)
      ? {
          affected_pane_ids: data.affected_pane_ids.filter(
            (n): n is number => typeof n === "number" && Number.isSafeInteger(n),
          ),
        }
      : {}),
    ...(typeof data.gui_attached === "boolean" ? { gui_attached: data.gui_attached } : {}),
    ...(typeof data.window_count === "number" ? { window_count: data.window_count } : {}),
    ...(typeof data.current_seq === "number" ? { current_seq: data.current_seq } : {}),
  };
}

export interface MicaMuxConnectionOptions {
  endpoint: string;
  suppressNativeToast?: boolean;
  connectTimeoutMs?: number;
  onEvent?: (ev: MicaWatchEvent) => void;
  onScreenFrame?: (frame: MicaScreenFrame) => void;
  onClose?: (err?: Error) => void;
}

/**
 * Full-duplex persistent NDJSON JSON-RPC connection to `mica-mux`.
 * Owns request/response multiplexing, handshake metadata, and async event routing.
 */
export class MicaMuxConnection {
  readonly endpoint: string;
  private readonly socket: Socket;
  private readonly onEvent?: (ev: MicaWatchEvent) => void;
  private readonly onScreenFrame?: (frame: MicaScreenFrame) => void;
  private readonly onClose?: (err?: Error) => void;

  private nextId = 1;
  private buffer = "";
  private closed = false;
  private readonly pending = new Map<number, PendingRpc>();
  private helloInfo: MicaMuxHelloResult | null = null;
  private lastSeq = 0;

  private constructor(socket: Socket, opts: MicaMuxConnectionOptions) {
    this.endpoint = opts.endpoint;
    this.socket = socket;
    this.onEvent = opts.onEvent;
    this.onScreenFrame = opts.onScreenFrame;
    this.onClose = opts.onClose;

    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => this.handleChunk(chunk));
    socket.on("error", (err) => this.handleDisconnect(err));
    socket.on("close", () => this.handleDisconnect());
  }

  static async connect(opts: MicaMuxConnectionOptions): Promise<MicaMuxConnection> {
    const connectTimeoutMs = opts.connectTimeoutMs ?? 3_000;
    const socket = await new Promise<Socket>((resolve, reject) => {
      let settled = false;
      const sock = connect({ path: opts.endpoint });
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        sock.removeAllListeners();
        sock.destroy();
        reject(new MicaCliError("timeout", `连接 mica-mux 控制面超时（${opts.endpoint}）`));
      }, connectTimeoutMs);
      timer.unref?.();

      sock.once("connect", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sock.removeAllListeners("error");
        resolve(sock);
      });
      sock.once("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sock.destroy();
        reject(new MicaCliError("not_running", `无法连接 mica-mux 控制面：${err.message}`));
      });
    });

    const conn = new MicaMuxConnection(socket, opts);
    try {
      const hello = await conn.request<MicaMuxHelloResult>(
        "hello",
        {
          protocol_version: MICA_MUX_PROTOCOL_VERSION,
          client_name: "conflux-server",
          client_version: APP_VERSION,
          suppress_native_toast: opts.suppressNativeToast ?? true,
        },
        4_000,
      );
      conn.helloInfo = hello;
      if (typeof hello.current_seq === "number" && hello.current_seq > conn.lastSeq) {
        conn.lastSeq = hello.current_seq;
      }
      return conn;
    } catch (err) {
      conn.close();
      throw err;
    }
  }

  isOpen(): boolean {
    return !this.closed && !this.socket.destroyed;
  }

  getHelloInfo(): MicaMuxHelloResult | null {
    return this.helloInfo;
  }

  getLastSeq(): number {
    return this.lastSeq;
  }

  setLastSeq(seq: number): void {
    if (Number.isSafeInteger(seq) && seq >= 0) this.lastSeq = seq;
  }

  request<T>(method: string, params: Record<string, unknown> = {}, timeoutMs = 8_000): Promise<T> {
    if (!this.isOpen()) {
      return Promise.reject(new MicaCliError("not_running", `mica-mux 连接已断开（${method}）`));
    }
    const id = this.nextId++;
    const payload = `${JSON.stringify({ id, method, params })}\n`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new MicaCliError("timeout", `mica-mux ${method} 超时`));
        }
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        method,
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      try {
        this.socket.write(payload);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(
          new MicaCliError(
            "not_running",
            `写入 mica-mux 失败：${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      }
    });
  }

  // ---- Typed RPC helpers matching mica-mux protocol ----

  listDomains(): Promise<MicaDomainInfo[]> {
    return this.request<MicaDomainInfo[]>("domain.list", {}, MICA_TIMEOUTS.list);
  }

  reconnectDomain(domainId: string): Promise<MicaDomainInfo> {
    return this.request<MicaDomainInfo>(
      "domain.reconnect",
      { domain_id: domainId },
      MICA_TIMEOUTS.spawnPane,
    );
  }

  listPanes(filter: { domain_id?: string; owner?: MicaPaneOwner } = {}): Promise<MicaPaneInfo[]> {
    return this.request<MicaPaneInfo[]>("pane.list", filter as Record<string, unknown>, MICA_TIMEOUTS.list);
  }

  spawnPane(params: MicaMuxSpawnParams): Promise<MicaPaneInfo> {
    const { cwd, ...rest } = params;
    const cleanParams: Record<string, unknown> = {
      ...rest,
      ...(cwd && cwd.trim() ? { cwd: cwd.trim() } : {}),
      env: filterMuxEnv(params.env),
    };
    return this.request<MicaPaneInfo>("pane.spawn", cleanParams, MICA_TIMEOUTS.spawnPane);
  }

  focusPane(paneId: number, attachGui = true): Promise<void> {
    return this.request<unknown>("pane.focus", { pane_id: paneId, attach_gui: attachGui }, MICA_TIMEOUTS.focus).then(
      () => undefined,
    );
  }

  closePane(paneId: number, gracefulMs?: number): Promise<void> {
    return this.request<unknown>(
      "pane.close",
      { pane_id: paneId, ...(gracefulMs !== undefined ? { graceful_ms: gracefulMs } : {}) },
      MICA_TIMEOUTS.closePane,
    ).then(() => undefined);
  }

  sendPane(paneId: number, text: string, literal = false): Promise<void> {
    return this.request<unknown>("pane.send", { pane_id: paneId, text, literal }, MICA_TIMEOUTS.send).then(
      () => undefined,
    );
  }

  signalPane(paneId: number, signal: MicaPaneSignal): Promise<void> {
    return this.request<unknown>("pane.signal", { pane_id: paneId, signal }, MICA_TIMEOUTS.send).then(() => undefined);
  }

  readPane(
    paneId: number,
    opts: { scrollback?: boolean; lines?: number; max_bytes?: number } = {},
  ): Promise<MicaReadResult> {
    return this.request<MicaReadResult>(
      "pane.read",
      {
        pane_id: paneId,
        scrollback: Boolean(opts.scrollback),
        ...(typeof opts.lines === "number" && Number.isFinite(opts.lines)
          ? { lines: Math.max(1, Math.floor(opts.lines)) }
          : {}),
        ...(typeof opts.max_bytes === "number" && Number.isFinite(opts.max_bytes)
          ? { max_bytes: Math.max(1024, Math.floor(opts.max_bytes)) }
          : {}),
      },
      MICA_TIMEOUTS.read,
    );
  }

  setBadge(paneId: number, badge: MicaBadgeOptions): Promise<void> {
    return this.request<unknown>(
      "pane.set_badge",
      {
        pane_id: paneId,
        state: badge.state,
        ...(badge.text != null && badge.text !== "" ? { text: badge.text } : {}),
        sticky: Boolean(badge.sticky),
      },
      MICA_TIMEOUTS.badge,
    ).then(() => undefined);
  }

  setTitle(paneId: number, opts: MicaTitleOptions): Promise<MicaTitleResult> {
    return this.request<MicaTitleResult>(
      "pane.set_title",
      {
        pane_id: paneId,
        ...(opts.set !== undefined ? { set: opts.set } : {}),
        clear: Boolean(opts.clear),
      },
      MICA_TIMEOUTS.title,
    );
  }

  setMetadata(paneId: number, patch: Record<string, string | null>): Promise<void> {
    return this.request<unknown>("pane.set_metadata", { pane_id: paneId, patch }, MICA_TIMEOUTS.title).then(
      () => undefined,
    );
  }

  subscribeEvents(events: string[], afterSeq?: number): Promise<void> {
    return this.request<unknown>(
      "events.subscribe",
      {
        events,
        ...(afterSeq !== undefined && afterSeq > 0 ? { after_seq: afterSeq } : {}),
      },
      MICA_TIMEOUTS.list,
    ).then(() => undefined);
  }

  subscribeScreen(paneId: number, opts: MicaScreenSubscribeOptions = {}): Promise<void> {
    return this.request<unknown>(
      "pane.subscribe_screen",
      {
        pane_id: paneId,
        ...(opts.throttle_ms !== undefined ? { throttle_ms: opts.throttle_ms } : {}),
        ...(opts.scrollback_lines !== undefined ? { scrollback_lines: opts.scrollback_lines } : {}),
        ...(opts.max_bytes !== undefined ? { max_bytes: opts.max_bytes } : {}),
      },
      MICA_TIMEOUTS.read,
    ).then(() => undefined);
  }

  unsubscribeScreen(paneId: number): Promise<void> {
    return this.request<unknown>("pane.unsubscribe_screen", { pane_id: paneId }, MICA_TIMEOUTS.list).then(
      () => undefined,
    );
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.rejectAllPending(new MicaCliError("not_running", "mica-mux 连接已关闭"));
    this.socket.removeAllListeners();
    this.socket.destroy();
  }

  private handleChunk(chunk: string): void {
    this.buffer += chunk;
    if (Buffer.byteLength(this.buffer, "utf8") > MAX_NDJSON_LINE_BYTES * 2) {
      logger.warn({ endpoint: this.endpoint }, "mica-mux control line exceeded safety limit; closing connection");
      this.handleDisconnect(new Error("mica-mux frame exceeded max size"));
      return;
    }
    let idx = this.buffer.indexOf("\n");
    while (idx >= 0) {
      const line = this.buffer.slice(0, idx).replace(/\r$/, "");
      this.buffer = this.buffer.slice(idx + 1);
      if (line.trim()) this.handleLine(line);
      idx = this.buffer.indexOf("\n");
    }
  }

  private handleLine(line: string): void {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      logger.debug({ preview: line.slice(0, 120) }, "ignoring malformed mica-mux NDJSON line");
      return;
    }

    // Response frame carries `id`.
    if (typeof parsed.id === "number") {
      const pending = this.pending.get(parsed.id);
      if (!pending) return;
      this.pending.delete(parsed.id);
      clearTimeout(pending.timer);
      if (parsed.ok === true) {
        pending.resolve(parsed.result);
      } else {
        const errObj = (parsed.error ?? {}) as { code?: string; message?: string };
        pending.reject(
          createMuxRpcError(
            pending.method,
            typeof errObj.code === "string" ? errObj.code : "cli_error",
            typeof errObj.message === "string" ? errObj.message : "mica-mux RPC failed",
          ),
        );
      }
      return;
    }

    // Async push event frame carries `event` + `seq`.
    if (typeof parsed.event === "string") {
      const seq = typeof parsed.seq === "number" ? parsed.seq : 0;
      const ts = typeof parsed.ts === "number" ? parsed.ts : Date.now();
      const data = (parsed.data && typeof parsed.data === "object"
        ? parsed.data
        : {}) as Record<string, unknown>;

      if (parsed.event === "screen_frame") {
        if (typeof data.pane_id === "number" && typeof data.text === "string") {
          this.onScreenFrame?.(data as unknown as MicaScreenFrame);
        }
        return;
      }

      if (parsed.event === "resync_required") {
        if (typeof data.current_seq === "number") {
          this.lastSeq = data.current_seq;
        }
      } else if (seq > this.lastSeq) {
        this.lastSeq = seq;
      }

      const normalized = normalizeMuxEventFrame({ event: parsed.event, seq, ts, data });
      if (normalized) {
        this.onEvent?.(normalized);
      }
    }
  }

  private handleDisconnect(err?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.rejectAllPending(
      new MicaCliError("not_running", err ? `mica-mux 连接中断：${err.message}` : "mica-mux 连接已断开"),
    );
    this.socket.removeAllListeners();
    this.socket.destroy();
    this.onClose?.(err);
  }

  private rejectAllPending(err: Error): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }
}
