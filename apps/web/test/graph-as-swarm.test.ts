import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Graph, Message } from "@conflux/shared";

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
g.React = React;
g.IS_REACT_ACT_ENVIRONMENT = true;

const { cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
const { LiveMeshGraph } = await import("../src/components/LiveMeshGraph.tsx");

const originalFetch = globalThis.fetch;
const activeClients: QueryClient[] = [];

function withQueryClient(node: React.ReactElement) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0, gcTime: 0 } },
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

const SAMPLE_GRAPH: Graph = {
  nodes: [
    {
      id: "local-lead",
      name: "Local-Lead",
      kind: "managed",
      runtime: "claude",
      state: "idle",
      host: "win-dev",
      incoming_call_mode: "auto",
      project_id: 1,
      project_name: "app",
      workdir: "C:\\repo\\app",
      worktree_branch: "main",
      pending_approvals: 0,
      context_count: 0,
      room_ids: [],
      live: true,
    },
    {
      id: "remote::mac-1::worker-1",
      name: "Remote-Mac",
      kind: "managed",
      runtime: "codex",
      state: "idle",
      host: "studio-mac",
      incoming_call_mode: "ask",
      project_id: null,
      project_name: null,
      workdir: "/Users/dev/app",
      worktree_branch: "feat/remote",
      pending_approvals: 0,
      context_count: 0,
      room_ids: [],
      live: true,
      remote_node_id: "mac-1",
    },
    {
      id: "offline-old",
      name: "Stopped-Old",
      kind: "managed",
      runtime: "claude",
      state: "stopped",
      host: "win-dev",
      incoming_call_mode: "auto",
      project_id: 1,
      project_name: "app",
      workdir: "C:\\repo\\app",
      worktree_branch: "main",
      pending_approvals: 0,
      context_count: 0,
      room_ids: [],
      live: false,
    },
  ],
  edges: [
    {
      id: 1,
      from: "local-lead",
      to: "remote::mac-1::worker-1",
      weight: 2,
      last_interact_at: "2026-12-22T03:00:00Z",
      last_message: "第二轮追问",
      last_message_id: 202,
      last_status: "replied",
      trace_id: "tr_1",
      hop_count: 1,
    },
  ],
};

const SAMPLE_CALLS: Message[] = [
  {
    id: 201,
    edge_id: 1,
    from_session: "local-lead",
    to_session: "remote::mac-1::worker-1",
    from_name: "Local-Lead",
    to_name: "Remote-Mac",
    to_host: "studio-mac",
    question: "第一轮核对",
    reply: "第一轮已确认",
    status: "replied",
    room_id: null,
    trace_id: "tr_1",
    hop_count: 1,
    remote_node_id: "mac-1",
    remote_message_id: 901,
    created_at: "2026-12-22T02:55:00Z",
    replied_at: "2026-12-22T02:56:00Z",
  },
  {
    id: 202,
    edge_id: 1,
    from_session: "remote::mac-1::worker-1",
    to_session: "local-lead",
    from_name: "Remote-Mac",
    to_name: "Local-Lead",
    from_host: "studio-mac",
    question: "反向确认配置",
    reply: null,
    status: "awaiting_approval",
    room_id: null,
    trace_id: "tr_1",
    hop_count: 2,
    created_at: "2026-12-22T03:00:00Z",
    replied_at: null,
  },
];

