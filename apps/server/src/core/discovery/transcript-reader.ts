import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import type {
  RuntimeId,
  ThreadTranscriptResponse,
  TranscriptItem,
  TranscriptItemKind,
  TranscriptRole,
} from "@conflux/shared";

/** First load reads only the recent tail so a 100MB transcript never blocks the loop. */
const INITIAL_TAIL_BYTES = 256 * 1024;
/** Upper bound of raw bytes consumed by a single incremental request. */
const MAX_READ_CHUNK = 2 * 1024 * 1024;

export interface TailLine {
  text: string;
  offset: number;
  /** Byte offset just past this line's terminating newline (covers any \r). */
  nextOffset: number;
}

export interface TailResult {
  lines: TailLine[];
  /** Byte offset just past the last returned complete line. */
  endOffset: number;
  hasMoreBefore: boolean;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Default small window for scanner head/tail metadata & turn-closure probes. */
const PROBE_WINDOW_BYTES = 16 * 1024;
/** Fallback tail window when the last JSONL line exceeds 16 KB (e.g. large tool output). */
const PROBE_TAIL_FALLBACK_BYTES = 64 * 1024;

/**
 * Read up to `maxLines` complete lines from the beginning of a file within
 * `maxBytes`. Used by scanners to extract head-anchored metadata (e.g. Codex
 * `session_meta`, initial user prompt titles) without scanning the whole file.
 */
export function readHeadLines(
  path: string,
  maxBytes = PROBE_WINDOW_BYTES,
  maxLines = 60,
): string[] {
  let fd: number | -1;
  try {
    fd = openSync(path, "r");
  } catch {
    return [];
  }
  try {
    const size = fstatSync(fd).size;
    if (size <= 0) return [];
    const len = Math.min(size, maxBytes);
    const buf = Buffer.allocUnsafe(len);
    const bytesRead = readSync(fd, buf, 0, len, 0);
    if (bytesRead <= 0) return [];
    const slice = bytesRead === len ? buf : buf.subarray(0, bytesRead);
    const lines: string[] = [];
    let lineStart = 0;
    for (let i = 0; i < slice.length && lines.length < maxLines; i++) {
      if (slice[i] !== 0x0a) continue;
      if (i > lineStart) {
        const end = slice[i - 1] === 0x0d ? i - 1 : i;
        if (end > lineStart) {
          lines.push(slice.toString("utf8", lineStart, end));
        }
      }
      lineStart = i + 1;
    }
    // If the entire file fit inside `maxBytes` and lacks a trailing newline,
    // still include that complete final line.
    if (bytesRead === size && lineStart < slice.length && lines.length < maxLines) {
      const end = slice[slice.length - 1] === 0x0d ? slice.length - 1 : slice.length;
      if (end > lineStart) {
        lines.push(slice.toString("utf8", lineStart, end));
      }
    }
    return lines;
  } catch {
    return [];
  } finally {
    closeSync(fd);
  }
}

/**
 * Read up to `maxLines` complete trailing lines from a JSONL file using a small
 * tail read (`maxBytes`, with a 64 KB fallback for oversized trailing records).
 * Scanning backwards for `\n` avoids decoding or splitting earlier buffer bytes.
 */
export function readTailLines(
  path: string,
  maxBytes = PROBE_WINDOW_BYTES,
  maxLines = 40,
): { lines: string[]; fullFile: boolean } {
  let fd: number | -1;
  try {
    fd = openSync(path, "r");
  } catch {
    return { lines: [], fullFile: false };
  }
  try {
    const size = fstatSync(fd).size;
    if (size <= 0) return { lines: [], fullFile: true };

    const readWindow = (windowBytes: number): { lines: string[]; fullFile: boolean } => {
      const len = Math.min(size, windowBytes);
      const start = size - len;
      const fullFile = start === 0;
      const buf = Buffer.allocUnsafe(len);
      const bytesRead = readSync(fd, buf, 0, len, start);
      if (bytesRead <= 0) return { lines: [], fullFile };
      const slice = bytesRead === len ? buf : buf.subarray(0, bytesRead);

      // Ignore a trailing partial line (mid-append without '\n') unless the
      // file contains no newline at all (single-line file).
      const lastNl = slice.lastIndexOf(0x0a);
      if (lastNl < 0) {
        if (!fullFile) return { lines: [], fullFile: false };
        const end = slice[slice.length - 1] === 0x0d ? slice.length - 1 : slice.length;
        const text = end > 0 ? slice.toString("utf8", 0, end) : "";
        return { lines: text ? [text] : [], fullFile: true };
      }

      const collected: string[] = [];
      let endIdx = lastNl;
      let reachedStart = false;
      while (collected.length < maxLines && endIdx > 0) {
        const prevNl = slice.lastIndexOf(0x0a, endIdx - 1);
        const lineStart = prevNl < 0 ? 0 : prevNl + 1;
        // When we started mid-file, drop the first fragment because it may
        // begin in the middle of a JSON record.
        if (prevNl < 0 && !fullFile) break;
        const trimEnd = endIdx > lineStart && slice[endIdx - 1] === 0x0d ? endIdx - 1 : endIdx;
        if (trimEnd > lineStart) {
          collected.push(slice.toString("utf8", lineStart, trimEnd));
        }
        if (prevNl < 0) {
          reachedStart = true;
          break;
        }
        endIdx = prevNl;
      }
      if (endIdx === 0 && fullFile) reachedStart = true;
      collected.reverse();
      return { lines: collected, fullFile: fullFile && reachedStart };
    };

    const first = readWindow(maxBytes);
    if (first.lines.length > 0 || first.fullFile || size <= PROBE_TAIL_FALLBACK_BYTES) {
      if (first.lines.length > 0 || first.fullFile) return first;
    }
    return readWindow(Math.max(maxBytes * 4, PROBE_TAIL_FALLBACK_BYTES));
  } catch {
    return { lines: [], fullFile: false };
  } finally {
    closeSync(fd);
  }
}

/**
 * Byte-accurate incremental JSONL reader. Splits the raw buffer on `\n` so the
 * returned offsets stay valid even for multi-byte UTF-8 content. A trailing
 * partial line (writer mid-append) is left unparsed and the cursor stops right
 * before it, so the next poll re-reads it once complete.
 */
export function readLinesFrom(path: string, cursor = 0): TailResult {
  let fd: number | -1;
  try {
    fd = openSync(path, "r");
  } catch {
    return { lines: [], endOffset: 0, hasMoreBefore: false };
  }
  try {
    const size = fstatSync(fd).size;
    if (size === 0) return { lines: [], endOffset: 0, hasMoreBefore: false };
    let start = cursor;
    let hasMoreBefore = false;
    if (!Number.isFinite(start) || start <= 0 || start > size) {
      // No (or stale) cursor: start from the tail. A cursor beyond the current
      // size means the file was rotated/truncated, so re-tail as well.
      start = Math.max(0, size - INITIAL_TAIL_BYTES);
      hasMoreBefore = start > 0;
      if (start > 0) {
        // Avoid slicing a record in half: advance to the first newline.
        const probeLen = Math.min(64 * 1024, size - start);
        const probe = Buffer.allocUnsafe(probeLen);
        const probeRead = readSync(fd, probe, 0, probeLen, start);
        const nl = probe.subarray(0, probeRead).indexOf(0x0a);
        if (nl >= 0) start = start + nl + 1;
        else start = size;
      }
    }
    const readLen = Math.min(size - start, MAX_READ_CHUNK);
    if (readLen <= 0) return { lines: [], endOffset: start, hasMoreBefore };
    const buf = Buffer.allocUnsafe(readLen);
    const bytesRead = readSync(fd, buf, 0, readLen, start);
    const slice = bytesRead === readLen ? buf : buf.subarray(0, bytesRead);

    const lines: TailLine[] = [];
    let lineStart = 0;
    for (let i = 0; i < slice.length; i++) {
      if (slice[i] !== 0x0a) continue;
      if (i > lineStart) {
        const end = slice[i - 1] === 0x0d ? i - 1 : i;
        if (end > lineStart) {
          lines.push({
            text: slice.toString("utf8", lineStart, end),
            offset: start + lineStart,
            // Byte-precise end (i + 1 covers the \n; any \r lives inside the
            // line range), so multi-byte UTF-8 never skews the next cursor.
            nextOffset: start + i + 1,
          });
        }
      }
      lineStart = i + 1;
    }
    // A trailing segment without \n is a writer mid-append: leave the cursor
    // at its start so the next incremental read re-reads it once complete.
    const endOffset = start + lineStart;
    if (cursor > 0 && start + readLen < size) hasMoreBefore = false;
    return { lines, endOffset, hasMoreBefore };
  } finally {
    closeSync(fd);
  }
}

function asContentBlocks(content: unknown): Record<string, unknown>[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (Array.isArray(content)) return content.filter(isRecord);
  return [];
}

function blockText(block: Record<string, unknown>): string {
  if (typeof block.text === "string") return block.text;
  if (Array.isArray(block.content)) {
    return block.content
      .filter(isRecord)
      .map((p) => (typeof p.text === "string" ? p.text : ""))
      .join("");
  }
  if (typeof block.content === "string") return block.content;
  return "";
}

function ts(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function item(
  partial: {
    role: TranscriptRole;
    kind: TranscriptItemKind;
    text: string;
    tool_name?: string | null;
    tool_input?: string | null;
    is_error?: boolean;
    timestamp: string;
  },
  offset: number,
  subIdx?: number,
): TranscriptItem {
  return {
    // One line can yield several blocks (thinking + tool_use + text); the
    // sub-index keeps ids unique for list-keyed rendering.
    id: `o${offset}${subIdx === undefined ? "" : `-${subIdx}`}`,
    raw_offset: offset,
    role: partial.role,
    kind: partial.kind,
    text: partial.text,
    ...(partial.tool_name !== undefined ? { tool_name: partial.tool_name } : {}),
    ...(partial.tool_input !== undefined ? { tool_input: partial.tool_input } : {}),
    ...(partial.is_error !== undefined ? { is_error: partial.is_error } : {}),
    timestamp: partial.timestamp,
  };
}

/** Claude Code `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl` line mapper. */
export function parseClaudeLine(line: string, offset: number): TranscriptItem[] {
  let obj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(line);
    if (!isRecord(parsed)) return [];
    obj = parsed;
  } catch {
    return [];
  }
  if (obj.type === "summary") {
    const text = typeof obj.summary === "string" ? obj.summary : "";
    return text ? [item({ role: "system", kind: "summary", text, timestamp: ts(obj.timestamp) }, offset)] : [];
  }
  const message = isRecord(obj.message) ? obj.message : null;
  if (obj.type === "user" && message) {
    if (obj.isMeta === true) return [];
    const blocks = asContentBlocks(message.content);
    const toolResults = blocks.filter((b) => b.type === "tool_result");
    if (toolResults.length > 0 && blocks.length === toolResults.length) {
      return toolResults.map((b, idx) =>
        item(
          {
            role: "tool",
            kind: "tool_result",
            text: blockText(b).slice(0, 8000),
            tool_name: typeof b.name === "string" ? b.name : null,
            is_error: b.is_error === true,
            timestamp: ts(obj.timestamp),
          },
          offset,
          idx,
        ),
      );
    }
    const text = blocks.map((b) => (b.type === "text" ? blockText(b) : "")).join("").trim();
    return text
      ? [item({ role: "user", kind: "text", text, timestamp: ts(obj.timestamp) }, offset)]
      : [];
  }
  if (obj.type === "assistant" && message) {
    const blocks = asContentBlocks(message.content);
    const out: TranscriptItem[] = [];
    let textBuf = "";
    for (const b of blocks) {
      if (b.type === "text" && typeof b.text === "string") {
        textBuf += b.text;
      } else if (b.type === "thinking") {
        const think = typeof b.thinking === "string" ? b.thinking : "";
        if (think) {
          out.push(
            item(
              { role: "assistant", kind: "thinking", text: think, timestamp: ts(obj.timestamp) },
              offset,
              out.length,
            ),
          );
        }
      } else if (b.type === "tool_use") {
        if (textBuf.trim()) {
          out.push(
            item(
              { role: "assistant", kind: "text", text: textBuf.trim(), timestamp: ts(obj.timestamp) },
              offset,
              out.length,
            ),
          );
          textBuf = "";
        }
        out.push(
          item(
            {
              role: "assistant",
              kind: "tool_use",
              text: "",
              tool_name: typeof b.name === "string" ? b.name : null,
              tool_input:
                b.input === undefined
                  ? null
                  : typeof b.input === "string"
                    ? b.input
                    : JSON.stringify(b.input).slice(0, 8000),
              timestamp: ts(obj.timestamp),
            },
            offset,
            out.length,
          ),
        );
      }
    }
    if (textBuf.trim()) {
      out.push(
        item(
          { role: "assistant", kind: "text", text: textBuf.trim(), timestamp: ts(obj.timestamp) },
          offset,
          out.length,
        ),
      );
    }
    return out;
  }
  return [];
}

/** Codex `sessions/YYYY/MM/DD/rollout-*.jsonl` line mapper. */
export function parseCodexLine(line: string, offset: number): TranscriptItem[] {
  let obj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(line);
    if (!isRecord(parsed)) return [];
    obj = parsed;
  } catch {
    return [];
  }
  const timestamp = ts(obj.timestamp);
  const payload = isRecord(obj.payload) ? obj.payload : {};

