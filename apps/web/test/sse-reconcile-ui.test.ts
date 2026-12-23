import { afterEach, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  AgentThread,
  ThreadDetailResponse,
  ThreadTranscriptResponse,
  TranscriptItem,
  WorkspaceTreeResponse,
} from "@conflux/shared";

// Bootstrap JSDOM before importing @testing-library/react
const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", {
  url: "http://localhost:3122/",
});
const g = globalThis as Record<string, unknown>;
g.window = dom.window;
g.document = dom.window.document;
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
g.HTMLElement = dom.window.HTMLElement;
g.Element = dom.window.Element;
g.Node = dom.window.Node;
g.Event = dom.window.Event;
g.CustomEvent = dom.window.CustomEvent;
g.MouseEvent = dom.window.MouseEvent;
g.KeyboardEvent = dom.window.KeyboardEvent;
g.localStorage = dom.window.localStorage;
g.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
g.IS_REACT_ACT_ENVIRONMENT = true;
if (!dom.window.HTMLElement.prototype.scrollIntoView) {
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
}
if (typeof dom.window.requestAnimationFrame !== "function") {
  g.requestAnimationFrame = ((cb: (time: number) => void) =>
    setTimeout(() => cb(0), 0)) as typeof requestAnimationFrame;
}

const { act, cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
const {
  applyLiveEventToCache,
  mergeTranscriptPage,
  reconcileThreadTranscripts,
  useLiveEvents,
} = await import("../src/use-live-events.ts");
const { dispatchLiveFrame, getLiveOverlaySnapshot } = await import("../src/live-overlay.ts");
const { AgentWorkbench } = await import("../src/components/AgentWorkbench.tsx");

const originalFetch = globalThis.fetch;
const originalEventSource = globalThis.EventSource;

function makeQc(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 } } });
}

function item(id: string, rawOffset: number, text = id): TranscriptItem {
  return {
    id,
    role: rawOffset % 2 === 0 ? "assistant" : "user",
    kind: "text",
    text,
    timestamp: `2026-12-20T10:00:${String(rawOffset % 60).padStart(2, "0")}Z`,
    raw_offset: rawOffset,
  };
}

