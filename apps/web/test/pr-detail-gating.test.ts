import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: "http://localhost:3120/",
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
dom.window.HTMLElement.prototype.scrollIntoView = () => {};

const { act, cleanup, render, waitFor } = await import("@testing-library/react");
const { useThreadPrDetail, prDetailRefetchInterval } = await import("../src/hooks.ts");

const originalFetch = globalThis.fetch;
const activeClients: QueryClient[] = [];

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Minimal harness so the hook runs under a real QueryClient. */
function PrDetailProbe({
  threadId,
  opts,
}: {
  threadId: string | null;
  opts: { enabled?: boolean; poll?: boolean };
}) {
  const query = useThreadPrDetail(threadId, opts);
  return React.createElement(
    "div",
    { "data-testid": "pr-probe", "data-status": query.status },
    query.data ? JSON.stringify({ gh: query.data.gh_available, num: query.data.pr?.number ?? null }) : "",
  );
}

function mountProbe(threadId: string | null, opts: { enabled?: boolean; poll?: boolean }) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0 } },
  });
  activeClients.push(qc);
  return render(
    React.createElement(
      QueryClientProvider,
      { client: qc },
      React.createElement(PrDetailProbe, { threadId, opts }),
    ),
  );
}

describe("useThreadPrDetail gating (#621 F6-03 web)", () => {
  beforeEach(() => {
    const calls: Array<{ url: string }> = [];
    (globalThis as { __prFetchCalls?: Array<{ url: string }> }).__prFetchCalls = calls;
    globalThis.fetch = ((input: RequestInfo | URL) => {
      calls.push({ url: String(input) });
      return Promise.resolve(
        jsonRes({
          gh_available: true,
          pr: {
            number: 42,
            title: "T",
            state: "OPEN",
            url: "https://x/pull/42",
            head_branch: "b",
            base_branch: "main",
            is_draft: false,
            checks: [],
            comments: [],
          },
          message: null,
        }),
      );
    }) as typeof fetch;
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    for (const qc of activeClients.splice(0)) qc.clear();
  });

  const fetchCalls = () =>
    (globalThis as { __prFetchCalls?: Array<{ url: string }> }).__prFetchCalls ?? [];

  it("never fetches while enabled is false", async () => {
    mountProbe("thr-gated", { enabled: false });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60));
    });
    assert.equal(
      fetchCalls().filter((c) => c.url.includes("/git/pr-detail")).length,
      0,
      "enabled=false must not spawn any gh subprocess",
    );
  });

  it("fetches exactly once (no polling burst) when enabled with gh available", async () => {
    mountProbe("thr-live", {});
    await waitFor(() => {
      const probe = dom.window.document.querySelector('[data-testid="pr-probe"]');
      assert.equal(probe?.getAttribute("data-status"), "success");
    });
    assert.ok(
      fetchCalls().some((c) => c.url.includes("/threads/thr-live/git/pr-detail")),
      "enabled query must fetch PR detail",
    );
    // The next poll is a minute away: nothing fires within the test window.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 80));
    });
    assert.equal(
      fetchCalls().filter((c) => c.url.includes("/git/pr-detail")).length,
      1,
      "no extra fetches before the 60s interval",
    );
  });

  it("refetch interval requires live interest, gh availability, and a visible tab", () => {
    // No live interest (popover/pane closed, no linked PR) — never poll.
    assert.equal(prDetailRefetchInterval({ gh_available: true }, false, false), false);
    assert.equal(prDetailRefetchInterval(undefined, false, false), false);
    // gh_available: false — polling must stop after the first answer.
    assert.equal(prDetailRefetchInterval({ gh_available: false }, false), false);
    assert.equal(prDetailRefetchInterval({ gh_available: false }, true), false);
    // gh available + visible tab + live interest — keep the 60s cadence.
    assert.equal(prDetailRefetchInterval({ gh_available: true }, false), 60_000);
    // No answer yet (initial load) + visible tab — cadence stays armed.
    assert.equal(prDetailRefetchInterval(undefined, false), 60_000);
    // Hidden tab — never poll in the background regardless of gh state.
    assert.equal(prDetailRefetchInterval({ gh_available: true }, true), false);
    assert.equal(prDetailRefetchInterval(undefined, true), false);
  });
});
