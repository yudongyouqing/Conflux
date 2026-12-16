import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AgentThread } from "@conflux/shared";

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

const { act, cleanup, fireEvent, render, screen, waitFor } = await import("@testing-library/react");
const { AnchoredPopover } = await import("../src/components/AnchoredPopover.tsx");
const { AgentWorkbench } = await import("../src/components/AgentWorkbench.tsx");
const { ComposerControlHub } = await import("../src/components/ComposerControlHub.tsx");
const { ContextUsagePopover } = await import("../src/components/ContextUsagePopover.tsx");
const { RuntimeMcpPopover } = await import("../src/components/RuntimeMcpPopover.tsx");
const { SettingsView } = await import("../src/components/SettingsView.tsx");
const { clearThreadEphemeralState } = await import("../src/thread-ephemeral-store.ts");

const TID = "thr-audit";

function makeThread(overrides: Partial<AgentThread> = {}): AgentThread {
  return {
    id: TID,
    project_id: 1,
    name: "Audit Thread",
    kind: "managed",
    runtime: "claude",
    state: "idle",
    approval_mode: "ask",
    incoming_call_mode: "auto",
    host: "localhost",
    workdir: "/repo/demo",
    worktree_path: null,
    worktree_branch: null,
    base_branch: null,
    model: null,
    instructions: null,
    extra_env: null,
    provider_thread_id: "prov-1",
    active_turn_id: null,
    pid: 1234,
    parent_thread_id: null,
    last_synced_context_id: 0,
    last_seen_at: "2026-12-16T00:00:00Z",
    created_at: "2026-12-16T00:00:00Z",
    updated_at: "2026-12-16T00:00:00Z",
    live: true,
    supports_steer: true,
    pending_approvals: 0,
    ...overrides,
  };
}

interface FetchCall {
  url: string;
  method: string;
  body: unknown;
}

function mockFetch(respond: (call: FetchCall) => Response | undefined) {
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit = {}) => {
    const text = typeof init.body === "string" ? init.body : undefined;
    const call: FetchCall = {
      url: String(input),
      method: init.method ?? "GET",
      body: text ? (JSON.parse(text) as unknown) : undefined,
    };
    calls.push(call);
    return respond(call) ?? new Response(JSON.stringify({}), { status: 200 });
  }) as typeof fetch;
  return calls;
}

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

function wrap(node: React.ReactElement, qc: QueryClient) {
  return render(React.createElement(QueryClientProvider, { client: qc }, node));
}

const createdClients: QueryClient[] = [];

function makeQc(preloaded: Array<[string[], unknown]> = []) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0, gcTime: 0 } },
  });
  for (const [key, data] of preloaded) qc.setQueryData(key, data);
  createdClients.push(qc);
  return qc;
}

const originalFetch = globalThis.fetch;

const workbenchProps = {
  cliProbes: [],
  allThreads: [] as AgentThread[],
  peerCalls: [],
  onResolveApproval: () => {},
  onSelectThread: () => {},
  forkModalOpen: false,
  onSetForkModalOpen: () => {},
};

beforeEach(() => {
  clearThreadEphemeralState(TID);
});

afterEach(() => {
  cleanup();
  while (createdClients.length > 0) createdClients.pop()?.clear();
  globalThis.fetch = originalFetch;
  clearThreadEphemeralState(TID);
});

describe("audit fixes: popover scroll containment", () => {
  it("keeps the popover open when an unrelated sibling scrolls (timeline auto-scroll)", () => {
    let open = true;
    const anchorRef = React.createRef<HTMLButtonElement>();
    const qc = makeQc();
    wrap(
      React.createElement(
        "div",
        { "data-testid": "outer" },
        React.createElement(
          "div",
          { "data-testid": "timeline-sibling", style: { height: 40, overflow: "auto" } },
          "scrollable sibling",
        ),
        React.createElement("button", { ref: anchorRef, type: "button" }, "anchor"),
        open
          ? React.createElement(
              AnchoredPopover,
              {
                open,
                onClose: () => {
                  open = false;
                },
                anchorRef,
                ariaLabel: "测试",
              },
              "content",
            )
          : null,
      ),
      qc,
    );

    // An unrelated container scrolls: the popover must stay open.
    fireEvent.scroll(screen.getByTestId("timeline-sibling"));
    assert.equal(open, true, "sibling scroll must not close the popover");

    // An ancestor of the anchor scrolls: the anchored position moved, close.
    fireEvent.scroll(screen.getByTestId("outer"));
    assert.equal(open, false, "ancestor scroll closes the popover");
  });
});

