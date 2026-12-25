import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AgentThread, WorkspaceFileContent } from "@conflux/shared";

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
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
if (!dom.window.HTMLElement.prototype.scrollIntoView) {
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
}

const { cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
const { WorkspaceToolPane } = await import("../src/components/WorkspaceToolPane.tsx");

function withQueryClient(node: React.ReactElement) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0 } },
  });
  return React.createElement(QueryClientProvider, { client: qc }, node);
}

function makeThread(overrides: Partial<AgentThread> = {}): AgentThread {
  return {
    id: "claude-yuqi",
    project_id: 1,
    name: "Claude · 后端",
    kind: "managed",
    runtime: "claude",
    state: "idle",
    approval_mode: "ask",
    incoming_call_mode: "auto",
    host: "yuqi",
    workdir: "C:\\Projects\\my-app",
    worktree_path: null,
    worktree_branch: "feat/auth",
    base_branch: "main",
    pr_url: "https://github.com/demo/my-app/pull/42",
    preview_url: "http://localhost:5173",
    model: "claude-sonnet-4-6",
    instructions: null,
    extra_env: null,
    provider_thread_id: "sess-1",
    active_turn_id: null,
    pid: 1001,
    parent_thread_id: null,
    last_synced_context_id: 0,
    last_seen_at: "2026-11-26T00:00:00Z",
    created_at: "2026-11-26T00:00:00Z",
    updated_at: "2026-11-26T00:00:00Z",
    live: true,
    supports_steer: true,
    pending_approvals: 0,
    ...overrides,
  };
}

const TREE_ENTRIES = {
  entries: [
    { name: "big.log", path: "big.log", kind: "file", size: 524_288 },
    { name: "main.ts", path: "main.ts", kind: "file", size: 2048 },
  ],
};

const originalFetch = globalThis.fetch;

beforeEach(() => {
  dom.window.localStorage.clear();
  dom.window.document.documentElement.dataset.theme = "dark";
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

describe("Workspace file explorer truncation & preview guidance", () => {
  it("shows the truncation badge when readFile reports truncated and hides it otherwise", async () => {
    const thread = makeThread();
    const reads: Array<WorkspaceFileContent> = [
      { path: "big.log", content: "x".repeat(1000), size: 524_288, truncated: true, binary: false },
    ];

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes(`/threads/${thread.id}/fs/tree`)) {
        return new Response(JSON.stringify(TREE_ENTRIES), { status: 200 });
      }
      if (url.includes(`/threads/${thread.id}/fs/read`)) {
        return new Response(JSON.stringify(reads[0]), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(WorkspaceToolPane, {
          thread,
          tool: "files",
          layout: "split",
          onSendPromptToAgent: () => {},
        }),
      ),
    );

    await waitFor(() => assert.ok(view.getByTestId("fs-entry-big.log")));
    fireEvent.click(view.getByTestId("fs-entry-big.log"));

    await waitFor(() => assert.ok(view.getByTestId("file-truncated-badge")));
    assert.match(view.getByTestId("file-truncated-badge").textContent ?? "", /已截断，仅显示前 256 KB/);
    view.unmount();

    // Same file, now small enough to return whole: no badge may linger. The
    // mock above closes over `reads` by reference, so the mutation is enough.
    reads[0] = { path: "main.ts", content: "export {}", size: 10, truncated: false, binary: false };

    const fullView = render(
      withQueryClient(
        React.createElement(WorkspaceToolPane, {
          thread,
          tool: "files",
          layout: "split",
          onSendPromptToAgent: () => {},
        }),
      ),
    );
    await waitFor(() => assert.ok(fullView.getByTestId("fs-entry-main.ts")));
    fireEvent.click(fullView.getByTestId("fs-entry-main.ts"));
    await waitFor(() => assert.match(fullView.container.textContent ?? "", /export \{\}/));
    assert.equal(fullView.queryByTestId("file-truncated-badge"), null);
  });

  it("preview empty state points long-running dev servers at the system terminal", async () => {
    const thread = makeThread({ preview_url: "" });
    globalThis.fetch = (async () => new Response("{}", { status: 200 })) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(WorkspaceToolPane, {
          thread,
          tool: "preview",
          layout: "split",
          onSendPromptToAgent: () => {},
        }),
      ),
    );

    await waitFor(() => assert.ok(view.getByTestId("workspace-preview-pane")));
    const text = view.getByTestId("workspace-preview-pane").textContent ?? "";
    assert.match(text, /系统终端或\s*Mica 终端/);
    // The old guidance told users to start dev servers in the embedded
    // terminal, which times out and tree-kills them — that must be gone.
    assert.doesNotMatch(text, /在「终端」启动/);
  });

  it("terminal log shows 超时终止 for timed-out runs instead of a fake exit code", async () => {
    const thread = makeThread();
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith(`/threads/${thread.id}/terminal/exec`)) {
        return new Response(
          JSON.stringify({
            ok: false,
            command: "npm run dev",
            cwd: thread.workdir,
            stdout: "VITE ready",
            stderr: "命令超过 30000 ms 未结束，已终止全部子进程",
            exit_code: null,
            duration_ms: 30_142,
            timed_out: true,
          }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(WorkspaceToolPane, {
          thread,
          tool: "term",
          layout: "split",
          onSendPromptToAgent: () => {},
        }),
      ),
    );

    const input = view.getByTestId("workspace-terminal-input");
    fireEvent.change(input, { target: { value: "npm run dev" } });
    fireEvent.keyDown(input, { key: "Enter" });

    const text = await waitFor(() => {
      const t = view.container.textContent ?? "";
      assert.match(t, /超时终止/);
      return t;
    });
    assert.doesNotMatch(text, /exit —/);
    assert.match(text, /已终止全部子进程/);
  });
});
