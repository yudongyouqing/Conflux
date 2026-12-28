import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AgentThread, Message, ThreadEvent, UiResearchAuditResponse } from "@conflux/shared";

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

const { act, cleanup, fireEvent, render } = await import("@testing-library/react");
const { ResearchGroundingAudit } = await import("../src/components/ResearchGroundingAudit.tsx");
const { ParallelResearchCard } = await import("../src/components/ParallelResearchCard.tsx");
const { clearAllLiveOverlays } = await import("../src/live-overlay.ts");

function withQueryClient(node: React.ReactElement) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0 } },
  });
  return React.createElement(QueryClientProvider, { client: qc }, node);
}

function makeThread(overrides: Partial<AgentThread> = {}): AgentThread {
  return {
    id: "thr-ui-1",
    project_id: 1,
    name: "Dashboard Polish",
    kind: "managed",
    runtime: "claude",
    state: "idle",
    approval_mode: "ask",
    incoming_call_mode: "auto",
    host: "local",
    workdir: "/tmp/conflux-repo",
    worktree_path: null,
    worktree_branch: "dev",
    base_branch: "dev",
    created_at: "2026-12-27T00:00:00Z",
    updated_at: "2026-12-27T00:00:00Z",
    ...overrides,
  };
}

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: 101,
    edge_id: null,
    from_session: "worker-a",
    to_session: "thr-ui-1",
    from_name: "Worker A",
    question: "研究任务",
    reply: "- 已完成",
    status: "replied",
    room_id: null,
    hop_count: 0,
    created_at: "2026-12-27T10:00:05.000Z",
    replied_at: "2026-12-27T10:00:09.000Z",
    ...overrides,
  };
}

function makeAuditResponse(
  overrides: Partial<UiResearchAuditResponse> = {},
): UiResearchAuditResponse {
  return {
    ui_task: true,
    workdir: "/tmp/conflux-repo",
    context: {
      injected: true,
      reason: "已注入仓库真实样式变量、界面约束与组件摘录",
      sources: [
        { kind: "tokens", path: "apps/web/src/index.css", bytes: 512 },
        { kind: "ui_rules", path: "CLAUDE.md", bytes: 256 },
      ],
      total_bytes: 768,
      token_count: 24,
      component_count: 48,
      rule_count: 1,
    },
    audit: {
      merged_items: ["主容器改用 bg-paper", "标题统一 text-ink"],
      duplicates_collapsed: 5,
      per_output: [
        {
          id: "call:101",
          label: "Worker A",
          verdict: {
            verdict: "anchored",
            reasons: [],
            raw_classes: [],
            placeholder_entities: [],
            referenced_tokens: ["bg-paper"],
            referenced_components: ["Dashboard"],
          },
          unique_items: 2,
        },
        {
          id: "call:102",
          label: "Worker B",
          verdict: {
            verdict: "degraded",
            reasons: ["出现仓库中不存在的模板占位实体：TRANSACTIONS、HOUSING"],
            raw_classes: ["bg-neutral-100/80"],
            placeholder_entities: ["TRANSACTIONS", "HOUSING"],
            referenced_tokens: [],
            referenced_components: [],
          },
          unique_items: 0,
        },
      ],
      demoted: [
        {
          id: "call:102",
          label: "Worker B",
          reasons: ["出现仓库中不存在的模板占位实体：TRANSACTIONS、HOUSING"],
        },
      ],
      overlap_pairs: [{ a: "call:101", b: "call:102", score: 0.72 }],
      max_overlap: 0.72,
    },
    ...overrides,
  };
}

