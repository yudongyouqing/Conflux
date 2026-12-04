import { spawn } from "node:child_process";
import { existsSync, statSync, watch, type FSWatcher } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import type {
  AgentThread,
  ArchivedSessionSummary,
  RuntimeId,
  SessionLockState,
  ThreadState,
} from "@conflux/shared";
import type { DB } from "../db.js";
import { logger } from "../../log.js";
import { getSetting, resolveRuntimeExecutable, setSetting } from "../runtime-env.js";
import { buildOriginalDirectoryWakePlan } from "../hooks.js";
import { isGitRepo } from "../git-worktree.js";
import { publishLiveEvent } from "../event-bus.js";
import { getThreadManager, type ThreadManager } from "../threads/executor.js";
import {
  getThread,
  heartbeatThread,
  listThreads,
  upsertObservedThread,
  updateThread,
} from "../threads/store.js";
import {
  createDefaultPaneMatcherDeps,
  matchPaneForObservedThread,
  type PaneMatcherDeps,
} from "../mica/pane-matcher.js";
import { createClaudeScanner } from "./claude-scanner.js";
import { createCodexScanner } from "./codex-scanner.js";
import { createAgyScanner } from "./agy-scanner.js";
import { readTranscript } from "./transcript-reader.js";
import { isPidAlive, type DiscoveredSession, type RuntimeSessionScanner } from "./types.js";

const HOST = hostname() || "localhost";
const DEFAULT_POLL_INTERVAL_MS = 3000;
const WATCH_DEBOUNCE_MS = 400;
const ARCHIVE_WINDOW_MS = 24 * 3600 * 1000;
/** How long a thread stays "subscribed" for transcript tailing after last access. */
const ACTIVE_THREAD_TTL_MS = 5 * 60 * 1000;
/** Per-thread cooldown so unbound sessions running outside Mica do not spin OS queries. */
const PANE_MATCH_COOLDOWN_MS = 60_000;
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
    ...patch,
  };
}

function sessionKey(runtime: string, externalId: string): string {
  return `${runtime}::${externalId}`;
}

export class DiscoveryCoordinator {
  readonly db: DB;
  readonly opts: DiscoveryOptions;
  private readonly scanners: RuntimeSessionScanner[];
  private readonly paneMatcherDeps: PaneMatcherDeps | null;
  private watchers: FSWatcher[] = [];
  private pollTimer: NodeJS.Timeout | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;
  private started = false;
  private stopped = false;
  private scanning = false;

  private readonly sessionsByKey = new Map<string, DiscoveredSession>();
  private readonly threadIdBySessionKey = new Map<string, string>();
  private readonly lockByThreadId = new Map<string, SessionLockState>();
  private readonly transcriptCursors = new Map<string, number>();
  private readonly activeThreadIds = new Map<string, number>();
  private readonly takeovers = new Map<string, { pid: number | null; startedAt: string }>();
  private readonly paneMatchInFlight = new Set<string>();
  private readonly paneMatchAttempted = new Map<string, { at: number; pid: number | null }>();
  private readonly paneMatchPromises = new Set<Promise<void>>();

  constructor(db: DB, opts: Partial<DiscoveryOptions> = {}) {
    this.db = db;
    this.opts = defaultDiscoveryOptions(opts);
    this.paneMatcherDeps =
      this.opts.paneMatcherDeps ??
      (this.opts.enableMicaAutoMatch ? createDefaultPaneMatcherDeps(this.db) : null);
    this.scanners = [
      createClaudeScanner({ claudeHome: this.opts.claudeHome }),
      createCodexScanner({ codexHome: this.opts.codexHome }),
      createAgyScanner({ agyHomes: this.opts.agyHomes }),
    ];
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    void this.scanOnce();
    for (const root of new Set(this.scanners.flatMap((s) => s.watchRoots))) {
      if (!existsSync(root)) continue;
      try {
        // Recursive watching covers nested project/date trees on Windows and
        // macOS; on platforms without it the periodic poll is the fallback.
        this.watchers.push(watch(root, { recursive: true }, () => this.scheduleScan()));
      } catch {
        try {
          this.watchers.push(watch(root, () => this.scheduleScan()));
        } catch {
          // Directory disappeared or watcher unsupported: poll still covers it.
        }
      }
    }
    this.pollTimer = setInterval(() => {
      void this.scanOnce();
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
    this.paneMatchInFlight.clear();
    this.paneMatchAttempted.clear();
    this.paneMatchPromises.clear();
  }

  private scheduleScan(): void {
    if (this.debounceTimer) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.scanOnce();
    }, WATCH_DEBOUNCE_MS);
    this.debounceTimer.unref?.();
  }

