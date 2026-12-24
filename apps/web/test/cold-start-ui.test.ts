import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AgentThread, Project, WorkspaceTreeResponse } from "@conflux/shared";

// Bootstrap JSDOM before importing @testing-library/react
const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", {
  url: "http://localhost:3123/",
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

const { act, cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
const { default: App } = await import("../src/App.tsx");
const { WorkspaceSidebar } = await import("../src/components/WorkspaceSidebar.tsx");

const originalFetch = globalThis.fetch;
const originalEventSource = globalThis.EventSource;

function withQueryClient(node: React.ReactElement) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0 } },
  });
  return React.createElement(QueryClientProvider, { client: qc }, node);
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function makeProject(): Project {
  return {
    id: 1,
    name: "Conflux",
    root_path: "/Users/dev/code/Conflux",
    default_branch: "dev",
    is_git_repo: true,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
  };
}

function makeThread(overrides: Partial<AgentThread> = {}): AgentThread {
  return {
    id: "thr-1",
    project_id: 1,
    name: "fix/oauth-callback",
    kind: "managed",
    runtime: "claude",
    state: "idle",
    approval_mode: "ask",
    incoming_call_mode: "auto",
    host: "mac-local",
    workdir: "/Users/dev/code/Conflux",
    worktree_path: null,
    worktree_branch: "fix/oauth-callback",
    base_branch: "dev",
    pr_url: null,
    preview_url: null,
    external_session_id: null,
    transcript_available: true,
    model: null,
    instructions: null,
    extra_env: null,
    provider_thread_id: null,
    active_turn_id: null,
    pid: 1234,
    parent_thread_id: null,
    last_synced_context_id: 0,
    last_seen_at: "2026-12-07T10:00:00Z",
    created_at: "2026-12-07T10:00:00Z",
    updated_at: "2026-12-07T10:00:00Z",
    live: true,
    pending_approvals: 0,
    ...overrides,
  } as AgentThread;
}

const EMPTY_TREE: WorkspaceTreeResponse = {
  projects: [],
  threads: [],
  rooms: [],
  workflows: [],
  pending_approvals: [],
  cli_probes: [],
};

/** Captured SSE source so tests can drive live-event invalidations. */
let sseSource: {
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
    sseSource = this;
  }
  close() {}
}

function useFakeEventSource(): void {
  g.EventSource = FakeEventSource;
  sseSource = null;
}

function sendLiveEvent(type: string): void {
  sseSource?.onmessage?.({
    data: JSON.stringify({ id: 1, type, ts: "2026-12-20T10:00:00Z", payload: {} }),
  });
}

/** Default fetch mock covering the App's secondary startup queries. */
function appFetchMock(
  treeHandler: () => Response | Promise<Response>,
): { calls: { url: string }[] } {
  const calls: { url: string }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push({ url });
    if (url.includes("/workspace/tree")) return treeHandler();
    if (url.includes("/system/network")) {
      return jsonRes({
        hostname: "mac-local",
        addresses: ["127.0.0.1"],
        preferred_ip: "127.0.0.1",
        port: 9527,
        mcp_http_url: "http://127.0.0.1:9527/mcp",
        hub_url: "http://127.0.0.1:9527",
      });
    }
    if (url.includes("/mesh/calls")) return jsonRes({ calls: [] });
    if (url.includes("/federation/nodes")) {
      return jsonRes({ nodes: [], settings: { manual_peers: [], auto_discovery: true, has_secret: false } });
    }
    if (url.includes("/git/status")) return jsonRes({ branch: "", files: [], is_git_repo: false });
    if (url.includes("/git/pr")) return jsonRes({ pr: null });
    if (url.includes("/git/pulls")) return jsonRes({ pulls: [] });
    if (url.includes("/threads/thr-1/events")) return jsonRes({ events: [] });
    if (url.includes("/threads/thr-1")) {
      const thread = makeThread();
      return jsonRes({ thread, runs: [], pending_approvals: [], checkpoints: [], queued_run_ids: [] });
    }
    return jsonRes({});
  }) as typeof fetch;
  return { calls };
}

