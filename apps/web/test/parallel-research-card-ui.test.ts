import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React, { useRef } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AgentThread, LiveBackgroundTask, ThreadEvent } from "@conflux/shared";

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

const { act, cleanup, fireEvent, render } = await import("@testing-library/react");
const {
  ParallelResearchCard,
  buildRealtimeExecutionModel,
} = await import("../src/components/ParallelResearchCard.tsx");
const { WorkspaceOverviewPopover } = await import("../src/components/WorkspaceOverviewPane.tsx");
const {
  clearAllLiveOverlays,
  dispatchLiveFrame,
  emptyLiveOverlay,
} = await import("../src/live-overlay.ts");

function withQueryClient(node: React.ReactElement) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0 } },
  });
  return React.createElement(QueryClientProvider, { client: qc }, node);
}

function makeThread(overrides: Partial<AgentThread> = {}): AgentThread {
  return {
    id: "thr-live-1",
    project_id: 1,
    name: "Release Audit",
    kind: "managed",
    runtime: "claude",
    state: "idle",
    approval_mode: "ask",
    incoming_call_mode: "auto",
    host: "local",
    workdir: "/tmp/conflux",
    worktree_path: null,
    worktree_branch: "dev",
    base_branch: "dev",
    created_at: "2026-12-27T00:00:00Z",
    updated_at: "2026-12-27T00:00:00Z",
    ...overrides,
  };
}