describe("audit fixes: offline MCP pill visibility", () => {
  it("hides the pill for an offline thread with no local servers and no wake entry", async () => {
    const calls = mockFetch((call) => {
      if (call.url.endsWith("/mcp-servers")) {
        return json({ thread_id: TID, supported: true, source: "local", servers: [] });
      }
      return json({ supported: false });
    });
    wrap(
      React.createElement(RuntimeMcpPopover, {
        threadId: TID,
        enabled: true,
        live: false,
        runtime: "claude",
      }),
      makeQc(),
    );
    await waitFor(() =>
      assert.ok(calls.some((c) => c.url.endsWith("/mcp-servers")), "offline query resolved"),
    );
    await waitFor(() =>
      assert.equal(screen.queryByTestId("runtime-mcp-pill"), null, "dead 0-MCP icon hidden"),
    );
  });

  it("keeps the pill as a wake entry for an offline managed thread even with 0 servers", async () => {
    mockFetch((call) => {
      if (call.url.endsWith("/mcp-servers")) {
        return json({ thread_id: TID, supported: true, source: "local", servers: [] });
      }
      return json({ supported: false });
    });
    wrap(
      React.createElement(RuntimeMcpPopover, {
        threadId: TID,
        enabled: true,
        live: false,
        canActivate: true,
        onActivate: async () => {},
        runtime: "claude",
      }),
      makeQc(),
    );
    await waitFor(() => assert.ok(screen.getByTestId("runtime-mcp-pill")));
    fireEvent.click(screen.getByTestId("runtime-mcp-pill"));
    assert.ok(screen.getByTestId("mcp-activate-btn"), "wake CTA available");
  });
});

describe("audit fixes: auth controls for logged-out users", () => {
  it("renders login buttons when there is no account row at all", async () => {
    mockFetch((call) => {
      if (call.url.endsWith("/auth")) {
        return json({
          thread_id: TID,
          supported: true,
          methods: [{ id: "chatgpt", name: "ChatGPT OAuth" }],
          can_logout: false,
        });
      }
      if (call.url.endsWith("/account")) {
        return json({ thread_id: TID, supported: true, account: null, rate_limits: [] });
      }
      return json({ thread_id: TID, supported: false, usage: null });
    });
    wrap(
      React.createElement(ContextUsagePopover, {
        threadId: TID,
        enabled: true,
        live: true,
        compactDisabled: false,
      }),
      makeQc(),
    );
    await screen.findByTestId("context-usage-pill");
    await act(async () => {
      fireEvent.click(screen.getByTestId("context-usage-pill"));
    });
    assert.equal(
      screen.queryByTestId("context-account-block"),
      null,
      "no account data means no account block",
    );
    assert.ok(screen.getByTestId("context-acp-auth-controls"), "login controls still visible");
    assert.ok(screen.getByTestId("acp-auth-login-chatgpt"));
  });

  it("submits the typed API key for apiKey-style methods", async () => {
    const calls = mockFetch((call) => {
      if (call.url.endsWith("/auth")) {
        return json({
          thread_id: TID,
          supported: true,
          methods: [
            { id: "apiKey", name: "API Key", description: "粘贴 OPENAI_API_KEY", apiKey: true },
          ],
          can_logout: true,
        });
      }
      if (call.url.endsWith("/auth/login")) {
        return json({ ok: true, supported: true });
      }
      return json({ thread_id: TID, supported: false, usage: null });
    });
    wrap(
      React.createElement(ContextUsagePopover, {
        threadId: TID,
        enabled: true,
        live: true,
        compactDisabled: false,
        runtime: "codex",
      }),
      makeQc(),
    );
    await screen.findByTestId("context-usage-pill");
    await act(async () => {
      fireEvent.click(screen.getByTestId("context-usage-pill"));
    });
    const apiKeyRow = await screen.findByTestId("acp-auth-apikey-apiKey");
    const input = apiKeyRow.querySelector("input")!;
    fireEvent.change(input, { target: { value: "sk-test-123" } });
    fireEvent.click(screen.getByTestId("acp-auth-login-apiKey"));
    await waitFor(() =>
      assert.ok(calls.some((c) => c.url.endsWith("/auth/login") && c.method === "POST")),
    );
    assert.deepEqual(calls.find((c) => c.url.endsWith("/auth/login"))?.body, {
      method_id: "apiKey",
      api_key: "sk-test-123",
    });
  });

  it("hides the compact button for runtimes without native compaction and shows it for Antigravity", async () => {
    mockFetch((call) => {
      if (call.url.endsWith("/context-usage")) {
        return json({
          thread_id: TID,
          supported: true,
          usage: { total_tokens: 10, context_window: 100, percent_used: 10, updated_at: "x" },
        });
      }
      return json({ supported: false });
    });
    wrap(
      React.createElement(ContextUsagePopover, {
        threadId: TID,
        enabled: true,
        live: true,
        compactDisabled: false,
        runtime: "acp",
      }),
      makeQc(),
    );
    await screen.findByTestId("context-usage-pill");
    await act(async () => {
      fireEvent.click(screen.getByTestId("context-usage-pill"));
    });
    await screen.findByTestId("context-usage-popover");
    assert.equal(screen.queryByTestId("context-compact-btn"), null, "generic ACP agents expose no compaction path");
    cleanup();

    // Antigravity compacts its own conversations through the CLI, so the
    // control stays available there.
    wrap(
      React.createElement(ContextUsagePopover, {
        threadId: TID,
        enabled: true,
        live: true,
        compactDisabled: false,
        runtime: "antigravity",
      }),
      makeQc(),
    );
    await screen.findByTestId("context-usage-pill");
    await act(async () => {
      fireEvent.click(screen.getByTestId("context-usage-pill"));
    });
    await screen.findByTestId("context-usage-popover");
    assert.ok(screen.getByTestId("context-compact-btn"));
  });
});

