import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import type { CliProbeEntry } from "@conflux/shared";

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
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
const { NewWorkspaceModal } = await import("../src/components/NewWorkspaceModal.tsx");
const { normalizeGitBranchName, validateGitBranchName } = await import("../src/git-branch.ts");

const PROBES: CliProbeEntry[] = [
  {
    runtime: "claude",
    label: "Claude Code",
    executable: "claude",
    available: true,
    resolved_path: "/bin/claude",
    version: "2.1.278",
    models: ["claude-sonnet-4-6"],
    supports_steer: true,
  },
];

const originalFetch = globalThis.fetch;
let postedThreads: Array<Record<string, unknown>> = [];

beforeEach(() => {
  dom.window.localStorage.clear();
  postedThreads = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith("/threads") && init?.method === "POST") {
      postedThreads.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ thread: { id: "wt-branch-ws" } }), { status: 201 });
    }
    // This suite's whole point is proving which requests leave the page —
    // fail loudly on anything unexpected instead of blanket-succeeding.
    throw new Error(`unexpected fetch: ${init?.method ?? "GET"} ${String(input)}`);
  }) as typeof fetch;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

describe("worktree branch name validation (web mirror of server rules)", () => {
  it("normalizeGitBranchName trims and collapses whitespace to hyphens", () => {
    assert.equal(normalizeGitBranchName("  feat   login page  "), "feat-login-page");
  });

  it("accepts valid branch names and rejects every git check-ref-format violation", () => {
    for (const valid of [
      "feat/my-fix",
      "release/v1.2.3",
      "fix_123",
      "中文分支",
      "hotfix]guard",
      "a".repeat(120),
    ]) {
      assert.equal(validateGitBranchName(valid), null, `${valid} should be valid`);
    }
    for (const invalid of [
      "--force",
      "-x",
      "a..b",
      "foo~1",
      "foo^",
      "foo:bar",
      "foo@{1}",
      "@",
      "HEAD",
      "foo.lock",
      "a//b",
      "/leading",
      "trailing/",
      ".hidden",
      "a/.b",
      "a./b",
      "feat./login",
      "a/b.lock",
      "refs/heads/main",
      "a.",
      "x@{",
      "a?b",
      "a*b",
      "a[b",
      "a\\b",
      "a\x01b",
      "a\x7fb",
      "a".repeat(121),
    ]) {
      assert.ok(validateGitBranchName(invalid) !== null, `${invalid} should be rejected`);
    }
  });
});

describe("NewWorkspaceModal custom branch validation", () => {
  function renderModal(onCreated: (t: { id: string }) => void) {
    return render(
      React.createElement(NewWorkspaceModal, {
        open: true,
        onClose: () => {},
        projects: [],
        defaultDir: "C:\\Projects\\my-app",
        cliProbes: PROBES,
        onCreated,
      }),
    );
  }

  it("shows an inline error and blocks submission for invalid branch names", async () => {
    let createdId = "";
    const view = renderModal((t) => {
      createdId = t.id;
    });
    fireEvent.click(view.getByTestId("ws-mode-worktree"));

    const input = view.getByTestId("new-workspace-branch-input");
    fireEvent.change(input, { target: { value: "--force" } });

    const error = view.getByTestId("new-workspace-branch-error");
    assert.equal(error.textContent, "分支名不能以 - 开头");
    assert.equal(error.getAttribute("role"), "alert");
    assert.equal(input.getAttribute("aria-invalid"), "true");
    assert.equal(input.getAttribute("aria-describedby"), "new-workspace-branch-error");
    assert.ok(view.getByTestId("new-agent-submit-btn").hasAttribute("disabled"));

    // Direct form submission (the Ctrl+Enter path) is guarded too: handleSubmit
    // returns synchronously before any async work, so flushing one macrotask
    // deterministically proves no request leaves the page.
    fireEvent.submit(view.container.querySelector("form")!);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(postedThreads.length, 0);
    assert.equal(createdId, "");

    // Live validation updates as the user edits.
    fireEvent.change(input, { target: { value: "a..b" } });
    assert.match(view.getByTestId("new-workspace-branch-error").textContent!, /连续的 \.\./);
    assert.ok(view.getByTestId("new-agent-submit-btn").hasAttribute("disabled"));
  });

  it("clears the error and submits normalized branch names once the input is valid", async () => {
    let createdId = "";
    const view = renderModal((t) => {
      createdId = t.id;
    });
    fireEvent.click(view.getByTestId("ws-mode-worktree"));

    const input = view.getByTestId("new-workspace-branch-input");
    fireEvent.change(input, { target: { value: "a..b" } });
    assert.ok(view.getByTestId("new-workspace-branch-error"));

    fireEvent.change(input, { target: { value: "feat login" } });
    assert.equal(view.queryByTestId("new-workspace-branch-error"), null);
    assert.equal(input.getAttribute("aria-invalid"), null);
    assert.ok(!view.getByTestId("new-agent-submit-btn").hasAttribute("disabled"));

    fireEvent.click(view.getByTestId("new-agent-submit-btn"));
    await waitFor(() => assert.equal(createdId, "wt-branch-ws"));
    assert.equal(postedThreads.length, 1);
    assert.equal(postedThreads[0].branch_name, "feat-login");
    assert.equal(postedThreads[0].workspace_mode, "worktree");
    assert.equal(postedThreads[0].use_worktree, true);
  });

  it("treats whitespace-only branch input as auto-generate and submits no branch_name", async () => {
    let createdId = "";
    const view = renderModal((t) => {
      createdId = t.id;
    });
    fireEvent.click(view.getByTestId("ws-mode-worktree"));

    fireEvent.change(view.getByTestId("new-workspace-branch-input"), { target: { value: "   " } });
    assert.equal(view.queryByTestId("new-workspace-branch-error"), null);
    assert.ok(!view.getByTestId("new-agent-submit-btn").hasAttribute("disabled"));

    fireEvent.click(view.getByTestId("new-agent-submit-btn"));
    await waitFor(() => assert.equal(createdId, "wt-branch-ws"));
    assert.equal(postedThreads[0].branch_name, null);
  });

  it("clears the branch error when switching away from worktree mode and omits branch_name", async () => {
    let createdId = "";
    const view = renderModal((t) => {
      createdId = t.id;
    });
    fireEvent.click(view.getByTestId("ws-mode-worktree"));
    fireEvent.change(view.getByTestId("new-workspace-branch-input"), { target: { value: "a..b" } });
    assert.ok(view.getByTestId("new-workspace-branch-error"));
    assert.ok(view.getByTestId("new-agent-submit-btn").hasAttribute("disabled"));

    // The stale branch error must not leak into other workspace modes.
    fireEvent.click(view.getByTestId("ws-mode-direct"));
    assert.equal(view.queryByTestId("new-workspace-branch-error"), null);
    assert.ok(!view.getByTestId("new-agent-submit-btn").hasAttribute("disabled"));

    fireEvent.click(view.getByTestId("new-agent-submit-btn"));
    await waitFor(() => assert.equal(createdId, "wt-branch-ws"));
    assert.equal(postedThreads.length, 1);
    assert.equal(postedThreads[0].branch_name, null);
    assert.equal(postedThreads[0].workspace_mode, "direct");
  });
});