function transcript(overrides: Partial<ThreadTranscriptResponse> = {}): ThreadTranscriptResponse {
  return {
    thread_id: "t1",
    runtime: "claude",
    available: true,
    // Mirrors a reader who prepended an older page: history + tail window.
    items: [item("o10", 10), item("o120", 120), item("o250", 250)],
    next_cursor: 300,
    has_more_before: true,
    oldest_offset: 10,
    ...overrides,
  };
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function deltaEvent(threadId: string, items: TranscriptItem[], nextCursor: number) {
  return applyLiveEventToCache(
    qcRef!,
    {
      id: 1,
      type: "transcript.delta",
      thread_id: threadId,
      ts: "2026-12-20T10:00:00Z",
      payload: { items, next_cursor: nextCursor },
    },
    () => {},
  );
}

// Shared client handle so the deltaEvent helper stays a one-liner in tests.
let qcRef: QueryClient | null = null;

beforeEach(() => {
  dom.window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  qcRef = null;
  globalThis.fetch = originalFetch;
  globalThis.EventSource = originalEventSource;
});

describe("transcript.delta monotonic cursor merge", () => {
  it("merges forward deltas, dedupes by id, and never regresses the cursor", () => {
    const qc = makeQc();
    qcRef = qc;
    const key = ["thread-transcript", "t1"] as const;
    qc.setQueryData(key, transcript());

    // Forward delta appends.
    deltaEvent("t1", [item("o350", 350)], 400);
    let data = qc.getQueryData<ThreadTranscriptResponse>(key)!;
    assert.deepEqual(
      data.items.map((i) => i.id),
      ["o10", "o120", "o250", "o350"],
    );
    assert.equal(data.next_cursor, 400);
    assert.equal(data.has_more_before, true, "prepended older pages must survive deltas");
    assert.equal(data.oldest_offset, 10);

    // Exact replay is idempotent.
    deltaEvent("t1", [item("o350", 350)], 400);
    data = qc.getQueryData<ThreadTranscriptResponse>(key)!;
    assert.deepEqual(
      data.items.map((i) => i.id),
      ["o10", "o120", "o250", "o350"],
    );
    assert.equal(data.next_cursor, 400);

    // Stale / regressing delta is ignored entirely.
    deltaEvent("t1", [item("o999", 999)], 150);
    data = qc.getQueryData<ThreadTranscriptResponse>(key)!;
    assert.equal(data.next_cursor, 400);
    assert.deepEqual(
      data.items.map((i) => i.id),
      ["o10", "o120", "o250", "o350"],
    );

    // A later batch that repeats an id only appends the unseen tail.
    deltaEvent("t1", [item("o350", 350), item("o500", 500)], 600);
    data = qc.getQueryData<ThreadTranscriptResponse>(key)!;
    assert.deepEqual(
      data.items.map((i) => i.id),
      ["o10", "o120", "o250", "o350", "o500"],
    );
    assert.equal(data.next_cursor, 600);
  });

  it("invalidates the query when no cached transcript exists yet", () => {
    const qc = makeQc();
    qcRef = qc;
    const invalidateSpy = mock.method(qc, "invalidateQueries");
    deltaEvent("t2", [item("o5", 5)], 10);
    // No data to merge into: the query is invalidated exactly once so the
    // active useThreadTranscript observer tail-loads.
    assert.equal(invalidateSpy.mock.callCount(), 1);
    assert.deepEqual(
      (invalidateSpy.mock.calls[0]?.arguments[0] as { queryKey?: unknown })?.queryKey,
      ["thread-transcript", "t2"],
    );
  });

  it("mergeTranscriptPage is pure: no-op returns the same reference", () => {
    const current = transcript();
    assert.equal(mergeTranscriptPage(current, [item("o350", 350)], 200), current);
    assert.equal(mergeTranscriptPage(current, [], 300)?.items.length, 3);
    const cursorOnly = mergeTranscriptPage(current, [], 320);
    assert.equal(cursorOnly.next_cursor, 320);
    assert.deepEqual(cursorOnly.items, current.items);
  });

  it("mergeTranscriptPage skips malformed elements instead of throwing", () => {
    const current = transcript();
    const merged = mergeTranscriptPage(
      current,
      [null as unknown as TranscriptItem, item("o350", 350)],
      400,
    );
    assert.deepEqual(
      merged.items.map((i) => i.id),
      ["o10", "o120", "o250", "o350"],
    );
    assert.equal(merged.next_cursor, 400);
  });
});

describe("reconcileThreadTranscripts after an SSE outage", () => {
  /**
   * Cursor-driven paging mock: full two-item pages until the third request,
   * then a short one-item page ends the catch-up.
   */
  function fullThenShortPageFetch(cursors: number[]): void {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/threads/t1/transcript") {
        const cursor = Number(url.searchParams.get("cursor"));
        cursors.push(cursor);
        const batch = [item(`o${cursor + 10}`, cursor + 10)];
        if (cursors.length < 3) batch.push(item(`o${cursor + 20}`, cursor + 20));
        return jsonRes({
          thread_id: "t1",
          runtime: "claude",
          available: true,
          items: batch,
          next_cursor: cursor + batch.length * 10,
          has_more_before: false,
        });
      }
      return jsonRes({});
    }) as typeof fetch;
  }

  it("catches up incrementally from the cached cursor without wiping prepended history", async () => {
    const qc = makeQc();
    const key = ["thread-transcript", "t1"] as const;
    qc.setQueryData(key, transcript());
    const requested: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/threads/t1/transcript") {
        requested.push(`${url.searchParams.get("cursor")}/${url.searchParams.get("limit")}`);
        return jsonRes({
          thread_id: "t1",
          runtime: "claude",
          available: true,
          items: [item("o350", 350)],
          next_cursor: 400,
          has_more_before: false,
        });
      }
      return jsonRes({});
    }) as typeof fetch;

    await reconcileThreadTranscripts(qc);

    // Incremental fetch anchored at the cached cursor (not the cursor=0 tail reload).
    assert.deepEqual(requested, ["300/1000"]);
    const data = qc.getQueryData<ThreadTranscriptResponse>(key)!;
    assert.deepEqual(
      data.items.map((i) => i.id),
      ["o10", "o120", "o250", "o350"],
      "older prepended page must survive the reconnect reconcile",
    );
    assert.equal(data.next_cursor, 400);
    assert.equal(data.has_more_before, true);
    assert.equal(data.oldest_offset, 10);
  });

  it("pages forward while full pages come back and stops on a short page", async () => {
    const qc = makeQc();
    const key = ["thread-transcript", "t1"] as const;
    qc.setQueryData(key, transcript());
    const cursors: number[] = [];
    fullThenShortPageFetch(cursors);

    await reconcileThreadTranscripts(qc, { limit: 2, maxPages: 8 });

    assert.deepEqual(cursors, [300, 320, 340], "full pages page forward, the short page stops");
    const data = qc.getQueryData<ThreadTranscriptResponse>(key)!;
    assert.deepEqual(
      data.items.map((i) => i.id),
      ["o10", "o120", "o250", "o310", "o320", "o330", "o340", "o350"],
    );
    assert.equal(data.next_cursor, 350);
  });

  it("replaces the cache when the transcript file was rotated (response cursor regresses)", async () => {
    const qc = makeQc();
    const key = ["thread-transcript", "t1"] as const;
    qc.setQueryData(key, transcript());
    const rotated: ThreadTranscriptResponse = {
      thread_id: "t1",
      runtime: "claude",
      available: true,
      items: [item("n5", 5), item("n40", 40)],
      next_cursor: 80,
      has_more_before: true,
      oldest_offset: 5,
    };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/threads/t1/transcript") return jsonRes(rotated);
      return jsonRes({});
    }) as typeof fetch;

    await reconcileThreadTranscripts(qc);

    const data = qc.getQueryData<ThreadTranscriptResponse>(key)!;
    assert.equal(data.next_cursor, 80, "rotated file re-bases the cursor");
    assert.deepEqual(
      data.items.map((i) => i.id),
      ["n5", "n40"],
    );
  });

  it("keeps the cached view when the response is an ambiguous empty read (cursor 0, no items)", async () => {
    const qc = makeQc();
    const key = ["thread-transcript", "t-err"] as const;
    const before = transcript({ thread_id: "t-err" });
    qc.setQueryData(key, before);
    let calls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/threads/t-err/transcript") {
        calls++;
        return jsonRes({
          thread_id: "t-err",
          runtime: "claude",
          available: true,
          items: [],
          next_cursor: 0,
          has_more_before: false,
        });
      }
      return jsonRes({});
    }) as typeof fetch;

    await reconcileThreadTranscripts(qc, { retryDelayMs: 5 });

    // next_cursor 0 with no items is indistinguishable from a transient read
    // error; visible history must not be wiped by it (the single retry gets
    // the same shape and gives up).
    assert.equal(qc.getQueryData<ThreadTranscriptResponse>(key), before);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(qc.getQueryData<ThreadTranscriptResponse>(key), before);
    assert.equal(calls, 2, "exactly one retry — no polling loop");
  });

  it("heals an ambiguous empty read via the delayed retry when the file really rotated", async () => {
    const qc = makeQc();
    const key = ["thread-transcript", "t-err"] as const;
    qc.setQueryData(key, transcript({ thread_id: "t-err" }));
    let calls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/threads/t-err/transcript") {
        calls++;
        if (calls === 1) {
          // Transient read error shape: cursor 0, no items.
          return jsonRes({
            thread_id: "t-err",
            runtime: "claude",
            available: true,
            items: [],
            next_cursor: 0,
            has_more_before: false,
          });
        }
        return jsonRes({
          thread_id: "t-err",
          runtime: "claude",
          available: true,
          items: [item("n5", 5)],
          next_cursor: 60,
          has_more_before: false,
        });
      }
      return jsonRes({});
    }) as typeof fetch;

    await reconcileThreadTranscripts(qc, { retryDelayMs: 10 });
    await waitFor(() => {
      assert.equal(calls, 2, "a single delayed retry re-reads the transcript");
    });
    const data = qc.getQueryData<ThreadTranscriptResponse>(key)!;
    assert.equal(data.next_cursor, 60, "retry adopts the rotated window instead of wedging the cursor");
    assert.deepEqual(
      data.items.map((i) => i.id),
      ["n5"],
    );
  });

  it("retries a failed reconcile fetch exactly once, then keeps the cached view", async () => {
    const qc = makeQc();
    const key = ["thread-transcript", "t-err"] as const;
    const before = transcript({ thread_id: "t-err" });
    qc.setQueryData(key, before);
    let calls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/threads/t-err/transcript") {
        calls++;
        return jsonRes({ message: "boom" }, 500);
      }
      return jsonRes({});
    }) as typeof fetch;

    await reconcileThreadTranscripts(qc, { retryDelayMs: 5 });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(calls, 2, "exactly one retry — no polling loop");
    assert.equal(qc.getQueryData<ThreadTranscriptResponse>(key), before);
  });

  it("leaves the cache untouched (no crash, one retry) when the payload is malformed or the body is empty", async () => {
    const qc = makeQc();
    const key = ["thread-transcript", "t-err"] as const;
    const before = transcript({ thread_id: "t-err" });
    qc.setQueryData(key, before);
    let calls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/threads/t-err/transcript") {
        calls++;
        // Empty 200 body: `request()` resolves to null — must not throw on
        // property access inside the reconcile.
        return new Response("", { status: 200 });
      }
      return jsonRes({});
    }) as typeof fetch;
    await reconcileThreadTranscripts(qc, { retryDelayMs: 5 });
    assert.equal(qc.getQueryData<ThreadTranscriptResponse>(key), before);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(calls, 2, "malformed shape gets the same single retry as a failed fetch");
    assert.equal(qc.getQueryData<ThreadTranscriptResponse>(key), before);

    globalThis.fetch = (async () =>
      jsonRes({ thread_id: "t-err", items: "not-an-array", next_cursor: 900 })) as typeof fetch;
    await reconcileThreadTranscripts(qc, { retryDelayMs: 5 });
    assert.equal(qc.getQueryData<ThreadTranscriptResponse>(key), before);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(qc.getQueryData<ThreadTranscriptResponse>(key), before);
  });

  it("a live delta whose cursor regresses below the cache triggers the rotation heal", async () => {
    const qc = makeQc();
    qcRef = qc;
    const key = ["thread-transcript", "t1"] as const;
    qc.setQueryData(key, transcript());
    const rotated: ThreadTranscriptResponse = {
      thread_id: "t1",
      runtime: "claude",
      available: true,
      items: [item("n5", 5)],
      next_cursor: 60,
      has_more_before: false,
    };
    let calls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/threads/t1/transcript") {
        calls++;
        return jsonRes(rotated);
      }
      return jsonRes({});
    }) as typeof fetch;

    // The reconnect reconcile never ran (e.g. its fetch failed twice), so the
    // cache still holds the pre-rotation cursor; the first delta of the new
    // file generation must kick the heal instead of being dropped forever.
    deltaEvent("t1", [item("n20", 20)], 40);
    await waitFor(() => {
      assert.equal(calls, 1, "regressing delta kicks a rotation reconcile");
    });
    await waitFor(() => {
      const data = qc.getQueryData<ThreadTranscriptResponse>(key)!;
      assert.equal(data.next_cursor, 60, "cache re-based onto the rotated file");
      assert.deepEqual(
        data.items.map((i) => i.id),
        ["n5"],
      );
    });

    // After the re-base, deltas of the new generation merge normally again.
    deltaEvent("t1", [item("n80", 80)], 90);
    const data = qc.getQueryData<ThreadTranscriptResponse>(key)!;
    assert.deepEqual(
      data.items.map((i) => i.id),
      ["n5", "n80"],
    );
    assert.equal(data.next_cursor, 90);
  });

  it("dedupes concurrent rotation heals and re-arms once the heal settles", async () => {
    const qc = makeQc();
    qcRef = qc;
    const key = ["thread-transcript", "t1"] as const;
    qc.setQueryData(key, transcript());
    let releaseFetch: ((value: Response) => void) | null = null;
    let calls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/threads/t1/transcript") {
        calls++;
        return new Promise<Response>((resolve) => {
          releaseFetch = resolve;
        });
      }
      return jsonRes({});
    }) as typeof fetch;

    // Two regressing deltas while the first heal is still in flight: the
    // in-flight guard must coalesce them into ONE reconcile request.
    deltaEvent("t1", [item("n20", 20)], 40);
    deltaEvent("t1", [item("n30", 30)], 50);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(calls, 1, "in-flight heals are deduped per thread");

    releaseFetch?.(
      jsonRes({
        thread_id: "t1",
        runtime: "claude",
        available: true,
        items: [item("n5", 5)],
        next_cursor: 60,
        has_more_before: false,
      }),
    );
    await waitFor(() => {
      assert.equal(qc.getQueryData<ThreadTranscriptResponse>(key)!.next_cursor, 60);
    });

    // The guard is released after the heal settles, so a later rotation of
    // the SAME thread can heal again instead of being frozen out forever.
    deltaEvent("t1", [item("n40", 40)], 45);
    await waitFor(() => {
      assert.equal(calls, 2, "a settled heal re-arms for the next rotation");
    });
  });

  it("continues paging in the background when maxPages is exhausted mid-outage", async () => {
    const qc = makeQc();
    const key = ["thread-transcript", "t1"] as const;
    qc.setQueryData(key, transcript());
    const cursors: number[] = [];
    fullThenShortPageFetch(cursors);

    // maxPages 1 with a full first page: the pass cannot finish in one go and
    // must schedule a background continuation instead of leaving a gap.
    await reconcileThreadTranscripts(qc, { limit: 2, maxPages: 1, retryDelayMs: 5 });
    assert.deepEqual(cursors, [300], "first pass consumed its single full page");

    await waitFor(() => {
      assert.deepEqual(cursors, [300, 320, 340], "continuation passes page forward until a short page");
    });
    const data = qc.getQueryData<ThreadTranscriptResponse>(key)!;
    assert.deepEqual(
      data.items.map((i) => i.id),
      ["o10", "o120", "o250", "o310", "o320", "o330", "o340", "o350"],
    );
    assert.equal(data.next_cursor, 350);
  });

  it("does not regress or duplicate when a delta lands while the reconcile fetch is in flight", async () => {
    const qc = makeQc();
    qcRef = qc;
    const key = ["thread-transcript", "t1"] as const;
    qc.setQueryData(key, transcript());
    let releaseFetch: ((value: Response) => void) | null = null;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/threads/t1/transcript") {
        return new Promise<Response>((resolve) => {
          releaseFetch = resolve;
        });
      }
      return jsonRes({});
    }) as typeof fetch;

    const pending = reconcileThreadTranscripts(qc);
    // The stream heals faster than the reconcile round-trip: a live delta
    // advances the cache past what the (already in-flight) reconcile reports.
    deltaEvent("t1", [item("o350", 350), item("o360", 360)], 380);
    releaseFetch?.(
      jsonRes({
        thread_id: "t1",
        runtime: "claude",
        available: true,
        items: [item("o350", 350), item("o360", 360)],
        next_cursor: 370,
        has_more_before: false,
      }),
    );
    await pending;

    const data = qc.getQueryData<ThreadTranscriptResponse>(key)!;
    assert.equal(data.next_cursor, 380, "stale reconcile must not pull the cursor back");
    assert.deepEqual(
      data.items.map((i) => i.id),
      ["o10", "o120", "o250", "o350", "o360"],
      "delta-applied items are neither duplicated nor reordered",
    );
  });
});

