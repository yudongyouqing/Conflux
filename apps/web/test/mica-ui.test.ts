import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AgentThread, MicaDomainInfo, MicaPaneInfo, MicaScreenFrame } from "@conflux/shared";

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: "http://localhost:3121/",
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

const { act, cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
const { WorkspaceToolPane, matchMicaSshDomainForHost } = await import(
  "../src/components/WorkspaceToolPane.tsx"
);

const { useLiveEvents } = await import("../src/use-live-events.ts");
const { applyMicaScreenFrame } = await import("../src/hooks.ts");

function withQueryClient(node: React.ReactElement) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0 } },
  });
  return React.createElement(QueryClientProvider, { client: qc }, node);
}

function makePane(paneId: number, overrides: Partial<MicaPaneInfo> = {}): MicaPaneInfo {
  return {
    window_id: 1,
    tab_index: paneId,
    pane_id: paneId,
    pid: null,
    cwd: "C:\\Projects\\my-app",
    title: `pane-${paneId}`,
    is_active: true,
    is_focused: false,
    is_quick_terminal: false,
    prompt_state: "idle",
    last_exit_code: null,
    badge: null,
    ...overrides,
  };
}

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
    pr_url: null,
    preview_url: null,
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

interface CapturedCall {
  url: string;
  method: string;
  body: unknown;
}

const originalFetch = globalThis.fetch;

