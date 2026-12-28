import Database from "better-sqlite3";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { logger } from "../../log.js";
import {
  ARCHIVE_SCAN_YIELD_EVERY,
  isPidAlive,
  isUserInputToolName,
  makeLock,
  matchesWatchFilename,
  MAX_CATALOG_SCAN_PER_SCANNER,
  sanitizeArchiveCap,
  STALE_LOCK_TIMEOUT_MS,
  TAIL_READ_BYTES,
  WAITING_INPUT_NO_PID_TIMEOUT_MS,
  WAITING_INPUT_PID_TIMEOUT_MS,
  yieldEventLoop,
  type ArchiveSearchOptions,
  type ArchiveSearchResult,
  type DiscoveredRuntime,
  type DiscoveredSession,
  type RuntimeSessionScanner,
  type ScanOptions,
} from "./types.js";
import { extractAgyUserText, readHeadLines, readTailLines } from "./transcript-reader.js";

const HOST = hostname() || "localhost";
const MAX_TRACKED_CONVERSATIONS = 400;
const FULL_REFRESH_INTERVAL_MS = 60_000;
const SUMMARY_WARN_THROTTLE_MS = 5 * 60_000;

interface PresenceEntry {
  pid: number | null;
  osLocked: boolean;
}

interface CachedPresenceFile {
  mtimeMs: number;
  size: number;
  entry: PresenceEntry;
}

interface SummaryMeta {
  cwd: string | null;
  title: string | null;
  isSubagent: boolean;
  source: string | null;
  appDataDir: string | null;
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
  waitingUserInput: boolean;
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

// Resolve a conversation variant from summary metadata, falling back to the scanned root leaf
export function classifyAgySourceVariant(input: {
  rootVariant: string;
  source?: string | null;
  appDataDir?: string | null;
}): "antigravity-cli" | "antigravity-app" | "antigravity-ide" {
  const source = typeof input.source === "string" ? input.source.trim().toLowerCase() : "";
  const dir = (typeof input.appDataDir === "string" ? input.appDataDir.trim().toLowerCase() : "").replace(
    /\\/g,
    "/",
  );
  if (dir === "antigravity-cli" || dir.endsWith("/antigravity-cli") || source.includes("cli")) {
    return "antigravity-cli";
  }
  if (
    dir === "antigravity-app" ||
    dir.endsWith("/antigravity-app") ||
    dir === "antigravity-desktop" ||
    dir.endsWith("/antigravity-desktop") ||
    source.includes("desktop") ||
    source.includes("_app") ||
    source.endsWith("app")
  ) {
    return "antigravity-app";
  }
  if (source.includes("ide")) return "antigravity-ide";
  if (input.rootVariant === "antigravity-cli") return "antigravity-cli";
  if (input.rootVariant === "antigravity-app") return "antigravity-app";
  return "antigravity-ide";
}

// Decode an Antigravity `file://` workspace URI (e.g. `file:///C:/Project%20folder/...`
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
    } catch { /* ignore */ }
  }
  return out;
}

const AGY_TERMINAL_STATUSES = new Set(["ERROR", "CANCELLED", "CANCELED", "ABORTED"]);

function agyToolCallIsUserInput(toolCall: unknown): boolean {
  if (!isRecord(toolCall)) return false;
  if (isUserInputToolName(toolCall.name)) return true;
  if (isRecord(toolCall.function) && isUserInputToolName(toolCall.function.name)) return true;
  return false;
}

