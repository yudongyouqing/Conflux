import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  BackdropMediaEntry,
  ResolvedPluginBackdrop,
  ResolvedPluginSkin,
  WorkspaceAppearanceConfig,
} from "@conflux/shared";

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
  applyPluginBackdrop,
  applyPluginSkin,
  applyWorkspaceAppearance,
  clearActivePluginSkin,
  clearBackdropMedia,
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
const SKIN_CATALOG: ResolvedPluginSkin[] = [
  {
    id: "conflux.skin-pack:glass",
    skin_id: "glass",
    plugin_id: "conflux.skin-pack",
    plugin_scope: "global",
    label: "磨砂玻璃",
    style: "glass",
    bubble_radius: null,
    css: null,
    css_issues: [],
  },
  {
    id: "conflux.skin-pack:soft",
    skin_id: "soft",
    plugin_id: "conflux.skin-pack",
    plugin_scope: "global",
    label: "柔和圆润",
    style: "soft",
    bubble_radius: "round",
    css: null,
    css_issues: [],
  },
];

const BACKDROP_CATALOG: ResolvedPluginBackdrop[] = [
  {
    id: "conflux.backdrop-pack:dawn",
    backdrop_id: "dawn",
    plugin_id: "conflux.backdrop-pack",
    plugin_scope: "global",
    label: "黎明",
    kind: "image",
    mime: "image/svg+xml",
    asset_url: "/plugins/conflux.backdrop-pack/assets/backdrops/dawn.svg",
    fit: "cover",
    scrim_opacity: 62,
    media_blur: 0,
  },
];

describe("SettingsView appearance skin & backdrop UI", () => {
  it("switches catalog skins (with radius presets), applies plugin backdrops, uploads video media, deletes media, and resets in Safe Mode", async () => {
    const items: BackdropMediaEntry[] = [];
    let safeResetCalled = 0;
    const appliedSkins: Array<ResolvedPluginSkin | null> = [];
    const appliedBackdrops: Array<ResolvedPluginBackdrop | null> = [];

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
          pluginSkins: SKIN_CATALOG,
          pluginBackdrops: BACKDROP_CATALOG,
          activePluginSkinId: null,
          onSelectPluginSkin: (skin) => {
            appliedSkins.push(skin);
            if (skin) applyPluginSkin(skin);
            else clearActivePluginSkin();
          },
          onApplyPluginBackdrop: (backdrop) => {
            appliedBackdrops.push(backdrop);
            if (backdrop) applyPluginBackdrop(backdrop);
            else clearBackdropMedia();
          },
          onOpenPluginMarket: () => {},
          onResetThemeSafeMode: () => {
            safeResetCalled += 1;
            resetThemeSafeMode();
          },
        }),
      ),
    );

    // 1. 插件皮肤：默认与皮肤包贡献的皮肤（磨砂玻璃 / 柔和圆润）。
    fireEvent.click(view.getByTestId("skin-style-default"));
    assert.equal(dom.window.document.documentElement.dataset.cfxSkin, undefined);
    fireEvent.click(view.getByTestId("skin-style-glass"));
    await waitFor(() => {
      assert.equal(dom.window.document.documentElement.dataset.cfxSkin, "glass");
    });
    assert.equal(appliedSkins.at(-1)?.skin_id, "glass");

    // 带圆角预设的皮肤：柔和圆润自带「圆润」气泡预设。
    fireEvent.click(view.getByTestId("skin-style-soft"));
    await waitFor(() => {
      assert.equal(dom.window.document.documentElement.dataset.cfxSkin, "soft");
      assert.equal(dom.window.document.documentElement.dataset.cfxRadius, "round");
    });

    // 圆角仍可独立调整。
    fireEvent.click(view.getByTestId("skin-radius-sharp"));
    assert.equal(dom.window.document.documentElement.dataset.cfxRadius, "sharp");

    // 2. 插件背景（预装背景包）：点击即成为当前背景，走 /plugins 资产路由。
    fireEvent.click(view.getByTestId("plugin-backdrop-item-dawn"));
    await waitFor(() => {
      assert.equal(
        loadWorkspaceAppearance().mediaUrl,
        "/plugins/conflux.backdrop-pack/assets/backdrops/dawn.svg",
      );
    });
    assert.equal(dom.window.document.documentElement.dataset.cfxBackdrop, "active");
    assert.equal(appliedBackdrops.at(-1)?.backdrop_id, "dawn");

    // 3. Upload video backdrop（本地上传与插件背景互不干扰）。
    const uploadInput = view.getByTestId("backdrop-upload-input") as HTMLInputElement;
    const fakeMp4 = new dom.window.File([new Uint8Array(32)], "neon-rain.mp4", { type: "video/mp4" });
    fireEvent.change(uploadInput, { target: { files: [fakeMp4] } });

    await waitFor(() => {
      assert.ok(view.getByTestId("backdrop-tuning-controls"));
      assert.ok(view.getByTestId("backdrop-media-item-vid12345.mp4"));
    });
    assert.equal(dom.window.document.documentElement.dataset.cfxBackdrop, "active");

    // 4. Tune sliders & video power switches
    fireEvent.change(view.getByTestId("backdrop-scrim-slider"), { target: { value: "36" } });
    fireEvent.change(view.getByTestId("backdrop-blur-slider"), { target: { value: "8" } });
    fireEvent.click(view.getByTestId("backdrop-low-power-toggle"));
    assert.equal(dom.window.document.documentElement.style.getPropertyValue("--cfx-scrim-alpha"), "0.36");
    assert.equal(dom.window.document.documentElement.style.getPropertyValue("--cfx-media-blur"), "8px");
    assert.equal(loadWorkspaceAppearance().lowPowerStatic, true);

    // 5. Deleting active media clears the backdrop cleanly
    fireEvent.click(view.getByTestId("backdrop-media-delete-vid12345.mp4"));
    await waitFor(() => {
      assert.ok(view.queryByTestId("backdrop-media-item-vid12345.mp4") === null);
      assert.ok(view.queryByTestId("backdrop-tuning-controls") === null);
    });
    assert.equal(dom.window.document.documentElement.dataset.cfxBackdrop, undefined);

    // 6. Safe Mode Reset restores skin & radius back to defaults
    fireEvent.click(view.getByTestId("settings-theme-safe-mode-btn"));
    assert.equal(safeResetCalled, 1);
    assert.equal(dom.window.document.documentElement.dataset.cfxSkin, undefined);
    assert.equal(dom.window.document.documentElement.dataset.cfxRadius, undefined);
  });

  it("shows restrained empty hints with marketplace links when appearance packs are absent", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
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
      if (url.includes("/appearance/media")) {
        return jsonRes({ items: [] });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(SettingsView, {
          cliProbes: [],
          onSelectTheme: () => {},
          onOpenPluginMarket: () => {},
        }),
      ),
    );

    await waitFor(() => {
      // 主题 / 皮肤 / 背景三处空态提示 + 一键打开插件市场。
      assert.ok(view.getByTestId("theme-market-link"));
      assert.ok(view.getByTestId("skin-market-link"));
      assert.ok(view.getByTestId("backdrop-market-link"));
      assert.ok(view.getByTestId("theme-preset-暗黑（默认）"), "基线默认主题始终可用");
      assert.ok(view.getByTestId("skin-style-default"), "默认皮肤始终可用");
    });
    assert.equal(view.queryByTestId("plugin-backdrops-grid"), null);
  });
});
