import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { CliProbeEntry } from "@conflux/shared";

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

const { cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
const { SettingsView } = await import("../src/components/SettingsView.tsx");
const { ConnectRemoteModal } = await import("../src/components/ConnectAndHistoryModals.tsx");

const originalFetch = globalThis.fetch;

function withQueryClient(node: React.ReactElement) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0 } },
  });
  return React.createElement(QueryClientProvider, { client: qc }, node);
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

const PROBES: CliProbeEntry[] = [];

beforeEach(() => {
  dom.window.localStorage.clear();
  dom.window.document.documentElement.dataset.theme = "dark";
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

describe("Tailscale & federation settings UI", () => {
  it("renders real Tailscale state, MagicDNS, remote node list and serve toggle", async () => {
    let serveEnabled: boolean | null = null;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/system/tailscale/serve")) {
        serveEnabled = Boolean((JSON.parse(String(init?.body)) as { enabled: boolean }).enabled);
        return jsonRes({ ok: true, enabled: true, https_url: "https://macbook.tail1234.ts.net", message: "已开启" });
      }
      if (url.includes("/system/network")) {
        return jsonRes({
          hostname: "macbook",
          addresses: ["100.101.102.103"],
          preferred_ip: "100.101.102.103",
          port: 9527,
          mcp_http_url: "http://100.101.102.103:9527/mcp",
          hub_url: "http://100.101.102.103:9527",
          tailscale: {
            installed: true,
            running: true,
            backend_state: "Running",
            binary_path: "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
            self_ip: "100.101.102.103",
            magic_dns: "macbook.tail1234.ts.net",
            https_url: null,
            peers: [
              {
                id: "2",
                hostname: "win-desktop",
                dns_name: "win-desktop.tail1234.ts.net",
                tailscale_ip: "100.101.102.104",
                online: true,
                os: "windows",
                conflux_detected: false,
                conflux_url: null,
              },
            ],
          },
        });
      }
      if (url.includes("/federation/nodes")) {
        return jsonRes({
          nodes: [{ node_id: "node-b", base_url: "http://100.101.102.104:9527", connected: true, thread_count: 3 }],
          settings: { manual_peers: [], has_secret: false, auto_discovery: true },
        });
      }
      if (url.includes("/mica/status")) {
        return jsonRes({ available: false, running: false, executable: "mica", panes: [] });
      }
      return jsonRes({ settings: {} });
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(SettingsView, { cliProbes: PROBES, onSelectTheme: () => {} }),
      ),
    );
    fireEvent.click(view.getByTestId("settings-nav-network"));
    await waitFor(() => {
      assert.match(view.getByTestId("tailscale-status-panel").textContent ?? "", /已连接/);
    });
    assert.match(view.getByTestId("tailscale-status-panel").textContent ?? "", /100\.101\.102\.103/);
    assert.match(view.getByTestId("tailscale-status-panel").textContent ?? "", /macbook\.tail1234\.ts\.net/);

    await waitFor(() => {
      const rows = view.getAllByTestId("federation-node-row");
      assert.equal(rows.length, 1);
      assert.match(rows[0].textContent ?? "", /100\.101\.102\.104:9527/);
      assert.match(rows[0].textContent ?? "", /在线/);
    });

    fireEvent.click(view.getByTestId("tailscale-serve-toggle"));
    await waitFor(() => {
      assert.equal(serveEnabled, true);
    });
  });

  it("shows not-installed Tailscale without inventing a fake state", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/system/network")) {
        return jsonRes({
          hostname: "pc",
          addresses: ["192.168.1.5"],
          preferred_ip: "192.168.1.5",
          port: 9527,
          mcp_http_url: "http://192.168.1.5:9527/mcp",
          hub_url: "http://192.168.1.5:9527",
          tailscale: {
            installed: false,
            running: false,
            backend_state: null,
            binary_path: null,
            self_ip: null,
            magic_dns: null,
            https_url: null,
            peers: [],
          },
        });
      }
      if (url.includes("/federation/nodes")) {
        return jsonRes({ nodes: [], settings: { manual_peers: [], has_secret: true, auto_discovery: true } });
      }
      if (url.includes("/mica/status")) {
        return jsonRes({ available: false, running: false, executable: "mica", panes: [] });
      }
      return jsonRes({ settings: {} });
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(SettingsView, { cliProbes: PROBES, onSelectTheme: () => {} }),
      ),
    );
    fireEvent.click(view.getByTestId("settings-nav-network"));
    await waitFor(() => {
      assert.match(view.getByTestId("tailscale-status-panel").textContent ?? "", /未安装/);
    });
    assert.equal(view.queryByTestId("tailscale-serve-toggle"), null);
  });

  it("ConnectRemoteModal surfaces the Tailscale block when installed", async () => {
    const view = render(
      React.createElement(ConnectRemoteModal, {
        open: true,
        onClose: () => {},
        network: {
          hostname: "macbook",
          addresses: ["100.101.102.103"],
          preferred_ip: "100.101.102.103",
          port: 9527,
          mcp_http_url: "http://100.101.102.103:9527/mcp",
          hub_url: "http://100.101.102.103:9527",
          tailscale: {
            installed: true,
            running: true,
            backend_state: "Running",
            binary_path: null,
            self_ip: "100.101.102.103",
            magic_dns: "macbook.tail1234.ts.net",
            https_url: null,
            peers: [
              {
                id: "2",
                hostname: "win-desktop",
                dns_name: null,
                tailscale_ip: "100.101.102.104",
                online: true,
                os: null,
                conflux_detected: false,
                conflux_url: null,
              },
            ],
          },
        },
      }),
    );
    const block = view.getByTestId("connect-tailscale-status");
    assert.match(block.textContent ?? "", /已连接/);
    assert.match(block.textContent ?? "", /macbook\.tail1234\.ts\.net/);
    assert.match(block.textContent ?? "", /在线设备 1 台/);
  });
});
