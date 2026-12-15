import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  AgentThread,
  PluginCommandsResponse,
  PluginInventoryResponse,
  PluginViewInfo,
  PluginViewRenderResponse,
  PluginViewsResponse,
  WorkflowDefinition,
} from "@conflux/shared";

const dom = new JSDOM("<!doctype html><html><head></head><body><div id=\"root\"></div></body></html>", {
  url: "http://localhost:3122/",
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
g.customElements = dom.window.customElements;
g.IS_REACT_ACT_ENVIRONMENT = true;
if (!dom.window.HTMLElement.prototype.scrollIntoView) {
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
}

const { cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
const { PluginViewRenderer, PluginViewErrorBoundary } = await import(
  "../src/components/PluginViewRenderer.tsx"
);
const { CommandPalette } = await import("../src/components/CommandPalette.tsx");
const { WorkflowView } = await import("../src/components/WorkflowView.tsx");
const { PluginsView } = await import("../src/components/PluginsView.tsx");

const originalFetch = globalThis.fetch;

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
  // Pin a couple of semantic tokens so Shadow DOM sync has real values.
  document.documentElement.style.setProperty("--tk-ink", "224 231 243");
  document.documentElement.style.setProperty("--tk-paper", "13 17 23");
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const DECLARATIVE_VIEW: PluginViewInfo = {
  plugin_id: "conflux.github",
  plugin_name: "GitHub 工具",
  id: "github.prs",
  title: "GitHub Pull Requests",
  location: "plugins-panel",
  renderer: "declarative",
};

const RENDER_MODEL: PluginViewRenderResponse = {
  plugin_id: "conflux.github",
  view_id: "github.prs",
  model: {
    title: "GitHub Pull Requests",
    subtitle: "octo/demo · 2 条 open PR",
    sections: [
      {
        type: "kv",
        title: "仓库",
        entries: [
          { key: "仓库", value: "octo/demo" },
          { key: "PR 数量", value: "2" },
        ],
      },
      {
        type: "list",
        title: "Pull Requests",
        items: [
          {
            label: "#7 mock pr",
            description: "octocat · feature-a → main",
            href: "https://github.com/octo/demo/pull/7",
          },
          { label: "#9 draft pr", description: "codex · feature-b → main", badge: "草稿" },
        ],
      },
      { type: "markdown", title: "说明", markdown: "**只读**面板，零插件 JS" },
    ],
    actions: [{ id: "refresh", label: "刷新", command: "github-pr" }],
  },
};

// ---------------------------------------------------------------------------
// Declarative renderer
// ---------------------------------------------------------------------------

describe("PluginViewRenderer (declarative)", () => {
  it("renders all declarative section primitives with tokens and dispatches actions", async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, body });
      if (url.includes("/views/github.prs/render")) return jsonRes(RENDER_MODEL);
      if (url.includes("/commands/github-pr/run") && method === "POST") {
        return jsonRes({
          plugin_id: "conflux.github",
          command: "github-pr",
          mode: "handler",
          ok: true,
          output: null,
          message: "octo/demo 共 2 条 open PR",
        });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(PluginViewRenderer, {
          pluginId: "conflux.github",
          view: DECLARATIVE_VIEW,
        }),
      ),
    );

    await waitFor(() => {
      assert.ok(view.getByTestId("plugin-view-section-kv"));
      assert.ok(view.getByTestId("plugin-view-section-list"));
      assert.ok(view.getByTestId("plugin-view-section-markdown"));
    });
    assert.ok(view.getByTestId("plugin-view-title").textContent?.includes("GitHub Pull Requests"));
    assert.equal(view.getByTestId("plugin-view-kv-row-0").textContent, "仓库octo/demo");
    assert.ok(view.getByTestId("plugin-view-list-item-0").textContent?.includes("#7 mock pr"));
    assert.equal(view.getByTestId("plugin-view-list-item-1").textContent?.includes("草稿"), true);
    assert.equal(
      (view.getByTestId("plugin-view-list-item-0").querySelector("a") as HTMLAnchorElement).href,
      "https://github.com/octo/demo/pull/7",
    );

    // Action buttons run the bound plugin command.
    fireEvent.click(view.getByTestId("plugin-view-action-refresh"));
    await waitFor(() => {
      const run = calls.find(
        (c) => c.method === "POST" && c.url.includes("/plugins/conflux.github/commands/github-pr/run"),
      );
      assert.ok(run, "action dispatched to the plugin command run endpoint");
    });
    await waitFor(() => {
      assert.match(view.getByTestId("plugin-view-action-note").textContent ?? "", /octo\/demo 共 2 条/);
    });
  });

  it("shows a structured error state when the render endpoint fails", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/views/github.prs/render")) {
        return jsonRes({ message: "插件未激活：conflux.github" }, 409);
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(PluginViewRenderer, {
          pluginId: "conflux.github",
          view: DECLARATIVE_VIEW,
        }),
      ),
    );
    await waitFor(() => {
      assert.match(view.getByTestId("plugin-view-declarative-github.prs").textContent ?? "", /视图加载失败/);
    });
  });

  it("blocks javascript: and data: href schemes in declarative list items", async () => {
    const modelWithUnsafeHref: PluginViewRenderResponse = {
      plugin_id: "conflux.github",
      view_id: "github.prs",
      model: {
        title: "Unsafe Link Guard",
        sections: [
          {
            type: "list",
            items: [
              { label: "XSS link", href: "javascript:alert(1)" },
              { label: "Data link", href: "data:text/html,<script>alert(1)</script>" },
              { label: "Safe link", href: "https://github.com/octo/demo/pull/1" },
            ],
          },
        ],
      },
    };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/views/github.prs/render")) return jsonRes(modelWithUnsafeHref);
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(PluginViewRenderer, {
          pluginId: "conflux.github",
          view: DECLARATIVE_VIEW,
        }),
      ),
    );
    await waitFor(() => {
      assert.ok(view.getByTestId("plugin-view-list-item-2"));
    });
    assert.equal(view.getByTestId("plugin-view-list-item-0").querySelector("a"), null);
    assert.equal(view.getByTestId("plugin-view-list-item-1").querySelector("a"), null);
    const safeAnchor = view.getByTestId("plugin-view-list-item-2").querySelector("a") as HTMLAnchorElement;
    assert.ok(safeAnchor);
    assert.equal(safeAnchor.href, "https://github.com/octo/demo/pull/1");
    assert.equal(safeAnchor.rel, "noopener noreferrer");
  });
});

