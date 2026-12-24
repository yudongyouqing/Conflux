import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AgentThread, Project } from "@conflux/shared";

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

const { cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
const { WorkspaceSidebar } = await import("../src/components/WorkspaceSidebar.tsx");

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

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: 1,
    name: "Conflux",
    root_path: "/repo/conflux",
    default_branch: "dev",
    is_git_repo: true,
    created_at: "2026-12-20T00:00:00Z",
    updated_at: "2026-12-20T00:00:00Z",
    ...overrides,
  };
}

function makeThread(overrides: Partial<AgentThread> = {}): AgentThread {
  return {
    id: "thr-local-1",
    project_id: 1,
    name: "Local Feature",
    kind: "managed",
    runtime: "claude",
    state: "idle",
    approval_mode: "ask",
    incoming_call_mode: "auto",
    host: "dev-win",
    workdir: "/repo/conflux",
    worktree_path: null,
    worktree_branch: "dev",
    base_branch: "dev",
    pr_url: null,
    preview_url: null,
    external_session_id: null,
    transcript_available: true,
    model: null,
    instructions: null,
    extra_env: null,
    provider_thread_id: null,
    active_turn_id: null,
    pid: null,
    parent_thread_id: null,
    last_synced_context_id: 0,
    last_seen_at: "2026-12-21T09:00:00Z",
    created_at: "2026-12-21T08:00:00Z",
    updated_at: "2026-12-21T09:00:00Z",
    live: true,
    pending_approvals: 0,
    ...overrides,
  } as AgentThread;
}

beforeEach(() => {
  dom.window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  while (activeClients.length > 0) {
    activeClients.pop()?.clear();
  }
  globalThis.fetch = originalFetch;
});

