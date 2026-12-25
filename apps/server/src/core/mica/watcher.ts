import type {
  AgentThread,
  MicaDomainInfo,
  MicaDomainState,
  MicaPaneInfo,
  MicaScreenFrame,
  MicaWatchEvent,
  SessionLockState,
} from "@conflux/shared";
import { publishLiveEvent, subscribeLiveEvents } from "../event-bus.js";
import { logger } from "../../log.js";
import type { DB } from "../db.js";
import {
  getThread,
  listMicaBoundThreads,
  listPendingThreadApprovals,
  listThreadsByMicaPane,
  updateThread,
} from "../threads/store.js";
import { resolveMicaExecutable } from "../runtime-env.js";
import {
  createDefaultMicaRunner,
  createMicaClient,
  MicaCliError,
  splitCommandToArgv,
  type MicaBadgeOptions,
  type MicaClient,
  type MicaOpenPaneOptions,
  type MicaProcessHandle,
  type MicaRunner,
  type MicaSplitPaneOptions,
} from "./client.js";
import {
  ensureMicaMuxDaemon,
  getMuxErrorCode,
  MicaMuxConnection,
  probeMicaMuxEndpoint,
  type MicaScreenSubscribeOptions,
} from "./mux-transport.js";
import { isRemoteThread } from "./pane-matcher.js";

/**
 * Process-level Mica bridge:
 * - prefers a single persistent full-duplex `mica-mux` v2 Named Pipe/UDS control
 *   connection (with `hello(suppress_native_toast)`, `after_seq` replay,
 *   metadata-backed rebinding, and refcounted live `screen_frame` streaming),
 * - falls back cleanly to the legacy v1 `mica` CLI + `mica watch` child process
 *   when connected to an older Mica installation or v1 test shim,
 * - mirrors pane lifecycle/cwd/prompt/progress/notification events onto the SSE
 *   live-event bus and mirrors Conflux thread state onto Mica tab badges.
 */

export interface MicaBridgeOptions {
  /** Injectable runner so tests can point everything at a CLI shim. */
  createRunner?: () => MicaRunner;
  /** Optional explicit mica-mux socket/pipe path (tests or custom deployments). */
  muxEndpoint?: string | null;
  /** Negotiate toast suppression when Conflux is online to avoid duplicate Windows toasts. */
  suppressNativeToast?: boolean;
  watchEvents?: string[];
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  notRunningRetryMs?: number;
  badgeDebounceMs?: number;
}

/** How long a non-sticky explicit badge survives before the mirror resumes. */
const MANUAL_BADGE_HOLD_MS = 5_000;

const DEFAULT_WATCH_EVENTS = ["lifecycle", "exit", "cwd", "prompt", "badge"];

const V2_WATCH_EVENTS = [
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
];

/** Mica caps badge text at 32 Unicode chars; thread names are trimmed to fit. */
const BADGE_TEXT_LIMIT = 32;

function readLockEngaged(payload: Record<string, unknown> | undefined): boolean | undefined {
  const lock = (payload as { lock?: { locked?: unknown } } | undefined)?.lock;
  return typeof lock?.locked === "boolean" ? lock.locked : undefined;
}

function isLockChangedEvent(ev: { type: string }): boolean {
  return ev.type === "session.lock_changed";
}

function computeBadgeForThread(
  thread: AgentThread,
  pendingApprovals: number,
  lockEngaged?: boolean,
): MicaBadgeOptions {
  if (pendingApprovals > 0 || thread.state === "waiting_approval") {
    return { state: "attention", text: "等待审批" };
  }
  if (thread.state === "error") {
    return { state: "attention", text: "执行出错" };
  }
  if (thread.state === "stopped") {
    return { state: "none" };
  }
  if (lockEngaged === true) {
    return { state: "running", text: thread.name.slice(0, BADGE_TEXT_LIMIT) };
  }
  if (lockEngaged === false) {
    return { state: "idle" };
  }
  switch (thread.state) {
    case "running":
      return { state: "running", text: thread.name.slice(0, BADGE_TEXT_LIMIT) };
    case "idle":
      return { state: "idle" };
  }
}

/**
 * Drop every thread binding to a vanished pane and broadcast the unbind so
 * clients immediately stop offering dead-pane actions.
 */
export function unbindMicaPane(db: DB, paneId: number, reason: string): void {
  for (const thread of listThreadsByMicaPane(db, paneId)) {
    const updated = updateThread(db, thread.id, { mica_pane_id: null });
    if (updated) {
      publishLiveEvent({
        type: "thread.updated",
        project_id: updated.project_id,
        thread_id: updated.id,
        payload: { action: "mica_unbound", reason, thread: updated },
      });
    }
  }
}

