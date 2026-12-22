import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AgentThread, CliProbeEntry, Project, WorkspaceTreeResponse } from "@conflux/shared";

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
const { default: App } = await import("../src/App.tsx");

const originalFetch = globalThis.fetch;
const activeClients: QueryClient[] = [];

function withQueryClient(node: React.ReactElement) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0, gcTime: 0 } },
  });
  activeClients.push(qc);
  return React.createElement(QueryClientProvider, { client: qc }, node);
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: 1,
    name: "Conflux",
    root_path: "/repo/conflux",
    default_branch: "dev",
    is_git_repo: true,
    created_at: "2026-12-20T00:00:00Z",
    updated_at: "2026-12-20T00:00:00Z",
    ...overrides,
  };
}

function makeThread(overrides: Partial<AgentThread> = {}): AgentThread {
  return {
    id: "thr-local-1",
    project_id: 1,
    name: "本地工作流",
    kind: "managed",
    runtime: "claude",
    state: "idle",
    approval_mode: "ask",
    incoming_call_mode: "auto",
    host: "dev-win",
    workdir: "/repo/conflux",
    worktree_path: null,
    worktree_branch: "dev",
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
    pid: null,
    parent_thread_id: null,
    last_synced_context_id: 0,
    last_seen_at: "2026-12-21T09:00:00Z",
    created_at: "2026-12-21T08:00:00Z",
    updated_at: "2026-12-21T09:00:00Z",
    live: true,
    pending_approvals: 0,
    ...overrides,
  } as AgentThread;
}

const PROBES: CliProbeEntry[] = [
  {
    runtime: "claude",
    label: "Claude Code",
    executable: "claude",
    available: true,
    resolved_path: "/bin/claude",
    version: "2.1.278",
    models: [],
    supports_steer: true,
  },
];

const LOCAL_THREAD = makeThread({ id: "thr-local-1", name: "本地工作流" });
const REMOTE_MANAGED = makeThread({
  id: "remote::node-mac::thr-r1",
  remote_node_id: "node-mac",
  remote_thread_id: "thr-r1",
  project_id: null,
  name: "Mac 远程构建",
  host: "mac-studio",
  workdir: "/Users/dev/backend",
  runtime: "codex",
  live: true,
});
const REMOTE_OBSERVED_NOISE = makeThread({
  id: "remote::node-mac::obs-1",
  remote_node_id: "node-mac",
  remote_thread_id: "obs-1",
  project_id: null,
  kind: "external",
  origin: "observed",
  name: "被动扫描的 CLI 会话",
  host: "mac-studio",
  workdir: "/Users/dev/backend",
  live: true,
});

beforeEach(() => {
  dom.window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  while (activeClients.length > 0) {
    activeClients.pop()?.clear();
  }
  globalThis.fetch = originalFetch;
});

describe("machine switch keeps the active session on the selected computer", () => {
  it("switching machines updates the active thread to the target machine's session, or null when empty", async () => {
    const tree: WorkspaceTreeResponse = {
      projects: [makeProject()],
      threads: [LOCAL_THREAD, REMOTE_MANAGED, REMOTE_OBSERVED_NOISE],
      rooms: [],
      workflows: [],
      pending_approvals: [],
      cli_probes: PROBES,
    };
    const network = {
      hostname: "dev-win",
      addresses: ["127.0.0.1"],
      preferred_ip: "100.88.12.1",
      port: 9527,
    };

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/workspace/tree")) return jsonRes(tree);
      if (url.includes("/system/network")) return jsonRes(network);
      if (url.includes("/git/status")) {
        return jsonRes({
          is_git_repo: true,
          branch: "dev",
          base_branch: "dev",
          ahead: 0,
          behind: 0,
          dirty: false,
          files: [],
          total_additions: 0,
          total_deletions: 0,
        });
      }
      if (url.includes("/mesh/calls")) return jsonRes({ calls: [] });
      if (url.includes("/federation/nodes/")) {
        return jsonRes({ node_id: "node-mac", hostname: "mac-studio", connected: true, projects: [], cli_probes: [] });
      }
      if (url.includes("/federation/nodes")) {
        return jsonRes({
          nodes: [
            { node_id: "node-mac", base_url: "http://100.88.12.5:9527", hostname: "mac-studio", connected: true, thread_count: 2 },
            { node_id: "node-empty", base_url: "http://100.88.12.9:9527", hostname: "linux-box", connected: true, thread_count: 0 },
          ],
          settings: { manual_peers: [], has_secret: false, auto_discovery: true },
        });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(withQueryClient(React.createElement(App)));

    // Startup on the local machine: the local session opens, remote noise stays out.
    await waitFor(() => {
      assert.match(view.getByTestId("header-thread-title").textContent ?? "", /本地工作流/);
    });
    assert.ok(view.getByTestId("sidebar-thread-thr-local-1"));

    // Switch to mac-studio: the active thread follows to its managed session —
    // never the passive unimported observed noise, never the previous machine's chat.
    fireEvent.click(view.getByTestId("sidebar-machine-switcher-btn"));
    await waitFor(() => assert.ok(view.getByTestId("sidebar-machine-switcher-popover")));
    fireEvent.click(view.getByTestId("machine-option-node-node-mac"));
    await waitFor(() => {
      assert.match(view.getByTestId("header-thread-title").textContent ?? "", /Mac 远程构建/);
    });
    assert.equal(dom.window.localStorage.getItem("conflux.sidebar_machine_filter.v1"), "node-mac");
    assert.ok(view.queryByTestId("sidebar-thread-thr-local-1") === null);
    assert.ok(view.getByTestId("sidebar-thread-remote::node-mac::thr-r1"));
    assert.ok(
      view.queryByTestId("sidebar-thread-remote::node-mac::obs-1") === null,
      "unimported passive remote observed session must stay out of the remote sidebar",
    );

    // Switch back to local: the remembered local session reopens.
    fireEvent.click(view.getByTestId("sidebar-machine-switcher-btn"));
    await waitFor(() => assert.ok(view.getByTestId("sidebar-machine-switcher-popover")));
    fireEvent.click(view.getByTestId("machine-option-local"));
    await waitFor(() => {
      assert.match(view.getByTestId("header-thread-title").textContent ?? "", /本地工作流/);
    });

    // A machine with zero workspace threads clears the active thread to the
    // clean empty workspace for THAT machine instead of keeping a foreign chat.
    fireEvent.click(view.getByTestId("sidebar-machine-switcher-btn"));
    await waitFor(() => assert.ok(view.getByTestId("sidebar-machine-switcher-popover")));
    fireEvent.click(view.getByTestId("machine-option-node-node-empty"));
    await waitFor(() => {
      assert.match(view.getByTestId("header-thread-title").textContent ?? "", /未选择工作区/);
    });
    assert.ok(view.queryByTestId("sidebar-thread-thr-local-1") === null);
  });
});
