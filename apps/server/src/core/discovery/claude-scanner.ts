import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import {
  ARCHIVE_SCAN_YIELD_EVERY,
  isPidAlive,
  isUserInputToolName,
  MAX_CATALOG_SCAN_PER_SCANNER,
  resolveScanLock,
  sanitizeArchiveCap,
  TAIL_READ_BYTES,
  yieldEventLoop,
  type ArchiveSearchOptions,
  type ArchiveSearchResult,
  type DiscoveredSession,
  type RuntimeSessionScanner,
  type ScanOptions,
} from "./types.js";
import { readHeadLines, readTailLines } from "./transcript-reader.js";

const HOST = hostname() || "localhost";
const MAX_TRACKED_FILES = 400;
const FULL_REFRESH_INTERVAL_MS = 60_000;

const CLOSED_STOP_REASONS = new Set(["end_turn", "stop_sequence", "max_tokens"]);

interface ActiveSessionMeta {
  pid: number | null;
  cwd: string | null;
  sourceVariant: string | null;
}

interface CachedSessionFile {
  mtimeMs: number;
  size: number;
  sessionId: string;
  meta: ActiveSessionMeta;
}

interface FileProbeFacts {
  mtimeMs: number;
  size: number;
  unclosedTurn: boolean;
  waitingUserInput: boolean;
  sourceVariant: string | null;
  title: string | null;
  cwd: string | null;
}

interface TranscriptFile {
  sessionId: string;
  path: string;
  mtimeMs: number;
  size: number;
  encodedCwd: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseJsonRecords(lines: string[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (isRecord(parsed)) out.push(parsed);
    } catch {
      // ignore malformed lines
    }
  }
  return out;
}

function isClaudeInterruptedUserRecord(rec: Record<string, unknown>): boolean {
  const message = isRecord(rec.message) ? rec.message : null;
  const content = message?.content;
  let text = "";
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    const blocks = content.filter(isRecord);
    if (blocks.length === 0 || blocks.some((b) => b.type !== "text")) return false;
    text = blocks.map((b) => (typeof b.text === "string" ? b.text : "")).join(" ");
  }
  return /^\[Request interrupted by user/i.test(text.trim());
}

/**
 * Classify a Claude session's client flavor from registry/transcript hints
 * (`entrypoint` / `kind` / `source`). Shared with `source-backfill.ts` so
 * live scans and historical backfills always agree on the variant label.
 */
export function normalizeClaudeVariant(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const lower = raw.trim().toLowerCase();
  if (!lower) return null;
  if (lower.includes("desktop") || lower.includes("app")) return "claude-app";
  if (lower.includes("vscode") || lower.includes("ide") || lower.includes("cursor") || lower.includes("jetbrains")) {
    return "claude-ide";
  }
  if (lower.includes("sdk")) return "claude-sdk";
  if (lower === "cli" || lower.includes("terminal")) return "claude-cli";
  return null;
}

function variantFromRecords(records: Record<string, unknown>[]): string | null {
  for (let i = records.length - 1; i >= 0; i--) {
    const rec = records[i];
    const v =
      normalizeClaudeVariant(rec.entrypoint) ??
      normalizeClaudeVariant(rec.source) ??
      normalizeClaudeVariant(rec.client);
    if (v) return v;
  }
  return null;
}

function inspectClaudeTailTurn(records: Record<string, unknown>[]): {
  unclosedTurn: boolean;
  waitingUserInput: boolean;
} {
  for (let i = records.length - 1; i >= 0; i--) {
    const rec = records[i];
    const type = typeof rec.type === "string" ? rec.type : "";
    // Only actual user/assistant turn records decide whether a reply is in flight.
    // Trailing metadata records (cost-state, permission-mode, summary, system,
    // last-prompt, progress, etc.) must never lock an idle background CLI.
    if (type === "assistant") {
      const message = isRecord(rec.message) ? rec.message : null;
      const content = message && Array.isArray(message.content) ? message.content : [];
      const blocks = content.filter(isRecord);
      const toolBlocks = blocks.filter((b) => b.type === "tool_use");
      const hasToolUse = toolBlocks.length > 0;
      const waitingUserInput = toolBlocks.some((b) => isUserInputToolName(b.name));
      const stopReason = typeof message?.stop_reason === "string" ? message.stop_reason : "";
      const closed = CLOSED_STOP_REASONS.has(stopReason);
      // A closed turn is a plain assistant text reply with no pending tool work.
      return { unclosedTurn: !closed || hasToolUse, waitingUserInput };
    }
    if (type === "user") {
      if (rec.isMeta === true) continue;
      if (isClaudeInterruptedUserRecord(rec)) {
        return { unclosedTurn: false, waitingUserInput: false };
      }
      return { unclosedTurn: true, waitingUserInput: false };
    }
  }
  return { unclosedTurn: false, waitingUserInput: false };
}

