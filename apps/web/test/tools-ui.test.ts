import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  PendingToolApproval,
  PluginInventoryResponse,
  ToolDescriptor,
  ToolInvocationRecord,
  ToolInvokeResponse,
} from "@conflux/shared";

const dom = new JSDOM("<!doctype html><html><head></head><body><div id=\"root\"></div></body></html>", {
  url: "http://localhost:3123/",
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
const { ToolsSystemView } = await import("../src/components/ToolsSystemView.tsx");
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

const LIST_FILES: ToolDescriptor = {
  name: "conflux.workspace.list_files",
  mcp_name: "conflux_tool__conflux__workspace__list_files",
  title: "列出工作区文件",
  description: "列出当前会话工作目录下的文件与子目录。",
  source: "builtin",
  plugin_id: null,
  risk_level: "read",
  input_schema: { type: "object", properties: { path: { type: "string" } } },
  expose_to_mcp: true,
  enabled: true,
  always_trusted: false,
};

const RUN_COMMAND: ToolDescriptor = {
  name: "conflux.workspace.run_command",
  mcp_name: "conflux_tool__conflux__workspace__run_command",
  title: "运行工作区命令",
  description: "在会话工作目录内执行一条 shell 命令。",
  source: "builtin",
  plugin_id: null,
  risk_level: "write",
  input_schema: { type: "object", required: ["command"], properties: { command: { type: "string" } } },
  expose_to_mcp: true,
  enabled: true,
  always_trusted: false,
};

const PENDING: PendingToolApproval = {
  invocation_id: 77,
  tool_name: "conflux.workspace.run_command",
  mcp_name: "conflux_tool__conflux__workspace__run_command",
  title: "运行工作区命令",
  description: "在会话工作目录内执行一条 shell 命令。",
  risk_level: "write",
  caller_kind: "mcp",
  thread_id: "thr-claude-1",
  thread_name: "Claude 架构师",
  input_summary: "{\"command\":\"rm -rf dist\"}",
  created_at: "2026-12-15T00:00:00Z",
};

const AUDIT_ROWS: ToolInvocationRecord[] = [
  {
    id: 9,
    tool_name: "conflux.workspace.run_command",
    mcp_name: "conflux_tool__conflux__workspace__run_command",
    caller_kind: "mcp",
    thread_id: "thr-claude-1",
    status: "succeeded",
    decision: "allow_once",
    input_summary: "{\"command\":\"echo hi\"}",
    output_summary: "{\"ok\":true,\"stdout\":\"hi\\n\"}",
    error_message: null,
    error_code: null,
    duration_ms: 152,
    created_at: "2026-12-15T00:00:02Z",
    completed_at: "2026-12-15T00:00:03Z",
  },
  {
    id: 8,
    tool_name: "conflux.workspace.run_command",
    mcp_name: "conflux_tool__conflux__workspace__run_command",
    caller_kind: "ui",
    thread_id: null,
    status: "denied",
    decision: "deny",
    input_summary: "{\"command\":\"rm -rf dist\"}",
    output_summary: null,
    error_message: "审批已拒绝，本次调用未执行",
    error_code: "APPROVAL_DENIED",
    duration_ms: 0,
    created_at: "2026-12-15T00:00:00Z",
    completed_at: "2026-12-15T00:00:01Z",
  },
];

interface Call {
  method: string;
  url: string;
  body?: unknown;
}

beforeEach(() => {
  dom.window.localStorage.clear();
  document.documentElement.dataset.theme = "dark";
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

describe("Tools System UI (ToolsSystemView)", () => {
  it("lists registered tools with risk badges, MCP names, and toggles policy switches", async () => {
    const calls: Call[] = [];
    let listFiles = { ...LIST_FILES };

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, body });
      if (url.endsWith("/tools") && method === "GET") {
        return jsonRes({
          tools: [listFiles, RUN_COMMAND],
          pending_approvals: [],
          listed_at: "2026-12-15T00:00:00Z",
        });
      }
      if (url.endsWith("/tools/approvals") && method === "GET") {
        return jsonRes({ approvals: [] });
      }
      if (/\/tools\/[^/]+\/policy$/.test(url) && method === "PATCH") {
        listFiles = {
          ...listFiles,
          ...(body as { enabled?: boolean; expose_to_mcp?: boolean; always_trusted?: boolean }),
        };
        return jsonRes({ tool: listFiles });
      }
      if (url.includes("/tools/invocations")) return jsonRes({ invocations: [], more: false });
      return jsonRes({});
    }) as typeof fetch;

    const view = render(withQueryClient(React.createElement(ToolsSystemView)));

    await waitFor(() => {
      assert.ok(view.getByTestId("tool-row-conflux.workspace.list_files"));
      assert.ok(view.getByTestId("tool-row-conflux.workspace.run_command"));
    });

    // Risk badges and namespaced MCP identifiers.
    assert.ok(view.getByTestId("tool-risk-conflux.workspace.list_files").textContent?.includes("读取"));
    assert.ok(view.getByTestId("tool-risk-conflux.workspace.run_command").textContent?.includes("写入"));
    assert.ok(
      view
        .getByTestId("tool-mcp-name-conflux.workspace.list_files")
        .textContent?.includes("conflux_tool__conflux__workspace__list_files"),
    );

    // Toggle MCP exposure first (the switch disables once the tool is off).
    fireEvent.click(view.getByTestId("tool-toggle-mcp-conflux.workspace.list_files"));
    await waitFor(() => {
      const patch = calls.find(
        (c) => c.method === "PATCH" && (c.body as { expose_to_mcp?: boolean })?.expose_to_mcp === false,
      );
      assert.ok(patch);
    });

    // Toggle enabled -> PATCH policy.
    fireEvent.click(view.getByTestId("tool-toggle-enabled-conflux.workspace.list_files"));
    await waitFor(() => {
      const patch = calls.find(
        (c) => c.method === "PATCH" && (c.body as { enabled?: boolean })?.enabled === false,
      );
      assert.ok(patch);
    });

    // Toggle always-trust -> PATCH always_trusted.
    fireEvent.click(view.getByTestId("tool-toggle-trust-conflux.workspace.run_command"));
    await waitFor(() => {
      const patch = calls.find(
        (c) => c.method === "PATCH" && (c.body as { always_trusted?: boolean })?.always_trusted === true,
      );
      assert.ok(patch);
    });
  });

  it("pending approvals render with 3-tier decision buttons wired to the decide endpoint", async () => {
    const calls: Call[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, body });
      if (url.endsWith("/tools") && method === "GET") {
        return jsonRes({ tools: [RUN_COMMAND], pending_approvals: [PENDING], listed_at: "t" });
      }
      if (url.endsWith("/tools/approvals") && method === "GET") {
        return jsonRes({ approvals: [PENDING] });
      }
      if (/\/tools\/approvals\/\d+\/decide$/.test(url) && method === "POST") {
        return jsonRes({
          invocation_id: PENDING.invocation_id,
          tool_name: PENDING.tool_name,
          decision: body?.decision,
          status: body?.decision === "deny" ? "denied" : "running",
        });
      }
      if (url.includes("/tools/invocations")) return jsonRes({ invocations: AUDIT_ROWS, more: false });
      return jsonRes({});
    }) as typeof fetch;

    const view = render(withQueryClient(React.createElement(ToolsSystemView)));

    await waitFor(() => {
      assert.ok(view.getByTestId("tool-row-conflux.workspace.run_command"));
    });

    // Switch to the approvals inbox.
    fireEvent.click(view.getByTestId("tools-subtab-approvals"));
    await waitFor(() => {
      assert.ok(view.getByTestId("tool-approval-row-77"));
    });
    assert.ok(view.getByTestId("tool-approval-risk-77").textContent?.includes("写入"));
    assert.ok(view.getByText(/Claude 架构师/));
    assert.ok(view.getByText(/rm -rf dist/));

    // 3-tier decision buttons fire the decide endpoint with the right body.
    fireEvent.click(view.getByTestId("tool-approval-allow-once-77"));
    await waitFor(() => {
      const decide = calls.find((c) => c.method === "POST" && c.url.endsWith("/tools/approvals/77/decide"));
      assert.ok(decide);
      assert.deepEqual((decide as { body?: unknown }).body, { decision: "allow_once" });
    });

    fireEvent.click(view.getByTestId("tool-approval-deny-77"));
    await waitFor(() => {
      const deny = calls.find(
        (c) =>
          c.method === "POST" &&
          c.url.endsWith("/tools/approvals/77/decide") &&
          (c.body as { decision?: string })?.decision === "deny",
      );
      assert.ok(deny);
    });
  });

  it("audit log renders recent tool_invocations rows with status badges", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      if (url.endsWith("/tools") && method === "GET") {
        return jsonRes({ tools: [], pending_approvals: [], listed_at: "t" });
      }
      if (url.endsWith("/tools/approvals") && method === "GET") {
        return jsonRes({ approvals: [] });
      }
      if (url.includes("/tools/invocations")) {
        return jsonRes({ invocations: AUDIT_ROWS, more: true });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(withQueryClient(React.createElement(ToolsSystemView, { initialTab: "audit" })));

    await waitFor(() => {
      assert.ok(view.getByTestId("audit-row-9"));
      assert.ok(view.getByTestId("audit-row-8"));
    });
    assert.ok(view.getByTestId("audit-status-9").textContent?.includes("成功"));
    assert.ok(view.getByTestId("audit-status-8").textContent?.includes("已拒绝"));
    assert.ok(view.getByText(/APPROVAL_DENIED/));
    assert.ok(view.getByText(/被截断/));
  });

  it("quick test runner posts an async invoke and renders the pending envelope", async () => {
    const calls: Call[] = [];
    const invokeResponse: ToolInvokeResponse = {
      invocation_id: 123,
      tool_name: "conflux.workspace.run_command",
      mcp_name: "conflux_tool__conflux__workspace__run_command",
      status: "pending_approval",
      caller_kind: "ui",
      thread_id: "thr-9",
      decision: null,
      output: null,
      output_summary: null,
      truncated: false,
      error_code: null,
      error_message: null,
      duration_ms: 0,
      created_at: "2026-12-15T00:00:00Z",
      completed_at: null,
      approval: PENDING,
    };

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, body });
      if (url.endsWith("/tools") && method === "GET") {
        return jsonRes({ tools: [RUN_COMMAND], pending_approvals: [PENDING], listed_at: "t" });
      }
      if (url.endsWith("/tools/approvals") && method === "GET") {
        return jsonRes({ approvals: [PENDING] });
      }
      if (/\/tools\/[^/]+\/invoke$/.test(url) && method === "POST") {
        return jsonRes(invokeResponse);
      }
      if (url.includes("/tools/invocations")) return jsonRes({ invocations: [], more: false });
      return jsonRes({});
    }) as typeof fetch;

    const view = render(withQueryClient(React.createElement(ToolsSystemView)));

    await waitFor(() => {
      assert.ok(view.getByTestId("tool-row-conflux.workspace.run_command"));
    });

    fireEvent.click(view.getByTestId("tool-test-open-conflux.workspace.run_command"));
    const input = view.getByTestId("tool-test-input-conflux.workspace.run_command");
    fireEvent.change(input, { target: { value: '{"command":"echo tools-ui"}' } });
    fireEvent.change(view.getByTestId("tool-test-thread-conflux.workspace.run_command"), {
      target: { value: "thr-9" },
    });
    fireEvent.click(view.getByTestId("tool-test-run-conflux.workspace.run_command"));

    await waitFor(() => {
      const invoke = calls.find(
        (c) =>
          c.method === "POST" &&
          c.url.endsWith("/tools/conflux.workspace.run_command/invoke"),
      );
      assert.ok(invoke);
      const sent = (invoke as { body?: Record<string, unknown> }).body;
      assert.deepEqual(sent?.input, { command: "echo tools-ui" });
      assert.equal(sent?.thread_id, "thr-9");
      assert.equal(sent?.async_approval, true);
    });

    await waitFor(() => {
      const result = view.getByTestId("tool-test-result-conflux.workspace.run_command");
      assert.ok(result.textContent?.includes("待审批"));
    });
  });
});

