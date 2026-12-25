import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ThreadEvent } from "@conflux/shared";

// Bootstrap JSDOM before importing anything that touches the DOM at module scope.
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

const { act, cleanup, render, waitFor } = await import("@testing-library/react");
const { fetchThreadEvents, mergeThreadEventsPage, useThreadEvents } = await import("../src/hooks.ts");
const { setLiveEventsConnectedForTest } = await import("../src/use-live-events.ts");

const originalFetch = globalThis.fetch;

function makeQc(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 } } });
}

function ev(seq: number, threadId = "t1", text = `m${seq}`): ThreadEvent {
  return {
    seq,
    thread_id: threadId,
    run_id: null,
    type: "text",
    payload: { text },
    created_at: `2026-12-25T10:00:${String(seq % 60).padStart(2, "0")}Z`,
  };
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function Harness({ threadId }: { threadId: string }) {
  const query = useThreadEvents(threadId);
  return React.createElement(
    "div",
    { "data-testid": "events-hook" },
    (query.data?.events ?? []).map((e) => React.createElement("span", { key: e.seq }, e.seq)),
  );
}

beforeEach(() => {
  dom.window.localStorage.clear();
  // SSE considered healthy so the hook's safety-net polling interval stays at
  // 20s — no interval refetch can race the explicit assertions below.
  setLiveEventsConnectedForTest(true);
});

afterEach(() => {
  cleanup();
  setLiveEventsConnectedForTest(false);
  globalThis.fetch = originalFetch;
});

describe("mergeThreadEventsPage", () => {
  it("appends unseen events ascending, dedupes by seq, and keeps the reference on empty pages", () => {
    const current = [ev(1), ev(2), ev(3)];
    assert.equal(mergeThreadEventsPage(current, []), current, "empty page is a no-op");

    const merged = mergeThreadEventsPage(current, [ev(3), ev(4), ev(5), ev(2)]);
    assert.deepEqual(
      merged.map((e) => e.seq),
      [1, 2, 3, 4, 5],
      "deduped, ascending, no reordering",
    );

    // Out-of-order incoming pages still land sorted.
    const shuffled = mergeThreadEventsPage(current, [ev(6), ev(4)]);
    assert.deepEqual(
      shuffled.map((e) => e.seq),
      [1, 2, 3, 4, 6],
    );
  });

  it("skips malformed elements instead of throwing", () => {
    const merged = mergeThreadEventsPage([ev(1)], [null as unknown as ThreadEvent, ev(2)]);
    assert.deepEqual(
      merged.map((e) => e.seq),
      [1, 2],
    );
  });

  it("trims the oldest head beyond the cache cap, keeping a contiguous window", () => {
    const firstPage = Array.from({ length: 1000 }, (_, i) => ev(i + 1));
    const merged = mergeThreadEventsPage(firstPage, [ev(1001), ev(1002)]);
    assert.equal(merged.length, 1000);
    assert.deepEqual(
      merged.map((e) => e.seq),
      Array.from({ length: 1000 }, (_, i) => i + 3),
      "the window slides forward: newest 1000 survive",
    );
  });
});

describe("fetchThreadEvents", () => {
  it("starts at after=0 with a cold cache and passes the response through", async () => {
    const qc = makeQc();
    const requested: number[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/threads/t1/events") {
        requested.push(Number(url.searchParams.get("after")));
        return jsonRes({ events: [ev(1), ev(2)] });
      }
      return jsonRes({});
    }) as typeof fetch;

    const res = await fetchThreadEvents(qc, "t1");
    assert.deepEqual(requested, [0]);
    assert.deepEqual(res?.events.map((e) => e.seq), [1, 2]);
  });

  it("anchors at the cached newest seq and merges the incremental page", async () => {
    const qc = makeQc();
    qc.setQueryData(["thread-events", "t1"], { events: [ev(1), ev(2), ev(3)] });
    const requested: number[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/threads/t1/events") {
        requested.push(Number(url.searchParams.get("after")));
        return jsonRes({ events: [ev(4), ev(5)] });
      }
      return jsonRes({});
    }) as typeof fetch;

    const res = await fetchThreadEvents(qc, "t1");
    assert.deepEqual(requested, [3], "fetch is anchored at the cached cursor, never 0");
    assert.deepEqual(res?.events.map((e) => e.seq), [1, 2, 3, 4, 5]);
  });

  it("passes a malformed response through untouched instead of guessing", async () => {
    const qc = makeQc();
    qc.setQueryData(["thread-events", "t1"], { events: [ev(1)] });
    globalThis.fetch = (async () => new Response("", { status: 200 })) as typeof fetch;
    const res = await fetchThreadEvents(qc, "t1");
    assert.equal(res, null, "protocol anomalies keep today's passthrough semantics");
  });

  it("pages forward through full pages so a >500-event backlog leaves no gap", async () => {
    const qc = makeQc();
    const requestedAfter: number[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/threads/t1/events") {
        const after = Number(url.searchParams.get("after"));
        requestedAfter.push(after);
        if (after === 0) return jsonRes({ events: Array.from({ length: 500 }, (_, i) => ev(i + 1)) });
        if (after === 500) return jsonRes({ events: Array.from({ length: 500 }, (_, i) => ev(i + 501)) });
        return jsonRes({ events: [ev(1001), ev(1002)] });
      }
      return jsonRes({});
    }) as typeof fetch;

    const res = await fetchThreadEvents(qc, "t1");
    assert.deepEqual(requestedAfter, [0, 500, 1000], "a full page pages forward; the short page ends the pass");
    const seqs = res?.events.map((e) => e.seq) ?? [];
    assert.equal(seqs.length, 1000, "the cache cap holds");
    assert.deepEqual(
      [seqs[0], seqs[seqs.length - 1]],
      [3, 1002],
      "the oldest head is trimmed and the window stays contiguous to the newest",
    );
  });

  it("bounds one pass to four pages; the remaining backlog arrives on the next fetch", async () => {
    const qc = makeQc();
    const requestedAfter: number[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/threads/t1/events") {
        const after = Number(url.searchParams.get("after"));
        requestedAfter.push(after);
        // Every page comes back full: seq = after+1 .. after+500.
        return jsonRes({ events: Array.from({ length: 500 }, (_, i) => ev(after + i + 1)) });
      }
      return jsonRes({});
    }) as typeof fetch;

    const first = await fetchThreadEvents(qc, "t1");
    assert.deepEqual(requestedAfter, [0, 500, 1000, 1500], "one pass consumes at most four pages");
    assert.equal(first?.events.length, 1000, "the cache cap still holds");
    assert.equal(first?.events[first.events.length - 1].seq, 2000, "pages merged through the fourth page");

    requestedAfter.length = 0;
    // Between fetches React Query stores the merged result as the cache entry.
    qc.setQueryData(["thread-events", "t1"], first);
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/threads/t1/events") {
        const after = Number(url.searchParams.get("after"));
        requestedAfter.push(after);
        return jsonRes({ events: [ev(after + 1)] });
      }
      return jsonRes({});
    }) as typeof fetch;
    const second = await fetchThreadEvents(qc, "t1");
    assert.deepEqual(requestedAfter, [2000], "the next pass resumes exactly where the bounded one stopped");
    assert.equal(second?.events[second.events.length - 1].seq, 2001);
  });
});

