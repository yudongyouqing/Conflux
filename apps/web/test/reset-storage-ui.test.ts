import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { CliProbeEntry } from "@conflux/shared";

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "http://127.0.0.1:9527/",
});
const g = globalThis as unknown as Record<string, unknown>;
g.window = dom.window;
g.document = dom.window.document;
g.HTMLElement = dom.window.HTMLElement;
g.Element = dom.window.Element;
g.Node = dom.window.Node;
g.localStorage = dom.window.localStorage;
g.sessionStorage = dom.window.sessionStorage;
g.CustomEvent = dom.window.CustomEvent;
g.Event = dom.window.Event;
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
g.requestAnimationFrame = (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0);
g.cancelAnimationFrame = (id: ReturnType<typeof setTimeout>) => clearTimeout(id);

const { cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
const { SettingsView } = await import("../src/components/SettingsView.tsx");

const PROBES: CliProbeEntry[] = [
  { runtime: "claude", available: true, executable: "/usr/bin/claude", version: "2.1.0" },
];

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function withQueryClient(ui: React.ReactElement) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return React.createElement(QueryClientProvider, { client: qc }, ui);
}

describe("SettingsView 数据与重置 one-click reset flow", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    delete (window as unknown as { confluxDesktop?: unknown }).confluxDesktop;
  });

  it("requires confirmation dialog, calls POST /settings/reset-all, clears browser storage, and triggers reload hook", async () => {
    window.localStorage.setItem("conflux.sidebar_machine_filter.v1", "remote-1");
    window.sessionStorage.setItem("ephemeral", "yes");

    const resetRequests: Array<{ method: string; body: string }> = [];
    const nativeThemes: Array<[string, string | null | undefined]> = [];
    let safeModeResetCalled = 0;
    let afterResetCalled = 0;

    (window as unknown as { confluxDesktop?: unknown }).confluxDesktop = {
      isTauri: true,
      isElectron: false,
      platform: "win32",
      setNativeTheme: (mode: string, bg?: string | null) => {
        nativeThemes.push([mode, bg]);
      },
    };

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/settings/reset-all")) {
        resetRequests.push({
          method: init?.method ?? "GET",
          body: String(init?.body ?? ""),
        });
        return jsonResp({ ok: true, cleared_tables: 26, cleared_paths: 4 });
      }
      if (url.endsWith("/settings")) return jsonResp({ settings: {} });
      if (url.endsWith("/settings/takeover")) return jsonResp({ takeover_mode: "observe" });
      if (url.endsWith("/system/network")) return jsonResp({ hostname: "dev-win", local_ips: [] });
      if (url.endsWith("/federation/nodes")) return jsonResp({ nodes: [], settings: { enabled: true, auto_discovery: true, manual_peers: [], has_secret: false } });
      if (url.endsWith("/mica/status")) return jsonResp({ available: false });
      if (url.endsWith("/appearance/media")) return jsonResp({ items: [] });
      return jsonResp({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(SettingsView, {
          cliProbes: PROBES,
          onSelectTheme: () => {},
          onResetThemeSafeMode: () => {
            safeModeResetCalled += 1;
          },
          onAfterResetAll: () => {
            afterResetCalled += 1;
          },
        }),
      ),
    );

    fireEvent.click(view.getByTestId("settings-nav-storage"));
    assert.ok(view.getByTestId("settings-reset-all-card"));

    // Open modal then cancel — must NOT call reset API or wipe storage.
    fireEvent.click(view.getByTestId("settings-reset-all-btn"));
    assert.ok(view.getByTestId("settings-reset-all-dialog"));
    fireEvent.click(view.getByTestId("settings-reset-all-cancel-btn"));
    assert.equal(resetRequests.length, 0);
    assert.equal(window.localStorage.getItem("conflux.sidebar_machine_filter.v1"), "remote-1");

    // Re-open and confirm.
    fireEvent.click(view.getByTestId("settings-reset-all-btn"));
    fireEvent.click(view.getByTestId("settings-reset-all-confirm-btn"));

    await waitFor(() => {
      assert.equal(afterResetCalled, 1);
    });

    assert.equal(resetRequests.length, 1);
    assert.equal(resetRequests[0].method, "POST");
    assert.deepEqual(JSON.parse(resetRequests[0].body), { confirm: "RESET_ALL" });
    assert.equal(window.localStorage.length, 0);
    assert.equal(window.sessionStorage.length, 0);
    assert.equal(safeModeResetCalled, 1);
    assert.deepEqual(nativeThemes, [["dark", "#09090b"]]);
  });

  it("shows inline error inside modal and preserves local storage when backend reset fails", async () => {
    window.localStorage.setItem("keep-me", "1");
    let afterResetCalled = 0;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/settings/reset-all")) {
        return jsonResp({ message: "database busy" }, 503);
      }
      if (url.endsWith("/settings")) return jsonResp({ settings: {} });
      if (url.endsWith("/settings/takeover")) return jsonResp({ takeover_mode: "observe" });
      if (url.endsWith("/system/network")) return jsonResp({ hostname: "dev-win", local_ips: [] });
      if (url.endsWith("/federation/nodes")) return jsonResp({ nodes: [], settings: { enabled: true, auto_discovery: true, manual_peers: [], has_secret: false } });
      if (url.endsWith("/mica/status")) return jsonResp({ available: false });
      if (url.endsWith("/appearance/media")) return jsonResp({ items: [] });
      return jsonResp({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(SettingsView, {
          cliProbes: PROBES,
          onSelectTheme: () => {},
          onAfterResetAll: () => {
            afterResetCalled += 1;
          },
        }),
      ),
    );

    fireEvent.click(view.getByTestId("settings-nav-storage"));
    fireEvent.click(view.getByTestId("settings-reset-all-btn"));
    fireEvent.click(view.getByTestId("settings-reset-all-confirm-btn"));

    await waitFor(() => {
      const errEl = view.getByTestId("settings-reset-all-error");
      assert.match(errEl.textContent ?? "", /database busy/);
    });
    assert.equal(afterResetCalled, 0);
    assert.equal(window.localStorage.getItem("keep-me"), "1");
  });

  it("keeps the partial-failure warning visible with a manual reload when reset-all reports failed_paths", async () => {
    window.localStorage.setItem("wipe-me-anyway", "1");
    let afterResetCalled = 0;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/settings/reset-all")) {
        return jsonResp({ ok: true, cleared_tables: 26, cleared_paths: 3, failed_paths: ["appearance-media"] });
      }
      if (url.endsWith("/settings")) return jsonResp({ settings: {} });
      if (url.endsWith("/settings/takeover")) return jsonResp({ takeover_mode: "observe" });
      if (url.endsWith("/system/network")) return jsonResp({ hostname: "dev-win", local_ips: [] });
      if (url.endsWith("/federation/nodes")) return jsonResp({ nodes: [], settings: { enabled: true, auto_discovery: true, manual_peers: [], has_secret: false } });
      if (url.endsWith("/mica/status")) return jsonResp({ available: false });
      if (url.endsWith("/appearance/media")) return jsonResp({ items: [] });
      return jsonResp({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(SettingsView, {
          cliProbes: PROBES,
          onSelectTheme: () => {},
          onAfterResetAll: () => {
            afterResetCalled += 1;
          },
        }),
      ),
    );

    fireEvent.click(view.getByTestId("settings-nav-storage"));
    fireEvent.click(view.getByTestId("settings-reset-all-btn"));
    fireEvent.click(view.getByTestId("settings-reset-all-confirm-btn"));

    // Partial failure: warning appears, stays mounted (no auto reload hook).
    await waitFor(() => {
      assert.ok(view.getByTestId("settings-reset-all-partial-warning"));
    });
    const warning = view.getByTestId("settings-reset-all-partial-warning");
    assert.equal(warning.getAttribute("role"), "alert");
    assert.match(warning.textContent ?? "", /1 项/);
    assert.match(warning.textContent ?? "", /appearance-media/);
    // The confirm row must be swapped out for the manual reload actions.
    assert.equal(view.queryByTestId("settings-reset-all-confirm-btn"), null);
    assert.ok(view.getByTestId("settings-reset-all-reload-btn"));

    // Browser storage was still wiped (DB tables were cleared server-side).
    assert.equal(window.localStorage.length, 0);

    // No reload yet — only the explicit user-triggered button performs it.
    assert.equal(afterResetCalled, 0);

    // Staying on the page closes the dialog cleanly without reloading.
    fireEvent.click(view.getByTestId("settings-reset-all-stay-btn"));
    await waitFor(() => {
      assert.equal(view.queryByTestId("settings-reset-all-dialog"), null);
    });
    assert.equal(view.queryByTestId("settings-reset-all-partial-warning"), null);
    assert.equal(afterResetCalled, 0);

    // Re-opening starts a fresh confirm flow, not the stale partial warning.
    fireEvent.click(view.getByTestId("settings-reset-all-btn"));
    assert.ok(view.getByTestId("settings-reset-all-confirm-btn"));
    assert.equal(view.queryByTestId("settings-reset-all-partial-warning"), null);

    // Re-confirming reproduces the warning; the reload button then fires once.
    fireEvent.click(view.getByTestId("settings-reset-all-confirm-btn"));
    await waitFor(() => {
      assert.ok(view.getByTestId("settings-reset-all-partial-warning"));
    });
    fireEvent.click(view.getByTestId("settings-reset-all-reload-btn"));
    await waitFor(() => {
      assert.equal(afterResetCalled, 1);
    });
  });
});
