import { spawn } from "node:child_process";
import { existsSync, statSync, watch, type FSWatcher } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  splitModelEffort,
  type AgentThread,
  type ArchivedSessionSummary,
  type RuntimeId,
  type SessionLockState,
  type TakeoverFallbackKind,
  type ThreadState,
} from "@conflux/shared";
import type { DB } from "../db.js";
import { logger } from "../../log.js";
import { getSetting, resolveRuntimeExecutable, setSetting } from "../runtime-env.js";
import { buildOriginalDirectoryWakePlan } from "../hooks.js";
import { isGitRepo, normalizePathKey } from "../git-worktree.js";
import { ensureProjectForDir, inspectGitRepoFast, isNoiseProjectDir, listProjects } from "../projects.js";
import { publishLiveEvent } from "../event-bus.js";
import { getThreadManager, type ThreadManager } from "../threads/executor.js";
import {
  getThread,
  heartbeatThread,
  listExternalThreadSnapshots,
  upsertObservedThread,
  updateThread,
  type ExternalThreadSnapshot,
} from "../threads/store.js";
import {
  createDefaultPaneMatcherDeps,
  matchPaneForObservedThread,
  type PaneMatcherDeps,
} from "../mica/pane-matcher.js";
import { createClaudeScanner } from "./claude-scanner.js";
import { createCodexScanner } from "./codex-scanner.js";
import { createCodexProcessProbe, type CodexProcessProbe } from "./codex-process-probe.js";
import { createAgyScanner } from "./agy-scanner.js";
import { readTranscript } from "./transcript-reader.js";
import {
  isPidAlive,
  MAX_CATALOG_RESULTS,
  MAX_CATALOG_SCAN_PER_SCANNER,
  sanitizeArchiveCap,
  yieldEventLoop,
  type DiscoveredSession,
  type RuntimeSessionScanner,
} from "./types.js";

const HOST = hostname() || "localhost";
const DEFAULT_POLL_INTERVAL_MS = 3000;
const WATCH_DEBOUNCE_MS = 400;
const ARCHIVE_WINDOW_MS = 24 * 3600 * 1000;
/** How long a thread stays "subscribed" for transcript tailing after last access. */
const ACTIVE_THREAD_TTL_MS = 5 * 60 * 1000;
/** Per-thread cooldown so unbound sessions running outside Mica do not spin OS queries. */
const PANE_MATCH_COOLDOWN_MS = 60_000;
/** Short TTL for negative/archived transcript existence checks during thread decoration. */
const TRANSCRIPT_EXISTS_TTL_MS = 10_000;
const TRANSCRIPT_EXISTS_MAX_ENTRIES = 2000;
const DEFAULT_EXTERNAL_LIVE_TTL_MS = 120_000;
const MAX_HEARTBEAT_THROTTLE_MS = 30_000;
const TAKEOVER_SETTING_KEY = "takeover_mode";

export interface DiscoveryOptions {
  /**
   * Discovery reads the user's real CLI home directories, so it stays opt-in:
   * the CLI `serve` entry enables it explicitly while unit tests (which must
   * never touch the developer's live `~/.claude` etc.) keep it disabled.
   */
  enabled: boolean;
  pollIntervalMs: number;
  claudeHome: string;
  codexHome: string;
  agyHomes: Array<{ root: string; variant: string }>;
  archiveWindowMs: number;
  /** Test hook: pin the resume executable per runtime instead of resolving settings. */
  execOverrides?: Partial<Record<RuntimeId, string>>;
  /** Owning ThreadManager for this server instance (avoids global singleton clobbering). */
  threadManager?: ThreadManager | null;
  /**
   * Opt-in hook-free Mica pane auto-matching for discovered local sessions.
   * Disabled by default so unit tests never shell out to the host Mica binary
   * or OS process table unless `paneMatcherDeps` is injected explicitly.
   */
  enableMicaAutoMatch?: boolean;
  /** Injectable deps for hook-free Mica pane auto-matching (used by tests). */
  paneMatcherDeps?: PaneMatcherDeps | null;
  /**
   * Opt-in OS process probing for runtimes without PID files (Codex CLI).
   * Disabled by default so unit tests never inspect host processes unless
   * `codexProcessProbe` is injected explicitly.
   */
  enableProcessProbe?: boolean;
  /** Injectable Codex process probe (used by tests). */
  codexProcessProbe?: CodexProcessProbe | null;
}

export function defaultDiscoveryOptions(patch: Partial<DiscoveryOptions> = {}): DiscoveryOptions {
  const gemini = join(homedir(), ".gemini");
  return {
    enabled: false,
    pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
    claudeHome: join(homedir(), ".claude"),
    codexHome: join(homedir(), ".codex"),
    agyHomes: [
      { root: join(gemini, "antigravity-cli"), variant: "antigravity-cli" },
      { root: join(gemini, "antigravity"), variant: "antigravity-ide" },
    ],
    archiveWindowMs: ARCHIVE_WINDOW_MS,
    enableMicaAutoMatch: false,
    enableProcessProbe: false,
    ...patch,
  };
}

function sessionKey(runtime: string, externalId: string): string {
  return `${runtime}::${externalId}`;
}

function heartbeatThrottleMs(): number {
  const raw = Number(process.env.CONFLUX_PEER_TTL_MS || DEFAULT_EXTERNAL_LIVE_TTL_MS);
  const ttlMs = Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_EXTERNAL_LIVE_TTL_MS;
  return Math.max(500, Math.min(MAX_HEARTBEAT_THROTTLE_MS, Math.floor(ttlMs / 4)));
}

function isRelevantWatchFilename(filename: string | Buffer | null | undefined): boolean {
  if (!filename) return true;
  const name = String(filename).replace(/\\/g, "/");
  // Ignore noisy subagent sidechains, temp/log files, and SQLite journals.
  if (name.includes("/subagents/")) return false;
  if (/\.(log|tmp|bak|swp|wal|shm|db-wal|db-shm|pb|pbtxt)$/i.test(name)) return false;
  return true;
}

