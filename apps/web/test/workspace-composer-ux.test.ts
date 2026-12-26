import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  AgentThread,
  CliProbeEntry,
  ThreadApproval,
  ThreadEvent,
} from "@conflux/shared";
import { clearAllLiveOverlays } from "../src/live-overlay.ts";
import { applyLiveEventToCache } from "../src/use-live-events.ts";

const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", {
  url: "http://localhost:3120/",
});
const g = globalThis as Record<string, unknown>;
g.window = dom.window;
g.document = dom.window.document;
Object.defineProperty(globalThis, "navigator", {
  value: Object.assign(dom.window.navigator, {
    clipboard: {
      writeText: async (text: string) => {
        copiedTexts.push(text);
      },
    },
  }),
  configurable: true,
});
g.HTMLElement = dom.window.HTMLElement;
g.Element = dom.window.Element;
g.Node = dom.window.Node;
g.Event = dom.window.Event;
g.CustomEvent = dom.window.CustomEvent;
g.MouseEvent = dom.window.MouseEvent;
g.KeyboardEvent = dom.window.KeyboardEvent;
g.localStorage = dom.window.localStorage;
g.sessionStorage = dom.window.sessionStorage;
g.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
g.React = React;
g.IS_REACT_ACT_ENVIRONMENT = true;
dom.window.HTMLElement.prototype.scrollIntoView = () => {};

const copiedTexts: string[] = [];
const { act, cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
const { AddProjectModal } = await import("../src/components/AddProjectModal.tsx");
const { ApprovalCard } = await import("../src/components/ApprovalCard.tsx");
const { LiveActivityDock } = await import("../src/components/LiveActivityDock.tsx");
const { AgentWorkbench } = await import("../src/components/AgentWorkbench.tsx");

const originalFetch = globalThis.fetch;
const activeClients: QueryClient[] = [];

function withQueryClient(node: React.ReactElement) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0, gcTime: 0, refetchInterval: false } },
  });
  activeClients.push(qc);
  return React.createElement(QueryClientProvider, { client: qc }, node);
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeThread(overrides: Partial<AgentThread> = {}): AgentThread {
  return {
    id: "t-ux-1",
    project_id: 1,
    name: "Claude-UX",
    runtime: "claude",
    kind: "managed",
    origin: "managed",
    workdir: "/repo/conflux",
    worktree_path: null,
    worktree_branch: "dev",
    base_branch: "dev",
    pr_url: null,
    model: "claude-sonnet-4-6",
    instructions: null,
    extra_env: null,
    approval_mode: "ask",
    incoming_call_mode: "auto",
    state: "idle",
    live: true,
    host: "win-dev",
    provider_thread_id: "prov-1",
    external_session_id: null,
    active_turn_id: null,
    pid: null,
    parent_thread_id: null,
    last_synced_context_id: 0,
    mica_pane_id: null,
    last_seen_at: "2026-12-26T10:00:00Z",
    created_at: "2026-12-26T09:00:00Z",
    updated_at: "2026-12-26T10:00:00Z",
    ...overrides,
  };
}

const PROBES: CliProbeEntry[] = [
  {
    runtime: "claude",
    available: true,
    binary_path: "/usr/bin/claude",
    version: "2.0.0",
    default_model: "claude-sonnet-4-6",
    models: ["claude-sonnet-4-6"],
    default_mode: "ask",
    modes: [
      { id: "ask", name: "Ask" },
      { id: "plan", name: "Plan" },
      { id: "auto", name: "Auto" },
    ],
  },
];

beforeEach(() => {
  copiedTexts.length = 0;
  clearAllLiveOverlays();
});

afterEach(() => {
  cleanup();
  clearAllLiveOverlays();
  globalThis.fetch = originalFetch;
  while (activeClients.length > 0) {
    activeClients.pop()?.clear();
  }
});