// ---------------------------------------------------------------------------
// Shadow DOM Web Components
// ---------------------------------------------------------------------------

describe("PluginViewRenderer (web component)", () => {
  const WC_VIEW: PluginViewInfo = {
    plugin_id: "demo.wc",
    plugin_name: "Web Component 演示",
    id: "demo.panel",
    title: "演示面板",
    location: "plugins-panel",
    renderer: "web-component",
    uiFile: "ui.mjs",
    tagName: "demo-plugin-panel",
  };

  it("mounts the custom element inside an open shadow root with synced tokens and a scoped bridge", async () => {
    const bridgeCalls: string[] = [];
    const loadModule = async (url: string) => {
      assert.match(url, /\/plugins\/demo\.wc\/views\/demo\.panel\/asset/);
      class DemoPluginPanel extends HTMLElement {
        constructor() {
          super();
          bridgeCalls.push("constructed");
        }
        connectedCallback(): void {
          const bridge = (this as unknown as { conflux?: { pluginId: string } }).conflux;
          this.setAttribute("data-mounted", bridge ? "bridged" : "bare");
          this.textContent = `demo panel mounted for ${bridge?.pluginId ?? "?"}`;
        }
      }
      customElements.define("demo-plugin-panel", DemoPluginPanel);
      return { default: DemoPluginPanel };
    };

    const view = render(
      withQueryClient(
        React.createElement(PluginViewRenderer, {
          pluginId: "demo.wc",
          view: WC_VIEW,
          loadModule,
        }),
      ),
    );

    const hostDiv = await waitFor(() => view.getByTestId("plugin-view-shadow-host-demo.panel"));
    const shadow = (hostDiv as HTMLElement).shadowRoot;
    assert.ok(shadow, "host element carries an open shadow root");
    assert.equal(shadow.mode, "open");
    await waitFor(() => {
      const el = shadow.querySelector("demo-plugin-panel");
      assert.ok(el, "custom element appended into the shadow root");
      assert.equal(el.getAttribute("data-mounted"), "bridged");
      assert.match(el.textContent ?? "", /demo panel mounted for demo\.wc/);
    });
    // Base styles land inside the shadow root; tokens sync onto the host.
    assert.ok(shadow.querySelector("style")?.textContent?.includes("--tk-ink"));
    assert.equal((hostDiv as HTMLElement).style.getPropertyValue("--tk-ink"), "224 231 243");
    assert.equal((hostDiv as HTMLElement).style.getPropertyValue("--tk-paper"), "13 17 23");
    assert.deepEqual(bridgeCalls, ["constructed"]);
  });

  it("falls back to the error panel when the ESM asset fails to load", async () => {
    const loadModule = async () => {
      throw new Error("asset fetch refused");
    };
    const view = render(
      withQueryClient(
        React.createElement(PluginViewRenderer, {
          pluginId: "demo.wc",
          view: WC_VIEW,
          loadModule,
        }),
      ),
    );
    await waitFor(() => {
      assert.match(view.getByTestId("plugin-view-error").textContent ?? "", /挂载失败/);
      assert.match(view.getByTestId("plugin-view-error").textContent ?? "", /asset fetch refused/);
    });
  });

  it("ErrorBoundary catches render-phase crashes and offers a retry", () => {
    function ThrowingSection(): ReactNode {
      throw new Error("render exploded");
    }
    const view = render(
      React.createElement(
        PluginViewErrorBoundary,
        { title: "爆炸面板" },
        React.createElement(ThrowingSection),
      ),
    );
    assert.ok(view.getByTestId("plugin-view-error"));
    assert.match(view.getByTestId("plugin-view-error").textContent ?? "", /爆炸面板渲染失败/);
    assert.match(view.getByTestId("plugin-view-error").textContent ?? "", /render exploded/);
    assert.ok(view.getByTestId("plugin-view-error-retry"));
  });
});