describe("Tools tab inside PluginsView", () => {
  it("section tab strip switches to the tools system and shows the pending badge", async () => {
    const pluginInventory: PluginInventoryResponse = {
      scanned_at: "2026-12-15T00:00:00Z",
      plugins: [],
      themes: [],
    };

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      if (url.endsWith("/plugins") && method === "GET") return jsonRes(pluginInventory);
      if (url.endsWith("/tools/approvals") && method === "GET") {
        return jsonRes({ approvals: [PENDING] });
      }
      if (url.endsWith("/tools") && method === "GET") {
        return jsonRes({ tools: [RUN_COMMAND], pending_approvals: [PENDING], listed_at: "t" });
      }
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
      assert.ok(view.getByTestId("plugins-section-tab-plugins"));
      assert.ok(view.getByTestId("plugins-section-tab-tools"));
    });
    // Pending tool approvals badge on the tab strip.
    await waitFor(() => {
      assert.ok(view.getByTestId("plugins-tools-pending-badge"));
      assert.equal(view.getByTestId("plugins-tools-pending-badge").textContent, "1");
    });

    // Default tab renders the plugins manager (no tools view yet).
    assert.equal(view.queryByTestId("tools-system-view"), null);
    fireEvent.click(view.getByTestId("plugins-section-tab-tools"));
    await waitFor(() => {
      assert.ok(view.getByTestId("tools-system-view"));
    });
  });
});