describe("audit fixes: timeline badges and structured output", () => {
  it("renders the auto-approved badge for phase=auto_approved and structured output on completion", async () => {
    const events = [
      { seq: 1, thread_id: TID, run_id: 1, type: "approval", payload: { phase: "auto_approved" }, created_at: "2026-12-16T00:00:01Z" },
      {
        seq: 2,
        thread_id: TID,
        run_id: 1,
        type: "status",
        payload: { status: "completed", structuredOutput: { answer: 42 } },
        created_at: "2026-12-16T00:00:02Z",
      },
    ];
    mockFetch((call) => {
      if (call.url.endsWith(`/threads/${TID}`)) {
        return json({ thread: makeThread(), runs: [], pending_approvals: [], checkpoints: [] });
      }
      if (call.url.includes(`/threads/${TID}/events`)) return json({ events });
      if (call.url.endsWith("/context-usage") || call.url.endsWith("/mcp-servers")) {
        return json({ thread_id: TID, supported: false, usage: null, servers: [] });
      }
      return undefined;
    });
    const view = wrap(
      React.createElement(AgentWorkbench, {
        ...workbenchProps,
        threadId: TID,
        allThreads: [makeThread()],
      }),
      makeQc(),
    );
    await waitFor(() =>
      assert.ok(view.getByTestId("workbench-timeline").textContent?.includes("Auto 自动放行")),
    );
    const structured = await screen.findByTestId("timeline-structured-output");
    assert.match(structured.textContent ?? "", /"answer": 42/);
    view.unmount();
  });
});

