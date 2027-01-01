import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { CliProbeEntry, TailscalePeerInfo } from "@conflux/shared";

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
if (!dom.window.HTMLElement.prototype.scrollIntoView) {
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
}

const { act, cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
const {
  ApiRequestError,
  ErrorPresenter,
  InlineErrorAlert,
  buildTailscaleConnectError,
  clearAllErrors,
  normalizeAppError,
  openErrorModal,
  pushErrorToast,
} = await import("../src/errors/index.ts");
const { SettingsView } = await import("../src/components/SettingsView.tsx");

const originalFetch = globalThis.fetch;
const activeClients: QueryClient[] = [];

describe("Unified Web Error Layer & Presenter (#705)", () => {
  beforeEach(() => {
    clearAllErrors();
  });

  afterEach(() => {
    clearAllErrors();
    cleanup();
    globalThis.fetch = originalFetch;
    while (activeClients.length > 0) {
      activeClients.pop()?.clear();
    }
  });

  it("normalizes ApiRequestError with embedded app_error, network TypeError, and CLI strings", () => {
    const apiErr = new ApiRequestError("节点返回 HTTP 502", {
      status: 502,
      appError: {
        code: "FEDERATION_UPSTREAM_BAD_GATEWAY",
        title: "Mac mini 代理在线但本地 Conflux 未响应（HTTP 502）",
        message: "请在对方设备检查 Conflux 是否运行",
        command: "tailscale serve status",
        severity: "modal",
        retryable: true,
      },
    });
    const normApi = normalizeAppError(apiErr);
    assert.equal(normApi.code, "FEDERATION_UPSTREAM_BAD_GATEWAY");
    assert.equal(normApi.command, "tailscale serve status");
    assert.equal(normApi.severity, "modal");

    const normNet = normalizeAppError(new TypeError("Failed to fetch"));
    assert.equal(normNet.code, "NETWORK_UNREACHABLE");
    assert.equal(normNet.retryable, true);
    assert.match(normNet.title, /无法连接到本地 Conflux 服务/);
  });

  it("buildTailscaleConnectError maps 502 bad_gateway with attempts and fix command", () => {
    const peer: TailscalePeerInfo = {
      id: "mac-1",
      hostname: "杨欣怡的Mac mini",
      dns_name: "mac-mini.tail0c7d2b.ts.net",
      tailscale_ip: "100.81.113.83",
      online: true,
      os: "macOS",
      conflux_detected: false,
      conflux_url: null,
    };
    const err = buildTailscaleConnectError(peer, {
      ok: false,
      status: 502,
      error_kind: "bad_gateway",
      error: "Tailscale 代理返回 HTTP 502",
      attempts: [
        {
          url: "https://mac-mini.tail0c7d2b.ts.net",
          status: 502,
          kind: "bad_gateway",
          rtt_ms: 42,
          error: "HTTP 502",
        },
      ],
    });
    assert.equal(err.code, "FEDERATION_UPSTREAM_BAD_GATEWAY");
    assert.equal(err.command, "tailscale serve status");
    assert.match(err.title, /杨欣怡的Mac mini.*502/);
    assert.match(err.detail ?? "", /https:\/\/mac-mini\.tail0c7d2b\.ts\.net/);
  });

  it("renders ErrorModal with command, expandable diagnostics, copy, and retry closure", async () => {
    const copied: string[] = [];
    Object.defineProperty(dom.window.navigator, "clipboard", {
      value: {
        writeText: async (text: string) => {
          copied.push(text);
        },
      },
      configurable: true,
    });

    let retryCount = 0;
    const view = render(React.createElement(ErrorPresenter));
    assert.equal(view.queryByTestId("app-error-modal"), null);

    act(() => {
      openErrorModal(
        {
          code: "FEDERATION_UPSTREAM_BAD_GATEWAY",
          title: "杨欣怡的Mac mini 的 Tailscale 代理在线，但本地 Conflux 未响应（HTTP 502）",
          message: "请在对方设备确认 Conflux 已启动，并用 tailscale serve status 核对端口。",
          command: "tailscale serve status",
          detail: "https://mac-mini.tail0c7d2b.ts.net [HTTP 502, 50ms]",
          severity: "modal",
          retryable: true,
        },
        {
          retryLabel: "重新检测",
          onRetry: async () => {
            retryCount += 1;
          },
        },
      );
    });

    assert.ok(view.getByTestId("app-error-modal"));
    assert.match(view.getByTestId("app-error-modal-title").textContent ?? "", /HTTP 502/);
    assert.equal(
      view.getByTestId("app-error-modal-command").textContent,
      "tailscale serve status",
    );

    fireEvent.click(view.getByTestId("app-error-modal-copy-command"));
    await waitFor(() => assert.deepEqual(copied, ["tailscale serve status"]));

    // Expand diagnostic details and copy full report.
    fireEvent.click(view.getByTestId("app-error-modal-details-toggle"));
    assert.match(
      view.getByTestId("app-error-modal-detail-body").textContent ?? "",
      /https:\/\/mac-mini\.tail0c7d2b\.ts\.net/,
    );
    fireEvent.click(view.getByTestId("app-error-modal-copy-detail"));
    await waitFor(() => assert.equal(copied.length, 2));
    assert.match(copied[1], /FEDERATION_UPSTREAM_BAD_GATEWAY/);

    // Clicking retry invokes callback and closes modal on success.
    fireEvent.click(view.getByTestId("app-error-modal-retry"));
    await waitFor(() => {
      assert.equal(retryCount, 1);
      assert.equal(view.queryByTestId("app-error-modal") === null, true);
    });
  });

  it("renders non-blocking toast for background errors and promotes it to ErrorModal on click", () => {
    const view = render(React.createElement(ErrorPresenter));
    act(() => {
      pushErrorToast("后台同步失败：ECONNREFUSED", { title: "后台同步工作区失败" });
      // Duplicate toast is deduplicated.
      pushErrorToast("后台同步失败：ECONNREFUSED", { title: "后台同步工作区失败" });
    });

    assert.equal(view.getAllByTestId("app-error-toast").length, 1);
    assert.equal(view.queryByTestId("app-error-modal"), null);

    fireEvent.click(view.getByTestId("app-error-toast-details"));
    assert.equal(view.queryByTestId("app-error-toast"), null);
    assert.ok(view.getByTestId("app-error-modal"));
    assert.equal(view.getByTestId("app-error-modal-title").textContent, "后台同步工作区失败");
  });

  it("InlineErrorAlert renders in-place validation alert without triggering ErrorModal", () => {
    let dismissed = false;
    const view = render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(ErrorPresenter),
        React.createElement(InlineErrorAlert, {
          error: "请输入有效的目录路径",
          onDismiss: () => {
            dismissed = true;
          },
        }),
      ),
    );
    assert.ok(view.getByTestId("inline-error-alert"));
    assert.equal(view.queryByTestId("app-error-modal"), null);
    fireEvent.click(view.getByTestId("inline-error-dismiss-btn"));
    assert.equal(dismissed, true);
  });

  it("SettingsView displays Tailscale Serve port-mismatch warning and command when detected", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/settings/takeover")) {
        return new Response(JSON.stringify({ takeover_mode: "resume_wait" }), { status: 200 });
      }
      if (url.includes("/federation/nodes")) {
        return new Response(
          JSON.stringify({ nodes: [], settings: { manual_peers: [], has_secret: false, auto_discovery: true } }),
          { status: 200 },
        );
      }
      if (url.includes("/mica/status")) {
        return new Response(JSON.stringify({ available: false, running: false, executable: "mica", panes: [] }), {
          status: 200,
        });
      }
      if (url.includes("/appearance/media")) {
        return new Response(JSON.stringify({ items: [] }), { status: 200 });
      }
      if (url.includes("/system/network")) {
        return new Response(
          JSON.stringify({
            hostname: "mac-mini",
            addresses: ["100.81.113.83"],
            preferred_ip: "100.81.113.83",
            port: 19527,
            hub_url: "http://100.81.113.83:19527",
            mcp_http_url: "http://100.81.113.83:19527/mcp",
            tailscale: {
              installed: true,
              running: true,
              backend_state: "Running",
              binary_path: "/usr/local/bin/tailscale",
              self_ip: "100.81.113.83",
              magic_dns: "mac-mini.tail0c7d2b.ts.net",
              https_url: null,
              can_manage_serve: null,
              serve_port_mismatch: {
                expected_port: 19527,
                configured_target: "http://127.0.0.1:9527",
                configured_port: 9527,
                https_url: "https://mac-mini.tail0c7d2b.ts.net",
                suggested_command: "tailscale serve --bg 19527",
              },
              peers: [],
            },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ settings: {} }), { status: 200 });
    }) as typeof fetch;

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    activeClients.push(qc);
    const probes: CliProbeEntry[] = [];
    const view = render(
      React.createElement(
        QueryClientProvider,
        { client: qc },
        React.createElement(SettingsView, {
          cliProbes: probes,
          localHostname: "mac-mini",
          projects: [],
          onSelectTheme: () => {},
          onRefreshWorkspace: () => {},
        }),
      ),
    );

    await waitFor(() => {
      assert.ok(view.getByTestId("tailscale-serve-port-mismatch"));
    });
    assert.equal(
      view.getByTestId("tailscale-serve-mismatch-command").textContent,
      "tailscale serve --bg 19527",
    );
    assert.ok(view.getByTestId("tailscale-serve-mismatch-fix-btn"));
  });
});