describe("Workspace & Composer UX polish (#639)", () => {
  it("AddProjectModal renders 2 pure-directory blocks with filter, provenance tooltip, and import-sessions link", async () => {
    let importOpened = false;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/projects/discovered")) {
        return jsonRes({
          projects: [
            {
              root_path: "/Users/dev/code/conflux",
              name: "conflux",
              is_git_repo: true,
              default_branch: "dev",
              project_id: null,
              runtimes: ["claude", "codex"],
              session_count: 5,
              recent_session_count: 2,
              last_activity_at: "2026-12-26T10:00:00Z",
            },
            {
              root_path: "/Users/dev/code/docs-site",
              name: "docs-site",
              is_git_repo: false,
              default_branch: null,
              project_id: null,
              runtimes: ["antigravity"],
              session_count: 1,
              recent_session_count: 1,
              last_activity_at: "2026-12-26T09:00:00Z",
            },
          ],
        });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(AddProjectModal, {
          open: true,
          projects: [],
          onClose: () => {},
          onChanged: () => {},
          onOpenImportSessions: () => {
            importOpened = true;
          },
        }),
      ),
    );

    const row = await view.findByTestId("add-project-candidate-conflux");
    assert.match(row.getAttribute("title") ?? "", /曾在 Claude · Codex 使用/);
    // Zero branch badges or agent pill spam inside row text
    assert.equal((row.textContent ?? "").includes("⎇"), false);

    // Filter narrows the detected directory list
    fireEvent.change(view.getByTestId("add-project-filter-input"), { target: { value: "docs" } });
    assert.equal(view.queryByTestId("add-project-candidate-conflux"), null);
    assert.ok(view.getByTestId("add-project-candidate-docs-site"));

    // Footer link opens Import Sessions cleanly
    fireEvent.click(view.getByTestId("add-project-import-sessions-btn"));
    assert.equal(importOpened, true);
  });

  it("ApprovalCard variant=row compresses tool approval into a single row with command left and allow/deny right", async () => {
    const resolved: Array<{ decision: string; approvalId: number }> = [];
    const approval: ThreadApproval = {
      id: 77,
      thread_id: "t-ux-1",
      run_id: 1,
      kind: "command",
      state: "pending",
      decision: null,
      payload: { toolName: "Bash", command: "npm test -w apps/web" },
      created_at: "2026-12-26T10:00:00Z",
      resolved_at: null,
    };

    const view = render(
      React.createElement(ApprovalCard, {
        approval,
        variant: "row",
        onResolve: (p) => {
          resolved.push({ decision: p.decision, approvalId: p.approvalId });
        },
      }),
    );

    const card = view.getByTestId("approval-card-77");
    assert.equal(card.getAttribute("data-variant"), "row");
    assert.match(card.textContent ?? "", /Bash/);
    assert.match(card.textContent ?? "", /npm test -w apps\/web/);

    fireEvent.click(view.getByTestId("approval-accept-77"));
    await waitFor(() => assert.deepEqual(resolved, [{ decision: "accept", approvalId: 77 }]));
  });

  it("LiveActivityDock renders a 4-line masked Live Tail for running commands and expands on click", async () => {
    const tid = "t-live-tail";
    const events: ThreadEvent[] = [
      {
        seq: 1,
        thread_id: tid,
        run_id: 1,
        type: "tool",
        payload: { phase: "started", itemId: "cmd-1", tool: "commandExecution", command: "vitest run" },
        created_at: "2026-12-26T10:00:00Z",
      },
    ];
    const view = render(
      React.createElement(LiveActivityDock, {
        threadId: tid,
        events,
        transcriptItems: [],
        runs: [],
        isBusy: true,
        sessionLocked: false,
      }),
    );

    assert.ok(view.getByTestId("live-command-card"));
    assert.match(view.getByTestId("live-command-card").textContent ?? "", /\$ vitest run/);

    const qc = new QueryClient();
    activeClients.push(qc);
    act(() => {
      applyLiveEventToCache(
        qc,
        {
          id: 1,
          type: "thread.event",
          thread_id: tid,
          payload: {
            ephemeral: true,
            event: {
              seq: -1,
              after_seq: 1,
              ephemeral: true,
              thread_id: tid,
              run_id: 1,
              type: "tool",
              payload: {
                phase: "output_delta",
                itemId: "cmd-1",
                output: "line 1\nline 2\nline 3\nline 4\nline 5\nPASS 12/12",
              },
              created_at: "2026-12-26T10:00:01Z",
            },
          },
          created_at: "2026-12-26T10:00:01Z",
        },
        () => {},
      );
    });

    const tail = await view.findByTestId("live-tool-output-tail");
    assert.ok(tail.className.includes("cfx-live-tail-mask"));
    assert.equal((tail.textContent ?? "").includes("line 1"), false, "only tail 4 lines shown");
    assert.match(tail.textContent ?? "", /PASS 12\/12/);
    assert.equal(view.queryByTestId("live-tool-output"), null);

    fireEvent.click(tail);
    const full = await view.findByTestId("live-tool-output");
    assert.match(full.textContent ?? "", /line 1/);
    assert.match(full.textContent ?? "", /PASS 12\/12/);
  });

  it("AgentWorkbench supports docked single-row approval, failed command auto-expand, quote lip, expandable composer, and Shift+Tab Plan toggle", async () => {
    const thread = makeThread();
    const sentPrompts: string[] = [];
    const switchedModes: string[] = [];

    const events: ThreadEvent[] = [
      {
        seq: 1,
        thread_id: thread.id,
        run_id: 1,
        type: "tool",
        payload: {
          title: "Bash",
          command: "npm test -w apps/web",
          status: "failed",
          exitCode: 1,
          output: "FAIL expected true to be false",
        },
        created_at: "2026-12-26T10:00:01Z",
      },
      {
        seq: 2,
        thread_id: thread.id,
        run_id: 1,
        type: "text",
        payload: { text: "发现测试失败，需要先修复断言再重跑。" },
        created_at: "2026-12-26T10:00:02Z",
      },
    ];
    const pendingApprovals: ThreadApproval[] = [
      {
        id: 88,
        thread_id: thread.id,
        run_id: 2,
        kind: "command",
        state: "pending",
        decision: null,
        payload: { toolName: "Bash", command: "git status --short" },
        created_at: "2026-12-26T10:00:03Z",
        resolved_at: null,
      },
    ];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith(`/threads/${thread.id}`)) {
        return jsonRes({
          thread,
          runs: [],
          pending_approvals: pendingApprovals,
          checkpoints: [],
          pending_elicitations: [],
          background_tasks: [],
        });
      }
      if (url.includes(`/threads/${thread.id}/events`)) {
        return jsonRes({ events });
      }
      if (url.includes(`/threads/${thread.id}/commands`)) {
        return jsonRes({ commands: [] });
      }
      if (url.endsWith(`/threads/${thread.id}/prompt`) && init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}")) as { prompt?: string };
        sentPrompts.push(body.prompt ?? "");
        return jsonRes({ ok: true });
      }
      if (url.endsWith(`/threads/${thread.id}/approval-mode`) && init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}")) as { approval_mode?: string };
        switchedModes.push(body.approval_mode ?? "");
        return jsonRes({ ok: true });
      }
      return jsonRes({});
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

    // 1. Single-row approval docked above composer
    const approvalDock = await view.findByTestId("workbench-approval-dock");
    const rowCard = view.getByTestId("approval-card-88");
    assert.ok(approvalDock.contains(rowCard));
    assert.equal(rowCard.getAttribute("data-variant"), "row");

    // 2. Failed tool card auto-expands & exposes 1-click copy error
    const copyErrBtn = view.getByTestId("tool-copy-error-btn");
    fireEvent.click(copyErrBtn);
    await waitFor(() => assert.equal(copiedTexts.length, 1));
    assert.match(copiedTexts[0], /FAIL expected true to be false/);

    // 3. Quote action docks quote lip & prepends quote on send
    fireEvent.click(view.getByTestId("msg-quote-btn"));
    const quoteLip = view.getByTestId("composer-quote-lip");
    assert.match(quoteLip.textContent ?? "", /发现测试失败/);

    // 4. Expandable composer switches Enter to newline and Ctrl+Enter to send
    const composer = view.getByTestId("workbench-composer-input") as HTMLTextAreaElement;
    fireEvent.click(view.getByTestId("composer-expand-btn"));
    assert.equal(view.getByTestId("composer-card").getAttribute("data-expanded"), "true");
    fireEvent.change(composer, { target: { value: "请只修那个断言" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    assert.equal(sentPrompts.length, 0, "plain Enter does not submit while expanded");
    fireEvent.keyDown(composer, { key: "Enter", ctrlKey: true });
    await waitFor(() => assert.equal(sentPrompts.length, 1));
    assert.match(sentPrompts[0], /^> 发现测试失败/);
    assert.match(sentPrompts[0], /请只修那个断言$/);
    await waitFor(() => assert.equal(view.queryByTestId("composer-quote-lip"), null));

    // 5. Shift+Tab cycles into Plan mode
    fireEvent.keyDown(composer, { key: "Tab", shiftKey: true });
    await waitFor(() => assert.deepEqual(switchedModes, ["plan"]));
  });

  it("AgentWorkbench keeps quiet helper copy and clickable starter pills on empty new sessions", async () => {
    const thread = makeThread({ id: "t-empty-1" });
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(`/threads/${thread.id}`)) {
        return jsonRes({
          thread,
          runs: [],
          pending_approvals: [],
          checkpoints: [],
          pending_elicitations: [],
          background_tasks: [],
        });
      }
      if (url.includes(`/threads/${thread.id}/events`)) {
        return jsonRes({ events: [] });
      }
      return jsonRes({});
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

    const empty = await view.findByTestId("workbench-empty-session");
    assert.match(empty.textContent ?? "", /Shift\+Tab/);
    fireEvent.click(view.getByText("检查最近改动并跑一遍测试"));
    const input = view.getByTestId("workbench-composer-input") as HTMLTextAreaElement;
    assert.equal(input.value, "检查最近改动并跑一遍测试");
  });
});