beforeEach(() => {
  dom.window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

describe("Mica external terminal bridge UI", () => {
  it("unbound thread with Mica installed offers open + attach while embedded shell stays primary", async () => {
    const thread = makeThread({ mica_pane_id: null });
    const calls: CapturedCall[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({
        url,
        method: init?.method ?? "GET",
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      if (url.endsWith("/mica/status")) {
        return new Response(
          JSON.stringify({
            available: true,
            running: true,
            executable: "mica",
            panes: [makePane(7), makePane(8)],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith(`/threads/${thread.id}/mica/open`) && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            pane: makePane(9),
            thread: makeThread({ mica_pane_id: 9 }),
            reused: false,
          }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(WorkspaceToolPane, {
          thread,
          tool: "term",
          layout: "split",
          onSendPromptToAgent: () => {},
        }),
      ),
    );

    await waitFor(() => assert.ok(view.getByTestId("mica-open-btn")));
    const options = view.getByTestId("mica-attach-select").querySelectorAll("option");
    assert.equal(options.length, 3, "placeholder + two attachable panes");
    assert.match(options[1].textContent ?? "", /#7/);
    // Embedded shell stays available as the default surface.
    assert.ok(view.getByTestId("workspace-terminal-input"));
    assert.ok(view.queryByTestId("mica-snapshot-view") === null);

    fireEvent.click(view.getByTestId("mica-open-btn"));
    await waitFor(() => {
      const openCall = calls.find((c) => c.url.endsWith(`/threads/${thread.id}/mica/open`));
      assert.ok(openCall, "open request fired");
      assert.deepEqual(openCall?.body, { mode: "tab" });
    });
    await waitFor(() =>
      assert.match(view.getByTestId("mica-notice-banner").textContent ?? "", /#9/),
    );
  });

  it("bound pane shows capsule + snapshot mode, sends typed commands and snapshot to the agent", async () => {
    const thread = makeThread({ mica_pane_id: 7 });
    const calls: CapturedCall[] = [];
    const agentPrompts: string[] = [];
    const snapshot = {
      pane_id: 7,
      cols: 120,
      rows: 30,
      text: "$ npm test\nall 12 pass",
      truncated: false,
    };

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({
        url,
        method: init?.method ?? "GET",
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      if (url.endsWith("/mica/status")) {
        return new Response(
          JSON.stringify({
            available: true,
            running: true,
            executable: "mica",
            panes: [makePane(7, { prompt_state: "running" })],
          }),
          { status: 200 },
        );
      }
      if (url.includes(`/threads/${thread.id}/mica/read`)) {
        return new Response(JSON.stringify(snapshot), { status: 200 });
      }
      if (url.endsWith(`/threads/${thread.id}/mica/send`) && init?.method === "POST") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith(`/threads/${thread.id}/mica/focus`) && init?.method === "POST") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(WorkspaceToolPane, {
          thread,
          tool: "term",
          layout: "split",
          onSendPromptToAgent: async (prompt: string) => {
            agentPrompts.push(prompt);
          },
        }),
      ),
    );

    await waitFor(() => assert.match(view.getByTestId("mica-pane-capsule").textContent ?? "", /Mica #7/));
    assert.ok(view.getByTestId("mica-focus-btn"));
    assert.ok(view.getByTestId("mica-read-btn"));
    assert.ok(view.getByTestId("mica-send-snapshot-btn"));
    assert.ok(view.getByTestId("mica-unbind-btn"));

    fireEvent.click(view.getByTestId("mica-focus-btn"));
    await waitFor(() =>
      assert.ok(calls.some((c) => c.url.endsWith(`/threads/${thread.id}/mica/focus`))),
    );

    // Refreshing from the embedded view must jump to the snapshot surface.
    fireEvent.click(view.getByTestId("mica-read-btn"));
    await waitFor(() => assert.match(view.getByTestId("mica-snapshot-view").textContent ?? "", /all 12 pass/));

    // Typed commands go to the bound pane literally (Windows paths survive)
    // with a separate Enter keystroke appended server-side.
    fireEvent.change(view.getByTestId("mica-input"), { target: { value: "dir C:\\new" } });
    fireEvent.keyDown(view.getByTestId("mica-input"), { key: "Enter" });
    await waitFor(() => {
      const sendCall = calls.find(
        (c) => c.url.endsWith(`/threads/${thread.id}/mica/send`) && c.method === "POST",
      );
      assert.ok(sendCall, "send request fired");
      assert.deepEqual(sendCall?.body, { text: "dir C:\\new", submit: true, literal: true });
    });

    // One click forwards the current snapshot to the active agent.
    fireEvent.click(view.getByTestId("mica-send-snapshot-btn"));
    await waitFor(() => assert.equal(agentPrompts.length, 1));
    assert.match(agentPrompts[0], /pane #7/);
    assert.match(agentPrompts[0], /all 12 pass/);

    // Unbind keeps the terminal itself alive (DELETE, no process kill).
    fireEvent.click(view.getByTestId("mica-unbind-btn"));
    await waitFor(() => {
      assert.ok(
        calls.some((c) => c.url.endsWith(`/threads/${thread.id}/mica`) && c.method === "DELETE"),
      );
    });
    await waitFor(() =>
      assert.match(view.getByTestId("mica-notice-banner").textContent ?? "", /解除/),
    );
  });

  it("missing Mica degrades to a quiet hint without blocking the embedded shell", async () => {
    const thread = makeThread({ mica_pane_id: null });
    const calls: CapturedCall[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({
        url,
        method: init?.method ?? "GET",
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      if (url.endsWith("/mica/status")) {
        return new Response(
          JSON.stringify({ available: false, running: false, executable: "mica", panes: [] }),
          { status: 200 },
        );
      }
      if (url.endsWith(`/threads/${thread.id}/terminal/open-system`) && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            ok: true,
            terminal: "Windows Terminal",
            cwd: thread.workdir,
            message: "已在系统终端 (Windows Terminal) 中打开",
          }),
          { status: 200 },
        );
      }
      if (url.endsWith(`/threads/${thread.id}/terminal/exec`) && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            ok: true,
            command: "git status",
            cwd: thread.workdir,
            stdout: "clean",
            stderr: "",
            exit_code: 0,
            duration_ms: 5,
          }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(WorkspaceToolPane, {
          thread,
          tool: "term",
          layout: "split",
          onSendPromptToAgent: () => {},
        }),
      ),
    );

    // When Mica is not installed/bound, the terminal pane must not mention Mica at all.
    await waitFor(() => assert.ok(calls.some((c) => c.url.endsWith("/mica/status"))));
    assert.doesNotMatch(view.getByTestId("workspace-terminal-pane").textContent ?? "", /mica/i);
    assert.ok(view.queryByTestId("mica-open-btn") === null);
    assert.ok(view.queryByTestId("mica-attach-select") === null);

    // Default system terminal button works directly from the toolbar.
    fireEvent.click(view.getByTestId("open-system-terminal-btn"));
    await waitFor(() =>
      assert.ok(
        calls.some(
          (c) =>
            c.url.endsWith(`/threads/${thread.id}/terminal/open-system`) && c.method === "POST",
        ),
      ),
    );
    await waitFor(() =>
      assert.match(view.getByTestId("system-terminal-notice").textContent ?? "", /Windows Terminal/),
    );

    // The embedded shell keeps working exactly as before.
    fireEvent.change(view.getByTestId("workspace-terminal-input"), {
      target: { value: "git status" },
    });
    fireEvent.keyDown(view.getByTestId("workspace-terminal-input"), { key: "Enter" });
    await waitFor(() =>
      assert.ok(
        calls.some(
          (c) => c.url.endsWith(`/threads/${thread.id}/terminal/exec`) && c.method === "POST",
        ),
      ),
    );
    await waitFor(() => assert.match(view.getByTestId("workspace-terminal-pane").textContent ?? "", /clean/));
  });
});

it("live Mica exit failures can be dismissed or sent with a fresh snapshot", async () => {
  const thread = makeThread({ mica_pane_id: 7 });
  const prompts: string[] = [];
  let exitCode: number | null = 1;
  let statusReads = 0;
  let snapshotText = "stale cached output";
  const snapshotQueries: URLSearchParams[] = [];

  let source: FakeEventSource | undefined;
  class FakeEventSource {
    onmessage: ((event: { data: string }) => void) | null = null;
    constructor() { source = this; }
    close() {}
  }
  const originalEventSource = globalThis.EventSource;
  g.EventSource = FakeEventSource;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/mica/status") {
      statusReads++;
      return Response.json({
        available: true,
        running: true,
        executable: "mica",
        panes: [makePane(7, { last_exit_code: exitCode })],
      });
    }
    if (url.pathname.endsWith("/mica/read")) {
      snapshotQueries.push(url.searchParams);
      return Response.json({ pane_id: 7, cols: 120, rows: 30, text: snapshotText, truncated: false });
    }
    return Response.json({});
  }) as typeof fetch;

  function TerminalWithEvents() {
    useLiveEvents();
    return React.createElement(WorkspaceToolPane, {
      thread,
      tool: "term",
      layout: "split",
      onSendPromptToAgent: (prompt) => { prompts.push(prompt); },
    });
  }
  async function updateExit(next: number | null) {
    const before = statusReads;
    exitCode = next;
    await act(async () => {
      assert.ok(source?.onmessage);
      source.onmessage({
        data: JSON.stringify({
          type: "mica.updated",
          thread_id: thread.id,
          payload: { event: { type: "prompt_state_changed", pane_id: 7, exit_code: next } },
        }),
      });
    });
    await waitFor(() => assert.ok(statusReads > before, "SSE should refresh Mica status"));
  }

  try {
    const view = render(withQueryClient(React.createElement(TerminalWithEvents)));
    const alert = await view.findByTestId("mica-exit-alert");
    assert.match(alert.textContent ?? "", /exit 1/);
    fireEvent.click(view.getByTestId("mica-read-btn"));
    await waitFor(() => assert.match(view.getByTestId("mica-snapshot-view").textContent ?? "", /stale cached output/));
    snapshotText = "$ npm test\ncurrent failure";
    fireEvent.click(view.getByTestId("mica-troubleshoot-btn"));
    await waitFor(() => assert.equal(prompts.length, 1));
    assert.match(prompts[0], /exit 1/);
    assert.match(prompts[0], /current failure/);
    assert.doesNotMatch(prompts[0], /stale cached output/);
    assert.ok(snapshotQueries.length >= 2);
    assert.match(snapshotQueries.at(-1)?.get("scrollback") ?? "", /^(1|true)$/);
    assert.equal(snapshotQueries.at(-1)?.get("lines"), "200");

    fireEvent.click(view.getByRole("button", { name: "关闭退出异常提示" }));
    assert.equal(view.queryByTestId("mica-exit-alert"), null);
    await updateExit(1);
    assert.equal(view.queryByTestId("mica-exit-alert"), null);
    await updateExit(2);
    await waitFor(() => assert.match(view.getByTestId("mica-exit-alert").textContent ?? "", /exit 2/));
    await updateExit(0);
    await waitFor(() => assert.equal(view.queryByTestId("mica-exit-alert"), null));
    await updateExit(1);
    await view.findByTestId("mica-exit-alert");
    await updateExit(null);
    await waitFor(() => assert.equal(view.queryByTestId("mica-exit-alert"), null));
  } finally {
    if (originalEventSource === undefined) delete g.EventSource;
    else g.EventSource = originalEventSource;
  }
});

describe("Mica split open and remote-session guard", () => {
  it("split open sends mode=split direction=right beside the plain tab open", async () => {
    const thread = makeThread({ mica_pane_id: null });
    const calls: CapturedCall[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({
        url,
        method: init?.method ?? "GET",
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      if (url.endsWith("/mica/status")) {
        return Response.json({
          available: true,
          running: true,
          executable: "mica",
          panes: [makePane(7)],
        });
      }
      if (url.endsWith(`/threads/${thread.id}/mica/open`) && init?.method === "POST") {
        return Response.json({
          pane: makePane(9),
          thread: makeThread({ mica_pane_id: 9 }),
          reused: false,
        });
      }
      return Response.json({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(WorkspaceToolPane, {
          thread,
          tool: "term",
          layout: "split",
          onSendPromptToAgent: () => {},
        }),
      ),
    );

    await waitFor(() => assert.ok(view.getByTestId("mica-split-btn")));
    // The plain open keeps its exact legacy body.
    fireEvent.click(view.getByTestId("mica-open-btn"));
    await waitFor(() => {
      const openCall = calls.find(
        (c) => c.url.endsWith(`/threads/${thread.id}/mica/open`) && c.method === "POST",
      );
      assert.ok(openCall);
      assert.deepEqual(openCall?.body, { mode: "tab" });
    });
    await waitFor(() =>
      assert.match(view.getByTestId("mica-notice-banner").textContent ?? "", /#9/),
    );

    // Split open asks for a right-side split pane.
    fireEvent.click(view.getByTestId("mica-split-btn"));
    await waitFor(() => {
      const splitCall = calls.filter(
        (c) => c.url.endsWith(`/threads/${thread.id}/mica/open`) && c.method === "POST",
      ).at(-1);
      assert.ok(splitCall);
      assert.deepEqual(splitCall?.body, { mode: "split", direction: "right" });
    });
    await waitFor(() =>
      assert.match(view.getByTestId("mica-notice-banner").textContent ?? "", /右侧分屏/),
    );
  });

  it("remote federated threads hide local Mica actions behind an explanatory hint", async () => {
    const thread = makeThread({ mica_pane_id: null }) as AgentThread & {
      remote_node_id?: string | null;
    };
    thread.remote_node_id = "node-mac";
    const calls: CapturedCall[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({
        url,
        method: init?.method ?? "GET",
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      if (url.endsWith("/mica/status")) {
        return Response.json({
          available: true,
          running: true,
          executable: "mica",
          panes: [makePane(7)],
        });
      }
      return Response.json({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(WorkspaceToolPane, {
          thread,
          tool: "term",
          layout: "split",
          onSendPromptToAgent: () => {},
        }),
      ),
    );

    // The whole pane degrades into the cross-machine card; no Mica UI exists.
    await waitFor(() => assert.ok(view.getByTestId("remote-federated-tool-pane")));
    assert.match(
      view.getByTestId("remote-federated-tool-pane").textContent ?? "",
      /远程节点/,
    );
    assert.ok(view.queryByTestId("mica-open-btn") === null);
    assert.ok(view.queryByTestId("mica-split-btn") === null);
    assert.ok(view.queryByTestId("mica-attach-select") === null);
    assert.ok(
      !calls.some((c) => c.url.includes("/mica/open")),
      "no local mica open call may fire for remote threads",
    );
  });

  it("remote federated threads ignore any carried mica_pane_id and skip local Mica queries", async () => {
    const thread = makeThread({
      id: "remote::node-mac::thread-9",
      mica_pane_id: 7,
    }) as AgentThread & { remote_node_id?: string | null };
    thread.remote_node_id = "node-mac";
    const calls: CapturedCall[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({
        url,
        method: init?.method ?? "GET",
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return Response.json({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(WorkspaceToolPane, {
          thread,
          tool: "term",
          layout: "split",
          onSendPromptToAgent: () => {},
        }),
      ),
    );

    await waitFor(() => assert.ok(view.getByTestId("remote-federated-tool-pane")));
    assert.ok(view.queryByTestId("mica-pane-capsule") === null);
    assert.ok(view.queryByTestId("mica-focus-btn") === null);
    assert.ok(view.queryByTestId("mica-unbind-btn") === null);
    assert.ok(
      !calls.some((c) => c.url.includes("/mica/")),
      "remote threads must not query local Mica status or snapshots",
    );
  });

  it("remote terminal exec refused for a missing federation secret surfaces the guidance message inline", async () => {
    const thread = makeThread({ id: "remote::node-mac::thread-10" }) as AgentThread & {
      remote_node_id?: string | null;
    };
    thread.remote_node_id = "node-mac";
    const SECRET_REQUIRED_MSG =
      "远程终端执行需要双方配置相同的联邦共享密钥（设置 → 多机联邦）";

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith(`/threads/${thread.id}/terminal/exec`) && init?.method === "POST") {
        return Response.json(
          { code: "FEDERATION_SECRET_REQUIRED", message: SECRET_REQUIRED_MSG },
          { status: 403 },
        );
      }
      return Response.json({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(WorkspaceToolPane, {
          thread,
          tool: "term",
          layout: "split",
          onSendPromptToAgent: () => {},
        }),
      ),
    );

    await waitFor(() => assert.ok(view.getByTestId("remote-federated-tool-pane")));
    fireEvent.change(view.getByTestId("workspace-terminal-input"), {
      target: { value: "git status" },
    });
    fireEvent.keyDown(view.getByTestId("workspace-terminal-input"), { key: "Enter" });
    await waitFor(() =>
      assert.match(view.getByTestId("workspace-terminal-pane").textContent ?? "", /联邦共享密钥/),
    );
  });

  it("applyMicaScreenFrame handles full, append, and redraw frames cleanly", () => {
    const f1: MicaScreenFrame = {
      pane_id: 7,
      seq: 1,
      screen_rev: 1,
      mode: "full",
      cols: 100,
      rows: 30,
      cursor: { row: 1, col: 0, visible: true },
      text: "line 1\nline 2\n",
      total_lines: 2,
      truncated: false,
    };
    const t1 = applyMicaScreenFrame("", f1);
    assert.equal(t1, "line 1\nline 2\n");

    const f2: MicaScreenFrame = { ...f1, seq: 2, screen_rev: 2, mode: "append", text: "line 3\n" };
    const t2 = applyMicaScreenFrame(t1, f2);
    assert.equal(t2, "line 1\nline 2\nline 3\n");

    const f3: MicaScreenFrame = { ...f1, seq: 3, screen_rev: 3, mode: "full", text: "cleared\n" };
    assert.equal(applyMicaScreenFrame(t2, f3), "cleared\n");
  });

  it("mux_v2 streams live plain-text frames, sends SIGINT, surfaces Mode 2 detached state, and closes EventSource on mode switch", async () => {
    const thread = makeThread({ mica_pane_id: 14 });
    const calls: CapturedCall[] = [];
    const sentPrompts: string[] = [];

    class FakeEventSource {
      static instances: FakeEventSource[] = [];
      readonly url: string;
      closed = false;
      onerror: (() => void) | null = null;
      private listeners = new Map<string, Set<(ev: { data: string }) => void>>();

      constructor(url: string) {
        this.url = url;
        FakeEventSource.instances.push(this);
      }
      addEventListener(type: string, fn: (ev: { data: string }) => void) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type)!.add(fn);
      }
      removeEventListener(type: string, fn: (ev: { data: string }) => void) {
        this.listeners.get(type)?.delete(fn);
      }
      emit(type: string, payload: unknown) {
        const data = JSON.stringify(payload);
        for (const fn of this.listeners.get(type) ?? []) {
          fn({ data });
        }
      }
      close() {
        this.closed = true;
      }
    }

    const prevEventSource = g.EventSource;
    g.EventSource = FakeEventSource;
    try {
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({
          url,
          method: init?.method ?? "GET",
          body: init?.body ? JSON.parse(String(init.body)) : null,
        });
        if (url.endsWith("/mica/status")) {
          return Response.json({
            available: true,
            running: true,
            executable: "mica",
            transport: "mux_v2",
            protocol_version: 2,
            gui_attached: false,
            panes: [makePane(14, { gui_attached: false, window_id: null })],
          });
        }
        if (url.endsWith(`/threads/${thread.id}/mica/signal`)) {
          return Response.json({ ok: true, signal: "SIGINT" });
        }
        if (url.endsWith(`/threads/${thread.id}/mica/focus`)) {
          return Response.json({ ok: true });
        }
        if (url.includes(`/threads/${thread.id}/mica/read`)) {
          return Response.json({ pane_id: 14, cols: 80, rows: 24, text: "fallback", truncated: false });
        }
        return Response.json({});
      }) as typeof fetch;

      const view = render(
        withQueryClient(
          React.createElement(WorkspaceToolPane, {
            thread,
            tool: "term",
            layout: "split",
            onSendPromptToAgent: (p) => {
              sentPrompts.push(p);
            },
          }),
        ),
      );

      // Mode 2 detached pane surfaces "后台保活" and "唤起 Mica".
      await waitFor(() => assert.ok(view.getByTestId("mica-detached-tag")));
      assert.equal(view.getByTestId("mica-focus-btn").textContent, "唤起 Mica");
      assert.equal(FakeEventSource.instances.length, 0, "embedded shell mode must not open screen stream");

      // Switch to live Mica view: EventSource opens immediately.
      fireEvent.click(view.getByTestId("mica-mode-mica"));
      await waitFor(() => assert.equal(FakeEventSource.instances.length, 1));
      const es = FakeEventSource.instances[0];
      assert.match(es.url, /\/threads\/claude-yuqi\/mica\/screen\/stream\?/);

      // Emit initial full frame + incremental append frame.
      await act(async () => {
        es.emit("screen_frame", {
          pane_id: 14,
          seq: 10,
          screen_rev: 1,
          mode: "full",
          cols: 120,
          rows: 36,
          cursor: { row: 1, col: 0, visible: true },
          text: "Compiling conflux v0.5.0\n",
          total_lines: 1,
          truncated: false,
        } satisfies MicaScreenFrame);
      });
      await waitFor(() =>
        assert.match(view.getByTestId("mica-snapshot-view").textContent ?? "", /Compiling conflux v0\.5\.0/),
      );
      assert.match(view.getByTestId("mica-live-indicator").textContent ?? "", /实时流/);

      await act(async () => {
        es.emit("screen_frame", {
          pane_id: 14,
          seq: 11,
          screen_rev: 2,
          mode: "append",
          cols: 120,
          rows: 36,
          cursor: { row: 2, col: 0, visible: true },
          text: "Finished dev target\n",
          total_lines: 2,
          truncated: false,
        } satisfies MicaScreenFrame);
      });
      await waitFor(() =>
        assert.match(view.getByTestId("mica-snapshot-view").textContent ?? "", /Finished dev target/),
      );

      // One-click Ctrl+C sends native SIGINT.
      fireEvent.click(view.getByTestId("mica-signal-btn"));
      await waitFor(() =>
        assert.ok(
          calls.some(
            (c) =>
              c.url.endsWith(`/threads/${thread.id}/mica/signal`) &&
              (c.body as { signal?: string } | null)?.signal === "SIGINT",
          ),
        ),
      );

      // Send snapshot to agent reuses the live screen buffer.
      fireEvent.click(view.getByTestId("mica-send-snapshot-btn"));
      await waitFor(() => assert.equal(sentPrompts.length, 1));
      assert.match(sentPrompts[0], /Finished dev target/);

      // Focus sends attach_gui: true to wake up native Mica GUI.
      fireEvent.click(view.getByTestId("mica-focus-btn"));
      await waitFor(() =>
        assert.ok(
          calls.some(
            (c) =>
              c.url.endsWith(`/threads/${thread.id}/mica/focus`) &&
              (c.body as { attach_gui?: boolean } | null)?.attach_gui === true,
          ),
        ),
      );

      // Switching back to embedded shell immediately closes EventSource (triggers unsubscribe_screen).
      fireEvent.click(view.getByTestId("mica-mode-embedded"));
      await waitFor(() => assert.equal(es.closed, true));
    } finally {
      if (prevEventSource === undefined) delete g.EventSource;
      else g.EventSource = prevEventSource;
    }
  });

  it("matchMicaSshDomainForHost matches Tailscale FQDN/short host/alias and prefers ssh_mux over ssh_raw", () => {
    const domains: MicaDomainInfo[] = [
      {
        domain_id: "local",
        kind: "local",
        state: "connected",
        os: "windows",
        path_style: "windows",
        hostname: "prod-gpu-01",
        rtt_ms: 0,
        capabilities: { env_injection: true, lossless_reconnect: true, kitty_graphics: false, process_inspect: true },
      },
      {
        domain_id: "ssh:prod-gpu-raw",
        kind: "ssh_raw",
        state: "connected",
        os: "linux",
        path_style: "posix",
        hostname: "prod-gpu-01",
        rtt_ms: 30,
        capabilities: { env_injection: false, lossless_reconnect: false, kitty_graphics: false, process_inspect: false },
      },
      {
        domain_id: "ssh:prod-gpu-01",
        kind: "ssh_mux",
        state: "connected",
        os: "linux",
        path_style: "posix",
        hostname: "prod-gpu-01",
        rtt_ms: 18,
        capabilities: { env_injection: true, lossless_reconnect: true, kitty_graphics: true, process_inspect: true },
      },
    ];
    assert.equal(matchMicaSshDomainForHost("prod-gpu-01.tail123.ts.net", domains)?.domain_id, "ssh:prod-gpu-01");
    assert.equal(matchMicaSshDomainForHost("unmatched-host", domains), null);
  });

  it("federated remote thread offers one-click Mica SSH jump when a matching SSH domain exists", async () => {
    const thread = makeThread({
      id: "remote::node-gpu::thread-4",
      host: "prod-gpu-01.tail123.ts.net",
      workdir: "/home/ubuntu/train",
      name: "Train v4",
    }) as AgentThread & { remote_node_id?: string | null };
    thread.remote_node_id = "node-gpu";

    const domains: MicaDomainInfo[] = [
      {
        domain_id: "ssh:prod-gpu-01",
        kind: "ssh_mux",
        state: "connected",
        os: "linux",
        path_style: "posix",
        hostname: "prod-gpu-01",
        rtt_ms: 18,
        capabilities: { env_injection: true, lossless_reconnect: true, kitty_graphics: true, process_inspect: true },
      },
    ];
    const calls: CapturedCall[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({
        url,
        method: init?.method ?? "GET",
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      if (url.endsWith("/mica/domains/open")) {
        return Response.json({ pane: makePane(42, { domain_id: "ssh:prod-gpu-01" }) });
      }
      return Response.json({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(WorkspaceToolPane, {
          thread,
          tool: "term",
          layout: "split",
          micaDomains: domains,
          onSendPromptToAgent: () => {},
        }),
      ),
    );

    const jumpBtn = await waitFor(() => view.getByTestId("remote-mica-ssh-open-btn"));
    assert.match(jumpBtn.textContent ?? "", /ssh:prod-gpu-01/);
    assert.match(view.getByTestId("remote-mica-ssh-meta").textContent ?? "", /RTT 18ms/);

    fireEvent.click(jumpBtn);
    await waitFor(() =>
      assert.ok(
        calls.some(
          (c) =>
            c.url.endsWith("/mica/domains/open") &&
            (c.body as { domain_id?: string; cwd?: string } | null)?.domain_id === "ssh:prod-gpu-01" &&
            (c.body as { cwd?: string } | null)?.cwd === "/home/ubuntu/train",
        ),
      ),
    );
    await waitFor(() =>
      assert.match(view.getByTestId("remote-mica-ssh-notice").textContent ?? "", /pane #42/),
    );
  });

  it("bound SSH pane renders domain capsule, OSC 9;4 progress, disconnect banner, and triggers reconnect", async () => {
    const thread = makeThread({ mica_pane_id: 21 });
    const calls: CapturedCall[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({
        url,
        method: init?.method ?? "GET",
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      if (url.endsWith("/mica/status")) {
        return Response.json({
          available: true,
          running: true,
          executable: "mica",
          transport: "mux_v2",
          protocol_version: 2,
          domains: [
            {
              domain_id: "ssh:prod-gpu-01",
              kind: "ssh_mux",
              state: "disconnected",
              os: "linux",
              path_style: "posix",
              hostname: "prod-gpu-01",
              rtt_ms: 24,
              capabilities: { env_injection: true, lossless_reconnect: true, kitty_graphics: true, process_inspect: true },
            },
          ],
          panes: [
            makePane(21, {
              domain_id: "ssh:prod-gpu-01",
              domain_kind: "ssh_mux",
              domain_state: "disconnected",
              path_style: "posix",
              progress: { state: "normal", value: 68 },
            }),
          ],
        });
      }
      if (url.endsWith("/mica/domains/reconnect")) {
        return Response.json({
          domain: {
            domain_id: "ssh:prod-gpu-01",
            kind: "ssh_mux",
            state: "connected",
            os: "linux",
            path_style: "posix",
            hostname: "prod-gpu-01",
            rtt_ms: 20,
            capabilities: { env_injection: true, lossless_reconnect: true, kitty_graphics: true, process_inspect: true },
          },
        });
      }
      return Response.json({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(WorkspaceToolPane, {
          thread,
          tool: "term",
          layout: "split",
          onSendPromptToAgent: () => {},
        }),
      ),
    );

    await waitFor(() => assert.ok(view.getByTestId("mica-domain-capsule")));
    assert.match(view.getByTestId("mica-domain-capsule").textContent ?? "", /ssh:prod-gpu-01/);
    assert.equal(view.getByTestId("mica-progress-badge").textContent, "68%");
    assert.ok(view.getByTestId("mica-domain-disconnect-banner"));

    fireEvent.click(view.getByTestId("mica-domain-reconnect-btn"));
    await waitFor(() =>
      assert.ok(
        calls.some(
          (c) =>
            c.url.endsWith("/mica/domains/reconnect") &&
            (c.body as { domain_id?: string } | null)?.domain_id === "ssh:prod-gpu-01",
        ),
      ),
    );
  });
});
