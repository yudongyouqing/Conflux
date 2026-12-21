import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AgentThread, CliProbeEntry, Graph, Message, Project } from "@conflux/shared";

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

const { cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
const { ActivityRail } = await import("../src/components/ActivityRail.tsx");
const { WorkspaceSidebar } = await import("../src/components/WorkspaceSidebar.tsx");
const { NewWorkspaceModal } = await import("../src/components/NewWorkspaceModal.tsx");
const { WorkspaceToolPane } = await import("../src/components/WorkspaceToolPane.tsx");
const { LiveMeshGraph } = await import("../src/components/LiveMeshGraph.tsx");
const { AgentWorkbench } = await import("../src/components/AgentWorkbench.tsx");
const { CommandPalette } = await import("../src/components/CommandPalette.tsx");

function withQueryClient(node: React.ReactElement) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0 } },
  });
  return React.createElement(QueryClientProvider, { client: qc }, node);
}

const PROBES: CliProbeEntry[] = [
  {
    runtime: "claude",
    label: "Claude Code",
    executable: "claude",
    available: true,
    resolved_path: "/bin/claude",
    version: "2.1.278",
    models: ["claude-sonnet-4-6"],
    supports_steer: true,
  },
  {
    runtime: "codex",
    label: "Codex",
    executable: "codex",
    available: true,
    resolved_path: "/bin/codex",
    version: "0.164.0",
    models: ["gpt-5.3-codex"],
    supports_steer: true,
  },
  {
    runtime: "antigravity",
    label: "Antigravity",
    executable: "agy",
    available: true,
    resolved_path: "/bin/agy",
    version: "1.5.15",
    models: ["gemini-2.5-pro"],
    supports_steer: true,
  },
];

function makeThread(overrides: Partial<AgentThread> = {}): AgentThread {
  return {
    id: "claude-yuqi",
    project_id: 1,
    name: "Claude · 后端",
    kind: "managed",
    runtime: "claude",
    state: "idle",
    approval_mode: "ask",
    incoming_call_mode: "auto",
    host: "yuqi",
    workdir: "C:\\Projects\\my-app",
    worktree_path: null,
    worktree_branch: "feat/auth",
    base_branch: "main",
    pr_url: "https://github.com/demo/my-app/pull/42",
    preview_url: "http://localhost:5173",
    model: "claude-sonnet-4-6",
    instructions: null,
    extra_env: null,
    provider_thread_id: "sess-1",
    active_turn_id: null,
    pid: 1001,
    parent_thread_id: null,
    last_synced_context_id: 0,
    last_seen_at: "2026-11-26T00:00:00Z",
    created_at: "2026-11-26T00:00:00Z",
    updated_at: "2026-11-26T00:00:00Z",
    live: true,
    supports_steer: true,
    pending_approvals: 0,
    ...overrides,
  };
}

const originalFetch = globalThis.fetch;

