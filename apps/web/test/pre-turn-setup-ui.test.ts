import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AgentThread, CliProbeEntry, ThreadDetailResponse, ThreadRun } from "@conflux/shared";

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
const { AgentWorkbench } = await import("../src/components/AgentWorkbench.tsx");
const { ComposerControlHub } = await import("../src/components/ComposerControlHub.tsx");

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
  {
    runtime: "acp",
    label: "Generic ACP",
    executable: "acp",
    available: false,
    resolved_path: null,
    version: null,
    models: [],
    supports_steer: false,
  },
];

function makeThread(overrides: Partial<AgentThread> = {}): AgentThread {
  return {
    id: "thr-setup-1",
    project_id: 1,
    name: "Claude 架构师",
    kind: "managed",
    runtime: "claude",
    state: "idle",
    approval_mode: "ask",
    incoming_call_mode: "auto",
    host: "local",
    workdir: "/repo/demo",
    worktree_path: null,
    worktree_branch: null,
    base_branch: "main",
    model: "claude-sonnet-4-6",
    instructions: null,
    extra_env: null,
    provider_thread_id: "prov-1",
    active_turn_id: null,
    pid: 1234,
    parent_thread_id: null,
    last_synced_context_id: 0,
    last_seen_at: "2026-11-24T00:00:00Z",
    created_at: "2026-11-24T00:00:00Z",
    updated_at: "2026-11-24T00:00:00Z",
    live: true,
    supports_steer: true,
    pending_approvals: 0,
    ...overrides,
  };
}