describe("audit fixes: slash command anti-logic", () => {
  it("forwards /clear to a live Claude session instead of only clearing the textarea", async () => {
    const calls = mockFetch((call) => {
      if (call.url.endsWith(`/threads/${TID}`)) {
        return json({ thread: makeThread(), runs: [], pending_approvals: [], checkpoints: [] });
      }
      if (call.url.includes(`/threads/${TID}/events`)) return json({ events: [] });
      if (call.url.endsWith("/prompt") && call.method === "POST") {
        return json({ run: null });
      }
      if (call.url.endsWith("/context-usage") || call.url.endsWith("/mcp-servers")) {
        return json({ thread_id: TID, supported: false, usage: null, servers: [] });
      }
      return undefined;
    });
    const view = wrap(
      React.createElement(AgentWorkbench, {
        ...workbenchProps,
        threadId: TID,
        allThreads: [makeThread()],
      }),
      makeQc(),
    );
    const input = await screen.findByTestId("workbench-composer-input");
    fireEvent.change(input, { target: { value: "/clear" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      assert.ok(calls.some((c) => c.url.endsWith("/prompt") && c.method === "POST")),
    );
    const promptCall = calls.find((c) => c.url.endsWith("/prompt"));
    assert.deepEqual(promptCall?.body, { prompt: "/clear", delivery_mode: "queue" });
    view.unmount();
  });

  it("wakes a stopped managed Codex thread before running /compact", async () => {
    const thread = makeThread({ runtime: "codex", live: false, state: "stopped" });
    const calls = mockFetch((call) => {
      if (call.url.endsWith(`/threads/${TID}`)) {
        return json({ thread, runs: [], pending_approvals: [], checkpoints: [] });
      }
      if (call.url.includes(`/threads/${TID}/events`)) return json({ events: [] });
      if (call.url.endsWith("/resume") && call.method === "POST") {
        return json({ thread: makeThread({ runtime: "codex", live: true }) });
      }
      if (call.url.endsWith("/commands/execute") && call.method === "POST") {
        return json({ handled: true, mode: "native_rpc", message: "compacted" });
      }
      if (call.url.endsWith("/context-usage") || call.url.endsWith("/mcp-servers")) {
        return json({ thread_id: TID, supported: false, usage: null, servers: [] });
      }
      return undefined;
    });
    const view = wrap(
      React.createElement(AgentWorkbench, {
        ...workbenchProps,
        threadId: TID,
        allThreads: [thread],
      }),
      makeQc(),
    );
    const input = await screen.findByTestId("workbench-composer-input");
    fireEvent.change(input, { target: { value: "/compact" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      assert.ok(calls.some((c) => c.url.endsWith("/resume") && c.method === "POST")),
    );
    await waitFor(() =>
      assert.ok(
        calls.some((c) => c.url.endsWith("/commands/execute") && c.method === "POST"),
        "compact executes over the woken RPC channel",
      ),
    );
    assert.equal(
      calls.some((c) => c.url.endsWith("/prompt") && c.method === "POST"),
      false,
      "the literal /compact never leaks as a chat prompt",
    );
    view.unmount();
  });
});

describe("audit fixes: settings error vs success notices", () => {
  it("renders a failed save as a danger banner, never as the green success toast", async () => {
    mockFetch((call) => {
      if (call.url === "/settings" && call.method === "PUT") {
        return json({ code: "ERR", message: "路径不可写" }, 500);
      }
      if (call.url === "/settings") {
        return json({
          settings: {
            antigravity_path: null,
            claude_path: null,
            codex_path: null,
            acp_path: null,
            mica_path: null,
            max_autonomous_hops: 5,
            pair_cooldown_ms: 0,
          },
        });
      }
      if (call.url.includes("/federation/nodes")) {
        return json({ nodes: [], settings: { manual_peers: [], has_secret: false, auto_discovery: true } });
      }
      if (call.url.includes("/mica/status")) {
        return json({ available: false, running: false, executable: "mica", panes: [] });
      }
      if (call.url.endsWith("/settings/takeover")) {
        return json({ takeover_mode: "resume_wait" });
      }
      return undefined;
    });
    wrap(
      React.createElement(SettingsView, {
        cliProbes: [],
        onSelectTheme: () => {},
      }),
      makeQc(),
    );
    fireEvent.click(screen.getByTestId("settings-nav-sessions"));
    const hops = await screen.findByTestId("settings-max-hops-input");
    // Free typing: backspacing to empty must not snap back to 5 mid-edit.
    fireEvent.change(hops, { target: { value: "" } });
    assert.equal((screen.getByTestId("settings-max-hops-input") as HTMLInputElement).value, "");
    fireEvent.blur(hops);
    assert.equal(
      screen.queryByTestId("settings-save-bar"),
      null,
      "an emptied-then-reverted draft leaves the form clean",
    );
    // Make the form dirty with a valid value, then fail the save.
    fireEvent.change(screen.getByTestId("settings-max-hops-input"), { target: { value: "9" } });
    fireEvent.blur(screen.getByTestId("settings-max-hops-input"));
    await screen.findByTestId("settings-save-bar");
    fireEvent.click(screen.getByTestId("settings-save-btn"));
    await screen.findByTestId("settings-error-notice");
    assert.match(screen.getByTestId("settings-error-notice").textContent ?? "", /路径不可写/);
    assert.equal(screen.queryByTestId("settings-notice"), null, "no green toast for a failure");
  });
});

describe("audit fixes: launch-time SDK edits offer a one-click restart", () => {
  it("shows the restart hint after saving 1M context on a live thread and restarts on click", async () => {
    const calls = mockFetch((call) => {
      if (call.url.endsWith("/sdk-config") && call.method === "PUT") {
        return json({ ok: true, thread: makeThread({ sdk_config: { betas: ["context-1m-2025-08-07"] } }) });
      }
      if (call.url.endsWith("/stop") && call.method === "POST") {
        return json({ thread: makeThread({ live: false, state: "stopped" }) });
      }
      if (call.url.endsWith("/resume") && call.method === "POST") {
        return json({ thread: makeThread() });
      }
      return json({ ok: true, supported: false });
    });
    wrap(
      React.createElement(ComposerControlHub, {
        thread: makeThread(),
        live: true,
        onSelectThread: () => {},
      }),
      makeQc(),
    );
    fireEvent.click(screen.getByTestId("composer-control-hub-btn"));
    fireEvent.click(screen.getByTestId("hub-1m-context-btn"));
    await screen.findByTestId("hub-restart-hint");
    assert.match(screen.getByTestId("hub-restart-hint").textContent ?? "", /重启会话后生效/);
    fireEvent.click(screen.getByTestId("hub-restart-now-btn"));
    await waitFor(() => assert.ok(calls.some((c) => c.url.endsWith("/stop") && c.method === "POST")));
    await waitFor(() => assert.ok(calls.some((c) => c.url.endsWith("/resume") && c.method === "POST")));
  });
});
