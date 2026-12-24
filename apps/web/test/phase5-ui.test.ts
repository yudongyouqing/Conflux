import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  AgentThread,
  CliProbeEntry,
  Project,
  ThreadTranscriptResponse,
} from "@conflux/shared";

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
const { WorkspaceToolPane, buildRemoteSshCommand } = await import(
  "../src/components/WorkspaceToolPane.tsx"
);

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

const PROBES: CliProbeEntry[] = [];

function makeThread(overrides: Partial<AgentThread> = {}): AgentThread {
  return {
    id: "remote::node-b::thr-remote-1",
    project_id: null,
    name: "远程会话",
    kind: "external",
    origin: "remote",
    runtime: "claude",
    state: "idle",
    approval_mode: "ask",
    incoming_call_mode: "auto",
    host: "mac-node",
    workdir: "/Users/yuqi/dev/app",
    worktree_path: null,
    worktree_branch: null,
    base_branch: null,
    pr_url: null,
    preview_url: null,
    external_session_id: "sess-remote-9",
    transcript_available: false,
    model: null,
    instructions: null,
    extra_env: null,
    provider_thread_id: null,
    active_turn_id: null,
    pid: null,
    parent_thread_id: null,
    last_synced_context_id: 0,
    last_seen_at: "2026-12-01T00:00:00Z",
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    live: true,
    pending_approvals: 0,
    remote_node_id: "node-b",
    remote_thread_id: "thr-remote-1",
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

describe("Phase 5: remote tool pane degradation", () => {
  it("buildRemoteSshCommand resumes the exact session on the owning machine", () => {
    assert.equal(
      buildRemoteSshCommand(makeThread({ runtime: "claude" })),
      `ssh mac-node "cd '/Users/yuqi/dev/app' && claude --resume 'sess-remote-9'"`,
    );
    assert.equal(
      buildRemoteSshCommand(makeThread({ runtime: "codex" })),
      `ssh mac-node "cd '/Users/yuqi/dev/app' && codex exec resume 'sess-remote-9'"`,
    );
  });

  it("buildRemoteSshCommand keeps tricky paths literal and strips control characters", () => {
    // Spaces survive because the path is single-quoted.
    assert.equal(
      buildRemoteSshCommand(makeThread({ workdir: "C:\\Project folder\\项目 x" })),
      `ssh mac-node "cd 'C:\\Project folder\\项目 x' && claude --resume 'sess-remote-9'"`,
    );
    // Quotes and dollars stay literal via the POSIX quote dance.
    assert.equal(
      buildRemoteSshCommand(makeThread({ workdir: "/tmp/a'b$c" })),
      `ssh mac-node "cd '/tmp/a'\\''b$c' && claude --resume 'sess-remote-9'"`,
    );
    // Control characters (newlines) are stripped from every interpolated slot.
    assert.equal(
      buildRemoteSshCommand(
        makeThread({ host: "mac-node\n", workdir: "/Users/x\r", external_session_id: "sess\n-9" }),
      ),
      `ssh mac-node "cd '/Users/x' && claude --resume 'sess-9'"`,
    );
  });


  it("shows the cross-machine disconnect card instead of firing queries when the remote node is offline", async () => {
    const fetchedUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      fetchedUrls.push(String(input));
      return jsonRes({});
    }) as typeof fetch;

    const thread = makeThread({
      live: false,
      lock: {
        locked: true,
        reason: "remote_disconnected",
        source: "remote_federation",
        host: "mac-node",
        updated_at: "2026-12-01T00:00:00Z",
      },
    });
    const view = render(
      withQueryClient(
        React.createElement(WorkspaceToolPane, {
          thread,
          tool: "git",
          layout: "split",
          onSendPromptToAgent: () => {},
        }),
      ),
    );
    await waitFor(() => {
      assert.ok(view.getByTestId("remote-federated-tool-pane"));
    });
    assert.match(view.getByTestId("remote-federated-tool-pane").textContent ?? "", /mac-node/);
    assert.match(view.getByTestId("remote-federated-tool-pane").textContent ?? "", /已断线/);
    const copyBtn = view.getByTestId("remote-ssh-copy-btn");
    assert.match(copyBtn.textContent ?? "", /复制 SSH 命令/);
    assert.equal(
      fetchedUrls.filter((u) => u.includes("remote::")).length,
      0,
      "disconnected remote ids must not fire workspace queries",
    );
  });
});

