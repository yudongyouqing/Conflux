import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AgentThread, LiveBackgroundTask, ThreadEvent } from "@conflux/shared";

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

const { act, cleanup, render } = await import("@testing-library/react");
const {
  ParallelResearchCard,
  buildRealtimeExecutionModel,
} = await import("../src/components/ParallelResearchCard.tsx");
const { clearAllLiveOverlays, emptyLiveOverlay } = await import("../src/live-overlay.ts");

function withQueryClient(node: React.ReactElement) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0 } },
  });
  return React.createElement(QueryClientProvider, { client: qc }, node);
}

function makeThread(overrides: Partial<AgentThread> = {}): AgentThread {
  return {
    id: "thr-perf-1",
    project_id: 1,
    name: "Perf Session",
    kind: "managed",
    runtime: "claude",
    state: "idle",
    approval_mode: "ask",
    incoming_call_mode: "auto",
    host: "local",
    workdir: "/tmp/conflux",
    worktree_path: null,
    worktree_branch: null,
    base_branch: null,
    created_at: "2026-12-27T00:00:00Z",
    updated_at: "2026-12-27T00:00:00Z",
    ...overrides,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("ParallelResearchCard render perf (#691)", () => {
  afterEach(() => {
    clearAllLiveOverlays();
    cleanup();
  });

  it("elapsed text ticks in the leaf without churning model-driven nodes", async () => {
    const startMs = Date.now() - 1200;
    const thread = makeThread({ state: "running" });
    const bgTasks: LiveBackgroundTask[] = [
      {
        task_id: "bg-perf",
        description: "Long running audit",
        status: "running",
        started_at_ms: startMs,
        usage: { total_tokens: 100, tool_uses: 1, duration_ms: 0 },
      },
    ];
    const rawEvents: ThreadEvent[] = [
      {
        seq: 1,
        thread_id: thread.id,
        run_id: 1,
        type: "user",
        payload: { text: "run the perf audit" },
        created_at: new Date(startMs).toISOString(),
      },
    ];
    // Every realtime-model build reads `events.length`; counting those reads
    // counts full model rebuilds exactly (a card-level 100ms tick would drive
    // one rebuild per tick).
    let modelBuildReads = 0;
    const events = new Proxy(rawEvents, {
      get(target, prop, receiver) {
        if (prop === "length") modelBuildReads += 1;
        return Reflect.get(target, prop, receiver);
      },
    });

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
        }),
      ),
    );

    const baselineReads = modelBuildReads;
    assert.ok(baselineReads > 0, "the initial render builds the realtime model");

    const timeEl = view.getByTestId("research-stat-time");
    const pillEl = view.getByTestId("research-status-pill");
    const firstTime = timeEl.textContent ?? "";

    const pillMutations: MutationRecord[] = [];
    const observer = new dom.window.MutationObserver((records) => {
      pillMutations.push(...records);
    });
    observer.observe(pillEl, { childList: true, subtree: true, characterData: true });

    await act(async () => {
      await sleep(450);
    });

    observer.disconnect();
    const laterTime = timeEl.textContent ?? "";
    assert.notEqual(laterTime, firstTime, "the leaf stopwatch keeps ticking while running");
    assert.match(laterTime, /^\d+\.\ds$/, "formatted seconds text");
    assert.equal(
      modelBuildReads,
      baselineReads,
      "no full realtime-model rebuilds fire on the 100ms cadence",
    );
    assert.equal(
      pillMutations.length,
      0,
      "model-driven nodes must not re-render from the 100ms timer",
    );
  });

  it("closed card renders nothing and skips model rebuilds even as SSE deltas arrive", async () => {
    const thread = makeThread({ state: "running" });
    const rawEvents: ThreadEvent[] = [
      {
        seq: 1,
        thread_id: thread.id,
        run_id: 1,
        type: "user",
        payload: { text: "background work" },
        created_at: new Date().toISOString(),
      },
    ];
    let modelBuildReads = 0;
    const events = new Proxy(rawEvents, {
      get(target, prop, receiver) {
        if (prop === "length") modelBuildReads += 1;
        return Reflect.get(target, prop, receiver);
      },
    });

    const view = render(
      withQueryClient(
        React.createElement(ParallelResearchCard, {
          open: false,
          inline: true,
          thread,
          eventsOverride: events,
          contextUsageOverride: null,
          sdkSubagentsOverride: [],
        }),
      ),
    );
    assert.equal(view.queryByTestId("parallel-research-card"), null, "closed card renders nothing");
    assert.equal(modelBuildReads, 0, "closed card never builds the realtime model");

    // Deltas keep arriving while closed; the card must stay absent and the
    // model must stay unbuilt until it actually opens.
    const { dispatchLiveFrame } = await import("../src/live-overlay.ts");
    act(() => {
      dispatchLiveFrame(thread.id, {
        seq: 10,
        thread_id: thread.id,
        run_id: 1,
        after_seq: 1,
        type: "text",
        payload: { phase: "delta", delta: "streamed while closed" },
        created_at: new Date().toISOString(),
      });
    });
    await sleep(120);
    assert.equal(view.queryByTestId("parallel-research-card"), null);
    assert.equal(modelBuildReads, 0, "SSE deltas while closed trigger zero model rebuilds");

    view.rerender(
      withQueryClient(
        React.createElement(ParallelResearchCard, {
          open: true,
          inline: true,
          thread,
          eventsOverride: events,
          contextUsageOverride: null,
          sdkSubagentsOverride: [],
        }),
      ),
    );
    assert.ok(view.getByTestId("parallel-research-card"), "reopening renders the card");
    assert.ok(modelBuildReads > 0, "opening builds the model on demand");
    assert.match(view.getByTestId("parallel-research-card").textContent ?? "", /background work/);
  });

  it("streaming answer preview parses only the first 4KB; completed answers parse in full", () => {
    const deepBullet = "- deep takeaway beyond the streaming window";
    const longText = [
      "- first streaming takeaway",
      "x".repeat(256 * 1024),
      deepBullet,
    ].join("\n");
    const t0 = new Date(Date.now() - 60_000).toISOString();
    const mkEvents = (): ThreadEvent[] => [
      { seq: 1, thread_id: "thr-perf-1", run_id: 1, type: "user", payload: { text: "write" }, created_at: t0 },
      { seq: 2, thread_id: "thr-perf-1", run_id: 1, type: "text", payload: { text: longText }, created_at: t0 },
    ];

    const streaming = buildRealtimeExecutionModel({
      thread: makeThread({ state: "running" }),
      events: mkEvents(),
      overlay: emptyLiveOverlay(),
      subagents: [],
      sdkSubagents: [],
      backgroundTasks: [],
      peerCalls: [],
      contextUsage: null,
    });
    assert.deepEqual(
      streaming.answerTakeaways,
      ["first streaming takeaway"],
      "streaming preview derives takeaways from the head slice only",
    );

    const finished = buildRealtimeExecutionModel({
      thread: makeThread({ state: "idle" }),
      events: mkEvents(),
      overlay: emptyLiveOverlay(),
      subagents: [],
      sdkSubagents: [],
      backgroundTasks: [],
      peerCalls: [],
      contextUsage: null,
    });
    assert.ok(
      finished.answerTakeaways.includes("deep takeaway beyond the streaming window"),
      "completed answers parse the full text",
    );
  });

  it("model exposes live stopwatch anchors for the leaf timer", () => {
    const t0 = "2026-12-27T11:00:00.000Z";
    const t1 = "2026-12-27T11:00:02.500Z";
    const running = buildRealtimeExecutionModel({
      thread: makeThread({ state: "running" }),
      events: [
        { seq: 1, thread_id: "thr-perf-1", run_id: 1, type: "user", payload: { text: "go" }, created_at: t0 },
        { seq: 2, thread_id: "thr-perf-1", run_id: 1, type: "tool", payload: { toolCallId: "tc", name: "Read", status: "completed" }, created_at: t1 },
      ],
      overlay: emptyLiveOverlay(),
      subagents: [],
      sdkSubagents: [],
      backgroundTasks: [],
      peerCalls: [],
      contextUsage: null,
      nowMs: Date.parse("2026-12-27T11:00:09.000Z"),
    });
    assert.equal(running.elapsedStartMs, Date.parse(t0));
    assert.equal(running.elapsedEndMs, null, "active runs leave the stopwatch open");
    assert.equal(
      running.agents[0].startedAtMs,
      Date.parse(t1),
      "main agent anchor is its first direct tool, matching elapsedSec semantics",
    );

    const done = buildRealtimeExecutionModel({
      thread: makeThread({ state: "idle" }),
      events: [
        { seq: 1, thread_id: "thr-perf-1", run_id: 1, type: "user", payload: { text: "go" }, created_at: t0 },
        { seq: 2, thread_id: "thr-perf-1", run_id: 1, type: "text", payload: { text: "done" }, created_at: t1 },
      ],
      overlay: emptyLiveOverlay(),
      subagents: [],
      sdkSubagents: [],
      backgroundTasks: [],
      peerCalls: [],
      contextUsage: null,
      nowMs: Date.parse("2026-12-27T11:00:09.000Z"),
    });
    assert.equal(done.elapsedEndMs, Date.parse(t1), "finished runs freeze at the last event");
    assert.equal(done.elapsedMs, 2500);
  });
});
