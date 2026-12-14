import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PluginInventoryResponse, ResolvedPluginTheme } from "@conflux/shared";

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
  paper: "#1b1d2b",
  surface: "#232637",
  line: "#2e3247",
  lineStrong: "#444a67",
  accent: "#7aa2f7",
  accentDeep: "#5d7fd6",
  accentSoft: "#2b3a5e",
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
  it("applyPluginTheme sets 8-key CSS variables and mounts sanitized plugin CSS", () => {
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
        onToggleTheme: () => {},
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
          writable: false,
        },
        {
          id: "user.accent-mint",
          name: "薄荷",
          version: "0.2.0",
          description: "用户创建的主题插件",
          author: "Conflux 用户",
          kind: "declarative",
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
          writable: true,
        },
        {
          id: "broken.plugin",
          name: "broken.plugin",
          version: "0.0.0",
          description: null,
          author: null,
          kind: "declarative",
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
    };

    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const applied: Array<ResolvedPluginTheme | null> = [];
    let safeModeResets = 0;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, body });

      if (url.endsWith("/plugins") && method === "GET") return jsonRes(inventory);
      if (url.endsWith("/plugins/rescan")) return jsonRes(inventory);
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
          onResetThemeSafeMode: () => {
            safeModeResets += 1;
          },
          activePluginThemeId: null,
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
            (c.body as { enabled?: boolean }).enabled === false,
        ),
      );
    });

    // Safe Mode Reset delegates to the host handler.
    fireEvent.click(view.getByTestId("plugin-safe-mode-btn"));
    assert.equal(safeModeResets, 1);

    // Two-step delete confirmation for the user plugin.
    fireEvent.click(view.getByTestId("plugin-delete-btn-user.accent-mint"));
    fireEvent.click(view.getByTestId("plugin-confirm-delete-btn-user.accent-mint"));
    await waitFor(() => {
      assert.ok(
        calls.some((c) => c.method === "DELETE" && c.url.endsWith("/plugins/user.accent-mint")),
      );
    });
  });

  it("scaffolds a new theme plugin from the one-click template modal", async () => {
    const inventory: PluginInventoryResponse = {
      scanned_at: "2026-12-15T00:00:00Z",
      plugins: [],
      themes: [],
    };
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, body });
      if (url.endsWith("/plugins") && method === "GET") return jsonRes(inventory);
      if (url.endsWith("/plugins/rescan")) return jsonRes(inventory);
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
});
