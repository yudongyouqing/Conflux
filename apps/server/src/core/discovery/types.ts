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

export interface RuntimeSessionScanner {
  readonly runtime: DiscoveredRuntime;
  /** Directories or files whose changes invalidate this scanner's cached view. */
  readonly watchRoots: string[];
  /** Fast periodic scan: recent/live sessions (lock state fully evaluated). */
  scan(opts?: ScanOptions): DiscoveredSession[];
  /** Mark cached directory indexes dirty (e.g. after an fs.watch event). */
  invalidate?(): void;
  /** On-demand full-history search for sessions older than the live window. */
  searchArchive(q: string, limit: number): DiscoveredSession[];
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
  // user thinks — never expire that lock on file-inactivity timeouts.
  if (input.waitingUserInput && input.pidAlive) {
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
