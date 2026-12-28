import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { CliProbeEntry, SystemNetworkInfo } from "@conflux/shared";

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

const clipboardCalls: string[] = [];
Object.defineProperty(dom.window.navigator, "clipboard", {
  value: {
    writeText: async (text: string) => {
      clipboardCalls.push(text);
    },
  },
  configurable: true,
});

const { cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
const { SettingsView } = await import("../src/components/SettingsView.tsx");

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

interface NetworkMockOptions {
  canManageServe?: boolean | null;
  httpsUrl?: string | null;
  refreshHttpsUrl?: string | null;
  refreshCanManageServe?: boolean | null;
  servePostBody?: unknown;
}

function networkBody(canManageServe: boolean | null, httpsUrl: string | null): SystemNetworkInfo {
  return {
    hostname: "win-desktop",
    addresses: ["100.101.102.104"],
    preferred_ip: "100.101.102.104",
    port: 9527,
    mcp_http_url: "http://100.101.102.104:9527/mcp",
    hub_url: "http://100.101.102.104:9527",
    tailscale: {
      installed: true,
      running: true,
      backend_state: "Running",
      binary_path: "C:\\Program Files\\Tailscale\\tailscale.exe",
      self_ip: "100.101.102.104",
      magic_dns: "win-desktop.tail1234.ts.net",
      https_url: httpsUrl,
      can_manage_serve: canManageServe,
      peers: [],
    },
  };
}

// Mocks every query SettingsView fires; /system/network answers differently
// for the initial load vs the forced `?refresh=1` re-read.
function installFetchMocks(opts: NetworkMockOptions): { servePosts: boolean[]; refreshes: number } {
  const state = { servePosts: [] as boolean[], refreshes: 0 };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/system/tailscale/serve")) {
      state.servePosts.push(Boolean((JSON.parse(String(init?.body)) as { enabled: boolean }).enabled));
      return jsonRes(
        opts.servePostBody ?? { ok: true, enabled: true, https_url: "https://win-desktop.tail1234.ts.net", message: "已开启" },
      );
    }
    if (url.includes("/system/network")) {
      if (url.includes("refresh=1")) {
        state.refreshes += 1;
        return jsonRes(
          networkBody(
            opts.refreshCanManageServe ?? opts.canManageServe ?? null,
            opts.refreshHttpsUrl ?? opts.httpsUrl ?? null,
          ),
        );
      }
      return jsonRes(networkBody(opts.canManageServe ?? null, opts.httpsUrl ?? null));
    }
    if (url.includes("/federation/nodes")) {
      return jsonRes({ nodes: [], settings: { manual_peers: [], has_secret: false, auto_discovery: true } });
    }
    if (url.includes("/mica/status")) {
      return jsonRes({ available: false, running: false, executable: "mica", panes: [] });
    }
    return jsonRes({ settings: {} });
  }) as typeof fetch;
  return state;
}

async function renderNetworkTab() {
  const view = render(
    withQueryClient(React.createElement(SettingsView, { cliProbes: PROBES, onSelectTheme: () => {} })),
  );
  fireEvent.click(view.getByTestId("settings-nav-network"));
  return view;
}

