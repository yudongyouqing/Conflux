import Database from "better-sqlite3";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ACTIVE_WRITE_WINDOW_MS,
  isPidAlive,
  makeLock,
  STALE_LOCK_TIMEOUT_MS,
  TAIL_READ_BYTES,
  type DiscoveredRuntime,
  type DiscoveredSession,
  type RuntimeSessionScanner,
  type ScanOptions,
} from "./types.js";
import { extractAgyUserText, readHeadLines, readTailLines } from "./transcript-reader.js";

const HOST = hostname() || "localhost";
const MAX_TRACKED_CONVERSATIONS = 400;
const FULL_REFRESH_INTERVAL_MS = 60_000;

interface CachedPresenceFile {
  mtimeMs: number;
  size: number;
  pid: number | null;
}

interface SummaryMeta {
  cwd: string | null;
  title: string | null;
}

interface CachedSummaryDb {
  dbMtimeMs: number;
  dbSize: number;
  walMtimeMs: number;
  walSize: number;
  byId: Map<string, SummaryMeta>;
}

interface FileProbeFacts {
  mtimeMs: number;
  size: number;
  unclosedTurn: boolean;
  title: string | null;
}

interface AgyTranscriptFile {
  conversationId: string;
  path: string;
  mtimeMs: number;
  size: number;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Decode an Antigravity `file://` workspace URI (e.g. `file:///C:/Project%20folder/...`
 * or `file:///Users/...`) into a local filesystem path safely across platforms.
 */
export function parseAgyWorkspaceUris(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  let candidates: unknown[];
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      candidates = Array.isArray(parsed) ? parsed : [];
    } catch {
      return null;
    }
  } else {
    candidates = [trimmed];
  }

  for (const item of candidates) {
    if (typeof item !== "string" || !item.trim()) continue;
    const uri = item.trim();
    if (/^file:/i.test(uri)) {
      try {
        const fsPath = fileURLToPath(uri);
        if (fsPath.trim()) return fsPath;
      } catch {
        // Cross-platform fallback (e.g. decoding a Windows file:///C:/... URI on POSIX).
        try {
          const decoded = decodeURIComponent(new URL(uri).pathname);
          const cleaned = /^\/[A-Za-z]:\//.test(decoded) ? decoded.slice(1) : decoded;
          if (cleaned.trim()) return cleaned;
        } catch {
          continue;
        }
      }
    } else {
      return uri;
    }
  }
  return null;
}

function parseJsonRecords(lines: string[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (isRecord(parsed)) out.push(parsed);
    } catch {
      // tolerate malformed lines
    }
  }
  return out;
}

function lastRecordUnclosed(records: Record<string, unknown>[]): boolean {
  for (let i = records.length - 1; i >= 0; i--) {
    const rec = records[i];
    const rawType = typeof rec.type === "string" ? rec.type.toUpperCase() : "";
    if (rawType === "SYSTEM_MESSAGE") continue;

    // Native Antigravity step schema: a PLANNER_RESPONSE with pending tool_calls
    // is mid-turn; a PLANNER_RESPONSE without tool_calls closes the turn.
    if (rawType === "PLANNER_RESPONSE") {
      return Array.isArray(rec.tool_calls) && rec.tool_calls.length > 0;
    }
    if (rawType === "USER_INPUT" || rawType === "GENERIC") {
      return true;
    }

    const kindHint = String(
      rec.kind ?? rec.type ?? rec.role ?? rec.event ?? rec.sender ?? "",
    ).toLowerCase();
    if (/assistant|model|agent|response|answer/.test(kindHint) && !/tool|function/.test(kindHint)) {
      // A final assistant text reply closes the turn.
      return false;
    }
    return true;
  }
  return false;
}

