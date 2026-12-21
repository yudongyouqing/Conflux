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
const updater = await import("../src/updater.ts");

const originalFetch = globalThis.fetch;

const PROBES: CliProbeEntry[] = [];

interface BridgeSnapshot {
  supported?: boolean;
  currentVersion?: string | null;
  status?: string;
  availableVersion?: string | null;
  releaseNotes?: string | null;
  pubDate?: string | null;
  downloadedBytes?: number;
  totalBytes?: number | null;
  error?: string | null;
}

interface BridgeController {
  emit: (snapshot: BridgeSnapshot) => void;
  setStatusResult: (snapshot: BridgeSnapshot) => void;
  setCheckResult: (snapshot: BridgeSnapshot) => void;
  setDownloadResult: (snapshot: BridgeSnapshot | Promise<BridgeSnapshot>) => void;
  checkCalls: () => number;
}

function installUpdaterBridge(): BridgeController {
  const handlers: Array<(snapshot: unknown) => void> = [];
  let statusResult: BridgeSnapshot = {
    supported: true,
    currentVersion: "0.5.0",
    status: "idle",
  };
  let checkResult: BridgeSnapshot = {
    supported: true,
    currentVersion: "0.5.0",
    status: "available",
    availableVersion: "0.6.0",
    releaseNotes: "修复桌面更新与若干问题",
    pubDate: "2026-01-02T03:04:05Z",
  };
  let downloadResult: BridgeSnapshot | Promise<BridgeSnapshot> = {
    supported: true,
    currentVersion: "0.5.0",
    status: "ready",
    availableVersion: "0.6.0",
  };
  let checkCalls = 0;

  const bridge = {
    getStatus: () => Promise.resolve(statusResult),
    check: () => {
      checkCalls += 1;
      return Promise.resolve(checkResult);
    },
    downloadAndInstall: () => Promise.resolve(downloadResult),
    onStatus: (handler: (snapshot: unknown) => void) => {
      handlers.push(handler);
      return () => {
        const idx = handlers.indexOf(handler);
        if (idx >= 0) handlers.splice(idx, 1);
      };
    },
  };
  (dom.window as unknown as { confluxDesktop: unknown }).confluxDesktop = {
    isTauri: true,
    isElectron: false,
    platform: "win32",
    updater: bridge,
  };

  return {
    emit: (snapshot) => {
      for (const handler of [...handlers]) handler(snapshot);
    },
    setStatusResult: (snapshot) => {
      statusResult = snapshot;
    },
    setCheckResult: (snapshot) => {
      checkResult = snapshot;
    },
    setDownloadResult: (snapshot) => {
      downloadResult = snapshot;
    },
    checkCalls: () => checkCalls,
  };
}

function withQueryClient(node: React.ReactElement) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0 } },
  });
  return React.createElement(QueryClientProvider, { client: qc }, node);
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function stubApiFetch() {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/federation/nodes")) {
      return jsonRes({ nodes: [], settings: { manual_peers: [], has_secret: false, auto_discovery: true } });
    }
    if (url.includes("/mica/status")) {
      return jsonRes({ available: false, running: false, executable: "mica", panes: [] });
    }
    return jsonRes({ settings: {} });
  }) as typeof fetch;
}

function renderSettings() {
  return render(
    withQueryClient(
      React.createElement(SettingsView, { cliProbes: PROBES, onSelectTheme: () => {} }),
    ),
  );
}

beforeEach(() => {
  dom.window.localStorage.clear();
  dom.window.document.documentElement.dataset.theme = "dark";
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  delete (dom.window as unknown as { confluxDesktop?: unknown }).confluxDesktop;
});