function resolveSpawnArgv(opts: { argv?: string[]; command?: string }): string[] | undefined {
  if (Array.isArray(opts.argv) && opts.argv.length > 0) {
    return opts.argv;
  }
  if (opts.command && opts.command.trim()) {
    const tokens = splitCommandToArgv(opts.command.trim());
    return tokens.length > 0 ? tokens : undefined;
  }
  return undefined;
}

interface ScreenStreamBucket {
  opts: MicaScreenSubscribeOptions;
  listeners: Set<(frame: MicaScreenFrame) => void>;
}

export class MicaBridgeService {
  private readonly db: DB;
  private readonly createRunner: () => MicaRunner;
  private readonly muxEndpointOverride: string | null;
  private readonly suppressNativeToast: boolean;
  private readonly watchEvents: string[];
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly notRunningRetryMs: number;
  private readonly badgeDebounceMs: number;

  private muxConn: MicaMuxConnection | null = null;
  private muxConnectPromise: Promise<MicaMuxConnection | null> | null = null;
  private lastMuxSeq = 0;

  private watchHandle: MicaProcessHandle | null = null;
  private startingWatch = false;
  private startWatchPromise: Promise<void> | null = null;
  private unsubscribeBus: (() => void) | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private probeTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;
  private stopped = false;

  private readonly badgeTimers = new Map<number, NodeJS.Timeout>();
  private readonly badgeInFlight = new Set<number>();
  private readonly badgeDirty = new Set<number>();
  private readonly badgePromises = new Set<Promise<void>>();
  private readonly badgeLockHints = new Map<number, boolean>();
  private readonly manualBadgeHold = new Map<number, number>();
  private readonly screenStreams = new Map<number, ScreenStreamBucket>();
  private readonly paneDomains = new Map<number, string>();
  private readonly domainStates = new Map<string, { state: MicaDomainState; updatedAt: string }>();

  constructor(db: DB, opts: MicaBridgeOptions = {}) {
    this.db = db;
    this.createRunner =
      opts.createRunner ?? (() => createDefaultMicaRunner(resolveMicaExecutable(db)));
    this.muxEndpointOverride = opts.muxEndpoint ?? null;
    this.suppressNativeToast = opts.suppressNativeToast ?? true;
    this.watchEvents = opts.watchEvents ?? DEFAULT_WATCH_EVENTS;
    this.reconnectBaseMs = opts.reconnectBaseMs ?? 1_000;
    this.reconnectMaxMs = opts.reconnectMaxMs ?? 30_000;
    this.notRunningRetryMs = opts.notRunningRetryMs ?? 30_000;
    this.badgeDebounceMs = opts.badgeDebounceMs ?? 300;

    this.unsubscribeBus = subscribeLiveEvents((ev) => {
      const lockEvent = isLockChangedEvent(ev);
      if (ev.type !== "thread.updated" && ev.type !== "approval.updated" && !lockEvent) return;
      if (!ev.thread_id) return;
      const thread = this.readThread(ev.thread_id);
      if (thread?.mica_pane_id != null) {
        this.ensureWatching();
        this.scheduleBadgeSync(thread.mica_pane_id, lockEvent ? readLockEngaged(ev.payload) : undefined);
      }
    });
  }

