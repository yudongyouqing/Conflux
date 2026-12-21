import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  AgentThread,
  CliProbeEntry,
  Graph,
  PluginInventoryResponse,
  Project,
  SkillInventoryResponse,
  WorkspaceTreeResponse,
} from "@conflux/shared";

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
    name: "StatusBar Isolation",
    kind: "managed",
    runtime: "claude",
    state: "idle",
    approval_mode: "ask",
    incoming_call_mode: "auto",
    host: "mac-local",
    workdir: "/Users/dev/code/Conflux",
    worktree_path: null,
    worktree_branch: "feat/524-statusbar",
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
    last_seen_at: "2026-12-20T10:00:00Z",
    created_at: "2026-12-20T10:00:00Z",
    updated_at: "2026-12-20T10:00:00Z",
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
    available: false,
    resolved_path: null,
    version: null,
    models: [],
    supports_steer: false,
  },
];

const GRAPH: Graph = {
  nodes: [
    {
      id: "n-console",
      name: "console",
      kind: "console",
      runtime: "web",
      state: "idle",
      host: "mac-local",
      incoming_call_mode: "auto",
      project_id: null,
      project_name: null,
      workdir: null,
      worktree_branch: null,
      pending_approvals: 0,
      context_count: 0,
      room_ids: [],
    },
    {
      id: "thr-1",
      name: "StatusBar Isolation",
      kind: "managed",
      runtime: "claude",
      state: "idle",
      host: "mac-local",
      incoming_call_mode: "auto",
      project_id: 1,
      project_name: "Conflux",
      workdir: "/Users/dev/code/Conflux",
      worktree_branch: "feat/524-statusbar",
      pending_approvals: 0,
      context_count: 0,
      room_ids: [],
      live: true,
    },
    {
      id: "thr-2",
      name: "Codex Worker",
      kind: "managed",
      runtime: "codex",
      state: "running",
      host: "mac-local",
      incoming_call_mode: "auto",
      project_id: 1,
      project_name: "Conflux",
      workdir: "/Users/dev/code/Conflux",
      worktree_branch: null,
      pending_approvals: 0,
      context_count: 0,
      room_ids: [],
      live: true,
    },
  ],
  edges: [
    {
      id: 1,
      from: "thr-1",
      to: "thr-2",
      weight: 3,
      last_interact_at: "2026-12-20T10:00:00Z",
    },
    {
      id: 2,
      from: "n-console",
      to: "thr-1",
      weight: 1,
      last_interact_at: "2026-12-20T10:00:00Z",
    },
  ],
};

const SKILLS: SkillInventoryResponse = {
  skills: [
    {
      skill_name: "pdf",
      description: "PDF 处理",
      agents: ["claude"],
      scopes: ["global"],
      enabled_count: 1,
      disabled_count: 0,
      deployments: [],
    },
    {
      skill_name: "repo-map",
      description: "仓库结构分析",
      agents: ["claude", "codex"],
      scopes: ["project"],
      enabled_count: 2,
      disabled_count: 0,
      deployments: [],
    },
  ],
  projects: [{ id: 1, name: "Conflux", root_path: "/Users/dev/code/Conflux" }],
  scanned_at: "2026-12-20T10:00:00Z",
};

