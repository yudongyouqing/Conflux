import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  PluginInventoryResponse,
  PluginMarketplaceEntry,
  ResolvedPluginBackdrop,
  ResolvedPluginSkin,
  ResolvedPluginTheme,
} from "@conflux/shared";

const dom = new JSDOM("<!doctype html><html><head></head><body><div id=\"root\"></div></body></html>", {
  url: "http://localhost:3121/",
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
const {
  ACTIVE_PLUGIN_THEME_KEY,
  BOOT_THEME_KEY,
  PLUGIN_THEME_CSS_ID,
  applyPluginTheme,
  getActivePluginThemeId,
  resetThemeSafeMode,
  setActiveCustomTheme,
} = await import("../src/theme.ts");
const { PluginsView } = await import("../src/components/PluginsView.tsx");
const { ActivityRail } = await import("../src/components/ActivityRail.tsx");

const originalFetch = globalThis.fetch;

const THEME_COLORS = {
  ink: "#c8d3f5",
  rail: "#161826",
  paper: "#1b1d2b",
  surface: "#232637",
  elev: "#2a2d42",
  line: "#2e3247",
  lineStrong: "#444a67",
  accent: "#7aa2f7",
  accentDeep: "#5d7fd6",
  accentSoft: "#2b3a5e",
  success: "#9ece6a",
  successSoft: "#243324",
  warning: "#e0af68",
  warningSoft: "#362e1c",
  danger: "#f7768e",
  dangerSoft: "#3d2430",
  info: "#7dcfff",
  infoSoft: "#1f3145",
  neutral: "#8b93bb",
  neutralSoft: "#262b3d",
};

function withQueryClient(node: React.ReactElement) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0 } },
  });
  return React.createElement(QueryClientProvider, { client: qc }, node);
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

