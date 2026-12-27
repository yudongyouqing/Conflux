// `conflux attach <threadId>` — OpenCode-style thin interactive client that
// connects to a running Conflux daemon over loopback HTTP + SSE and works for
// every runtime (Codex / Claude / Antigravity) with zero hooks and zero MCP.

import { createInterface } from "node:readline";
import { startSseStream } from "./sse-client.js";

export interface AttachEventLine {
  text: string;
  newline: boolean;
}

const MAX_LINE_CHARS = 400;

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function oneLine(value: string): string {
  const flattened = value.replace(/\s+/g, " ").trim();
  return flattened.length > MAX_LINE_CHARS
    ? `${flattened.slice(0, MAX_LINE_CHARS)}…`
    : flattened;
}

// Project one persisted or ephemeral thread event onto a compact stdout line.
// Returns null for events the thin client deliberately hides (status noise,
// streamed tool output snapshots, empty frames).
export function formatAttachEventLine(ev: {
  type: string;
  payload?: Record<string, unknown>;
}): AttachEventLine | null {
  const p = ev.payload ?? {};
  switch (ev.type) {
    case "user": {
      const text = str(p.text);
      return text ? { text: `> ${oneLine(text)}`, newline: true } : null;
    }
    case "text": {
      if (p.phase === "delta") {
        const delta = typeof p.delta === "string" ? p.delta : "";
        return delta ? { text: delta, newline: false } : null;
      }
      const text = str(p.text);
      return text ? { text, newline: true } : null;
    }
    case "thinking": {
      const text = str(p.text);
      return text ? { text: `· ${oneLine(text)}`, newline: true } : null;
    }
    case "tool": {
      if (p.phase === "output_delta") return null;
      const name = str(p.tool) ?? str(p.name) ?? str(p.title);
      if (!name) return null;
      const state = str(p.status) ?? str(p.phase);
      return { text: `# ${name}${state ? ` · ${state}` : ""}`, newline: true };
    }
    case "error": {
      const message = str(p.message) ?? str(p.error) ?? str(p.text);
      return message ? { text: `! ${oneLine(message)}`, newline: true } : null;
    }
    case "approval": {
      const id = p.approvalId;
      if (typeof id !== "number" || !Number.isSafeInteger(id)) return null;
      if (p.phase === "requested") {
        const summary = str(p.command) ?? str(p.reason) ?? str(p.kind) ?? "approval";
        return {
          text: `? approval #${id}: ${oneLine(summary)} → /approve ${id} | /deny ${id}`,
          newline: true,
        };
      }
      return { text: `? approval #${id} · ${oneLine(str(p.phase) ?? "updated")}`, newline: true };
    }
    default:
      return null;
  }
}

export type AttachCommand =
  | { kind: "noop" }
  | { kind: "message"; text: string }
  | { kind: "stop" }
  | { kind: "quit" }
  | { kind: "approve"; approvalId: number }
  | { kind: "deny"; approvalId: number }
  | { kind: "unknown"; command: string };

// Parse one interactive input line into the command the attach loop executes.
export function parseAttachCommand(line: string): AttachCommand {
  const trimmed = line.trim();
  if (!trimmed) return { kind: "noop" };
  if (!trimmed.startsWith("/")) return { kind: "message", text: trimmed };
  const [command, ...rest] = trimmed.split(/\s+/);
  const lower = command.toLowerCase();
  if (lower === "/quit" || lower === "/detach") return { kind: "quit" };
  if (lower === "/stop") return { kind: "stop" };
  if (lower === "/approve" || lower === "/deny") {
    const id = Number(rest[0]);
    if (rest.length === 1 && Number.isSafeInteger(id) && id > 0) {
      return { kind: lower === "/approve" ? "approve" : "deny", approvalId: id };
    }
    return { kind: "unknown", command: trimmed };
  }
  return { kind: "unknown", command: trimmed };
}

export interface AttachSessionOptions {
  threadId: string;
  server: string;
  history?: boolean;
  historyLimit?: number;
  fetchImpl?: typeof fetch;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  signal?: AbortSignal;
}

interface ThreadLike {
  id: string;
  name?: string | null;
  runtime?: string | null;
}

interface EventLike {
  type: string;
  run_id?: number | string | null;
  payload?: Record<string, unknown>;
}

async function readJson<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

