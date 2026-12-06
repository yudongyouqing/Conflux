import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  AgentThread,
  ArchivedSessionSummary,
  CliProbeEntry,
  Graph,
  Project,
  ThreadDetailResponse,
  ThreadTranscriptResponse,
  WorkspaceTreeResponse,
} from "@conflux/shared";
import { applyLiveEventToCache } from "../src/use-live-events";

// Bootstrap JSDOM before importing @testing-library/react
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
if (!dom.window.HTMLElement.prototype.scrollIntoView) {
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
}

const { cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
const { AgentWorkbench } = await import("../src/components/AgentWorkbench.tsx");
const { SettingsView } = await import("../src/components/SettingsView.tsx");
const { WorkspaceSidebar } = await import("../src/components/WorkspaceSidebar.tsx");

const originalFetch = globalThis.fetch;

function withQueryClient(node: React.ReactElement) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0 } },
  });
  return React.createElement(QueryClientProvider, { client: qc }, node);
}

function makeThread(overrides: Partial<AgentThread> = {}): AgentThread {
  return {
    id: "obs-claude-1",
    project_id: 1,
    name: "Claude · 外部会话",
    kind: "external",
    origin: "observed",
    runtime: "claude",
    state: "running",
    approval_mode: "ask",
    incoming_call_mode: "auto",
    host: "yuqi-desktop",
    workdir: "C:\\Projects\\my-app",
    worktree_path: null,
    worktree_branch: null,
    base_branch: "main",
    pr_url: null,
    preview_url: null,
    external_session_id: "sess-ext-1",
    transcript_path: "C:\\Users\\.claude\\projects\\x\\sess-ext-1.jsonl",
    transcript_available: true,
    model: null,
    instructions: null,
    extra_env: null,
    provider_thread_id: null,
    active_turn_id: null,
    pid: 4242,
    parent_thread_id: null,
    last_synced_context_id: 0,
    last_seen_at: "2026-12-01T00:00:00Z",
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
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

const TRANSCRIPT: ThreadTranscriptResponse = {
  thread_id: "obs-claude-1",
  runtime: "claude",
  available: true,
  items: [
    {
      id: "o10",
      role: "user",
      kind: "text",
      text: "帮我修一下登录 bug",
      timestamp: "2026-12-01T10:00:00Z",
      raw_offset: 10,
    },
    {
      id: "o120",
      role: "assistant",
      kind: "text",
      text: "已修复，改动 auth.ts。",
      timestamp: "2026-12-01T10:01:00Z",
      raw_offset: 120,
    },
  ],
  next_cursor: 200,
  has_more_before: false,
};

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

beforeEach(() => {
  dom.window.localStorage.clear();
  dom.window.document.documentElement.dataset.theme = "dark";
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

describe("Unified execution lock & transcript workbench UI", () => {
  it("locks the composer while running, streams the read-only transcript, and offers worktree fork", async () => {
    const thread = makeThread({
      lock: {
        locked: true,
        reason: "external_busy",
        source: "local_scanner",
        host: "yuqi-desktop",
        updated_at: "2026-12-01T10:00:00Z",
      },
    });
    let takeoverBody: Record<string, unknown> | null = null;
    let selectedId = "";
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/threads/obs-claude-1/transcript")) return jsonRes(TRANSCRIPT);
      if (url.includes("/settings/takeover") && !init?.method) {
        return jsonRes({ takeover_mode: "resume_wait" });
      }
      if (url.includes("/threads/obs-claude-1/takeover")) {
        takeoverBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return jsonRes({ ok: true, mode: "worktree_fork", thread: makeThread({ id: "fork-wt-9", kind: "managed" }) });
      }
      if (url.includes("/threads/obs-claude-1")) {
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

    const view = render(
      withQueryClient(
        React.createElement(AgentWorkbench, {
          threadId: "obs-claude-1",
          cliProbes: PROBES,
          allThreads: [thread],
          onResolveApproval: () => {},
          onSelectThread: (id: string) => {
            selectedId = id;
          },
          forkModalOpen: false,
          onSetForkModalOpen: () => {},
        }),
      ),
    );

    await waitFor(() => {
      assert.ok(view.getByTestId("session-lock-banner"));
    });
    assert.match(view.getByTestId("session-lock-banner").textContent ?? "", /yuqi-desktop/);
    assert.match(view.getByTestId("session-lock-banner").textContent ?? "", /已锁定/);
    assert.equal((view.getByTestId("workbench-composer-input") as HTMLTextAreaElement).disabled, true);
    assert.equal(view.getByTestId("composer-send-btn").getAttribute("disabled"), "");

    // Read-only transcript renders historical items instead of a blank panel.
    await waitFor(() => {
      assert.ok(view.getByTestId("thread-transcript-view"));
    });
    assert.match(view.container.textContent ?? "", /帮我修一下登录 bug/);
    assert.match(view.container.textContent ?? "", /已修复，改动 auth\.ts/);

    // The lock bar offers a worktree fork that jumps to the new session.
    fireEvent.click(view.getByTestId("lock-worktree-fork-btn"));
    await waitFor(() => {
      assert.equal(selectedId, "fork-wt-9");
    });
    assert.equal((takeoverBody as { mode?: string } | null)?.mode, "worktree_fork");
  });

  it("unlocks the composer as soon as the lock clears", async () => {
    const locked = makeThread({
      lock: {
        locked: true,
        reason: "external_busy",
        source: "local_scanner",
        host: "yuqi-desktop",
        updated_at: "2026-12-01T10:00:00Z",
      },
    });
    let current = locked;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/threads/obs-claude-1/transcript")) return jsonRes(TRANSCRIPT);
      if (url.includes("/settings/takeover")) return jsonRes({ takeover_mode: "resume_wait" });
      if (url.includes("/threads/obs-claude-1")) {
        return jsonRes({
          thread: current,
          runs: [],
          pending_approvals: [],
          checkpoints: [],
          queued_run_ids: [],
        });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(AgentWorkbench, {
          threadId: "obs-claude-1",
          cliProbes: PROBES,
          allThreads: [current],
          onResolveApproval: () => {},
          onSelectThread: () => {},
          forkModalOpen: false,
          onSetForkModalOpen: () => {},
        }),
      ),
    );
    await waitFor(() => {
      assert.ok(view.getByTestId("session-lock-banner"));
    });

    current = makeThread({
      state: "idle",
      lock: {
        locked: false,
        reason: null,
        source: "local_scanner",
        host: "yuqi-desktop",
        updated_at: "2026-12-01T10:05:00Z",
      },
    });
    // React Query refetch on window focus is unavailable in jsdom; force a
    // remount instead which exercises the same unlocked render path.
    cleanup();
    const view2 = render(
      withQueryClient(
        React.createElement(AgentWorkbench, {
          threadId: "obs-claude-1",
          cliProbes: PROBES,
          allThreads: [current],
          onResolveApproval: () => {},
          onSelectThread: () => {},
          forkModalOpen: false,
          onSetForkModalOpen: () => {},
        }),
      ),
    );
    await waitFor(() => {
      assert.ok(view2.getByTestId("workbench-composer-input"));
    });
    await waitFor(() => {
      assert.equal(
        (view2.getByTestId("workbench-composer-input") as HTMLTextAreaElement).disabled,
        false,
      );
    });
    assert.equal(view2.queryByTestId("session-lock-banner"), null);
  });
});

describe("Takeover policy settings & archive search UI", () => {
  it("SettingsView persists the takeover mode via PUT /settings/takeover", async () => {
    let putBody: Record<string, unknown> | null = null;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/settings/takeover")) {
        if (init?.method === "PUT") {
          putBody = JSON.parse(String(init.body)) as Record<string, unknown>;
          return jsonRes(putBody);
        }
        return jsonRes({ takeover_mode: "resume_wait" });
      }
      if (url.includes("/mica/status")) {
        return jsonRes({ available: false, running: false, executable: "mica", panes: [] });
      }
      return jsonRes({ settings: {} });
    }) as typeof fetch;

    const view = render(
      withQueryClient(React.createElement(SettingsView, { cliProbes: PROBES, onSelectTheme: () => {} })),
    );
    await waitFor(() => {
      assert.ok(view.getByTestId("takeover-mode-resume-wait"));
    });
    fireEvent.click(view.getByTestId("takeover-mode-worktree-fork"));
    await waitFor(() => {
      assert.equal((putBody as { takeover_mode?: string } | null)?.takeover_mode, "worktree_fork");
    });
  });

  it("WorkspaceSidebar pins running sessions first with a lock badge and imports archived sessions", async () => {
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
    const idleThread = makeThread({
      id: "idle-1",
      name: "空闲会话",
      state: "idle",
      external_session_id: "sess-idle",
      lock: {
        locked: false,
        reason: null,
        source: "local_scanner",
        host: "yuqi-desktop",
        updated_at: "2026-12-01T00:00:00Z",
      },
    });
    const runningThread = makeThread({
      id: "running-1",
      name: "运行中会话",
      state: "running",
      external_session_id: "sess-running",
      lock: {
        locked: true,
        reason: "external_busy",
        source: "local_scanner",
        host: "yuqi-desktop",
        updated_at: "2026-12-01T00:01:00Z",
      },
    });

    const archived: ArchivedSessionSummary[] = [
      {
        runtime: "claude",
        external_session_id: "sess-old-99",
        cwd: "C:\\Projects\\my-app",
        title: "两周前的重构",
        transcript_path: null,
        last_activity_at: "2026-11-15T00:00:00Z",
      },
    ];
    let importedBody: Record<string, unknown> | null = null;
    let selectedId = "";
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/threads/archive/import")) {
        importedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return jsonRes({ thread: makeThread({ id: "imported-1" }) }, 201);
      }
      if (url.includes("/threads/archive")) return jsonRes({ sessions: archived });
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(WorkspaceSidebar, {
          collapsed: false,
          projects,
          threads: [idleThread, runningThread],
          activeCalls: [],
          activeThreadId: null,
          localHostname: "yuqi-desktop",
          onSelectThread: (id: string) => {
            selectedId = id;
          },
          onOpenNewWorkspace: () => {},
        }),
      ),
    );

    const rows = view.container.querySelectorAll('[data-testid^="sidebar-thread-"]');
    assert.equal(
      rows[0].getAttribute("data-testid"),
      "sidebar-thread-running-1",
      "running/locked sessions pin to the top",
    );
    assert.ok(view.getByTestId("sidebar-lock-badge-running-1"));

    fireEvent.click(view.getByTestId("archive-toggle-btn"));
    fireEvent.change(view.getByTestId("archive-search-input"), { target: { value: "重构" } });
    await waitFor(() => {
      assert.ok(view.getByTestId("archive-result-row"));
    });
    fireEvent.click(view.getByTestId("archive-import-btn"));
    await waitFor(() => {
      assert.equal(selectedId, "imported-1");
    });
    assert.equal((importedBody as { external_session_id?: string } | null)?.external_session_id, "sess-old-99");
  });
});

