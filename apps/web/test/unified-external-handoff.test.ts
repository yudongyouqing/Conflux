import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React, { useRef } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AgentThread, WorkspaceTreeResponse } from "@conflux/shared";

// Bootstrap JSDOM before importing @testing-library/react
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
// Minimal EventSource stub for the App live-events hook.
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
const { AgentWorkbench } = await import("../src/components/AgentWorkbench.tsx");
const { WorkspaceOverviewPopover } = await import("../src/components/WorkspaceOverviewPane.tsx");

const TID = "ext-hookmcp-1";

function makeThread(overrides: Partial<AgentThread> = {}): AgentThread {
  return {
    id: TID,
    project_id: 1,
    name: "Claude · 外部终端",
    kind: "external",
    origin: "hook_mcp",
    runtime: "claude",
    state: "idle",
    approval_mode: "ask",
    incoming_call_mode: "auto",
    host: "yuqi-desktop",
    workdir: "C:\\Projects\\my-app",
    worktree_path: null,
    worktree_branch: null,
    base_branch: "main",
    pr_url: null,
    preview_url: null,
    external_session_id: "cc-hook-9",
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
    live: false,
    pending_approvals: 0,
    ...overrides,
  } as AgentThread;
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function withQueryClient(node: React.ReactElement) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0 } },
  });
  return React.createElement(QueryClientProvider, { client: qc }, node);
}

const originalFetch = globalThis.fetch;