const PLUGINS: PluginInventoryResponse = {
  plugins: [
    {
      id: "global.theme-mint",
      name: "theme-mint",
      version: "1.0.0",
      description: null,
      author: null,
      kind: "declarative",
      scope: "global",
      project_id: null,
      project_name: null,
      dir: "/plugins/theme-mint",
      manifest_path: "/plugins/theme-mint/plugin.json",
      main: null,
      enabled: true,
      valid: true,
      issues: [],
      theme_count: 1,
      tool_count: 0,
      settings_count: 0,
      command_count: 0,
      view_count: 0,
      permissions: [],
      trusted: true,
      trust_required: false,
      last_error: null,
      writable: true,
    },
    {
      id: "global.tool-lint",
      name: "tool-lint",
      version: "0.4.0",
      description: null,
      author: null,
      kind: "executable",
      scope: "global",
      project_id: null,
      project_name: null,
      dir: "/plugins/tool-lint",
      manifest_path: "/plugins/tool-lint/plugin.json",
      main: "dist/index.js",
      enabled: false,
      valid: true,
      issues: [],
      theme_count: 0,
      tool_count: 2,
      settings_count: 0,
      command_count: 0,
      view_count: 0,
      permissions: [],
      trusted: true,
      trust_required: false,
      last_error: null,
      writable: true,
    },
  ],
  themes: [],
  scanned_at: "2026-12-20T10:00:00Z",
};

interface MockOptions {
  withLimits?: boolean;
}

/** App-level fetch mock covering every screen the isolation test visits. */
function mockFetch(opts: MockOptions = {}) {
  const thread = makeThread();
  const tree: WorkspaceTreeResponse = {
    projects: [makeProject()],
    threads: [thread],
    rooms: [],
    workflows: [],
    pending_approvals: [],
    cli_probes: PROBES,
  };
  const network = {
    hostname: "mac-local",
    addresses: ["127.0.0.1"],
    preferred_ip: "192.168.1.5",
    port: 9527,
    mcp_http_url: "http://192.168.1.5:9527/mcp",
    hub_url: "http://192.168.1.5:9527",
  };
  const withLimits = opts.withLimits !== false;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/workspace/tree")) return jsonRes(tree);
    if (url.includes("/system/network")) return jsonRes(network);
    if (url.includes("/mesh/calls")) return jsonRes({ calls: [] });
    if (url.includes("/federation/nodes")) {
      return jsonRes({ nodes: [], settings: { manual_peers: [], auto_discovery: true, has_secret: false } });
    }
    if (url.includes("/graph")) return jsonRes(GRAPH);
    if (url.includes("/skills")) return jsonRes(SKILLS);
    if (url.includes("/plugins")) return jsonRes(PLUGINS);
    if (url.includes("/git/status")) {
      return jsonRes({
        is_git_repo: true,
        branch: "feat/524-statusbar",
        base_branch: "dev",
        ahead: 1,
        behind: 0,
        dirty: true,
        files: [{ path: "apps/web/src/App.tsx", status: "modified", staged: false, additions: 12, deletions: 4 }],
        total_additions: 12,
        total_deletions: 4,
      });
    }
    if (url.includes("/git/pulls")) {
      return jsonRes({ directory: "/Users/dev/code/Conflux", pulls: [], more: false });
    }
    if (url.includes("/git/pr")) {
      return jsonRes({
        gh_available: true,
        pr: {
          number: 512,
          title: "feat: statusbar isolation",
          state: "OPEN",
          url: "https://github.com/example/repo/pull/512",
          head_branch: "feat/524-statusbar",
          base_branch: "dev",
          is_draft: false,
          checks: [
            { name: "build", status: "pass" },
            { name: "e2e", status: "pending" },
          ],
          comments: [],
        },
      });
    }
    if (url.includes("/context-usage")) {
      return jsonRes({
        thread_id: "thr-1",
        supported: true,
        usage: {
          total_tokens: 68_000,
          context_window: 200_000,
          percent_used: 34,
          rate_limits: [],
          updated_at: "2026-12-20T10:05:00Z",
        },
      });
    }
    if (url.includes("/account")) {
      return jsonRes({
        thread_id: "thr-1",
        supported: true,
        account: { email: "dev@example.com", plan: "max" },
        rate_limits: withLimits
          ? [
              {
                status: "allowed",
                rate_limit_type: "five_hour",
                utilization: 42,
                resets_at: Date.now() + 3_600_000,
                window_duration_mins: 300,
              },
              {
                status: "allowed_warning",
                rate_limit_type: "seven_day",
                utilization: 85,
                resets_at: Date.now() + 100_000_000,
                window_duration_mins: 10080,
              },
            ]
          : [],
      });
    }
    if (url.includes("/threads/thr-1/events")) return jsonRes({ events: [] });
    if (url.includes("/threads/thr-1")) {
      return jsonRes({ thread, runs: [], pending_approvals: [], checkpoints: [], queued_run_ids: [] });
    }
    return jsonRes({});
  }) as typeof fetch;
}