function inspectAgyTailTurn(records: Record<string, unknown>[]): {
  unclosedTurn: boolean;
  waitingUserInput: boolean;
} {
  for (let i = records.length - 1; i >= 0; i--) {
    const rec = records[i];
    const rawType = typeof rec.type === "string" ? rec.type.toUpperCase() : "";
    const rawStatus = typeof rec.status === "string" ? rec.status.toUpperCase() : "";

    if (rawType === "SYSTEM_MESSAGE" || rawType === "CHECKPOINT") continue;

    if (rawType === "ERROR_MESSAGE") {
      return { unclosedTurn: false, waitingUserInput: false };
    }

    if (rawType === "PLANNER_RESPONSE") {
      if (AGY_TERMINAL_STATUSES.has(rawStatus)) {
        return { unclosedTurn: false, waitingUserInput: false };
      }
      const toolCalls = Array.isArray(rec.tool_calls) ? rec.tool_calls : [];
      const waitingUserInput =
        rawStatus === "WAITING_FOR_USER" ||
        rec.waiting_for_user === true ||
        toolCalls.some(agyToolCallIsUserInput);
      return {
        unclosedTurn: toolCalls.length > 0 || waitingUserInput,
        waitingUserInput,
      };
    }
    if (rawType === "USER_INPUT" || rawType === "GENERIC") {
      if (rawStatus === "CANCELLED" || rawStatus === "CANCELED" || rawStatus === "ABORTED") {
        return { unclosedTurn: false, waitingUserInput: false };
      }
      if (rawStatus === "WAITING_FOR_USER" || rec.waiting_for_user === true) {
        return { unclosedTurn: true, waitingUserInput: true };
      }
      return { unclosedTurn: true, waitingUserInput: false };
    }

    const kindHint = String(
      rec.kind ?? rec.type ?? rec.role ?? rec.event ?? rec.sender ?? "",
    ).toLowerCase();
    if (/assistant|model|agent|response|answer/.test(kindHint) && !/tool|function/.test(kindHint)) {
      return { unclosedTurn: false, waitingUserInput: false };
    }
    if (/user|human|prompt|tool|function/.test(kindHint)) {
      return { unclosedTurn: true, waitingUserInput: false };
    }
  }
  return { unclosedTurn: false, waitingUserInput: false };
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

// Read Antigravity subagent conversation IDs from `<root>/conversation_summaries.db`
export function readAgySubagentIds(root: string): Set<string> {
  const ids = new Set<string>();
  const dbPath = join(root, "conversation_summaries.db");
  if (!existsSync(dbPath)) return ids;
  let db: Database.Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 50 });
    const cols = new Set(
      (db.prepare(`PRAGMA table_info(conversation_summaries)`).all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    const hasParentCol = cols.has("parent_conversation_id");
    const hasDepthCol = cols.has("nesting_depth");
    const hasAgentNameCol = cols.has("agent_name");
    if (hasParentCol || hasDepthCol || hasAgentNameCol) {
      const predicates: string[] = [];
      if (hasParentCol) predicates.push(`TRIM(COALESCE(parent_conversation_id, '')) != ''`);
      if (hasDepthCol) predicates.push(`COALESCE(nesting_depth, 0) > 0`);
      if (hasAgentNameCol) predicates.push(`TRIM(COALESCE(agent_name, '')) != ''`);
      const rows = db
        .prepare(`SELECT conversation_id FROM conversation_summaries WHERE ${predicates.join(" OR ")}`)
        .all() as Array<{ conversation_id?: unknown }>;
      for (const row of rows) {
        if (typeof row.conversation_id === "string" && row.conversation_id) {
          ids.add(row.conversation_id);
        }
      }
    }
    const hasParentsTable = Boolean(
      db
        .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conversation_parents'`)
        .get(),
    );
    if (hasParentsTable) {
      const parentRows = db
        .prepare(`SELECT conversation_id FROM conversation_parents`)
        .all() as Array<{ conversation_id?: unknown }>;
      for (const row of parentRows) {
        if (typeof row.conversation_id === "string" && row.conversation_id) {
          ids.add(row.conversation_id);
        }
      }
    }
  } catch { /* ignore */ } finally {
    try {
      db?.close();
    } catch { /* ignore */ }
  }
  return ids;
}

