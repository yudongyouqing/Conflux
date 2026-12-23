import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AgentThread } from "@conflux/shared";

// Bootstrap JSDOM before importing @testing-library/react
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
g.localStorage = dom.window.localStorage;
g.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
g.IS_REACT_ACT_ENVIRONMENT = true;
if (!dom.window.HTMLElement.prototype.scrollIntoView) {
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
}

const { cleanup, fireEvent, render, screen, waitFor } = await import("@testing-library/react");
const { GitReviewPane } = await import("../src/components/GitReviewPane.tsx");
const { RightInspector } = await import("../src/components/RightInspector.tsx");

function withQueryClient(node: React.ReactElement) {
  const qc = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: 0 },
    },
  });
  return React.createElement(QueryClientProvider, { client: qc }, node);
}

function makeThread(overrides: Partial<AgentThread> = {}): AgentThread {
  return {
    id: "thr-claude-1",
    project_id: 1,
    name: "Claude 架构师",
    kind: "managed",
    runtime: "claude",
    state: "idle",
    approval_mode: "ask",
    workdir: "/repo/demo/.conflux-worktrees/feat-x",
    worktree_path: "/repo/demo/.conflux-worktrees/feat-x",
    worktree_branch: "conflux/feat-x",
    base_branch: "main",
    model: "claude-sonnet-4-6",
    instructions: null,
    extra_env: null,
    provider_thread_id: "prov-1",
    active_turn_id: null,
    pid: 1234,
    parent_thread_id: null,
    last_synced_context_id: 0,
    last_seen_at: "2026-11-24T00:00:00Z",
    created_at: "2026-11-24T00:00:00Z",
    updated_at: "2026-11-24T00:00:00Z",
    live: true,
    supports_steer: true,
    pending_approvals: 0,
    ...overrides,
  };
}

const jsonResponse = (payload: unknown, status = 200) =>
  new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } });

const gitStatusPayload = (thread: AgentThread) => ({
  is_git_repo: true,
  branch: thread.worktree_branch,
  base_branch: thread.base_branch,
  worktree_path: thread.worktree_path,
  dirty: false,
  files: [],
  scope: "uncommitted",
  total_additions: 0,
  total_deletions: 0,
});

const prDetailPayload = {
  gh_available: true,
  pr: {
    number: 88,
    title: "Refactor workspace tools",
    state: "open",
    url: "https://github.com/demo/repo/pull/88",
    head_branch: "conflux/feat-x",
    base_branch: "main",
    is_draft: false,
    checks: [],
    comments: [],
  },
  message: null,
};

const originalFetch = globalThis.fetch;

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

