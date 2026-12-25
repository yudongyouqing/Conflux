import { existsSync, statSync } from "node:fs";
import type { SessionLockState } from "@conflux/shared";

/** A session is considered actively writing when its transcript changed within this window. */
export const ACTIVE_WRITE_WINDOW_MS = 15_000;

/**
 * Hard deadlock guard: a transcript that has not changed for this long AND has
 * no live owning PID can never keep the execution lock, even if its last record
 * looks like an unfinished turn (crashed writer).
 */
export const STALE_LOCK_TIMEOUT_MS = 5 * 60_000;

/** Codex rollouts only count as running while they were touched within this window. */
export const CODEX_RECENT_ACTIVITY_MS = 2 * 60_000;

/**
 * Grace window for sessions blocked on an interactive user-choice tool when
 * no owning OS PID could be matched (e.g. Codex Desktop App / IDE host).
 * Keeps the lock active while the user reads options instead of expiring
 * after 2 minutes, while still avoiding permanent deadlocks on abandoned files.
 */
export const WAITING_INPUT_NO_PID_TIMEOUT_MS = 60 * 60_000;

/**
 * Absolute age cap for waiting_user_input locks even while the owning PID is
 * alive: after a CLI crash the OS may reuse that PID for an unrelated
 * long-lived process, which would otherwise keep the lock forever. Legitimate
 * multi-hour human pauses stay well inside the 12-hour window.
 */
export const WAITING_INPUT_PID_TIMEOUT_MS = 12 * 60 * 60_000;

/**
 * Hard bounds for archive catalog scans: `searchArchive` probes at most
 * MAX_CATALOG_SCAN_PER_SCANNER transcript files per runtime per call, and a
 * catalog query returns at most MAX_CATALOG_RESULTS sessions, so a huge
 * on-disk archive can never stall the event loop or flood the archive modal.
 * Both are injectable per call so tests can verify capping without creating
 * hundreds of real files.
 */
export const MAX_CATALOG_SCAN_PER_SCANNER = 500;
export const MAX_CATALOG_RESULTS = 500;

/** Async archive scans yield to the event loop every N probed files. */
export const ARCHIVE_SCAN_YIELD_EVERY = 25;

/**
 * Clamp an injectable archive cap to a safe positive integer. `NaN` and
 * non-number values fall back to `fallback` so a bad computed value can never
 * silently un-bound a scan's probes or blank a result page;
 * `Number.POSITIVE_INFINITY` passes through deliberately for targeted
 * single-session lookups that must walk the full archive.
 */
export function sanitizeArchiveCap(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || Number.isNaN(value)) return fallback;
  return Math.max(1, Math.floor(value));
}

export const TAIL_READ_BYTES = 16 * 1024;

const USER_INPUT_TOOL_SET = new Set([
  "askuserquestion",
  "ask_user_question",
  "ask_user",
  "ask_question",
  "request_user_input",
  "requestuserinput",
]);

/** Match interactive choice/question tools across Claude, Codex, and Antigravity. */
export function isUserInputToolName(name: unknown): boolean {
  if (typeof name !== "string") return false;
  const trimmed = name.trim();
  if (!trimmed) return false;
  // Strip optional namespace prefixes like `default_api:ask_question` or `mcp__foo__ask_question`.
  const base = trimmed.includes(":") ? trimmed.slice(trimmed.lastIndexOf(":") + 1) : trimmed;
  return USER_INPUT_TOOL_SET.has(base.toLowerCase());
}

export type DiscoveredRuntime = "claude" | "codex" | "antigravity";

export interface DiscoveredSession {
  runtime: DiscoveredRuntime;
  external_session_id: string;
  cwd: string;
  title: string | null;
  transcript_path: string | null;
  source_variant: string | null;
  pid: number | null;
  /**
   * True when the scanner verified a live owning process or OS-held presence
   * lock even while the session is idle (unlocked). Keeps background CLI/IDE
   * sessions online without falsely engaging the execution lock.
   */
  presence_live?: boolean;
  lock: SessionLockState;
  last_activity_at: string;
}

export interface ScanOptions {
  /**
   * Optional recency window (ms) supplied by the coordinator. When set,
   * scanners may skip reading/probing cold files older than this window unless
   * they carry live process/presence evidence (archived files remain available
   * via `searchArchive`).
   */
  windowMs?: number;
  /**
   * Hint that this scan is a periodic tick rather than a cold startup or
   * watcher-invalidated refresh; scanners may reuse cached directory indexes
   * for cold buckets and refresh them periodically.
   */
  incremental?: boolean;
}

