import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AgentThread } from "@conflux/shared";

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
g.sessionStorage = dom.window.sessionStorage;
g.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
g.React = React;
g.IS_REACT_ACT_ENVIRONMENT = true;
dom.window.HTMLElement.prototype.scrollIntoView = () => {};

const { cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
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

function makeThread(overrides: Partial<AgentThread>): AgentThread {
  return {
    id: "t-agy-ide",
    project_id: 1,
    name: "IDE Session",
    runtime: "antigravity",
    kind: "external",
    origin: "observed",
    source_variant: "antigravity-ide",
    workdir: "/repo/app",
    worktree_path: null,
    worktree_branch: "main",
    base_branch: "main",
    pr_url: null,
    model: null,
    instructions: null,
    extra_env: null,
    approval_mode: "ask",
    incoming_call_mode: "auto",
    state: "idle",
    live: false,
    host: "win-dev",
    provider_thread_id: null,
    external_session_id: "ide-conv-1",
    active_turn_id: null,
    pid: null,
    parent_thread_id: null,
    last_synced_context_id: 0,
    mica_pane_id: null,
    last_seen_at: "2026-12-22T11:00:00Z",
    created_at: "2026-12-22T10:00:00Z",
    updated_at: "2026-12-22T11:00:00Z",
    ...overrides,
  };
}

describe("AgentWorkbench antigravity-ide takeover managed_handoff fallback", () => {
  beforeEach(() => {
    dom.window.sessionStorage.clear();
  });

  afterEach(async () => {
    cleanup();
    while (activeClients.length > 0) {
      const qc = activeClients.pop();
      if (qc) {
        await qc.cancelQueries();
        qc.clear();
      }
    }
    globalThis.fetch = originalFetch;
  });

  it("switches to the new managed thread and preserves the fallback notice banner after switching", async () => {
    const ideThread = makeThread({ id: "t-agy-ide", name: "IDE Session" });
    const managedThread = makeThread({
      id: "t-managed-handoff",
      name: "IDE Session · 接管",
      kind: "managed",
      origin: "managed",
      source_variant: null,
      live: true,
    });
    const fallbackReason =
      "Antigravity IDE 会话不支持 CLI 原地恢复，已携上下文切换为托管会话「IDE Session · 接管」继续执行";

    const takeoverRequests: Array<Record<string, unknown>> = [];
    const selectedIds: string[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/threads/t-agy-ide/takeover") && method === "POST") {
        takeoverRequests.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return jsonRes({
          ok: true,
          mode: "resume_wait",
          fallback: "managed_handoff",
          fallback_reason: fallbackReason,
          thread: managedThread,
        });
      }
      if (url.includes("/threads/t-agy-ide/events") || url.includes("/threads/t-managed-handoff/events")) {
        return jsonRes({ events: [], next_seq: 0 });
      }
      if (url.includes("/threads/t-agy-ide/commands") || url.includes("/threads/t-managed-handoff/commands")) {
        return jsonRes({ commands: [] });
      }
      if (url.includes("/threads/t-agy-ide") && method === "GET") {
        return jsonRes({ thread: ideThread, runs: [], checkpoints: [], pending_approvals: [] });
      }
      if (url.includes("/threads/t-managed-handoff") && method === "GET") {
        return jsonRes({ thread: managedThread, runs: [], checkpoints: [], pending_approvals: [] });
      }
      if (url.includes("/settings/takeover")) {
        return jsonRes({ takeover_mode: "resume_wait" });
      }
      return jsonRes({});
    }) as typeof fetch;

    function Harness() {
      const [activeId, setActiveId] = React.useState(ideThread.id);
      return React.createElement(AgentWorkbench, {
        threadId: activeId,
        cliProbes: [],
        allThreads: [ideThread, managedThread],
        peerCalls: [],
        onResolveApproval: () => {},
        onSelectThread: (nextId: string) => {
          selectedIds.push(nextId);
          setActiveId(nextId);
        },
      });
    }

    const view = render(withQueryClient(React.createElement(Harness)));
    const input = await view.findByTestId("workbench-composer-input");
    fireEvent.change(input, { target: { value: "继续完成接口联调" } });
    fireEvent.click(view.getByTestId("composer-send-btn"));

    await waitFor(() => {
      assert.equal(takeoverRequests.length, 1);
      assert.deepEqual(selectedIds, ["t-managed-handoff"]);
    });
    assert.deepEqual(takeoverRequests[0], { prompt: "继续完成接口联调", mode: "resume_wait" });

    // The fallback notice must survive the thread switch onto the new managed thread.
    await waitFor(() => {
      assert.ok(view.queryByText(fallbackReason));
    });
  });
});
