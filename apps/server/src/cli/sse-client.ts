// Minimal SSE-over-fetch client shared by the thin `attach` / `wrap` CLIs.
// It buffers across arbitrary network chunk boundaries, ignores comments and
// non-data fields, and reconnects with capped exponential backoff so a
// transient daemon restart never silently ends a terminal session.

export interface SseStreamOptions {
  url: string;
  signal: AbortSignal;
  onEvent: (envelope: unknown) => void;
  fetchImpl?: typeof fetch;
  onStatus?: (status: "connected" | "reconnecting") => void;
  initialRetryMs?: number;
  maxRetryMs?: number;
}

export interface SseStreamHandle {
  stop(): void;
  done: Promise<void>;
}

export const DEFAULT_SSE_INITIAL_RETRY_MS = 500;
export const DEFAULT_SSE_MAX_RETRY_MS = 5_000;

// Return a feed function that buffers raw text chunks and emits one string per
// complete SSE frame (frames are separated by a blank line; multiple `data:`
// lines inside one frame join with \n per the SSE spec).
export function createSseParser(onData: (data: string) => void): (chunk: string) => void {
  const frameSeparator = /\r?\n\r?\n/;
  let buffer = "";
  return (chunk: string) => {
    buffer += chunk;
    if (!buffer.includes("\n")) return;
    let match = frameSeparator.exec(buffer);
    while (match) {
      const frame = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      const data = frame
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => (line.startsWith("data: ") ? line.slice(6) : line.slice(5)))
        .join("\n");
      if (data) {
        try {
          onData(data);
        } catch {
          // A broken consumer must never kill the stream loop.
        }
      }
      match = frameSeparator.exec(buffer);
    }
  };
}

export function startSseStream(opts: SseStreamOptions): SseStreamHandle {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const initialRetryMs = opts.initialRetryMs ?? DEFAULT_SSE_INITIAL_RETRY_MS;
  const maxRetryMs = opts.maxRetryMs ?? DEFAULT_SSE_MAX_RETRY_MS;
  const controller = new AbortController();
  const stop = () => controller.abort();
  if (opts.signal.aborted) {
    return { stop, done: Promise.resolve() };
  }
  opts.signal.addEventListener(
    "abort",
    () => controller.abort(),
    { once: true },
  );

  const done = (async () => {
    let attempt = 0;
    while (!controller.signal.aborted) {
      try {
        const res = await fetchImpl(opts.url, {
          signal: controller.signal,
          headers: { accept: "text/event-stream" },
        });
        if (!res.ok || !res.body) throw new Error(`sse status ${res.status}`);
        attempt = 0;
        opts.onStatus?.("connected");
        const reader = res.body.getReader();
        // Release the underlying connection the moment we stop, otherwise a
        // pending read can hold the stream (and the socket) open forever.
        const onAbort = () => {
          void reader.cancel().catch(() => {});
        };
        controller.signal.addEventListener("abort", onAbort, { once: true });
        if (controller.signal.aborted) onAbort();
        const decoder = new TextDecoder();
        const feed = createSseParser((data) => {
          try {
            opts.onEvent(JSON.parse(data) as unknown);
          } catch {
            // Skip frames that are not JSON envelopes.
          }
        });
        while (true) {
          const { done: readerDone, value } = await reader.read();
          if (readerDone) break;
          const chunk = decoder.decode(value, { stream: true });
          if (chunk) feed(chunk);
        }
      } catch {
        // Fall through to the reconnect backoff unless we are stopping.
      }
      if (controller.signal.aborted) break;
      attempt += 1;
      opts.onStatus?.("reconnecting");
      const delay = Math.min(maxRetryMs, initialRetryMs * 2 ** (attempt - 1));
      await sleepAbortable(delay, controller.signal);
    }
  })();

  return { stop, done };
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolveSleep) => {
    if (signal.aborted) {
      resolveSleep();
      return;
    }
    const timer = setTimeout(finish, ms);
    timer.unref?.();
    function finish(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolveSleep();
    }
    signal.addEventListener("abort", finish, { once: true });
  });
}
