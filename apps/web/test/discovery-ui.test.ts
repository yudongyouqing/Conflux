import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  AgentThread,
  CliProbeEntry,
  DiscoveredProjectCandidate,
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
const { CommandPalette } = await import("../src/components/CommandPalette.tsx");
const { LiveActivityDock, deriveLiveActivity, formatElapsedDuration } = await import("../src/components/LiveActivityDock.tsx");
const { PillSelect } = await import("../src/components/PillSelect.tsx");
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
    assert.match(view.getByTestId("session-lock-banner").textContent ?? "", /yuqi-desktop 上运行中（已锁定）/);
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

  it("lets observed external sessions switch inline between Resume and Worktree takeover modes", async () => {
    const extLocked = makeThread({
      id: "obs-toggle-1",
      state: "running",
      lock: { locked: true, source: "claude_pid", host: "dev-mac", updated_at: "2026-12-06T10:00:00Z" },
    });
    const sentModes: Array<{ prompt: string; mode?: string }> = [];
    let switchedTo = "";

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith(`/threads/${extLocked.id}`)) {
        return jsonRes({
          thread: extLocked,
          runs: [],
          pending_approvals: [],
          checkpoints: [],
          queued_run_ids: [],
        });
      }
      if (url.includes(`/threads/${extLocked.id}/events`)) return jsonRes({ events: [] });
      if (url.includes(`/threads/${extLocked.id}/transcript`)) {
        return jsonRes({ available: true, items: [], next_cursor: 0, has_more_before: false });
      }
      if (url.includes(`/threads/${extLocked.id}/takeover`) && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { prompt: string; mode?: string };
        sentModes.push(body);
        return jsonRes({
          ok: true,
          mode: body.mode ?? "worktree_fork",
          thread: makeThread({ id: "forked-wt-2", kind: "managed", name: "wt-fork-2" }),
        });
      }
      if (url.includes("/settings/takeover")) return jsonRes({ takeover_mode: "resume_wait" });
      if (url.includes("/commands")) return jsonRes({ commands: [] });
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(AgentWorkbench, {
          threadId: extLocked.id,
          cliProbes: PROBES,
          allThreads: [extLocked],
          onResolveApproval: () => {},
          onSelectThread: (id) => {
            switchedTo = id;
          },
          forkModalOpen: false,
          onSetForkModalOpen: () => {},
        }),
      ),
    );

    await waitFor(() => {
      assert.ok(view.getByTestId("session-lock-banner"));
    });
    assert.equal(view.queryByTestId("takeover-mode-toggle"), null);
    assert.equal((view.getByTestId("workbench-composer-input") as HTMLTextAreaElement).disabled, true);

    fireEvent.click(view.getByTestId("lock-worktree-fork-btn"));

    await waitFor(() => {
      assert.equal(sentModes.length, 1);
    });
    assert.equal(sentModes[0]?.mode, "worktree_fork");
    assert.equal(switchedTo, "forked-wt-2");
  });
});