type LockThreadInput = Pick<AgentThread, "id" | "kind" | "origin" | "state" | "host" | "runtime" | "external_session_id">;

/**
 * True when an Antigravity thread originates from the IDE/Desktop brain root
 * (`~/.gemini/antigravity`) rather than `~/.gemini/antigravity-cli`.
 * Top-level `agy --resume` only indexes `antigravity-cli` conversations, so
 * in-place CLI resume cannot open IDE sessions directly.
 */
export function isAntigravityIdeSession(
  thread: Pick<AgentThread, "runtime" | "source_variant" | "transcript_path">,
): boolean {
  if (thread.runtime !== "antigravity") return false;
  if (thread.source_variant === "antigravity-ide") return true;
  if (thread.source_variant === "antigravity-cli") return false;
  const normalized = (thread.transcript_path ?? "").replace(/\\/g, "/").toLowerCase();
  return normalized.includes("/.gemini/antigravity/brain/");
}

export class DiscoveryCoordinator {
  readonly db: DB;
  readonly opts: DiscoveryOptions;
  private readonly scanners: RuntimeSessionScanner[];
  private readonly paneMatcherDeps: PaneMatcherDeps | null;
  private readonly codexProcessProbe: CodexProcessProbe | null;
  private watchers: FSWatcher[] = [];
  private pollTimer: NodeJS.Timeout | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;
  private started = false;
  private stopped = false;
  private scanning = false;
  private activeScanPromise: Promise<void> | null = null;
  private readonly dirtyScanners = new Set<RuntimeSessionScanner>();

  private readonly sessionsByKey = new Map<string, DiscoveredSession>();
  private readonly threadIdBySessionKey = new Map<string, string>();
  private readonly lockByThreadId = new Map<string, SessionLockState>();
  private readonly transcriptCursors = new Map<string, number>();
  private readonly activeThreadIds = new Map<string, number>();
  private readonly takeovers = new Map<string, { pid: number | null; startedAt: string }>();
  private readonly paneMatchInFlight = new Set<string>();
  private readonly paneMatchAttempted = new Map<string, { at: number; pid: number | null }>();
  private readonly paneMatchPromises = new Set<Promise<void>>();
  private readonly pendingTimers = new Set<NodeJS.Timeout>();
  private readonly transcriptExistsCache = new Map<string, { exists: boolean; at: number }>();

  constructor(db: DB, opts: Partial<DiscoveryOptions> = {}) {
    this.db = db;
    this.opts = defaultDiscoveryOptions(opts);
    this.paneMatcherDeps =
      this.opts.paneMatcherDeps ??
      (this.opts.enableMicaAutoMatch ? createDefaultPaneMatcherDeps(this.db) : null);
    this.codexProcessProbe =
      this.opts.codexProcessProbe ??
      (this.opts.enableProcessProbe ? createCodexProcessProbe() : null);
    this.scanners = [
      createClaudeScanner({ claudeHome: this.opts.claudeHome }),
      createCodexScanner({ codexHome: this.opts.codexHome, processProbe: this.codexProcessProbe }),
      createAgyScanner({ agyHomes: this.opts.agyHomes }),
    ];
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    void this.scanOnce();
    const watched = new Set<string>();
    for (const scanner of this.scanners) {
      for (const root of scanner.watchRoots) {
        let target = root;
        let recursive = true;
        if (!existsSync(target)) {
          // Watch the immediate parent non-recursively so creating the target
          // subdir later invalidates this scanner without watching noisy logs.
          const parent = dirname(root);
          if (!existsSync(parent)) continue;
          target = parent;
          recursive = false;
        } else {
          try {
            if (!statSync(target).isDirectory()) recursive = false;
          } catch {
            continue;
          }
        }
        const watchKey = `${target}::${recursive ? "r" : "n"}`;
        if (watched.has(watchKey)) continue;
        watched.add(watchKey);
        const onChange = (_eventType: string, filename: string | Buffer | null) => {
          if (!isRelevantWatchFilename(filename)) return;
          scanner.invalidate?.();
          this.dirtyScanners.add(scanner);
          this.scheduleScan();
        };
        try {
          // Recursive watching covers nested project/date trees on Windows and
          // macOS; on platforms without it the periodic poll is the fallback.
          this.watchers.push(watch(target, { recursive }, onChange));
        } catch {
          try {
            this.watchers.push(watch(target, onChange));
          } catch {
            // Directory disappeared or watcher unsupported: poll still covers it.
          }
        }
      }
    }
    this.pollTimer = setInterval(() => {
      void this.scanInternal({ fromPoll: true });
    }, this.opts.pollIntervalMs);
    this.pollTimer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    for (const w of this.watchers) {
      try {
        w.close();
      } catch {
        // already closed
      }
    }
    this.watchers = [];
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    for (const timer of this.pendingTimers) {
      clearTimeout(timer);
    }
    this.pendingTimers.clear();
    this.dirtyScanners.clear();
    this.codexProcessProbe?.stop?.();
    this.paneMatchInFlight.clear();
    this.paneMatchAttempted.clear();
    this.paneMatchPromises.clear();
    this.transcriptExistsCache.clear();
  }

  /** Stop watchers/timers, await any in-flight scan, and clear cached snapshots before a full DB reset. */
  async pauseForReset(): Promise<void> {
    this.stop();
    if (this.activeScanPromise) {
      try {
        await this.activeScanPromise;
      } catch {
        // ignore in-flight scan error during reset
      }
    }
    this.sessionsByKey.clear();
    this.threadIdBySessionKey.clear();
    this.lockByThreadId.clear();
    this.transcriptCursors.clear();
    this.activeThreadIds.clear();
    this.takeovers.clear();
    for (const scanner of this.scanners) {
      scanner.invalidate?.();
    }
    this.started = false;
  }

  /** Resume discovery on a freshly wiped database. */
  resumeAfterReset(): void {
    this.stopped = false;
    this.started = false;
    this.start();
  }