  if (obj.type === "event_msg") {
    const kind = payload.type;
    if (kind === "user_message") {
      const text = typeof payload.message === "string" ? payload.message : "";
      return text ? [item({ role: "user", kind: "text", text, timestamp }, offset)] : [];
    }
    if (kind === "agent_message") {
      const text = typeof payload.message === "string" ? payload.message : "";
      return text ? [item({ role: "assistant", kind: "text", text, timestamp }, offset)] : [];
    }
    if (kind === "agent_reasoning") {
      const text =
        typeof payload.text === "string"
          ? payload.text
          : typeof payload.message === "string"
            ? payload.message
            : "";
      return text
        ? [item({ role: "assistant", kind: "thinking", text, timestamp }, offset)]
        : [];
    }
    return [];
  }

  if (obj.type === "response_item") {
    const kind = payload.type;
    if (kind === "function_call" || kind === "local_shell_call" || kind === "custom_tool_call") {
      return [
        item(
          {
            role: "assistant",
            kind: "tool_use",
            text: "",
            tool_name: typeof payload.name === "string" ? payload.name : kind,
            tool_input:
              typeof payload.arguments === "string"
                ? payload.arguments.slice(0, 8000)
                : payload.input === undefined
                  ? null
                  : JSON.stringify(payload.input).slice(0, 8000),
            timestamp,
          },
          offset,
        ),
      ];
    }
    if (
      kind === "function_call_output" ||
      kind === "local_shell_call_output" ||
      kind === "custom_tool_call_output"
    ) {
      const text =
        typeof payload.output === "string"
          ? payload.output
          : payload.output === undefined
            ? ""
            : JSON.stringify(payload.output);
      return [
        item({ role: "tool", kind: "tool_result", text: text.slice(0, 8000), timestamp }, offset),
      ];
    }
    if (kind === "message") {
      const role = payload.role === "user" ? "user" : "assistant";
      const parts = Array.isArray(payload.content) ? payload.content.filter(isRecord) : [];
      const text = parts.map((p) => (typeof p.text === "string" ? p.text : "")).join("").trim();
      return text ? [item({ role, kind: "text", text, timestamp }, offset)] : [];
    }
  }
  return [];
}

