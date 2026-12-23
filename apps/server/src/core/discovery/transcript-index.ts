import type Database from "better-sqlite3";
import { SqliteError } from "better-sqlite3";
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import type {
  AgentThread,
  CanonicalSessionEvent,
  RuntimeId,
  ThreadEvent,
  ThreadExportResponse,
  TranscriptItem,
  TranscriptItemKind,
  TranscriptRole,
  TranscriptSearchHit,
  TranscriptSearchResponse,
} from "@conflux/shared";
import { nowIso, type DB } from "../db.js";
import { logger } from "../../log.js";
import { isValidRuntime, listThreadEvents } from "../threads/store.js";
import { parserForRuntime, readTranscript } from "./transcript-reader.js";

/** Cap bytes indexed per single sync call so gigantic legacy transcripts never block the loop. */
const MAX_SYNC_BYTES_PER_PASS = 4 * 1024 * 1024;
/** Cap stored text per entry so giant base64/log dumps never bloat SQLite. */
const MAX_INDEXED_TEXT_CHARS = 8_000;
const MAX_INDEXED_TOOL_INPUT_CHARS = 2_000;
/** Max unindexed external threads lazily warmed on a cold cross-session search. */
const MAX_LAZY_WARM_THREADS = 24;
/**
 * Dismissed/archived threads stay hidden from cross-session search exactly like
 * list endpoints; searching their text must never resurrect a hidden session.
 */
const VISIBLE_THREAD_SQL = "t.dismissed_at IS NULL AND t.archived = 0";

interface IndexStateRow {
  thread_id: string;
  transcript_path: string;
  runtime: string;
  file_size: number;
  file_mtime_ms: number;
  indexed_offset: number;
}

interface IndexStatements {
  getState: Database.Statement<[string]>;
  upsertState: Database.Statement<[string, string, string, number, number, number, string]>;
  deleteEntries: Database.Statement<[string]>;
  deleteFts: Database.Statement<[string]>;
  insertEntry: Database.Statement<
    [string, string, string, string, string, string | null, string | null, number, string, number]
  >;
  insertFts: Database.Statement<[string, number, string]>;
  listRecentUnindexed: Database.Statement<[number]>;
  getVisibleWarmTarget: Database.Statement<[string]>;
}

const stmtCache = new WeakMap<DB, IndexStatements>();

