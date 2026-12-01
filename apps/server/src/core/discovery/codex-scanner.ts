import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import type { SessionLockState } from "@conflux/shared";
import {
  CODEX_RECENT_ACTIVITY_MS,
  makeLock,
  type DiscoveredSession,
  type RuntimeSessionScanner,
} from "./types.js";
import { readLinesFrom } from "./transcript-reader.js";

const HOST = hostname() || "localhost";
/** Live scans only walk the two most recent date buckets to stay millisecond-fast. */
const RECENT_DAY_BUCKETS = 2;
const MAX_TRACKED_ROLLOUTS = 400;

interface ProbeCacheEntry {
  mtimeMs: number;
  lock: SessionLockState;
  meta: { cwd: string; sessionId: string } | null;
  title: string | null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

interface RolloutFile {
  path: string;
  mtimeMs: number;
}

function recentDayDirs(sessionsRoot: string): string[] {
  const out: string[] = [];
  const today = new Date();
  for (let offset = 0; offset < RECENT_DAY_BUCKETS; offset++) {
    const d = new Date(today.getTime() - offset * 24 * 3600 * 1000);
    const dayDir = join(
      sessionsRoot,
      String(d.getFullYear()),
      String(d.getMonth() + 1).padStart(2, "0"),
      String(d.getDate()).padStart(2, "0"),
    );
    if (existsSync(dayDir)) out.push(dayDir);
  }
  return out;
}

function allDayDirs(sessionsRoot: string): string[] {
  const out: string[] = [];
  let years: string[];
  try {
    years = readdirSync(sessionsRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && /^\d{4}$/.test(e.name))
      .map((e) => e.name);
  } catch {
    return out;
  }
  for (const year of years) {
    let months: string[];
    try {
      months = readdirSync(join(sessionsRoot, year), { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name);
    } catch {
      continue;
    }
    for (const month of months) {
      let days: string[];
      try {
        days = readdirSync(join(sessionsRoot, year, month), { withFileTypes: true })
          .filter((e) => e.isDirectory())
          .map((e) => e.name);
      } catch {
        continue;
      }
      for (const day of days) out.push(join(sessionsRoot, year, month, day));
    }
  }
  return out;
}

function listRollouts(dayDirs: string[]): RolloutFile[] {
  const files: RolloutFile[] = [];
  for (const dayDir of dayDirs) {
    let entries: string[];
    try {
      entries = readdirSync(dayDir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.startsWith("rollout-") || !entry.endsWith(".jsonl")) continue;
      const fullPath = join(dayDir, entry);
      try {
        files.push({ path: fullPath, mtimeMs: statSync(fullPath).mtimeMs });
      } catch {
        // unreadable entries are skipped
      }
    }
  }
  return files;
}

function readTailRecords(path: string): Record<string, unknown>[] {
  const { lines } = readLinesFrom(path, 0);
  const out: Record<string, unknown>[] = [];
  for (const line of lines.slice(-80)) {
    try {
      const parsed = JSON.parse(line.text);
      if (isRecord(parsed)) out.push(parsed);
    } catch {
      // ignore malformed tail lines
    }
  }
  return out;
}

/**
 * `session_meta` (the only record carrying the real cwd + session id) lives on
 * line 1 of a rollout file; long sessions push it far outside any tail window,
 * so it must be read from the head explicitly.
 */
function readHeadSessionMeta(path: string): { cwd: string; sessionId: string } | null {
  const head = readHeadLines(path, 16 * 1024);
  for (const line of head) {
    try {
      const parsed = JSON.parse(line);
      if (!isRecord(parsed) || parsed.type !== "session_meta") continue;
      const payload = isRecord(parsed.payload) ? parsed.payload : {};
      const cwd = typeof payload.cwd === "string" ? payload.cwd : "";
      const id = typeof payload.id === "string" ? payload.id : "";
      if (cwd && id) return { cwd, sessionId: id };
      return null;
    } catch {
      return null;
    }
  }
  return null;
}

function readHeadLines(path: string, maxBytes: number): string[] {
  let fd: number | -1;
  try {
    fd = openSync(path, "r");
  } catch {
    return [];
  }
  try {
    const size = fstatSync(fd).size;
    const len = Math.min(size, maxBytes);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, 0);
    const raw = buf.toString("utf8");
    // The head may end mid-line; only whole lines are parseable.
    return raw.split("\n").filter((l, i, arr) => l.trim() && i < arr.length - (raw.endsWith("\n") ? 0 : 1));
  } catch {
    return [];
  } finally {
    closeSync(fd);
  }
}

/**
 * A Codex turn is open when the tail contains `turn_context` / `user_message` /
 * `function_call` records after the last `task_complete` / `turn_aborted` /
 * final `agent_message`. The freshness window doubles as the stale guard, so a
 * crashed writer unlocks itself after two silent minutes.
 */
function turnOpenInTail(records: Record<string, unknown>[]): boolean {
  let open = false;
  for (const rec of records) {
    const payload = isRecord(rec.payload) ? rec.payload : {};
    const msgType = rec.type === "event_msg" ? payload.type : null;
    if (rec.type === "turn_context" || msgType === "user_message") open = true;
    else if (rec.type === "response_item" && payload.type === "function_call") open = true;
    else if (msgType === "task_complete" || msgType === "turn_aborted" || msgType === "agent_message")
      open = false;
  }
  return open;
}

function titleFromRecords(
  records: Record<string, unknown>[],
  threadNames: Map<string, string>,
  sessionId: string | null,
): string | null {
  if (sessionId && threadNames.has(sessionId)) return threadNames.get(sessionId)!;
  for (const rec of records) {
    if (rec.type !== "event_msg") continue;
    const p = isRecord(rec.payload) ? rec.payload : {};
    if (p.type === "user_message" && typeof p.message === "string" && p.message.trim()) {
      return p.message.trim().replace(/\s+/g, " ").slice(0, 80);
    }
  }
  return null;
}

export function createCodexScanner(opts: { codexHome?: string } = {}): RuntimeSessionScanner {
  const codexHome = opts.codexHome ?? join(homedir(), ".codex");
  const sessionsRoot = join(codexHome, "sessions");
  const probeCache = new Map<string, ProbeCacheEntry>();

  function readThreadNames(): Map<string, string> {
    const map = new Map<string, string>();
    let raw: string;
    try {
      raw = readFileSync(join(codexHome, "session_index.jsonl"), "utf8");
    } catch {
      return map;
    }
    {
      for (const line of raw.split(/\r?\n/).slice(-400)) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          if (!isRecord(parsed)) continue;
          if (typeof parsed.id === "string" && typeof parsed.thread_name === "string") {
            map.set(parsed.id, parsed.thread_name);
          }
        } catch {
          // skip malformed index lines
        }
      }
    }
    return map;
  }

  function probe(file: RolloutFile, threadNames: Map<string, string>): ProbeCacheEntry {
    const cached = probeCache.get(file.path);
    const fresh = Date.now() - file.mtimeMs < CODEX_RECENT_ACTIVITY_MS;
    // Lock freshness decays with wall time, so locked entries must re-probe.
    if (cached && cached.mtimeMs === file.mtimeMs && !cached.lock.locked) {
      return cached;
    }
    const records = readTailRecords(file.path);
    const lock = makeLock({
      locked: turnOpenInTail(records) && fresh,
      reason: "external_busy",
      host: HOST,
    });
    // Head-parsed session_meta only changes when the file itself changed.
    const meta =
      cached && cached.mtimeMs === file.mtimeMs ? cached.meta : readHeadSessionMeta(file.path);
    const entry: ProbeCacheEntry = {
      mtimeMs: file.mtimeMs,
      lock,
      meta,
      title: cached?.title ?? titleFromRecords(records, threadNames, meta?.sessionId ?? null),
    };
    probeCache.set(file.path, entry);
    return entry;
  }

  function sessionIdFromFilename(path: string): string {
    const base = path.split(/[\\/]/).pop() ?? "";
    // rollout-<timestamp>-<session-id>.jsonl — the trailing UUID is the id.
    const m = base.match(/^rollout-.*-([0-9a-fA-F-]{8,})\.jsonl$/);
    if (m) return m[1];
    return base.replace(/\.jsonl$/, "");
  }

  function buildSession(file: RolloutFile, threadNames: Map<string, string>): DiscoveredSession | null {
    const probed = probe(file, threadNames);
    const sessionId = probed.meta?.sessionId ?? sessionIdFromFilename(file.path);
    const cwd = probed.meta?.cwd;
    if (!cwd) {
      // Without the real cwd a resume is impossible; keep the session only in
      // archive search results.
      return null;
    }
    return {
      runtime: "codex",
      external_session_id: sessionId,
      cwd,
      title: probed.title,
      transcript_path: file.path,
      source_variant: null,
      pid: null,
      lock: probed.lock,
      last_activity_at: new Date(file.mtimeMs).toISOString(),
    };
  }

  return {
    runtime: "codex",
    watchRoots: [codexHome],
    scan(): DiscoveredSession[] {
      if (!existsSync(codexHome)) return [];
      const threadNames = readThreadNames();
      return listRollouts(recentDayDirs(sessionsRoot))
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, MAX_TRACKED_ROLLOUTS)
        .map((f) => buildSession(f, threadNames))
        .filter((s): s is DiscoveredSession => s !== null);
    },
    searchArchive(q: string, limit: number): DiscoveredSession[] {
      const needle = q.trim().toLowerCase();
      const threadNames = readThreadNames();
      const out: DiscoveredSession[] = [];
      for (const file of listRollouts(allDayDirs(sessionsRoot)).sort((a, b) => b.mtimeMs - a.mtimeMs)) {
        if (out.length >= limit) break;
        const session = buildSession(file, threadNames);
        if (!session) continue;
        const hay = `${session.title ?? ""} ${session.cwd} ${session.external_session_id}`.toLowerCase();
        if (needle && !hay.includes(needle)) continue;
        out.push(session);
      }
      return out;
    },
  };
}