// ---------------------------------------------------------------------------
// CommandPalette plugin commands
// ---------------------------------------------------------------------------

describe("CommandPalette plugin commands", () => {
  it("lists plugin commands under a dedicated group, badged, and runs them on selection", async () => {
    const commandsResponse: PluginCommandsResponse = {
      commands: [
        {
          plugin_id: "conflux.github",
          plugin_name: "GitHub 工具",
          name: "github-pr",
          title: "查看 GitHub Pull Requests",
          description: "列出当前仓库的开放 Pull Requests",
          argument_hint: "[owner/repo]",
          slash_command: true,
          tool_name: null,
        },
      ],
    };
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, body });
      if (url.endsWith("/plugins/commands")) return jsonRes(commandsResponse);
      if (url.includes("/commands/github-pr/run") && method === "POST") {
        return jsonRes({
          plugin_id: "conflux.github",
          command: "github-pr",
          mode: "handler",
          ok: true,
          output: null,
          message: "octo/demo 共 2 条 open PR",
        });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(CommandPalette, {
          open: true,
          onClose: () => {},
          threads: [] as AgentThread[],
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
          onToggleTheme: () => {},
          onResetThemeSafeMode: () => {},
        }),
      ),
    );

    const item = await waitFor(() =>
      view.getByTestId("palette-item-plugin-command-conflux.github-github-pr"),
    );
    assert.equal(item.textContent?.includes("查看 GitHub Pull Requests"), true);
    assert.equal(item.textContent?.includes("插件"), true);
    assert.equal(item.textContent?.includes("/github-pr"), true);

    fireEvent.click(item);
    await waitFor(() => {
      const run = calls.find(
        (c) => c.method === "POST" && c.url.includes("/plugins/conflux.github/commands/github-pr/run"),
      );
      assert.ok(run, "selection ran the plugin command");
    });
    await waitFor(() => {
      assert.match(
        view.getByTestId("palette-plugin-command-notice").textContent ?? "",
        /octo\/demo 共 2 条/,
      );
    });
  });
});

// ---------------------------------------------------------------------------
// WorkflowView tool steps
// ---------------------------------------------------------------------------