  /** Unified Mica client: prefers persistent mica-mux v2 pipe, falls back to legacy CLI. */
  client(): MicaClient {
    const legacy = () => createMicaClient(this.createRunner());

    const spawnViaMux = async (
      conn: MicaMuxConnection,
      mode: "tab" | "window" | "split" | "headless",
      opts: MicaOpenPaneOptions | MicaSplitPaneOptions,
    ): Promise<MicaPaneInfo> => {
      const argv = resolveSpawnArgv(opts);
      const splitOpts = mode === "split" ? (opts as MicaSplitPaneOptions) : null;
      const pane = await conn.spawnPane({
        ...(opts.domainId ? { domain_id: opts.domainId } : {}),
        cwd: opts.cwd,
        ...(argv ? { argv } : {}),
        env: opts.env,
        mode,
        ...(splitOpts?.targetPaneId !== undefined ? { split_from: splitOpts.targetPaneId } : {}),
        ...(splitOpts?.direction ? { direction: splitOpts.direction } : {}),
        owner: opts.owner ?? "conflux",
        ...(opts.metadata ? { metadata: opts.metadata } : {}),
        ...(opts.workspaceGroup ? { workspace_group: opts.workspaceGroup } : {}),
      });
      if (pane.domain_id) {
        this.paneDomains.set(pane.pane_id, pane.domain_id);
        if (pane.domain_state) {
          this.domainStates.set(pane.domain_id, {
            state: pane.domain_state,
            updatedAt: new Date().toISOString(),
          });
        }
      }
      // Mode 2 semantics: visible opens ensure a Mica GUI window attaches to the new pane.
      if (mode !== "headless" && pane.gui_attached === false) {
        try {
          await conn.focusPane(pane.pane_id, true);
        } catch (err) {
          if (getMuxErrorCode(err) !== "gui_not_attached") {
            logger.debug({ err, paneId: pane.pane_id }, "auto attach_gui after spawn failed");
          }
        }
      }
      return pane;
    };

    return {
      list: async () => {
        if (this.muxConn?.isOpen()) {
          const [panes, domains] = await Promise.all([
            this.muxConn.listPanes(),
            this.muxConn.listDomains().catch(() => this.muxConn?.getHelloInfo()?.domains ?? []),
          ]);
          const hello = this.muxConn.getHelloInfo();
          this.syncDomainTracking(panes, domains);
          return {
            running: true,
            panes,
            transport: "mux_v2",
            protocol_version: hello?.protocol_version ?? 2,
            gui_attached: panes.some((p) => p.gui_attached === true),
            domains,
          };
        }
        const endpoint = await probeMicaMuxEndpoint(this.createRunner(), {
          endpointOverride: this.muxEndpointOverride,
        });
        if (!endpoint) {
          return legacy().list();
        }
        if (!endpoint.running) {
          return {
            running: false,
            panes: [],
            transport: "mux_v2",
            protocol_version: endpoint.protocol_version,
            gui_attached: false,
            domains: [],
          };
        }
        const conn = await this.connectMux(endpoint.ctl_endpoint);
        const [panes, domains] = await Promise.all([
          conn.listPanes(),
          conn.listDomains().catch(() => conn.getHelloInfo()?.domains ?? []),
        ]);
        const hello = conn.getHelloInfo();
        this.syncDomainTracking(panes, domains);
        this.reconcilePanesFromMux(panes);
        return {
          running: true,
          panes,
          transport: "mux_v2",
          protocol_version: hello?.protocol_version ?? endpoint.protocol_version,
          gui_attached: panes.some((p) => p.gui_attached === true),
          domains,
        };
      },

      openPane: async (opts) => {
        const conn = await this.acquireMuxForWrite();
        if (conn) return spawnViaMux(conn, opts.mode, opts);
        return legacy().openPane(opts);
      },

      splitPane: async (opts) => {
        const conn = await this.acquireMuxForWrite();
        if (conn) return spawnViaMux(conn, "split", opts);
        return legacy().splitPane(opts);
      },

      closePane: async (paneId) => {
        const conn = await this.acquireMuxIfRunning();
        if (conn) return conn.closePane(paneId);
        return legacy().closePane(paneId);
      },

      setTitle: async (paneId, opts) => {
        const conn = await this.acquireMuxIfRunning();
        if (conn) return conn.setTitle(paneId, opts);
        return legacy().setTitle(paneId, opts);
      },

      focus: async (paneId, focusOpts) => {
        const conn = await this.acquireMuxIfRunning();
        if (conn) return conn.focusPane(paneId, focusOpts?.attachGui ?? true);
        return legacy().focus(paneId, focusOpts);
      },

      send: async (paneId, text, sendOpts) => {
        const conn = await this.acquireMuxIfRunning();
        if (conn) return conn.sendPane(paneId, text, Boolean(sendOpts?.literal));
        return legacy().send(paneId, text, sendOpts);
      },

      signal: async (paneId, sig) => {
        const conn = await this.acquireMuxIfRunning();
        if (conn) return conn.signalPane(paneId, sig);
        return legacy().signal(paneId, sig);
      },

      read: async (paneId, readOpts) => {
        const conn = await this.acquireMuxIfRunning();
        if (conn) return conn.readPane(paneId, readOpts);
        return legacy().read(paneId, readOpts);
      },

      setBadge: async (paneId, badge) => {
        const conn = await this.acquireMuxIfRunning();
        if (conn) return conn.setBadge(paneId, badge);
        return legacy().setBadge(paneId, badge);
      },

      setMetadata: async (paneId, patch) => {
        const conn = await this.acquireMuxIfRunning();
        if (conn) return conn.setMetadata(paneId, patch);
        return legacy().setMetadata(paneId, patch);
      },

      listDomains: async (): Promise<MicaDomainInfo[]> => {
        const conn = await this.acquireMuxIfRunning();
        if (conn) {
          const domains = await conn.listDomains();
          this.syncDomainTracking([], domains);
          return domains;
        }
        return legacy().listDomains();
      },

      reconnectDomain: async (domainId: string): Promise<MicaDomainInfo> => {
        const conn = await this.acquireMuxIfRunning();
        if (conn) {
          const info = await conn.reconnectDomain(domainId);
          this.domainStates.set(info.domain_id, {
            state: info.state,
            updatedAt: new Date().toISOString(),
          });
          return info;
        }
        return legacy().reconnectDomain(domainId);
      },
    };
  }