describe("Phase 5: transcript pair cards, filter, truncation & smart scroll", () => {
  const TRANSCRIPT: ThreadTranscriptResponse = {
    thread_id: "thr-local-1",
    runtime: "claude",
    available: true,
    items: [
      { id: "o10", role: "user", kind: "text", text: "跑一下构建", timestamp: "2026-12-01T10:00:00Z", raw_offset: 10 },
      {
        id: "o40",
        role: "assistant",
        kind: "tool_use",
        text: "",
        tool_name: "Bash",
        tool_input: "npm test",
        timestamp: "2026-12-01T10:00:10Z",
        raw_offset: 40,
      },
      {
        id: "o80",
        role: "tool",
        kind: "tool_result",
        text: "exit 1 失败",
        is_error: true,
        timestamp: "2026-12-01T10:00:20Z",
        raw_offset: 80,
      },
      { id: "o120", role: "assistant", kind: "text", text: "构建失败了，我来修", timestamp: "2026-12-01T10:01:00Z", raw_offset: 120 },
    ],
    next_cursor: 200,
    has_more_before: true,
  };

  const localThread = makeThread({
    id: "thr-local-1",
    kind: "external",
    origin: "observed",
    host: "local-pc",
    remote_node_id: undefined,
    remote_thread_id: undefined,
    transcript_available: true,
    transcript_path: "/home/.claude/x.jsonl",
    lock: {
      locked: false,
      reason: null,
      source: "local_scanner",
      host: "local-pc",
      updated_at: "2026-12-01T10:00:00Z",
    },
  });

  function renderWorkbench() {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/threads/thr-local-1/transcript")) return jsonRes(TRANSCRIPT);
      if (url.includes("/settings/takeover") && !url.includes("x")) return jsonRes({ takeover_mode: "resume_wait" });
      if (url.includes("/threads/thr-local-1")) {
        return jsonRes({
          thread: localThread,
          runs: [],
          pending_approvals: [],
          checkpoints: [],
          queued_run_ids: [],
        });
      }
      return jsonRes({});
    }) as typeof fetch;
    return render(
      withQueryClient(
        React.createElement(AgentWorkbench, {
          threadId: "thr-local-1",
          cliProbes: PROBES,
          allThreads: [localThread],
          onResolveApproval: () => {},
          onSelectThread: () => {},
          forkModalOpen: false,
          onSetForkModalOpen: () => {},
        }),
      ),
    );
  }

  it("pairs tool_use + tool_result into one card with error highlight, filters and truncates", async () => {
    const view = renderWorkbench();
    await waitFor(() => {
      assert.ok(view.getByTestId("thread-transcript-view"));
    });

    // Manual truncation banner is removed in favor of automatic top-scroll loading.
    assert.equal(view.queryByTestId("transcript-truncated-banner"), null);

    // One paired card (not two separate tool rows) with the error badge.
    const pairCards = view.getAllByTestId("transcript-tool-pair-card");
    assert.equal(pairCards.length, 1);
    assert.match(pairCards[0].textContent ?? "", /Bash/);
    assert.match(pairCards[0].textContent ?? "", /出错/, "errored tool results highlight");

    const tool = view.getByRole("button", { name: /Bash.*出错/ });
    assert.equal(tool.getAttribute("aria-expanded"), "false");
    fireEvent.click(tool);
    await waitFor(() => {
      assert.match(view.container.textContent ?? "", /npm test/);
      assert.match(view.container.textContent ?? "", /exit 1 失败/);
    });

    // Searching by tool INPUT keeps the pair card and its status badge whole.
    fireEvent.change(view.getByTestId("transcript-filter-input"), { target: { value: "npm test" } });
    await waitFor(() => {
      const cards = view.getAllByTestId("transcript-tool-pair-card");
      assert.equal(cards.length, 1, "tool_input matches keep the paired card");
      assert.match(cards[0].textContent ?? "", /出错/, "status badge survives the filter");
    });
    assert.equal(view.queryByTestId("transcript-filter-empty"), null);

    // Keyword filter narrows the stream.
    fireEvent.change(view.getByTestId("transcript-filter-input"), { target: { value: "不存在的词" } });
    await waitFor(() => {
      assert.ok(view.getByTestId("transcript-filter-empty"));
    });
    fireEvent.change(view.getByTestId("transcript-filter-input"), { target: { value: "构建" } });
    await waitFor(() => {
      assert.match(view.container.textContent ?? "", /跑一下构建/);
    });
  });

  it("pops the jump-to-latest affordance when the reader scrolls away from the tail", async () => {
    const view = renderWorkbench();
    await waitFor(() => {
      assert.ok(view.getByTestId("thread-transcript-view"));
    });
    assert.equal(view.queryByTestId("timeline-jump-latest-btn"), null);

    const scroller = view.getByTestId("workbench-timeline");
    // Simulate reading history: far from the bottom.
    Object.defineProperty(scroller, "scrollHeight", { value: 2000, configurable: true });
    Object.defineProperty(scroller, "clientHeight", { value: 600, configurable: true });
    scroller.scrollTop = 0;
    fireEvent.scroll(scroller);
    await waitFor(() => {
      assert.ok(view.getByTestId("timeline-jump-latest-btn"), "scrolling up shows the jump button");
    });

    // Jumping returns to the tail and dismisses the button.
    fireEvent.click(view.getByTestId("timeline-jump-latest-btn"));
    scroller.scrollTop = 1400;
    fireEvent.scroll(scroller);
    await waitFor(() => {
      assert.equal(view.queryByTestId("timeline-jump-latest-btn"), null);
    });
  });
});

