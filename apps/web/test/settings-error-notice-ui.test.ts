import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { CliProbeEntry } from "@conflux/shared";

// Bootstrap JSDOM before importing @testing-library/react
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
g.requestAnimationFrame = (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0);
g.cancelAnimationFrame = (id: ReturnType<typeof setTimeout>) => clearTimeout(id);

// Capture window timers (notice auto-dismiss, copy feedback) so the tests can
// fire them deterministically instead of sleeping through real delays.
const windowTimers = new Map<number, () => void>();
let nextWindowTimerId = 1;
dom.window.setTimeout = ((callback: () => void, _delay?: number) => {
  const id = nextWindowTimerId++;
  windowTimers.set(id, callback);
  return id;
}) as unknown as typeof dom.window.setTimeout;
dom.window.clearTimeout = ((id?: number) => {
  if (id !== undefined) windowTimers.delete(id);
}) as unknown as typeof dom.window.clearTimeout;

function flushWindowTimers() {
  for (const callback of [...windowTimers.values()]) {
    act(() => callback());
  }
  windowTimers.clear();
}

const { act, cleanup, fireEvent, render, screen, waitFor } = await import("@testing-library/react");
const { SettingsView, buildErrorNotice } = await import("../src/components/SettingsView.tsx");

const originalFetch = globalThis.fetch;
const activeClients: QueryClient[] = [];
const PROBES: CliProbeEntry[] = [];

const SHORT_PROBE_ERROR = "CLI 探测失败（测试桩）";

// Shape mirrors the server's execFile failure for `tailscale serve --bg` on
// Windows: action label + raw command line + multi-line tailscaled output.
const SERVE_FAIL_RAW =
  '开启失败：Command failed: "C:\\Program Files\\Tailscale\\tailscale.exe" serve --bg 9527\r\n' +
  "\r\n" +
  'failed to set up serve config: cannot get current serve config: Get ' +
  '"https://localhost:443/localapi/v0/serve-config": dial tcp 127.0.0.1:443: ' +
  "connectex: No connection could be made because the target machine actively refused it.";

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function stubSettingsFetch(overrides?: {
  serveResult?: { ok: boolean; message: string };
  probeFails?: boolean;
}) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    if (url === "/settings" && method === "PUT") return jsonRes({ settings: {} });
    if (url.includes("/settings/takeover")) return jsonRes({ takeover_mode: "resume_wait" });
    if (url.includes("/federation/nodes")) {
      return jsonRes({
        nodes: [],
        settings: { manual_peers: [], has_secret: false, auto_discovery: true },
      });
    }
    if (url.includes("/mica/status")) {
      return jsonRes({ available: false, running: false, executable: "mica", panes: [] });
    }
    if (url.includes("/appearance/media")) return jsonRes({ items: [] });
    if (url.includes("/system/network")) {
      return jsonRes({
        hostname: "local",
        addresses: [],
        preferred_ip: "127.0.0.1",
        port: 9527,
        tailscale: {
          installed: true,
          running: true,
          backend_state: "Running",
          binary_path: "C:\\Program Files\\Tailscale\\tailscale.exe",
          self_ip: "100.64.0.1",
          magic_dns: "dev-machine.tail1234.ts.net",
          https_url: null,
          peers: [],
        },
      });
    }
    if (url.endsWith("/system/tailscale/serve") && method === "POST") {
      if (overrides?.serveResult) {
        return jsonRes({
          ok: overrides.serveResult.ok,
          enabled: false,
          https_url: null,
          message: overrides.serveResult.message,
        });
      }
      return jsonRes({ ok: true, enabled: true, https_url: "https://dev-machine.tail1234.ts.net", message: "已开启 HTTPS" });
    }
    if (url.includes("/runtimes/probe")) {
      if (overrides?.probeFails) return jsonRes({ code: "ERR", message: SHORT_PROBE_ERROR }, 500);
      return jsonRes({ probes: [] });
    }
    return jsonRes({
      settings: {
        claude_path: "claude",
        codex_path: "codex",
        antigravity_path: "agy",
        acp_path: "",
        mica_path: "mica",
        max_autonomous_hops: 5,
        pair_cooldown_ms: 2000,
      },
    });
  }) as typeof fetch;
}

function renderSettings() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0, gcTime: 0 } },
  });
  activeClients.push(qc);
  return render(
    React.createElement(
      QueryClientProvider,
      { client: qc },
      React.createElement(SettingsView, { cliProbes: PROBES, onSelectTheme: () => {} }),
    ),
  );
}