  /**
   * Protective disconnect lock for threads bound to a non-local Mica domain
   * whose SSH/WSL transport is currently disconnected or reconnecting.
   */
  getDomainDisconnectLock(paneId: number | null | undefined): SessionLockState | null {
    if (paneId == null) return null;
    const domainId = this.paneDomains.get(paneId);
    if (!domainId || domainId === "local") return null;
    const entry = this.domainStates.get(domainId);
    if (!entry || entry.state === "connected") return null;
    return {
      locked: true,
      reason: "remote_disconnected",
      source: "local_scanner",
      host: domainId,
      updated_at: entry.updatedAt,
    };
  }

  private syncDomainTracking(panes: MicaPaneInfo[], domains: MicaDomainInfo[]): void {
    const now = new Date().toISOString();
    for (const dom of domains) {
      this.domainStates.set(dom.domain_id, { state: dom.state, updatedAt: now });
    }
    for (const pane of panes) {
      if (pane.domain_id) {
        this.paneDomains.set(pane.pane_id, pane.domain_id);
        if (pane.domain_state && !this.domainStates.has(pane.domain_id)) {
          this.domainStates.set(pane.domain_id, { state: pane.domain_state, updatedAt: now });
        }
      }
    }
  }

  /**
   * Reference-counted live screen stream subscription for a pane.
   * Ensures `pane.subscribe_screen` runs while at least one viewer is attached
   * and sends `pane.unsubscribe_screen` immediately when the last viewer leaves.
   */
  async acquireScreenStream(
    paneId: number,
    listener: (frame: MicaScreenFrame) => void,
    opts: MicaScreenSubscribeOptions = {},
  ): Promise<() => void> {
    const conn = await this.acquireMuxIfRunning();
    if (!conn) {
      throw new MicaCliError(
        "not_running",
        "当前 Mica 未运行或不支持 v2 流式纯文本协议，请使用快照刷新或升级 Mica",
      );
    }

    let bucket = this.screenStreams.get(paneId);
    const isNewBucket = !bucket;
    if (!bucket) {
      bucket = { opts, listeners: new Set() };
      this.screenStreams.set(paneId, bucket);
    }
    bucket.listeners.add(listener);

    try {
      // Always send subscribe_screen so even a second concurrent viewer receives an initial full frame.
      await conn.subscribeScreen(paneId, bucket.opts);
    } catch (err) {
      bucket.listeners.delete(listener);
      if (bucket.listeners.size === 0 && isNewBucket) {
        this.screenStreams.delete(paneId);
      }
      throw err;
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      const cur = this.screenStreams.get(paneId);
      if (!cur) return;
      cur.listeners.delete(listener);
      if (cur.listeners.size === 0) {
        this.screenStreams.delete(paneId);
        if (this.muxConn?.isOpen()) {
          void this.muxConn.unsubscribeScreen(paneId).catch((err) => {
            logger.debug({ err, paneId }, "mica-mux unsubscribe_screen failed");
          });
        }
      }
    };
  }

  private readThread(threadId: string): AgentThread | null {
    try {
      return getThread(this.db, threadId);
    } catch {
      return null;
    }
  }

  markManualBadge(paneId: number, sticky: boolean): void {
    this.manualBadgeHold.set(
      paneId,
      sticky ? Number.POSITIVE_INFINITY : Date.now() + MANUAL_BADGE_HOLD_MS,
    );
  }

  clearManualBadge(paneId: number): void {
    this.manualBadgeHold.delete(paneId);
  }

  private autoBadgeSuppressed(paneId: number): boolean {
    const until = this.manualBadgeHold.get(paneId);
    if (until === undefined) return false;
    if (until !== Number.POSITIVE_INFINITY && Date.now() > until) {
      this.manualBadgeHold.delete(paneId);
      return false;
    }
    return true;
  }

  notifyBindingChanged(): void {
    if (this.stopped) return;
    if (listMicaBoundThreads(this.db).length === 0 && this.screenStreams.size === 0) {
      this.watchHandle?.kill();
      return;
    }
    this.ensureWatching();
  }

  ensureWatching(): void {
    if (this.stopped) return;
    if (this.muxConn?.isOpen() || this.watchHandle || this.reconnectTimer || this.startingWatch) return;
    this.launchWatch();
  }