/** Strip Antigravity CLI's `<USER_REQUEST>...</USER_REQUEST>` envelope when present. */
export function extractAgyUserText(raw: string): string {
  const match = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  if (match && match[1].trim()) return match[1].trim();
  return raw.trim();
}

/** Antigravity `brain/<id>/.system_generated/logs/transcript.jsonl` tolerant mapper. */
export function parseAgyLine(line: string, offset: number): TranscriptItem[] {
  let obj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(line);
    if (!isRecord(parsed)) return [];
    obj = parsed;
  } catch {
    return [];
  }
  const timestamp =
    ts(obj.timestamp) || ts(obj.time) || ts(obj.created_at) || ts(obj.createdAt);
  const truncationNote = isRecord(obj.truncated_fields)
    ? `（部分字段过长已截断：${Object.keys(obj.truncated_fields).join(", ")}）`
    : "";

  const rawType = typeof obj.type === "string" ? obj.type.toUpperCase() : "";

  // Native Antigravity CLI/IDE step schema (`USER_INPUT`, `PLANNER_RESPONSE`, `GENERIC`).
  if (rawType === "USER_INPUT") {
    const raw = typeof obj.content === "string" ? obj.content : "";
    const text = extractAgyUserText(raw);
    return text
      ? [item({ role: "user", kind: "text", text: text + truncationNote, timestamp }, offset)]
      : [];
  }
  if (rawType === "PLANNER_RESPONSE") {
    const out: TranscriptItem[] = [];
    if (typeof obj.thinking === "string" && obj.thinking.trim()) {
      out.push(
        item(
          { role: "assistant", kind: "thinking", text: obj.thinking.trim(), timestamp },
          offset,
          out.length,
        ),
      );
    }
    if (Array.isArray(obj.tool_calls)) {
      for (const tc of obj.tool_calls) {
        if (!isRecord(tc)) continue;
        const toolName = typeof tc.name === "string" ? tc.name : null;
        if (!toolName) continue;
        const args = tc.args ?? tc.arguments ?? tc.input;
        out.push(
          item(
            {
              role: "assistant",
              kind: "tool_use",
              text: "",
              tool_name: toolName,
              tool_input:
                args === undefined
                  ? null
                  : typeof args === "string"
                    ? args.slice(0, 8000)
                    : JSON.stringify(args).slice(0, 8000),
              timestamp,
            },
            offset,
            out.length,
          ),
        );
      }
    }
    const resp =
      typeof obj.response === "string"
        ? obj.response.trim()
        : typeof obj.content === "string"
          ? obj.content.trim()
          : "";
    if (resp) {
      out.push(
        item(
          { role: "assistant", kind: "text", text: resp + truncationNote, timestamp },
          offset,
          out.length,
        ),
      );
    }
    return out;
  }
  if (rawType === "GENERIC" && String(obj.source ?? "").toUpperCase() === "MODEL") {
    const text = typeof obj.content === "string" ? obj.content.trim().slice(0, 8000) : "";
    return text
      ? [
          item(
            {
              role: "tool",
              kind: "tool_result",
              text: text + truncationNote,
              is_error: String(obj.status ?? "").toUpperCase() === "ERROR",
              timestamp,
            },
            offset,
          ),
        ]
      : [];
  }

  const fn = isRecord(obj.function) ? obj.function : null;
  const name =
    typeof obj.name === "string"
      ? obj.name
      : typeof obj.tool_name === "string"
        ? obj.tool_name
        : fn && typeof fn.name === "string"
          ? fn.name
          : null;
  const rawInput =
    obj.input ?? obj.arguments ?? obj.parameters ?? (fn ? fn.arguments : undefined);

  const kindHint = String(
    obj.kind ?? obj.type ?? obj.role ?? obj.event ?? obj.sender ?? "",
  ).toLowerCase();

  if (name && /tool|function/.test(kindHint)) {
    if (/result|response|output/.test(kindHint)) {
      const out = obj.output ?? obj.result ?? obj.response ?? "";
      const text = (typeof out === "string" ? out : JSON.stringify(out)).slice(0, 8000);
      return [item({ role: "tool", kind: "tool_result", text, timestamp }, offset)];
    }
    return [
      item(
        {
          role: "assistant",
          kind: "tool_use",
          text: "",
          tool_name: name,
          tool_input:
            rawInput === undefined
              ? null
              : typeof rawInput === "string"
                ? rawInput.slice(0, 8000)
                : JSON.stringify(rawInput).slice(0, 8000),
          timestamp,
        },
        offset,
      ),
    ];
  }

  const extractText = (): string => {
    const c = obj.content ?? obj.text ?? obj.message ?? obj.prompt ?? obj.query ?? obj.response;
    if (typeof c === "string") return c;
    if (Array.isArray(c)) {
      return c
        .filter(isRecord)
        .map((p) => (typeof p.text === "string" ? p.text : ""))
        .join("");
    }
    return "";
  };

  if (/user|human|prompt/.test(kindHint)) {
    const text = extractAgyUserText(extractText());
    return text
      ? [item({ role: "user", kind: "text", text: text + truncationNote, timestamp }, offset)]
      : [];
  }
  if (/assistant|model|agent|response|answer/.test(kindHint)) {
    const text = extractText().trim();
    return text
      ? [item({ role: "assistant", kind: "text", text: text + truncationNote, timestamp }, offset)]
      : [];
  }
  return [];
}

