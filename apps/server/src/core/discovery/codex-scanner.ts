import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import {
  ARCHIVE_SCAN_YIELD_EVERY,
  CODEX_RECENT_ACTIVITY_MS,
  isUserInputToolName,
  makeLock,
  MAX_CATALOG_SCAN_PER_SCANNER,
  sanitizeArchiveCap,
  TAIL_READ_BYTES,
  WAITING_INPUT_NO_PID_TIMEOUT_MS,
  yieldEventLoop,
  type ArchiveSearchOptions,
  type ArchiveSearchResult,
  type DiscoveredSession,
  type RuntimeSessionScanner,
  type ScanOptions,
} from "./types.js";
import { readHeadLines, readTailLines } from "./transcript-reader.js";
import { matchCodexProcessesToRollouts, type CodexProcessProbe } from "./codex-process-probe.js";

const HOST = hostname() || "localhost";
const MAX_TRACKED_ROLLOUTS = 400;
const FULL_REFRESH_INTERVAL_MS = 60_000;
const INDEX_TAIL_BYTES = 128 * 1024;

interface CodexSessionMeta {
  cwd: string;
  sessionId: string;
  sourceVariant: string | null;
  isSubagent: boolean;
}

interface FileProbeFacts {
  mtimeMs: number;
  size: number;
  unclosedTurn: boolean;
  waitingUserInput: boolean;
  meta: CodexSessionMeta | null;
  fallbackTitle: string | null;
}

interface RolloutFile {
  path: string;
  mtimeMs: number;
  size: number;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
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
        const st = statSync(fullPath);
        files.push({ path: fullPath, mtimeMs: st.mtimeMs, size: st.size });
      } catch {
        // unreadable entries are skipped
      }
    }
  }
  return files;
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

export function isCodexSubagentSource(source: unknown): boolean {
  if (typeof source === "string") {
    return source.trim().toLowerCase().includes("subagent");
  }
  if (isRecord(source)) {
    if ("subagent" in source) return true;
    for (const key of Object.keys(source)) {
      if (key.toLowerCase().includes("subagent")) return true;
    }
  }
  return false;
}

/**
 * Classify a Codex rollout's client flavor from `session_meta` originator /
 * source fields. Shared with `source-backfill.ts` so live scans and
 * historical backfills always agree on the variant label.
 */
export function normalizeCodexVariant(originator: unknown, source: unknown): string | null {
  const orig = typeof originator === "string" ? originator.trim().toLowerCase() : "";
  const src = typeof source === "string" ? source.trim().toLowerCase() : "";
  if (orig === "conflux") return "conflux";
  if (orig.includes("desktop") || orig.includes("app")) return "codex-app";
  if (orig.includes("vscode") || orig.includes("ide") || orig.includes("cursor") || orig.includes("windsurf")) {
    return "codex-ide";
  }
  if (orig.includes("tui") || orig.includes("cli") || orig.includes("exec")) return "codex-cli";
  if (src === "vscode") return "codex-ide";
  if (src === "cli" || src === "exec") return "codex-cli";
  return null;
}