beforeEach(() => {
  dom.window.localStorage.clear();
  clipboardCalls.length = 0;
  dom.window.document.documentElement.dataset.theme = "dark";
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

describe("Tailscale serve admin guidance UI (Windows 401)", () => {
  it("shows the pre-check guidance inline when Windows is non-elevated and serve is off", async () => {
    installFetchMocks({ canManageServe: false, httpsUrl: null });
    const view = await renderNetworkTab();
    await waitFor(() => {
      assert.match(view.getByTestId("tailscale-status-panel").textContent ?? "", /已连接/);
    });

    const guide = view.getByTestId("tailscale-serve-admin-guide");
    assert.match(guide.textContent ?? "", /管理员/);
    assert.match(guide.textContent ?? "", /持久/);
    assert.equal(view.getByTestId("tailscale-serve-admin-command").textContent, "tailscale serve --bg 9527");
    assert.ok(view.getByTestId("tailscale-serve-copy-btn"), "one-click copy button");
    assert.ok(view.getByTestId("tailscale-serve-refresh-btn"), "refresh button");
    // Guidance stays inside the Tailscale card, never in the 40px header pill.
    assert.equal(view.queryByTestId("settings-error-notice"), null);
    assert.equal(view.queryByTestId("settings-notice"), null);
  });

  it("never shows pre-check guidance on elevated Windows or macOS-like snapshots", async () => {
    installFetchMocks({ canManageServe: true, httpsUrl: null });
    const view = await renderNetworkTab();
    await waitFor(() => {
      assert.match(view.getByTestId("tailscale-status-panel").textContent ?? "", /已连接/);
    });
    assert.equal(view.queryByTestId("tailscale-serve-admin-guide"), null);
  });

  it("renders 401 toggle failures as inline guidance, not a header error", async () => {
    installFetchMocks({
      canManageServe: null,
      httpsUrl: null,
      servePostBody: {
        ok: false,
        enabled: false,
        https_url: null,
        requires_admin: true,
        suggested_command: "tailscale serve --bg 9527",
        raw_error: "sending serve config: 401 Unauthorized: must be a Windows local admin",
        message: "Windows 上修改 Tailscale Serve 需要本地管理员权限，本次未能开启。",
      },
    });
    const view = await renderNetworkTab();
    await waitFor(() => {
      assert.match(view.getByTestId("tailscale-status-panel").textContent ?? "", /已连接/);
    });

    fireEvent.click(view.getByTestId("tailscale-serve-toggle"));
    await waitFor(() => {
      assert.ok(view.getByTestId("tailscale-serve-admin-guide"));
    });
    assert.equal(view.getByTestId("tailscale-serve-admin-command").textContent, "tailscale serve --bg 9527");
    assert.match(view.getByTestId("tailscale-serve-admin-guide").textContent ?? "", /未能开启/);
    assert.equal(view.queryByTestId("settings-error-notice"), null);
    assert.equal(view.queryByTestId("settings-notice"), null);
  });

  it("copies the suggested command and confirms with 已复制 feedback", async () => {
    installFetchMocks({ canManageServe: false, httpsUrl: null });
    const view = await renderNetworkTab();
    await waitFor(() => {
      assert.ok(view.getByTestId("tailscale-serve-admin-guide"));
    });

    fireEvent.click(view.getByTestId("tailscale-serve-copy-btn"));
    await waitFor(() => {
      assert.match(view.getByTestId("tailscale-serve-copy-btn").textContent ?? "", /已复制/);
    });
    assert.deepEqual(clipboardCalls, ["tailscale serve --bg 9527"]);
  });

  it("completes the refresh loop: forced re-read detects the admin-run serve and drops guidance", async () => {
    const state = installFetchMocks({
      canManageServe: false,
      httpsUrl: null,
      refreshHttpsUrl: "https://win-desktop.tail1234.ts.net",
      refreshCanManageServe: false,
    });
    const view = await renderNetworkTab();
    await waitFor(() => {
      assert.ok(view.getByTestId("tailscale-serve-admin-guide"));
    });

    fireEvent.click(view.getByTestId("tailscale-serve-refresh-btn"));
    await waitFor(() => {
      assert.equal(state.refreshes, 1);
    });
    await waitFor(() => {
      assert.equal(view.queryByTestId("tailscale-serve-admin-guide"), null);
    });
    await waitFor(() => {
      assert.match(view.getByTestId("tailscale-status-panel").textContent ?? "", /https:\/\/win-desktop\.tail1234\.ts\.net/);
    });
  });

  it("keeps the truthful enabled state after a failed disable and closes the loop on refresh", async () => {
    const state = installFetchMocks({
      canManageServe: false,
      httpsUrl: "https://win-desktop.tail1234.ts.net",
      servePostBody: {
        ok: false,
        enabled: true,
        https_url: "https://win-desktop.tail1234.ts.net",
        requires_admin: true,
        suggested_command: "tailscale serve --https=443 off",
        raw_error: "sending serve config: 401 Unauthorized: must be a Windows local admin",
        message: "Windows 上关闭 Tailscale Serve 同样需要本地管理员权限，本次未能关闭，状态保持不变。",
      },
    });
    const view = await renderNetworkTab();
    await waitFor(() => {
      assert.match(view.getByTestId("tailscale-status-panel").textContent ?? "", /https:\/\/win-desktop\.tail1234\.ts\.net/);
    });

    fireEvent.click(view.getByTestId("tailscale-serve-toggle"));
    await waitFor(() => {
      assert.deepEqual(state.servePosts, [false]);
    });
    const guide = view.getByTestId("tailscale-serve-admin-guide");
    assert.equal(view.getByTestId("tailscale-serve-admin-command").textContent, "tailscale serve --https=443 off");
    assert.match(guide.textContent ?? "", /未能关闭/);
    // Still served: the toggle keeps offering 关闭 HTTPS, no fake "off" state.
    assert.match(view.getByTestId("tailscale-serve-toggle").textContent ?? "", /关闭 HTTPS/);

    // Refresh still reports serve on -> guidance persists.
    fireEvent.click(view.getByTestId("tailscale-serve-refresh-btn"));
    await waitFor(() => {
      assert.equal(state.refreshes, 1);
    });
    assert.ok(view.getByTestId("tailscale-serve-admin-guide"));
  });

  it("reports non-admin ok:false failures as errors without silencing pre-check guidance", async () => {
    installFetchMocks({
      canManageServe: false,
      httpsUrl: null,
      servePostBody: {
        ok: false,
        enabled: false,
        https_url: null,
        message: "开启失败：spawn tailscale ENOENT",
      },
    });
    const view = await renderNetworkTab();
    await waitFor(() => {
      assert.ok(view.getByTestId("tailscale-serve-admin-guide"));
    });

    fireEvent.click(view.getByTestId("tailscale-serve-toggle"));
    await waitFor(() => {
      assert.match(view.getByTestId("settings-error-notice").textContent ?? "", /ENOENT/);
    });
    assert.equal(view.queryByTestId("settings-notice"), null);
    assert.ok(
      view.getByTestId("tailscale-serve-admin-guide"),
      "non-admin failure must not silence the Windows non-elevated pre-check hint",
    );
  });
});