  private launchWatch(): void {
    if (this.stopped || this.muxConn?.isOpen() || this.watchHandle || this.startWatchPromise) return;
    const task = this.startWatch().finally(() => {
      if (this.startWatchPromise === task) this.startWatchPromise = null;
    });
    this.startWatchPromise = task;
  }

  private async acquireMuxIfRunning(): Promise<MicaMuxConnection | null> {
    if (this.stopped) return null;
    if (this.muxConn?.isOpen()) return this.muxConn;
    const endpoint = await probeMicaMuxEndpoint(this.createRunner(), {
      endpointOverride: this.muxEndpointOverride,
    });
    if (!endpoint || !endpoint.running) return null;
    return this.connectMux(endpoint.ctl_endpoint);
  }

  private async acquireMuxForWrite(): Promise<MicaMuxConnection | null> {
    if (this.stopped) return null;
    if (this.muxConn?.isOpen()) return this.muxConn;
    const runner = this.createRunner();
    const endpoint = await probeMicaMuxEndpoint(runner, {
      endpointOverride: this.muxEndpointOverride,
    });
    if (!endpoint) return null;
    if (!endpoint.running) {
      const ready = await ensureMicaMuxDaemon(runner, endpoint.ctl_endpoint);
      if (!ready) {
        throw new MicaCliError("not_running", "无法启动或连接 mica-mux 后台守护进程");
      }
    }
    return this.connectMux(endpoint.ctl_endpoint);
  }

  private async connectMux(endpoint: string): Promise<MicaMuxConnection> {
    if (this.muxConn?.isOpen()) return this.muxConn;
    if (this.muxConnectPromise) {
      const existing = await this.muxConnectPromise;
      if (existing?.isOpen()) return existing;
    }
    const task = (async (): Promise<MicaMuxConnection | null> => {
      const conn = await MicaMuxConnection.connect({
        endpoint,
        suppressNativeToast: this.suppressNativeToast,
        onEvent: (ev) => this.handleWatchEvent(ev),
        onScreenFrame: (frame) => this.handleScreenFrame(frame),
        onClose: () => {
          if (this.muxConn !== conn) return;
          this.lastMuxSeq = Math.max(this.lastMuxSeq, conn.getLastSeq());
          this.muxConn = null;
          if (
            !this.stopped &&
            (listMicaBoundThreads(this.db).length > 0 || this.screenStreams.size > 0)
          ) {
            this.scheduleReconnect();
          }
        },
      });
      if (this.stopped) {
        conn.close();
        return null;
      }
      this.muxConn = conn;
      this.reconnectAttempts = 0;

      try {
        await conn.subscribeEvents(V2_WATCH_EVENTS, this.lastMuxSeq > 0 ? this.lastMuxSeq : undefined);
      } catch (err) {
        logger.warn({ err }, "mica-mux events.subscribe failed");
      }

      // Re-attach any active live screen streams after a reconnect.
      for (const [paneId, bucket] of this.screenStreams.entries()) {
        if (bucket.listeners.size > 0) {
          void conn.subscribeScreen(paneId, bucket.opts).catch((err) => {
            logger.debug({ err, paneId }, "mica-mux re-subscribe screen failed");
          });
        }
      }

      return conn;
    })();
    this.muxConnectPromise = task;
    try {
      const conn = await task;
      if (!conn) throw new MicaCliError("not_running", "Mica bridge 已停止");
      return conn;
    } finally {
      if (this.muxConnectPromise === task) this.muxConnectPromise = null;
    }
  }