describe("updater preferences (localStorage)", () => {
  it("defaults autoCheck to enabled and persists opt-out", () => {
    assert.equal(updater.getAutoCheckEnabled(), true);
    updater.setAutoCheckEnabled(false);
    assert.equal(dom.window.localStorage.getItem("conflux.updater.autoCheck"), "false");
    assert.equal(updater.getAutoCheckEnabled(), false);
    updater.setAutoCheckEnabled(true);
    assert.equal(updater.getAutoCheckEnabled(), true);
  });

  it("persists and clears the skipped version", () => {
    assert.equal(updater.getSkippedVersion(), null);
    updater.skipUpdateVersion("0.6.0");
    assert.equal(updater.getSkippedVersion(), "0.6.0");
    assert.equal(dom.window.localStorage.getItem("conflux.updater.skippedVersion"), "0.6.0");
    updater.skipUpdateVersion(null);
    assert.equal(updater.getSkippedVersion(), null);
    assert.equal(dom.window.localStorage.getItem("conflux.updater.skippedVersion"), null);
  });
});

describe("updater browser fallback (no desktop bridge)", () => {
  it("reports unsupported with a GitHub Releases link and never throws", async () => {
    assert.equal(updater.isDesktopUpdaterAvailable(), false);
    const status = await updater.getUpdaterStatus();
    assert.equal(status.supported, false);
    assert.equal(status.status, "unsupported");
    assert.equal(status.releasesUrl, "https://github.com/yudongyouqing/Conflux/releases");
    const checked = await updater.checkForUpdates();
    assert.equal(checked.status, "unsupported");
    const installed = await updater.downloadAndInstallUpdate();
    assert.equal(installed.status, "unsupported");
    const unsub = updater.subscribeUpdaterStatus(() => {
      throw new Error("must not be called without a bridge");
    });
    assert.equal(typeof unsub, "function");
    unsub();
  });

  it("shows the browser note and releases link instead of updater controls", async () => {
    stubApiFetch();
    const view = renderSettings();
    fireEvent.click(view.getByTestId("settings-nav-update"));
    await waitFor(() => {
      assert.ok(view.getByTestId("updater-browser-note"));
    });
    assert.match(view.getByTestId("updater-browser-note").textContent ?? "", /桌面应用/);
    const link = view.getByTestId("updater-releases-link") as HTMLAnchorElement;
    assert.equal(
      link.getAttribute("href"),
      "https://github.com/yudongyouqing/Conflux/releases",
    );
    assert.equal(view.queryByTestId("updater-check-btn"), null);
  });
});