export type TranscriptLineParser = (line: string, offset: number) => TranscriptItem[];

export function parserForRuntime(runtime: RuntimeId): TranscriptLineParser {
  switch (runtime) {
    case "claude":
      return parseClaudeLine;
    case "codex":
      return parseCodexLine;
    default:
      return parseAgyLine;
  }
}

/**
 * Read complete JSONL lines strictly before `beforeOffset` within a bounded
 * backward window (`maxBytes`, default 256 KB). Aligns the start to the next
 * newline whenever `start > 0` so partial records are never split.
 */
export function readLinesBefore(
  path: string,
  beforeOffset: number,
  maxBytes = INITIAL_TAIL_BYTES,
): { lines: TailLine[]; startOffset: number; hasMoreBefore: boolean } {
  if (!Number.isFinite(beforeOffset) || beforeOffset <= 0) {
    return { lines: [], startOffset: 0, hasMoreBefore: false };
  }
  let fd: number | -1;
  try {
    fd = openSync(path, "r");
  } catch {
    return { lines: [], startOffset: 0, hasMoreBefore: false };
  }
  try {
    const size = fstatSync(fd).size;
    const end = Math.min(size, Math.floor(beforeOffset));
    if (end <= 0) return { lines: [], startOffset: 0, hasMoreBefore: false };
    let start = Math.max(0, end - maxBytes);
    const hasMoreBefore = start > 0;
    if (start > 0) {
      const probeLen = Math.min(64 * 1024, end - start);
      const probe = Buffer.allocUnsafe(probeLen);
      const probeRead = readSync(fd, probe, 0, probeLen, start);
      const nl = probe.subarray(0, probeRead).indexOf(0x0a);
      if (nl >= 0) start = start + nl + 1;
      else start = end;
    }
    const readLen = end - start;
    if (readLen <= 0) return { lines: [], startOffset: start, hasMoreBefore };
    const buf = Buffer.allocUnsafe(readLen);
    const bytesRead = readSync(fd, buf, 0, readLen, start);
    const slice = bytesRead === readLen ? buf : buf.subarray(0, bytesRead);
    const lines: TailLine[] = [];
    let lineStart = 0;
    for (let i = 0; i < slice.length; i++) {
      if (slice[i] !== 0x0a) continue;
      if (i > lineStart) {
        const lineEnd = slice[i - 1] === 0x0d ? i - 1 : i;
        if (lineEnd > lineStart) {
          lines.push({
            text: slice.toString("utf8", lineStart, lineEnd),
            offset: start + lineStart,
            nextOffset: start + i + 1,
          });
        }
      }
      lineStart = i + 1;
    }
    return { lines, startOffset: start, hasMoreBefore };
  } finally {
    closeSync(fd);
  }
}