function extractUserTitle(rec: Record<string, unknown>): string | null {
  const kindHint = String(rec.kind ?? rec.type ?? rec.role ?? rec.sender ?? "").toLowerCase();
  if (!/user|human|prompt/.test(kindHint)) return null;
  const c = rec.content ?? rec.text ?? rec.message ?? rec.prompt;
  if (typeof c !== "string") return null;
  const text = extractAgyUserText(c).replace(/\s+/g, " ").trim();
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

/**
 * Antigravity stores conversations under a root with two variants:
 * `~/.gemini/antigravity-cli` (CLI) and `~/.gemini/antigravity` (IDE).
 * Presence locks under `presence/<conversation-id>.lock` mark live sessions;
 * transcript lives at `brain/<id>/.system_generated/logs/transcript.jsonl`;
 * workspace URIs and titles live in read-only `conversation_summaries.db`.
 */
export function createAgyScanner(
  opts: { agyHomes?: Array<{ root: string; variant: string }> } = {},
): RuntimeSessionScanner {
  const homes =
    opts.agyHomes ??
    (["antigravity-cli", "antigravity"] as const).map((leaf) => ({
      root: join(homedir(), ".gemini", leaf),
      variant: leaf === "antigravity-cli" ? "antigravity-cli" : "antigravity-ide",
    }));

  const probeCache = new Map<string, FileProbeFacts>();
  const presenceFileCache = new Map<string, CachedPresenceFile>();
  const summaryDbCache = new Map<string, CachedSummaryDb>();
  const hotByRoot = new Map<string, Map<string, string>>();
  let lastFullListAt = 0;
  let dirty = true;

  /**
   * Read-only probe of `<agy-root>/conversation_summaries.db` to recover each
   * conversation's real workspace `cwd` (and fallback title). Cached by both
   * main DB and `-wal` `(mtimeMs, size)` so steady-state scans never open SQLite.
   */
  function readConversationSummaries(root: string): Map<string, SummaryMeta> {
    const dbPath = join(root, "conversation_summaries.db");
    let dbSt;
    try {
      dbSt = statSync(dbPath);
    } catch {
      summaryDbCache.delete(root);
      return new Map();
    }
    let walMtimeMs = 0;
    let walSize = 0;
    try {
      const walSt = statSync(`${dbPath}-wal`);
      walMtimeMs = walSt.mtimeMs;
      walSize = walSt.size;
    } catch {
      // No active WAL file
    }

    const cached = summaryDbCache.get(root);
    if (
      cached &&
      cached.dbMtimeMs === dbSt.mtimeMs &&
      cached.dbSize === dbSt.size &&
      cached.walMtimeMs === walMtimeMs &&
      cached.walSize === walSize
    ) {
      return cached.byId;
    }

    const byId = new Map<string, SummaryMeta>();
    let db: Database.Database | null = null;
    try {
      db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 50 });
      const rows = db
        .prepare(`SELECT conversation_id, title, workspace_uris FROM conversation_summaries`)
        .all() as Array<{
        conversation_id: string;
        title?: string | null;
        workspace_uris?: string | null;
      }>;
      for (const row of rows) {
        if (typeof row.conversation_id !== "string" || !row.conversation_id) continue;
        const cwd = parseAgyWorkspaceUris(row.workspace_uris);
        const title =
          typeof row.title === "string" && row.title.trim()
            ? row.title.trim().replace(/\s+/g, " ").slice(0, 80)
            : null;
        byId.set(row.conversation_id, { cwd, title });
      }
      summaryDbCache.set(root, {
        dbMtimeMs: dbSt.mtimeMs,
        dbSize: dbSt.size,
        walMtimeMs,
        walSize,
        byId,
      });
      return byId;
    } catch {
      // Incompatible schema or transient lock: keep last good cache if present.
      return cached?.byId ?? byId;
    } finally {
      try {
        db?.close();
      } catch {
        // ignore close error
      }
    }
  }

  function readPresenceLock(root: string): Map<string, number | null> {
    const map = new Map<string, number | null>();
    const presenceDir = join(root, "presence");
    let entries: string[];
    try {
      entries = readdirSync(presenceDir);
    } catch {
      return map;
    }
    const seen = new Set<string>();
    for (const entry of entries) {
      if (!entry.endsWith(".lock")) continue;
      const id = entry.replace(/\.lock$/, "");
      const fullPath = join(presenceDir, entry);
      seen.add(fullPath);
      try {
        const st = statSync(fullPath);
        const cached = presenceFileCache.get(fullPath);
        if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
          map.set(id, cached.pid);
          continue;
        }
        let pid: number | null = null;
        try {
          const parsed = JSON.parse(readFileSync(fullPath, "utf8"));
          if (isRecord(parsed) && typeof parsed.pid === "number") pid = parsed.pid;
        } catch {
          // Lock bodies are opaque; a missing pid just means "presence only".
        }
        presenceFileCache.set(fullPath, { mtimeMs: st.mtimeMs, size: st.size, pid });
        map.set(id, pid);
      } catch {
        // vanished lock file
      }
    }
    for (const key of presenceFileCache.keys()) {
      if (key.startsWith(presenceDir) && !seen.has(key)) {
        presenceFileCache.delete(key);
      }
    }
    return map;
  }

  function listAllTranscripts(root: string): AgyTranscriptFile[] {
    const files: AgyTranscriptFile[] = [];
    let brains: string[];
    try {
      brains = readdirSync(join(root, "brain"), { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name);
    } catch {
      return files;
    }
    for (const id of brains) {
      const tp = join(root, "brain", id, ".system_generated", "logs", "transcript.jsonl");
      try {
        const st = statSync(tp);
        files.push({ conversationId: id, path: tp, mtimeMs: st.mtimeMs, size: st.size });
      } catch {
        // conversation without a transcript is skipped
      }
    }
    return files;
  }

  function statHotTranscripts(root: string, presence: Map<string, number | null>): AgyTranscriptFile[] {
    const hot = hotByRoot.get(root);
    const files: AgyTranscriptFile[] = [];
    const seenIds = new Set<string>();
    if (hot) {
      for (const [id, tp] of [...hot.entries()]) {
        seenIds.add(id);
        try {
          const st = statSync(tp);
          files.push({ conversationId: id, path: tp, mtimeMs: st.mtimeMs, size: st.size });
        } catch {
          hot.delete(id);
          probeCache.delete(tp);
        }
      }
    }
    // Always pick up any newly-appeared presence lock conversation immediately.
    for (const id of presence.keys()) {
      if (seenIds.has(id)) continue;
      const tp = join(root, "brain", id, ".system_generated", "logs", "transcript.jsonl");
      try {
        const st = statSync(tp);
        files.push({ conversationId: id, path: tp, mtimeMs: st.mtimeMs, size: st.size });
        if (hot) hot.set(id, tp);
      } catch {
        // transcript not created yet
      }
    }
    return files;
  }

  function probeFacts(file: AgyTranscriptFile): FileProbeFacts {
    const cached = probeCache.get(file.path);
    if (cached && cached.mtimeMs === file.mtimeMs && cached.size === file.size) {
      return cached;
    }
    const tail = readTailLines(file.path, TAIL_READ_BYTES, 40);
    const records = parseJsonRecords(tail.lines);
    let title = cached?.title ?? null;
    if (!title) {
      if (tail.fullFile) {
        title = titleFromRecords(records);
      } else {
        title = titleFromLines(readHeadLines(file.path, TAIL_READ_BYTES, 40)) ?? titleFromRecords(records);
      }
    }
    const facts: FileProbeFacts = {
      mtimeMs: file.mtimeMs,
      size: file.size,
      unclosedTurn: lastRecordUnclosed(records),
      title,
    };
    probeCache.set(file.path, facts);
    return facts;
  }

  function buildSessions(
    root: string,
    variant: string,
    now: number,
    scanOpts?: ScanOptions,
    useHotOnly = false,
  ): DiscoveredSession[] {
    const presence = readPresenceLock(root);
    const summaries = readConversationSummaries(root);
    const files = useHotOnly ? statHotTranscripts(root, presence) : listAllTranscripts(root);

    const windowMs = scanOpts?.windowMs;
    const candidates =
      windowMs !== undefined
        ? files.filter((f) => now - f.mtimeMs < windowMs || presence.has(f.conversationId))
        : files;

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const selected = candidates.slice(0, MAX_TRACKED_CONVERSATIONS);

    if (!useHotOnly) {
      const nextHot = new Map<string, string>();
      for (const f of selected) nextHot.set(f.conversationId, f.path);
      hotByRoot.set(root, nextHot);
    }

    return selected.map((file) => {
      const presencePid = presence.get(file.conversationId);
      const lockSeen = presencePid !== undefined;
      // null = opaque lock file without a pid; true/false = checked liveness.
      const pidAlive = presencePid == null ? null : isPidAlive(presencePid);
      const facts = probeFacts(file);
      const summary = summaries.get(file.conversationId);
      const activeWrite = now - file.mtimeMs < ACTIVE_WRITE_WINDOW_MS;
      let locked = false;
      if (lockSeen && pidAlive !== false) {
        // An opaque lock has no pid to vouch for it, so silence past the stale
        // window must expire it; a live pid keeps the session trusted.
        const stale = pidAlive === null && now - file.mtimeMs > STALE_LOCK_TIMEOUT_MS;
        locked = !stale && (activeWrite || facts.unclosedTurn);
      }
      return {
        runtime: "antigravity" as DiscoveredRuntime,
        external_session_id: file.conversationId,
        cwd: summary?.cwd || root,
        title: facts.title ?? summary?.title ?? null,
        transcript_path: file.path,
        source_variant: variant,
        pid: presencePid ?? null,
        lock: makeLock({ locked, reason: "external_busy", host: HOST }),
        last_activity_at: new Date(file.mtimeMs).toISOString(),
      };
    });
  }

  return {
    runtime: "antigravity",
    watchRoots: homes.flatMap((h) => [join(h.root, "brain"), join(h.root, "presence")]),
    invalidate(): void {
      dirty = true;
    },
    scan(scanOpts?: ScanOptions): DiscoveredSession[] {
      const now = Date.now();
      const useHotOnly =
        scanOpts?.incremental === true &&
        !dirty &&
        lastFullListAt > 0 &&
        now - lastFullListAt < FULL_REFRESH_INTERVAL_MS &&
        hotByRoot.size > 0;

      const out: DiscoveredSession[] = [];
      const seenPaths = new Set<string>();
      for (const home of homes) {
        if (!existsSync(home.root)) continue;
        const sessions = buildSessions(home.root, home.variant, now, scanOpts, useHotOnly);
        for (const s of sessions) {
          if (s.transcript_path) seenPaths.add(s.transcript_path);
          out.push(s);
        }
      }
      if (!useHotOnly) {
        lastFullListAt = now;
        dirty = false;
        // Prune cache entries for conversations that were deleted on disk.
        for (const cachedPath of probeCache.keys()) {
          if (!seenPaths.has(cachedPath) && !existsSync(cachedPath)) {
            probeCache.delete(cachedPath);
          }
        }
      }
      return out;
    },
    searchArchive(q: string, limit: number): DiscoveredSession[] {
      const needle = q.trim().toLowerCase();
      const now = Date.now();
      const out: DiscoveredSession[] = [];
      for (const home of homes) {
        if (!existsSync(home.root)) continue;
        for (const session of buildSessions(home.root, home.variant, now)) {
          if (out.length >= limit) return out;
          const hay = `${session.title ?? ""} ${session.cwd} ${session.external_session_id}`.toLowerCase();
          if (needle && !hay.includes(needle)) continue;
          out.push(session);
        }
      }
      return out;
    },
  };
}