  private async startWatch(): Promise<void> {
    if (this.stopped || this.muxConn?.isOpen() || this.watchHandle || this.startingWatch) return;
    if (listMicaBoundThreads(this.db).length === 0 && this.screenStreams.size === 0) return;
    this.startingWatch = true;
    try {
      let endpoint: Awaited<ReturnType<typeof probeMicaMuxEndpoint>>;
      try {
        endpoint = await probeMicaMuxEndpoint(this.createRunner(), {
          endpointOverride: this.muxEndpointOverride,
        });
      } catch {
        this.scheduleProbe();
        return;
      }
      if (this.stopped || this.muxConn?.isOpen() || this.watchHandle) return;

      // Prefer mica-mux v2 direct control-plane pipe whenever supported.
      if (endpoint) {
        if (!endpoint.running) {
          this.scheduleProbe();
          return;
        }
        try {
          const conn = await this.connectMux(endpoint.ctl_endpoint);
          const panes = await conn.listPanes();
          this.reconcilePanesFromMux(panes);
          for (const thread of listMicaBoundThreads(this.db)) {
            if (thread.mica_pane_id != null) this.scheduleBadgeSync(thread.mica_pane_id);
          }
          logger.info({ endpoint: endpoint.ctl_endpoint }, "mica-mux v2 control channel connected");
          return;
        } catch (err) {
          logger.warn({ err }, "mica-mux v2 connect failed; scheduling retry");
          this.scheduleReconnect();
          return;
        }
      }

      // Legacy v1 CLI fallback (`mica list` + `mica watch`).
      if (listMicaBoundThreads(this.db).length === 0) return;
      let running: boolean;
      try {
        running = (await createMicaClient(this.createRunner()).list()).running;
      } catch {
        this.scheduleProbe();
        return;
      }
      if (this.stopped || this.watchHandle || this.muxConn?.isOpen()) return;
      if (listMicaBoundThreads(this.db).length === 0) return;
      if (!running) {
        this.scheduleProbe();
        return;
      }
      const handle = this.createRunner().spawn(
        ["watch", "--events", this.watchEvents.join(",")],
        {
          onStdoutLine: (line) => this.handleLegacyWatchLine(line),
          onSpawnError: (err) => logger.warn({ err }, "mica watch spawn failed"),
        },
      );
      this.watchHandle = handle;
      for (const thread of listMicaBoundThreads(this.db)) {
        if (thread.mica_pane_id != null) this.scheduleBadgeSync(thread.mica_pane_id);
      }
      this.reconnectAttempts = 0;
      logger.info({ events: this.watchEvents }, "mica watch started");
      void handle.exited.then(() => {
        if (this.watchHandle !== handle) return;
        this.watchHandle = null;
        this.scheduleReconnect();
      });
    } finally {
      this.startingWatch = false;
    }
  }

  /**
   * Bind a single pane carrying `metadata["conflux.thread_id"]` to its matching
   * local unbound thread (never unbinds other panes).
   */
  private rebindPaneFromMetadata(pane: MicaPaneInfo, claimedPanes?: Set<number>): void {
    if (this.stopped || !this.db.open) return;
    const threadId = pane.metadata?.["conflux.thread_id"]?.trim();
    if (!threadId) return;
    const claimed =
      claimedPanes ??
      new Set(
        listMicaBoundThreads(this.db)
          .map((t) => t.mica_pane_id)
          .filter((id): id is number => id != null),
      );
    if (claimed.has(pane.pane_id)) return;
    const thread = this.readThread(threadId);
    if (!thread || isRemoteThread(thread) || thread.mica_pane_id != null) return;
    const updated = updateThread(this.db, thread.id, { mica_pane_id: pane.pane_id });
    if (updated) {
      claimed.add(pane.pane_id);
      publishLiveEvent({
        type: "thread.updated",
        project_id: updated.project_id,
        thread_id: updated.id,
        payload: { action: "mica_auto_bound", via: "metadata", pane_id: pane.pane_id, thread: updated },
      });
      this.scheduleBadgeSync(pane.pane_id);
    }
  }

