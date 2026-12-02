import { closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs";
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
        const probe = Buffer.alloc(Math.min(64 * 1024, size - start));
        readSync(fd, probe, 0, probe.length, start);
        const nl = probe.indexOf(0x0a);
        if (nl >= 0) start = start + nl + 1;
        else start = size;
      }
    }
    const readLen = Math.min(size - start, MAX_READ_CHUNK);
    if (readLen <= 0) return { lines: [], endOffset: start, hasMoreBefore };
    const buf = Buffer.alloc(readLen);
    readSync(fd, buf, 0, readLen, start);

    const lines: TailLine[] = [];
    let lineStart = 0;
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] !== 0x0a) continue;
      if (i > lineStart) {
        lines.push({
          text: buf.toString("utf8", lineStart, i).replace(/\r$/, ""),
          offset: start + lineStart,
          // Byte-precise end (i + 1 covers the \n; any \r lives inside the
          // line range), so multi-byte UTF-8 never skews the next cursor.
          nextOffset: start + i + 1,
        });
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
    const c = obj.content ?? obj.text ?? obj.message ?? obj.prompt ?? obj.query;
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
    const text = extractText().trim();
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
  if (!input.transcript_path || !existsSync(input.transcript_path)) return base;
  let tail: TailResult;
  try {
    tail = readLinesFrom(input.transcript_path, opts.cursor ?? 0);
  } catch {
    return { ...base, available: true };
  }
  const parser = parserForRuntime(input.runtime);
  const limit = Math.max(1, Math.min(opts.limit ?? 400, 1000));
  const items: TranscriptItem[] = [];
  let nextCursor = tail.endOffset;
  for (const line of tail.lines) {
    const mapped = parser(line.text, line.offset);
    if (mapped.length === 0) {
      // Even unparsed lines advance the cursor: their bytes are consumed.
      nextCursor = line.nextOffset;
      continue;
    }
    for (const it of mapped) {
      if (items.length >= limit) return { ...base, available: true, items, next_cursor: nextCursor, has_more_before: tail.hasMoreBefore };
      items.push(it);
    }
    nextCursor = line.nextOffset;
  }
  return { ...base, available: true, items, next_cursor: nextCursor, has_more_before: tail.hasMoreBefore };
}
