import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import type { SessionLockState } from "@conflux/shared";
import {
  isPidAlive,
  resolveScanLock,
  type DiscoveredSession,
  type RuntimeSessionScanner,
} from "./types.js";
import { readLinesFrom } from "./transcript-reader.js";

const HOST = hostname() || "localhost";
const MAX_TRACKED_FILES = 400;

interface ActiveSessionMeta {
  pid: number | null;
  cwd: string | null;
}

interface ProbeCacheEntry {
  mtimeMs: number;
  pidAlive: boolean;
  lock: SessionLockState;
  title: string | null;
  cwd: string | null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** `~/.claude/sessions/*.json` — live PID registry written by running CLIs. */
function readActiveSessions(claudeHome: string): Map<string, ActiveSessionMeta> {
  const map = new Map<string, ActiveSessionMeta>();
  const dir = join(claudeHome, "sessions");
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return map;
  }
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(dir, entry), "utf8"));
      if (!isRecord(parsed)) continue;
      const sessionId =
        typeof parsed.sessionId === "string" ? parsed.sessionId : entry.replace(/\.json$/, "");
      map.set(sessionId, {
        pid: typeof parsed.pid === "number" ? parsed.pid : null,
        cwd: typeof parsed.cwd === "string" ? parsed.cwd : null,
      });
    } catch {
      // Corrupt session registry entries are skipped, never fatal.
    }
  }
  return map;
}

function readLastRecords(path: string): Record<string, unknown>[] {
  const { lines } = readLinesFrom(path, 0);
  const out: Record<string, unknown>[] = [];
  for (const line of lines.slice(-40)) {
    try {
      const parsed = JSON.parse(line.text);
      if (isRecord(parsed)) out.push(parsed);
    } catch {
      // ignore malformed tail lines
    }
  }
  return out;
}

function lastRecordHasPendingWork(records: Record<string, unknown>[]): boolean {
  const last = records[records.length - 1];
  if (!last) return false;
  if (last.type === "assistant") {
    const message = isRecord(last.message) ? last.message : null;
    const content = message && Array.isArray(message.content) ? message.content : [];
    const blocks = content.filter(isRecord);
    const hasToolUse = blocks.some((b) => b.type === "tool_use");
    const endTurn = message?.stop_reason === "end_turn";
    // A closed turn is a plain assistant text reply with no pending tool work.
    return !endTurn || hasToolUse;
  }
  // Anything after the last assistant reply (fresh user prompt, tool_result,
  // system notice) means the turn is still open.
  return true;
}

function cwdFromRecords(records: Record<string, unknown>[]): string | null {
  for (let i = records.length - 1; i >= 0; i--) {
    const cwd = records[i]?.cwd;
    if (typeof cwd === "string" && cwd.trim()) return cwd.trim();
  }
  return null;
}

function titleFromTranscript(path: string): string | null {
  const { lines } = readLinesFrom(path, 0);
  for (const line of lines.slice(0, 60)) {
    try {
      const parsed = JSON.parse(line.text);
      if (!isRecord(parsed)) continue;
      if (parsed.type !== "user" || parsed.isMeta === true) continue;
      const message = isRecord(parsed.message) ? parsed.message : null;
      const content = message?.content;
      let text = "";
      if (typeof content === "string") text = content;
      else if (Array.isArray(content)) {
        text = content
          .filter(isRecord)
          .filter((b) => b.type === "text")
          .map((b) => (typeof b.text === "string" ? b.text : ""))
          .join(" ");
      }
      text = text.trim().replace(/\s+/g, " ");
      if (text) return text.slice(0, 80);
    } catch {
      return null;
    }
  }
  return null;
}

