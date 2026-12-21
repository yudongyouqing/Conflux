import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { BackdropMediaEntry, WorkspaceAppearanceConfig } from "@conflux/shared";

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
g.File = dom.window.File;
g.Blob = dom.window.Blob;
g.localStorage = dom.window.localStorage;
g.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
g.IS_REACT_ACT_ENVIRONMENT = true;

const { cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
const {
  applyWorkspaceAppearance,
  DEFAULT_WORKSPACE_APPEARANCE,
  loadWorkspaceAppearance,
  normalizeWorkspaceAppearance,
  resetThemeSafeMode,
  saveWorkspaceAppearance,
} = await import("../src/theme.ts");
const { WorkspaceBackdrop } = await import("../src/components/WorkspaceBackdrop.tsx");
const { SettingsView } = await import("../src/components/SettingsView.tsx");

const originalFetch = globalThis.fetch;
const originalMatchMedia = dom.window.matchMedia;
const originalPlay = dom.window.HTMLMediaElement.prototype.play;
const originalPause = dom.window.HTMLMediaElement.prototype.pause;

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

beforeEach(() => {
  dom.window.localStorage.clear();
  dom.window.document.documentElement.dataset.theme = "dark";
  delete dom.window.document.documentElement.dataset.cfxBackdrop;
  delete dom.window.document.documentElement.dataset.cfxSkin;
  delete dom.window.document.documentElement.dataset.cfxRadius;
  dom.window.document.documentElement.style.cssText = "";
});

afterEach(() => {
  cleanup();
  while (activeClients.length > 0) {
    activeClients.pop()?.clear();
  }
  globalThis.fetch = originalFetch;
  dom.window.matchMedia = originalMatchMedia;
  dom.window.HTMLMediaElement.prototype.play = originalPlay;
  dom.window.HTMLMediaElement.prototype.pause = originalPause;
});

describe("Workspace appearance theme helpers", () => {
  it("normalizes bounds, rejects unsafe remote media URLs, and resets cleanly in Safe Mode", () => {
    const unsafe = normalizeWorkspaceAppearance({
      mediaId: "x.png",
      mediaKind: "image",
      mediaUrl: "https://evil.example/bg.png",
      scrimOpacity: 250,
      mediaBlur: -5,
      surfaceOpacity: 10,
      skinStyle: "glass",
      bubbleRadius: "sharp",
    });
    assert.equal(unsafe.mediaUrl, null);
    assert.equal(unsafe.mediaKind, null);
    assert.equal(unsafe.scrimOpacity, 90);
    assert.equal(unsafe.mediaBlur, 0);
    assert.equal(unsafe.surfaceOpacity, 50);
    assert.equal(unsafe.skinStyle, "glass");
    assert.equal(unsafe.bubbleRadius, "sharp");

    const saved = saveWorkspaceAppearance({
      ...DEFAULT_WORKSPACE_APPEARANCE,
      mediaId: "abc12345.png",
      mediaKind: "image",
      mediaUrl: "/appearance/media/abc12345.png",
      mediaName: "wall.png",
      skinStyle: "bordered",
      bubbleRadius: "round",
      scrimOpacity: 40,
      mediaBlur: 6,
      surfaceOpacity: 76,
    });
    assert.equal(saved.mediaUrl, "/appearance/media/abc12345.png");
    assert.equal(dom.window.document.documentElement.dataset.cfxBackdrop, "active");
    assert.equal(dom.window.document.documentElement.dataset.cfxSkin, "bordered");
    assert.equal(dom.window.document.documentElement.dataset.cfxRadius, "round");
    assert.equal(dom.window.document.documentElement.style.getPropertyValue("--cfx-media-blur"), "6px");
    assert.equal(dom.window.document.documentElement.style.getPropertyValue("--cfx-surface-alpha"), "0.76");
    assert.equal(loadWorkspaceAppearance().mediaId, "abc12345.png");

    resetThemeSafeMode();
    assert.equal(dom.window.document.documentElement.dataset.cfxBackdrop, undefined);
    assert.equal(dom.window.document.documentElement.dataset.cfxSkin, undefined);
    assert.equal(dom.window.document.documentElement.dataset.cfxRadius, undefined);
    assert.equal(loadWorkspaceAppearance().mediaUrl, null);
  });
});

describe("WorkspaceBackdrop performance & playback guards", () => {
  it("renders nothing when no backdrop media is configured", () => {
    const view = render(React.createElement(WorkspaceBackdrop, { config: DEFAULT_WORKSPACE_APPEARANCE }));
    assert.equal(view.queryByTestId("workspace-backdrop"), null);
  });

  it("renders image backdrop with scrim and hides gracefully on broken media error", () => {
    const cfg: WorkspaceAppearanceConfig = {
      ...DEFAULT_WORKSPACE_APPEARANCE,
      mediaId: "hero0001.webp",
      mediaKind: "image",
      mediaUrl: "/appearance/media/hero0001.webp",
      mediaName: "hero.webp",
      mediaBlur: 4,
    };
    applyWorkspaceAppearance(cfg);
    const view = render(React.createElement(WorkspaceBackdrop, { config: cfg }));
    const img = view.getByTestId("workspace-backdrop-image") as HTMLImageElement;
    assert.equal(img.getAttribute("src"), "/appearance/media/hero0001.webp");
    assert.ok(view.getByTestId("workspace-backdrop-scrim"));

    fireEvent.error(img);
    assert.equal(view.queryByTestId("workspace-backdrop"), null);
  });

  it("pauses video backdrop automatically on window blur, low-power static mode, and reduced motion", async () => {
    let playCount = 0;
    let pauseCount = 0;
    dom.window.HTMLMediaElement.prototype.play = function () {
      playCount += 1;
      return Promise.resolve();
    };
    dom.window.HTMLMediaElement.prototype.pause = function () {
      pauseCount += 1;
    };
    dom.window.matchMedia = (() => ({
      matches: false,
      media: "(prefers-reduced-motion: reduce)",
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof dom.window.matchMedia;

    const cfg: WorkspaceAppearanceConfig = {
      ...DEFAULT_WORKSPACE_APPEARANCE,
      mediaId: "loop0001.mp4",
      mediaKind: "video",
      mediaUrl: "/appearance/media/loop0001.mp4",
      mediaName: "ambient.mp4",
      pauseVideoOnBlur: true,
      lowPowerStatic: false,
    };

    const view = render(React.createElement(WorkspaceBackdrop, { config: cfg }));
    const video = view.getByTestId("workspace-backdrop-video") as HTMLVideoElement;
    assert.equal(video.getAttribute("data-playback-state"), "playing");
    assert.ok(playCount >= 1);

    // Blurring the window must pause the video immediately.
    fireEvent(dom.window, new dom.window.Event("blur"));
    await waitFor(() => {
      assert.equal(video.getAttribute("data-playback-state"), "paused");
    });
    assert.ok(pauseCount >= 1);

    // Re-focusing resumes playback.
    fireEvent(dom.window, new dom.window.Event("focus"));
    await waitFor(() => {
      assert.equal(video.getAttribute("data-playback-state"), "playing");
    });

    // Low-power static mode forces pause even while focused.
    view.rerender(React.createElement(WorkspaceBackdrop, { config: { ...cfg, lowPowerStatic: true } }));
    await waitFor(() => {
      assert.equal(video.getAttribute("data-playback-state"), "paused");
    });
  });
});

describe("SettingsView appearance skin & backdrop UI", () => {
  it("switches skins, uploads & applies video backdrop, tunes sliders, deletes media, and resets in Safe Mode", async () => {
    const items: BackdropMediaEntry[] = [];
    let safeResetCalled = 0;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/appearance/media") && method === "GET") {
        return jsonRes({ items });
      }
      if (url.includes("/appearance/media") && method === "POST") {
        const entry: BackdropMediaEntry = {
          id: "vid12345.mp4",
          name: "neon-rain.mp4",
          kind: "video",
          mime: "video/mp4",
          size_bytes: 2048,
          url: "/appearance/media/vid12345.mp4",
          created_at: "2026-12-21T08:00:00Z",
        };
        items.unshift(entry);
        return jsonRes({ item: entry }, 201);
      }
      if (url.includes("/appearance/media/vid12345.mp4") && method === "DELETE") {
        const idx = items.findIndex((i) => i.id === "vid12345.mp4");
        if (idx >= 0) items.splice(idx, 1);
        return jsonRes({ deleted: "vid12345.mp4" });
      }
      if (url.includes("/settings")) {
        return jsonRes({
          settings: {
            antigravity_path: null,
            claude_path: null,
            codex_path: null,
            acp_path: null,
            mica_path: null,
          },
        });
      }
      if (url.includes("/system/network")) {
        return jsonRes({ hostname: "local", addresses: ["127.0.0.1"], preferred_ip: "127.0.0.1", port: 9527 });
      }
      if (url.includes("/federation/nodes")) {
        return jsonRes({ nodes: [], settings: { manual_peers: [], auto_discovery: true, has_secret: false } });
      }
      if (url.includes("/mica/status")) {
        return jsonRes({ available: false, running: false, panes: [] });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(SettingsView, {
          cliProbes: [],
          onSelectTheme: () => {},
          onResetThemeSafeMode: () => {
            safeResetCalled += 1;
            resetThemeSafeMode();
          },
        }),
      ),
    );

    // 1. Switch skin preset and bubble radius
    fireEvent.click(view.getByTestId("skin-style-glass"));
    fireEvent.click(view.getByTestId("skin-radius-sharp"));
    assert.equal(dom.window.document.documentElement.dataset.cfxSkin, "glass");
    assert.equal(dom.window.document.documentElement.dataset.cfxRadius, "sharp");

    // 2. Upload video backdrop
    const uploadInput = view.getByTestId("backdrop-upload-input") as HTMLInputElement;
    const fakeMp4 = new dom.window.File([new Uint8Array(32)], "neon-rain.mp4", { type: "video/mp4" });
    fireEvent.change(uploadInput, { target: { files: [fakeMp4] } });

    await waitFor(() => {
      assert.ok(view.getByTestId("backdrop-tuning-controls"));
      assert.ok(view.getByTestId("backdrop-media-item-vid12345.mp4"));
    });
    assert.equal(dom.window.document.documentElement.dataset.cfxBackdrop, "active");

    // 3. Tune sliders & video power switches
    fireEvent.change(view.getByTestId("backdrop-scrim-slider"), { target: { value: "36" } });
    fireEvent.change(view.getByTestId("backdrop-blur-slider"), { target: { value: "8" } });
    fireEvent.click(view.getByTestId("backdrop-low-power-toggle"));
    assert.equal(dom.window.document.documentElement.style.getPropertyValue("--cfx-scrim-alpha"), "0.36");
    assert.equal(dom.window.document.documentElement.style.getPropertyValue("--cfx-media-blur"), "8px");
    assert.equal(loadWorkspaceAppearance().lowPowerStatic, true);

    // 4. Deleting active media clears the backdrop cleanly
    fireEvent.click(view.getByTestId("backdrop-media-delete-vid12345.mp4"));
    await waitFor(() => {
      assert.ok(view.queryByTestId("backdrop-media-item-vid12345.mp4") === null);
      assert.ok(view.queryByTestId("backdrop-tuning-controls") === null);
    });
    assert.equal(dom.window.document.documentElement.dataset.cfxBackdrop, undefined);

    // 5. Safe Mode Reset restores skin & radius back to defaults
    fireEvent.click(view.getByTestId("settings-theme-safe-mode-btn"));
    assert.equal(safeResetCalled, 1);
    assert.equal(dom.window.document.documentElement.dataset.cfxSkin, undefined);
    assert.equal(dom.window.document.documentElement.dataset.cfxRadius, undefined);
  });
});