/** Result of an on-demand archive search: matches plus a truncation flag. */
export interface ArchiveSearchResult {
  sessions: DiscoveredSession[];
  /** True when the scanner stopped before exhausting the on-disk archive. */
  has_more: boolean;
}

export interface ArchiveSearchOptions {
  /**
   * Upper bound on transcript files probed per call (defaults to
   * MAX_CATALOG_SCAN_PER_SCANNER). Injectable so tests can verify capping
   * without creating hundreds of real files on disk.
   */
  probeCap?: number;
}

export interface RuntimeSessionScanner {
  readonly runtime: DiscoveredRuntime;
  /** Directories or files whose changes invalidate this scanner's cached view. */
  readonly watchRoots: string[];
  /** Fast periodic scan: recent/live sessions (lock state fully evaluated). */
  scan(opts?: ScanOptions): DiscoveredSession[];
  /** Mark cached directory indexes dirty (e.g. after an fs.watch event). */
  invalidate?(): void;
  /**
   * On-demand full-history search for sessions older than the live window.
   * Async with cooperative yields so huge archives never block HTTP/SSE.
   */
  searchArchive(q: string, limit: number, opts?: ArchiveSearchOptions): Promise<ArchiveSearchResult>;
}

/** Cooperative yield so long archive scans never starve HTTP/SSE handling. */
export function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export function isPidAlive(pid: number | null | undefined): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as { code?: string }).code;
    // EPERM means the process exists but is owned by another user.
    return code === "EPERM";
  }
}

export function fileMtimeMs(path: string): number | null {
  try {
    if (!existsSync(path)) return null;
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

export function makeLock(input: {
  locked: boolean;
  reason: SessionLockState["reason"];
  host: string;
}): SessionLockState {
  return {
    locked: input.locked,
    reason: input.locked ? input.reason : null,
    source: "local_scanner",
    host: input.host,
    updated_at: new Date().toISOString(),
  };
}

/**
 * Merge scanner-level heuristics into a single stale-safe lock decision.
 * `requireUnclosed` (Claude) makes a closed final reply unlock immediately even
 * while the file is still within the active-write window; runtimes without an
 * explicit turn-closure marker keep the OR semantics.
 */
export function resolveScanLock(input: {
  pidAlive: boolean;
  unclosedTurn: boolean;
  waitingUserInput?: boolean;
  mtimeMs: number | null;
  host: string;
  reason?: SessionLockState["reason"];
  /** Runtimes with their own freshness rule (e.g. Codex 2-minute window). */
  freshnessMs?: number;
  requireUnclosed?: boolean;
}): SessionLockState {
  const now = Date.now();
  // An alive process blocked on an interactive choice tool (AskUserQuestion /
  // request_user_input / ask_question) produces zero JSONL writes while the
  // user thinks — never expire that lock on file-inactivity timeouts. PID
  // liveness alone is not identity, though: after a crash the OS can reuse the
  // PID for an unrelated long-lived process, so the lock still expires once
  // the transcript is older than WAITING_INPUT_PID_TIMEOUT_MS, and a missing
  // mtime never locks permanently.
  if (
    input.waitingUserInput &&
    input.pidAlive &&
    input.mtimeMs !== null &&
    now - input.mtimeMs <= WAITING_INPUT_PID_TIMEOUT_MS
  ) {
    return makeLock({ locked: true, reason: "waiting_user_input", host: input.host });
  }
  const freshnessMs = input.freshnessMs ?? ACTIVE_WRITE_WINDOW_MS;
  const activeWrite = input.mtimeMs !== null && now - input.mtimeMs < freshnessMs;
  // Even with a live background CLI/IDE process, a transcript silent beyond
  // STALE_LOCK_TIMEOUT_MS is idle/aborted rather than actively replying.
  const stale = input.mtimeMs === null || now - input.mtimeMs > STALE_LOCK_TIMEOUT_MS;
  // A dead PID means nobody is driving the session: unlock immediately.
  const busy = input.requireUnclosed ? input.unclosedTurn : input.unclosedTurn || activeWrite;
  const locked = input.pidAlive && !stale && busy;
  return makeLock({ locked, reason: input.reason ?? "external_busy", host: input.host });
}