beforeEach(() => {
  dom.window.localStorage.clear();
  dom.window.document.documentElement.dataset.theme = "dark";
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

describe("Per-screen status bar isolation", () => {
  it("switching screens hides the workspace statusbar and renders each screen's own bar without git/diff leakage", async () => {
    mockFetch();
    const view = render(withQueryClient(React.createElement(App)));

    await waitFor(() => {
      const bar = view.getByTestId("workspace-statusbar");
      assert.match(bar.textContent ?? "", /⎇ feat\/524-statusbar/);
      assert.match(bar.textContent ?? "", /\+12/);
      assert.match(bar.textContent ?? "", /-4/);
      assert.match(bar.textContent ?? "", /PR #512 · 1\/2 checks/);
      assert.match(bar.textContent ?? "", /MCP 已就绪/);
    });
    for (const other of ["graph", "skills", "plugins", "settings"]) {
      assert.equal(view.queryByTestId(`${other}-statusbar`), null);
    }

    // Graph screen: topology facts + local host:port, zero workspace git/diff.
    fireEvent.click(view.getByTestId("rail-graph-btn"));
    await waitFor(() => assert.ok(view.getByTestId("graph-statusbar")));
    assert.equal(view.queryByTestId("workspace-statusbar"), null);
    await waitFor(() => {
      assert.match(view.getByTestId("graph-statusbar").textContent ?? "", /拓扑 3 节点 · 2 连接/);
    });
    const graphText = view.getByTestId("graph-statusbar").textContent ?? "";
    assert.match(graphText, /活跃通话 0/);
    assert.match(graphText, /192\.168\.1\.5:9527/);
    assert.doesNotMatch(graphText, /feat\/524-statusbar|\+12|-4|PR #512/);

    // Skills screen: workbench facts only.
    fireEvent.click(view.getByTestId("rail-skills-btn"));
    await waitFor(() => assert.ok(view.getByTestId("skills-statusbar")));
    assert.equal(view.queryByTestId("workspace-statusbar"), null);
    await waitFor(() => {
      assert.match(view.getByTestId("skills-statusbar").textContent ?? "", /2 个 Skill · 1 个项目/);
    });
    const skillsText = view.getByTestId("skills-statusbar").textContent ?? "";
    assert.match(skillsText, /Skills 工作台/);
    assert.match(skillsText, /目标 claude · codex/);
    assert.doesNotMatch(skillsText, /feat\/524-statusbar|\+12|-4|PR #512/);

    // Plugins screen: plugin system status + host MCP URL.
    fireEvent.click(view.getByTestId("rail-plugins-btn"));
    await waitFor(() => assert.ok(view.getByTestId("plugins-statusbar")));
    assert.equal(view.queryByTestId("workspace-statusbar"), null);
    await waitFor(() => {
      assert.match(view.getByTestId("plugins-statusbar").textContent ?? "", /1\/2 启用/);
    });
    const pluginsText = view.getByTestId("plugins-statusbar").textContent ?? "";
    assert.match(pluginsText, /插件系统/);
    assert.match(pluginsText, /http:\/\/192\.168\.1\.5:9527\/mcp/);
    assert.doesNotMatch(pluginsText, /feat\/524-statusbar|\+12|-4|PR #512/);

    // Settings screen: CLI readiness + local server port.
    fireEvent.click(view.getByTestId("rail-settings-btn"));
    await waitFor(() => assert.ok(view.getByTestId("settings-statusbar")));
    assert.equal(view.queryByTestId("workspace-statusbar"), null);
    const settingsText = view.getByTestId("settings-statusbar").textContent ?? "";
    assert.match(settingsText, /引擎 2\/3 就绪/);
    assert.match(settingsText, /:9527/);
    assert.doesNotMatch(settingsText, /feat\/524-statusbar|\+12|-4|PR #512/);

    // Returning to the workspace restores the workspace bar with its git facts.
    fireEvent.click(view.getByTestId("rail-workspace-btn"));
    await waitFor(() => {
      const bar = view.getByTestId("workspace-statusbar");
      assert.match(bar.textContent ?? "", /⎇ feat\/524-statusbar/);
      assert.match(bar.textContent ?? "", /PR #512 · 1\/2 checks/);
    });
  });

  it("workspace statusbar surfaces compact context usage and 5h/7d quota percentages", async () => {
    mockFetch();
    const view = render(withQueryClient(React.createElement(App)));

    await waitFor(() => {
      assert.match(
        view.getByTestId("statusbar-context-usage").textContent ?? "",
        /68k \/ 200k/i,
      );
    });
    const limits = await waitFor(() => view.getByTestId("statusbar-rate-limits"));
    const limitsText = limits.textContent ?? "";
    assert.match(limitsText, /5h 42%/);
    assert.match(limitsText, /7d 85%/);
    // Warning window carries the tone color; reset countdown rides the title.
    const sevenDayChip = limits.querySelector(".text-warning");
    assert.ok(sevenDayChip, "7d 85% (allowed_warning) must render with the warning tone");
    assert.match(sevenDayChip.getAttribute("title") ?? "", /7 天限额 85%/);
    assert.match(sevenDayChip.getAttribute("title") ?? "", /后重置/);
    const contextChip = view.getByTestId("statusbar-context-usage");
    assert.match(contextChip.getAttribute("title") ?? "", /上下文已用 34%/);
  });

  it("threads without rate limits get one quiet factual chip instead of numbers", async () => {
    mockFetch({ withLimits: false });
    const view = render(withQueryClient(React.createElement(App)));

    const quiet = await waitFor(() => view.getByTestId("statusbar-rate-limits"));
    assert.match(quiet.textContent ?? "", /5h —/);
    assert.match(quiet.getAttribute("title") ?? "", /暂无 5h 限额/);
  });

  it("workspace panel shortcuts do not mutate the hidden workspace panel on other screens", async () => {
    mockFetch();
    const view = render(withQueryClient(React.createElement(App)));

    await waitFor(() => {
      assert.equal(view.getByTestId("workspace-split-right").getAttribute("data-open"), "false");
    });

    fireEvent.click(view.getByTestId("rail-settings-btn"));
    await waitFor(() => assert.ok(view.getByTestId("settings-view")));
    assert.equal(view.queryByTestId("workspace-split-right"), null);

    // Ctrl+Shift+B / Ctrl+\ / Ctrl+Shift+M / Ctrl+Alt+O must all stay inert here.
    fireEvent.keyDown(window, { key: "B", ctrlKey: true, shiftKey: true });
    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    fireEvent.keyDown(window, { key: "M", ctrlKey: true, shiftKey: true });
    fireEvent.keyDown(window, { key: "o", ctrlKey: true, altKey: true });
    assert.ok(view.getByTestId("settings-view"));

    // Back on the workspace the panel is still closed and no popover leaked in.
    fireEvent.click(view.getByTestId("rail-workspace-btn"));
    await waitFor(() => {
      assert.equal(view.getByTestId("workspace-split-right").getAttribute("data-open"), "false");
    });
    assert.equal(view.queryByTestId("workspace-overview-popover"), null);

    // The same shortcuts still work on the workspace screen itself.
    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    await waitFor(() => {
      assert.equal(view.getByTestId("workspace-split-right").getAttribute("data-open"), "true");
    });
  });
});