  private scheduleScan(): void {
    if (this.debounceTimer) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.scanInternal({ fromWatch: true });
    }, WATCH_DEBOUNCE_MS);
    this.debounceTimer.unref?.();
  }

  async scanOnce(): Promise<void> {
    if (this.activeScanPromise) {
      await this.activeScanPromise;
    }
    await this.scanInternal({ fromPoll: false, fromWatch: false });
  }

  private async scanInternal(trigger: { fromPoll?: boolean; fromWatch?: boolean }): Promise<void> {
    if (this.scanning || this.stopped || !this.db.open) return;
    this.scanning = true;
    const run = (async () => {
      try {
      // Watcher-triggered scans only re-run the scanner(s) whose roots changed,
      // preserving cached sessions for untouched runtimes.
      const dirtySubset =
        trigger.fromWatch && this.dirtyScanners.size > 0
          ? new Set(this.dirtyScanners)
          : null;
      this.dirtyScanners.clear();
      const targetScanners = dirtySubset ? [...dirtySubset] : this.scanners;
      const scannedRuntimes = new Set<string>(targetScanners.map((s) => s.runtime));
      const incremental = trigger.fromPoll === true && this.watchers.length > 0;

      const sessions: DiscoveredSession[] = [];
      for (let i = 0; i < targetScanners.length; i++) {
        if (this.stopped || !this.db.open) return;
        const scanner = targetScanners[i];
        try {
          sessions.push(
            ...scanner.scan({
              windowMs: this.opts.archiveWindowMs,
              incremental,
            }),
          );
        } catch (err) {
          logger.warn({ err, runtime: scanner.runtime }, "discovery scan failed");
        }
        // Yield between runtimes so HTTP/SSE requests are never blocked behind
        // multi-scanner filesystem bursts.
        if (i + 1 < targetScanners.length) {
          await yieldEventLoop();
        }
      }
      if (this.stopped || !this.db.open) return;

      // Snapshot + reconcile + lock-sync in ONE SQLite transaction so a cold
      // startup promoting dozens of sessions pays 1 commit instead of 100+.
      // Live events and pane-match tasks are buffered and dispatched after
      // commit so subscribers always observe committed DB state.
      const pendingEvents: Array<Parameters<typeof publishLiveEvent>[0]> = [];
      const pendingPaneMatches: Array<{ threadId: string; pid: number | null; cwd: string }> = [];

      const reconcileTx = this.db.transaction(() => {
        // Snapshot all existing external/observed threads in ONE lightweight SQL
        // query so unchanged sessions incur zero writes and zero N+1 lookups.
        const existingList = listExternalThreadSnapshots(this.db);
        const byId = new Map<string, ExternalThreadSnapshot>();
        const byRuntimeExt = new Map<string, ExternalThreadSnapshot>();
        const byRuntimeId = new Map<string, ExternalThreadSnapshot>();
        for (const row of existingList) {
          byId.set(row.id, row);
          if (row.external_session_id) {
            byRuntimeExt.set(sessionKey(row.runtime, row.external_session_id), row);
          }
          byRuntimeId.set(sessionKey(row.runtime, row.id), row);
        }

        // Lazily load registered project roots at most once per scan if any
        // matched thread lacks a project_id.
        let projectRoots: Array<{ id: number; key: string }> | null = null;
        const matchesRegisteredProject = (workdir: string): boolean => {
          if (!workdir.trim()) return false;
          if (projectRoots === null) {
            projectRoots = listProjects(this.db).map((p) => ({
              id: p.id,
              key: normalizePathKey(p.root_path),
            }));
          }
          if (projectRoots.length === 0) return false;
          const norm = normalizePathKey(workdir.trim());
          for (const proj of projectRoots) {
            if (norm === proj.key || norm.startsWith(`${proj.key}/`) || norm.startsWith(`${proj.key}\\`)) {
              return true;
            }
          }
          return false;
        };

        const now = Date.now();
        const hbThrottle = heartbeatThrottleMs();
        const seenKeys = new Set<string>();
        for (const session of sessions) {
          const key = sessionKey(session.runtime, session.external_session_id);
          seenKeys.add(key);
          this.sessionsByKey.set(key, session);
          if (session.transcript_path) {
            this.transcriptExistsCache.set(session.transcript_path, { exists: true, at: now });
          }
          // Verified live process or OS-held presence lock is checked BEFORE
          // the archive window: an idle-but-running session stays online (and
          // unlocked!) even when its transcript is older than the window.
          const pidVerifiedAlive = isPidAlive(session.pid) || session.presence_live === true;
          const recent = now - Date.parse(session.last_activity_at) < this.opts.archiveWindowMs;
          if (!session.lock.locked && !pidVerifiedAlive && !recent) continue;

          const existing = byRuntimeExt.get(key) ?? byRuntimeId.get(key) ?? null;
          // Soft-dismissed sessions stay hidden: passive polling must never
          // resurrect them. A session that is genuinely running again (lock
          // held or scanner-verified live process) still refreshes normally.
          if (existing?.dismissed_at && !session.lock.locked && !pidVerifiedAlive) continue;
          this.promoteSession(
            session,
            existing,
            { pidVerifiedAlive, now, hbThrottle, matchesRegisteredProject, pendingEvents, pendingPaneMatches },
            byId,
            byRuntimeExt,
          );
        }

        // Drop records the scan no longer reports — including locked ones: a
        // vanished transcript must never hold a stale lock forever. Also clear
        // stale PIDs on observed rows that no longer report a live owner.
        for (const [key, session] of [...this.sessionsByKey.entries()]) {
          if (scannedRuntimes.has(session.runtime) && !seenKeys.has(key)) {
            this.sessionsByKey.delete(key);
          }
        }
        for (const row of byId.values()) {
          if (row.origin !== "observed" || row.pid === null || !scannedRuntimes.has(row.runtime)) {
            continue;
          }
          const key = row.external_session_id ? sessionKey(row.runtime, row.external_session_id) : null;
          if (!key || !seenKeys.has(key)) {
            updateThread(this.db, row.id, { pid: null });
            row.pid = null;
          }
        }
        this.syncLockStates(byId, pendingEvents);
      });

      reconcileTx();

      for (const ev of pendingEvents) publishLiveEvent(ev);
      for (const pm of pendingPaneMatches) this.schedulePaneMatch(pm.threadId, pm.pid, pm.cwd);
      this.tailActiveTranscripts();
      } finally {
        this.scanning = false;
        this.activeScanPromise = null;
      }
    })();
    this.activeScanPromise = run;
    await run;
  }

  private sessionNeedsUpsert(
    session: DiscoveredSession,
    existing: ExternalThreadSnapshot,
    matchesRegisteredProject: (workdir: string) => boolean,
  ): boolean {
    if (session.transcript_path && existing.transcript_path !== session.transcript_path) return true;
    if (session.source_variant && existing.source_variant !== session.source_variant) return true;
    if (session.pid !== undefined && existing.pid !== session.pid) return true;
    if (session.lock.locked && existing.state !== "stopped" && existing.state !== "running") return true;
    const trimmedTitle = session.title?.trim();
    if (trimmedTitle && existing.kind === "external" && existing.name !== trimmedTitle) return true;
    const resolvedCwd = session.cwd?.trim() ? resolve(session.cwd.trim()) : "";
    if (resolvedCwd && existing.workdir !== resolvedCwd) return true;
    if (session.last_activity_at > existing.last_seen_at) return true;
    if (!existing.project_id && resolvedCwd && matchesRegisteredProject(resolvedCwd)) return true;
    return false;
  }

  private promoteSession(
    session: DiscoveredSession,
    existing: ExternalThreadSnapshot | null,
    ctx: {
      pidVerifiedAlive: boolean;
      now: number;
      hbThrottle: number;
      matchesRegisteredProject: (workdir: string) => boolean;
      pendingEvents: Array<Parameters<typeof publishLiveEvent>[0]>;
      pendingPaneMatches: Array<{ threadId: string; pid: number | null; cwd: string }>;
    },
    byId: Map<string, ExternalThreadSnapshot>,
    byRuntimeExt: Map<string, ExternalThreadSnapshot>,
  ): void {
    try {
      const key = sessionKey(session.runtime, session.external_session_id);
      let snapshot: ExternalThreadSnapshot;
      let fullThread: AgentThread | null = null;

      if (!existing || this.sessionNeedsUpsert(session, existing, ctx.matchesRegisteredProject)) {
        fullThread = upsertObservedThread(this.db, {
          runtime: session.runtime,
          external_session_id: session.external_session_id,
          workdir: session.cwd,
          title: session.title,
          transcript_path: session.transcript_path,
          source_variant: session.source_variant,
          pid: session.pid,
          state: session.lock.locked ? "running" : undefined,
          last_seen_at: session.last_activity_at,
        });
        snapshot = {
          id: fullThread.id,
          project_id: fullThread.project_id,
          name: fullThread.name,
          kind: fullThread.kind,
          runtime: fullThread.runtime,
          state: fullThread.state,
          host: fullThread.host,
          workdir: fullThread.workdir,
          external_session_id: fullThread.external_session_id ?? null,
          origin: fullThread.origin ?? "observed",
          // Passive upserts never touch the tombstone; carry it through from
          // the pre-scan row so an active dismissed session stays marked.
          dismissed_at: existing?.dismissed_at ?? null,
          imported_at: fullThread.imported_at ?? null,
          transcript_path: fullThread.transcript_path ?? null,
          source_variant: fullThread.source_variant ?? null,
          pid: fullThread.pid,
          mica_pane_id: fullThread.mica_pane_id ?? null,
          last_seen_at: fullThread.last_seen_at,
          heartbeat_at: fullThread.heartbeat_at ?? null,
        };
        byId.set(snapshot.id, snapshot);
        if (snapshot.external_session_id) {
          byRuntimeExt.set(sessionKey(snapshot.runtime, snapshot.external_session_id), snapshot);
        }
      } else {
        snapshot = existing;
      }

      // Scanner-verified process evidence vouches liveness: a locked session
      // implies a live owning PID, and a bare live PID keeps even long-idle
      // sessions online. Throttle steady-state refreshes within the heartbeat
      // TTL so SQLite does not take a write transaction every 3 seconds.
      if (session.lock.locked || ctx.pidVerifiedAlive) {
        const lastHbMs = snapshot.heartbeat_at ? Date.parse(snapshot.heartbeat_at) : NaN;
        if (!Number.isFinite(lastHbMs) || ctx.now - lastHbMs >= ctx.hbThrottle) {
          heartbeatThread(this.db, snapshot.id);
          snapshot.heartbeat_at = new Date(ctx.now).toISOString();
          if (fullThread) fullThread.heartbeat_at = snapshot.heartbeat_at;
        }
      }

      const prevThreadId = this.threadIdBySessionKey.get(key);
      this.threadIdBySessionKey.set(key, snapshot.id);
      if (prevThreadId !== snapshot.id) {
        const threadForEvent = fullThread ?? getThread(this.db, snapshot.id);
        if (threadForEvent) {
          const manager = this.resolveManager();
          ctx.pendingEvents.push({
            type: "thread.updated",
            project_id: threadForEvent.project_id,
            thread_id: threadForEvent.id,
            payload: {
              action: "discovered",
              thread: manager ? manager.decorateThread(threadForEvent) : threadForEvent,
            },
          });
        }
      }
      if (snapshot.mica_pane_id == null && this.paneMatcherDeps) {
        ctx.pendingPaneMatches.push({ threadId: snapshot.id, pid: session.pid, cwd: session.cwd });
      }
    } catch (err) {
      logger.warn({ err, session: session.external_session_id }, "promote discovered session failed");
    }
  }

  private schedulePaneMatch(threadId: string, pid: number | null | undefined, cwd: string | null | undefined): void {
    const deps = this.paneMatcherDeps;
    if (this.stopped || !this.db.open || !deps) return;
    if (this.paneMatchInFlight.has(threadId)) return;
    const normalizedPid = pid ?? null;
    const now = Date.now();
    const prev = this.paneMatchAttempted.get(threadId);
    if (prev && now - prev.at < PANE_MATCH_COOLDOWN_MS && prev.pid === normalizedPid) {
      return;
    }
    this.paneMatchAttempted.set(threadId, { at: now, pid: normalizedPid });
    this.paneMatchInFlight.add(threadId);
    const task = matchPaneForObservedThread(
      this.db,
      { threadId, pid: normalizedPid, cwd: cwd ?? null },
      deps,
    )
      .then(() => undefined)
      .catch((err) => {
        logger.debug({ err, threadId }, "mica auto-match for observed session failed");
      })
      .finally(() => {
        this.paneMatchInFlight.delete(threadId);
        this.paneMatchPromises.delete(task);
      });
    this.paneMatchPromises.add(task);
  }

  /** Wait for any in-flight Mica auto-match tasks (used by tests). */
  async flushPaneMatches(): Promise<void> {
    if (this.paneMatchPromises.size === 0) return;
    await Promise.allSettled([...this.paneMatchPromises]);
  }

  private resolveManager(): ThreadManager | null {
    return this.opts.threadManager ?? getThreadManager();
  }

  getSessionForThread(
    thread: Pick<AgentThread, "runtime" | "external_session_id">,
  ): DiscoveredSession | null {
    if (!thread.external_session_id) return null;
    return this.sessionsByKey.get(sessionKey(thread.runtime, thread.external_session_id)) ?? null;
  }

  /**
   * Priority: managed executor turn > local takeover in flight > live scanner
   * verdict. Pure function over current state — safe to call from decorate.
   */
  computeEffectiveLock(thread: LockThreadInput): SessionLockState {
    if (
      thread.kind === "managed" &&
      (thread.state === "running" || thread.state === "waiting_approval")
    ) {
      return {
        locked: true,
        reason: "managed_executing",
        source: "managed_executor",
        host: thread.host || HOST,
        updated_at: this.lockByThreadId.get(thread.id)?.updated_at ?? new Date().toISOString(),
      };
    }
    if (this.takeovers.has(thread.id)) {
      return {
        locked: true,
        reason: "running_turn",
        source: "local_scanner",
        host: thread.host || HOST,
        updated_at: this.takeovers.get(thread.id)!.startedAt,
      };
    }
    if (thread.kind === "external" || thread.origin === "observed" || thread.origin === "hook_mcp") {
      const session = this.getSessionForThread(thread);
      if (session) {
        return {
          ...session.lock,
          host: thread.host || HOST,
        };
      }
    }
    return {
      locked: false,
      reason: null,
      source: "local_scanner",
      host: thread.host || HOST,
      updated_at: this.lockByThreadId.get(thread.id)?.updated_at ?? new Date().toISOString(),
    };
  }

  /** Recompute locks for every known external-ish thread and publish changes. */
  private syncLockStates(
    preloaded?: Map<string, ExternalThreadSnapshot>,
    pendingEvents?: Array<Parameters<typeof publishLiveEvent>[0]>,
  ): void {
    if (!this.db.open) return;
    let threads: ExternalThreadSnapshot[];
    if (preloaded) {
      threads = [...preloaded.values()];
    } else {
      try {
        threads = listExternalThreadSnapshots(this.db);
      } catch {
        return;
      }
    }
    const emit = (ev: Parameters<typeof publishLiveEvent>[0]) => {
      if (pendingEvents) pendingEvents.push(ev);
      else publishLiveEvent(ev);
    };
    const presentIds = new Set<string>();
    const manager = this.resolveManager();
    for (const thread of threads) {
      presentIds.add(thread.id);
      const lock = this.computeEffectiveLock(thread);
      const prev = this.lockByThreadId.get(thread.id);
      this.lockByThreadId.set(thread.id, lock);
      // On first sighting of an already-unlocked, non-running historical thread,
      // seed the cache silently instead of firing a bogus `lock_released` storm
      // across hundreds of idle/stopped rows at startup.
      if (!prev && !lock.locked && thread.state !== "running") continue;
      const changed = !prev || prev.locked !== lock.locked || prev.reason !== lock.reason;
      if (!changed) continue;
      const nextState: ThreadState | undefined =
        lock.locked && thread.state !== "running" && thread.state !== "stopped"
          ? "running"
          : !lock.locked && thread.state === "running"
            ? "idle"
            : undefined;
      const updated = nextState
        ? updateThread(this.db, thread.id, { state: nextState })
        : getThread(this.db, thread.id);
      emit({
        type: "session.lock_changed",
        project_id: thread.project_id,
        thread_id: thread.id,
        payload: { lock },
      });
      if (updated) {
        emit({
          type: "thread.updated",
          project_id: updated.project_id,
          thread_id: updated.id,
          payload: {
            action: lock.locked ? "lock_engaged" : "lock_released",
            thread: manager ? manager.decorateThread(updated) : updated,
          },
        });
      }
    }
    for (const id of this.lockByThreadId.keys()) {
      if (!presentIds.has(id)) this.lockByThreadId.delete(id);
    }
  }

  /** Register interest in a thread's transcript tail (HTTP read or takeover). */
  markThreadActive(threadId: string, cursor?: number): void {
    this.activeThreadIds.set(threadId, Date.now());
    if (typeof cursor === "number" && Number.isFinite(cursor) && cursor >= 0) {
      const existing = this.transcriptCursors.get(threadId);
      if (existing === undefined || cursor > existing) {
        this.transcriptCursors.set(threadId, cursor);
      }
    }
  }

  isTranscriptAvailable(thread: AgentThread): boolean {
    const path = thread.transcript_path;
    if (!path) return false;
    // Live scanner already confirmed the transcript exists on disk.
    const session = this.getSessionForThread(thread);
    if (session?.transcript_path === path) return true;
    const now = Date.now();
    const cached = this.transcriptExistsCache.get(path);
    if (cached && now - cached.at < TRANSCRIPT_EXISTS_TTL_MS) {
      return cached.exists;
    }
    if (this.transcriptExistsCache.size >= TRANSCRIPT_EXISTS_MAX_ENTRIES) {
      this.transcriptExistsCache.clear();
    }
    const exists = existsSync(path);
    this.transcriptExistsCache.set(path, { exists, at: now });
    return exists;
  }

  getTranscriptPath(threadId: string): string | null {
    const thread = getThread(this.db, threadId);
    if (!thread?.transcript_path) return null;
    return existsSync(thread.transcript_path) ? thread.transcript_path : null;
  }

  private tailActiveTranscripts(): void {
    if (this.activeThreadIds.size === 0) return;
    const now = Date.now();
    for (const [threadId, lastActive] of [...this.activeThreadIds.entries()]) {
      if (now - lastActive > ACTIVE_THREAD_TTL_MS) {
        // Keep live external CLI sessions subscribed while their process is
        // still running so open tabs never silently freeze after 5 minutes.
        const thread = this.db.open ? getThread(this.db, threadId) : null;
        const stillLive = Boolean(thread && this.getSessionForThread(thread));
        if (stillLive) {
          this.activeThreadIds.set(threadId, now);
        } else {
          this.activeThreadIds.delete(threadId);
          this.transcriptCursors.delete(threadId);
          continue;
        }
      }
      this.tailThreadTranscript(threadId);
    }
  }

  private tailThreadTranscript(threadId: string): void {
    if (this.stopped || !this.db.open) return;
    const thread = getThread(this.db, threadId);
    if (!thread?.transcript_path || !existsSync(thread.transcript_path)) return;
    let size: number;
    try {
      size = statSync(thread.transcript_path).size;
    } catch {
      return;
    }
    const cursor = this.transcriptCursors.get(threadId);
    if (cursor === undefined || cursor > size) {
      // First observation (or rotated file): start from the current end so only
      // future growth streams; history was already served via HTTP.
      this.transcriptCursors.set(threadId, size);
      return;
    }
    if (size <= cursor) return;
    const res = readTranscript(
      {
        thread_id: threadId,
        runtime: thread.runtime,
        transcript_path: thread.transcript_path,
      },
      { cursor, limit: 200 },
    );
    this.transcriptCursors.set(threadId, res.next_cursor);
    if (res.items.length > 0) {
      this.activeThreadIds.set(threadId, Date.now());
      publishLiveEvent({
        type: "transcript.delta",
        project_id: thread.project_id,
        thread_id: threadId,
        payload: { items: res.items, next_cursor: res.next_cursor },
      });
    }
  }

  /**
   * Archive search returning the page plus an honest `has_more` flag for
   * truncated catalogs. Catalog and directory-scoped queries run a bounded
   * full-archive walk (probe/results caps), plain keyword searches only take
   * enough headroom to fill the page, and every scanner yields cooperatively
   * so HTTP/SSE handling never starves behind a huge archive.
   */
  async searchArchivedSessionsPage(
    q: string,
    runtime?: string,
    limit = 50,
    opts: {
      dir?: string;
      includeRecent?: boolean;
      days?: number;
      catalog?: boolean;
      /** Test seam: per-scanner transcript probe cap for this query. */
      probeCap?: number;
      /** Test seam: maximum sessions returned in catalog mode (≤ hard cap). */
      resultCap?: number;
    } = {},
  ): Promise<{ sessions: ArchivedSessionSummary[]; has_more: boolean }> {
    const capped = opts.catalog
      ? Math.min(sanitizeArchiveCap(opts.resultCap, MAX_CATALOG_RESULTS), MAX_CATALOG_RESULTS)
      : Math.min(sanitizeArchiveCap(limit, 200), 200);
    const needle = q.trim().toLowerCase();
    const dirFilter = opts.dir?.trim() ? normalizePathKey(resolve(opts.dir.trim())) : null;
    const includeRecent = Boolean(opts.includeRecent);
    const maxAgeMs =
      typeof opts.days === "number" && Number.isFinite(opts.days) && opts.days > 0
        ? opts.days * 24 * 3600 * 1000
        : null;
    const now = Date.now();
    const existingKeys = new Set<string>();
    for (const snap of listExternalThreadSnapshots(this.db)) {
      // Soft-dismissed sessions count as not-imported so the archive modal
      // offers them again — dismissal only hides, it never destroys.
      if (snap.dismissed_at || (snap.origin === "observed" && !snap.imported_at)) continue;
      if (snap.external_session_id) {
        existingKeys.add(sessionKey(snap.runtime, snap.external_session_id));
      }
    }
    const matchesDir = (cwd: string): boolean => {
      if (!dirFilter) return true;
      const normCwd = normalizePathKey(resolve(cwd));
      return (
        normCwd === dirFilter ||
        normCwd.startsWith(`${dirFilter}/`) ||
        normCwd.startsWith(`${dirFilter}\\`)
      );
    };
    const summarize = (s: DiscoveredSession): ArchivedSessionSummary => ({
      runtime: s.runtime,
      external_session_id: s.external_session_id,
      cwd: s.cwd,
      title: s.title ?? s.external_session_id,
      transcript_path: s.transcript_path,
      last_activity_at: s.last_activity_at,
      ...(s.source_variant ? { source_variant: s.source_variant } : {}),
      online: s.lock.locked || s.presence_live === true || isPidAlive(s.pid),
      already_imported: existingKeys.has(sessionKey(s.runtime, s.external_session_id)),
    });

    const out: ArchivedSessionSummary[] = [];
    const seen = new Set<string>();
    const consider = (session: DiscoveredSession): void => {
      // Encoded Claude project directory names are not usable working directories.
      if (opts.catalog && !isAbsolute(session.cwd)) return;
      if (runtime && session.runtime !== runtime) return;
      const ageMs = now - Date.parse(session.last_activity_at);
      if (!includeRecent && ageMs < this.opts.archiveWindowMs) return;
      if (maxAgeMs !== null && (!Number.isFinite(ageMs) || ageMs > maxAgeMs)) return;
      if (!matchesDir(session.cwd)) return;
      const key = sessionKey(session.runtime, session.external_session_id);
      if (seen.has(key)) return;
      const hay = `${session.title ?? ""} ${session.cwd} ${session.external_session_id}`.toLowerCase();
      if (needle && !hay.includes(needle)) return;
      seen.add(key);
      out.push(summarize(session));
    };

    const probeCap = sanitizeArchiveCap(opts.probeCap, MAX_CATALOG_SCAN_PER_SCANNER);
    // Headroom: collect max(page size, probe budget) matches per scanner, so
    // consider()'s scope/dedup filters can still fill the page (plain keyword
    // searches only need the classic 2x page headroom).
    const scanLimit = opts.catalog || dirFilter ? Math.max(capped, probeCap) : capped * 2;

    for (const session of this.sessionsByKey.values()) consider(session);
    let scanIncomplete = false;
    for (const scanner of this.scanners) {
      if (runtime && scanner.runtime !== runtime) continue;
      try {
        const res = await scanner.searchArchive(needle, scanLimit, { probeCap });
        if (res.has_more) scanIncomplete = true;
        for (const session of res.sessions) consider(session);
      } catch (err) {
        // A failed scanner walk must never let has_more claim the archive was
        // fully scanned — flag the page as incomplete alongside the warning.
        scanIncomplete = true;
        logger.warn({ err, runtime: scanner.runtime }, "archive search failed");
      }
      // Yield between runtimes so HTTP/SSE requests are never queued behind a
      // multi-scanner archive walk.
      await yieldEventLoop();
    }
    out.sort(
      (a, b) => (Date.parse(b.last_activity_at) || 0) - (Date.parse(a.last_activity_at) || 0),
    );
    const sessions = out.slice(0, capped);
    return { sessions, has_more: out.length > capped || scanIncomplete };
  }

  /**
   * Collect known local sessions across live memory and scanner archives so
   * project-directory discovery can surface real candidate repositories.
   * Async with cooperative yields — bounded archive walks per scanner.
   */
  async listKnownLocalSessions(limit = 300): Promise<DiscoveredSession[]> {
    const out: DiscoveredSession[] = [];
    const seen = new Set<string>();
    const push = (session: DiscoveredSession): void => {
      const key = sessionKey(session.runtime, session.external_session_id);
      if (seen.has(key)) return;
      seen.add(key);
      out.push(session);
    };
    for (const session of this.sessionsByKey.values()) push(session);
    for (const scanner of this.scanners) {
      try {
        // Candidate aggregation favors completeness over probe bounds: the
        // result limit stays tight while the walk may traverse the full
        // archive (cooperative yields keep the event loop responsive), so a
        // repository whose only sessions predate the newest files still
        // surfaces as a project candidate.
        const res = await scanner.searchArchive("", limit, {
          probeCap: Number.POSITIVE_INFINITY,
        });
        for (const session of res.sessions) push(session);
      } catch (err) {
        logger.warn({ err, runtime: scanner.runtime }, "candidate session archive scan failed");
      }
      await yieldEventLoop();
    }
    return out;
  }

  async importArchivedSession(input: {
    runtime: RuntimeId;
    external_session_id: string;
    ensure_project?: boolean;
  }): Promise<AgentThread | null> {
    const key = sessionKey(input.runtime, input.external_session_id);
    let session = this.sessionsByKey.get(key) ?? null;
    if (!session) {
      for (const scanner of this.scanners) {
        if (scanner.runtime !== input.runtime) continue;
        // By-ID import is a targeted single-session lookup, not a catalog
        // flood: probe the full archive (yields still protect the event loop)
        // so sessions older than the catalog's newest-file window stay
        // importable instead of 404ing.
        const res = await scanner.searchArchive(input.external_session_id, 5, {
          probeCap: Number.POSITIVE_INFINITY,
        });
        const found = res.sessions.find((s) => s.external_session_id === input.external_session_id);
        if (found) {
          session = found;
          break;
        }
      }
    }
    if (!session) return null;
    this.sessionsByKey.set(key, session);
    if (
      input.ensure_project &&
      !isNoiseProjectDir(session.cwd, (await inspectGitRepoFast(session.cwd)).isGit)
    ) {
      // Internal/noise directories (CLI tool roots, home, temp, app dirs) must
      // never be minted as project rows by an archive import.
      await ensureProjectForDir(this.db, session.cwd);
    }
    const imported = upsertObservedThread(this.db, {
      runtime: session.runtime,
      external_session_id: session.external_session_id,
      workdir: session.cwd,
      title: session.title,
      transcript_path: session.transcript_path,
      source_variant: session.source_variant,
      pid: session.pid,
      last_seen_at: session.last_activity_at,
      // Explicit user import: clears any dismiss tombstone and stamps
      // imported_at so the curated sidebar keeps showing this session.
      explicitImport: true,
    });
    // Sidebar refresh signal: the curated tree only lists imported sessions,
    // so the import must echo back to every open console immediately.
    const manager = this.resolveManager();
    publishLiveEvent({
      type: "thread.updated",
      project_id: imported.project_id,
      thread_id: imported.id,
      payload: { action: "imported", thread: manager ? manager.decorateThread(imported) : imported },
    });
    return imported;
  }

  getTakeoverMode(): "resume_wait" | "worktree_fork" {
    const raw = getSetting(this.db, TAKEOVER_SETTING_KEY);
    return raw === "worktree_fork" ? "worktree_fork" : "resume_wait";
  }

  setTakeoverMode(mode: "resume_wait" | "worktree_fork"): void {
    setSetting(this.db, TAKEOVER_SETTING_KEY, mode);
  }

  resolveExecutable(runtime: RuntimeId): string {
    return this.opts.execOverrides?.[runtime] ?? resolveRuntimeExecutable(this.db, runtime);
  }

  private readTakeoverContextSummary(thread: AgentThread): string {
    if (!thread.transcript_path || !existsSync(thread.transcript_path)) return "";
    const res = readTranscript(
      { thread_id: thread.id, runtime: thread.runtime, transcript_path: thread.transcript_path },
      { limit: 200 },
    );
    const tail = res.items
      .filter((it) => it.kind === "text" || it.kind === "summary")
      .slice(-6)
      .map((it) => `[${it.role}] ${it.text.slice(0, 500)}`)
      .join("\n");
    return tail ? `\n--- 原会话最近上下文 ---\n${tail}` : "";
  }

  /**
   * Take over an external session: `worktree_fork` always succeeds (isolated
   * branch); `resume_wait` refuses with 409 while the unified lock is held and
   * otherwise resumes the exact original session in its original cwd (or falls
   * back to an in-directory managed handoff when the variant cannot be resumed
   * by the CLI, such as `antigravity-ide`).
   */
  async takeover(
    threadId: string,
    input: { prompt: string; mode?: "resume_wait" | "worktree_fork" },
  ): Promise<
    | {
        ok: true;
        mode: "resume_wait" | "worktree_fork";
        thread: AgentThread;
        pid?: number | null;
        fallback?: TakeoverFallbackKind;
        fallback_reason?: string;
      }
    | { ok: false; status: number; reason: string; lock?: SessionLockState }
  > {
    const thread = getThread(this.db, threadId);
    if (!thread) return { ok: false, status: 404, reason: "thread not found" };
    const mode = input.mode ?? this.getTakeoverMode();
    const prompt = input.prompt.trim();

    if (mode === "worktree_fork") {
      if (!(await isGitRepo(thread.workdir))) {
        return {
          ok: false,
          status: 400,
          reason: `目录 ${thread.workdir} 不是 Git 仓库，无法创建 Worktree 分叉会话；可改用 Resume 模式。`,
        };
      }
      const manager = this.resolveManager();
      if (!manager) return { ok: false, status: 503, reason: "thread executor unavailable" };
      const contextSummary = this.readTakeoverContextSummary(thread);
      const forkPrompt = prompt
        ? prompt
        : contextSummary
          ? `你在一个独立 Worktree 中接手外部会话「${thread.name}」的未竟工作。${contextSummary}`
          : undefined;
      try {
        const newThread = await manager.createAndStartThread({
          workdir: thread.workdir,
          name: `${thread.name} · worktree`,
          runtime: thread.runtime,
          model: thread.model ?? undefined,
          approval_mode: thread.approval_mode,
          use_worktree: true,
          ...(forkPrompt ? { initial_prompt: forkPrompt } : {}),
        });
        return { ok: true, mode, thread: newThread };
      } catch (err) {
        const e = err as { statusCode?: number; message?: string };
        return {
          ok: false,
          status: typeof e.statusCode === "number" ? e.statusCode : 500,
          reason: e.message ?? "worktree fork failed",
        };
      }
    }

    // resume_wait: never preempt a running turn.
    if (!prompt) {
      return { ok: false, status: 400, reason: "prompt is required for resume_wait takeover" };
    }
    const lock = this.computeEffectiveLock(thread);
    if (lock.locked) {
      return { ok: false, status: 409, reason: "会话正在运行中，已上锁保护；待本轮结束后重试。", lock };
    }
    if (isAntigravityIdeSession(thread)) {
      const manager = this.resolveManager();
      if (!manager) {
        return {
          ok: false,
          status: 503,
          reason: "Antigravity IDE 会话不支持 agy CLI 原地恢复，且托管执行器暂不可用",
        };
      }
      const contextSummary = this.readTakeoverContextSummary(thread);
      const handoffPrompt = contextSummary
        ? `你正在原目录接手 Antigravity IDE 会话「${thread.name}」的后续任务。${contextSummary}\n\n--- 用户新指令 ---\n${prompt}`
        : prompt;
      try {
        const newThread = await manager.createAndStartThread({
          workdir: thread.workdir,
          name: `${thread.name} · 接管`,
          runtime: thread.runtime,
          model: thread.model ?? undefined,
          approval_mode: thread.approval_mode,
          use_worktree: false,
          initial_prompt: handoffPrompt,
        });
        return {
          ok: true,
          mode,
          fallback: "managed_handoff",
          fallback_reason: `Antigravity IDE 会话不支持 CLI 原地恢复，已携上下文切换为托管会话「${newThread.name}」继续执行`,
          thread: newThread,
        };
      } catch (err) {
        const e = err as { statusCode?: number; message?: string };
        return {
          ok: false,
          status: typeof e.statusCode === "number" ? e.statusCode : 500,
          reason: e.message ?? "Antigravity IDE 托管接管失败",
        };
      }
    }
    const sessionId = thread.external_session_id?.trim() || thread.id;
    const { model: baseModel, effort } = splitModelEffort(thread.model);
    let plan;
    try {
      plan = buildOriginalDirectoryWakePlan({
        runtime: thread.runtime,
        sessionId,
        cwd: thread.workdir,
        prompt,
        executableOverride: this.resolveExecutable(thread.runtime),
        model: baseModel || null,
        effort: effort || null,
        approvalMode: thread.approval_mode,
      });
    } catch (err) {
      const e = err as { statusCode?: number; message?: string };
      return {
        ok: false,
        status: typeof e.statusCode === "number" ? e.statusCode : 500,
        reason: e.message ?? "resume plan rejected",
      };
    }
    this.markThreadActive(threadId);
    this.takeovers.set(threadId, { pid: null, startedAt: new Date().toISOString() });
    this.syncLockStates();
    const child = spawn(plan.executable, plan.args, {
      cwd: plan.cwd,
      shell: false,
      windowsHide: true,
      stdio: "ignore",
    });
    const entry = this.takeovers.get(threadId);
    if (entry) entry.pid = child.pid ?? null;
    const finish = () => {
      this.takeovers.delete(threadId);
      if (this.stopped || !this.db.open) return;
      this.markThreadActive(threadId);
      this.syncLockStates();
      // Give the CLI a moment to flush its final transcript records, then push.
      const timer = setTimeout(() => {
        this.pendingTimers.delete(timer);
        this.tailThreadTranscript(threadId);
      }, 400);
      timer.unref?.();
      this.pendingTimers.add(timer);
    };
    child.once("exit", finish);
    child.once("error", (err) => {
      logger.warn({ err, threadId }, "resume takeover process failed");
      finish();
    });
    return { ok: true, mode, thread: getThread(this.db, threadId) ?? thread, pid: child.pid ?? null };
  }
}
