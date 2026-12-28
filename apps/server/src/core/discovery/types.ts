import { existsSync, statSync } from "node:fs";
import type { SessionLockState } from "@conflux/shared";

export const ACTIVE_WRITE_WINDOW_MS = 15_000;

export const STALE_LOCK_TIMEOUT_MS = 5 * 60_000;

export const CODEX_RECENT_ACTIVITY_MS = 2 * 60_000;

export const WAITING_INPUT_NO_PID_TIMEOUT_MS = 60 * 60_000;

export const WAITING_INPUT_PID_TIMEOUT_MS = 12 * 60 * 60_000;

export const MAX_CATALOG_SCAN_PER_SCANNER = 500;
export const MAX_CATALOG_RESULTS = 500;

export const ARCHIVE_SCAN_YIELD_EVERY = 25;

// Clamp an injectable archive cap to a safe positive integer. `NaN` and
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

// Match interactive choice/question tools across Claude, Codex, and Antigravity.
export function isUserInputToolName(name: unknown): boolean {
  if (typeof name !== "string") return false;
  const trimmed = name.trim();
  if (!trimmed) return false;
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
  presence_live?: boolean;
  lock: SessionLockState;
  last_activity_at: string;
}

export interface ScanOptions {
  windowMs?: number;
  incremental?: boolean;
}

export interface ArchiveSearchResult {
  sessions: DiscoveredSession[];
  has_more: boolean;
}

export interface ArchiveSearchOptions {
  probeCap?: number;
}

export interface RuntimeSessionScanner {
  readonly runtime: DiscoveredRuntime;
  readonly watchRoots: string[];
  scan(opts?: ScanOptions): DiscoveredSession[];
  invalidate?(): void;
  // True when a watch event's filename refers to a transcript the scanner is
  // already tracking — lets the coordinator skip invalidation for steady
  // state appends and keep scans on the hot-only path.
  isHotWatchFilename?(filename: string): boolean;
  searchArchive(q: string, limit: number, opts?: ArchiveSearchOptions): Promise<ArchiveSearchResult>;
}

// Watch filenames arrive as absolute paths or as paths relative to the
// watched root, with either separator; compare on a normalized tail match.
export function matchesWatchFilename(hotPath: string, filename: string): boolean {
  const normHot = hotPath.replace(/\\/g, "/").toLowerCase();
  const normName = filename.replace(/\\/g, "/").toLowerCase();
  if (!normName) return false;
  return normHot === normName || normHot.endsWith(`/${normName}`);
}

// Cooperative yield so long archive scans never starve HTTP/SSE handling.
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

// Merge scanner-level heuristics into a single stale-safe lock decision.
export function resolveScanLock(input: {
  pidAlive: boolean;
  unclosedTurn: boolean;
  waitingUserInput?: boolean;
  mtimeMs: number | null;
  host: string;
  reason?: SessionLockState["reason"];
  freshnessMs?: number;
  requireUnclosed?: boolean;
}): SessionLockState {
  const now = Date.now();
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
  const stale = input.mtimeMs === null || now - input.mtimeMs > STALE_LOCK_TIMEOUT_MS;
  const busy = input.requireUnclosed ? input.unclosedTurn : input.unclosedTurn || activeWrite;
  const locked = input.pidAlive && !stale && busy;
  return makeLock({ locked, reason: input.reason ?? "external_busy", host: input.host });
}