  async scanOnce(): Promise<void> {
    if (this.scanning || this.stopped || !this.db.open) return;
    this.scanning = true;
    try {
      const sessions: DiscoveredSession[] = [];
      for (const scanner of this.scanners) {
        try {
          sessions.push(...scanner.scan());
        } catch (err) {
          logger.warn({ err, runtime: scanner.runtime }, "discovery scan failed");
        }
      }
      const now = Date.now();
      const seenKeys = new Set<string>();
      for (const session of sessions) {
        const key = sessionKey(session.runtime, session.external_session_id);
        seenKeys.add(key);
        this.sessionsByKey.set(key, session);
        // A verified-alive owning PID is checked BEFORE the archive window:
        // an idle-but-running session must keep heartbeating (and stay
        // reachable) even when its transcript is older than the window.
        const pidVerifiedAlive = isPidAlive(session.pid);
        const recent = now - Date.parse(session.last_activity_at) < this.opts.archiveWindowMs;
        if (!session.lock.locked && !pidVerifiedAlive && !recent) continue;
        this.promoteSession(session, { pidVerifiedAlive });
      }
      // Drop records the scan no longer reports — including locked ones: a
      // vanished transcript must never hold a stale lock forever.
      for (const key of [...this.sessionsByKey.keys()]) {
        if (!seenKeys.has(key)) this.sessionsByKey.delete(key);
      }
      this.syncLockStates();
      this.tailActiveTranscripts();
    } finally {
      this.scanning = false;
    }
  }