describe("useThreadEvents incremental fetching", () => {
  it("initial load fetches after=0, invalidations fetch after=<newest>, and empty pages preserve the cache", async () => {
    const qc = makeQc();
    const requestedAfter: number[] = [];
    // Queue: initial page 1..3, incremental 4..5, then an empty "no new events" page.
    const pages: Array<Array<number>> = [
      [1, 2, 3],
      [4, 5],
      [],
    ];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/threads/t1/events") {
        requestedAfter.push(Number(url.searchParams.get("after")));
        const seqs = pages.shift() ?? [];
        return jsonRes({ events: seqs.map((s) => ev(s)) });
      }
      return jsonRes({});
    }) as typeof fetch;

    render(
      React.createElement(QueryClientProvider, { client: qc }, React.createElement(Harness, { threadId: "t1" })),
    );

    await waitFor(() => {
      assert.deepEqual(requestedAfter, [0], "cold cache performs the full after=0 load");
    });
    await waitFor(() => {
      assert.deepEqual(
        (qc.getQueryData<{ events: ThreadEvent[] }>(["thread-events", "t1"])?.events ?? []).map((e) => e.seq),
        [1, 2, 3],
      );
    });

    await act(async () => {
      await qc.invalidateQueries({ queryKey: ["thread-events", "t1"] });
    });
    await waitFor(() => {
      assert.deepEqual(requestedAfter, [0, 3], "refetch anchors at the cached newest seq");
    });
    await waitFor(() => {
      assert.deepEqual(
        (qc.getQueryData<{ events: ThreadEvent[] }>(["thread-events", "t1"])?.events ?? []).map((e) => e.seq),
        [1, 2, 3, 4, 5],
        "incremental page merges ascending with zero duplicates",
      );
    });

    await act(async () => {
      await qc.invalidateQueries({ queryKey: ["thread-events", "t1"] });
    });
    await waitFor(() => {
      assert.deepEqual(requestedAfter, [0, 3, 5], "empty page still fetched at the cursor");
    });
    await waitFor(() => {
      assert.deepEqual(
        (qc.getQueryData<{ events: ThreadEvent[] }>(["thread-events", "t1"])?.events ?? []).map((e) => e.seq),
        [1, 2, 3, 4, 5],
        "an empty incremental response never wipes the cached timeline",
      );
    });
  });

  it("switching threads starts fresh at after=0 and never leaks events across threads", async () => {
    const qc = makeQc();
    const requested: Array<{ thread: string; after: number }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      const match = /^\/threads\/([^/]+)\/events$/.exec(url.pathname);
      if (match) {
        requested.push({ thread: match[1], after: Number(url.searchParams.get("after")) });
        return jsonRes({
          events:
            match[1] === "t1"
              ? [ev(1, "t1"), ev(2, "t1")]
              : [ev(101, "t2", "other"), ev(102, "t2", "other")],
        });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      React.createElement(QueryClientProvider, { client: qc }, React.createElement(Harness, { threadId: "t1" })),
    );
    await waitFor(() => {
      assert.deepEqual(requested, [{ thread: "t1", after: 0 }]);
    });

    view.rerender(
      React.createElement(QueryClientProvider, { client: qc }, React.createElement(Harness, { threadId: "t2" })),
    );
    await waitFor(() => {
      assert.deepEqual(requested, [
        { thread: "t1", after: 0 },
        { thread: "t2", after: 0 },
      ], "the new thread's cache is cold: full after=0 load, nothing inherited");
    });
    await waitFor(() => {
      assert.deepEqual(
        (qc.getQueryData<{ events: ThreadEvent[] }>(["thread-events", "t2"])?.events ?? []).map((e) => e.seq),
        [101, 102],
      );
    });
    assert.deepEqual(
      (qc.getQueryData<{ events: ThreadEvent[] }>(["thread-events", "t1"])?.events ?? []).map((e) => e.seq),
      [1, 2],
      "the previous thread's cache is untouched by the switch",
    );
    assert.ok(
      (qc.getQueryData<{ events: ThreadEvent[] }>(["thread-events", "t2"])?.events ?? []).every(
        (e) => e.thread_id === "t2",
      ),
      "no t1 events leaked into the t2 cache",
    );
  });
});