beforeEach(() => {
  dom.window.localStorage.clear();
  document.documentElement.dataset.theme = "dark";
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

describe("Plugin theme engine", () => {
  it("applyPluginTheme sets the full Theme Kit CSS variables and mounts sanitized plugin CSS", () => {
    const theme = {
      id: "user.accent-mint:mint",
      appearance: "dark" as const,
      colors: THEME_COLORS,
      css: "::-webkit-scrollbar { width: 10px; }",
    };
    applyPluginTheme(theme);

    const root = document.documentElement;
    assert.equal(root.style.getPropertyValue("--tk-ink"), "200 211 245");
    assert.equal(root.style.getPropertyValue("--tk-paper"), "27 29 43");
    assert.equal(root.style.getPropertyValue("--tk-accent"), "122 162 247");
    assert.equal(root.style.getPropertyValue("--tk-accent-soft"), "43 58 94");
    // 语义色与底面分类同样整套落地（套件契约 20 键）。
    assert.equal(root.style.getPropertyValue("--tk-rail"), "22 24 38");
    assert.equal(root.style.getPropertyValue("--tk-elev"), "42 45 66");
    assert.equal(root.style.getPropertyValue("--tk-success"), "158 206 106");
    assert.equal(root.style.getPropertyValue("--tk-danger-soft"), "61 36 48");
    assert.equal(root.style.getPropertyValue("--tk-info"), "125 207 255");
    assert.equal(root.style.getPropertyValue("--tk-neutral-soft"), "38 43 61");
    assert.equal(root.dataset.theme, "dark");

    const styleEl = document.getElementById(PLUGIN_THEME_CSS_ID);
    assert.ok(styleEl);
    assert.equal(styleEl.getAttribute("data-conflux-plugin-theme"), "user.accent-mint:mint");
    assert.ok(styleEl.textContent?.includes("scrollbar"));

    assert.equal(getActivePluginThemeId(), "user.accent-mint:mint");
    const boot = JSON.parse(dom.window.localStorage.getItem(BOOT_THEME_KEY) ?? "{}") as {
      mode: string;
      bg: string;
    };
    assert.equal(boot.mode, "dark");
    assert.equal(boot.bg, "#1b1d2b");
  });

  it("switching back to a built-in theme unmounts the plugin style tag", () => {
    applyPluginTheme({
      id: "user.accent-mint:mint",
      appearance: "dark",
      colors: THEME_COLORS,
      css: "a { color: red; }",
    });
    assert.ok(document.getElementById(PLUGIN_THEME_CSS_ID));

    setActiveCustomTheme("浅色");
    assert.equal(document.getElementById(PLUGIN_THEME_CSS_ID), null);
    assert.equal(getActivePluginThemeId(), null);
    assert.equal(dom.window.localStorage.getItem(ACTIVE_PLUGIN_THEME_KEY), null);
  });

  it("resetThemeSafeMode immediately clears plugin CSS and restores the default theme", () => {
    applyPluginTheme({
      id: "conflux.theme-tokyo-night:tokyo-night-storm",
      appearance: "dark",
      colors: THEME_COLORS,
      css: "body { overflow: hidden; }",
    });
    setActiveCustomTheme("汇流蓝");
    applyPluginTheme({
      id: "conflux.theme-tokyo-night:tokyo-night-storm",
      appearance: "dark",
      colors: THEME_COLORS,
      css: "body { overflow: hidden; }",
    });
    assert.ok(document.getElementById(PLUGIN_THEME_CSS_ID));

    resetThemeSafeMode();
    assert.equal(document.getElementById(PLUGIN_THEME_CSS_ID), null);
    assert.equal(getActivePluginThemeId(), null);
    assert.equal(dom.window.localStorage.getItem("conflux.active-custom-theme"), null);
    assert.equal(document.documentElement.dataset.theme, "dark");
    assert.equal(document.documentElement.style.getPropertyValue("--tk-ink"), "");
  });
});

describe("Plugins Manager UI", () => {
  it("ActivityRail exposes dedicated Plugins screen button", () => {
    const screens: string[] = [];
    const view = render(
      React.createElement(ActivityRail, {
        screen: "plugins",
        activeCallCount: 0,
        sidebarCollapsed: false,
        onSelectScreen: (s) => screens.push(s),
        onOpenHistory: () => {},
        onOpenConnect: () => {},
        onToggleSidebar: () => {},
      }),
    );
    fireEvent.click(view.getByTestId("rail-plugins-btn"));
    assert.deepEqual(screens, ["plugins"]);
  });

  it("lists scopes with badges, filters, applies themes, toggles, live-edits, saves, and deletes", async () => {
    const mintTheme: ResolvedPluginTheme = {
      id: "user.accent-mint:mint",
      theme_id: "mint",
      plugin_id: "user.accent-mint",
      plugin_scope: "global",
      label: "薄荷",
      appearance: "dark",
      colors: THEME_COLORS,
      css: "a { color: #34d399; }",
      css_issues: [],
    };
    const inventory: PluginInventoryResponse = {
      scanned_at: "2026-12-15T00:00:00Z",
      plugins: [
        {
          id: "conflux.theme-tokyo-night",
          name: "Tokyo Night Storm",
          version: "1.0.0",
          description: "内置深色主题",
          author: "Conflux",
          kind: "declarative",
          category: "theme",
          scope: "builtin",
          project_id: null,
          project_name: null,
          dir: "",
          manifest_path: "",
          main: null,
          enabled: true,
          valid: true,
          issues: [],
          theme_count: 1,
          skin_count: 0,
          backdrop_count: 0,
          preinstalled: false,
          tool_count: 0,
          settings_count: 0,
          permissions: [],
          trusted: true,
          trust_required: false,
          last_error: null,
          writable: false,
        },
        {
          id: "user.accent-mint",
          name: "薄荷",
          version: "0.2.0",
          description: "用户创建的主题插件",
          author: "Conflux 用户",
          kind: "declarative",
          category: "theme",
          scope: "global",
          project_id: null,
          project_name: null,
          dir: "C:\\Users\\u\\.muiltchat\\plugins\\user.accent-mint",
          manifest_path: "C:\\Users\\u\\.muiltchat\\plugins\\user.accent-mint\\conflux-plugin.json",
          main: null,
          enabled: true,
          valid: true,
          issues: [],
          theme_count: 1,
          skin_count: 0,
          backdrop_count: 0,
          preinstalled: false,
          tool_count: 0,
          settings_count: 0,
          permissions: [],
          trusted: true,
          trust_required: false,
          last_error: null,
          writable: true,
        },
        {
          id: "conflux.skin-pack",
          name: "Conflux 皮肤包",
          version: "1.0.0",
          description: "出厂会话皮肤",
          author: "Conflux",
          kind: "declarative",
          category: "skin",
          scope: "global",
          project_id: null,
          project_name: null,
          dir: "C:\\Users\\u\\.muiltchat\\plugins\\conflux.skin-pack",
          manifest_path: "C:\\Users\\u\\.muiltchat\\plugins\\conflux.skin-pack\\conflux-plugin.json",
          main: null,
          enabled: true,
          valid: true,
          issues: [],
          theme_count: 0,
          skin_count: 3,
          backdrop_count: 0,
          preinstalled: true,
          tool_count: 0,
          settings_count: 0,
          permissions: ["appearance:skins"],
          trusted: true,
          trust_required: false,
          last_error: null,
          writable: true,
        },
        {
          id: "conflux.backdrop-pack",
          name: "Conflux 背景包",
          version: "1.0.0",
          description: "出厂工作区背景",
          author: "Conflux",
          kind: "declarative",
          category: "backdrop",
          scope: "global",
          project_id: null,
          project_name: null,
          dir: "C:\\Users\\u\\.muiltchat\\plugins\\conflux.backdrop-pack",
          manifest_path: "C:\\Users\\u\\.muiltchat\\plugins\\conflux.backdrop-pack\\conflux-plugin.json",
          main: null,
          enabled: true,
          valid: true,
          issues: [],
          theme_count: 0,
          skin_count: 0,
          backdrop_count: 3,
          preinstalled: true,
          tool_count: 0,
          settings_count: 0,
          permissions: ["appearance:backdrops"],
          trusted: true,
          trust_required: false,
          last_error: null,
          writable: true,
        },
        {
          id: "broken.plugin",
          name: "broken.plugin",
          version: "0.0.0",
          description: null,
          author: null,
          kind: "declarative",
          category: "general",
          scope: "global",
          project_id: null,
          project_name: null,
          dir: "C:\\Users\\u\\.muiltchat\\plugins\\broken.plugin",
          manifest_path: "C:\\Users\\u\\.muiltchat\\plugins\\broken.plugin\\conflux-plugin.json",
          main: null,
          enabled: true,
          valid: false,
          issues: [{ code: "MANIFEST_PARSE", message: "conflux-plugin.json 不是合法 JSON" }],
          theme_count: 0,
          skin_count: 0,
          backdrop_count: 0,
          preinstalled: false,
          tool_count: 0,
          settings_count: 0,
          permissions: [],
          trusted: true,
          trust_required: false,
          last_error: null,
          writable: false,
        },
      ],
      themes: [
        {
          id: "conflux.theme-tokyo-night:tokyo-night-storm",
          theme_id: "tokyo-night-storm",
          plugin_id: "conflux.theme-tokyo-night",
          plugin_scope: "builtin",
          label: "Tokyo Night Storm",
          appearance: "dark",
          colors: THEME_COLORS,
          css: "::-webkit-scrollbar { width: 10px; }",
          css_issues: [],
        },
        mintTheme,
      ],
      skins: [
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
      ],
      backdrops: [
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
      ],
    };

    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const applied: Array<ResolvedPluginTheme | null> = [];
    const appliedSkins: Array<ResolvedPluginSkin | null> = [];
    const appliedBackdrops: Array<ResolvedPluginBackdrop | null> = [];
    let safeModeResets = 0;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, body });

      if (url.endsWith("/plugins") && method === "GET") return jsonRes(inventory);
      if (url.endsWith("/plugins/rescan")) return jsonRes(inventory);
      if (url.endsWith("/plugins/marketplace") && method === "GET") {
        return jsonRes({ entries: [], listed_at: "2026-12-15T00:00:00Z" });
      }
      if (url.includes("/toggle") && method === "POST") {
        return jsonRes({ plugin: { ...inventory.plugins[0], enabled: body.enabled } });
      }
      if (url.endsWith("/plugins/themes/create") && method === "POST") {
        return jsonRes({ plugin: inventory.plugins[1], theme: mintTheme });
      }
      if (url.includes("/theme") && method === "PUT") {
        return jsonRes({
          theme: { ...mintTheme, colors: body.colors ?? mintTheme.colors, css: body.css ?? mintTheme.css },
        });
      }
      if (/\/plugins\/[^/]+$/.test(url) && method === "DELETE") {
        return jsonRes({ deleted: "C:\\Users\\u\\.muiltchat\\plugins\\user.accent-mint" });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(PluginsView, {
          onApplyPluginTheme: (t) => applied.push(t),
          onApplyPluginSkin: (skin) => appliedSkins.push(skin),
          onApplyPluginBackdrop: (backdrop) => appliedBackdrops.push(backdrop),
          onResetThemeSafeMode: () => {
            safeModeResets += 1;
          },
          activePluginThemeId: null,
          activePluginSkinId: null,
        }),
      ),
    );

    // Initial listing with scope/error badges in the list rows.
    await waitFor(() => {
      assert.ok(view.getByTestId("plugin-row-conflux.theme-tokyo-night"));
      assert.ok(view.getByTestId("plugin-row-user.accent-mint"));
      assert.ok(view.getByTestId("plugin-row-broken.plugin"));
    });

    // Selecting the builtin plugin exposes its contributed theme for applying.
    fireEvent.click(view.getByTestId("plugin-row-conflux.theme-tokyo-night"));
    fireEvent.click(view.getByTestId("plugin-theme-apply-tokyo-night-storm"));
    assert.equal(applied.length, 1);
    assert.equal(applied[0]?.id, "conflux.theme-tokyo-night:tokyo-night-storm");

    // 预装皮肤包：详情里能直接应用其皮肤（磨砂玻璃）。
    fireEvent.click(view.getByTestId("plugin-row-conflux.skin-pack"));
    await waitFor(() => {
      assert.ok(view.getByTestId("plugin-skins"));
      assert.ok(view.getByTestId("plugin-skin-apply-glass"));
      assert.match(view.getByTestId("plugin-skin-card-glass").textContent ?? "", /磨砂玻璃/);
    });
    fireEvent.click(view.getByTestId("plugin-skin-apply-glass"));
    assert.equal(appliedSkins.at(-1)?.skin_id, "glass");

    // 预装背景包：详情里能直接应用其背景（黎明）。
    fireEvent.click(view.getByTestId("plugin-row-conflux.backdrop-pack"));
    await waitFor(() => {
      assert.ok(view.getByTestId("plugin-backdrops"));
      assert.ok(view.getByTestId("plugin-backdrop-apply-dawn"));
    });
    fireEvent.click(view.getByTestId("plugin-backdrop-apply-dawn"));
    assert.equal(appliedBackdrops.at(-1)?.backdrop_id, "dawn");

    // Selecting the malformed plugin surfaces its non-fatal validation issues.
    fireEvent.click(view.getByTestId("plugin-row-broken.plugin"));
    await waitFor(() => {
      assert.ok(view.getByText("清单异常"));
      assert.ok(view.getByTestId("plugin-issues"));
      assert.ok(view.getByText(/MANIFEST_PARSE/));
    });

    // Scope filter narrows the list.
    fireEvent.click(view.getByTestId("plugins-filter-scope-global"));
    assert.ok(view.getByTestId("plugin-row-user.accent-mint"));
    assert.equal(view.queryByTestId("plugin-row-conflux.theme-tokyo-night"), null);

    // Search narrows further.
    fireEvent.change(view.getByTestId("plugins-search-input"), { target: { value: "薄荷" } });
    assert.ok(view.getByTestId("plugin-row-user.accent-mint"));
    assert.equal(view.queryByTestId("plugin-row-broken.plugin"), null);
    fireEvent.change(view.getByTestId("plugins-search-input"), { target: { value: "" } });

    // Select the writable user plugin and live-edit its palette.
    fireEvent.click(view.getByTestId("plugin-row-user.accent-mint"));
    await waitFor(() => {
      assert.ok(view.getByTestId("plugin-theme-editor"));
      assert.ok(view.getByTestId("plugin-css-editor"));
    });
    // 套件编辑器按分类分组，语义色键也在编辑范围内。
    assert.ok(view.getByText("语义色（危险）"));
    fireEvent.change(view.getByTestId("plugin-color-danger"), { target: { value: "#ff4d6d" } });
    assert.equal(document.documentElement.style.getPropertyValue("--tk-danger"), "255 77 109");
    fireEvent.change(view.getByTestId("plugin-color-accent"), { target: { value: "#ff0055" } });
    assert.equal(document.documentElement.style.getPropertyValue("--tk-accent"), "255 0 85");
    fireEvent.change(view.getByTestId("plugin-css-editor"), { target: { value: "b { margin: 0; }" } });
    assert.ok(document.getElementById(PLUGIN_THEME_CSS_ID)?.textContent?.includes("margin"));

    // Save writes palette + css back through the update endpoint.
    fireEvent.click(view.getByTestId("plugin-theme-save-btn"));
    await waitFor(() => {
      const put = calls.find(
        (c) => c.method === "PUT" && c.url.includes("/plugins/user.accent-mint/theme"),
      );
      assert.ok(put);
      assert.equal((put.body as { colors?: { accent?: string } }).colors?.accent, "#ff0055");
      assert.equal((put.body as { css?: string }).css, "b { margin: 0; }");
    });

    // Toggle enable/disable.
    fireEvent.click(view.getByTestId("plugin-toggle-user.accent-mint"));
    await waitFor(() => {
      assert.ok(
        calls.some(
          (c) =>
            c.method === "POST" &&
            c.url.endsWith("/plugins/user.accent-mint/toggle") &&
            (c.body as { enabled?: boolean; scope?: string }).enabled === false &&
            (c.body as { scope?: string }).scope === "global",
        ),
      );
    });

    // Safe Mode Reset delegates to the host handler.
    fireEvent.click(view.getByTestId("plugin-safe-mode-btn"));
    assert.equal(safeModeResets, 1);

    // Two-step delete confirmation for the user plugin (scope-selected so
    // same-id plugins in other scopes are never the target).
    fireEvent.click(view.getByTestId("plugin-delete-btn-user.accent-mint"));
    fireEvent.click(view.getByTestId("plugin-confirm-delete-btn-user.accent-mint"));
    await waitFor(() => {
      assert.ok(
        calls.some(
          (c) =>
            c.method === "DELETE" &&
            c.url.split("?")[0].endsWith("/plugins/user.accent-mint") &&
            c.url.includes("scope=global"),
        ),
      );
    });
  });

  it("filters plugins by category pills with counts and badges each row and detail header", async () => {
    const inventory: PluginInventoryResponse = {
      scanned_at: "2026-12-15T00:00:00Z",
      plugins: [
        {
          id: "conflux.theme-tokyo-night",
          name: "Tokyo Night Storm",
          version: "1.0.0",
          description: "内置深色主题",
          author: "Conflux",
          kind: "declarative",
          category: "theme",
          scope: "builtin",
          project_id: null,
          project_name: null,
          dir: "",
          manifest_path: "",
          main: null,
          enabled: true,
          valid: true,
          issues: [],
          theme_count: 1,
          skin_count: 0,
          backdrop_count: 0,
          preinstalled: false,
          tool_count: 0,
          settings_count: 0,
          permissions: [],
          trusted: true,
          trust_required: false,
          last_error: null,
          writable: false,
        },
        {
          id: "conflux.github",
          name: "GitHub 工具",
          version: "1.0.0",
          description: "工具与集成插件",
          author: "Conflux",
          kind: "executable",
          category: "tool",
          scope: "builtin",
          project_id: null,
          project_name: null,
          dir: "",
          manifest_path: "",
          main: "index.mjs",
          enabled: true,
          valid: true,
          issues: [],
          theme_count: 0,
          skin_count: 0,
          backdrop_count: 0,
          preinstalled: false,
          tool_count: 2,
          settings_count: 3,
          permissions: [],
          trusted: true,
          trust_required: false,
          last_error: null,
          writable: false,
        },
        {
          id: "broken.plugin",
          name: "broken.plugin",
          version: "0.0.0",
          description: null,
          author: null,
          kind: "declarative",
          category: "general",
          scope: "global",
          project_id: null,
          project_name: null,
          dir: "C:\\Users\\u\\.muiltchat\\plugins\\broken.plugin",
          manifest_path: "C:\\Users\\u\\.muiltchat\\plugins\\broken.plugin\\conflux-plugin.json",
          main: null,
          enabled: true,
          valid: false,
          issues: [{ code: "MANIFEST_PARSE", message: "conflux-plugin.json 不是合法 JSON" }],
          theme_count: 0,
          skin_count: 0,
          backdrop_count: 0,
          preinstalled: false,
          tool_count: 0,
          settings_count: 0,
          permissions: [],
          trusted: true,
          trust_required: false,
          last_error: null,
          writable: false,
        },
      ],
      themes: [],
      skins: [],
      backdrops: [],
    };

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      if (url.endsWith("/plugins") && method === "GET") return jsonRes(inventory);
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(PluginsView, {
          onApplyPluginTheme: () => {},
          onResetThemeSafeMode: () => {},
          activePluginThemeId: null,
        }),
      ),
    );

    await waitFor(() => {
      assert.ok(view.getByTestId("plugin-row-conflux.theme-tokyo-night"));
      assert.ok(view.getByTestId("plugin-row-conflux.github"));
      assert.ok(view.getByTestId("plugin-row-broken.plugin"));
    });

    // Category pills carry per-category counts.
    assert.match(view.getByTestId("plugins-filter-category-all").textContent ?? "", /3/);
    assert.match(view.getByTestId("plugins-filter-category-theme").textContent ?? "", /主题包/);
    assert.match(view.getByTestId("plugins-filter-category-theme").textContent ?? "", /1/);
    assert.match(view.getByTestId("plugins-filter-category-skin").textContent ?? "", /皮肤包/);
    assert.match(view.getByTestId("plugins-filter-category-backdrop").textContent ?? "", /背景包/);
    assert.match(view.getByTestId("plugins-filter-category-tool").textContent ?? "", /工具与集成/);
    assert.match(view.getByTestId("plugins-filter-category-view").textContent ?? "", /面板与命令/);
    assert.match(view.getByTestId("plugins-filter-category-automation").textContent ?? "", /自动化与 Hook/);
    assert.match(view.getByTestId("plugins-filter-category-general").textContent ?? "", /通用/);
    assert.match(view.getByTestId("plugins-filter-category-general").textContent ?? "", /1/);

    // Theme filter narrows the list to the theme plugin.
    fireEvent.click(view.getByTestId("plugins-filter-category-theme"));
    assert.ok(view.getByTestId("plugin-row-conflux.theme-tokyo-night"));
    assert.equal(view.queryByTestId("plugin-row-conflux.github"), null);
    assert.equal(view.queryByTestId("plugin-row-broken.plugin"), null);

    // The tool filter shows the github plugin with its category badge.
    fireEvent.click(view.getByTestId("plugins-filter-category-tool"));
    await waitFor(() => {
      assert.ok(view.getByTestId("plugin-category-badge-conflux.github"));
    });
    assert.match(
      view.getByTestId("plugin-category-badge-conflux.github").textContent ?? "",
      /工具与集成/,
    );
    assert.equal(view.queryByTestId("plugin-row-conflux.theme-tokyo-night"), null);

    // The general filter keeps only the broken plugin.
    fireEvent.click(view.getByTestId("plugins-filter-category-general"));
    assert.ok(view.getByTestId("plugin-row-broken.plugin"));
    assert.equal(view.queryByTestId("plugin-row-conflux.github"), null);

    // "全部" restores the full list.
    fireEvent.click(view.getByTestId("plugins-filter-category-all"));
    assert.ok(view.getByTestId("plugin-row-conflux.theme-tokyo-night"));
    assert.ok(view.getByTestId("plugin-row-conflux.github"));
    assert.ok(view.getByTestId("plugin-row-broken.plugin"));
  });

  it("shows the trust gate for untrusted project executables and reload for executable plugins", async () => {
    const inventory: PluginInventoryResponse = {
      scanned_at: "2026-12-15T00:00:00Z",
      plugins: [
        {
          id: "team.toolbelt",
          name: "团队工具集",
          version: "1.2.0",
          description: "项目本地可执行插件",
          author: null,
          kind: "executable",
          category: "tool",
          scope: "project",
          project_id: 3,
          project_name: "demo-repo",
          dir: "C:\\code\\demo\\.conflux\\plugins\\team.toolbelt",
          manifest_path: "C:\\code\\demo\\.conflux\\plugins\\team.toolbelt\\conflux-plugin.json",
          main: "index.mjs",
          enabled: true,
          valid: true,
          issues: [],
          theme_count: 0,
          skin_count: 0,
          backdrop_count: 0,
          preinstalled: false,
          tool_count: 2,
          settings_count: 0,
          permissions: ["network:https://api.github.com"],
          env_fallbacks: [],
          tools: [
            { name: "team.toolbelt.echo", title: "Echo", risk_level: "read" },
            { name: "team.toolbelt.deploy", title: "Deploy", risk_level: "write" },
          ],
          views: [],
          trusted: false,
          trust_required: true,
          last_error: null,
          writable: false,
        },
      ],
      themes: [],
      skins: [],
      backdrops: [],
    };
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    let trusted = false;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, body });
      if (url.endsWith("/plugins") && method === "GET") {
        return jsonRes({
          ...inventory,
          plugins: inventory.plugins.map((p) => ({ ...p, trusted })),
        });
      }
      if (url.includes("/trust") && method === "POST") {
        trusted = body.trusted === true;
        return jsonRes({
          plugin: {
            ...inventory.plugins[0],
            trusted,
            last_error: null,
          },
        });
      }
      if (url.includes("/reload") && method === "POST") {
        return jsonRes({
          plugin: inventory.plugins[0],
          reloaded: true,
          registered_tools: ["team.toolbelt.echo"],
        });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(PluginsView, {
          onApplyPluginTheme: () => {},
          onResetThemeSafeMode: () => {},
        }),
      ),
    );

    await waitFor(() => {
      assert.ok(view.getByTestId("plugin-row-team.toolbelt"));
    });
    fireEvent.click(view.getByTestId("plugin-row-team.toolbelt"));

    // Untrusted badge + gate explanation are visible before trusting.
    await waitFor(() => {
      assert.ok(view.getByTestId("plugin-untrusted-badge-team.toolbelt"));
      assert.ok(view.getByTestId("plugin-trust-gate"));
      assert.ok(view.getByText(/未信任的项目插件/));
    });

    // Reload is blocked while the plugin is untrusted.
    assert.equal((view.getByTestId("plugin-reload-btn") as HTMLButtonElement).disabled, true);

    // Trusting opens the disclosure modal; confirming posts to /trust with { trusted: true }.
    fireEvent.click(view.getByTestId("plugin-trust-btn"));
    await waitFor(() => {
      assert.ok(view.getByTestId("plugin-trust-modal"));
    });
    fireEvent.click(view.getByTestId("plugin-trust-confirm"));
    await waitFor(() => {
      const trust = calls.find((c) => c.method === "POST" && c.url.endsWith("/team.toolbelt/trust"));
      assert.ok(trust);
      assert.deepEqual((trust.body as { trusted?: boolean }).trusted, true);
    });
    await waitFor(() => {
      assert.equal(view.queryByTestId("plugin-trust-modal"), null);
    });

    // Hot reload button posts to /reload for executable plugins (enabled
    // once the refreshed inventory reports the plugin as trusted).
    await waitFor(() => {
      assert.equal((view.getByTestId("plugin-reload-btn") as HTMLButtonElement).disabled, false);
    });
    fireEvent.click(view.getByTestId("plugin-reload-btn"));
    await waitFor(() => {
      const reload = calls.find((c) => c.method === "POST" && c.url.endsWith("/team.toolbelt/reload"));
      assert.ok(reload);
    });
  });

  it("trust modal discloses permissions, env fallbacks, tool risks and web-component scripts; cancel never trusts", async () => {
    const inventory: PluginInventoryResponse = {
      scanned_at: "2026-12-15T00:00:00Z",
      plugins: [
        {
          id: "team.toolbelt",
          name: "团队工具集",
          version: "1.2.0",
          description: "项目本地可执行插件",
          author: null,
          kind: "executable",
          category: "tool",
          scope: "project",
          project_id: 3,
          project_name: "demo-repo",
          dir: "C:\\code\\demo\\.conflux\\plugins\\team.toolbelt",
          manifest_path: "C:\\code\\demo\\.conflux\\plugins\\team.toolbelt\\conflux-plugin.json",
          main: "index.mjs",
          enabled: true,
          valid: true,
          issues: [],
          theme_count: 0,
          skin_count: 0,
          backdrop_count: 0,
          preinstalled: false,
          tool_count: 2,
          settings_count: 0,
          permissions: ["network:https://api.github.com", "secrets:read", "workspace:git-remote"],
          env_fallbacks: ["GITHUB_TOKEN"],
          tools: [
            { name: "team.toolbelt.echo", title: "Echo", risk_level: "read" },
            { name: "team.toolbelt.wipe", title: "Wipe", risk_level: "destructive" },
          ],
          views: [
            { id: "board", title: "看板", renderer: "web-component", ui_file: "ui.js" },
            { id: "summary", title: "摘要", renderer: "declarative", ui_file: null },
          ],
          trusted: false,
          trust_required: true,
          last_error: null,
          writable: false,
        },
      ],
      themes: [],
      skins: [],
      backdrops: [],
    };
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    let trusted = false;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, body });
      if (url.endsWith("/plugins") && method === "GET") {
        return jsonRes({
          ...inventory,
          plugins: inventory.plugins.map((p) => ({ ...p, trusted })),
        });
      }
      if (url.includes("/trust") && method === "POST") {
        trusted = body.trusted === true;
        return jsonRes({ plugin: { ...inventory.plugins[0], trusted } });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(PluginsView, {
          onApplyPluginTheme: () => {},
          onResetThemeSafeMode: () => {},
        }),
      ),
    );

    await waitFor(() => {
      assert.ok(view.getByTestId("plugin-row-team.toolbelt"));
    });
    fireEvent.click(view.getByTestId("plugin-row-team.toolbelt"));

    // The trust button opens the disclosure modal instead of trusting directly.
    fireEvent.click(view.getByTestId("plugin-trust-btn"));
    await waitFor(() => {
      assert.ok(view.getByTestId("plugin-trust-modal"));
    });

    // Identity + plain-language boundary notice.
    assert.match(view.getByTestId("plugin-trust-modal").textContent ?? "", /团队工具集/);
    assert.match(view.getByTestId("plugin-trust-modal").textContent ?? "", /demo-repo/);
    assert.match(view.getByTestId("plugin-trust-notice").textContent ?? "", /本机/);
    assert.match(view.getByTestId("plugin-trust-notice").textContent ?? "", /完全访问/);

    // Declared permissions incl. network: prefixes and secrets:read.
    const permText = view.getByTestId("plugin-trust-permissions").textContent ?? "";
    assert.match(permText, /network:https:\/\/api\.github\.com/);
    assert.match(permText, /secrets:read/);
    assert.match(permText, /workspace:git-remote/);

    // Environment variable fallback names.
    assert.match(view.getByTestId("plugin-trust-env-fallbacks").textContent ?? "", /GITHUB_TOKEN/);

    // Contributed tools with risk levels.
    const toolsText = view.getByTestId("plugin-trust-tools").textContent ?? "";
    assert.match(toolsText, /team\.toolbelt\.echo/);
    assert.match(toolsText, /team\.toolbelt\.wipe/);
    assert.match(toolsText, /高危/);

    // Web Component view disclosure shows only scripted views.
    const viewsText = view.getByTestId("plugin-trust-views").textContent ?? "";
    assert.match(viewsText, /Web Component/);
    assert.match(viewsText, /ui\.js/);
    assert.doesNotMatch(viewsText, /摘要/);

    // Cancelling closes the modal without any trust request.
    fireEvent.click(view.getByTestId("plugin-trust-cancel"));
    await waitFor(() => {
      assert.equal(view.queryByTestId("plugin-trust-modal"), null);
    });
    assert.equal(
      calls.some((c) => c.method === "POST" && c.url.endsWith("/team.toolbelt/trust")),
      false,
    );

    // Reopening and confirming performs the trust request exactly once.
    fireEvent.click(view.getByTestId("plugin-trust-btn"));
    await waitFor(() => {
      assert.ok(view.getByTestId("plugin-trust-confirm"));
    });
    fireEvent.click(view.getByTestId("plugin-trust-confirm"));
    await waitFor(() => {
      const trust = calls.find((c) => c.method === "POST" && c.url.endsWith("/team.toolbelt/trust"));
      assert.ok(trust);
      assert.deepEqual(trust.body as { trusted?: boolean; scope?: string; project_id?: number }, {
        trusted: true,
        scope: "project",
        project_id: 3,
      });
    });
    await waitFor(() => {
      assert.equal(view.queryByTestId("plugin-trust-modal"), null);
    });
  });

  it("renders the masked settings & secrets form without ever echoing plaintext secrets", async () => {
    const inventory: PluginInventoryResponse = {
      scanned_at: "2026-12-15T00:00:00Z",
      plugins: [
        {
          id: "conflux.github",
          name: "GitHub 工具",
          version: "1.0.0",
          description: "参考实现插件",
          author: "Conflux",
          kind: "executable",
          category: "tool",
          scope: "builtin",
          project_id: null,
          project_name: null,
          dir: "C:\\app\\dist\\core\\builtin-plugins\\github",
          manifest_path: "C:\\app\\dist\\core\\builtin-plugins\\github\\conflux-plugin.json",
          main: "index.mjs",
          enabled: true,
          valid: true,
          issues: [],
          theme_count: 0,
          skin_count: 0,
          backdrop_count: 0,
          preinstalled: false,
          tool_count: 2,
          settings_count: 3,
          permissions: ["network:https://api.github.com", "secrets:read"],
          trusted: true,
          trust_required: false,
          last_error: null,
          writable: false,
        },
      ],
      themes: [],
      skins: [],
      backdrops: [],
    };
    const settingsResponse = {
      plugin_id: "conflux.github",
      settings: [
        {
          key: "token",
          label: "GitHub 访问令牌",
          type: "secret",
          description: "未配置存储值时回退 GITHUB_TOKEN",
          required: false,
          env_fallback: "GITHUB_TOKEN",
          extends_network_permission: false,
          configured: true,
          source: "stored",
        },
        {
          key: "defaultOwnerRepo",
          label: "默认仓库",
          type: "string",
          description: null,
          required: false,
          env_fallback: null,
          extends_network_permission: false,
          value: "octocat/hello-world",
        },
        {
          key: "apiBaseUrl",
          label: "API Base URL",
          type: "string",
          description: null,
          required: false,
          env_fallback: null,
          extends_network_permission: true,
          value: "https://api.github.com",
        },
      ],
    };
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, body });
      if (url.endsWith("/plugins") && method === "GET") return jsonRes(inventory);
      if (url.endsWith("/conflux.github/settings") && method === "GET") {
        return jsonRes(settingsResponse);
      }
      if (url.endsWith("/conflux.github/settings") && method === "PUT") {
        return jsonRes(settingsResponse);
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(PluginsView, {
          onApplyPluginTheme: () => {},
          onResetThemeSafeMode: () => {},
        }),
      ),
    );

    await waitFor(() => {
      assert.ok(view.getByTestId("plugin-row-conflux.github"));
    });
    fireEvent.click(view.getByTestId("plugin-row-conflux.github"));

    await waitFor(() => {
      assert.ok(view.getByTestId("plugin-settings-section"));
    });

    // Secret badge reports configured state without any plaintext value.
    const badge = view.getByTestId("plugin-setting-secret-status-token");
    assert.match(badge.textContent ?? "", /已配置/);
    const secretInput = view.getByTestId("plugin-setting-input-token") as HTMLInputElement;
    assert.equal(secretInput.type, "password");
    assert.equal(secretInput.value, "");

    // Non-secret values hydrate the form.
    assert.equal(
      (view.getByTestId("plugin-setting-input-defaultOwnerRepo") as HTMLInputElement).value,
      "octocat/hello-world",
    );

    // Saving sends only the typed secret (blank = keep stored value).
    fireEvent.change(view.getByTestId("plugin-setting-input-token"), {
      target: { value: "brand-new-token" },
    });
    fireEvent.click(view.getByTestId("plugin-settings-save-btn"));
    await waitFor(() => {
      const put = calls.find((c) => c.method === "PUT" && c.url.endsWith("/conflux.github/settings"));
      assert.ok(put);
      const values = (put.body as { values?: Record<string, unknown> }).values ?? {};
      assert.equal(values.token, "brand-new-token");
      // Blank/untouched keys are cleared or preserved, never guessed client-side.
      assert.equal("apiBaseUrl" in values, true);
    });
  });

  it("scaffolds a new theme plugin from the one-click template modal", async () => {
    const inventory: PluginInventoryResponse = {
      scanned_at: "2026-12-15T00:00:00Z",
      plugins: [],
      themes: [],
      skins: [],
      backdrops: [],
    };
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, body });
      if (url.endsWith("/plugins") && method === "GET") return jsonRes(inventory);
      if (url.endsWith("/plugins/rescan")) return jsonRes(inventory);
      if (url.endsWith("/plugins/marketplace") && method === "GET") {
        return jsonRes({ entries: [], listed_at: "2026-12-15T00:00:00Z" });
      }
      if (url.endsWith("/plugins/themes/create")) {
        return jsonRes({ plugin: {}, theme: {} }, 200);
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(PluginsView, {
          onApplyPluginTheme: () => {},
          onResetThemeSafeMode: () => {},
        }),
      ),
    );

    await waitFor(() => {
      assert.ok(view.getByTestId("plugins-create-btn"));
    });
    fireEvent.click(view.getByTestId("plugins-create-btn"));
    assert.ok(view.getByTestId("plugins-create-modal"));

    fireEvent.change(view.getByTestId("plugins-create-id-input"), {
      target: { value: "user.brand-blue" },
    });
    fireEvent.change(view.getByTestId("plugins-create-name-input"), {
      target: { value: "品牌蓝" },
    });
    fireEvent.change(view.getByTestId("plugins-create-label-input"), {
      target: { value: "品牌蓝" },
    });
    fireEvent.change(view.getByTestId("plugins-create-appearance-select"), {
      target: { value: "light" },
    });
    fireEvent.click(view.getByTestId("plugins-create-submit-btn"));

    await waitFor(() => {
      const created = calls.find((c) => c.url.endsWith("/plugins/themes/create"));
      assert.ok(created);
      assert.equal((created.body as { id?: string }).id, "user.brand-blue");
      assert.equal((created.body as { appearance?: string }).appearance, "light");
      assert.equal(
        typeof (created.body as { colors?: { accent?: string } }).colors?.accent,
        "string",
      );
    });
  });
  it("marketplace: uninstalled preinstalled packs are browsable and installable with one click", async () => {
    const marketEntries: PluginMarketplaceEntry[] = [
      {
        id: "conflux.theme-pack",
        name: "Conflux 主题包",
        version: "1.0.0",
        description: "出厂主题套件",
        author: "Conflux",
        category: "theme",
        preinstalled: true,
        permissions: ["appearance:themes"],
        theme_count: 8,
        skin_count: 0,
        backdrop_count: 0,
        size_bytes: 4096,
        installed: false,
        enabled: false,
      },
    ];
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    let installed = false;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      calls.push({ method, url });
      if (url.endsWith("/plugins") && method === "GET") {
        return jsonRes({
          scanned_at: "2026-12-15T00:00:00Z",
          plugins: [],
          themes: [],
          skins: [],
          backdrops: [],
        });
      }
      if (url.endsWith("/plugins/marketplace") && method === "GET") {
        return jsonRes({
          entries: marketEntries.map((entry) => ({ ...entry, installed })),
          listed_at: "2026-12-15T00:00:00Z",
        });
      }
      if (url.endsWith("/plugins/marketplace/conflux.theme-pack/install") && method === "POST") {
        installed = true;
        return jsonRes({ plugin: {} });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(PluginsView, {
          onApplyPluginTheme: () => {},
          onResetThemeSafeMode: () => {},
        }),
      ),
    );

    // 市场里能看到未安装的预装主题包，带分类徽章与安装按钮。
    await waitFor(() => {
      assert.ok(view.getByTestId("market-row-conflux.theme-pack"));
      assert.match(view.getByTestId("market-row-conflux.theme-pack").textContent ?? "", /预装/);
    });
    fireEvent.click(view.getByTestId("market-row-conflux.theme-pack"));
    await waitFor(() => {
      assert.ok(view.getByTestId("market-install-conflux.theme-pack"));
      assert.match(view.getByTestId("market-install-conflux.theme-pack").textContent ?? "", /安装/);
    });

    // 一键安装：POST 到市场安装路由后目录立即失效，市场行转为已安装。
    fireEvent.click(view.getByTestId("market-install-conflux.theme-pack"));
    await waitFor(() => {
      const install = calls.find(
        (c) => c.method === "POST" && c.url.endsWith("/plugins/marketplace/conflux.theme-pack/install"),
      );
      assert.ok(install);
    });
    await waitFor(() => {
      assert.equal(view.queryByTestId("market-row-conflux.theme-pack"), null);
    });
  });
});
