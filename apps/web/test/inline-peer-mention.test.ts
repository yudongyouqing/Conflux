import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AgentThread, Message } from "@conflux/shared";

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
// Stub scrollIntoView for jsdom
dom.window.HTMLElement.prototype.scrollIntoView = () => {};

const { cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
const { AgentWorkbench } = await import("../src/components/AgentWorkbench.tsx");
const { PeerReplyDock } = await import("../src/components/PeerReplyDock.tsx");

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
    id: "t-local",
    project_id: 1,
    name: "Local-Lead",
    runtime: "claude",
    kind: "managed",
    origin: "managed",
    workdir: "/repo/app",
    worktree_path: null,
    worktree_branch: "main",
    base_branch: "main",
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
    parent_thread_id: null,
    mica_pane_id: null,
    last_seen_at: "2026-12-22T02:00:00Z",
    created_at: "2026-12-22T01:00:00Z",
    updated_at: "2026-12-22T02:00:00Z",
    ...overrides,
  };
}

describe("Slice 2: inline @peer direct edge dispatch & bottom-right PeerReplyDock", () => {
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

  it("groups online local/remote peers above project files on @ and dispatches direct edge call without burning local prompt", async () => {
    const localLead = makeThread({ id: "t-local", name: "Local-Lead" });
    const remoteCodex = makeThread({
      id: "remote::mac-1::t-remote",
      name: "Mac-Codex",
      runtime: "codex",
      host: "studio-mac",
      remote_node_id: "mac-1",
      remote_thread_id: "t-remote",
      live: true,
    });
    const offlinePeer = makeThread({
      id: "t-offline",
      name: "Stopped-Agent",
      state: "stopped",
      live: false,
    });

    const meshCallsSent: Array<Record<string, unknown>> = [];
    const promptsSent: Array<Record<string, unknown>> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/threads/t-local/events")) {
        return jsonRes({ events: [], next_seq: 0 });
      }
      if (url.includes("/threads/t-local/commands")) {
        return jsonRes({ commands: [] });
      }
      if (url.includes("/threads/t-local/files")) {
        return jsonRes({ files: [{ path: "src/schema.ts" }] });
      }
      if (url.includes("/threads/t-local/git/diff")) {
        return jsonRes({
          path: null,
          diff: "+export const ok = true;",
          truncated: false,
        });
      }
      if (url.includes("/threads/t-local/prompt") && method === "POST") {
        promptsSent.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return jsonRes({ ok: true });
      }
      if (url.includes("/threads/t-local") && method === "GET") {
        return jsonRes({ thread: localLead, runs: [], checkpoints: [], pending_approvals: [] });
      }
      if (url.includes("/settings/takeover")) {
        return jsonRes({ takeover_mode: "resume_wait" });
      }
      if (url.includes("/mesh/calls") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        meshCallsSent.push(body);
        return jsonRes(
          {
            message: {
              id: 77,
              edge_id: 1,
              from_session: body.from_thread,
              to_session: body.to_thread,
              to_name: "Mac-Codex",
              to_host: "studio-mac",
              question: body.question,
              context: body.context ?? null,
              reply: null,
              status: "pending",
              room_id: null,
              hop_count: 1,
              remote_node_id: "mac-1",
              remote_message_id: 901,
              created_at: "2026-12-22T02:10:00Z",
              replied_at: null,
            },
            delivered: true,
            delivery_method: "remote-federation:mac-1",
          },
          201,
        );
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(AgentWorkbench, {
          threadId: "t-local",
          cliProbes: [],
          allThreads: [localLead, remoteCodex, offlinePeer],
          peerCalls: [],
          onResolveApproval: () => {},
          onSelectThread: () => {},
        }),
      ),
    );

    const input = await view.findByTestId("workbench-composer-input");
    fireEvent.change(input, { target: { value: "@" } });

    // Popover shows remote online peer and file match, while hiding offline & self.
    await waitFor(() => {
      assert.ok(view.queryByTestId("at-peer-option-remote::mac-1::t-remote"));
      assert.ok(view.queryByTestId("at-file-option-0"));
      assert.equal(view.queryByTestId("at-peer-option-t-offline"), null);
      assert.equal(view.queryByTestId("at-peer-option-t-local"), null);
    });

    // Pick remote peer -> composer displays direct target chip & diff toggle.
    fireEvent.click(view.getByTestId("at-peer-option-remote::mac-1::t-remote"));
    const chip = await view.findByTestId("composer-peer-target-chip");
    assert.match(chip.textContent ?? "", /Mac-Codex/);
    assert.match(chip.textContent ?? "", /远程 · studio-mac/);

    // Toggle "附带 Diff", enter question, and send.
    fireEvent.click(view.getByTestId("composer-peer-diff-toggle"));
    fireEvent.change(input, { target: { value: "帮我核对 schema 变更" } });
    fireEvent.click(view.getByTestId("composer-send-btn"));

    await waitFor(() => {
      assert.equal(meshCallsSent.length, 1);
      assert.equal(Boolean(view.queryByTestId("composer-peer-target-chip")), false);
    });
    assert.equal(promptsSent.length, 0, "direct @peer send must NOT burn a local LLM prompt turn");
    assert.equal(meshCallsSent[0].from_thread, "t-local");
    assert.equal(meshCallsSent[0].to_thread, "remote::mac-1::t-remote");
    assert.equal(meshCallsSent[0].question, "帮我核对 schema 变更");
    assert.match(String(meshCallsSent[0].context ?? ""), /\+export const ok = true;/);
  });

  it("PeerReplyDock hides when clean, renders replied card with one-click inject and approval controls", async () => {
    const remoteCodex = makeThread({
      id: "remote::mac-1::t-remote",
      name: "Mac-Codex",
      runtime: "codex",
      host: "studio-mac",
      remote_node_id: "mac-1",
    });

    // 1. Clean state renders nothing.
    const emptyView = render(
      React.createElement(PeerReplyDock, {
        threadId: "t-local",
        peerCalls: [],
        allThreads: [remoteCodex],
        canInjectDirect: true,
        onInjectDirect: async () => {},
        onFillComposer: () => {},
        onSelectThread: () => {},
        onApproveCall: async () => {},
        onHangupCall: async () => {},
      }),
    );
    assert.equal(emptyView.queryByTestId("peer-reply-dock"), null);
    emptyView.unmount();

    // 2. Replied + awaiting_approval calls appear in dock with working 1-click inject & approve.
    const repliedCall: Message = {
      id: 101,
      edge_id: 1,
      from_session: "t-local",
      to_session: "remote::mac-1::t-remote",
      to_name: "Mac-Codex",
      to_host: "studio-mac",
      question: "检查远程构建日志",
      reply: "macOS 构建正常，无新增告警。",
      status: "replied",
      room_id: null,
      hop_count: 1,
      remote_node_id: "mac-1",
      remote_message_id: 501,
      created_at: "2026-12-22T02:10:00Z",
      replied_at: "2026-12-22T02:11:00Z",
    };
    const pendingApprovalCall: Message = {
      id: 102,
      edge_id: 2,
      from_session: "remote::mac-1::t-remote",
      to_session: "t-local",
      from_name: "Mac-Codex",
      from_host: "studio-mac",
      question: "请确认接口版本号",
      reply: null,
      status: "awaiting_approval",
      room_id: null,
      hop_count: 1,
      created_at: "2026-12-22T02:12:00Z",
      replied_at: null,
    };

    const injected: Array<{ id: number; partner: string }> = [];
    const approved: number[] = [];

    const dockView = render(
      React.createElement(PeerReplyDock, {
        threadId: "t-local",
        peerCalls: [repliedCall, pendingApprovalCall],
        allThreads: [remoteCodex],
        canInjectDirect: true,
        onInjectDirect: async (call, partnerName) => {
          injected.push({ id: call.id, partner: partnerName });
        },
        onFillComposer: () => {},
        onSelectThread: () => {},
        onApproveCall: async (id) => {
          approved.push(id);
        },
        onHangupCall: async () => {},
      }),
    );

    assert.ok(dockView.getByTestId("peer-reply-dock"));
    assert.ok(dockView.getByTestId("peer-dock-item-101"));
    assert.ok(dockView.getByTestId("peer-dock-item-102"));

    // Approve incoming awaiting_approval call.
    fireEvent.click(dockView.getByTestId("peer-dock-approve-102"));
    await waitFor(() => assert.deepEqual(approved, [102]));

    // One-click inject replied call -> calls handler and auto-dismisses the replied item.
    fireEvent.click(dockView.getByTestId("peer-dock-inject-101"));
    await waitFor(() => {
      assert.deepEqual(injected, [{ id: 101, partner: "Mac-Codex" }]);
      assert.equal(Boolean(dockView.queryByTestId("peer-dock-item-101")), false);
    });
  });
});
