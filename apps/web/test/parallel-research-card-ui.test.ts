import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React, { useRef } from "react";
import type { AgentThread, LiveBackgroundTask } from "@conflux/shared";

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

const { cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
const {
  ParallelResearchCard,
  computeDemoSnapshot,
} = await import("../src/components/ParallelResearchCard.tsx");
const { WorkspaceOverviewPopover } = await import("../src/components/WorkspaceOverviewPane.tsx");

function makeThread(overrides: Partial<AgentThread> = {}): AgentThread {
  return {
    id: "thr-1",
    project_id: 1,
    name: "Multi-agent research",
    kind: "managed",
    runtime: "claude",
    state: "running",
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

describe("ParallelResearchCard", () => {
  afterEach(() => {
    cleanup();
  });

  it("models the full demo timeline including rate-limit retry, auto-collapse, and final counts", () => {
    const planning = computeDemoSnapshot(300, false);
    assert.equal(planning.phase, "planning");
    assert.equal(planning.planDone, false);
    assert.equal(planning.agents.length, 0);

    const retrying = computeDemoSnapshot(3200, false);
    assert.equal(retrying.phase, "working");
    assert.equal(retrying.workingCount, 3);
    const agent2DuringRetry = retrying.agents.find((a) => a.id === "agent-battery");
    assert.ok(agent2DuringRetry);
    assert.equal(agent2DuringRetry.status, "retrying");
    assert.ok(
      agent2DuringRetry.steps.some(
        (s) => s.kind === "rate_limit" && s.label === "Rate limited, retrying",
      ),
    );

    const recovered = computeDemoSnapshot(4100, false);
    const agent2AfterRetry = recovered.agents.find((a) => a.id === "agent-battery");
    assert.ok(agent2AfterRetry);
    assert.equal(agent2AfterRetry.status, "running");
    assert.ok(
      agent2AfterRetry.steps.some(
        (s) => s.kind === "retried" && s.label === "Retried after rate limit",
      ),
    );

    const writing = computeDemoSnapshot(9500, false);
    assert.equal(writing.phase, "writing");
    assert.equal(writing.writingStarted, true);
    assert.equal(writing.writingDone, false);
    assert.ok(writing.streamedIntro.length > 0);

    const done = computeDemoSnapshot(12000, false);
    assert.equal(done.phase, "done");
    assert.equal(done.writingDone, true);
    assert.equal(done.sources, 15);
    assert.equal(done.tokens, 17600);
    assert.equal(done.streamedTakeaways.length, 3);
    assert.ok(done.agents.every((a) => a.status === "done" && Boolean(a.summary)));
  });

  it("auto-plays to Done, auto-collapses agents, supports manual re-expand, Stop, and Reset", async () => {
    const view = render(
      React.createElement(ParallelResearchCard, {
        open: true,
        inline: true,
        speedMultiplier: 45,
      }),
    );

    assert.equal(view.getByTestId("parallel-research-card").getAttribute("data-mode"), "demo");

    await waitFor(
      () => {
        assert.equal(view.getByTestId("research-status-pill").textContent?.trim(), "Done");
      },
      { timeout: 3000 },
    );

    assert.equal(view.getByTestId("research-stat-sources").textContent?.trim(), "15");
    assert.equal(view.getByTestId("research-stat-tokens").textContent?.trim(), "17.6k");
    assert.equal(view.getByTestId("research-stat-time").textContent?.trim(), "11.9s");
    assert.equal(view.getByTestId("research-answer-heading").textContent?.trim(), "Answer");
    assert.equal(view.getByTestId("research-action-btn").textContent?.trim(), "Reset");

    // Completed agents auto-collapse and show summary lines
    const agent2 = view.getByTestId("research-agent-agent-battery");
    assert.equal(agent2.getAttribute("data-open"), "false");
    assert.ok(view.getByTestId("research-agent-summary-agent-battery"));

    // User can manually re-expand a completed agent to inspect steps
    fireEvent.click(view.getByTestId("research-agent-toggle-agent-battery"));
    assert.equal(agent2.getAttribute("data-open"), "true");
    assert.match(agent2.textContent ?? "", /Retried after rate limit/);

    // Clicking Reset restarts and clicking Stop halts with Stopped badge
    fireEvent.click(view.getByTestId("research-action-btn"));
    assert.equal(view.getByTestId("research-action-btn").textContent?.trim(), "Stop");
    fireEvent.click(view.getByTestId("research-action-btn"));
    assert.equal(view.getByTestId("research-status-pill").textContent?.trim(), "Stopped");
    assert.equal(view.getByTestId("research-action-btn").textContent?.trim(), "Reset");
  });

  it("renders live workspace subagents & background tasks and allows toggling to Demo", () => {
    const stopped: string[] = [];
    const bgTasks: LiveBackgroundTask[] = [
      {
        task_id: "bg-1",
        description: "Audit API error paths",
        status: "running",
        started_at_ms: Date.now() - 4200,
        last_tool_name: "grep",
        usage: { total_tokens: 4200, tool_uses: 5, duration_ms: 4200 },
      },
    ];

    const view = render(
      React.createElement(ParallelResearchCard, {
        open: true,
        inline: true,
        thread: makeThread({ name: "Release hardening" }),
        subagents: [
          {
            id: "delegated:sub-1",
            name: "Security reviewer",
            status: "completed",
            subtitle: "委派",
            threadId: "sub-1",
          },
        ],
        backgroundTasks: bgTasks,
        onStopTask: (id) => {
          stopped.push(id);
        },
      }),
    );

    const card = view.getByTestId("parallel-research-card");
    assert.equal(card.getAttribute("data-mode"), "live");
    assert.equal(view.getByTestId("research-status-pill").textContent?.trim(), "1 working");
    assert.equal(view.getByTestId("research-stat-tokens").textContent?.trim(), "4.2k");
    assert.equal(view.getByTestId("research-stat-sources").textContent?.trim(), "5");

    // Stop button calls onStopTask for running background tasks
    fireEvent.click(view.getByTestId("research-action-btn"));
    assert.deepEqual(stopped, ["bg-1"]);

    // Mode toggle switches cleanly to Demo mode
    fireEvent.click(view.getByTestId("research-mode-toggle"));
    assert.equal(card.getAttribute("data-mode"), "demo");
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
          thread: makeThread(),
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

    const view = render(React.createElement(Harness));
    assert.ok(view.getByTestId("workspace-overview-popover"));
    assert.ok(view.getByTestId("parallel-research-card"));

    // Pointer-down inside the bottom-right research card must NOT close Overview
    fireEvent.mouseDown(view.getByTestId("research-action-btn"));
    fireEvent.click(view.getByTestId("research-action-btn"));
    assert.equal(closedCount, 0);
  });
});