function cwdFromRecords(records: Record<string, unknown>[]): string | null {
  for (let i = records.length - 1; i >= 0; i--) {
    const cwd = records[i]?.cwd;
    if (typeof cwd === "string" && cwd.trim()) return cwd.trim();
  }
  return null;
}

function extractUserTitle(rec: Record<string, unknown>): string | null {
  if (rec.type !== "user" || rec.isMeta === true) return null;
  const message = isRecord(rec.message) ? rec.message : null;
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
  return text ? text.slice(0, 80) : null;
}

function titleFromLines(lines: string[]): string | null {
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (!isRecord(parsed)) continue;
      const title = extractUserTitle(parsed);
      if (title) return title;
    } catch {
      continue;
    }
  }
  return null;
}

function titleFromRecords(records: Record<string, unknown>[]): string | null {
  for (const rec of records) {
    const title = extractUserTitle(rec);
    if (title) return title;
  }
  return null;
}

export function createClaudeScanner(opts: { claudeHome?: string } = {}): RuntimeSessionScanner {
  const claudeHome = opts.claudeHome ?? join(homedir(), ".claude");
  const projectsDir = join(claudeHome, "projects");
  const sessionsDir = join(claudeHome, "sessions");

  // File-derived facts are cached by (mtimeMs, size). Lock verdicts are
  // re-evaluated purely in memory so active/locked sessions do zero disk I/O
  // until the file actually changes.
  const probeCache = new Map<string, FileProbeFacts>();
  const sessionFileCache = new Map<string, CachedSessionFile>();
  const hotFiles = new Map<string, { sessionId: string; path: string; encodedCwd: string }>();
  let lastFullListAt = 0;
  let dirty = true;

  /** `~/.claude/sessions/*.json` — live PID registry written by running CLIs. */
  function readActiveSessions(): Map<string, ActiveSessionMeta> {
    const map = new Map<string, ActiveSessionMeta>();
    let entries: string[];
    try {
      entries = readdirSync(sessionsDir);
    } catch {
      sessionFileCache.clear();
      return map;
    }
    const seen = new Set<string>();
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      const fullPath = join(sessionsDir, entry);
      seen.add(fullPath);
      try {
        const st = statSync(fullPath);
        const cached = sessionFileCache.get(fullPath);
        if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
          map.set(cached.sessionId, cached.meta);
          continue;
        }
        const parsed = JSON.parse(readFileSync(fullPath, "utf8"));
        if (!isRecord(parsed)) continue;
        const sessionId =
          typeof parsed.sessionId === "string" ? parsed.sessionId : entry.replace(/\.json$/, "");
        const meta: ActiveSessionMeta = {
          pid: typeof parsed.pid === "number" ? parsed.pid : null,
          cwd: typeof parsed.cwd === "string" ? parsed.cwd : null,
          sourceVariant:
            normalizeClaudeVariant(parsed.entrypoint) ??
            normalizeClaudeVariant(parsed.kind) ??
            normalizeClaudeVariant(parsed.source),
        };
        sessionFileCache.set(fullPath, {
          mtimeMs: st.mtimeMs,
          size: st.size,
          sessionId,
          meta,
        });
        map.set(sessionId, meta);
      } catch {
        // Corrupt or vanished session registry entries are skipped, never fatal.
      }
    }
    for (const key of sessionFileCache.keys()) {
      if (!seen.has(key)) sessionFileCache.delete(key);
    }
    return map;
  }

  function listAllTranscriptFiles(): TranscriptFile[] {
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
            size: st.size,
            encodedCwd: dir,
          });
        } catch {
          // unreadable entries are skipped
        }
      }
    }
    return files;
  }

  function statHotTranscriptFiles(): TranscriptFile[] {
    const files: TranscriptFile[] = [];
    for (const [path, ref] of [...hotFiles.entries()]) {
      try {
        const st = statSync(path);
        files.push({
          sessionId: ref.sessionId,
          path,
          mtimeMs: st.mtimeMs,
          size: st.size,
          encodedCwd: ref.encodedCwd,
        });
      } catch {
        hotFiles.delete(path);
        probeCache.delete(path);
      }
    }
    return files;
  }

  function probeFacts(file: TranscriptFile): FileProbeFacts {
    const cached = probeCache.get(file.path);
    if (cached && cached.mtimeMs === file.mtimeMs && cached.size === file.size) {
      return cached;
    }
    const tail = readTailLines(file.path, TAIL_READ_BYTES, 40);
    const records = parseJsonRecords(tail.lines);
    let cwd = cwdFromRecords(records) ?? cached?.cwd;
    let title = cached?.title ?? null;
    if (!cwd || !title) {
      const head = readHeadLines(file.path, TAIL_READ_BYTES, 60);
      cwd ??= cwdFromRecords(parseJsonRecords(head));
      title ??= titleFromLines(head) ?? titleFromRecords(records);
    }
    const turnState = inspectClaudeTailTurn(records);
    const facts: FileProbeFacts = {
      mtimeMs: file.mtimeMs,
      size: file.size,
      unclosedTurn: turnState.unclosedTurn,
      waitingUserInput: turnState.waitingUserInput,
      sourceVariant: variantFromRecords(records) ?? cached?.sourceVariant ?? null,
      title,
      cwd: cwd ?? null,
    };
    probeCache.set(file.path, facts);
    return facts;
  }

  function buildSession(file: TranscriptFile, active: Map<string, ActiveSessionMeta>): DiscoveredSession {
    const meta = active.get(file.sessionId);
    const pidAlive = isPidAlive(meta?.pid);
    const facts = probeFacts(file);
    const lock = resolveScanLock({
      pidAlive,
      unclosedTurn: facts.unclosedTurn,
      waitingUserInput: facts.waitingUserInput,
      mtimeMs: file.mtimeMs,
      host: HOST,
      // Claude emits an explicit end_turn record, so a closed reply unlocks
      // immediately instead of waiting out the write window.
      requireUnclosed: true,
    });
    // Priority: live session registry -> transcript records -> encoded dir
    // name (display-only last resort).
    const cwd = meta?.cwd?.trim() || facts.cwd || file.encodedCwd;
    const sourceVariant = meta?.sourceVariant ?? facts.sourceVariant ?? "claude-cli";
    return {
      runtime: "claude",
      external_session_id: file.sessionId,
      cwd,
      title: facts.title,
      transcript_path: file.path,
      source_variant: sourceVariant,
      pid: meta?.pid ?? null,
      lock,
      last_activity_at: new Date(file.mtimeMs).toISOString(),
    };
  }

  return {
    runtime: "claude",
    watchRoots: [projectsDir, sessionsDir],
    invalidate(): void {
      dirty = true;
    },
    scan(scanOpts?: ScanOptions): DiscoveredSession[] {
      if (!existsSync(claudeHome)) return [];
      const active = readActiveSessions();
      const now = Date.now();
      const useHotOnly =
        scanOpts?.incremental === true &&
        !dirty &&
        lastFullListAt > 0 &&
        now - lastFullListAt < FULL_REFRESH_INTERVAL_MS &&
        hotFiles.size > 0;

      let files: TranscriptFile[];
      if (useHotOnly) {
        files = statHotTranscriptFiles();
      } else {
        files = listAllTranscriptFiles();
        lastFullListAt = now;
        dirty = false;
        const presentPaths = new Set(files.map((f) => f.path));
        for (const cachedPath of probeCache.keys()) {
          if (!presentPaths.has(cachedPath)) probeCache.delete(cachedPath);
        }
      }

      const windowMs = scanOpts?.windowMs;
      let candidates: TranscriptFile[];
      if (windowMs !== undefined) {
        candidates = files.filter(
          (f) => now - f.mtimeMs < windowMs || active.has(f.sessionId),
        );
      } else {
        candidates = files;
      }

      candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
      const selected = candidates.slice(0, MAX_TRACKED_FILES);
      if (!useHotOnly) {
        hotFiles.clear();
        for (const f of selected) {
          hotFiles.set(f.path, {
            sessionId: f.sessionId,
            path: f.path,
            encodedCwd: f.encodedCwd,
          });
        }
      }
      return selected.map((f) => buildSession(f, active));
    },
    async searchArchive(
      q: string,
      limit: number,
      opts: ArchiveSearchOptions = {},
    ): Promise<ArchiveSearchResult> {
      const needle = q.trim().toLowerCase();
      const probeCap = sanitizeArchiveCap(opts.probeCap, MAX_CATALOG_SCAN_PER_SCANNER);
      const active = readActiveSessions();
      const out: DiscoveredSession[] = [];
      let probed = 0;
      let has_more = false;
      for (const file of listAllTranscriptFiles().sort((a, b) => b.mtimeMs - a.mtimeMs)) {
        // Both breaks only fire while unprobed files remain, so has_more never
        // claims truncation on a fully scanned archive.
        if (out.length >= limit || probed >= probeCap) {
          has_more = true;
          break;
        }
        probed++;
        if (probed % ARCHIVE_SCAN_YIELD_EVERY === 0) await yieldEventLoop();
        const session = buildSession(file, active);
        const hay = `${session.title ?? ""} ${session.cwd} ${file.encodedCwd} ${file.sessionId}`.toLowerCase();
        if (needle && !hay.includes(needle)) continue;
        out.push(session);
      }
      return { sessions: out, has_more };
    },
  };
}
