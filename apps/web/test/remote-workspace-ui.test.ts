import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AgentThread, CliProbeEntry, Project } from "@conflux/shared";

const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", {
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

const { cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
const { WorkspaceSidebar } = await import("../src/components/WorkspaceSidebar.tsx");
const { NewWorkspaceModal } = await import("../src/components/NewWorkspaceModal.tsx");
const { WorkspaceToolPane } = await import("../src/components/WorkspaceToolPane.tsx");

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

const REMOTE_PROJECTS: Project[] = [
  {
    id: 101,
    name: "remote-api",
    root_path: "/Users/dev/remote-api",
    default_branch: "main",
    is_git_repo: true,
    created_at: "2026-12-20T00:00:00Z",
    updated_at: "2026-12-20T00:00:00Z",
  },
];

const REMOTE_PROBES: CliProbeEntry[] = [
  {
    runtime: "claude",
    label: "Claude Code",
    executable: "claude",
    available: true,
    resolved_path: "/usr/local/bin/claude",
    version: "2.2.0",
    models: ["claude-sonnet-4-6"],
    supports_steer: true,
  },
  {
    runtime: "codex",
    label: "Codex",
    executable: "codex",
    available: false,
    resolved_path: null,
    version: null,
    models: [],
    supports_steer: true,
  },
];

function makeRemoteThread(overrides: Partial<AgentThread> = {}): AgentThread {
  return {
    id: "remote::node-mac::thr-1",
    remote_node_id: "node-mac",
    remote_thread_id: "thr-1",
    project_id: null,
    name: "Mac 远程会话",
    kind: "managed",
    runtime: "claude",
    state: "idle",
    approval_mode: "ask",
    incoming_call_mode: "auto",
    host: "mac-studio",
    workdir: "/Users/dev/remote-api",
    worktree_path: null,
    worktree_branch: "main",
    base_branch: "main",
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

describe("Remote workspace UI: remote projects, remote create modal, and remote tool pane", () => {
  it("WorkspaceSidebar lists remoteProjects with 0 threads, enables remote quick-launch with remote probes, and disables + 新建 when disconnected", async () => {
    const launched: Array<{ dir: string; runtime: string }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/federation/nodes")) {
        return jsonRes({
          nodes: [
            {
              node_id: "node-mac",
              base_url: "http://100.88.12.5:9527",
              hostname: "mac-studio",
              connected: true,
              thread_count: 0,
            },
            {
              node_id: "node-offline",
              base_url: "http://100.88.12.9:9527",
              hostname: "linux-down",
              connected: false,
              thread_count: 0,
            },
          ],
          settings: { manual_peers: [], has_secret: false, auto_discovery: true },
        });
      }
      if (url.includes("/system/network")) {
        return jsonRes({ hostname: "dev-win", addresses: ["127.0.0.1"], preferred_ip: "127.0.0.1", port: 9527 });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(WorkspaceSidebar, {
          collapsed: false,
          projects: [],
          threads: [],
          activeCalls: [],
          activeThreadId: null,
          localHostname: "dev-win",
          activeMachine: "node-mac",
          remoteProjects: REMOTE_PROJECTS,
          remoteCliProbes: REMOTE_PROBES,
          onSelectThread: () => {},
          onOpenNewWorkspace: () => {},
          onQuickCreateSession: (dir, rt) => {
            launched.push({ dir, runtime: rt });
          },
        }),
      ),
    );

    await waitFor(() => {
      assert.ok(view.getByTestId("sidebar-dir-remote-api"));
      assert.match(view.getByTestId("sidebar-machine-switcher-btn").textContent ?? "", /mac-studio · 远程/);
    });
    const newBtn = view.getByTestId("sidebar-new-workspace-btn") as HTMLButtonElement;
    assert.equal(newBtn.disabled, false);

    // Quick-launch menu on remote project reflects remote CLI availability (claude enabled, codex disabled).
    fireEvent.click(view.getByTestId("sidebar-dir-new-remote-api"));
    const claudeBtn = view.getByTestId("quick-launch-claude-remote-api") as HTMLButtonElement;
    const codexBtn = view.getByTestId("quick-launch-codex-remote-api") as HTMLButtonElement;
    assert.equal(claudeBtn.disabled, false);
    assert.equal(codexBtn.disabled, true);
    fireEvent.click(claudeBtn);
    assert.deepEqual(launched, [{ dir: "/Users/dev/remote-api", runtime: "claude" }]);

    // Disconnected remote node disables + 新建 button cleanly.
    view.rerender(
      withQueryClient(
        React.createElement(WorkspaceSidebar, {
          collapsed: false,
          projects: [],
          threads: [],
          activeCalls: [],
          activeThreadId: null,
          localHostname: "dev-win",
          activeMachine: "node-offline",
          remoteProjects: [],
          remoteCliProbes: [],
          onSelectThread: () => {},
          onOpenNewWorkspace: () => {},
        }),
      ),
    );
    await waitFor(() => {
      assert.equal((view.getByTestId("sidebar-new-workspace-btn") as HTMLButtonElement).disabled, true);
    });
  });

  it("NewWorkspaceModal submits remote_node_id for connected remote targets and blocks submit when disconnected", async () => {
    let submitted: Record<string, unknown> | null = null;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/threads") && init?.method === "POST") {
        submitted = JSON.parse(String(init.body)) as Record<string, unknown>;
        return jsonRes({ thread: makeRemoteThread() }, 201);
      }
      return jsonRes({});
    }) as typeof fetch;

    let createdId = "";
    const view = render(
      React.createElement(NewWorkspaceModal, {
        open: true,
        onClose: () => {},
        projects: REMOTE_PROJECTS,
        cliProbes: REMOTE_PROBES,
        remoteTarget: { nodeId: "node-mac", hostname: "mac-studio", connected: true },
        onCreated: (t) => {
          createdId = t.id;
        },
      }),
    );

    assert.match(view.getByTestId("new-workspace-remote-badge").textContent ?? "", /mac-studio · 远程/);
    fireEvent.click(view.getByTestId("new-agent-submit-btn"));
    await waitFor(() => {
      assert.equal(createdId, "remote::node-mac::thr-1");
    });
    assert.equal(submitted?.remote_node_id, "node-mac");
    assert.equal(submitted?.workdir, "/Users/dev/remote-api");

    // Disconnected remote target shows warning banner and disables submit.
    view.rerender(
      React.createElement(NewWorkspaceModal, {
        open: true,
        onClose: () => {},
        projects: REMOTE_PROJECTS,
        cliProbes: REMOTE_PROBES,
        remoteTarget: { nodeId: "node-mac", hostname: "mac-studio", connected: false },
        onCreated: () => {},
      }),
    );
    assert.ok(view.getByTestId("new-workspace-remote-disconnected"));
    assert.equal((view.getByTestId("new-agent-submit-btn") as HTMLButtonElement).disabled, true);
  });

  it("WorkspaceToolPane hides local open-system-terminal button for remote federated threads while keeping Files tree working", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/fs/tree")) {
        return jsonRes({
          root: "/Users/dev/remote-api",
          path: "",
          entries: [{ name: "README.md", path: "README.md", kind: "file", size: 42 }],
        });
      }
      if (url.includes("/git/status")) {
        return jsonRes({
          is_git_repo: true,
          branch: "main",
          base_branch: "main",
          ahead: 0,
          behind: 0,
          dirty: false,
          files: [],
          total_additions: 0,
          total_deletions: 0,
        });
      }
      if (url.includes("/mica/status")) {
        return jsonRes({ available: false, running: false, panes: [] });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(WorkspaceToolPane, {
          thread: makeRemoteThread(),
          tool: "term",
          layout: "split",
          onSendPromptToAgent: () => {},
        }),
      ),
    );

    assert.ok(view.queryByTestId("open-system-terminal-btn") === null);
    assert.ok(view.getByTestId("remote-federated-tool-pane"));

    // Switch to files tab and confirm remote tree loads via /threads/remote::.../fs/tree.
    view.rerender(
      withQueryClient(
        React.createElement(WorkspaceToolPane, {
          thread: makeRemoteThread(),
          tool: "files",
          layout: "split",
          onSendPromptToAgent: () => {},
        }),
      ),
    );
    await waitFor(() => {
      assert.match(view.container.textContent ?? "", /README\.md/);
    });
  });
});
