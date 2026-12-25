import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  AgentThread,
  CliProbeEntry,
  Project,
  ThreadApproval,
  ThreadCheckpoint,
  ThreadDetailResponse,
  ThreadEvent,
} from "@conflux/shared";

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

const { cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
const { ApprovalCard } = await import("../src/components/ApprovalCard.tsx");
const { NewAgentModal } = await import("../src/components/NewAgentModal.tsx");
const { AgentWorkbench } = await import("../src/components/AgentWorkbench.tsx");
const { RightInspector } = await import("../src/components/RightInspector.tsx");
const { isMacDesktopShell, MacOsTitlebar } = await import("../src/components/MacOsTitlebar.tsx");
const { BUILTIN_THEMES, setActiveCustomTheme } = await import("../src/theme.ts");

function withQueryClient(node: React.ReactElement) {
  const qc = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: 0 },
    },
  });
  return React.createElement(QueryClientProvider, { client: qc }, node);
}

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: 1,
    name: "demo-repo",
    root_path: "/repo/demo",
    default_branch: "main",
    is_git_repo: true,
    created_at: "2026-11-24T00:00:00Z",
    updated_at: "2026-11-24T00:00:00Z",
    ...overrides,
  };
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

function makeApproval(overrides: Partial<ThreadApproval> = {}): ThreadApproval {
  return {
    id: 42,
    thread_id: "thr-claude-1",
    run_id: 10,
    kind: "toolCall",
    payload: {
      toolName: "Bash",
      command: "npm test",
      options: [
        { optionId: "allow_once", name: "本次允许", kind: "allow_once" },
        { optionId: "reject_once", name: "拒绝", kind: "reject_once" },
      ],
    },
    state: "pending",
    decision: null,
    response_json: null,
    created_at: "2026-11-24T00:00:00Z",
    resolved_at: null,
    thread_name: "Claude 架构师",
    runtime: "claude",
    ...overrides,
  };
}

const PROBES: CliProbeEntry[] = [
  {
    runtime: "antigravity",
    label: "Antigravity",
    executable: "agy",
    available: true,
    resolved_path: "/bin/agy",
    version: "1.5.15",
    models: ["gemini-2.5-pro", "claude-sonnet-4-6"],
    supports_steer: true,
  },
  {
    runtime: "claude",
    label: "Claude Code",
    executable: "claude",
    available: true,
    resolved_path: "/bin/claude",
    version: "2.1.278",
    models: ["claude-sonnet-4-6", "claude-opus-4-6"],
    supports_steer: true,
  },
  {
    runtime: "codex",
    label: "Codex",
    executable: "codex",
    available: true,
    resolved_path: "/bin/codex",
    version: "0.164.0",
    models: ["o4-mini", "gpt-5.3-codex"],
    supports_steer: true,
  },
  {
    runtime: "acp",
    label: "Generic ACP",
    executable: "acp",
    available: false,
    resolved_path: null,
    version: null,
    models: [],
    supports_steer: false,
  },
];

const originalFetch = globalThis.fetch;

