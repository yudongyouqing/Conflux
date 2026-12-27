import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  AgentThread,
  ArchivedSessionSummary,
  CliProbeEntry,
  Message,
  ThreadEvent,
  ThreadTranscriptResponse,
} from "@conflux/shared";
import { clearAllLiveOverlays } from "../src/live-overlay.ts";

const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", {
  url: "http://localhost:3120/",
});
const g = globalThis as Record<string, unknown>;
g.window = dom.window;
g.document = dom.window.document;
Object.defineProperty(globalThis, "navigator", {
  value: Object.assign(dom.window.navigator, {
    clipboard: {
      writeText: async () => {},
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

const { cleanup, fireEvent, render, screen, waitFor } = await import("@testing-library/react");
const { NewWorkspaceModal } = await import("../src/components/NewWorkspaceModal.tsx");
const { ModelEffortSelect } = await import("../src/components/ModelEffortSelect.tsx");
const { AgentWorkbench } = await import("../src/components/AgentWorkbench.tsx");
const { CallHistoryModal } = await import("../src/components/ConnectAndHistoryModals.tsx");
const { ImportSessionsModal } = await import("../src/components/ImportSessionsModal.tsx");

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
    id: "t-dlg-1",
    project_id: 1,
    name: "Claude-对话",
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
      { id: "auto", name: "Auto" },
    ],
  },
  {
    runtime: "codex",
    available: true,
    binary_path: "/usr/bin/codex",
    version: "0.9.0",
    default_model: "gpt-5.3-codex",
    models: ["gpt-5.3-codex"],
    default_mode: "ask",
  },
  {
    runtime: "antigravity",
    available: false,
    binary_path: null,
    version: null,
    default_model: null,
    models: [],
    default_mode: "ask",
  },
];

const MODAL_PROBES: CliProbeEntry[] = [
  {
    runtime: "claude",
    available: true,
    binary_path: "/usr/bin/claude",
    version: "2.0.0",
    default_model: "claude-sonnet-4-6",
    models: ["claude-sonnet-4-6"],
    default_mode: "ask",
  },
  {
    runtime: "codex",
    available: false,
    binary_path: null,
    version: null,
    default_model: null,
    models: [],
    default_mode: "ask",
  },
  {
    runtime: "antigravity",
    available: true,
    binary_path: "/usr/bin/agy",
    version: "1.5.15",
    default_model: null,
    models: [],
    default_mode: "ask",
  },
];

beforeEach(() => {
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

describe("Dialog & composer UX closure", () => {
  it("NewWorkspaceModal renders a compact single-row engine bar with availability dot and tooltip", async () => {
    const view = render(
      React.createElement(NewWorkspaceModal, {
        open: true,
        projects: [],
        cliProbes: MODAL_PROBES,
        onClose: () => {},
        onCreated: () => {},
      }),
    );

    const claude = view.getByTestId("engine-card-claude");
    assert.ok((claude.textContent ?? "").includes("Claude Code"));
    assert.equal((claude.textContent ?? "").includes("2.0.0"), false, "version micro-text stays out of the row");
    assert.equal(claude.getAttribute("title"), "2.0.0");
    assert.ok(claude.querySelector("span[class*='bg-success']"), "ready engine shows availability dot");

    const codex = view.getByTestId("engine-card-codex");
    assert.ok((codex.textContent ?? "").includes("Codex"));
    assert.equal((codex.textContent ?? "").includes("未检测到"), false, "missing-engine micro-text stays out of the row");
    assert.equal(codex.getAttribute("title"), "未检测到");
    assert.ok(codex.querySelector("span[class*='bg-line-strong']"), "missing engine shows muted dot");

    const modalText = view.getByTestId("new-workspace-modal").textContent ?? "";
    assert.equal(modalText.includes("通过 gh 检出"), false, "verbose PR copy removed");

    assert.ok(view.getByTestId("new-workspace-dir-input"));
    assert.ok(view.getByTestId("ws-mode-direct"));
    assert.ok(view.getByTestId("ws-mode-worktree"));
    assert.ok(view.getByTestId("ws-mode-pr"));
    assert.ok(view.getByText("新建会话"));
    assert.equal(view.queryByText("新建工作区"), null);

    const advToggle = view.getByTestId("new-workspace-advanced-toggle");
    assert.equal(advToggle.getAttribute("aria-expanded"), "false");
    fireEvent.click(advToggle);
    assert.equal(advToggle.getAttribute("aria-expanded"), "true");
    assert.ok(view.getByTestId("new-workspace-initial-prompt"));
    assert.ok(view.getByTestId("new-workspace-sandbox-toggle"));
  });

  it("ModelEffortSelect keeps single-engine Model+Effort selection without a compound agent rail", async () => {
    const picked: Array<[string, string]> = [];
    render(
      React.createElement(ModelEffortSelect, {
        testId: "solo-select",
        ariaLabel: "切换模型与思考强度",
        options: [
          { value: "claude-sonnet-4-6", label: "Sonnet", efforts: ["low", "high"], defaultEffort: "high" },
        ],
        modelValue: "claude-sonnet-4-6",
        effortValue: "high",
        onChange: (m, e) => picked.push([m, e]),
      }),
    );

    fireEvent.click(screen.getByTestId("solo-select"));
    await screen.findByTestId("solo-select-menu");
    assert.equal(
      document.querySelector('[data-testid^="model-effort-runtime-"]'),
      null,
      "model selector stays single-engine with no agent rail",
    );
    fireEvent.click(screen.getByTestId("solo-select-option-claude-sonnet-4-6"));
    await screen.findByTestId("solo-select-effort-submenu");
    fireEvent.click(screen.getByTestId("solo-select-effort-low"));
    assert.deepEqual(picked, [["claude-sonnet-4-6", "low"]]);
  });

  it("managed timeline collapses consecutive read-only tool steps and keeps failed tools expanded", async () => {
    const thread = makeThread({ id: "t-ro-1" });
    const events: ThreadEvent[] = [
      {
        seq: 1,
        thread_id: thread.id,
        run_id: 1,
        type: "tool",
        payload: { title: "Read", path: "a.ts", status: "completed" },
        created_at: "2026-12-26T10:00:01Z",
      },
      {
        seq: 2,
        thread_id: thread.id,
        run_id: 1,
        type: "tool",
        payload: { title: "Grep", pattern: "useEffect", status: "completed" },
        created_at: "2026-12-26T10:00:02Z",
      },
      {
        seq: 3,
        thread_id: thread.id,
        run_id: 1,
        type: "text",
        payload: { text: "我先看看这些文件。" },
        created_at: "2026-12-26T10:00:03Z",
      },
      {
        seq: 4,
        thread_id: thread.id,
        run_id: 1,
        type: "tool",
        payload: {
          title: "Bash",
          command: "npm test",
          status: "failed",
          exitCode: 1,
          output: "FAIL expected true to be false",
        },
        created_at: "2026-12-26T10:00:04Z",
      },
      {
        seq: 5,
        thread_id: thread.id,
        run_id: 1,
        type: "text",
        payload: { text: "测试挂了，我先修一下。" },
        created_at: "2026-12-26T10:00:05Z",
      },
    ];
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
        return jsonRes({ events });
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

    const group = await view.findByTestId("readonly-tool-group");
    const toggle = view.getByTestId("readonly-tool-group-toggle");
    assert.match(toggle.textContent ?? "", /已查阅 2 步/);
    assert.equal(toggle.getAttribute("aria-expanded"), "false");
    const groupTools = group.querySelectorAll('[data-testid="timeline-tool-card"]');
    assert.equal(groupTools.length, 2);

    const copyErrBtn = view.getByTestId("tool-copy-error-btn");
    assert.equal(group.contains(copyErrBtn), false, "failed bash stays outside the read-only group");

    fireEvent.click(toggle);
    assert.equal(toggle.getAttribute("aria-expanded"), "true");
  });

  it("managed timeline nests read-only runs inside an expanded process group", async () => {
    const thread = makeThread({ id: "t-ro-nested" });
    const events: ThreadEvent[] = [
      {
        seq: 1,
        thread_id: thread.id,
        run_id: 1,
        type: "thinking",
        payload: { text: "先摸清结构再动手" },
        created_at: "2026-12-26T10:00:01Z",
      },
      {
        seq: 2,
        thread_id: thread.id,
        run_id: 1,
        type: "tool",
        payload: { title: "Read", path: "a.ts", status: "completed" },
        created_at: "2026-12-26T10:00:02Z",
      },
      {
        seq: 3,
        thread_id: thread.id,
        run_id: 1,
        type: "tool",
        payload: { title: "Grep", pattern: "useEffect", status: "completed" },
        created_at: "2026-12-26T10:00:03Z",
      },
      {
        seq: 4,
        thread_id: thread.id,
        run_id: 1,
        type: "tool",
        payload: { title: "Glob", pattern: "**/*.ts", status: "completed" },
        created_at: "2026-12-26T10:00:04Z",
      },
      {
        seq: 5,
        thread_id: thread.id,
        run_id: 1,
        type: "tool",
        payload: {
          title: "Bash",
          command: "npm test",
          status: "failed",
          exitCode: 1,
          output: "FAIL expected true to be false",
        },
        created_at: "2026-12-26T10:00:05Z",
      },
      {
        seq: 6,
        thread_id: thread.id,
        run_id: 1,
        type: "text",
        payload: { text: "测试挂了，我先修一下。" },
        created_at: "2026-12-26T10:00:06Z",
      },
    ];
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
        return jsonRes({ events });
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

    await waitFor(() => assert.ok(view.getByTestId("thinking-process-group")));
    assert.equal(view.queryByTestId("readonly-tool-group"), null, "nested rows stay unmounted while collapsed");

    fireEvent.click(view.getByTestId("thinking-process-group-toggle"));
    const group = await view.findByTestId("readonly-tool-group");
    assert.match(view.getByTestId("readonly-tool-group-toggle").textContent ?? "", /已查阅 3 步/);
    assert.equal(group.querySelectorAll('[data-testid="timeline-tool-card"]').length, 3);
    assert.equal(group.contains(view.getByTestId("tool-copy-error-btn")), false, "failed bash stays direct");
  });

  it("managed timeline leaves a single read-only tool step ungrouped", async () => {
    const thread = makeThread({ id: "t-ro-single" });
    const events: ThreadEvent[] = [
      {
        seq: 1,
        thread_id: thread.id,
        run_id: 1,
        type: "tool",
        payload: { title: "Read", path: "a.ts", status: "completed" },
        created_at: "2026-12-26T10:00:01Z",
      },
      {
        seq: 2,
        thread_id: thread.id,
        run_id: 1,
        type: "text",
        payload: { text: "看完了。" },
        created_at: "2026-12-26T10:00:02Z",
      },
    ];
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
        return jsonRes({ events });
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

    await waitFor(() => assert.equal(view.getAllByTestId("timeline-tool-card").length, 1));
    assert.equal(view.queryByTestId("readonly-tool-group"), null);
  });

  it("external transcript collapses consecutive read-only tool pairs and never hides errors", async () => {
    const thread = makeThread({
      id: "obs-ro-1",
      kind: "external",
      origin: "observed",
      runtime: "claude",
      transcript_path: "/tmp/sess.jsonl",
      transcript_available: true,
    });
    const at = (n: number) => `2026-12-01T10:0${n}:00Z`;
    const transcript: ThreadTranscriptResponse = {
      thread_id: thread.id,
      runtime: "claude",
      available: true,
      items: [
        { id: "u1", role: "user", kind: "text", text: "看看这个项目", timestamp: at(0), raw_offset: 1 },
        {
          id: "tu1",
          role: "tool",
          kind: "tool_use",
          text: "",
          tool_name: "Read",
          tool_input: '{"file_path":"a.ts"}',
          timestamp: at(1),
          raw_offset: 2,
        },
        { id: "tr1", role: "tool", kind: "tool_result", text: "contents", timestamp: at(1), raw_offset: 3 },
        {
          id: "tu2",
          role: "tool",
          kind: "tool_use",
          text: "",
          tool_name: "Grep",
          tool_input: '{"pattern":"foo"}',
          timestamp: at(2),
          raw_offset: 4,
        },
        { id: "tr2", role: "tool", kind: "tool_result", text: "hits", timestamp: at(2), raw_offset: 5 },
        { id: "a1", role: "assistant", kind: "text", text: "结构清楚了。", timestamp: at(3), raw_offset: 6 },
        {
          id: "tu3",
          role: "tool",
          kind: "tool_use",
          text: "",
          tool_name: "Read",
          tool_input: '{"file_path":"gone.ts"}',
          timestamp: at(4),
          raw_offset: 7,
        },
        {
          id: "tr3",
          role: "tool",
          kind: "tool_result",
          text: "no such file",
          is_error: true,
          timestamp: at(4),
          raw_offset: 8,
        },
        { id: "a2", role: "assistant", kind: "text", text: "看完了。", timestamp: at(5), raw_offset: 9 },
      ],
      next_cursor: 20,
      has_more_before: false,
    };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes(`/threads/${thread.id}/transcript`)) return jsonRes(transcript);
      if (url.includes(`/threads/${thread.id}`)) {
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

    const group = await view.findByTestId("readonly-tool-group");
    const toggle = view.getByTestId("readonly-tool-group-toggle");
    assert.match(toggle.textContent ?? "", /已查阅 2 步/);
    assert.equal(toggle.getAttribute("aria-expanded"), "false");
    assert.equal(group.querySelectorAll('[data-testid="transcript-tool-pair-card"]').length, 2);
    assert.equal((group.textContent ?? "").includes("no such file"), false, "failed read stays outside");

    fireEvent.click(toggle);
    assert.equal(toggle.getAttribute("aria-expanded"), "true");
  });

  it("external transcript nests read-only runs inside an expanded process group", async () => {
    const thread = makeThread({
      id: "obs-ro-2",
      kind: "external",
      origin: "observed",
      runtime: "claude",
      transcript_path: "/tmp/sess2.jsonl",
      transcript_available: true,
    });
    const at = (n: number) => `2026-12-01T10:0${n}:00Z`;
    const transcript: ThreadTranscriptResponse = {
      thread_id: thread.id,
      runtime: "claude",
      available: true,
      items: [
        { id: "u1", role: "user", kind: "text", text: "通读一下代码", timestamp: at(0), raw_offset: 1 },
        { id: "t1", role: "assistant", kind: "thinking", text: "按依赖顺序读", timestamp: at(1), raw_offset: 2 },
        {
          id: "tu1",
          role: "tool",
          kind: "tool_use",
          text: "",
          tool_name: "Read",
          tool_input: '{"file_path":"a.ts"}',
          timestamp: at(2),
          raw_offset: 3,
        },
        { id: "tr1", role: "tool", kind: "tool_result", text: "contents", timestamp: at(2), raw_offset: 4 },
        {
          id: "tu2",
          role: "tool",
          kind: "tool_use",
          text: "",
          tool_name: "Grep",
          tool_input: '{"pattern":"foo"}',
          timestamp: at(3),
          raw_offset: 5,
        },
        { id: "tr2", role: "tool", kind: "tool_result", text: "hits", timestamp: at(3), raw_offset: 6 },
        {
          id: "tu3",
          role: "tool",
          kind: "tool_use",
          text: "",
          tool_name: "Glob",
          tool_input: '{"pattern":"**/*.ts"}',
          timestamp: at(4),
          raw_offset: 7,
        },
        { id: "tr3", role: "tool", kind: "tool_result", text: "files", timestamp: at(4), raw_offset: 8 },
        { id: "a1", role: "assistant", kind: "text", text: "读完了。", timestamp: at(5), raw_offset: 9 },
      ],
      next_cursor: 20,
      has_more_before: false,
    };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes(`/threads/${thread.id}/transcript`)) return jsonRes(transcript);
      if (url.includes(`/threads/${thread.id}`)) {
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

    await waitFor(() => assert.ok(view.getByTestId("thinking-process-group")));
    assert.equal(view.queryByTestId("readonly-tool-group"), null, "nested rows stay unmounted while collapsed");

    fireEvent.click(view.getByTestId("thinking-process-group-toggle"));
    const group = await view.findByTestId("readonly-tool-group");
    assert.match(view.getByTestId("readonly-tool-group-toggle").textContent ?? "", /已查阅 3 步/);
    assert.equal(group.querySelectorAll('[data-testid="transcript-tool-pair-card"]').length, 3);
  });

  it("CallHistoryModal keeps clean A → B headers and hides raw trace ids", () => {
    const calls: Message[] = [
      {
        id: 1,
        edge_id: null,
        from_session: "s-arch",
        to_session: "s-review",
        from_name: "架构师",
        to_name: "评审员",
        question: "这个方案可行吗？",
        reply: "可行，注意并发。",
        status: "replied",
        room_id: null,
        trace_id: "trace-internal-9931",
        hop_count: 1,
        created_at: "2026-12-26T10:00:00Z",
        replied_at: "2026-12-26T10:01:00Z",
      },
    ];
    const view = render(
      React.createElement(CallHistoryModal, { open: true, onClose: () => {}, calls }),
    );
    const text = view.getByTestId("call-history-modal").textContent ?? "";
    assert.match(text, /架构师 → 评审员/);
    assert.match(text, /已回复/);
    assert.equal(text.includes("trace-internal-9931"), false);
  });

  it("ImportSessionsModal aligns rounded surface tokens with AddProjectModal and keeps keyboard navigation", async () => {
    const sessions: ArchivedSessionSummary[] = [
      {
        runtime: "claude",
        external_session_id: "ext-a",
        cwd: "/Users/dev/code/Conflux",
        title: "修复登录回调",
        transcript_path: "/tmp/ext-a.jsonl",
        last_activity_at: "2026-12-06T12:00:00Z",
        source_variant: "claude-cli",
        already_imported: false,
      },
      {
        runtime: "codex",
        external_session_id: "ext-b",
        cwd: "/Users/dev/code/Conflux",
        title: "补齐测试",
        transcript_path: "/tmp/ext-b.jsonl",
        last_activity_at: "2026-12-06T11:00:00Z",
        source_variant: "codex-cli",
        already_imported: false,
      },
    ];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).includes("/threads/archive")) return jsonRes({ sessions });
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(ImportSessionsModal, {
          open: true,
          projects: [],
          onClose: () => {},
          onImported: () => {},
        }),
      ),
    );

    const rows = await waitFor(() => {
      const found = view.getAllByTestId("import-session-row");
      assert.equal(found.length, 2);
      return found;
    });

    const dialog = view.getByRole("dialog");
    assert.ok(dialog.className.includes("rounded-[24px]"));
    assert.ok(dialog.className.includes("shadow-overlay"));
    const listbox = view.getByRole("listbox");
    assert.ok(listbox.className.includes("divide-y"), "hairline row separation kept");

    fireEvent.keyDown(rows[0], { key: "ArrowDown" });
    assert.equal(dom.window.document.activeElement, rows[1], "ArrowDown moves focus between rows");
    fireEvent.keyDown(rows[1], { key: " " });
    assert.ok(view.getAllByTestId("import-session-row")[0].getAttribute("aria-selected") !== null);
  });
});