describe("WorkflowView tool steps", () => {
  const workflows: WorkflowDefinition[] = [
    {
      id: 11,
      name: "工具链工作流",
      description: null,
      project_id: null,
      room_id: null,
      created_at: "2026-12-15T00:00:00Z",
      updated_at: "2026-12-15T00:00:00Z",
      steps: [
        {
          key: "ls",
          title: "列目录",
          kind: "tool",
          depends_on: [],
          target_thread_id: null,
          prompt_template: "",
          include_handoff: false,
          tool_name: "conflux.workspace.list_files",
          tool_input_json: "{}",
        },
        {
          key: "report",
          title: "汇总",
          kind: "agent",
          depends_on: ["ls"],
          target_thread_id: "thr-1",
          prompt_template: "上游输出：{{steps.ls.output}}",
          include_handoff: false,
        },
      ],
    },
  ];

  function runsResponse() {
    return {
      runs: [
        {
          id: 21,
          workflow_id: 11,
          workflow_name: "工具链工作流",
          project_id: null,
          room_id: null,
          status: "completed",
          input: "hello wf",
          initiated_by: "web-console",
          created_at: "2026-12-15T00:00:00Z",
          updated_at: "2026-12-15T00:00:00Z",
          completed_at: "2026-12-15T00:00:00Z",
          steps: [
            {
              id: 31,
              run_id: 21,
              step_key: "ls",
              title: "列目录",
              kind: "tool",
              depends_on: [],
              target_thread_id: null,
              prompt_template: "",
              include_handoff: false,
              status: "done",
              message_id: null,
              output: '{"entries":[{"name":"hello.txt"}],"count":1}',
              error: null,
              started_at: null,
              completed_at: null,
              tool_name: "conflux.workspace.list_files",
              tool_input_json: "{}",
            },
            {
              id: 32,
              run_id: 21,
              step_key: "report",
              title: "汇总",
              kind: "agent",
              depends_on: ["ls"],
              target_thread_id: "thr-1",
              prompt_template: "上游输出：{{steps.ls.output}}",
              include_handoff: false,
              status: "done",
              message_id: null,
              output: "汇总完成",
              error: null,
              started_at: null,
              completed_at: null,
              tool_name: null,
              tool_input_json: null,
            },
          ],
        },
      ],
    };
  }

  it("renders tool step kind with its tool name in existing runs", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/workflow-runs")) return jsonRes(runsResponse());
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(WorkflowView, {
          projectId: null,
          workflows,
          allThreads: [] as AgentThread[],
          onSelectThread: () => {},
        }),
      ),
    );

    await waitFor(() => {
      assert.ok(view.getByTestId("workflow-run-21"));
    });
    assert.match(
      view.getByTestId("workflow-run-tool-name-ls").textContent ?? "",
      /conflux\.workspace\.list_files/,
    );
  });

  it("creates tool steps from the builder with tool_name and tool_input_json", async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, body });
      if (url.includes("/workflow-runs")) return jsonRes({ runs: [] });
      if (url.endsWith("/workflows") && method === "POST") {
        return jsonRes({ workflow: { ...workflows[0], id: 99, steps: body.steps } }, 201);
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(WorkflowView, {
          projectId: null,
          workflows,
          allThreads: [] as AgentThread[],
          onSelectThread: () => {},
        }),
      ),
    );

    fireEvent.click(view.getByTestId("new-workflow-btn"));
    const form = view.getByTestId("workflow-builder-form");
    assert.ok(form);

    // Switch step 0 to a tool step: tool fields replace thread selection.
    const kindSelect = form.querySelectorAll("select")[0] as HTMLSelectElement;
    fireEvent.change(kindSelect, { target: { value: "tool" } });
    const toolNameInput = await waitFor(() =>
      view.getByTestId("workflow-step-tool-name-0"),
    ) as HTMLInputElement;
    fireEvent.change(toolNameInput, { target: { value: "test.wf.echo" } });
    fireEvent.change(view.getByTestId("workflow-step-tool-input-0"), {
      target: { value: '{"text": "{{input}}"}' },
    });

    // The first text input in the builder is the workflow name (required).
    const nameInput = form.querySelector("input") as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: "工具步骤工作流" } });
    fireEvent.submit(form);

    await waitFor(() => {
      const created = calls.find((c) => c.method === "POST" && c.url.endsWith("/workflows"));
      assert.ok(created, "builder submitted the workflow");
      const steps = (created.body as { steps?: Array<Record<string, unknown>> }).steps ?? [];
      const toolStep = steps.find((s) => s.key === "plan") ?? steps[0];
      assert.equal(toolStep.kind, "tool");
      assert.equal(toolStep.tool_name, "test.wf.echo");
      assert.equal(toolStep.tool_input_json, '{"text": "{{input}}"}');
      assert.equal(toolStep.target_thread_id, null);
    });
  });
});

// ---------------------------------------------------------------------------
// PluginsView 面板预览 tab
// ---------------------------------------------------------------------------

describe("PluginsView views tab", () => {
  it("surfaces contributed views and renders the selected declarative panel", async () => {
    const inventory: PluginInventoryResponse = {
      scanned_at: "2026-12-15T00:00:00Z",
      plugins: [],
      themes: [],
    };
    const viewsResponse: PluginViewsResponse = {
      views: [DECLARATIVE_VIEW],
    };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/plugins")) return jsonRes(inventory);
      if (url.endsWith("/plugins/views")) return jsonRes(viewsResponse);
      if (url.includes("/views/github.prs/render")) return jsonRes(RENDER_MODEL);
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

    fireEvent.click(view.getByTestId("plugins-section-tab-views"));
    await waitFor(() => {
      assert.ok(view.getByTestId("plugin-view-row-conflux.github-github.prs"));
    });
    await waitFor(() => {
      assert.ok(view.getByTestId("plugin-view-declarative-github.prs"));
      assert.ok(view.getByTestId("plugin-view-section-list"));
    });
  });
});