function parseSessionMetaFromLines(lines: string[]): CodexSessionMeta | null {
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (!isRecord(parsed) || parsed.type !== "session_meta") continue;
      const payload = isRecord(parsed.payload) ? parsed.payload : {};
      const cwd = typeof payload.cwd === "string" ? payload.cwd : "";
      const id = typeof payload.id === "string" ? payload.id : "";
      if (cwd && id) {
        return {
          cwd,
          sessionId: id,
          sourceVariant: normalizeCodexVariant(payload.originator, payload.source),
          isSubagent: isCodexSubagentSource(payload.source),
        };
      }
      return null;
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * `session_meta` (the only record carrying the real cwd + session id) lives on
 * line 1 of a rollout file; long sessions push it far outside any tail window,
 * so it must be read from the head explicitly.
 */
function readHeadSessionMeta(path: string): CodexSessionMeta | null {
  return parseSessionMetaFromLines(readHeadLines(path, TAIL_READ_BYTES, 20));
}

/**
 * A Codex turn is open when the tail contains `turn_context` / `user_message` /
 * tool call records after the last `task_complete` / `turn_aborted` /
 * final `agent_message`. Interactive user-input tool calls (`request_user_input`)
 * are tracked separately so the lock stays engaged while waiting on user choice.
 */
function inspectCodexTailTurn(records: Record<string, unknown>[]): {
  unclosedTurn: boolean;
  waitingUserInput: boolean;
} {
  let open = false;
  let waitingUserInput = false;
  for (const rec of records) {
    const payload = isRecord(rec.payload) ? rec.payload : {};
    const msgType = rec.type === "event_msg" ? payload.type : null;
    if (
      msgType === "request_user_input" ||
      msgType === "user_input_request" ||
      msgType === "elicitation_request"
    ) {
      open = true;
      waitingUserInput = true;
    } else if (rec.type === "turn_context" || msgType === "user_message") {
      open = true;
      waitingUserInput = false;
    } else if (
      rec.type === "response_item" &&
      (payload.type === "function_call" ||
        payload.type === "local_shell_call" ||
        payload.type === "custom_tool_call")
    ) {
      open = true;
      if (isUserInputToolName(payload.name)) {
        waitingUserInput = true;
      }
    } else if (
      rec.type === "response_item" &&
      (payload.type === "function_call_output" || payload.type === "custom_tool_call_output")
    ) {
      waitingUserInput = false;
    } else if (msgType === "task_complete" || msgType === "turn_aborted") {
      open = false;
      waitingUserInput = false;
    } else if (
      !waitingUserInput &&
      (msgType === "agent_message" ||
        (rec.type === "response_item" &&
          payload.type === "message" &&
          payload.role === "assistant" &&
          payload.phase === "final_answer"))
    ) {
      open = false;
    }
  }
  return { unclosedTurn: open, waitingUserInput };
}

function fallbackTitleFromRecords(records: Record<string, unknown>[]): string | null {
  for (const rec of records) {
    if (rec.type !== "event_msg") continue;
    const p = isRecord(rec.payload) ? rec.payload : {};
    if (p.type === "user_message" && typeof p.message === "string" && p.message.trim()) {
      return p.message.trim().replace(/\s+/g, " ").slice(0, 80);
    }
  }
  return null;
}

export function createCodexScanner(
  opts: { codexHome?: string; processProbe?: CodexProcessProbe | null } = {},
): RuntimeSessionScanner {
  const codexHome = opts.codexHome ?? join(homedir(), ".codex");
  const processProbe = opts.processProbe ?? null;
  const sessionsRoot = join(codexHome, "sessions");
  const indexPath = join(codexHome, "session_index.jsonl");

  const probeCache = new Map<string, FileProbeFacts>();
  const hotPaths = new Set<string>();
  let indexCache: { mtimeMs: number; size: number; map: Map<string, string> } | null = null;
  let lastFullListAt = 0;
  let dirty = true;

  function readThreadNames(): Map<string, string> {
    let st;
    try {
      st = statSync(indexPath);
    } catch {
      indexCache = null;
      return new Map();
    }
    if (indexCache && indexCache.mtimeMs === st.mtimeMs && indexCache.size === st.size) {
      return indexCache.map;
    }
    const map = new Map<string, string>();
    const { lines } = readTailLines(indexPath, INDEX_TAIL_BYTES, 400);
    for (const line of lines) {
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
    indexCache = { mtimeMs: st.mtimeMs, size: st.size, map };
    return map;
  }

  function probeFacts(file: RolloutFile): FileProbeFacts {
    const cached = probeCache.get(file.path);
    if (cached && cached.mtimeMs === file.mtimeMs && cached.size === file.size) {
      return cached;
    }
    const tail = readTailLines(file.path, TAIL_READ_BYTES, 80);
    const records = parseJsonRecords(tail.lines);
    // `session_meta` lives on line 1 and never changes after creation; reuse it
    // once parsed so growing rollouts never re-open the head.
    const meta =
      cached?.meta ??
      (tail.fullFile ? parseSessionMetaFromLines(tail.lines) : null) ??
      readHeadSessionMeta(file.path);
    const turnState = inspectCodexTailTurn(records);
    const facts: FileProbeFacts = {
      mtimeMs: file.mtimeMs,
      size: file.size,
      unclosedTurn: turnState.unclosedTurn,
      waitingUserInput: turnState.waitingUserInput,
      meta,
      fallbackTitle: cached?.fallbackTitle ?? fallbackTitleFromRecords(records),
    };
    probeCache.set(file.path, facts);
    return facts;
  }

  function sessionIdFromFilename(path: string): string {
    const base = path.split(/[\\/]/).pop() ?? "";
    // rollout-<timestamp>-<uuid>.jsonl — match standard UUID before greedy fallback.
    const uuid = base.match(
      /([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\.jsonl$/,
    );
    if (uuid) return uuid[1];
    const m = base.match(/^rollout-.*-([0-9a-fA-F-]{8,})\.jsonl$/);
    if (m) return m[1];
    return base.replace(/\.jsonl$/, "");
  }

  function evaluateCodexLock(
    facts: FileProbeFacts,
    mtimeMs: number,
    pid: number | null,
    now: number,
  ) {
    if (facts.waitingUserInput) {
      // Live matched CLI process waiting for choice never times out; desktop/app
      // sessions without a CLI PID use an extended waiting-input grace window.
      const keepLocked =
        pid !== null || now - mtimeMs < WAITING_INPUT_NO_PID_TIMEOUT_MS;
      return makeLock({
        locked: keepLocked,
        reason: "waiting_user_input",
        host: HOST,
      });
    }
    const fresh = now - mtimeMs < CODEX_RECENT_ACTIVITY_MS;
    return makeLock({
      locked: facts.unclosedTurn && fresh,
      reason: "external_busy",
      host: HOST,
    });
  }

  function buildSession(
    file: RolloutFile,
    threadNames: Map<string, string>,
    now: number,
  ): { session: DiscoveredSession; facts: FileProbeFacts } | null {
    const facts = probeFacts(file);
    if (facts.meta?.isSubagent) {
      // Spawned Codex subagent rollouts belong to their parent conversation,
      // not as top-level workspace threads.
      return null;
    }
    const sessionId = facts.meta?.sessionId ?? sessionIdFromFilename(file.path);
    const cwd = facts.meta?.cwd;
    if (!cwd) {
      // Without the real cwd a resume is impossible; keep the session only in
      // archive search results.
      return null;
    }
    return {
      facts,
      session: {
        runtime: "codex",
        external_session_id: sessionId,
        cwd,
        title: threadNames.get(sessionId) ?? facts.fallbackTitle,
        transcript_path: file.path,
        source_variant: facts.meta?.sourceVariant ?? null,
        pid: null,
        lock: evaluateCodexLock(facts, file.mtimeMs, null, now),
        last_activity_at: new Date(file.mtimeMs).toISOString(),
      },
    };
  }

  function statHotRollouts(): RolloutFile[] {
    const files: RolloutFile[] = [];
    for (const path of [...hotPaths]) {
      try {
        const st = statSync(path);
        files.push({ path, mtimeMs: st.mtimeMs, size: st.size });
      } catch {
        hotPaths.delete(path);
        probeCache.delete(path);
      }
    }
    return files;
  }

  return {
    runtime: "codex",
    watchRoots: [sessionsRoot, indexPath],
    invalidate(): void {
      dirty = true;
    },
    scan(scanOpts?: ScanOptions): DiscoveredSession[] {
      if (!existsSync(codexHome)) return [];
      processProbe?.refreshIfStale();
      const threadNames = readThreadNames();
      const now = Date.now();
      const useHotOnly =
        scanOpts?.incremental === true &&
        !dirty &&
        lastFullListAt > 0 &&
        now - lastFullListAt < FULL_REFRESH_INTERVAL_MS &&
        hotPaths.size > 0;

      // Rollout files live under their creation-date bucket `YYYY/MM/DD/`, so
      // resumed sessions created days ago still update files in older buckets.
      // Walking all date dirs (stat-only, zero file opens for cold rollouts)
      // guarantees resumed sessions are never missed.
      let files: RolloutFile[];
      if (useHotOnly) {
        files = statHotRollouts();
      } else {
        files = listRollouts(allDayDirs(sessionsRoot));
        lastFullListAt = now;
        dirty = false;
        const presentPaths = new Set(files.map((f) => f.path));
        for (const cachedPath of probeCache.keys()) {
          if (!presentPaths.has(cachedPath)) probeCache.delete(cachedPath);
        }
      }

      const liveProcs = processProbe?.getSnapshot() ?? [];
      const explicitIds = new Set(
        liveProcs.map((p) => p.sessionId?.toLowerCase()).filter((v): v is string => Boolean(v)),
      );

      const windowMs = scanOpts?.windowMs;
      const candidates =
        windowMs !== undefined
          ? files.filter(
              (f) =>
                now - f.mtimeMs < windowMs ||
                (explicitIds.size > 0 && explicitIds.has(sessionIdFromFilename(f.path).toLowerCase())),
            )
          : files;

      candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
      const selected = candidates.slice(0, MAX_TRACKED_ROLLOUTS);
      if (!useHotOnly) {
        hotPaths.clear();
        for (const f of selected) hotPaths.add(f.path);
      }

      const built: Array<{ session: DiscoveredSession; facts: FileProbeFacts; mtimeMs: number }> = [];
      for (const f of selected) {
        const entry = buildSession(f, threadNames, now);
        if (entry) built.push({ session: entry.session, facts: entry.facts, mtimeMs: f.mtimeMs });
      }

      if (liveProcs.length > 0 && built.length > 0) {
        const pidBySession = matchCodexProcessesToRollouts(
          built.map(({ session, mtimeMs }) => ({
            sessionId: session.external_session_id,
            cwd: session.cwd,
            mtimeMs,
          })),
          liveProcs,
        );
        for (const item of built) {
          const matchedPid = pidBySession.get(item.session.external_session_id);
          if (matchedPid !== undefined) {
            item.session.pid = matchedPid;
            item.session.lock = evaluateCodexLock(item.facts, item.mtimeMs, matchedPid, now);
          }
        }
      }
      return built.map((b) => b.session);
    },
    async searchArchive(
      q: string,
      limit: number,
      opts: ArchiveSearchOptions = {},
    ): Promise<ArchiveSearchResult> {
      const needle = q.trim().toLowerCase();
      const probeCap = sanitizeArchiveCap(opts.probeCap, MAX_CATALOG_SCAN_PER_SCANNER);
      const threadNames = readThreadNames();
      const now = Date.now();
      const out: DiscoveredSession[] = [];
      let probed = 0;
      let has_more = false;
      for (const file of listRollouts(allDayDirs(sessionsRoot)).sort((a, b) => b.mtimeMs - a.mtimeMs)) {
        // Both breaks only fire while unprobed rollouts remain, so has_more
        // never claims truncation on a fully scanned archive.
        if (out.length >= limit || probed >= probeCap) {
          has_more = true;
          break;
        }
        probed++;
        if (probed % ARCHIVE_SCAN_YIELD_EVERY === 0) await yieldEventLoop();
        const entry = buildSession(file, threadNames, now);
        if (!entry) continue;
        const { session } = entry;
        const hay = `${session.title ?? ""} ${session.cwd} ${session.external_session_id}`.toLowerCase();
        if (needle && !hay.includes(needle)) continue;
        out.push(session);
      }
      return { sessions: out, has_more };
    },
  };
}