function makeRun(threadId: string): ThreadRun {
  return {
    id: 1,
    thread_id: threadId,
    message_id: null,
    room_id: null,
    prompt: "hello",
    state: "completed",
    turn_id: "t-1",
    final_text: "hi",
    error_code: null,
    checkpoint_id: null,
    created_at: "2026-11-24T00:00:01Z",
    updated_at: "2026-11-24T00:00:02Z",
  };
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

describe("pre-first-turn runtime & workspace mode switching", () => {
  it("shows inline pills on an empty managed session and PATCHes the setup endpoint", async () => {
    const thread = makeThread();
    const detail: ThreadDetailResponse = {
      thread,
      runs: [],
      pending_approvals: [],
      checkpoints: [],
      queued_run_ids: [],
    };
    const setupCalls: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith(`/threads/${thread.id}`)) {
        return new Response(JSON.stringify(detail), { status: 200 });
      }
      if (url.includes(`/threads/${thread.id}/events`)) {
        return new Response(JSON.stringify({ events: [] }), { status: 200 });
      }
      if (url.endsWith(`/threads/${thread.id}/setup`) && init?.method === "PATCH") {
        setupCalls.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return new Response(JSON.stringify({ thread }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(AgentWorkbench, {
          threadId: thread.id,
          cliProbes: PROBES,
          allThreads: [thread],
          onResolveApproval: () => {},
          onSelectThread: () => {},
          forkModalOpen: false,
          onSetForkModalOpen: () => {},
        }),
      ),
    );

    await waitFor(() => assert.ok(view.getByTestId("pre-turn-setup")));
    assert.ok(view.getByTestId("pre-turn-runtime-claude"));
    assert.ok(view.getByTestId("pre-turn-runtime-codex"));
    assert.ok(view.getByTestId("pre-turn-runtime-antigravity"));
    assert.equal(view.queryByTestId("pre-turn-runtime-acp"), null, "unavailable runtime stays hidden");
    assert.ok(view.getByTestId("pre-turn-mode-direct"));
    assert.ok(view.getByTestId("pre-turn-mode-worktree"));

    fireEvent.click(view.getByTestId("pre-turn-runtime-codex"));
    await waitFor(() => assert.equal(setupCalls.length, 1));
    assert.deepEqual(setupCalls[0], { runtime: "codex" });
    await waitFor(() =>
      assert.match(view.container.textContent ?? "", /已切换运行时为 Codex/),
    );

    fireEvent.click(view.getByTestId("pre-turn-mode-worktree"));
    await waitFor(() => assert.equal(setupCalls.length, 2));
    assert.deepEqual(setupCalls[1], { workspace_mode: "worktree" });
    await waitFor(() =>
      assert.match(view.container.textContent ?? "", /已切换为 Worktree/),
    );
  });

  it("stays visible across repeated round-trip switches even after setup_updated and model_switched events are recorded", async () => {
    let currentThread = makeThread({ runtime: "claude", state: "idle", live: true });
    let seq = 0;
    const events: Array<Record<string, unknown>> = [
      {
        seq: ++seq,
        thread_id: currentThread.id,
        run_id: null,
        type: "status",
        payload: { phase: "model_switched", model: "claude-opus-4-6", hotSwitched: true },
        created_at: "2026-11-24T00:00:00Z",
      },
    ];
    const setupCalls: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith(`/threads/${currentThread.id}`)) {
        const detail: ThreadDetailResponse = {
          thread: currentThread,
          runs: [],
          pending_approvals: [],
          checkpoints: [],
          queued_run_ids: [],
        };
        return new Response(JSON.stringify(detail), { status: 200 });
      }
      if (url.includes(`/threads/${currentThread.id}/events`)) {
        return new Response(JSON.stringify({ events: [...events] }), { status: 200 });
      }
      if (url.endsWith(`/threads/${currentThread.id}/setup`) && init?.method === "PATCH") {
        const patch = JSON.parse(String(init.body)) as {
          runtime?: AgentThread["runtime"];
          workspace_mode?: "direct" | "worktree";
        };
        setupCalls.push(patch);
        currentThread = {
          ...currentThread,
          state: "stopped",
          live: false,
          provider_thread_id: null,
          ...(patch.runtime ? { runtime: patch.runtime, model: null } : {}),
          ...(patch.workspace_mode === "worktree"
            ? { worktree_path: "/repo/.worktrees/wt-1", worktree_branch: "wt-1" }
            : patch.workspace_mode === "direct"
              ? { worktree_path: null, worktree_branch: null }
              : {}),
        };
        events.push({
          seq: ++seq,
          thread_id: currentThread.id,
          run_id: null,
          type: "status",
          payload: {
            phase: "setup_updated",
            ...(patch.runtime ? { runtime: patch.runtime } : {}),
            ...(patch.workspace_mode ? { workspace_mode: patch.workspace_mode } : {}),
          },
          created_at: "2026-11-24T00:00:01Z",
        });
        return new Response(JSON.stringify({ thread: currentThread }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(AgentWorkbench, {
          threadId: currentThread.id,
          cliProbes: PROBES,
          allThreads: [currentThread],
          onResolveApproval: () => {},
          onSelectThread: () => {},
          forkModalOpen: false,
          onSetForkModalOpen: () => {},
        }),
      ),
    );

    await waitFor(() => assert.ok(view.getByTestId("pre-turn-setup")));
    assert.equal(view.getByTestId("pre-turn-runtime-claude").getAttribute("aria-pressed"), "true");

    // Switch Claude -> Codex
    fireEvent.click(view.getByTestId("pre-turn-runtime-codex"));
    await waitFor(() =>
      assert.equal(view.getByTestId("pre-turn-runtime-codex").getAttribute("aria-pressed"), "true"),
    );
    assert.ok(view.getByTestId("pre-turn-setup"), "switcher must remain visible after setup_updated event");

    // Switch right back Codex -> Claude
    fireEvent.click(view.getByTestId("pre-turn-runtime-claude"));
    await waitFor(() =>
      assert.equal(view.getByTestId("pre-turn-runtime-claude").getAttribute("aria-pressed"), "true"),
    );

    // Switch direct -> worktree -> direct
    fireEvent.click(view.getByTestId("pre-turn-mode-worktree"));
    await waitFor(() =>
      assert.equal(view.getByTestId("pre-turn-mode-worktree").getAttribute("aria-pressed"), "true"),
    );
    fireEvent.click(view.getByTestId("pre-turn-mode-direct"));
    await waitFor(() =>
      assert.equal(view.getByTestId("pre-turn-mode-direct").getAttribute("aria-pressed"), "true"),
    );

    assert.deepEqual(setupCalls, [
      { runtime: "codex" },
      { runtime: "claude" },
      { workspace_mode: "worktree" },
      { workspace_mode: "direct" },
    ]);
  });

  it("hides the pills once the session has runs or history", async () => {
    const thread = makeThread({ state: "stopped", live: false });
    const detail: ThreadDetailResponse = {
      thread,
      runs: [makeRun(thread.id)],
      pending_approvals: [],
      checkpoints: [],
      queued_run_ids: [],
    };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(`/threads/${thread.id}`)) {
        return new Response(JSON.stringify(detail), { status: 200 });
      }
      if (url.includes(`/threads/${thread.id}/events`)) {
        return new Response(JSON.stringify({ events: [] }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(AgentWorkbench, {
          threadId: thread.id,
          cliProbes: PROBES,
          allThreads: [thread],
          onResolveApproval: () => {},
          onSelectThread: () => {},
          forkModalOpen: false,
          onSetForkModalOpen: () => {},
        }),
      ),
    );

    // The history marker only renders once the detail query (with its runs)
    // has actually loaded — asserting before that would race the fallback row.
    await waitFor(() => assert.match(view.getByTestId("agent-workbench").textContent ?? "", /历史执行记录/));
    assert.equal(view.queryByTestId("pre-turn-setup"), null);
  });
});

describe("ComposerControlHub worktree promotion", () => {
  function renderHub(thread: AgentThread) {
    return render(
      withQueryClient(
        React.createElement(ComposerControlHub, {
          thread,
          live: false,
          onSelectThread: () => {},
        }),
      ),
    );
  }

  it("promotes a direct managed session with branch validation and carry toggle", async () => {
    const thread = makeThread();
    const promoteCalls: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith(`/threads/${thread.id}/promote-worktree`) && init?.method === "POST") {
        promoteCalls.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        if (promoteCalls.length === 1) {
          return new Response(
            JSON.stringify({ code: "CONFLICT", message: "工作区有 2 个文件未提交。请先提交，或勾选「携带未提交改动」后重试" }),
            { status: 409 },
          );
        }
        return new Response(
          JSON.stringify({
            thread: { ...thread, worktree_path: "/repo/demo/.conflux-worktrees/x", worktree_branch: "feat/branch" },
          }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const view = renderHub(thread);
    fireEvent.click(view.getByTestId("composer-control-hub-btn"));
    fireEvent.click(view.getByTestId("hub-tab-session"));
    fireEvent.click(view.getByTestId("hub-promote-worktree-btn"));
    assert.ok(view.getByTestId("hub-promote-branch-input"));

    const invalidBranch = "-bad";
    fireEvent.change(view.getByTestId("hub-promote-branch-input"), { target: { value: invalidBranch } });
    assert.match(view.getByRole("alert").textContent ?? "", /分支名不能以 - 开头/);
    assert.ok(view.getByTestId("hub-promote-confirm-btn").hasAttribute("disabled"));

    fireEvent.change(view.getByTestId("hub-promote-branch-input"), { target: { value: "feat/branch" } });
    assert.ok(!view.getByTestId("hub-promote-confirm-btn").hasAttribute("disabled"));
    fireEvent.click(view.getByTestId("hub-promote-confirm-btn"));
    await waitFor(() => assert.equal(promoteCalls.length, 1));
    assert.deepEqual(promoteCalls[0], { branch_name: "feat/branch", carry_changes: false });
    await waitFor(() => assert.match(view.getByRole("alert").textContent ?? "", /未提交/));

    fireEvent.click(view.getByTestId("hub-promote-carry-check"));
    fireEvent.click(view.getByTestId("hub-promote-confirm-btn"));
    await waitFor(() => assert.equal(promoteCalls.length, 2));
    assert.deepEqual(promoteCalls[1], { branch_name: "feat/branch", carry_changes: true });
    await waitFor(() =>
      assert.match(document.body.textContent ?? "", /已移入 Worktree（分支 feat\/branch）/),
    );
  });

  it("hides the promote section for worktree sessions and external threads", async () => {
    const worktreeThread = makeThread({
      worktree_path: "/repo/demo/.conflux-worktrees/x",
      worktree_branch: "conflux/x",
    });
    const view = renderHub(worktreeThread);
    fireEvent.click(view.getByTestId("composer-control-hub-btn"));
    fireEvent.click(view.getByTestId("hub-tab-session"));
    assert.equal(view.queryByTestId("hub-promote-worktree-btn"), null);

    cleanup();
    const external = makeThread({ kind: "external", origin: "observed" });
    const view2 = renderHub(external);
    fireEvent.click(view2.getByTestId("composer-control-hub-btn"));
    fireEvent.click(view2.getByTestId("hub-tab-session"));
    assert.equal(view2.queryByTestId("hub-promote-worktree-btn"), null);
  });
});
