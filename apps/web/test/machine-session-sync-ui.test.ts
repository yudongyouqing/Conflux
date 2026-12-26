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
      if (url.includes("/federation/nodes/node-mac/workspace")) {
        return jsonRes({
          node_id: "node-mac",
          hostname: "mac-studio",
          connected: true,
          projects: [makeProject({ id: 2, name: "backend", root_path: "/Users/dev/backend" })],
          cli_probes: [],
        });
      }
      if (url.includes("/federation/nodes/")) {
        return jsonRes({ node_id: "node-empty", hostname: "linux-box", connected: true, projects: [], cli_probes: [] });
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

const NETWORK = {
  hostname: "dev-win",
  addresses: ["127.0.0.1"],
  preferred_ip: "100.88.12.1",
  port: 9527,
};

const GIT_STATUS = {
  is_git_repo: true,
  branch: "dev",
  base_branch: "dev",
  ahead: 0,
  behind: 0,
  dirty: false,
  files: [],
  total_additions: 0,
  total_deletions: 0,
};

const NODES = {
  nodes: [
    { node_id: "node-mac", base_url: "http://100.88.12.5:9527", hostname: "mac-studio", connected: true, thread_count: 2 },
  ],
  settings: { manual_peers: [], has_secret: false, auto_discovery: true },
};

const BACKEND_PROJECT = { id: 9, name: "backend", root_path: "/Users/dev/backend" } as const;

function baseTree(threads: AgentThread[]): WorkspaceTreeResponse {
  return {
    projects: [makeProject()],
    threads,
    rooms: [],
    workflows: [],
    pending_approvals: [],
    cli_probes: PROBES,
  };
}

function remoteWorkspaceRes(projectPaths: string[]) {
  return {
    node_id: "node-mac",
    hostname: "mac-studio",
    connected: true,
    projects: projectPaths.map((root_path, idx) =>
      makeProject({ id: 9 + idx, name: root_path.split("/").pop() ?? `proj-${idx}`, root_path }),
    ),
    cli_probes: [],
  };
}

describe("remote machine session flows on the real App", () => {
  it("boots directly onto the persisted remote machine's session", async () => {
    dom.window.localStorage.setItem("conflux.sidebar_machine_filter.v1", "node-mac");
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/workspace/tree")) {
        return jsonRes(baseTree([LOCAL_THREAD, REMOTE_MANAGED, REMOTE_OBSERVED_NOISE]));
      }
      if (url.includes("/system/network")) return jsonRes(NETWORK);
      if (url.includes("/git/status")) return jsonRes(GIT_STATUS);
      if (url.includes("/mesh/calls")) return jsonRes({ calls: [] });
      if (url.includes("/federation/nodes/")) return jsonRes(remoteWorkspaceRes([BACKEND_PROJECT.root_path]));
      if (url.includes("/federation/nodes")) return jsonRes(NODES);
      return jsonRes({});
    }) as typeof fetch;

    const view = render(withQueryClient(React.createElement(App)));

    // Startup lands on the Mac session — not the local one — and stays there
    // once the remote project registry resolves.
    await waitFor(() => {
      assert.match(view.getByTestId("header-thread-title").textContent ?? "", /Mac 远程构建/);
    });
    assert.equal(
      dom.window.localStorage.getItem("conflux.sidebar_machine_filter.v1"),
      "node-mac",
      "persisted machine filter survives the boot pick",
    );
    assert.ok(view.queryByTestId("sidebar-thread-thr-local-1") === null);
    assert.ok(view.getByTestId("sidebar-thread-remote::node-mac::thr-r1"));
  });

  it("reconciles a cold machine-switch pick once the remote project registry loads", async () => {
    const REMOTE_STRAY = makeThread({
      id: "remote::node-mac::thr-stray",
      remote_node_id: "node-mac",
      remote_thread_id: "thr-stray",
      project_id: null,
      name: "未整理目录的会话",
      host: "mac-studio",
      workdir: "/Users/dev/stray-dir",
      live: true,
      last_seen_at: "2026-12-22T10:00:00Z",
    });
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/workspace/tree")) {
        return jsonRes(baseTree([LOCAL_THREAD, REMOTE_MANAGED, REMOTE_STRAY]));
      }
      if (url.includes("/system/network")) return jsonRes(NETWORK);
      if (url.includes("/git/status")) return jsonRes(GIT_STATUS);
      if (url.includes("/mesh/calls")) return jsonRes({ calls: [] });
      if (url.includes("/federation/nodes/node-mac/workspace")) {
        // Registry loads noticeably after the switch, like a cold peer fetch.
        await new Promise((r) => setTimeout(r, 250));
        return jsonRes(remoteWorkspaceRes([BACKEND_PROJECT.root_path]));
      }
      if (url.includes("/federation/nodes")) return jsonRes(NODES);
      return jsonRes({});
    }) as typeof fetch;

    const view = render(withQueryClient(React.createElement(App)));
    await waitFor(() => {
      assert.match(view.getByTestId("header-thread-title").textContent ?? "", /本地工作流/);
    });

    fireEvent.click(view.getByTestId("sidebar-machine-switcher-btn"));
    await waitFor(() => assert.ok(view.getByTestId("sidebar-machine-switcher-popover")));
    fireEvent.click(view.getByTestId("machine-option-node-node-mac"));

    // Cold pick ran against an empty registry: the most recent remote thread wins.
    await waitFor(() => {
      assert.match(view.getByTestId("header-thread-title").textContent ?? "", /未整理目录的会话/);
    });
    // Once the registry resolves, the curated session replaces the stray pick.
    await waitFor(() => {
      assert.match(view.getByTestId("header-thread-title").textContent ?? "", /Mac 远程构建/);
    });
    assert.ok(
      view.queryByTestId("sidebar-thread-remote::node-mac::thr-stray") === null,
      "stray-directory session leaves the curated sidebar",
    );
    assert.ok(view.getByTestId("sidebar-dir-backend"), "curated remote project stays listed");
  });

  it("enters an imported session once the delayed workspace-tree refetch lands", async () => {
    const IMPORTED = makeThread({
      id: "thr-imported",
      name: "导入的历史",
      kind: "external",
      origin: "observed",
      imported_at: "2026-12-22T09:00:00Z",
      transcript_available: true,
      live: false,
    });
    let treeCalls = 0;
    let treeThreads: AgentThread[] = [LOCAL_THREAD];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/workspace/tree")) {
        treeCalls += 1;
        if (treeCalls > 1) await new Promise((r) => setTimeout(r, 250));
        return jsonRes(baseTree(treeThreads));
      }
      if (url.includes("/threads/archive/import") && method === "POST") {
        return jsonRes({ thread: IMPORTED }, 201);
      }
      if (url.includes("/threads/archive")) {
        return jsonRes({
          sessions: [
            {
              runtime: "claude",
              external_session_id: "sess-local-1",
              cwd: "/repo/conflux",
              title: "本地历史会话",
              transcript_path: "/repo/conflux/.claude/sess-local-1.jsonl",
              last_activity_at: "2026-12-20T09:00:00Z",
              online: false,
              already_imported: false,
            },
          ],
        });
      }
      if (url.includes("/system/network")) return jsonRes(NETWORK);
      if (url.includes("/git/status")) return jsonRes(GIT_STATUS);
      if (url.includes("/mesh/calls")) return jsonRes({ calls: [] });
      if (url.includes("/federation/nodes")) {
        return jsonRes({ nodes: [], settings: { manual_peers: [], has_secret: false, auto_discovery: true } });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(withQueryClient(React.createElement(App)));
    await waitFor(() => {
      assert.match(view.getByTestId("header-thread-title").textContent ?? "", /本地工作流/);
    });

    // Open the local archive picker from the project directory menu.
    fireEvent.click(view.getByTestId("sidebar-dir-menu-Conflux"));
    fireEvent.click(view.getByTestId("sidebar-dir-import-Conflux"));
    await waitFor(() => assert.ok(view.getByTestId("import-sessions-modal")));
    await waitFor(() => assert.ok(view.getAllByTestId("import-session-row").length === 1));

    // Import while the workspace-tree refetch is delayed: the explicit jump is
    // held (never auto-cleared) until the refetch lands with the new thread.
    treeThreads = [LOCAL_THREAD, IMPORTED];
    fireEvent.click(view.getByTestId("import-session-single-btn"));
    await waitFor(() => {
      assert.match(view.getByTestId("header-thread-title").textContent ?? "", /未选择工作区/);
    });
    await waitFor(() => {
      assert.match(view.getByTestId("header-thread-title").textContent ?? "", /导入的历史/);
    });
  });

  it("self-heals a ghost import id once the settled refetch proves it gone", async () => {
    const GHOST = makeThread({
      id: "thr-ghost",
      name: "幽灵会话",
      kind: "external",
      origin: "observed",
      imported_at: "2026-12-22T09:00:00Z",
      transcript_available: true,
      live: false,
    });
    let treeCalls = 0;
    const treeThreads: AgentThread[] = [LOCAL_THREAD];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/workspace/tree")) {
        treeCalls += 1;
        if (treeCalls > 1) await new Promise((r) => setTimeout(r, 250));
        // The settled refetch never includes the imported thread (e.g. the
        // import was rolled back or the session was dismissed server-side).
        return jsonRes(baseTree(treeThreads));
      }
      if (url.includes("/threads/archive/import") && method === "POST") {
        return jsonRes({ thread: GHOST }, 201);
      }
      if (url.includes("/threads/archive")) {
        return jsonRes({
          sessions: [
            {
              runtime: "claude",
              external_session_id: "sess-local-2",
              cwd: "/repo/conflux",
              title: "本地历史会话",
              transcript_path: "/repo/conflux/.claude/sess-local-2.jsonl",
              last_activity_at: "2026-12-20T09:00:00Z",
              online: false,
              already_imported: false,
            },
          ],
        });
      }
      if (url.includes("/system/network")) return jsonRes(NETWORK);
      if (url.includes("/git/status")) return jsonRes(GIT_STATUS);
      if (url.includes("/mesh/calls")) return jsonRes({ calls: [] });
      if (url.includes("/federation/nodes")) {
        return jsonRes({ nodes: [], settings: { manual_peers: [], has_secret: false, auto_discovery: true } });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(withQueryClient(React.createElement(App)));
    await waitFor(() => {
      assert.match(view.getByTestId("header-thread-title").textContent ?? "", /本地工作流/);
    });

    fireEvent.click(view.getByTestId("sidebar-dir-menu-Conflux"));
    fireEvent.click(view.getByTestId("sidebar-dir-import-Conflux"));
    await waitFor(() => assert.ok(view.getByTestId("import-sessions-modal")));
    await waitFor(() => assert.ok(view.getAllByTestId("import-session-row").length === 1));
    fireEvent.click(view.getByTestId("import-session-single-btn"));

    // The ghost id strands the pane only while the refetch is in flight…
    await waitFor(() => {
      assert.match(view.getByTestId("header-thread-title").textContent ?? "", /未选择工作区/);
    });
    // …then the settled refetch self-heals back to the machine's real session.
    await waitFor(() => {
      assert.match(view.getByTestId("header-thread-title").textContent ?? "", /本地工作流/);
    });
  });

  it("invalidates the remote workspace registry when creating a remote session in a fresh directory", async () => {
    const CREATED = makeThread({
      id: "remote::node-mac::thr-new",
      remote_node_id: "node-mac",
      remote_thread_id: "thr-new",
      project_id: null,
      name: "远程新会话",
      host: "mac-studio",
      workdir: "/Users/dev/newdir",
      live: true,
    });
    const requests: Array<{ url: string; method: string; body?: unknown }> = [];
    let created = false;
    let treeThreads: AgentThread[] = [LOCAL_THREAD, REMOTE_MANAGED];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      requests.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url.includes("/workspace/tree")) {
        if (created) treeThreads = [LOCAL_THREAD, REMOTE_MANAGED, CREATED];
        return jsonRes(baseTree(treeThreads));
      }
      if (url.includes("/system/network")) return jsonRes(NETWORK);
      if (url.includes("/git/status")) return jsonRes(GIT_STATUS);
      if (url.includes("/mesh/calls")) return jsonRes({ calls: [] });
      if (url.includes("/federation/nodes/node-mac/workspace")) {
        return jsonRes(
          remoteWorkspaceRes(
            created
              ? [BACKEND_PROJECT.root_path, "/Users/dev/newdir"]
              : [BACKEND_PROJECT.root_path],
          ),
        );
      }
      if (url.includes("/federation/nodes")) return jsonRes(NODES);
      if (url.includes("/threads") && method === "POST") {
        created = true;
        return jsonRes({ thread: CREATED }, 201);
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(withQueryClient(React.createElement(App)));
    await waitFor(() => {
      assert.match(view.getByTestId("header-thread-title").textContent ?? "", /本地工作流/);
    });

    // Switch to the remote machine, then create a workspace in a fresh directory.
    fireEvent.click(view.getByTestId("sidebar-machine-switcher-btn"));
    await waitFor(() => assert.ok(view.getByTestId("sidebar-machine-switcher-popover")));
    fireEvent.click(view.getByTestId("machine-option-node-node-mac"));
    await waitFor(() => {
      assert.match(view.getByTestId("header-thread-title").textContent ?? "", /Mac 远程构建/);
    });
    await waitFor(() => assert.ok(view.getByTestId("sidebar-dir-backend")));

    fireEvent.click(view.getByTestId("sidebar-new-workspace-btn"));
    await waitFor(() => assert.ok(view.getByTestId("new-workspace-modal")));
    fireEvent.change(view.getByTestId("new-workspace-dir-input"), {
      target: { value: "/Users/dev/newdir" },
    });
    fireEvent.click(view.getByTestId("new-agent-submit-btn"));

    const createReq = requests.find((r) => r.method === "POST" && r.url.endsWith("/threads"));
    assert.ok(createReq, "remote create must POST /threads");
    assert.equal(
      (createReq?.body as { remote_node_id?: string } | undefined)?.remote_node_id,
      "node-mac",
      "create must carry the remote node id",
    );

    // The remote workspace registry was invalidated, so the fresh directory
    // appears in Zone 2 without waiting out the 15s staleTime.
    await waitFor(() => assert.ok(view.getByTestId("sidebar-dir-newdir")));
    const workspaceGets = requests.filter(
      (r) => r.method === "GET" && r.url.includes("/federation/nodes/node-mac/workspace"),
    );
    assert.ok(workspaceGets.length >= 2, "remote-node-workspace must refetch after create");
    await waitFor(() => {
      assert.match(view.getByTestId("header-thread-title").textContent ?? "", /远程新会话/);
    });
  });
});