describe("Phase 5: sidebar locked filter, node pills & disconnected host label", () => {
  const projects: Project[] = [];
  const localIdle = makeThread({
    id: "thr-side-local",
    name: "本地空闲",
    host: "local-pc",
    kind: "external",
    origin: "observed",
    remote_node_id: undefined,
    remote_thread_id: undefined,
    state: "idle",
    lock: { locked: false, reason: null, source: "local_scanner", host: "local-pc", updated_at: "2026-12-01T00:00:00Z" },
  });
  const remoteRunning = makeThread({
    id: "remote::node-b::thr-r1",
    name: "远程运行中",
    state: "running",
    lock: { locked: true, reason: "remote_running", source: "remote_federation", host: "mac-node", updated_at: "2026-12-01T00:00:00Z" },
  });

  function renderSidebar() {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/federation/nodes")) {
        return jsonRes({
          nodes: [
            {
              node_id: "node-b",
              base_url: "http://100.101.102.104:9527",
              hostname: "mac-node",
              connected: false,
              thread_count: 1,
            },
          ],
          settings: { manual_peers: [], has_secret: false, auto_discovery: true },
        });
      }
      if (url.includes("/threads/archive")) return jsonRes({ sessions: [] });
      return jsonRes({});
    }) as typeof fetch;
    return render(
      withQueryClient(
        React.createElement(WorkspaceSidebar, {
          collapsed: false,
          projects,
          threads: [localIdle, remoteRunning],
          activeCalls: [],
          activeThreadId: null,
          localHostname: "local-pc",
          onSelectThread: () => {},
          onOpenNewWorkspace: () => {},
        }),
      ),
    );
  }

  it("switches cleanly between local and remote machines without mixing them, and marks the disconnected host", async () => {
    const view = renderSidebar();
    await waitFor(() => {
      assert.match(view.getByTestId("sidebar-machine-switcher-btn").textContent ?? "", /local-pc · 本机/);
    });
    // Legacy horizontal pill strip is gone; defaults strictly to this machine.
    assert.equal(view.queryByTestId("node-filter-pills"), null);
    assert.equal(view.queryByTestId("sidebar-filter-locked"), null);
    assert.equal(
      view.container.querySelectorAll('[data-testid^="sidebar-thread-"]').length,
      1,
      "default local scope shows only this machine's sessions",
    );
    assert.ok(view.getByTestId("sidebar-thread-thr-side-local"));
    assert.ok(view.queryByTestId("inbox-thread-remote::node-b::thr-r1") === null);

    // Switching to mac-node hides local threads, surfaces its running thread in inbox, and flags disconnect.
    fireEvent.click(view.getByTestId("sidebar-machine-switcher-btn"));
    await waitFor(() => assert.ok(view.getByTestId("sidebar-machine-switcher-popover")));
    assert.ok(view.queryByTestId("machine-option-all") === null);
    fireEvent.click(view.getByTestId("machine-option-node-node-b"));
    await waitFor(() => {
      assert.ok(view.getByTestId("inbox-thread-remote::node-b::thr-r1"));
      assert.match(
        view.getByTestId("sidebar-host-mac-node").textContent ?? "",
        /已断线 · 只读锁定/,
      );
    });
    assert.ok(view.queryByTestId("sidebar-thread-thr-side-local") === null);

    // Switching back to local restores local sessions cleanly.
    fireEvent.click(view.getByTestId("sidebar-machine-switcher-btn"));
    await waitFor(() => assert.ok(view.getByTestId("sidebar-machine-switcher-popover")));
    fireEvent.click(view.getByTestId("machine-option-local"));
    assert.ok(view.getByTestId("sidebar-thread-thr-side-local"));
    assert.ok(view.queryByTestId("sidebar-thread-remote::node-b::thr-r1") === null);
  });
});