describe("WorkspaceSidebar machine & Tailscale switcher", () => {
  it("clicking the workspace header opens machine switcher without collapsing sessions, switches nodes, and persists selection", async () => {
    const localThread = makeThread({ id: "thr-local-1", name: "本地工作流", host: "dev-win" });
    const remoteThread = makeThread({
      id: "remote::node-mac::thr-r1",
      remote_node_id: "node-mac",
      remote_thread_id: "thr-r1",
      project_id: null,
      name: "Mac 远程构建",
      host: "mac-studio",
      workdir: "/Users/dev/backend",
      runtime: "codex",
      live: true,
    });
    let openedNetworkSettings = 0;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/federation/nodes")) {
        return jsonRes({
          nodes: [
            {
              node_id: "node-mac",
              base_url: "http://100.88.12.5:9527",
              hostname: "mac-studio",
              connected: true,
              thread_count: 1,
            },
            {
              node_id: "node-empty",
              base_url: "http://100.88.12.9:9527",
              hostname: "linux-box",
              connected: false,
              thread_count: 0,
            },
          ],
          settings: { manual_peers: ["http://100.88.12.5:9527"], has_secret: false, auto_discovery: true },
        });
      }
      if (url.includes("/system/network")) {
        return jsonRes({
          hostname: "dev-win",
          addresses: ["127.0.0.1"],
          preferred_ip: "100.88.12.1",
          port: 9527,
          tailscale: {
            installed: true,
            running: true,
            backend_state: "Running",
            self_ip: "100.88.12.1",
            magic_dns: "dev-win.tail.ts.net",
            https_url: null,
            peers: [
              {
                id: "ts-mac-studio",
                hostname: "mac-studio",
                dns_name: "mac-studio.tail.ts.net",
                tailscale_ip: "100.88.12.5",
                os: "macOS",
                online: true,
                conflux_detected: true,
                conflux_url: "http://100.88.12.5:9527",
              },
            ],
          },
        });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(WorkspaceSidebar, {
          collapsed: false,
          projects: [makeProject()],
          threads: [localThread, remoteThread],
          activeCalls: [],
          activeThreadId: null,
          localHostname: "dev-win",
          onSelectThread: () => {},
          onOpenNewWorkspace: () => {},
          onOpenNetworkSettings: () => {
            openedNetworkSettings += 1;
          },
        }),
      ),
    );

    await waitFor(() => {
      assert.match(view.getByTestId("sidebar-machine-switcher-btn").textContent ?? "", /dev-win · 本机/);
    });
    assert.equal(view.queryByTestId("node-filter-pills"), null);
    // Strict single-machine view: defaults to this machine only (remote sessions never coexist with local).
    assert.ok(view.getByTestId("sidebar-thread-thr-local-1"));
    assert.ok(view.queryByTestId("sidebar-thread-remote::node-mac::thr-r1") === null);

    // Clicking the workspace header opens the switcher popover (no "all machines" option) and NEVER collapses sessions.
    fireEvent.click(view.getByTestId("sidebar-machine-switcher-btn"));
    await waitFor(() => assert.ok(view.getByTestId("sidebar-machine-switcher-popover")));
    assert.ok(view.queryByTestId("machine-option-all") === null);
    assert.ok(view.getByTestId("sidebar-thread-thr-local-1"));

    // Switch to mac-studio remote machine -> local disappears, only mac-studio is shown.
    fireEvent.click(view.getByTestId("machine-option-node-node-mac"));
    assert.equal(dom.window.localStorage.getItem("conflux.sidebar_machine_filter.v1"), "node-mac");
    assert.match(view.getByTestId("sidebar-machine-switcher-btn").textContent ?? "", /mac-studio · 远程/);
    assert.ok(view.queryByTestId("sidebar-thread-thr-local-1") === null);
    assert.ok(view.getByTestId("sidebar-thread-remote::node-mac::thr-r1"));

    // Switch to an empty disconnected remote machine -> shows empty state + quick switch back to local.
    fireEvent.click(view.getByTestId("sidebar-machine-switcher-btn"));
    await waitFor(() => assert.ok(view.getByTestId("sidebar-machine-switcher-popover")));
    fireEvent.click(view.getByTestId("machine-option-node-node-empty"));
    assert.ok(view.getByTestId("sidebar-remote-empty"));
    assert.match(view.getByTestId("sidebar-remote-empty").textContent ?? "", /已断线 · 只读锁定/);
    fireEvent.click(view.getByTestId("sidebar-switch-local-btn"));
    assert.match(view.getByTestId("sidebar-machine-switcher-btn").textContent ?? "", /dev-win · 本机/);
    assert.ok(view.getByTestId("sidebar-thread-thr-local-1"));

    // Footer action jumps to Settings -> 多机联邦.
    fireEvent.click(view.getByTestId("sidebar-machine-switcher-btn"));
    await waitFor(() => assert.ok(view.getByTestId("sidebar-machine-switcher-popover")));
    fireEvent.click(view.getByTestId("machine-switcher-manage-btn"));
    assert.equal(openedNetworkSettings, 1);
  });

  it("surfaces unlinked Tailscale peers with one-click probe & connect, and reports unreachable peers cleanly", async () => {
    const manualPeers: string[] = [];
    const nodes: Array<{
      node_id: string;
      base_url: string;
      hostname: string;
      connected: boolean;
      thread_count: number;
    }> = [];
    let refreshCount = 0;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/federation/nodes/test") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { base_url: string };
        if (body.base_url.includes("100.88.12.20")) {
          return jsonRes({ ok: false, error: "ECONNREFUSED", status: 502 });
        }
        return jsonRes({
          ok: true,
          node_id: "node-ts-mbp",
          hostname: "mbp-16",
          rtt_ms: 18,
          status: 200,
        });
      }
      if (url.includes("/federation/settings") && method === "PUT") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { manual_peers?: string[] };
        manualPeers.splice(0, manualPeers.length, ...(body.manual_peers ?? []));
        if (manualPeers.some((p) => p.includes("100.88.12.10"))) {
          nodes.push({
            node_id: "node-ts-mbp",
            base_url: "http://100.88.12.10:9527",
            hostname: "mbp-16",
            connected: true,
            thread_count: 0,
          });
        }
        return jsonRes({ settings: { manual_peers: manualPeers, has_secret: false, auto_discovery: true } });
      }
      if (url.includes("/federation/refresh") && method === "POST") {
        refreshCount += 1;
        return jsonRes({ ok: true });
      }
      if (url.includes("/federation/nodes") && method === "GET") {
        return jsonRes({
          nodes,
          settings: { manual_peers: manualPeers, has_secret: false, auto_discovery: true },
        });
      }
      if (url.includes("/system/network")) {
        return jsonRes({
          hostname: "dev-win",
          addresses: ["127.0.0.1"],
          preferred_ip: "100.88.12.1",
          port: 9527,
          tailscale: {
            installed: true,
            running: true,
            backend_state: "Running",
            self_ip: "100.88.12.1",
            magic_dns: "dev-win.tail.ts.net",
            https_url: null,
            peers: [
              {
                id: "ts-mbp",
                hostname: "mbp-16",
                dns_name: "mbp-16.tail.ts.net",
                tailscale_ip: "100.88.12.10",
                os: "macOS",
                online: true,
                conflux_detected: true,
                conflux_url: "http://100.88.12.10:9527",
              },
              {
                id: "ts-ubuntu",
                hostname: "ubuntu-gpu",
                dns_name: "ubuntu-gpu.tail.ts.net",
                tailscale_ip: "100.88.12.20",
                os: "linux",
                online: true,
                conflux_detected: false,
                conflux_url: null,
              },
            ],
          },
        });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(WorkspaceSidebar, {
          collapsed: false,
          projects: [makeProject()],
          threads: [makeThread()],
          activeCalls: [],
          activeThreadId: null,
          localHostname: "dev-win",
          onSelectThread: () => {},
          onOpenNewWorkspace: () => {},
        }),
      ),
    );

    // Even before linking a remote node, the pill always shows this computer name and online Tailscale count.
    await waitFor(() => {
      assert.match(view.getByTestId("sidebar-machine-switcher-btn").textContent ?? "", /dev-win · 本机/);
      assert.equal(view.getByTestId("sidebar-tailscale-online-badge").textContent?.trim(), "+2");
    });
    fireEvent.click(view.getByTestId("sidebar-machine-switcher-btn"));
    await waitFor(() => {
      assert.ok(view.getByTestId("machine-tailscale-peer-100.88.12.10"));
      assert.ok(view.getByTestId("machine-tailscale-peer-100.88.12.20"));
    });

    // Unreachable peer surfaces inline error and does NOT pollute manual_peers.
    fireEvent.click(view.getByTestId("machine-tailscale-connect-100.88.12.20"));
    await waitFor(() => {
      assert.match(view.getByTestId("machine-connect-error").textContent ?? "", /无法连接 ubuntu-gpu/);
    });
    assert.equal(manualPeers.length, 0);

    // Reachable Tailscale peer connects cleanly, saves manual_peers, refreshes, and switches to it.
    fireEvent.click(view.getByTestId("machine-tailscale-connect-100.88.12.10"));
    await waitFor(() => {
      assert.equal(refreshCount, 1);
      assert.match(view.getByTestId("sidebar-machine-switcher-btn").textContent ?? "", /mbp-16 · 远程/);
    });
    assert.deepEqual(manualPeers, ["http://100.88.12.10:9527"]);
  });

  it("recovers cleanly to this machine when a persisted remote node disappears", async () => {
    dom.window.localStorage.setItem("conflux.sidebar_machine_filter.v1", "node-gone");
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/federation/nodes")) {
        return jsonRes({ nodes: [], settings: { manual_peers: [], has_secret: false, auto_discovery: true } });
      }
      if (url.includes("/system/network")) {
        return jsonRes({ hostname: "dev-win", addresses: ["127.0.0.1"], preferred_ip: "127.0.0.1", port: 9527 });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(WorkspaceSidebar, {
          collapsed: false,
          projects: [makeProject()],
          threads: [makeThread()],
          activeCalls: [],
          activeThreadId: null,
          localHostname: "dev-win",
          onSelectThread: () => {},
          onOpenNewWorkspace: () => {},
        }),
      ),
    );

    await waitFor(() => {
      assert.equal(dom.window.localStorage.getItem("conflux.sidebar_machine_filter.v1"), "local");
      assert.ok(view.getByTestId("sidebar-thread-thr-local-1"));
    });
  });
});