export function createClaudeScanner(opts: { claudeHome?: string } = {}): RuntimeSessionScanner {
  const claudeHome = opts.claudeHome ?? join(homedir(), ".claude");
  const projectsDir = join(claudeHome, "projects");
  // Probing reads the transcript tail; results are cached per (mtime, pid-state)
  // so the periodic poll stays stat-only for idle sessions.
  const probeCache = new Map<string, ProbeCacheEntry>();

  interface TranscriptFile {
    sessionId: string;
    path: string;
    mtimeMs: number;
    encodedCwd: string;
  }

  function listTranscriptFiles(): TranscriptFile[] {
    const files: TranscriptFile[] = [];
    let projectDirs: string[];
    try {
      projectDirs = readdirSync(projectsDir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name);
    } catch {
      return files;
    }
    for (const dir of projectDirs) {
      let entries: string[];
      try {
        entries = readdirSync(join(projectsDir, dir));
      } catch {
        continue;
      }
      for (const entry of entries) {
        // Subdirectories (`<session-id>/subagents/`) are sidechains, never a
        // main thread, so only top-level `<session-id>.jsonl` files count.
        if (!entry.endsWith(".jsonl")) continue;
        const fullPath = join(projectsDir, dir, entry);
        try {
          const st = statSync(fullPath);
          files.push({
            sessionId: entry.replace(/\.jsonl$/, ""),
            path: fullPath,
            mtimeMs: st.mtimeMs,
            encodedCwd: dir,
          });
        } catch {
          // unreadable entries are skipped
        }
      }
    }
    return files;
  }

  function probe(file: TranscriptFile, meta: ActiveSessionMeta | undefined): ProbeCacheEntry {
    const pidAlive = isPidAlive(meta?.pid);
    const cached = probeCache.get(file.path);
    // Locked entries always re-probe: the lock verdict can decay with wall
    // clock even when neither mtime nor pid state changed.
    if (
      cached &&
      cached.mtimeMs === file.mtimeMs &&
      cached.pidAlive === pidAlive &&
      !cached.lock.locked
    ) {
      return cached;
    }
    const records = readLastRecords(file.path);
    const entry: ProbeCacheEntry = {
      mtimeMs: file.mtimeMs,
      pidAlive,
      lock: resolveScanLock({
        pidAlive,
        unclosedTurn: lastRecordHasPendingWork(records),
        mtimeMs: file.mtimeMs,
        host: HOST,
        // Claude emits an explicit end_turn record, so a closed reply unlocks
        // immediately instead of waiting out the write window.
        requireUnclosed: true,
      }),
      title: cached?.title ?? titleFromTranscript(file.path),
      // Every Claude transcript record repeats its absolute `cwd`; that is the
      // authoritative fallback when no live session registry entry exists.
      cwd: cwdFromRecords(records),
    };
    probeCache.set(file.path, entry);
    return entry;
  }

  function buildSession(file: TranscriptFile, active: Map<string, ActiveSessionMeta>): DiscoveredSession {
    const meta = active.get(file.sessionId);
    const probed = probe(file, meta);
    // Priority: live session registry -> transcript records -> encoded dir
    // name (display-only last resort).
    const cwd = meta?.cwd?.trim() || probed.cwd || file.encodedCwd;
    return {
      runtime: "claude",
      external_session_id: file.sessionId,
      cwd,
      title: probed.title,
      transcript_path: file.path,
      source_variant: null,
      pid: meta?.pid ?? null,
      lock: probed.lock,
      last_activity_at: new Date(file.mtimeMs).toISOString(),
    };
  }

  return {
    runtime: "claude",
    watchRoots: [claudeHome],
    scan(): DiscoveredSession[] {
      if (!existsSync(claudeHome)) return [];
      const active = readActiveSessions(claudeHome);
      return listTranscriptFiles()
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, MAX_TRACKED_FILES)
        .map((f) => buildSession(f, active));
    },
    searchArchive(q: string, limit: number): DiscoveredSession[] {
      const needle = q.trim().toLowerCase();
      const active = readActiveSessions(claudeHome);
      const out: DiscoveredSession[] = [];
      for (const file of listTranscriptFiles()) {
        if (out.length >= limit) break;
        const session = buildSession(file, active);
        const hay = `${session.title ?? ""} ${file.encodedCwd} ${file.sessionId}`.toLowerCase();
        if (needle && !hay.includes(needle)) continue;
        out.push(session);
      }
      return out;
    },
  };
}