interface CachedTranscriptTail {
  size: number;
  mtimeMs: number;
  items: TranscriptItem[];
  next_cursor: number;
  has_more_before: boolean;
  oldest_offset?: number;
}

const MAX_TRANSCRIPT_CACHE_ENTRIES = 64;
const transcriptTailCache = new Map<string, CachedTranscriptTail>();

/** Clear the in-process transcript tail cache (useful for tests). */
export function clearTranscriptCache(): void {
  transcriptTailCache.clear();
}

/**
 * Incremental transcript read for one thread. `cursor` is the byte offset
 * previously returned in `next_cursor`; omit it for a tail-first load.
 */
export function readTranscript(
  input: {
    thread_id: string;
    runtime: RuntimeId;
    transcript_path: string | null;
  },
  opts: { cursor?: number; limit?: number } = {},
): ThreadTranscriptResponse {
  const base: ThreadTranscriptResponse = {
    thread_id: input.thread_id,
    runtime: input.runtime,
    available: false,
    items: [],
    next_cursor: 0,
    has_more_before: false,
  };
  if (!input.transcript_path) return base;
  let stat: { size: number; mtimeMs: number };
  try {
    const s = statSync(input.transcript_path);
    stat = { size: s.size, mtimeMs: s.mtimeMs };
  } catch {
    return base;
  }

  const cursor = opts.cursor ?? 0;
  const limit = Math.max(1, Math.min(opts.limit ?? 400, 1000));

  // Fast path 1: incremental poll with no newly appended bytes skips open/read/parse.
  if (Number.isFinite(cursor) && cursor > 0 && cursor === stat.size) {
    return {
      ...base,
      available: true,
      items: [],
      next_cursor: cursor,
      has_more_before: false,
    };
  }

  // Fast path 2: tail-first load (`cursor <= 0`) on an unchanged file hits the
  // bounded (size, mtimeMs)-validated LRU cache instead of re-parsing 256 KB JSONL.
  const useCache = !Number.isFinite(cursor) || cursor <= 0;
  const cacheKey = useCache ? `${input.transcript_path}\0${input.runtime}\0${limit}` : "";
  if (useCache) {
    const cached = transcriptTailCache.get(cacheKey);
    if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
      // Refresh LRU recency.
      transcriptTailCache.delete(cacheKey);
      transcriptTailCache.set(cacheKey, cached);
      return {
        thread_id: input.thread_id,
        runtime: input.runtime,
        available: true,
        items: cached.items,
        next_cursor: cached.next_cursor,
        has_more_before: cached.has_more_before,
        ...(cached.oldest_offset !== undefined ? { oldest_offset: cached.oldest_offset } : {}),
      };
    }
  }

  let tail: TailResult;
  try {
    tail = readLinesFrom(input.transcript_path, cursor);
  } catch {
    return { ...base, available: true };
  }
  const parser = parserForRuntime(input.runtime);
  let items: TranscriptItem[] = [];
  let nextCursor = tail.endOffset;
  let hasMoreBefore = tail.hasMoreBefore;

  if (useCache) {
    // Initial tail-first load (`cursor <= 0`): parse the full tail window and
    // keep the NEWEST `limit` items (bottom-up), never truncating EOF messages.
    const allItems: TranscriptItem[] = [];
    for (const line of tail.lines) {
      const mapped = parser(line.text, line.offset);
      for (const it of mapped) allItems.push(it);
    }
    if (allItems.length > limit) {
      items = allItems.slice(allItems.length - limit);
      hasMoreBefore = true;
    } else {
      items = allItems;
    }
    nextCursor = tail.endOffset;
  } else {
    // Incremental forward poll (`cursor > 0`): consume in order up to `limit`.
    let hitLimit = false;
    for (const line of tail.lines) {
      const mapped = parser(line.text, line.offset);
      if (mapped.length === 0) {
        // Even unparsed lines advance the cursor: their bytes are consumed.
        nextCursor = line.nextOffset;
        continue;
      }
      for (const it of mapped) {
        if (items.length >= limit) {
          hitLimit = true;
          break;
        }
        items.push(it);
      }
      if (hitLimit) break;
      nextCursor = line.nextOffset;
    }
  }

  const oldestOffset = items.length > 0 ? items[0].raw_offset : undefined;

  if (useCache) {
    if (transcriptTailCache.size >= MAX_TRANSCRIPT_CACHE_ENTRIES) {
      const oldestKey = transcriptTailCache.keys().next().value;
      if (oldestKey !== undefined) transcriptTailCache.delete(oldestKey);
    }
    transcriptTailCache.set(cacheKey, {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      items,
      next_cursor: nextCursor,
      has_more_before: hasMoreBefore,
      ...(oldestOffset !== undefined ? { oldest_offset: oldestOffset } : {}),
    });
  }

  return {
    ...base,
    available: true,
    items,
    next_cursor: nextCursor,
    has_more_before: hasMoreBefore,
    ...(oldestOffset !== undefined ? { oldest_offset: oldestOffset } : {}),
  };
}