function getIndexStmts(db: DB): IndexStatements {
  let cached = stmtCache.get(db);
  if (!cached) {
    cached = {
      getState: db.prepare<[string]>(
        `SELECT thread_id, transcript_path, runtime, file_size, file_mtime_ms, indexed_offset
         FROM transcript_index_state WHERE thread_id = ?`,
      ),
      upsertState: db.prepare<[string, string, string, number, number, number, string]>(
        `INSERT INTO transcript_index_state
           (thread_id, transcript_path, runtime, file_size, file_mtime_ms, indexed_offset, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(thread_id) DO UPDATE SET
           transcript_path = excluded.transcript_path,
           runtime = excluded.runtime,
           file_size = excluded.file_size,
           file_mtime_ms = excluded.file_mtime_ms,
           indexed_offset = excluded.indexed_offset,
           updated_at = excluded.updated_at`,
      ),
      deleteEntries: db.prepare<[string]>(`DELETE FROM transcript_entries WHERE thread_id = ?`),
      deleteFts: db.prepare<[string]>(`DELETE FROM transcript_entries_fts WHERE thread_id = ?`),
      insertEntry: db.prepare<
        [string, string, string, string, string, string | null, string | null, number, string, number]
      >(
        `INSERT OR IGNORE INTO transcript_entries
           (thread_id, item_id, role, kind, text, tool_name, tool_input, is_error, timestamp, raw_offset)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ),
      insertFts: db.prepare<[string, number, string]>(
        `INSERT INTO transcript_entries_fts (thread_id, entry_id, text) VALUES (?, ?, ?)`,
      ),
      listRecentUnindexed: db.prepare<[number]>(
        `SELECT t.id, t.runtime, t.transcript_path
         FROM agent_threads t
         WHERE t.transcript_path IS NOT NULL AND t.transcript_path != ''
           AND ${VISIBLE_THREAD_SQL}
         ORDER BY t.last_seen_at DESC
         LIMIT ?`,
      ),
      getVisibleWarmTarget: db.prepare<[string]>(
        `SELECT id, runtime, transcript_path FROM agent_threads t
         WHERE t.id = ? AND ${VISIBLE_THREAD_SQL}`,
      ),
    };
    stmtCache.set(db, cached);
  }
  return cached;
}

function readRangeLines(
  path: string,
  fromOffset: number,
  maxBytes: number,
): { lines: Array<{ text: string; offset: number; nextOffset: number }>; nextOffset: number; fileSize: number } {
  let fd: number | -1;
  try {
    fd = openSync(path, "r");
  } catch {
    return { lines: [], nextOffset: fromOffset, fileSize: 0 };
  }
  try {
    const fileSize = fstatSync(fd).size;
    if (fileSize <= 0 || fromOffset >= fileSize) {
      return { lines: [], nextOffset: Math.min(fromOffset, fileSize), fileSize };
    }
    const start = Math.max(0, Math.floor(fromOffset));
    const readLen = Math.min(fileSize - start, maxBytes);
    if (readLen <= 0) return { lines: [], nextOffset: start, fileSize };

    const buf = Buffer.allocUnsafe(readLen);
    const bytesRead = readSync(fd, buf, 0, readLen, start);
    const slice = bytesRead === readLen ? buf : buf.subarray(0, bytesRead);

    const lines: Array<{ text: string; offset: number; nextOffset: number }> = [];
    let lineStart = 0;
    for (let i = 0; i < slice.length; i++) {
      if (slice[i] !== 0x0a) continue;
      if (i > lineStart) {
        const end = slice[i - 1] === 0x0d ? i - 1 : i;
        if (end > lineStart) {
          lines.push({
            text: slice.toString("utf8", lineStart, end),
            offset: start + lineStart,
            nextOffset: start + i + 1,
          });
        }
      }
      lineStart = i + 1;
    }
    // If we reached EOF and there is no trailing newline, keep cursor before partial line
    // unless the whole file fit in one complete record without newline.
    const nextOffset = start + lineStart;
    return { lines, nextOffset, fileSize };
  } finally {
    closeSync(fd);
  }
}

/**
 * Incrementally index an external JSONL transcript into SQLite (`transcript_entries`
 * + `transcript_entries_fts`). Unchanged files cost one `statSync` + PK lookup.
 * Rotated/truncated files reset cleanly; oversized files advance from their recent
 * tail window up to `MAX_SYNC_BYTES_PER_PASS`.
 */
export function syncThreadTranscriptIndex(
  db: DB,
  input: { thread_id: string; runtime: RuntimeId; transcript_path: string | null },
  opts: { maxBytes?: number } = {},
): { indexed: number; indexedOffset: number; fileSize: number } {
  if (!input.transcript_path) return { indexed: 0, indexedOffset: 0, fileSize: 0 };
  let st: { size: number; mtimeMs: number };
  try {
    const s = statSync(input.transcript_path);
    st = { size: s.size, mtimeMs: s.mtimeMs };
  } catch {
    return { indexed: 0, indexedOffset: 0, fileSize: 0 };
  }

  const stmts = getIndexStmts(db);
  const existing = stmts.getState.get(input.thread_id) as IndexStateRow | undefined;
  if (
    existing &&
    existing.transcript_path === input.transcript_path &&
    existing.file_size === st.size &&
    existing.file_mtime_ms === st.mtimeMs &&
    existing.indexed_offset >= st.size
  ) {
    return { indexed: 0, indexedOffset: existing.indexed_offset, fileSize: st.size };
  }

  const needsReset =
    !existing ||
    existing.transcript_path !== input.transcript_path ||
    existing.runtime !== input.runtime ||
    st.size < existing.indexed_offset;

  const maxBytes = opts.maxBytes ?? MAX_SYNC_BYTES_PER_PASS;
  let startOffset = needsReset ? 0 : existing.indexed_offset;
  if (needsReset && st.size > maxBytes) {
    // For huge pre-existing files, align cleanly to the first newline inside the
    // most recent `maxBytes` window so indexing stays bounded and responsive.
    startOffset = st.size - maxBytes;
    const probe = readRangeLines(input.transcript_path, startOffset, 64 * 1024);
    if (probe.lines.length > 0) {
      startOffset = probe.lines[0].nextOffset;
    }
  }

  const chunk = readRangeLines(input.transcript_path, startOffset, maxBytes);
  const parser = parserForRuntime(input.runtime);
  const parsed: TranscriptItem[] = [];
  for (const line of chunk.lines) {
    const mapped = parser(line.text, line.offset);
    for (const item of mapped) parsed.push(item);
  }

  const now = nowIso();
  const tx = db.transaction(() => {
    if (needsReset) {
      stmts.deleteFts.run(input.thread_id);
      stmts.deleteEntries.run(input.thread_id);
    }
    for (const it of parsed) {
      const text = it.text.slice(0, MAX_INDEXED_TEXT_CHARS);
      const toolInput = it.tool_input ? it.tool_input.slice(0, MAX_INDEXED_TOOL_INPUT_CHARS) : null;
      const res = stmts.insertEntry.run(
        input.thread_id,
        it.id,
        it.role,
        it.kind,
        text,
        it.tool_name ?? null,
        toolInput,
        it.is_error ? 1 : 0,
        it.timestamp,
        it.raw_offset,
      );
      if (res.changes > 0) {
        const searchable = [it.tool_name ?? "", text, toolInput ?? ""].filter(Boolean).join("\n");
        if (searchable.trim()) {
          stmts.insertFts.run(input.thread_id, Number(res.lastInsertRowid), searchable);
        }
      }
    }
    stmts.upsertState.run(
      input.thread_id,
      input.transcript_path!,
      input.runtime,
      st.size,
      st.mtimeMs,
      chunk.nextOffset,
      now,
    );
  });
  tx();

  return { indexed: parsed.length, indexedOffset: chunk.nextOffset, fileSize: st.size };
}

function buildFtsQuery(raw: string): string | null {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/["'*^():-]/g, "").trim())
    .filter((t) => t.length > 0)
    .slice(0, 8);
  if (tokens.length === 0) return null;
  return tokens.map((t) => `"${t}"*`).join(" AND ");
}

function makeSnippet(text: string, query: string, maxLen = 180): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (compact.length <= maxLen) return compact;
  const lower = compact.toLowerCase();
  const needle = query.trim().toLowerCase().split(/\s+/)[0] ?? "";
  const idx = needle ? lower.indexOf(needle) : -1;
  if (idx < 0) return `${compact.slice(0, maxLen)}…`;
  const start = Math.max(0, idx - 50);
  const end = Math.min(compact.length, start + maxLen);
  return `${start > 0 ? "…" : ""}${compact.slice(start, end)}${end < compact.length ? "…" : ""}`;
}

function hasCjk(s: string): boolean {
  return /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/.test(s);
}

/**
 * Cross-session full-text search spanning both indexed external JSONL
 * transcripts (SQLite FTS5 + CJK substring fallback) and managed `thread_events`.
 */
export function searchTranscripts(
  db: DB,
  rawQuery: string,
  opts: { threadId?: string; limit?: number; warmUnindexed?: boolean } = {},
): TranscriptSearchResponse {
  const query = rawQuery.trim();
  const limit = Math.max(1, Math.min(opts.limit ?? 30, 100));
  if (!query) return { query: "", hits: [] };

  // Lazily index recently active external threads that have not been indexed yet.
  if (opts.warmUnindexed !== false) {
    if (opts.threadId) {
      const target = getIndexStmts(db).getVisibleWarmTarget.get(opts.threadId) as
        | { id: string; runtime: string; transcript_path: string | null }
        | undefined;
      if (target?.transcript_path) {
        try {
          syncThreadTranscriptIndex(db, {
            thread_id: target.id,
            runtime: isValidRuntime(target.runtime) ? target.runtime : "claude",
            transcript_path: target.transcript_path,
          });
        } catch (err) {
          // One unreadable/locked transcript must never 500 the whole search.
          logger.warn({ err, threadId: target.id }, "transcript lazy warm skipped");
        }
      }
    } else {
      const stmts = getIndexStmts(db);
      const pending = stmts.listRecentUnindexed.all(MAX_LAZY_WARM_THREADS) as Array<{
        id: string;
        runtime: RuntimeId;
        transcript_path: string;
      }>;
      for (const row of pending) {
        try {
          syncThreadTranscriptIndex(db, {
            thread_id: row.id,
            runtime: row.runtime,
            transcript_path: row.transcript_path,
          });
        } catch (err) {
          logger.warn({ err, threadId: row.id }, "transcript lazy warm skipped");
        }
      }
    }
  }

  const hits: TranscriptSearchHit[] = [];
  const seenKey = new Set<string>();
  const pushHit = (hit: TranscriptSearchHit) => {
    const k = `${hit.thread_id}:${hit.raw_offset}:${hit.snippet.slice(0, 40)}`;
    if (seenKey.has(k) || hits.length >= limit) return;
    seenKey.add(k);
    hits.push(hit);
  };

  interface RawTranscriptHitRow {
    thread_id: string;
    thread_name: string;
    runtime: string;
    source_variant: string | null;
    workdir: string;
    role: string;
    kind: string;
    text: string;
    timestamp: string;
    raw_offset: number;
  }

  // 1. Primary path: SQLite FTS5 prefix/token search (millisecond lookup).
  const ftsExpr = buildFtsQuery(query);
  if (ftsExpr && !hasCjk(query)) {
    try {
      const sql = `
        SELECT e.thread_id, t.name AS thread_name, t.runtime, t.source_variant, t.workdir,
               e.role, e.kind, e.text, e.timestamp, e.raw_offset
        FROM transcript_entries_fts f
        JOIN transcript_entries e ON e.id = f.entry_id
        JOIN agent_threads t ON t.id = e.thread_id
        WHERE transcript_entries_fts MATCH ?
          AND ${VISIBLE_THREAD_SQL}
          ${opts.threadId ? "AND e.thread_id = ?" : ""}
        ORDER BY bm25(transcript_entries_fts), e.id DESC
        LIMIT ?
      `;
      const rows = (
        opts.threadId
          ? db.prepare(sql).all(ftsExpr, opts.threadId, limit)
          : db.prepare(sql).all(ftsExpr, limit)
      ) as RawTranscriptHitRow[];
      for (const r of rows) {
        pushHit({
          thread_id: r.thread_id,
          thread_name: r.thread_name,
          runtime: r.runtime as RuntimeId,
          source_variant: r.source_variant,
          workdir: r.workdir,
          role: r.role as TranscriptRole,
          kind: r.kind as TranscriptItemKind,
          snippet: makeSnippet(r.text, query),
          timestamp: r.timestamp,
          raw_offset: r.raw_offset,
        });
      }
    } catch (err) {
      // Malformed FTS syntax falls through cleanly to LIKE fallback below;
      // anything that does not look like an FTS syntax problem gets logged.
      if (!(err instanceof SqliteError) || !/fts5|syntax|match/i.test(err.message)) {
        logger.warn({ err, query }, "transcript FTS search failed; falling back to LIKE");
      }
    }
  }

  // 2. Substring fallback for CJK queries or remaining slots.
  if (hits.length < limit) {
    const remaining = limit - hits.length;
    const likePattern = `%${query.replace(/[%_\\]/g, "\\$&")}%`;
    const sql = `
      SELECT e.thread_id, t.name AS thread_name, t.runtime, t.source_variant, t.workdir,
             e.role, e.kind, e.text, e.timestamp, e.raw_offset
      FROM transcript_entries e
      JOIN agent_threads t ON t.id = e.thread_id
      WHERE (e.text LIKE ? ESCAPE '\\' OR COALESCE(e.tool_name, '') LIKE ? ESCAPE '\\')
        AND ${VISIBLE_THREAD_SQL}
        ${opts.threadId ? "AND e.thread_id = ?" : ""}
      ORDER BY e.id DESC
      LIMIT ?
    `;
    const rows = (
      opts.threadId
        ? db.prepare(sql).all(likePattern, likePattern, opts.threadId, remaining * 2)
        : db.prepare(sql).all(likePattern, likePattern, remaining * 2)
    ) as RawTranscriptHitRow[];
    for (const r of rows) {
      pushHit({
        thread_id: r.thread_id,
        thread_name: r.thread_name,
        runtime: r.runtime as RuntimeId,
        source_variant: r.source_variant,
        workdir: r.workdir,
        role: r.role as TranscriptRole,
        kind: r.kind as TranscriptItemKind,
        snippet: makeSnippet(r.text, query),
        timestamp: r.timestamp,
        raw_offset: r.raw_offset,
      });
    }
  }

  // 3. Also search managed `thread_events` so managed threads are first-class in search.
  if (hits.length < limit) {
    const remaining = limit - hits.length;
    const likePattern = `%${query.replace(/[%_\\]/g, "\\$&")}%`;
    const sql = `
      SELECT ev.seq, ev.thread_id, ev.type, ev.payload_json, ev.created_at,
             t.name AS thread_name, t.runtime, t.source_variant, t.workdir
      FROM thread_events ev
      JOIN agent_threads t ON t.id = ev.thread_id
      WHERE ev.type IN ('user', 'text', 'thinking', 'tool', 'error')
        AND ev.payload_json LIKE ? ESCAPE '\\'
        AND ${VISIBLE_THREAD_SQL}
        ${opts.threadId ? "AND ev.thread_id = ?" : ""}
      ORDER BY ev.seq DESC
      LIMIT ?
    `;
    const rows = (
      opts.threadId
        ? db.prepare(sql).all(likePattern, opts.threadId, remaining * 2)
        : db.prepare(sql).all(likePattern, remaining * 2)
    ) as Array<{
      seq: number;
      thread_id: string;
      type: string;
      payload_json: string;
      created_at: string;
      thread_name: string;
      runtime: string;
      source_variant: string | null;
      workdir: string;
    }>;
    for (const r of rows) {
      let text: string;
      try {
        const p = JSON.parse(r.payload_json) as Record<string, unknown>;
        text =
          (typeof p.text === "string" && p.text) ||
          (typeof p.delta === "string" && p.delta) ||
          (typeof p.message === "string" && p.message) ||
          (typeof p.command === "string" && p.command) ||
          "";
      } catch {
        continue;
      }
      if (!text.toLowerCase().includes(query.toLowerCase())) continue;
      pushHit({
        thread_id: r.thread_id,
        thread_name: r.thread_name,
        runtime: r.runtime as RuntimeId,
        source_variant: r.source_variant,
        workdir: r.workdir,
        role: r.type === "user" ? "user" : r.type === "tool" ? "tool" : "assistant",
        kind:
          r.type === "thinking"
            ? "thinking"
            : r.type === "error"
              ? "error"
              : r.type === "tool"
                ? "tool_use"
                : "text",
        snippet: makeSnippet(text, query),
        timestamp: r.created_at,
        raw_offset: r.seq,
      });
    }
  }

  return { query, hits };
}

/** Convert managed `ThreadEvent`s into the shared `CanonicalSessionEvent` shape. */
export function managedEventsToCanonical(events: ThreadEvent[]): CanonicalSessionEvent[] {
  const out: CanonicalSessionEvent[] = [];
  for (const ev of events) {
    const chunk =
      typeof ev.payload.text === "string"
        ? ev.payload.text
        : typeof ev.payload.delta === "string"
          ? ev.payload.delta
          : typeof ev.payload.message === "string"
            ? ev.payload.message
            : "";

    if (ev.type === "text" || ev.type === "thinking") {
      if (!chunk) continue;
      const prev = out[out.length - 1];
      if (prev && prev.kind === ev.type && prev.run_id === ev.run_id) {
        prev.text += chunk;
      } else {
        out.push({
          id: `ev-${ev.seq}`,
          source: "managed",
          role: "assistant",
          kind: ev.type,
          text: chunk,
          timestamp: ev.created_at,
          seq: ev.seq,
          run_id: ev.run_id,
        });
      }
      continue;
    }

    if (ev.type === "user") {
      out.push({
        id: `ev-${ev.seq}`,
        source: "managed",
        role: "user",
        kind: "user",
        text: chunk,
        timestamp: ev.created_at,
        seq: ev.seq,
        run_id: ev.run_id,
      });
      continue;
    }

    if (ev.type === "tool") {
      const toolName =
        (typeof ev.payload.tool === "string" && ev.payload.tool) ||
        (typeof ev.payload.name === "string" && ev.payload.name) ||
        "tool";
      const toolInput =
        typeof ev.payload.command === "string"
          ? ev.payload.command
          : ev.payload.input !== undefined
            ? typeof ev.payload.input === "string"
              ? ev.payload.input
              : JSON.stringify(ev.payload.input)
            : null;
      out.push({
        id: `ev-${ev.seq}`,
        source: "managed",
        role: "assistant",
        kind: "tool_use",
        text: chunk,
        tool_name: toolName,
        tool_input: toolInput,
        timestamp: ev.created_at,
        seq: ev.seq,
        run_id: ev.run_id,
      });
      continue;
    }

    if (ev.type === "error") {
      out.push({
        id: `ev-${ev.seq}`,
        source: "managed",
        role: "system",
        kind: "error",
        text: chunk || JSON.stringify(ev.payload),
        is_error: true,
        timestamp: ev.created_at,
        seq: ev.seq,
        run_id: ev.run_id,
      });
    }
  }
  return out;
}

/** Convert external `TranscriptItem`s into the shared `CanonicalSessionEvent` shape. */
export function transcriptItemsToCanonical(items: TranscriptItem[]): CanonicalSessionEvent[] {
  return items.map((it) => ({
    id: it.id,
    source: "transcript",
    role: it.role,
    kind: it.role === "user" && it.kind === "text" ? "user" : it.kind,
    text: it.text,
    ...(it.tool_name !== undefined ? { tool_name: it.tool_name } : {}),
    ...(it.tool_input !== undefined ? { tool_input: it.tool_input } : {}),
    ...(it.is_error !== undefined ? { is_error: it.is_error } : {}),
    timestamp: it.timestamp,
    raw_offset: it.raw_offset,
  }));
}

/**
 * Render any managed or external thread into clean, token-efficient Markdown
 * suitable for cross-agent handoff, PR notes, or archiving.
 */
export function exportThreadAsMarkdown(
  db: DB,
  thread: AgentThread,
  opts: { includeTools?: boolean; includeThinking?: boolean; limit?: number } = {},
): ThreadExportResponse {
  const includeTools = opts.includeTools !== false;
  const includeThinking = opts.includeThinking === true;
  const limit = Math.max(1, Math.min(opts.limit ?? 300, 1000));

  let canonical: CanonicalSessionEvent[];
  if (thread.transcript_path) {
    const res = readTranscript(
      {
        thread_id: thread.id,
        runtime: thread.runtime,
        transcript_path: thread.transcript_path,
      },
      { cursor: 0, limit },
    );
    canonical = transcriptItemsToCanonical(res.items);
  } else {
    const events = listThreadEvents(db, thread.id, 0, limit * 2);
    canonical = managedEventsToCanonical(events).slice(-limit);
  }

  const lines: string[] = [
    `# ${thread.name}`,
    "",
    `- **Runtime**: \`${thread.source_variant || thread.runtime}\``,
    `- **Workdir**: \`${thread.workdir}\``,
    ...(thread.worktree_branch ? [`- **Branch**: \`${thread.worktree_branch}\``] : []),
    `- **Thread ID**: \`${thread.id}\``,
    `- **Exported**: ${nowIso()}`,
    "",
    "---",
    "",
  ];

  let exportedCount = 0;
  for (const ev of canonical) {
    if (ev.kind === "thinking" && !includeThinking) continue;
    if ((ev.kind === "tool_use" || ev.kind === "tool_result") && !includeTools) continue;

    if (ev.kind === "user") {
      if (!ev.text.trim()) continue;
      lines.push(`## User`, "", ev.text.trim(), "");
      exportedCount++;
    } else if (ev.kind === "text") {
      if (!ev.text.trim()) continue;
      lines.push(`## Assistant`, "", ev.text.trim(), "");
      exportedCount++;
    } else if (ev.kind === "summary") {
      if (!ev.text.trim()) continue;
      lines.push(`> **Summary**: ${ev.text.trim()}`, "");
      exportedCount++;
    } else if (ev.kind === "thinking") {
      if (!ev.text.trim()) continue;
      lines.push(`<details><summary>Thinking</summary>`, "", ev.text.trim(), "", `</details>`, "");
      exportedCount++;
    } else if (ev.kind === "tool_use") {
      const label = ev.tool_name || "tool";
      const body = (ev.tool_input || ev.text || "").trim().slice(0, 1500);
      lines.push(
        `<details><summary>Tool: ${label}</summary>`,
        "",
        "```",
        body || "(no arguments)",
        "```",
        "",
        `</details>`,
        "",
      );
      exportedCount++;
    } else if (ev.kind === "tool_result") {
      const status = ev.is_error ? "Tool Error" : "Tool Result";
      const body = ev.text.trim().slice(0, 1500);
      if (!body) continue;
      lines.push(
        `<details><summary>${status}</summary>`,
        "",
        "```",
        body,
        "```",
        "",
        `</details>`,
        "",
      );
      exportedCount++;
    } else if (ev.kind === "error") {
      if (!ev.text.trim()) continue;
      lines.push(`> **Error**: ${ev.text.trim()}`, "");
      exportedCount++;
    }
  }

  return {
    thread_id: thread.id,
    title: thread.name,
    runtime: thread.runtime,
    format: "markdown",
    markdown: lines.join("\n").trimEnd() + "\n",
    item_count: exportedCount,
  };
}
