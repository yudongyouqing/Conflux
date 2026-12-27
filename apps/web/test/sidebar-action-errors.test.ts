import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AgentThread, Project, WorkspaceTreeResponse } from "@conflux/shared";

const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", {
  url: "http://localhost:3121/",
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
g.requestAnimationFrame = (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0);
g.cancelAnimationFrame = (id: ReturnType<typeof setTimeout>) => clearTimeout(id);
if (!dom.window.HTMLElement.prototype.scrollIntoView) {
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
}
// Minimal EventSource stub for App live-events hook
if (!("EventSource" in globalThis)) {
  g.EventSource = class MockEventSource {
    onopen: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onmessage: ((ev: MessageEvent) => void) | null = null;
    addEventListener() {}
    close() {}
  };
}

const { cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
const { WorkspaceSidebar } = await import("../src/components/WorkspaceSidebar.tsx");
const { default: App } = await import("../src/App.tsx");

const originalFetch = globalThis.fetch;

function withQueryClient(node: React.ReactElement) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0 } },
  });
  return React.createElement(QueryClientProvider, { client: qc }, node);
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: 1,
    name: "Conflux",
    root_path: "/Users/dev/code/Conflux",
    default_branch: "dev",
    is_git_repo: true,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    ...overrides,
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

const SIDEBAR_BASE_PROPS = {
  collapsed: false,
  projects: [] as Project[],
  threads: [] as AgentThread[],
  activeCalls: [],
  activeThreadId: null as string | null,
  localHostname: "mac-local",
  curatedProjectsOnly: true,
  cliProbes: [
    { runtime: "claude", available: true, binary: "claude", models: [] },
    { runtime: "codex", available: true, binary: "codex", models: [] },
  ],
  onSelectThread: () => {},
  onOpenNewWorkspace: () => {},
};

const unhandledRejections: unknown[] = [];
const onUnhandledRejection = (reason: unknown) => {
  unhandledRejections.push(reason);
};

