import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  AgentThread,
  CliProbeEntry,
  LiveEventEnvelope,
  ThreadCheckpoint,
  ThreadContextUsage,
  ThreadEvent,
  ThreadLiveFrame,
  ThreadRun,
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

const { act, cleanup, fireEvent, render, screen, waitFor } = await import("@testing-library/react");
const { AgentWorkbench } = await import("../src/components/AgentWorkbench.tsx");
const { LiveActivityDock, deriveLiveActivity } = await import("../src/components/LiveActivityDock.tsx");
const { ComposerControlHub } = await import("../src/components/ComposerControlHub.tsx");
const {
  contextUsageTone,
  formatResetCountdown,
  formatSessionCost,
  formatTokenCount,
  orderedCategories,
} = await import("../src/components/ContextUsagePopover.tsx");
const { mcpOverallHealth, mcpServerBadge } = await import("../src/components/RuntimeMcpPopover.tsx");
const {
  acceptAttachmentFiles,
  attachmentDisplayName,
  attachmentFileName,
  imageMimeForFile,
  safeAttachmentSrc,
  sentAttachments,
} = await import("../src/components/ComposerAttachments.tsx");
const { applyLiveEventToCache } = await import("../src/use-live-events.ts");
const {
  activeStreams,
  clearAllLiveOverlays,
  clearLiveOverlay,
  emptyLiveOverlay,
  overlayStateEvents,
  reduceLiveFrame,
} = await import("../src/live-overlay.ts");

const TID = "thr-sdk-1";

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
];
function makeThread(overrides: Partial<AgentThread> = {}): AgentThread {
  return {
    id: TID,
    project_id: 1,
    name: "Claude 架构师",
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
    model: "claude-sonnet-4-6",
    instructions: null,
    extra_env: null,
    provider_thread_id: "prov-1",
    active_turn_id: null,
    pid: 1234,
    parent_thread_id: null,
    last_synced_context_id: 0,
    last_seen_at: "2026-12-15T00:00:00Z",
    created_at: "2026-12-15T00:00:00Z",
    updated_at: "2026-12-15T00:00:00Z",
    live: true,
    supports_steer: true,
    pending_approvals: 0,
    ...overrides,
  };
}

function ev(seq: number, type: ThreadEvent["type"], payload: Record<string, unknown>): ThreadEvent {
  return {
    seq,
    thread_id: TID,
    run_id: payload.runId === undefined ? 1 : (payload.runId as number | null),
    type,
    payload,
    created_at: `2026-12-15T00:00:${String(seq % 60).padStart(2, "0")}.000Z`,
  };
}

function frame(seq: number, afterSeq: number, type: ThreadEvent["type"], payload: Record<string, unknown>): ThreadLiveFrame {
  return {
    seq,
    thread_id: TID,
    run_id: 1,
    type,
    payload,
    created_at: "2026-12-15T00:00:05.000Z",
    ephemeral: true,
    after_seq: afterSeq,
  };
}

function envelope(frameValue: ThreadLiveFrame): LiveEventEnvelope {
  return {
    id: 9999,
    type: "thread.event",
    thread_id: TID,
    payload: { event: frameValue, ephemeral: true },
    created_at: frameValue.created_at,
  };
}

interface FetchCall {
  url: string;
  method: string;
  body: unknown;
}

/** fetch mock: `respond` returns a Response, or undefined to answer `{}`. */
function mockFetch(respond: (call: FetchCall) => Response | undefined | Promise<Response | undefined>) {
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit = {}) => {
    const text = typeof init.body === "string" ? init.body : undefined;
    const call: FetchCall = {
      url: String(input),
      method: init.method ?? "GET",
      body: text ? (JSON.parse(text) as unknown) : undefined,
    };
    calls.push(call);
    const res = await respond(call);
    return res ?? new Response(JSON.stringify({}), { status: 200 });
  }) as typeof fetch;
  return calls;
}

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

function wrap(node: React.ReactElement, qc: QueryClient) {
  return render(React.createElement(QueryClientProvider, { client: qc }, node));
}

function makeQc(preloaded: Array<[string[], unknown]> = []) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 } } });
  for (const [key, data] of preloaded) qc.setQueryData(key, data);
  return qc;
}

const workbenchProps = {
  cliProbes: PROBES,
  allThreads: [] as AgentThread[],
  peerCalls: [],
  onResolveApproval: () => {},
  onSelectThread: () => {},
  forkModalOpen: false,
  onSetForkModalOpen: () => {},
};

const originalFetch = globalThis.fetch;

beforeEach(() => {
  clearAllLiveOverlays();
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  clearAllLiveOverlays();
});

describe("live overlay (streamed frames)", () => {
  it("accumulates deltas into a stream that closes once a persisted event follows it", () => {
    let overlay = emptyLiveOverlay();
    overlay = reduceLiveFrame(overlay, frame(-1, 10, "text", { phase: "delta", delta: "Hel" }));
    overlay = reduceLiveFrame(overlay, frame(-2, 10, "text", { phase: "delta", delta: "lo" }));
    assert.equal(activeStreams(overlay, 10).length, 1);
    assert.equal(overlay.streams[0].text, "Hello");

    // A new block of the same turn starts after a persisted event: never appended to the closed one.
    overlay = reduceLiveFrame(overlay, frame(-3, 11, "text", { phase: "delta", delta: "sec" }));
    assert.deepEqual(
      overlay.streams.map((s) => [s.text, s.afterSeq]),
      [["Hello", 10], ["sec", 11]],
    );

    // Thinking is a separate stream and cannot merge into text.
    overlay = reduceLiveFrame(overlay, frame(-4, 11, "thinking", { text: "hmm", delta: true }));
    assert.equal(overlay.streams[2].kind, "thinking");

    // Superseded: the persisted log has moved past the first stream's anchor.
    assert.deepEqual(activeStreams(overlay, 11).map((s) => s.text), ["sec", "hmm"]);
    assert.equal(activeStreams(overlay, 12).length, 0);

    // A stream of another run never joins, even at the same anchor.
    const otherRun = { ...frame(-5, 11, "text", { phase: "delta", delta: "x" }), run_id: 2 };
    assert.equal(reduceLiveFrame(overlay, otherRun).streams.length, 4);

    // Frames that carry nothing are no-ops (identity preserved, so nothing re-renders).
    assert.equal(reduceLiveFrame(overlay, frame(-6, 11, "text", { phase: "delta", delta: "" })), overlay);
    assert.equal(reduceLiveFrame(overlay, frame(-7, 11, "status", { phase: "token_usage", usage: null })), overlay);
  });

  it("keeps bounded output snapshots, tool progress, task progress and usage as state", () => {
    let overlay = emptyLiveOverlay();
    overlay = reduceLiveFrame(overlay, frame(-1, 3, "tool", { phase: "output_delta", itemId: "c1", output: "PASS a" }));
    // Snapshots replace: applying a replayed or older snapshot twice cannot duplicate output.
    overlay = reduceLiveFrame(overlay, frame(-2, 3, "tool", { phase: "output_delta", itemId: "c1", output: "PASS a\nPASS b" }));
    overlay = reduceLiveFrame(overlay, frame(-2, 3, "tool", { phase: "output_delta", itemId: "c1", output: "PASS a\nPASS b" }));
    assert.equal(overlay.toolOutputs.get("c1")?.output, "PASS a\nPASS b");

    overlay = reduceLiveFrame(overlay, frame(-3, 3, "tool", { phase: "progress", toolUseId: "t1", elapsedSeconds: 4, name: "Bash" }));
    assert.equal(overlay.toolProgress.get("t1")?.elapsedSeconds, 4);

    overlay = reduceLiveFrame(overlay, frame(-4, 3, "status", { phase: "task_progress", taskId: "bg", lastToolName: "Read" }));
    overlay = reduceLiveFrame(overlay, frame(-5, 3, "status", { phase: "task_progress", taskId: "bg", summary: "halfway" }));
    // Latest frame per task wins.
    assert.equal(overlay.taskFrames.size, 1);
    assert.equal((overlay.taskFrames.get("bg")?.payload as { summary: string }).summary, "halfway");

    const usage: ThreadContextUsage = {
      total_tokens: 68_000,
      context_window: 200_000,
      percent_used: 34,
      total_cost_usd: 0.04,
      rate_limits: [],
      categories: [],
      model: "claude-opus-4-6",
      updated_at: "2026-12-15T00:00:00Z",
    };
    overlay = reduceLiveFrame(overlay, frame(-6, 3, "status", { phase: "token_usage", usage }));
    assert.equal(overlay.usage?.percent_used, 34);
    // A text stream is the tail's business, not the dock's.
    overlay = reduceLiveFrame(overlay, frame(-7, 3, "text", { phase: "delta", delta: "streaming" }));

    const events = overlayStateEvents(overlay);
    assert.deepEqual(
      events.map((e) => [e.type, e.payload.phase]),
      [
        ["tool", "output_delta"],
        ["tool", "progress"],
        ["status", "task_progress"],
      ],
    );
    for (const event of events) {
      assert.ok(event.seq < 0, "synthetic events never share ids with persisted rows");
      assert.ok(typeof event.created_at === "string");
    }
    assert.equal(new Set(events.map((e) => e.seq)).size, events.length, "synthetic ids are unique so React keys do not collide");
  });

  it("SSE routing folds ephemeral frames into the overlay instead of refetching, and patches usage + MCP panels", () => {
    const qc = makeQc([
      [["thread-events", TID], { events: [] }],
      [["thread-context-usage", TID], { thread_id: TID, supported: true, usage: { percent_used: 10 } }],
      [["thread-commands", TID], { commands: [] }],
    ]);
    const invalidated: string[] = [];
    const scheduleInvalidate = (key: unknown) => invalidated.push(JSON.stringify(key));

    applyLiveEventToCache(
      qc,
      envelope(frame(-1, 4, "text", { phase: "delta", delta: "streamed" })),
      scheduleInvalidate,
    );
    assert.deepEqual(invalidated, [], "a streamed frame must not trigger an event-log refetch");

    applyLiveEventToCache(
      qc,
      envelope(frame(-2, 4, "status", { phase: "token_usage", usage: { percent_used: 34 } })),
      scheduleInvalidate,
    );
    assert.equal((qc.getQueryData(["thread-context-usage", TID]) as { usage: { percent_used: number } }).usage.percent_used, 34);
    assert.deepEqual(invalidated, []);

    // Usage for a thread that was never opened does not create cache entries.
    applyLiveEventToCache(
      qc,
      { ...envelope(frame(-3, 4, "status", { phase: "token_usage", usage: { percent_used: 1 } })), thread_id: "thr-other" },
      scheduleInvalidate,
    );
    assert.equal(qc.getQueryData(["thread-context-usage", "thr-other"]), undefined);

    // A malformed ephemeral payload is ignored, and a durable event still refetches.
    applyLiveEventToCache(qc, { id: 1, type: "thread.event", thread_id: TID, payload: { ephemeral: true }, created_at: "" }, scheduleInvalidate);
    applyLiveEventToCache(qc, { id: 2, type: "thread.event", thread_id: TID, payload: { ephemeral: true, event: { seq: -1 } }, created_at: "" }, scheduleInvalidate);
    assert.deepEqual(invalidated, [], "an ephemeral envelope without a well-formed frame is dropped");
    applyLiveEventToCache(qc, { id: 3, type: "thread.event", thread_id: TID, payload: {}, created_at: "" }, scheduleInvalidate);
    assert.deepEqual(invalidated, ['["thread-events","thr-sdk-1"]', '["thread-detail","thr-sdk-1"]']);

    // Runtime-side changes refresh only the panels they touch.
    invalidated.length = 0;
    applyLiveEventToCache(
      qc,
      { id: 4, type: "thread.updated", thread_id: TID, payload: { action: "runtime_mcp_updated" }, created_at: "" },
      scheduleInvalidate,
    );
    assert.deepEqual(invalidated, ['["thread-mcp-servers","thr-sdk-1"]']);
    invalidated.length = 0;
    applyLiveEventToCache(
      qc,
      { id: 5, type: "thread.updated", thread_id: TID, payload: { action: "runtime_skills_reloaded" }, created_at: "" },
      scheduleInvalidate,
    );
    assert.deepEqual(invalidated.sort(), ['["thread-commands","thr-sdk-1"]', '["thread-mcp-servers","thr-sdk-1"]']);

    clearLiveOverlay(TID);
    assert.equal(activeStreams(emptyLiveOverlay(), 0).length, 0);
  });
});