describe("Full-first then incremental SSE cache merge", () => {
  it("patches workspace-tree, thread-detail, and graph incrementally without redundant refetches", () => {
    const qc = new QueryClient();
    const invalidations: unknown[] = [];
    const scheduleInvalidate = (key: readonly unknown[]) => {
      invalidations.push(key);
    };

    const initialThread = makeThread({
      id: "obs-claude-1",
      name: "初始标题",
      state: "idle",
      live: true,
    });
    const initialTree: WorkspaceTreeResponse = {
      projects: [],
      threads: [initialThread],
      rooms: [],
      workflows: [],
      pending_approvals: [],
      cli_probes: PROBES,
    };
    const initialDetail: ThreadDetailResponse = {
      thread: initialThread,
      runs: [],
      pending_approvals: [],
      checkpoints: [],
      queued_run_ids: [],
    };
    const initialGraph: Graph = {
      nodes: [
        {
          id: "obs-claude-1",
          name: "初始标题",
          kind: "external",
          runtime: "claude",
          state: "idle",
          host: "yuqi-desktop",
          incoming_call_mode: "auto",
          external_session_id: "sess-abc",
          project_id: 1,
          project_name: "my-app",
          workdir: "C:\\Projects\\my-app",
          worktree_branch: null,
          pending_approvals: 0,
          context_count: 0,
          room_ids: [],
          live: true,
        },
      ],
      edges: [],
    };

    qc.setQueryData(["workspace-tree"], initialTree);
    qc.setQueryData(["thread-detail", "obs-claude-1"], initialDetail);
    qc.setQueryData(["graph"], initialGraph);

    // 1. session.lock_changed updates lock in place with zero refetches.
    applyLiveEventToCache(
      qc,
      {
        id: 1,
        type: "session.lock_changed",
        thread_id: "obs-claude-1",
        ts: "2026-12-05T00:00:00Z",
        payload: {
          lock: {
            locked: true,
            reason: "external_busy",
            source: "local_scanner",
            host: "yuqi-desktop",
            updated_at: "2026-12-05T00:00:00Z",
          },
        },
      },
      scheduleInvalidate,
    );
    assert.equal(invalidations.length, 0);
    assert.equal(qc.getQueryData<WorkspaceTreeResponse>(["workspace-tree"])?.threads[0].lock?.locked, true);
    assert.equal(
      qc.getQueryData<ThreadDetailResponse>(["thread-detail", "obs-claude-1"])?.thread.lock?.locked,
      true,
    );

    // 2. thread.updated patches existing live thread across tree, detail, and graph with zero refetches.
    applyLiveEventToCache(
      qc,
      {
        id: 2,
        type: "thread.updated",
        thread_id: "obs-claude-1",
        ts: "2026-12-05T00:00:01Z",
        payload: {
          action: "lock_engaged",
          thread: { ...initialThread, name: "运行中标题", state: "running", live: true },
        },
      },
      scheduleInvalidate,
    );
    assert.equal(invalidations.length, 0);
    assert.equal(qc.getQueryData<WorkspaceTreeResponse>(["workspace-tree"])?.threads[0].name, "运行中标题");
    assert.equal(qc.getQueryData<Graph>(["graph"])?.nodes[0].state, "running");

    // 3. presence_offline marks thread offline in tree/detail and removes it from live graph with zero refetches.
    applyLiveEventToCache(
      qc,
      {
        id: 3,
        type: "thread.updated",
        thread_id: "obs-claude-1",
        ts: "2026-12-05T00:00:02Z",
        payload: { action: "presence_offline", thread_id: "obs-claude-1" },
      },
      scheduleInvalidate,
    );
    assert.equal(invalidations.length, 0);
    assert.equal(qc.getQueryData<WorkspaceTreeResponse>(["workspace-tree"])?.threads[0].live, false);
    assert.equal(qc.getQueryData<Graph>(["graph"])?.nodes.length, 0);

    // 4. deleted removes thread cleanly with zero refetches.
    applyLiveEventToCache(
      qc,
      {
        id: 4,
        type: "thread.updated",
        thread_id: "obs-claude-1",
        ts: "2026-12-05T00:00:03Z",
        payload: { action: "deleted" },
      },
      scheduleInvalidate,
    );
    assert.equal(invalidations.length, 0);
    assert.equal(qc.getQueryData<WorkspaceTreeResponse>(["workspace-tree"])?.threads.length, 0);
    assert.equal(qc.getQueryData(["thread-detail", "obs-claude-1"]), undefined);

    // 5. Brand-new online thread prepends into tree and coalesces a graph sync.
    const freshThread = makeThread({ id: "new-codex-2", runtime: "codex", live: true });
    applyLiveEventToCache(
      qc,
      {
        id: 5,
        type: "thread.updated",
        thread_id: "new-codex-2",
        ts: "2026-12-05T00:00:04Z",
        payload: { action: "discovered", thread: freshThread },
      },
      scheduleInvalidate,
    );
    assert.equal(qc.getQueryData<WorkspaceTreeResponse>(["workspace-tree"])?.threads[0].id, "new-codex-2");
    assert.deepEqual(invalidations, [["graph"]]);
  });
});

