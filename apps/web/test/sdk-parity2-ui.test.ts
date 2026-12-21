import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  AgentThread,
  LiveEventEnvelope,
  ThreadDetailResponse,
  ThreadElicitation,
  ThreadEvent,
  ThreadLiveFrame,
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
const { ElicitationCard, parseFormFields } = await import("../src/components/ElicitationCard.tsx");
const { AgentWorkbench } = await import("../src/components/AgentWorkbench.tsx");
const { ComposerControlHub } = await import("../src/components/ComposerControlHub.tsx");
const { ModelEffortSelect } = await import("../src/components/ModelEffortSelect.tsx");
const { ContextUsagePopover } = await import("../src/components/ContextUsagePopover.tsx");
const { RuntimeMcpPopover } = await import("../src/components/RuntimeMcpPopover.tsx");
const { SubagentsPopover } = await import("../src/components/SubagentsPopover.tsx");
const { CodexProviderHistoryPanel } = await import("../src/components/CodexProviderHistoryPanel.tsx");
const { SettingsView } = await import("../src/components/SettingsView.tsx");
const { StepSchemaEditor } = await import("../src/components/WorkflowView.tsx");
const { applyLiveEventToCache } = await import("../src/use-live-events.ts");
const {
  clearAllLiveOverlays,
  clearPromptSuggestion,
  dispatchLiveFrame,
  emptyLiveOverlay,
  reduceLiveFrame,
} = await import("../src/live-overlay.ts");

const TID = "thr-parity2";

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
    model: null,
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