describe("WorkspaceSidebar action error feedback", () => {
  beforeEach(() => {
    unhandledRejections.length = 0;
    process.on("unhandledRejection", onUnhandledRejection);
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/federation/nodes")) {
        return jsonRes({ nodes: [], settings: { manual_peers: [], auto_discovery: true, has_secret: false } });
      }
      if (url.includes("/system/network")) {
        return jsonRes({ hostname: "mac-local", port: 9527 });
      }
      return jsonRes({});
    }) as typeof fetch;
  });

  afterEach(() => {
    process.off("unhandledRejection", onUnhandledRejection);
    cleanup();
    globalThis.fetch = originalFetch;
  });

  it("quick-create rejection (HTTP 409 directory busy) surfaces a dismissible alert and clears the busy lock", async () => {
    const project = makeProject();
    const thread = makeThread({
      id: "thr-managed-1",
      name: "managed-chat",
      kind: "managed",
      live: false,
    });
    const launches: Array<{ dir: string; runtime: string }> = [];

    const view = render(
      withQueryClient(
        React.createElement(WorkspaceSidebar, {
          ...SIDEBAR_BASE_PROPS,
          projects: [project],
          threads: [thread],
          onQuickCreateSession: async (dir: string, runtime: string) => {
            launches.push({ dir, runtime });
            throw new Error("HTTP 409：该目录已有正在运行的写入方");
          },
        }),
      ),
    );

    fireEvent.click(view.getByTestId("sidebar-dir-new-Conflux"));
    fireEvent.click(view.getByTestId("quick-launch-claude-Conflux"));

    await waitFor(() => {
      const alert = view.getByTestId("sidebar-action-error");
      assert.equal(alert.getAttribute("role"), "alert");
      assert.match(alert.textContent ?? "", /新建会话失败/);
      assert.match(alert.textContent ?? "", /409/);
    });
    assert.deepEqual(launches, [{ dir: "/Users/dev/code/Conflux", runtime: "claude" }]);

    // Busy lock released: the launcher is usable again immediately.
    fireEvent.click(view.getByTestId("sidebar-dir-new-Conflux"));
    assert.equal(
      (view.getByTestId("quick-launch-claude-Conflux") as HTMLButtonElement).disabled,
      false,
      "busy state must clear after a failed quick-create",
    );

    // Dismissing the alert clears it without touching anything else.
    fireEvent.click(view.getByLabelText("关闭错误提示"));
    await waitFor(() => {
      assert.equal(view.queryByTestId("sidebar-action-error"), null);
    });

    await settleAsync();
    assert.deepEqual(unhandledRejections, [], "quick-create rejection must not become an unhandled rejection");
  });

  it("inline rename rejection (HTTP 500) closes the editor, keeps the old name, and surfaces an alert", async () => {
    const project = makeProject();
    const thread = makeThread({
      id: "thr-managed-1",
      name: "managed-chat",
      kind: "managed",
      live: false,
    });
    const renames: Array<{ id: string; name: string }> = [];

    const view = render(
      withQueryClient(
        React.createElement(WorkspaceSidebar, {
          ...SIDEBAR_BASE_PROPS,
          projects: [project],
          threads: [thread],
          onRenameThread: async (id: string, name: string) => {
            renames.push({ id, name });
            throw new Error("HTTP 500：服务器内部错误");
          },
        }),
      ),
    );

    fireEvent.dblClick(view.getByTestId("sidebar-thread-thr-managed-1"));
    const input = view.getByTestId("sidebar-rename-input-thr-managed-1") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "renamed-hope" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      assert.match(view.getByTestId("sidebar-action-error").textContent ?? "", /重命名失败/);
      assert.match(view.getByTestId("sidebar-action-error").textContent ?? "", /500/);
    });
    // Editor closed and the row still shows the pre-rename name.
    assert.equal(view.queryByTestId("sidebar-rename-input-thr-managed-1"), null);
    assert.match(view.getByTestId("sidebar-thread-thr-managed-1").textContent ?? "", /managed-chat/);
    assert.deepEqual(renames, [{ id: "thr-managed-1", name: "renamed-hope" }]);

    await settleAsync();
    assert.deepEqual(unhandledRejections, [], "rename rejection must not become an unhandled rejection");
  });

  it("dismiss rejection (HTTP 500) surfaces an alert while the thread row stays put", async () => {
    const project = makeProject();
    const imported = makeThread({
      id: "thr-imported-1",
      name: "explicit-imported-cli",
      kind: "external",
      origin: "observed",
      imported_at: "2026-12-08T01:00:00Z",
      live: false,
      transcript_available: true,
    });
    const dismissed: string[] = [];

    const view = render(
      withQueryClient(
        React.createElement(WorkspaceSidebar, {
          ...SIDEBAR_BASE_PROPS,
          projects: [project],
          threads: [imported],
          onDismissThread: async (id: string) => {
            dismissed.push(id);
            throw new Error("HTTP 500：服务器重启中");
          },
        }),
      ),
    );

    fireEvent.click(view.getByTestId("sidebar-dismiss-thread-thr-imported-1"));

    await waitFor(() => {
      assert.match(view.getByTestId("sidebar-action-error").textContent ?? "", /移除会话失败/);
    });
    // The row is driven by props; a failed dismiss must not remove it.
    assert.ok(view.getByTestId("sidebar-thread-thr-imported-1"));
    assert.deepEqual(dismissed, ["thr-imported-1"]);

    await settleAsync();
    assert.deepEqual(unhandledRejections, [], "dismiss rejection must not become an unhandled rejection");
  });

  it("App keeps the thread (and its cached tree state) when POST /threads/:id/dismiss fails, showing the sidebar alert", async () => {
    const project = makeProject();
    const imported = makeThread({
      id: "thr-imported-1",
      name: "explicit-imported-cli",
      kind: "external",
      origin: "observed",
      imported_at: "2026-12-08T01:00:00Z",
      live: false,
      transcript_available: true,
    });
    const tree: WorkspaceTreeResponse = {
      projects: [project],
      threads: [imported],
      rooms: [],
      workflows: [],
      pending_approvals: [],
      cli_probes: [],
    };
    let dismissCalls = 0;
    let treeFetches = 0;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/threads/thr-imported-1/dismiss") && method === "POST") {
        dismissCalls += 1;
        return jsonRes({ message: "服务器重启中" }, 500);
      }
      if (url.includes("/workspace/tree")) {
        treeFetches += 1;
        return jsonRes(tree);
      }
      if (url.includes("/git/status")) return jsonRes({ branch: "", files: [], is_git_repo: false });
      if (url.includes("/threads/thr-imported-1/events")) return jsonRes({ events: [] });
      if (url.includes("/threads/thr-imported-1")) {
        return jsonRes({ thread: imported, runs: [], pending_approvals: [], checkpoints: [], queued_run_ids: [] });
      }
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
      return jsonRes({});
    }) as typeof fetch;

    const view = render(withQueryClient(React.createElement(App)));

    await waitFor(() => {
      assert.ok(view.getByTestId("sidebar-thread-thr-imported-1"));
    });
    const treeFetchesBefore = treeFetches;

    fireEvent.click(view.getByTestId("sidebar-dismiss-thread-thr-imported-1"));

    await waitFor(() => {
      const alert = view.getByTestId("sidebar-action-error");
      assert.equal(alert.getAttribute("role"), "alert");
      assert.match(alert.textContent ?? "", /移除会话失败/);
      assert.match(alert.textContent ?? "", /服务器重启中/);
    });
    assert.equal(dismissCalls, 1);
    // Local state (tree cache, remembered selection) must survive the failure.
    assert.ok(view.getByTestId("sidebar-thread-thr-imported-1"));
    assert.equal(
      treeFetches,
      treeFetchesBefore,
      "failed dismiss must not invalidate/refetch the workspace tree",
    );

    await settleAsync();
    assert.deepEqual(unhandledRejections, [], "dismiss failure must not become an unhandled rejection");
  });

  it("App header rename failure surfaces a transient alert next to the title, and never blames a switched-to thread", async () => {
    const project = makeProject();
    const active = makeThread({
      id: "thr-active-1",
      name: "active-session",
      kind: "managed",
      live: false,
      last_seen_at: "2026-12-08T02:00:00Z",
    });
    const other = makeThread({
      id: "thr-other-1",
      name: "other-session",
      kind: "managed",
      live: false,
      last_seen_at: "2026-12-08T01:00:00Z",
    });
    const tree: WorkspaceTreeResponse = {
      projects: [project],
      threads: [active, other],
      rooms: [],
      workflows: [],
      pending_approvals: [],
      cli_probes: [],
    };
    // Deferred rename: the rejection lands only after the test switches threads.
    const renameRejectors: Array<(reason: unknown) => void> = [];
    let failRenameNow = false;
    const respond = (t: AgentThread) => jsonRes({
      thread: t,
      runs: [],
      pending_approvals: [],
      checkpoints: [],
      queued_run_ids: [],
    });

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/name") && method === "POST") {
        if (failRenameNow) return jsonRes({ message: "名称已占用" }, 500);
        return new Promise<Response>((_resolve, reject) => {
          renameRejectors.push(reject);
        });
      }
      if (url.includes("/workspace/tree")) return jsonRes(tree);
      if (url.includes("/git/status")) return jsonRes({ branch: "", files: [], is_git_repo: false });
      if (url.includes("/threads/thr-active-1/events")) return jsonRes({ events: [] });
      if (url.includes("/threads/thr-other-1/events")) return jsonRes({ events: [] });
      if (url.includes("/threads/thr-active-1")) return respond(active);
      if (url.includes("/threads/thr-other-1")) return respond(other);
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
      return jsonRes({});
    }) as typeof fetch;

    const view = render(withQueryClient(React.createElement(App)));

    // The more recent thread is auto-selected into the header.
    await waitFor(() => {
      assert.match(view.getByTestId("header-thread-title").textContent ?? "", /active-session/);
    });

    // Commit a rename whose request will fail late, then switch threads.
    fireEvent.dblClick(view.getByTestId("header-thread-title"));
    const input = view.getByTestId("header-rename-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "renamed-hope" } });
    fireEvent.keyDown(input, { key: "Enter" });
    assert.equal(view.queryByTestId("header-rename-input"), null, "editor closes on commit");
    assert.equal(renameRejectors.length, 1);

    fireEvent.click(view.getByTestId("sidebar-thread-thr-other-1"));
    await waitFor(() => {
      assert.match(view.getByTestId("header-thread-title").textContent ?? "", /other-session/);
    });

    // The stale failure must NOT attach to the newly opened thread's header.
    renameRejectors[0](new Error("HTTP 500：服务器内部错误"));
    await settleAsync();
    assert.equal(view.queryByTestId("header-rename-error"), null);

    // Rename the now-active thread with an immediate failure: the alert shows
    // beside its title and the title keeps the pre-rename name.
    failRenameNow = true;
    fireEvent.dblClick(view.getByTestId("header-thread-title"));
    const secondInput = view.getByTestId("header-rename-input") as HTMLInputElement;
    fireEvent.change(secondInput, { target: { value: "clash-name" } });
    fireEvent.keyDown(secondInput, { key: "Enter" });

    await waitFor(() => {
      const alert = view.getByTestId("header-rename-error");
      assert.equal(alert.getAttribute("role"), "alert");
      assert.match(alert.textContent ?? "", /重命名失败/);
      assert.match(alert.textContent ?? "", /名称已占用/);
    });
    assert.match(view.getByTestId("header-thread-title").textContent ?? "", /other-session/);

    await settleAsync();
    assert.deepEqual(unhandledRejections, [], "header rename failure must not become an unhandled rejection");
  });

  it("remove-project failure (async and sync throw) surfaces the sidebar alert and keeps the directory row", async () => {
    const project = makeProject();
    const thread = makeThread({
      id: "thr-managed-1",
      name: "managed-chat",
      kind: "managed",
      live: false,
    });
    const removedIds: number[] = [];
    let failMode: "async" | "sync" = "async";

    const view = render(
      withQueryClient(
        React.createElement(WorkspaceSidebar, {
          ...SIDEBAR_BASE_PROPS,
          projects: [project],
          threads: [thread],
          onOpenImportSessions: () => {},
          onRemoveProject: (id: number) => {
            removedIds.push(id);
            if (failMode === "sync") {
              throw new Error("HTTP 409：项目正被会话使用");
            }
            return Promise.reject(new Error("HTTP 503：服务暂不可用"));
          },
        }),
      ),
    );

    // Async rejection path.
    fireEvent.click(view.getByTestId("sidebar-dir-menu-Conflux"));
    fireEvent.click(view.getByTestId("sidebar-dir-remove-Conflux"));
    await waitFor(() => {
      assert.match(view.getByTestId("sidebar-action-error").textContent ?? "", /移出项目失败/);
      assert.match(view.getByTestId("sidebar-action-error").textContent ?? "", /503/);
    });
    assert.ok(view.getByTestId("sidebar-dir-Conflux"), "project row must survive a failed removal");
    assert.deepEqual(removedIds, [1]);

    // Sync-throw path of the same wrapper.
    fireEvent.click(view.getByLabelText("关闭错误提示"));
    await waitFor(() => {
      assert.equal(view.queryByTestId("sidebar-action-error"), null);
    });
    failMode = "sync";
    fireEvent.click(view.getByTestId("sidebar-dir-menu-Conflux"));
    fireEvent.click(view.getByTestId("sidebar-dir-remove-Conflux"));
    await waitFor(() => {
      assert.match(view.getByTestId("sidebar-action-error").textContent ?? "", /移出项目失败/);
      assert.match(view.getByTestId("sidebar-action-error").textContent ?? "", /409/);
    });
    assert.deepEqual(removedIds, [1, 1]);

    await settleAsync();
    assert.deepEqual(unhandledRejections, [], "remove-project failure must not become an unhandled rejection");
  });
});

// One macrotask tick so any escaped rejection surfaces on the
// unhandledRejection listener before the canary assertion runs.
async function settleAsync() {
  await new Promise((resolve) => setTimeout(resolve, 30));
}