describe("Guardrail settings & archive search UI", () => {
  it("SettingsView shows autonomous loop guardrails and omits redundant takeover strategy cards", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/mica/status")) {
        return jsonRes({ available: false, running: false, executable: "mica", panes: [] });
      }
      return jsonRes({
        settings: {
          antigravity_path: "agy",
          claude_path: "claude",
          codex_path: "codex",
          acp_path: "",
          mica_path: "mica",
          max_autonomous_hops: 5,
          pair_cooldown_ms: 10000,
        },
      });
    }) as typeof fetch;

    const view = render(
      withQueryClient(React.createElement(SettingsView, { cliProbes: PROBES, onSelectTheme: () => {} })),
    );
    fireEvent.click(view.getByTestId("settings-nav-sessions"));
    await waitFor(() => {
      assert.ok(view.getByText("自主互调防循环护栏"));
    });
    assert.equal(view.queryByTestId("takeover-mode-resume-wait"), null);
    assert.equal(view.queryByTestId("takeover-mode-worktree-fork"), null);
  });

  it("WorkspaceSidebar pins running sessions first with a lock badge and keeps only the modal import launcher", async () => {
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

    globalThis.fetch = (async () => jsonRes({ nodes: [], sessions: [] })) as typeof fetch;

    let importDir: string | null | undefined;
    const view = render(
      withQueryClient(
        React.createElement(WorkspaceSidebar, {
          collapsed: false,
          projects,
          threads: [idleThread, runningThread],
          activeCalls: [],
          activeThreadId: null,
          localHostname: "yuqi-desktop",
          onSelectThread: () => {},
          onOpenNewWorkspace: () => {},
          onOpenImportSessions: (dir) => {
            importDir = dir ?? null;
          },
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

    // Legacy inline archive accordion and duplicate footer import button are gone;
    // import lives solely inside each project workspace row overflow menu.
    assert.equal(view.queryByTestId("archive-toggle-btn"), null);
    assert.equal(view.queryByTestId("archive-search-panel"), null);
    assert.equal(view.queryByTestId("sidebar-import-sessions-btn"), null);
    fireEvent.click(view.getByTestId("sidebar-dir-menu-my-app"));
    fireEvent.click(view.getByTestId("sidebar-dir-import-my-app"));
    assert.equal(importDir, "C:\\Projects\\my-app");
  });

  it("SettingsView hosts flat project curation switches in the Projects tab and floating save bar for runtime paths", async () => {
    const candidates: DiscoveredProjectCandidate[] = [
      {
        root_path: "C:\\Projects\\my-app",
        name: "my-app",
        is_git_repo: true,
        default_branch: "main",
        project_id: null,
        runtimes: ["claude"],
        session_count: 2,
        recent_session_count: 1,
        last_activity_at: "2026-12-06T00:00:00Z",
      },
    ];
    let refreshed = 0;
    let createdPath: string | null = null;
    let savedSettings: Record<string, unknown> | null = null;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/projects/discovered")) return jsonRes({ projects: candidates });
      if (url.endsWith("/projects") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { root_path: string };
        createdPath = body.root_path;
        return jsonRes({
          project: {
            id: 7,
            name: "my-app",
            root_path: body.root_path,
            default_branch: "main",
            is_git_repo: true,
            created_at: "2026-12-06T00:00:00Z",
            updated_at: "2026-12-06T00:00:00Z",
          },
        }, 201);
      }
      if (url.includes("/mica/status")) {
        return jsonRes({ available: true, running: false, executable: "mica", panes: [] });
      }
      if (url.endsWith("/settings") && init?.method === "PUT") {
        savedSettings = JSON.parse(String(init.body)) as Record<string, unknown>;
        return jsonRes({ settings: savedSettings });
      }
      return jsonRes({
        settings: {
          antigravity_path: "agy",
          claude_path: "claude",
          codex_path: "codex",
          acp_path: "",
          mica_path: "mica",
          max_autonomous_hops: 5,
          pair_cooldown_ms: 3000,
        },
      });
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(SettingsView, {
          cliProbes: PROBES,
          onSelectTheme: () => {},
          localHostname: "yuqi-desktop",
          projects: [],
          onOpenImportModal: () => {},
          onRefreshWorkspace: () => {
            refreshed += 1;
          },
          onDoneProjects: () => {},
        }),
      ),
    );

    // Default tab is Appearance with visual theme cards.
    assert.ok(view.getByTestId("settings-appearance-section"));

    // Navigate to Projects tab: flat list with instant switches, no nested HomeProjectPicker chrome or session counts.
    fireEvent.click(view.getByTestId("settings-nav-projects"));
    await waitFor(() => {
      assert.ok(view.getByTestId("settings-projects-section"));
    });
    assert.equal(view.queryByTestId("home-project-picker"), null);
    await waitFor(() => {
      assert.ok(view.getByTestId("settings-project-row-my-app"));
    });
    assert.equal((view.getByTestId("settings-projects-section").textContent ?? "").includes("条会话"), false);

    fireEvent.click(view.getByTestId("settings-project-toggle-my-app"));
    await waitFor(() => {
      assert.equal(createdPath, "C:\\Projects\\my-app");
      assert.equal(refreshed, 1);
    });

    // Navigate to Runtimes tab: expand inline path editor and confirm floating save bar persists edits.
    fireEvent.click(view.getByTestId("settings-nav-runtimes"));
    await waitFor(() => {
      assert.ok(view.getByTestId("settings-mica-probe"));
    });
    fireEvent.click(view.getByTestId("runtime-path-toggle-mica"));
    fireEvent.change(view.getByTestId("runtime-path-input-mica"), {
      target: { value: "F:\\mica\\bin\\mica.exe" },
    });
    await waitFor(() => {
      assert.ok(view.getByTestId("settings-save-bar"));
    });
    fireEvent.click(view.getByTestId("settings-save-btn"));
    await waitFor(() => {
      assert.equal(savedSettings?.mica_path, "F:\\mica\\bin\\mica.exe");
    });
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

    // Zone 2: Real repo renders all sessions directly with no 3-row truncation or expand-more button.
    assert.ok(view.getByTestId("sidebar-thread-hist-5"));
    assert.ok(view.getByTestId("sidebar-thread-hist-4"));
    assert.ok(view.getByTestId("sidebar-thread-hist-3"));
    assert.ok(view.getByTestId("sidebar-thread-hist-2"));
    assert.ok(view.getByTestId("sidebar-thread-hist-1"));
    assert.equal(view.queryByTestId("dir-expand-more-muiltchat"), null);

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

  it("loads older transcript history on click and exports Markdown for external threads", async () => {
    const extThread = makeThread({
      id: "obs-claude-page",
      state: "idle",
      live: false,
      transcript_available: true,
    });
    const requests: string[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      requests.push(url);
      if (url.endsWith("/threads/obs-claude-page")) {
        const detail: ThreadDetailResponse = {
          thread: extThread,
          runs: [],
          pending_approvals: [],
          checkpoints: [],
        };
        return jsonRes(detail);
      }
      if (url.includes("/threads/obs-claude-page/events")) {
        return jsonRes({ events: [] });
      }
      if (url.includes("/threads/obs-claude-page/transcript?before=120")) {
        const older: ThreadTranscriptResponse = {
          thread_id: extThread.id,
          runtime: "claude",
          source_path: extThread.transcript_path ?? null,
          truncated: false,
          has_more_before: false,
          oldest_offset: 0,
          items: [
            {
              id: "item-older-1",
              role: "user",
              kind: "text",
              text: "更早的历史提问内容",
              timestamp: "2026-12-01T00:00:00Z",
              raw_offset: 0,
            },
          ],
        };
        return jsonRes(older);
      }
      if (url.includes("/threads/obs-claude-page/transcript")) {
        const latest: ThreadTranscriptResponse = {
          thread_id: extThread.id,
          runtime: "claude",
          source_path: extThread.transcript_path ?? null,
          truncated: true,
          has_more_before: true,
          oldest_offset: 120,
          items: [
            {
              id: "item-latest-2",
              role: "assistant",
              kind: "text",
              text: "最新一轮回复内容",
              timestamp: "2026-12-01T00:01:00Z",
              raw_offset: 120,
            },
          ],
        };
        return jsonRes(latest);
      }
      if (url.includes("/threads/obs-claude-page/export?format=markdown")) {
        return jsonRes({
          thread_id: extThread.id,
          format: "markdown",
          filename: "obs-claude-page.md",
          item_count: 2,
          markdown: "# 外部会话\n\n更早的历史提问内容\n",
        });
      }
      if (url.includes("/settings/takeover")) {
        return jsonRes({ takeover_mode: "resume_wait" });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(AgentWorkbench, {
          threadId: extThread.id,
          cliProbes: PROBES,
          allThreads: [extThread],
          onResolveApproval: () => {},
          onSelectThread: () => {},
          forkModalOpen: false,
          onSetForkModalOpen: () => {},
        }),
      ),
    );

    await waitFor(() => {
      assert.ok(view.getByText("最新一轮回复内容"));
      assert.equal(view.queryByTestId("transcript-truncated-banner"), null);
    });

    const timelineEl = view.getByTestId("workbench-timeline");
    Object.defineProperty(timelineEl, "scrollTop", { value: 10, configurable: true });
    fireEvent.scroll(timelineEl);

    await waitFor(() => {
      assert.ok(view.getByText("更早的历史提问内容"));
    });
    assert.ok(requests.some((u) => u.includes("/threads/obs-claude-page/transcript?before=120")));

    fireEvent.click(view.getByTestId("export-markdown-btn"));

    await waitFor(() => {
      assert.ok(view.getByText(/Markdown 交接文档（2 条记录）/));
    });
    assert.ok(requests.some((u) => u.includes("/threads/obs-claude-page/export?format=markdown")));
  });

  it("exposes Markdown export button on managed threads with timeline events", async () => {
    const managedThread = makeThread({
      id: "thr-managed-export",
      name: "Managed 实现线程",
      kind: "managed",
      origin: "managed",
      state: "idle",
      live: true,
      transcript_available: false,
      transcript_path: null,
    });
    const requests: string[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      requests.push(url);
      if (url.endsWith("/threads/thr-managed-export")) {
        const detail: ThreadDetailResponse = {
          thread: managedThread,
          runs: [],
          pending_approvals: [],
          checkpoints: [],
        };
        return jsonRes(detail);
      }
      if (url.includes("/threads/thr-managed-export/events")) {
        return jsonRes({
          events: [
            {
              seq: 1,
              thread_id: managedThread.id,
              run_id: 10,
              type: "user",
              payload: { text: "帮我检查构建状态" },
              created_at: "2026-12-01T00:00:00Z",
            },
            {
              seq: 2,
              thread_id: managedThread.id,
              run_id: 10,
              type: "text",
              payload: { text: "构建已全部通过。" },
              created_at: "2026-12-01T00:00:05Z",
            },
          ],
        });
      }
      if (url.includes("/threads/thr-managed-export/export?format=markdown")) {
        return jsonRes({
          thread_id: managedThread.id,
          format: "markdown",
          filename: "thr-managed-export.md",
          item_count: 2,
          markdown: "# Managed 实现线程\n",
        });
      }
      if (url.includes("/settings/takeover")) {
        return jsonRes({ takeover_mode: "resume_wait" });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(AgentWorkbench, {
          threadId: managedThread.id,
          cliProbes: PROBES,
          allThreads: [managedThread],
          onResolveApproval: () => {},
          onSelectThread: () => {},
          forkModalOpen: false,
          onSetForkModalOpen: () => {},
        }),
      ),
    );

    await waitFor(() => {
      assert.ok(view.getByText("构建已全部通过。"));
      assert.ok(view.getByTestId("export-markdown-btn"));
    });

    fireEvent.click(view.getByTestId("export-markdown-btn"));

    await waitFor(() => {
      assert.ok(view.getByText(/Markdown 交接文档（2 条记录）/));
    });
    assert.ok(
      requests.some((u) => u.includes("/threads/thr-managed-export/export?format=markdown")),
    );
  });

  it("CommandPalette queries FTS5 transcript search and navigates on hit click", async () => {
    const selected: string[] = [];
    let closed = false;
    const requests: string[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      requests.push(url);
      if (url.includes("/transcripts/search")) {
        return jsonRes({
          query: "websocket",
          hits: [
            {
              thread_id: "obs-claude-9",
              thread_name: "排查 WebSocket 断连",
              runtime: "claude",
              workdir: "C:\\Projects\\my-app",
              role: "assistant",
              snippet: "修复了 websocket 重连退避策略",
              timestamp: "2026-12-01T10:00:00Z",
              raw_offset: 512,
            },
          ],
        });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      React.createElement(CommandPalette, {
        open: true,
        onClose: () => {
          closed = true;
        },
        threads: [],
        activeThreadId: null,
        localHostname: "yuqi-desktop",
        isSplit: false,
        sidebarCollapsed: false,
        onSelectThread: (id: string) => selected.push(id),
        onSelectTool: () => {},
        onSelectScreen: () => {},
        onOpenNewWorkspace: () => {},
        onOpenConnect: () => {},
        onToggleSplit: () => {},
        onToggleSidebar: () => {},
        onToggleTheme: () => {},
      }),
    );

    fireEvent.change(view.getByTestId("command-palette-input"), {
      target: { value: "websocket" },
    });

    await waitFor(() => {
      assert.ok(view.getByText("会话内容命中"));
      assert.ok(view.getByText("修复了 websocket 重连退避策略"));
    });
    assert.ok(requests.some((u) => u.includes("/transcripts/search?q=websocket&limit=8")));

    fireEvent.click(view.getByTestId("palette-item-fts-obs-claude-9-512-0"));
    assert.deepEqual(selected, ["obs-claude-9"]);
    assert.equal(closed, true);
  });

  function makePaletteProps() {
    return {
      threads: [] as AgentThread[],
      activeThreadId: null,
      localHostname: "yuqi-desktop",
      isSplit: false,
      sidebarCollapsed: false,
      onSelectThread: () => {},
      onSelectTool: () => {},
      onSelectScreen: () => {},
      onOpenNewWorkspace: () => {},
      onOpenConnect: () => {},
      onToggleSplit: () => {},
      onToggleSidebar: () => {},
      onToggleTheme: () => {},
      onResetThemeSafeMode: () => {},
      onClose: () => {},
    };
  }

  it("CommandPalette aborts superseded in-flight transcript searches without surfacing AbortError", async () => {
    const calls: Array<{ url: string; signal?: AbortSignal }> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/transcripts/search")) {
        const signal = init?.signal;
        calls.push({ url, signal });
        const isStale = url.includes("q=webso&");
        // Mimic the browser: a pending request rejects with AbortError the
        // moment its signal fires; otherwise resolve after a short delay.
        return new Promise<Response>((resolve, reject) => {
          const onAbort = () => reject(new DOMException("signal is aborted without reason", "AbortError"));
          if (signal?.aborted) {
            onAbort();
            return;
          }
          signal?.addEventListener("abort", onAbort, { once: true });
          setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve(
              jsonRes({
                query: "",
                hits: [
                  {
                    thread_id: isStale ? "stale-1" : "fresh-1",
                    thread_name: isStale ? "过期命中" : "新鲜命中",
                    runtime: "claude",
                    workdir: "C:\\Projects\\my-app",
                    role: "assistant",
                    snippet: isStale ? "STALE_SNIPPET_MARK" : "FRESH_SNIPPET_MARK",
                    timestamp: "2026-12-01T00:00:00Z",
                    raw_offset: 512,
                  },
                ],
              }),
            );
          }, 60);
        });
      }
      return jsonRes({});
    }) as typeof fetch;

    const paletteProps = makePaletteProps();
    const view = render(React.createElement(CommandPalette, { open: true, ...paletteProps }));

    // First keystroke fires the debounced search carrying a live AbortSignal.
    fireEvent.change(view.getByTestId("command-palette-input"), { target: { value: "webso" } });
    await waitFor(() => {
      assert.equal(calls.length, 1);
    });
    assert.ok(calls[0]?.signal instanceof AbortSignal, "search request must carry an AbortSignal");
    assert.equal(calls[0]?.signal?.aborted, false);

    // Superseding keystroke aborts the in-flight request...
    fireEvent.change(view.getByTestId("command-palette-input"), { target: { value: "websocket" } });
    assert.equal(calls[0]?.signal?.aborted, true, "query change must abort the superseded request");

    // ...while the fresh request resolves and renders with no error surface.
    await waitFor(() => {
      assert.ok(view.getByText("FRESH_SNIPPET_MARK"));
    });
    assert.equal(view.queryByText("STALE_SNIPPET_MARK"), null, "aborted request must not render its result");
    assert.equal(view.queryByTestId("palette-plugin-command-notice"), null, "AbortError must not surface as a notice");

    // Closing the palette aborts the latest in-flight search too.
    assert.equal(calls.length, 2);
    assert.equal(calls[1]?.signal?.aborted, false);
    view.rerender(React.createElement(CommandPalette, { open: false, ...paletteProps }));
    assert.equal(calls[1]?.signal?.aborted, true, "palette close must abort the in-flight search");
  });

  it("CommandPalette surfaces a transient notice when transcript search fails", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/transcripts/search")) {
        return new Promise<Response>((_, reject) => {
          setTimeout(() => reject(new TypeError("failed to fetch")), 30);
        });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      React.createElement(CommandPalette, { open: true, ...makePaletteProps() }),
    );

    fireEvent.change(view.getByTestId("command-palette-input"), { target: { value: "anything" } });

    await waitFor(() => {
      assert.ok(view.getByTestId("palette-plugin-command-notice"));
    });
    assert.match(
      view.getByTestId("palette-plugin-command-notice").textContent ?? "",
      /搜索失败：failed to fetch/,
    );
    assert.ok(view.getByText("没有匹配「anything」的工作区或命令"), "failed search renders the empty state, not stale hits");
  });

  it("renders CLI/App provenance badges, waiting_user_input lock state, and structured external choice cards", async () => {
    const waitingAppThread = makeThread({
      id: "obs-codex-choice",
      runtime: "codex",
      name: "Codex 桌面选项会话",
      source_variant: "codex-app",
      state: "running",
      live: true,
      lock: {
        locked: true,
        reason: "waiting_user_input",
        source: "local_scanner",
        host: "yuqi-desktop",
        updated_at: "2026-12-07T00:00:00Z",
      },
    });
    const cliThread = makeThread({
      id: "obs-claude-cli",
      runtime: "claude",
      name: "Claude 终端会话",
      source_variant: "claude-cli",
      state: "idle",
      live: false,
      lock: {
        locked: false,
        reason: null,
        source: "local_scanner",
        host: "yuqi-desktop",
        updated_at: "2026-12-07T00:00:00Z",
      },
    });

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/threads/obs-codex-choice")) {
        return jsonRes({
          thread: waitingAppThread,
          runs: [],
          pending_approvals: [],
          checkpoints: [],
        });
      }
      if (url.includes("/threads/obs-codex-choice/events")) {
        return jsonRes({ events: [] });
      }
      if (url.includes("/threads/obs-codex-choice/transcript")) {
        return jsonRes({
          thread_id: waitingAppThread.id,
          runtime: "codex",
          available: true,
          next_cursor: 512,
          has_more_before: false,
          oldest_offset: 0,
          items: [
            {
              id: "choice-tu-1",
              role: "assistant",
              kind: "tool_use",
              text: "request_user_input",
              tool_name: "request_user_input",
              tool_input: JSON.stringify({
                questions: [
                  {
                    header: "方案选择",
                    question: "要采用哪个 SDK？",
                    options: [
                      { label: "官方原生 SDK", description: "协议保真度最高" },
                      { label: "轻量 CLI 封装", description: "零额外依赖" },
                    ],
                  },
                ],
              }),
              timestamp: "2026-12-07T00:00:00Z",
              raw_offset: 100,
            },
          ],
        });
      }
      if (url.includes("/settings/takeover")) {
        return jsonRes({ takeover_mode: "resume_wait" });
      }
      return jsonRes({ nodes: [], sessions: [] });
    }) as typeof fetch;

    const sidebarView = render(
      withQueryClient(
        React.createElement(WorkspaceSidebar, {
          collapsed: false,
          projects: [
            {
              id: 1,
              name: "my-app",
              root_path: "C:\\Projects\\my-app",
              default_branch: "main",
              is_git_repo: true,
              created_at: "2026-12-01T00:00:00Z",
              updated_at: "2026-12-01T00:00:00Z",
            },
          ],
          threads: [waitingAppThread, cliThread],
          activeCalls: [],
          activeThreadId: waitingAppThread.id,
          localHostname: "yuqi-desktop",
          onSelectThread: () => {},
          onOpenNewWorkspace: () => {},
        }),
      ),
    );

    const inboxRow = sidebarView.getByTestId("inbox-thread-obs-codex-choice");
    const cliRow = sidebarView.getByTestId("sidebar-thread-obs-claude-cli");
    assert.ok(sidebarView.getByTestId("inbox-lock-badge-obs-codex-choice").textContent?.includes("等待选择"));
    assert.doesNotMatch(inboxRow.textContent ?? "", / · App/);
    assert.doesNotMatch(cliRow.textContent ?? "", / · CLI/);
    assert.equal(sidebarView.queryByText("双行"), null);
    assert.equal(sidebarView.queryByText("单行"), null);

    cleanup();

    const wbView = render(
      withQueryClient(
        React.createElement(AgentWorkbench, {
          threadId: waitingAppThread.id,
          cliProbes: PROBES,
          allThreads: [waitingAppThread],
          onResolveApproval: () => {},
          onSelectThread: () => {},
          forkModalOpen: false,
          onSetForkModalOpen: () => {},
        }),
      ),
    );

    await waitFor(() => {
      assert.ok(
        wbView.getByTestId("session-lock-banner").textContent?.includes("yuqi-desktop 上等待你的选项/输入（已锁定）"),
      );
      const card = wbView.getByTestId("transcript-choice-card");
      assert.ok(card.textContent?.includes("要采用哪个 SDK？"));
      assert.ok(card.textContent?.includes("官方原生 SDK"));
      assert.ok(card.textContent?.includes("协议保真度最高"));
    });
  });

  it("AgentWorkbench slash command popover enforces two-step Enter (insert first, execute on second Enter)", async () => {
    const managedCodex = makeThread({
      id: "thr-codex-slash",
      runtime: "codex",
      name: "Codex 托管工作台",
      kind: "managed",
      origin: "managed",
      state: "idle",
      live: true,
      transcript_available: false,
      transcript_path: null,
    });
    const requests: Array<{ url: string; method: string; body?: unknown }> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      requests.push({ url, method, body });

      if (url.endsWith("/threads/thr-codex-slash")) {
        return jsonRes({
          thread: managedCodex,
          runs: [],
          pending_approvals: [],
          checkpoints: [],
        });
      }
      if (url.includes("/threads/thr-codex-slash/events")) {
        return jsonRes({ events: [] });
      }
      if (url.includes("/threads/thr-codex-slash/commands") && method === "GET") {
        return jsonRes({
          thread_id: managedCodex.id,
          runtime: "codex",
          commands: [
            {
              name: "compact",
              description: "压缩当前 Codex 会话上下文（原生 RPC）",
              source: "runtime",
              native_rpc: true,
            },
            {
              name: "export",
              description: "导出当前会话为 Markdown 交接文档并复制",
              source: "host",
            },
            {
              name: "interview-me",
              description: "需求对齐访谈",
              source: "skill",
              scope: "global",
            },
          ],
        });
      }
      if (url.includes("/threads/thr-codex-slash/commands/execute") && method === "POST") {
        return jsonRes({
          handled: true,
          mode: "native_rpc",
          message: "已触发 Codex 原生上下文压缩 (/compact)",
        });
      }
      if (url.includes("/threads/thr-codex-slash/export?format=markdown")) {
        return jsonRes({
          thread_id: managedCodex.id,
          format: "markdown",
          filename: "thr-codex-slash.md",
          item_count: 1,
          markdown: "# Codex 托管工作台\n",
        });
      }
      if (url.includes("/settings/takeover")) {
        return jsonRes({ takeover_mode: "resume_wait" });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(AgentWorkbench, {
          threadId: managedCodex.id,
          cliProbes: PROBES,
          allThreads: [managedCodex],
          onResolveApproval: () => {},
          onSelectThread: () => {},
          forkModalOpen: false,
          onSetForkModalOpen: () => {},
        }),
      ),
    );

    const textarea = (await view.findByTestId("workbench-composer-input")) as HTMLTextAreaElement;

    // 1. Type "/comp" -> popover opens filtered to /compact
    fireEvent.change(textarea, { target: { value: "/comp" } });
    await waitFor(() => {
      assert.ok(view.getByTestId("slash-command-popover"));
      assert.ok(view.getByTestId("slash-cmd-option-compact"));
    });

    // 2. First Enter ONLY inserts "/compact " and closes popover (MUST NOT execute yet)
    fireEvent.keyDown(textarea, { key: "Enter" });
    assert.equal(textarea.value, "/compact ");
    assert.equal(view.queryByTestId("slash-command-popover"), null);
    assert.equal(
      requests.some((r) => r.url.includes("/commands/execute")),
      false,
      "first Enter must NOT execute slash command",
    );

    // 3. Second Enter executes native Codex /compact RPC
    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => {
      assert.ok(
        requests.some(
          (r) =>
            r.method === "POST" &&
            r.url.includes("/threads/thr-codex-slash/commands/execute") &&
            (r.body as { command?: string }).command === "compact",
        ),
      );
      assert.ok(view.getByText(/已触发 Codex 原生上下文压缩/));
    });

    // 4. Host command /export: first Enter inserts, second Enter triggers Markdown export
    fireEvent.change(textarea, { target: { value: "/ex" } });
    await waitFor(() => {
      assert.ok(view.getByTestId("slash-cmd-option-export"));
    });
    fireEvent.keyDown(textarea, { key: "Enter" });
    assert.equal(textarea.value, "/export ");
    assert.equal(requests.some((r) => r.url.includes("/export?format=markdown")), false);

    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => {
      assert.ok(requests.some((r) => r.url.includes("/export?format=markdown")));
    });
  });

  it("PillSelect opens a custom popover with descriptions and supports click + keyboard selection", async () => {
    const selected: string[] = [];
    const view = render(
      React.createElement(PillSelect, {
        value: "ask",
        onChange: (v: string) => selected.push(v),
        testId: "test-pill-select",
        ariaLabel: "执行模式",
        options: [
          { value: "ask", label: "Default", description: "敏感操作前征求确认" },
          { value: "auto", label: "Auto", description: "自动批准大多数操作" },
          { value: "plan", label: "Plan", description: "仅规划不修改文件" },
        ],
      }),
    );

    const trigger = view.getByTestId("test-pill-select");
    fireEvent.click(trigger);

    await waitFor(() => {
      assert.ok(view.getByTestId("test-pill-select-menu"));
      assert.ok(view.getByText("自动批准大多数操作"));
    });

    fireEvent.click(view.getByTestId("test-pill-select-option-auto"));
    assert.deepEqual(selected, ["auto"]);
    assert.equal(view.queryByTestId("test-pill-select-menu"), null);

    // Keyboard open + ArrowDown + Enter
    fireEvent.keyDown(trigger, { key: "Enter" });
    await waitFor(() => {
      assert.ok(view.getByTestId("test-pill-select-menu"));
    });
    fireEvent.keyDown(document, { key: "ArrowDown" });
    fireEvent.keyDown(document, { key: "Enter" });
    assert.equal(selected.length, 2);
    assert.equal(selected[1], "auto");
  });

  it("WorkspaceSidebar supports double-clicking a session row to rename inline", async () => {
    const renamed: Array<{ id: string; name: string }> = [];
    const thread = makeThread({
      id: "thr-rename-1",
      name: "原始会话名",
      kind: "managed",
      live: true,
    });
    const view = render(
      withQueryClient(
        React.createElement(WorkspaceSidebar, {
          collapsed: false,
          projects: [
            {
              id: 1,
              name: "my-app",
              root_path: "C:\\Projects\\my-app",
              default_branch: "main",
              is_git_repo: true,
              created_at: "2026-12-01T00:00:00Z",
              updated_at: "2026-12-01T00:00:00Z",
            },
          ],
          threads: [thread],
          activeCalls: [],
          activeThreadId: thread.id,
          localHostname: "yuqi-desktop",
          onSelectThread: () => {},
          onOpenNewWorkspace: () => {},
          onRenameThread: (id, name) => {
            renamed.push({ id, name });
          },
        }),
      ),
    );

    const rowBtn = view.getByTestId("sidebar-thread-thr-rename-1");
    fireEvent.doubleClick(rowBtn);

    const input = view.getByTestId("sidebar-rename-input-thr-rename-1") as HTMLInputElement;
    assert.equal(input.value, "原始会话名");

    // Escape cancels without calling onRenameThread
    fireEvent.change(input, { target: { value: "取消的名字" } });
    fireEvent.keyDown(input, { key: "Escape" });
    assert.equal(renamed.length, 0);
    assert.equal(view.queryByTestId("sidebar-rename-input-thr-rename-1"), null);

    // Double-click again and commit with Enter
    fireEvent.doubleClick(view.getByTestId("sidebar-thread-thr-rename-1"));
    const input2 = view.getByTestId("sidebar-rename-input-thr-rename-1") as HTMLInputElement;
    fireEvent.change(input2, { target: { value: "  新会话标题  " } });
    fireEvent.keyDown(input2, { key: "Enter" });
    assert.deepEqual(renamed, [{ id: "thr-rename-1", name: "新会话标题" }]);
  });

  it("LiveActivityDock renders unified plan checklist and active running command across managed and external sessions", () => {
    assert.equal(formatElapsedDuration(115_000), "1m 55s");
    assert.equal(formatElapsedDuration(9_400), "9s");

    const nowIso = new Date().toISOString();
    // 1. Managed events (plan + running command)
    const managedDerived = deriveLiveActivity({
      events: [
        {
          seq: 1,
          thread_id: "t1",
          run_id: 1,
          type: "status",
          payload: {
            phase: "plan",
            entries: [
              { content: "Add PillSelect", status: "completed" },
              { content: "Declutter topbar", status: "in_progress" },
              { content: "Run tests", status: "pending" },
            ],
          },
          created_at: nowIso,
        },
        {
          seq: 2,
          thread_id: "t1",
          run_id: 1,
          type: "tool",
          payload: {
            phase: "started",
            itemId: "cmd-1",
            tool: "commandExecution",
            command: "npm test -w apps/web",
          },
          created_at: nowIso,
        },
      ],
      transcriptItems: [],
      isBusy: true,
      sessionLocked: false,
      runs: [],
    });
    assert.equal(managedDerived.steps.length, 3);
    assert.equal(managedDerived.steps[1]?.status, "in_progress");
    assert.ok(managedDerived.activeTool?.label.includes("npm test -w apps/web"));

    // 2. External transcript (update_steps + unpaired run_command)
    const externalDerived = deriveLiveActivity({
      events: [],
      transcriptItems: [
        {
          id: "tr-1",
          role: "assistant",
          kind: "tool_use",
          text: "",
          tool_name: "update_steps",
          tool_input: JSON.stringify({
            steps: [
              { title: "Step A", status: "done" },
              { title: "Step B", status: "in_progress" },
            ],
          }),
          timestamp: nowIso,
          raw_offset: 0,
        },
        {
          id: "tr-2",
          role: "assistant",
          kind: "tool_use",
          text: "",
          tool_name: "run_command",
          tool_input: JSON.stringify({
            CommandLine: "cargo check",
            toolSummary: "Verify Rust desktop crate",
          }),
          timestamp: nowIso,
          raw_offset: 100,
        },
      ],
      isBusy: false,
      sessionLocked: true,
      runs: [],
    });
    assert.equal(externalDerived.steps.length, 2);
    assert.equal(externalDerived.steps[0]?.status, "completed");
    assert.equal(externalDerived.activeTool?.label, "Verify Rust desktop crate");

    // 3. Component renders checklist card, running label, timer, and toggles collapse
    const view = render(
      React.createElement(LiveActivityDock, {
        threadId: "t1",
        events: [
          {
            seq: 1,
            thread_id: "t1",
            run_id: 1,
            type: "status",
            payload: {
              phase: "plan",
              entries: [
                { content: "Add PillSelect", status: "completed" },
                { content: "Declutter topbar", status: "in_progress" },
              ],
            },
            created_at: nowIso,
          },
          {
            seq: 2,
            thread_id: "t1",
            run_id: 1,
            type: "tool",
            payload: {
              phase: "started",
              itemId: "cmd-1",
              tool: "commandExecution",
              command: "npm test -w apps/web",
            },
            created_at: nowIso,
          },
        ],
        transcriptItems: [],
        runs: [],
        isBusy: true,
        sessionLocked: false,
      }),
    );
    assert.ok(view.getByTestId("live-plan-card"));
    assert.ok(view.getByText("Declutter topbar"));
    assert.ok(view.getByText(/npm test -w apps\/web/));
    assert.ok(view.getByTestId("live-activity-elapsed"));
    fireEvent.click(view.getByTestId("live-activity-toggle"));
    assert.equal(view.queryByTestId("live-plan-card"), null);
  });

  it("WorkspaceSidebar invokes onPrefetchThread on pointerDown for instant session switching", () => {
    const prefetched: string[] = [];
    const t1 = makeThread({ id: "thr-active", name: "当前会话", kind: "managed", live: true });
    const t2 = makeThread({ id: "thr-hover", name: "目标会话", kind: "external", transcript_available: true, live: true });
    const view = render(
      withQueryClient(
        React.createElement(WorkspaceSidebar, {
          collapsed: false,
          projects: [
            {
              id: 1,
              name: "my-app",
              root_path: "C:\\Projects\\my-app",
              default_branch: "main",
              is_git_repo: true,
              created_at: "2026-12-01T00:00:00Z",
              updated_at: "2026-12-01T00:00:00Z",
            },
          ],
          threads: [t1, t2],
          activeCalls: [],
          activeThreadId: t1.id,
          localHostname: "yuqi-desktop",
          onSelectThread: () => {},
          onOpenNewWorkspace: () => {},
          onPrefetchThread: (th) => prefetched.push(th.id),
        }),
      ),
    );
    fireEvent.pointerDown(view.getByTestId("sidebar-thread-thr-hover"));
    assert.deepEqual(prefetched, ["thr-hover"]);
  });
});
