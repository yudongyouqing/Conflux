import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  AgentThread,
  ArchivedSessionSummary,
  Project,
  WorkspaceTreeResponse,
} from "@conflux/shared";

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

const { cleanup, fireEvent, render, waitFor, within } = await import("@testing-library/react");
const { default: App } = await import("../src/App.tsx");
const { AddProjectModal } = await import("../src/components/AddProjectModal.tsx");
const { CommandPalette } = await import("../src/components/CommandPalette.tsx");
const { CallHistoryModal, ConnectRemoteModal } = await import(
  "../src/components/ConnectAndHistoryModals.tsx"
);
const { ImportSessionsModal } = await import("../src/components/ImportSessionsModal.tsx");
const { NewWorkspaceModal } = await import("../src/components/NewWorkspaceModal.tsx");
const { WorkspaceSidebar } = await import("../src/components/WorkspaceSidebar.tsx");
const { GitReviewPane } = await import("../src/components/GitReviewPane.tsx");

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

beforeEach(() => {
  dom.window.localStorage.clear();
  dom.window.document.documentElement.dataset.theme = "dark";
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

describe("Curated Sidebar & Two-Row / Side-Split Header", () => {
  it("AddProjectModal adds custom directory paths and toggles candidate projects", async () => {
    const created: string[] = [];
    const deleted: number[] = [];
    const existing = makeProject({ id: 7, name: "Conflux", root_path: "/Users/dev/code/Conflux" });

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/projects/discovered")) {
        return jsonRes({
          projects: [
            {
              root_path: existing.root_path,
              name: existing.name,
              is_git_repo: true,
              default_branch: "dev",
              project_id: existing.id,
              runtimes: [],
              session_count: 0,
              recent_session_count: 0,
              last_activity_at: existing.updated_at,
            },
          ],
        });
      }
      if (url.endsWith("/projects") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { root_path: string };
        created.push(body.root_path);
        return jsonRes({ project: makeProject({ id: 9, root_path: body.root_path, name: "new-repo" }) }, 201);
      }
      if (url.endsWith("/projects/7") && init?.method === "DELETE") {
        deleted.push(7);
        return jsonRes({ ok: true });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(AddProjectModal, {
          open: true,
          projects: [existing],
          onClose: () => {},
          onChanged: () => {},
        }),
      ),
    );

    await waitFor(() => {
      assert.ok(view.getByTestId("add-project-candidate-Conflux"));
    });

    fireEvent.change(view.getByTestId("add-project-path-input"), {
      target: { value: "/Users/dev/code/new-repo" },
    });
    fireEvent.click(view.getByTestId("add-project-submit-btn"));
    await waitFor(() => {
      assert.deepEqual(created, ["/Users/dev/code/new-repo"]);
    });

    fireEvent.click(view.getByRole("button", { name: "移出 Conflux" }));
    await waitFor(() => {
      assert.deepEqual(deleted, [7]);
    });
  });

  it("ImportSessionsModal filters by directory & runtime and imports with ensure_project", async () => {
    const sessions: ArchivedSessionSummary[] = [
      {
        runtime: "claude",
        external_session_id: "ext-1",
        cwd: "/Users/dev/code/Conflux",
        title: "修复登录回调",
        transcript_path: "/tmp/ext-1.jsonl",
        last_activity_at: "2026-12-06T12:00:00Z",
        source_variant: "claude-cli",
        already_imported: false,
      },
    ];
    sessions.push(
      { ...sessions[0], cwd: "/Users/dev/code/ConfluxOther", external_session_id: "other", title: "另一个目录" },
      { ...sessions[0], external_session_id: "already", title: "已导入的记录", already_imported: true },
    );
    const requestedUrls: string[] = [];
    const importedPayloads: Array<Record<string, unknown>> = [];
    let importedThreadId = "";

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes("/threads/archive/import")) {
        importedPayloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return jsonRes({ thread: makeThread({ id: "thr-imported-1" }) }, 201);
      }
      if (url.includes("/threads/archive")) {
        return jsonRes({ sessions });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(ImportSessionsModal, {
          open: true,
          initialDir: "/Users/dev/code/Conflux",
          projects: [makeProject()],
          onClose: () => {},
          onImported: (id) => {
            importedThreadId = id;
          },
        }),
      ),
    );

    await waitFor(() => {
      assert.ok(view.getByTestId("import-session-row"));
    });
    assert.ok(
      requestedUrls.some((u) => u.includes("include_recent=1") && u.includes("catalog=1")),
      "archive includes recent sessions in the stable directory catalog",
    );

    fireEvent.click(view.getByTestId("import-session-single-btn"));
    await waitFor(() => {
      assert.equal(importedThreadId, "thr-imported-1");
    });
    assert.equal(importedPayloads[0]?.ensure_project, true);
    assert.equal(importedPayloads[0]?.external_session_id, "ext-1");
  });

  it("ImportSessionsModal shows a truncation hint only when the archive reports has_more", async () => {
    const base: ArchivedSessionSummary = {
      runtime: "claude",
      external_session_id: "ext-trunc-1",
      cwd: "/Users/dev/code/Conflux",
      title: "截断提示用会话",
      transcript_path: "/tmp/ext-trunc-1.jsonl",
      last_activity_at: "2026-12-06T12:00:00Z",
      already_imported: false,
    };
    let responseBody: unknown = { sessions: [base], has_more: true };
    globalThis.fetch = (async () => jsonRes(responseBody)) as typeof fetch;

    const truncated = render(
      withQueryClient(
        React.createElement(ImportSessionsModal, {
          open: true,
          projects: [makeProject()],
          onClose: () => {},
          onImported: () => {},
        }),
      ),
    );
    await waitFor(() => assert.ok(truncated.getByTestId("import-session-row")));
    assert.ok(
      truncated.getByTestId("import-sessions-truncated-hint"),
      "has_more: true surfaces the truncation hint",
    );

    cleanup();
    responseBody = { sessions: [base], has_more: false };
    const complete = render(
      withQueryClient(
        React.createElement(ImportSessionsModal, {
          open: true,
          projects: [makeProject()],
          onClose: () => {},
          onImported: () => {},
        }),
      ),
    );
    await waitFor(() => assert.ok(complete.getByTestId("import-session-row")));
    assert.equal(
      complete.queryByTestId("import-sessions-truncated-hint"),
      null,
      "complete archives never show the truncation hint",
    );
  });

  it("keeps hidden selections, retries failures and includes older sessions in subdirectories", async () => {
    const sessions = Array.from({ length: 91 }, (_, i) => ({
      runtime: i ? "codex" : "claude",
      cwd: "/Users/dev/code/Conflux/sub",
      external_session_id: "session-" + i,
      title: "记录 " + i,
      last_activity_at: "2026-12-06T12:00:00Z",
    }));
    const attempts: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/archive/import")) {
        const id = JSON.parse(String(init?.body)).external_session_id;
        attempts.push(id);
        if (attempts.length === 1) return jsonRes({ message: "busy" }, 500);
        return jsonRes({ thread: makeThread({ id }) }, 201);
      }
      return jsonRes({ sessions });
    }) as typeof fetch;
    let entered = "";
    const view = render(React.createElement(ImportSessionsModal, {
      open: true, projects: [], initialDir: "/Users/dev/code/Conflux",
      onClose: () => {}, onImported: (id) => { entered = id; },
    }));
    await waitFor(() => assert.equal(view.getAllByTestId("import-session-row").length, 12));
    fireEvent.click(view.getByText("记录 0"));
    fireEvent.click(view.getByLabelText("Agent"));
    fireEvent.click(view.getByText("Codex"));
    fireEvent.change(view.getByTestId("import-sessions-search-input"), { target: { value: "session-90" } });
    fireEvent.click(view.getByText("记录 90"));
    fireEvent.click(view.getByText("导入 (2)"));
    await waitFor(() => assert.ok(view.getByText("查看失败项")));
    assert.deepEqual(attempts, ["session-0", "session-90"]);
    fireEvent.click(view.getByText("查看失败项"));
    assert.equal(view.getAllByTestId("import-session-row").length, 1);
    fireEvent.click(view.getByText("导入 (1)"));
    await waitFor(() => assert.equal(entered, "session-0"));
    assert.deepEqual(attempts, ["session-0", "session-90", "session-0"]);
  });

  it("WorkspaceSidebar in curatedProjectsOnly mode leaves Zone 1 live inbox untouched while scoping Zone 2 to curated projects", () => {
    const pinnedProject = makeProject({ id: 1, name: "Conflux", root_path: "/Users/dev/code/Conflux" });
    const pinnedThread = makeThread({
      id: "pinned-1",
      project_id: 1,
      workdir: "/Users/dev/code/Conflux",
      name: "pinned-session",
      live: false,
    });
    const unpinnedLiveThread = makeThread({
      id: "unpinned-live-1",
      project_id: null,
      workdir: "/Users/dev/code/docs-portal",
      name: "live-docs-session",
      kind: "external",
      live: true,
      state: "running",
    });

    globalThis.fetch = (async () => jsonRes({ nodes: [] })) as typeof fetch;

    let importDir: string | null | undefined;
    let removedId: number | null = null;

    const view = render(
      withQueryClient(
        React.createElement(WorkspaceSidebar, {
          collapsed: false,
          projects: [pinnedProject],
          threads: [pinnedThread, unpinnedLiveThread],
          activeCalls: [],
          activeThreadId: null,
          localHostname: "mac-local",
          curatedProjectsOnly: true,
          onSelectThread: () => {},
          onOpenNewWorkspace: () => {},
          onOpenAddProject: () => {},
          onRemoveProject: (id) => {
            removedId = id;
          },
          onOpenImportSessions: (dir) => {
            importDir = dir;
          },
        }),
      ),
    );

    // Zone 1 keeps unpinned live thread untouched
    assert.ok(view.getByTestId("sidebar-live-inbox"));
    assert.ok(view.getByTestId("inbox-thread-unpinned-live-1"));

    // Zone 2 only renders curated project directory, not unregistered docs-portal
    assert.ok(view.getByTestId("sidebar-dir-Conflux"));
    assert.equal(view.queryByTestId("sidebar-dir-docs-portal"), null);

    // Per-directory overflow menu (⋮) houses import & remove while keeping + direct
    assert.ok(view.getByTestId("sidebar-dir-new-Conflux"));
    assert.equal(view.queryByTestId("sidebar-dir-import-Conflux"), null);
    fireEvent.click(view.getByTestId("sidebar-dir-menu-Conflux"));
    fireEvent.click(view.getByTestId("sidebar-dir-import-Conflux"));
    assert.equal(importDir, "/Users/dev/code/Conflux");
    fireEvent.click(view.getByTestId("sidebar-dir-menu-Conflux"));
    fireEvent.click(view.getByTestId("sidebar-dir-remove-Conflux"));
    assert.equal(removedId, 1);

    // Duplicate footer import button is removed; project overflow menu is the single import entry.
    assert.equal(view.queryByTestId("sidebar-import-sessions-btn"), null);

    // Redundant 5-way filter pills AND bottom archived disclosure are removed cleanly.
    assert.equal(view.queryByTestId("sidebar-filter-all"), null);
    assert.equal(view.queryByTestId("sidebar-filter-locked"), null);
    assert.equal(view.queryByTestId("sidebar-filter-calling"), null);
    assert.equal(view.queryByTestId("sidebar-filter-approval"), null);
    assert.equal(view.queryByTestId("sidebar-filter-archived"), null);
    assert.equal(view.queryByTestId("sidebar-archived-section"), null);
    assert.equal(view.queryByTestId("sidebar-archived-toggle"), null);
  });

  it("App uses single-row header with AGY-style Toggle Overview Panel (overview, tools, expand, shortcut)", async () => {
    const project = makeProject();
    const thread = makeThread();
    const tree: WorkspaceTreeResponse = {
      projects: [project],
      threads: [thread],
      rooms: [],
      workflows: [],
      pending_approvals: [],
      cli_probes: [],
    };

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/workspace/tree")) return jsonRes(tree);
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
      if (url.includes("/federation/nodes")) return jsonRes({ nodes: [], settings: { manual_peers: [], auto_discovery: true, has_secret: false } });
      if (url.includes("/git/status")) {
        return jsonRes({
          branch: "dev",
          base_branch: "main",
          worktree_path: null,
          dirty: true,
          files: [{ path: "apps/web/src/App.tsx", status: "modified", staged: false, additions: 12, deletions: 4 }],
          is_git_repo: true,
        });
      }
      if (url.includes("/git/pulls")) {
        return jsonRes({
          directory: "/Users/dev/code/Conflux",
          pulls: [
            {
              number: 512,
              title: "refactor(web): AGY overview panel",
              state: "OPEN",
              url: "https://github.com/example/repo/pull/512",
              headRefName: "refactor/511",
              baseRefName: "dev",
              isDraft: false,
              updatedAt: "2026-12-17T03:00:00Z",
            },
          ],
          more: false,
        });
      }
      if (url.includes("/git/pr")) return jsonRes({ pr: null });
      if (url.includes("/threads/thr-1/events")) return jsonRes({ events: [] });
      if (url.includes("/threads/thr-1")) {
        return jsonRes({ thread, runs: [], pending_approvals: [], checkpoints: [], queued_run_ids: [] });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(withQueryClient(React.createElement(App)));

    await waitFor(() => {
      assert.ok(view.getByTestId("split-toggle-btn"));
      assert.ok(view.getByTestId("overview-popover-btn"));
    });

    // Split toggle is icon-only (no "分屏" text), Overview toggle has no numeric badge,
    // and header folder/branch is visible before split opens.
    assert.equal(view.getByTestId("split-toggle-btn").textContent?.trim(), "");
    assert.ok(view.getByTestId("split-toggle-btn").getAttribute("aria-label"));
    assert.equal(view.getByTestId("overview-popover-btn").textContent?.trim(), "概览");
    assert.ok(view.getByTestId("header-branch"));

    // Single-row chrome: no Row-2 tool strip or per-tab split buttons; right overview panel starts closed.
    assert.equal(view.queryByTestId("workspace-tool-row"), null);
    assert.equal(view.queryByTestId("top-tab-pop-term"), null);
    assert.equal(view.queryByTestId("two-row-toggle-btn"), null);
    assert.equal(view.getByTestId("workspace-split-right").getAttribute("data-open"), "false");
    assert.equal(view.getByTestId("split-toggle-btn").getAttribute("aria-pressed"), "false");

    // Noise-reduced chrome: no companion peer tab, no home / history rail buttons.
    assert.equal(view.queryByTestId("top-tab-peer"), null);
    assert.equal(view.queryByTestId("companion-peer-pane"), null);
    assert.equal(view.queryByTestId("rail-home-btn"), null);
    assert.equal(view.queryByTestId("rail-history-btn"), null);

    // Docked right-side Overview drawer: opens as a flex sibling next to chat pane (never floating over it)
    // and omits numeric count/diff badges.
    fireEvent.click(view.getByTestId("overview-popover-btn"));
    await waitFor(() => {
      assert.ok(view.getByTestId("workspace-overview-popover"));
      assert.equal(view.getByTestId("workspace-overview-drawer").getAttribute("data-open"), "true");
      assert.match(view.getByTestId("workspace-overview-popover").textContent ?? "", /#512/);
    });
    assert.equal(
      view.getByTestId("workspace-chat-pane").parentElement,
      view.getByTestId("workspace-overview-drawer").parentElement,
      "Overview drawer must be a flex sibling of the chat pane so it squeezes chat left instead of occluding it",
    );
    assert.equal(view.queryByTestId("overview-review-line-stats"), null);
    assert.doesNotMatch(view.getByTestId("workspace-overview-popover").textContent ?? "", /\+12|-4/);
    // Dock straight into full Overview panel (AGY Image 1) from drawer header
    fireEvent.click(view.getByTestId("overview-popover-dock-btn"));
    await waitFor(() => {
      assert.equal(view.getByTestId("workspace-split-right").getAttribute("data-open"), "true");
      assert.ok(view.getByTestId("workspace-overview-pane"));
    });
    assert.equal(view.getByTestId("split-toggle-btn").getAttribute("aria-pressed"), "true");
    // Opening split panel hides low-density header folder/branch and Overview workdir/branch footer.
    assert.equal(view.queryByTestId("header-branch"), null);
    assert.doesNotMatch(view.getByTestId("workspace-overview-pane").textContent ?? "", /\/Users\/dev\/code\/Conflux/);
    assert.equal(dom.window.localStorage.getItem("conflux.tool-dock-mode"), "side");
    // Dynamic browser-style tab bar: only open tabs appear + `+` button to add new Overview tabs (no fixed tool strip).
    assert.ok(view.getByTestId("split-tab-overview"));
    assert.ok(view.getByTestId("panel-new-tab-btn"));
    assert.equal(view.queryByTestId("split-tab-git"), null, "Review tab must not be permanently pinned before opening");
    assert.equal(view.queryByTestId("split-tab-term"), null, "Terminal tab must not be permanently pinned before opening");
    assert.equal(view.queryByTestId("split-tab-btw"), null, "/btw must never occupy a right-panel tab");
    await waitFor(() => {
      assert.match(view.getByTestId("workspace-overview-pane").textContent ?? "", /apps\/web\/src\/App\.tsx/);
      assert.match(view.getByTestId("workspace-overview-pane").textContent ?? "", /#512/);
    });
    // Search pill filters Overview items live
    fireEvent.change(view.getByTestId("overview-search-input"), { target: { value: "App.tsx" } });
    assert.match(view.getByTestId("workspace-overview-pane").textContent ?? "", /apps\/web\/src\/App\.tsx/);
    assert.doesNotMatch(view.getByTestId("workspace-overview-pane").textContent ?? "", /#512/);
    fireEvent.change(view.getByTestId("overview-search-input"), { target: { value: "" } });

    // Expand panel to full width and restore
    fireEvent.click(view.getByTestId("panel-expand-btn"));
    assert.equal(view.getByTestId("workspace-split-right").getAttribute("data-expanded"), "true");
    fireEvent.click(view.getByTestId("panel-expand-btn"));
    assert.equal(view.getByTestId("workspace-split-right").getAttribute("data-expanded"), "false");

    // Jump straight from Overview to Terminal tab (replaces the active Overview tab like a browser New Tab)
    fireEvent.click(view.getByTestId("overview-open-term-btn"));
    await waitFor(() => {
      assert.equal(view.queryByTestId("workspace-overview-pane"), null);
      assert.ok(view.getByTestId("split-tab-term"));
    });

    // Click `+` to open a new half-page Overview tab alongside Terminal
    fireEvent.click(view.getByTestId("panel-new-tab-btn"));
    await waitFor(() => {
      assert.ok(view.getByTestId("workspace-overview-pane"));
      assert.ok(view.getByTestId("split-tab-term"));
      assert.ok(view.getByTestId("split-tab-overview"));
    });

    // Closing all dynamic tabs via their `×` buttons automatically collapses the right panel
    const closeBtns = Array.from(view.container.querySelectorAll<HTMLButtonElement>('[data-testid^="panel-tab-close-"]'));
    assert.equal(closeBtns.length, 2);
    fireEvent.click(closeBtns[1]);
    await waitFor(() => {
      assert.equal(view.queryByTestId("split-tab-overview"), null);
      assert.equal(view.getByTestId("workspace-split-right").getAttribute("data-open"), "true");
    });
    const lastCloseBtn = view.container.querySelector<HTMLButtonElement>('[data-testid^="panel-tab-close-"]');
    assert.ok(lastCloseBtn);
    fireEvent.click(lastCloseBtn!);
    await waitFor(() => {
      assert.equal(view.getByTestId("workspace-split-right").getAttribute("data-open"), "false");
    });

    // Reopen via Ctrl+\ (automatically restores a fresh Overview tab), then close again
    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    await waitFor(() => {
      assert.equal(view.getByTestId("workspace-split-right").getAttribute("data-open"), "true");
      assert.ok(view.getByTestId("workspace-overview-pane"));
    });
    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    await waitFor(() => {
      assert.equal(view.getByTestId("workspace-split-right").getAttribute("data-open"), "false");
    });
    assert.equal(view.getByTestId("split-toggle-btn").getAttribute("aria-pressed"), "false");
    assert.ok(view.getByTestId("header-branch"), "header folder/branch returns once split view closes");
    assert.equal(dom.window.localStorage.getItem("conflux.tool-dock-mode"), "top");
  });

  it("App starts directly in single-pane workspace even with zero projects (no home redirect)", async () => {
    const emptyTree: WorkspaceTreeResponse = {
      projects: [],
      threads: [],
      rooms: [],
      workflows: [],
      pending_approvals: [],
      cli_probes: [],
    };

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/workspace/tree")) return jsonRes(emptyTree);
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
      return jsonRes({});
    }) as typeof fetch;

    const view = render(withQueryClient(React.createElement(App)));

    // Lands on the workspace empty state — never the old home picker screen.
    await waitFor(() => {
      assert.ok(view.getByText("还没有打开的工作区"));
    });
    assert.equal(view.queryByTestId("home-project-picker"), null);
    assert.equal(view.queryByTestId("rail-home-btn"), null);
    assert.equal(view.queryByTestId("rail-history-btn"), null);
    assert.ok(view.getByTestId("rail-workspace-btn"));
    assert.ok(view.getByTestId("workspace-statusbar"));
    // No saved dock preference: single-pane (top) layout by default.
    assert.equal(dom.window.localStorage.getItem("conflux.tool-dock-mode"), null);
  });

  it("all modal dialogs expose dialog semantics, accessible close labels, dark-safe scrims, glass overlays, and Escape dismissal", async () => {
    globalThis.fetch = (async () => jsonRes({ projects: [], sessions: [] })) as typeof fetch;

    const addView = render(
      withQueryClient(
        React.createElement(AddProjectModal, {
          open: true,
          projects: [],
          onClose: () => {},
          onChanged: () => {},
        }),
      ),
    );
    const addBackdrop = addView.getByTestId("add-project-modal");
    assert.ok(addBackdrop.className.includes("cfx-scrim"));
    assert.equal(addBackdrop.className.includes("bg-ink/40"), false);
    const addDialog = addView.getByRole("dialog");
    assert.equal(addDialog.getAttribute("aria-modal"), "true");
    assert.ok(addDialog.className.includes("cfx-glass-overlay"));
    assert.ok(addView.getByRole("button", { name: "关闭" }));
    addView.unmount();

    const paletteView = render(
      React.createElement(CommandPalette, {
        open: true,
        threads: [],
        activeThreadId: null,
        theme: "dark",
        sidebarCollapsed: false,
        onClose: () => {},
        onSelectThread: () => {},
        onOpenNewWorkspace: () => {},
        onOpenConnect: () => {},
        onOpenGraph: () => {},
        onOpenSkills: () => {},
        onOpenSettings: () => {},
        onToggleTheme: () => {},
        onToggleSidebar: () => {},
      }),
    );
    const paletteBackdrop = paletteView.getByTestId("command-palette");
    assert.ok(paletteBackdrop.className.includes("cfx-scrim"));
    assert.equal(paletteBackdrop.className.includes("bg-ink/40"), false);
    const paletteDialog = paletteView.getByRole("dialog");
    assert.equal(paletteDialog.getAttribute("aria-modal"), "true");
    assert.ok(paletteDialog.className.includes("cfx-glass-overlay"));
    paletteView.unmount();

    let connectClosed = false;
    const connectView = render(
      React.createElement(ConnectRemoteModal, {
        open: true,
        onClose: () => {
          connectClosed = true;
        },
        network: null,
      }),
    );
    const connectBackdrop = connectView.getByTestId("connect-remote-modal");
    assert.ok(connectBackdrop.className.includes("cfx-scrim"));
    assert.equal(connectBackdrop.className.includes("bg-ink/40"), false);
    const connectDialog = connectView.getByRole("dialog");
    assert.equal(connectDialog.getAttribute("aria-modal"), "true");
    assert.ok(connectDialog.className.includes("cfx-glass-overlay"));
    assert.ok(connectView.getByRole("button", { name: "关闭" }));
    fireEvent.keyDown(window, { key: "Escape" });
    assert.equal(connectClosed, true);
    connectView.unmount();

    let historyClosed = false;
    const historyView = render(
      React.createElement(CallHistoryModal, {
        open: true,
        onClose: () => {
          historyClosed = true;
        },
        calls: [],
      }),
    );
    const historyBackdrop = historyView.getByTestId("call-history-modal");
    assert.ok(historyBackdrop.className.includes("cfx-scrim"));
    assert.equal(historyBackdrop.className.includes("bg-ink/40"), false);
    const historyDialog = historyView.getByRole("dialog");
    assert.equal(historyDialog.getAttribute("aria-modal"), "true");
    assert.ok(historyDialog.className.includes("cfx-glass-overlay"));
    assert.ok(historyView.getByRole("button", { name: "关闭" }));
    fireEvent.keyDown(window, { key: "Escape" });
    assert.equal(historyClosed, true);
    historyView.unmount();

    const importView = render(
      withQueryClient(
        React.createElement(ImportSessionsModal, {
          open: true,
          projects: [],
          onClose: () => {},
          onImported: () => {},
        }),
      ),
    );
    const importBackdrop = importView.getByTestId("import-sessions-modal");
    assert.ok(importBackdrop.className.includes("cfx-scrim"));
    assert.equal(importBackdrop.className.includes("bg-ink/40"), false);
    const importDialog = importView.getByRole("dialog");
    assert.equal(importDialog.getAttribute("aria-modal"), "true");
    assert.ok(importDialog.className.includes("cfx-glass-overlay"));
    assert.ok(
      importView
        .getAllByRole("button", { name: "关闭" })
        .some((btn) => btn.getAttribute("aria-label") === "关闭"),
    );
    importView.unmount();

    const newWsView = render(
      React.createElement(NewWorkspaceModal, {
        open: true,
        projects: [],
        cliProbes: [],
        onClose: () => {},
        onCreated: () => {},
      }),
    );
    const newWsBackdrop = newWsView.getByTestId("new-workspace-modal");
    assert.ok(newWsBackdrop.className.includes("cfx-scrim"));
    assert.equal(newWsBackdrop.className.includes("bg-ink/40"), false);
    const newWsDialog = newWsView.getByRole("dialog");
    assert.equal(newWsDialog.getAttribute("aria-modal"), "true");
    assert.ok(newWsDialog.className.includes("cfx-glass-overlay"));
    assert.ok(newWsView.getByRole("button", { name: "关闭" }));
    newWsView.unmount();
  });

  it("WorkspaceSidebar allows text selection and applies tactile primary elevation to the new-workspace CTA", () => {
    globalThis.fetch = (async () => jsonRes({ nodes: [] })) as typeof fetch;
    const view = render(
      withQueryClient(
        React.createElement(WorkspaceSidebar, {
          collapsed: false,
          projects: [makeProject()],
          threads: [makeThread()],
          activeCalls: [],
          activeThreadId: null,
          localHostname: "mac-local",
          onSelectThread: () => {},
          onOpenNewWorkspace: () => {},
        }),
      ),
    );
    const aside = view.getByTestId("workspace-sidebar");
    assert.equal(aside.className.includes("select-none"), false);
    const newBtn = view.getByTestId("sidebar-new-workspace-btn");
    assert.ok(newBtn.className.includes("cfx-tactile-primary"));
  });

  it("WorkspaceSidebar quick pick-runtime launcher starts a session in 2 clicks, starts curated projects clean, and supports non-destructive soft-dismiss", async () => {
    const project = makeProject({ id: 1, name: "Conflux", root_path: "/Users/dev/code/Conflux" });
    const managedThread = makeThread({
      id: "thr-managed-1",
      project_id: 1,
      workdir: "/Users/dev/code/Conflux",
      name: "managed-chat",
      pr_url: "https://github.com/demo/Conflux/pull/123",
      kind: "managed",
      live: false,
    });
    const passiveObservedOffline = makeThread({
      id: "thr-passive-old",
      project_id: 1,
      workdir: "/Users/dev/code/Conflux",
      name: "passive-old-cli",
      kind: "external",
      origin: "observed",
      imported_at: null,
      live: false,
      transcript_available: true,
    });
    const explicitImported = makeThread({
      id: "thr-imported-1",
      project_id: 1,
      workdir: "/Users/dev/code/Conflux",
      name: "explicit-imported-cli",
      kind: "external",
      origin: "observed",
      imported_at: "2026-12-08T01:00:00Z",
      live: false,
      transcript_available: true,
    });

    globalThis.fetch = (async () => jsonRes({ nodes: [] })) as typeof fetch;

    const launched: Array<{ dir: string; runtime: string }> = [];
    const importedDirs: Array<string | null | undefined> = [];
    const advancedDirs: Array<string | undefined> = [];
    const dismissedIds: string[] = [];
    const selectedIds: string[] = [];

    const view = render(
      withQueryClient(
        React.createElement(WorkspaceSidebar, {
          collapsed: false,
          projects: [project],
          threads: [managedThread, passiveObservedOffline, explicitImported],
          activeCalls: [],
          activeThreadId: null,
          localHostname: "mac-local",
          curatedProjectsOnly: true,
          cliProbes: [
            { runtime: "claude", available: true, binary: "claude", models: [] },
            { runtime: "codex", available: false, binary: "codex", models: [] },
            { runtime: "antigravity", available: true, binary: "agy", models: [] },
          ],
          onSelectThread: (id) => selectedIds.push(id),
          onOpenNewWorkspace: (dir) => advancedDirs.push(dir),
          onOpenImportSessions: (dir) => importedDirs.push(dir),
          onDismissThread: (id) => dismissedIds.push(id),
          onQuickCreateSession: (dir, runtime) => {
            launched.push({ dir, runtime });
          },
        }),
      ),
    );

    // Clean curated start: passive offline observed history is hidden; managed + explicitly imported show up.
    assert.ok(view.getByTestId("sidebar-thread-thr-managed-1"));
    assert.ok(view.getByTestId("sidebar-thread-thr-imported-1"));
    assert.equal(view.queryByTestId("sidebar-thread-thr-passive-old"), null);
    assert.equal(
      view.container.querySelectorAll('[data-testid^="sidebar-thread-"]').length,
      2,
      "dismiss buttons must not collide with sidebar-thread-* selector",
    );

    const search = view.getByLabelText("搜索会话或 PR");
    fireEvent.change(search, { target: { value: "#123" } });
    assert.match(view.getByTestId("sidebar-thread-thr-managed-1").textContent ?? "", /PR #123/);
    assert.equal(view.queryByTestId("sidebar-thread-thr-imported-1"), null);
    const group = view.getByTestId("sidebar-dir-Conflux");
    fireEvent.click(group.querySelector("button[aria-expanded]")!);
    assert.equal(group.getAttribute("data-open"), "false");
    fireEvent.change(search, { target: { value: "" } });
    assert.equal(view.getByTestId("sidebar-dir-Conflux").getAttribute("data-open"), "true");

    // Non-destructive soft-dismiss fires without selecting the session row.
    fireEvent.click(view.getByTestId("sidebar-dismiss-thread-thr-imported-1"));
    assert.deepEqual(dismissedIds, ["thr-imported-1"]);
    assert.deepEqual(selectedIds, []);

    // 2-click quick pick-runtime launcher: click + then click Claude Code.
    fireEvent.click(view.getByTestId("sidebar-dir-new-Conflux"));
    assert.ok(view.getByTestId("sidebar-dir-quick-launch-Conflux"));
    assert.equal(
      (view.getByTestId("quick-launch-codex-Conflux") as HTMLButtonElement).disabled,
      true,
      "unavailable probed runtime should be disabled",
    );
    fireEvent.click(view.getByTestId("quick-launch-claude-Conflux"));
    assert.deepEqual(launched, [{ dir: "/Users/dev/code/Conflux", runtime: "claude" }]);
    assert.equal(view.queryByTestId("sidebar-dir-quick-launch-Conflux"), null);

    // Quick-launch menu omits the removed advanced Worktree entry and keeps import in the overflow menu.
    fireEvent.click(view.getByTestId("sidebar-dir-new-Conflux"));
    assert.equal(view.queryByTestId("quick-launch-import-Conflux"), null);
    assert.equal(view.queryByTestId("quick-launch-advanced-Conflux"), null);
    assert.deepEqual(advancedDirs, []);

    // Import stays solely in the project overflow menu (⋮).
    fireEvent.click(view.getByTestId("sidebar-dir-menu-Conflux"));
    fireEvent.click(view.getByTestId("sidebar-dir-import-Conflux"));
    assert.deepEqual(importedDirs, ["/Users/dev/code/Conflux"]);
  });

  it("App top header deduplicates runtime provenance when a branchless thread has source_variant", async () => {
    const project = makeProject();
    const thread = makeThread({
      id: "thr-agy-ide",
      name: "AGY Session",
      kind: "external",
      runtime: "antigravity",
      source_variant: "antigravity-ide",
      worktree_branch: null,
      base_branch: null,
    });
    const tree: WorkspaceTreeResponse = {
      projects: [project],
      threads: [thread],
      rooms: [],
      workflows: [],
      pending_approvals: [],
      cli_probes: [],
    };

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/workspace/tree")) return jsonRes(tree);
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
      if (url.includes("/threads/thr-agy-ide/events")) return jsonRes({ events: [] });
      if (url.includes("/threads/thr-agy-ide")) {
        return jsonRes({ thread, runs: [], pending_approvals: [], checkpoints: [], queued_run_ids: [] });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(withQueryClient(React.createElement(App)));

    await waitFor(() => {
      const strip = view.getByTestId("workspace-top-tabstrip");
      assert.ok(strip.textContent?.includes("AGY Session"));
    });

    const headerStrip = view.getByTestId("workspace-top-tabstrip");
    const headerText = headerStrip.textContent ?? "";
    const tag = view.getByTestId("header-source-tag");
    assert.equal(tag.textContent, "IDE");
    assert.equal(tag.querySelector("svg, img"), null, "top header tag must not render runtime logo");
    assert.equal(headerText.includes("Antigravity"), false, `top header must not show runtime name: ${headerText}`);
    assert.equal(headerText.includes("AGY IDE"), false, `top header must not show AGY IDE: ${headerText}`);
    assert.equal(headerText.includes("Claude Code"), false);
    assert.equal(headerText.includes("Codex"), false);

    // Switching to Settings collapses WorkspaceSidebar so Settings owns the left sidebar slot cleanly.
    const wsSidebar = view.getByTestId("workspace-sidebar");
    assert.equal(wsSidebar.className.includes("is-collapsed"), false);
    fireEvent.click(view.getByTestId("rail-settings-btn"));
    await waitFor(() => {
      assert.ok(view.getByTestId("settings-view"));
      assert.ok(wsSidebar.className.includes("is-collapsed"));
    });

    // Returning from Settings restores WorkspaceSidebar.
    fireEvent.click(view.getByTestId("settings-back-workspace-btn"));
    await waitFor(() => {
      assert.equal(wsSidebar.className.includes("is-collapsed"), false);
    });
  });

  it("AGY Side Panel parity: Overview stats & customize sections, task stop, maximized pill, 3-scope Git Review, and /btw", async () => {
    const project = makeProject();
    const thread = makeThread({
      id: "thr-1",
      name: "AGY Parity Session",
      state: "running",
      worktree_branch: "feat/515-agy-panel-review-btw",
      base_branch: "dev",
    });
    const tree: WorkspaceTreeResponse = {
      projects: [project],
      threads: [thread],
      rooms: [],
      workflows: [],
      pending_approvals: [],
      cli_probes: [{ runtime: "claude", available: true, binary: "claude", models: [] }],
    };

    const requestedGitScopes: string[] = [];
    const stoppedTaskIds: string[] = [];
    const sentPrompts: string[] = [];
    const sideQuestions: string[] = [];
    const hunkActions: string[] = [];
    let promotedTitle = "";

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/workspace/tree")) return jsonRes(tree);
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
      if (url.includes("/git/status")) {
        const parsed = new URL(url, "http://localhost:3120");
        const scope = parsed.searchParams.get("scope") ?? "uncommitted";
        requestedGitScopes.push(scope);
        const files =
          scope === "branch"
            ? [
                { path: "src/branch-only.ts", status: "M", staged: false, additions: 20, deletions: 5 },
                { path: "src/a.ts", status: "M", staged: false, additions: 12, deletions: 4 },
              ]
            : scope === "agent"
              ? [{ path: "src/agent-edit.ts", status: "M", staged: false, additions: 8, deletions: 1 }]
              : [{ path: "src/a.ts", status: "M", staged: false, additions: 12, deletions: 4 }];
        const totalAdd = files.reduce((s, f) => s + f.additions, 0);
        const totalDel = files.reduce((s, f) => s + f.deletions, 0);
        return jsonRes({
          is_git_repo: true,
          branch: "feat/515-agy-panel-review-btw",
          ahead: 1,
          behind: 0,
          scope,
          compare_base: "dev",
          total_additions: totalAdd,
          total_deletions: totalDel,
          files,
        });
      }
      if (url.includes("/git/stage-hunk") && method === "POST") {
        hunkActions.push("stage-hunk");
        return jsonRes({ ok: true, message: "已暂存该代码块" });
      }
      if (url.includes("/git/revert-hunk") && method === "POST") {
        hunkActions.push("revert-hunk");
        return jsonRes({ ok: true, message: "已还原该代码块" });
      }
      if (url.includes("/git/diff")) {
        return jsonRes({
          diff: "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n",
          truncated: false,
          scope: "uncommitted",
        });
      }
      if (url.includes("/git/pulls")) {
        return jsonRes({
          pulls: [
            {
              number: 515,
              title: "feat: AGY panel parity",
              state: "OPEN",
              head_ref: "feat/515-agy-panel-review-btw",
              base_ref: "dev",
              url: "https://github.com/example/repo/pull/515",
            },
          ],
        });
      }
      if (url.includes("/git/pr")) return jsonRes({ pr: null });
      if (url.includes("/threads/thr-1/tasks/task-bg-1/stop") && method === "POST") {
        stoppedTaskIds.push("task-bg-1");
        return jsonRes({ ok: true });
      }
      if (url.includes("/threads/thr-1/side-question") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { question: string };
        sideQuestions.push(body.question);
        return jsonRes({
          ok: true,
          thread_id: "thr-1",
          runtime: "claude",
          question: body.question,
          answer: `Answer for ${body.question}`,
          duration_ms: 42,
          model: "claude-sonnet-4-6",
        });
      }
      if (url.includes("/threads/thr-1/prompt") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { prompt: string };
        sentPrompts.push(body.prompt);
        return jsonRes({ ok: true, run: null });
      }
      if (url.endsWith("/threads") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { name: string };
        promotedTitle = body.name;
        return jsonRes({
          thread: makeThread({ id: "thr-promoted", name: body.name, state: "idle" }),
        }, 201);
      }
      if (url.includes("/threads/thr-promoted/prompt") && method === "POST") {
        return jsonRes({ ok: true, run: null });
      }
      if (url.includes("/threads/thr-1/events")) {
        return jsonRes({
          events: [
            {
              id: 1,
              thread_id: "thr-1",
              run_id: "run-1",
              type: "status",
              created_at: "2026-12-17T01:00:00Z",
              payload: {
                kind: "task_started",
                task_id: "task-bg-1",
                description: "Running vitest watch",
                task_type: "shell",
              },
            },
          ],
        });
      }
      if (url.includes("/threads/thr-1")) {
        return jsonRes({
          thread,
          runs: [],
          pending_approvals: [],
          checkpoints: [],
          queued_run_ids: [],
          background_tasks: [
            {
              task_id: "task-bg-1",
              description: "Running vitest watch",
              status: "running",
              task_type: "shell",
            },
          ],
        });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(withQueryClient(React.createElement(App)));
    await waitFor(() => {
      assert.ok(view.getByTestId("workspace-top-tabstrip").textContent?.includes("AGY Parity Session"));
    });

    // 1. Open Side Panel via Ctrl+Shift+B and check Overview omits diff/count badges, supports Customize Sections, and Stop Task
    fireEvent.keyDown(window, { key: "B", ctrlKey: true, shiftKey: true });
    await waitFor(() => {
      assert.ok(view.getByTestId("workspace-overview-pane"));
      assert.equal(view.queryByTestId("overview-review-line-stats"), null);
      assert.doesNotMatch(view.getByTestId("workspace-overview-pane").textContent ?? "", /\+12|-4/);
      assert.equal(view.queryByTestId("header-branch"), null);
      assert.ok(view.getByTestId("overview-section-pulls"));
      assert.ok(view.getByTestId("overview-stop-task-task-bg-1"));
    });

    // Customize Sections hides Pull Requests and persists to localStorage
    fireEvent.click(view.getByTestId("overview-pane-customize-btn"));
    fireEvent.click(view.getByTestId("overview-pane-section-toggle-pulls"));
    await waitFor(() => {
      assert.equal(view.queryByTestId("overview-section-pulls"), null);
    });
    assert.equal(JSON.parse(dom.window.localStorage.getItem("conflux.overview-sections") ?? "{}").pulls, false);

    // Stop running Background Task from Overview
    fireEvent.click(view.getByTestId("overview-stop-task-task-bg-1"));
    await waitFor(() => {
      assert.deepEqual(stoppedTaskIds, ["task-bg-1"]);
    });

    // 2. Maximize panel via Ctrl+Shift+M -> floating composer pill appears and sends prompt without collapsing
    fireEvent.keyDown(window, { key: "M", ctrlKey: true, shiftKey: true });
    await waitFor(() => {
      assert.ok(view.getByTestId("maximized-composer-pill"));
    });
    fireEvent.change(view.getByTestId("maximized-composer-input"), {
      target: { value: "Follow-up from maximized view" },
    });
    fireEvent.click(view.getByTestId("maximized-composer-send-btn"));
    await waitFor(() => {
      assert.deepEqual(sentPrompts, ["Follow-up from maximized view"]);
    });
    // Still maximized after sending
    assert.ok(view.getByTestId("maximized-composer-pill"));

    // 3. Open Review (Git) tab dynamically from Overview, verify 3 scopes via Scope dropdown, Split view, File Tree, and Commit popover
    fireEvent.click(view.getByTestId("overview-open-git-btn"));
    await waitFor(() => {
      assert.ok(view.getByTestId("workspace-git-pane"));
      assert.ok(view.getByTestId("git-scope-trigger"));
      assert.ok(view.getByTestId("git-commit-trigger"));
      assert.ok(view.getByTestId("git-file-tree"), "maximized review auto-opens the directory file tree");
    });

    // Open Commit popover in Uncommitted scope
    fireEvent.click(view.getByTestId("git-commit-trigger"));
    await waitFor(() => {
      assert.ok(view.getByTestId("git-commit-input"));
    });

    // Switch to Split (Side-by-Side) diff mode
    fireEvent.click(view.getByTestId("git-view-split"));
    await waitFor(() => {
      assert.ok(view.getByTestId("git-split-diff-grid"));
    });

    // Per-hunk Stage/Revert actions are available in Uncommitted scope and invoke backend routes
    await waitFor(() => {
      assert.ok(view.getByTestId("diff-stage-hunk-0"));
      assert.ok(view.getByTestId("diff-revert-hunk-0"));
    });
    fireEvent.click(view.getByTestId("diff-stage-hunk-0"));
    await waitFor(() => {
      assert.ok(hunkActions.includes("stage-hunk"));
    });
    fireEvent.click(view.getByTestId("diff-revert-hunk-0"));
    await waitFor(() => {
      assert.ok(hunkActions.includes("revert-hunk"));
    });

    // Switch scope via dropdown to Branch -> Commit trigger AND hunk mutation buttons hide
    fireEvent.click(view.getByTestId("git-scope-trigger"));
    fireEvent.click(view.getByTestId("git-scope-branch"));
    await waitFor(() => {
      assert.ok(requestedGitScopes.includes("branch"));
      assert.equal(view.queryByTestId("git-commit-trigger"), null, "Commit controls must hide outside Uncommitted");
      assert.equal(view.queryByTestId("diff-stage-hunk-0"), null, "Hunk stage must hide outside Uncommitted");
      assert.equal(view.queryByTestId("diff-revert-hunk-0"), null, "Hunk revert must hide outside Uncommitted");
    });

    // Switch scope to Agent Edits
    fireEvent.click(view.getByTestId("git-scope-trigger"));
    fireEvent.click(view.getByTestId("git-scope-agent"));
    await waitFor(() => {
      assert.ok(requestedGitScopes.includes("agent"));
      assert.equal(view.queryByTestId("git-commit-trigger"), null);
      assert.equal(view.queryByTestId("diff-stage-hunk-0"), null);
    });

    // Restore chat pane from maximized pill, then open composer-only /btw via Ctrl+E (never opens a right-panel tab)
    fireEvent.click(view.getByTestId("maximized-restore-chat-btn"));
    fireEvent.keyDown(window, { key: "e", ctrlKey: true });
    await waitFor(() => {
      assert.ok(view.getByTestId("composer-btw-card"));
    });
    assert.equal(view.queryByTestId("split-tab-btw"), null, "/btw lives strictly above the composer");
    fireEvent.change(view.getByTestId("btw-input"), {
      target: { value: "Explain the cache TTL" },
    });
    fireEvent.click(view.getByTestId("btw-send-btn"));
    await waitFor(() => {
      assert.deepEqual(sideQuestions, ["Explain the cache TTL"]);
      assert.match(view.getByTestId("btw-entry").textContent ?? "", /Answer for Explain the cache TTL/);
    });

    fireEvent.click(view.getByTestId("btw-promote-btn"));
    await waitFor(() => {
      assert.equal(promotedTitle, "Explain the cache TTL");
    });
  });

  it("isolates side panel open state, tabs, expanded layout, and /btw per thread when switching sessions", async () => {
    const project = makeProject({ id: 21, name: "alpha", root_path: "/repo/alpha" });
    const threadA = makeThread({
      id: "t-iso-a",
      name: "Session Alpha",
      project_id: 21,
      project_name: "alpha",
      workdir: "/repo/alpha",
      status: "ready",
      worktree_branch: "feat/alpha",
    });
    const threadB = makeThread({
      id: "t-iso-b",
      name: "Session Beta",
      project_id: 21,
      project_name: "alpha",
      workdir: "/repo/alpha",
      status: "ready",
      worktree_branch: "feat/beta",
    });
    const tree: WorkspaceTreeResponse = {
      projects: [project],
      threads: [threadA, threadB],
      rooms: [],
      workflows: [],
      pending_approvals: [],
      cli_probes: [],
    };
    const byId: Record<string, AgentThread> = {
      [threadA.id]: threadA,
      [threadB.id]: threadB,
    };

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/workspace/tree")) return jsonRes(tree);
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
      if (url.includes("/events")) return jsonRes({ events: [] });
      if (url.includes("/git/status")) {
        return jsonRes({
          is_git_repo: true,
          branch: "feat/alpha",
          ahead: 0,
          behind: 0,
          files: [{ path: "src/app.ts", status: "M", staged: false, additions: 3, deletions: 1 }],
          total_additions: 3,
          total_deletions: 1,
          scope: "uncommitted",
        });
      }
      if (url.includes("/git/diff")) {
        return jsonRes({
          diff: "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-old\n+new\n",
        });
      }
      if (url.includes("/git/pr")) return jsonRes({ pr: null });
      if (url.includes("/pulls")) return jsonRes({ pulls: [] });
      if (url.includes("/mica/status")) return jsonRes({ available: false, running: false, panes: [] });
      if (url.includes("/preview/detect")) return jsonRes({ detected: [] });
      if (url.includes("/threads/t-iso-a")) return jsonRes({ thread: byId[threadA.id], events: [] });
      if (url.includes("/threads/t-iso-b")) return jsonRes({ thread: byId[threadB.id], events: [] });
      return jsonRes({});
    }) as typeof fetch;

    const view = render(withQueryClient(React.createElement(App)));
    const sidebar = await waitFor(() => view.getByTestId("workspace-sidebar"));
    const alphaItem = await waitFor(() => within(sidebar).getAllByText("Session Alpha")[0]);

    // Select Session Alpha explicitly and open Review + expand + /btw on Alpha
    fireEvent.click(alphaItem);
    await waitFor(() => {
      assert.equal(view.getByTestId("workspace-split-right").getAttribute("data-open"), "false");
    });

    fireEvent.click(view.getByTestId("split-toggle-btn"));
    await waitFor(() => assert.ok(view.getByTestId("overview-open-git-btn")));
    fireEvent.click(view.getByTestId("overview-open-git-btn"));
    await waitFor(() => assert.ok(view.getByTestId("split-tab-git")));

    // Open /btw on Session Alpha and maximize side panel
    fireEvent.keyDown(window, { key: "e", ctrlKey: true });
    await waitFor(() => assert.ok(view.getByTestId("composer-btw-card")));
    fireEvent.click(view.getByTestId("panel-expand-btn"));
    await waitFor(() => {
      assert.equal(view.getByTestId("workspace-split-right").getAttribute("data-expanded"), "true");
    });

    // Switch to Session Beta -> Alpha's Review tab, expanded layout, and /btw must NOT carry over
    fireEvent.click(within(sidebar).getAllByText("Session Beta")[0]);
    await waitFor(() => {
      assert.equal(view.getByTestId("workspace-split-right").getAttribute("data-open"), "false");
      assert.equal(view.getByTestId("workspace-split-right").getAttribute("data-expanded"), "false");
    });
    assert.equal(view.queryByTestId("composer-btw-card"), null, "/btw must not bleed into Session Beta");

    // Open Terminal independently on Session Beta
    fireEvent.click(view.getByTestId("split-toggle-btn"));
    await waitFor(() => assert.ok(view.getByTestId("overview-open-term-btn")));
    fireEvent.click(view.getByTestId("overview-open-term-btn"));
    await waitFor(() => assert.ok(view.getByTestId("split-tab-term")));
    assert.equal(view.queryByTestId("split-tab-git"), null, "Session Beta should only have Terminal");

    // Switch back to Session Alpha -> restores Alpha's Review tab, expanded layout, and /btw state
    fireEvent.click(within(sidebar).getAllByText("Session Alpha")[0]);
    await waitFor(() => {
      assert.equal(view.getByTestId("workspace-split-right").getAttribute("data-open"), "true");
      assert.equal(view.getByTestId("workspace-split-right").getAttribute("data-expanded"), "true");
      assert.ok(view.getByTestId("split-tab-git"));
    });
    assert.equal(view.queryByTestId("split-tab-term"), null, "Session Beta's Terminal must not bleed into Alpha");
    fireEvent.click(view.getByTestId("maximized-restore-chat-btn"));
    await waitFor(() => {
      assert.ok(view.getByTestId("composer-btw-card"), "Session Alpha's /btw card should still be open");
    });

    // Switch back to Session Beta -> restores Beta's Terminal tab (non-expanded, /btw closed)
    fireEvent.click(within(sidebar).getAllByText("Session Beta")[0]);
    await waitFor(() => {
      assert.equal(view.getByTestId("workspace-split-right").getAttribute("data-open"), "true");
      assert.equal(view.getByTestId("workspace-split-right").getAttribute("data-expanded"), "false");
      assert.ok(view.getByTestId("split-tab-term"));
    });
    assert.equal(view.queryByTestId("split-tab-git"), null);
    assert.equal(view.queryByTestId("composer-btw-card"), null);
  });

  it("Overview caps PRs and Changed Files at 4 with See all in both popover and full pane", async () => {
    const project = makeProject();
    const thread = makeThread();
    const tree: WorkspaceTreeResponse = {
      projects: [project],
      threads: [thread],
      rooms: [],
      workflows: [],
      pending_approvals: [],
      cli_probes: [],
    };
    const sixPulls = [511, 512, 513, 514, 515, 516].map((n) => ({
      number: n,
      title: `Refactor round ${n}`,
      state: "OPEN",
      url: `https://github.com/example/repo/pull/${n}`,
    }));

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/workspace/tree")) return jsonRes(tree);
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
      if (url.includes("/git/status")) {
        return jsonRes({
          branch: "dev",
          base_branch: "main",
          worktree_path: null,
          dirty: true,
          files: [1, 2, 3, 4, 5].map((i) => ({
            path: `src/file-${i}.ts`,
            status: "modified",
            staged: false,
            additions: i,
            deletions: 1,
          })),
          is_git_repo: true,
        });
      }
      if (url.includes("/git/pulls")) {
        return jsonRes({ directory: "/Users/dev/code/Conflux", pulls: sixPulls, more: false });
      }
      if (url.includes("/git/pr")) return jsonRes({ pr: null });
      if (url.includes("/threads/thr-1/events")) return jsonRes({ events: [] });
      if (url.includes("/threads/thr-1")) {
        return jsonRes({ thread, runs: [], pending_approvals: [], checkpoints: [], queued_run_ids: [] });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(withQueryClient(React.createElement(App)));
    await waitFor(() => assert.ok(view.getByTestId("overview-popover-btn")));

    // Compact popover: first 4 of 6 PRs + first 4 of 5 files, each with a See all toggle.
    fireEvent.click(view.getByTestId("overview-popover-btn"));
    await waitFor(() => assert.ok(view.getByTestId("workspace-overview-popover")));
    const popover = view.getByTestId("workspace-overview-popover");
    await waitFor(() => assert.ok(popover.textContent?.includes("#514")));
    assert.equal(popover.textContent?.includes("#515"), false);
    assert.equal(popover.textContent?.includes("#516"), false);
    assert.equal(popover.textContent?.includes("src/file-5.ts"), false);
    assert.equal(view.getByTestId("overview-popover-pulls-see-all-btn").textContent?.trim(), "See all");
    assert.equal(view.getByTestId("overview-popover-files-see-all-btn").textContent?.trim(), "See all");
    fireEvent.click(view.getByTestId("overview-popover-pulls-see-all-btn"));
    await waitFor(() => {
      assert.ok(popover.textContent?.includes("#515"));
      assert.ok(popover.textContent?.includes("#516"));
    });
    fireEvent.click(view.getByTestId("overview-popover-files-see-all-btn"));
    await waitFor(() => assert.ok(popover.textContent?.includes("src/file-5.ts")));

    // Dock into the full pane: fresh 4-of-6 default, See all expands, 收起 collapses again.
    fireEvent.click(view.getByTestId("overview-popover-dock-btn"));
    await waitFor(() => assert.ok(view.getByTestId("workspace-overview-pane")));
    const pane = view.getByTestId("workspace-overview-pane");
    await waitFor(() => assert.ok(pane.textContent?.includes("#514")));
    assert.equal(pane.textContent?.includes("#515"), false);
    assert.equal(view.getByTestId("overview-pulls-see-all-btn").textContent?.trim(), "See all");
    fireEvent.click(view.getByTestId("overview-pulls-see-all-btn"));
    await waitFor(() => {
      assert.ok(pane.textContent?.includes("#515"));
      assert.ok(pane.textContent?.includes("#516"));
    });
    fireEvent.click(view.getByTestId("overview-pulls-see-all-btn"));
    await waitFor(() => assert.equal(pane.textContent?.includes("#515"), false));
  });

  it("Settings overview toggles persist prefs, emit change events, and hide Overview sections", async () => {
    const project = makeProject();
    const thread = makeThread();
    const tree: WorkspaceTreeResponse = {
      projects: [project],
      threads: [thread],
      rooms: [],
      workflows: [],
      pending_approvals: [],
      cli_probes: [],
    };

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/workspace/tree")) return jsonRes(tree);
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
      if (url.includes("/git/status")) {
        return jsonRes({
          branch: "dev",
          base_branch: "main",
          worktree_path: null,
          dirty: true,
          files: [{ path: "apps/web/src/App.tsx", status: "modified", staged: false, additions: 12, deletions: 4 }],
          is_git_repo: true,
        });
      }
      if (url.includes("/git/pulls")) {
        return jsonRes({
          pulls: [
            {
              number: 512,
              title: "refactor(web): AGY overview panel",
              state: "OPEN",
              url: "https://github.com/example/repo/pull/512",
            },
          ],
          more: false,
        });
      }
      if (url.includes("/git/pr")) return jsonRes({ pr: null });
      if (url.includes("/threads/thr-1/events")) return jsonRes({ events: [] });
      if (url.includes("/threads/thr-1")) {
        return jsonRes({ thread, runs: [], pending_approvals: [], checkpoints: [], queued_run_ids: [] });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(withQueryClient(React.createElement(App)));
    await waitFor(() => assert.ok(view.getByTestId("overview-popover-btn")));

    // Open the full Overview pane so both sections are visible before heading to Settings.
    fireEvent.click(view.getByTestId("split-toggle-btn"));
    await waitFor(() => {
      assert.ok(view.getByTestId("overview-section-pulls"));
      assert.ok(view.getByTestId("overview-section-files"));
    });

    const emitted: Array<{ pulls?: boolean; files?: boolean }> = [];
    const onPrefsChanged = (e: Event) => emitted.push((e as CustomEvent).detail);
    window.addEventListener("conflux:overview-sections-changed", onPrefsChanged);

    fireEvent.click(view.getByTestId("rail-settings-btn"));
    await waitFor(() => assert.ok(view.getByTestId("settings-view")));
    fireEvent.click(view.getByTestId("settings-nav-sessions"));
    await waitFor(() => assert.ok(view.getByTestId("settings-overview-toggle-pulls")));
    assert.equal(view.getByTestId("settings-overview-toggle-pulls").getAttribute("aria-checked"), "true");

    fireEvent.click(view.getByTestId("settings-overview-toggle-pulls"));
    assert.equal(
      JSON.parse(dom.window.localStorage.getItem("conflux.overview-sections") ?? "{}").pulls,
      false,
    );
    assert.equal(emitted.at(-1)?.pulls, false);
    assert.equal(view.getByTestId("settings-overview-toggle-pulls").getAttribute("aria-checked"), "false");
    await waitFor(() => {
      assert.match(view.getByTestId("settings-notice").textContent ?? "", /概览已隐藏 Pull Requests/);
    });

    fireEvent.click(view.getByTestId("settings-overview-toggle-files"));
    assert.equal(
      JSON.parse(dom.window.localStorage.getItem("conflux.overview-sections") ?? "{}").files,
      false,
    );
    assert.equal(emitted.at(-1)?.files, false);

    // Back in the workspace, disabled sections stay completely hidden.
    fireEvent.click(view.getByTestId("settings-back-workspace-btn"));
    await waitFor(() => {
      assert.ok(view.getByTestId("workspace-overview-pane"));
      assert.equal(view.queryByTestId("overview-section-pulls"), null);
      assert.equal(view.queryByTestId("overview-section-files"), null);
    });

    // Re-enabling restores the section.
    fireEvent.click(view.getByTestId("rail-settings-btn"));
    await waitFor(() => assert.ok(view.getByTestId("settings-view")));
    fireEvent.click(view.getByTestId("settings-nav-sessions"));
    await waitFor(() => assert.ok(view.getByTestId("settings-overview-toggle-pulls")));
    fireEvent.click(view.getByTestId("settings-overview-toggle-pulls"));
    assert.equal(
      JSON.parse(dom.window.localStorage.getItem("conflux.overview-sections") ?? "{}").pulls,
      true,
    );
    assert.equal(emitted.at(-1)?.pulls, true);
    window.removeEventListener("conflux:overview-sections-changed", onPrefsChanged);
  });

  it("GitReviewPane remembers Split view, file tree, and scope across remounts", async () => {
    const thread = makeThread({ id: "thr-review" });

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/git/status")) {
        return jsonRes({
          is_git_repo: true,
          branch: "dev",
          ahead: 1,
          behind: 0,
          scope: "uncommitted",
          compare_base: "main",
          total_additions: 2,
          total_deletions: 1,
          files: [{ path: "src/a.ts", status: "M", staged: false, additions: 2, deletions: 1 }],
        });
      }
      if (url.includes("/git/diff")) {
        return jsonRes({
          diff: "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n",
          truncated: false,
          scope: "uncommitted",
        });
      }
      if (url.includes("/git/pulls")) return jsonRes({ pulls: [] });
      if (url.includes("/git/pr")) return jsonRes({ pr: null });
      return jsonRes({});
    }) as typeof fetch;

    const first = render(
      withQueryClient(
        React.createElement(GitReviewPane, {
          thread,
          layout: "split",
          onSendPromptToAgent: () => {},
        }),
      ),
    );
    await waitFor(() => assert.ok(first.getByTestId("git-scope-trigger")));
    // No stored preference yet: a split layout still opens in unified with the tree closed.
    assert.equal(first.getByTestId("git-view-unified").getAttribute("aria-pressed"), "true");
    assert.equal(first.queryByTestId("git-file-tree"), null);

    fireEvent.click(first.getByTestId("git-view-split"));
    await waitFor(() => assert.ok(first.getByTestId("git-split-diff-grid")));
    fireEvent.click(first.getByTestId("git-tree-toggle-btn"));
    await waitFor(() => assert.ok(first.getByTestId("git-file-tree")));
    fireEvent.click(first.getByTestId("git-scope-trigger"));
    fireEvent.click(first.getByTestId("git-scope-branch"));
    await waitFor(() => {
      assert.match(first.getByTestId("git-scope-trigger").textContent ?? "", /Branch vs main/);
    });

    assert.equal(dom.window.localStorage.getItem("conflux.review-view-mode"), "split");
    assert.equal(dom.window.localStorage.getItem("conflux.review-tree-open"), "true");
    assert.equal(dom.window.localStorage.getItem("conflux.review-scope"), "branch");
    first.unmount();

    // Remounting with layout="split" must keep Split / open tree / Branch scope
    // instead of snapping back to the unified defaults.
    const second = render(
      withQueryClient(
        React.createElement(GitReviewPane, {
          thread,
          layout: "split",
          onSendPromptToAgent: () => {},
        }),
      ),
    );
    await waitFor(() => assert.ok(second.getByTestId("git-split-diff-grid")));
    assert.equal(second.getByTestId("git-view-split").getAttribute("aria-pressed"), "true");
    assert.ok(second.getByTestId("git-file-tree"));
    assert.match(second.getByTestId("git-scope-trigger").textContent ?? "", /Branch vs main/);
  });

  it("App top header renders only CLI/SDK/App/IDE tag across managed and external sessions without runtime name or logo", async () => {
    const project = makeProject();
    const managedSdk = makeThread({
      id: "thr-managed-sdk",
      name: "Managed Auth Session",
      kind: "managed",
      runtime: "claude",
      source_variant: null,
    });
    const externalCli = makeThread({
      id: "thr-ext-cli",
      name: "CLI Fix Session",
      kind: "external",
      runtime: "claude",
      source_variant: "claude-cli",
      live: false,
    });
    const externalApp = makeThread({
      id: "thr-ext-app",
      name: "Desktop App Session",
      kind: "external",
      runtime: "codex",
      source_variant: "codex-app",
      live: false,
    });
    const byId = Object.fromEntries([managedSdk, externalCli, externalApp].map((t) => [t.id, t]));
    const tree: WorkspaceTreeResponse = {
      projects: [project],
      threads: [managedSdk, externalCli, externalApp],
      rooms: [],
      workflows: [],
      pending_approvals: [],
      cli_probes: [],
    };

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/workspace/tree")) return jsonRes(tree);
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
      if (url.includes("/git/status")) return jsonRes({ branch: "dev", files: [], is_git_repo: true });
      if (url.includes("/git/pr")) return jsonRes({ pr: null });
      if (url.includes("/pulls")) return jsonRes({ pulls: [] });
      for (const tid of Object.keys(byId)) {
        if (url.includes(`/threads/${tid}/events`)) return jsonRes({ events: [] });
        if (url.includes(`/threads/${tid}`)) {
          return jsonRes({ thread: byId[tid], runs: [], pending_approvals: [], checkpoints: [], queued_run_ids: [] });
        }
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(withQueryClient(React.createElement(App)));
    const sidebar = await waitFor(() => view.getByTestId("workspace-sidebar"));

    await waitFor(() => {
      assert.equal(view.getByTestId("header-source-tag").textContent, "SDK");
    });
    const strip = view.getByTestId("workspace-top-tabstrip");
    assert.equal((strip.textContent ?? "").includes("Claude Code"), false);
    assert.equal(view.getByTestId("header-source-tag").querySelector("svg, img"), null);

    fireEvent.click(within(sidebar).getAllByText("CLI Fix Session")[0]);
    await waitFor(() => {
      assert.equal(view.getByTestId("header-source-tag").textContent, "CLI");
    });
    assert.equal((strip.textContent ?? "").includes("Claude Code"), false);

    fireEvent.click(within(sidebar).getAllByText("Desktop App Session")[0]);
    await waitFor(() => {
      assert.equal(view.getByTestId("header-source-tag").textContent, "App");
    });
    assert.equal((strip.textContent ?? "").includes("Codex"), false);
    assert.equal(view.getByTestId("header-source-tag").querySelector("svg, img"), null);
  });

  it("strips numeric counts on Overview/PR/Diff chrome, docks Overview drawer, and hides split folder/branch metadata", async () => {
    const project = makeProject();
    const thread = makeThread({
      id: "thr-chrome",
      name: "Chrome Polish Session",
      worktree_branch: "feat/633-polish",
      workdir: "/Users/dev/code/Conflux",
    });
    const tree: WorkspaceTreeResponse = {
      projects: [project],
      threads: [thread],
      rooms: [],
      workflows: [],
      pending_approvals: [],
      cli_probes: [],
    };

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/workspace/tree")) return jsonRes(tree);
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
      if (url.includes("/git/status")) {
        return jsonRes({
          branch: "feat/633-polish",
          base_branch: "dev",
          worktree_path: null,
          dirty: true,
          total_additions: 42,
          total_deletions: 7,
          files: [{ path: "apps/web/src/App.tsx", status: "modified", staged: false, additions: 42, deletions: 7 }],
          is_git_repo: true,
        });
      }
      if (url.includes("/git/diff")) {
        return jsonRes({
          diff: "diff --git a/apps/web/src/App.tsx b/apps/web/src/App.tsx\n--- a/apps/web/src/App.tsx\n+++ b/apps/web/src/App.tsx\n@@ -1 +1 @@\n-old\n+new\n",
        });
      }
      if (url.includes("/git/pr")) {
        return jsonRes({
          pr: {
            number: 633,
            title: "Polish split chrome",
            state: "OPEN",
            url: "https://github.com/example/repo/pull/633",
            is_draft: false,
            checks: [{ name: "web-tests", status: "pass" }],
            comments: [{ id: "c1", author: "reviewer", body: "lgtm", createdAt: "2026-12-26T00:00:00Z" }],
          },
        });
      }
      if (url.includes("/git/pulls")) {
        return jsonRes({
          pulls: [
            {
              number: 633,
              title: "Polish split chrome",
              state: "OPEN",
              url: "https://github.com/example/repo/pull/633",
            },
          ],
          more: false,
        });
      }
      if (url.includes("/threads/thr-chrome/events")) return jsonRes({ events: [] });
      if (url.includes("/threads/thr-chrome")) {
        return jsonRes({ thread, runs: [], pending_approvals: [], checkpoints: [], queued_run_ids: [] });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(withQueryClient(React.createElement(App)));
    await waitFor(() => {
      assert.ok(view.getByTestId("header-open-pr"));
      assert.ok(view.getByTestId("header-branch"));
    });

    // Header PR pill has no numeric PR ID, Overview has no count, Split toggle is icon-only.
    assert.equal(view.getByTestId("header-open-pr").textContent?.trim(), "PR");
    assert.equal(view.getByTestId("overview-popover-btn").textContent?.trim(), "概览");
    assert.equal(view.getByTestId("split-toggle-btn").textContent?.trim(), "");

    // Open docked Overview drawer -> Escape & close button both dismiss it.
    fireEvent.click(view.getByTestId("overview-popover-btn"));
    await waitFor(() => assert.ok(view.getByTestId("workspace-overview-popover")));
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => assert.equal(view.queryByTestId("workspace-overview-popover"), null));

    fireEvent.click(view.getByTestId("overview-popover-btn"));
    await waitFor(() => assert.ok(view.getByTestId("workspace-overview-popover")));
    fireEvent.click(view.getByTestId("overview-popover-close-btn"));
    await waitFor(() => assert.equal(view.queryByTestId("workspace-overview-popover"), null));

    // Open Review tab directly via header PR pill -> split opens, header folder/branch & PR pill hide,
    // git tab & review toolbar omit numeric diff/PR counts.
    fireEvent.click(view.getByTestId("header-open-pr"));
    await waitFor(() => {
      assert.ok(view.getByTestId("split-tab-git"));
      assert.ok(view.getByTestId("git-pr-trigger"));
    });
    assert.equal(view.queryByTestId("header-branch"), null);
    assert.equal(view.queryByTestId("header-open-pr"), null);
    assert.doesNotMatch(view.getByTestId("split-tab-git").textContent ?? "", /\+42|-7/);
    assert.equal(view.getByTestId("git-pr-trigger").textContent?.trim(), "PR");
    assert.doesNotMatch(view.getByTestId("workspace-git-pane").textContent ?? "", /1 文件/);

    // Switch to Terminal tab in split layout -> terminal header omits workdir path.
    fireEvent.click(view.getByTestId("panel-new-tab-btn"));
    await waitFor(() => assert.ok(view.getByTestId("overview-open-term-btn")));
    fireEvent.click(view.getByTestId("overview-open-term-btn"));
    await waitFor(() => assert.ok(view.getByTestId("workspace-terminal-pane")));
    const termHeader = view.getByTestId("workspace-terminal-pane").firstElementChild;
    assert.doesNotMatch(termHeader?.textContent ?? "", /\/Users\/dev\/code\/Conflux/);
  });
});