function makeThread(): AgentThread {
  return {
    id: "t1",
    project_id: 1,
    name: "外部会话",
    kind: "external",
    origin: "observed",
    runtime: "claude",
    state: "running",
    approval_mode: "ask",
    incoming_call_mode: "auto",
    host: "local-pc",
    workdir: "C:\\repo",
    worktree_path: null,
    worktree_branch: null,
    base_branch: "main",
    pr_url: null,
    preview_url: null,
    external_session_id: "ext-1",
    transcript_path: "C:\\x.jsonl",
    transcript_available: true,
    model: null,
    instructions: null,
    extra_env: null,
    provider_thread_id: null,
    active_turn_id: null,
    pid: 1,
    parent_thread_id: null,
    last_synced_context_id: 0,
    last_seen_at: "2026-12-20T10:00:00Z",
    created_at: "2026-12-20T10:00:00Z",
    updated_at: "2026-12-20T10:00:00Z",
    live: true,
    pending_approvals: 0,
  } as AgentThread;
}

describe("useLiveEvents reconnect flow", () => {
  it("reconnect reconciles transcripts incrementally, refreshes thread-detail, and clears live overlays", async () => {
    const qc = makeQc();
    qcRef = qc;
    const thread = makeThread();
    const tree: WorkspaceTreeResponse = {
      projects: [],
      threads: [thread],
      rooms: [],
      workflows: [],
      pending_approvals: [],
      cli_probes: [],
    };
    const detail: ThreadDetailResponse = {
      thread: thread,
      runs: [],
      pending_approvals: [],
      checkpoints: [],
      queued_run_ids: [],
    };
    qc.setQueryData(["workspace-tree"], tree);
    qc.setQueryData(["thread-detail", "t1"], detail);
    qc.setQueryData(["thread-transcript", "t1"], transcript());

    const transcriptCalls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/threads/t1/transcript") {
        transcriptCalls.push(String(url.searchParams.get("cursor")));
        return jsonRes({
          thread_id: "t1",
          runtime: "claude",
          available: true,
          items: [item("o350", 350)],
          next_cursor: 400,
          has_more_before: false,
        });
      }
      return jsonRes({});
    }) as typeof fetch;

    // Seed a transient live overlay so we can prove the reconnect resets it.
    dispatchLiveFrame("t1", {
      seq: -1,
      after_seq: 0,
      ephemeral: true,
      thread_id: "t1",
      run_id: null,
      type: "text",
      payload: { phase: "delta", delta: "partial reply" },
      created_at: "2026-12-20T10:00:00Z",
    });
    assert.equal(getLiveOverlaySnapshot("t1")().streams.length, 1);

    let source: {
      onopen: (() => void) | null;
      onerror: (() => void) | null;
      onmessage: ((ev: { data: string }) => void) | null;
      close(): void;
    } | null = null;
    class FakeEventSource {
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      constructor() {
        source = this;
      }
      close() {}
    }
    g.EventSource = FakeEventSource;

    function Harness() {
      useLiveEvents();
      return React.createElement("div");
    }
    render(
      React.createElement(
        QueryClientProvider,
        { client: qc },
        React.createElement(Harness),
      ),
    );

    // Initial connect does not reconcile (nothing was missed).
    act(() => source?.onopen?.());
    assert.deepEqual(transcriptCalls, []);

    // Outage -> reconnect triggers the incremental heal.
    act(() => source?.onerror?.());
    await act(async () => {
      source?.onopen?.();
    });

    await waitFor(() => {
      assert.deepEqual(transcriptCalls, ["300"]);
    });
    const data = qc.getQueryData<ThreadTranscriptResponse>(["thread-transcript", "t1"])!;
    assert.deepEqual(
      data.items.map((i) => i.id),
      ["o10", "o120", "o250", "o350"],
      "reconnect keeps prepended history and appends only the missed tail",
    );
    assert.equal(data.next_cursor, 400);
    assert.equal(data.has_more_before, true);
    assert.equal(data.oldest_offset, 10);

    // Missed thread-detail state (elicitation / background tasks / MCP)
    // recovers immediately instead of waiting for the 45s poll.
    await waitFor(() => {
      assert.equal(qc.getQueryState(["thread-detail", "t1"])?.isInvalidated, true);
    });
    assert.equal(qc.getQueryState(["workspace-tree"])?.isInvalidated, true);

    // The transient streaming layer restarts after the gap.
    assert.equal(getLiveOverlaySnapshot("t1")().streams.length, 0);
  });
});