/**
 * Backward pagination over an external JSONL transcript: returns up to `limit`
 * parsed items strictly preceding `beforeOffset` in chronological order, along
 * with the new `oldest_offset` and `has_more_before` flag.
 */
export function readTranscriptBefore(
  input: {
    thread_id: string;
    runtime: RuntimeId;
    transcript_path: string | null;
  },
  beforeOffset: number,
  opts: { limit?: number } = {},
): ThreadTranscriptResponse {
  const base: ThreadTranscriptResponse = {
    thread_id: input.thread_id,
    runtime: input.runtime,
    available: false,
    items: [],
    next_cursor: 0,
    has_more_before: false,
  };
  if (!input.transcript_path) return base;
  let size: number;
  try {
    size = statSync(input.transcript_path).size;
  } catch {
    return base;
  }
  const limit = Math.max(1, Math.min(opts.limit ?? 200, 1000));
  const parser = parserForRuntime(input.runtime);
  const collected: TranscriptItem[] = [];
  let cursorBefore = Math.min(size, Math.max(0, Math.floor(beforeOffset)));
  let hasMoreBefore = false;

  // Walk backward in up to 4 windows (1 MB max) until `limit` items are found
  // or BOF is reached, so dense metadata regions never return an empty page.
  for (let round = 0; round < 4 && cursorBefore > 0 && collected.length < limit; round++) {
    const chunk = readLinesBefore(input.transcript_path, cursorBefore, INITIAL_TAIL_BYTES);
    hasMoreBefore = chunk.hasMoreBefore;
    const chunkItems: TranscriptItem[] = [];
    for (const line of chunk.lines) {
      const mapped = parser(line.text, line.offset);
      for (const it of mapped) chunkItems.push(it);
    }
    if (chunkItems.length > 0) {
      collected.unshift(...chunkItems);
    }
    if (chunk.startOffset >= cursorBefore) {
      hasMoreBefore = false;
      break;
    }
    cursorBefore = chunk.startOffset;
  }

  let items = collected;
  if (items.length > limit) {
    items = items.slice(items.length - limit);
    hasMoreBefore = true;
  }
  const oldestOffset = items.length > 0 ? items[0].raw_offset : cursorBefore;
  return {
    ...base,
    available: true,
    items,
    next_cursor: size,
    has_more_before: hasMoreBefore && oldestOffset > 0,
    oldest_offset: oldestOffset,
  };
}