describe("Presence: server-verdict counts and node-identity grouping", () => {
  const offlineManaged = makeThread({
    id: "thr-managed-off",
    name: "离线托管",
    kind: "managed",
    host: "local-pc",
    origin: "managed",
    remote_node_id: undefined,
    remote_thread_id: undefined,
    state: "idle",
    live: false,
  });
  const onlineExternal = makeThread({
    id: "thr-ext-on",
    name: "本地在线",
    kind: "external",
    host: "localhost",
    origin: "hook_mcp",
    remote_node_id: undefined,
    remote_thread_id: undefined,
    live: true,
  });
  const remoteNodeX = makeThread({
    id: "remote::node-x::r1",
    remote_node_id: "node-x",
    host: "same-name",
    name: "节点X会话",
  });
  const remoteNodeY = makeThread({
    id: "remote::node-y::r2",
    remote_node_id: "node-y",
    host: "same-name",
    name: "节点Y会话",
  });

  function renderSidebar(threads: AgentThread[]) {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/federation/nodes")) {
        return jsonRes({
          nodes: [
            { node_id: "node-x", base_url: "http://10.0.0.1:9527", hostname: "same-name", connected: true, thread_count: 1 },
            { node_id: "node-y", base_url: "http://10.0.0.2:9527", hostname: "same-name", connected: true, thread_count: 1 },
          ],
          settings: { manual_peers: [], has_secret: false, auto_discovery: true },
        });
      }
      if (url.includes("/threads/archive")) return jsonRes({ sessions: [] });
      return jsonRes({});
    }) as typeof fetch;
    return render(
      withQueryClient(
        React.createElement(WorkspaceSidebar, {
          collapsed: false,
          projects: [],
          threads,
          activeCalls: [],
          activeThreadId: null,
          localHostname: "local-pc",
          onSelectThread: () => {},
          onOpenNewWorkspace: () => {},
        }),
      ),
    );
  }

  it("surfaces only server-verified online sessions in Live Inbox and folds legacy localhost rows into this machine", async () => {
    const view = renderSidebar([offlineManaged, onlineExternal]);
    await waitFor(() => {
      assert.equal(view.queryByTestId("sidebar-archived-toggle"), null);
      assert.ok(view.getByTestId("inbox-thread-thr-ext-on"));
    });
    assert.equal(
      view.queryByTestId("inbox-thread-thr-managed-off"),
      null,
      "offline managed workspaces must not appear in the live inbox",
    );
    // The offline managed workspace stays reachable in the tree.
    assert.ok(view.getByTestId("sidebar-thread-thr-managed-off"));
    // Legacy `localhost` labels group under this machine, not a ghost remote.
    assert.ok(view.getByTestId("sidebar-host-local-pc"));
    assert.equal(
      view.container.querySelectorAll('[data-testid^="sidebar-host-"]').length,
      1,
      "local rows never split into a second machine group",
    );
  });

  it("keeps same-name federation nodes as distinct switchable machines", async () => {
    const view = renderSidebar([remoteNodeX, remoteNodeY]);
    await waitFor(() => {
      assert.match(view.getByTestId("sidebar-machine-switcher-btn").textContent ?? "", /local-pc · 本机/);
    });
    // Open switcher: both same-name nodes stay distinct by node_id and IP.
    fireEvent.click(view.getByTestId("sidebar-machine-switcher-btn"));
    await waitFor(() => {
      assert.ok(view.getByTestId("machine-option-node-node-x"));
      assert.ok(view.getByTestId("machine-option-node-node-y"));
    });
    assert.match(view.getByTestId("machine-option-node-node-x").textContent ?? "", /10\.0\.0\.1/);
    assert.match(view.getByTestId("machine-option-node-node-y").textContent ?? "", /10\.0\.0\.2/);

    // Switch to node-x: only r1 appears.
    fireEvent.click(view.getByTestId("machine-option-node-node-x"));
    assert.ok(view.getByTestId("sidebar-thread-remote::node-x::r1"));
    assert.ok(view.queryByTestId("sidebar-thread-remote::node-y::r2") === null);

    // Switch to node-y: only r2 appears.
    fireEvent.click(view.getByTestId("sidebar-machine-switcher-btn"));
    await waitFor(() => assert.ok(view.getByTestId("machine-option-node-node-y")));
    fireEvent.click(view.getByTestId("machine-option-node-node-y"));
    assert.ok(view.getByTestId("sidebar-thread-remote::node-y::r2"));
    assert.ok(view.queryByTestId("sidebar-thread-remote::node-x::r1") === null);
  });
});

