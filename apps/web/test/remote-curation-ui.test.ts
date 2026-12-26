import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AgentThread, CliProbeEntry, Message, Project } from "@conflux/shared";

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

const { cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
const { WorkspaceSidebar } = await import("../src/components/WorkspaceSidebar.tsx");
const { ImportSessionsModal } = await import("../src/components/ImportSessionsModal.tsx");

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

function makeCall(overrides: Partial<Message> = {}): Message {
  return {
    id: 1,
    edge_id: null,
    from_session: "thr-console",
    to_session: "remote::node-mac::obs-call",
    from_name: "console",
    to_name: "被动会话",
    question: "在吗？",
    reply: null,
    status: "awaiting_approval",
    room_id: null,
    trace_id: null,
    hop_count: 1,
    created_at: "2026-12-21T09:00:00Z",
    replied_at: null,
    ...overrides,
  } as Message;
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

function mockFederationFetch(opts: { connected?: boolean } = {}) {
  const connected = opts.connected ?? true;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/federation/nodes")) {
      return jsonRes({
        nodes: [
          {
            node_id: "node-mac",
            base_url: "http://100.88.12.5:9527",
            hostname: "mac-studio",
            connected,
            thread_count: 99,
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
}

describe("Remote workspace curation: 1:1 local parity, strict Zone 2 sources, and drag-from-inbox adoption", () => {
  it("keeps unimported live observed sessions in Zone 1 only, shows managed/imported/MCP in Zone 2, and adopts via drag-and-drop", async () => {
    mockFederationFetch();
    const adoptedCalls: Array<{ threadId: string; projectId: number }> = [];
    const threads = [
      makeRemoteThread({ id: "remote::node-mac::m1", remote_thread_id: "m1", name: "远程托管", live: false }),
      makeRemoteThread({
        id: "remote::node-mac::imp-1",
        remote_thread_id: "imp-1",
        name: "已导入的远程历史",
        kind: "external",
        origin: "observed",
        imported_at: "2026-12-21T10:00:00Z",
        live: false,
      }),
      makeRemoteThread({
        id: "remote::node-mac::mcp-1",
        remote_thread_id: "mcp-1",
        name: "远程 MCP 会话",
        kind: "external",
        origin: "hook_mcp",
        live: false,
      }),
      makeRemoteThread({
        id: "remote::node-mac::obs-1",
        remote_thread_id: "obs-1",
        name: "远程活跃终端",
        kind: "external",
        origin: "observed",
        live: true,
      }),
      makeRemoteThread({
        id: "remote::node-mac::obs-2",
        remote_thread_id: "obs-2",
        name: "未整理目录活跃终端",
        kind: "external",
        origin: "observed",
        live: true,
        workdir: "/Users/dev/uncurated-noise",
      }),
      makeRemoteThread({
        id: "remote::node-mac::obs-approve",
        remote_thread_id: "obs-approve",
        name: "等待审批",
        kind: "external",
        origin: "observed",
        live: true,
        pending_approvals: 2,
      }),
    ];

    const view = render(
      withQueryClient(
        React.createElement(WorkspaceSidebar, {
          collapsed: false,
          projects: [],
          threads,
          activeCalls: [],
          activeThreadId: null,
          localHostname: "dev-win",
          curatedProjectsOnly: true,
          activeMachine: "node-mac",
          remoteProjects: REMOTE_PROJECTS,
          onSelectThread: () => {},
          onOpenNewWorkspace: () => {},
          onAdoptThread: async (threadId, projectId) => {
            adoptedCalls.push({ threadId, projectId });
          },
        }),
      ),
    );

    await waitFor(() => {
      assert.ok(view.getByTestId("sidebar-thread-remote::node-mac::m1"));
    });
    // Zone 2: managed (even stopped!), imported, and hook_mcp appear under the remote project.
    assert.ok(view.getByTestId("sidebar-thread-remote::node-mac::imp-1"));
    assert.ok(view.getByTestId("sidebar-thread-remote::node-mac::mcp-1"));
    assert.match(view.getByTestId("sidebar-dir-remote-api").textContent ?? "", /remote-api/);
    // Zone 2 NEVER auto-shows unimported observed sessions (local or remote).
    assert.equal(view.queryByTestId("sidebar-thread-remote::node-mac::obs-1"), null);
    assert.equal(view.queryByTestId("sidebar-thread-remote::node-mac::obs-2"), null);
    assert.equal(view.queryByTestId("sidebar-thread-remote::node-mac::obs-approve"), null);
    assert.equal(view.queryByTestId("sidebar-dir-uncurated-noise"), null);
    // Zone 1 shows live & attention sessions (matching local machine 1:1).
    assert.ok(view.getByTestId("inbox-thread-remote::node-mac::obs-1"));
    assert.ok(view.getByTestId("inbox-thread-remote::node-mac::obs-approve"));

    // Dragging an active observed session from Zone 1 onto a Zone 2 project folder adopts it.
    const dragData = new Map<string, string>();
    const dataTransfer = {
      effectAllowed: "none",
      dropEffect: "none",
      setData: (k: string, v: string) => dragData.set(k, v),
      getData: (k: string) => dragData.get(k) ?? "",
    };
    fireEvent.dragStart(view.getByTestId("inbox-thread-remote::node-mac::obs-1"), { dataTransfer });
    fireEvent.dragOver(view.getByTestId("sidebar-dir-remote-api"), { dataTransfer });
    fireEvent.drop(view.getByTestId("sidebar-dir-remote-api"), { dataTransfer });
    await waitFor(() => {
      assert.deepEqual(adoptedCalls, [{ threadId: "remote::node-mac::obs-1", projectId: 101 }]);
    });

    // Machine switcher count reflects curated visible threads (managed + imported + mcp + attention = 4).
    fireEvent.click(view.getByTestId("sidebar-machine-switcher-btn"));
    await waitFor(() => assert.ok(view.getByTestId("sidebar-machine-switcher-popover")));
    assert.match(
      view.getByTestId("machine-option-node-node-mac").textContent ?? "",
      /4 个会话/,
    );
  });

  it("shows empty Zone 2 on a remote machine with zero curated projects and keeps live/in-call sessions in Zone 1", async () => {
    mockFederationFetch();
    const threads = [
      makeRemoteThread({
        id: "remote::node-mac::obs-open",
        remote_thread_id: "obs-open",
        name: "当前打开",
        kind: "external",
        origin: "observed",
        live: true,
      }),
      makeRemoteThread({
        id: "remote::node-mac::obs-call",
        remote_thread_id: "obs-call",
        name: "来电中",
        kind: "external",
        origin: "observed",
        live: true,
      }),
    ];

    const view = render(
      withQueryClient(
        React.createElement(WorkspaceSidebar, {
          collapsed: false,
          projects: [],
          threads,
          activeCalls: [makeCall()],
          activeThreadId: "remote::node-mac::obs-open",
          localHostname: "dev-win",
          curatedProjectsOnly: true,
          activeMachine: "node-mac",
          remoteProjects: [],
          onSelectThread: () => {},
          onOpenNewWorkspace: () => {},
        }),
      ),
    );

    await waitFor(() => {
      assert.ok(view.getByTestId("inbox-thread-remote::node-mac::obs-open"));
    });
    assert.ok(view.getByTestId("inbox-thread-remote::node-mac::obs-call"));
    assert.ok(view.getByTestId("sidebar-remote-empty"));
    assert.equal(view.queryByTestId("sidebar-thread-remote::node-mac::obs-open"), null);
  });
});

describe("ImportSessionsModal remote mode", () => {
  it("fetches and imports via the loopback federation archive proxy", async () => {
    const requests: Array<{ url: string; method: string; body?: unknown }> = [];
    const session = {
      runtime: "claude",
      external_session_id: "sess-remote-77",
      cwd: "/Users/dev/remote-api",
      title: "远程历史会话",
      transcript_path: "/Users/dev/.claude/projects/x/sess-remote-77.jsonl",
      last_activity_at: "2026-12-21T09:30:00Z",
      online: false,
      already_imported: false,
    };
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      requests.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url.includes("/federation/nodes/node-mac/archive") && method === "GET") {
        return jsonRes({ sessions: [session] });
      }
      if (url.includes("/federation/nodes/node-mac/archive/import") && method === "POST") {
        return jsonRes(
          {
            thread: makeRemoteThread({
              id: "remote::node-mac::imported-77",
              name: "远程历史会话",
              kind: "external",
              origin: "observed",
              imported_at: "2026-12-22T08:00:00Z",
            }),
          },
          201,
        );
      }
      return jsonRes({});
    }) as typeof fetch;

    let importedId = "";
    const view = render(
      React.createElement(ImportSessionsModal, {
        open: true,
        initialDir: null,
        projects: REMOTE_PROJECTS,
        cliProbes: REMOTE_PROBES,
        remoteTarget: { nodeId: "node-mac", hostname: "mac-studio", connected: true },
        onClose: () => {},
        onImported: (threadId) => {
          importedId = threadId;
        },
      }),
    );

    await waitFor(() => {
      assert.match(view.getByTestId("import-sessions-remote-badge").textContent ?? "", /mac-studio · 远程/);
    });
    await waitFor(() => {
      assert.ok(view.getAllByTestId("import-session-row").length === 1);
    });
    assert.ok(
      requests.some((r) => r.method === "GET" && /\/federation\/nodes\/node-mac\/archive\?/.test(r.url)),
      "listing must go through the loopback federation archive proxy",
    );

    fireEvent.click(view.getByTestId("import-session-single-btn"));
    await waitFor(() => assert.equal(importedId, "remote::node-mac::imported-77"));
    const importReq = requests.find(
      (r) => r.method === "POST" && r.url.includes("/federation/nodes/node-mac/archive/import"),
    );
    assert.ok(importReq, "import must POST through the loopback proxy");
    assert.deepEqual(importReq?.body, {
      runtime: "claude",
      external_session_id: "sess-remote-77",
      ensure_project: true,
    });
  });
});

const REMOTE_ARCHIVE_SESSION = {
  runtime: "claude",
  external_session_id: "sess-remote-88",
  cwd: "/Users/dev/remote-api",
  title: "远程归档会话",
  transcript_path: "/Users/dev/.claude/projects/x/sess-remote-88.jsonl",
  last_activity_at: "2026-12-21T08:30:00Z",
  online: false,
  already_imported: false,
};

describe("Remote machine import entry points", () => {
  it("remote empty state triggers the import callback for that node", async () => {
    mockFederationFetch();
    const importCalls: Array<string | null | undefined> = [];
    const view = render(
      withQueryClient(
        React.createElement(WorkspaceSidebar, {
          collapsed: false,
          projects: [],
          threads: [],
          activeCalls: [],
          activeThreadId: null,
          localHostname: "dev-win",
          curatedProjectsOnly: true,
          activeMachine: "node-mac",
          remoteProjects: [],
          onSelectThread: () => {},
          onOpenNewWorkspace: () => {},
          onOpenImportSessions: (dirPath?: string | null) => {
            importCalls.push(dirPath ?? null);
          },
        }),
      ),
    );

    await waitFor(() => assert.ok(view.getByTestId("sidebar-remote-empty")));
    // The import button appears once the federation node list resolves.
    await waitFor(() => assert.ok(view.getByTestId("sidebar-remote-import-btn")));
    fireEvent.click(view.getByTestId("sidebar-remote-import-btn"));
    assert.deepEqual(importCalls, [null], "empty-state import must open the archive picker for this node");
  });

  it("remote directory menu renders for a connected node and imports that directory", async () => {
    mockFederationFetch();
    const importCalls: Array<string | null | undefined> = [];
    const view = render(
      withQueryClient(
        React.createElement(WorkspaceSidebar, {
          collapsed: false,
          projects: [],
          threads: [makeRemoteThread({ id: "remote::node-mac::m1", remote_thread_id: "m1" })],
          activeCalls: [],
          activeThreadId: null,
          localHostname: "dev-win",
          curatedProjectsOnly: true,
          activeMachine: "node-mac",
          remoteProjects: REMOTE_PROJECTS,
          onSelectThread: () => {},
          onOpenNewWorkspace: () => {},
          onOpenImportSessions: (dirPath?: string | null) => {
            importCalls.push(dirPath ?? null);
          },
        }),
      ),
    );

    await waitFor(() => assert.ok(view.getByTestId("sidebar-dir-remote-api")));
    // The overflow menu appears once the connected node list resolves.
    await waitFor(() => assert.ok(view.getByTestId("sidebar-dir-menu-remote-api")));
    fireEvent.click(view.getByTestId("sidebar-dir-menu-remote-api"));
    fireEvent.click(view.getByTestId("sidebar-dir-import-remote-api"));
    assert.deepEqual(importCalls, [REMOTE_PROJECTS[0].root_path]);
  });

  it("hides the remote directory import action when the node is disconnected", async () => {
    mockFederationFetch({ connected: false });
    const view = render(
      withQueryClient(
        React.createElement(WorkspaceSidebar, {
          collapsed: false,
          projects: [],
          threads: [makeRemoteThread({ id: "remote::node-mac::m1", remote_thread_id: "m1" })],
          activeCalls: [],
          activeThreadId: null,
          localHostname: "dev-win",
          curatedProjectsOnly: true,
          activeMachine: "node-mac",
          remoteProjects: REMOTE_PROJECTS,
          onSelectThread: () => {},
          onOpenNewWorkspace: () => {},
          onOpenImportSessions: () => {},
        }),
      ),
    );

    await waitFor(() => assert.ok(view.getByTestId("sidebar-dir-remote-api")));
    // Wait until the disconnected node verdict actually arrives (switcher label
    // reflects the federation node list), then the import action must be gone.
    await waitFor(() => {
      assert.match(
        view.getByTestId("sidebar-machine-switcher-btn").textContent ?? "",
        /mac-studio · 远程/,
      );
    });
    assert.ok(
      view.queryByTestId("sidebar-dir-menu-remote-api") === null,
      "disconnected nodes must not offer directory imports",
    );
  });
});

describe("ImportSessionsModal failure & disconnect handling", () => {
  it("shows the error state on a 503 and recovers after Retry", async () => {
    let archiveCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/federation/nodes/node-mac/archive")) {
        archiveCalls += 1;
        if (archiveCalls === 1) {
          return jsonRes({ message: "mac-studio 已断线，无法读取会话归档" }, 503);
        }
        return jsonRes({ sessions: [REMOTE_ARCHIVE_SESSION] });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      React.createElement(ImportSessionsModal, {
        open: true,
        initialDir: null,
        projects: REMOTE_PROJECTS,
        cliProbes: REMOTE_PROBES,
        remoteTarget: { nodeId: "node-mac", hostname: "mac-studio", connected: true },
        onClose: () => {},
        onImported: () => {},
      }),
    );

    await waitFor(() => {
      assert.match(
        view.getByTestId("import-sessions-modal").textContent ?? "",
        /mac-studio 已断线/,
      );
    });
    fireEvent.click(view.getByRole("button", { name: "重试" }));
    await waitFor(() => {
      assert.ok(view.getAllByTestId("import-session-row").length === 1);
    });
    assert.equal(archiveCalls, 2, "Retry must re-fetch the remote archive");
  });

  it("disables import actions and badges the dialog when the remote node is disconnected", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/federation/nodes/node-mac/archive")) {
        return jsonRes({ sessions: [REMOTE_ARCHIVE_SESSION] });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      React.createElement(ImportSessionsModal, {
        open: true,
        initialDir: null,
        projects: REMOTE_PROJECTS,
        cliProbes: REMOTE_PROBES,
        remoteTarget: { nodeId: "node-mac", hostname: "mac-studio", connected: false },
        onClose: () => {},
        onImported: () => {},
      }),
    );

    await waitFor(() => {
      assert.match(
        view.getByTestId("import-sessions-remote-badge").textContent ?? "",
        /已断线/,
      );
    });
    await waitFor(() => {
      assert.ok(view.getAllByTestId("import-session-row").length === 1);
    });
    const single = view.getByTestId("import-session-single-btn") as HTMLButtonElement;
    const batch = view.getByTestId("import-sessions-batch-btn") as HTMLButtonElement;
    assert.equal(single.disabled, true, "per-row import must be disabled while disconnected");
    assert.equal(batch.disabled, true, "batch import must be disabled while disconnected");
  });
});