// Run one attach session until the user detaches (/quit, Ctrl+C, EOF) or the
// caller aborts. Detaching never stops or interrupts the daemon session.
export async function runAttachSession(opts: AttachSessionOptions): Promise<void> {
  const base = opts.server.replace(/\/+$/, "");
  const fetchImpl = opts.fetchImpl ?? fetch;
  const output = opts.output ?? process.stdout;
  const threadId = opts.threadId.trim();
  const write = (text: string, newline = true) => {
    output.write(newline ? `${text}\n` : text);
  };

  const detailRes = await fetchImpl(`${base}/threads/${encodeURIComponent(threadId)}`);
  if (detailRes.status === 404) {
    throw new Error(`thread not found: ${threadId}`);
  }
  if (!detailRes.ok) {
    throw new Error(`cannot reach Conflux daemon at ${base} (HTTP ${detailRes.status})`);
  }
  const detail = await readJson<{ thread?: ThreadLike }>(detailRes);
  const thread = detail.thread;
  if (!thread) throw new Error(`thread not found: ${threadId}`);
  write(
    `[Conflux] Attached to ${thread.name ?? thread.id} (${thread.runtime ?? "unknown"}) · /stop to interrupt · /quit to detach`,
  );

  if (opts.history !== false) {
    const limit = Math.max(1, Math.min(opts.historyLimit ?? 24, 200));
    const eventsRes = await fetchImpl(
      `${base}/threads/${encodeURIComponent(threadId)}/events?limit=${limit}`,
    );
    if (eventsRes.ok) {
      const data = await readJson<{ events?: EventLike[] }>(eventsRes);
      for (const ev of data.events ?? []) {
        const line = formatAttachEventLine(ev);
        if (line) write(line.text, line.newline);
      }
    }
  }

  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  if (opts.signal?.aborted) {
    controller.abort();
  } else {
    opts.signal?.addEventListener("abort", onOuterAbort, { once: true });
  }

  // Runs whose streamed deltas were already printed: their persisted text
  // events are duplicates and get skipped.
  const streamedRuns = new Set<string>();

  const dispatchCommand = async (command: AttachCommand): Promise<void> => {
    try {
      if (command.kind === "message") {
        const res = await fetchImpl(`${base}/threads/${encodeURIComponent(threadId)}/prompt`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ prompt: command.text }),
        });
        if (!res.ok) await reportError(res, "send failed");
        return;
      }
      if (command.kind === "stop") {
        const res = await fetchImpl(`${base}/threads/${encodeURIComponent(threadId)}/interrupt`, {
          method: "POST",
        });
        if (!res.ok) await reportError(res, "interrupt failed");
        return;
      }
      if (command.kind !== "approve" && command.kind !== "deny") return;
      const decision = command.kind === "approve" ? "accept" : "decline";
      const res = await fetchImpl(
        `${base}/threads/${encodeURIComponent(threadId)}/approvals/${encodeURIComponent(String(command.approvalId))}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ decision }),
        },
      );
      if (!res.ok) await reportError(res, `${decision} failed`);
    } catch (err) {
      write(`! ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  async function reportError(res: Response, fallback: string): Promise<void> {
    const body = (await res.json().catch(() => ({}))) as { message?: string; error?: string };
    write(`! ${body.message || body.error || fallback}`);
  }

  const sse = startSseStream({
    url: `${base}/live/events?thread_id=${encodeURIComponent(threadId)}`,
    signal: controller.signal,
    fetchImpl,
    onEvent: (envelope) => {
      const env = envelope as { type?: string; thread_id?: string; payload?: Record<string, unknown> };
      if (env?.type !== "thread.event" || env.thread_id !== threadId) return;
      const inner = env.payload?.event as EventLike | undefined;
      if (!inner || typeof inner !== "object") return;
      if (env.payload?.ephemeral === true && inner.type === "text") {
        const delta = inner.payload?.delta;
        if (inner.payload?.phase === "delta" && typeof delta === "string" && delta) {
          streamedRuns.add(String(inner.run_id ?? ""));
          write(delta, false);
          return;
        }
      }
      if (
        env.payload?.ephemeral !== true &&
        inner.type === "text" &&
        streamedRuns.has(String(inner.run_id ?? ""))
      ) {
        return;
      }
      const line = formatAttachEventLine(inner);
      if (line) write(line.text, line.newline);
    },
  });

  const rl = createInterface({ input: opts.input ?? process.stdin, crlfDelay: Infinity });
  const finished = new Promise<void>((resolveAttach) => {
    const finish = () => resolveAttach();
    rl.on("line", (rawLine: string) => {
      const command = parseAttachCommand(rawLine);
      if (command.kind === "noop") return;
      if (command.kind === "quit") {
        finish();
        return;
      }
      if (command.kind === "unknown") {
        write(`? unknown command: ${command.command} — /stop /approve <id> /deny <id> /quit`);
        return;
      }
      void dispatchCommand(command);
    });
    rl.on("close", finish);
    opts.signal?.addEventListener("abort", finish, { once: true });
  });

  await finished;
  controller.abort();
  rl.close();
  await sse.done.catch(() => {});
  opts.signal?.removeEventListener("abort", onOuterAbort);
  write("[Conflux] Detached. The session keeps running in the daemon.");
}