  /**
   * Reconcile local thread bindings against an authoritative `pane.list` snapshot:
   * - restores bindings carried in `metadata["conflux.thread_id"]` after Conflux restarts,
   * - clears stale bindings whose panes no longer exist in `mica-mux`.
   */
  reconcilePanesFromMux(panes: MicaPaneInfo[]): void {
    if (this.stopped || !this.db.open) return;
    const liveIds = new Set(panes.map((p) => p.pane_id));
    for (const bound of listMicaBoundThreads(this.db)) {
      if (bound.mica_pane_id != null && !liveIds.has(bound.mica_pane_id)) {
        this.badgeLockHints.delete(bound.mica_pane_id);
        this.manualBadgeHold.delete(bound.mica_pane_id);
        unbindMicaPane(this.db, bound.mica_pane_id, "mux_resync");
      }
    }
    const claimedPanes = new Set(
      listMicaBoundThreads(this.db)
        .map((t) => t.mica_pane_id)
        .filter((id): id is number => id != null),
    );
    for (const pane of panes) {
      this.rebindPaneFromMetadata(pane, claimedPanes);
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = Math.min(
      this.reconnectBaseMs * 2 ** Math.min(this.reconnectAttempts, 6),
      this.reconnectMaxMs,
    );
    this.reconnectAttempts += 1;
    const timer = setTimeout(() => {
      this.reconnectTimer = null;
      this.launchWatch();
    }, delay);
    timer.unref?.();
    this.reconnectTimer = timer;
  }

  private scheduleProbe(): void {
    if (this.stopped || this.probeTimer) return;
    const timer = setTimeout(() => {
      this.probeTimer = null;
      this.launchWatch();
    }, this.notRunningRetryMs);
    timer.unref?.();
    this.probeTimer = timer;
  }

  private handleLegacyWatchLine(line: string): void {
    let ev: MicaWatchEvent;
    try {
      ev = JSON.parse(line) as MicaWatchEvent;
    } catch {
      return;
    }
    if (!ev.type) return;
    this.handleWatchEvent(ev);
  }

  private handleScreenFrame(frame: MicaScreenFrame): void {
    if (this.stopped) return;
    const bucket = this.screenStreams.get(frame.pane_id);
    if (bucket) {
      for (const listener of bucket.listeners) {
        try {
          listener(frame);
        } catch (err) {
          logger.debug({ err, paneId: frame.pane_id }, "mica screen frame listener threw");
        }
      }
    }
    const threads = listThreadsByMicaPane(this.db, frame.pane_id);
    for (const thread of threads) {
      publishLiveEvent({
        type: "mica.screen_frame",
        project_id: thread.project_id,
        thread_id: thread.id,
        payload: { pane_id: frame.pane_id, frame },
      });
    }
  }

  private handleWatchEvent(ev: MicaWatchEvent): void {
    if (this.stopped) return;
    if (typeof ev.seq === "number" && ev.seq > this.lastMuxSeq) {
      this.lastMuxSeq = ev.seq;
    }

    if (ev.type === "resync_required") {
      if (this.muxConn?.isOpen()) {
        void this.muxConn
          .listPanes()
          .then((panes) => this.reconcilePanesFromMux(panes))
          .catch((err) => logger.warn({ err }, "mica-mux resync listPanes failed"));
      }
      return;
    }

    if (ev.type === "gui_attach_changed") {
      publishLiveEvent({
        type: "mica.updated",
        payload: { event: ev },
      });
      return;
    }

    if (ev.type === "domain_state_changed") {
      const domainId = ev.domain_id;
      const state = ev.state;
      const now = new Date().toISOString();
      if (domainId && state) {
        this.domainStates.set(domainId, { state, updatedAt: now });
        const affectedPaneIds = new Set<number>(ev.affected_pane_ids ?? []);
        for (const [paneId, dom] of this.paneDomains.entries()) {
          if (dom === domainId) affectedPaneIds.add(paneId);
        }
        for (const paneId of affectedPaneIds) {
          this.paneDomains.set(paneId, domainId);
          for (const thread of listThreadsByMicaPane(this.db, paneId)) {
            const lock: SessionLockState =
              state === "connected"
                ? {
                    locked: false,
                    reason: null,
                    source: "local_scanner",
                    host: domainId,
                    updated_at: now,
                  }
                : {
                    locked: true,
                    reason: "remote_disconnected",
                    source: "local_scanner",
                    host: domainId,
                    updated_at: now,
                  };
            publishLiveEvent({
              type: "session.lock_changed",
              project_id: thread.project_id,
              thread_id: thread.id,
              payload: { lock, domain_id: domainId, pane_id: paneId },
            });
            publishLiveEvent({
              type: "mica.updated",
              project_id: thread.project_id,
              thread_id: thread.id,
              payload: { event: ev, pane_id: paneId },
            });
          }
        }
      }
      publishLiveEvent({
        type: "mica.updated",
        payload: { event: ev },
      });
      return;
    }

    if (ev.type === "pane_created" && ev.pane) {
      if (ev.pane.domain_id) {
        this.paneDomains.set(ev.pane.pane_id, ev.pane.domain_id);
        if (ev.pane.domain_state) {
          this.domainStates.set(ev.pane.domain_id, {
            state: ev.pane.domain_state,
            updatedAt: new Date().toISOString(),
          });
        }
      }
      this.rebindPaneFromMetadata(ev.pane);
    }

    if (typeof ev.pane_id !== "number") return;
    const threads = listThreadsByMicaPane(this.db, ev.pane_id);
    if (threads.length === 0) return;

    if (ev.type === "pane_closed") {
      this.badgeLockHints.delete(ev.pane_id);
      this.manualBadgeHold.delete(ev.pane_id);
      this.screenStreams.delete(ev.pane_id);
      this.paneDomains.delete(ev.pane_id);
      unbindMicaPane(this.db, ev.pane_id, ev.reason ?? "pane_closed");
      if (listMicaBoundThreads(this.db).length === 0 && this.screenStreams.size === 0) {
        this.watchHandle?.kill();
      }
    }

    for (const thread of threads) {
      publishLiveEvent({
        type: "mica.updated",
        project_id: thread.project_id,
        thread_id: thread.id,
        payload: { event: ev, pane_id: ev.pane_id },
      });
    }
  }

  private scheduleBadgeSync(paneId: number, lockEngaged?: boolean): void {
    if (lockEngaged !== undefined) this.badgeLockHints.set(paneId, lockEngaged);
    const existing = this.badgeTimers.get(paneId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.badgeTimers.delete(paneId);
      this.launchBadgeSync(paneId);
    }, this.badgeDebounceMs);
    timer.unref?.();
    this.badgeTimers.set(paneId, timer);
  }

