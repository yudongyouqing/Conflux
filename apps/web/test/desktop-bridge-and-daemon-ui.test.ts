import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { CliProbeEntry } from "@conflux/shared";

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

const { cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
const {
  desktopDragRegionProps,
  getDesktopShellKind,
  hasNativeDirectoryPicker,
  isDesktopShell,
  isMacDesktopHost,
  pickNativeDirectory,
  syncNativeDesktopTheme,
} = await import("../src/desktop-bridge.ts");
const { SettingsView } = await import("../src/components/SettingsView.tsx");

const originalFetch = globalThis.fetch;
const activeClients: QueryClient[] = [];

describe("Shell-Agnostic Desktop Bridge & Daemon Status UI (#707)", () => {
  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    while (activeClients.length > 0) {
      activeClients.pop()?.clear();
    }
  });

  it("recognizes Go, Tauri, legacy Electron, and plain browser hosts without shell lock-in", async () => {
    assert.equal(isDesktopShell({}), false);
    assert.equal(getDesktopShellKind({}), "web");
    assert.equal(isMacDesktopHost({}), false);

    // Future Go native desktop shell (no isTauri / isElectron flags).
    let syncedTheme: [string, string | null] | null = null;
    const goHost = {
      confluxDesktop: {
        isDesktop: true,
        shellKind: "go" as const,
        platform: "darwin",
        pickDirectory: async () => "/Users/dev/project",
        setNativeTheme: (mode: string, bg?: string | null) => {
          syncedTheme = [mode, bg ?? null];
        },
      },
    };
    assert.equal(isDesktopShell(goHost), true);
    assert.equal(getDesktopShellKind(goHost), "go");
    assert.equal(isMacDesktopHost(goHost), true);
    assert.equal(hasNativeDirectoryPicker(goHost), true);
    assert.equal(await pickNativeDirectory(goHost), "/Users/dev/project");
    syncNativeDesktopTheme("light", "#ffffff", goHost);
    assert.deepEqual(syncedTheme, ["light", "#ffffff"]);

    // Legacy Tauri host (without new fields) remains compatible.
    const tauriHost = { confluxDesktop: { isTauri: true, platform: "win32" } };
    assert.equal(isDesktopShell(tauriHost), true);
    assert.equal(getDesktopShellKind(tauriHost), "tauri");
    assert.equal(isMacDesktopHost(tauriHost), false);

    // Drag-region props emit shell-agnostic marker plus Tauri compatibility marker.
    const drag = desktopDragRegionProps(true);
    assert.equal(drag["data-desktop-drag-region"], "");
    assert.equal(drag["data-tauri-drag-region"], "");
    assert.deepEqual(desktopDragRegionProps(false), {});
  });

  it("SettingsView displays live daemon status and toggles OS autostart", async () => {
    let autostartEnabled = false;
    let autostartPosts = 0;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("/system/daemon/status")) {
        return new Response(
          JSON.stringify({
            running: true,
            stale_cleaned: false,
            runtime_path: "/Users/dev/.muiltchat/runtime.json",
            lock_path: "/Users/dev/.muiltchat/daemon.lock",
            runtime: {
              pid: 51234,
              version: "26.1227.2",
              host: "127.0.0.1",
              port: 9527,
              base_url: "http://127.0.0.1:9527",
              mcp_http_url: "http://127.0.0.1:9527/mcp",
              data_dir: "/Users/dev/.muiltchat",
              started_at: "2026-12-29T00:00:00.000Z",
            },
            uptime_ms: 120_000,
            autostart: {
              supported: true,
              enabled: autostartEnabled,
              platform: "darwin",
              target_path: "/Users/dev/Library/LaunchAgents/dev.conflux.daemon.plist",
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/system/daemon/autostart") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { enabled?: boolean };
        autostartPosts += 1;
        autostartEnabled = Boolean(body.enabled);
        return new Response(
          JSON.stringify({
            ok: true,
            autostart: {
              supported: true,
              enabled: autostartEnabled,
              platform: "darwin",
              target_path: "/Users/dev/Library/LaunchAgents/dev.conflux.daemon.plist",
            },
          }),
          { status: 200 },
        );
      }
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
            hostname: "dev-mac",
            addresses: ["127.0.0.1"],
            preferred_ip: "127.0.0.1",
            port: 9527,
            hub_url: "http://127.0.0.1:9527",
            mcp_http_url: "http://127.0.0.1:9527/mcp",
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
          localHostname: "dev-mac",
          projects: [],
          onSelectTheme: () => {},
          onRefreshWorkspace: () => {},
        }),
      ),
    );

    await waitFor(() => {
      assert.match(view.getByTestId("daemon-status-panel").textContent ?? "", /PID 51234/);
    });
    assert.equal(
      view.getByTestId("daemon-runtime-path").textContent,
      "/Users/dev/.muiltchat/runtime.json",
    );

    const toggle = view.getByTestId("daemon-autostart-toggle");
    assert.equal(toggle.textContent, "开启登录自启");
    fireEvent.click(toggle);

    await waitFor(() => {
      assert.equal(autostartPosts, 1);
      assert.equal(view.getByTestId("daemon-autostart-toggle").textContent, "关闭登录自启");
    });
  });
});