function frame(
  seq: number,
  afterSeq: number,
  type: ThreadEvent["type"],
  payload: Record<string, unknown>,
): ThreadLiveFrame {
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

function envelope(payload: Record<string, unknown>, type: LiveEventEnvelope["type"] = "thread.event"): LiveEventEnvelope {
  return { id: 9999, type, thread_id: TID, payload, created_at: "2026-12-15T00:00:05.000Z" };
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

beforeEach(() => {
  clearAllLiveOverlays();
});

afterEach(() => {
  cleanup();
  while (createdClients.length > 0) createdClients.pop()?.clear();
  globalThis.fetch = originalFetch;
  clearAllLiveOverlays();
});

describe("Item 6/12: overlay suggestion, notices and diff", () => {
  it("tracks the prompt suggestion and clears it when the next turn streams or the user sends", () => {
    let overlay = emptyLiveOverlay();
    overlay = reduceLiveFrame(
      overlay,
      frame(-1, 0, "status", { phase: "prompt_suggestion", suggestion: "要继续写测试吗？" }),
    );
    assert.equal(overlay.promptSuggestion, "要继续写测试吗？");

    // A new turn's first text delta invalidates the suggestion.
    overlay = reduceLiveFrame(overlay, frame(-2, 0, "text", { phase: "delta", delta: "好的" }));
    assert.equal(overlay.promptSuggestion, null);

    // Module-level store: the user sending their own prompt clears it too.
    dispatchLiveFrame(TID, frame(-3, 0, "status", { phase: "prompt_suggestion", suggestion: "s2" }));
    clearPromptSuggestion(TID);
    dispatchLiveFrame(TID, frame(-4, 1, "text", { phase: "delta", delta: "x" }));
    clearPromptSuggestion(TID);
    clearAllLiveOverlays();
  });

  it("collects observability notices and the latest turn diff", () => {
    let overlay = emptyLiveOverlay();
    overlay = reduceLiveFrame(
      overlay,
      frame(-1, 0, "status", { phase: "hook", hookPhase: "started", hookName: "lint", text: "Hook lint 运行中" }),
    );
    overlay = reduceLiveFrame(
      overlay,
      frame(-2, 0, "status", { phase: "memory_recall", count: 3, mode: "select" }),
    );
    overlay = reduceLiveFrame(
      overlay,
      frame(-3, 0, "status", { phase: "guardian_warning", text: "命令将修改全局配置" }),
    );
    assert.equal(overlay.notices.length, 3);
    assert.match(overlay.notices[1].text, /3 条记忆/);

    overlay = reduceLiveFrame(
      overlay,
      frame(-4, 0, "tool", { phase: "diff", diff: "--- a\n+++ b\n" }),
    );
    assert.equal(overlay.diff?.text, "--- a\n+++ b\n");
  });
});

describe("Item 7: ElicitationCard", () => {
  const baseElicitation: ThreadElicitation = {
    request_id: "req-1",
    runtime: "claude",
    server_name: "jira",
    message: "请提供工单信息",
    mode: "form",
    requested_schema: {
      type: "object",
      properties: {
        ticket: { type: "string", title: "工单号" },
        priority: { type: "string", title: "优先级", enum: ["low", "high"] },
        attempts: { type: "number", title: "次数" },
        verified: { type: "boolean", title: "已验证" },
      },
      required: ["ticket"],
    },
    turn_id: null,
    created_at: "2026-12-15T00:00:00Z",
  };

  it("parses JSON-Schema properties into string/number/boolean/enum fields", () => {
    const fields = parseFormFields(baseElicitation.requested_schema);
    assert.deepEqual(
      fields.map((f) => [f.key, f.type, f.required]),
      [
        ["ticket", "string", true],
        ["priority", "enum", false],
        ["attempts", "number", false],
        ["verified", "boolean", false],
      ],
    );
    assert.deepEqual(fields[1].enumValues.map((v) => v.value), ["low", "high"]);
  });

  it("accept posts the typed form content", async () => {
    const calls = mockFetch(() => json({ ok: true }));
    wrap(
      React.createElement(ElicitationCard, { threadId: TID, elicitation: baseElicitation }),
      makeQc(),
    );
    await screen.findByTestId("elicitation-card-req-1");
    fireEvent.change(screen.getByTestId("elicitation-field-ticket"), {
      target: { value: "CFX-42" },
    });
    fireEvent.change(screen.getByTestId("elicitation-field-priority"), {
      target: { value: "high" },
    });
    fireEvent.change(screen.getByTestId("elicitation-field-attempts"), {
      target: { value: "3" },
    });
    fireEvent.click(screen.getByTestId("elicitation-accept-btn"));
    await waitFor(() => assert.equal(calls.length, 1));
    const call = calls[0];
    assert.equal(call.method, "POST");
    assert.equal(call.url, `/threads/${TID}/elicitations/req-1/respond`);
    assert.deepEqual(call.body, {
      action: "accept",
      content: { ticket: "CFX-42", priority: "high", attempts: 3 },
    });
  });

  it("blocks accept while a required field is empty and decline posts without content", async () => {
    const calls = mockFetch(() => json({ ok: true }));
    wrap(
      React.createElement(ElicitationCard, { threadId: TID, elicitation: baseElicitation }),
      makeQc(),
    );
    await screen.findByTestId("elicitation-card-req-1");
    fireEvent.click(screen.getByTestId("elicitation-accept-btn"));
    await screen.findByTestId("elicitation-error");
    assert.match(screen.getByTestId("elicitation-error").textContent ?? "", /工单号/);
    assert.equal(calls.length, 0, "no request until required fields are filled");

    fireEvent.click(screen.getByTestId("elicitation-decline-btn"));
    await waitFor(() => assert.equal(calls.length, 1));
    assert.deepEqual(calls[0].body, { action: "decline" });
  });

  it("renders only http(s) links for URL-mode elicitations", () => {
    wrap(
      React.createElement(ElicitationCard, {
        threadId: TID,
        elicitation: { ...baseElicitation, mode: "url", url: "javascript:alert(1)" },
      }),
      makeQc(),
    );
    assert.equal(screen.queryByTestId("elicitation-url-link"), null, "non-http url renders as text");

    cleanup();
    wrap(
      React.createElement(ElicitationCard, {
        threadId: TID,
        elicitation: { ...baseElicitation, mode: "url", url: "https://example.com/login" },
      }),
      makeQc(),
    );
    const link = screen.getByTestId("elicitation-url-link") as HTMLAnchorElement;
    assert.equal(link.getAttribute("href"), "https://example.com/login");
    assert.equal(link.getAttribute("rel"), "noreferrer noopener");
  });
});

describe("Item 9/10: ComposerControlHub review popover and thinking switch (migrated from SessionOpsBar)", () => {
  it("shows the Codex review control only on live Codex threads and posts the target", async () => {
    const calls = mockFetch(() => json({ thread_id: TID, turn_id: "t", review_thread_id: null, ok: true, supported: true }));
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
    assert.equal(screen.queryByTestId("hub-review-uncommitted"), null, "claude threads have no review control");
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
    fireEvent.click(screen.getByTestId("hub-review-uncommitted"));
    const reviewCalls = () => calls.filter((c) => c.url.endsWith(`/threads/${TID}/review`));
    await waitFor(() => assert.equal(reviewCalls().length, 1));
    assert.deepEqual(reviewCalls()[0].body, { target: { type: "uncommitted" } });

    // A branch target rides the input field (re-open the hub first —
    // triggering a review closes it).
    fireEvent.click(screen.getByTestId("composer-control-hub-btn"));
    fireEvent.click(screen.getByTestId("hub-tab-session"));
    fireEvent.change(screen.getByTestId("hub-review-branch"), { target: { value: "main" } });
    fireEvent.keyDown(screen.getByTestId("hub-review-branch"), { key: "Enter" });
    await waitFor(() => assert.equal(reviewCalls().length, 2));
    assert.deepEqual(reviewCalls()[1].body, { target: { type: "base_branch", branch: "main" } });
  });

  it("switches the thinking display on live Claude threads (and offline too)", async () => {
    const calls = mockFetch(() =>
      json({ ok: true, supported: true, thread: makeThread({ thinking_display: "highlights" }) }),
    );
    wrap(
      React.createElement(ComposerControlHub, {
        thread: makeThread({ thinking_display: "summarized" }),
        live: true,
        onSelectThread: () => {},
      }),
      makeQc(),
    );
    fireEvent.click(screen.getByTestId("composer-control-hub-btn"));
    const summarized = screen.getByTestId("hub-thinking-display-summarized");
    assert.ok(summarized.className.includes("accent"), "the current mode reads as selected");
    fireEvent.click(screen.getByTestId("hub-thinking-display-highlights"));
    const thinkingCalls = () => calls.filter((c) => c.url.endsWith(`/threads/${TID}/thinking`));
    await waitFor(() => assert.equal(thinkingCalls().length, 1));
    assert.deepEqual(thinkingCalls()[0].body, { thinking_display: "highlights" });
  });

  it("shows sandbox and extra-directory badges from the thread row", async () => {
    mockFetch((call) => {
      if (call.url.endsWith(`/threads/${TID}`)) {
        return json({
          thread: makeThread({ sandbox_enabled: true, additional_dirs: ["/a", "/b"] }),
          runs: [],
          pending_approvals: [],
          checkpoints: [],
        });
      }
      if (call.url.includes(`/threads/${TID}/events`)) return json({ events: [] });
      if (call.url.endsWith("/context-usage") || call.url.endsWith("/mcp-servers")) {
        return json({ thread_id: TID, supported: false, usage: null, servers: [] });
      }
      return undefined;
    });
    wrap(
      React.createElement(AgentWorkbench, {
        cliProbes: [],
        allThreads: [makeThread({ sandbox_enabled: true, additional_dirs: ["/a", "/b"] })],
        peerCalls: [],
        onResolveApproval: () => {},
        onSelectThread: () => {},
        forkModalOpen: false,
        onSetForkModalOpen: () => {},
        threadId: TID,
      }),
      makeQc(),
    );
    await waitFor(() => assert.ok(screen.getByTestId("status-chip-sandbox")));
    assert.ok(screen.getByTestId("status-chip-sandbox").textContent?.includes("沙箱"));
    assert.ok(screen.getByTestId("status-chip-dirs").textContent?.includes("+2"));
  });

  it("opens Claude tuning popover for Fast Mode, Thinking Budget, and Output Styles (A1-A3)", async () => {
    const calls = mockFetch((call) => {
      if (call.url === `/threads/${TID}/output-styles`) {
        return json({
          thread_id: TID,
          supported: true,
          current_style: "default",
          available_styles: ["default", "concise"],
        });
      }
      if (call.url === `/threads/${TID}/flag-settings`) {
        return json({ ok: true, supported: true });
      }
      if (call.url === `/threads/${TID}/thinking`) {
        return json({ ok: true, supported: true, thread: makeThread() });
      }
      return undefined;
    });
    wrap(
      React.createElement(ComposerControlHub, {
        thread: makeThread({ runtime: "claude" }),
        live: true,
        onSelectThread: () => {},
      }),
      makeQc(),
    );

    fireEvent.click(screen.getByTestId("composer-control-hub-btn"));
    await screen.findByTestId("hub-style-concise");

    fireEvent.click(screen.getByTestId("hub-fast-mode-btn"));
    await waitFor(() => assert.ok(calls.some((c) => c.url === `/threads/${TID}/flag-settings`)));
    assert.deepEqual(
      calls.find((c) => c.url === `/threads/${TID}/flag-settings`)?.body,
      { settings: { fastMode: true } },
    );

    fireEvent.click(screen.getByTestId("hub-budget-8192"));
    await waitFor(() => assert.ok(calls.some((c) => c.url === `/threads/${TID}/thinking`)));
    assert.deepEqual(
      calls.find((c) => c.url === `/threads/${TID}/thinking`)?.body,
      { thinking_display: "summarized", max_thinking_tokens: 8192 },
    );

    fireEvent.click(screen.getByTestId("hub-style-concise"));
    await waitFor(() =>
      assert.ok(
        calls.some(
          (c) =>
            c.url === `/threads/${TID}/flag-settings` &&
            (c.body as { settings?: { outputStyle?: string } })?.settings?.outputStyle === "concise",
        ),
      ),
    );
  });

  it("saves Claude tuning while the session is stopped instead of locking the controls (offline)", async () => {
    const calls = mockFetch((call) => {
      if (call.url === `/threads/${TID}/flag-settings`) {
        return json({ ok: true, supported: true, deferred: true });
      }
      if (call.url === `/threads/${TID}/thinking`) {
        return json({ ok: true, supported: true, thread: makeThread() });
      }
      return undefined;
    });
    wrap(
      React.createElement(ComposerControlHub, {
        thread: makeThread({
          runtime: "claude",
          live: false,
          sdk_config: { max_thinking_tokens: 4096, fast_mode: false, output_style: null },
        }),
        live: false,
        onSelectThread: () => {},
      }),
      makeQc(),
    );

    fireEvent.click(screen.getByTestId("composer-control-hub-btn"));
    await screen.findByTestId("composer-control-hub-popover");

    // Offline controls are enabled and the persisted budget hydrates from sdk_config.
    const fast = screen.getByTestId("hub-fast-mode-btn") as HTMLButtonElement;
    assert.equal(fast.disabled, false, "fast mode is clickable while stopped");
    assert.equal((screen.getByTestId("hub-budget-8192") as HTMLButtonElement).disabled, false);
    assert.match(
      screen.getByTestId("hub-budget-4096").className,
      /accent/,
      "persisted budget reads as selected",
    );

    // Fast Mode saves through flag-settings and reports the deferred status.
    fireEvent.click(fast);
    await waitFor(() =>
      assert.ok(calls.some((c) => c.url.endsWith(`/threads/${TID}/flag-settings`))),
    );
    assert.deepEqual(
      calls.find((c) => c.url.endsWith(`/threads/${TID}/flag-settings`))?.body,
      { settings: { fastMode: true } },
    );
    await waitFor(() =>
      assert.match(
        screen.getByTestId("composer-control-hub-popover").textContent ?? "",
        /已保存（下次启动时生效）/,
      ),
    );

    // Budget presets persist through /thinking while stopped.
    fireEvent.click(screen.getByTestId("hub-budget-8192"));
    await waitFor(() =>
      assert.ok(calls.some((c) => c.url.endsWith(`/threads/${TID}/thinking`))),
    );
    assert.deepEqual(
      calls.find((c) => c.url.endsWith(`/threads/${TID}/thinking`))?.body,
      { thinking_display: "summarized", max_thinking_tokens: 8192 },
    );

    // Offline output-style presets are offered without a live runtime.
    const concise = screen.getByTestId("hub-style-concise") as HTMLButtonElement;
    assert.equal(concise.disabled, false);
    fireEvent.click(concise);
    await waitFor(() =>
      assert.ok(
        calls.some(
          (c) =>
            c.url.endsWith(`/threads/${TID}/flag-settings`) &&
            (c.body as { settings?: { outputStyle?: string } })?.settings?.outputStyle === "concise",
        ),
      ),
    );
  });
});

describe("Item 8: ContextUsagePopover account panel", () => {
  it("renders the account summary and Codex rate limits alongside usage", async () => {
    const usagePayload = {
      thread_id: TID,
      supported: true,
      usage: {
        total_tokens: 1000,
        context_window: 10_000,
        percent_used: 10,
        rate_limits: [] as unknown[],
        categories: [] as unknown[],
        updated_at: "2026-12-15T00:00:00Z",
      },
    };
    const accountPayload = {
      thread_id: TID,
      supported: true,
      account: { email: "u@example.com", plan: "pro", auth_mode: "chatgpt" },
      rate_limits: [
        { status: "allowed_warning", rate_limit_type: "codex_primary", utilization: 85, resets_at: null },
      ],
      usage: null,
    };
    const qc = makeQc([
      ["thread-context-usage", TID, usagePayload],
      ["thread-account", TID, accountPayload],
    ]);
    // Background refetches must answer with the same payloads, or the popover
    // would drop its data mid-render.
    mockFetch((call) =>
      call.url.endsWith("/context-usage")
        ? json(usagePayload)
        : call.url.endsWith("/account")
          ? json(accountPayload)
          : undefined,
    );
    wrap(
      React.createElement(ContextUsagePopover, { threadId: TID, enabled: true, compactDisabled: false }),
      qc,
    );
    await screen.findByTestId("context-usage-pill");
    await act(async () => {
      fireEvent.click(screen.getByTestId("context-usage-pill"));
    });
    await screen.findByTestId("context-account-block");
    assert.match(
      screen.getByTestId("context-account-summary").textContent ?? "",
      /u@example\.com/,
    );
    const limits = screen.getByTestId("context-account-rate-limits").textContent ?? "";
    assert.match(limits, /Codex 主限额/);
    assert.match(limits, /85%/);
  });
});

describe("Item 13: workflow structured output editor", () => {
  it("validates JSON schema drafts with inline feedback", async () => {
    const states: Array<{ steps: Array<Record<string, unknown>> }> = [];
    const qc = makeQc();
    const TestHarness = () => {
      const [steps, setSteps] = React.useState([
        { key: "a", title: "A", kind: "agent", depends_on: [], prompt_template: "p" },
      ]);
      states.push({ steps: [...steps] as Array<Record<string, unknown>> });
      return React.createElement(StepSchemaEditor, { idx: 0, step: steps[0] as never, onPatch: setSteps as never });
    };
    wrap(React.createElement(QueryClientProvider, { client: qc }, React.createElement(TestHarness)), qc);

    fireEvent.click(screen.getByTestId("workflow-step-schema-toggle-0"));
    const input = screen.getByTestId("workflow-step-schema-input-0") as HTMLTextAreaElement;
    await screen.findByTestId("workflow-step-schema-ok-0");

    fireEvent.change(input, { target: { value: "{not json" } });
    await screen.findByTestId("workflow-step-schema-error-0");
    assert.equal(states[states.length - 1].steps[0].output_schema ?? null, null, "invalid JSON keeps schema unset");

    fireEvent.change(input, {
      target: { value: '{"type":"object","properties":{"n":{"type":"number"}}}' },
    });
    await screen.findByTestId("workflow-step-schema-ok-0");
    assert.deepEqual(states[states.length - 1].steps[0].output_schema, {
      type: "object",
      properties: { n: { type: "number" } },
    });
  });
});

describe("live events cache: elicitation envelopes", () => {
  it("elicitation events refresh the thread detail panel", () => {
    const qc = makeQc([
      ["thread-detail", TID, { thread: makeThread(), runs: [], pending_approvals: [], checkpoints: [], queued_run_ids: [] } as unknown as ThreadDetailResponse],
    ]);
    const invalidated: string[][] = [];
    applyLiveEventToCache(
      qc,
      envelope({ elicitation: { request_id: "r1" } }, "thread.elicitation.requested"),
      (key) => invalidated.push(key as string[]),
    );
    applyLiveEventToCache(
      qc,
      envelope({ request_id: "r1", action: "accept" }, "thread.elicitation.resolved"),
      (key) => invalidated.push(key as string[]),
    );
    assert.deepEqual(invalidated, [
      ["thread-detail", TID],
      ["thread-detail", TID],
    ]);
  });
});

describe("Codex C1-C8 UI surfaces: Codex config popover & Guardian approval chip", () => {
  it("opens the Codex config popover and toggles native skills and experimental features", async () => {
    const calls = mockFetch(({ url }) => {
      if (url.endsWith("/codex/config")) {
        return json({
          thread_id: TID,
          supported: true,
          config: {},
          experimental_features: [
            {
              name: "guardian_strict",
              stage: "beta",
              display_name: "Guardian Strict",
              description: "Strict review",
              enabled: false,
              default_enabled: false,
            },
          ],
          permission_profiles: [{ id: "readonly-audit", description: "Read only", allowed: true }],
        });
      }
      if (url.includes("/runtime-skills")) {
        return json({
          thread_id: TID,
          supported: true,
          skills: [
            {
              name: "review-pr",
              description: "PR review",
              path: "/tmp/skills/review-pr/SKILL.md",
              scope: "user",
              enabled: true,
            },
          ],
        });
      }
      if (url.endsWith("/codex/windows-sandbox")) {
        return json({ thread_id: TID, supported: true, status: "notConfigured" });
      }
      if (url.includes("/codex/plugins")) {
        return json({
          thread_id: TID,
          supported: true,
          plugins: [{ id: "codex.git", name: "Git Helper", installed: true }],
          apps: [],
        });
      }
      if (url.endsWith("/hooks")) {
        return json({ thread_id: TID, supported: true, entries: [] });
      }
      return json({ ok: true, supported: true });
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
    await screen.findByTestId("composer-control-hub-popover");
    const skillBtn = await screen.findByTestId("hub-skill-review-pr");
    fireEvent.click(skillBtn);
    await waitFor(() =>
      assert.ok(calls.some((c) => c.url.endsWith("/runtime-skills/toggle") && c.method === "POST")),
    );

    const featBtn = await screen.findByTestId("hub-feature-guardian_strict");
    fireEvent.click(featBtn);
    await waitFor(() =>
      assert.ok(
        calls.some((c) => c.url.endsWith("/codex/experimental-features") && c.method === "POST"),
      ),
    );
  });

  it("carries reviewId and canApprove on denied Guardian auto_approval_review notices", () => {
    const overlay = reduceLiveFrame(
      emptyLiveOverlay(),
      frame(-1, 0, "status", {
        phase: "auto_approval_review",
        reviewPhase: "completed",
        reviewId: "rev-denied-42",
        reviewStatus: "denied",
        canApprove: true,
        text: "Guardian 拒绝了高风险命令",
      }),
    );
    assert.equal(overlay.notices.length, 1);
    assert.equal(overlay.notices[0]?.reviewId, "rev-denied-42");
    assert.equal(overlay.notices[0]?.canApprove, true);
  });

  it("exposes Claude 1M context toggle, dynamic additional directories, and offline connect CTA when not live", async () => {
    const calls = mockFetch((call) => {
      if (call.url.endsWith("/sdk-config") && call.method === "PUT") {
        return json({ ok: true, thread: makeThread({ sdk_config: { betas: ["context-1m-2025-08-07"] } }) });
      }
      if (call.url.endsWith("/additional-dirs") && call.method === "PUT") {
        return json({ ok: true, applied_live: false, thread: makeThread({ additional_dirs: ["/tmp/extra"] }) });
      }
      return json({ ok: true });
    });

    let activated = 0;
    wrap(
      React.createElement(ComposerControlHub, {
        thread: makeThread({ runtime: "claude", live: false }),
        live: false,
        canActivate: true,
        onActivate: async () => {
          activated += 1;
        },
        onSelectThread: () => {},
      }),
      makeQc(),
    );

    fireEvent.click(screen.getByTestId("composer-control-hub-btn"));
    await screen.findByTestId("composer-control-hub-popover");
    fireEvent.click(screen.getByTestId("hub-1m-context-btn"));
    await waitFor(() =>
      assert.ok(calls.some((c) => c.url.endsWith("/sdk-config") && c.method === "PUT")),
    );
    const sdkCall = calls.find((c) => c.url.endsWith("/sdk-config"));
    assert.deepEqual(sdkCall?.body, { sdk_config: { betas: ["context-1m-2025-08-07"] } });

    fireEvent.click(screen.getByTestId("hub-activate-btn"));
    await waitFor(() => assert.equal(activated, 1));

    fireEvent.click(screen.getByTestId("hub-tab-dirs"));
    await screen.findByTestId("hub-dirs-panel");
    fireEvent.change(screen.getByTestId("hub-dirs-input"), { target: { value: "/tmp/extra" } });
    fireEvent.click(screen.getByTestId("hub-dirs-add-btn"));
    await waitFor(() =>
      assert.ok(calls.some((c) => c.url.endsWith("/additional-dirs") && c.method === "PUT")),
    );
    const dirCall = calls.find((c) => c.url.endsWith("/additional-dirs"));
    assert.deepEqual(dirCall?.body, { additional_dirs: ["/tmp/extra"] });
  });

  it("closes all 8 remaining SDK frontend surfaces (agents defs, MCP resource/tool call, Codex config write, provider session, Codex lazy turns/items, Claude prewarm, advanced sdk_config)", async () => {
    const calls = mockFetch((call) => {
      if (call.url.endsWith("/subagents")) {
        return json({ thread_id: TID, supported: true, subagents: [] });
      }
      if (call.url.endsWith("/agents")) {
        return json({
          thread_id: TID,
          supported: true,
          agents: [{ name: "code-reviewer", description: "Reviews PR diffs", model: "claude-sonnet-4-6" }],
        });
      }
      if (call.url.endsWith("/mcp-servers")) {
        return json({
          thread_id: TID,
          supported: true,
          servers: [{ name: "docs", status: "connected", tools: ["search_docs"] }],
        });
      }
      if (call.url.includes("/mcp/servers/docs/resource")) {
        return json({
          ok: true,
          supported: true,
          contents: [{ uri: "resource://readme", text: "Hello MCP Resource" }],
        });
      }
      if (call.url.endsWith("/mcp/tools/call")) {
        return json({ ok: true, supported: true, content: [{ type: "text", text: "tool-result-42" }] });
      }
      if (call.url.endsWith("/codex/config") && call.method === "POST") {
        return json({ ok: true, supported: true });
      }
      if (call.url.endsWith("/codex/config")) {
        return json({ thread_id: TID, supported: true, config: {}, experimental_features: [], permission_profiles: [] });
      }
      if (call.url.endsWith("/context-usage")) {
        return json({ thread_id: TID, supported: false, usage: null });
      }
      if (call.url.endsWith("/provider-session")) {
        return json({
          thread_id: TID,
          supported: true,
          info: { session_id: "sess-abc123456", summary: "Fix ACL", git_branch: "dev", last_modified: 1700000000 },
        });
      }
      if (call.url.includes("/provider-turns")) {
        return json({
          thread_id: TID,
          supported: true,
          turns: [{ id: "turn-1", status: "completed", error_message: null, final_text: "Done", item_count: 1 }],
          next_cursor: null,
          backwards_cursor: null,
        });
      }
      if (call.url.includes("/provider-items")) {
        return json({
          thread_id: TID,
          supported: true,
          items: [{ turn_id: "turn-1", item: { type: "agentMessage", text: "Paged turn item" } }],
          next_cursor: null,
          backwards_cursor: null,
        });
      }
      if (call.url.endsWith("/runtime/prewarm")) {
        return json({ ok: true, prewarmed: true });
      }
      if (call.url.endsWith("/sdk-config") && call.method === "PUT") {
        return json({ ok: true, thread: makeThread() });
      }
      if (call.url.includes("/federation/nodes")) {
        return json({ nodes: [], settings: { manual_peers: [], has_secret: false, auto_discovery: true } });
      }
      if (call.url.includes("/mica/status")) {
        return json({ available: false, running: false, executable: "mica", panes: [] });
      }
      return json({ ok: true, supported: false, skills: [], plugins: [], apps: [], entries: [], settings: {} });
    });

    // #1 SubagentsPopover: available Agent definitions tab
    wrap(React.createElement(SubagentsPopover, { threadId: TID, enabled: true }), makeQc());
    const subPill = await screen.findByTestId("subagents-pill");
    fireEvent.click(subPill);
    fireEvent.click(await screen.findByTestId("subagents-tab-defs"));
    await screen.findByTestId("subagent-def-code-reviewer");
    cleanup();

    // #2 & #3 RuntimeMcpPopover: read MCP resource & call Codex MCP tool
    wrap(React.createElement(RuntimeMcpPopover, { threadId: TID, enabled: true, runtime: "codex" }), makeQc());
    fireEvent.click(await screen.findByTestId("runtime-mcp-pill"));
    fireEvent.click(await screen.findByTestId("mcp-inspect-docs"));
    fireEvent.change(screen.getByTestId("mcp-resource-uri-docs"), { target: { value: "resource://readme" } });
    fireEvent.click(screen.getByTestId("mcp-resource-read-docs"));
    await waitFor(() =>
      assert.match(screen.getByTestId("mcp-resource-output-docs").textContent ?? "", /Hello MCP Resource/),
    );
    fireEvent.click(screen.getByTestId("mcp-tool-call-docs"));
    await waitFor(() =>
      assert.match(screen.getByTestId("mcp-tool-output-docs").textContent ?? "", /tool-result-42/),
    );
    cleanup();

    // #4 ComposerControlHub Codex config write (migrated from SessionOpsBar)
    wrap(
      React.createElement(ComposerControlHub, { thread: makeThread({ runtime: "codex" }), live: true, onSelectThread: () => {} }),
      makeQc(),
    );
    fireEvent.click(screen.getByTestId("composer-control-hub-btn"));
    fireEvent.change(await screen.findByTestId("hub-codex-cfg-key"), { target: { value: "approval_policy" } });
    fireEvent.change(screen.getByTestId("hub-codex-cfg-val"), { target: { value: '"on-request"' } });
    fireEvent.click(screen.getByTestId("hub-codex-cfg-write"));
    await waitFor(() =>
      assert.ok(calls.some((c) => c.url.endsWith("/codex/config") && c.method === "POST")),
    );
    cleanup();

    // #5 ContextUsagePopover provider session metadata
    wrap(React.createElement(ContextUsagePopover, { threadId: TID, enabled: true, compactDisabled: false }), makeQc());
    fireEvent.click(await screen.findByTestId("context-usage-pill"));
    const meta = await screen.findByTestId("context-provider-session");
    assert.match(meta.textContent ?? "", /Fix ACL/);
    cleanup();

    // #6 CodexProviderHistoryPanel lazy turns + items
    wrap(React.createElement(CodexProviderHistoryPanel, { threadId: TID }), makeQc());
    fireEvent.click(screen.getByTestId("codex-provider-history-btn"));
    const turnRow = await screen.findByTestId("codex-turn-row-turn-1");
    fireEvent.click(turnRow);
    await waitFor(() =>
      assert.match(screen.getByTestId("codex-turn-items-turn-1").textContent ?? "", /Paged turn item/),
    );
    cleanup();

    // #7 SettingsView Claude prewarm button
    wrap(
      React.createElement(SettingsView, {
        cliProbes: [{ runtime: "claude", label: "Claude Code", executable: "claude", available: true, version: "2.1.0", resolved_path: "/usr/local/bin/claude", models: [] }],
        onSelectTheme: () => {},
      }),
      makeQc(),
    );
    fireEvent.click(screen.getByTestId("settings-nav-runtimes"));
    fireEvent.click(await screen.findByTestId("runtime-prewarm-claude-btn"));
    await waitFor(() => assert.ok(calls.some((c) => c.url.endsWith("/runtime/prewarm") && c.method === "POST")));
    cleanup();

    // #8 ComposerControlHub Claude advanced sdk_config editor (migrated from SessionOpsBar)
    wrap(
      React.createElement(ComposerControlHub, { thread: makeThread({ runtime: "claude" }), live: true, onSelectThread: () => {} }),
      makeQc(),
    );
    fireEvent.click(screen.getByTestId("composer-control-hub-btn"));
    fireEvent.change(await screen.findByTestId("hub-allowed-tools-input"), { target: { value: "Read, Grep" } });
    fireEvent.change(screen.getByTestId("hub-task-budget-input"), { target: { value: "50000" } });
    fireEvent.click(screen.getByTestId("hub-save-advanced-btn"));
    await waitFor(() =>
      assert.ok(
        calls.some(
          (c) =>
            c.url.endsWith("/sdk-config") &&
            c.method === "PUT" &&
            (c.body as { sdk_config?: { task_budget_tokens?: number } })?.sdk_config?.task_budget_tokens === 50000,
        ),
      ),
    );
  });

  it("ComposerControlHub unifies tuning, dirs, and session ops into one 3-tab popover", async () => {
    const calls = mockFetch((call) => {
      if (call.url.endsWith("/sdk-config") && call.method === "PUT") {
        return json({ ok: true, thread: makeThread({ sdk_config: { betas: ["context-1m-2025-08-07"] } }) });
      }
      if (call.url.endsWith("/additional-dirs") && call.method === "PUT") {
        return json({ ok: true, applied_live: false, thread: makeThread({ additional_dirs: ["/tmp/docs"] }) });
      }
      if (call.url.endsWith("/tag") && call.method === "POST") {
        return json({ thread: makeThread({ tag: "release" }) });
      }
      return json({ ok: true, supported: false, available_styles: [], current_style: null });
    });

    wrap(
      React.createElement(ComposerControlHub, {
        thread: makeThread({ runtime: "claude", live: true }),
        live: true,
        onSelectThread: () => {},
      }),
      makeQc(),
    );

    fireEvent.click(screen.getByTestId("composer-control-hub-btn"));
    await screen.findByTestId("composer-control-hub-popover");

    // Tab 1: 1M context toggle
    fireEvent.click(screen.getByTestId("hub-1m-context-btn"));
    await waitFor(() =>
      assert.ok(calls.some((c) => c.url.endsWith("/sdk-config") && c.method === "PUT")),
    );

    // Tab 2: dirs
    fireEvent.click(screen.getByTestId("hub-tab-dirs"));
    fireEvent.change(await screen.findByTestId("hub-dirs-input"), { target: { value: "/tmp/docs" } });
    fireEvent.click(screen.getByTestId("hub-dirs-add-btn"));
    await waitFor(() =>
      assert.ok(calls.some((c) => c.url.endsWith("/additional-dirs") && c.method === "PUT")),
    );

    // Tab 3: session tag
    fireEvent.click(screen.getByTestId("hub-tab-session"));
    fireEvent.change(await screen.findByTestId("hub-tag-input"), { target: { value: "release" } });
    fireEvent.click(screen.getByTestId("hub-tag-save-btn"));
    await waitFor(() =>
      assert.ok(calls.some((c) => c.url.endsWith("/tag") && c.method === "POST")),
    );
  });

  it("ModelEffortSelect renders unified trigger and commits (model, effort) via two-level cascading submenu", async () => {
    const picked: Array<[string, string]> = [];
    const options = [
      {
        value: "claude-opus-4-7",
        label: "Claude Opus 4.7",
        efforts: ["low", "medium", "high", "max"],
        defaultEffort: "high",
      },
      {
        value: "claude-sonnet-4-6",
        label: "Claude Sonnet 4.6",
        efforts: ["low", "medium", "high"],
        defaultEffort: "medium",
      },
      {
        value: "claude-haiku-4-5",
        label: "Claude Haiku 4.5",
      },
    ];

    wrap(
      React.createElement(ModelEffortSelect, {
        testId: "workbench-model-select",
        ariaLabel: "切换模型与思考强度",
        options,
        modelValue: "claude-opus-4-7",
        effortValue: "high",
        onChange: (m, e) => picked.push([m, e]),
      }),
      makeQc(),
    );

    const trigger = screen.getByTestId("workbench-model-select");
    assert.match(trigger.textContent ?? "", /Claude Opus 4\.7/);
    assert.equal(screen.getByTestId("workbench-model-select-effort-badge").textContent, "(High)");

    // Open Level 1 menu
    fireEvent.click(trigger);
    await screen.findByTestId("workbench-model-select-menu");

    // Hovering a model with efforts opens Level 2 submenu
    fireEvent.mouseEnter(screen.getByTestId("workbench-model-select-option-claude-sonnet-4-6"));
    await screen.findByTestId("workbench-model-select-effort-submenu");

    // Clicking Level 2 effort commits both model and effort in one click and closes menus
    fireEvent.click(screen.getByTestId("workbench-model-select-effort-low"));
    assert.deepEqual(picked, [["claude-sonnet-4-6", "low"]]);
    assert.equal(screen.queryByTestId("workbench-model-select-menu"), null);

    // Re-open and click an effortless model -> commits immediately with empty effort
    fireEvent.click(trigger);
    await screen.findByTestId("workbench-model-select-menu");
    fireEvent.click(screen.getByTestId("workbench-model-select-option-claude-haiku-4-5"));
    assert.deepEqual(picked, [
      ["claude-sonnet-4-6", "low"],
      ["claude-haiku-4-5", ""],
    ]);
    assert.equal(screen.queryByTestId("workbench-model-select-menu"), null);

    // Re-open and navigate via keyboard (ArrowDown -> ArrowRight -> ArrowDown -> Enter)
    fireEvent.click(trigger);
    await screen.findByTestId("workbench-model-select-menu");
    fireEvent.keyDown(document, { key: "ArrowRight" });
    await screen.findByTestId("workbench-model-select-effort-submenu");
    fireEvent.keyDown(document, { key: "ArrowDown" });
    fireEvent.keyDown(document, { key: "Enter" });
    assert.deepEqual(picked[2], ["claude-opus-4-7", "max"]);
  });

  it("ContextUsagePopover and RuntimeMcpPopover display local offline telemetry without requiring a live session", async () => {
    mockFetch((call) => {
      if (call.url.endsWith("/context-usage")) {
        return json({
          thread_id: TID,
          supported: true,
          source: "local",
          usage: {
            total_tokens: 50_000,
            context_window: 200_000,
            percent_used: 25,
            input_tokens: 1_000,
            cache_read_tokens: 45_000,
            output_tokens: 4_000,
            updated_at: "2026-12-16T00:00:00Z",
          },
        });
      }
      if (call.url.endsWith("/mcp-servers")) {
        return json({
          thread_id: TID,
          supported: true,
          source: "local",
          servers: [{ name: "github", status: "configured", scope: "user", source: "stdio" }],
        });
      }
      return json({ supported: false });
    });

    wrap(
      React.createElement(ContextUsagePopover, {
        threadId: TID,
        enabled: true,
        live: false,
        canActivate: true,
        compactDisabled: false,
      }),
      makeQc(),
    );
    await waitFor(() => assert.equal(screen.getByTestId("context-usage-percent").textContent, "25%"));
    fireEvent.click(screen.getByTestId("context-usage-pill"));
    const ctxText = screen.getByTestId("context-usage-popover").textContent ?? "";
    assert.match(ctxText, /上下文已用 25%/);
    assert.match(ctxText, /本机记录/);
    assert.equal(ctxText.includes("会话未连接"), false);
    cleanup();

    wrap(
      React.createElement(RuntimeMcpPopover, {
        threadId: TID,
        enabled: true,
        live: false,
        canActivate: true,
        runtime: "claude",
      }),
      makeQc(),
    );
    const mcpPill = await screen.findByTestId("runtime-mcp-pill");
    await waitFor(() => assert.equal(mcpPill.getAttribute("data-health"), "configured"));
    fireEvent.click(mcpPill);
    const mcpText = screen.getByTestId("runtime-mcp-popover").textContent ?? "";
    assert.match(mcpText, /本机已配置 1 \/ 1 个/);
    assert.match(mcpText, /github/);
    assert.match(mcpText, /已配置/);
    assert.equal(mcpText.includes("会话未连接"), false);
  });
});