beforeEach(() => {
  dom.window.localStorage.clear();
  dom.window.document.documentElement.dataset.theme = "dark";
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  globalThis.EventSource = originalEventSource;
  sseSource = null;
});

describe("Cold-start loading skeleton (F1-01)", () => {
  it("WorkspaceSidebar shows an accessible skeleton instead of a false empty state while loading", () => {
    globalThis.fetch = (async () => jsonRes({ nodes: [] })) as typeof fetch;
    const view = render(
      withQueryClient(
        React.createElement(WorkspaceSidebar, {
          collapsed: false,
          projects: [],
          threads: [],
          activeCalls: [],
          activeThreadId: null,
          localHostname: "mac-local",
          isLoading: true,
          curatedProjectsOnly: true,
          onSelectThread: () => {},
          onOpenNewWorkspace: () => {},
        }),
      ),
    );

    const skeleton = view.getByTestId("sidebar-loading-skeleton");
    assert.equal(skeleton.getAttribute("role"), "status");
    assert.equal(skeleton.getAttribute("aria-busy"), "true");
    assert.equal(view.queryByText("未选择项目目录"), null, "cold start must not claim no projects");
    assert.equal(view.queryByText(/暂无匹配的工作区/), null);
    assert.ok(
      skeleton.querySelector(".animate-pulse") !== null,
      "skeleton bars pulse (frozen under prefers-reduced-motion)",
    );
  });

  it("WorkspaceSidebar renders the true empty state once data settles with zero threads", () => {
    globalThis.fetch = (async () => jsonRes({ nodes: [] })) as typeof fetch;
    const view = render(
      withQueryClient(
        React.createElement(WorkspaceSidebar, {
          collapsed: false,
          projects: [],
          threads: [],
          activeCalls: [],
          activeThreadId: null,
          localHostname: "mac-local",
          isLoading: false,
          curatedProjectsOnly: true,
          onSelectThread: () => {},
          onOpenNewWorkspace: () => {},
        }),
      ),
    );

    assert.equal(view.queryByTestId("sidebar-loading-skeleton"), null);
    assert.ok(view.getByText("未选择项目目录"));
  });

  it("App cold start holds a skeleton until /workspace/tree settles, then shows the real empty state", async () => {
    let resolveTree: (r: Response) => void = () => {};
    appFetchMock(
      () =>
        new Promise<Response>((resolve) => {
          resolveTree = resolve;
        }),
    );

    const view = render(withQueryClient(React.createElement(App)));

    // Pending first load: quiet skeleton in the main canvas and the sidebar;
    // the "no workspaces" CTA must NOT appear.
    const canvasSkeleton = view.getByTestId("workspace-cold-start-skeleton");
    assert.equal(canvasSkeleton.getAttribute("role"), "status");
    assert.equal(canvasSkeleton.getAttribute("aria-busy"), "true");
    assert.ok(view.getByTestId("sidebar-loading-skeleton"));
    assert.equal(view.queryByText("还没有打开的工作区"), null);

    await act(async () => {
      resolveTree(jsonRes(EMPTY_TREE));
    });

    await waitFor(() => {
      assert.ok(view.getByText("还没有打开的工作区"), "empty state appears once the tree settles");
    });
    assert.equal(view.queryByTestId("workspace-cold-start-skeleton"), null);
    assert.equal(view.queryByTestId("sidebar-loading-skeleton"), null);
    assert.equal(view.queryByTestId("workspace-retry-btn"), null);
  });

  it("App initial tree failure surfaces a retry state instead of a false empty state", async () => {
    let treeFails = true;
    const { calls } = appFetchMock(() =>
      treeFails ? jsonRes({ message: "server unavailable" }, 500) : jsonRes(EMPTY_TREE),
    );

    const view = render(withQueryClient(React.createElement(App)));

    await waitFor(() => {
      assert.equal(view.getAllByText("工作区加载失败").length, 2, "canvas and sidebar both surface the failure");
    });
    assert.equal(view.queryByText("还没有打开的工作区"), null, "error must not masquerade as empty");
    assert.equal(view.queryByTestId("workspace-cold-start-skeleton"), null);

    // The sidebar must not claim "no projects" against a dead backend either.
    assert.ok(view.getByTestId("sidebar-load-failed"));
    assert.equal(view.queryByText("未选择项目目录"), null, "sidebar error must not masquerade as empty");

    treeFails = false;
    fireEvent.click(view.getByTestId("sidebar-retry-btn"));
    await waitFor(() => {
      assert.ok(calls.filter((c) => c.url.includes("/workspace/tree")).length >= 2, "retry refetches the tree");
      assert.ok(view.getByText("还没有打开的工作区"));
    });
  });

  it("background refetches of an already-loaded tree never flash the skeleton", async () => {
    const tree: WorkspaceTreeResponse = {
      projects: [makeProject()],
      threads: [makeThread()],
      rooms: [],
      workflows: [],
      pending_approvals: [],
      cli_probes: [],
    };
    let treeCalls = 0;
    let hangRefetch = false;
    appFetchMock(() => {
      treeCalls++;
      if (treeCalls === 1) return jsonRes(tree);
      if (hangRefetch) {
        return new Promise<Response>(() => {
          // Deliberately never resolves: the query stays isFetching with data.
        });
      }
      return jsonRes(tree);
    });

    // Capture the SSE source so an invalidation can trigger a live refetch.
    useFakeEventSource();

    const view = render(withQueryClient(React.createElement(App)));
    await waitFor(() => {
      assert.ok(view.getByTestId("workspace-sidebar").textContent?.includes("Conflux"));
    });
    assert.equal(view.queryByTestId("workspace-cold-start-skeleton"), null);

    // Invalidate via a live SSE event; the refetch hangs with data present.
    hangRefetch = true;
    await act(async () => {
      sendLiveEvent("project.updated");
    });
    await waitFor(() => {
      assert.ok(treeCalls >= 2, "invalidation triggered a background refetch");
    });

    // isFetching with data: neither the sidebar nor the canvas may flash a
    // skeleton, and the loaded workspace stays on screen.
    assert.equal(view.queryByTestId("workspace-cold-start-skeleton"), null);
    assert.equal(view.queryByTestId("sidebar-loading-skeleton"), null);
    assert.equal(view.queryByText("还没有打开的工作区"), null);
    assert.ok(view.getByTestId("workspace-sidebar").textContent?.includes("Conflux"));
  });

  it("a failed background refetch keeps the loaded workspace instead of flashing the error state", async () => {
    const tree: WorkspaceTreeResponse = {
      projects: [makeProject()],
      threads: [makeThread()],
      rooms: [],
      workflows: [],
      pending_approvals: [],
      cli_probes: [],
    };
    let treeCalls = 0;
    appFetchMock(() => {
      treeCalls++;
      return treeCalls === 1 ? jsonRes(tree) : jsonRes({ message: "server restart" }, 500);
    });

    useFakeEventSource();

    const view = render(withQueryClient(React.createElement(App)));
    await waitFor(() => {
      assert.ok(view.getByTestId("workspace-sidebar").textContent?.includes("Conflux"));
    });

    await act(async () => {
      sendLiveEvent("project.updated");
    });
    await waitFor(() => {
      assert.ok(treeCalls >= 2, "invalidation triggered the background refetch");
    });

    // isError with stale data retained: the tree stays on screen — no error
    // flash, no skeleton, no false empty state.
    assert.equal(view.queryAllByText("工作区加载失败").length, 0);
    assert.equal(view.queryByTestId("workspace-cold-start-skeleton"), null);
    assert.equal(view.queryByTestId("sidebar-loading-skeleton"), null);
    assert.ok(view.getByTestId("workspace-sidebar").textContent?.includes("Conflux"));
  });
});