beforeEach(() => {
  dom.window.localStorage.clear();
  dom.window.document.documentElement.dataset.theme = "light";
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

describe("Conflux v2 Web UI components", () => {
  it("ApprovalCard handles native optionId buttons, userInput answers, and auto_approved badge", async () => {
    const calls: unknown[] = [];
    const ap = makeApproval();
    const view = render(
      React.createElement(ApprovalCard, {
        approval: ap,
        onResolve: (p) => {
          calls.push(p);
        },
      }),
    );

    const allowBtn = view.getByTestId("approval-option-allow_once");
    fireEvent.click(allowBtn);
    await waitFor(() => assert.equal(calls.length, 1));
    assert.deepEqual(calls[0], {
      threadId: "thr-claude-1",
      approvalId: 42,
      decision: "accept",
      option_id: "allow_once",
    });
    view.unmount();

    // userInput mode
    const userInputCalls: unknown[] = [];
    const uiAp = makeApproval({
      id: 43,
      kind: "userInput",
      payload: {
        questions: [{ id: "env", question: "部署到哪个环境？", options: [{ label: "staging" }] }],
      },
    });
    const view2 = render(
      React.createElement(ApprovalCard, {
        approval: uiAp,
        onResolve: (p) => {
          userInputCalls.push(p);
        },
      }),
    );
    fireEvent.click(view2.getByText("staging"));
    fireEvent.click(view2.getByText("提交回答"));
    await waitFor(() => assert.equal(userInputCalls.length, 1));
    assert.deepEqual(userInputCalls[0], {
      threadId: "thr-claude-1",
      approvalId: 43,
      decision: "accept",
      answers: { env: "staging" },
    });
    view2.unmount();

    // auto_approved audit badge
    const autoAp = makeApproval({ id: 44, state: "auto_approved" });
    const view3 = render(
      React.createElement(ApprovalCard, { approval: autoAp, onResolve: () => {} }),
    );
    assert.ok(view3.getByTestId("approval-auto-44"));
    assert.match(view3.container.textContent ?? "", /自动批准/);
  });

  it("NewAgentModal shows probed CLIs and submits POST /threads", async () => {
    const createdThread = makeThread({ id: "thr-new-1", name: "新编码助手" });
    let capturedBody: Record<string, unknown> | null = null;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/threads") && init?.method === "POST") {
        capturedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return new Response(JSON.stringify({ thread: createdThread }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    let createdId = "";
    const view = render(
      React.createElement(NewAgentModal, {
        open: true,
        onClose: () => {},
        projects: [makeProject()],
        defaultProjectId: 1,
        cliProbes: PROBES,
        templates: [],
        onCreated: (t) => {
          createdId = t.id;
        },
      }),
    );

    fireEvent.click(view.getByTestId("engine-card-claude"));
    fireEvent.change(view.getByTestId("new-agent-name-input"), { target: { value: "新编码助手" } });
    fireEvent.click(view.getByTestId("new-agent-worktree-checkbox"));
    fireEvent.click(view.getByTestId("new-agent-submit-btn"));

    await waitFor(() => assert.equal(createdId, "thr-new-1"));
    assert.equal(capturedBody?.runtime, "claude");
    assert.equal(capturedBody?.use_worktree, true);
    assert.equal(capturedBody?.project_id, 1);
  });

  it("AgentWorkbench renders inline tool diff, checkpoint rollback, approval card, and @ file search", async () => {
    const thread = makeThread({ state: "waiting_approval" });
    const cp: ThreadCheckpoint = {
      id: 7,
      thread_id: thread.id,
      run_id: 10,
      ref_name: "refs/conflux/checkpoints/thr-claude-1/10",
      tree_sha: "abc1234567",
      commit_sha: "def7654321",
      summary: "Run #10",
      created_at: "2026-11-24T00:00:00Z",
    };
    const detail: ThreadDetailResponse = {
      thread,
      runs: [],
      pending_approvals: [makeApproval()],
      checkpoints: [cp],
      queued_run_ids: [],
    };
    const events: ThreadEvent[] = [
      {
        seq: 1,
        thread_id: thread.id,
        run_id: 10,
        type: "user",
        payload: { text: "修改 hello.ts" },
        created_at: "2026-11-24T00:00:01Z",
      },
      {
        seq: 2,
        thread_id: thread.id,
        run_id: 10,
        type: "tool",
        payload: {
          title: "Edit",
          status: "completed",
          diff: { path: "src/hello.ts", oldText: "const a = 1;", newText: "const a = 2;" },
        },
        created_at: "2026-11-24T00:00:02Z",
      },
    ];

    let rolledBackUrl = "";
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith(`/threads/${thread.id}`)) {
        return new Response(JSON.stringify(detail), { status: 200 });
      }
      if (url.includes(`/threads/${thread.id}/events`)) {
        return new Response(JSON.stringify({ events }), { status: 200 });
      }
      if (url.includes(`/threads/${thread.id}/files`)) {
        return new Response(
          JSON.stringify({ files: [{ path: "src/hello.ts", name: "hello.ts" }] }),
          { status: 200 },
        );
      }
      if (url.includes(`/checkpoints/7/rollback`) && init?.method === "POST") {
        rolledBackUrl = url;
        return new Response(JSON.stringify({ ok: true, checkpoint_id: 7 }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(AgentWorkbench, {
          threadId: thread.id,
          cliProbes: PROBES,
          allThreads: [thread],
          onResolveApproval: () => {},
          onSelectThread: () => {},
          forkModalOpen: false,
          onSetForkModalOpen: () => {},
        }),
      ),
    );

    await waitFor(() => assert.ok(view.getByTestId("inline-tool-diff")));
    assert.match(view.getByTestId("inline-tool-diff").textContent ?? "", /const a = 2;/);
    assert.ok(view.getByTestId("approval-card-42"));

    // Checkpoint rollback button
    fireEvent.click(view.getByTestId("checkpoint-rollback-7"));
    await waitFor(() => assert.match(rolledBackUrl, /checkpoints\/7\/rollback/));

    // @ project file autocomplete
    const composer = view.getByTestId("workbench-composer-input");
    fireEvent.change(composer, { target: { value: "请检查 @hel" } });
    await waitFor(() => assert.ok(view.getByTestId("at-file-popover")));
    fireEvent.click(view.getByTestId("at-file-option-0"));
    assert.equal((composer as HTMLTextAreaElement).value, "请检查 @src/hello.ts ");
  });

  it("RightInspector shows live Git diff and surfaces merge conflicts cleanly", async () => {
    const thread = makeThread();
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith(`/threads/${thread.id}/git/status`)) {
        return new Response(
          JSON.stringify({
            is_git_repo: true,
            branch: "conflux/feat-x",
            base_branch: "main",
            worktree_path: thread.worktree_path,
            dirty: true,
            files: [{ path: "src/app.ts", status: "modified", staged: false, additions: 3, deletions: 1 }],
          }),
          { status: 200 },
        );
      }
      if (url.includes(`/threads/${thread.id}/git/diff`)) {
        return new Response(
          JSON.stringify({
            path: null,
            diff: "diff --git a/src/app.ts b/src/app.ts\n-oldLine()\n+newLine()",
            truncated: false,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith(`/threads/${thread.id}/git/merge`) && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            ok: false,
            merged_branch: "conflux/feat-x",
            target_branch: "main",
            conflicts: ["src/app.ts"],
            message: "合并存在冲突，已自动 abort 恢复主分支干净状态",
          }),
          { status: 200 },
        );
      }
      if (url.endsWith(`/threads/${thread.id}/git/pr`) && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            ok: true,
            branch: "conflux/feat-x",
            base_branch: "main",
            pr_url: "https://github.com/demo/repo/pull/88",
            existing: false,
            message: "已推送分支并创建 PR",
          }),
          { status: 200 },
        );
      }
      if (url.includes("/context")) {
        return new Response(JSON.stringify({ entries: [] }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const view = render(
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

    await waitFor(() => assert.ok(view.getByTestId("git-diff-viewer")));
    assert.match(view.getByTestId("git-diff-viewer").textContent ?? "", /\+newLine\(\)/);

    fireEvent.click(view.getByTestId("merge-worktree-btn"));
    await waitFor(() => assert.ok(view.getByTestId("merge-result-banner")));
    assert.match(view.getByTestId("merge-result-banner").textContent ?? "", /src\/app\.ts/);

    // Lightweight PR creation flow
    fireEvent.click(view.getByTestId("toggle-pr-form-btn"));
    fireEvent.click(view.getByTestId("submit-create-pr-btn"));
    await waitFor(() => assert.ok(view.getByTestId("inspector-pr-link")));
    assert.equal(
      view.getByTestId("inspector-pr-link").getAttribute("href"),
      "https://github.com/demo/repo/pull/88",
    );
  });

  it("Theme switcher syncs data-theme and Electron setNativeTheme bridge", () => {
    const nativeCalls: string[] = [];
    (globalThis as { confluxDesktop?: { setNativeTheme: (m: string) => void } }).confluxDesktop = {
      setNativeTheme: (m: string) => nativeCalls.push(m),
    };

    setActiveCustomTheme(BUILTIN_THEMES[1].name, dom.window.localStorage, dom.window.document.documentElement);
    assert.equal(dom.window.document.documentElement.dataset.theme, "light");
    assert.equal(nativeCalls.at(-1), "light");
    assert.ok(dom.window.document.documentElement.style.getPropertyValue("--tk-rail").trim());
    assert.ok(dom.window.document.documentElement.style.getPropertyValue("--tk-elev").trim());

    setActiveCustomTheme(null, dom.window.localStorage, dom.window.document.documentElement);
    assert.equal(dom.window.document.documentElement.dataset.theme, "dark");
    assert.equal(nativeCalls.at(-1), "dark");
    assert.equal(dom.window.document.documentElement.style.getPropertyValue("--tk-rail").trim(), "");
    assert.equal(dom.window.document.documentElement.style.getPropertyValue("--tk-elev").trim(), "");

    delete (globalThis as { confluxDesktop?: unknown }).confluxDesktop;
  });

  it("MacOsTitlebar detects macOS desktop shells only and renders a draggable traffic-light safe bar", () => {
    assert.equal(isMacDesktopShell({}), false);
    assert.equal(isMacDesktopShell({ confluxDesktop: { isTauri: true, platform: "win32" } }), false);
    assert.equal(isMacDesktopShell({ confluxDesktop: { isTauri: true, platform: "linux" } }), false);
    assert.equal(isMacDesktopShell({ confluxDesktop: { isTauri: true, platform: "darwin" } }), true);
    assert.equal(isMacDesktopShell({ confluxDesktop: { isElectron: true, platform: "darwin" } }), true);

    const view = render(React.createElement(MacOsTitlebar, { activeTitle: "Mica Agent" }));
    const bar = view.getByTestId("macos-titlebar");
    assert.equal(bar.hasAttribute("data-tauri-drag-region"), true);
    assert.ok(bar.className.includes("cfx-titlebar-drag"));
    assert.ok(bar.className.includes("h-10"));
    assert.ok(bar.className.includes("pl-20"));
    assert.match(bar.textContent ?? "", /Conflux — Mica Agent/);
  });

  it("ApprovalCard dock supports multiSelect, option descriptions, isSecret masking, and 1-9 keyboard shortcuts", async () => {
    const resolved: Array<Record<string, unknown>> = [];
    const choiceApproval = makeApproval({
      id: 77,
      kind: "userInput",
      payload: {
        toolName: "AskUserQuestion",
        questions: [
          {
            id: "q_features",
            header: "功能",
            question: "需要启用哪些模块？",
            multiSelect: true,
            isOther: true,
            options: [
              { label: "Skills 管理", description: "按 Agent 与项目分类" },
              { label: "斜杠命令", description: "输入框 / 补全" },
            ],
          },
          {
            id: "q_secret",
            header: "密钥",
            question: "输入临时口令",
            isSecret: true,
          },
        ],
      },
    });

    const view = render(
      React.createElement(ApprovalCard, {
        approval: choiceApproval,
        variant: "dock",
        enableShortcuts: true,
        onResolve: (params) => {
          resolved.push(params as unknown as Record<string, unknown>);
        },
      }),
    );

    assert.ok(view.getByText("按 Agent 与项目分类"));
    assert.ok(view.getByText("可多选"));
    const secretInput = view.getByTestId("choice-input-q_secret") as HTMLInputElement;
    assert.equal(secretInput.type, "password");

    // Keyboard shortcut '1' selects option 1, click option 2 adds second selection (multiSelect)
    fireEvent.keyDown(window, { key: "1" });
    fireEvent.click(view.getByTestId("choice-option-q_features-1"));
    fireEvent.change(secretInput, { target: { value: "my-secret" } });
    fireEvent.click(view.getByTestId("choice-submit-77"));

    assert.equal(resolved.length, 1);
    assert.equal(resolved[0].decision, "accept");
    assert.deepEqual(resolved[0].answers, {
      q_features: ["Skills 管理", "斜杠命令"],
      q_secret: "my-secret",
    });
  });
});
