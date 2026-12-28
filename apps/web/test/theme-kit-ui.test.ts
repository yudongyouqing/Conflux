import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { THEME_KIT_COLOR_KEYS, validateThemeKit } from "@conflux/shared";

const dom = new JSDOM("<!doctype html><html><head></head><body><div id=\"root\"></div></body></html>", {
  url: "http://localhost:3129/",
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
if (!dom.window.HTMLElement.prototype.scrollIntoView) {
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
}

const { cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
const {
  ACTIVE_CUSTOM_THEME_KEY,
  BUILTIN_THEMES,
  CUSTOM_THEMES_KEY,
  applyThemeColors,
  getActiveCustomThemeName,
  listCustomThemes,
  saveCustomTheme,
  setActiveCustomTheme,
} = await import("../src/theme.ts");
const { CommandPalette } = await import("../src/components/CommandPalette.tsx");
const { SettingsView } = await import("../src/components/SettingsView.tsx");

const originalFetch = globalThis.fetch;
const activeClients: QueryClient[] = [];

const FULL_KIT = {
  ink: "#1c1f26",
  rail: "#141922",
  paper: "#19202b",
  surface: "#202836",
  elev: "#283143",
  line: "#2c3444",
  lineStrong: "#3c4658",
  accent: "#e8b4ff",
  accentDeep: "#c77dff",
  accentSoft: "#2c2440",
  success: "#57d9a3",
  successSoft: "#153226",
  warning: "#f2c078",
  warningSoft: "#3a2f16",
  danger: "#ff8080",
  dangerSoft: "#43242a",
  info: "#82caff",
  infoSoft: "#15293d",
  neutral: "#9aa4b8",
  neutralSoft: "#232a38",
};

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

function stubSettingsFetch() {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/settings")) {
      return jsonRes({ settings: { antigravity_path: null, claude_path: null, codex_path: null, acp_path: null, mica_path: null } });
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
}

beforeEach(() => {
  dom.window.localStorage.clear();
  document.documentElement.dataset.theme = "dark";
  document.documentElement.style.cssText = "";
});

afterEach(() => {
  cleanup();
  while (activeClients.length > 0) {
    activeClients.pop()?.clear();
  }
  globalThis.fetch = originalFetch;
});

describe("Theme Kit contract", () => {
  it("every built-in theme is a complete kit (mirrors npm run check:tokens)", () => {
    // 基线只剩「默认暗黑」一套：历史内置色板已改为预装主题包（conflux.theme-pack）
    // 经插件市场分发，由 check:tokens 在服务端目录上做同样的套件契约静态校验。
    assert.equal(BUILTIN_THEMES.length, 1);
    for (const theme of BUILTIN_THEMES) {
      const result = validateThemeKit(theme.colors);
      assert.equal(result.ok, true, `${theme.name} 应满足主题套件契约`);
    }
    // 默认暗黑套件与 CSS 深色基线逐通道一致，套件与 :root 基线不漂移。
    assert.deepEqual(BUILTIN_THEMES[0].colors.success, "#22c55e");
    assert.deepEqual(BUILTIN_THEMES[0].colors.danger, "#f87171");
  });

  it("applyThemeColors sets every contract variable and clears all of them on reset", () => {
    const root = document.documentElement;
    applyThemeColors(root, FULL_KIT);
    for (const key of THEME_KIT_COLOR_KEYS) {
      const varName = `--tk-${key.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
      const value = root.style.getPropertyValue(varName);
      assert.ok(value.trim().length > 0, `${varName} 应被主题套件写入`);
    }
    assert.ok(root.style.getPropertyValue("--tk-on-accent").trim().length > 0);

    applyThemeColors(root, null);
    for (const key of THEME_KIT_COLOR_KEYS) {
      const varName = `--tk-${key.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
      assert.equal(root.style.getPropertyValue(varName).trim(), "", `${varName} 应被清除`);
    }
    assert.equal(root.style.getPropertyValue("--tk-on-accent").trim(), "");
  });

  it("legacy 8-key localStorage themes are ignored gracefully without crashing", () => {
    // 旧版只存 8 键的「半套」主题：读取时静默剔除，不迁移、不猜默认值。
    dom.window.localStorage.setItem(
      CUSTOM_THEMES_KEY,
      JSON.stringify([
        {
          name: "旧版半套",
          colors: {
            ink: "#c8d3f5",
            paper: "#1b1d2b",
            surface: "#232637",
            line: "#2e3247",
            lineStrong: "#444a67",
            accent: "#7aa2f7",
            accentDeep: "#5d7fd6",
            accentSoft: "#2b3a5e",
          },
        },
      ]),
    );
    assert.deepEqual(listCustomThemes(dom.window.localStorage), []);

    // 激活名指向被剔除的旧主题时，切换入口按「未找到」处理，回落默认暗黑。
    dom.window.localStorage.setItem(ACTIVE_CUSTOM_THEME_KEY, "旧版半套");
    setActiveCustomTheme("旧版半套", dom.window.localStorage, document.documentElement);
    assert.equal(getActiveCustomThemeName(dom.window.localStorage), null);
    assert.equal(document.documentElement.dataset.theme, "dark");
  });
});

describe("SettingsView custom theme import (unified switcher)", () => {
  it("rejects an incomplete kit import with category-level errors and keeps it out of storage", async () => {
    stubSettingsFetch();
    const view = render(
      withQueryClient(
        React.createElement(SettingsView, { cliProbes: [], onSelectTheme: () => {} }),
      ),
    );

    const strip = (keys: string[]) =>
      Object.fromEntries(Object.entries(FULL_KIT).filter(([key]) => !keys.includes(key)));
    const incomplete = { name: "缺语义色", colors: strip(["danger", "dangerSoft", "warning", "warningSoft"]) };
    const file = new dom.window.File(
      [JSON.stringify(incomplete)],
      "broken-kit.json",
      { type: "application/json" },
    );
    fireEvent.change(view.getByTestId("theme-import-input"), { target: { files: [file] } });

    await waitFor(() => {
      const notice = view.getByTestId("settings-error-notice");
      assert.match(notice.textContent ?? "", /语义色（危险）缺少 danger、dangerSoft/);
      assert.match(notice.textContent ?? "", /语义色（警告）缺少 warning、warningSoft/);
    });
    assert.equal(listCustomThemes(dom.window.localStorage).length, 0);
    assert.equal(view.queryByTestId("theme-custom-缺语义色"), null);
  });

  it("rejects non-JSON imports, then accepts a complete kit: listed, applied, deleted", async () => {
    stubSettingsFetch();
    const applied: Array<string | null> = [];
    const view = render(
      withQueryClient(
        React.createElement(SettingsView, { cliProbes: [], onSelectTheme: (name) => applied.push(name) }),
      ),
    );

    const badFile = new dom.window.File(["{ not json"], "bad.json", { type: "application/json" });
    fireEvent.change(view.getByTestId("theme-import-input"), { target: { files: [badFile] } });
    await waitFor(() => {
      assert.match(view.getByTestId("settings-error-notice").textContent ?? "", /不是合法 JSON/);
    });

    const goodFile = new dom.window.File(
      [JSON.stringify({ name: "暮紫", colors: FULL_KIT })],
      "dusk.json",
      { type: "application/json" },
    );
    fireEvent.change(view.getByTestId("theme-import-input"), { target: { files: [goodFile] } });
    await waitFor(() => {
      assert.ok(view.getByTestId("theme-custom-暮紫"));
    });
    assert.equal(listCustomThemes(dom.window.localStorage).length, 1);

    fireEvent.click(view.getByTestId("theme-custom-暮紫"));
    assert.deepEqual(applied, ["暮紫"]);

    fireEvent.click(view.getByTestId("theme-custom-delete-暮紫"));
    await waitFor(() => {
      assert.equal(view.queryByTestId("theme-custom-暮紫"), null);
    });
    assert.deepEqual(listCustomThemes(dom.window.localStorage), []);
  });

  it("deleting the active custom theme falls back to the default builtin theme", async () => {
    stubSettingsFetch();
    saveCustomTheme({ name: "暮紫", colors: FULL_KIT }, dom.window.localStorage);
    const applied: Array<string | null> = [];
    // 与 App 的真实接线一致：onSelectTheme 最终落到 setActiveCustomTheme。
    const view = render(
      withQueryClient(
        React.createElement(SettingsView, {
          cliProbes: [],
          onSelectTheme: (name) => {
            applied.push(name);
            setActiveCustomTheme(name, dom.window.localStorage, document.documentElement);
          },
        }),
      ),
    );
    await waitFor(() => {
      assert.ok(view.getByTestId("theme-custom-暮紫"));
    });
    setActiveCustomTheme("暮紫", dom.window.localStorage, document.documentElement);

    fireEvent.click(view.getByTestId("theme-custom-delete-暮紫"));
    await waitFor(() => {
      assert.equal(view.queryByTestId("theme-custom-暮紫"), null);
    });
    assert.deepEqual(applied, [null]);
    assert.equal(getActiveCustomThemeName(dom.window.localStorage), null);
    assert.equal(document.documentElement.dataset.theme, "dark");
  });
});

describe("Unified theme switching entry point", () => {
  function makePaletteProps() {
    return {
      open: true,
      onClose: () => {},
      threads: [],
      activeThreadId: null,
      localHostname: "local",
      isSplit: false,
      sidebarCollapsed: false,
      onSelectThread: () => {},
      onSelectTool: () => {},
      onSelectScreen: () => {},
      onOpenNewWorkspace: () => {},
      onOpenConnect: () => {},
      onToggleSplit: () => {},
      onToggleSidebar: () => {},
      onOpenAppearanceSettings: () => {},
    };
  }

  it("CommandPalette only navigates to Settings → Appearance instead of switching themes", () => {
    let navigated = 0;
    const props = { ...makePaletteProps(), onOpenAppearanceSettings: () => (navigated += 1) };
    const view = render(React.createElement(CommandPalette, props));

    // 收口：明暗切换与安全模式不再出现在命令面板。
    assert.equal(view.queryByText("切换明 / 暗色主题"), null);
    assert.equal(view.queryByText("重置默认主题（安全模式）"), null);
    // 唯一保留的入口是跳转到设置 → 外观。
    const item = view.getByTestId("palette-item-action-appearance");
    assert.match(item.textContent ?? "", /打开外观与主题设置/);
    fireEvent.click(item);
    assert.equal(navigated, 1);
  });
});