describe("SettingsView 软件更新 desktop flows", () => {
  it("shows current version, runs a manual check, and renders the available update card", async () => {
    const bridge = installUpdaterBridge();
    stubApiFetch();
    const view = renderSettings();
    fireEvent.click(view.getByTestId("settings-nav-update"));

    await waitFor(() => {
      assert.match(view.getByTestId("updater-version-badge").textContent ?? "", /v0\.5\.0/);
    });
    assert.match(view.getByTestId("updater-status-pill").textContent ?? "", /未检查/);
    const statusCard = view.getByTestId("updater-status-card");
    assert.ok(statusCard.contains(view.getByTestId("updater-auto-check-toggle")));
    assert.ok(statusCard.contains(view.getByTestId("updater-check-btn")));

    fireEvent.click(view.getByTestId("updater-check-btn"));
    await waitFor(() => {
      assert.match(view.getByTestId("updater-status-pill").textContent ?? "", /有可用更新/);
    });
    assert.equal(bridge.checkCalls(), 1);
    assert.match(
      view.getByTestId("updater-available-card").textContent ?? "",
      /v0\.6\.0/,
    );
    assert.match(view.getByTestId("updater-available-card").textContent ?? "", /2026-01-02/);
    assert.match(view.getByTestId("updater-available-card").textContent ?? "", /修复桌面更新与若干问题/);
    assert.ok(view.getByTestId("updater-download-btn"));
    assert.ok(view.getByTestId("updater-skip-btn"));
  });

  it("skipping the version persists it and switches to the up-to-date note", async () => {
    installUpdaterBridge();
    stubApiFetch();
    const view = renderSettings();
    fireEvent.click(view.getByTestId("settings-nav-update"));

    fireEvent.click(view.getByTestId("updater-check-btn"));
    await waitFor(() => {
      assert.ok(view.getByTestId("updater-available-card"));
    });
    fireEvent.click(view.getByTestId("updater-skip-btn"));

    assert.equal(updater.getSkippedVersion(), "0.6.0");
    await waitFor(() => {
      assert.ok(view.getByTestId("updater-uptodate-note"));
    });
    const statusCard = view.getByTestId("updater-status-card");
    assert.ok(statusCard.contains(view.getByTestId("updater-auto-check-toggle")));
    assert.ok(statusCard.contains(view.getByTestId("updater-uptodate-note")));
    assert.match(view.getByTestId("updater-uptodate-note").textContent ?? "", /已跳过 v0\.6\.0/);
  });

  it("streams download progress with byte counts and percentage", async () => {
    const bridge = installUpdaterBridge();
    stubApiFetch();
    const view = renderSettings();
    fireEvent.click(view.getByTestId("settings-nav-update"));
    fireEvent.click(view.getByTestId("updater-check-btn"));
    await waitFor(() => {
      assert.ok(view.getByTestId("updater-download-btn"));
    });

    bridge.setDownloadResult(
      new Promise<BridgeSnapshot>(() => {
        /* stay pending while progress events stream in */
      }),
    );
    fireEvent.click(view.getByTestId("updater-download-btn"));
    bridge.emit({
      supported: true,
      currentVersion: "0.5.0",
      status: "downloading",
      availableVersion: "0.6.0",
      downloadedBytes: 512 * 1024,
      totalBytes: 1024 * 1024,
    });

    const progress = await waitFor(() => view.getByTestId("updater-progress"));
    assert.equal(progress.getAttribute("data-percent"), "50");
    assert.match(view.getByTestId("updater-progress-card").textContent ?? "", /512 KB \/ 1\.0 MB/);
  });

  it("renders the error card with retry and manual download fallback", async () => {
    const bridge = installUpdaterBridge();
    bridge.setStatusResult({
      supported: true,
      currentVersion: "0.5.0",
      status: "error",
      error: "无法连接更新服务器",
    });
    stubApiFetch();
    const view = renderSettings();
    fireEvent.click(view.getByTestId("settings-nav-update"));

    await waitFor(() => {
      assert.match(view.getByTestId("updater-error-card").textContent ?? "", /无法连接更新服务器/);
    });
    assert.match(view.getByTestId("updater-status-pill").textContent ?? "", /更新失败/);
    const link = view.getByTestId("updater-error-releases-link") as HTMLAnchorElement;
    assert.equal(
      link.getAttribute("href"),
      "https://github.com/yudongyouqing/Conflux/releases",
    );

    // Retry re-runs the check and lands on the up-to-date state.
    bridge.setCheckResult({ supported: true, currentVersion: "0.5.0", status: "up_to_date" });
    fireEvent.click(view.getByTestId("updater-retry-btn"));
    await waitFor(() => {
      assert.ok(view.getByTestId("updater-uptodate-note"));
    });
    assert.equal(bridge.checkCalls(), 1);
  });

  it("toggles the on-launch auto check preference from the UI", async () => {
    installUpdaterBridge();
    stubApiFetch();
    const view = renderSettings();
    fireEvent.click(view.getByTestId("settings-nav-update"));

    const toggle = await waitFor(() => view.getByTestId("updater-auto-check-toggle"));
    assert.equal(toggle.getAttribute("aria-checked"), "true");
    fireEvent.click(toggle);
    assert.equal(toggle.getAttribute("aria-checked"), "false");
    assert.equal(dom.window.localStorage.getItem("conflux.updater.autoCheck"), "false");
    fireEvent.click(toggle);
    assert.equal(dom.window.localStorage.getItem("conflux.updater.autoCheck"), "true");
  });

  it("disables the manual check button while a check is in flight", async () => {
    const bridge = installUpdaterBridge();
    bridge.setCheckResult(
      new Promise<BridgeSnapshot>(() => {
        /* stay pending */
      }),
    );
    stubApiFetch();
    const view = renderSettings();
    fireEvent.click(view.getByTestId("settings-nav-update"));
    await waitFor(() => {
      assert.match(view.getByTestId("updater-version-badge").textContent ?? "", /v0\.5\.0/);
    });

    fireEvent.click(view.getByTestId("updater-check-btn"));
    assert.equal((view.getByTestId("updater-check-btn") as HTMLButtonElement).disabled, true);
    assert.equal(bridge.checkCalls(), 1);
  });
});