describe("AgentWorkbench load-older across reconnect rotation", () => {
  const PROBES = [
    {
      runtime: "claude" as const,
      label: "Claude Code",
      executable: "claude",
      available: true,
      resolved_path: "/bin/claude",
      version: "2.1.278",
      models: [],
      supports_steer: true,
    },
  ];

  function renderWorkbench(qc: QueryClient): ReturnType<typeof render> {
    const thread = makeThread();
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/threads/t1/transcript?cursor=0")) return jsonRes(transcript());
      if (url.includes("/settings/takeover")) return jsonRes({ takeover_mode: "resume_wait" });
      if (url.includes("/threads/t1")) {
        return jsonRes({
          thread,
          runs: [],
          pending_approvals: [],
          checkpoints: [],
          queued_run_ids: [],
        });
      }
      return jsonRes({});
    }) as typeof fetch;
    return render(
      React.createElement(
        QueryClientProvider,
        { client: qc },
        React.createElement(AgentWorkbench, {
          threadId: "t1",
          cliProbes: PROBES,
          allThreads: [thread],
          onResolveApproval: () => {},
          onSelectThread: () => {},
          forkModalOpen: false,
          onSetForkModalOpen: () => {},
        }),
      ),
    );
  }

  function scrollTop(view: ReturnType<typeof render>): void {
    const scroller = view.getByTestId("workbench-timeline");
    Object.defineProperty(scroller, "scrollHeight", { value: 2000, configurable: true });
    Object.defineProperty(scroller, "clientHeight", { value: 600, configurable: true });
    scroller.scrollTop = 0;
    fireEvent.scroll(scroller);
  }

  it("prepends the older page when the cache cursor is unchanged (normal path)", async () => {
    const qc = makeQc();
    const view = renderWorkbench(qc);
    await waitFor(() => {
      assert.ok(view.getByTestId("thread-transcript-view"));
    });

    let releaseOlder: ((value: Response) => void) | null = null;
    let olderCalls = 0;
    const baseFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/threads/t1/transcript" && url.searchParams.has("before")) {
        olderCalls++;
        return new Promise<Response>((resolve) => {
          releaseOlder = resolve;
        });
      }
      return baseFetch(input);
    }) as typeof fetch;

    scrollTop(view);
    await waitFor(() => assert.equal(olderCalls, 1));
    releaseOlder?.(
      jsonRes({
        thread_id: "t1",
        runtime: "claude",
        available: true,
        items: [item("o5", 5)],
        next_cursor: 300,
        has_more_before: false,
        oldest_offset: 5,
      }),
    );
    await waitFor(() => {
      const data = qc.getQueryData<ThreadTranscriptResponse>(["thread-transcript", "t1"])!;
      assert.deepEqual(
        data.items.map((i) => i.id),
        ["o5", "o10", "o120", "o250"],
        "older page prepends ahead of the cached tail window",
      );
      assert.equal(data.has_more_before, false);
      assert.equal(data.oldest_offset, 5);
      assert.equal(data.next_cursor, 300, "prepend never touches the forward cursor");
    });
  });

  it("drops the older page when the transcript rotated while the fetch was in flight", async () => {
    const qc = makeQc();
    const view = renderWorkbench(qc);
    await waitFor(() => {
      assert.ok(view.getByTestId("thread-transcript-view"));
    });

    let releaseOlder: ((value: Response) => void) | null = null;
    let olderCalls = 0;
    const baseFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/threads/t1/transcript" && url.searchParams.has("before")) {
        olderCalls++;
        return new Promise<Response>((resolve) => {
          releaseOlder = resolve;
        });
      }
      return baseFetch(input);
    }) as typeof fetch;

    scrollTop(view);
    await waitFor(() => assert.equal(olderCalls, 1));

    // The SSE rotation heal re-bases the cache onto the new file generation
    // while the older-page fetch is still pending.
    qc.setQueryData<ThreadTranscriptResponse>(
      ["thread-transcript", "t1"],
      {
        thread_id: "t1",
        runtime: "claude",
        available: true,
        items: [item("n5", 5)],
        next_cursor: 60,
        has_more_before: false,
        oldest_offset: 5,
      },
    );
    releaseOlder?.(
      jsonRes({
        thread_id: "t1",
        runtime: "claude",
        available: true,
        items: [item("o5", 5), item("o10", 10)],
        next_cursor: 300,
        has_more_before: false,
        oldest_offset: 5,
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));

    const data = qc.getQueryData<ThreadTranscriptResponse>(["thread-transcript", "t1"])!;
    assert.deepEqual(
      data.items.map((i) => i.id),
      ["n5"],
      "stale-generation page must not splice into the rotated transcript",
    );
    assert.equal(data.next_cursor, 60);
  });
});