describe("Slice 3: LiveMeshGraph Graph-as-Swarm upgrades", () => {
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

  it("hides offline nodes, enters workbench on single-click without firing on corner actions, and opens full bidirectional edge stream with follow-up", async () => {
    const entered: string[] = [];
    const postedCalls: Array<Record<string, unknown>> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/mesh/calls") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        postedCalls.push(body);
        return jsonRes(
          {
            message: {
              id: 203,
              edge_id: 1,
              from_session: body.from_thread,
              to_session: body.to_thread,
              question: body.question,
              reply: null,
              status: "pending",
              room_id: null,
              hop_count: 1,
              created_at: "2026-12-22T03:01:00Z",
              replied_at: null,
            },
            delivered: true,
          },
          201,
        );
      }
      return jsonRes({ ok: true });
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(LiveMeshGraph, {
          graph: SAMPLE_GRAPH,
          activeCalls: [SAMPLE_CALLS[1]],
          allCalls: SAMPLE_CALLS,
          localHostname: "win-dev",
          onEnterWorkspace: (id) => entered.push(id),
        }),
      ),
    );

    // Offline/stopped node is hidden; remote managed node renders "远程托管" badge.
    assert.equal(Boolean(view.queryByTestId("mesh-node-offline-old")), false);
    const remoteCard = view.getByTestId("mesh-node-remote::mac-1::worker-1");
    assert.match(remoteCard.textContent ?? "", /远程托管/);

    // Clicking call-mode pill or quick-call button stops propagation (does NOT navigate).
    fireEvent.click(view.getByTestId("node-call-mode-local-lead"));
    fireEvent.click(view.getByTestId("node-quick-call-remote::mac-1::worker-1"));
    assert.deepEqual(entered, []);

    // Single-clicking node card body enters real workbench immediately.
    fireEvent.click(remoteCard);
    assert.deepEqual(entered, ["remote::mac-1::worker-1"]);

    // Click edge pill -> right drawer renders BOTH chronological messages on A <-> B edge.
    const edgePill = view.getByTestId("mesh-edge-pill-201");
    assert.equal(edgePill.getAttribute("role"), "button");
    assert.equal(edgePill.getAttribute("tabindex"), "0");
    fireEvent.keyDown(edgePill, { key: "Enter" });
    assert.ok(view.getByTestId("edge-stream-item-201"));
    assert.ok(view.getByTestId("edge-stream-item-202"));

    // Swap direction and send a direct follow-up from drawer.
    fireEvent.click(view.getByTestId("edge-drawer-swap-dir"));
    fireEvent.change(view.getByTestId("edge-drawer-followup-input"), {
      target: { value: "沿边继续确认一下超时值" },
    });
    fireEvent.click(view.getByTestId("edge-drawer-followup-send"));
    await waitFor(() => assert.equal(postedCalls.length, 1));
    assert.equal(postedCalls[0].from_thread, "remote::mac-1::worker-1");
    assert.equal(postedCalls[0].to_thread, "local-lead");
    assert.equal(postedCalls[0].question, "沿边继续确认一下超时值");
  });

  it("switches to Board view with status filters and dispatches new edge via bottom quick-dispatch bar", async () => {
    const postedCalls: Array<Record<string, unknown>> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/mesh/calls") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        postedCalls.push(body);
        return jsonRes(
          {
            message: {
              id: 204,
              edge_id: 2,
              from_session: body.from_thread,
              to_session: body.to_thread,
              question: body.question,
              reply: null,
              status: "pending",
              room_id: null,
              hop_count: 0,
              created_at: "2026-12-22T03:02:00Z",
              replied_at: null,
            },
            delivered: true,
          },
          201,
        );
      }
      return jsonRes({ ok: true });
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(LiveMeshGraph, {
          graph: SAMPLE_GRAPH,
          activeCalls: [SAMPLE_CALLS[1]],
          allCalls: SAMPLE_CALLS,
          localHostname: "win-dev",
          onEnterWorkspace: () => {},
        }),
      ),
    );

    // Switch to Board ("消息流") view and filter by awaiting_approval.
    fireEvent.click(view.getByTestId("mesh-view-board-btn"));
    assert.ok(view.getByTestId("mesh-board-view"));
    assert.ok(view.getByTestId("board-call-201"));
    assert.ok(view.getByTestId("board-call-202"));

    fireEvent.click(view.getByTestId("board-filter-awaiting_approval"));
    assert.equal(Boolean(view.queryByTestId("board-call-201")), false);
    assert.ok(view.getByTestId("board-call-202"));

    // Bottom quick-dispatch bar targets remote node and sends POST /mesh/calls.
    fireEvent.change(view.getByTestId("mesh-dispatch-target"), {
      target: { value: "remote::mac-1::worker-1" },
    });
    fireEvent.change(view.getByTestId("mesh-dispatch-input"), {
      target: { value: "检查远程端口状态" },
    });
    fireEvent.click(view.getByTestId("mesh-dispatch-send"));

    await waitFor(() => assert.equal(postedCalls.length, 1));
    assert.equal(postedCalls[0].to_thread, "remote::mac-1::worker-1");
    assert.equal(postedCalls[0].question, "检查远程端口状态");
  });
});