describe("ResearchGroundingAudit (UI research output grounding)", () => {
  afterEach(() => {
    clearAllLiveOverlays();
    cleanup();
  });

  it("warns on de-anchored outputs and exposes dedup details via disclosure", () => {
    const view = render(
      withQueryClient(
        React.createElement(ResearchGroundingAudit, {
          thread: makeThread(),
          prompt: "研究仪表盘去 AI 味的视觉精修方案",
          outputs: [
            { id: "call:101", label: "Worker A", text: "- 主容器改用 bg-paper" },
            {
              id: "call:102",
              label: "Worker B",
              text: "- TRANSACTIONS 用 bg-neutral-100/80\n- HOUSING 用 text-emerald-700",
            },
          ],
          auditOverride: makeAuditResponse(),
        }),
      ),
    );

    const section = view.getByTestId("research-grounding-audit");
    assert.equal(section.getAttribute("data-degraded"), "true");
    assert.match(
      view.getByTestId("research-grounding-summary").textContent ?? "",
      /1 份产出未绑定仓库真实代码/,
    );
    assert.match(
      view.getByTestId("research-grounding-summary").textContent ?? "",
      /产出重复约 72%/,
    );

    // Details start collapsed; expanding reveals merged items + per-output verdicts.
    const details = view.getByTestId("research-grounding-details");
    assert.equal(details.getAttribute("data-open"), "false");
    fireEvent.click(view.getByTestId("research-grounding-details-toggle"));
    assert.equal(details.getAttribute("data-open"), "true");
    assert.ok(view.getByTestId("research-grounding-merged").textContent?.includes("bg-paper"));
    const perOutput = view.getByTestId("research-grounding-per-output").textContent ?? "";
    assert.match(perOutput, /Worker B/);
    assert.match(perOutput, /TRANSACTIONS/);
    assert.match(
      view.getByTestId("research-grounding-context").textContent ?? "",
      /样式变量 24 项 · 界面约束 1 段 · 组件 48 个/,
    );
  });

  it("stays quiet for non-UI prompts, single clean outputs, and clean multi outputs", () => {
    const quiet1 = render(
      withQueryClient(
        React.createElement(ResearchGroundingAudit, {
          thread: makeThread(),
          prompt: "梳理数据库表结构",
          outputs: [{ id: "a", label: "A", text: "- 结论" }],
        }),
      ),
    );
    assert.equal(quiet1.container.querySelector('[data-testid="research-grounding-audit"]'), null);

    const single = render(
      withQueryClient(
        React.createElement(ResearchGroundingAudit, {
          thread: makeThread(),
          prompt: "研究仪表盘视觉精修方案",
          outputs: [{ id: "a", label: "A", text: "- 主容器改用 bg-paper" }],
          auditOverride: makeAuditResponse({
            audit: {
              merged_items: ["主容器改用 bg-paper"],
              duplicates_collapsed: 0,
              per_output: [
                {
                  id: "a",
                  label: "A",
                  verdict: {
                    verdict: "anchored",
                    reasons: [],
                    raw_classes: [],
                    placeholder_entities: [],
                    referenced_tokens: ["bg-paper"],
                    referenced_components: [],
                  },
                  unique_items: 1,
                },
              ],
              demoted: [],
              overlap_pairs: [],
              max_overlap: 0,
            },
          }),
        }),
      ),
    );
    assert.equal(single.container.querySelector('[data-testid="research-grounding-audit"]'), null);
    cleanup();

    // Multi clean outputs with low overlap still render the merged view quietly.
    const multi = render(
      withQueryClient(
        React.createElement(ResearchGroundingAudit, {
          thread: makeThread(),
          prompt: "研究仪表盘视觉精修方案",
          outputs: [
            { id: "a", label: "A", text: "- 主容器改用 bg-paper" },
            { id: "b", label: "B", text: "- 标题统一 text-ink" },
          ],
          auditOverride: makeAuditResponse({
            audit: {
              merged_items: ["主容器改用 bg-paper", "标题统一 text-ink"],
              duplicates_collapsed: 0,
              per_output: [
                {
                  id: "a",
                  label: "A",
                  verdict: {
                    verdict: "anchored",
                    reasons: [],
                    raw_classes: [],
                    placeholder_entities: [],
                    referenced_tokens: ["bg-paper"],
                    referenced_components: [],
                  },
                  unique_items: 1,
                },
                {
                  id: "b",
                  label: "B",
                  verdict: {
                    verdict: "anchored",
                    reasons: [],
                    raw_classes: [],
                    placeholder_entities: [],
                    referenced_tokens: ["text-ink"],
                    referenced_components: [],
                  },
                  unique_items: 1,
                },
              ],
              demoted: [],
              overlap_pairs: [{ a: "a", b: "b", score: 0.2 }],
              max_overlap: 0.2,
            },
          }),
        }),
      ),
    );
    const clean = multi.getByTestId("research-grounding-audit");
    assert.equal(clean.getAttribute("data-degraded"), "false");
    assert.match(
      multi.getByTestId("research-grounding-summary").textContent ?? "",
      /产出已对照仓库代码核验/,
    );
  });

  it("ParallelResearchCard surfaces the audit section after a settled UI research run", () => {
    const thread = makeThread({ state: "idle" });
    const events: ThreadEvent[] = [
      {
        seq: 1,
        thread_id: thread.id,
        run_id: 1,
        type: "user",
        payload: { text: "研究仪表盘去 AI 味的视觉精修方案" },
        created_at: "2026-12-27T10:00:00.000Z",
      },
      {
        seq: 2,
        thread_id: thread.id,
        run_id: 1,
        type: "text",
        payload: { text: "已汇总两路研究结论。" },
        created_at: "2026-12-27T10:00:20.000Z",
      },
    ];
    const peerCalls: Message[] = [
      makeMessage({
        id: 101,
        from_session: thread.id,
        to_session: "worker-a",
        to_name: "Worker A",
        reply: "- 主容器改用 bg-paper，标题 text-ink",
        created_at: "2026-12-27T10:00:02.000Z",
      }),
      makeMessage({
        id: 102,
        from_session: thread.id,
        to_session: "worker-b",
        to_name: "Worker B",
        reply: "- TRANSACTIONS 卡片用 bg-neutral-100/80",
        created_at: "2026-12-27T10:00:03.000Z",
      }),
    ];

    const view = render(
      withQueryClient(
        React.createElement(ParallelResearchCard, {
          open: true,
          inline: true,
          thread,
          eventsOverride: events,
          contextUsageOverride: null,
          sdkSubagentsOverride: [],
          peerCalls,
          auditOverride: makeAuditResponse(),
        }),
      ),
    );

    assert.equal(view.getByTestId("parallel-research-card").getAttribute("data-phase"), "done");
    const section = view.getByTestId("research-grounding-audit");
    assert.equal(section.getAttribute("data-degraded"), "true");
    assert.match(
      view.getByTestId("research-grounding-summary").textContent ?? "",
      /1 份产出未绑定仓库真实代码/,
    );
  });

  it("ParallelResearchCard hides the audit section for non-UI runs", () => {
    const thread = makeThread({ state: "idle" });
    const events: ThreadEvent[] = [
      {
        seq: 1,
        thread_id: thread.id,
        run_id: 1,
        type: "user",
        payload: { text: "梳理数据库表结构并给出索引建议" },
        created_at: "2026-12-27T10:00:00.000Z",
      },
      {
        seq: 2,
        thread_id: thread.id,
        run_id: 1,
        type: "text",
        payload: { text: "已完成梳理。" },
        created_at: "2026-12-27T10:00:20.000Z",
      },
    ];
    const view = render(
      withQueryClient(
        React.createElement(ParallelResearchCard, {
          open: true,
          inline: true,
          thread,
          eventsOverride: events,
          contextUsageOverride: null,
          sdkSubagentsOverride: [],
          peerCalls: [
            makeMessage({ id: 201, reply: "- 建议加索引", created_at: "2026-12-27T10:00:02.000Z" }),
          ],
          auditOverride: makeAuditResponse({ ui_task: false, context: null }),
        }),
      ),
    );
    assert.equal(
      view.container.querySelector('[data-testid="research-grounding-audit"]'),
      null,
      "non-UI runs never show the grounding audit",
    );
  });
});