beforeEach(() => {
  windowTimers.clear();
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

describe("buildErrorNotice summary/detail split", () => {
  it("keeps a short single-line error as the summary with no detail chrome", () => {
    assert.deepEqual(buildErrorNotice("路径不可写"), { summary: "路径不可写", detail: null });
    assert.deepEqual(buildErrorNotice("  CLI 探测失败（测试桩）  "), {
      summary: "CLI 探测失败（测试桩）",
      detail: null,
    });
  });

  it("condenses exec command-failure noise into a human summary and keeps the raw text", () => {
    const notice = buildErrorNotice(SERVE_FAIL_RAW);
    assert.equal(notice.summary, "开启失败：命令执行失败");
    assert.equal(notice.detail, SERVE_FAIL_RAW);
  });

  it("handles a bare command failure without an action label", () => {
    const notice = buildErrorNotice(
      'Command failed: "C:\\Program Files\\Tailscale\\tailscale.exe" serve --bg 9527',
    );
    assert.equal(notice.summary, "命令执行失败");
    assert.ok(notice.detail);
  });

  it("keeps the first line as the summary for multi-line non-command errors", () => {
    const notice = buildErrorNotice("联邦扫描超时\nretry after 30s\n节点不可达");
    assert.equal(notice.summary, "联邦扫描超时");
    assert.equal(notice.detail, "联邦扫描超时\nretry after 30s\n节点不可达");
  });

  it("truncates over-long single-line summaries but never loses the full text", () => {
    const longLine = `保存失败：${"路径不存在".repeat(30)}`;
    const notice = buildErrorNotice(longLine);
    assert.ok(notice.summary.length <= 64, `summary stays one readable line, got ${notice.summary.length}`);
    assert.match(notice.summary, /…$/);
    assert.equal(notice.detail, longLine);
  });
});

describe("SettingsView error notice lives in the page body", () => {
  it("routes a failed tailscale serve toggle to an in-body alert with summary, raw detail, copy, and dismiss", async () => {
    stubSettingsFetch({ serveResult: { ok: false, message: SERVE_FAIL_RAW } });
    const view = renderSettings();
    const clipboardTexts: string[] = [];
    Object.defineProperty(dom.window.navigator, "clipboard", {
      value: { writeText: async (text: string) => void clipboardTexts.push(text) },
      configurable: true,
    });

    const toggle = await screen.findByTestId("tailscale-serve-toggle");
    fireEvent.click(toggle);

    const alert = await screen.findByTestId("settings-error-notice");
    assert.equal(alert.getAttribute("role"), "alert");
    assert.equal(alert.closest("header"), null, "raw errors must never squeeze into the 40px header");
    assert.ok(
      alert.closest('[data-testid="settings-scroll-container"]'),
      "the alert renders inside the settings content body",
    );
    const header = view.container.querySelector("header");
    assert.ok(header);
    assert.ok(!header.textContent?.includes("tailscale.exe"), "header stays free of raw log noise");
    assert.equal(screen.queryByTestId("settings-notice"), null, "a failed toggle shows no green toast");

    // Summary is a readable human one-liner without the exe path or stack text.
    const summary = screen.getByTestId("settings-error-summary");
    assert.match(summary.textContent ?? "", /开启失败：命令执行失败/);
    assert.ok(!summary.textContent?.includes("tailscale.exe"));
    assert.ok(!summary.textContent?.includes("serve-config"));

    // The full raw log hides behind the smooth disclosure until expanded.
    const detail = screen.getByTestId("settings-error-detail");
    assert.equal(detail.getAttribute("data-open"), "false");
    const detailToggle = detail.querySelector("button");
    assert.ok(detailToggle);
    assert.equal(detailToggle.getAttribute("aria-expanded"), "false");
    fireEvent.click(detailToggle);
    assert.equal(detail.getAttribute("data-open"), "true");
    assert.equal(detailToggle.getAttribute("aria-expanded"), "true");
    const raw = screen.getByTestId("settings-error-raw");
    assert.equal(raw.textContent, SERVE_FAIL_RAW);
    const rawClass = raw.getAttribute("class") ?? "";
    for (const expected of ["overscroll-contain", "break-all", "whitespace-pre-wrap"]) {
      assert.ok(rawClass.includes(expected), `raw log block keeps ${expected}`);
    }

    // One-click copy ships the full raw text and flashes feedback.
    const copyBtn = screen.getByTestId("settings-error-copy");
    fireEvent.click(copyBtn);
    await waitFor(() => assert.deepEqual(clipboardTexts, [SERVE_FAIL_RAW]));
    await waitFor(() => assert.match(copyBtn.textContent ?? "", /已复制/));
    flushWindowTimers();
    await waitFor(() => assert.match(copyBtn.textContent ?? "", /^复制$/));

    // The toggle button recovers from the failure.
    await waitFor(() => assert.equal(toggle.hasAttribute("disabled"), false));
  });

  it("keeps the error visible until manually dismissed — no auto-dismiss timer", async () => {
    stubSettingsFetch({ probeFails: true });
    renderSettings();
    fireEvent.click(await screen.findByRole("button", { name: /重新探测/ }));
    await screen.findByTestId("settings-error-notice");

    // Fire every captured window timer (this is what the old 5s sweep was).
    flushWindowTimers();
    assert.ok(
      screen.getByTestId("settings-error-notice"),
      "the error must outlive any queued window timer",
    );

    const dismiss = screen.getByTestId("settings-error-dismiss");
    assert.equal(dismiss.getAttribute("aria-label"), "关闭错误提示");
    fireEvent.click(dismiss);
    await waitFor(() => assert.equal(screen.queryByTestId("settings-error-notice"), null));
  });

  it("renders a short error without the detail disclosure or copy button", async () => {
    stubSettingsFetch({ probeFails: true });
    renderSettings();
    fireEvent.click(await screen.findByRole("button", { name: /重新探测/ }));

    const alert = await screen.findByTestId("settings-error-notice");
    assert.equal(alert.getAttribute("role"), "alert");
    assert.equal(screen.getByTestId("settings-error-summary").textContent, SHORT_PROBE_ERROR);
    assert.equal(screen.queryByTestId("settings-error-detail"), null, "no redundant expand chrome for one-liners");
    assert.equal(screen.queryByTestId("settings-error-copy"), null, "short text is selectable as-is");
    assert.ok(screen.getByTestId("settings-error-dismiss"));
  });

  it("clears a standing error when a later action succeeds", async () => {
    let probeFails = true;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit = {}) => {
      const url = String(input);
      if (url.includes("/runtimes/probe") && probeFails) {
        return jsonRes({ code: "ERR", message: SHORT_PROBE_ERROR }, 500);
      }
      if (url.includes("/runtimes/probe")) return jsonRes({ probes: [] });
      if (url.includes("/system/network")) {
        return jsonRes({
          hostname: "local",
          addresses: [],
          preferred_ip: "127.0.0.1",
          port: 9527,
          tailscale: { installed: false, running: false, backend_state: null, binary_path: null, self_ip: null, magic_dns: null, https_url: null, peers: [] },
        });
      }
      if (url.includes("/settings/takeover")) return jsonRes({ takeover_mode: "resume_wait" });
      if (url.includes("/federation/nodes")) {
        return jsonRes({
          nodes: [],
          settings: { manual_peers: [], has_secret: false, auto_discovery: true },
        });
      }
      if (url.includes("/mica/status")) {
        return jsonRes({ available: false, running: false, executable: "mica", panes: [] });
      }
      if (url.includes("/appearance/media")) return jsonRes({ items: [] });
      return jsonRes({
        settings: {
          claude_path: "claude",
          codex_path: "codex",
          antigravity_path: "agy",
          acp_path: "",
          mica_path: "mica",
          max_autonomous_hops: 5,
          pair_cooldown_ms: 2000,
        },
      });
    }) as typeof fetch;
    renderSettings();

    const reprobe = await screen.findByRole("button", { name: /重新探测/ });
    fireEvent.click(reprobe);
    await screen.findByTestId("settings-error-notice");

    probeFails = false;
    fireEvent.click(reprobe);
    await waitFor(() => assert.equal(screen.queryByTestId("settings-error-notice"), null));
    await screen.findByTestId("settings-notice");
  });

  it("keeps success notices as an auto-dismissing header pill", async () => {
    stubSettingsFetch();
    renderSettings();
    fireEvent.click(await screen.findByRole("button", { name: /重新探测/ }));

    const pill = await screen.findByTestId("settings-notice");
    assert.equal(pill.getAttribute("role"), "status");
    assert.ok(pill.closest("header"), "the success toast stays in the compact header pill");
    assert.match(pill.textContent ?? "", /已完成本机 CLI 探测/);

    // The 2.6s auto-dismiss still sweeps the pill away.
    flushWindowTimers();
    await waitFor(() => assert.equal(screen.queryByTestId("settings-notice"), null));
  });
});