describe("timeline streaming", () => {
  it("shows the reply once: persisted fragments are replaced by their complete block, and the live tail yields to it", async () => {
    const persisted = [
      ev(1, "user", { text: "count to ten" }),
      // Legacy rows written before streaming went live-only: fragments plus the completed item.
      ev(2, "text", { phase: "delta", delta: "one t" }),
      ev(3, "text", { phase: "delta", delta: "wo three" }),
      ev(4, "text", { phase: "completed", itemId: "m1", text: "one two three" }),
      ev(5, "tool", { phase: "completed", itemId: "c1", tool: "commandExecution", command: "npm test" }),
      ev(6, "status", { phase: "turn_completed", turnStatus: "completed" }),
    ];
    const thread = makeThread();
    const calls = mockFetch((call) => {
      if (call.url.endsWith(`/threads/${TID}`)) return json({ thread, runs: [], pending_approvals: [], checkpoints: [] });
      if (call.url.includes(`/threads/${TID}/events`)) return json({ events: persisted });
      if (call.url.endsWith(`/context-usage`) || call.url.endsWith("/mcp-servers")) {
        return json({ thread_id: TID, supported: false, usage: null, servers: [] });
      }
      return undefined;
    });
    const qc = makeQc();
    const view = wrap(
      React.createElement(AgentWorkbench, { ...workbenchProps, threadId: TID, allThreads: [thread] }),
      qc,
    );
    await waitFor(() => assert.ok(view.getByTestId("workbench-timeline").textContent?.includes("one two three")));
    const text = () => view.getByTestId("workbench-timeline").textContent ?? "";
    assert.equal((text().match(/one two three/g) ?? []).length, 1, "the completed reply is not appended to its own fragments");
    assert.equal(text().includes("one two threeone"), false);

    // A new turn starts streaming while the persisted log still ends at seq 6.
    qc.setQueryData(["thread-detail", TID], (prev: { thread: AgentThread } | undefined) =>
      prev ? { ...prev, thread: { ...prev.thread, state: "running" } } : prev,
    );
    act(() => applyLiveEventToCache(qc, envelope(frame(-1, 6, "text", { phase: "delta", delta: "four " })), () => {}));
    act(() => applyLiveEventToCache(qc, envelope(frame(-1, 6, "text", { phase: "delta", delta: "five" })), () => {}));
    await waitFor(() => assert.match(view.getByTestId("live-stream-text").textContent ?? "", /four five$/));

    // The complete block lands in the event log: the tail disappears and the text still appears exactly once.
    qc.setQueryData(["thread-events", TID], { events: [...persisted, ev(7, "text", { text: "four five six" })] });
    await waitFor(() => assert.equal(Boolean(view.queryByTestId("live-stream-text")), false));
    assert.equal((text().match(/four five/g) ?? []).length, 1);
    assert.ok(text().includes("four five six"));
    void calls;
    view.unmount();
  });

  it("keeps the block boundary between two complete text blocks of one turn, so fenced code still renders as code", async () => {
    const persisted = [
      ev(1, "user", { text: "怎么修？" }),
      ev(2, "text", { text: "把刷新逻辑提到守卫之前：", runId: 1 }),
      ev(3, "text", { text: "```ts\nbeforeEach(async () => {\n  await refreshSession();\n});\n```", runId: 1 }),
    ];
    const thread = makeThread();
    mockFetch((call) => {
      if (call.url.endsWith(`/threads/${TID}`)) return json({ thread, runs: [], pending_approvals: [], checkpoints: [] });
      if (call.url.includes(`/threads/${TID}/events`)) return json({ events: persisted });
      if (call.url.endsWith("/context-usage") || call.url.endsWith("/mcp-servers")) {
        return json({ thread_id: TID, supported: false, usage: null, servers: [] });
      }
      return undefined;
    });
    const view = wrap(
      React.createElement(AgentWorkbench, { ...workbenchProps, threadId: TID, allThreads: [thread] }),
      makeQc(),
    );
    await waitFor(() => assert.equal(view.container.querySelectorAll("pre code").length, 1));
    const timeline = view.getByTestId("workbench-timeline").textContent ?? "";
    assert.match(view.container.querySelector("pre code")?.textContent ?? "", /beforeEach/);
    assert.equal(timeline.includes("```"), false, "the fence is rendered as a code block, not as literal characters");
    const paragraphs = [...view.container.querySelectorAll("p")].map((p) => p.textContent ?? "");
    assert.deepEqual(
      paragraphs.filter((t) => t.includes("把刷新逻辑")),
      ["把刷新逻辑提到守卫之前："],
      "the lead-in sentence stays its own paragraph instead of being glued to the fence",
    );
    view.unmount();
  });

  it("renders streamed command output in the live tool row, sent images in the user bubble, and the rewind control", async () => {
    const checkpoint: ThreadCheckpoint = {
      id: 7,
      thread_id: TID,
      run_id: 1,
      ref_name: "refs/conflux/checkpoints/t/7",
      tree_sha: "t",
      commit_sha: "c",
      summary: "add tests",
      created_at: "2026-12-15T00:00:00Z",
      provider_message_id: "11111111-2222-4333-8444-555555555555",
    };
    const persisted = [
      ev(1, "user", {
        text: "请查看这张图片。",
        attachments: [
          {
            type: "image",
            id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
            name: "shot",
            mime_type: "image/png",
            url: `/threads/${TID}/attachments/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.png`,
            size_bytes: 68,
          },
          { type: "image", url: "https://evil.example/track.png" },
          { type: "image", url: `javascript:alert(1)` },
        ],
      }),
      ev(2, "tool", { phase: "started", itemId: "c1", tool: "commandExecution", command: "npm test" }),
      ev(3, "tool", { phase: "completed", itemId: "c1", tool: "commandExecution", command: "npm test", exitCode: 0 }),
      ev(4, "status", { phase: "checkpoint", checkpointId: 7 }),
    ];
    const thread = makeThread();
    mockFetch((call) => {
      if (call.url.endsWith(`/threads/${TID}`)) {
        return json({ thread, runs: [], pending_approvals: [], checkpoints: [checkpoint] });
      }
      if (call.url.includes(`/threads/${TID}/events`)) return json({ events: persisted });
      if (call.url.endsWith(`/context-usage`) || call.url.endsWith("/mcp-servers")) {
        return json({ thread_id: TID, supported: false, usage: null, servers: [] });
      }
      if (call.url.endsWith("/rewind-files")) {
        const body = call.body as { dry_run: boolean };
        return json(
          body.dry_run
            ? { supported: true, can_rewind: true, dry_run: true, files_changed: ["src/a.ts", "src/b.ts"], insertions: 12, deletions: 3 }
            : { supported: true, can_rewind: true, dry_run: false, files_changed: ["src/a.ts", "src/b.ts"], insertions: 12, deletions: 3 },
        );
      }
      return undefined;
    });
    const qc = makeQc();
    const view = wrap(
      React.createElement(AgentWorkbench, { ...workbenchProps, threadId: TID, allThreads: [thread] }),
      qc,
    );
    await waitFor(() => assert.ok(view.getByTestId("checkpoint-rewind-files-7")));

    // Only our own attachment route may be used as an image source.
    const bubble = view.getByTestId("timeline-user-bubble");
    const images = bubble.querySelectorAll("img");
    assert.equal(images.length, 1);
    assert.match(images[0].getAttribute("src") ?? "", /^\/threads\/thr-sdk-1\/attachments\/[0-9a-f-]+\.png$/);

    // Expand the completed command: its streamed output is still viewable from the live layer.
    act(() => applyLiveEventToCache(qc, envelope(frame(-1, 4, "tool", { phase: "output_delta", itemId: "c1", output: "PASS src/a.test.ts" })), () => {}));
    // Two rows exist for the command (started + completed); the completed one owns the output.
    const toolRow = view.getAllByTestId("timeline-tool-card")[1];
    assert.match(toolRow.textContent ?? "", /npm test/);
    fireEvent.click(toolRow.querySelector("button")!);
    await waitFor(() => assert.ok(view.getByTestId("timeline-tool-output")));
    assert.match(view.getByTestId("timeline-tool-output").textContent ?? "", /PASS src\/a\.test\.ts/);

    // File-level rewind previews first, then applies on confirm.
    fireEvent.click(view.getByTestId("checkpoint-rewind-files-7"));
    await waitFor(() => assert.ok(screen.getByTestId("rewind-preview-summary")));
    assert.match(screen.getByTestId("rewind-preview-summary").textContent ?? "", /将改动 2 个文件/);
    assert.match(screen.getByTestId("rewind-preview-summary").textContent ?? "", /\+12/);
    assert.match(screen.getByTestId("rewind-preview-summary").textContent ?? "", /−3/);
    fireEvent.click(screen.getByTestId("rewind-confirm-7"));
    await waitFor(() => assert.match(view.getByTestId("agent-workbench").textContent ?? "", /已将文件回滚到快照 #7 之前（2 个文件）/));
    const rewinds = (globalThis.fetch as unknown as { calls?: unknown }).calls;
    void rewinds;
    view.unmount();
  });
});

describe("context usage gauge", () => {
  const usage: ThreadContextUsage = {
    total_tokens: 68_200,
    context_window: 200_000,
    percent_used: 34.1,
    input_tokens: 1200,
    output_tokens: 430,
    cache_read_tokens: 60_100,
    cache_creation_tokens: 2600,
    total_cost_usd: 0.0412,
    model: "claude-opus-4-6",
    categories: [
      { id: "free_space", name: "Free space", tokens: 120_000, kind: "free" },
      { id: "mcp_tools", name: "MCP tools", tokens: 9800, kind: "used" },
      { id: "system_prompt", name: "System prompt", tokens: 12_400, kind: "used" },
      { id: "autocompact_buffer", name: "Autocompact buffer", tokens: 6000, kind: "buffer" },
    ],
    rate_limits: [
      { status: "allowed", rate_limit_type: "seven_day", utilization: 51, resets_at: null },
      { status: "allowed_warning", rate_limit_type: "five_hour", utilization: 92, resets_at: Date.now() + 200 * 60_000 },
    ],
    updated_at: "2026-12-15T00:00:00Z",
  };

  it("derives tone, number formatting and category order", () => {
    assert.equal(contextUsageTone(null), "default");
    assert.equal(contextUsageTone(0), "default");
    assert.equal(contextUsageTone(75), "default", "warning starts above 75%");
    assert.equal(contextUsageTone(75.1), "warning");
    assert.equal(contextUsageTone(90), "warning", "danger starts above 90%");
    assert.equal(contextUsageTone(90.5), "danger");
    assert.equal(formatTokenCount(68_200), "68k");
    assert.equal(formatTokenCount(4_300), "4.3k");
    assert.equal(formatTokenCount(1_000_000), "1m");
    assert.equal(formatTokenCount(1_500_000), "1.5m");
    assert.equal(formatTokenCount(Number.NaN), "—");
    assert.equal(formatSessionCost(0.0412), "$0.04");
    assert.equal(formatSessionCost(0.001), "<$0.01");
    assert.deepEqual(
      orderedCategories(usage.categories).map((c) => c.id),
      ["system_prompt", "mcp_tools", "autocompact_buffer", "free_space"],
      "what fills the window (largest first), then reserves, then what is left",
    );
    const now = Date.now();
    assert.equal(formatResetCountdown(now + 30_000, now), "即将重置");
    assert.equal(formatResetCountdown(now + 25 * 60_000, now), "25 分钟后重置");
    assert.equal(formatResetCountdown(now + 3 * 3_600_000, now), "3 小时后重置");
    assert.equal(formatResetCountdown(now + 50 * 3_600_000, now), "2 天后重置");
    assert.equal(formatResetCountdown(null, now), null);
  });

  it("renders the ring pill, the breakdown popover, a rate-limit alert, and triggers native compaction", async () => {
    let compactCalls = 0;
    mockFetch((call) => {
      if (call.url.endsWith(`/threads/${TID}`)) return json({ thread: makeThread(), runs: [], pending_approvals: [], checkpoints: [] });
      if (call.url.includes(`/threads/${TID}/events`)) return json({ events: [] });
      if (call.url.endsWith("/context-usage")) return json({ thread_id: TID, supported: true, usage });
      if (call.url.endsWith("/compact")) {
        compactCalls += 1;
        return json({ supported: true, message: "已触发 Claude 原生上下文压缩 (/compact)" });
      }
      return undefined;
    });
    const view = wrap(
      React.createElement(AgentWorkbench, { ...workbenchProps, threadId: TID, allThreads: [makeThread()] }),
      makeQc(),
    );
    await waitFor(() => assert.match(view.getByTestId("context-usage-pill").getAttribute("title") ?? "", /34%/));
    assert.equal(view.queryByTestId("context-usage-percent"), null, "no inline context number next to ring");
    assert.equal(Boolean(view.queryByTestId("runtime-mcp-pill")), false, "unsupported MCP status hides its pill");

    fireEvent.click(view.getByTestId("context-usage-pill"));
    const popover = screen.getByTestId("context-usage-popover");
    const text = popover.textContent ?? "";
    assert.match(text, /上下文已用 34%/);
    assert.match(text, /68k \/ 200k/);
    for (const label of ["输入", "1.2k", "输出", "430", "缓存读取", "60k", "缓存写入", "2.6k", "本次会话花费", "$0.04", "系统提示", "MCP 工具", "剩余空间", "自动压缩预留"]) {
      assert.ok(text.includes(label), `popover should show ${label}`);
    }
    assert.equal(screen.getAllByTestId("context-rate-limit-alert").length, 1, "only the window near its limit is an alert");
    assert.match(screen.getByTestId("context-rate-limit-alert").textContent ?? "", /5 小时限额接近上限，已用 92%/);

    fireEvent.click(screen.getByTestId("context-compact-btn"));
    await waitFor(() => assert.equal(compactCalls, 1));
    await waitFor(() => assert.match(screen.getByTestId("context-usage-popover").textContent ?? "", /已触发 Claude 原生上下文压缩/));
    view.unmount();
  });

  it("shows the Claude reinitialize control on live sessions and surfaces its result notice", async () => {
    let reinitCalls = 0;
    mockFetch((call) => {
      if (call.url.endsWith(`/threads/${TID}`)) return json({ thread: makeThread(), runs: [], pending_approvals: [], checkpoints: [] });
      if (call.url.includes(`/threads/${TID}/events`)) return json({ events: [] });
      if (call.url.endsWith("/context-usage")) return json({ thread_id: TID, supported: true, usage });
      if (call.url.endsWith("/reinitialize") && call.method === "POST") {
        reinitCalls += 1;
        return json({ thread_id: TID, supported: true, ok: true, message: "已重载 Claude 会话配置（reinitialize）" });
      }
      return undefined;
    });
    const view = wrap(
      React.createElement(AgentWorkbench, { ...workbenchProps, threadId: TID, allThreads: [makeThread()] }),
      makeQc(),
    );
    await waitFor(() => assert.match(view.getByTestId("context-usage-pill").getAttribute("title") ?? "", /34%/));
    assert.equal(view.queryByTestId("context-usage-percent"), null, "no inline context number next to ring");
    fireEvent.click(view.getByTestId("context-usage-pill"));
    const btn = screen.getByTestId("claude-reinitialize-btn") as HTMLButtonElement;
    assert.equal(btn.disabled, false);
    fireEvent.click(btn);
    await waitFor(() => assert.equal(reinitCalls, 1));
    await waitFor(() =>
      assert.match(screen.getByTestId("claude-reinitialize-notice").textContent ?? "", /已重载 Claude 会话配置/),
    );
    view.unmount();
  });

  it("enables AGY conversation compaction for stopped antigravity threads next to the connect action", async () => {
    const stopped = makeThread({ runtime: "antigravity", live: false, state: "stopped", model: "gemini-4-carbon" });
    let compactCalls = 0;
    mockFetch((call) => {
      if (call.url.endsWith(`/threads/${TID}`)) return json({ thread: stopped, runs: [], pending_approvals: [], checkpoints: [] });
      if (call.url.includes(`/threads/${TID}/events`)) return json({ events: [] });
      if (call.url.endsWith("/context-usage")) return json({ thread_id: TID, supported: false, usage: null });
      if (call.url.endsWith("/compact") && call.method === "POST") {
        compactCalls += 1;
        return json({ supported: true, message: "已触发 Antigravity 原生上下文压缩 (conversations compact)" });
      }
      return undefined;
    });
    const view = wrap(
      React.createElement(AgentWorkbench, { ...workbenchProps, threadId: TID, allThreads: [stopped] }),
      makeQc(),
    );
    await waitFor(() => assert.ok(view.getByTestId("context-usage-pill")));
    fireEvent.click(view.getByTestId("context-usage-pill"));
    const popover = screen.getByTestId("context-usage-popover");

    // Both actions stay discoverable: wake the session OR compact it in place.
    assert.ok(screen.getByTestId("context-activate-btn"));
    const compactBtn = screen.getByTestId("context-compact-btn") as HTMLButtonElement;
    assert.equal(compactBtn.disabled, false, "an AGY conversation compacts without a live session or usage data");
    assert.equal(Boolean(screen.queryByTestId("claude-reinitialize-btn")), false, "reinitialize stays Claude-only");

    fireEvent.click(compactBtn);
    await waitFor(() => assert.equal(compactCalls, 1));
    await waitFor(() => assert.match(popover.textContent ?? "", /已触发 Antigravity 原生上下文压缩/));
    view.unmount();
  });

  it("renders plan-limit meters with countdowns, credits surfaces, and consumes a reset credit", async () => {
    const resets5h = Date.now() + 2.5 * 3_600_000;
    const resets7d = Date.now() + 76 * 3_600_000;
    let resetCalls = 0;
    let accountReads = 0;
    mockFetch((call) => {
      if (call.url.endsWith(`/threads/${TID}`)) return json({ thread: makeThread(), runs: [], pending_approvals: [], checkpoints: [] });
      if (call.url.includes(`/threads/${TID}/events`)) return json({ events: [] });
      if (call.url.endsWith("/context-usage")) return json({ thread_id: TID, supported: true, usage });
      if (call.url.endsWith("/account") && call.method === "GET") {
        accountReads += 1;
        return json({
          thread_id: TID,
          supported: true,
          account: { email: "dev@example.com", plan: "max", auth_mode: "chatgpt" },
          rate_limits: [
            { status: "allowed", rate_limit_type: "five_hour", utilization: 42, resets_at: resets5h, window_duration_mins: 300 },
            { status: "allowed_warning", rate_limit_type: "seven_day", utilization: 85, resets_at: resets7d, window_duration_mins: 10080 },
          ],
          usage: { summary: { total_requests: 12 } },
          credits: { has_credits: true, unlimited: false, balance: "$12.50" },
          extra_usage: { is_enabled: true, monthly_limit: 50, used_credits: 12.5, utilization: 25, currency: "USD" },
          session_diff: { lines_added: 120, lines_removed: 35 },
          reset_credits: { available: 2, redeemable: true },
        });
      }
      if (call.url.endsWith("/account/reset-credit") && call.method === "POST") {
        resetCalls += 1;
        return json({ thread_id: TID, supported: true, ok: true, outcome: "reset", message: "已消耗重置额度并重置当前限额" });
      }
      return undefined;
    });
    const view = wrap(
      React.createElement(AgentWorkbench, { ...workbenchProps, threadId: TID, allThreads: [makeThread()] }),
      makeQc(),
    );
    await waitFor(() => assert.match(view.getByTestId("context-usage-pill").getAttribute("title") ?? "", /34%/));
    assert.equal(view.queryByTestId("context-usage-percent"), null, "no inline context number next to ring");
    fireEvent.click(view.getByTestId("context-usage-pill"));
    const block = await waitFor(() => screen.getByTestId("context-account-block"));
    const text = block.textContent ?? "";

    // 5h / 7d meters: label, percentage and reset countdown for healthy AND warning windows.
    assert.ok(text.includes("5 小时限额"));
    assert.ok(text.includes("42%"));
    assert.ok(text.includes("2 小时后重置"));
    assert.ok(text.includes("7 天限额"));
    assert.ok(text.includes("85%"));
    assert.ok(text.includes("3 天后重置"));
    assert.equal(screen.getAllByTestId("context-rate-limit-bar").length, 2, "one compact bar per window");

    // Credits / extra usage / session diff / Codex numeric usage summary.
    assert.match(screen.getByTestId("context-account-credits").textContent ?? "", /Credits \$12\.50/);
    assert.match(screen.getByTestId("context-account-extra-usage").textContent ?? "", /额外用量 12\.5 \/ 50 USD（25%）/);
    assert.match(screen.getByTestId("context-account-session-diff").textContent ?? "", /会话改动 \+120 \/ -35 行/);
    assert.match(screen.getByTestId("context-account-usage-summary").textContent ?? "", /total requests 12/);

    // One-click reset credit: POST → notice → account refetch.
    assert.match(text, /可用重置额度 × 2/);
    fireEvent.click(screen.getByTestId("context-reset-credit-btn"));
    await waitFor(() => assert.equal(resetCalls, 1));
    await waitFor(() =>
      assert.match(screen.getByTestId("context-reset-credit-notice").textContent ?? "", /已消耗重置额度并重置当前限额/),
    );
    await waitFor(() => assert.equal(accountReads >= 2, true), "the account snapshot refetches after consuming");
    view.unmount();
  });

  it("escapes to danger past 90%, explains a refused compaction, and stays hidden for unsupported sessions", async () => {
    mockFetch((call) => {
      if (call.url.endsWith(`/threads/${TID}`)) return json({ thread: makeThread(), runs: [], pending_approvals: [], checkpoints: [] });
      if (call.url.includes(`/threads/${TID}/events`)) return json({ events: [] });
      if (call.url.endsWith("/context-usage")) {
        return json({ thread_id: TID, supported: true, usage: { ...usage, percent_used: 95.4, rate_limits: [] } });
      }
      if (call.url.endsWith("/compact")) {
        return json({ code: "CONFLICT", message: "当前轮次正在执行中，请先等待完成或中断后再压缩上下文" }, 409);
      }
      return undefined;
    });
    const view = wrap(
      React.createElement(AgentWorkbench, { ...workbenchProps, threadId: TID, allThreads: [makeThread()] }),
      makeQc(),
    );
    await waitFor(() => assert.match(view.getByTestId("context-usage-pill").getAttribute("title") ?? "", /95%/));
    assert.equal(view.getByTestId("context-usage-pill").getAttribute("data-tone"), "danger");
    assert.equal(view.queryByTestId("context-usage-percent"), null);
    fireEvent.click(view.getByTestId("context-usage-pill"));
    fireEvent.click(screen.getByTestId("context-compact-btn"));
    await waitFor(() => assert.match(screen.getByTestId("context-usage-popover").textContent ?? "", /无法压缩：当前轮次正在执行中/));
    view.unmount();
    cleanup();

    // A stopped managed thread still exposes the context pill with a one-click connect CTA,
    // while non-interactive external sessions hide it.
    let resumeCalls = 0;
    const stopped = makeThread({ live: false, state: "stopped" });
    mockFetch((call) => {
      if (call.url.endsWith(`/threads/${TID}`)) return json({ thread: stopped, runs: [], pending_approvals: [], checkpoints: [] });
      if (call.url.includes(`/threads/${TID}/events`)) return json({ events: [] });
      if (call.url.endsWith(`/threads/${TID}/resume`) && call.method === "POST") {
        resumeCalls += 1;
        return json({ thread: makeThread({ live: true }) });
      }
      return undefined;
    });
    const view2 = wrap(
      React.createElement(AgentWorkbench, { ...workbenchProps, threadId: TID, allThreads: [stopped] }),
      makeQc(),
    );
    await waitFor(() => assert.ok(view2.getByTestId("workbench-composer-input")));
    assert.ok(view2.getByTestId("context-usage-pill"));
    assert.equal(view2.queryByTestId("context-usage-percent"), null);
    fireEvent.click(view2.getByTestId("context-usage-pill"));
    fireEvent.click(screen.getByTestId("context-activate-btn"));
    await waitFor(() => assert.equal(resumeCalls, 1));
    view2.unmount();
    cleanup();

    const externalMcp = makeThread({ kind: "external", origin: "mcp", live: false });
    mockFetch((call) => {
      if (call.url.endsWith(`/threads/${TID}`)) return json({ thread: externalMcp, runs: [], pending_approvals: [], checkpoints: [] });
      if (call.url.includes(`/threads/${TID}/events`)) return json({ events: [] });
      return undefined;
    });
    const view3 = wrap(
      React.createElement(AgentWorkbench, { ...workbenchProps, threadId: TID, allThreads: [externalMcp] }),
      makeQc(),
    );
    await waitFor(() => assert.ok(view3.getByTestId("workbench-composer-input")));
    assert.equal(Boolean(view3.queryByTestId("context-usage-pill")), false);
    view3.unmount();
  });
});

describe("runtime MCP popover", () => {
  const servers = [
    { name: "github", status: "connected" as const, tools: [{ name: "a" }], source: "user", server_version: "1.2.3" },
    { name: "slack", status: "failed" as const, error: "ECONNREFUSED 127.0.0.1:3001" },
    { name: "plugin:Notion:notion", status: "needs-auth" as const },
    { name: "old", status: "disabled" as const },
  ];

  it("rolls server states up into one health level with written-out badges", () => {
    assert.equal(mcpOverallHealth([]).level, "empty");
    assert.equal(mcpOverallHealth([{ name: "a", status: "connected" }, { name: "b", status: "disabled" }]).level, "ok");
    assert.equal(mcpOverallHealth([{ name: "a", status: "needs-auth" }]).level, "warning");
    assert.equal(mcpOverallHealth([{ name: "a", status: "pending" }]).level, "warning");
    const failed = mcpOverallHealth(servers);
    assert.deepEqual([failed.level, failed.connected, failed.attention], ["danger", 1, 2]);
    assert.equal(mcpServerBadge("needs-auth").label, "需要授权");
    assert.equal(mcpServerBadge("pending").dot, "warning");
    assert.equal(mcpServerBadge("disabled").dot, "muted");
  });

  it("lists servers with status and error detail, reconnects, toggles and reloads skills", async () => {
    const calls = mockFetch((call) => {
      if (call.url.endsWith(`/threads/${TID}`)) return json({ thread: makeThread(), runs: [], pending_approvals: [], checkpoints: [] });
      if (call.url.includes(`/threads/${TID}/events`)) return json({ events: [] });
      if (call.url.endsWith("/context-usage")) return json({ thread_id: TID, supported: false, usage: null });
      if (call.url.endsWith("/mcp-servers")) return json({ thread_id: TID, supported: true, servers });
      if (call.url.endsWith("/reload-skills")) return json({ supported: true, ok: true, skills: ["deploy"], commands: [] });
      return undefined;
    });
    const view = wrap(
      React.createElement(AgentWorkbench, { ...workbenchProps, threadId: TID, allThreads: [makeThread()] }),
      makeQc(),
    );
    await waitFor(() => assert.ok(view.getByTestId("runtime-mcp-pill")));
    assert.equal(view.getByTestId("runtime-mcp-pill").getAttribute("data-health"), "danger");
    assert.ok(view.getByTestId("runtime-mcp-dot").className.includes("bg-danger"));

    fireEvent.click(view.getByTestId("runtime-mcp-pill"));
    const popover = screen.getByTestId("runtime-mcp-popover");
    assert.match(popover.textContent ?? "", /1 \/ 4 已连接，2 个需要处理/);
    for (const [name, label] of [["github", "已连接"], ["slack", "连接失败"], ["plugin:Notion:notion", "需要授权"], ["old", "已停用"]]) {
      const row = screen.getByTestId(`runtime-mcp-server-${name}`);
      assert.ok(row.textContent?.includes(label), `${name} should read ${label}`);
    }
    assert.match(screen.getByTestId("mcp-error-slack").textContent ?? "", /ECONNREFUSED 127\.0\.0\.1:3001/);
    assert.ok(screen.getByTestId("runtime-mcp-server-github").textContent?.includes("1 个工具"));
    assert.equal(Boolean(screen.queryByTestId("mcp-reconnect-old")), false, "a disabled server has nothing to reconnect");

    fireEvent.click(screen.getByTestId("mcp-reconnect-slack"));
    await waitFor(() =>
      assert.ok(
        calls.some(
          (c) => c.method === "POST" && c.url.endsWith(`/threads/${TID}/mcp-servers/slack/reconnect`) && c.body === undefined,
        ),
      ),
    );
    assert.ok(calls.filter((c) => c.url.endsWith("/mcp-servers")).length >= 2, "the list refreshes after the action");

    fireEvent.click(screen.getByTestId("mcp-toggle-plugin:Notion:notion"));
    await waitFor(() =>
      assert.ok(
        calls.some(
          (c) =>
            c.method === "POST" &&
            c.url.endsWith(`/threads/${TID}/mcp-servers/plugin%3ANotion%3Anotion/toggle`) &&
            JSON.stringify(c.body) === JSON.stringify({ enabled: false }),
        ),
      ),
    );

    fireEvent.click(screen.getByTestId("mcp-reload-skills-btn"));
    await waitFor(() => assert.match(screen.getByTestId("runtime-mcp-popover").textContent ?? "", /Skills 已重载/));
    assert.ok(calls.some((c) => c.method === "POST" && c.url.endsWith(`/threads/${TID}/reload-skills`)));
    view.unmount();
  });

  it("explains a failed action in place", async () => {
    mockFetch((call) => {
      if (call.url.endsWith(`/threads/${TID}`)) return json({ thread: makeThread(), runs: [], pending_approvals: [], checkpoints: [] });
      if (call.url.includes(`/threads/${TID}/events`)) return json({ events: [] });
      if (call.url.endsWith("/mcp-servers")) return json({ thread_id: TID, supported: true, servers: [servers[1]] });
      if (call.url.endsWith("/mcp-servers/slack/reconnect")) {
        return json({ code: "CONFLICT", message: "MCP 重连失败：spawn npx ENOENT" }, 409);
      }
      return undefined;
    });
    const view = wrap(
      React.createElement(AgentWorkbench, { ...workbenchProps, threadId: TID, allThreads: [makeThread()] }),
      makeQc(),
    );
    await waitFor(() => assert.ok(view.getByTestId("runtime-mcp-pill")));
    fireEvent.click(view.getByTestId("runtime-mcp-pill"));
    fireEvent.click(screen.getByTestId("mcp-reconnect-slack"));
    await waitFor(() => assert.match(screen.getByTestId("runtime-mcp-popover").textContent ?? "", /MCP 重连失败：spawn npx ENOENT/));
    view.unmount();
  });

  it("reports a status it could not read as its own state instead of hiding the pill or claiming there are no servers", async () => {
    let statusReads = 0;
    mockFetch((call) => {
      if (call.url.endsWith(`/threads/${TID}`)) return json({ thread: makeThread(), runs: [], pending_approvals: [], checkpoints: [] });
      if (call.url.includes(`/threads/${TID}/events`)) return json({ events: [] });
      if (call.url.endsWith("/context-usage")) return json({ thread_id: TID, supported: false, usage: null });
      if (call.url.endsWith("/mcp-servers")) {
        statusReads += 1;
        return statusReads === 1
          ? json({ thread_id: TID, supported: true, servers: [], error: "mcpServerStatus timed out after 8000ms" })
          : json({ thread_id: TID, supported: true, servers: [servers[0]] });
      }
      return undefined;
    });
    const view = wrap(
      React.createElement(AgentWorkbench, { ...workbenchProps, threadId: TID, allThreads: [makeThread()] }),
      makeQc(),
    );
    await waitFor(() => assert.ok(view.getByTestId("runtime-mcp-pill")));
    assert.ok(view.getByTestId("runtime-mcp-dot").className.includes("bg-ink/20"), "an unknown state is muted, not green");
    fireEvent.click(view.getByTestId("runtime-mcp-pill"));
    await waitFor(() =>
      assert.match(
        screen.getByTestId("runtime-mcp-status-error").textContent ?? "",
        /无法读取 MCP 状态：mcpServerStatus timed out after 8000ms/,
      ),
    );
    fireEvent.click(screen.getByTestId("mcp-retry-btn"));
    await waitFor(() => assert.equal(Boolean(screen.queryByTestId("runtime-mcp-status-error")), false));
    assert.ok(screen.getByTestId("runtime-mcp-server-github"));
    view.unmount();
  });
});

describe("live activity dock: background tasks and streamed command output", () => {
  it("derives tasks from bookends and progress frames, ending foreground tasks with the turn", () => {
    const events = [
      ev(1, "status", { phase: "task_started", taskId: "bg", description: "Audit auth", taskType: "local_agent", runId: 1 }),
      ev(2, "status", { phase: "task_started", taskId: "fg", description: "Helper", foreground: true, runId: 1 }),
      ev(3, "tool", { phase: "started", itemId: "c1", tool: "commandExecution", command: "npm test", runId: 1 }),
      { ...ev(0, "status", { phase: "task_progress", taskId: "bg", lastToolName: "Read", usage: { total_tokens: 4200, tool_uses: 7, duration_ms: 9000 }, runId: 1 }), seq: -40 },
      { ...ev(0, "tool", { phase: "output_delta", itemId: "c1", output: "PASS a\nPASS b", runId: 1 }), seq: -41 },
      { ...ev(0, "tool", { phase: "output_delta", itemId: "c1", output: "PASS a\nPASS b\nPASS c", runId: 1 }), seq: -42 },
    ];
    const derived = deriveLiveActivity({ events, transcriptItems: [], isBusy: true, sessionLocked: false, runs: [] });
    assert.deepEqual(
      derived.tasks.map((t) => [t.task_id, t.last_tool_name, t.usage?.tool_uses ?? null, t.is_background]),
      [
        ["bg", "Read", 7, true],
        ["fg", null, null, false],
      ],
    );
    assert.equal(derived.activeTool?.output, "PASS a\nPASS b\nPASS c", "the newest snapshot wins");
    assert.equal(derived.activeTool?.command, "npm test");

    const ended = deriveLiveActivity({
      events: [...events, ev(4, "status", { status: "completed", runId: 1 })],
      transcriptItems: [],
      isBusy: false,
      sessionLocked: false,
      runs: [],
    });
    assert.deepEqual(ended.tasks.map((t) => t.task_id), ["bg"], "backgrounded tasks outlive the turn");
    assert.equal(
      deriveLiveActivity({ events, transcriptItems: [], isBusy: true, sessionLocked: false, runs: [], threadLive: false }).tasks.length,
      0,
      "nothing runs in a stopped session",
    );
  });

  it("renders tasks with progress and a per-task stop button, and toggles the live output preview", async () => {
    clearAllLiveOverlays();
    const stopped: string[] = [];
    const events = [
      ev(1, "status", { phase: "task_started", taskId: "bg-1", description: "Audit auth module", taskType: "local_agent", runId: 1 }),
      ev(2, "tool", { phase: "started", itemId: "c1", tool: "commandExecution", command: "npm test", runId: 1 }),
    ];
    const runs: ThreadRun[] = [];
    const view = render(
      React.createElement(LiveActivityDock, {
        threadId: TID,
        events,
        transcriptItems: [],
        runs,
        isBusy: true,
        sessionLocked: false,
        onStopTask: (id: string) => {
          stopped.push(id);
        },
      }),
    );
    const row = view.getByTestId("live-task-bg-1");
    assert.match(row.textContent ?? "", /Audit auth module/);
    assert.match(view.getByTestId("live-task-progress-bg-1").textContent ?? "", /子 Agent/);
    assert.equal(Boolean(view.queryByTestId("live-tool-output-toggle")), false, "no output yet");

    act(() => applyLiveEventToCache(makeQc(), envelope(frame(-1, 2, "status", { phase: "task_progress", taskId: "bg-1", summary: "Reading the executor", lastToolName: "Read" })), () => {}));
    act(() => applyLiveEventToCache(makeQc(), envelope(frame(-2, 2, "tool", { phase: "output_delta", itemId: "c1", output: "PASS a\nPASS b" })), () => {}));
    await waitFor(() => assert.match(view.getByTestId("live-task-progress-bg-1").textContent ?? "", /Reading the executor/));
    await waitFor(() => assert.ok(view.getByTestId("live-tool-output-toggle")));
    assert.equal(Boolean(view.queryByTestId("live-tool-output")), false, "the preview starts collapsed");
    fireEvent.click(view.getByTestId("live-tool-output-toggle"));
    assert.match(view.getByTestId("live-tool-output").textContent ?? "", /PASS a\nPASS b/);

    fireEvent.click(view.getByTestId("live-task-stop-bg-1"));
    await waitFor(() => assert.deepEqual(stopped, ["bg-1"]));
    // Stopping is confirmed by the durable completion event, not assumed locally.
    assert.ok(view.getByTestId("live-task-bg-1"));
    view.unmount();

    // Without a handler (external sessions) the task still shows, minus the button.
    const bare = render(
      React.createElement(LiveActivityDock, { threadId: TID, events, transcriptItems: [], runs, isBusy: true, sessionLocked: false }),
    );
    assert.ok(bare.getByTestId("live-task-bg-1"));
    assert.equal(Boolean(bare.queryByTestId("live-task-stop-bg-1")), false);
    bare.unmount();
    clearAllLiveOverlays();
  });

  it("keeps the clock and the panel alive for background tasks after the turn ends, and goes away when they finish", async () => {
    const events = [ev(1, "status", { phase: "task_started", taskId: "bg-1", description: "Background shell", taskType: "local_bash", runId: 1 })];
    const view = render(
      React.createElement(LiveActivityDock, { threadId: TID, events, transcriptItems: [], runs: [], isBusy: false, sessionLocked: false }),
    );
    assert.ok(view.getByTestId("live-tasks-card"), "a backgrounded task outlives its turn");
    assert.match(view.getByTestId("live-activity-dock").textContent ?? "", /后台任务进行中/);

    // Its completion is a durable event: the dock closes on its own. (Queries are
    // bound to document.body, so the first render must be gone before asserting.)
    view.unmount();
    const view2 = render(
      React.createElement(LiveActivityDock, {
        threadId: TID,
        events: [...events, ev(2, "status", { phase: "task_completed", taskId: "bg-1", taskStatus: "completed", runId: null })],
        transcriptItems: [],
        runs: [],
        isBusy: false,
        sessionLocked: false,
      }),
    );
    assert.equal(view2.container.querySelector('[data-testid="live-activity-dock"]'), null);
    view2.unmount();
  });
});

describe("image attachments in the composer", () => {
  const pngBytes = new Uint8Array(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==", "base64"));
  const makeFile = (name = "shot.png", type = "image/png", bytes: Uint8Array = pngBytes) =>
    new dom.window.File([bytes as unknown as Blob], name, { type });

  it("accepts only supported images within the count and size limits", () => {
    assert.equal(imageMimeForFile(makeFile()), "image/png");
    assert.equal(imageMimeForFile(makeFile("PHOTO.JPG", "")), "image/jpeg", "an empty MIME falls back to the extension");
    assert.equal(imageMimeForFile(makeFile("notes.txt", "text/plain")), null);
    assert.equal(imageMimeForFile(makeFile("vector.svg", "image/svg+xml")), null);
    assert.equal(attachmentDisplayName("../../etc/evil.png"), "evil");

    const four = acceptAttachmentFiles(Array.from({ length: 6 }, (_, i) => makeFile(`shot-${i}.png`)), 0);
    assert.equal(four.accepted.length, 4);
    assert.equal(four.errors.length, 1);
    assert.match(four.errors[0], /最多附带 4 张/);
    assert.equal(acceptAttachmentFiles([makeFile("a.png")], 4).accepted.length, 0);

    const big = makeFile("big.png", "image/png", new Uint8Array(10 * 1024 * 1024 + 1));
    const rejected = acceptAttachmentFiles([big, makeFile("x.txt", "text/plain"), makeFile("empty.png", "image/png", new Uint8Array(0))], 0);
    assert.equal(rejected.accepted.length, 0);
    assert.equal(rejected.errors.length, 3);
    assert.match(rejected.errors[0], /超过 10MB/);
    assert.match(rejected.errors[1], /不是支持的图片/);
    assert.match(rejected.errors[2], /空文件/);
  });

  it("only trusts its own attachment route as an image source", () => {
    const ok = `/threads/${TID}/attachments/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.webp`;
    assert.equal(safeAttachmentSrc(ok), ok);
    for (const bad of [
      "https://evil.example/attachments/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.png",
      `//evil.example${ok}`,
      "javascript:alert(1)",
      `/threads/${TID}/attachments/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.svg`,
      `/threads/${TID}/attachments/../../etc/passwd.png`,
      `/threads/${TID}/events`,
      42,
      null,
    ]) {
      assert.equal(safeAttachmentSrc(bad), null, `must reject ${String(bad)}`);
    }
    assert.equal(attachmentFileName(ok), "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.webp");
    assert.equal(
      attachmentFileName("https://evil.example/attachments/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.png"),
      null,
    );
    assert.deepEqual(sentAttachments({ attachments: [{ type: "image", url: ok }, { type: "file", url: ok }, "junk"] }).length, 1);
    assert.deepEqual(sentAttachments({}), []);
  });

  it("attaches by paste, drop and file picker, sends uploads first, and shows removable chips", async () => {
    const thread = makeThread();
    const calls = mockFetch((call) => {
      if (call.url.endsWith(`/threads/${TID}`)) return json({ thread, runs: [], pending_approvals: [], checkpoints: [] });
      if (call.url.includes(`/threads/${TID}/events`)) return json({ events: [] });
      if (call.url.endsWith("/context-usage") || call.url.endsWith("/mcp-servers")) {
        return json({ thread_id: TID, supported: false, usage: null, servers: [] });
      }
      if (call.url.endsWith(`/threads/${TID}/attachments`)) {
        const att = (call.body as { attachment: { mime_type: string; name: string } }).attachment;
        return json(
          {
            attachments: [
              {
                type: "image",
                id: "11111111-2222-4333-8444-555555555555",
                name: att.name,
                mime_type: att.mime_type,
                url: `/threads/${TID}/attachments/11111111-2222-4333-8444-555555555555.png`,
                size_bytes: 68,
              },
            ],
          },
          201,
        );
      }
      return undefined;
    });
    const view = wrap(
      React.createElement(AgentWorkbench, { ...workbenchProps, threadId: TID, allThreads: [thread] }),
      makeQc(),
    );
    await waitFor(() => assert.ok(view.getByTestId("workbench-composer-input")));
    const textarea = view.getByTestId("workbench-composer-input");
    const send = view.getByTestId("composer-send-btn");
    assert.equal((send as HTMLButtonElement).disabled, true, "nothing to send yet");

    // Paste an image: the file name must not be pasted as text (the paste is cancelled).
    assert.equal(
      fireEvent.paste(textarea, { clipboardData: { files: [makeFile("pasted.png"), makeFile("x.txt", "text/plain")], types: ["Files"], getData: () => "" } }),
      false,
    );
    await waitFor(() => assert.equal(view.getAllByTestId("composer-attachment-chip").length, 1));
    assert.equal((textarea as HTMLTextAreaElement).value, "");
    // Rich content with an image and text keeps its text (the paste is not cancelled).
    assert.equal(
      fireEvent.paste(textarea, { clipboardData: { files: [makeFile("pasted.png")], types: ["Files", "text/plain"], getData: () => "copied caption" } }),
      true,
    );
    await waitFor(() => assert.equal(view.getAllByTestId("composer-attachment-chip").length, 2));
    fireEvent.click(view.getAllByTestId("composer-attachment-remove")[1]);
    await waitFor(() => assert.equal(view.getAllByTestId("composer-attachment-chip").length, 1));

    // Drop one more onto the composer card.
    fireEvent.drop(view.getByTestId("composer-card"), { dataTransfer: { files: [makeFile("dropped.jpeg", "image/jpeg")], types: ["Files"] } });
    await waitFor(() => assert.equal(view.getAllByTestId("composer-attachment-chip").length, 2));

    // Pick one through the hidden input.
    fireEvent.change(view.getByTestId("composer-attach-input"), { target: { files: [makeFile("picked.webp", "image/webp"), makeFile("notes.txt", "text/plain")] } });
    await waitFor(() => assert.equal(view.getAllByTestId("composer-attachment-chip").length, 3));
    await waitFor(() => assert.match(view.getByTestId("agent-workbench").textContent ?? "", /不是支持的图片/));

    // Remove one chip.
    fireEvent.click(view.getAllByTestId("composer-attachment-remove")[0]);
    await waitFor(() => assert.equal(view.getAllByTestId("composer-attachment-chip").length, 2));
    assert.equal((send as HTMLButtonElement).disabled, false, "an image alone is enough to send");

    // Send with no text at all: uploads first, then a prompt that references the stored images.
    fireEvent.click(send);
    await waitFor(() => assert.equal(Boolean(view.queryByTestId("composer-attachment-chip")), false));
    const uploads = calls.filter((c) => c.method === "POST" && c.url.endsWith(`/threads/${TID}/attachments`));
    assert.equal(uploads.length, 2);
    for (const upload of uploads) {
      const body = upload.body as { attachment: { type: string; mime_type: string; data_base64: string } };
      assert.equal(body.attachment.type, "image");
      assert.ok(body.attachment.data_base64.length > 40, "the image bytes are uploaded exactly once");
      assert.equal("data:image" in body.attachment, false);
    }
    const prompt = calls.find((c) => c.method === "POST" && c.url.endsWith(`/threads/${TID}/prompt`));
    assert.deepEqual(prompt?.body, {
      prompt: "",
      delivery_mode: "queue",
      attachments: [
        {
          type: "image",
          id: "11111111-2222-4333-8444-555555555555",
          name: "dropped",
          mime_type: "image/jpeg",
          url: `/threads/${TID}/attachments/11111111-2222-4333-8444-555555555555.png`,
          size_bytes: 68,
        },
        {
          type: "image",
          id: "11111111-2222-4333-8444-555555555555",
          name: "picked",
          mime_type: "image/webp",
          url: `/threads/${TID}/attachments/11111111-2222-4333-8444-555555555555.png`,
          size_bytes: 68,
        },
      ],
    });
    view.unmount();
  });

  it("keeps every chip when a later upload fails, releases what it already uploaded, and offers no attach control to external sessions", async () => {
    const thread = makeThread();
    const uploadedUrl = `/threads/${TID}/attachments/11111111-2222-4333-8444-555555555555.png`;
    const calls = mockFetch((call) => {
      if (call.url.endsWith(`/threads/${TID}`)) return json({ thread, runs: [], pending_approvals: [], checkpoints: [] });
      if (call.url.includes(`/threads/${TID}/events`)) return json({ events: [] });
      if (call.method === "DELETE" && call.url.endsWith(uploadedUrl)) return json({ ok: true, removed: true });
      if (call.url.endsWith(`/threads/${TID}/attachments`)) {
        // The first image is stored, the second is refused by the server.
        return calls.filter((c) => c.url.endsWith(`/threads/${TID}/attachments`)).length === 1
          ? json(
              {
                attachments: [
                  { type: "image", id: "11111111-2222-4333-8444-555555555555", name: "first", mime_type: "image/png", url: uploadedUrl, size_bytes: 68 },
                ],
              },
              201,
            )
          : json({ code: "BAD_REQUEST", message: "图片内容与声明类型不符" }, 400);
      }
      return undefined;
    });
    const view = wrap(
      React.createElement(AgentWorkbench, { ...workbenchProps, threadId: TID, allThreads: [thread] }),
      makeQc(),
    );
    await waitFor(() => assert.ok(view.getByTestId("composer-attach-btn")));
    fireEvent.change(view.getByTestId("composer-attach-input"), {
      target: { files: [makeFile("first.png"), makeFile("second.png")] },
    });
    await waitFor(() => assert.equal(view.getAllByTestId("composer-attachment-chip").length, 2));
    fireEvent.click(view.getByTestId("composer-send-btn"));

    // The failure is explained, nothing was prompted, both chips stay for a retry …
    await waitFor(() => assert.match(view.getByTestId("agent-workbench").textContent ?? "", /图片内容与声明类型不符/));
    assert.equal(
      calls.some((c) => c.method === "POST" && c.url.endsWith(`/threads/${TID}/prompt`)),
      false,
      "no prompt is sent when an upload fails",
    );
    assert.equal(view.getAllByTestId("composer-attachment-chip").length, 2);
    // … and the image that did reach the server is released again so it is not left behind.
    await waitFor(() =>
      assert.equal(
        calls.filter((c) => c.method === "DELETE" && c.url.endsWith(uploadedUrl)).length,
        1,
      ),
    );
    view.unmount();
    cleanup();

    // External terminal sessions cannot take attachments at all.
    const external = makeThread({ kind: "external", live: false, origin: "hook_mcp" });
    mockFetch((call) => {
      if (call.url.endsWith(`/threads/${TID}`)) return json({ thread: external, runs: [], pending_approvals: [], checkpoints: [] });
      if (call.url.includes(`/threads/${TID}/events`)) return json({ events: [] });
      return undefined;
    });
    const view2 = wrap(
      React.createElement(AgentWorkbench, { ...workbenchProps, threadId: TID, allThreads: [external] }),
      makeQc(),
    );
    await waitFor(() => assert.ok(view2.getByTestId("workbench-composer-input")));
    assert.equal(Boolean(view2.queryByTestId("composer-attach-btn")), false);
    assert.equal(Boolean(view2.queryByTestId("composer-attach-input")), false);
    view2.unmount();
  });
});

describe("Codex native thread goal & context injection (ComposerControlHub session tab)", () => {
  const goalPayload = (overrides: Partial<Record<string, unknown>> = {}) => ({
    objective: "完成发布",
    status: "active",
    token_budget: 50000,
    tokens_used: 1200,
    time_used_seconds: 30,
    created_at: 1700000000,
    updated_at: 1700000123,
    ...overrides,
  });

  it("renders the goal section only for live Codex threads and round-trips set/clear/inject", async () => {
    const calls = mockFetch((call) => {
      if (call.method === "GET" && call.url.endsWith(`/threads/${TID}/goal`)) {
        return json({ thread_id: TID, supported: true, goal: goalPayload() });
      }
      if (call.method === "PUT" && call.url.endsWith(`/threads/${TID}/goal`)) {
        return json({ thread_id: TID, supported: true, goal: goalPayload(call.body as Record<string, unknown>) });
      }
      if (call.method === "DELETE" && call.url.endsWith(`/threads/${TID}/goal`)) {
        return json({ thread_id: TID, supported: true, cleared: true });
      }
      if (call.method === "POST" && call.url.endsWith(`/threads/${TID}/inject`)) {
        return json({ thread_id: TID, supported: true, ok: true });
      }
      return undefined;
    });

    // Claude threads never see the Codex goal controls.
    wrap(
      React.createElement(ComposerControlHub, {
        thread: makeThread({ runtime: "claude" }),
        live: true,
        onSelectThread: () => {},
      }),
      makeQc(),
    );
    fireEvent.click(screen.getByTestId("composer-control-hub-btn"));
    fireEvent.click(screen.getByTestId("hub-tab-session"));
    assert.equal(screen.queryByTestId("codex-goal-section"), null, "claude threads have no goal section");
    assert.equal(screen.queryByTestId("codex-inject-input"), null, "claude threads have no inject input");
    cleanup();

    wrap(
      React.createElement(ComposerControlHub, {
        thread: makeThread({ runtime: "codex" }),
        live: true,
        onSelectThread: () => {},
      }),
      makeQc(),
    );
    fireEvent.click(screen.getByTestId("composer-control-hub-btn"));
    fireEvent.click(screen.getByTestId("hub-tab-session"));
    await screen.findByTestId("codex-goal-section");

    // The loaded goal hydrates the editor: objective text + status badge.
    await waitFor(() =>
      assert.equal(
        (screen.getByTestId("codex-goal-objective-input") as HTMLInputElement).value,
        "完成发布",
      ),
    );
    assert.ok(screen.getByTestId("codex-goal-status-badge").textContent?.includes("进行中"));

    // Editing + save PUTs objective, status and token budget together.
    fireEvent.change(screen.getByTestId("codex-goal-objective-input"), { target: { value: "冲刺发布" } });
    fireEvent.change(screen.getByTestId("codex-goal-status-select"), { target: { value: "paused" } });
    fireEvent.change(screen.getByTestId("codex-goal-budget-input"), { target: { value: "80000" } });
    fireEvent.click(screen.getByTestId("codex-goal-save-btn"));
    await waitFor(() =>
      assert.equal(
        calls.filter((c) => c.method === "PUT" && c.url.endsWith(`/threads/${TID}/goal`)).length,
        1,
      ),
    );
    assert.deepEqual(
      calls.find((c) => c.method === "PUT" && c.url.endsWith(`/threads/${TID}/goal`))?.body,
      { objective: "冲刺发布", status: "paused", token_budget: 80000 },
    );

    // Clear removes the goal server-side and resets the editor.
    fireEvent.click(screen.getByTestId("codex-goal-clear-btn"));
    await waitFor(() =>
      assert.equal(
        calls.filter((c) => c.method === "DELETE" && c.url.endsWith(`/threads/${TID}/goal`)).length,
        1,
      ),
    );
    await waitFor(() =>
      assert.equal((screen.getByTestId("codex-goal-objective-input") as HTMLInputElement).value, ""),
    );

    // Context injection posts the typed text once and clears the input on success.
    fireEvent.change(screen.getByTestId("codex-inject-input"), { target: { value: "记住：npm test" } });
    fireEvent.click(screen.getByTestId("codex-inject-btn"));
    await waitFor(() =>
      assert.equal(
        calls.filter((c) => c.method === "POST" && c.url.endsWith(`/threads/${TID}/inject`)).length,
        1,
      ),
    );
    assert.deepEqual(
      calls.find((c) => c.method === "POST" && c.url.endsWith(`/threads/${TID}/inject`))?.body,
      { text: "记住：npm test" },
    );
    await waitFor(() =>
      assert.equal((screen.getByTestId("codex-inject-input") as HTMLInputElement).value, ""),
    );
  });

  it("keeps the goal section in its empty state when the runtime cannot answer", async () => {
    mockFetch((call) => {
      if (call.method === "GET" && call.url.endsWith(`/threads/${TID}/goal`)) {
        return json({ thread_id: TID, supported: false, goal: null });
      }
      return undefined;
    });
    wrap(
      React.createElement(ComposerControlHub, {
        thread: makeThread({ runtime: "codex" }),
        live: true,
        onSelectThread: () => {},
      }),
      makeQc(),
    );
    fireEvent.click(screen.getByTestId("composer-control-hub-btn"));
    fireEvent.click(screen.getByTestId("hub-tab-session"));
    await screen.findByTestId("codex-goal-section");
    await waitFor(() =>
      assert.equal((screen.getByTestId("codex-goal-objective-input") as HTMLInputElement).value, ""),
    );
    // Nothing to clear yet, so the clear control stays disabled.
    assert.equal((screen.getByTestId("codex-goal-clear-btn") as HTMLButtonElement).disabled, true);
  });
});

describe("Codex model providers (ComposerControlHub tuning tab)", () => {
  const providersPayload = (overrides: Partial<Record<string, unknown>> = {}) => ({
    thread_id: TID,
    supported: true,
    default_provider_id: "openai",
    can_change_default: true,
    providers: [
      { id: "openai", name: "OpenAI", base_url: null, can_edit: false, settings: { type: "openai" } },
      {
        id: "gw-1",
        name: "Internal Gateway",
        base_url: "https://gw.internal/v1",
        can_edit: true,
        settings: {
          type: "customGateway",
          auth: { mode: "environmentVariable", env_key: "GW_API_KEY" },
        },
      },
      {
        id: "amazon-bedrock",
        name: "Amazon Bedrock",
        base_url: null,
        can_edit: false,
        settings: { type: "bedrock", profile: null, region: "us-east-1" },
      },
    ],
    capabilities: { image_generation: false, web_search: true },
    ...overrides,
  });

  it("loads providers on the tuning tab, renders badges + rows, and switches the default", async () => {
    const calls = mockFetch((call) => {
      if (call.method === "GET" && call.url.endsWith(`/threads/${TID}/codex/model-providers`)) {
        return json(providersPayload());
      }
      if (call.method === "PUT" && call.url.endsWith(`/threads/${TID}/codex/model-providers/default`)) {
        return json(
          providersPayload({
            default_provider_id: (call.body as { provider_id?: string }).provider_id ?? null,
          }),
        );
      }
      return undefined;
    });

    wrap(
      React.createElement(ComposerControlHub, {
        thread: makeThread({ runtime: "codex" }),
        live: true,
        onSelectThread: () => {},
      }),
      makeQc(),
    );
    fireEvent.click(screen.getByTestId("composer-control-hub-btn"));
    // tuning is the default tab; the section loads lazily once opened.
    await screen.findByTestId("codex-model-providers-section");

    // Capability badge: only the reported one renders.
    assert.ok(screen.getByTestId("codex-provider-cap-web-search"));
    assert.equal(screen.queryByTestId("codex-provider-cap-image-generation"), null);

    // Provider rows: name, id, base_url and env var name are shown; the
    // current default is badged and its switch button disabled.
    assert.ok(screen.getByTestId("codex-provider-row-openai").textContent?.includes("OpenAI"));
    assert.ok(screen.getByTestId("codex-provider-row-gw-1").textContent?.includes("https://gw.internal/v1"));
    assert.ok(screen.getByTestId("codex-provider-row-gw-1").textContent?.includes("GW_API_KEY"));
    assert.equal(
      (screen.getByTestId("codex-provider-default-btn-openai") as HTMLButtonElement).disabled,
      true,
      "already-default provider cannot be re-set",
    );

    fireEvent.click(screen.getByTestId("codex-provider-default-btn-gw-1"));
    await waitFor(() =>
      assert.equal(
        calls.filter(
          (c) => c.method === "PUT" && c.url.endsWith(`/threads/${TID}/codex/model-providers/default`),
        ).length,
        1,
      ),
    );
    assert.deepEqual(
      calls.find(
        (c) => c.method === "PUT" && c.url.endsWith(`/threads/${TID}/codex/model-providers/default`),
      )?.body,
      { provider_id: "gw-1" },
    );
  });

  it("edits an existing customGateway and creates a new one without ever sending raw secrets", async () => {
    const calls = mockFetch((call) => {
      if (call.method === "GET" && call.url.endsWith(`/threads/${TID}/codex/model-providers`)) {
        return json(providersPayload());
      }
      if (call.method === "PUT" && call.url.endsWith(`/threads/${TID}/codex/model-providers`)) {
        return json({
          thread_id: TID,
          supported: true,
          provider: {
            id: "gw-2",
            name: "Gateway Two",
            base_url: "https://gw2.internal/v1",
            can_edit: true,
            settings: { type: "customGateway", auth: { mode: "none" } },
          },
        });
      }
      return undefined;
    });

    wrap(
      React.createElement(ComposerControlHub, {
        thread: makeThread({ runtime: "codex" }),
        live: true,
        onSelectThread: () => {},
      }),
      makeQc(),
    );
    fireEvent.click(screen.getByTestId("composer-control-hub-btn"));
    await screen.findByTestId("codex-model-providers-section");

    // Edit an existing gateway: the editor hydrates from the provider row.
    fireEvent.click(screen.getByTestId("codex-provider-edit-btn-gw-1"));
    await waitFor(() =>
      assert.equal(
        (screen.getByTestId("codex-provider-name-input") as HTMLInputElement).value,
        "Internal Gateway",
      ),
    );
    assert.equal(
      (screen.getByTestId("codex-provider-baseurl-input") as HTMLInputElement).value,
      "https://gw.internal/v1",
    );
    assert.equal(
      (screen.getByTestId("codex-provider-envkey-input") as HTMLInputElement).value,
      "GW_API_KEY",
    );

    fireEvent.change(screen.getByTestId("codex-provider-name-input"), { target: { value: "Renamed GW" } });
    fireEvent.change(screen.getByTestId("codex-provider-envkey-input"), { target: { value: "GW2_API_KEY" } });
    fireEvent.click(screen.getByTestId("codex-provider-save-btn"));
    await waitFor(() =>
      assert.equal(
        calls.filter((c) => c.method === "PUT" && c.url.endsWith(`/threads/${TID}/codex/model-providers`))
          .length,
        1,
      ),
    );
    const editBody = calls.find(
      (c) => c.method === "PUT" && c.url.endsWith(`/threads/${TID}/codex/model-providers`),
    )?.body as Record<string, unknown>;
    assert.deepEqual(editBody, {
      settings: {
        type: "customGateway",
        provider_id: "gw-1",
        name: "Renamed GW",
        base_url: "https://gw.internal/v1",
        env_key: "GW2_API_KEY",
      },
    });
    assert.ok(!JSON.stringify(editBody).includes("sk-"), "raw secrets never travel the wire");

    // Create a brand-new gateway: no provider_id means "create new".
    fireEvent.change(screen.getByTestId("codex-provider-name-input"), { target: { value: "Gateway Two" } });
    fireEvent.change(screen.getByTestId("codex-provider-baseurl-input"), {
      target: { value: "https://gw2.internal/v1" },
    });
    fireEvent.change(screen.getByTestId("codex-provider-envkey-input"), { target: { value: "" } });
    fireEvent.click(screen.getByTestId("codex-provider-save-btn"));
    await waitFor(() =>
      assert.equal(
        calls.filter((c) => c.method === "PUT" && c.url.endsWith(`/threads/${TID}/codex/model-providers`))
          .length,
        2,
      ),
    );
    const createBody = calls
      .filter((c) => c.method === "PUT" && c.url.endsWith(`/threads/${TID}/codex/model-providers`))
      .map((c) => c.body as Record<string, unknown>)[1];
    assert.deepEqual(createBody, {
      settings: {
        type: "customGateway",
        name: "Gateway Two",
        base_url: "https://gw2.internal/v1",
        env_key: null,
      },
    });
  });

  it("stays hidden on Claude threads and when the runtime reports unsupported", async () => {
    mockFetch((call) => {
      if (call.method === "GET" && call.url.endsWith(`/threads/${TID}/codex/model-providers`)) {
        return json({
          thread_id: TID,
          supported: false,
          default_provider_id: null,
          can_change_default: false,
          providers: [],
          capabilities: null,
        });
      }
      return undefined;
    });

    // Claude threads never fetch or render the provider section.
    wrap(
      React.createElement(ComposerControlHub, {
        thread: makeThread({ runtime: "claude" }),
        live: true,
        onSelectThread: () => {},
      }),
      makeQc(),
    );
    fireEvent.click(screen.getByTestId("composer-control-hub-btn"));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(screen.queryByTestId("codex-model-providers-section"), null);
    cleanup();

    // Codex threads hide the section when supported: false.
    wrap(
      React.createElement(ComposerControlHub, {
        thread: makeThread({ runtime: "codex" }),
        live: true,
        onSelectThread: () => {},
      }),
      makeQc(),
    );
    fireEvent.click(screen.getByTestId("composer-control-hub-btn"));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(screen.queryByTestId("codex-model-providers-section"), null);
  });
});