beforeEach(() => {
  dom.window.localStorage.clear();
  dom.window.document.documentElement.dataset.theme = "dark";
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

describe("Conflux Workspace & MCP Agent Mesh Web UI", () => {
  it("ActivityRail shows live call badge and triggers navigation/collapse", () => {
    let selectedScreen = "workspace";
    let toggledSidebar = 0;
    const view = render(
      React.createElement(ActivityRail, {
        screen: "workspace",
        activeCallCount: 2,
        sidebarCollapsed: false,
        onSelectScreen: (s) => {
          selectedScreen = s;
        },
        onOpenConnect: () => {},
        onToggleTheme: () => {},
        onToggleSidebar: () => {
          toggledSidebar += 1;
        },
      }),
    );

    assert.equal(view.getByTestId("rail-active-calls-badge").textContent, "2");
    // Noise-reduced rail: no home, call-history, theme toggle, or standalone sidebar toggle buttons.
    assert.equal(view.queryByTestId("rail-home-btn"), null);
    assert.equal(view.queryByTestId("rail-history-btn"), null);
    assert.equal(view.queryByTestId("theme-toggle-btn"), null);
    assert.equal(view.queryByTestId("rail-sidebar-toggle-btn"), null);
    fireEvent.click(view.getByTestId("rail-brand-logo"));
    assert.equal(selectedScreen, "workspace");
    // On workspace, clicking rail-workspace-btn toggles the sidebar directly.
    fireEvent.click(view.getByTestId("rail-workspace-btn"));
    assert.equal(toggledSidebar, 1);
    fireEvent.click(view.getByTestId("rail-graph-btn"));
    assert.equal(selectedScreen, "graph");

    // Off workspace (e.g. on settings), clicking rail-workspace-btn returns to workspace instead of toggling.
    view.rerender(
      React.createElement(ActivityRail, {
        screen: "settings",
        activeCallCount: 2,
        sidebarCollapsed: true,
        onSelectScreen: (s) => {
          selectedScreen = s;
        },
        onOpenConnect: () => {},
        onToggleSidebar: () => {
          toggledSidebar += 1;
        },
      }),
    );
    fireEvent.click(view.getByTestId("rail-workspace-btn"));
    assert.equal(selectedScreen, "workspace");
    assert.equal(toggledSidebar, 1);
  });

  it("WorkspaceSidebar groups strictly by Host -> Directory -> Session and filters live calls", () => {
    const projects: Project[] = [
      {
        id: 1,
        name: "my-app",
        root_path: "C:\\Projects\\my-app",
        default_branch: "main",
        is_git_repo: true,
        created_at: "2026-11-26T00:00:00Z",
        updated_at: "2026-11-26T00:00:00Z",
      },
    ];
    const localThread = makeThread();
    const remoteThread = makeThread({
      id: "codex-mac",
      project_id: null,
      name: "Codex · mac-mini",
      kind: "external",
      runtime: "codex",
      host: "mac-mini",
      workdir: "/Users/yuqi/dev/ios-client",
      worktree_branch: null,
      pr_url: null,
      preview_url: null,
    });
    const activeCall: Message = {
      id: 11,
      edge_id: 1,
      from_session: localThread.id,
      to_session: remoteThread.id,
      from_name: localThread.name,
      to_name: remoteThread.name,
      question: "核对 auth.ts",
      reply: null,
      status: "pending",
      room_id: null,
      trace_id: "tr_a91f",
      hop_count: 1,
      created_at: "2026-11-26T00:00:00Z",
      replied_at: null,
    };

    let entered = "";
    // The sidebar now consumes federation-node queries, so it needs a client.
    const view = render(
      withQueryClient(
        React.createElement(WorkspaceSidebar, {
          collapsed: false,
          projects,
          threads: [localThread, remoteThread],
          activeCalls: [activeCall],
          activeThreadId: localThread.id,
          localHostname: "yuqi",
          onSelectThread: (id) => {
            entered = id;
          },
          onOpenNewWorkspace: () => {},
        }),
      ),
    );

    assert.ok(view.getByTestId("sidebar-host-yuqi"));
    assert.ok(view.queryByTestId("sidebar-host-mac-mini") === null);
    fireEvent.click(view.getByTestId("sidebar-machine-switcher-btn"));
    fireEvent.click(view.getByTestId("machine-option-host-mac-mini"));
    assert.ok(view.getByTestId("sidebar-host-mac-mini"));
    assert.ok(view.queryByTestId("sidebar-host-yuqi") === null);
    fireEvent.click(view.getByTestId("sidebar-thread-codex-mac"));
    assert.equal(entered, "codex-mac");
  });

  it("NewWorkspaceModal supports 3 workspace modes (direct / worktree / checkout PR)", async () => {
    let submittedBody: Record<string, unknown> | null = null;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/threads") && init?.method === "POST") {
        submittedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return new Response(JSON.stringify({ thread: makeThread({ id: "pr-42-ws" }) }), {
          status: 201,
        });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    let createdId = "";
    const view = render(
      React.createElement(NewWorkspaceModal, {
        open: true,
        onClose: () => {},
        projects: [],
        defaultDir: "C:\\Projects\\my-app",
        cliProbes: PROBES,
        onCreated: (t) => {
          createdId = t.id;
        },
      }),
    );

    fireEvent.click(view.getByTestId("ws-mode-pr"));
    fireEvent.change(view.getByTestId("new-workspace-pr-input"), { target: { value: "42" } });
    fireEvent.click(view.getByTestId("new-agent-submit-btn"));

    await waitFor(() => assert.equal(createdId, "pr-42-ws"));
    assert.equal(submittedBody?.workspace_mode, "pr");
    assert.equal(submittedBody?.pr_number, "42");
    assert.equal(submittedBody?.workdir, "C:\\Projects\\my-app");
  });

  it("WorkspaceToolPane renders Git/PR with 1-click Send Review to Agent, Embedded Terminal & Files", async () => {
    const thread = makeThread();
    const sentPrompts: string[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith(`/threads/${thread.id}/git/status`)) {
        return new Response(
          JSON.stringify({
            is_git_repo: true,
            branch: "feat/auth",
            base_branch: "main",
            worktree_path: null,
            dirty: true,
            files: [{ path: "src/auth.ts", status: "modified", staged: true, additions: 12, deletions: 2 }],
            gh_available: true,
          }),
          { status: 200 },
        );
      }
      if (url.includes(`/threads/${thread.id}/git/diff`)) {
        return new Response(
          JSON.stringify({ path: null, diff: "+ const leeway = 30;\n", truncated: false }),
          { status: 200 },
        );
      }
      if (url.endsWith(`/threads/${thread.id}/git/pr-detail`)) {
        return new Response(
          JSON.stringify({
            gh_available: true,
            pr: {
              number: 42,
              title: "feat(auth): add leeway",
              state: "OPEN",
              url: "https://github.com/demo/my-app/pull/42",
              head_branch: "feat/auth",
              base_branch: "main",
              is_draft: false,
              checks: [{ name: "ios auth", status: "fail", description: "missing doc" }],
              comments: [
                { id: "c1", author: "@reviewer", path: "src/auth.ts", line: 18, body: "限制上限 120s" },
              ],
            },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith(`/threads/${thread.id}/terminal/exec`) && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            ok: true,
            command: "npm test",
            cwd: thread.workdir,
            stdout: "12/12 passed",
            stderr: "",
            exit_code: 0,
            duration_ms: 42,
          }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const gitView = render(
      withQueryClient(
        React.createElement(WorkspaceToolPane, {
          thread,
          tool: "git",
          layout: "split",
          onSendPromptToAgent: (p) => {
            sentPrompts.push(p);
          },
        }),
      ),
    );

    await waitFor(() => assert.ok(gitView.getByTestId("git-pr-trigger")));
    fireEvent.click(gitView.getByTestId("git-pr-trigger"));
    await waitFor(() => assert.ok(gitView.getByTestId("send-review-fix-c1")));
    fireEvent.click(gitView.getByTestId("send-review-fix-c1"));
    assert.equal(sentPrompts.length, 1);
    assert.match(sentPrompts[0], /PR #42.*限制上限 120s/s);
    gitView.unmount();

    const termView = render(
      withQueryClient(
        React.createElement(WorkspaceToolPane, {
          thread,
          tool: "term",
          layout: "split",
          onSendPromptToAgent: () => {},
        }),
      ),
    );
    const termInp = termView.getByTestId("workspace-terminal-input");
    fireEvent.change(termInp, { target: { value: "npm test" } });
    fireEvent.keyDown(termInp, { key: "Enter" });
    await waitFor(() => assert.match(termView.container.textContent ?? "", /12\/12 passed/));
  });

  it("LiveMeshGraph renders Host -> Dir -> Session nodes, cycles call mode, and opens Audit Drawer", async () => {
    const graph: Graph = {
      nodes: [
        {
          id: "claude-yuqi",
          name: "Claude · 后端",
          kind: "managed",
          runtime: "claude",
          state: "idle",
          host: "yuqi",
          incoming_call_mode: "auto",
          project_id: 1,
          project_name: "my-app",
          workdir: "C:\\Projects\\my-app",
          worktree_branch: "feat/auth",
          pending_approvals: 0,
          context_count: 0,
          room_ids: [],
          live: true,
        },
        {
          id: "codex-mac",
          name: "Codex · mac-mini",
          kind: "external",
          runtime: "codex",
          state: "idle",
          host: "mac-mini",
          incoming_call_mode: "ask",
          external_session_id: "codex_m7710",
          project_id: null,
          project_name: null,
          workdir: "/Users/yuqi/dev/ios-client",
          worktree_branch: null,
          pending_approvals: 0,
          context_count: 0,
          room_ids: [],
          live: true,
        },
      ],
      edges: [],
    };
    const call: Message = {
      id: 77,
      edge_id: 1,
      from_session: "claude-yuqi",
      to_session: "codex-mac",
      from_name: "Claude · 后端",
      to_name: "Codex · mac-mini",
      question: "核对 iOS 客户端 JWT",
      context: "+ leeway = 30",
      reply: null,
      status: "awaiting_approval",
      room_id: null,
      trace_id: "tr_88ab",
      hop_count: 1,
      created_at: "2026-11-26T00:00:00Z",
      replied_at: null,
    };

    const hits: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      hits.push(`${init?.method ?? "GET"} ${String(input)}`);
      return new Response(JSON.stringify({ ok: true, message: { ...call, status: "pending" } }), {
        status: 200,
      });
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(LiveMeshGraph, {
          graph,
          activeCalls: [call],
          allCalls: [call],
          localHostname: "yuqi",
          onEnterWorkspace: () => {},
        }),
      ),
    );

    assert.ok(view.getByTestId("mesh-node-claude-yuqi"));
    assert.ok(view.getByTestId("mesh-node-codex-mac"));

    fireEvent.click(view.getByTestId("node-call-mode-claude-yuqi"));
    await waitFor(() =>
      assert.ok(hits.some((h) => h.includes("POST") && h.includes("/threads/claude-yuqi/call-mode"))),
    );

    fireEvent.click(view.getByTestId("mesh-edge-pill-77"));
    assert.ok(view.getByTestId("audit-approve-btn"));
    fireEvent.click(view.getByTestId("audit-approve-btn"));
    await waitFor(() =>
      assert.ok(hits.some((h) => h.includes("POST") && h.includes("/mesh/calls/77/approve"))),
    );
  });

  it("WorkspaceToolPane supports inline Diff annotations (queue + batch send)", async () => {
    const thread = makeThread();
    const sentPrompts: string[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(`/threads/${thread.id}/git/status`)) {
        return new Response(
          JSON.stringify({
            is_git_repo: true,
            branch: "feat/auth",
            base_branch: "main",
            worktree_path: null,
            dirty: true,
            files: [{ path: "src/auth.ts", status: "modified", staged: false, additions: 2, deletions: 0 }],
            gh_available: true,
          }),
          { status: 200 },
        );
      }
      if (url.includes(`/threads/${thread.id}/git/diff`)) {
        return new Response(
          JSON.stringify({
            path: "src/auth.ts",
            diff: "diff --git a/src/auth.ts b/src/auth.ts\n+++ b/src/auth.ts\n@@ -1,1 +1,2 @@\n export function verify() {}\n+const leeway = 30;\n",
            truncated: false,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith(`/threads/${thread.id}/git/pr-detail`)) {
        return new Response(JSON.stringify({ gh_available: true, pr: null }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(WorkspaceToolPane, {
          thread,
          tool: "git",
          layout: "split",
          onSendPromptToAgent: (p) => {
            sentPrompts.push(p);
          },
        }),
      ),
    );

    // Line index 4 is "+const leeway = 30;"
    await waitFor(() => assert.ok(view.getByTestId("diff-annotate-btn-4")));
    fireEvent.click(view.getByTestId("diff-annotate-btn-4"));
    const textarea = view.getByTestId("diff-note-textarea");
    fireEvent.change(textarea, { target: { value: "把 leeway 上限校验成 120s" } });
    fireEvent.click(view.getByTestId("diff-note-queue-btn"));

    assert.ok(view.getByTestId("diff-queued-note-4"));
    fireEvent.click(view.getByTestId("diff-send-all-notes-btn"));

    await waitFor(() => assert.equal(sentPrompts.length, 1));
    assert.match(sentPrompts[0], /File: src\/auth\.ts/);
    assert.match(sentPrompts[0], /Line: 2/);
    assert.match(sentPrompts[0], /把 leeway 上限校验成 120s/);
  });

  it("AgentWorkbench renders collapsible MCP PeerCallCard and jumps to partner workspace", async () => {
    const localThread = makeThread();
    const remoteThread = makeThread({
      id: "codex-mac",
      name: "Codex · mac-mini",
      kind: "external",
      runtime: "codex",
      host: "mac-mini",
      workdir: "/Users/yuqi/dev/ios-client",
    });
    const call: Message = {
      id: 77,
      edge_id: 1,
      from_session: localThread.id,
      to_session: remoteThread.id,
      from_name: localThread.name,
      to_name: remoteThread.name,
      question: "核对 iOS 客户端 JWT 容错",
      context: "+ leeway = 30",
      reply: "已同步 Swift TokenValidator",
      status: "replied",
      room_id: null,
      trace_id: "tr_peer",
      hop_count: 1,
      created_at: "2026-11-26T00:00:00Z",
      replied_at: "2026-11-26T00:01:00Z",
    };

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(`/threads/${localThread.id}`)) {
        return new Response(
          JSON.stringify({ thread: localThread, approvals: [], checkpoints: [], runs: [] }),
          { status: 200 },
        );
      }
      if (url.includes(`/threads/${localThread.id}/events`)) {
        return new Response(JSON.stringify({ events: [] }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    let jumpedTo = "";
    const view = render(
      withQueryClient(
        React.createElement(AgentWorkbench, {
          threadId: localThread.id,
          cliProbes: PROBES,
          allThreads: [localThread, remoteThread],
          peerCalls: [call],
          onResolveApproval: () => {},
          onSelectThread: (id) => {
            jumpedTo = id;
          },
          forkModalOpen: false,
          onSetForkModalOpen: () => {},
        }),
      ),
    );

    await waitFor(() => assert.ok(view.getByTestId("peer-call-card-77")));
    assert.match(view.getByTestId("peer-call-card-77").textContent ?? "", /核对 iOS 客户端 JWT 容错/);
    assert.match(view.getByTestId("peer-call-card-77").textContent ?? "", /已同步 Swift TokenValidator/);

    fireEvent.click(view.getByTestId("peer-call-jump-77"));
    assert.equal(jumpedTo, "codex-mac");
  });

  it("CommandPalette fuzzy-filters workspaces, navigates on click, and closes on Esc", () => {
    const localThread = makeThread();
    const remoteThread = makeThread({
      id: "codex-mac",
      name: "Codex · mac-mini",
      kind: "external",
      runtime: "codex",
      host: "mac-mini",
      workdir: "/Users/yuqi/dev/ios-client",
    });

    const selected: string[] = [];
    let closedCount = 0;
    const view = render(
      React.createElement(CommandPalette, {
        open: true,
        onClose: () => {
          closedCount += 1;
        },
        threads: [localThread, remoteThread],
        activeThreadId: localThread.id,
        localHostname: "yuqi",
        isSplit: true,
        sidebarCollapsed: false,
        onSelectThread: (id) => {
          selected.push(id);
        },
        onSelectTool: () => {},
        onSelectScreen: () => {},
        onOpenNewWorkspace: () => {},
        onOpenConnect: () => {},
        onToggleSplit: () => {},
        onToggleSidebar: () => {},
        onToggleTheme: () => {},
      }),
    );

    const input = view.getByTestId("command-palette-input");
    fireEvent.change(input, { target: { value: "mac-mini" } });
    assert.ok(view.getByTestId("palette-item-thread-codex-mac"));
    // Companion split and call-history actions are gone from the palette.
    assert.equal(view.queryByTestId("palette-companion-thread-codex-mac"), null);
    assert.equal(view.queryByTestId("palette-item-tool-peer"), null);
    assert.equal(view.queryByTestId("palette-item-action-history"), null);
    fireEvent.click(view.getByTestId("palette-item-thread-codex-mac"));
    assert.deepEqual(selected, ["codex-mac"]);
    assert.equal(closedCount, 1);

    fireEvent.keyDown(window, { key: "Escape" });
    assert.equal(closedCount, 2);
  });

  it("NewWorkspaceModal folds advanced fields behind progressive disclosure and closes on Esc", () => {
    let closed = 0;
    const view = render(
      React.createElement(NewWorkspaceModal, {
        open: true,
        onClose: () => {
          closed += 1;
        },
        projects: [],
        defaultDir: "C:\\Projects\\my-app",
        cliProbes: PROBES,
        onCreated: () => {},
      }),
    );

    const advToggle = view.getByTestId("new-workspace-advanced-toggle");
    assert.equal(advToggle.getAttribute("aria-expanded"), "false");
    fireEvent.click(advToggle);
    assert.equal(advToggle.getAttribute("aria-expanded"), "true");

    fireEvent.keyDown(window, { key: "Escape" });
    assert.equal(closed, 1);
  });

  it("WorkspaceSidebar keeps delegated workers out of Zone 2 folders and Zone 1 inbox unless they need a human", () => {
    const projects: Project[] = [
      {
        id: 1,
        name: "my-app",
        root_path: "C:\\Projects\\my-app",
        default_branch: "main",
        is_git_repo: true,
        created_at: "2026-11-26T00:00:00Z",
        updated_at: "2026-11-26T00:00:00Z",
      },
    ];
    const orchestrator = makeThread();
    const delegatedWorker = makeThread({
      id: "delegated-worker-1",
      name: "[委派] claude-my-app",
      origin: "delegated",
      parent_thread_id: orchestrator.id,
      state: "running",
      pending_approvals: 0,
    });

    globalThis.fetch = (async () => new Response(JSON.stringify({ nodes: [] }), { status: 200 })) as typeof fetch;

    // Quiet auto-mode worker: invisible in Zone 2 project folders AND Zone 1 inbox.
    const quiet = render(
      withQueryClient(
        React.createElement(WorkspaceSidebar, {
          collapsed: false,
          projects,
          threads: [orchestrator, delegatedWorker],
          activeCalls: [],
          activeThreadId: orchestrator.id,
          localHostname: "yuqi",
          onSelectThread: () => {},
          onOpenNewWorkspace: () => {},
        }),
      ),
    );
    assert.ok(quiet.getByTestId("sidebar-thread-claude-yuqi"));
    assert.equal(quiet.queryByTestId("sidebar-thread-delegated-worker-1"), null);
    assert.equal(quiet.queryByTestId("inbox-thread-delegated-worker-1"), null);
    quiet.unmount();

    // ask-mode worker with a pending approval pops into Zone 1 for 1-click review.
    const waiting = render(
      withQueryClient(
        React.createElement(WorkspaceSidebar, {
          collapsed: false,
          projects,
          threads: [
            orchestrator,
            makeThread({
              id: "delegated-worker-1",
              name: "[委派] claude-my-app",
              origin: "delegated",
              parent_thread_id: orchestrator.id,
              state: "waiting_approval",
              pending_approvals: 1,
            }),
          ],
          activeCalls: [],
          activeThreadId: orchestrator.id,
          localHostname: "yuqi",
          onSelectThread: () => {},
          onOpenNewWorkspace: () => {},
        }),
      ),
    );
    assert.ok(waiting.getByTestId("inbox-thread-delegated-worker-1"));
    assert.ok(waiting.getByTestId("inbox-approval-badge-delegated-worker-1"));
    // ...but still never clutters the curated Zone 2 project folder.
    assert.equal(waiting.queryByTestId("sidebar-thread-delegated-worker-1"), null);
    waiting.unmount();

    // Opening the worker makes it reachable in Zone 2 while active.
    const opened = render(
      withQueryClient(
        React.createElement(WorkspaceSidebar, {
          collapsed: false,
          projects,
          threads: [orchestrator, delegatedWorker],
          activeCalls: [],
          activeThreadId: "delegated-worker-1",
          localHostname: "yuqi",
          onSelectThread: () => {},
          onOpenNewWorkspace: () => {},
        }),
      ),
    );
    assert.ok(opened.getByTestId("sidebar-thread-delegated-worker-1"));
  });

  it("LiveMeshGraph renders delegated worker nodes with the 委派 badge", () => {
    const graph: Graph = {
      nodes: [
        {
          id: "claude-yuqi",
          name: "Claude · 后端",
          kind: "managed",
          runtime: "claude",
          state: "idle",
          host: "yuqi",
          incoming_call_mode: "auto",
          project_id: 1,
          project_name: "my-app",
          workdir: "C:\\Projects\\my-app",
          worktree_branch: "feat/auth",
          pending_approvals: 0,
          context_count: 0,
          room_ids: [],
          live: true,
          origin: "managed",
          parent_thread_id: null,
        },
        {
          id: "delegated-worker-1",
          name: "[委派] claude-my-app",
          kind: "managed",
          runtime: "claude",
          state: "running",
          host: "yuqi",
          incoming_call_mode: "auto",
          project_id: 1,
          project_name: "my-app",
          workdir: "C:\\Projects\\my-app",
          worktree_branch: "conflux/delegated-abc123",
          pending_approvals: 0,
          context_count: 0,
          room_ids: [],
          live: true,
          origin: "delegated",
          parent_thread_id: "claude-yuqi",
        },
      ],
      edges: [],
    };

    globalThis.fetch = (async () => new Response(JSON.stringify({ calls: [] }), { status: 200 })) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(LiveMeshGraph, {
          graph,
          activeCalls: [],
          allCalls: [],
          localHostname: "yuqi",
          onEnterWorkspace: () => {},
        }),
      ),
    );

    assert.ok(view.getByTestId("mesh-node-delegated-worker-1"));
    const badge = view.getByTestId("mesh-delegated-badge-delegated-worker-1");
    assert.match(badge.textContent ?? "", /委派/);
    // The orchestrator node carries no delegation marker.
    assert.equal(view.queryByTestId("mesh-delegated-badge-claude-yuqi"), null);
    assert.match(view.getByTestId("mesh-node-delegated-worker-1").textContent ?? "", /委派 Worker/);
  });
});