describe("Phase 5: settings node connectivity probe", () => {
  it("shows RTT, version and secret verdict from POST /federation/nodes/test", async () => {
    let testedUrl = "";
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/federation/nodes/test")) {
        testedUrl = url;
        assert.equal((JSON.parse(String(init?.body)) as { base_url: string }).base_url, "http://100.101.102.104:9527");
        return jsonRes({
          ok: true,
          secret_valid: true,
          rtt_ms: 37,
          status: 200,
          node_id: "node-b",
          hostname: "mac-node",
          version: "0.4.0",
          active_threads: 3,
        });
      }
      if (url.includes("/federation/nodes")) {
        return jsonRes({
          nodes: [
            {
              node_id: "node-b",
              base_url: "http://100.101.102.104:9527",
              hostname: "mac-node",
              connected: true,
              thread_count: 3,
            },
          ],
          settings: { manual_peers: [], has_secret: true, auto_discovery: true },
        });
      }
      if (url.includes("/system/network")) return jsonRes({ addresses: [] });
      if (url.includes("/mica/status")) return jsonRes({ available: false, running: false, executable: "mica", panes: [] });
      return jsonRes({ settings: {} });
    }) as typeof fetch;

    const view = render(
      withQueryClient(React.createElement(SettingsView, { cliProbes: PROBES, onSelectTheme: () => {} })),
    );
    fireEvent.click(view.getByTestId("settings-nav-network"));
    await waitFor(() => {
      fireEvent.click(view.getByTestId("federation-test-btn"));
    });
    await waitFor(() => {
      const result = view.getByTestId("federation-test-result");
      assert.match(result.textContent ?? "", /37ms/);
      assert.match(result.textContent ?? "", /0\.4\.0/);
    });
    assert.ok(testedUrl.includes("/federation/nodes/test"));
  });
});