beforeEach(() => {
  dom.window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

describe("AgentWorkbench unified single-session composer for hook_mcp external sessions", () => {
  it("shows the unified placeholder and takes the session over with the user's prompt (no mailbox detour)", async () => {
    const thread = makeThread();
    const calls: Array<{ method: string; url: string; body: unknown }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : null });
      if (url.endsWith(`/threads/${TID}`)) {
        return jsonRes({ thread, runs: [], pending_approvals: [], checkpoints: [], queued_run_ids: [] });
      }
      if (url.includes(`/threads/${TID}/events`)) return jsonRes({ events: [] });
      if (url.includes("/settings/takeover")) return jsonRes({ takeover_mode: "resume_wait" });
      if (url.includes("/commands")) return jsonRes({ commands: [] });
      if (url.includes(`/threads/${TID}/takeover`) && init?.method === "POST") {
        return jsonRes({ ok: true, mode: "resume_wait", thread });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(AgentWorkbench, {
          threadId: TID,
          cliProbes: [],
          allThreads: [thread],
          onResolveApproval: () => {},
          onSelectThread: () => {},
          forkModalOpen: false,
          onSetForkModalOpen: () => {},
        }),
      ),
    );

    const input = await waitFor(() => view.getByTestId("workbench-composer-input") as HTMLTextAreaElement);
    assert.equal(input.disabled, false);
    assert.equal(input.placeholder, "输入消息…", "hook_mcp sessions share the unified composer placeholder");
    // The mailbox wall is gone: no extra hint text, no running-state takeover pill.
    assert.equal(view.container.textContent?.includes("发送到外部终端"), false);
    assert.equal(view.container.textContent?.includes("外部终端（审批在本地终端完成）"), false);
    assert.equal(view.queryByTestId("workbench-takeover-external-btn"), null);

    fireEvent.change(input, { target: { value: "帮我把收尾测试补完" } });
    fireEvent.click(view.getByTestId("composer-send-btn"));

    await waitFor(() => {
      const takeover = calls.find((c) => c.method === "POST" && c.url.endsWith(`/threads/${TID}/takeover`));
      assert.ok(takeover, "takeover must be called for hook_mcp sessions");
      assert.deepEqual(takeover?.body, { prompt: "帮我把收尾测试补完", mode: "resume_wait" });
    });
    assert.equal(
      calls.some((c) => c.url.includes("/calls") || c.url.includes("/mesh")),
      false,
      "no MCP mailbox call is made anymore",
    );
  });

  it("shows 外部终端运行中 plus a one-click 接管到 Conflux button while the external terminal is busy", async () => {
    const thread = makeThread({
      state: "running",
      lock: {
        locked: true,
        reason: "external_busy",
        source: "local_scanner",
        host: "yuqi-desktop",
        updated_at: "2026-12-01T10:00:00Z",
      },
    });
    const takeoverBodies: Array<Record<string, unknown>> = [];
    let selectedId = "";
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith(`/threads/${TID}`)) {
        return jsonRes({ thread, runs: [], pending_approvals: [], checkpoints: [], queued_run_ids: [] });
      }
      if (url.includes(`/threads/${TID}/events`)) return jsonRes({ events: [] });
      if (url.includes("/settings/takeover")) return jsonRes({ takeover_mode: "resume_wait" });
      if (url.includes("/commands")) return jsonRes({ commands: [] });
      if (url.includes(`/threads/${TID}/takeover`) && init?.method === "POST") {
        takeoverBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return jsonRes({
          ok: true,
          mode: "resume_wait",
          fallback: "managed_handoff",
          fallback_reason: "外部终端运行中，已在独立 Worktree 接管为托管会话「take-1」（原会话不受干扰）",
          thread: makeThread({ id: "take-1", kind: "managed", origin: "managed", name: "take-1" }),
        });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(AgentWorkbench, {
          threadId: TID,
          cliProbes: [],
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

    await waitFor(() => assert.ok(view.getByTestId("workbench-external-running")));
    assert.match(view.getByTestId("workbench-external-running").textContent ?? "", /外部终端运行中/);
    const takeoverBtn = view.getByTestId("workbench-takeover-external-btn");
    assert.equal(takeoverBtn.getAttribute("aria-label"), "接管到 Conflux");

    fireEvent.click(takeoverBtn);
    await waitFor(() => assert.equal(selectedId, "take-1"));
    assert.deepEqual(takeoverBodies, [{ prompt: "" }], "one-click takeover sends an empty prompt");
  });
});

describe("WorkspaceOverviewPopover 在终端恢复会话 action", () => {
  function renderPopover() {
    function Harness() {
      const anchorRef = useRef<HTMLButtonElement>(null);
      return React.createElement(
        "div",
        null,
        React.createElement("button", { ref: anchorRef, type: "button" }, "概览"),
        React.createElement(WorkspaceOverviewPopover, {
          open: true,
          anchorRef,
          onClose: () => {},
          onOpenFullPanel: () => {},
          thread: makeThread(),
          gitFiles: [],
          subagents: [],
          backgroundTasks: [],
          sectionPrefs: { files: true, pulls: true, subagents: true, tasks: true },
          onToggleSection: () => {},
          onSelectTool: () => {},
          onSelectThread: () => {},
          onOpenGraph: () => {},
        }),
      );
    }
    return render(withQueryClient(React.createElement(Harness)));
  }

  it("hands the session to the native terminal and confirms success", async () => {
    const requests: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith(`/threads/${TID}/terminal/resume-session`)) {
        requests.push(`${init?.method ?? "GET"} ${url}`);
        return jsonRes({
          ok: true,
          launched: true,
          terminal: "Windows Terminal",
          command: "claude --resume cc-hook-9",
          runtime: "claude",
          provider_session_id: "cc-hook-9",
          workdir: "C:\\Projects\\my-app",
          handed_off_to_terminal: true,
          fallback_reason: null,
        });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = renderPopover();
    const btn = view.getByTestId("overview-popover-resume-terminal-btn");
    assert.equal(btn.getAttribute("aria-label"), "在终端恢复会话");
    assert.match(btn.getAttribute("title") ?? "", /系统终端/);

    fireEvent.click(btn);
    await waitFor(() => assert.ok(view.getByTestId("overview-resume-terminal-notice")));
    assert.match(
      view.getByTestId("overview-resume-terminal-notice").textContent ?? "",
      /已在系统终端恢复会话/,
    );
    assert.deepEqual(requests, [`POST /threads/${TID}/terminal/resume-session`]);
    assert.equal(view.queryByTestId("overview-resume-terminal-copy-btn"), null, "no copy pill on success");
  });

  it("surfaces the exact copyable command when the host cannot spawn a terminal", async () => {
    const clipboardTexts: string[] = [];
    Object.defineProperty(dom.window.navigator, "clipboard", {
      value: { writeText: async (text: string) => void clipboardTexts.push(text) },
      configurable: true,
    });
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(`/threads/${TID}/terminal/resume-session`)) {
        return jsonRes({
          ok: true,
          launched: false,
          terminal: "",
          command: "claude --resume cc-hook-9",
          runtime: "claude",
          provider_session_id: "cc-hook-9",
          workdir: "C:\\Projects\\my-app",
          handed_off_to_terminal: false,
          fallback_reason: "无可用显示服务器",
        });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = renderPopover();
    fireEvent.click(view.getByTestId("overview-popover-resume-terminal-btn"));

    await waitFor(() => assert.ok(view.getByTestId("overview-resume-terminal-command")));
    assert.equal(view.getByTestId("overview-resume-terminal-command").textContent, "claude --resume cc-hook-9");
    assert.match(view.getByTestId("overview-resume-terminal-notice").textContent ?? "", /无可用显示服务器/);

    fireEvent.click(view.getByTestId("overview-resume-terminal-copy-btn"));
    await waitFor(() =>
      assert.match(view.getByTestId("overview-resume-terminal-notice").textContent ?? "", /已复制/),
    );
    assert.deepEqual(clipboardTexts, ["claude --resume cc-hook-9"]);
  });
});

describe("Maximized panel composer pill follows the same unified takeover flow", () => {
  it("routes hook_mcp external sessions through takeover instead of the MCP mailbox", async () => {
    // transcript_available keeps the session pickable as the machine's active
    // workspace thread (idle external sessions without transcripts are not).
    const external = makeThread({
      state: "idle",
      transcript_available: true,
      transcript_path: "C:\\Users\\.claude\\projects\\x\\cc-hook-9.jsonl",
    });
    const takenOver = makeThread({
      id: "pill-take-1",
      kind: "managed",
      origin: "managed",
      name: "Pill Handoff",
      state: "idle",
    });
    const tree: WorkspaceTreeResponse = {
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
      threads: [external],
      rooms: [],
      workflows: [],
      pending_approvals: [],
      cli_probes: [],
    };
    const takeoverBodies: Array<Record<string, unknown>> = [];
    let meshCallPosts = 0;
    let takeoverDone = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/workspace/tree")) {
        return jsonRes(takeoverDone ? { ...tree, threads: [takenOver, external] } : tree);
      }
      if (url.includes("/system/network")) {
        return jsonRes({
          hostname: "yuqi-desktop",
          addresses: ["127.0.0.1"],
          preferred_ip: "127.0.0.1",
          port: 9527,
          mcp_http_url: "http://127.0.0.1:9527/mcp",
          hub_url: "http://127.0.0.1:9527",
        });
      }
      if (url.includes("/mesh/calls")) {
        if (method === "POST") meshCallPosts += 1;
        return jsonRes({ calls: [] });
      }
      if (url.includes("/federation/nodes")) {
        return jsonRes({ nodes: [], settings: { manual_peers: [], auto_discovery: true, has_secret: false } });
      }
      if (url.includes(`/threads/${TID}/takeover`) && method === "POST") {
        takeoverBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        takeoverDone = true;
        return jsonRes({
          ok: true,
          mode: "resume_wait",
          fallback: "managed_handoff",
          fallback_reason: "已接管为托管会话「Pill Handoff」，输入消息即可继续",
          thread: takenOver,
        });
      }
      if (url.includes(`/threads/pill-take-1`)) {
        return jsonRes({
          thread: takenOver,
          runs: [],
          pending_approvals: [],
          checkpoints: [],
          queued_run_ids: [],
        });
      }
      if (url.includes(`/threads/${TID}`)) {
        return jsonRes({
          thread: external,
          runs: [],
          pending_approvals: [],
          checkpoints: [],
          queued_run_ids: [],
        });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(withQueryClient(React.createElement(App)));
    await waitFor(() => {
      assert.ok(view.getByTestId("workspace-top-tabstrip").textContent?.includes("外部终端"));
    });

    fireEvent.keyDown(window, { key: "B", ctrlKey: true, shiftKey: true });
    await waitFor(() => assert.ok(view.getByTestId("workspace-overview-pane")));
    fireEvent.keyDown(window, { key: "M", ctrlKey: true, shiftKey: true });
    await waitFor(() => assert.ok(view.getByTestId("maximized-composer-pill")));

    fireEvent.change(view.getByTestId("maximized-composer-input"), {
      target: { value: "从全景栏继续推进" },
    });
    fireEvent.click(view.getByTestId("maximized-composer-send-btn"));

    await waitFor(() => assert.equal(takeoverBodies.length, 1));
    assert.deepEqual(takeoverBodies[0], { prompt: "从全景栏继续推进" });
    assert.equal(meshCallPosts, 0, "the maximized pill must not fall back to the MCP mailbox");
    await waitFor(() => {
      assert.ok(
        view.getByTestId("workspace-top-tabstrip").textContent?.includes("Pill Handoff"),
        "the workspace switches to the taken-over managed session",
      );
    });
  });
});