  private promoteSession(session: DiscoveredSession, evidence?: { pidVerifiedAlive: boolean }): void {
    try {
      const thread = upsertObservedThread(this.db, {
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
      // Scanner-verified process evidence vouches liveness: a locked session
      // implies a live owning PID, and a bare live PID keeps even long-idle
      // sessions online. The PID is read from the session's own file in THIS
      // scan cycle — a value persisted in an earlier cycle is never trusted.
      if (session.lock.locked || evidence?.pidVerifiedAlive || isPidAlive(session.pid)) {
        heartbeatThread(this.db, thread.id);
      }
      const key = sessionKey(session.runtime, session.external_session_id);
      const prevThreadId = this.threadIdBySessionKey.get(key);
      this.threadIdBySessionKey.set(key, thread.id);
      if (prevThreadId !== thread.id) {
        const manager = this.resolveManager();
        publishLiveEvent({
          type: "thread.updated",
          project_id: thread.project_id,
          thread_id: thread.id,
          payload: {
            action: "discovered",
            thread: manager ? manager.decorateThread(thread) : thread,
          },
        });
      }
      if (thread.mica_pane_id == null && this.paneMatcherDeps) {
        this.schedulePaneMatch(thread.id, session.pid, session.cwd);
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

  getSessionForThread(thread: AgentThread): DiscoveredSession | null {
    if (!thread.external_session_id) return null;
    return this.sessionsByKey.get(sessionKey(thread.runtime, thread.external_session_id)) ?? null;
  }

  /**
   * Priority: managed executor turn > local takeover in flight > live scanner
   * verdict. Pure function over current state — safe to call from decorate.
   */
  computeEffectiveLock(thread: AgentThread): SessionLockState {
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
  private syncLockStates(): void {
    if (!this.db.open) return;
    let threads: AgentThread[];
    try {
      threads = listThreads(this.db).filter(
        (t) =>
          t.kind === "external" ||
          t.origin === "observed" ||
          t.origin === "hook_mcp",
      );
    } catch {
      return;
    }
    const manager = this.resolveManager();
    for (const thread of threads) {
      const lock = this.computeEffectiveLock(thread);
      const prev = this.lockByThreadId.get(thread.id);
      const changed = !prev || prev.locked !== lock.locked || prev.reason !== lock.reason;
      this.lockByThreadId.set(thread.id, lock);
      if (!changed) continue;
      const nextState: ThreadState | undefined =
        lock.locked && thread.state !== "running" && thread.state !== "stopped"
          ? "running"
          : !lock.locked && thread.state === "running"
            ? "idle"
            : undefined;
      const updated = nextState ? updateThread(this.db, thread.id, { state: nextState }) : thread;
      publishLiveEvent({
        type: "session.lock_changed",
        project_id: thread.project_id,
        thread_id: thread.id,
        payload: { lock },
      });
      if (updated) {
        publishLiveEvent({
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
  }

  /** Register interest in a thread's transcript tail (HTTP read or takeover). */
  markThreadActive(threadId: string): void {
    this.activeThreadIds.set(threadId, Date.now());
  }

  isTranscriptAvailable(thread: AgentThread): boolean {
    return Boolean(thread.transcript_path && existsSync(thread.transcript_path));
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
        this.activeThreadIds.delete(threadId);
        this.transcriptCursors.delete(threadId);
        continue;
      }
      this.tailThreadTranscript(threadId);
    }
  }

  private tailThreadTranscript(threadId: string): void {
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
      publishLiveEvent({
        type: "transcript.delta",
        project_id: thread.project_id,
        thread_id: threadId,
        payload: { items: res.items, next_cursor: res.next_cursor },
      });
    }
  }

  searchArchivedSessions(q: string, runtime?: string, limit = 50): ArchivedSessionSummary[] {
    const capped = Math.max(1, Math.min(limit, 200));
    const needle = q.trim().toLowerCase();
    const now = Date.now();
    const summarize = (s: DiscoveredSession): ArchivedSessionSummary => ({
      runtime: s.runtime,
      external_session_id: s.external_session_id,
      cwd: s.cwd,
      title: s.title ?? s.external_session_id,
      transcript_path: s.transcript_path,
      last_activity_at: s.last_activity_at,
      ...(s.source_variant ? { source_variant: s.source_variant } : {}),
    });

    const out: ArchivedSessionSummary[] = [];
    const seen = new Set<string>();
    const consider = (session: DiscoveredSession): void => {
      if (out.length >= capped) return;
      if (runtime && session.runtime !== runtime) return;
      if (now - Date.parse(session.last_activity_at) < this.opts.archiveWindowMs) return;
      const key = sessionKey(session.runtime, session.external_session_id);
      if (seen.has(key)) return;
      const hay = `${session.title ?? ""} ${session.cwd} ${session.external_session_id}`.toLowerCase();
      if (needle && !hay.includes(needle)) return;
      seen.add(key);
      out.push(summarize(session));
    };

    for (const session of this.sessionsByKey.values()) consider(session);
    if (out.length < capped) {
      for (const scanner of this.scanners) {
        if (runtime && scanner.runtime !== runtime) continue;
        try {
          for (const session of scanner.searchArchive(needle, capped * 2)) consider(session);
        } catch (err) {
          logger.warn({ err, runtime: scanner.runtime }, "archive search failed");
        }
      }
    }
    return out.slice(0, capped);
  }

  importArchivedSession(input: {
    runtime: RuntimeId;
    external_session_id: string;
  }): AgentThread | null {
    const key = sessionKey(input.runtime, input.external_session_id);
    let session = this.sessionsByKey.get(key) ?? null;
    if (!session) {
      for (const scanner of this.scanners) {
        if (scanner.runtime !== input.runtime) continue;
        const found = scanner
          .searchArchive(input.external_session_id, 5)
          .find((s) => s.external_session_id === input.external_session_id);
        if (found) {
          session = found;
          break;
        }
      }
    }
    if (!session) return null;
    this.sessionsByKey.set(key, session);
    return upsertObservedThread(this.db, {
      runtime: session.runtime,
      external_session_id: session.external_session_id,
      workdir: session.cwd,
      title: session.title,
      transcript_path: session.transcript_path,
      source_variant: session.source_variant,
      pid: session.pid,
      last_seen_at: session.last_activity_at,
    });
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

  /**
   * Take over an external session: `worktree_fork` always succeeds (isolated
   * branch); `resume_wait` refuses with 409 while the unified lock is held and
   * otherwise resumes the exact original session in its original cwd.
   */
  async takeover(
    threadId: string,
    input: { prompt: string; mode?: "resume_wait" | "worktree_fork" },
  ): Promise<
    | { ok: true; mode: "resume_wait" | "worktree_fork"; thread: AgentThread; pid?: number | null }
    | { ok: false; status: number; reason: string; lock?: SessionLockState }
  > {
    const thread = getThread(this.db, threadId);
    if (!thread) return { ok: false, status: 404, reason: "thread not found" };
    const mode = input.mode ?? this.getTakeoverMode();
    const prompt = input.prompt.trim();

    if (mode === "worktree_fork") {
      if (!isGitRepo(thread.workdir)) {
        return {
          ok: false,
          status: 400,
          reason: `目录 ${thread.workdir} 不是 Git 仓库，无法创建 Worktree 分叉会话；可改用 Resume 模式。`,
        };
      }
      const manager = this.resolveManager();
      if (!manager) return { ok: false, status: 503, reason: "thread executor unavailable" };
      let contextSummary = "";
      if (thread.transcript_path && existsSync(thread.transcript_path)) {
        const res = readTranscript(
          { thread_id: thread.id, runtime: thread.runtime, transcript_path: thread.transcript_path },
          { limit: 200 },
        );
        const tail = res.items
          .filter((it) => it.kind === "text" || it.kind === "summary")
          .slice(-6)
          .map((it) => `[${it.role}] ${it.text.slice(0, 500)}`)
          .join("\n");
        if (tail) contextSummary = `\n--- 原会话最近上下文 ---\n${tail}`;
      }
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
    const sessionId = thread.external_session_id?.trim() || thread.id;
    let plan;
    try {
      plan = buildOriginalDirectoryWakePlan({
        runtime: thread.runtime,
        sessionId,
        cwd: thread.workdir,
        prompt,
        executableOverride: this.resolveExecutable(thread.runtime),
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
      this.markThreadActive(threadId);
      this.syncLockStates();
      // Give the CLI a moment to flush its final transcript records, then push.
      setTimeout(() => this.tailThreadTranscript(threadId), 400).unref?.();
    };
    child.once("exit", finish);
    child.once("error", (err) => {
      logger.warn({ err, threadId }, "resume takeover process failed");
      finish();
    });
    return { ok: true, mode, thread: getThread(this.db, threadId) ?? thread, pid: child.pid ?? null };
  }
}