describe("Workbench noise reduction: collapsible thinking process groups", () => {
  const noiseThread = makeThread({
    id: "thr-noise-1",
    kind: "external",
    origin: "observed",
    host: "local-pc",
    remote_node_id: undefined,
    remote_thread_id: undefined,
    transcript_available: true,
    transcript_path: "/home/.claude/noise.jsonl",
    lock: {
      locked: false,
      reason: null,
      source: "local_scanner",
      host: "local-pc",
      updated_at: "2026-12-01T10:00:00Z",
    },
  });

  function renderNoiseWorkbench() {
    const transcript: ThreadTranscriptResponse = {
      thread_id: "thr-noise-1",
      runtime: "claude",
      available: true,
      items: [
        { id: "n10", role: "user", kind: "text", text: "帮我重构支付模块", timestamp: "2026-12-01T10:00:00Z", raw_offset: 10 },
        { id: "n20", role: "assistant", kind: "thinking", text: "先看现有支付代码结构", timestamp: "2026-12-01T10:00:10Z", raw_offset: 20 },
        { id: "n30", role: "assistant", kind: "tool_use", text: "", tool_name: "Grep", tool_input: "payment", timestamp: "2026-12-01T10:00:20Z", raw_offset: 30 },
        { id: "n40", role: "tool", kind: "tool_result", text: "3 处匹配", timestamp: "2026-12-01T10:00:30Z", raw_offset: 40 },
        { id: "n50", role: "assistant", kind: "tool_use", text: "", tool_name: "Read", tool_input: "src/pay.ts", timestamp: "2026-12-01T10:00:40Z", raw_offset: 50 },
        { id: "n60", role: "tool", kind: "tool_result", text: "200 行", timestamp: "2026-12-01T10:00:50Z", raw_offset: 60 },
        { id: "n70", role: "assistant", kind: "thinking", text: "手续费计算重复，抽公共函数", timestamp: "2026-12-01T10:01:00Z", raw_offset: 70 },
        {
          id: "n80",
          role: "assistant",
          kind: "tool_use",
          text: "request_user_input",
          tool_name: "request_user_input",
          tool_input: JSON.stringify({
            questions: [{ question: "用哪个方案？", options: [{ label: "方案 A" }, { label: "方案 B" }] }],
          }),
          timestamp: "2026-12-01T10:01:10Z",
          raw_offset: 80,
        },
        { id: "n90", role: "assistant", kind: "text", text: "重构完成，共抽取 2 个公共函数。", timestamp: "2026-12-01T10:02:00Z", raw_offset: 90 },
      ],
      next_cursor: 100,
      has_more_before: false,
    };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/threads/thr-noise-1/transcript")) return jsonRes(transcript);
      if (url.includes("/settings/takeover")) return jsonRes({ takeover_mode: "resume_wait" });
      if (url.includes("/threads/thr-noise-1")) {
        return jsonRes({
          thread: noiseThread,
          runs: [],
          pending_approvals: [],
          checkpoints: [],
          queued_run_ids: [],
        });
      }
      return jsonRes({});
    }) as typeof fetch;
    return render(
      withQueryClient(
        React.createElement(AgentWorkbench, {
          threadId: "thr-noise-1",
          cliProbes: PROBES,
          allThreads: [noiseThread],
          onResolveApproval: () => {},
          onSelectThread: () => {},
          forkModalOpen: false,
          onSetForkModalOpen: () => {},
        }),
      ),
    );
  }

  it("collapses consecutive thinking + tool transcript steps into one default-collapsed group", async () => {
    const view = renderNoiseWorkbench();
    await waitFor(() => {
      assert.ok(view.getByTestId("thread-transcript-view"));
    });

    // One process group covers both thinking segments and both tool pairs.
    const groups = view.getAllByTestId("thinking-process-group");
    assert.equal(groups.length, 1);
    assert.match(groups[0].textContent ?? "", /2 段思考/);
    assert.match(groups[0].textContent ?? "", /2 次工具调用/);
    assert.equal(
      view.getByTestId("thinking-process-group-toggle").getAttribute("aria-expanded"),
      "false",
      "group is collapsed by default",
    );

    // Collapsed by default: reasoning text and tool identities stay hidden.
    assert.equal(view.queryByText(/先看现有支付代码结构/), null);
    assert.equal(view.queryByText(/Grep/), null);

    // Conversational anchors stay visible outside the group.
    assert.ok(view.getByText("帮我重构支付模块"));
    assert.ok(view.getByText(/重构完成，共抽取 2 个公共函数。/));
    assert.ok(view.getByTestId("transcript-choice-card"), "interactive choice card never collapses");

    // Expanding reveals the two tool pair cards and both thinking rows.
    fireEvent.click(view.getByTestId("thinking-process-group-toggle"));
    await waitFor(() => {
      assert.equal(view.getAllByTestId("transcript-tool-pair-card").length, 2);
    });
    const thinkRows = view.getAllByText(/思考过程（\d+ 字）/);
    assert.equal(thinkRows.length, 2);

    // Each reasoning row stays individually collapsed until clicked.
    assert.equal(view.queryByText(/先看现有支付代码结构/), null);
    fireEvent.click(thinkRows[0]);
    assert.ok(view.getByText(/先看现有支付代码结构/));
  });

  it("auto-expands the process group when filtering", async () => {
    const view = renderNoiseWorkbench();
    await waitFor(() => {
      assert.ok(view.getByTestId("thread-transcript-view"));
    });

    // A keyword hit inside the run keeps AND expands the whole group.
    fireEvent.change(view.getByTestId("transcript-filter-input"), { target: { value: "手续费" } });
    await waitFor(() => {
      assert.equal(
        view.getByTestId("thinking-process-group-toggle").getAttribute("aria-expanded"),
        "true",
      );
    });
    assert.equal(view.getAllByTestId("transcript-tool-pair-card").length, 2);

    // Clearing the filter restores the collapsed group.
    fireEvent.change(view.getByTestId("transcript-filter-input"), { target: { value: "" } });
    await waitFor(() => {
      assert.equal(
        view.getByTestId("thinking-process-group-toggle").getAttribute("aria-expanded"),
        "false",
      );
    });
  });

  it("groups managed timeline thinking + tool runs while keeping standalone tool turns direct", async () => {
    const managedNoise = makeThread({
      id: "thr-managed-noise",
      name: "Managed 噪音压缩线程",
      kind: "managed",
      origin: "managed",
      host: "local-pc",
      remote_node_id: undefined,
      remote_thread_id: undefined,
      state: "idle",
      transcript_available: false,
      transcript_path: null,
    });
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/threads/thr-managed-noise")) {
        return jsonRes({
          thread: managedNoise,
          runs: [],
          pending_approvals: [],
          checkpoints: [],
          queued_run_ids: [],
        });
      }
      if (url.includes("/threads/thr-managed-noise/events")) {
        return jsonRes({
          events: [
            { seq: 1, thread_id: "thr-managed-noise", run_id: 1, type: "user", payload: { text: "第一轮：检查构建" }, created_at: "2026-12-01T00:00:00Z" },
            { seq: 2, thread_id: "thr-managed-noise", run_id: 1, type: "thinking", payload: { text: "先看构建配置" }, created_at: "2026-12-01T00:00:01Z" },
            { seq: 3, thread_id: "thr-managed-noise", run_id: 1, type: "tool", payload: { name: "Bash", command: "npm test" }, created_at: "2026-12-01T00:00:02Z" },
            { seq: 4, thread_id: "thr-managed-noise", run_id: 1, type: "tool", payload: { name: "Read" }, created_at: "2026-12-01T00:00:03Z" },
            { seq: 5, thread_id: "thr-managed-noise", run_id: 1, type: "text", payload: { text: "构建正常，12 个用例通过。" }, created_at: "2026-12-01T00:00:04Z" },
            { seq: 6, thread_id: "thr-managed-noise", run_id: 2, type: "user", payload: { text: "第二轮：看下 README" }, created_at: "2026-12-01T00:01:00Z" },
            { seq: 7, thread_id: "thr-managed-noise", run_id: 2, type: "tool", payload: { name: "Read" }, created_at: "2026-12-01T00:01:01Z" },
            { seq: 8, thread_id: "thr-managed-noise", run_id: 2, type: "text", payload: { text: "README 已更新。" }, created_at: "2026-12-01T00:01:02Z" },
          ],
        });
      }
      if (url.includes("/settings/takeover")) return jsonRes({ takeover_mode: "resume_wait" });
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(AgentWorkbench, {
          threadId: "thr-managed-noise",
          cliProbes: PROBES,
          allThreads: [managedNoise],
          onResolveApproval: () => {},
          onSelectThread: () => {},
          forkModalOpen: false,
          onSetForkModalOpen: () => {},
        }),
      ),
    );

    await waitFor(() => {
      assert.ok(view.getByText(/第一轮：检查构建/));
    });

    // Run 1 (thinking + 2 tools) collapses into one group; run 2's single
    // tool turn stays as a direct timeline card.
    assert.equal(view.getAllByTestId("thinking-process-group").length, 1);
    assert.match(view.getByTestId("thinking-process-group").textContent ?? "", /1 段思考/);
    assert.match(view.getByTestId("thinking-process-group").textContent ?? "", /2 次工具调用/);
    assert.equal(view.getAllByTestId("timeline-tool-card").length, 1);
    assert.equal(view.queryByText(/先看构建配置/), null);

    fireEvent.click(view.getByTestId("thinking-process-group-toggle"));
    await waitFor(() => {
      assert.equal(view.getAllByTestId("timeline-tool-card").length, 3);
    });
    assert.ok(view.getByText(/README 已更新。/));
  });
});