describe("ParallelResearchCard (real-time data stream only)", () => {
  afterEach(() => {
    clearAllLiveOverlays();
    cleanup();
  });

  it("renders honest Idle standby state with zero fake demo strings when no execution is active", () => {
    const view = render(
      withQueryClient(
        React.createElement(ParallelResearchCard, {
          open: true,
          inline: true,
          thread: makeThread({ state: "idle", name: "Empty Session" }),
          eventsOverride: [],
          contextUsageOverride: null,
          sdkSubagentsOverride: [],
        }),
      ),
    );

    const card = view.getByTestId("parallel-research-card");
    assert.equal(card.getAttribute("data-mode"), "live");
    assert.equal(card.getAttribute("data-phase"), "idle");
    assert.equal(view.getByTestId("research-status-pill").textContent?.trim(), "Idle");
    assert.ok(view.getByTestId("research-idle-hint"));
    assert.equal(view.getByTestId("research-stat-sources").textContent?.trim(), "0");
    assert.equal(view.getByTestId("research-stat-tokens").textContent?.trim(), "0");
    assert.doesNotMatch(card.textContent ?? "", /e-bike|Prodigy|Aventon|Priority Current/i);
  });

  it("streams real SSE overlay frames (Planning -> working + api_retry -> Writing -> live tokens) and wires Stop", () => {
    const stoppedTasks: string[] = [];
    const interrupted: string[] = [];
    const startMs = Date.now() - 3200;
    const thread = makeThread({ id: "thr-sse-1", state: "running", name: "Parallel Audit" });
    const bgTasks: LiveBackgroundTask[] = [
      {
        task_id: "bg-1",
        description: "Audit HTTP routes",
        status: "running",
        started_at_ms: startMs,
        last_tool_name: "grep_search",
        usage: { total_tokens: 2400, tool_uses: 3, duration_ms: 0 },
      },
      {
        task_id: "bg-2",
        description: "Inspect DB migrations",
        status: "completed",
        started_at_ms: startMs,
        last_tool_name: "read_file",
        summary: "All 38 migrations verified clean",
        usage: { total_tokens: 1800, tool_uses: 2, duration_ms: 2100 },
      },
    ];
    const events: ThreadEvent[] = [
      {
        seq: 1,
        thread_id: thread.id,
        run_id: 1,
        type: "user",
        payload: { text: "Audit server routes and DB migrations in parallel" },
        created_at: new Date(startMs).toISOString(),
      },
    ];

    const view = render(
      withQueryClient(
        React.createElement(ParallelResearchCard, {
          open: true,
          inline: true,
          thread,
          backgroundTasks: bgTasks,
          eventsOverride: events,
          contextUsageOverride: null,
          sdkSubagentsOverride: [],
          onStopTask: (id) => {
            stoppedTasks.push(id);
          },
          onInterruptThread: (id) => {
            interrupted.push(id);
          },
        }),
      ),
    );

    assert.equal(view.getByTestId("research-status-pill").textContent?.trim(), "1 working");
    assert.match(view.getByTestId("parallel-research-card").textContent ?? "", /Audit server routes/);
    assert.match(view.getByTestId("parallel-research-card").textContent ?? "", /Split into 2 parallel tasks/);

    // Completed subagent auto-collapses and shows real summary; running one stays expanded
    assert.equal(view.getByTestId("research-agent-task:bg-2").getAttribute("data-open"), "false");
    assert.equal(view.getByTestId("research-agent-task:bg-1").getAttribute("data-open"), "true");
    assert.match(
      view.getByTestId("research-agent-summary-task:bg-2").textContent ?? "",
      /All 38 migrations verified clean/,
    );

    // Push real SSE token_usage, api_retry notice, and streaming text delta frames
    act(() => {
      dispatchLiveFrame(thread.id, {
        seq: 10,
        thread_id: thread.id,
        run_id: 1,
        after_seq: 1,
        type: "status",
        payload: { phase: "token_usage", usage: { total_tokens: 9400 } },
        created_at: new Date().toISOString(),
      });
      dispatchLiveFrame(thread.id, {
        seq: 11,
        thread_id: thread.id,
        run_id: 1,
        after_seq: 1,
        type: "status",
        payload: { phase: "api_retry", text: "Rate limited, retrying in 1s" },
        created_at: new Date().toISOString(),
      });
      dispatchLiveFrame(thread.id, {
        seq: 12,
        thread_id: thread.id,
        run_id: 1,
        after_seq: 1,
        type: "text",
        payload: { phase: "delta", delta: "Summary of audit:\n1. Routes verified.\n2. Migrations clean." },
        created_at: new Date().toISOString(),
      });
    });

    assert.equal(view.getByTestId("research-stat-tokens").textContent?.trim(), "9.4k");
    assert.equal(view.getByTestId("research-answer-heading").textContent?.trim(), "Writing answer");
    assert.match(view.getByTestId("research-answer-section").textContent ?? "", /Routes verified/);

    // Clicking Stop stops running background tasks AND interrupts the managed thread
    fireEvent.click(view.getByTestId("research-action-btn"));
    assert.deepEqual(stoppedTasks, ["bg-1"]);
    assert.deepEqual(interrupted, [thread.id]);
  });

  it("freezes elapsed time and renders Done with Answer once turn events complete", () => {
    const t0 = "2026-12-27T10:00:00.000Z";
    const t1 = "2026-12-27T10:00:04.200Z";
    const t2 = "2026-12-27T10:00:06.500Z";
    const model = buildRealtimeExecutionModel({
      thread: makeThread({ state: "idle" }),
      events: [
        { seq: 1, thread_id: "thr-live-1", run_id: 1, type: "user", payload: { text: "Check git diff" }, created_at: t0 },
        {
          seq: 2,
          thread_id: "thr-live-1",
          run_id: 1,
          type: "tool",
          payload: { toolCallId: "tc-1", name: "grep_search", query: "startHttpServer", status: "completed" },
          created_at: t1,
        },
        {
          seq: 3,
          thread_id: "thr-live-1",
          run_id: 1,
          type: "text",
          payload: { text: "Everything is clean.\n1. Zero stale references." },
          created_at: t2,
        },
      ],
      overlay: emptyLiveOverlay(),
      subagents: [],
      sdkSubagents: [],
      backgroundTasks: [],
      peerCalls: [],
      contextUsage: {
        total_tokens: 5200,
        input_tokens: 4000,
        output_tokens: 1200,
      } as unknown as import("@conflux/shared").ThreadContextUsage,
      nowMs: Date.parse("2026-12-27T10:05:00.000Z"),
    });

    assert.equal(model.phase, "done");
    assert.equal(model.writingDone, true);
    assert.equal(model.elapsedMs, 6500);
    assert.equal(model.tokens, 5200);
    assert.equal(model.sources, 1);
    assert.deepEqual(model.answerTakeaways, ["Zero stale references."]);
  });

  it("expands alongside WorkspaceOverviewPopover and clicks inside it do not dismiss Overview", () => {
    let closedCount = 0;

    function Harness() {
      const anchorRef = useRef<HTMLButtonElement>(null);
      return React.createElement(
        "div",
        null,
        React.createElement("button", { ref: anchorRef, type: "button" }, "概览"),
        React.createElement(WorkspaceOverviewPopover, {
          open: true,
          anchorRef,
          onClose: () => {
            closedCount += 1;
          },
          onOpenFullPanel: () => {},
          thread: makeThread({ kind: "external", origin: "hook_mcp" }),
          branch: "dev",
          isGitRepo: true,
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

    const view = render(withQueryClient(React.createElement(Harness)));
    assert.ok(view.getByTestId("workspace-overview-popover"));
    assert.ok(view.getByTestId("parallel-research-card"));

    fireEvent.mouseDown(view.getByTestId("research-action-btn"));
    fireEvent.click(view.getByTestId("research-action-btn"));
    assert.equal(closedCount, 0);
  });
});