  private launchBadgeSync(paneId: number): void {
    if (this.stopped) return;
    const task = this.syncBadge(paneId).finally(() => {
      this.badgePromises.delete(task);
    });
    this.badgePromises.add(task);
  }

  private async syncBadge(paneId: number): Promise<void> {
    if (this.stopped) return;
    if (this.autoBadgeSuppressed(paneId)) return;
    if (this.badgeInFlight.has(paneId)) {
      this.badgeDirty.add(paneId);
      return;
    }
    this.badgeInFlight.add(paneId);
    try {
      const threads = listThreadsByMicaPane(this.db, paneId);
      if (threads.length === 0) {
        this.badgeLockHints.delete(paneId);
        return;
      }
      const thread = threads[0];
      const pending = listPendingThreadApprovals(this.db, { threadId: thread.id }).length;
      await this.client().setBadge(paneId, computeBadgeForThread(thread, pending, this.badgeLockHints.get(paneId)));
    } catch (err) {
      if (this.stopped) return;
      if (err instanceof MicaCliError && err.code === "bad_target") {
        await this.clearStaleBinding(paneId, "badge_bad_target");
      } else if (!(err instanceof MicaCliError && err.code === "spawn_failed")) {
        logger.warn({ err, paneId }, "mica badge sync failed");
      }
    } finally {
      this.badgeInFlight.delete(paneId);
      if (!this.stopped && this.badgeDirty.delete(paneId)) {
        this.launchBadgeSync(paneId);
      }
    }
  }

  async clearStaleBinding(paneId: number, reason: string): Promise<void> {
    this.badgeLockHints.delete(paneId);
    this.manualBadgeHold.delete(paneId);
    unbindMicaPane(this.db, paneId, reason);
  }

  /**
   * Mode 2 safe teardown: closes Conflux's control-plane pipe and timers ONLY.
   * Never closes or kills Mica panes so background terminal sessions survive Conflux restarts.
   */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.unsubscribeBus?.();
    this.unsubscribeBus = null;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.probeTimer) clearTimeout(this.probeTimer);
    for (const timer of this.badgeTimers.values()) clearTimeout(timer);
    this.badgeTimers.clear();
    this.badgeDirty.clear();
    this.badgeLockHints.clear();
    this.manualBadgeHold.clear();
    this.screenStreams.clear();
    this.paneDomains.clear();
    this.domainStates.clear();
    this.reconnectTimer = null;
    this.probeTimer = null;

    const conn = this.muxConn;
    this.muxConn = null;
    conn?.close();

    const handle = this.watchHandle;
    this.watchHandle = null;
    handle?.kill();

    const pending: Array<Promise<unknown>> = [...this.badgePromises];
    if (this.startWatchPromise) pending.push(this.startWatchPromise);
    if (this.muxConnectPromise) pending.push(this.muxConnectPromise);
    if (handle) pending.push(handle.exited);
    await Promise.allSettled(pending);
    logger.info("mica bridge stopped");
  }
}

// Keyed per-DB (like the federation aggregator registry) so two servers in
// one process — tests, tooling — each own their bridge: starting one must
// never stop the other's, and closing one leaves the other intact.
const bridgesByDb = new WeakMap<DB, MicaBridgeService>();
let lastStarted: { db: DB; service: MicaBridgeService } | null = null;

export function startMicaBridge(db: DB, opts: MicaBridgeOptions = {}): MicaBridgeService {
  const existing = bridgesByDb.get(db);
  if (existing) void existing.stop();
  const service = new MicaBridgeService(db, opts);
  bridgesByDb.set(db, service);
  lastStarted = { db, service };
  service.ensureWatching();
  return service;
}

/**
 * The bridge owning one server's DB. The legacy no-arg form returns the most
 * recently started instance for callers without a DB at hand; server-owned
 * code paths should always pass their DB so co-hosted servers never share a
 * bridge.
 */
export function getMicaBridge(db?: DB): MicaBridgeService | null {
  if (db !== undefined) return bridgesByDb.get(db) ?? null;
  return lastStarted?.service ?? null;
}

export async function stopMicaBridge(db?: DB): Promise<void> {
  if (db !== undefined) {
    const existing = bridgesByDb.get(db);
    if (!existing) return;
    bridgesByDb.delete(db);
    if (lastStarted?.service === existing) lastStarted = null;
    await existing.stop();
    return;
  }
  const existing = lastStarted;
  if (!existing) return;
  lastStarted = null;
  bridgesByDb.delete(existing.db);
  await existing.service.stop();
}