// Antigravity stores conversations under a root with two variants:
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
  let lastSummaryWarnAt = 0;
  let lastFullListAt = 0;
  let dirty = true;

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
    } catch { /* ignore */ }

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
      const cols = new Set(
        (db.prepare(`PRAGMA table_info(conversation_summaries)`).all() as Array<{ name: string }>).map(
          (c) => c.name,
        ),
      );
      const hasParentCol = cols.has("parent_conversation_id");
      const hasDepthCol = cols.has("nesting_depth");
      const hasAgentNameCol = cols.has("agent_name");
      const hasSourceCol = cols.has("source");
      const hasAppDataDirCol = cols.has("app_data_dir");
      const selectCols = [
        "conversation_id",
        "title",
        "workspace_uris",
        ...(hasParentCol ? ["parent_conversation_id"] : []),
        ...(hasDepthCol ? ["nesting_depth"] : []),
        ...(hasAgentNameCol ? ["agent_name"] : []),
        ...(hasSourceCol ? ["source"] : []),
        ...(hasAppDataDirCol ? ["app_data_dir"] : []),
      ];
      const rows = db
        .prepare(`SELECT ${selectCols.join(", ")} FROM conversation_summaries`)
        .all() as Array<{
        conversation_id: string;
        title?: string | null;
        workspace_uris?: string | null;
        parent_conversation_id?: string | null;
        nesting_depth?: number | null;
        agent_name?: string | null;
        source?: string | null;
        app_data_dir?: string | null;
      }>;

      const childIds = new Set<string>();
      const hasParentsTable = Boolean(
        db
          .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conversation_parents'`)
          .get(),
      );
      if (hasParentsTable) {
        const parentRows = db
          .prepare(`SELECT conversation_id FROM conversation_parents`)
          .all() as Array<{ conversation_id?: unknown }>;
        for (const r of parentRows) {
          if (typeof r.conversation_id === "string" && r.conversation_id) {
            childIds.add(r.conversation_id);
          }
        }
      }

      for (const row of rows) {
        if (typeof row.conversation_id !== "string" || !row.conversation_id) continue;
        const cwd = parseAgyWorkspaceUris(row.workspace_uris);
        const title =
          typeof row.title === "string" && row.title.trim()
            ? row.title.trim().replace(/\s+/g, " ").slice(0, 80)
            : null;
        const isSubagent =
          (typeof row.parent_conversation_id === "string" && row.parent_conversation_id.trim().length > 0) ||
          Number(row.nesting_depth ?? 0) > 0 ||
          (typeof row.agent_name === "string" && row.agent_name.trim().length > 0) ||
          childIds.has(row.conversation_id);
        byId.set(row.conversation_id, {
          cwd,
          title,
          isSubagent,
          source: typeof row.source === "string" ? row.source : null,
          appDataDir: typeof row.app_data_dir === "string" ? row.app_data_dir : null,
        });
      }
      for (const childId of childIds) {
        if (!byId.has(childId)) {
          byId.set(childId, { cwd: null, title: null, isSubagent: true, source: null, appDataDir: null });
        }
      }
      summaryDbCache.set(root, {
        dbMtimeMs: dbSt.mtimeMs,
        dbSize: dbSt.size,
        walMtimeMs,
        walSize,
        byId,
      });
      return byId;
    } catch (err) {
      const nowMs = Date.now();
      if (nowMs - lastSummaryWarnAt > SUMMARY_WARN_THROTTLE_MS) {
        lastSummaryWarnAt = nowMs;
        logger.warn(
          { err, root, degradedToStaleCache: cached !== undefined },
          "agy conversation_summaries unreadable",
        );
      }
      return cached?.byId ?? byId;
    } finally {
      try {
        db?.close();
      } catch { /* ignore */ }
    }
  }

  function readPresenceLock(root: string): Map<string, PresenceEntry> {
    const map = new Map<string, PresenceEntry>();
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
        if (cached && !cached.entry.osLocked && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
          map.set(id, cached.entry);
          continue;
        }
        let pid: number | null = null;
        let osLocked = false;
        try {
          const parsed = JSON.parse(readFileSync(fullPath, "utf8"));
          if (isRecord(parsed) && typeof parsed.pid === "number") pid = parsed.pid;
        } catch (err) {
          const code = (err as { code?: string } | null)?.code;
          if (code === "EBUSY" || code === "EACCES") {
            osLocked = true;
          }
        }
        const info: PresenceEntry = { pid, osLocked };
        presenceFileCache.set(fullPath, { mtimeMs: st.mtimeMs, size: st.size, entry: info });
        map.set(id, info);
      } catch { /* ignore */ }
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
      } catch { /* ignore */ }
    }
    return files;
  }

  function statHotTranscripts(root: string, presence: Map<string, PresenceEntry>): AgyTranscriptFile[] {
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
    for (const id of presence.keys()) {
      if (seenIds.has(id)) continue;
      const tp = join(root, "brain", id, ".system_generated", "logs", "transcript.jsonl");
      try {
        const st = statSync(tp);
        files.push({ conversationId: id, path: tp, mtimeMs: st.mtimeMs, size: st.size });
        if (hot) hot.set(id, tp);
      } catch { /* ignore */ }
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
    const turnState = inspectAgyTailTurn(records);
    const facts: FileProbeFacts = {
      mtimeMs: file.mtimeMs,
      size: file.size,
      unclosedTurn: turnState.unclosedTurn,
      waitingUserInput: turnState.waitingUserInput,
      title,
    };
    probeCache.set(file.path, facts);
    return facts;
  }

  function buildConversationSession(
    file: AgyTranscriptFile,
    rootVariant: string,
    presenceInfo: PresenceEntry | undefined,
    summary: SummaryMeta | undefined,
    now: number,
  ): DiscoveredSession {
    const lockSeen = presenceInfo !== undefined;
    const presencePid = presenceInfo?.pid ?? null;
    const pidAlive = presencePid == null ? null : isPidAlive(presencePid);
    const facts = probeFacts(file);
    let locked = false;
    let reason: "external_busy" | "waiting_user_input" = "external_busy";
    if (lockSeen && pidAlive !== false) {
      const ageMs = now - file.mtimeMs;
      if (facts.waitingUserInput) {
        const capMs = presenceInfo?.osLocked
          ? Number.POSITIVE_INFINITY
          : pidAlive === true
            ? WAITING_INPUT_PID_TIMEOUT_MS
            : WAITING_INPUT_NO_PID_TIMEOUT_MS;
        locked = ageMs <= capMs;
        reason = "waiting_user_input";
      } else {
        const stale = ageMs > STALE_LOCK_TIMEOUT_MS;
        locked = !stale && facts.unclosedTurn;
      }
    }
    return {
      runtime: "antigravity" as DiscoveredRuntime,
      external_session_id: file.conversationId,
      cwd: summary?.cwd ?? "",
      title: facts.title ?? summary?.title ?? null,
      transcript_path: file.path,
      source_variant: classifyAgySourceVariant({
        rootVariant,
        source: summary?.source ?? null,
        appDataDir: summary?.appDataDir ?? null,
      }),
      pid: presencePid,
      presence_live: Boolean(presenceInfo && (presenceInfo.osLocked || pidAlive === true)),
      lock: makeLock({ locked, reason, host: HOST }),
      last_activity_at: new Date(file.mtimeMs).toISOString(),
    };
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
    const candidates = files.filter((f) => {
      const meta = summaries.get(f.conversationId);
      if (meta?.isSubagent || !meta?.cwd) return false;
      return windowMs === undefined || now - f.mtimeMs < windowMs || presence.has(f.conversationId);
    });

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const selected = candidates.slice(0, MAX_TRACKED_CONVERSATIONS);

    if (!useHotOnly) {
      const nextHot = new Map<string, string>();
      for (const f of selected) nextHot.set(f.conversationId, f.path);
      hotByRoot.set(root, nextHot);
    }

    return selected.map((file) =>
      buildConversationSession(
        file,
        variant,
        presence.get(file.conversationId),
        summaries.get(file.conversationId),
        now,
      ),
    );
  }

  return {
    runtime: "antigravity",
    watchRoots: homes.flatMap((h) => [join(h.root, "brain"), join(h.root, "presence")]),
    invalidate(): void {
      dirty = true;
    },
    isHotWatchFilename(filename: string): boolean {
      // Presence locks are re-read on every scan; brain transcripts count as
      // hot only when the current hot set already tracks them.
      if (filename.replace(/\\/g, "/").includes("/presence/") || filename.startsWith("presence")) {
        return true;
      }
      for (const hot of hotByRoot.values()) {
        for (const path of hot.values()) {
          if (matchesWatchFilename(path, filename)) return true;
        }
      }
      return false;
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
        for (const cachedPath of probeCache.keys()) {
          if (!seenPaths.has(cachedPath) && !existsSync(cachedPath)) {
            probeCache.delete(cachedPath);
          }
        }
      }
      return out;
    },
    async searchArchive(
      q: string,
      limit: number,
      opts: ArchiveSearchOptions = {},
    ): Promise<ArchiveSearchResult> {
      const needle = q.trim().toLowerCase();
      const probeCap = sanitizeArchiveCap(opts.probeCap, MAX_CATALOG_SCAN_PER_SCANNER);
      const now = Date.now();
      const out: DiscoveredSession[] = [];
      let probed = 0;
      let has_more = false;
      for (const home of homes) {
        if (!existsSync(home.root)) continue;
        const presence = readPresenceLock(home.root);
        const summaries = readConversationSummaries(home.root);
        const files = listAllTranscripts(home.root)
          .filter((f) => {
            const meta = summaries.get(f.conversationId);
            return !meta?.isSubagent && Boolean(meta?.cwd);
          })
          .sort((a, b) => b.mtimeMs - a.mtimeMs);
        for (const file of files) {
          if (out.length >= limit || probed >= probeCap) {
            has_more = true;
            return { sessions: out, has_more };
          }
          probed++;
          if (probed % ARCHIVE_SCAN_YIELD_EVERY === 0) await yieldEventLoop();
          const session = buildConversationSession(
            file,
            home.variant,
            presence.get(file.conversationId),
            summaries.get(file.conversationId),
            now,
          );
          const hay = `${session.title ?? ""} ${session.cwd} ${session.external_session_id}`.toLowerCase();
          if (needle && !hay.includes(needle)) continue;
          out.push(session);
        }
      }
      return { sessions: out, has_more };
    },
  };
}