describe("Dual-zone sidebar inbox & denoised project tree", () => {
  it("surfaces live sessions in flat inbox, separates noise dirs, caps history at 3 with expand-more, and drops empty placeholders", async () => {
    const projects: Project[] = [
      {
        id: 1,
        name: "muiltchat",
        root_path: "C:\\Projects\\muiltchat",
        default_branch: "main",
        is_git_repo: true,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
      },
      {
        id: 2,
        name: "empty-repo",
        root_path: "C:\\Projects\\empty-repo",
        default_branch: "main",
        is_git_repo: true,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
      },
      {
        id: 3,
        name: ".codex",
        root_path: "C:\\Users\\alice\\.codex",
        default_branch: null,
        is_git_repo: false,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
      },
      {
        id: 4,
        name: "alice",
        root_path: "C:\\Users\\alice",
        default_branch: null,
        is_git_repo: false,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
      },
      {
        id: 5,
        name: "app",
        root_path: "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1120.6357.0_x64__2p2nqsd0c76g0\\app",
        default_branch: null,
        is_git_repo: false,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
      },
      {
        id: 6,
        name: "empty-non-git",
        root_path: "C:\\Users\\alice\\Documents\\Codex\\2026-11-22\\x20",
        default_branch: null,
        is_git_repo: false,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
      },
    ];
    const offlineHistory = Array.from({ length: 5 }, (_, i) =>
      makeThread({
        id: `hist-${i + 1}`,
        project_id: 1,
        workdir: "C:\\Projects\\muiltchat",
        name: `历史会话 ${i + 1}`,
        state: "idle",
        live: false,
        last_seen_at: `2026-12-0${i + 1}T10:00:00Z`,
      }),
    );
    const liveNoise = makeThread({
      id: "live-home-1",
      project_id: 4,
      workdir: "C:\\Users\\alice",
      name: "家目录活跃会话",
      state: "idle",
      live: true,
      last_seen_at: "2026-12-06T12:00:00Z",
    });
    const codexHistory = makeThread({
      id: "codex-hist-1",
      project_id: 3,
      workdir: "C:\\Users\\alice\\.codex",
      name: "codex 配置会话",
      state: "idle",
      live: false,
    });
    const codexAppHistory = makeThread({
      id: "codex-app-1",
      project_id: 5,
      workdir: "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1120.6357.0_x64__2p2nqsd0c76g0\\app",
      name: "codex app 会话",
      state: "idle",
      live: false,
    });
    const emptyGhostShell = makeThread({
      id: "ext-ghost-empty",
      project_id: 1,
      workdir: "C:\\Projects\\muiltchat",
      name: "claude-muiltchat",
      origin: "hook_mcp",
      state: "idle",
      live: false,
      transcript_available: false,
      transcript_path: null,
    });

    globalThis.fetch = (async () => jsonRes({ nodes: [], sessions: [] })) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(WorkspaceSidebar, {
          collapsed: false,
          projects,
          threads: [...offlineHistory, liveNoise, codexHistory, codexAppHistory, emptyGhostShell],
          activeCalls: [],
          activeThreadId: null,
          localHostname: "yuqi-desktop",
          onSelectThread: () => {},
          onOpenNewWorkspace: () => {},
        }),
      ),
    );

    // Zone 1: Flat live inbox shows the live session immediately at the top.
    assert.ok(view.getByTestId("sidebar-live-inbox"));
    assert.ok(view.getByTestId("inbox-thread-live-home-1"));

    // Zone 2: Real repo shows default 3 most recent historical sessions + Show More (2 hidden).
    assert.ok(view.getByTestId("sidebar-thread-hist-5"));
    assert.ok(view.getByTestId("sidebar-thread-hist-4"));
    assert.ok(view.getByTestId("sidebar-thread-hist-3"));
    assert.equal(view.queryByTestId("sidebar-thread-hist-2"), null);

    fireEvent.click(view.getByTestId("dir-expand-more-muiltchat"));
    assert.ok(view.getByTestId("sidebar-thread-hist-2"));
    assert.ok(view.getByTestId("sidebar-thread-hist-1"));

    // Empty Git repo stays as a compact launcher (no "暂无工作区"), while empty non-Git dirs disappear completely.
    assert.ok(view.getByTestId("sidebar-dir-empty-repo"));
    assert.equal(view.queryByTestId("sidebar-dir-empty-non-git"), null);
    assert.equal(view.queryByText("暂无工作区"), null);

    // Disconnected empty MCP/hook ghost shells without transcripts are hidden.
    assert.equal(view.queryByTestId("sidebar-thread-ext-ghost-empty"), null);

    // Non-project noise dirs (.codex, home dir, WindowsApps install dir) are collapsed under "其他目录".
    assert.equal(view.queryByTestId("sidebar-dir-.codex"), null);
    assert.equal(view.queryByTestId("sidebar-dir-app"), null);
    fireEvent.click(view.getByTestId("sidebar-other-dirs-toggle"));
    assert.ok(view.getByTestId("sidebar-dir-.codex"));
    assert.ok(view.getByTestId("sidebar-dir-alice"));
    assert.ok(view.getByTestId("sidebar-dir-app"));
  });
});