describe("destructive git confirm guards", () => {
  it("PR merge needs a second confirming click; cancel/Escape abort; 409 dirty offers force retry", async () => {
    const thread = makeThread();
    const mergePosts: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith(`/threads/${thread.id}/git/pr/merge`) && init?.method === "POST") {
        mergePosts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        if (mergePosts.length === 1) {
          return jsonResponse(
            { code: "WORKTREE_DIRTY", message: "Worktree 有 2 个文件未提交，清理将丢弃这些改动", dirty_count: 2 },
            409,
          );
        }
        return jsonResponse({ ok: true, message: "已通过 gh pr merge 合并 PR" });
      }
      if (url.includes("/git/status")) return jsonResponse(gitStatusPayload(thread));
      if (url.includes("/git/diff")) return jsonResponse({ path: null, diff: "", truncated: false });
      if (url.includes("/git/pr-detail")) return jsonResponse(prDetailPayload);
      if (url.includes("/git/pulls")) {
        return jsonResponse({ directory: thread.workdir, pulls: [], more: false });
      }
      return jsonResponse({});
    }) as typeof fetch;

    render(
      withQueryClient(
        React.createElement(GitReviewPane, {
          thread,
          layout: "full",
          onSendPromptToAgent: async () => {},
        }),
      ),
    );

    fireEvent.click(screen.getByTestId("git-pr-trigger"));
    await waitFor(() => assert.ok(screen.getByTestId("merge-pr-btn")));

    // First click only arms the inline confirm — nothing is sent yet.
    fireEvent.click(screen.getByTestId("merge-pr-btn"));
    assert.ok(screen.getByTestId("merge-pr-confirm-btn"));
    assert.match(
      screen.getByTestId("merge-pr-confirm-hint").textContent ?? "",
      /#88.*conflux\/feat-x.*清理 Worktree/,
    );
    assert.equal(mergePosts.length, 0);

    // Cancel aborts cleanly without any request.
    fireEvent.click(screen.getByTestId("merge-pr-cancel"));
    assert.ok(!screen.queryByTestId("merge-pr-confirm"));
    assert.equal(mergePosts.length, 0);

    // Escape cancels the confirm without closing the popover.
    fireEvent.click(screen.getByTestId("merge-pr-btn"));
    fireEvent.keyDown(screen.getByTestId("merge-pr-confirm"), { key: "Escape" });
    assert.ok(!screen.queryByTestId("merge-pr-confirm"));
    assert.ok(screen.getByTestId("workspace-pr-card"));
    assert.equal(mergePosts.length, 0);

    // Confirmed click performs the merge; server refuses with 409 WORKTREE_DIRTY.
    fireEvent.click(screen.getByTestId("merge-pr-btn"));
    fireEvent.click(screen.getByTestId("merge-pr-confirm-btn"));
    await waitFor(() => assert.equal(mergePosts.length, 1));
    assert.deepEqual(mergePosts[0], { method: "squash", cleanup_worktree: true });
    await waitFor(() => assert.ok(screen.getByTestId("dirty-worktree-warn")));
    assert.match(screen.getByTestId("dirty-worktree-warn").textContent ?? "", /2 个文件未提交/);
    assert.match(screen.getByTestId("dirty-worktree-warn").textContent ?? "", /合并并清理/);

    // Force retry fires only after the explicit force confirmation.
    fireEvent.click(screen.getByTestId("dirty-worktree-force"));
    await waitFor(() => assert.equal(mergePosts.length, 2));
    assert.deepEqual(mergePosts[1], { method: "squash", cleanup_worktree: true, force: true });
    await waitFor(() => assert.ok(screen.getByTestId("git-notice-banner")));
  });

  it("worktree cleanup needs a confirming click; 409 dirty warns and only force button sends force", async () => {
    const thread = makeThread();
    const cleanupPosts: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith(`/threads/${thread.id}/worktree/cleanup`) && init?.method === "POST") {
        const body = init.body
          ? (JSON.parse(String(init.body)) as Record<string, unknown>)
          : {};
        cleanupPosts.push(body);
        if (body.force !== true) {
          return jsonResponse(
            { code: "WORKTREE_DIRTY", message: "Worktree 有 3 个文件未提交，清理将丢弃这些改动", dirty_count: 3 },
            409,
          );
        }
        return jsonResponse({ thread: { ...thread, worktree_path: null, worktree_branch: null } });
      }
      if (url.includes("/git/status")) return jsonResponse(gitStatusPayload(thread));
      if (url.includes("/git/diff")) return jsonResponse({ path: null, diff: "", truncated: false });
      if (url.includes("/context")) return jsonResponse({ entries: [] });
      return jsonResponse({});
    }) as typeof fetch;

    render(
      withQueryClient(
        React.createElement(RightInspector, {
          mode: "stage",
          activeTab: "git",
          thread,
          checkpoints: [],
          allThreads: [thread],
          onRollbackCheckpoint: async () => {},
          onOpenForkModal: () => {},
          onSelectThread: () => {},
        }),
      ),
    );

    await waitFor(() => assert.ok(screen.getByTestId("cleanup-worktree-btn")));

    // First click arms the confirm; no request leaves the browser.
    fireEvent.click(screen.getByTestId("cleanup-worktree-btn"));
    assert.ok(screen.getByTestId("cleanup-worktree-confirm-btn"));
    assert.equal(cleanupPosts.length, 0);

    fireEvent.click(screen.getByTestId("cleanup-worktree-cancel"));
    assert.ok(!screen.queryByTestId("cleanup-worktree-confirm"));
    assert.equal(cleanupPosts.length, 0);

    // Escape disarms the confirm as well.
    fireEvent.click(screen.getByTestId("cleanup-worktree-btn"));
    fireEvent.keyDown(screen.getByTestId("cleanup-worktree-confirm"), { key: "Escape" });
    assert.ok(!screen.queryByTestId("cleanup-worktree-confirm"));
    assert.equal(cleanupPosts.length, 0);

    // Confirmed click sends the non-forced cleanup which the server refuses.
    fireEvent.click(screen.getByTestId("cleanup-worktree-btn"));
    fireEvent.click(screen.getByTestId("cleanup-worktree-confirm-btn"));
    await waitFor(() => assert.equal(cleanupPosts.length, 1));
    assert.deepEqual(cleanupPosts[0], {});
    await waitFor(() => assert.ok(screen.getByTestId("dirty-worktree-warn")));
    assert.match(screen.getByTestId("dirty-worktree-warn").textContent ?? "", /3 个文件未提交/);

    // Cancelling the warning dismisses it without another request.
    fireEvent.click(screen.getByTestId("dirty-worktree-cancel"));
    assert.ok(!screen.queryByTestId("dirty-worktree-warn"));
    assert.equal(cleanupPosts.length, 1);

    // The force button is the only path that sends force:true.
    fireEvent.click(screen.getByTestId("cleanup-worktree-btn"));
    fireEvent.click(screen.getByTestId("cleanup-worktree-confirm-btn"));
    await waitFor(() => assert.equal(cleanupPosts.length, 2));
    await waitFor(() => assert.ok(screen.getByTestId("dirty-worktree-warn")));
    fireEvent.click(screen.getByTestId("dirty-worktree-force"));
    await waitFor(() => assert.equal(cleanupPosts.length, 3));
    assert.deepEqual(cleanupPosts[2], { force: true });
  });

  it("popover cleanup (no PR) needs a confirming click and only then calls the cleanup API", async () => {
    const thread = makeThread();
    const cleanupPosts: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith(`/threads/${thread.id}/worktree/cleanup`) && init?.method === "POST") {
        cleanupPosts.push(
          init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
        );
        return jsonResponse({ thread: { ...thread, worktree_path: null, worktree_branch: null } });
      }
      if (url.includes("/git/status")) return jsonResponse(gitStatusPayload(thread));
      if (url.includes("/git/diff")) return jsonResponse({ path: null, diff: "", truncated: false });
      if (url.includes("/git/pr-detail")) {
        return jsonResponse({ gh_available: true, pr: null, message: "当前分支尚未关联 PR" });
      }
      if (url.includes("/git/pulls")) {
        return jsonResponse({ directory: thread.workdir, pulls: [], more: false });
      }
      return jsonResponse({});
    }) as typeof fetch;

    render(
      withQueryClient(
        React.createElement(GitReviewPane, {
          thread,
          layout: "full",
          onSendPromptToAgent: async () => {},
        }),
      ),
    );

    fireEvent.click(screen.getByTestId("git-pr-trigger"));
    await waitFor(() => assert.ok(screen.getByTestId("cleanup-worktree-btn")));

    fireEvent.click(screen.getByTestId("cleanup-worktree-btn"));
    assert.ok(screen.getByTestId("cleanup-worktree-confirm-btn"));
    assert.equal(cleanupPosts.length, 0);

    fireEvent.click(screen.getByTestId("cleanup-worktree-cancel"));
    assert.ok(!screen.queryByTestId("cleanup-worktree-confirm"));
    assert.equal(cleanupPosts.length, 0);

    fireEvent.click(screen.getByTestId("cleanup-worktree-btn"));
    fireEvent.click(screen.getByTestId("cleanup-worktree-confirm-btn"));
    await waitFor(() => assert.equal(cleanupPosts.length, 1));
    assert.deepEqual(cleanupPosts[0], {});
  });

  it("non-409 merge failures surface as a notice banner, never as the dirty warning", async () => {
    const thread = makeThread();
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith(`/threads/${thread.id}/git/pr/merge`) && init?.method === "POST") {
        return jsonResponse({ message: "服务器开小差了" }, 500);
      }
      if (url.includes("/git/status")) return jsonResponse(gitStatusPayload(thread));
      if (url.includes("/git/diff")) return jsonResponse({ path: null, diff: "", truncated: false });
      if (url.includes("/git/pr-detail")) return jsonResponse(prDetailPayload);
      if (url.includes("/git/pulls")) {
        return jsonResponse({ directory: thread.workdir, pulls: [], more: false });
      }
      return jsonResponse({});
    }) as typeof fetch;

    render(
      withQueryClient(
        React.createElement(GitReviewPane, {
          thread,
          layout: "full",
          onSendPromptToAgent: async () => {},
        }),
      ),
    );

    fireEvent.click(screen.getByTestId("git-pr-trigger"));
    await waitFor(() => assert.ok(screen.getByTestId("merge-pr-btn")));
    fireEvent.click(screen.getByTestId("merge-pr-btn"));
    fireEvent.click(screen.getByTestId("merge-pr-confirm-btn"));

    await waitFor(() => assert.ok(screen.getByTestId("git-notice-banner")));
    assert.match(screen.getByTestId("git-notice-banner").textContent ?? "", /服务器开小差了/);
    assert.ok(!screen.queryByTestId("dirty-worktree-warn"));
  });

  it("armed confirms and dirty warnings never survive a thread switch", async () => {
    const threadA = makeThread();
    const threadB = makeThread({ id: "thr-claude-2", workdir: "/repo/demo/.conflux-worktrees/feat-y", worktree_path: "/repo/demo/.conflux-worktrees/feat-y", worktree_branch: "conflux/feat-y" });
    const cleanupPosts: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/worktree/cleanup") && init?.method === "POST") {
        cleanupPosts.push(
          init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
        );
        return jsonResponse(
          { code: "WORKTREE_DIRTY", message: "Worktree 有 5 个文件未提交，清理将丢弃这些改动", dirty_count: 5 },
          409,
        );
      }
      if (url.includes("/git/status")) return jsonResponse(gitStatusPayload(threadA));
      if (url.includes("/git/diff")) return jsonResponse({ path: null, diff: "", truncated: false });
      if (url.includes("/context")) return jsonResponse({ entries: [] });
      return jsonResponse({});
    }) as typeof fetch;

    const inspectorProps = (thread: AgentThread) =>
      React.createElement(RightInspector, {
        mode: "stage",
        activeTab: "git",
        thread,
        checkpoints: [],
        allThreads: [thread],
        onRollbackCheckpoint: async () => {},
        onOpenForkModal: () => {},
        onSelectThread: () => {},
      });
    const view = render(withQueryClient(inspectorProps(threadA)));
    await waitFor(() => assert.ok(screen.getByTestId("cleanup-worktree-btn")));

    // Armed confirm is dropped when the thread prop changes.
    fireEvent.click(screen.getByTestId("cleanup-worktree-btn"));
    assert.ok(screen.getByTestId("cleanup-worktree-confirm"));
    view.rerender(withQueryClient(inspectorProps(threadB)));
    assert.ok(!screen.queryByTestId("cleanup-worktree-confirm"));
    assert.ok(screen.getByTestId("cleanup-worktree-btn"));
    assert.equal(cleanupPosts.length, 0);

    // A visible dirty warning is dropped on a thread switch too.
    fireEvent.click(screen.getByTestId("cleanup-worktree-btn"));
    fireEvent.click(screen.getByTestId("cleanup-worktree-confirm-btn"));
    await waitFor(() => assert.ok(screen.getByTestId("dirty-worktree-warn")));
    view.rerender(withQueryClient(inspectorProps(threadA)));
    assert.ok(!screen.queryByTestId("dirty-worktree-warn"));
  });

  it("unverifiable dirtiness (no dirty_count) still offers the force escape", async () => {
    const thread = makeThread();
    const cleanupPosts: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith(`/threads/${thread.id}/worktree/cleanup`) && init?.method === "POST") {
        cleanupPosts.push(
          init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
        );
        if (cleanupPosts.length === 1) {
          return jsonResponse(
            { code: "WORKTREE_DIRTY", message: "无法确认 Worktree 是否有未提交改动，清理可能丢弃这些改动" },
            409,
          );
        }
        return jsonResponse({ thread: { ...thread, worktree_path: null, worktree_branch: null } });
      }
      if (url.includes("/git/status")) return jsonResponse(gitStatusPayload(thread));
      if (url.includes("/git/diff")) return jsonResponse({ path: null, diff: "", truncated: false });
      if (url.includes("/context")) return jsonResponse({ entries: [] });
      return jsonResponse({});
    }) as typeof fetch;

    render(
      withQueryClient(
        React.createElement(RightInspector, {
          mode: "stage",
          activeTab: "git",
          thread,
          checkpoints: [],
          allThreads: [thread],
          onRollbackCheckpoint: async () => {},
          onOpenForkModal: () => {},
          onSelectThread: () => {},
        }),
      ),
    );

    await waitFor(() => assert.ok(screen.getByTestId("cleanup-worktree-btn")));
    fireEvent.click(screen.getByTestId("cleanup-worktree-btn"));
    fireEvent.click(screen.getByTestId("cleanup-worktree-confirm-btn"));
    await waitFor(() => assert.equal(cleanupPosts.length, 1));
    await waitFor(() => assert.ok(screen.getByTestId("dirty-worktree-warn")));
    assert.match(screen.getByTestId("dirty-worktree-warn").textContent ?? "", /无法确认/);

    fireEvent.click(screen.getByTestId("dirty-worktree-force"));
    await waitFor(() => assert.equal(cleanupPosts.length, 2));
    assert.deepEqual(cleanupPosts[1], { force: true });
  });
});
